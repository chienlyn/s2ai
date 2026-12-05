//! Explicit settings import between storage locations.
//! Discovery reads known config locations only; nothing is merged or copied silently.
use crate::ai::AppConfig;
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

const MAX_CONFIG: u64 = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSummary {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub model: String,
    pub has_key: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigSummary {
    pub source_path: String,
    pub source_kind: String,
    pub bytes: u64,
    pub modified_ms: u64,
    pub providers: Vec<ProviderSummary>,
    pub action_count: usize,
    pub enabled_actions: usize,
    pub profile_count: usize,
    pub mcp_count: usize,
    pub obsidian_enabled: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationHint {
    pub current_config_path: String,
    pub current_exists: bool,
    pub current_summary: Option<ConfigSummary>,
    pub normal_config_path: String,
    pub normal_summary: Option<ConfigSummary>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportOutcome {
    pub summary: ConfigSummary,
    pub backup_path: Option<String>,
    pub config: AppConfig,
}

/// First-run continuity: when this storage has no config, adopt the richest
/// valid config found in the current package, sibling package folders, or the
/// normal user profile. Existing configurations are never replaced.
pub fn auto_inherit(
    data_directory: &Path,
    exe: &Path,
    normal_config: &Path,
) -> Result<Option<ImportOutcome>, String> {
    let current = data_directory.join("config.json");
    if current.is_file() {
        return Ok(None);
    }
    let exe_directory = exe.parent().ok_or("无法确定 EXE 目录")?;
    let mut candidates = Vec::new();
    add_candidate(normal_config, &mut candidates);
    for root in [Some(exe_directory), exe_directory.parent()]
        .into_iter()
        .flatten()
    {
        scan_root(root, &mut candidates);
    }
    let mut best: Option<(u64, u64, PathBuf)> = None;
    for candidate in candidates {
        if same_path(&candidate, &current) {
            continue;
        }
        let Ok((_, _, summary)) = read_summary(&candidate) else {
            continue;
        };
        let score = (summary.providers.len() as u64) * 1000
            + (summary.enabled_actions as u64) * 10
            + summary.action_count as u64
            + summary.profile_count as u64
            + summary.mcp_count as u64
            + u64::from(summary.obsidian_enabled);
        let key = (score, summary.modified_ms);
        if best
            .as_ref()
            .is_none_or(|(best_score, best_time, _)| key > (*best_score, *best_time))
        {
            best = Some((score, summary.modified_ms, candidate));
        }
    }
    match best {
        Some((_, _, source)) => import_path(&source, data_directory).map(Some),
        None => Ok(None),
    }
}

fn add_candidate(path: &Path, candidates: &mut Vec<PathBuf>) {
    if path.is_file() {
        candidates.push(path.to_path_buf());
    }
}

fn add_package(path: &Path, candidates: &mut Vec<PathBuf>) {
    for relative in [
        ["data", "Select2AI", "config.json"].as_slice(),
        ["Select2AI", "data", "Select2AI", "config.json"].as_slice(),
        ["config.json"].as_slice(),
    ] {
        let mut candidate = path.to_path_buf();
        for part in relative {
            candidate.push(part);
        }
        add_candidate(&candidate, candidates);
    }
}

fn scan_root(root: &Path, candidates: &mut Vec<PathBuf>) {
    if !root.is_dir() {
        return;
    }
    add_package(root, candidates);
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.take(256).flatten() {
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            add_package(&entry.path(), candidates);
        }
    }
}

fn same_path(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

/// Accept a package root, a `data/Select2AI` directory, or the config directory.
pub fn resolve_config(folder: &Path) -> Result<PathBuf, String> {
    if !folder.is_dir() {
        return Err("请选择一个存在的文件夹".into());
    }
    for candidate in [
        folder.join("config.json"),
        folder.join("data").join("Select2AI").join("config.json"),
        folder
            .join("Select2AI")
            .join("data")
            .join("Select2AI")
            .join("config.json"),
    ] {
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    Err("该文件夹中没有找到 config.json；请选择旧版程序文件夹或其 data\\Select2AI 目录".into())
}

fn kind(path: &Path) -> &'static str {
    let data = path.parent().and_then(Path::file_name);
    let owner = path
        .parent()
        .and_then(Path::parent)
        .and_then(Path::file_name);
    if data.is_some_and(|name| name == "Select2AI") && owner.is_some_and(|name| name == "data") {
        "portable"
    } else {
        "folder"
    }
}

fn read_summary(path: &Path) -> Result<(Vec<u8>, AppConfig, ConfigSummary), String> {
    let metadata = fs::metadata(path).map_err(|e| format!("无法读取配置文件：{e}"))?;
    if !metadata.is_file() {
        return Err("配置来源不是文件".into());
    }
    if metadata.len() > MAX_CONFIG {
        return Err("配置文件超过 2 MiB，未导入".into());
    }
    let bytes = fs::read(path).map_err(|e| format!("无法读取配置文件：{e}"))?;
    let text = std::str::from_utf8(&bytes).map_err(|_| "配置文件不是 UTF-8 文本")?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let value: serde_json::Value = serde_json::from_str(text)
        .map_err(|e| format!("不是有效的 Select2AI 配置：{e}"))?;
    if !value.is_object() {
        return Err("配置根节点必须是 JSON 对象".into());
    }
    // Import is a storage operation. Module availability and business rules are
    // reconciled by the caller; an unavailable Pro implementation cannot veto
    // importing an otherwise valid shared configuration.
    let config: AppConfig = serde_json::from_value(value)
        .map_err(|e| format!("不是有效的 Select2AI 配置：{e}"))?;
    let summary = ConfigSummary {
        source_path: path.to_string_lossy().into_owned(),
        source_kind: kind(path).into(),
        bytes: metadata.len(),
        modified_ms: metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|age| age.as_millis() as u64)
            .unwrap_or(0),
        providers: config
            .ai_providers
            .iter()
            .map(|provider| ProviderSummary {
                id: provider.id.clone(),
                name: provider.name.clone(),
                base_url: provider.base_url.clone(),
                model: provider.model.clone(),
                has_key: provider
                    .api_key
                    .as_deref()
                    .is_some_and(|key| !key.is_empty()),
            })
            .collect(),
        action_count: config.action_items.len(),
        enabled_actions: config.action_items.iter().filter(|a| a.enabled).count(),
        profile_count: config.prompt_profiles.len(),
        mcp_count: config.mcp_servers.len(),
        obsidian_enabled: config.obsidian.as_ref().is_some_and(|o| o.enabled),
    };
    Ok((bytes, config, summary))
}

pub fn inspect(folder: &Path) -> Result<ConfigSummary, String> {
    let path = resolve_config(folder)?;
    read_summary(&path).map(|(_, _, summary)| summary)
}

pub fn hint(current_config: &Path, normal_config: &Path) -> MigrationHint {
    let same = match (current_config.canonicalize(), normal_config.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => current_config == normal_config,
    };
    MigrationHint {
        current_config_path: current_config.to_string_lossy().into_owned(),
        current_exists: current_config.is_file(),
        current_summary: read_summary(current_config)
            .ok()
            .map(|(_, _, summary)| summary),
        normal_config_path: normal_config.to_string_lossy().into_owned(),
        normal_summary: if same {
            None
        } else {
            read_summary(normal_config)
                .ok()
                .map(|(_, _, summary)| summary)
        },
    }
}

fn backup_path(directory: &Path) -> PathBuf {
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let base = directory.join(format!("config.backup-{stamp}.json"));
    if !base.exists() {
        return base;
    }
    for index in 1..1000 {
        let candidate = directory.join(format!("config.backup-{stamp}-{index}.json"));
        if !candidate.exists() {
            return candidate;
        }
    }
    directory.join(format!("config.backup-{stamp}-{}.json", std::process::id()))
}

/// Validate JSON and the shared DTO before touching the current configuration.
/// Preserve the raw document; module business validation belongs to reconcile.
pub fn import(folder: &Path, data_directory: &Path) -> Result<ImportOutcome, String> {
    let source = resolve_config(folder)?;
    import_path(&source, data_directory)
}

fn import_path(source: &Path, data_directory: &Path) -> Result<ImportOutcome, String> {
    let current = data_directory.join("config.json");
    if same_path(source, &current) {
        return Err("当前配置就是导入来源，无需导入".into());
    }
    let (bytes, config, summary) = read_summary(source)?;
    let text = std::str::from_utf8(&bytes).map_err(|_| "配置文件不是 UTF-8 文本")?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let value: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("不是有效的 JSON：{e}"))?;
    if !value.is_object() {
        return Err("配置根节点必须是 JSON 对象".into());
    }
    fs::create_dir_all(data_directory).map_err(|e| format!("无法创建数据目录：{e}"))?;
    let backup = if current.is_file() {
        let backup = backup_path(data_directory);
        fs::copy(&current, &backup).map_err(|e| format!("无法备份当前配置：{e}"))?;
        Some(backup)
    } else {
        None
    };
    let pretty = serde_json::to_string_pretty(&value).map_err(|e| e.to_string())?;
    fs::write(&current, pretty).map_err(|e| format!("无法写入配置：{e}"))?;
    Ok(ImportOutcome {
        summary,
        backup_path: backup.map(|path| path.to_string_lossy().into_owned()),
        config,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct Fixture {
        base: PathBuf,
    }
    impl Fixture {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let base = std::env::temp_dir().join(format!(
                "select2ai-import-{}-{}-{}",
                std::process::id(),
                chrono::Local::now().format("%H%M%S%f"),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&base).unwrap();
            Self { base }
        }
        fn config(&self, name: &str, json: &str) -> PathBuf {
            let directory = self.base.join(name);
            fs::create_dir_all(&directory).unwrap();
            let path = directory.join("config.json");
            fs::write(&path, json).unwrap();
            path
        }
        fn current(&self) -> PathBuf {
            self.base.join("current")
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    const CONFIG: &str = r#"{
        "aiProviders":[{"id":"provider","name":"来源","baseUrl":"https://example.test/v1","apiKey":"super-secret-key","model":"m"}],
        "defaultProviderId":"provider",
        "actionItems":[{"id":"capture","name":"摘录","enabled":true,"obsidianCapture":{}}],
        "promptProfiles":[{"id":"profile","name":"Profile"}],
        "mcpServers":[],
        "futureField":{"keep":true}
    }"#;

    #[test]
    fn package_root_data_directory_and_config_directory_resolve() {
        let f = Fixture::new();
        let direct = f.config("direct", CONFIG);
        assert_eq!(resolve_config(&f.base.join("direct")).unwrap(), direct);
        let package = f.base.join("package");
        fs::create_dir_all(package.join("data/Select2AI")).unwrap();
        fs::copy(&direct, package.join("data/Select2AI/config.json")).unwrap();
        assert_eq!(
            resolve_config(&package).unwrap(),
            package.join("data/Select2AI/config.json")
        );
        assert_eq!(
            resolve_config(&package.join("data/Select2AI")).unwrap(),
            package.join("data/Select2AI/config.json")
        );
        assert!(resolve_config(&f.base.join("missing")).is_err());
    }

    #[test]
    fn inspect_never_exposes_keys_and_import_backs_up_and_preserves_unknown_fields() {
        let f = Fixture::new();
        let source = f.config("old", CONFIG);
        let summary = inspect(&f.base.join("old")).unwrap();
        assert_eq!(summary.providers[0].name, "来源");
        assert_eq!(summary.providers[0].model, "m");
        assert!(summary.providers[0].has_key);
        let exported = serde_json::to_string(&summary).unwrap();
        assert!(
            !exported.contains("super-secret-key"),
            "summary leaked a key"
        );
        assert_eq!(summary.action_count, 1);
        assert_eq!(summary.profile_count, 1);

        let current = f.current();
        fs::create_dir_all(&current).unwrap();
        fs::write(current.join("config.json"), r#"{"actionItems":[]}"#).unwrap();
        let outcome = import(&f.base.join("old"), &current).unwrap();
        let backup = outcome
            .backup_path
            .expect("existing config must be backed up");
        assert_eq!(
            fs::read_to_string(&backup).unwrap(),
            r#"{"actionItems":[]}"#
        );
        let saved: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(current.join("config.json")).unwrap())
                .unwrap();
        assert_eq!(saved["futureField"]["keep"], true);
        assert_eq!(saved["aiProviders"][0]["apiKey"], "super-secret-key");
        assert_eq!(
            saved["actionItems"][0]["obsidianCapture"],
            serde_json::json!({})
        );
        assert_eq!(
            fs::read_to_string(source).unwrap(),
            CONFIG,
            "source is read-only"
        );
        assert!(import(&current, &current).is_err());
    }

    #[test]
    fn import_preserves_inactive_pro_business_config_and_future_nested_fields() {
        let f = Fixture::new();
        let original = serde_json::json!({
            "actionItems":[{"id":"capture","prompt":"conflicts while inactive","obsidianCapture":{"notePath":"../escape.md","future":{"nested":[{"keep":true}]}}},{"id":"local","cli":{"launcher":"missing.exe","future":{"keep":1}}}],
            "obsidian":{"enabled":true,"vaultPath":"","future":{"keep":2}},
            "screenshot":{"enabled":true,"hotkey":"invalid shortcut","actionId":"missing","future":{"keep":3}},
            "mcpServers":[{"id":"future","name":"Future","transport":"future-transport","future":{"keep":4}}]
        });
        f.config("pro-source", &original.to_string());
        let outcome = import(&f.base.join("pro-source"), &f.current()).unwrap();
        assert_eq!(outcome.summary.action_count, 2);
        let disk: serde_json::Value = serde_json::from_slice(&fs::read(f.current().join("config.json")).unwrap()).unwrap();
        assert_eq!(disk, original);
        let summary = inspect(&f.base.join("pro-source")).unwrap();
        assert_eq!(summary.mcp_count, 1);
    }

    #[test]
    fn invalid_or_unsafe_sources_leave_current_configuration_untouched() {
        let f = Fixture::new();
        let current = f.current();
        fs::create_dir_all(&current).unwrap();
        fs::write(current.join("config.json"), r#"{"actionItems":[]}"#).unwrap();
        let before = fs::read_to_string(current.join("config.json")).unwrap();
        for (name, body) in [
            ("bad-json", "{not json"),
            ("wrong-root", "[]"),
            ("wrong-type", r#"{"actionItems":"not-an-array"}"#),
        ] {
            f.config(name, body);
            assert!(import(&f.base.join(name), &current).is_err(), "{name}");
            assert_eq!(
                fs::read_to_string(current.join("config.json")).unwrap(),
                before
            );
            assert!(!fs::read_dir(&current).unwrap().any(|entry| entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with("config.backup-")));
        }
        fs::write(f.config("large", "{}"), "x".repeat(MAX_CONFIG as usize + 1)).unwrap();
        assert!(import(&f.base.join("large"), &current).is_err());
    }

    #[test]
    fn auto_inherit_only_runs_when_missing_and_prefers_richest_candidate() {
        let f = Fixture::new();
        f.config("old-package/data/Select2AI", CONFIG);
        let normal = f.config("normal", r#"{"actionItems":[{"id":"n"}]}"#);
        let exe = f.base.join("new-package/Select2AI.exe");
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        let data = f.base.join("new-package/data/Select2AI");
        let outcome = auto_inherit(&data, &exe, &normal).unwrap().unwrap();
        assert_eq!(outcome.summary.providers.len(), 1);
        assert!(outcome.summary.source_path.contains("old-package"));
        assert!(data.join("config.json").is_file());
        assert!(
            auto_inherit(&data, &exe, &normal).unwrap().is_none(),
            "existing config is never replaced"
        );
    }

    #[test]
    fn migration_hint_exposes_both_sides_without_offering_the_same_file() {
        let f = Fixture::new();
        let normal = f.config("normal", CONFIG);
        let current = f.base.join("portable/Select2AI/config.json");
        fs::create_dir_all(current.parent().unwrap()).unwrap();
        let missing = hint(&current, &normal);
        assert!(!missing.current_exists);
        assert!(missing.current_summary.is_none());
        assert_eq!(missing.normal_summary.unwrap().providers.len(), 1);
        fs::write(&current, r#"{"actionItems":[]}"#).unwrap();
        let partial = hint(&current, &normal);
        assert!(partial.current_exists);
        assert_eq!(partial.current_summary.unwrap().providers.len(), 0);
        assert_eq!(partial.normal_summary.unwrap().providers.len(), 1);
        fs::copy(&normal, &current).unwrap();
        assert!(hint(&current, &current).normal_summary.is_none());
    }
}
