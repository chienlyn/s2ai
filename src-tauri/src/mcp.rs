// MCP client — HTTP (streamable-http) transport, JSON-RPC 2.0.
// Port of mcp-manager.ts. stdio transport is deferred (spawned child processes
// need per-platform plumbing; the HTTP transport covers remote servers and most
// local servers that bind a port). Tool definitions are fetched lazily and cached.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// 'stdio' | 'sse' | 'http' — only 'sse'/'http' implemented here
    pub transport: String,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Option<Vec<String>>,
    #[serde(default)]
    pub env: Option<std::collections::HashMap<String, String>>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: Option<std::collections::HashMap<String, String>>,
}

fn default_true() -> bool { true }

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTool {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

static RPC_ID: AtomicU64 = AtomicU64::new(1);

fn next_id() -> u64 { RPC_ID.fetch_add(1, Ordering::SeqCst) }

pub struct McpClient {
    base: String,
    client: reqwest::Client,
    /// session id assigned by the server on initialize (streamable-http)
    session_id: Mutex<Option<String>>,
}

impl McpClient {
    pub fn new(cfg: McpServerConfig) -> Result<Self, String> {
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
        Ok(Self { base, client, session_id: Mutex::new(None) })
    }

    async fn rpc(&self, method: &str, params: Value) -> Result<Value, String> {
        let body = json!({
            "jsonrpc": "2.0",
            "id": next_id(),
            "method": method,
            "params": params,
        });
        let mut req = self.client.post(&self.base).json(&body);
        if let Some(sid) = self.session_id.lock().unwrap().as_ref() {
            req = req.header("mcp-session-id", sid.clone());
        }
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
        let mut req = self.client.post(&self.base).json(&body);
        if let Some(sid) = self.session_id.lock().unwrap().as_ref() {
            req = req.header("mcp-session-id", sid.clone());
        }
        let _ = req.send().await;
        Ok(())
    }

    pub async fn initialize(&self) -> Result<(), String> {
        self.rpc(
            "initialize",
            json!({
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "select2ai", "version": "0.1.0" }
            }),
        )
        .await?;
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
}

impl McpManager {
    pub fn new(servers: Vec<McpServerConfig>) -> Self {
        Self { servers: Mutex::new(servers), clients: Mutex::new(std::collections::HashMap::new()) }
    }

    pub fn update_servers(&self, servers: Vec<McpServerConfig>) {
        // URL, headers and other connection details may have changed.
        self.clients.lock().unwrap().clear();
        *self.servers.lock().unwrap() = servers;
    }

    /// Connect (or reuse) a server and return (client, tools).
    async fn ensure(&self, server_id: &str) -> Result<(std::sync::Arc<McpClient>, Vec<McpTool>), String> {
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
        if cfg.transport == "stdio" {
            return Err("stdio transport not yet implemented in Tauri build".into());
        }
        let client = std::sync::Arc::new(McpClient::new(cfg)?);
        client.initialize().await?;
        let tools = client.list_tools().await?;
        self.clients
            .lock()
            .unwrap()
            .insert(server_id.to_string(), (client.clone(), tools.clone()));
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
                if out.iter().any(|(_, t): &(String, McpTool)| t.name == tool.name) {
                    return Err(format!("MCP 工具重名：{}；请取消其中一个服务器关联", tool.name));
                }
                out.push((id.clone(), tool));
            }
        }
        Ok(out)
    }
}
