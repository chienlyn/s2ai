//! Resolve application storage once, before SQLite or any WebView is opened.
use std::{io, path::{Path, PathBuf}, sync::OnceLock};

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Storage {
    pub portable: bool,
    pub data_directory: PathBuf,
    pub webview_directory: PathBuf,
}

static STORAGE: OnceLock<Storage> = OnceLock::new();

impl Storage {
    fn resolve(exe: &Path, roaming: &Path, local: &Path, identifier: &str) -> io::Result<Self> {
        let directory = exe.parent().ok_or_else(|| io::Error::other("无法确定 EXE 目录"))?;
        let portable = match directory.join("portable.ini").metadata() {
            Ok(metadata) if metadata.is_file() => true,
            Ok(_) => return Err(io::Error::other("portable.ini 必须是文件，而不是目录")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => false,
            Err(error) => return Err(error),
        };
        Ok(Self {
            portable,
            data_directory: if portable { directory.join("data").join("Select2AI") } else { roaming.join("Select2AI") },
            webview_directory: if portable { directory.join("data").join("webview") } else { local.join(identifier) },
        })
    }

    fn prepare(&self) -> io::Result<()> {
        for directory in [&self.data_directory, &self.webview_directory] {
            std::fs::create_dir_all(directory)?;
            let probe = directory.join(format!(".select2ai-write-check-{}", std::process::id()));
            let file = std::fs::OpenOptions::new().write(true).create_new(true).open(&probe)?;
            drop(file);
            std::fs::remove_file(probe)?;
        }
        Ok(())
    }
}

pub fn initialize(identifier: &str) -> Result<(), String> {
    let env_path = |key| std::env::var_os(key).map(PathBuf::from)
        .ok_or_else(|| format!("缺少 Windows 环境变量 {key}"));
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let mut storage = Storage::resolve(&exe, &env_path("APPDATA")?, &env_path("LOCALAPPDATA")?, identifier)
        .map_err(|error| error.to_string())?;
    if let Some(override_path) = std::env::var_os("WEBVIEW2_USER_DATA_FOLDER") {
        let override_path = PathBuf::from(override_path);
        if storage.portable && override_path != storage.webview_directory {
            return Err("WEBVIEW2_USER_DATA_FOLDER 覆盖了便携目录。请移除该环境变量后重新启动；未切换到普通模式。".into());
        }
        storage.webview_directory = override_path;
    }
    storage.prepare().map_err(|error| format!(
        "无法写入数据目录。请将程序解压到可写位置后重新启动。\n{}\n{}\n{error}\n未切换到其他数据目录。",
        storage.data_directory.display(), storage.webview_directory.display()))?;
    STORAGE.set(storage).expect("storage initialized once before app startup");
    Ok(())
}

pub fn current() -> &'static Storage {
    STORAGE.get().expect("storage initialized before app startup")
}

/// Back up the selected data root before a Pro build opens or migrates SQLite.
/// SQLite's backup API includes committed WAL contents; copying only the main
/// database file could silently lose recent conversations.
pub fn backup_before_pro_upgrade() -> Result<(), String> {
    backup_pro_data(&current().data_directory).map(|_| ())
}

fn backup_pro_data(root: &Path) -> Result<Option<PathBuf>, String> {
    use std::io::Write;
    const MARKER: &str = "pro-upgrade-backup-v1.json";
    let marker_path = root.join(MARKER);
    match std::fs::read(&marker_path) {
        Ok(bytes) => {
            let marker: serde_json::Value = serde_json::from_slice(&bytes)
                .map_err(|_| "Pro 升级备份标记损坏，请检查数据目录中的备份".to_string())?;
            let name = marker["backup"].as_str().ok_or("Pro 升级备份标记缺少目录")?;
            if marker["schemaVersion"] != 1 || name.is_empty()
                || !name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
                || !root.join("backups").join(name).join("manifest.json").is_file()
            {
                return Err("Pro 升级备份标记无效或备份缺失，请先恢复备份".into());
            }
            return Ok(None);
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("无法读取 Pro 升级备份标记：{error}")),
    }
    std::fs::create_dir_all(root.join("backups")).map_err(|e| e.to_string())?;
    let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?.as_nanos();
    let name = format!("before-pro-{nonce}-{}", std::process::id());
    let backup = root.join("backups").join(&name);
    std::fs::create_dir(&backup).map_err(|e| e.to_string())?;
    let mut files = Vec::new();
    // Do not copy browser data, external vaults, environment credentials, or
    // Hermes DPAPI credentials. Those are outside the app's shared data root.
    for file in ["config.json", "modules.json", "license.json", "module-license.json", "sessions.db", "obsidian-writes.sqlite"] {
        let source = root.join(file);
        match source.metadata() {
            Ok(metadata) if metadata.is_file() => {}
            Ok(_) => return Err(format!("升级备份失败：{file} 不是文件；原数据未迁移")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("升级备份无法检查 {file}：{error}")),
        }
        let target = backup.join(file);
        if file.ends_with(".db") || file.ends_with(".sqlite") {
            let source_db = rusqlite::Connection::open_with_flags(&source,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|e| format!("升级备份无法读取 {file}：{e}"))?;
            source_db.backup(rusqlite::DatabaseName::Main, &target, None)
                .map_err(|e| format!("升级备份无法复制 {file}：{e}；请关闭其他实例后重试"))?;
        } else {
            std::fs::copy(&source, &target).map_err(|e| format!("升级备份无法复制 {file}：{e}"))?;
        }
        std::fs::OpenOptions::new().write(true).open(&target)
            .and_then(|f| f.sync_all()).map_err(|e| e.to_string())?;
        files.push(file);
    }
    let manifest = serde_json::json!({"schemaVersion":1,"files":files});
    let mut manifest_file = std::fs::OpenOptions::new().write(true).create_new(true)
        .open(backup.join("manifest.json")).map_err(|e| e.to_string())?;
    manifest_file.write_all(&serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?)
        .and_then(|_| manifest_file.sync_all()).map_err(|e| e.to_string())?;
    // Publish the completion marker only after every snapshot is complete.
    let temp_marker = root.join(format!(".pro-upgrade-{nonce}-{}.tmp", std::process::id()));
    let mut marker = std::fs::OpenOptions::new().write(true).create_new(true)
        .open(&temp_marker).map_err(|e| e.to_string())?;
    marker.write_all(&serde_json::to_vec(&serde_json::json!({"schemaVersion":1,"backup":name}))
        .map_err(|e| e.to_string())?).and_then(|_| marker.sync_all()).map_err(|e| e.to_string())?;
    drop(marker);
    std::fs::rename(&temp_marker, &marker_path).map_err(|e| format!("无法完成升级备份标记：{e}"))?;
    Ok(Some(backup))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_selects_exe_relative_storage_without_fallback() {
        let root = std::env::temp_dir().join(format!("select2ai-storage-{}", std::process::id()));
        let exe = root.join("package/Select2AI.exe");
        let roaming = root.join("roaming");
        let local = root.join("local");
        std::fs::create_dir_all(root.join("package/data")).unwrap();
        let normal = Storage::resolve(&exe, &roaming, &local, "com.select2ai.app").unwrap();
        assert!(!normal.portable, "a data folder alone must not silently change modes");
        assert_eq!(normal.data_directory, roaming.join("Select2AI"));
        assert_eq!(normal.webview_directory, local.join("com.select2ai.app"));
        let marker = root.join("package/portable.ini");
        std::fs::write(&marker, "").unwrap();
        let portable = Storage::resolve(&exe, &roaming, &local, "com.select2ai.app").unwrap();
        assert!(portable.portable);
        assert_eq!(portable.data_directory, root.join("package/data/Select2AI"));
        assert_eq!(portable.webview_directory, root.join("package/data/webview"));
        // An unusable selected root must fail, never create roaming storage.
        std::fs::write(&portable.data_directory, "not a directory").unwrap();
        assert!(portable.prepare().is_err());
        assert!(!roaming.exists());
        std::fs::remove_file(marker.clone()).unwrap();
        std::fs::create_dir(marker).unwrap();
        assert!(Storage::resolve(&exe, &roaming, &local, "com.select2ai.app").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn pro_backup_captures_wal_and_never_replaces_first_snapshot() {
        let root = std::env::temp_dir().join(format!("select2ai-pro-backup-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("config.json"), br#"{"futureModule":{"enabled":true}}"#).unwrap();
        let db = rusqlite::Connection::open(root.join("sessions.db")).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE messages(text TEXT); INSERT INTO messages VALUES ('preserved WAL');").unwrap();
        let backup = backup_pro_data(&root).unwrap().unwrap();
        let copied = rusqlite::Connection::open(backup.join("sessions.db")).unwrap();
        assert_eq!(copied.query_row("SELECT text FROM messages", [], |r| r.get::<_, String>(0)).unwrap(), "preserved WAL");
        assert_eq!(std::fs::read(backup.join("config.json")).unwrap(), std::fs::read(root.join("config.json")).unwrap());
        std::fs::write(root.join("config.json"), b"changed later").unwrap();
        assert!(backup_pro_data(&root).unwrap().is_none());
        assert_ne!(std::fs::read(backup.join("config.json")).unwrap(), b"changed later");
        drop(copied);
        drop(db);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn pro_backup_failure_never_publishes_completion_marker() {
        let root = std::env::temp_dir().join(format!("select2ai-pro-backup-error-{}", std::process::id()));
        std::fs::create_dir_all(root.join("sessions.db")).unwrap();
        assert!(backup_pro_data(&root).is_err());
        assert!(!root.join("pro-upgrade-backup-v1.json").exists());
        std::fs::remove_dir_all(root).unwrap();
    }
}
