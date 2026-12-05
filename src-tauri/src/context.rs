//! Push-only Chrome bridge and isolated, bounded Word/UIA context extraction.
use serde::{Deserialize, Serialize};
use std::{io::{BufRead, BufReader, Read, Write}, process::{Command, Stdio}, sync::{Arc, Mutex}, time::{Duration, Instant}};
use std::os::windows::process::CommandExt;
use tiny_http::{Header, Method, Response, Server};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub selected_text: String,
    pub context_text: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub source: String,
}

fn normalized(text: &str) -> String {
    text.replace('\u{200b}', "").split_whitespace().collect::<Vec<_>>().join(" ")
}

fn allow_context_read() -> bool {
    cfg!(test)
        || std::env::var_os("TAURI_TEST_MODE").is_some()
        || std::env::var("SELECT2AI_ALLOW_CONTEXT_READ").as_deref() == Ok("1")
}

fn is_browser_program(program: &str) -> bool {
    matches!(
        program.to_ascii_lowercase().as_str(),
        "chrome.exe" | "msedge.exe" | "brave.exe" | "opera.exe" | "vivaldi.exe"
            | "firefox.exe" | "arc.exe" | "zen.exe" | "waterfox.exe" | "floorp.exe"
    )
}

fn titles_match(window_title: &str, snapshot_title: &str, snapshot_url: &str) -> bool {
    let win = normalized(window_title);
    if win.is_empty() { return false; }
    let snap = normalized(snapshot_title);
    if !snap.is_empty() {
        if win.contains(&snap) { return true; }
        let prefix: String = snap.chars().take(24).collect();
        return snap.chars().count() >= 24 && win.contains(&prefix);
    }
    url::Url::parse(snapshot_url).ok()
        .and_then(|u| u.host_str().map(str::to_owned))
        .is_some_and(|host| !host.is_empty() && win.to_ascii_lowercase().contains(&host.to_ascii_lowercase()))
}

pub struct ContextBridge {
    latest: Arc<Mutex<Option<(Instant, Snapshot)>>>,
    pub address: Result<String, String>,
    server: Option<Arc<Server>>,
    stopped: Arc<std::sync::atomic::AtomicBool>,
}

impl ContextBridge {
    pub fn start(port: u16) -> Self {
        let latest = Arc::new(Mutex::new(None));
        let stopped = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut bridge = Self { latest: latest.clone(), address: Err(String::new()), server: None, stopped: stopped.clone() };
        match Server::http(("127.0.0.1", port)) {
            Err(error) => bridge.address = Err(error.to_string()),
            Ok(server) => {
                bridge.address = Ok(server.server_addr().to_string());
                let server = Arc::new(server);
                bridge.server = Some(server.clone());
                std::thread::spawn(move || {
                    while !stopped.load(std::sync::atomic::Ordering::Relaxed) {
                        let Ok(Some(mut req)) = server.recv_timeout(Duration::from_millis(100)) else { continue };
                        // Ordinary websites must not read or replace extension snapshots.
                        let origin = req.headers().iter().find(|h| h.field.equiv("Origin")).map(|h| h.value.as_str());
                        let allowed = origin.is_none_or(|o| o.starts_with("chrome-extension://") || o.starts_with("moz-extension://"));
                        let (status, body) = if !allowed { (403, "{\"ok\":false}".to_string()) }
                        else if req.method() == &Method::Options { (204, String::new()) }
                        else if req.method() == &Method::Get && req.url() == "/ping" { (200, "ok".to_string()) }
                        else if req.method() == &Method::Get && req.url() == "/context" {
                            if !allow_context_read() {
                                (403, "{\"ok\":false}".into())
                            } else {
                                let value = latest.lock().unwrap();
                                (200, value.as_ref().filter(|(at, _)| at.elapsed() < Duration::from_secs(30))
                                    .map(|(_, s)| serde_json::to_string(s).unwrap()).unwrap_or_else(|| "{\"ok\":false}".into()))
                            }
                        } else if req.method() == &Method::Post && req.url() == "/context" {
                            let mut body = String::new();
                            let read = req.as_reader().take(65537).read_to_string(&mut body);
                            if read.is_err() || body.len() > 65536 { (413, "{\"ok\":false}".into()) }
                            else {
                                match serde_json::from_str::<Snapshot>(&body) {
                                    Ok(mut snapshot) if !normalized(&snapshot.selected_text).is_empty()
                                        && normalized(&snapshot.context_text).contains(&normalized(&snapshot.selected_text))
                                        && snapshot.context_text.chars().count() <= 20000 => {
                                        snapshot.source = "chrome-extension".into();
                                        *latest.lock().unwrap() = Some((Instant::now(), snapshot));
                                        (200, "{\"ok\":true}".into())
                                    }
                                    _ => (400, "{\"ok\":false}".into()),
                                }
                            }
                        } else { (404, String::new()) };
                        let mut response = Response::from_string(body).with_status_code(status);
                        for (key, value) in [("Access-Control-Allow-Origin", "*"), ("Access-Control-Allow-Methods", "GET, POST, OPTIONS"),
                            ("Access-Control-Allow-Headers", "Content-Type"), ("Access-Control-Allow-Private-Network", "true"),
                            ("Content-Type", "application/json; charset=utf-8")] {
                            response.add_header(Header::from_bytes(key, value).unwrap());
                        }
                        let _ = req.respond(response);
                    }
                });
            }
        }
        bridge
    }

    pub fn matching(&self, text: &str, title: &str) -> Option<Snapshot> {
        self.latest.lock().unwrap().as_ref()
            .filter(|(at, s)| at.elapsed() < Duration::from_secs(30)
                && normalized(&s.selected_text) == normalized(text)
                && titles_match(title, &s.title, &s.url))
            .map(|(_, s)| s.clone())
    }

    pub fn capture(&self, text: &str, x: i32, y: i32, program: &str, title: &str) -> Option<Snapshot> {
        if is_browser_program(program) {
            if let Some(snapshot) = self.matching(text, title) { return Some(snapshot); }
        }
        extract_native(text, x, y, program)
    }
}

impl Drop for ContextBridge {
    fn drop(&mut self) {
        self.stopped.store(true, std::sync::atomic::Ordering::Relaxed);
        if let Some(server) = &self.server { server.unblock(); }
    }
}

fn process_name_by_pid(pid: u32) -> Option<String> {
    use windows::Win32::{Foundation::CloseHandle, System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION}};
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut path = [0u16; 32768];
        let mut length = path.len() as u32;
        let result = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, windows::core::PWSTR(path.as_mut_ptr()), &mut length);
        let _ = CloseHandle(process);
        result.ok().map(|_| String::from_utf16_lossy(&path[..length as usize]).rsplit('\\').next().unwrap_or("").to_string())
    }
}

fn extract_native_uia(text: &str, x: i32, y: i32, program: &str) -> Option<Snapshot> {
    let expected = normalized(text);
    let target_program = program.to_ascii_lowercase();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let result = extract_native_uia_inner(&expected, x, y, &target_program);
        let _ = tx.send(result);
    });
    rx.recv_timeout(Duration::from_secs(3)).ok().flatten()
}

fn extract_native_uia_inner(expected: &str, x: i32, y: i32, target_program: &str) -> Option<Snapshot> {
    use windows::Win32::{
        Foundation::POINT,
        System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED},
        UI::Accessibility::{CUIAutomation, IUIAutomation, IUIAutomationTextPattern, TextUnit_Paragraph, UIA_TextPatternId},
    };
    struct ComGuard(bool);
    impl Drop for ComGuard { fn drop(&mut self) { if self.0 { unsafe { CoUninitialize(); } } } }

    unsafe {
        let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        let _guard = ComGuard(hr.is_ok());
        let uia: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
        let mut element = uia.ElementFromPoint(POINT { x, y }).ok()?;
        let walker = uia.RawViewWalker().ok()?;
        for _ in 0..12 {
            let pid = element.CurrentProcessId().ok()? as u32;
            let Some(proc_name) = process_name_by_pid(pid) else { break; };
            if !proc_name.eq_ignore_ascii_case(target_program) { break; }
            if let Ok(pattern) = element.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) {
                if let Ok(ranges) = pattern.GetSelection() {
                    let count = ranges.Length().unwrap_or(0);
                    for i in 0..count {
                        let Ok(selection) = ranges.GetElement(i) else { continue; };
                        let Ok(selected_bstr) = selection.GetText(20000) else { continue; };
                        let selected = selected_bstr.to_string();
                        if normalized(&selected) != expected { continue; }
                        let Ok(paragraph) = selection.Clone() else { continue; };
                        if paragraph.ExpandToEnclosingUnit(TextUnit_Paragraph).is_err() { continue; }
                        let mut parts: Vec<String> = Vec::with_capacity(3);
                        if let Ok(prev) = paragraph.Clone() {
                            if prev.Move(TextUnit_Paragraph, -1).unwrap_or(0) != 0 {
                                if let Ok(s) = prev.GetText(4000) {
                                    let t = s.to_string();
                                    if !t.trim().is_empty() { parts.push(t); }
                                }
                            }
                        }
                        if let Ok(s) = paragraph.GetText(12000) {
                            let t = s.to_string();
                            if !t.trim().is_empty() && !parts.contains(&t) { parts.push(t); }
                        }
                        if let Ok(next) = paragraph.Clone() {
                            if next.Move(TextUnit_Paragraph, 1).unwrap_or(0) != 0 {
                                if let Ok(s) = next.GetText(4000) {
                                    let t = s.to_string();
                                    if !t.trim().is_empty() && !parts.contains(&t) { parts.push(t); }
                                }
                            }
                        }
                        let context_text = parts.join("\n\n").trim().to_string();
                        if normalized(&context_text).contains(expected) && context_text.chars().count() <= 20000 {
                            return Some(Snapshot { selected_text: selected, context_text, url: String::new(), title: String::new(), source: "uia-textpattern".into() });
                        }
                    }
                }
            }
            match walker.GetParentElement(&element) {
                Ok(parent) => element = parent,
                Err(_) => break,
            }
        }
    }
    None
}

fn extract_native_powershell(text: &str, x: i32, y: i32, program: &str) -> Option<Snapshot> {
    let mut child = Command::new("powershell.exe")
        .args(["-NoProfile", "-NoLogo", "-NonInteractive", "-Command", include_str!("context.ps1")])
        .creation_flags(0x08000000).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let request = serde_json::json!({"x":x, "y":y, "selectedText":text, "programName":program});
    let written = child.stdin.take().unwrap().write_all(format!("{}\n", request).as_bytes());
    let stdout = child.stdout.take().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut output = String::new();
        let _ = BufReader::new(stdout).take(262144).read_line(&mut output);
        let _ = tx.send(output);
    });
    let output = if written.is_ok() { rx.recv_timeout(Duration::from_secs(5)).ok() } else { None };
    let _ = child.kill();
    let _ = child.wait();
    let snapshot: Snapshot = serde_json::from_str(output?.trim_start_matches('\u{feff}').trim()).ok()?;
    (normalized(&snapshot.selected_text) == normalized(text)
        && normalized(&snapshot.context_text).contains(&normalized(text))
        && snapshot.context_text.chars().count() <= 20000).then_some(snapshot)
}

pub fn extract_native(text: &str, x: i32, y: i32, program: &str) -> Option<Snapshot> {
    if text.trim().is_empty() || program.is_empty() { return None; }
    if program.eq_ignore_ascii_case("winword.exe") {
        return extract_native_powershell(text, x, y, program);
    }
    extract_native_uia(text, x, y, program)
}

pub fn foreground() -> (String, String) {
    use windows::Win32::{Foundation::CloseHandle, System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION}, UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId}};
    unsafe {
        let window = GetForegroundWindow();
        let mut title = [0u16; 1024];
        let count = GetWindowTextW(window, &mut title);
        let title = String::from_utf16_lossy(&title[..count.max(0) as usize]);
        let mut pid = 0;
        GetWindowThreadProcessId(window, Some(&mut pid));
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return (String::new(), title) };
        let mut path = [0u16; 32768];
        let mut length = path.len() as u32;
        let result = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, windows::core::PWSTR(path.as_mut_ptr()), &mut length);
        let _ = CloseHandle(process);
        let program = if result.is_ok() { String::from_utf16_lossy(&path[..length as usize]).rsplit('\\').next().unwrap_or("").to_string() } else { String::new() };
        (program, title)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bridge_accepts_only_bounded_matching_source_snapshots() {
        let bridge = ContextBridge::start(0);
        let url = format!("http://{}/context", bridge.address.as_ref().unwrap());
        let client = reqwest::Client::builder().timeout(Duration::from_secs(3)).build().unwrap();
        let snapshot = serde_json::json!({"selectedText":"Riverlight 中文", "contextText":"Before Riverlight 中文 after", "title":"Fixture", "url":"https://example.org/fixture"});
        let response = client.post(&url).header("Origin", "chrome-extension://fixture")
            .header("Content-Type", "text/plain").body(snapshot.to_string()).send().await.unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(bridge.matching(" Riverlight\n中文 ", "Fixture - Google Chrome").unwrap().source, "chrome-extension");
        assert!(bridge.matching("different", "Fixture - Google Chrome").is_none());
        assert!(bridge.matching("Riverlight 中文", "Different tab - Google Chrome").is_none());
        for method in [reqwest::Method::POST, reqwest::Method::GET] {
            assert_eq!(client.request(method, &url).header("Origin", "https://untrusted.example")
                .body(snapshot.to_string()).send().await.unwrap().status(), 403);
        }
        for invalid in ["{broken".to_string(), serde_json::json!({"selectedText":"missing", "contextText":"unrelated"}).to_string()] {
            assert_eq!(client.post(&url).body(invalid).send().await.unwrap().status(), 400);
        }
        assert_eq!(client.post(&url).body("x".repeat(65537)).send().await.unwrap().status(), 413);
        assert_eq!(client.get(&url).send().await.unwrap().json::<serde_json::Value>().await.unwrap()["selectedText"], "Riverlight 中文");
        bridge.latest.lock().unwrap().as_mut().unwrap().0 = Instant::now() - Duration::from_secs(31);
        assert!(bridge.matching("Riverlight 中文", "Fixture - Google Chrome").is_none());
        assert_eq!(client.get(&url).send().await.unwrap().json::<serde_json::Value>().await.unwrap(), serde_json::json!({"ok":false}));
        let port = bridge.address.as_ref().unwrap().parse::<std::net::SocketAddr>().unwrap().port();
        assert!(ContextBridge::start(port).address.is_err(), "do not silently share an occupied Electron bridge port");
    }

    #[test]
    #[ignore = "opens a disposable Word document; run explicitly on Windows desktop"]
    fn word_context_uses_matching_paragraph_and_survives_caret_collapse() {
        fn ps(script: &str) -> String {
            let output = Command::new("powershell.exe").args(["-NoProfile", "-Command", &format!("$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;{script}")])
                .creation_flags(0x08000000).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            String::from_utf8_lossy(&output.stdout).trim_start_matches('\u{feff}').trim().to_string()
        }
        let selected = format!("Riverlight{}_选区", std::process::id());
        let paragraph = format!("{selected} is a tram stop beside the copper bridge.");
        let setup: serde_json::Value = serde_json::from_str(&ps(&format!(r#"
            $created=$false; try {{$word=[Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application')}} catch {{$word=New-Object -ComObject Word.Application;$created=$true}}
            $word.Visible=$true; $oldName='';$start=0;$end=0
            if($word.Documents.Count -gt 0){{$oldName=$word.ActiveDocument.Name;$start=$word.Selection.Start;$end=$word.Selection.End}}
            $doc=$word.Documents.Add();$doc.Content.Text="Unrelated first paragraph.`r{paragraph}`rUnrelated last paragraph."
            @{{fixture=$doc.Name;oldName=$oldName;start=$start;end=$end;created=$created;index=$doc.Content.Text.IndexOf('{selected}')}}|ConvertTo-Json -Compress
        "#))).unwrap();
        let name = setup["fixture"].as_str().unwrap().replace('\'', "''");
        let start = setup["index"].as_i64().unwrap();
        let end = start + selected.chars().count() as i64;
        let result = std::panic::catch_unwind(|| {
            for collapsed in [false, true] {
                ps(&format!("$word=[Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application');$doc=$word.Documents.Item('{name}');$doc.Range({},{end}).Select()", if collapsed {end} else {start}));
                let snapshot = extract_native(&selected, 0, 0, "WINWORD.EXE").expect("Word paragraph must be captured");
                assert_eq!(snapshot.source, "word-paragraph");
                assert_eq!(snapshot.context_text, paragraph);
            }
            assert!(extract_native("MissingSelection7139", 0, 0, "WINWORD.EXE").is_none());
            assert!(extract_native(&selected, 0, 0, "not-word.exe").is_none());
            assert_eq!(extract_native(&selected, 0, 0, "WINWORD.EXE").unwrap().context_text, paragraph);
        });
        let original = setup["oldName"].as_str().unwrap().replace('\'', "''");
        ps(&format!("$word=[Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application');$word.Documents.Item('{name}').Close(0);if('{original}'){{$doc=$word.Documents.Item('{original}');$doc.Activate();$doc.Range({},{}).Select()}};if(${}){{$word.Quit(0)}}", setup["start"], setup["end"], setup["created"]));
        if let Err(error) = result { std::panic::resume_unwind(error); }
    }

    #[test]
    #[ignore = "opens a disposable WPF text window; run explicitly on Windows desktop"]
    fn uia_context_reads_source_at_point_not_an_unrelated_selection() {
        let script = r#"
            $ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8
            Add-Type -AssemblyName PresentationFramework
            $window=New-Object Windows.Window;$window.Title='Select2AI UIA fixture';$window.Width=600;$window.Height=240;$window.Topmost=$true
            $text=New-Object Windows.Controls.TextBox;$text.AcceptsReturn=$true;$text.FontSize=16
            $text.Text="Before copper bridge.`nRiverlightUIA is a tram stop.`nAfter river district."
            $window.Content=$text
            $window.Add_ContentRendered({
                $text.Focus()|Out-Null;$text.Select($text.Text.IndexOf('RiverlightUIA'),'RiverlightUIA'.Length)
                $point=$text.PointToScreen((New-Object Windows.Point(30,30)))
                [Console]::WriteLine((@{x=[int]$point.X;y=[int]$point.Y}|ConvertTo-Json -Compress))
            })
            $window.ShowDialog()|Out-Null
        "#;
        let mut child = Command::new("powershell.exe").args(["-NoProfile", "-STA", "-Command", script])
            .creation_flags(0x08000000).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut line = String::new();
            let _ = BufReader::new(stdout).read_line(&mut line);
            let _ = tx.send(line);
        });
        let result = std::panic::catch_unwind(|| {
            let line = rx.recv_timeout(Duration::from_secs(15)).expect("WPF source window ready");
            let point: serde_json::Value = serde_json::from_str(line.trim_start_matches('\u{feff}').trim()).unwrap();
            let x = point["x"].as_i64().unwrap() as i32;
            let y = point["y"].as_i64().unwrap() as i32;
            let snapshot = extract_native("RiverlightUIA", x, y, "powershell.exe").expect("real UIA context");
            assert_eq!(snapshot.source, "uia-textpattern");
            assert!(snapshot.context_text.contains("RiverlightUIA is a tram stop."));
            assert!(extract_native("MissingSelection", x, y, "powershell.exe").is_none());
            assert!(extract_native("RiverlightUIA", x, y, "not-source.exe").is_none());
        });
        let _ = child.kill(); let _ = child.wait();
        if let Err(error) = result { std::panic::resume_unwind(error); }
    }
}
