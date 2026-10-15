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
    #[serde(default)]
    pub ai_providers: Vec<AiProvider>,
    #[serde(default)]
    pub default_provider_id: Option<String>,
    #[serde(default)]
    pub mcp_servers: Vec<crate::mcp::McpServerConfig>,
    #[serde(default)]
    pub obsidian: Option<crate::obsidian::ObsidianConfig>,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self { action_items: default_actions(), chat_hotkey: default_chat_hotkey(), ai_providers: vec![], default_provider_id: None, mcp_servers: vec![], obsidian: None }
    }
}

fn default_chat_hotkey() -> String { "CommandOrControl+Shift+Space".into() }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionItem {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default = "enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub is_built_in: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search_engine: Option<String>,
}

fn enabled() -> bool { true }

fn default_actions() -> Vec<ActionItem> {
    serde_json::from_value(serde_json::json!([
        {"id":"copy", "name":"Copy", "enabled":true, "isBuiltIn":true},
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
    on_event: F,
) -> Result<String, String> {
    let base = provider.base_url.trim_end_matches('/');
    let url = format!("{}/chat/completions", base);
    let api_key = provider
        .api_key
        .clone()
        .or_else(|| std::env::var("CLIPROXY_API_KEY").ok())
        .or_else(|| std::env::var("OPENAI_API_KEY").ok())
        .unwrap_or_else(|| "no-key".into());

    let mut msgs = Vec::new();
    if let Some(sys) = system_prompt {
        msgs.push(serde_json::json!({ "role": "system", "content": sys }));
    }
    msgs.extend(messages);

    let body = serde_json::json!({
        "model": provider.model,
        "messages": msgs,
        "stream": true,
    });

    let client = reqwest::Client::new();
    let mut req = client.post(&url).json(&body);
    if !api_key.is_empty() && api_key != "no-key" {
        req = req.header("Authorization", format!("Bearer {}", api_key));
    }
    let resp = req.send().await.map_err(|e| format!("request failed: {}", e))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("HTTP {}: {}", status, &text[..text.len().min(300)]));
    }

    parse_sse(resp.bytes_stream(), on_event).await
}

async fn parse_sse<S, E, F>(mut stream: S, mut on_event: F) -> Result<String, String>
where
    S: futures_util::Stream<Item = Result<bytes::Bytes, E>> + Unpin,
    E: std::fmt::Display,
    F: FnMut(StreamEvent),
{
    let mut buf = String::new();
    let mut full = String::new();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| format!("stream error: {}", e))?;
        buf.push_str(&String::from_utf8_lossy(&bytes));
        while let Some(pos) = buf.find("\n\n") {
            let frame = buf[..pos].to_string();
            buf = buf[pos + 2..].to_string();
            for line in frame.lines() {
                let line = line.trim();
                if let Some(data) = line.strip_prefix("data:") {
                    let data = data.trim();
                    if data == "[DONE]" {
                        on_event(StreamEvent::Done);
                        return Ok(full);
                    }
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(data) {
                        if let Some(delta) = v
                            .get("choices")
                            .and_then(|c| c.get(0))
                            .and_then(|c| c.get("delta"))
                            .and_then(|d| d.get("content"))
                            .and_then(|c| c.as_str())
                        {
                            full.push_str(delta);
                            on_event(StreamEvent::Text { text: delta.to_string() });
                        }
                    }
                }
            }
        }
    }
    on_event(StreamEvent::Done);
    Ok(full)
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
