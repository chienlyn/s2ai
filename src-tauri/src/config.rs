//! Persist only the fields owned by the current settings UI.
use crate::ai::AppConfig;
use serde_json::Value;
use std::{fs, path::Path};

/// Read the persisted document without dropping fields unknown to this build.
pub fn load_raw(path: &Path) -> Result<Value, String> {
    let value: Value = match fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| e.to_string())?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => serde_json::json!({}),
        Err(e) => return Err(e.to_string()),
    };
    if !value.is_object() {
        return Err("Configuration must be a JSON object".into());
    }
    Ok(value)
}

/// Normalize known DTO defaults for UI consumption without changing persisted
/// bytes or removing opaque module fields.
pub fn load_for_ui(path: &Path) -> Result<Value, String> {
    let mut raw = load_raw(path)?;
    let typed: AppConfig = serde_json::from_value(raw.clone()).map_err(|e| e.to_string())?;
    let defaults = serde_json::to_value(typed).map_err(|e| e.to_string())?;
    fill_missing(&mut raw, &defaults);
    Ok(raw)
}

fn fill_missing(raw: &mut Value, defaults: &Value) {
    match (raw, defaults) {
        (Value::Object(raw), Value::Object(defaults)) => {
            for (key, value) in defaults {
                match raw.get_mut(key) {
                    Some(existing) => fill_missing(existing, value),
                    None => { raw.insert(key.clone(), value.clone()); },
                }
            }
        }
        (Value::Array(raw), Value::Array(defaults)) => {
            for (entry, defaults) in raw.iter_mut().zip(defaults) { fill_missing(entry, defaults); }
        }
        _ => {},
    }
}

/// Compatibility entry point for native callers that own every settings field.
pub fn save(path: &Path, updated: &AppConfig) -> Result<AppConfig, String> {
    let updates = serde_json::to_value(updated).map_err(|e| e.to_string())?;
    save_with_policy(path, &updates, &["mcp", "local-agents", "hermes", "obsidian"])
}

/// The caller supplies active module IDs from the trusted module policy, never
/// from the submitted document. Disabled module data remains byte-for-value
/// unchanged, even when a caller submits a stale or malicious settings object.
pub fn save_with_policy(path: &Path, updates: &Value, editable_modules: &[&str]) -> Result<AppConfig, String> {
    save_with_validation(path, updates, editable_modules, |_| Ok(()))
}

pub fn save_with_validation(path: &Path, updates: &Value, editable_modules: &[&str], validate: impl FnOnce(&AppConfig) -> Result<(), String>) -> Result<AppConfig, String> {
    if !updates.is_object() {
        return Err("Configuration must be a JSON object".into());
    }
    let mut current = load_raw(path)?;
    merge_object(&mut current, updates, "root", editable_modules, false)?;
    let saved: AppConfig = serde_json::from_value(current.clone()).map_err(|e| e.to_string())?;
    validate(&saved)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(path, serde_json::to_string_pretty(&current).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    Ok(saved)
}

fn fields(kind: &str) -> &'static [&'static str] {
    match kind {
        "root" => &["aiProviders", "defaultProviderId", "mcpServers", "actionItems", "promptProfiles", "defaultProfileId", "autoCopyChatSelection", "autoCopyActionSelection", "obsidian", "screenshot"],
        "aiProviders" => &["id", "name", "baseUrl", "apiKey", "model"],
        "mcpServers" => &["id", "name", "enabled", "transport", "command", "args", "env", "url", "headers"],
        "actionItems" => &["id", "name", "briefing", "enabled", "isBuiltIn", "prompt", "searchEngine", "mcpServerIds", "mcpRetrieval", "pi", "opencode", "cli", "mcpAnswer", "obsidianCapture", "contextSources", "agentLoop", "freeform"],
        "promptProfiles" => &["id", "name", "systemPrompt", "userPromptTemplate", "modelOverride", "quickAccess", "mcpServerIds", "pi", "opencode", "cli", "contextSources", "agentLoop", "actionIds"],
        "pi" => &["research", "launcher", "nodePath", "agentDirectory", "provider", "model", "timeoutSeconds"],
        "opencode" => &["launcher", "nodePath", "profileDirectory", "model", "tools", "mcpServers", "websearch", "timeoutSeconds"],
        "cli" => &["launcher", "nodePath", "args", "workingDirectory", "model", "timeoutSeconds"],
        "mcpRetrieval" | "mcpAnswer" => &["serverId", "toolName", "arguments"],
        "contextSources" => &["selection", "surrounding", "session", "note", "attachment"],
        "obsidianCapture" => &["notePath", "format", "createIfMissing", "collapsed", "ai"],
        "ai" => &["providerId", "template", "titleTemplate"],
        "obsidian" => &["enabled", "vaultPath", "defaultFolder", "captureNotePath", "captureFormat", "createIfMissing", "createParentFolders", "includeSourceTitle", "includeSourceLink", "includeTimestamp", "sessionFolder"],
        "screenshot" => &["enabled", "hotkey", "language", "providerId", "actionId", "previewBeforeSave", "mode", "visionAdapter", "allowImageUpload", "skipTypesettingForAi"],
        _ => &[],
    }
}

fn field_module(key: &str) -> Option<&'static str> {
    match key {
        "mcpServers" | "mcpServerIds" | "mcpRetrieval" | "mcpAnswer" => Some("mcp"),
        "pi" | "opencode" | "cli" => Some("local-agents"),
        "obsidian" | "obsidianCapture" | "screenshot" => Some("obsidian"),
        _ => None,
    }
}

fn configured(value: &Value) -> bool {
    !value.is_null() && !value.as_array().is_some_and(Vec::is_empty)
}

fn record_locked(record: &Value, modules: &[&str]) -> bool {
    record.as_object().is_some_and(|object| object.iter().any(|(key, value)| {
        field_module(key).is_some_and(|module| !modules.contains(&module) && configured(value))
    }))
}

fn clear_when_missing(kind: &str, key: &str) -> bool {
    match kind {
        "actionItems" => matches!(key, "pi" | "opencode" | "cli" | "mcpAnswer" | "searchEngine" | "prompt" | "briefing" | "obsidianCapture"),
        "promptProfiles" => matches!(key, "pi" | "opencode" | "cli"),
        "obsidianCapture" => matches!(key, "notePath" | "format" | "createIfMissing" | "ai"),
        "ai" => matches!(key, "providerId" | "titleTemplate"),
        "opencode" => matches!(key, "mcpServers" | "websearch"),
        _ => false,
    }
}

fn merge_object(current: &mut Value, updates: &Value, kind: &str, modules: &[&str], clear_missing: bool) -> Result<(), String> {
    let object = updates.as_object().ok_or_else(|| format!("{kind} must be a JSON object"))?;
    if !current.is_object() {
        *current = serde_json::json!({});
    }
    for &key in fields(kind) {
        if kind != "opencode" && field_module(key).is_some_and(|module| !modules.contains(&module)) {
            continue;
        }
        let Some(update) = object.get(key) else {
            if clear_missing && clear_when_missing(kind, key) {
                current.as_object_mut().unwrap().remove(key);
            }
            continue;
        };
        if kind == "root" && matches!(key, "aiProviders" | "mcpServers" | "actionItems" | "promptProfiles") {
            current[key] = merge_records(&current[key], update, key, modules)?;
        } else if update.is_object() && !fields(key).is_empty() {
            let mut nested = current.get(key).cloned().unwrap_or(Value::Null);
            merge_object(&mut nested, update, key, modules, true)?;
            current[key] = nested;
        } else {
            current[key] = update.clone();
        }
    }
    Ok(())
}

fn merge_records(current: &Value, updates: &Value, kind: &str, modules: &[&str]) -> Result<Value, String> {
    let entries = updates.as_array().ok_or_else(|| format!("{kind} must be an array"))?;
    let old = current.as_array().map(Vec::as_slice).unwrap_or(&[]);
    let protect_records = matches!(kind, "actionItems" | "promptProfiles");
    let mut seen = std::collections::HashSet::new();
    let mut merged = Vec::new();
    for entry in entries {
        let id = entry.get("id").and_then(Value::as_str).ok_or_else(|| format!("{kind} entry must have an id"))?;
        if !seen.insert(id) {
            return Err(format!("Duplicate {kind} id: {id}"));
        }
        let existing = old.iter().find(|item| item.get("id").and_then(Value::as_str) == Some(id));
        if protect_records && existing.is_some_and(|record| record_locked(record, modules)) {
            continue;
        }
        let mut value = existing.cloned().unwrap_or_else(|| serde_json::json!({}));
        merge_object(&mut value, entry, kind, modules, true)?;
        merged.push(value);
    }
    if protect_records {
        // Retain hidden records in their original order and original slots where
        // possible. They are never interpreted as deletions or replacements.
        for (index, record) in old.iter().enumerate() {
            if record_locked(record, modules) {
                merged.insert(index.min(merged.len()), record.clone());
            }
        }
    }
    Ok(Value::Array(merged))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixture(name: &str, document: &Value) -> (std::path::PathBuf, std::path::PathBuf) {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!("select2ai-policy-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.json");
        fs::write(&path, document.to_string()).unwrap();
        (dir, path)
    }

    #[test]
    fn bom_ui_defaults_preserve_raw_unknown_fields_without_writing_disk() {
        let document = json!({"actionItems":[{"id":"a","prompt":"text","future":{"keep":1}}],"promptProfiles":[{"id":"p","future":2}],"future":3});
        let (dir, path) = fixture("ui-defaults", &document);
        let bytes = format!("\u{feff}{}", document);
        fs::write(&path, &bytes).unwrap();
        let typed: AppConfig = serde_json::from_value(load_raw(&path).unwrap()).unwrap();
        assert!(typed.action_items[0].enabled);
        let ui = load_for_ui(&path).unwrap();
        assert_eq!(ui["actionItems"][0]["enabled"], true);
        assert_eq!(ui["promptProfiles"][0]["mcpServerIds"], json!([]));
        assert_eq!(ui["actionItems"][0]["future"], document["actionItems"][0]["future"]);
        assert_eq!(ui["future"], 3);
        assert_eq!(fs::read_to_string(&path).unwrap(), bytes);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn core_save_preserves_hidden_records_order_and_unknown_nested_data() {
        let original = json!({
            "actionItems": [
                {"id":"local","name":"Local","cli":{"launcher":"agent.exe","future":{"nested":[1,{"keep":true}]}}},
                {"id":"core","prompt":"before","future":{"nested":{"keep":7}}},
                {"id":"capture","obsidianCapture":{"notePath":"../invalid-but-inactive.md","future":{"keep":8}}}
            ],
            "promptProfiles":[{"id":"pro-profile","systemPrompt":"keep","pi":{"future":{"keep":9}}},{"id":"core-profile","systemPrompt":"before"}],
            "obsidian":{"enabled":true,"vaultPath":"","future":{"keep":10}},
            "screenshot":{"enabled":true,"hotkey":"invalid","actionId":"missing","future":{"keep":11}},
            "mcpServers":[{"id":"m","name":"M","transport":"stdio","future":{"keep":12}}],
            "future":{"nested":[{"keep":13}]}
        });
        let (dir, path) = fixture("core-roundtrip", &original);
        save_with_policy(&path, &json!({
            "actionItems":[{"id":"core","prompt":"after"}],
            "promptProfiles":[{"id":"core-profile","systemPrompt":"after"}],
            "autoCopyChatSelection":true
        }), &[]).unwrap();
        let disk = load_raw(&path).unwrap();
        assert_eq!(disk["actionItems"][0], original["actionItems"][0]);
        assert_eq!(disk["actionItems"][2], original["actionItems"][2]);
        assert_eq!(disk["actionItems"][1]["id"], "core");
        assert_eq!(disk["actionItems"][1]["prompt"], "after");
        assert_eq!(disk["actionItems"][1]["future"], original["actionItems"][1]["future"]);
        assert_eq!(disk["promptProfiles"][0], original["promptProfiles"][0]);
        assert_eq!(disk["promptProfiles"][1]["systemPrompt"], "after");
        for key in ["obsidian", "screenshot", "mcpServers", "future"] {
            assert_eq!(disk[key], original[key], "changed {key}");
        }
        assert_eq!(disk["autoCopyChatSelection"], true);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn context_sources_and_agent_loop_roundtrip_without_losing_future_fields() {
        let original = json!({
            "actionItems":[{"id":"a","prompt":"text","contextSources":{"future":7}}],
            "promptProfiles":[{"id":"p","contextSources":{"future":8}}]
        });
        let (dir, path) = fixture("context-roundtrip", &original);
        let enabled = save_with_policy(&path, &json!({
            "actionItems":[{"id":"a","contextSources":{"selection":true},"agentLoop":true}],
            "promptProfiles":[{"id":"p","contextSources":{"session":true},"agentLoop":true}]
        }), &[]).unwrap();
        assert!(enabled.action_items[0].context_sources.selection);
        assert!(enabled.action_items[0].agent_loop);
        assert!(enabled.prompt_profiles[0].context_sources.session);
        assert!(enabled.prompt_profiles[0].agent_loop);
        assert!(enabled.prompt_profiles[0].action_ids.is_empty());
        let disabled = save_with_policy(&path, &json!({
            "actionItems":[{"id":"a","contextSources":{"selection":false},"agentLoop":false}],
            "promptProfiles":[{"id":"p","contextSources":{"session":false},"agentLoop":false}]
        }), &[]).unwrap();
        assert!(disabled.action_items[0].context_sources.is_empty());
        assert!(!disabled.action_items[0].agent_loop);
        assert!(disabled.prompt_profiles[0].context_sources.is_empty());
        assert!(!disabled.prompt_profiles[0].agent_loop);
        let disk = load_raw(&path).unwrap();
        assert_eq!(disk["actionItems"][0]["contextSources"]["future"], 7);
        assert_eq!(disk["promptProfiles"][0]["contextSources"]["future"], 8);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn editable_core_records_can_be_deleted_without_deleting_hidden_records() {
        let original = json!({
            "actionItems":[{"id":"core","prompt":"delete"},{"id":"hidden","mcpServerIds":["m"]},{"id":"core2","prompt":"delete too"}],
            "promptProfiles":[{"id":"hidden-profile","cli":{"launcher":"agent.exe"}},{"id":"core-profile"}]
        });
        let (dir, path) = fixture("delete", &original);
        save_with_policy(&path, &json!({"actionItems":[],"promptProfiles":[]}), &[]).unwrap();
        let disk = load_raw(&path).unwrap();
        assert_eq!(disk["actionItems"], json!([original["actionItems"][1]]));
        assert_eq!(disk["promptProfiles"], json!([original["promptProfiles"][0]]));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn untrusted_raw_save_cannot_inject_module_fields_or_rewrite_hidden_records() {
        let original = json!({
            "actionItems":[{"id":"hidden","name":"keep","pi":{"launcher":"keep.js","future":{"keep":1}}},{"id":"core","prompt":"before"}],
            "promptProfiles":[{"id":"hidden-profile","name":"keep","mcpServerIds":["m"]}],
            "mcpServers":[{"id":"m","name":"keep","transport":"stdio"}],
            "obsidian":{"enabled":false,"vaultPath":"keep"},
            "screenshot":{"enabled":false}
        });
        let (dir, path) = fixture("inject", &original);
        save_with_policy(&path, &json!({
            "actionItems":[{"id":"hidden","name":"hacked","prompt":"hacked"},{"id":"core","prompt":"after","pi":{"launcher":"injected"},"mcpServerIds":["injected"],"obsidianCapture":{}},{"id":"new","prompt":"new core","cli":{"launcher":"injected"}}],
            "promptProfiles":[{"id":"hidden-profile","name":"hacked","mcpServerIds":[]},{"id":"new-profile","pi":{},"mcpServerIds":["injected"]}],
            "mcpServers":"invalid injection must be ignored",
            "obsidian":null,"screenshot":{"enabled":true},
            "license":{"state":"valid"},"modules":{"mcp":true}
        }), &[]).unwrap();
        let disk = load_raw(&path).unwrap();
        assert_eq!(disk["actionItems"][0], original["actionItems"][0]);
        assert_eq!(disk["promptProfiles"][0], original["promptProfiles"][0]);
        assert_eq!(disk["actionItems"][1]["prompt"], "after");
        assert_eq!(disk["actionItems"][2]["prompt"], "new core");
        for record in [&disk["actionItems"][1], &disk["actionItems"][2], &disk["promptProfiles"][1]] {
            for key in ["pi", "cli", "obsidianCapture", "mcpServerIds"] {
                assert!(record.get(key).is_none(), "injected {key}");
            }
        }
        for key in ["mcpServers", "obsidian", "screenshot"] { assert_eq!(disk[key], original[key]); }
        assert!(disk.get("license").is_none());
        assert!(disk.get("modules").is_none());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn editable_module_fields_merge_recursively_without_overwriting_unknown_fields() {
        let original = json!({"actionItems":[{"id":"local","cli":{"launcher":"before.exe","args":["before"],"future":{"nested":[{"keep":1}]}},"future":{"keep":2}}]});
        let (dir, path) = fixture("nested", &original);
        save_with_policy(&path, &json!({"actionItems":[{"id":"local","cli":{"launcher":"after.exe","args":["after"],"future":{"nested":[]}},"future":null}]}), &["local-agents"]).unwrap();
        let disk = load_raw(&path).unwrap();
        assert_eq!(disk["actionItems"][0]["cli"]["launcher"], "after.exe");
        assert_eq!(disk["actionItems"][0]["cli"]["args"], json!(["after"]));
        assert_eq!(disk["actionItems"][0]["cli"]["future"], original["actionItems"][0]["cli"]["future"]);
        assert_eq!(disk["actionItems"][0]["future"], original["actionItems"][0]["future"]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn omitted_default_websearch_clears_old_false_without_losing_future_fields() {
        let (dir, path) = fixture("websearch", &json!({"promptProfiles":[{"id":"p","opencode":{"launcher":"oc.exe","profileDirectory":"p","model":"p/m","websearch":false,"future":7}}]}));
        save_with_policy(&path, &json!({"promptProfiles":[{"id":"p","opencode":{"launcher":"oc.exe","profileDirectory":"p","model":"p/m"}}]}), &["local-agents"]).unwrap();
        let disk = load_raw(&path).unwrap();
        assert!(disk["promptProfiles"][0]["opencode"].get("websearch").is_none());
        assert_eq!(disk["promptProfiles"][0]["opencode"]["future"], 7);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn independent_module_permissions_do_not_gate_opencode_native_mcp() {
        let original = json!({"actionItems":[{"id":"cli","cli":{"launcher":"before.exe"}},{"id":"mcp","mcpServerIds":["m"]},{"id":"oc-mcp","opencode":{"launcher":"oc.exe","profileDirectory":"p","model":"p/m","mcpServers":["m"]}}]});
        let (dir, path) = fixture("dependencies", &original);
        save_with_policy(&path, &json!({"actionItems":[{"id":"cli","cli":{"launcher":"after.exe"}},{"id":"mcp","name":"changed"},{"id":"oc-mcp","name":"changed","opencode":{"launcher":"oc.exe","profileDirectory":"p","model":"p/m","mcpServers":["new"],"websearch":false}}]}), &["local-agents"]).unwrap();
        let disk = load_raw(&path).unwrap();
        assert_eq!(disk["actionItems"][0]["cli"]["launcher"], "after.exe");
        assert_eq!(disk["actionItems"][1], original["actionItems"][1]);
        assert_eq!(disk["actionItems"][2]["name"], "changed");
        assert_eq!(disk["actionItems"][2]["opencode"]["mcpServers"], json!(["new"]));
        fs::remove_dir_all(dir).unwrap();
    }



    #[test]
    fn settings_save_preserves_unowned_fields_and_applies_edits() {
        let dir = std::env::temp_dir().join(format!("select2ai-config-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.json");
        let original = json!({
            "triggerMode": "ctrlkey",
            "chatHotkey": "Alt+X",
            "actionHotkey": "Alt+Y",
            "promptProfiles": [{"id": "research", "systemPrompt": "保留", "future":9}],
            "actionItems": [{"id": "custom", "name":"Custom", "enabled":true, "isBuiltIn":false, "prompt": "{{text}}", "future":7}],
            "future": {"nested": [1, {"keep": true}]},
            "obsidian": {"enabled": true, "vaultPath": "vault", "future": {"keep": 7}},
            "aiProviders": [
                {"id": "keep", "name": "before", "baseUrl": "http://localhost", "model": "old", "future": {"keep": 9}},
                {"id": "remove", "name": "remove", "baseUrl": "http://localhost", "model": "old"}
            ],
            "defaultProviderId": "remove",
            "mcpServers": [{"id": "m", "name": "before", "transport": "http", "future": {"keep": 11}}]
        });
        let mut edits: AppConfig = serde_json::from_value(original.clone()).unwrap();
        edits.ai_providers.remove(1);
        edits.ai_providers[0].model = "new".into();
        edits.default_provider_id = Some("keep".into());
        edits.mcp_servers[0].name = "after".into();
        edits.action_items[0].prompt = Some("Revised {{text}}".into());
        edits.prompt_profiles[0].mcp_server_ids = vec!["m".into()];
        edits.default_profile_id = Some("research".into());
        // Simulate an Electron edit after the Tauri settings window was opened.
        let mut latest = original.clone();
        latest["actionItems"][0]["pi"] = json!({"launcher":"old-entry.js"});
        latest["actionItems"][0]["opencode"] = json!({"launcher":"old-entry.exe","profileDirectory":"old","model":"old/model"});
        latest["actionItems"][0]["cli"] = json!({"launcher":"old-cli.exe","args":["old"]});
        latest["actionItems"][0]["briefing"] = json!("old description");
        for key in ["pi", "opencode", "cli"] { latest["promptProfiles"][0][key] = latest["actionItems"][0][key].clone(); }
        edits.auto_copy_chat_selection = true;
        latest["actionItems"][0]["mcpAnswer"] = json!({"serverId":"old","toolName":"search","arguments":{}});
        latest["chatHotkey"] = json!("Control+Alt+F11");
        latest["obsidian"]["vaultPath"] = json!("new-vault");
        latest["actionItems"][0]["future"] = json!(12);
        fs::write(&path, latest.to_string()).unwrap();
        let saved = save(&path, &edits).unwrap();
        let result: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        for key in ["triggerMode", "chatHotkey", "actionHotkey", "future"] {
            assert_eq!(result[key], latest[key], "changed {key}");
        }
        assert_eq!(saved.chat_hotkey, "Control+Alt+F11");
        assert_eq!(result["promptProfiles"][0]["systemPrompt"], "保留");
        assert_eq!(result["promptProfiles"][0]["future"], 9);
        for key in ["pi", "opencode", "cli"] { assert!(result["promptProfiles"][0].get(key).is_none()); }
        assert_eq!(result["autoCopyChatSelection"], true);
        assert_eq!(result["autoCopyActionSelection"], false);
        assert_eq!(result["promptProfiles"][0]["mcpServerIds"], json!(["m"]));
        assert_eq!(result["defaultProfileId"], "research");
        assert_eq!(result["aiProviders"].as_array().unwrap().len(), 1);
        assert_eq!(result["aiProviders"][0]["model"], "new");
        assert_eq!(result["aiProviders"][0]["future"], json!({"keep": 9}));
        assert_eq!(result["defaultProviderId"], "keep");
        assert_eq!(result["mcpServers"][0]["name"], "after");
        assert_eq!(result["mcpServers"][0]["future"], json!({"keep": 11}));
        assert_eq!(result["actionItems"][0]["future"], 12);
        assert_eq!(result["actionItems"][0]["prompt"], "Revised {{text}}");
        assert!(result["actionItems"][0].get("pi").is_none(),"clearing Pi backend must not resurrect its old config");
        assert!(result["actionItems"][0].get("opencode").is_none(),"clearing OpenCode must not resurrect its old config");
        assert!(result["actionItems"][0].get("cli").is_none(),"clearing CLI must not resurrect its old config");
        assert!(result["actionItems"][0].get("briefing").is_none(),"clearing the display-only briefing must not resurrect old text");
        assert!(result["actionItems"][0].get("mcpAnswer").is_none());
        assert_eq!(saved.obsidian.unwrap().vault_path, "vault");
        assert_eq!(result["obsidian"]["future"], json!({"keep": 7}));
        assert_eq!(result["obsidian"]["captureNotePath"], "quotes.md");

        // Removing all entries must not resurrect disk-side entries.
        edits.ai_providers.clear();
        edits.mcp_servers.clear();
        edits.default_provider_id = None;
        edits.action_items.clear();
        save(&path, &edits).unwrap();
        let result: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(result["aiProviders"], json!([]));
        assert_eq!(result["mcpServers"], json!([]));
        assert_eq!(result["defaultProviderId"], Value::Null);
        assert_eq!(result["actionItems"], json!([]));

        for invalid in ["{broken", "[]", "null"] {
            fs::write(&path, invalid).unwrap();
            assert!(save(&path, &edits).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), invalid);
        }
        assert!(save(&dir, &edits).is_err());
        fs::remove_file(&path).unwrap();
        save(&path, &edits).unwrap();
        assert!(path.exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn prompt_profile_quick_access_roundtrips_and_uncheck_keeps_the_profile() {
        let original = json!({
            "promptProfiles": [
                {"id": "model-prov-gpt", "name": "gpt", "modelOverride": "gpt"},
                {"id": "keep", "name": "Keep", "systemPrompt": "stay", "future": 4}
            ]
        });
        let (dir, path) = fixture("quick-access", &original);
        let untouched = load_for_ui(&path).unwrap();
        assert!(untouched["promptProfiles"][0].get("quickAccess").is_none(), "missing flag stays unchecked rather than becoming an implied quick-access entry");
        assert_eq!(untouched["promptProfiles"][1]["future"], 4);
        let enabled = save_with_policy(&path, &json!({
            "promptProfiles": [
                {"id": "model-prov-gpt", "name": "gpt", "modelOverride": "gpt", "quickAccess": true},
                {"id": "keep", "name": "Keep", "systemPrompt": "stay"}
            ]
        }), &[]).unwrap();
        assert!(enabled.prompt_profiles[0].quick_access);
        assert!(!enabled.prompt_profiles[1].quick_access);
        let checked = load_raw(&path).unwrap();
        assert_eq!(checked["promptProfiles"][0]["quickAccess"], true);
        assert_eq!(checked["promptProfiles"][0]["modelOverride"], "gpt");
        assert!(checked["promptProfiles"][1].get("quickAccess").is_none());
        assert_eq!(checked["promptProfiles"][1]["future"], 4);
        let unchecked = save_with_policy(&path, &json!({
            "promptProfiles": [
                {"id": "model-prov-gpt", "name": "gpt", "modelOverride": "gpt", "quickAccess": false},
                {"id": "keep", "name": "Keep", "systemPrompt": "stay"}
            ]
        }), &[]).unwrap();
        assert!(!unchecked.prompt_profiles[0].quick_access);
        let disk = load_raw(&path).unwrap();
        assert_eq!(disk["promptProfiles"].as_array().unwrap().len(), 2);
        assert_eq!(disk["promptProfiles"][0]["id"], "model-prov-gpt");
        assert_eq!(disk["promptProfiles"][0]["quickAccess"], false);
        assert_eq!(disk["promptProfiles"][0]["modelOverride"], "gpt");
        assert_eq!(disk["promptProfiles"][1]["id"], "keep");
        fs::remove_dir_all(dir).unwrap();
    }
}
