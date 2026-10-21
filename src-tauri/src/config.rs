//! Persist only the fields owned by the current settings UI.
use crate::ai::AppConfig;
use serde_json::Value;
use std::{fs, path::Path};

/// Read-only discovery: return allowlisted paths/model identifiers, never auth.
pub fn backend_defaults(cfg: &AppConfig, app: &Path, home: &Path, npm: &Path, node: &Path) -> Value {
    let read = |path: &Path| -> Value {
        fs::read_to_string(path).ok().and_then(|s|serde_json::from_str(s.trim_start_matches('\u{feff}')).ok()).unwrap_or(Value::Null)
    };
    let file = |paths: Vec<std::path::PathBuf>| -> String {
        paths.into_iter().find(|p|p.is_absolute() && p.is_file()).map(|p|p.to_string_lossy().into_owned()).unwrap_or_default()
    };
    let old_pi = cfg.action_items.iter().filter_map(|a|a.pi.as_ref()).chain(cfg.prompt_profiles.iter().filter_map(|p|p.pi.as_ref()))
        .find(|p|Path::new(&p.launcher).is_file());
    let agent = old_pi.map(|p|std::path::PathBuf::from(&p.agent_directory))
        .filter(|p|p.is_absolute() && p.is_dir())
        .or_else(||[app.join("pi-agent"),home.join(".pi/agent")].into_iter().find(|p|p.is_dir()));
    let settings = agent.as_ref().map(|p|read(&p.join("settings.json"))).unwrap_or(Value::Null);
    let pi_launcher = file(old_pi.map(|p|vec![p.launcher.clone().into()]).unwrap_or_default().into_iter().chain([
        npm.join("@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
        npm.join("@mariozechner/pi-coding-agent/dist/cli.js")]).collect());
    let pi = serde_json::json!({
        "launcher":pi_launcher,
        "nodePath":file(old_pi.map(|p|vec![p.node_path.clone().into()]).unwrap_or_default().into_iter().chain([node.to_path_buf()]).collect()),
        "agentDirectory":agent.map(|p|p.to_string_lossy().into_owned()).unwrap_or_default(),
        "provider":old_pi.map(|p|p.provider.as_str()).filter(|s|!s.is_empty()).or(settings["defaultProvider"].as_str()).unwrap_or(""),
        "model":old_pi.map(|p|p.model.as_str()).filter(|s|!s.is_empty()).or(settings["defaultModel"].as_str()).unwrap_or("")
    });
    let old_oc = cfg.action_items.iter().filter_map(|a|a.opencode.as_ref()).chain(cfg.prompt_profiles.iter().filter_map(|p|p.opencode.as_ref())).find(|p| {
        let source=read(&Path::new(&p.profile_directory).join("config/opencode.json"));
        Path::new(&p.launcher).is_file() && p.model.split_once('/').is_some_and(|(provider,model)|source["providers"][provider]["models"][model].is_object())
    });
    let profile = old_oc.map(|p|std::path::PathBuf::from(&p.profile_directory))
        .unwrap_or_else(||app.join("opencode-profile"));
    let source=read(&profile.join("config/opencode.json"));
    let model=old_oc.map(|p|p.model.as_str()).or(source["model"].as_str()).unwrap_or("");
    let valid_model=model.split_once('/').is_some_and(|(provider,model)|source["providers"][provider]["models"][model].is_object());
    serde_json::json!({"pi":pi,"opencode":{
        "launcher":file(old_oc.map(|p|vec![p.launcher.clone().into()]).unwrap_or_default().into_iter().chain([npm.join("@opencode/cli/bin/opencode.exe")]).collect()),
        "nodePath":file(old_oc.map(|p|vec![p.node_path.clone().into()]).unwrap_or_default()),
        "profileDirectory":if source["providers"].is_object(){profile.to_string_lossy().into_owned()}else{String::new()},
        "model":if valid_model{model}else{""}
    }})
}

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
    for key in ["aiProviders", "defaultProviderId", "mcpServers", "actionItems", "promptProfiles", "defaultProfileId", "autoCopyChatSelection", "autoCopyActionSelection"] {
        let mut value = updates[key].clone();
        if let Some(entries) = value.as_array_mut() {
            for entry in entries {
                if let Some(existing) = current[key].as_array().and_then(|old| {
                    old.iter().find(|item| item["id"] == entry["id"])
                }) {
                    if let Some(mut merged) = existing.as_object().cloned() {
                        if key == "actionItems" || key == "promptProfiles" {
                            let owned_fields: &[&str] = if key == "promptProfiles" { &["pi", "opencode", "cli"] }
                                else { &["pi", "opencode", "cli", "mcpAnswer", "searchEngine", "prompt", "briefing"] };
                            for &owned in owned_fields {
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
    fn backend_discovery_is_local_allowlisted_and_does_not_guess_models() {
        let dir=std::env::temp_dir().join(format!("select2ai-discovery-{}",std::process::id()));
        let app=dir.join("app");let home=dir.join("home");let npm=dir.join("npm");let node=dir.join("node.exe");
        let cfg=AppConfig::default();
        let empty=backend_defaults(&cfg,&app,&home,&npm,&node);
        assert_eq!(empty["opencode"]["model"],"");assert_eq!(empty["pi"]["launcher"],"");
        let pi=npm.join("@earendil-works/pi-coding-agent/dist/bundle/cli.js");
        let oc=npm.join("@opencode/cli/bin/opencode.exe");
        for path in [&pi,&oc,&node]{fs::create_dir_all(path.parent().unwrap()).unwrap();fs::write(path,"").unwrap();}
        fs::create_dir_all(app.join("pi-agent")).unwrap();
        fs::write(app.join("pi-agent/settings.json"),r#"{"defaultProvider":"local","defaultModel":"chosen","apiKey":"PRIVATE"}"#).unwrap();
        fs::create_dir_all(app.join("opencode-profile/config")).unwrap();
        fs::write(app.join("opencode-profile/config/opencode.json"),r#"{"model":"test/selected","providers":{"test":{"models":{"selected":{}},"apiKey":"PRIVATE"}}}"#).unwrap();
        let found=backend_defaults(&cfg,&app,&home,&npm,&node);
        assert_eq!(found["pi"]["launcher"],pi.to_string_lossy().as_ref());
        assert_eq!(found["pi"]["model"],"chosen");assert_eq!(found["opencode"]["model"],"test/selected");
        assert!(!found.to_string().contains("PRIVATE"));
        let mut reused=cfg.clone();
        reused.action_items=serde_json::from_value(json!([{"id":"existing","name":"Existing","enabled":false,"isBuiltIn":false,
            "pi":{"launcher":pi,"agentDirectory":app.join("pi-agent"),"provider":"explicit","model":"override"},
            "opencode":{"launcher":oc,"profileDirectory":app.join("opencode-profile"),"model":"test/selected"}}])).unwrap();
        let existing=backend_defaults(&reused,&app,&home,&npm,&node);
        assert_eq!(existing["pi"]["provider"],"explicit");assert_eq!(existing["pi"]["model"],"override");
        reused.prompt_profiles=vec![crate::ai::PromptProfile { id:"profile".into(), pi:reused.action_items[0].pi.clone(), opencode:reused.action_items[0].opencode.clone(), ..Default::default() }];
        reused.action_items.clear();
        assert_eq!(backend_defaults(&reused,&app,&home,&npm,&node),existing);
        fs::write(app.join("opencode-profile/config/opencode.json"),r#"{"model":"test/missing","providers":{"test":{"models":{"selected":{}}}}}"#).unwrap();
        assert_eq!(backend_defaults(&cfg,&app,&home,&npm,&node)["opencode"]["model"],"");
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
        for key in ["triggerMode", "chatHotkey", "actionHotkey", "future", "obsidian"] {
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
