//! Core shortcut ownership and reversible updates. Extension shortcuts stay outside this registry.
use crate::ai::AppConfig;
use tauri_plugin_global_shortcut::Shortcut;

fn window_local(command: &str) -> bool {
    matches!(command, "toggle-context" | "toggle-execution" | "close-action" | "toggle-artifacts" | "toggle-sidebar" | "new-session" | "search-history" | "open-settings")
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Action { Chat, Answer, Command(String) }
impl Action {
    pub(crate) fn label(&self) -> &str {
        match self { Self::Chat => "chat", Self::Answer => "action", Self::Command(command) => command }
    }
    fn name(&self) -> &str {
        match self { Self::Chat => "主窗口", Self::Answer => "回答浮窗", Self::Command(command) => command }
    }
    fn owned(config: &AppConfig) -> Vec<(Self, String)> {
        let mut values = vec![(Self::Chat, config.chat_hotkey.clone()), (Self::Answer, config.action_hotkey.clone())];
        for binding in &config.shortcuts {
            let command = if binding.command == "run-action" { format!("run-action:{}", binding.action_id.as_deref().unwrap_or_default()) } else { binding.command.clone() };
            values.push((Self::Command(command), binding.hotkey.clone()));
        }
        values
    }
}

/// Compare parsed identities, so Ctrl/Control, modifier order and key aliases agree.
fn parse(value: &str, name: &str) -> Result<Option<Shortcut>, String> {
    let value = value.trim();
    if value.is_empty() { return Ok(None); }
    let parsed = value.parse::<Shortcut>().map_err(|_| format!("{name}快捷键无效"))?;
    // The upstream parser silently accepts repeated modifiers, including Ctrl+Control.
    let tokens: Vec<_> = value.split('+').collect();
    let mut modifiers = Vec::new();
    for token in tokens.iter().take(tokens.len().saturating_sub(1)) {
        let modifier = format!("{}+Space", token.trim()).parse::<Shortcut>()
            .map_err(|_| format!("{name}快捷键无效"))?.mods;
        if modifiers.contains(&modifier) { return Err(format!("{name}快捷键修饰键重复")); }
        modifiers.push(modifier);
    }
    Ok(Some(parsed))
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Bindings(Vec<(Action, Option<Shortcut>)>);
impl Bindings {
    pub(crate) fn from_config(config: &AppConfig, screenshot_active: bool) -> Result<Self, String> {
        let mut values = Vec::new();
        let mut seen = Vec::new();
        for (action, hotkey) in Action::owned(config) {
            let parsed = parse(&hotkey, action.name())?;
            if let Some(key) = parsed {
                if seen.contains(&key) { return Err(format!("{}快捷键重复", action.name())); }
                seen.push(key);
            }
            // Window commands are matched by the focused WebView, not registered OS-wide.
            let local = matches!(&action, Action::Command(command) if window_local(command));
            values.push((action, if local { None } else { parsed }));
        }
        if screenshot_active {
            if let Some(shot) = config.screenshot.as_ref().filter(|shot| shot.enabled) {
                if let Some(key) = parse(&shot.hotkey, "截图")? {
                    if seen.contains(&key) { return Err("窗口与截图快捷键重复".into()); }
                }
            }
        }
        Ok(Self(values))
    }
}

/// Cross-owner swaps require a disable/save step before assigning the freed key.
pub(crate) fn validate_owner_transition(previous: &AppConfig, next: &AppConfig, screenshot_active: bool) -> Result<(), String> {
    if !screenshot_active { return Ok(()); }
    let old_shot = previous.screenshot.as_ref().filter(|shot| shot.enabled)
        .and_then(|shot| parse(&shot.hotkey, "截图").ok().flatten());
    let new_shot = next.screenshot.as_ref().filter(|shot| shot.enabled)
        .map(|shot| parse(&shot.hotkey, "截图")).transpose()?.flatten();
    let old_core: Vec<_> = Action::owned(previous).into_iter().filter_map(|(_, hotkey)| parse(&hotkey, "快捷键").ok().flatten()).collect();
    let new_core = Bindings::from_config(next, true)?;
    if old_shot.is_some_and(|key| new_core.0.iter().any(|(_, value)| *value == Some(key)))
        || new_shot.is_some_and(|key| old_core.contains(&key)) {
        return Err("该快捷键仍用于另一功能，请先清空并保存原快捷键".into());
    }
    Ok(())
}

pub(crate) trait Registrar {
    fn register(&mut self, action: Action, key: Shortcut) -> Result<(), String>;
    fn unregister(&mut self, key: Shortcut) -> Result<(), String>;
}

#[derive(Default)]
pub(crate) struct Runtime { current: Bindings, restart_required: bool }
impl Runtime {
    pub(crate) fn require_restart(&mut self) { self.restart_required = true; }
    pub(crate) fn ensure_live(&self) -> Result<(), String> {
        if self.restart_required { Err("配置已导入，请重启后再修改设置".into()) } else { Ok(()) }
    }
    // Track each successful native operation. A failed rollback remains accurately tracked
    // and can be repaired by the next save, instead of claiming the old keys were restored.
    fn apply(&mut self, registrar: &mut impl Registrar, target: &Bindings) -> Result<(), String> {
        let mut index = 0;
        while index < self.current.0.len() {
            let remove = target.0.get(index).is_none_or(|(_, key)| self.current.0[index].1 != *key);
            if remove {
                if let Some(key) = self.current.0[index].1 { registrar.unregister(key)?; self.current.0[index].1 = None; }
            }
            index += 1;
        }
        self.current.0.truncate(target.0.len());
        for (index, (action, key)) in target.0.iter().enumerate() {
            if index == self.current.0.len() { self.current.0.push((action.clone(), None)); }
            if self.current.0[index].1 != *key {
                if let Some(key) = key { registrar.register(action.clone(), *key)?; self.current.0[index].1 = Some(*key); }
            }
        }
        Ok(())
    }

    pub(crate) fn commit<T>(
        &mut self,
        registrar: &mut impl Registrar,
        target: Bindings,
        persist: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let previous = self.current.clone();
        self.ensure_live()?;
        let result = self.apply(registrar, &target).and_then(|_| persist());
        match result {
            Ok(value) => Ok(value),
            Err(error) => match self.apply(registrar, &previous) {
                Ok(()) => Err(error),
                Err(_) => Err(format!("{error}；旧快捷键恢复失败，请重启")),
            },
        }
    }
}

pub(crate) struct NativeRegistrar<'a>(pub &'a tauri::AppHandle);
impl Registrar for NativeRegistrar<'_> {
    fn register(&mut self, action: Action, key: Shortcut) -> Result<(), String> {
        use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
        let registered = action.clone();
        self.0.global_shortcut().on_shortcut(key, move |app, _, event| {
            if event.state == ShortcutState::Pressed && !crate::shortcut_recording(app) { crate::dispatch_shortcut(app, registered.label()); }
        }).map_err(|_| format!("{}快捷键注册失败，可能已被占用", action.name()))
    }
    fn unregister(&mut self, key: Shortcut) -> Result<(), String> {
        use tauri_plugin_global_shortcut::GlobalShortcutExt;
        self.0.global_shortcut().unregister(key).map_err(|_| "旧快捷键注销失败".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[derive(Default)]
    struct Fake {
        keys: HashMap<Shortcut, Action>,
        fail_register: Option<Shortcut>,
        fail_unregister: Option<Shortcut>,
        operations: usize,
    }
    impl Registrar for Fake {
        fn register(&mut self, action: Action, key: Shortcut) -> Result<(), String> {
            self.operations += 1;
            if self.fail_register == Some(key) || self.keys.contains_key(&key) { return Err("occupied".into()); }
            self.keys.insert(key, action);
            Ok(())
        }
        fn unregister(&mut self, key: Shortcut) -> Result<(), String> {
            self.operations += 1;
            if self.fail_unregister == Some(key) { return Err("unregister failed".into()); }
            self.keys.remove(&key).ok_or("missing")?;
            Ok(())
        }
    }
    fn bindings(chat: &str, answer: &str) -> Bindings {
        let cfg = AppConfig { chat_hotkey: chat.into(), action_hotkey: answer.into(), ..Default::default() };
        Bindings::from_config(&cfg, false).unwrap()
    }
    fn key(value: &str) -> Shortcut { value.parse().unwrap() }

    #[test]
    fn window_commands_do_not_capture_keys_in_other_applications() {
        let cfg: AppConfig = serde_json::from_value(serde_json::json!({
            "chatHotkey":"Ctrl+Shift+Space", "actionHotkey":"",
            "shortcuts":[{"id":"side","command":"toggle-sidebar","hotkey":"Alt+B"},
                {"id":"close","command":"close-action","hotkey":"Alt+W"}]
        })).unwrap();
        let mut runtime = Runtime::default();
        let mut fake = Fake::default();
        runtime.commit(&mut fake, Bindings::from_config(&cfg, false).unwrap(), || Ok(())).unwrap();
        assert_eq!(fake.keys.len(), 1);
        assert_eq!(fake.keys[&key("Ctrl+Shift+Space")], Action::Chat);
        assert!(!fake.keys.contains_key(&key("Alt+B")));
        assert!(!fake.keys.contains_key(&key("Alt+W")));
    }

    #[test]
    fn aliases_and_duplicate_modifiers_use_native_key_identity() {
        let cfg = AppConfig { chat_hotkey: "Ctrl+Shift+A".into(), action_hotkey: "shift+CONTROL+KeyA".into(), ..Default::default() };
        assert!(Bindings::from_config(&cfg, false).is_err());
        assert_eq!(parse("Option+Esc", "test").unwrap(), parse("Alt+Escape", "test").unwrap());
        assert!(parse("Ctrl+Control+A", "test").is_err());
        assert!(parse("Ctrl+A+Shift", "test").is_err());
        assert!(parse("Ctrl+", "test").is_err());
        #[cfg(not(target_os = "macos"))]
        assert_eq!(parse("CommandOrControl+A", "test").unwrap(), parse("Control+KeyA", "test").unwrap());
    }

    #[test]
    fn only_active_enabled_screenshot_participates_in_conflict_validation() {
        let mut cfg: AppConfig = serde_json::from_value(serde_json::json!({
            "chatHotkey":"Ctrl+Shift+O", "screenshot":{"enabled":true,"hotkey":"Shift+Control+KeyO"}
        })).unwrap();
        assert!(Bindings::from_config(&cfg, true).is_err());
        assert!(Bindings::from_config(&cfg, false).is_ok());
        cfg.screenshot.as_mut().unwrap().enabled = false;
        cfg.screenshot.as_mut().unwrap().hotkey = "invalid preserved config".into();
        assert!(Bindings::from_config(&cfg, true).is_ok());
    }

    #[test]
    fn disable_noop_alias_save_and_swap_preserve_extension_registration() {
        let mut runtime = Runtime::default();
        let mut fake = Fake::default();
        let extension = key("Ctrl+O");
        fake.keys.insert(extension, Action::Chat);
        runtime.commit(&mut fake, bindings("Ctrl+A", "Ctrl+B"), || Ok(())).unwrap();
        let operations = fake.operations;
        runtime.commit(&mut fake, bindings("Control+KeyA", "Control+KeyB"), || Ok(())).unwrap();
        assert_eq!(fake.operations, operations);
        runtime.commit(&mut fake, bindings("Ctrl+B", "Ctrl+A"), || Ok(())).unwrap();
        assert_eq!(fake.keys[&key("Ctrl+B")], Action::Chat);
        assert_eq!(fake.keys[&key("Ctrl+A")], Action::Answer);
        runtime.commit(&mut fake, bindings(" ", ""), || Ok(())).unwrap();
        assert_eq!(fake.keys.len(), 1);
        assert!(fake.keys.contains_key(&extension));
    }

    #[test]
    fn registration_failure_restores_old_handlers_and_never_persists() {
        let mut runtime = Runtime::default();
        let mut fake = Fake::default();
        runtime.commit(&mut fake, bindings("Ctrl+A", "Ctrl+B"), || Ok(())).unwrap();
        let old = fake.keys.clone();
        fake.fail_register = Some(key("Ctrl+D"));
        let mut persisted = false;
        assert!(runtime.commit(&mut fake, bindings("Ctrl+C", "Ctrl+D"), || { persisted = true; Ok(()) }).is_err());
        assert!(!persisted);
        assert_eq!(fake.keys, old);
        assert_eq!(runtime.current, bindings("Ctrl+A", "Ctrl+B"));
    }

    #[test]
    fn write_failure_and_unregister_failure_restore_old_keys() {
        let mut runtime = Runtime::default();
        let mut fake = Fake::default();
        runtime.commit(&mut fake, bindings("Ctrl+A", "Ctrl+B"), || Ok(())).unwrap();
        let old = fake.keys.clone();
        assert!(runtime.commit(&mut fake, bindings("Ctrl+B", "Ctrl+A"), || Err::<(), _>("disk full".into())).is_err());
        assert_eq!(fake.keys, old);
        fake.fail_unregister = Some(key("Ctrl+B"));
        assert!(runtime.commit(&mut fake, bindings("Ctrl+C", "Ctrl+D"), || Ok(())).is_err());
        assert_eq!(fake.keys, old);
    }

    #[test]
    fn failed_restore_reports_degraded_state_and_can_be_repaired() {
        let mut runtime = Runtime::default();
        let mut fake = Fake::default();
        runtime.commit(&mut fake, bindings("Ctrl+A", "Ctrl+B"), || Ok(())).unwrap();
        fake.fail_register = Some(key("Ctrl+A"));
        let error = runtime.commit(&mut fake, bindings("Ctrl+C", "Ctrl+D"), || Err::<(), _>("disk full".into())).unwrap_err();
        assert!(error.contains("恢复失败"));
        assert!(runtime.current.0.iter().all(|(_, key)| key.is_none()));
        assert!(fake.keys.is_empty());
        fake.fail_register = None;
        runtime.commit(&mut fake, bindings("Ctrl+A", "Ctrl+B"), || Ok(())).unwrap();
        assert_eq!(fake.keys[&key("Ctrl+A")], Action::Chat);
        assert_eq!(fake.keys[&key("Ctrl+B")], Action::Answer);
    }

    #[test]
    fn imported_configuration_requires_restart_before_further_saves() {
        let mut runtime = Runtime::default();
        let mut fake = Fake::default();
        runtime.require_restart();
        assert!(runtime.ensure_live().is_err());
        assert!(runtime.commit(&mut fake, bindings("Ctrl+A", "Ctrl+B"), || Ok(())).is_err());
        assert_eq!(fake.operations, 0);
    }

    #[test]
    fn crossing_core_and_screenshot_ownership_requires_disabling_first() {
        let old: AppConfig = serde_json::from_value(serde_json::json!({
            "chatHotkey":"Ctrl+A", "actionHotkey":"Ctrl+B", "screenshot":{"enabled":true,"hotkey":"Ctrl+O"}
        })).unwrap();
        let mut next = old.clone();
        next.chat_hotkey = "Ctrl+O".into();
        next.screenshot.as_mut().unwrap().hotkey = "Ctrl+A".into();
        assert!(validate_owner_transition(&old, &next, true).is_err());
        assert!(validate_owner_transition(&old, &next, false).is_ok());
        let mut disabled = old.clone();
        disabled.chat_hotkey.clear();
        disabled.screenshot.as_mut().unwrap().hotkey.clear();
        assert!(validate_owner_transition(&old, &disabled, true).is_ok());
        assert!(validate_owner_transition(&disabled, &next, true).is_ok());
    }
}
