//! UI language only. Never use this value for OCR, prompts, or model requests.
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocaleSnapshot {
    pub requested: String,
    pub effective: String,
    pub system_locale: String,
}

pub fn default_ui_locale() -> String { "system".into() }

/// Unsupported future locale strings remain persisted unchanged by the caller.
pub fn resolve(value: &str) -> &'static str {
    let normalized = value.replace('_', "-").to_ascii_lowercase();
    let parts: Vec<_> = normalized.split('-').collect();
    if parts.first() != Some(&"zh") { return "en"; }
    if parts.iter().skip(1).any(|part| matches!(*part, "hant" | "tw" | "hk" | "mo")) { return "en"; }
    if parts.len() == 1 || parts.iter().skip(1).any(|part| matches!(*part, "hans" | "cn" | "sg")) { "zh-CN" } else { "en" }
}

#[cfg(windows)]
fn system_locale() -> String {
    use windows::Win32::Globalization::{GetUserPreferredUILanguages, MUI_LANGUAGE_NAME};
    unsafe {
        let mut count = 0;
        let mut length = 0;
        if GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, windows::core::PWSTR::null(), &mut length).is_err()
            || length == 0 || length > 65536 { return "en".into(); }
        let mut buffer = vec![0u16; length as usize];
        if GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, windows::core::PWSTR(buffer.as_mut_ptr()), &mut length).is_err() { return "en".into(); }
        let end = buffer.iter().position(|c| *c == 0).unwrap_or(buffer.len());
        String::from_utf16(&buffer[..end]).ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "en".into())
    }
}

#[cfg(not(windows))]
fn system_locale() -> String { "en".into() }

pub fn snapshot(requested: &str) -> LocaleSnapshot {
    snapshot_with_system(requested, &system_locale())
}

pub fn snapshot_with_system(requested: &str, system: &str) -> LocaleSnapshot {
    LocaleSnapshot {
        requested: requested.into(),
        effective: resolve(if requested == "system" || requested.is_empty() { system } else { requested }).into(),
        system_locale: system.into(),
    }
}

/// The native menu has only these app-owned labels; system dialogs retain OS chrome.
pub fn native_text<'a>(locale: &str, key: &'a str) -> &'a str {
    match (locale, key) {
        ("zh-CN", "open-chat") => "打开聊天", (_, "open-chat") => "Open chat",
        ("zh-CN", "open-settings") => "设置", (_, "open-settings") => "Settings",
        ("zh-CN", "exit") => "退出", (_, "exit") => "Exit",
        ("zh-CN", "chat") => "聊天", (_, "chat") => "Chat",
        ("zh-CN", "toolbar") => "划词工具栏", (_, "toolbar") => "Selection toolbar",
        ("zh-CN", "action") => "动作", (_, "action") => "Action",
        ("zh-CN", "screenshot") => "截图", (_, "screenshot") => "Screenshot",
        ("zh-CN", "choose-config-folder") => "选择旧版 Select2AI 文件夹",
        (_, "choose-config-folder") => "Choose a legacy Select2AI folder",
        _ => key,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ui_language_does_not_rewrite_requested_or_future_locales() {
        for (requested, system, expected) in [("system","zh-SG","zh-CN"),("system","zh-Hant-TW","en"),("en-GB","zh-CN","en"),("fr-FR","zh-CN","en"),("zh-Hans","en","zh-CN"),("zh","en","zh-CN")] {
            let value = snapshot_with_system(requested,system);
            assert_eq!(value.requested, requested);
            assert_eq!(value.effective, expected);
        }
    }
}
