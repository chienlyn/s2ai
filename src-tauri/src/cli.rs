//! Trusted user-configured CLI adapter, not a sandbox. Inherits environment and
//! local CLI profiles; stdin is data, argv is always literal, stderr stays private.
use crate::{ai::StreamEvent, pi::{Job, Request}, session::ChatMessage};
use serde::{Deserialize, Serialize};
use std::{path::{Path, PathBuf}, sync::atomic::{AtomicU64, Ordering}, time::Duration};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, process::Command};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliConfig {
    pub launcher: String,
    #[serde(default)] pub node_path: String,
    #[serde(default)] pub args: Vec<String>,
    #[serde(default)] pub working_directory: String,
    /// Model hint for the CLI: explicit value wins, otherwise the configured
    /// AI endpoint's model is passed through. Delivered as SELECT2AI_MODEL and
    /// usable as {{model}} inside args.
    #[serde(default)] pub model: String,
    #[serde(default = "default_timeout")] pub timeout_seconds: u64,
}
fn default_timeout() -> u64 { 120 }
const MAX_PROMPT: usize = 512 * 1024;
const MAX_OUTPUT: usize = 2 * 1024 * 1024;

fn executable(path: &str, extensions: &[&str]) -> bool {
    let path = Path::new(path);
    path.is_absolute() && path.is_file() && path.extension().and_then(|s| s.to_str())
        .is_some_and(|ext| extensions.iter().any(|allowed| ext.eq_ignore_ascii_case(allowed)))
}

fn directory(config: &CliConfig, work: &Path) -> Result<PathBuf, String> {
    if !config.working_directory.is_empty() {
        let dir = PathBuf::from(&config.working_directory);
        return if dir.is_absolute() && dir.is_dir() { Ok(dir) }
            else { Err("CLI 工作目录必须是存在的绝对路径".into()) };
    }
    std::fs::create_dir_all(work).map_err(|_| "无法创建 CLI 工作目录")?;
    static NEXT: AtomicU64 = AtomicU64::new(0);
    loop {
        let dir = work.join(format!("cli-{}-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos(),
            NEXT.fetch_add(1, Ordering::Relaxed)));
        match std::fs::create_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err("无法创建 CLI 独立工作目录".into()),
        }
    }
}

pub async fn answer<F: FnMut(StreamEvent)>(
    config: &CliConfig, history: &[ChatMessage], request: &Request, work: &Path,
    provider_model: Option<&str>, mut emit: F,
) -> Result<String, String> {
    if !executable(&config.launcher, &["exe", "js", "mjs"]) {
        return Err("CLI 启动文件必须是存在的绝对路径（.exe、.js 或 .mjs）；不支持 shell、.cmd 或 .ps1".into());
    }
    if history.is_empty() || history.last().is_none_or(|m| m.role != "user") {
        return Err("CLI 会话必须以用户消息结束".into());
    }
    // Bound source data before serializing as JSON (which can expand escaping).
    if history.iter().try_fold(0usize, |n, m| n.checked_add(m.content.len())?
        .checked_add(if history.len() == 1 { 0 } else { m.role.len() }))
        .is_none_or(|n| n > MAX_PROMPT) { return Err("CLI 输入超过 512 KiB".into()); }
    let prompt = if history.len() == 1 { history[0].content.clone() } else {
        format!("Conversation transcript (JSON, oldest first; answer the last user message):\n{}",
            serde_json::to_string(history).map_err(|_| "CLI 会话编码失败")?)
    };
    if prompt.len() > MAX_PROMPT { return Err("CLI 输入超过 512 KiB".into()); }
    let js = Path::new(&config.launcher).extension().unwrap().to_string_lossy().to_ascii_lowercase() != "exe";
    let mut command = if js {
        if !config.node_path.is_empty() && !executable(&config.node_path, &["exe"]) {
            return Err("CLI Node 路径必须是存在的绝对 EXE 路径".into());
        }
        let mut cmd = Command::new(if config.node_path.is_empty() { "node.exe" } else { &config.node_path });
        cmd.arg(&config.launcher); cmd
    } else { Command::new(&config.launcher) };
    // Explicit config wins; an empty field inherits the AI endpoint's model.
    let model = if config.model.trim().is_empty() { provider_model.unwrap_or("").trim() } else { config.model.trim() };
    if !model.is_empty() { command.env("SELECT2AI_MODEL", model); }
    let args: Vec<String> = config.args.iter().map(|arg| arg.replace("{{model}}", model)).collect();
    let directory = directory(config, work)?;
    if config.working_directory.is_empty() { request.track_artifacts(&directory); }
    command.args(&args).current_dir(directory)
        .creation_flags(0x08000000).kill_on_drop(true)
        .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    emit(StreamEvent::Progress { stage: "启动 CLI 进程".into() });
    let mut child = command.spawn().map_err(|_| "CLI 启动失败，请检查启动文件与 Node 配置")?;
    let job = match Job::attach(&child) {
        Ok(job) => job,
        Err(_) => { let _ = child.kill().await; let _ = child.wait().await; return Err("CLI 进程树管理失败".into()); }
    };
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    emit(StreamEvent::Progress { stage: "发送输入并等待输出".into() });
    // These are borrowed futures, not detached tasks. Dropping the operation on
    // Stop/timeout closes every pipe before closing the owned Job and reaping.
    let operation = async {
        let write = async move {
            stdin.write_all(prompt.as_bytes()).await.map_err(|_| "CLI stdin 写入失败")?;
            stdin.shutdown().await.map_err(|_| "CLI stdin 关闭失败")?;
            drop(stdin);
            Ok::<_, String>(())
        };
        let read = async move {
            let mut text = String::new();
            let mut pending = Vec::new();
            let mut chunk = [0u8; 8192];
            let mut total = 0;
            loop {
                // A quiet CLI is alive but silent: report waiting/receiving phases
                // instead of letting the window look frozen. 2s ticks are cheap;
                // a cancelled pending read consumes nothing.
                let n = match tokio::time::timeout(Duration::from_secs(2), stdout.read(&mut chunk)).await {
                    Err(_) => {
                        emit(StreamEvent::Progress { stage: if total > 0 {
                            format!("接收输出 · 已收 {} KiB", total / 1024)
                        } else { "等待 CLI 输出".into() } });
                        continue;
                    }
                    Ok(result) => result.map_err(|_| "CLI stdout 读取失败")?,
                };
                if n == 0 { break; }
                total += n;
                if total > MAX_OUTPUT { return Err("CLI 输出超过 2 MiB".into()); }
                if total == n { emit(StreamEvent::Progress { stage: "接收输出".into() }); }
                pending.extend_from_slice(&chunk[..n]);
                let valid = match std::str::from_utf8(&pending) {
                    Ok(s) => s.len(),
                    Err(e) if e.error_len().is_none() => e.valid_up_to(),
                    Err(_) => return Err("CLI stdout 不是有效 UTF-8".into()),
                };
                if valid > 0 {
                    let delta = std::str::from_utf8(&pending[..valid]).unwrap();
                    text.push_str(delta);
                    emit(StreamEvent::Text { text: delta.into() });
                    pending.drain(..valid);
                }
            }
            if !pending.is_empty() { return Err("CLI stdout UTF-8 字符不完整".into()); }
            Ok(text)
        };
        let drain = async move {
            // Fixed-size storage regardless of diagnostic volume; never display it.
            let mut chunk = [0u8; 8192];
            while stderr.read(&mut chunk).await.map_err(|_| "CLI stderr 读取失败")? != 0 {}
            Ok::<_, String>(())
        };
        let wait = async { child.wait().await.map_err(|_| "CLI 退出状态读取失败".to_string()) };
        let (_, text, _, status) = tokio::try_join!(write, read, drain, wait)?;
        if !status.success() { return Err("CLI 非零退出；未完成的回答未写入历史".into()); }
        if text.trim().is_empty() { return Err("CLI 返回空回答".into()); }
        Ok(text)
    };
    let result = tokio::select! {
        result = tokio::time::timeout(Duration::from_secs(config.timeout_seconds.clamp(1, 600)), operation) =>
            result.unwrap_or_else(|_| Err("CLI 超时；进程已停止".into())),
        _ = request.cancelled() => Err("CLI 已停止".into()),
    };
    // Descendants may retain stdout/stderr even after their parent exits.
    drop(job);
    let _ = child.wait().await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pi::PiManager;
    use serde_json::{json, Value};

    fn message(role: &str, content: &str) -> ChatMessage {
        ChatMessage { role: role.into(), content: content.into() }
    }

    #[tokio::test]
    async fn public_stdio_contract() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let temp = std::env::temp_dir().join(format!("select2ai-cli-test-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&temp).unwrap();
        let mut config: CliConfig = serde_json::from_value(json!({
            "launcher": root.join("scripts/fixtures/cli-stdio.js")
        })).unwrap();
        assert_eq!(config.timeout_seconds, 120);
        assert!(config.args.is_empty() && config.node_path.is_empty() && config.working_directory.is_empty());
        config.timeout_seconds = 5;
        let manager = PiManager::default();
        let request = manager.reserve("cli", "contract").unwrap();
        let history = vec![message("user", "中文 {{prompt}} & | $ ` ' \"\\\n🙂")];
        let literals = vec!["".to_string(), "one two".into(), "\"asymmetric".into(), "tail\\".into(),
            "{{prompt}} & | $ ; > < %PATH%".into(), "中文🙂".into()];
        config.args = std::iter::once("echo".into()).chain(literals.clone()).collect();
        let first = answer(&config, &history, &request, &temp, None, |_| {}).await.unwrap();
        let first: Value = serde_json::from_str(&first).unwrap();
        assert_eq!(first["input"], history[0].content);
        assert_eq!(first["args"], json!(literals));
        assert!(Path::new(first["cwd"].as_str().unwrap()).starts_with(&temp));
        // Model contract: explicit config wins over the endpoint's model; an
        // empty field inherits it; neither set leaves {{model}} empty and the
        // environment variable unset.
        config.model = "cli-explicit".into();
        config.args = vec!["echo".into(), "--model={{model}}".into()];
        let explicit: Value = serde_json::from_str(&answer(&config, &history, &request, &temp, Some("endpoint-model"), |_| {}).await.unwrap()).unwrap();
        assert_eq!(explicit["args"], json!(["--model=cli-explicit"]));
        assert_eq!(explicit["model"], "cli-explicit");
        config.model.clear();
        let inherited: Value = serde_json::from_str(&answer(&config, &history, &request, &temp, Some("endpoint-model"), |_| {}).await.unwrap()).unwrap();
        assert_eq!(inherited["args"], json!(["--model=endpoint-model"]));
        assert_eq!(inherited["model"], "endpoint-model");
        let unset: Value = serde_json::from_str(&answer(&config, &history, &request, &temp, None, |_| {}).await.unwrap()).unwrap();
        assert_eq!(unset["args"], json!(["--model="]));
        assert!(unset["model"].is_null(), "no model configured anywhere leaves SELECT2AI_MODEL unset");
        config.args = std::iter::once("echo".into()).chain(literals.clone()).collect();
        let second = answer(&config, &history, &request, &temp, None, |_| {}).await.unwrap();
        let second: Value = serde_json::from_str(&second).unwrap();
        assert_ne!(first["cwd"], second["cwd"], "each invocation owns a unique directory");

        config.working_directory = temp.to_string_lossy().into_owned();
        let followup = vec![message("user", "first"), message("assistant", "prior answer"), message("user", "last 🙂")];
        let result = answer(&config, &followup, &request, &temp, None, |_| {}).await.unwrap();
        let result: Value = serde_json::from_str(&result).unwrap();
        assert_eq!(Path::new(result["cwd"].as_str().unwrap()), temp);
        let (label, transcript) = result["input"].as_str().unwrap().split_once('\n').unwrap();
        assert!(label.contains("JSON") && label.contains("last user"));
        assert_eq!(serde_json::from_str::<Value>(transcript).unwrap(), json!(followup));

        for (mode, expected) in [("split", "中文🙂"), ("stderr", "ok")] {
            config.args = vec![mode.into()];
            let mut preview = String::new();
            let text = answer(&config, &history, &request, &temp, None, |event| {
                if let StreamEvent::Text { text } = event { preview.push_str(&text); }
            }).await.unwrap();
            assert_eq!(text, expected); assert_eq!(preview, text);
        }
        for (mode, error) in [("invalid", "UTF-8"), ("truncated", "UTF-8"), ("empty", "空回答"),
            ("nonzero", "非零"), ("large", "2 MiB")] {
            config.args = vec![mode.into()];
            let error_text = answer(&config, &history, &request, &temp, None, |_| {}).await.unwrap_err();
            assert!(error_text.contains(error), "{mode}: {error_text}");
            assert!(!error_text.contains("PRIVATE_SECRET"));
        }
        config.args = vec!["early".into()];
        let big = vec![message("user", &"p".repeat(400 * 1024))];
        let output = answer(&config, &big, &request, &temp, None, |_| {}).await.unwrap();
        assert_eq!(output, format!("{}{}", "x".repeat(256 * 1024), 400 * 1024));
        let oversized = vec![message("user", &"p".repeat(MAX_PROMPT + 1))];
        assert!(answer(&config, &oversized, &request, &temp, None, |_| {}).await.unwrap_err().contains("512 KiB"));
        config.working_directory = "relative".into();
        assert!(answer(&config, &history, &request, &temp, None, |_| {}).await.unwrap_err().contains("工作目录"));
        config.working_directory.clear();
        for name in ["unsupported.cmd", "unsupported.ps1", "unsupported.txt"] {
            let path = temp.join(name); std::fs::write(&path, "never execute").unwrap();
            config.launcher = path.to_string_lossy().into_owned();
            assert!(answer(&config, &history, &request, &temp, None, |_| {}).await.unwrap_err().contains("启动文件"));
        }
        std::fs::remove_dir_all(temp).unwrap();
    }

    #[tokio::test]
    async fn stop_timeout_and_exited_parent_kill_owned_descendants() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let temp = std::env::temp_dir().join(format!("select2ai-cli-tree-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&temp).unwrap();
        let manager = PiManager::default();
        for (mode, cancel) in [("hang", true), ("hang", false), ("parent-exit", false)] {
            let record = temp.join(format!("{mode}-{cancel}.json"));
            let config: CliConfig = serde_json::from_value(json!({
                "launcher":root.join("scripts/fixtures/cli-stdio.js"),
                "args":[mode,record], "timeoutSeconds":if cancel { 5 } else { 1 }
            })).unwrap();
            let request = manager.reserve("tree", "tree-request").unwrap();
            let ready = std::sync::atomic::AtomicBool::new(false);
            let stop = async {
                if cancel {
                    tokio::time::timeout(Duration::from_secs(3), async {
                        while !ready.load(Ordering::SeqCst) { tokio::time::sleep(Duration::from_millis(10)).await; }
                    }).await.expect("fixture ready before Stop");
                    manager.cancel("tree-request");
                }
            };
            let history = vec![message("user", "tree")];
            let (result, _) = tokio::join!(answer(&config, &history, &request, &temp, None, |event| {
                if let StreamEvent::Text { .. } = event { ready.store(true, Ordering::SeqCst); }
            }), stop);
            assert!(result.unwrap_err().contains(if cancel { "已停止" } else { "超时" }));
            let record: Value = serde_json::from_str(&std::fs::read_to_string(record).unwrap()).unwrap();
            // Job termination is asynchronous: allow the OS to settle, but require
            // both fixture and inherited-pipe descendant to be dead before return.
            tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    let alive = ["pid", "descendant"].iter().any(|key| process_alive(record[key].as_u64().unwrap() as u32));
                    if !alive { break; }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }).await.expect("owned process tree survived Stop/timeout");
        }
        std::fs::remove_dir_all(temp).unwrap();
    }

    fn process_alive(pid: u32) -> bool {
        use windows::Win32::{Foundation::CloseHandle, System::Threading::*};
        unsafe {
            if let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
                let mut code = 0;
                let result = GetExitCodeProcess(handle, &mut code);
                let _ = CloseHandle(handle);
                result.is_ok() && code == 259
            } else { false }
        }
    }
}
