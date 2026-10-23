// Obsidian output — port of obsidian-service.ts.
// Web Clipper template syntax: {{var}}, {{var|split:", "|wikilink|join:", "}},
// {{"prompt"}} AI blocks, {{related}} vault wikilinks.
// Prototype scope: template render + safe file write. Vault alias index ({{related}})
// and AI {{""}} blocks are wired but degrade to empty strings until vault-index/ai-runner
// are connected.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CaptureFormat {
    Plain,
    #[default]
    Quote,
}

fn default_legacy_folder() -> String {
    "Clippings/AI".into()
}
fn default_capture_note() -> String {
    "quotes.md".into()
}
fn default_session_folder() -> String {
    "AI/Sessions".into()
}
fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObsidianConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub vault_path: String,
    #[serde(default = "default_legacy_folder")]
    pub default_folder: String,
    #[serde(default)]
    pub template: String,
    #[serde(default)]
    pub auto_suggest_tags: bool,
    #[serde(default)]
    pub index_folders: Vec<String>,
    #[serde(default)]
    pub exclude_folders: Vec<String>,
    #[serde(default)]
    pub alias_keys: Vec<String>,
    #[serde(default = "default_capture_note")]
    pub capture_note_path: String,
    #[serde(default)]
    pub capture_format: CaptureFormat,
    #[serde(default = "yes")]
    pub create_if_missing: bool,
    #[serde(default)]
    pub create_parent_folders: bool,
    #[serde(default = "yes")]
    pub include_source_title: bool,
    #[serde(default = "yes")]
    pub include_source_link: bool,
    #[serde(default = "yes")]
    pub include_timestamp: bool,
    #[serde(default = "default_session_folder")]
    pub session_folder: String,
}

impl Default for ObsidianConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            vault_path: String::new(),
            default_folder: default_legacy_folder(),
            template: String::new(),
            auto_suggest_tags: true,
            index_folders: vec![],
            exclude_folders: vec![],
            alias_keys: vec!["aliases".into()],
            capture_note_path: default_capture_note(),
            capture_format: CaptureFormat::Quote,
            create_if_missing: true,
            create_parent_folders: false,
            include_source_title: true,
            include_source_link: true,
            include_timestamp: true,
            session_folder: default_session_folder(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavePayload {
    pub title: String,
    pub source: String,
    pub answer: String,
    #[serde(default)]
    pub tags: Vec<String>,
    pub session_id: String,
    #[serde(default)]
    pub context: Option<String>,
}

/// Render the template with static vars + filter chains. `ai_blocks` are the results
/// of each {{"..."}} prompt evaluated by the caller (ordered); `related` is the list of
/// vault note names the caller resolved (ordered by match strength).
pub fn render_template(
    template: &str,
    payload: &SavePayload,
    date: &str,
    ai_results: &[String],
    related: &[String],
) -> String {
    let mut out = template.to_string();

    // 1) {{"prompt"}} AI blocks — caller pre-evaluated; substitute in order.
    let re_ai = regex::Regex::new(r#"\{\{"([\s\S]*?)"\}\}"#).unwrap();
    let mut idx = 0;
    out = re_ai
        .replace_all(&out.clone(), |caps: &regex::Captures| {
            let before = &out[..caps.get(0).unwrap().start()];
            let first_dash = before.find("---");
            let in_frontmatter = first_dash
                .map(|d| !before[d + 3..].contains("---"))
                .unwrap_or(false);
            let mut text = ai_results.get(idx).cloned().unwrap_or_default();
            idx += 1;
            if in_frontmatter {
                text = text
                    .replace('\n', " ")
                    .replace(['"', '\\'], "")
                    .chars()
                    .take(200)
                    .collect();
                if text.chars().any(|c| ":#[]{}>|*&!%@`".contains(c)) {
                    text = format!("\"{}\"", text);
                }
            }
            text
        })
        .to_string();

    // 2) static {{var|filters}}
    let value_of = |base: &str| -> Vec<String> {
        match base {
            "title" => vec![payload.title.clone()],
            "source" | "content" => vec![payload.source.clone()],
            "answer" => vec![payload.answer.clone()],
            "date" | "created" => vec![date.to_string()],
            "sessionId" => vec![payload.session_id.clone()],
            "related" => related.to_vec(),
            "tags" => {
                if payload.tags.is_empty() {
                    vec![]
                } else {
                    vec![format!(", {}", payload.tags.iter().map(|t| t.trim_start_matches('#')).collect::<Vec<_>>().join(", "))]
                }
            }
            _ => vec![],
        }
    };
    let apply_filter = |v: Vec<String>, f: &str| -> Vec<String> {
        let re = regex::Regex::new(r#"^(\w+)(?::\s*"(.*)")?$"#).unwrap();
        let caps = match re.captures(f) {
            Some(c) => c,
            None => return v,
        };
        let name = caps.get(1).unwrap().as_str();
        let arg = caps.get(2).map(|m| m.as_str());
        match name {
            "split" => v
                .into_iter()
                .flat_map(|s| {
                    if s.is_empty() { vec![] } else { s.split(arg.unwrap_or(",")).map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect() }
                })
                .collect(),
            "wikilink" => v.into_iter().filter(|s| !s.is_empty()).map(|s| format!("[[{}]]", s)).collect(),
            "join" => vec![v.into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(arg.unwrap_or(", "))],
            _ => v,
        }
    };
    let re_var = regex::Regex::new(r#"\{\{\s*([^{}]+?)\s*\}\}"#).unwrap();
    out = re_var
        .replace_all(&out, |caps: &regex::Captures| {
            let expr = caps.get(1).unwrap().as_str();
            let mut parts = expr.split('|').map(|s| s.trim());
            let base = parts.next().unwrap_or("");
            let mut v = value_of(base);
            for f in parts {
                v = apply_filter(v, f);
            }
            v.join(", ")
        })
        .to_string();
    out
}

/// Extract `title:` from YAML frontmatter (first --- block).
fn extract_frontmatter_title(md: &str) -> Option<String> {
    let re = regex::Regex::new(r"(?s)^---\n(.*?)\n---").unwrap();
    let fm = re.captures(md)?.get(1)?.as_str();
    let t = regex::Regex::new(r"(?m)^title:\s*(.+)$").unwrap().captures(fm)?.get(1)?.as_str();
    let t = t.trim().trim_matches(|c| c == '"' || c == '\'');
    if t.is_empty() { None } else { Some(t.to_string()) }
}

/// First `# ` heading in the body (after frontmatter).
fn extract_body_h1(md: &str) -> Option<String> {
    let body = regex::Regex::new(r"(?s)^---\n.*?\n---\n?").unwrap().replace(md, "");
    regex::Regex::new(r"(?m)^# +(.+?)\s*$")
        .unwrap()
        .captures(&body)
        .and_then(|c| c.get(1).map(|m| m.as_str().trim().to_string()))
        .filter(|s| !s.is_empty())
}

/// Save payload to vault. Mirrors save(): resolve dir, render, pick title, write file.
pub fn save(
    cfg: &ObsidianConfig,
    payload: &SavePayload,
    ai_results: &[String],
    related: &[String],
) -> Result<PathBuf, String> {
    if !cfg.enabled {
        return Err("Obsidian integration disabled".into());
    }
    if cfg.vault_path.is_empty() {
        return Err("Obsidian vaultPath not configured".into());
    }
    // Legacy templates keep their rendering, but no longer bypass confinement or
    // overwrite a same-title note. Absolute folders require an explicit migration.
    crate::obsidian_write::validate_relative(&cfg.default_folder, false)
        .map_err(|e| format!("旧 defaultFolder 需要改为 vault 内相对路径：{e}"))?;

    let date = chrono_lite_today();
    let rendered = render_template(&cfg.template, payload, &date, ai_results, related);

    let final_title = extract_frontmatter_title(&rendered)
        .or_else(|| extract_body_h1(&rendered))
        .unwrap_or_else(|| payload.title.clone());
    let safe_title: String = final_title
        .chars()
        .filter(|c| !"\\/:*?\"<>|".contains(*c))
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(80)
        .collect();
    let safe_title = if safe_title.is_empty() {
        format!("session-{}", payload.session_id)
    } else {
        safe_title
    };

    let body = if extract_body_h1(&rendered).is_some() {
        rendered
    } else if rendered.starts_with("---") {
        let re = regex::Regex::new(r"(?s)^(---.*?---)\n?").unwrap();
        re.replace(&rendered, |caps: &regex::Captures| {
            format!("{}\n\n# {}\n\n", &caps[1], final_title)
        })
        .to_string()
    } else {
        format!("# {}\n\n{}", final_title, rendered)
    };

    let relative = format!(
        "{}/{}.md",
        cfg.default_folder.replace('\\', "/"),
        safe_title
    );
    crate::obsidian_write::create_note(cfg, &relative, body.as_bytes())
}

/// Local calendar date, shared with capture timestamps.
fn chrono_lite_today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}
