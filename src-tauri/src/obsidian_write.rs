//! Local-only Obsidian writes. No model, shell, plugin, or vault-wide indexing.
//! The journal and Markdown are separate commits: interrupted writes are inspected,
//! never blindly replayed. Windows handles pin directories and deny file replacement.
use crate::obsidian::{CaptureFormat, ObsidianConfig};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::os::windows::{
    fs::{MetadataExt, OpenOptionsExt},
    io::AsRawHandle,
};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

#[cfg(test)]
#[path = "obsidian_write_tests.rs"]
mod tests;

const MAX_CAPTURE: usize = 512 * 1024;
const MAX_NOTE: u64 = 32 * 1024 * 1024;
const REPARSE_POINT: u32 = 0x400;
const OPEN_REPARSE_POINT: u32 = 0x00200000;
const BACKUP_SEMANTICS: u32 = 0x02000000;
// Covers separate service instances too. External editors do not share this lock.
static WRITES: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceMetadata {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureRequest {
    pub request_id: String,
    pub text: String,
    /// Bind a user-confirmed preview to the actual pinned destination.
    #[serde(default)]
    pub expected_absolute_path: Option<PathBuf>,
    #[serde(default)]
    pub source_metadata: SourceMetadata,
    #[serde(default)]
    pub callout_collapsed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub captured_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callout_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callout_title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteReceipt {
    pub request_id: String,
    pub relative_path: String,
    pub absolute_path: String,
    pub operation: String,
    pub bytes_written: u64,
    pub status: WriteStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WriteStatus {
    Written,
    AlreadyWritten,
    Uncertain,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigCheck {
    pub vault_path: String,
    pub relative_path: String,
    pub absolute_path: String,
    pub exists: bool,
    pub parent_exists: bool,
    pub warnings: Vec<String>,
}

/// Apply Windows path rules even before touching the filesystem. No path cleanup
/// that could silently redirect a configured destination is performed.
pub fn validate_relative(value: &str, note: bool) -> Result<Vec<String>, String> {
    if value.is_empty() || value.len() > 2048 || value.starts_with(['/', '\\']) {
        return Err("目标必须是 vault 内的非空相对路径".into());
    }
    let parts: Vec<String> = value.split(['/', '\\']).map(str::to_string).collect();
    for part in &parts {
        let stem = part.split('.').next().unwrap_or("").to_uppercase();
        let reserved = matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CLOCK$" | "CONIN$" | "CONOUT$"
        ) || ["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(prefix).is_some_and(|n| {
                matches!(
                    n,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
        });
        if part.is_empty()
            || part == "."
            || part == ".."
            || part.ends_with(['.', ' '])
            || part.encode_utf16().count() > 200
            || reserved
            || matches!(
                part.to_ascii_lowercase().as_str(),
                ".obsidian" | ".git" | ".trash"
            )
            || part
                .chars()
                .any(|c| c.is_control() || "<>:\"|?*".contains(c))
        {
            return Err("路径包含越界、配置目录、Windows 保留名或无效字符；请手动修改目标".into());
        }
    }
    if note && !parts.last().unwrap().to_ascii_lowercase().ends_with(".md") {
        return Err("摘录目标必须是 .md 文件".into());
    }
    Ok(parts)
}

/// Save-time validation is syntactic only: a removable vault may be offline.
/// Legacy defaultFolder is diagnosed, not silently migrated or used by captures.
pub fn validate_request(req: &CaptureRequest) -> Result<(), String> {
    if req.request_id.is_empty()
        || req.request_id.len() > 128
        || !req
            .request_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("无效的摘录请求 ID".into());
    }
    if req.text.trim().is_empty() || req.text.len() > MAX_CAPTURE || req.text.contains('\0') {
        return Err("摘录必须是非空文本，且不超过 512 KiB".into());
    }
    if req.callout_title.as_ref().is_some_and(|title| title.trim().is_empty() || title.chars().count() > 120 || title.chars().any(char::is_control)) {
        return Err("Callout 标题需为不超过 120 字符的单行文本".into());
    }
    if [
        &req.source_metadata.title,
        &req.source_metadata.url,
        &req.source_metadata.source,
    ]
    .iter()
    .any(|v| v.len() > 8192)
    {
        return Err("来源元数据过长".into());
    }
    Ok(())
}

pub fn validate_settings(cfg: &ObsidianConfig) -> Result<(), String> {
    validate_relative(&cfg.capture_note_path, true)?;
    validate_relative(&cfg.session_folder, false)?;
    Ok(())
}

fn no_reparse(meta: &fs::Metadata) -> Result<(), String> {
    if meta.file_attributes() & REPARSE_POINT != 0 {
        return Err(
            "目标包含 symlink/junction/reparse point；请使用 vault 内真实文件夹和文件".into(),
        );
    }
    Ok(())
}

fn pin_directory(path: &Path) -> Result<File, String> {
    let mut options = OpenOptions::new();
    // Metadata-only directory handle; no DELETE sharing pins the path while held.
    options
        .access_mode(0)
        .share_mode(1 | 2)
        .custom_flags(BACKUP_SEMANTICS | OPEN_REPARSE_POINT);
    let file = options
        .open(path)
        .map_err(|e| format!("无法锁定目标目录：{e}"))?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    no_reparse(&meta)?;
    if !meta.is_dir() {
        return Err("目标的父路径不是文件夹".into());
    }
    Ok(file)
}

struct Target {
    root: PathBuf,
    path: PathBuf,
    relative: String,
    parent_exists: bool,
    exists: bool,
    _pins: Vec<File>,
}

fn resolve(cfg: &ObsidianConfig, relative: &str, create_parents: bool) -> Result<Target, String> {
    let parts = validate_relative(relative, true)?;
    let configured = Path::new(&cfg.vault_path);
    if !configured.is_absolute() {
        return Err("请选择存在的绝对 vault 文件夹路径".into());
    }
    let root = fs::canonicalize(configured).map_err(|e| format!("Vault 不存在或无法访问：{e}"))?;
    let mut pins = Vec::new();
    // Pin ancestors as well, so an ancestor cannot be renamed under a rooted path.
    for ancestor in root.ancestors().collect::<Vec<_>>().into_iter().rev() {
        pins.push(pin_directory(ancestor)?);
    }
    if fs::canonicalize(configured).map_err(|e| e.to_string())? != root {
        return Err("Vault 在检查期间发生变化，请重试检查".into());
    }
    let mut path = root.clone();
    let mut parent_exists = true;
    for part in &parts[..parts.len() - 1] {
        path.push(part);
        if !parent_exists {
            continue;
        }
        match fs::symlink_metadata(&path) {
            Ok(meta) => {
                no_reparse(&meta)?;
                pins.push(pin_directory(&path)?);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if create_parents {
                    match fs::create_dir(&path) {
                        Ok(()) => (),
                        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
                        Err(e) => return Err(format!("无法创建父文件夹：{e}")),
                    }
                    pins.push(pin_directory(&path)?);
                } else {
                    parent_exists = false;
                }
            }
            Err(e) => return Err(format!("无法检查父文件夹：{e}")),
        }
    }
    path.push(parts.last().unwrap());
    let exists = if parent_exists {
        match fs::symlink_metadata(&path) {
            Ok(meta) => {
                no_reparse(&meta)?;
                if !meta.is_file() {
                    return Err("目标已存在，但不是普通文件".into());
                }
                true
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(format!("无法检查目标：{e}")),
        }
    } else {
        false
    };
    Ok(Target {
        root,
        path,
        relative: parts.join("/"),
        parent_exists,
        exists,
        _pins: pins,
    })
}

fn open_note(path: &Path, create: bool, writable: bool) -> Result<File, String> {
    let mut options = OpenOptions::new();
    options
        .read(true)
        .share_mode(1)
        .custom_flags(OPEN_REPARSE_POINT);
    if writable {
        options.append(true);
    }
    if create {
        options.create_new(true);
    }
    let file = options
        .open(path)
        .map_err(|e| format!("无法打开笔记（请检查权限或其他程序占用）：{e}"))?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    no_reparse(&meta)?;
    if !meta.is_file() {
        return Err("目标不是普通文件".into());
    }
    // Hardlinks can alias files outside the vault without being reparse points.
    let mut info = windows::Win32::Storage::FileSystem::BY_HANDLE_FILE_INFORMATION::default();
    unsafe {
        windows::Win32::Storage::FileSystem::GetFileInformationByHandle(
            windows::Win32::Foundation::HANDLE(file.as_raw_handle()),
            &mut info,
        )
        .map_err(|e| format!("无法验证笔记文件身份：{e}"))?;
    }
    if info.nNumberOfLinks != 1 {
        return Err("不向 hardlink 笔记写入；请使用独立文件".into());
    }
    if writable && meta.permissions().readonly() {
        return Err("笔记为只读文件".into());
    }
    Ok(file)
}

fn read_note(file: &mut File) -> Result<Vec<u8>, String> {
    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    file.take(MAX_NOTE + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_NOTE {
        return Err("笔记超过 32 MiB，请改用新的摘录笔记".into());
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| "笔记不是 UTF-8，未修改；请先转换编码")?;
    if text.contains('\0') {
        return Err("目标包含二进制内容，未修改".into());
    }
    Ok(bytes)
}

pub fn check_config(cfg: &ObsidianConfig) -> Result<ConfigCheck, String> {
    let checked = check_target(cfg)?;
    if checked.exists {
        let mut file = open_note(Path::new(&checked.absolute_path), false, false)?;
        read_note(&mut file)?;
    }
    Ok(checked)
}

/// Cheap pre-model/pre-dispatch check. The writer still validates all bytes under its pinned handle.
pub fn check_target(cfg: &ObsidianConfig) -> Result<ConfigCheck, String> {
    validate_settings(cfg)?;
    let target = resolve(cfg, &cfg.capture_note_path, false)?;
    let mut warnings = vec!["检查不写文件；ACL、外部编辑和同步可能使实际写入失败".into()];
    if !cfg.enabled {
        warnings.push("Obsidian 集成未启用；测试写入前请勾选启用".into());
    }
    if !target.exists && !cfg.create_if_missing {
        warnings.push("目标不存在，且未允许创建笔记".into());
    }
    if !target.parent_exists && !cfg.create_parent_folders {
        warnings.push("父文件夹不存在，且未允许创建父文件夹".into());
    }
    if validate_relative(&cfg.default_folder, false).is_err() {
        warnings.push("旧 defaultFolder 无效或为绝对路径；旧模板保存将拒绝执行，请手动迁移为 vault 内相对路径".into());
    }
    if target.exists {
        let file = open_note(&target.path, false, false)?;
        if file
            .metadata()
            .map_err(|e| e.to_string())?
            .permissions()
            .readonly()
        {
            warnings.push("目标笔记标记为只读，不能追加".into());
        }
        if file.metadata().map_err(|e| e.to_string())?.len() > MAX_NOTE {
            return Err("笔记超过 32 MiB，请改用新的摘录笔记".into());
        }
    }
    Ok(ConfigCheck {
        vault_path: target.root.to_string_lossy().into_owned(),
        relative_path: target.relative,
        absolute_path: target.path.to_string_lossy().into_owned(),
        exists: target.exists,
        parent_exists: target.parent_exists,
        warnings,
    })
}

fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn escape_label(value: &str) -> String {
    let mut escaped = String::new();
    for c in value.chars() {
        match c {
            c if c.is_whitespace() || c.is_control() => escaped.push(' '),
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '\\' | '[' | ']' | '*' | '_' | '`' | '!' | '|' | '#' | '(' | ')' | '~' => {
                escaped.push('\\');
                escaped.push(c);
            }
            _ => escaped.push(c),
        }
    }
    escaped.trim().to_string()
}

/// A selection may end inside a fenced block. Close only the missing structural
/// delimiter so later template sections and the automatic footer remain outside.
pub(crate) fn complete_markdown_fragment(text: &str) -> std::borrow::Cow<'_, str> {
    let mut fence: Option<(u8, usize)> = None;
    for line in text.lines() {
        let indent = line.bytes().take_while(|c| *c == b' ').count();
        if indent > 3 {
            continue;
        }
        let line = &line[indent..];
        let Some(kind @ (b'`' | b'~')) = line.bytes().next() else {
            continue;
        };
        let count = line.bytes().take_while(|c| *c == kind).count();
        if count < 3 {
            continue;
        }
        let rest = &line[count..];
        if let Some((open, width)) = fence {
            if kind == open && count >= width && rest.trim().is_empty() {
                fence = None;
            }
        } else if kind != b'`' || !rest.contains('`') {
            fence = Some((kind, count));
        }
    }
    match fence {
        Some((kind, count)) => std::borrow::Cow::Owned(format!(
            "{text}{}{}",
            if text.ends_with(['\n', '\r']) {
                ""
            } else {
                "\n"
            },
            (kind as char).to_string().repeat(count)
        )),
        None => std::borrow::Cow::Borrowed(text),
    }
}

fn capture_body(cfg: &ObsidianConfig, req: &CaptureRequest, newline: &str) -> String {
    if cfg.capture_format == CaptureFormat::Plain {
        return req.text.clone();
    }
    let title = if cfg.include_source_title {
        escape_label(&req.source_metadata.title)
    } else {
        String::new()
    };
    let generated_title = req.callout_title.as_deref().map(escape_label).filter(|t| !t.is_empty());
    let collapsed = if req.callout_collapsed { "-" } else { "" };
    let mut body = format!(
        "> [!note]{collapsed} {}{newline}>{newline}",
        generated_title.as_deref().unwrap_or_else(|| if title.is_empty() {
            req.callout_label.as_deref().unwrap_or("原文")
        } else { &title })
    );
    let quoted = complete_markdown_fragment(&req.text)
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .split('\n')
        .map(|s| format!("> {s}"))
        .collect::<Vec<_>>()
        .join(newline);
    body.push_str(&quoted);
    let mut footer = Vec::new();
    if cfg.include_source_link {
        if let Ok(url) = url::Url::parse(&req.source_metadata.url) {
            if matches!(url.scheme(), "http" | "https")
                && url.username().is_empty()
                && url.password().is_none()
            {
                let encoded = url.as_str().replace('<', "%3C").replace('>', "%3E");
                let label = if title.is_empty() { "来源" } else { &title };
                footer.push(format!("[{label}](<{encoded}>)"));
            }
        }
    }
    if cfg.include_timestamp {
        footer.push(req.captured_at.clone().unwrap_or_else(|| {
            chrono::Local::now()
                .format("%Y-%m-%d %H:%M:%S %:z")
                .to_string()
        }));
    }
    let source = escape_label(&req.source_metadata.source);
    if !source.is_empty() {
        footer.push(format!("应用/文档：{source}"));
    }
    if !footer.is_empty() {
        body.push_str(&format!(
            "{newline}>{newline}> ---{newline}> {}",
            footer.join(" · ")
        ));
    }
    body
}

fn append_bytes(cfg: &ObsidianConfig, req: &CaptureRequest, before: &[u8]) -> Vec<u8> {
    let newline = if before.windows(2).any(|s| s == b"\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut text = String::new();
    if !before.is_empty() {
        if before.ends_with(format!("{newline}{newline}").as_bytes()) { /* already separated */
        } else if before.ends_with(b"\n") {
            text.push_str(newline);
        } else {
            text.push_str(newline);
            text.push_str(newline);
        }
    }
    text.push_str(&capture_body(cfg, req, newline));
    text.push_str(newline);
    text.push_str(newline);
    text.into_bytes()
}

struct JournalEntry {
    target: String,
    signature: String,
    before_len: u64,
    before_hash: String,
    append_len: u64,
    append_hash: String,
    operation: String,
}

pub struct CaptureWriter {
    journal_path: PathBuf,
}
impl CaptureWriter {
    pub fn new(journal_path: PathBuf) -> Self {
        Self { journal_path }
    }

    fn journal(&self) -> Result<Connection, String> {
        if let Some(parent) = self.journal_path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let conn = Connection::open(&self.journal_path)
            .map_err(|e| format!("无法打开写入回执记录：{e}"))?;
        conn.execute_batch(
            "PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS obsidian_writes (
                request_id TEXT PRIMARY KEY, target TEXT NOT NULL, signature TEXT NOT NULL,
                before_len INTEGER NOT NULL, before_hash TEXT NOT NULL,
                append_len INTEGER NOT NULL, append_hash TEXT NOT NULL,
                operation TEXT NOT NULL, state TEXT NOT NULL);",
        )
        .map_err(|e| e.to_string())?;
        Ok(conn)
    }

    pub fn append_capture(
        &self,
        cfg: &ObsidianConfig,
        req: &CaptureRequest,
    ) -> Result<WriteReceipt, String> {
        self.append_with(cfg, req, |file, bytes| {
            file.write_all(bytes)?;
            file.sync_all()
        })
    }

    fn append_with<F>(
        &self,
        cfg: &ObsidianConfig,
        req: &CaptureRequest,
        write: F,
    ) -> Result<WriteReceipt, String>
    where
        F: FnOnce(&mut File, &[u8]) -> std::io::Result<()>,
    {
        if !cfg.enabled {
            return Err("请先启用 Obsidian 集成".into());
        }
        validate_request(req)?;
        validate_settings(cfg)?;
        let _guard = WRITES
            .lock()
            .map_err(|_| "写入服务不可用，请重启后检查笔记")?;
        let target = resolve(cfg, &cfg.capture_note_path, false)?;
        if req
            .expected_absolute_path
            .as_ref()
            .is_some_and(|expected| expected != &target.path)
        {
            return Err(
                "Vault 或目标已改变，与确认的绝对路径不同；未写入，请重新检查并确认".into(),
            );
        }
        let conn = self.journal()?;
        let signature = hash(&serde_json::to_vec(&(cfg, req)).map_err(|e| e.to_string())?);
        let entry = conn.query_row(
            "SELECT target, signature, before_len, before_hash, append_len, append_hash, operation FROM obsidian_writes WHERE request_id=?1",
            [&req.request_id], |row| Ok(JournalEntry {
                target: row.get(0)?, signature: row.get(1)?, before_len: row.get(2)?, before_hash: row.get(3)?,
                append_len: row.get(4)?, append_hash: row.get(5)?, operation: row.get(6)?,
            })).optional().map_err(|e| e.to_string())?;
        if let Some(entry) = entry {
            if entry.signature != signature || Path::new(&entry.target) != target.path {
                return Err("请求 ID 已用于不同内容或目标；未执行写入".into());
            }
            let verified = if target.exists {
                let mut file = open_note(&target.path, false, false)?;
                let bytes = read_note(&mut file)?;
                let start = entry.before_len as usize;
                let end = start
                    .checked_add(entry.append_len as usize)
                    .ok_or("回执长度无效")?;
                bytes.len() >= end
                    && hash(&bytes[..start]) == entry.before_hash
                    && hash(&bytes[start..end]) == entry.append_hash
            } else {
                false
            };
            return Ok(WriteReceipt {
                request_id: req.request_id.clone(),
                relative_path: target.relative,
                absolute_path: target.path.to_string_lossy().into_owned(),
                operation: entry.operation,
                bytes_written: if verified { entry.append_len } else { 0 },
                status: if verified {
                    WriteStatus::AlreadyWritten
                } else {
                    WriteStatus::Uncertain
                },
            });
        }
        if !target.exists && !cfg.create_if_missing {
            return Err("笔记不存在，且未允许创建；未写入".into());
        }
        if !target.parent_exists && !cfg.create_parent_folders {
            return Err("父文件夹不存在，且未允许创建；未写入".into());
        }
        let prepared = resolve(cfg, &cfg.capture_note_path, cfg.create_parent_folders)?;
        if prepared.path != target.path {
            return Err("目标在准备写入期间发生变化；请重新检查配置".into());
        }
        if !prepared.exists && !cfg.create_if_missing {
            return Err("笔记已被移除，且未允许创建；未写入".into());
        }
        let target = prepared;
        // Re-check after preparing directories. Existing files are never truncated.
        let mut existing = if target.exists {
            Some(open_note(&target.path, false, true)?)
        } else {
            None
        };
        let before = if let Some(file) = existing.as_mut() {
            read_note(file)?
        } else {
            Vec::new()
        };
        let appended = append_bytes(cfg, req, &before);
        if before.len() + appended.len() > MAX_NOTE as usize {
            return Err("追加后笔记会超过 32 MiB，请选择新笔记".into());
        }
        let operation = if existing.is_some() {
            "append"
        } else {
            "create"
        };
        conn.execute("INSERT INTO obsidian_writes
            (request_id,target,signature,before_len,before_hash,append_len,append_hash,operation,state)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8,'pending')", params![req.request_id,
                target.path.to_string_lossy(), signature, before.len() as u64, hash(&before), appended.len() as u64,
                hash(&appended), operation]).map_err(|e| format!("无法记录写入意图，未写入笔记：{e}"))?;
        let mut file = match existing.take() {
            Some(file) => file,
            None => open_note(&target.path, true, true)?,
        };
        let uncertain = || WriteReceipt {
            request_id: req.request_id.clone(),
            relative_path: target.relative.clone(),
            absolute_path: target.path.to_string_lossy().into_owned(),
            operation: operation.into(),
            bytes_written: 0,
            status: WriteStatus::Uncertain,
        };
        // Any failure after this point may have committed a prefix. Never roll back
        // or auto-retry against a file another application may subsequently edit.
        if write(&mut file, &appended).is_err() {
            return Ok(uncertain());
        }
        let after = match read_note(&mut file) {
            Ok(bytes) => bytes,
            Err(_) => return Ok(uncertain()),
        };
        if after.len() != before.len() + appended.len()
            || !after.starts_with(&before)
            || after[before.len()..] != appended
        {
            return Ok(uncertain());
        }
        if conn
            .execute(
                "UPDATE obsidian_writes SET state='written' WHERE request_id=?1",
                [&req.request_id],
            )
            .is_err()
        {
            return Ok(uncertain());
        }
        Ok(WriteReceipt {
            request_id: req.request_id.clone(),
            relative_path: target.relative,
            absolute_path: target.path.to_string_lossy().into_owned(),
            operation: operation.into(),
            bytes_written: appended.len() as u64,
            status: WriteStatus::Written,
        })
    }
}

/// Legacy template saving is create-only. Capture creation/append has a separate
/// protocol and receipt; no caller can accidentally opt into replacement.
pub fn create_note(cfg: &ObsidianConfig, relative: &str, body: &[u8]) -> Result<PathBuf, String> {
    if !cfg.enabled {
        return Err("Obsidian integration disabled".into());
    }
    if body.len() > MAX_NOTE as usize {
        return Err("笔记超过 32 MiB".into());
    }
    let _guard = WRITES.lock().map_err(|_| "写入服务不可用")?;
    let target = resolve(cfg, relative, true)?;
    if target.exists {
        return Err("同名笔记已存在，未覆盖；请修改标题后保存".into());
    }
    let mut file = open_note(&target.path, true, true)?;
    file.write_all(body)
        .and_then(|_| file.sync_all())
        .map_err(|e| format!("写入中断，可能留下部分文件；请检查笔记后再保存：{e}"))?;
    Ok(target.path.clone())
}

/// Windows native folder chooser, run on a blocking STA thread (no shell command).
pub fn choose_folder(title: &str) -> Result<Option<String>, String> {
    use windows::Win32::{
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_APARTMENTTHREADED,
        },
        UI::Shell::{
            FileOpenDialog, IFileOpenDialog, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR,
            FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
        },
    };
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED)
            .ok()
            .map_err(|e| e.to_string())?;
        struct ComGuard;
        impl Drop for ComGuard {
            fn drop(&mut self) {
                unsafe {
                    CoUninitialize();
                }
            }
        }
        let _guard = ComGuard;
        let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| e.to_string())?;
        dialog
            .SetOptions(FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR)
            .map_err(|e| e.to_string())?;
        dialog
            .SetTitle(&windows::core::HSTRING::from(title))
            .map_err(|e| e.to_string())?;
        if let Err(e) = dialog.Show(None) {
            if e.code().0 == 0x800704c7_u32 as i32 {
                return Ok(None);
            }
            return Err(e.to_string());
        }
        let path = dialog
            .GetResult()
            .and_then(|item| item.GetDisplayName(SIGDN_FILESYSPATH))
            .map_err(|e| e.to_string())?;
        let result = path.to_string().map_err(|e| e.to_string());
        CoTaskMemFree(Some(path.0.cast()));
        result.map(Some)
    }
}

pub fn choose_vault() -> Result<Option<String>, String> {
    choose_folder("选择 Obsidian vault 文件夹")
}
