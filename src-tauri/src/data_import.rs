//! Explicit replacement of settings and local SQLite history, applied only at startup.
//! Acquire and retain DataRootGuard before opening any database. A failed apply must
//! abort startup; never continue with a possibly incomplete transaction.
use crate::config_import::{self, ConfigSummary};
use rusqlite::{backup::{Backup, StepResult}, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs::{self, File, OpenOptions}, io::{Read, Write}, path::{Path, PathBuf}, sync::atomic::{AtomicU64, Ordering}, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};

const FILES: [&str; 3] = ["config.json", "sessions.db", "obsidian-writes.sqlite"];
const STAGING: &str = "data-import-staging";
const PENDING: &str = "data-import-pending.json";
const MAX_CONFIG: u64 = 2 * 1024 * 1024;
const MAX_DATABASE: u64 = 2 * 1024 * 1024 * 1024;
const MAX_TOTAL: u64 = 5 * 1024 * 1024 * 1024;
static SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataImportFile {
    pub name: String,
    pub kind: String,
    pub source_present: bool,
    pub bytes: u64,
    pub action: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataImportSummary {
    pub source_directory: String,
    pub config: ConfigSummary,
    pub files: Vec<DataImportFile>,
    pub mode: String,
    pub missing_database_behavior: String,
    pub notes: Vec<String>,
    pub excluded: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataImportReceipt {
    pub id: String,
    pub stage_path: String,
    pub restart_required: bool,
    pub summary: DataImportSummary,
}

/// Keep alive for the whole process, including stage commands. The lock file is
/// persistent: removing a locked pathname would permit two independent locks.
pub struct DataRootGuard {
    root: PathBuf,
    _file: File,
}

pub fn acquire_data_root_lock(data_root: &Path) -> Result<DataRootGuard, String> {
    fs::create_dir_all(data_root).map_err(err)?;
    let root = data_root.canonicalize().map_err(err)?;
    let path = root.join(".data-import.lock");
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    let file = options.open(path).map_err(|e| format!("其他实例正在使用此数据目录，请关闭后重试：{e}"))?;
    #[cfg(unix)]
    lock_unix(&file)?;
    #[cfg(not(any(windows, unix)))]
    return Err("此平台不支持数据目录独占锁".into());
    Ok(DataRootGuard { root, _file: file })
}

#[cfg(unix)]
fn lock_unix(file: &File) -> Result<(), String> {
    use std::os::fd::AsRawFd;
    unsafe extern "C" { fn flock(fd: i32, operation: i32) -> i32; }
    // LOCK_EX | LOCK_NB. flock locks are released when the descriptor closes.
    if unsafe { flock(file.as_raw_fd(), 2 | 4) } != 0 {
        return Err("其他实例正在使用此数据目录，请关闭后重试".into());
    }
    Ok(())
}

fn err(error: impl std::fmt::Display) -> String { error.to_string() }
fn exists_file(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_symlink() || !m.is_file() => Err(format!("必须是普通文件（不接受链接）：{}", path.display())),
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(err(e)),
    }
}
fn size(path: &Path, maximum: u64) -> Result<u64, String> {
    if !exists_file(path)? { return Err(format!("文件缺失：{}", path.display())); }
    let n = fs::metadata(path).map_err(err)?.len();
    if n > maximum { return Err(format!("文件超过导入限额：{}", path.display())); }
    Ok(n)
}
fn source(folder: &Path, root: &Path) -> Result<PathBuf, String> {
    let config = config_import::resolve_config(folder)?;
    let directory = config.parent().ok_or("配置来源没有父目录")?.canonicalize().map_err(err)?;
    if root.exists() && root.canonicalize().map_err(err)? == directory {
        return Err("来源就是当前数据目录，无需导入".into());
    }
    if root.join("config.json").exists() && root.join("config.json").canonicalize().map_err(err)? == config.canonicalize().map_err(err)? {
        return Err("来源就是当前配置，无需导入".into());
    }
    Ok(directory)
}
fn validate_config(path: &Path) -> Result<(), String> {
    size(path, MAX_CONFIG)?;
    let bytes = fs::read(path).map_err(err)?;
    let text = std::str::from_utf8(&bytes).map_err(err)?.trim_start_matches('\u{feff}');
    let value: serde_json::Value = serde_json::from_str(text).map_err(err)?;
    if !value.is_object() { return Err("配置根节点必须是 JSON 对象".into()); }
    let _: crate::ai::AppConfig = serde_json::from_value(value).map_err(err)?;
    Ok(())
}
fn readonly_db(path: &Path) -> Result<Connection, String> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(err)?;
    db.busy_timeout(Duration::from_millis(500)).map_err(err)?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;").map_err(err)?;
    Ok(db)
}
fn validate_db(db: &Connection) -> Result<u64, String> {
    let pages: u64 = db.query_row("PRAGMA page_count", [], |row| row.get(0)).map_err(err)?;
    let page_size: u64 = db.query_row("PRAGMA page_size", [], |row| row.get(0)).map_err(err)?;
    let bytes = pages.checked_mul(page_size).ok_or("数据库大小溢出")?;
    if bytes > MAX_DATABASE { return Err("数据库超过 2 GiB 导入限额".into()); }
    let start = Instant::now();
    let mut statement = db.prepare("PRAGMA integrity_check(1)").map_err(err)?;
    let mut rows = statement.query([]).map_err(err)?;
    let result: String = rows.next().map_err(err)?.ok_or("数据库完整性检查无结果")?.get(0).map_err(err)?;
    if result != "ok" || rows.next().map_err(err)?.is_some() { return Err(format!("数据库完整性检查失败：{result}")); }
    if start.elapsed() > Duration::from_secs(60) { return Err("数据库完整性检查超过时间限额".into()); }
    Ok(bytes)
}
fn database_size(path: &Path) -> Result<u64, String> {
    size(path, MAX_DATABASE)?;
    let wal = PathBuf::from(format!("{}-wal", path.display()));
    if exists_file(&wal)? { size(&wal, MAX_DATABASE)?; }
    validate_db(&readonly_db(path)?)
}

pub fn inspect_data_import(folder: &Path, data_root: &Path) -> Result<DataImportSummary, String> {
    let directory = source(folder, data_root)?;
    let config = config_import::inspect(&directory)?;
    validate_config(&directory.join(FILES[0]))?;
    let mut total = 0u64;
    let mut files = Vec::new();
    for name in FILES {
        let path = directory.join(name);
        let present = exists_file(&path)?;
        let bytes = if !present { 0 } else if name == FILES[0] { size(&path, MAX_CONFIG)? } else { database_size(&path)? };
        total = total.checked_add(bytes).ok_or("导入大小溢出")?;
        if total > MAX_TOTAL { return Err("导入总量超过 5 GiB".into()); }
        files.push(DataImportFile { name: name.into(), kind: if name == FILES[0] { "config" } else { "sqlite" }.into(), source_present: present, bytes, action: if present { "replace" } else { "preserve-current" }.into() });
    }
    Ok(DataImportSummary {
        source_directory: directory.to_string_lossy().into_owned(), config, files,
        mode: "replace-present-files".into(), missing_database_behavior: "preserve-current".into(),
        notes: vec!["重启后以来源中存在的文件替换当前对应文件，不合并；将先备份当前文件。".into(), "来源缺失的 sessions.db 或 obsidian-writes.sqlite 保留当前对应数据库；没有这两个文件时仅导入设置。".into(), "SQLite 快照包含已提交的 WAL；导入不会复制外部 Obsidian vault 或附件内容。".into(), "模块偏好和许可不导入；当前授权保持独立，不会因导入自动解锁 Pro。".into()],
        excluded: vec!["modules.json", "license.json", "module-license.json", "environment credentials", "DPAPI credentials", "external vaults and attachments"].into_iter().map(str::to_owned).collect(),
    })
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Fingerprint { bytes: u64, sha256: String }
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry { name: String, fingerprint: Fingerprint }
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest { schema_version: u32, id: String, files: Vec<Entry> }
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Original { name: String, fingerprint: Option<Fingerprint> }
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OriginalManifest { schema_version: u32, files: Vec<Original> }
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pending { schema_version: u32, id: String }
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "kebab-case", deny_unknown_fields)]
enum Event { Begin, Replacing { name: String }, Committed, RolledBack }

fn fingerprint(path: &Path) -> Result<Fingerprint, String> {
    let mut file = File::open(path).map_err(err)?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 65536];
    let mut bytes = 0u64;
    loop {
        let count = file.read(&mut buffer).map_err(err)?;
        if count == 0 { break; }
        bytes += count as u64;
        if bytes > MAX_TOTAL { return Err("文件超过事务备份限额".into()); }
        hash.update(&buffer[..count]);
    }
    Ok(Fingerprint { bytes, sha256: format!("{:x}", hash.finalize()) })
}
fn matches(path: &Path, expected: &Fingerprint) -> Result<(), String> {
    let actual = fingerprint(path)?;
    if actual.bytes != expected.bytes || actual.sha256 != expected.sha256 { return Err(format!("文件已变化或校验失败：{}", path.display())); }
    Ok(())
}
fn write_new(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = OpenOptions::new().write(true).create_new(true).open(path).map_err(err)?;
    file.write_all(bytes).and_then(|_| file.sync_all()).map_err(err)
}
fn json_new(path: &Path, value: &impl Serialize) -> Result<(), String> { write_new(path, &serde_json::to_vec_pretty(value).map_err(err)?) }
fn json_read<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T, String> {
    size(path, MAX_CONFIG)?;
    serde_json::from_slice(&fs::read(path).map_err(err)?).map_err(err)
}
fn copy_sync(source: &Path, target: &Path) -> Result<(), String> {
    // create_new prevents unexpected replacement and rejects existing symlinks.
    let mut input = File::open(source).map_err(err)?;
    let mut output = OpenOptions::new().write(true).create_new(true).open(target).map_err(err)?;
    std::io::copy(&mut input, &mut output).map_err(err)?;
    output.sync_all().map_err(err)
}
fn snapshot(source: &Path, target: &Path) -> Result<(), String> {
    size(source, MAX_DATABASE)?;
    let from = readonly_db(source)?;
    validate_db(&from)?;
    let mut to = Connection::open_with_flags(target, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE).map_err(err)?;
    {
        let backup = Backup::new(&from, &mut to).map_err(err)?;
        let start = Instant::now();
        loop {
            match backup.step(256).map_err(err)? {
                StepResult::Done => break,
                StepResult::Busy | StepResult::Locked => return Err("数据库正在写入，请稍后重新导入".into()),
                StepResult::More => {},
                _ => return Err("未知 SQLite backup 状态".into()),
            }
            if start.elapsed() > Duration::from_secs(60) { return Err("SQLite 快照超时，请关闭来源实例后重试".into()); }
            if backup.progress().pagecount as u64 > MAX_DATABASE / 512 { return Err("SQLite 快照超过限额".into()); }
        }
    }
    to.execute_batch("PRAGMA journal_mode=DELETE;").map_err(err)?;
    validate_db(&to)?;
    to.close().map_err(|(_, e)| err(e))?;
    OpenOptions::new().write(true).open(target).and_then(|f| f.sync_all()).map_err(err)
}

/// Called only after explicit UI confirmation. Never replaces a live file.
pub fn stage_data_import(folder: &Path, data_root: &Path) -> Result<DataImportReceipt, String> {
    let summary = inspect_data_import(folder, data_root)?;
    fs::create_dir_all(data_root).map_err(err)?;
    if data_root.join(PENDING).exists() { return Err("已有等待重启的数据导入，请先完成或处理该导入".into()); }
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).map_err(err)?.as_nanos();
    let id = format!("{nonce}-{}-{}", std::process::id(), SEQUENCE.fetch_add(1, Ordering::Relaxed));
    let parent = data_root.join(STAGING);
    fs::create_dir_all(&parent).map_err(err)?;
    let directory = parent.join(&id);
    fs::create_dir(&directory).map_err(err)?;
    let result = (|| {
        let source = PathBuf::from(&summary.source_directory);
        let mut entries = Vec::new();
        for file in summary.files.iter().filter(|f| f.source_present) {
            let target = directory.join(&file.name);
            if file.kind == "sqlite" { snapshot(&source.join(&file.name), &target)?; }
            else { copy_sync(&source.join(&file.name), &target)?; validate_config(&target)?; }
            entries.push(Entry { name: file.name.clone(), fingerprint: fingerprint(&target)? });
        }
        // Re-inspect the exact staged config, not the possibly changing source.
        let config = config_import::inspect(&directory)?;
        let mut summary = summary;
        summary.config = config;
        summary.config.source_path = source.join("config.json").to_string_lossy().into_owned();
        for entry in &entries {
            if let Some(file) = summary.files.iter_mut().find(|f| f.name == entry.name) { file.bytes = entry.fingerprint.bytes; }
        }
        json_new(&directory.join("manifest.json"), &Manifest { schema_version: 1, id: id.clone(), files: entries })?;
        // Single publication point; racing stages cannot silently replace one another.
        json_new(&data_root.join(PENDING), &Pending { schema_version: 1, id: id.clone() })?;
        Ok(DataImportReceipt { id: id.clone(), stage_path: directory.to_string_lossy().into_owned(), restart_required: true, summary })
    })();
    if result.is_err() { let _ = fs::remove_dir_all(&directory); }
    result
}

fn component_names(files: &[Entry]) -> Vec<String> {
    let mut names = Vec::new();
    for file in files {
        names.push(file.name.clone());
        if file.name != "config.json" {
            for suffix in ["-wal", "-shm", "-journal"] { names.push(format!("{}{suffix}", file.name)); }
        }
    }
    names
}
fn validate_manifest(manifest: &Manifest, id: &str) -> Result<(), String> {
    if manifest.schema_version != 1 || manifest.id != id || manifest.files.is_empty() { return Err("导入 manifest 无效".into()); }
    let mut seen = std::collections::HashSet::new();
    for entry in &manifest.files {
        if !FILES.contains(&entry.name.as_str()) || !seen.insert(&entry.name) { return Err("导入 manifest 有未知或重复文件".into()); }
    }
    if !seen.contains(&"config.json".to_string()) { return Err("导入 manifest 缺少配置".into()); }
    Ok(())
}
fn append_event(directory: &Path, event: &Event) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(event).map_err(err)?;
    bytes.push(b'\n');
    let mut file = OpenOptions::new().create(true).append(true).open(directory.join("journal.jsonl")).map_err(err)?;
    file.write_all(&bytes).and_then(|_| file.sync_all()).map_err(err)
}
fn read_events(directory: &Path) -> Result<Vec<Event>, String> {
    let path = directory.join("journal.jsonl");
    if !exists_file(&path)? { return Ok(Vec::new()); }
    size(&path, MAX_CONFIG)?;
    let bytes = fs::read(path).map_err(err)?;
    if !bytes.ends_with(b"\n") { return Err("导入 journal 不完整；已停止启动，请从事务备份恢复".into()); }
    bytes.split(|c| *c == b'\n').filter(|line| !line.is_empty()).map(|line| serde_json::from_slice(line).map_err(err)).collect()
}

/// Windows denies read/write sharing while allowing our rename/delete of the
/// old file. Existing SQLite handles (including idle instances) make this fail.
fn lock_existing(path: &Path) -> Result<File, String> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(4); // FILE_SHARE_DELETE only
    }
    let file = options.open(path).map_err(|e| format!("数据文件仍被其他实例占用，请关闭后重试：{}：{e}", path.display()))?;
    #[cfg(unix)]
    lock_unix(&file)?;
    Ok(file)
}
fn check_originals(root: &Path, originals: &OriginalManifest) -> Result<(), String> {
    for original in &originals.files {
        let path = root.join(&original.name);
        match &original.fingerprint {
            Some(expected) => matches(&path, expected)?,
            None if exists_file(&path)? => return Err("备份期间当前数据发生变化，请关闭其他实例后重试".into()),
            None => {},
        }
    }
    Ok(())
}
fn originals_manifest(backup: &Path, names: &[String]) -> Result<OriginalManifest, String> {
    let manifest: OriginalManifest = json_read(&backup.join("manifest.json"))?;
    if manifest.schema_version != 1 || manifest.files.len() != names.len() { return Err("事务原始文件 manifest 无效".into()); }
    for (entry, expected) in manifest.files.iter().zip(names) {
        if &entry.name != expected { return Err("事务原始文件 manifest 路径无效".into()); }
        if let Some(fp) = &entry.fingerprint { matches(&backup.join("originals").join(&entry.name), fp)?; }
    }
    Ok(manifest)
}
fn restore(root: &Path, directory: &Path, originals: &OriginalManifest) -> Result<(), String> {
    // Validate every backup before touching anything. The root lock remains held.
    for original in &originals.files {
        if let Some(fp) = &original.fingerprint { matches(&directory.join("backup/originals").join(&original.name), fp)?; }
    }
    // Remove sidecars before restoring main files so stale WAL cannot be replayed.
    for original in originals.files.iter().rev() {
        let target = root.join(&original.name);
        if exists_file(&target)? { fs::remove_file(target).map_err(err)?; }
    }
    for original in &originals.files {
        if original.fingerprint.is_some() { copy_sync(&directory.join("backup/originals").join(&original.name), &root.join(&original.name))?; }
    }
    append_event(directory, &Event::RolledBack)
}

/// Convenience wrapper for tools/tests. Production startup should acquire the
/// guard first, call the locked variant, and retain it until process shutdown.
pub fn apply_staged_import(data_root: &Path) -> Result<(), String> {
    let guard = acquire_data_root_lock(data_root)?;
    apply_staged_import_locked(data_root, &guard)
}

pub fn apply_staged_import_locked(data_root: &Path, guard: &DataRootGuard) -> Result<(), String> {
    apply_inner(data_root, guard, None)
}

fn apply_inner(data_root: &Path, guard: &DataRootGuard, fail_after: Option<usize>) -> Result<(), String> {
    if data_root.canonicalize().map_err(err)? != guard.root { return Err("数据目录锁不匹配".into()); }
    let pending_path = data_root.join(PENDING);
    if !exists_file(&pending_path)? { return Ok(()); }
    let pending: Pending = json_read(&pending_path)?;
    if pending.schema_version != 1 || pending.id.is_empty() || !pending.id.bytes().all(|c| c.is_ascii_digit() || c == b'-') { return Err("等待导入标记无效".into()); }
    let directory = data_root.join(STAGING).join(&pending.id);
    let manifest: Manifest = json_read(&directory.join("manifest.json"))?;
    validate_manifest(&manifest, &pending.id)?;
    let names = component_names(&manifest.files);
    let events = read_events(&directory)?;
    if events.iter().any(|e| matches!(e, Event::Committed)) {
        fs::remove_file(pending_path).map_err(err)?;
        return Ok(());
    }
    if events.iter().any(|e| matches!(e, Event::RolledBack)) {
        let originals = originals_manifest(&directory.join("backup"), &names)?;
        check_originals(data_root, &originals)?;
        fs::remove_file(pending_path).map_err(err)?;
        return Ok(());
    }
    if !events.is_empty() {
        let originals = originals_manifest(&directory.join("backup"), &names)?;
        let locks = originals.files.iter().filter_map(|f| {
            let p = data_root.join(&f.name);
            match exists_file(&p) { Ok(true) => Some(lock_existing(&p)), Ok(false) => None, Err(e) => Some(Err(e)) }
        }).collect::<Result<Vec<_>, _>>()?;
        let quarantine = directory.join(format!("recovery-{}-{}", std::process::id(), SEQUENCE.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir(&quarantine).map_err(err)?;
        for original in &originals.files {
            let current = data_root.join(&original.name);
            if exists_file(&current)? { fs::rename(&current, quarantine.join(&original.name)).map_err(err)?; }
        }
        drop(locks);
        restore(data_root, &directory, &originals)?;
        return Err("检测到未完成的数据导入，已恢复导入前文件；本次启动已停止".into());
    }
    for entry in &manifest.files {
        let path = directory.join(&entry.name);
        matches(&path, &entry.fingerprint)?;
        if entry.name == "config.json" { validate_config(&path)?; } else { database_size(&path)?; }
    }
    let backup = directory.join("backup");
    // A crash before Begin never modified current data. An incomplete preflight
    // backup is disposable, but never discard a journaled transaction backup.
    if backup.exists() { fs::remove_dir_all(&backup).map_err(err)?; }
    fs::create_dir_all(backup.join("originals")).map_err(err)?;
    fs::create_dir(backup.join("sqlite-snapshots")).map_err(err)?;
    // Snapshot SQLite through its API, and retain exact raw main/WAL/SHM bundles
    // for rollback. Verify they stayed unchanged before entering the transaction.
    for entry in &manifest.files {
        let path = data_root.join(&entry.name);
        if entry.name != "config.json" && exists_file(&path)? { snapshot(&path, &backup.join("sqlite-snapshots").join(&entry.name))?; }
    }
    let mut originals = OriginalManifest { schema_version: 1, files: Vec::new() };
    for name in &names {
        let path = data_root.join(name);
        let fp = if exists_file(&path)? { Some(fingerprint(&path)?) } else { None };
        originals.files.push(Original { name: name.clone(), fingerprint: fp });
    }
    for original in &originals.files {
        if original.fingerprint.is_some() { copy_sync(&data_root.join(&original.name), &backup.join("originals").join(&original.name))?; }
    }
    let locks = originals.files.iter().filter(|f| f.fingerprint.is_some()).map(|f| lock_existing(&data_root.join(&f.name))).collect::<Result<Vec<_>, _>>()?;
    // FILE_SHARE_DELETE handles intentionally deny reads too. Check using the
    // already copied bytes plus handles opened with read permission below.
    check_originals_with_locks(data_root, &originals, &locks)?;
    for original in &originals.files {
        if let Some(fp) = &original.fingerprint { matches(&backup.join("originals").join(&original.name), fp)?; }
    }
    json_new(&backup.join("manifest.json"), &originals)?;
    append_event(&directory, &Event::Begin)?;
    let result: Result<(), String> = (|| {
        fs::create_dir(directory.join("displaced")).map_err(err)?;
        for (index, entry) in manifest.files.iter().enumerate() {
            append_event(&directory, &Event::Replacing { name: entry.name.clone() })?;
            // Move all old components out of the root before installing the new
            // main DB. Keep them with the transaction for recovery diagnostics.
            let one = component_names(std::slice::from_ref(entry));
            for name in one.iter().rev() {
                let path = data_root.join(name);
                if path.exists() { fs::rename(&path, directory.join("displaced").join(name)).map_err(err)?; }
            }
            copy_sync(&directory.join(&entry.name), &data_root.join(&entry.name))?;
            if fail_after == Some(index + 1) { return Err("injected apply failure".into()); }
        }
        append_event(&directory, &Event::Committed)?;
        Ok(())
    })();
    drop(locks);
    if let Err(error) = result {
        return match restore(data_root, &directory, &originals) {
            Ok(()) => Err(format!("导入失败，原文件已恢复，本次启动停止：{error}")),
            Err(rollback) => Err(format!("导入失败且恢复未完成，禁止打开数据库。事务备份：{}；导入：{error}；恢复：{rollback}", backup.display())),
        };
    }
    fs::remove_file(pending_path).map_err(err)?;
    Ok(())
}

fn check_originals_with_locks(root: &Path, originals: &OriginalManifest, locks: &[File]) -> Result<(), String> {
    let mut handles = locks.iter();
    for original in &originals.files {
        match &original.fingerprint {
            None if exists_file(&root.join(&original.name))? => return Err("备份期间当前数据发生变化".into()),
            None => {},
            Some(expected) => {
                let mut file = handles.next().ok_or("缺少文件独占句柄")?.try_clone().map_err(err)?;
                let mut hash = Sha256::new();
                let mut bytes = 0u64;
                let mut buffer = [0u8; 65536];
                loop {
                    let count = file.read(&mut buffer).map_err(err)?;
                    if count == 0 { break; }
                    hash.update(&buffer[..count]); bytes += count as u64;
                }
                if bytes != expected.bytes || format!("{:x}", hash.finalize()) != expected.sha256 { return Err("备份期间当前数据发生变化，请关闭其他实例后重试".into()); }
            },
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("s2ai-data-import-{}-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(), SEQUENCE.fetch_add(1, Ordering::Relaxed)));
            fs::create_dir_all(root.join("source")).unwrap(); fs::create_dir(root.join("current")).unwrap();
            fs::write(root.join("source/config.json"), br#"{"futureModule":{"raw":[1,true]},"aiProviders":[]}"#).unwrap();
            fs::write(root.join("current/config.json"), br#"{"old":true}"#).unwrap();
            Self(root)
        }
        fn source(&self) -> PathBuf { self.0.join("source") }
        fn current(&self) -> PathBuf { self.0.join("current") }
    }
    impl Drop for Fixture { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }
    fn db(path: &Path, value: &str) -> Connection {
        let db = Connection::open(path).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE messages(text TEXT);").unwrap();
        db.execute("INSERT INTO messages VALUES (?1)", [value]).unwrap(); db
    }
    fn value(path: &Path) -> String { Connection::open(path).unwrap().query_row("SELECT text FROM messages", [], |r| r.get(0)).unwrap() }

    #[test]
    fn stage_includes_committed_wal_without_touching_current() {
        let f = Fixture::new();
        let source_db = db(&f.source().join("sessions.db"), "committed in WAL");
        let current_db = db(&f.current().join("sessions.db"), "current");
        let before = fs::read(f.current().join("config.json")).unwrap();
        let receipt = stage_data_import(&f.source(), &f.current()).unwrap();
        assert!(receipt.restart_required);
        assert_eq!(value(&PathBuf::from(receipt.stage_path).join("sessions.db")), "committed in WAL");
        assert_eq!(fs::read(f.current().join("config.json")).unwrap(), before);
        assert_eq!(current_db.query_row("SELECT text FROM messages", [], |r| r.get::<_, String>(0)).unwrap(), "current");
        drop(source_db); drop(current_db);
    }
    #[test]
    fn apply_preserves_raw_unknown_fields_and_missing_database() {
        let f = Fixture::new();
        let current = db(&f.current().join("sessions.db"), "keep current history"); drop(current);
        let raw = b"\xef\xbb\xbf{ \"futureModule\": {\"unknown\": 4}, \"aiProviders\": [] }\n";
        fs::write(f.source().join("config.json"), raw).unwrap();
        fs::write(f.source().join("module-license.json"), b"untrusted authorization").unwrap();
        fs::write(f.current().join("module-license.json"), b"current license").unwrap();
        let receipt = stage_data_import(&f.source(), &f.current()).unwrap();
        assert_eq!(receipt.summary.files[1].action, "preserve-current");
        apply_staged_import(&f.current()).unwrap();
        assert_eq!(fs::read(f.current().join("config.json")).unwrap(), raw);
        assert_eq!(value(&f.current().join("sessions.db")), "keep current history");
        assert_eq!(fs::read(f.current().join("module-license.json")).unwrap(), b"current license");
        assert!(!f.current().join(PENDING).exists());
    }
    #[test]
    fn failed_apply_rolls_back_every_file() {
        let f = Fixture::new();
        drop(db(&f.source().join("sessions.db"), "new")); drop(db(&f.current().join("sessions.db"), "old"));
        let old = fs::read(f.current().join("config.json")).unwrap();
        stage_data_import(&f.source(), &f.current()).unwrap();
        let guard = acquire_data_root_lock(&f.current()).unwrap();
        assert!(apply_inner(&f.current(), &guard, Some(2)).is_err());
        assert_eq!(fs::read(f.current().join("config.json")).unwrap(), old);
        apply_staged_import_locked(&f.current(), &guard).unwrap();
        assert!(!f.current().join(PENDING).exists());
        assert_eq!(value(&f.current().join("sessions.db")), "old");
    }
    #[test]
    fn same_directory_and_second_pending_stage_are_rejected() {
        let f = Fixture::new();
        assert!(inspect_data_import(&f.current(), &f.current()).is_err());
        assert!(stage_data_import(&f.current(), &f.current()).is_err());
        stage_data_import(&f.source(), &f.current()).unwrap();
        assert!(stage_data_import(&f.source(), &f.current()).is_err());
    }
    #[test]
    fn tampered_snapshot_aborts_before_any_replacement() {
        let f = Fixture::new();
        let before = fs::read(f.current().join("config.json")).unwrap();
        let receipt = stage_data_import(&f.source(), &f.current()).unwrap();
        fs::write(PathBuf::from(receipt.stage_path).join("config.json"), b"{}").unwrap();
        assert!(apply_staged_import(&f.current()).is_err());
        assert_eq!(fs::read(f.current().join("config.json")).unwrap(), before);
    }
    #[test]
    fn active_data_root_guard_rejects_another_instance() {
        let f = Fixture::new(); let _guard = acquire_data_root_lock(&f.current()).unwrap();
        assert!(acquire_data_root_lock(&f.current()).is_err());
    }
    #[test]
    fn corrupt_database_is_rejected_at_stage() {
        let f = Fixture::new(); fs::write(f.source().join("sessions.db"), b"not sqlite").unwrap();
        assert!(stage_data_import(&f.source(), &f.current()).is_err());
        assert!(!f.current().join(PENDING).exists());
    }
    #[test]
    fn crash_recovery_quarantines_locked_files_before_restoring_paths() {
        let f = Fixture::new();
        let original = fs::read(f.current().join("config.json")).unwrap();
        let receipt = stage_data_import(&f.source(), &f.current()).unwrap();
        let directory = PathBuf::from(receipt.stage_path);
        let backup = directory.join("backup");
        fs::create_dir_all(backup.join("originals")).unwrap();
        copy_sync(&f.current().join("config.json"), &backup.join("originals/config.json")).unwrap();
        json_new(&backup.join("manifest.json"), &OriginalManifest {schema_version:1,files:vec![Original {name:"config.json".into(),fingerprint:Some(fingerprint(&f.current().join("config.json")).unwrap())}]}).unwrap();
        append_event(&directory, &Event::Begin).unwrap();
        append_event(&directory, &Event::Replacing {name:"config.json".into()}).unwrap();
        fs::write(f.current().join("config.json"), b"{\"partiallyImported\":true}").unwrap();
        let guard = acquire_data_root_lock(&f.current()).unwrap();
        assert!(apply_staged_import_locked(&f.current(), &guard).is_err(), "first recovered start stops visibly");
        assert_eq!(fs::read(f.current().join("config.json")).unwrap(), original);
        apply_staged_import_locked(&f.current(), &guard).unwrap();
        assert!(!f.current().join(PENDING).exists());
    }
}
