//! Confined, bounded discovery and reading of request-workspace artifacts.
//! Records are metadata, not capabilities: callers must only accept records they issued.
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File, Metadata},
    io::Read,
    path::{Component, Path, PathBuf},
};

const MAX_BYTES: u64 = 10 * 1024 * 1024;
const MAX_WORK: u64 = 64 * 1024 * 1024;
const MAX_ENTRIES: usize = 4096;
const MAX_DEPTH: usize = 16;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Record {
    pub root: PathBuf,
    pub path: String,
    pub size: u64,
}

pub struct Snapshot {
    root: PathBuf,
    // Exact bytes avoid missing same-size changes (and fingerprint collisions).
    baseline: BTreeMap<String, Vec<u8>>,
}

impl Snapshot {
    pub fn begin(root: &Path) -> Result<Self, String> {
        let root = fs::canonicalize(root).map_err(|_| "Artifact workspace unavailable")?;
        if !root.is_dir() {
            return Err("Artifact workspace is not a directory".into());
        }
        let baseline = scan(&root)?;
        Ok(Self { root, baseline })
    }

    pub fn finish(&self) -> Result<Vec<Record>, String> {
        Ok(scan(&self.root)?
            .into_iter()
            .filter_map(|(path, bytes)| {
                if self.baseline.get(&path) == Some(&bytes) {
                    None
                } else {
                    Some(Record {
                        root: self.root.clone(),
                        path,
                        size: bytes.len() as u64,
                    })
                }
            })
            .collect())
    }
}

pub fn image_mime(path: &str) -> Option<&'static str> {
    match Path::new(path)
        .extension()?
        .to_str()?
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

fn excluded(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.starts_with('.')
        || n.starts_with('~')
        || n.ends_with(' ')
        || n.ends_with('.')
        || matches!(
            n.as_str(),
            "node_modules"
                | "target"
                | "vendor"
                | "dist"
                | "build"
                | "coverage"
                | "__pycache__"
                | "venv"
                | "env"
                | "$recycle.bin"
                | "system volume information"
        )
        || [
            "secret",
            "credential",
            "password",
            "token",
            "private_key",
            "private-key",
            "id_rsa",
            "id_ed25519",
            "api_key",
            "apikey",
            "api-key",
        ]
        .iter()
        .any(|s| n.contains(s))
}

fn linklike(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & (0x400 | 0x2 | 0x4) != 0 // reparse, hidden, system
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

// Apply Windows syntax rules on every host, including alternate data streams.
fn parts(path: &str, parents: bool) -> Result<Vec<&str>, String> {
    if path.is_empty() || path.starts_with(['/', '\\']) || path.contains([':', '\0', '%', '?', '#'])
    {
        return Err("Invalid artifact path".into());
    }
    let mut out = Vec::new();
    for p in path.split(['/', '\\']) {
        if p.is_empty() || p == "." {
            continue;
        }
        if p == ".." {
            if !parents {
                return Err("Invalid artifact path".into());
            }
        } else if excluded(p) || p.contains(['<', '>', '"', '|', '*']) {
            return Err("Excluded artifact path".into());
        }
        out.push(p);
    }
    if out.is_empty() {
        return Err("Invalid artifact path".into());
    }
    Ok(out)
}

fn checked_path(record: &Record) -> Result<(PathBuf, PathBuf), String> {
    let root = fs::canonicalize(&record.root).map_err(|_| "Artifact workspace unavailable")?;
    // Stored roots are canonical; do not silently accept a replaced root junction.
    if root != record.root {
        return Err("Artifact workspace changed".into());
    }
    let mut path = root.clone();
    for p in parts(&record.path, false)? {
        path.push(p);
        let meta = fs::symlink_metadata(&path).map_err(|_| "Artifact unavailable")?;
        if linklike(&meta) {
            return Err("Artifact links are not allowed".into());
        }
    }
    let path = fs::canonicalize(path).map_err(|_| "Artifact unavailable")?;
    if !path.starts_with(&root) || !path.is_file() {
        return Err("Artifact is not a confined regular file".into());
    }
    Ok((root, path))
}

/// Resolve for display/export only. Reading must use `read`, which checks the opened handle.
pub fn resolve(record: &Record) -> Result<PathBuf, String> {
    checked_path(record).map(|(_, path)| path)
}

#[cfg(windows)]
fn handle_path(file: &File) -> Result<PathBuf, String> {
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    // Direct system ABI keeps this module independent of optional windows crate features.
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFinalPathNameByHandleW(
            handle: *mut std::ffi::c_void,
            path: *mut u16,
            len: u32,
            flags: u32,
        ) -> u32;
    }
    let mut buf = vec![0u16; 32768];
    let len = unsafe {
        GetFinalPathNameByHandleW(file.as_raw_handle(), buf.as_mut_ptr(), buf.len() as u32, 0)
    };
    if len == 0 || len as usize >= buf.len() {
        return Err("Cannot verify artifact handle".into());
    }
    Ok(PathBuf::from(std::ffi::OsString::from_wide(
        &buf[..len as usize],
    )))
}

#[cfg(target_os = "linux")]
fn handle_path(file: &File) -> Result<PathBuf, String> {
    use std::os::fd::AsRawFd;
    fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))
        .map_err(|_| "Cannot verify artifact handle".into())
}

#[cfg(not(any(windows, target_os = "linux")))]
fn handle_path(_: &File) -> Result<PathBuf, String> {
    Err("Artifact handle verification unsupported on this platform".into())
}

pub fn read(record: &Record) -> Result<Vec<u8>, String> {
    let (root, path) = checked_path(record)?;
    let mut file = File::open(&path).map_err(|_| "Artifact unavailable")?;
    let actual = handle_path(&file)?;
    if !actual.starts_with(&root) || actual != path {
        return Err("Artifact handle escaped workspace".into());
    }
    let meta = file.metadata().map_err(|_| "Artifact unavailable")?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return Err("Artifact exceeds size limit or is not a regular file".into());
    }
    let mut bytes = Vec::new();
    (&mut file)
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Cannot read artifact")?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("Artifact exceeds size limit".into());
    }
    // A rename during reading must not turn an otherwise approved handle into an escape.
    if handle_path(&file)? != actual {
        return Err("Artifact moved during read".into());
    }
    Ok(bytes)
}

/// Return inert text only; HTML, SVG and code must never become executable previews.
/// Images are handled separately by the command's signature-checked image reader.
pub fn text_preview(record: &Record) -> Result<serde_json::Value, String> {
    let bytes = read(record)?;
    let ext = Path::new(&record.path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let other = |reason: &str| serde_json::json!({"kind":"other","reason":reason});
    if matches!(
        ext.as_str(),
        "pdf"
            | "doc"
            | "docx"
            | "docm"
            | "dot"
            | "dotx"
            | "dotm"
            | "xls"
            | "xlsx"
            | "xlsm"
            | "xlsb"
            | "xlt"
            | "xltx"
            | "xltm"
            | "ppt"
            | "pptx"
            | "pptm"
            | "pot"
            | "potx"
            | "potm"
            | "pps"
            | "ppsx"
            | "ppsm"
            | "odt"
            | "ods"
            | "odp"
            | "rtf"
    ) || bytes.starts_with(b"%PDF-")
        || bytes.starts_with(b"PK\x03\x04")
        || bytes.starts_with(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1")
    {
        return Ok(other("PDF、Office 或归档文件不支持内嵌文本预览"));
    }
    if bytes.len() > 2 * 1024 * 1024 {
        return Ok(other("文本预览上限为 2 MiB；可打开所在目录查看文件"));
    }
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return Ok(other("文件不是 UTF-8 文本，无法安全预览"));
    };
    if text
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
    {
        return Ok(other("文件包含二进制控制字符，无法安全预览"));
    }
    let kind = match ext.as_str() {
        "md" | "markdown" => "markdown",
        "mmd" | "mermaid" => "mermaid",
        _ => "text",
    };
    Ok(serde_json::json!({"kind":kind,"text":text}))
}

pub fn relative_image(record: &Record, relative: &str) -> Result<Record, String> {
    resolve(record)?;
    let mut components = parts(&record.path, false)?;
    components.pop();
    for p in parts(relative, true)? {
        if p == ".." {
            if components.pop().is_none() {
                return Err("Image escaped workspace".into());
            }
        } else {
            components.push(p);
        }
    }
    let path = components.join("/");
    if image_mime(&path).is_none() {
        return Err("Unsupported image type".into());
    }
    let mut image = Record {
        root: record.root.clone(),
        path,
        size: 0,
    };
    let bytes = read(&image)?;
    image.size = bytes.len() as u64;
    Ok(image)
}

fn scan(root: &Path) -> Result<BTreeMap<String, Vec<u8>>, String> {
    let mut result = BTreeMap::new();
    let mut stack = vec![(root.to_path_buf(), 0)];
    let mut entries = 0usize;
    let mut work = 0u64;
    while let Some((dir, depth)) = stack.pop() {
        if depth > MAX_DEPTH {
            return Err("Artifact scan depth limit exceeded".into());
        }
        // Recheck directories immediately before enumeration; file handles are checked again below.
        if linklike(&fs::symlink_metadata(&dir).map_err(|_| "Artifact scan unavailable")?) {
            return Err("Artifact directory changed".into());
        }
        for entry in fs::read_dir(dir).map_err(|_| "Artifact scan unavailable")? {
            entries += 1;
            if entries > MAX_ENTRIES {
                return Err("Artifact scan entry limit exceeded".into());
            }
            let entry = entry.map_err(|_| "Artifact scan unavailable")?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if excluded(name) {
                continue;
            }
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).map_err(|_| "Artifact scan unavailable")?;
            if linklike(&meta) {
                continue;
            }
            if meta.is_dir() {
                stack.push((path, depth + 1));
                continue;
            }
            if !meta.is_file() || meta.len() > MAX_BYTES {
                continue;
            }
            let relative = path
                .strip_prefix(root)
                .map_err(|_| "Artifact escaped workspace")?;
            let path = relative
                .components()
                .map(|c| match c {
                    Component::Normal(s) => s.to_str(),
                    _ => None,
                })
                .collect::<Option<Vec<_>>>()
                .ok_or("Invalid artifact path")?
                .join("/");
            let record = Record {
                root: root.to_path_buf(),
                path: path.clone(),
                size: meta.len(),
            };
            // Reserve the maximum per-file read before doing I/O, including concurrent growth.
            if work + MAX_BYTES > MAX_WORK {
                return Err("Artifact scan work limit exceeded".into());
            }
            let bytes = read(&record)?;
            work += bytes.len() as u64;
            result.insert(path, bytes);
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let p = std::env::temp_dir().join(format!(
                "artifact-tests-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&p).unwrap();
            Self(fs::canonicalize(p).unwrap())
        }
        fn put(&self, p: &str, bytes: &[u8]) {
            let path = self.0.join(p);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, bytes).unwrap();
        }
        fn record(&self, path: &str) -> Record {
            Record {
                root: self.0.clone(),
                path: path.into(),
                size: 0,
            }
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn baseline_and_same_size_change_and_unicode() {
        let t = Temp::new();
        t.put("old.md", b"one");
        t.put("stable.txt", b"same");
        let s = Snapshot::begin(&t.0).unwrap();
        assert!(s.finish().unwrap().is_empty());
        t.put("old.md", b"two");
        t.put("报告/结果.md", b"new");
        let records = s.finish().unwrap();
        assert_eq!(records.len(), 2);
        assert!(records.iter().any(|r| r.path == "报告/结果.md"));
        assert_eq!(read(&t.record("old.md")).unwrap(), b"two");
        let encoded = serde_json::to_string(&records[0]).unwrap();
        let _: Record = serde_json::from_str(&encoded).unwrap();
    }

    #[test]
    fn exclusions_and_missing() {
        let t = Temp::new();
        let snapshot = Snapshot::begin(&t.0).unwrap();
        for p in [
            ".hidden.md",
            "secrets.txt",
            "credentials.csv",
            "api-key.txt",
            "node_modules/a.md",
            "target/a.txt",
        ] {
            t.put(p, b"x");
        }
        assert!(snapshot.finish().unwrap().is_empty());
        assert!(resolve(&t.record("missing.md")).is_err());
        assert!(read(&t.record("secrets.txt")).is_err());
    }

    #[test]
    fn discovers_all_safe_file_types_and_changes() {
        let t = Temp::new();
        t.put("existing.rs", b"old");
        let snapshot = Snapshot::begin(&t.0).unwrap();
        let paths = [
            "a.svg",
            "a.html",
            "a.js",
            "a.json",
            "a.mmd",
            "a.mermaid",
            "output",
            "a.bin",
            "a.exe",
            "existing.rs",
        ];
        for path in paths {
            t.put(path, b"new");
        }
        let records = snapshot.finish().unwrap();
        assert_eq!(records.len(), paths.len());
        for path in paths {
            assert!(records.iter().any(|r| r.path == path), "{path}");
            assert_eq!(read(&t.record(path)).unwrap(), b"new");
        }
        assert!(snapshot.finish().unwrap().iter().all(|r| r.size == 3));
    }

    #[test]
    fn text_preview_kinds_are_inert_and_case_insensitive() {
        let t = Temp::new();
        for (path, kind) in [
            ("a.MMD", "mermaid"),
            ("a.mermaid", "mermaid"),
            ("a.md", "markdown"),
            ("a.markdown", "markdown"),
            ("a.html", "text"),
            ("a.svg", "text"),
            ("a.js", "text"),
            ("a.json", "text"),
            ("output", "text"),
            ("a.unknown", "text"),
        ] {
            let source = "<script>alert(1)</script>\n中文\ttext\r\n";
            t.put(path, source.as_bytes());
            let preview = text_preview(&t.record(path)).unwrap();
            assert_eq!(preview["kind"], kind, "{path}");
            assert_eq!(preview["text"], source);
        }
    }

    #[test]
    fn unsupported_previews_have_reasons_and_no_text() {
        let t = Temp::new();
        for (path, bytes) in [
            ("a.pdf", &b"pretend text"[..]),
            ("a.docx", &b"pretend text"[..]),
            ("a.xlsx", &b"pretend text"[..]),
            ("a.pptx", &b"pretend text"[..]),
            ("a.doc", &b"pretend text"[..]),
            ("a.unknown", &b"%PDF-1.7"[..]),
            ("a.zip", &b"PK\x03\x04"[..]),
            ("a.bin", &b"a\0b"[..]),
            ("invalid.txt", &b"\xff"[..]),
            ("control.txt", &b"a\x1bb"[..]),
        ] {
            t.put(path, bytes);
            let preview = text_preview(&t.record(path)).unwrap();
            assert_eq!(preview["kind"], "other", "{path}");
            assert!(!preview["reason"].as_str().unwrap().is_empty());
            assert!(preview.get("text").is_none());
        }
        t.put("limit.html", &vec![b'a'; 2 * 1024 * 1024]);
        assert_eq!(
            text_preview(&t.record("limit.html")).unwrap()["kind"],
            "text"
        );
        t.put("limit.html", &vec![b'a'; 2 * 1024 * 1024 + 1]);
        let preview = text_preview(&t.record("limit.html")).unwrap();
        assert_eq!(preview["kind"], "other");
        assert!(preview["reason"].as_str().unwrap().contains("2 MiB"));
    }

    #[test]
    fn paths_and_relative_images() {
        let t = Temp::new();
        t.put("docs/a.md", b"text");
        t.put("images/图.PNG", b"image");
        for path in [
            "../a.md",
            "/a.md",
            "C:\\a.md",
            "\\\\host\\a.md",
            "a.md:stream",
            "https://a.md",
        ] {
            assert!(resolve(&t.record(path)).is_err(), "{path}");
        }
        let r = t.record("docs/a.md");
        assert_eq!(relative_image(&r, "../images/图.PNG").unwrap().size, 5);
        for path in [
            "../../escape.png",
            "/images/a.png",
            "C:a.png",
            "a.png:stream",
            "https://host/a.png",
            "../images/a.svg",
            "%2e%2e/a.png",
        ] {
            assert!(relative_image(&r, path).is_err(), "{path}");
        }
        assert_eq!(image_mime("A.JPEG"), Some("image/jpeg"));
    }

    #[test]
    fn size_depth_and_entry_limits() {
        let t = Temp::new();
        let f = File::create(t.0.join("large.md")).unwrap();
        f.set_len(MAX_BYTES + 1).unwrap();
        assert!(read(&t.record("large.md")).is_err());
        assert!(Snapshot::begin(&t.0).unwrap().finish().unwrap().is_empty());
        f.set_len(MAX_BYTES).unwrap();
        assert_eq!(read(&t.record("large.md")).unwrap().len() as u64, MAX_BYTES);
        fs::remove_file(t.0.join("large.md")).unwrap();
        let deep = (0..MAX_DEPTH + 1)
            .map(|_| "d")
            .collect::<Vec<_>>()
            .join("/");
        t.put(&format!("{deep}/a.md"), b"x");
        assert!(Snapshot::begin(&t.0).is_err());
        fs::remove_dir_all(t.0.join("d")).unwrap();
        for i in 0..MAX_ENTRIES {
            t.put(&format!("{i}.bin"), b"");
        }
        assert!(Snapshot::begin(&t.0).is_ok());
        t.put("overflow.bin", b"");
        assert!(Snapshot::begin(&t.0).is_err());
    }

    #[test]
    fn work_limit() {
        let t = Temp::new();
        for i in 0..7 {
            File::create(t.0.join(format!("{i}.md")))
                .unwrap()
                .set_len(MAX_BYTES)
                .unwrap();
        }
        assert!(Snapshot::begin(&t.0).is_err());
    }

    #[test]
    fn symlink_escape() {
        let t = Temp::new();
        let outside = Temp::new();
        outside.put("a.md", b"outside");
        outside.put("a.png", b"outside");
        let snapshot = Snapshot::begin(&t.0).unwrap();
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_dir(&outside.0, t.0.join("link"));
        #[cfg(not(windows))]
        let made = std::os::unix::fs::symlink(&outside.0, t.0.join("link"));
        if let Err(e) = made {
            #[cfg(windows)]
            {
                // Junction creation needs no symlink privilege; exercise reparse confinement anyway.
                assert!(
                    e.raw_os_error() == Some(1314)
                        || e.kind() == std::io::ErrorKind::PermissionDenied
                );
                let output = std::process::Command::new("cmd.exe")
                    .args(["/d", "/c", "mklink", "/J"])
                    .arg(t.0.join("link"))
                    .arg(&outside.0)
                    .output()
                    .unwrap();
                assert!(output.status.success(), "Cannot create test junction");
            }
            #[cfg(not(windows))]
            panic!("Cannot create test symlink: {e}");
        }
        assert!(read(&t.record("link/a.md")).is_err());
        assert!(snapshot.finish().unwrap().is_empty());
        t.put("a.md", b"markdown");
        assert!(relative_image(&t.record("a.md"), "link/a.png").is_err());
        fs::remove_dir(t.0.join("link"))
            .or_else(|_| fs::remove_file(t.0.join("link")))
            .unwrap();
    }
}
