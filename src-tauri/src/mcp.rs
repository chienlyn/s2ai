// MCP client — streamable HTTP and owned stdio subprocesses, JSON-RPC 2.0.

use serde::Serialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

struct Stdio {
    _child: tokio::process::Child,
    _job: crate::native_process::Job,
    input: tokio::process::ChildStdin,
    output: BufReader<tokio::process::ChildStdout>,
    diagnostics: tokio::task::JoinHandle<()>,
}
impl Drop for Stdio {
    fn drop(&mut self) { self.diagnostics.abort(); }
}
impl Stdio {
    fn spawn(cfg: &McpServerConfig) -> Result<Self, String> {
        let executable = cfg.command.as_deref().filter(|s| !s.trim().is_empty()).ok_or("stdio MCP 缺少启动程序")?;
        let mut cmd = tokio::process::Command::new(executable);
        if let Some(args) = &cfg.args { cmd.args(args); }
        if let Some(env) = &cfg.env { cmd.envs(env); }
        let mut child = cmd.creation_flags(0x08000000).kill_on_drop(true)
            .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped()).spawn().map_err(|e| format!("MCP 启动失败：{e}"))?;
        let job = crate::native_process::Job::attach(&child)?;
        let input = child.stdin.take().unwrap();
        let output = BufReader::new(child.stdout.take().unwrap());
        let mut stderr = child.stderr.take().unwrap();
        // Drain without retaining/logging potentially sensitive server diagnostics.
        let diagnostics = tokio::spawn(async move { let mut buffer = [0u8; 2048]; while let Ok(n) = stderr.read(&mut buffer).await { if n == 0 { break; } } });
        Ok(Self { _child:child,_job:job,input,output,diagnostics })
    }
    async fn send(&mut self, body: &Value) -> Result<(), String> {
        self.input.write_all(format!("{body}\n").as_bytes()).await.map_err(|e| e.to_string())?;
        self.input.flush().await.map_err(|e| e.to_string())
    }
    async fn rpc(&mut self, body: Value) -> Result<Value, String> {
        self.send(&body).await?;
        loop {
            let mut line = Vec::new();
            let n = (&mut self.output).take(2*1024*1024+1).read_until(b'\n',&mut line).await.map_err(|e| e.to_string())?;
            if n == 0 { return Err("MCP 进程已退出".into()); }
            if line.len() > 2*1024*1024 || line.last() != Some(&b'\n') { return Err("MCP 记录超过 2 MiB 或缺少换行".into()); }
            let record:Value = serde_json::from_slice(&line).map_err(|_| "MCP 返回无效 JSON")?;
            if record.get("method").is_some() {
                if let Some(id) = record.get("id") {
                    self.send(&json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Client interaction not supported"}})).await?;
                }
                continue;
            }
            if record["id"] != body["id"] { continue; }
            if let Some(error) = record.get("error") { return Err(format!("MCP RPC 失败：{error}")); }
            return record.get("result").cloned().ok_or("MCP 响应缺少 result".into());
        }
    }
}

pub use crate::native_shared::McpServerConfig;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTool {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    pub title: Option<String>,
    pub output_schema: Option<Value>,
    pub annotations: Option<Value>,
}

static RPC_ID: AtomicU64 = AtomicU64::new(1);

fn next_id() -> u64 { RPC_ID.fetch_add(1, Ordering::SeqCst) }

pub struct McpClient {
    stdio: Option<tokio::sync::Mutex<Option<Stdio>>>,
    base: String,
    client: reqwest::Client,
    /// session id assigned by the server on initialize (streamable-http)
    session_id: Mutex<Option<String>>,
    protocol_version: Mutex<Option<String>>,
}

impl McpClient {
    pub fn new(cfg: McpServerConfig) -> Result<Self, String> {
        if cfg.transport == "stdio" {
            return Ok(Self { stdio:Some(tokio::sync::Mutex::new(Some(Stdio::spawn(&cfg)?))),base:String::new(),client:reqwest::Client::new(),session_id:Mutex::new(None),protocol_version:Mutex::new(None) });
        }
        let base = cfg.url.clone().ok_or("mcp server needs 'url'")?;
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            reqwest::header::CONTENT_TYPE,
            "application/json".parse().unwrap(),
        );
        // streamable-http requires accepting both json and event-stream
        headers.insert(
            reqwest::header::ACCEPT,
            "application/json, text/event-stream".parse().unwrap(),
        );
        if let Some(extra) = &cfg.headers {
            for (k, v) in extra {
                if let (Ok(name), Ok(val)) = (
                    k.parse::<reqwest::header::HeaderName>(),
                    v.parse::<reqwest::header::HeaderValue>(),
                ) {
                    headers.insert(name, val);
                }
            }
        }
        let client = reqwest::Client::builder()
            .default_headers(headers)
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self { stdio:None, base, client, session_id: Mutex::new(None),protocol_version:Mutex::new(None) })
    }

    async fn rpc(&self, method: &str, params: Value) -> Result<Value, String> {
        let body = json!({
            "jsonrpc": "2.0",
            "id": next_id(),
            "method": method,
            "params": params,
        });
        if let Some(stdio) = &self.stdio {
            let mut slot = stdio.lock().await;
            let connection = slot.as_mut().ok_or("MCP 连接已关闭，请重试")?;
            let result = tokio::time::timeout(std::time::Duration::from_secs(120), connection.rpc(body)).await
                .unwrap_or_else(|_| Err("MCP 请求超时，进程已停止".into()));
            if result.is_err() { slot.take(); }
            return result;
        }
        let mut req = self.client.post(&self.base).json(&body);
        if let Some(sid) = self.session_id.lock().unwrap().as_ref() {
            req = req.header("mcp-session-id", sid.clone());
        }
        if let Some(version)=self.protocol_version.lock().unwrap().as_ref(){req=req.header("MCP-Protocol-Version",version);}
        let resp = req.send().await.map_err(|e| format!("mcp {}: {}", method, e))?;

        // capture session id from initialize response headers
        if method == "initialize" {
            if let Some(sid) = resp.headers().get("mcp-session-id") {
                if let Ok(s) = sid.to_str() {
                    *self.session_id.lock().unwrap() = Some(s.to_string());
                }
            }
        }

        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(format!("mcp {}: HTTP {}: {}", method, status, text.chars().take(200).collect::<String>()));
        }
        let text = resp.text().await.map_err(|e| e.to_string())?;
        // streamable-http may return SSE — take the `data:` payload of the last event
        let payload = if text.starts_with("event:") || text.contains("\ndata:") {
            text.lines()
                .filter_map(|l| l.strip_prefix("data:").map(str::trim))
                .last()
                .unwrap_or(&text)
                .to_string()
        } else {
            text
        };
        let v: Value = serde_json::from_str(&payload).map_err(|e| format!("mcp {}: bad json: {}", method, e))?;
        if let Some(err) = v.get("error") {
            return Err(format!("mcp {}: {}", method, err));
        }
        Ok(v.get("result").cloned().unwrap_or(Value::Null))
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let body = json!({ "jsonrpc": "2.0", "method": method, "params": params });
        if let Some(stdio) = &self.stdio {
            let mut slot = stdio.lock().await;
            let connection = slot.as_mut().ok_or("MCP 连接已关闭")?;
            return tokio::time::timeout(std::time::Duration::from_secs(10),connection.send(&body)).await.map_err(|_| "MCP 通知超时")?;
        }
        let mut req = self.client.post(&self.base).json(&body);
        if let Some(sid) = self.session_id.lock().unwrap().as_ref() {
            req = req.header("mcp-session-id", sid.clone());
        }
        if let Some(version)=self.protocol_version.lock().unwrap().as_ref(){req=req.header("MCP-Protocol-Version",version);}
        let _ = req.send().await;
        Ok(())
    }

    pub async fn initialize(&self) -> Result<(), String> {
        let initialized=self.rpc(
            "initialize",
            json!({
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": { "name": "s2ai", "version": env!("CARGO_PKG_VERSION") }
            }),
        )
        .await?;
        let version=initialized["protocolVersion"].as_str().ok_or("MCP服务器缺少协商版本")?;
        if !["2024-11-05","2025-03-26","2025-06-18"].contains(&version){return Err("MCP服务器协议版本不受支持".into());}
        *self.protocol_version.lock().unwrap()=Some(version.into());
        self.notify("notifications/initialized", json!({})).await?;
        Ok(())
    }

    pub async fn list_tools(&self) -> Result<Vec<McpTool>, String> {
        let result = self.rpc("tools/list", json!({})).await?;
        let tools = result
            .get("tools")
            .and_then(|t| t.as_array())
            .cloned()
            .unwrap_or_default();
        Ok(tools
            .iter()
            .filter_map(|t| {
                Some(McpTool {
                    name: t.get("name")?.as_str()?.to_string(),
                    description: t.get("description").and_then(|d| d.as_str()).unwrap_or("").to_string(),
                    input_schema: t.get("inputSchema").cloned().unwrap_or(json!({"type":"object"})),
                    title: t.get("title").and_then(Value::as_str).map(str::to_owned),
                    output_schema: t.get("outputSchema").cloned(),
                    annotations: t.get("annotations").cloned(),
                })
            })
            .collect())
    }

    pub async fn call_tool(&self, name: &str, args: Value) -> Result<Value, String> {
        self.rpc("tools/call", json!({ "name": name, "arguments": args })).await
    }
}

/// Pool of connected MCP clients — mirrors McpManager's lazy-connect behaviour.
pub struct McpManager {
    servers: Mutex<Vec<McpServerConfig>>,
    clients: Mutex<std::collections::HashMap<String, (std::sync::Arc<McpClient>, Vec<McpTool>)>>,
    generation: std::sync::atomic::AtomicU64,
}

impl McpManager {
    pub fn new(servers: Vec<McpServerConfig>) -> Self {
        Self { servers: Mutex::new(servers), clients: Mutex::new(std::collections::HashMap::new()), generation: std::sync::atomic::AtomicU64::new(0) }
    }

    pub fn update_servers(&self, servers: Vec<McpServerConfig>) {
        let mut current = self.servers.lock().unwrap();
        if serde_json::to_value(&*current).ok() == serde_json::to_value(&servers).ok() { return; }
        self.generation.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        *current = servers;
        self.clients.lock().unwrap().clear();
    }
    pub fn release_idle(&self) { self.clients.lock().unwrap().clear(); }
    pub fn result_mapping(&self, server: &str, tool: &str) -> Option<crate::agent_loop::ResultMapping> {
        self.servers.lock().unwrap().iter().find(|s| s.id == server).and_then(|s| s.result_mappings.get(tool)).cloned()
    }

    /// Connect (or reuse) a server and return (client, tools).
    async fn ensure(&self, server_id: &str) -> Result<(std::sync::Arc<McpClient>, Vec<McpTool>), String> {
        let generation = self.generation.load(std::sync::atomic::Ordering::SeqCst);
        if let Some((c, tools)) = self.clients.lock().unwrap().get(server_id) {
            return Ok((c.clone(), tools.clone()));
        }
        let cfg = self
            .servers
            .lock()
            .unwrap()
            .iter()
            .find(|s| s.id == server_id && s.enabled)
            .cloned()
            .ok_or(format!("mcp server '{}' not found or disabled", server_id))?;
        let client = std::sync::Arc::new(McpClient::new(cfg)?);
        client.initialize().await?;
        let tools = client.list_tools().await?;
        let mut clients = self.clients.lock().unwrap();
        if self.generation.load(std::sync::atomic::Ordering::SeqCst) == generation {
            clients.insert(server_id.to_string(), (client.clone(), tools.clone()));
        }
        Ok((client, tools))
    }

    /// Connect (or reuse) a server and return its tools.
    pub async fn get_tools(&self, server_id: &str) -> Result<Vec<McpTool>, String> {
        self.ensure(server_id).await.map(|(_, t)| t)
    }

    /// Call a tool on an already-connected server (connects if needed).
    pub async fn call_tool(&self, server_id: &str, name: &str, args: Value) -> Result<Value, String> {
        let (client, _) = self.ensure(server_id).await?;
        client.call_tool(name, args).await
    }

    /// Only explicit associations are exposed; fail visibly on broken associations.
    pub async fn merged_tools(&self, server_ids: &[String]) -> Result<Vec<(String, McpTool)>, String> {
        let mut out = Vec::new();
        for id in server_ids {
            for tool in self.get_tools(id).await.map_err(|e| format!("MCP {id}: {e}"))? {
                out.push((id.clone(), tool));
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn stdio_direct_answer_errors_and_owned_cleanup() {
        let root=std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let log=root.join(".amp/in").join(format!("mcp-stdio-{}.jsonl",std::process::id()));
        std::fs::create_dir_all(log.parent().unwrap()).unwrap();
        let cfg:McpServerConfig=serde_json::from_value(json!({"id":"user-fixture","name":"fixture","transport":"stdio","command":"node.exe","args":[root.join("tests/fixtures/mcp-stdio.js")],"env":{"FIXTURE_LOG":log}})).unwrap();
        let target:crate::ai::Retrieval=serde_json::from_value(json!({"serverId":"user-fixture","toolName":"search","arguments":{"query":"{{prompt}}"}})).unwrap();
        for message in ["中文 \"quoted\"\n{{prompt}} & | $", "stdio-auth-error","stdio-malformed","stdio-exit","stdio-rpc-error","stdio-hang"] {
            let manager=McpManager::new(vec![cfg.clone()]);
            let history=vec![crate::session::ChatMessage {role:"user".into(),content:message.into()}];
            let future=crate::ai_mcp::direct_answer(&target,&history,&manager,|_|{});
            if message=="stdio-hang" {
                assert!(tokio::time::timeout(std::time::Duration::from_millis(700),future).await.is_err());
            } else {
                let result=future.await;
                if message.starts_with("中文") { let answer=result.unwrap();assert!(answer.contains("夹具回答"));assert!(answer.contains("https://example.org/evidence"));assert!(answer.contains("参考资源")); }
                else {assert!(result.is_err(),"{message}");}
            }
            drop(manager);
        }
        let records=std::fs::read_to_string(&log).unwrap();
        assert!(records.lines().filter_map(|s|serde_json::from_str::<Value>(s).ok()).any(|r|r["id"]=="unsupported-dialog" && r["error"]["code"]==-32601));
        for line in records.lines() {
            let r:Value=serde_json::from_str(line).unwrap();
            for key in ["pid","descendant"] {
                if let Some(pid)=r[key].as_u64() {
                    use windows::Win32::{Foundation::CloseHandle,System::Threading::*};
                    for attempt in 0..20 {
                        let active=unsafe {if let Ok(h)=OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION,false,pid as u32){let mut code=0;let _=GetExitCodeProcess(h,&mut code);let _=CloseHandle(h);code==259}else{false}};
                        if !active {break;}
                        assert!(attempt<19,"MCP owned process {pid} survived");
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                }
            }
        }
        std::fs::remove_file(log).unwrap();
    }
}
