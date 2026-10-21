//! OpenCode v2.0.32 backend with opt-in tools. Never uses the user's global profile.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashSet, path::{Path, PathBuf}, time::Duration};
use tokio::{io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader}, process::Command};
use crate::{ai::StreamEvent, pi::{Job, Request}, session::ChatMessage};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenCodeConfig {
    pub launcher: String,
    #[serde(default)] pub node_path: String,
    pub profile_directory: String,
    pub model: String,
    #[serde(default)] pub tools: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")] pub mcp_servers: Vec<String>,
    #[serde(default = "default_websearch", skip_serializing_if = "is_true")] pub websearch: bool,
    #[serde(default = "default_timeout")] pub timeout_seconds: u64,
}
fn default_timeout() -> u64 { 120 }
fn default_websearch() -> bool { true }
fn is_true(value: &bool) -> bool { *value }

/// Mutable native state is separate from the immutable action configuration.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSession {
    pub id: String,
    pub directory: PathBuf,
    pub synced_messages: usize,
}

const MAX_RECORD: usize = 2 * 1024 * 1024;
const MAX_CAPTURE: usize = 8 * 1024 * 1024;

fn read_profile(directory: &str) -> Result<Value, String> {
    let profile = Path::new(directory.trim());
    if !profile.is_absolute() { return Err("OpenCode 独立配置目录必须是绝对路径".into()); }
    serde_json::from_slice(&std::fs::read(profile.join("config/opencode.json"))
        .map_err(|_| "OpenCode 配置读取失败（需要 config/opencode.json）".to_string())?)
        .map_err(|_| "OpenCode 配置必须是有效的 v2 JSON".to_string())
}

/// Names and availability only: never return headers, commands or credentials.
pub fn mcp_names(directory: &str) -> Result<Vec<Value>, String> {
    let source = read_profile(directory)?;
    Ok(source["mcp"]["servers"].as_object().into_iter().flatten()
        .map(|(name, server)|json!({"name":name,"disabled":server["disabled"]==true})).collect())
}

fn prepare(config: &OpenCodeConfig, root: &Path, previous: Option<&NativeSession>) -> Result<PathBuf, String> {
    if let Some(native) = previous {
        // Only our generated direct children are eligible for native continuation.
        if native.directory.parent() != Some(root) || !native.id.starts_with("ses")
            || !native.directory.join("config/opencode.json").is_file() {
            return Err("OpenCode 原生会话目录缺失或无效；请重新生成，不能静默新建历史".into());
        }
        return Ok(native.directory.clone());
    }
    let source = read_profile(&config.profile_directory)?;
    let (provider, model) = config.model.trim().split_once('/').filter(|(p,m)| !p.is_empty() && !m.is_empty())
        .ok_or("OpenCode 模型格式应为 provider/model")?;
    let selected = source["providers"][provider].as_object().ok_or("OpenCode 独立配置中不存在所选 v2 provider")?;
    if !selected.get("models").and_then(|m|m.get(model)).is_some_and(Value::is_object) {
        return Err("OpenCode 独立配置中不存在所选模型".into());
    }
    // Copy only the selected provider. Never inherit agents, plugins or instructions.
    let mut provider_config = Value::Object(selected.clone());
    provider_config["models"] = json!({(model): selected["models"][model].clone()});
    let mut isolated = json!({
        "model":config.model.trim(), "providers":{(provider):provider_config},
        "update":"disable", "share":"disabled", "snapshots":false,
        "warming":false, "instructions":[], "skills":[], "plugins":[],
        // A fixed headless provider avoids websearch.provider forms (which latch
        // exit 1 when cancelled). No random routing or application MCP inheritance.
        "websearch":if config.tools && config.websearch {json!({"provider":"exa"})} else {json!(false)},
        "permissions":if config.tools { json!([
            {"action":"*","resource":"*","effect":"allow"},
            {"action":"external_directory","resource":"*","effect":"deny"},
            {"action":"question","resource":"*","effect":"deny"}
        ]) } else { json!([{"action":"*","resource":"*","effect":"deny"}]) },
        "policies":[{"action":"provider.use","resource":"*","effect":"deny"},
            {"action":"provider.use","resource":provider,"effect":"allow"},
            {"action":"tool.use","resource":"*","effect":if config.tools {"allow"} else {"deny"}},
            {"action":"integration.use","resource":"*","effect":"deny"}]
    });
    if config.tools && !config.mcp_servers.is_empty() {
        let mut servers = serde_json::Map::new();
        for name in &config.mcp_servers {
            if name.is_empty() || !name.bytes().all(|c|c.is_ascii_alphanumeric() || b"-_.".contains(&c)) {
                return Err("OpenCode MCP 名称仅支持字母、数字、连字符、下划线和点".into());
            }
            let server = source["mcp"]["servers"].get(name).filter(|s|s.is_object())
                .ok_or_else(||format!("OpenCode 专用配置中缺少 MCP：{name}"))?;
            if server["disabled"] == true { return Err(format!("OpenCode MCP 已停用：{name}")); }
            let strings = |value: &Value|value.as_object().is_some_and(|m|m.values().all(Value::is_string));
            let valid = match server["type"].as_str() {
                Some("local") => server["command"].as_array().is_some_and(|args| {
                    !args.is_empty() && args.iter().all(Value::is_string)
                        && args[0].as_str().is_some_and(|s|Path::new(s).is_absolute())
                }) && (server.get("environment").is_none() || strings(&server["environment"]))
                    && (server.get("cwd").is_none() || server["cwd"].as_str().is_some_and(|s|Path::new(s).is_absolute())),
                Some("remote") => server["oauth"] == false
                    && server["url"].as_str().and_then(|s|reqwest::Url::parse(s).ok())
                        .is_some_and(|u|matches!(u.scheme(),"http"|"https"))
                    && (server.get("headers").is_none() || strings(&server["headers"])),
                _ => false,
            };
            if !valid || server.to_string().contains("{file:") {
                return Err(format!("OpenCode MCP 配置不支持：{name}；本地命令/cwd 需绝对路径，远程需 oauth:false；不支持文件插值"));
            }
            servers.insert(name.clone(),server.clone());
            isolated["policies"].as_array_mut().unwrap().push(json!({
                "action":"integration.use","resource":format!("mcp:{name}"),"effect":"allow"
            }));
        }
        isolated["mcp"] = json!({"servers":servers});
        if let Some(timeout) = source["mcp"].get("timeout") { isolated["mcp"]["timeout"] = timeout.clone(); }
    }
    std::fs::create_dir_all(root).map_err(|e|e.to_string())?;
    let directory = root.join(format!("session-{}-{}", std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|e|e.to_string())?.as_nanos()));
    std::fs::create_dir(&directory).map_err(|e|e.to_string())?;
    for folder in ["config","data","cache","state","temp","home","program-data","work","roaming","local"] {
        std::fs::create_dir(directory.join(folder)).map_err(|e|e.to_string())?;
    }
    std::fs::write(directory.join("config/opencode.json"),serde_json::to_vec_pretty(&isolated).map_err(|e|e.to_string())?).map_err(|e|e.to_string())?;
    std::fs::write(directory.join("models.json"),b"{}\n").map_err(|e|e.to_string())?;
    Ok(directory)
}

fn command(config: &OpenCodeConfig, directory: &Path, previous: Option<&NativeSession>) -> Result<Command, String> {
    let launcher = Path::new(config.launcher.trim());
    if !launcher.is_absolute() || !launcher.is_file() { return Err("OpenCode 启动文件必须是存在的绝对路径（.exe、.js 或 .mjs）".into()); }
    let mut cmd = match launcher.extension().and_then(|e|e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "exe" => Command::new(launcher),
        "js" | "mjs" => {
            let mut cmd = Command::new(if config.node_path.trim().is_empty() { "node.exe" } else { config.node_path.trim() });
            cmd.arg(launcher); cmd
        },
        _ => return Err("OpenCode 不支持 shell、.cmd 或 .ps1 启动文件".into()),
    };
    // Pass only credentials explicitly referenced by the frozen provider config.
    let text = std::fs::read_to_string(directory.join("config/opencode.json")).map_err(|e|e.to_string())?;
    let config_json: Value = serde_json::from_str(&text).map_err(|e|e.to_string())?;
    let mut envs: HashSet<String> = regex::Regex::new(r"\{env:([A-Za-z_][A-Za-z0-9_]*)\}").unwrap()
        .captures_iter(&text).map(|c|c[1].to_string()).collect();
    if let Some(providers) = config_json["providers"].as_object() {
        for provider in providers.values() {
            if let Some(names) = provider["env"].as_array() {
                envs.extend(names.iter().filter_map(Value::as_str).map(str::to_owned));
            }
        }
    }
    cmd.env_clear();
    for name in ["SystemRoot","WINDIR","COMSPEC","PATHEXT","PROCESSOR_ARCHITECTURE","NUMBER_OF_PROCESSORS","PATH"] {
        if let Some(value) = std::env::var_os(name) { cmd.env(name,value); }
    }
    for name in envs {
        // Credentials cannot override runtime control or inject Node/Bun startup code.
        let upper=name.to_ascii_uppercase();
        if ["OPENCODE_","NODE_","BUN_","XDG_"].iter().any(|prefix|upper.starts_with(prefix))
            || ["HOME","USERPROFILE","PATH","TEMP","TMP","APPDATA","LOCALAPPDATA","PROGRAMDATA","PWD","SYSTEMROOT","WINDIR","COMSPEC","PATHEXT"].contains(&upper.as_str()) {
            return Err("OpenCode provider/MCP 引用了不允许继承的运行环境变量".into());
        }
        let value = std::env::var_os(&name).filter(|v|!v.is_empty()).ok_or_else(||format!("OpenCode 缺少环境变量 {name}；请在启动应用前设置，或在专用配置中配置认证"))?;
        cmd.env(name,value);
    }
    for (name,folder) in [("HOME","home"),("USERPROFILE","home"),("OPENCODE_TEST_HOME","home"),
        ("XDG_CONFIG_HOME","config"),("XDG_DATA_HOME","data"),("XDG_CACHE_HOME","cache"),("XDG_STATE_HOME","state"),
        ("TEMP","temp"),("TMP","temp"),("APPDATA","roaming"),("LOCALAPPDATA","local"),("ProgramData","program-data"),("PWD","work")] {
        cmd.env(name,directory.join(folder));
    }
    cmd.env("OPENCODE_CONFIG",directory.join("config/opencode.json"))
        .env("OPENCODE_CONFIG_DIR",directory.join("config"))
        .env("OPENCODE_MODELS_PATH",directory.join("models.json"));
    for name in ["OPENCODE_CONFIG_PROJECT_DISABLE","OPENCODE_DISABLE_CLAUDE_CODE","OPENCODE_DISABLE_MODELS_FETCH","OPENCODE_FILEWATCHER_DISABLE","OPENCODE_DISABLE_FFF"] { cmd.env(name,"1"); }
    cmd.args(["run","--standalone","--format","json","--model",config.model.trim()]);
    if let Some(native) = previous { cmd.args(["--session",&native.id,"--fork"]); }
    cmd.current_dir(directory.join("work")).creation_flags(0x08000000).kill_on_drop(true)
        .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    Ok(cmd)
}

// v2.0.32 reconciles persisted text after session.wait, but does not reconcile
// step_finish. Missing live completion is acceptable only with matching native proof.
fn native_answer_completed(directory: &Path, session: &str, message: &str, text: &str, tools: bool) -> bool {
    (|| -> Option<()> {
        let db = rusqlite::Connection::open_with_flags(directory.join("data/opencode/opencode.db"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
        db.busy_timeout(Duration::from_millis(100)).ok()?;
        let (id, seq, data): (String, i64, String) = db.query_row(
            "SELECT id, seq, data FROM session_message WHERE session_id=?1 AND type='assistant' ORDER BY seq DESC LIMIT 1",
            [session], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).ok()?;
        if id != message { return None; }
        let assistant: Value = serde_json::from_str(&data).ok()?;
        if assistant["finish"] != "stop" || !assistant["time"]["completed"].is_number()
            || !assistant["error"].is_null() { return None; }
        let mut stored = String::new();
        for part in assistant["content"].as_array()? {
            match part["type"].as_str()? {
                "text" => stored.push_str(part["text"].as_str()?),
                "reasoning" => {},
                "tool" if tools && part["name"].as_str().is_some_and(|s|!s.trim().is_empty())
                    && terminal_tool_status(part).is_some() => {},
                _ => return None,
            }
        }
        if stored != text { return None; }
        let (kind, idle_seq, data): (String, i64, String) = db.query_row(
            "SELECT type, seq, data FROM session_message WHERE session_id=?1 ORDER BY seq DESC LIMIT 1",
            [session], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).ok()?;
        let idle: Value = serde_json::from_str(&data).ok()?;
        if kind != "idle" || idle_seq <= seq || idle["outcome"] != "succeeded" { return None; }
        Some(())
    })().is_some()
}

fn terminal_tool_status(part: &Value) -> Option<&'static str> {
    match part["state"]["status"].as_str()? {
        "completed" => Some("完成"),
        "error" => Some("失败"),
        _ => None,
    }
}

pub async fn answer<F: FnMut(StreamEvent)>(
    config: &OpenCodeConfig, history: &[ChatMessage], previous: Option<&NativeSession>,
    request: &Request, root: &Path, mut emit: F,
) -> Result<(String, NativeSession), String> {
    let offset = previous.map_or(0,|n|n.synced_messages);
    if offset >= history.len() { return Err("OpenCode 会话同步状态无效；请重新生成".into()); }
    let prompt = if history.len()-offset == 1 { history[offset].content.clone() } else {
        format!("Unsynchronized conversation messages (JSON, oldest first). Answer the last user message:\n{}",
            serde_json::to_string(&history[offset..]).map_err(|e|e.to_string())?)
    };
    if prompt.len() > 512*1024 { return Err("OpenCode 提示词超过 512 KiB，请新建会话".into()); }
    emit(StreamEvent::Progress { stage:"准备 OpenCode 配置".into() });
    let directory = prepare(config,root,previous)?;
    request.track_artifacts(&directory.join("work"));
    emit(StreamEvent::Progress { stage:"启动 OpenCode，等待响应".into() });
    let mut child = command(config,&directory,previous)?.spawn().map_err(|e|format!("OpenCode 启动失败：{e}"))?;
    let job = Job::attach(&child)?;
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let mut stderr = child.stderr.take().unwrap();
    let mut diagnostics = tokio::spawn(async move {
        let mut bytes=Vec::new(); let mut chunk=[0u8;2048];
        while let Ok(n)=stderr.read(&mut chunk).await { if n==0 {break} let count=n.min(16_384usize.saturating_sub(bytes.len())); bytes.extend_from_slice(&chunk[..count]); }
        String::from_utf8_lossy(&bytes).into_owned()
    });
    let operation = async {
        input.write_all(prompt.as_bytes()).await.map_err(|e|e.to_string())?;
        input.shutdown().await.map_err(|e|e.to_string())?;
        drop(input); // run waits for stdin EOF before it submits the prompt.
        emit(StreamEvent::Progress { stage:"等待 OpenCode 响应".into() });
        let mut session_id: Option<String>=None;
        let mut message_id: Option<String>=None;
        let mut reason: Option<String>=None;
        let mut text=String::new(); let mut total=0usize; let mut line=Vec::new();
        loop {
            let n=(&mut output).take((MAX_RECORD+1) as u64).read_until(b'\n',&mut line).await.map_err(|e|e.to_string())?;
            if n==0 {break}
            total+=n;
            if line.len()>MAX_RECORD || total>MAX_CAPTURE {return Err("OpenCode 输出超过限制".into())}
            if line.last()!=Some(&b'\n') {return Err("OpenCode JSONL 输出被截断".into())}
            let row: Value=serde_json::from_slice(&line).map_err(|_|"OpenCode JSONL 无效".to_string())?; line.clear();
            if row["type"]=="error" {return Err("OpenCode 回答失败；请在专用环境检查 provider 与认证配置".into())}
            let id=row["sessionID"].as_str().filter(|s|s.starts_with("ses")).ok_or("OpenCode 缺少有效会话 ID")?;
            if session_id.as_deref().is_some_and(|s|s!=id) || previous.is_some_and(|p|p.id==id) {return Err("OpenCode 原生会话 ID 不一致或未创建独立分支".into())}
            session_id.get_or_insert_with(||id.into());
            let part=&row["part"];
            if part["sessionID"]!=id || !row["timestamp"].is_number() {return Err("OpenCode 事件身份无效".into())}
            let mid=part["messageID"].as_str().filter(|m|!m.is_empty()).ok_or("OpenCode 缺少消息 ID")?;
            match row["type"].as_str() {
                Some("step_start") => {
                    if reason.as_deref()!=Some("length") {
                        text.clear(); emit(StreamEvent::Replace{text:String::new()});
                    }
                    message_id=Some(mid.into()); reason=None;
                    emit(StreamEvent::Progress { stage:"OpenCode 执行步骤".into() });
                },
                Some("text") if message_id.as_deref()==Some(mid) => {
                    let suffix=part["text"].as_str().ok_or("OpenCode 文本事件无效")?;
                    text.push_str(suffix); emit(StreamEvent::Text{text:suffix.into()});
                },
                Some("step_finish") if message_id.as_deref()==Some(mid) => {reason=part["reason"].as_str().map(str::to_owned);},
                Some("reasoning") if message_id.as_deref()==Some(mid) => {},
                Some("tool_use") => {
                    if !config.tools { return Err("OpenCode 文本模式禁用工具；本次回答未保存".into()); }
                    // Reconciliation may emit a terminal tool from an older message.
                    // It must not change the current final message, text or finish reason.
                    let name=part["tool"].as_str().filter(|s|!s.trim().is_empty()).ok_or("OpenCode 工具名称无效")?;
                    let status=terminal_tool_status(part).ok_or("OpenCode 工具状态未完成或无效；本次回答未保存")?;
                    emit(StreamEvent::Tool{name:name.into(),status:status.into()});
                },
                _ => return Err("OpenCode 事件不受支持或消息不一致；请核对 2.0.32 版本".into()),
            }
        }
        let status=child.wait().await.map_err(|e|e.to_string())?;
        if !status.success() {return Err(format!("OpenCode 进程异常退出（{status}）；未完成的回答未保存"))}
        let id=session_id.ok_or("OpenCode 未返回会话 ID")?;
        let complete = reason.as_deref()==Some("stop") || (reason.is_none()
            && message_id.as_deref().is_some_and(|mid|native_answer_completed(&directory,&id,mid,&text,config.tools)));
        if !complete || text.trim().is_empty() {return Err("OpenCode 未返回完整的最终回答；截断或部分输出未保存".into())}
        Ok((text,NativeSession{id,directory:directory.clone(),synced_messages:history.len()+1}))
    };
    let result=tokio::select! {
        result=tokio::time::timeout(Duration::from_secs(config.timeout_seconds.clamp(1,600)),operation) =>
            result.unwrap_or_else(|_|Err("OpenCode 超时；未完成的回答未写入历史".into())),
        _=request.cancelled() => Err("OpenCode 已停止；未完成的回答未写入历史".into()),
    };
    if child.id().is_some() { let _=child.kill().await; let _=child.wait().await; }
    drop(job); // Close descendant-owned stdout/stderr before joining diagnostics.
    let detail=match tokio::time::timeout(Duration::from_secs(2),&mut diagnostics).await {
        Ok(detail)=>detail.unwrap_or_default(),
        Err(_)=>{diagnostics.abort();return Err("OpenCode 管道清理超时；请检查后台子进程".into())},
    };
    // Do not echo provider output/credentials into a shared window or application log.
    result.map_err(|e| if detail.trim().is_empty(){e}else{format!("{e}\nOpenCode 有 stderr 诊断（可能含敏感信息，未显示）；请在专用终端检查。")})
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, atomic::{AtomicBool,Ordering}};

    #[tokio::test]
    async fn native_forks_completion_failures_and_process_cleanup() {
        let repo=Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let temp=repo.join(".amp/in").join(format!("opencode-test-{}",std::process::id()));
        std::fs::create_dir_all(temp.join("source/config")).unwrap();
        let source=json!({"providers":{"fixture":{"models":{"text-only":{},"unused":{}}},"other":{}},
            "plugins":["must-not-load"],"instructions":["must-not-load"],
            "mcp":{"servers":{
                "docs":{"type":"local","command":[std::env::current_exe().unwrap()],"environment":{"USER":"{env:USERNAME}"}},
                "remote":{"type":"remote","url":"https://example.invalid/mcp","oauth":false,"headers":{"Authorization":"PRIVATE-MCP"}},
                "unselected":{"type":"remote","url":"https://example.invalid/private","oauth":false},
                "disabled":{"type":"remote","url":"https://example.invalid/off","oauth":false,"disabled":true},
                "oauth":{"type":"remote","url":"https://example.invalid/login"},
                "relative":{"type":"local","command":["node.exe"]},
                "file":{"type":"remote","url":"https://example.invalid/mcp","oauth":false,"headers":{"Token":"{file:secret}"}},
                "runtime":{"type":"remote","url":"https://example.invalid/mcp","oauth":false,"headers":{"Token":"{env:NODE_OPTIONS}"}}
            }},
            "permissions":[{"action":"*","resource":"*","effect":"allow"}]});
        std::fs::write(temp.join("source/config/opencode.json"),source.to_string()).unwrap();
        let config=OpenCodeConfig{launcher:repo.join("scripts/fixtures/opencode-jsonl.js").to_string_lossy().into(),
            node_path:String::new(),profile_directory:temp.join("source").to_string_lossy().into(),
            model:"fixture/text-only".into(),tools:false,mcp_servers:vec![],websearch:true,timeout_seconds:5};
        let mut legacy=serde_json::to_value(&config).unwrap();
        legacy.as_object_mut().unwrap().remove("tools");
        assert!(!serde_json::from_value::<OpenCodeConfig>(legacy).unwrap().tools);
        let manager=Arc::new(crate::pi::PiManager::default());
        let root=temp.join("runtime");
        let user=|text:&str|ChatMessage{role:"user".into(),content:text.into()};
        let names=mcp_names(&config.profile_directory).unwrap();
        assert!(names.iter().all(|v|v.as_object().unwrap().len()==2));
        assert!(names.iter().any(|v|v["name"]=="disabled" && v["disabled"]==true));
        let mut native_cfg=config.clone();native_cfg.tools=true;native_cfg.websearch=false;
        native_cfg.mcp_servers=vec!["docs".into(),"remote".into()];
        let request=manager.reserve("mcp","selected").unwrap();
        let mut observed=Vec::new();
        let (text,native)=answer(&native_cfg,&[user("oc-mcp TC-4812")],None,&request,&root,|ev| {
            if let StreamEvent::Tool{name,..}=ev { observed.push(name); }
        }).await.unwrap();drop(request);
        assert!(text.contains("TC-4812"));assert_eq!(observed,vec!["docs_lookup"]);
        // The native branch keeps its generated resources, not a later config edit.
        let request=manager.reserve("mcp","resume").unwrap();
        let history=[user("oc-mcp TC-4812"),ChatMessage{role:"assistant".into(),content:text},user("oc-mcp follow-up")];
        let mut changed=native_cfg.clone();changed.mcp_servers=vec!["missing".into()];
        let (text,_)=answer(&changed,&history,Some(&native),&request,&root,|_|{}).await.unwrap();drop(request);
        assert!(text.contains("原生用户轮数：2"));
        for (name,expected) in [("missing","缺少 MCP"),("disabled","已停用"),("oauth","不支持"),("relative","不支持"),("file","不支持"),("runtime","不允许继承"),("*","名称仅支持")] {
            let mut invalid=native_cfg.clone();invalid.mcp_servers=vec![name.into()];
            let request=manager.reserve("mcp",name).unwrap();
            assert!(answer(&invalid,&[user("must not launch")],None,&request,&root,|_|{}).await.unwrap_err().contains(expected),"{name}");
        }
        let mut text_cfg=config.clone();text_cfg.mcp_servers=vec!["disabled".into()];
        let request=manager.reserve("mcp","text-only").unwrap();
        answer(&text_cfg,&[user("text mode excludes MCP")],None,&request,&root,|_|{}).await.unwrap();drop(request);
        let mut history=vec![user("TC-7391 中文 \"quotes\" & | $ {{text}}")];
        let request=manager.reserve("native","first").unwrap();
        let (text,first)=answer(&config,&history,None,&request,&root,|_|{}).await.unwrap();drop(request);
        assert_eq!(text,"# OpenCode 演示\n\n**最终回答**：语料与译法。\n\n原生用户轮数：1 · 记忆：TC-7391\n\n完成。");
        history.push(ChatMessage{role:"assistant".into(),content:text});history.push(user("还记得什么？"));
        let request=manager.reserve("native","next").unwrap();
        let (text,next)=answer(&config,&history,Some(&first),&request,&root,|_|{}).await.unwrap();drop(request);
        assert!(text.contains("原生用户轮数：2 · 记忆：TC-7391"));
        assert_ne!(first.id,next.id);assert_eq!(first.directory,next.directory);assert_eq!(next.synced_messages,4);
        // A deleted native parent must fail, never silently manufacture empty history.
        std::fs::remove_file(next.directory.join("data").join(format!("{}.json",next.id))).unwrap();
        history.push(ChatMessage{role:"assistant".into(),content:text});history.push(user("不能静默丢失历史"));
        let request=manager.reserve("native","missing").unwrap();
        assert!(answer(&config,&history,Some(&next),&request,&root,|_|{}).await.unwrap_err().contains("回答失败"));drop(request);
        for (message,expected) in [("oc-error","回答失败"),("oc-exit","异常退出"),
            ("oc-malformed","JSONL"),("oc-truncated","截断"),("oc-utf8","JSONL"),
            ("oc-session","会话 ID"),("oc-tool","禁用工具"),("oc-unfinished","最终回答"),
            ("oc-length","最终回答"),("oc-large","超过限制"),("oc-timeout","超时"),("oc-hang","已停止"),
            ("oc-continuation",""),("oc-reconcile",""),
            ("oc-reconcile-failed","最终回答"),("oc-reconcile-stale","最终回答"),
            ("oc-reconcile-wrong-message","最终回答"),("oc-reconcile-wrong-session","最终回答"),
            ("oc-reconcile-wrong-text","最终回答"),("oc-reconcile-tool-part","最终回答"),
            ("oc-reconcile-incomplete","最终回答"),("oc-reconcile-assistant-error","最终回答"),
            ("oc-reconcile-exit","异常退出"),
            ("oc-reconcile-length","最终回答"),("oc-reconcile-explicit-length","最终回答")] {
            let request=manager.reserve("native",message).unwrap();
            let mut cfg=config.clone();if message=="oc-timeout"{cfg.timeout_seconds=1}
            let seen=Arc::new(AtomicBool::new(false));let signal=seen.clone();let manager=manager.clone();
            let cancel=async {
                if message=="oc-hang" {
                    tokio::time::timeout(Duration::from_secs(3),async {while !signal.load(Ordering::SeqCst){tokio::time::sleep(Duration::from_millis(10)).await}}).await.unwrap();
                    tokio::time::sleep(Duration::from_millis(100)).await;manager.cancel(message);
                }
            };
            let history=[user(message)];
            let (result,_)=tokio::join!(answer(&cfg,&history,None,&request,&root,|event|{
                if matches!(event,StreamEvent::Text{..}){seen.store(true,Ordering::SeqCst)}
            }),cancel);
            if expected.is_empty(){assert_eq!(result.unwrap().0,if message=="oc-reconcile"{"# OpenCode 演示\n\n**已完成**：最终文本。"}else{"# OpenCode 演示\n\n**前半**与后半。\n\n完成。"});}
            else {let error=result.unwrap_err();assert!(error.contains(expected),"{message}: {error}");assert!(!error.contains("SECRET-FIXTURE-KEY"));}
        }
        for (message,tools,expected) in [
            ("oc-tools-final",true,""),("oc-tools-error-final",true,""),
            ("oc-tools-final-exit",true,"异常退出"),
            ("oc-tools-late",true,""),("oc-tools-final",false,"禁用工具"),
            ("oc-tools-only",true,"最终回答"),("oc-tools-running",true,"工具状态"),
            ("oc-tools-pending",true,"工具状态"),("oc-tools-invalid",true,"工具状态"),
            ("oc-tools-length",true,"最终回答"),("oc-tools-calls",true,"最终回答"),
            ("oc-reconcile-native-tool",true,""),("oc-reconcile-native-tool-error-tool",true,""),
            ("oc-reconcile-native-tool",false,"最终回答"),
            ("oc-reconcile-native-tool-running",true,"最终回答"),
            ("oc-reconcile-native-tool-pending",true,"最终回答"),
            ("oc-reconcile-native-tool-invalid",true,"最终回答"),
            ("oc-reconcile-native-tool-explicit-length",true,"最终回答"),
            ("oc-reconcile-native-tool-explicit-calls",true,"最终回答"),
            ("oc-hang",true,"已停止"),
        ] {
            let request=manager.reserve("native",message).unwrap();
            let mut cfg=config.clone();cfg.tools=tools;
            let mut rendered=String::new();let mut statuses=Vec::new();
            let manager=manager.clone();
            let cancel=async {
                if message=="oc-hang" {tokio::time::sleep(Duration::from_millis(500)).await;manager.cancel(message);}
            };
            let history=[user(message)];
            let (result,_)=tokio::join!(answer(&cfg,&history,None,&request,&root,|event|match event {
                StreamEvent::Text{text}=>rendered.push_str(&text),
                StreamEvent::Replace{text}=>rendered=text,
                StreamEvent::Tool{name,status}=>{assert_eq!(name,"read");statuses.push(status);},
                _=>{},
            }),cancel);
            assert!(!rendered.contains("PRIVATE-TOOL-IO"));
            if expected.is_empty() {
                let text=result.unwrap().0;
                assert_eq!(text,rendered);
                if message.starts_with("oc-tools-") {
                    assert_eq!(text,"最终工具回答。");
                    assert_eq!(statuses,vec![if message.contains("error"){"失败"}else{"完成"};if message.contains("late"){2}else{1}]);
                } else {assert_eq!(text,"# OpenCode 演示\n\n**已完成**：最终文本。");}
            } else {assert!(result.unwrap_err().contains(expected),"{message}");}
        }
        // Neither the owned fixture nor descendants may survive success/failure/Stop.
        for directory in std::fs::read_dir(&root).unwrap() {
            let log=directory.unwrap().path().join("state/fixture.jsonl");
            if !log.exists(){continue}
            for line in std::fs::read_to_string(log).unwrap().lines() {
                let row:Value=serde_json::from_str(line).unwrap();
                for key in ["pid","descendant"] {
                    if let Some(pid)=row[key].as_u64() {
                        use windows::Win32::{Foundation::CloseHandle,System::Threading::*};
                        unsafe {if let Ok(handle)=OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION,false,pid as u32){
                            let mut code=0;let _=GetExitCodeProcess(handle,&mut code);let _=CloseHandle(handle);
                            assert_ne!(code,259,"owned fixture process {pid} survived");
                        }}
                    }
                }
            }
        }
        assert_eq!(std::fs::read_to_string(temp.join("source/config/opencode.json")).unwrap(),source.to_string());
        std::fs::remove_dir_all(temp).unwrap();
    }
}
