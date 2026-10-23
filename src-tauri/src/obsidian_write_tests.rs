use super::*;
use std::{
    sync::atomic::{AtomicU64, Ordering},
    thread,
};

struct Fixture {
    base: PathBuf,
    cfg: ObsidianConfig,
}
impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let base = std::env::temp_dir().join(format!(
            "select2ai-obsidian-{}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(base.join("vault")).unwrap();
        Self {
            cfg: ObsidianConfig {
                enabled: true,
                vault_path: base.join("vault").to_string_lossy().into_owned(),
                ..Default::default()
            },
            base,
        }
    }
    fn writer(&self) -> CaptureWriter {
        CaptureWriter::new(self.base.join("app/writes.sqlite"))
    }
    fn note(&self) -> PathBuf {
        Path::new(&self.cfg.vault_path).join(&self.cfg.capture_note_path)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.base).unwrap();
    }
}
fn req(id: &str) -> CaptureRequest {
    CaptureRequest {
        request_id: id.into(),
        text: "中文原文 🙂\nEnglish quote\n\n```js\nlet x = 1;\n```".into(),
        expected_absolute_path: None,
        source_metadata: SourceMetadata::default(),
        callout_collapsed: false,
        captured_at: None,
        callout_label: None,
        callout_title: None,
    }
}

#[test]
fn callout_preserves_relative_markdown_and_normalizes_only_body_newlines() {
    let cfg = ObsidianConfig {
        include_timestamp: false,
        ..Default::default()
    };
    let mut request = req("markdown");
    request.text = "First paragraph\r\n\r\nSecond paragraph\n\n- item\r\n  - nested\r    continuation\n\n```rust\r\nlet x = 1;\r\n\r\n```\n> nested quote\n# body heading\n".into();
    let expected = "> [!note] 原文\n>\n> First paragraph\n> \n> Second paragraph\n> \n> - item\n>   - nested\n>     continuation\n> \n> ```rust\n> let x = 1;\n> \n> ```\n> > nested quote\n> # body heading\n> ";
    for newline in ["\n", "\r\n"] {
        let body = capture_body(&cfg, &request, newline);
        assert_eq!(body, expected.replace('\n', newline));
        assert!(!body.contains("<!--") && !body.contains("#capture"));
        assert!(!body.contains(&request.request_id));
        assert!(body.lines().all(|line| line.starts_with('>')));
    }
}

#[test]
fn callout_collapse_defaults_and_empty_footer() {
    let cfg = ObsidianConfig {
        include_timestamp: false,
        ..Default::default()
    };
    let mut request: CaptureRequest =
        serde_json::from_str(r#"{"requestId":"legacy","text":"Body"}"#).unwrap();
    assert!(!request.callout_collapsed);
    assert_eq!(
        capture_body(&cfg, &request, "\n"),
        "> [!note] 原文\n>\n> Body"
    );
    request.callout_collapsed = true;
    assert_eq!(
        capture_body(&cfg, &request, "\n"),
        "> [!note]- 原文\n>\n> Body"
    );
    let serialized = serde_json::to_value(&request).unwrap();
    assert_eq!(serialized["calloutCollapsed"], true);
    request.source_metadata.title = " \r\n\t ".into();
    request.source_metadata.source = " \r\n\t ".into();
    request.source_metadata.url = "javascript:alert(1)".into();
    assert_eq!(
        capture_body(&cfg, &request, "\n"),
        "> [!note]- 原文\n>\n> Body"
    );
}

#[test]
fn callout_escapes_metadata_and_links_only_allowed_sources() {
    let mut cfg = ObsidianConfig {
        include_timestamp: false,
        ..Default::default()
    };
    let mut request = req("safe-metadata");
    request.text = "Body".into();
    request.source_metadata = SourceMetadata {
        title: "[title] *bold* `code` _em_ &lt;script&gt;\r\n<script>\u{2028}injected".into(),
        url: "https://example.com/a_(b)?q=<tag>&x=中文".into(),
        source: "App\n> [!warning] <img> *bad* `code`".into(),
    };
    let title = "\\[title\\] \\*bold\\* \\`code\\` \\_em\\_ &amp;lt;script&amp;gt;  &lt;script&gt; injected";
    let body = capture_body(&cfg, &request, "\n");
    assert_eq!(body.lines().next().unwrap(), format!("> [!note] {title}"));
    assert!(body.contains(&format!(
        "> [{title}](<https://example.com/a_(b)?q=%3Ctag%3E&x="
    )));
    assert!(
        body.ends_with(" · 应用/文档：App &gt; \\[\\!warning\\] &lt;img&gt; \\*bad\\* \\`code\\`")
    );
    assert_eq!(body.lines().count(), 6);
    assert!(!body.contains("<script>") && !body.contains("<img>"));
    assert!(!body.contains("\u{2028}"));
    cfg.include_source_title = false;
    let body = capture_body(&cfg, &request, "\n");
    assert!(body.starts_with("> [!note] 原文\n"));
    assert!(body.contains("> [来源](<https://"));
    assert!(!body.contains("title") && !body.contains("script"));
    cfg.include_source_title = true;
    request.source_metadata.title.clear();
    assert!(capture_body(&cfg, &request, "\n").contains("> [来源](<https://"));
    request.source_metadata.source.clear();
    for unsafe_url in [
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "file:///C:/private.txt",
        "obsidian://open?vault=private",
        "https://user:secret@example.com/",
        "https://user@example.com/",
        "//example.com/path",
        "not a URL",
    ] {
        request.source_metadata.url = unsafe_url.into();
        assert_eq!(
            capture_body(&cfg, &request, "\n"),
            "> [!note] 原文\n>\n> Body",
            "accepted {unsafe_url:?}"
        );
    }
    request.source_metadata.url = "http://example.com/path".into();
    assert!(capture_body(&cfg, &request, "\n").ends_with("> [来源](<http://example.com/path>)"));
    cfg.include_source_link = false;
    assert_eq!(
        capture_body(&cfg, &request, "\n"),
        "> [!note] 原文\n>\n> Body"
    );
}

#[test]
fn plain_body_preserves_exact_source_bytes_regardless_of_metadata_or_collapse() {
    let cfg = ObsidianConfig {
        capture_format: CaptureFormat::Plain,
        ..Default::default()
    };
    let mut request = req("plain-bytes");
    request.text = "  original\r\n\rline\n\t```\n- item  \r\n".into();
    request.callout_collapsed = true;
    request.source_metadata = SourceMetadata {
        title: "Title".into(),
        url: "https://example.com/".into(),
        source: "App".into(),
    };
    for newline in ["\n", "\r\n"] {
        assert_eq!(
            capture_body(&cfg, &request, newline).as_bytes(),
            request.text.as_bytes()
        );
    }
    let original = b"existing\r\nbytes";
    let appended = append_bytes(&cfg, &request, original);
    let mut expected = b"\r\n\r\n".to_vec();
    expected.extend_from_slice(request.text.as_bytes());
    expected.extend_from_slice(b"\r\n\r\n");
    assert_eq!(appended, expected);
}

#[test]
fn incomplete_fences_are_closed_before_callout_footer_without_rewriting_source() {
    for (source, expected) in [
        ("```rust\nlet x = 1;", "```rust\nlet x = 1;\n```"),
        ("~~~~md\ncontent\n~~~", "~~~~md\ncontent\n~~~\n~~~~"),
        ("  ```rust\nx\n", "  ```rust\nx\n```"),
        ("```rust\nx\n```", "```rust\nx\n```"),
        ("    ```\nindented", "    ```\nindented"),
        ("inline `code`", "inline `code`"),
    ] {
        assert_eq!(complete_markdown_fragment(source), expected);
    }
    let f = Fixture::new();
    let mut request = req("open-fence");
    request.text = "```rust\nlet x = 1;".into();
    request.captured_at = Some("frozen timestamp".into());
    let body = capture_body(&f.cfg, &request, "\n");
    assert!(body.contains("> ```rust\n> let x = 1;\n> ```\n>\n> ---\n> frozen timestamp"));
    let mut plain = f.cfg.clone();
    plain.capture_format = CaptureFormat::Plain;
    assert_eq!(capture_body(&plain, &request, "\n"), request.text);
}

#[test]
fn config_defaults_and_read_only_check_never_create_files() {
    let old: ObsidianConfig =
        serde_json::from_str(r#"{"enabled":true,"vaultPath":"legacy"}"#).unwrap();
    assert_eq!(old.capture_note_path, "quotes.md");
    assert_eq!(old.default_folder, "Clippings/AI");
    assert_eq!(old.capture_format, CaptureFormat::Quote);
    assert!(
        old.create_if_missing
            && old.include_timestamp
            && old.include_source_link
            && old.include_source_title
    );
    assert!(!old.create_parent_folders);
    let mut f = Fixture::new();
    f.cfg.capture_note_path = "Missing/Nested/quotes.md".into();
    let checked = check_config(&f.cfg).unwrap();
    assert!(!checked.exists && !checked.parent_exists);
    assert!(Path::new(&checked.absolute_path).is_absolute());
    assert!(checked.warnings.iter().any(|s| s.contains("父文件夹")));
    assert!(!f.base.join("app").exists());
    assert!(!Path::new(&f.cfg.vault_path).join("Missing").exists());
    f.cfg.default_folder = "C:\\outside".into();
    assert!(check_config(&f.cfg)
        .unwrap()
        .warnings
        .iter()
        .any(|s| s.contains("defaultFolder")));
}

#[test]
fn reject_unsafe_windows_paths_and_reserved_names() {
    for path in [
        "",
        "/quotes.md",
        "\\quotes.md",
        "C:\\quotes.md",
        "\\\\host\\q.md",
        "../q.md",
        "a/../q.md",
        "a/./q.md",
        "a//q.md",
        "a\\\\q.md",
        "a/q.md:stream",
        "q?.md",
        "q*.md",
        "q\0.md",
        "q\n.md",
        "q.md.",
        "q.md ",
        "NUL.md",
        "con.txt.md",
        "COM1.md",
        "lpt9.md",
        "COM¹.md",
        "a/.obsidian/q.md",
        ".git/q.md",
        ".trash/q.md",
        "q.txt",
        "folder.md/",
    ] {
        assert!(validate_relative(path, true).is_err(), "accepted {path:?}");
    }
    assert_eq!(
        validate_relative("翻译\\例句.MD", true).unwrap(),
        vec!["翻译", "例句.MD"]
    );
    assert!(validate_relative("AI/Sessions", false).is_ok());
}

#[test]
fn create_and_append_preserve_existing_frontmatter_bytes_and_crlf() {
    let f = Fixture::new();
    let original =
        b"---\r\ntags: [mine]\r\n---\r\n\r\n# My notes\r\nExisting bytes without newline";
    fs::write(f.note(), original).unwrap();
    let receipt = f.writer().append_capture(&f.cfg, &req("first")).unwrap();
    assert_eq!(receipt.status, WriteStatus::Written);
    assert_eq!(receipt.operation, "append");
    let bytes = fs::read(f.note()).unwrap();
    assert!(bytes.starts_with(original));
    assert_eq!(
        bytes.len() as u64,
        original.len() as u64 + receipt.bytes_written
    );
    let added = std::str::from_utf8(&bytes[original.len()..]).unwrap();
    assert!(added.starts_with("\r\n\r\n> [!note] 原文\r\n>\r\n"));
    assert!(added.contains("> 中文原文 🙂\r\n> English quote"));
    assert!(!added.contains("<!--") && !added.contains("#capture"));
    assert!(added.contains("\r\n>\r\n> ---\r\n> "));
    assert!(!added.replace("\r\n", "").contains(['\r', '\n']));
    assert!(added.contains(&chrono::Local::now().format("%:z").to_string()));
}

#[test]
fn plain_text_is_exact_without_hidden_markers_and_retries_survive_restart() {
    let mut f = Fixture::new();
    f.cfg.capture_format = CaptureFormat::Plain;
    let request = req("plain");
    let receipt = f.writer().append_capture(&f.cfg, &request).unwrap();
    assert_eq!(receipt.operation, "create");
    let before = fs::read(f.note()).unwrap();
    assert_eq!(before, format!("{}\n\n", request.text).as_bytes());
    assert!(!String::from_utf8_lossy(&before).contains("select2ai:capture"));
    assert_eq!(
        f.writer().append_capture(&f.cfg, &request).unwrap().status,
        WriteStatus::AlreadyWritten
    );
    assert_eq!(fs::read(f.note()).unwrap(), before);
    let mut different = request.clone();
    different.text = "changed".into();
    assert!(f.writer().append_capture(&f.cfg, &different).is_err());
    f.cfg.capture_note_path = "other.md".into();
    assert!(f.writer().append_capture(&f.cfg, &request).is_err());
    assert!(!f.note().exists());
}

#[test]
fn creation_policies_and_disabled_integration_are_enforced() {
    let mut f = Fixture::new();
    f.cfg.enabled = false;
    assert!(f.writer().append_capture(&f.cfg, &req("disabled")).is_err());
    assert!(!f.note().exists());
    f.cfg.enabled = true;
    f.cfg.create_if_missing = false;
    assert!(f
        .writer()
        .append_capture(&f.cfg, &req("no-create"))
        .is_err());
    assert!(!f.note().exists());
    f.cfg.create_if_missing = true;
    f.cfg.capture_note_path = "a/b/q.md".into();
    assert!(f
        .writer()
        .append_capture(&f.cfg, &req("no-parent"))
        .is_err());
    assert!(!f.note().parent().unwrap().exists());
    f.cfg.create_parent_folders = true;
    assert_eq!(
        f.writer()
            .append_capture(&f.cfg, &req("parent"))
            .unwrap()
            .status,
        WriteStatus::Written
    );
    assert!(f.note().is_file());
}

#[test]
fn interrupted_partial_write_is_uncertain_and_never_replayed() {
    let mut f = Fixture::new();
    f.cfg.capture_format = CaptureFormat::Plain;
    fs::write(f.note(), "ORIGINAL").unwrap();
    let request = req("partial");
    let receipt = f
        .writer()
        .append_with(&f.cfg, &request, |file, bytes| {
            file.write_all(&bytes[..5])?;
            file.sync_all()?;
            Err(std::io::Error::other("injected failure"))
        })
        .unwrap();
    assert_eq!(receipt.status, WriteStatus::Uncertain);
    let before = fs::read(f.note()).unwrap();
    assert!(before.starts_with(b"ORIGINAL"));
    assert_eq!(
        f.writer().append_capture(&f.cfg, &request).unwrap().status,
        WriteStatus::Uncertain
    );
    assert_eq!(fs::read(f.note()).unwrap(), before);
}

#[test]
fn journal_pending_but_fully_written_can_be_verified_without_replay() {
    let f = Fixture::new();
    let request = req("pending-complete");
    let receipt = f
        .writer()
        .append_with(&f.cfg, &request, |file, bytes| {
            file.write_all(bytes)?;
            file.sync_all()?;
            Err(std::io::Error::other("simulated lost completion"))
        })
        .unwrap();
    assert_eq!(receipt.status, WriteStatus::Uncertain);
    let before = fs::read(f.note()).unwrap();
    assert_eq!(
        f.writer().append_capture(&f.cfg, &request).unwrap().status,
        WriteStatus::AlreadyWritten
    );
    assert_eq!(fs::read(f.note()).unwrap(), before);
    fs::write(f.note(), "external edit").unwrap();
    assert_eq!(
        f.writer().append_capture(&f.cfg, &request).unwrap().status,
        WriteStatus::Uncertain
    );
    assert_eq!(fs::read_to_string(f.note()).unwrap(), "external edit");
}

#[test]
fn journal_failure_occurs_before_note_is_created() {
    let f = Fixture::new();
    let writer = CaptureWriter::new(f.base.clone()); // directory, not a DB
    assert!(writer.append_capture(&f.cfg, &req("bad-journal")).is_err());
    assert!(!f.note().exists());
}

#[test]
fn captures_are_serialized_across_writer_instances() {
    let f = Fixture::new();
    let handles: Vec<_> = (0..8)
        .map(|n| {
            let cfg = f.cfg.clone();
            let writer = f.writer();
            thread::spawn(move || {
                let mut request = req(&format!("parallel-{n}"));
                request.text = format!("unique capture {n}\n\nsecond paragraph {n}");
                writer.append_capture(&cfg, &request).unwrap()
            })
        })
        .collect();
    for handle in handles {
        assert_eq!(handle.join().unwrap().status, WriteStatus::Written);
    }
    let body = fs::read_to_string(f.note()).unwrap();
    assert_eq!(body.matches("> [!note] 原文\n").count(), 8);
    assert!(!body.contains("<!--") && !body.contains("#capture"));
    for n in 0..8 {
        assert_eq!(
            body.matches(&format!(
                "> unique capture {n}\n> \n> second paragraph {n}\n"
            ))
            .count(),
            1
        );
    }
}

#[test]
fn metadata_links_are_safe_and_format_options_are_respected() {
    let f = Fixture::new();
    let mut request = req("metadata");
    request.source_metadata = SourceMetadata {
        title: "[title]\n<script>".into(),
        url: "javascript:alert(1)".into(),
        source: "App\n# injected".into(),
    };
    let body = capture_body(&f.cfg, &request, "\n");
    assert!(!body.contains("javascript:") && !body.contains("<script>"));
    assert!(body.contains("\\[title\\] &lt;script&gt;"));
    assert!(!body.contains("App\n#"));
    request.source_metadata.url = "https://example.com/a_(b)?q=中文".into();
    assert!(capture_body(&f.cfg, &request, "\n")
        .contains("[\\[title\\] &lt;script&gt;](<https://example.com/a_(b)?q="));
    request.source_metadata.url = "https://user:secret@example.com/".into();
    assert!(!capture_body(&f.cfg, &request, "\n").contains("secret"));
    let cfg = ObsidianConfig {
        include_timestamp: false,
        include_source_title: false,
        include_source_link: false,
        ..f.cfg.clone()
    };
    let body = capture_body(&cfg, &request, "\n");
    assert!(body.starts_with("> [!note] 原文\n>\n"));
    assert!(!body.contains("https:") && !body.contains("title"));
    assert!(body.ends_with("> 应用/文档：App \\# injected"));
}

#[test]
fn readonly_binary_utf16_and_large_notes_are_not_modified() {
    let f = Fixture::new();
    for bytes in [
        vec![0xff, 0xfe, 0x41, 0x00],
        b"binary\0data".to_vec(),
        vec![b'x'; MAX_NOTE as usize + 1],
    ] {
        fs::write(f.note(), &bytes).unwrap();
        assert!(f
            .writer()
            .append_capture(&f.cfg, &req("invalid-note"))
            .is_err());
        assert_eq!(fs::read(f.note()).unwrap(), bytes);
    }
    fs::write(f.note(), "read-only").unwrap();
    let mut permissions = fs::metadata(f.note()).unwrap().permissions();
    permissions.set_readonly(true);
    fs::set_permissions(f.note(), permissions.clone()).unwrap();
    assert!(check_config(&f.cfg)
        .unwrap()
        .warnings
        .iter()
        .any(|w| w.contains("只读")));
    let result = f.writer().append_capture(&f.cfg, &req("readonly"));
    permissions.set_readonly(false);
    fs::set_permissions(f.note(), permissions).unwrap();
    assert!(result.is_err());
    assert_eq!(fs::read_to_string(f.note()).unwrap(), "read-only");
}

#[test]
fn hardlinks_junctions_and_directory_targets_cannot_escape_vault() {
    let mut f = Fixture::new();
    let outside = f.base.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("q.md"), "DO NOT TOUCH").unwrap();
    fs::hard_link(outside.join("q.md"), f.note()).unwrap();
    assert!(check_config(&f.cfg).is_err());
    assert!(f.writer().append_capture(&f.cfg, &req("hardlink")).is_err());
    fs::remove_file(f.note()).unwrap();
    fs::create_dir(f.note()).unwrap();
    assert!(check_config(&f.cfg).is_err());
    fs::remove_dir(f.note()).unwrap();
    let junction = Path::new(&f.cfg.vault_path).join("linked");
    let output = std::process::Command::new("cmd.exe")
        .args(["/d", "/c", "mklink", "/J"])
        .arg(&junction)
        .arg(&outside)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "mklink /J failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    f.cfg.capture_note_path = "linked/q.md".into();
    let check = check_config(&f.cfg);
    let append = f.writer().append_capture(&f.cfg, &req("junction"));
    fs::remove_dir(&junction).unwrap();
    assert!(check.is_err() && append.is_err());
    assert_eq!(
        fs::read_to_string(outside.join("q.md")).unwrap(),
        "DO NOT TOUCH"
    );
}

#[test]
fn directory_and_file_handles_prevent_replacement_during_append() {
    let mut f = Fixture::new();
    f.cfg.capture_note_path = "folder/q.md".into();
    fs::create_dir(f.note().parent().unwrap()).unwrap();
    fs::write(f.note(), "before").unwrap();
    let receipt = f
        .writer()
        .append_with(&f.cfg, &req("pinned"), |file, bytes| {
            assert!(fs::rename(f.note().parent().unwrap(), f.base.join("moved")).is_err());
            assert!(fs::rename(f.note(), f.base.join("replaced.md")).is_err());
            assert!(OpenOptions::new().write(true).open(f.note()).is_err());
            file.write_all(bytes)?;
            file.sync_all()
        })
        .unwrap();
    assert_eq!(receipt.status, WriteStatus::Written);
}

#[test]
fn legacy_template_save_is_confined_create_only_and_local_date_is_used() {
    let mut f = Fixture::new();
    f.cfg.template = "{{source}}\n\n{{answer}}".into();
    let payload = crate::obsidian::SavePayload {
        title: "A note".into(),
        source: "原文".into(),
        answer: "Translation".into(),
        tags: vec![],
        session_id: "s".into(),
        context: None,
    };
    let path = crate::obsidian::save(&f.cfg, &payload, &[], &[]).unwrap();
    let before = fs::read(&path).unwrap();
    assert!(crate::obsidian::save(&f.cfg, &payload, &[], &[])
        .unwrap_err()
        .contains("同名"));
    assert_eq!(fs::read(&path).unwrap(), before);
    f.cfg.default_folder = f.base.join("outside").to_string_lossy().into_owned();
    assert!(crate::obsidian::save(&f.cfg, &payload, &[], &[])
        .unwrap_err()
        .contains("defaultFolder"));
    assert!(!f.base.join("outside").exists());
    let rendered = crate::obsidian::render_template(
        "{{date}}",
        &payload,
        &chrono::Local::now().format("%Y-%m-%d").to_string(),
        &[],
        &[],
    );
    assert_eq!(
        rendered,
        chrono::Local::now().format("%Y-%m-%d").to_string()
    );
}

#[test]
fn confirmed_preview_cannot_be_redirected_by_vault_root_junction() {
    let mut f = Fixture::new();
    let alias = f.base.join("vault-alias");
    let other = f.base.join("other-vault");
    fs::create_dir(&other).unwrap();
    let link = |destination: &Path| {
        let output = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&alias)
            .arg(destination)
            .output()
            .unwrap();
        assert!(output.status.success());
    };
    link(Path::new(&f.cfg.vault_path));
    f.cfg.vault_path = alias.to_string_lossy().into_owned();
    let preview = check_config(&f.cfg).unwrap();
    let mut request = req("confirmed");
    request.expected_absolute_path = Some(preview.absolute_path.into());
    fs::remove_dir(&alias).unwrap();
    link(&other);
    let result = f.writer().append_capture(&f.cfg, &request);
    fs::remove_dir(&alias).unwrap();
    assert!(result.unwrap_err().contains("确认"));
    assert!(!f.base.join("vault/quotes.md").exists());
    assert!(!other.join("quotes.md").exists());
    assert!(!f.base.join("app").exists());
}

#[test]
fn invalid_requests_and_config_paths_do_not_create_notes() {
    let mut f = Fixture::new();
    for id in ["", "a-->bad", "path/id"] {
        assert!(f.writer().append_capture(&f.cfg, &req(id)).is_err());
    }
    for text in [" ".into(), "nul\0byte".into(), "x".repeat(MAX_CAPTURE + 1)] {
        let mut request = req("invalid");
        request.text = text;
        assert!(f.writer().append_capture(&f.cfg, &request).is_err());
    }
    f.cfg.session_folder = "../outside".into();
    assert!(check_config(&f.cfg).is_err());
    assert!(!f.note().exists());
}

#[test]
fn content_title_overrides_window_name_but_keeps_source_link() {
    let mut request = req("content-title");
    request.callout_title = Some("AI [useful] title".into());
    request.source_metadata.title = "Home / X - Google Chrome".into();
    request.source_metadata.url = "https://example.test/source".into();
    let cfg = ObsidianConfig { include_timestamp: false, ..Default::default() };
    let body = capture_body(&cfg, &request, "\n");
    assert!(body.starts_with("> [!note] AI \\[useful\\] title\n"));
    assert!(body.contains("[Home / X - Google Chrome](<https://example.test/source>)"));
    request.callout_title = Some("bad\n> injected".into());
    assert!(validate_request(&request).is_err());
}
