// OpenAI-compat streaming client — port of ai-service.ts.
// Endpoint is user-configured (config.json `aiProviders`); no defaults, no hardwired keys.

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};

/// Classify only the configured HTTP(S) URL host, without DNS lookups.
/// Public hostnames retain reqwest's existing system/environment proxy behavior.
pub fn endpoint_requires_direct_connection(endpoint: &str) -> Result<bool, String> {
    let valid_scheme = endpoint.split_once("://")
        .is_some_and(|(scheme, rest)| (scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
            && !rest.is_empty() && !rest.starts_with('/'));
    if !valid_scheme || endpoint.contains('\\') || endpoint.chars().any(|c| c.is_ascii_whitespace() || c.is_control()) {
        return Err("AI 端点必须为有效的 HTTP(S) URL".into());
    }
    let url = reqwest::Url::parse(endpoint).map_err(|_| "AI 端点 URL 无效")?;
    let local_ipv4 = |ip: std::net::Ipv4Addr| ip.is_loopback() || ip.is_private();
    match url.host() {
        Some(url::Host::Domain(host)) => {
            let host = host.strip_suffix('.').unwrap_or(host);
            Ok(host == "localhost" || host.ends_with(".localhost"))
        }
        Some(url::Host::Ipv4(ip)) => Ok(local_ipv4(ip)),
        Some(url::Host::Ipv6(ip)) => Ok(ip.is_loopback()
            || (ip.segments()[0] & 0xfe00) == 0xfc00
            || ip.to_ipv4_mapped().is_some_and(local_ipv4)),
        None => Err("AI 端点缺少主机名".into()),
    }
}

/// Apply AI endpoint routing without changing process-wide proxy settings.
/// Callers retain their timeout/TLS settings. Direct clients never follow redirects:
/// a local service must not redirect an unproxied request onto the public Internet.
/// Build a separate client per routing class; do not reuse a direct client for public URLs.
pub fn client_builder_for_endpoint(
    endpoint: &str,
    builder: reqwest::ClientBuilder,
) -> Result<reqwest::ClientBuilder, String> {
    if endpoint_requires_direct_connection(endpoint)? {
        Ok(builder.no_proxy().redirect(reqwest::redirect::Policy::none()))
    } else {
        Ok(builder)
    }
}

pub fn client_for_endpoint(endpoint: &str) -> Result<reqwest::Client, String> {
    client_builder_for_endpoint(endpoint, reqwest::Client::builder())?
        .build().map_err(|_| "无法初始化 AI 请求客户端".into())
}

#[cfg(test)]
mod endpoint_proxy_tests {
    use super::*;
    use std::{sync::Arc, time::Duration};

    #[test]
    fn ai_endpoint_address_classification() {
        for (endpoint, direct) in [
            ("http://localhost/v1", true), ("HTTPS://LOCALHOST:443/v1", true),
            ("http://api.localhost/v1", true), ("http://localhost./v1", true),
            ("http://api.localhost./v1", true), ("http://127.0.0.1:9000", true),
            ("http://127.255.255.254", true), ("http://127.1", true),
            ("http://2130706433", true), ("http://0x7f000001", true),
            ("http://10.0.0.0", true), ("http://10.255.255.255", true),
            ("http://172.16.0.0", true), ("http://172.31.255.255", true),
            ("http://192.168.0.0", true), ("http://192.168.255.255", true),
            ("http://[::1]:9000/v1", true), ("http://[fc00::]", true),
            ("http://[fdff:ffff::1]", true), ("http://[::ffff:127.0.0.1]", true),
            ("http://[::ffff:192.168.1.1]", true),
            ("https://api.example.com/v1", false), ("https://localhost.example.com", false),
            ("https://notlocalhost", false), ("https://localhost@public.example/v1", false),
            ("https://public.example/localhost/192.168.0.1", false),
            ("http://9.255.255.255", false), ("http://11.0.0.0", false),
            ("http://172.15.255.255", false), ("http://172.32.0.0", false),
            ("http://192.167.255.255", false), ("http://192.169.0.0", false),
            ("http://169.254.1.1", false), ("http://100.64.0.1", false),
            ("http://8.8.8.8", false), ("http://[fe80::1]", false),
            ("http://[2001:4860:4860::8888]", false), ("http://[::]", false),
            ("http://[::ffff:8.8.8.8]", false),
        ] {
            assert_eq!(endpoint_requires_direct_connection(endpoint).unwrap(), direct, "{endpoint}");
        }
        for endpoint in ["", "localhost:8000", "http:localhost", "http:///localhost", "http://", "file:///localhost", "ftp://localhost", "http://[::1", "http://localhost:bad", " http://localhost", "http://local\nhost", "http://localhost\\@public.example"] {
            assert!(endpoint_requires_direct_connection(endpoint).is_err(), "{endpoint:?}");
        }
    }

    fn server() -> Arc<tiny_http::Server> {
        Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap())
    }

    // Explicit per-client proxies make these fixtures independent of environment
    // and system proxy settings, with no process-global environment mutation.
    #[tokio::test]
    async fn ai_endpoint_client_routes_without_global_env() {
        for (host, direct) in [("127.0.0.1", true), ("localhost", true), ("api.localhost", true), ("public.invalid", false), ("localhost.public.invalid", false)] {
            let origin = server();
            let proxy = server();
            let origin_address = origin.server_addr().to_ip().unwrap();
            let endpoint = format!("http://{host}:{}/v1/models", origin_address.port());
            let selected = Arc::clone(if direct { &origin } else { &proxy });
            let worker = std::thread::spawn(move || {
                let request = selected.recv_timeout(Duration::from_secs(5)).unwrap().expect("routed request");
                request.respond(tiny_http::Response::from_string("fixture")).unwrap();
            });
            let builder = reqwest::Client::builder()
                .proxy(reqwest::Proxy::all(format!("http://{}", proxy.server_addr())).unwrap())
                .resolve(host, origin_address).timeout(Duration::from_secs(3));
            let response = client_builder_for_endpoint(&endpoint, builder).unwrap().build().unwrap()
                .get(&endpoint).send().await.unwrap();
            assert_eq!(response.text().await.unwrap(), "fixture", "{host}");
            worker.join().unwrap();
            let unused = if direct { &proxy } else { &origin };
            assert!(unused.recv_timeout(Duration::from_millis(50)).unwrap().is_none(), "wrong route: {host}");
        }
    }

    #[tokio::test]
    async fn ai_endpoint_direct_redirects_blocked_public_redirects_preserved() {
        for direct in [true, false] {
            let origin = server();
            let proxy = server();
            let redirect_target = server();
            let redirect_address = redirect_target.server_addr().to_ip().unwrap();
            let location = format!("http://public.invalid:{}/redirected", redirect_address.port());
            let endpoint = if direct { format!("http://{}/v1/models", origin.server_addr()) }
                else { "http://public.invalid/v1/models".to_owned() };
            let selected = Arc::clone(if direct { &origin } else { &proxy });
            let worker = std::thread::spawn(move || {
                let request = selected.recv_timeout(Duration::from_secs(5)).unwrap().expect("initial request");
                request.respond(tiny_http::Response::empty(302).with_header(
                    tiny_http::Header::from_bytes("Location", location.as_bytes()).unwrap())).unwrap();
                if !direct {
                    let next = selected.recv_timeout(Duration::from_secs(5)).unwrap().expect("public redirect preserved");
                    next.respond(tiny_http::Response::from_string("redirected")).unwrap();
                }
            });
            let builder = reqwest::Client::builder()
                .proxy(reqwest::Proxy::all(format!("http://{}", proxy.server_addr())).unwrap())
                .resolve("public.invalid", redirect_address).timeout(Duration::from_secs(3));
            let response = client_builder_for_endpoint(&endpoint, builder).unwrap().build().unwrap()
                .get(&endpoint).send().await.unwrap();
            assert_eq!(response.status().as_u16(), if direct { 302 } else { 200 });
            worker.join().unwrap();
            if direct {
                assert!(proxy.recv_timeout(Duration::from_millis(50)).unwrap().is_none(), "local redirect must not reach public proxy");
                assert!(redirect_target.recv_timeout(Duration::from_millis(50)).unwrap().is_none(), "local redirect must not reach public target");
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProvider {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default = "default_ui_locale")]
    pub ui_locale: String,
    #[serde(default = "default_actions")]
    pub action_items: Vec<ActionItem>,
    #[serde(default = "default_chat_hotkey")]
    pub chat_hotkey: String,
    #[serde(default = "default_action_hotkey")]
    pub action_hotkey: String,
    #[serde(default)]
    pub shortcuts: Vec<ShortcutBinding>,
    #[serde(default)]
    pub ai_providers: Vec<AiProvider>,
    #[serde(default)]
    pub default_provider_id: Option<String>,
    #[serde(default)]
    pub mcp_servers: Vec<crate::native_shared::McpServerConfig>,
    #[serde(default)]
    pub prompt_profiles: Vec<PromptProfile>,
    #[serde(default)]
    pub default_profile_id: Option<String>,
    #[serde(default)]
    pub auto_copy_chat_selection: bool,
    #[serde(default)]
    pub auto_copy_action_selection: bool,
    #[serde(default)]
    pub obsidian: Option<crate::native_shared::ObsidianConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshot: Option<ScreenshotConfig>,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self { ui_locale: default_ui_locale(), action_items: default_actions(), chat_hotkey: default_chat_hotkey(), action_hotkey: default_action_hotkey(), shortcuts: Vec::new(), ai_providers: vec![], default_provider_id: None, mcp_servers: vec![], prompt_profiles: vec![], default_profile_id: None, auto_copy_chat_selection: false, auto_copy_action_selection: false, obsidian: None, screenshot: None }
    }
}
fn default_ui_locale() -> String { "system".into() }
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutBinding {
    pub id: String,
    pub command: String,
    #[serde(default)]
    pub hotkey: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_id: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScreenshotMode {
    #[default]
    Local,
    Vision,
    TextAi,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VisionAdapter {
    #[default]
    General,
    QwenOcr,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ScreenshotConfig {
    pub enabled: bool,
    pub hotkey: String,
    pub language: String,
    pub provider_id: Option<String>,
    pub action_id: String,
    pub preview_before_save: bool,
    pub mode: ScreenshotMode,
    pub vision_adapter: VisionAdapter,
    pub allow_image_upload: bool,
    /// Explicit opt-in: existing custom templates keep receiving typeset text.
    pub skip_typesetting_for_ai: bool,
}

impl Default for ScreenshotConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            hotkey: "CommandOrControl+Shift+O".into(),
            language: "chi_sim+eng".into(),
            provider_id: None,
            action_id: String::new(),
            preview_before_save: false,
            mode: ScreenshotMode::Local,
            vision_adapter: VisionAdapter::General,
            allow_image_upload: false,
            skip_typesetting_for_ai: false,
        }
    }
}

fn default_chat_hotkey() -> String { "CommandOrControl+Shift+Space".into() }
fn default_action_hotkey() -> String { "CommandOrControl+Alt+Space".into() }

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptProfile {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default)]
    pub user_prompt_template: Option<String>,
    #[serde(default)]
    pub model_override: Option<String>,
    #[serde(default)]
    pub mcp_server_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pi: Option<crate::native_shared::PiConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opencode: Option<crate::native_shared::OpenCodeConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<crate::native_shared::CliConfig>,
    #[serde(default, skip_serializing_if = "ContextSources::is_empty")]
    pub context_sources: ContextSources,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub agent_loop: bool,
    #[serde(default)]
    pub action_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionItem {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub briefing: Option<String>,
    #[serde(default = "enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub is_built_in: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search_engine: Option<String>,
    #[serde(default)]
    pub mcp_server_ids: Vec<String>,
    #[serde(default)]
    pub mcp_retrieval: Option<Retrieval>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pi: Option<crate::native_shared::PiConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opencode: Option<crate::native_shared::OpenCodeConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<crate::native_shared::CliConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_answer: Option<Retrieval>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub obsidian_capture: Option<crate::native_shared::CaptureAction>,
    #[serde(default, skip_serializing_if = "ContextSources::is_empty")]
    pub context_sources: ContextSources,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub agent_loop: bool,
    /// Freeform actions carry no prompt template; the first turn is the user's
    /// typed instruction with the selection quoted as a reference block.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub freeform: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Retrieval {
    pub server_id: String,
    pub tool_name: String,
    pub arguments: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionContext {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_id: Option<String>,
    /// A text handoff binds the endpoint shown at confirmation, never its key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_target: Option<crate::native_shared::AiTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<PromptProfile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_snapshot: Option<ActionItem>,
    pub selected_text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub briefing: Option<String>,
    pub mcp_server_ids: Vec<String>,
    pub retrieval: Option<Retrieval>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pi: Option<crate::native_shared::PiConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opencode: Option<crate::native_shared::OpenCodeConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<crate::native_shared::CliConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_answer: Option<Retrieval>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub agent_loop: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ContextSources {
    #[serde(default)]
    pub selection: bool,
    #[serde(default)]
    pub surrounding: bool,
    #[serde(default)]
    pub session: bool,
    #[serde(default)]
    pub note: bool,
    #[serde(default)]
    pub attachment: bool,
}
impl ContextSources {
    pub fn is_empty(&self) -> bool { !self.selection && !self.surrounding && !self.session && !self.note && !self.attachment }
    pub fn selected(action: Option<&ActionItem>, profile: Option<&PromptProfile>) -> Self {
        action.map(|item| item.context_sources.clone()).filter(|sources| !sources.is_empty()).or_else(|| profile.map(|item| item.context_sources.clone())).unwrap_or_default()
    }
}

fn enabled() -> bool { true }

fn default_actions() -> Vec<ActionItem> {
    serde_json::from_value(serde_json::json!([
        {"id":"search", "name":"Search", "enabled":true, "isBuiltIn":true,
         "searchEngine":"google|https://www.google.com/search?q={{queryString}}"},
        {"id":"explain", "name":"Explain", "enabled":true, "isBuiltIn":false,
         "prompt":"选中内容：{{text}}\n\n语境：\n{{context}}\n\n请结合语境，用中文简明解释选中内容。优先依据语境判断人物、术语或指代；语境不足时明确说明。"},
        {"id":"translate", "name":"Translate", "enabled":true, "isBuiltIn":false,
         "prompt":"Translate the following into English (keep it if already English, improve fluency). Context is provided for accuracy.\n\nContext:\n{{context}}\n\nText to translate: {{text}}"}
    ])).unwrap()
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum StreamEvent {
    Text { text: String },
    Replace { text: String },
    Tool { name: String, status: String },
    Retrieval { status: String, text: String },
    /// Fixed, localizable phase labels only — never tool arguments or process IO.
    Progress { stage: String },
    ExecutionStatus { sequence: u64, phase: String, #[serde(rename="modelRound")] model_round: usize, label: String },
    Done,
    Error { error: String },
}


/// Render an action prompt template: `{{text}}` → selected text, `{{context}}` → context.
/// If the template has neither placeholder, selected text is appended (mirrors Electron).
pub fn render_prompt(template: Option<&str>, selected_text: &str, context_text: Option<&str>) -> String {
    match template {
        None => selected_text.to_string(),
        Some(t) => {
            // Replace template tokens once; never interpret tokens inside source text.
            let rendered = regex::Regex::new(r"\{\{(text|context)\}\}").unwrap()
                .replace_all(t, |captures: &regex::Captures| {
                    if &captures[1] == "text" { selected_text } else { context_text.unwrap_or("") }
                }).into_owned();
            if !t.contains("{{text}}") && !t.contains("{{context}}") {
                format!("{}\n\n{}", rendered, selected_text)
            } else {
                rendered
            }
        }
    }
}

/// Stream a chat completion; calls `on_event` per text delta.
/// Uses OpenAI `stream: true` SSE — `data: {...}` lines, terminated by `data: [DONE]`.
/// `messages` is the full history (OpenAI-format {role, content}); system prompt prepended if set.
pub async fn stream_answer<F: FnMut(StreamEvent)>(
    provider: &AiProvider,
    system_prompt: Option<&str>,
    messages: Vec<serde_json::Value>,
    mut on_event: F,
) -> Result<String, String> {
    let url = format!("{}/chat/completions", provider.base_url.trim_end_matches('/'));
    let api_key = provider.api_key.clone()
        .or_else(|| std::env::var("CLIPROXY_API_KEY").ok())
        .or_else(|| std::env::var("OPENAI_API_KEY").ok()).unwrap_or_default();
    let mut msgs = Vec::new();
    if let Some(system) = system_prompt { msgs.push(serde_json::json!({"role":"system","content":system})); }
    msgs.extend(messages);
    let body = serde_json::json!({"model":provider.model,"messages":msgs,"stream":true});
    let mut request = client_for_endpoint(&url)?.post(url).json(&body)
        .timeout(std::time::Duration::from_secs(120));
    if !api_key.is_empty() { request = request.bearer_auth(api_key); }
    let response = request.send().await.map_err(|e| format!("request failed: {e}"))?;
    if !response.status().is_success() { return Err(format!("HTTP {}", response.status())); }
    let round = parse_sse(response.bytes_stream(), &mut on_event).await?;
    if !round.calls.is_empty() { return Err("普通 API 会话未授权工具调用".into()); }
    Ok(round.text)
}

#[derive(Default, serde::Serialize)]
struct ToolFunction { name: String, arguments: String }

#[derive(serde::Serialize)]
struct ToolCall { id: String, r#type: String, function: ToolFunction }

#[derive(Default)]
struct ResponseRound { text: String, calls: std::collections::BTreeMap<usize, ToolCall> }

async fn parse_sse<S, E, F>(mut stream: S, mut on_event: F) -> Result<ResponseRound, String>
where
    S: futures_util::Stream<Item = Result<bytes::Bytes, E>> + Unpin,
    E: std::fmt::Display,
    F: FnMut(StreamEvent),
{
    let mut buf = Vec::new();
    let mut response = ResponseRound::default();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| format!("stream error: {}", e))?;
        buf.extend_from_slice(&bytes);
        while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let line: Vec<_> = buf.drain(..=pos).collect();
            let line = std::str::from_utf8(&line).map_err(|e| e.to_string())?.trim();
            if let Some(data) = line.strip_prefix("data:") {
                let data = data.trim();
                if data == "[DONE]" {
                    for call in response.calls.values() {
                        if call.id.is_empty() || call.function.name.is_empty() { return Err("工具调用缺少 ID 或名称".into()); }
                    }
                    return Ok(response);
                }
                let v: serde_json::Value = serde_json::from_str(data).map_err(|e| format!("Invalid AI stream: {e}"))?;
                if let Some(error) = v.get("error") { return Err(error.to_string()); }
                let delta = &v["choices"][0]["delta"];
                if let Some(text) = delta["content"].as_str() {
                    response.text.push_str(text);
                    on_event(StreamEvent::Text { text:text.into() });
                }
                if let Some(calls) = delta["tool_calls"].as_array() {
                    for fragment in calls {
                        let index = fragment["index"].as_u64().ok_or("Tool call missing index")? as usize;
                        let call = response.calls.entry(index).or_insert_with(|| ToolCall { id:String::new(), r#type:"function".into(), function:ToolFunction::default() });
                        if let Some(id) = fragment["id"].as_str() { call.id.push_str(id); }
                        if let Some(name) = fragment["function"]["name"].as_str() { call.function.name.push_str(name); }
                        if let Some(args) = fragment["function"]["arguments"].as_str() { call.function.arguments.push_str(args); }
                    }
                }
            }
        }
    }
    Err("AI 流意外结束，未收到 [DONE]".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn action_template_preserves_literal_tokens_inside_selection_and_context() {
        assert_eq!(render_prompt(Some("{{text}} / {{context}} / {{text}}"), "原文 {{context}} $1", Some("语境 {{text}}")),
            "原文 {{context}} $1 / 语境 {{text}} / 原文 {{context}} $1");
        assert_eq!(render_prompt(Some("Explain"), "选区", None), "Explain\n\n选区");
        assert_eq!(render_prompt(None, "选区", Some("语境")), "选区");
    }
}
