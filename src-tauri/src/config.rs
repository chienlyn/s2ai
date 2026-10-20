//! Persist only the fields owned by the current settings UI.
use crate::ai::AppConfig;
use serde_json::Value;
use std::{fs, path::Path};

pub fn save(path: &Path, updated: &AppConfig) -> Result<AppConfig, String> {
    let mut current: Value = match fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| e.to_string())?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => serde_json::json!({}),
        Err(e) => return Err(e.to_string()),
    };
    if !current.is_object() {
        return Err("Configuration must be a JSON object".into());
    }
    let updates = serde_json::to_value(updated).map_err(|e| e.to_string())?;
    for key in ["aiProviders", "defaultProviderId", "mcpServers", "actionItems", "promptProfiles", "defaultProfileId"] {
        let mut value = updates[key].clone();
        if let Some(entries) = value.as_array_mut() {
            for entry in entries {
                if let Some(existing) = current[key].as_array().and_then(|old| {
                    old.iter().find(|item| item["id"] == entry["id"])
                }) {
                    if let Some(mut merged) = existing.as_object().cloned() {
                        if key == "actionItems" {
                            for owned in ["pi", "opencode", "mcpAnswer", "searchEngine", "prompt"] {
                                if entry.get(owned).is_none() { merged.remove(owned); }
                            }
                        }
                        merged.extend(entry.as_object().unwrap().clone());
                        *entry = Value::Object(merged);
                    }
                }
            }
        }
        current[key] = value;
    }
    // Validate before writing; retain disk-side changes to unowned settings.
    let saved = serde_json::from_value(current.clone()).map_err(|e| e.to_string())?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(path, serde_json::to_string_pretty(&current).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    Ok(saved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
        latest["actionItems"][0]["mcpAnswer"] = json!({"serverId":"old","toolName":"search","arguments":{}});
        latest["chatHotkey"] = json!("Control+Alt+F11");
        latest["obsidian"]["vaultPath"] = json!("new-vault");
        latest["actionItems"][0]["future"] = json!(12);
        fs::write(&path, latest.to_string()).unwrap();
        let saved = save(&path, &edits).unwrap();
        let result: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        for key in ["triggerMode", "chatHotkey", "actionHotkey", "future", "obsidian"] {
            assert_eq!(result[key], latest[key], "changed {key}");
        }
        assert_eq!(saved.chat_hotkey, "Control+Alt+F11");
        assert_eq!(result["promptProfiles"][0]["systemPrompt"], "保留");
        assert_eq!(result["promptProfiles"][0]["future"], 9);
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
        assert!(result["actionItems"][0].get("mcpAnswer").is_none());
        assert_eq!(saved.obsidian.unwrap().vault_path, "new-vault");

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
}
