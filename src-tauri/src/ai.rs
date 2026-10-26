// OpenAI-compat streaming client — port of ai-service.ts.
// Endpoint is user-configured (config.json `aiProviders`); no defaults, no hardwired keys.

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};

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
    #[serde(default = "default_actions")]
    pub action_items: Vec<ActionItem>,
    #[serde(default = "default_chat_hotkey")]
    pub chat_hotkey: String,
    #[serde(default = "default_action_hotkey")]
    pub action_hotkey: String,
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
        Self { action_items: default_actions(), chat_hotkey: default_chat_hotkey(), action_hotkey: default_action_hotkey(), ai_providers: vec![], default_provider_id: None, mcp_servers: vec![], prompt_profiles: vec![], default_profile_id: None, auto_copy_chat_selection: false, auto_copy_action_selection: false, obsidian: None, screenshot: None }
    }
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
    let mut request = reqwest::Client::new().post(url).json(&body)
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
