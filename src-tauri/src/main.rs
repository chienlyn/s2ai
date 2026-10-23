#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// select2ai-tauri prototype
// Validate on Windows (tc):
//   1. Ctrl long-press state machine (WH_KEYBOARD_LL, ported from Electron selection-service.ts)
//   2. Clipboard selection with Chrome extension / Word / UIA context snapshots
//   3. Toolbar window shown at cursor
// Trigger validated here is 'ctrlkey' (hold Ctrl ≥350ms). 'selected' (every left-button
// release) is deliberately not wired: without UIA text extraction it false-fires on
// every click, which is expected at this stage.

use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use windows::Win32::Foundation::{LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, VK_C, VK_CONTROL,
    VK_LCONTROL, VK_RCONTROL,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GetCursorPos, GetMessageW, SetWindowsHookExW,
    TranslateMessage, UnhookWindowsHookEx, HC_ACTION, HHOOK, KBDLLHOOKSTRUCT, WH_KEYBOARD_LL,
    WH_MOUSE_LL, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN, WM_MOUSEWHEEL,
    WM_RBUTTONDOWN, WM_SYSKEYDOWN, WM_SYSKEYUP,
};

// ---------- Ctrlkey state machine (ported from selection-service.ts) ----------
// CTRL_STATE: 0 = ready (waiting first Ctrl keydown)
//             >0 = holding (ms timestamp of first keydown; 350ms timer armed)
//             -1 = fired or voided this hold; resets on Ctrl key-up
static CTRL_STATE: AtomicI64 = AtomicI64::new(0);
static CTRL_KEYCODE: AtomicU64 = AtomicU64::new(0);
// bumped to cancel any pending hold-timer/retry chain (mirrors selectionRequestId)
static REQUEST_ID: AtomicUsize = AtomicUsize::new(0);

static mut KB_HOOK: HHOOK = HHOOK(std::ptr::null_mut());
static mut MOUSE_HOOK: HHOOK = HHOOK(std::ptr::null_mut());
static mut TX: Option<mpsc::Sender<HookEvent>> = None;

// ---------- Shared app state ----------
mod ai;
mod artifact;
mod cli;
mod config;
mod config_import;
mod context;
mod hermes;
mod mcp;
mod obsidian;
mod obsidian_capture;
mod obsidian_template;
mod obsidian_write;
mod ocr;
mod ocr_typeset;
mod ocr_vision;
mod screen_capture;
mod screenshot_job;
mod screenshot_commands;
mod opencode;
mod pi;
mod session;
mod storage;

#[derive(Debug, Clone, serde::Serialize)]
struct LastSelection {
    text: String,
    x: i32,
    y: i32,
    context: Option<context::Snapshot>,
    source_metadata: obsidian_write::SourceMetadata,
}

struct AppState {
    config: Mutex<ai::AppConfig>,
    shortcut_error: Mutex<Option<String>>,
    action_ready: AtomicBool,
    last_selection: Mutex<Option<LastSelection>>,
    sessions: hermes::SharedSessions,
    mcp: mcp::McpManager,
    pi: pi::PiManager,
    context: context::ContextBridge,
}

fn config_path() -> std::path::PathBuf {
    storage::current().data_directory.join("config.json")
}

fn load_config() -> ai::AppConfig {
    let path = config_path();
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

#[derive(Debug)]
enum HookEvent {
    CtrlKeyDown { vk: u64 },
    CtrlKeyUp { vk: u64 },
    OtherKeyDown,
    MouseInterfere, // wheel / button-down while holding Ctrl → void the hold
    MouseUp,        // reserved for future 'selected' mode
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn is_ctrl_vk(vk: u64) -> bool {
    vk == VK_LCONTROL.0 as u64 || vk == VK_RCONTROL.0 as u64 || vk == VK_CONTROL.0 as u64
}

unsafe extern "system" fn keyboard_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let kb = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
        // Ignore both halves of injected input. Our Ctrl+C key-up must not reset
        // a physical hold and let its auto-repeat arm another selection request.
        if (kb.flags.0 & 0x10) != 0 {
            return CallNextHookEx(KB_HOOK, code, wparam, lparam);
        }
        let vk = kb.vkCode as u64;

        let ev = match wparam.0 as u32 {
            WM_KEYDOWN | WM_SYSKEYDOWN => {
                if is_ctrl_vk(vk) {
                    Some(HookEvent::CtrlKeyDown { vk })
                } else {
                    Some(HookEvent::OtherKeyDown)
                }
            }
            WM_KEYUP | WM_SYSKEYUP => {
                if is_ctrl_vk(vk) {
                    Some(HookEvent::CtrlKeyUp { vk })
                } else {
                    None
                }
            }
            _ => None,
        };
        // &*addr_of!(TX) borrows without moving — reads the Option<Sender> by ref.
        // Safe here: TX is written once in start_hook before hooks are installed.
        let tx_ref = &*std::ptr::addr_of!(TX);
        if let (Some(ev), Some(tx)) = (ev, tx_ref) {
            let _ = tx.send(ev);
        }
    }
    CallNextHookEx(KB_HOOK, code, wparam, lparam)
}

unsafe extern "system" fn mouse_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let ev = match wparam.0 as u32 {
            WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_MOUSEWHEEL => {
                Some(HookEvent::MouseInterfere)
            }
            WM_LBUTTONUP => Some(HookEvent::MouseUp),
            _ => None,
        };
        let tx_ref = &*std::ptr::addr_of!(TX);
        if let (Some(ev), Some(tx)) = (ev, tx_ref) {
            let _ = tx.send(ev);
        }
    }
    CallNextHookEx(MOUSE_HOOK, code, wparam, lparam)
}

// ---------- Selection grab: simulated Ctrl+C → clipboard ----------
fn grab_selection_clipboard() -> Option<String> {
    unsafe {
        // Copying the same selected text still changes the sequence number.
        // A no-op Ctrl+C must never reuse unrelated clipboard contents.
        let before = windows::Win32::System::DataExchange::GetClipboardSequenceNumber();
        let mk = |vk: u16, up: bool| INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: windows::Win32::UI::Input::KeyboardAndMouse::VIRTUAL_KEY(vk),
                    wScan: 0,
                    dwFlags: if up {
                        KEYEVENTF_KEYUP
                    } else {
                        Default::default()
                    },
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let inputs = [
            mk(VK_CONTROL.0, false),
            mk(VK_C.0, false),
            mk(VK_C.0, true),
            mk(VK_CONTROL.0, true),
        ];
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
        // Sources may process WM_COPY after the old fixed 80 ms delay.
        for _ in 0..25 {
            std::thread::sleep(Duration::from_millis(10));
            if windows::Win32::System::DataExchange::GetClipboardSequenceNumber() != before {
                break;
            }
        }
        if windows::Win32::System::DataExchange::GetClipboardSequenceNumber() == before {
            return None;
        }
        arboard::Clipboard::new()
            .ok()?
            .get_text()
            .ok()
            .filter(|s| !s.trim().is_empty())
    }
}

fn get_cursor_pos() -> (i32, i32) {
    unsafe {
        let mut p = POINT::default();
        let _ = GetCursorPos(&mut p);
        (p.x, p.y)
    }
}

// ---------- Threads ----------
fn spawn_hook_thread() {
    thread::spawn(|| unsafe {
        KB_HOOK = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), None, 0)
            .expect("SetWindowsHookExW keyboard failed");
        MOUSE_HOOK = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), None, 0)
            .expect("SetWindowsHookExW mouse failed");
        let mut msg = windows::Win32::UI::WindowsAndMessaging::MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).into() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        let _ = UnhookWindowsHookEx(KB_HOOK);
        let _ = UnhookWindowsHookEx(MOUSE_HOOK);
    });
}

/// State machine + grab + emit. Mirrors handleKeyDownCtrlkey / handleKeyUpCtrlkey /
/// handleMouseInterfereCtrlkey / pullSelectionWithRetry from the Electron version.
fn spawn_worker(app: AppHandle, rx: mpsc::Receiver<HookEvent>) {
    thread::spawn(move || {
        while let Ok(ev) = rx.recv() {
            if screenshot_commands::selection_active() {
                CTRL_STATE.store(-1, Ordering::SeqCst);
                REQUEST_ID.fetch_add(1, Ordering::SeqCst);
                continue;
            }
            match ev {
                HookEvent::CtrlKeyDown { vk } => {
                    // Injected input is filtered by the hook. Ignore auto-repeat;
                    // this physical hold has already armed or fired its timer.
                    let state = CTRL_STATE.load(Ordering::SeqCst);
                    if state == -1 {
                        continue;
                    }
                    if state == 0 {
                        CTRL_STATE.store(now_ms(), Ordering::SeqCst);
                        CTRL_KEYCODE.store(vk, Ordering::SeqCst);
                        let app2 = app.clone();
                        let req = REQUEST_ID.fetch_add(1, Ordering::SeqCst) + 1;
                        thread::spawn(move || {
                            thread::sleep(Duration::from_millis(350));
                            // fire only if the hold is still valid (untouched timestamp)
                            if CTRL_STATE.load(Ordering::SeqCst) > 0
                                && req == REQUEST_ID.load(Ordering::SeqCst)
                            {
                                CTRL_STATE.store(-1, Ordering::SeqCst);
                                dbg_log("[hold] Ctrl threshold reached");
                                pull_selection_with_retry(&app2, 0);
                            }
                        });
                    }
                }
                HookEvent::CtrlKeyUp { vk } => {
                    if vk != CTRL_KEYCODE.load(Ordering::SeqCst) {
                        continue;
                    }
                    CTRL_STATE.store(0, Ordering::SeqCst);
                    CTRL_KEYCODE.store(0, Ordering::SeqCst);
                }
                HookEvent::OtherKeyDown | HookEvent::MouseInterfere => {
                    // Ctrl+C/V shortcut, Ctrl+wheel zoom, Ctrl+drag multi-select → void.
                    if CTRL_STATE.load(Ordering::SeqCst) > 0 {
                        CTRL_STATE.store(-1, Ordering::SeqCst);
                        REQUEST_ID.fetch_add(1, Ordering::SeqCst);
                    }
                }
                HookEvent::MouseUp => { /* 'selected' mode — intentionally inert */ }
            }
        }
    });
}

/// Clipboard-fallback grab may miss on first try — retry 3×100ms like Electron.
fn pull_selection_with_retry(app: &AppHandle, attempt: u32) {
    if screenshot_commands::selection_active() { return; }
    let (program, title) = context::foreground();
    let req = REQUEST_ID.load(Ordering::SeqCst);
    if let Some(text) = grab_selection_clipboard() {
        dbg_log(&format!("[pull] got selection len={}", text.len()));
        let (x, y) = get_cursor_pos();
        // Snapshot before showing/focusing the toolbar, while the source is still active.
        let captured = app
            .state::<AppState>()
            .context
            .capture(&text, x, y, &program, &title);
        if req != REQUEST_ID.load(Ordering::SeqCst) || screenshot_commands::selection_active() {
            dbg_log("[pull] superseded before menu display");
            return;
        }
        {
            let state = app.state::<AppState>();
            *state.last_selection.lock().unwrap() = Some(LastSelection {
                text: text.clone(),
                x,
                y,
                context: captured,
                source_metadata: obsidian_write::SourceMetadata {
                    title: title.clone(),
                    source: program.clone(),
                    url: String::new(),
                },
            });
        }
        let _ = app.emit(
            "selection",
            serde_json::json!({ "text": text, "x": x, "y": y }),
        );
        return;
    }
    if attempt < 3 {
        let app2 = app.clone();
        let req = REQUEST_ID.load(Ordering::SeqCst);
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(100));
            if req == REQUEST_ID.load(Ordering::SeqCst) {
                pull_selection_with_retry(&app2, attempt + 1);
            }
        });
    }
}

// ---------- Tauri commands ----------
#[tauri::command]
fn start_hook(app: AppHandle) {
    let (tx, rx) = mpsc::channel::<HookEvent>();
    unsafe { TX = Some(tx) };
    spawn_hook_thread();
    spawn_worker(app, rx);
}

#[tauri::command]
fn show_toolbar(app: AppHandle, x: i32, y: i32) {
    if screenshot_commands::selection_active() { return; }
    let _ = app.emit("toolbar-refresh", ());
    if let Some(w) = app.get_webview_window("toolbar") {
        let _ = w.set_position(tauri::Position::Physical(tauri::PhysicalPosition {
            x,
            y: y + 12,
        }));
        match w.show() {
            Ok(()) => dbg_log("[toolbar] shown"),
            Err(error) => dbg_log(&format!("[toolbar] show failed: {error}")),
        }
        let _ = w.set_focus();
    }
}

#[tauri::command]
fn hide_toolbar(app: AppHandle) {
    if let Some(w) = app.get_webview_window("toolbar") {
        let _ = w.hide();
    }
}

#[tauri::command]
fn resize_toolbar(app: AppHandle, width: f64, height: Option<f64>) -> Result<(), String> {
    let height = height.unwrap_or(44.0);
    if !width.is_finite() || !height.is_finite() {
        return Err("无效的工具栏尺寸".into());
    }
    let w = app
        .get_webview_window("toolbar")
        .ok_or("toolbar unavailable")?;
    w.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
        width.clamp(80.0, 800.0),
        height.clamp(44.0, 260.0),
    )))
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn hide_action(app: AppHandle) -> Result<(), String> {
    app.get_webview_window("action")
        .ok_or("action unavailable")?
        .hide()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn set_action_pinned(app: AppHandle, pinned: bool) -> Result<(), String> {
    app.get_webview_window("action")
        .ok_or("action unavailable")?
        .set_always_on_top(pinned)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toggle_action(app: AppHandle) {
    toggle_window(&app, "action");
}

#[tauri::command]
fn show_action(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("action")
        .ok_or("action unavailable")?;
    window.unminimize().map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}

fn toggle_window(app: &AppHandle, label: &str) {
    if label == "action" && !app.state::<AppState>().action_ready.load(Ordering::Relaxed) {
        return;
    }
    if let Some(window) = app.get_webview_window(label) {
        if window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false) {
            let _ = window.hide();
        } else if label == "chat" {
            show_chat(app.clone());
        } else {
            let _ = show_action(app.clone());
        }
    }
}

#[tauri::command]
fn get_selection(state: State<AppState>) -> Option<LastSelection> {
    state.last_selection.lock().unwrap().clone()
}

#[tauri::command]
fn get_context_status(state: State<AppState>) -> Result<String, String> {
    state.context.address.clone()
}

#[tauri::command]
fn get_config(state: State<AppState>) -> ai::AppConfig {
    state.config.lock().unwrap().clone()
}

#[tauri::command]
fn get_storage_info() -> &'static storage::Storage {
    storage::current()
}

fn normal_config_path() -> std::path::PathBuf {
    std::env::var_os("APPDATA")
        .map(|path| std::path::PathBuf::from(path).join("Select2AI/config.json"))
        .unwrap_or_default()
}

#[tauri::command]
fn config_migration_hint() -> config_import::MigrationHint {
    config_import::hint(&config_path(), &normal_config_path())
}

#[tauri::command]
async fn choose_config_folder() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        obsidian_write::choose_folder("选择旧版 Select2AI 文件夹")
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn inspect_config_import(folder: String) -> Result<config_import::ConfigSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        config_import::inspect(std::path::Path::new(&folder))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Explicit user action. The source is validated first, the current file is
/// backed up, and the new settings replace it only after a successful read.
#[tauri::command]
async fn import_config(
    app: AppHandle,
    folder: String,
) -> Result<config_import::ImportOutcome, String> {
    let data = storage::current().data_directory.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        config_import::import(std::path::Path::new(&folder), &data)
    })
    .await
    .map_err(|e| e.to_string())??;
    {
        let state = app.state::<AppState>();
        state.mcp.update_servers(outcome.config.mcp_servers.clone());
        *state.config.lock().unwrap() = outcome.config.clone();
    }
    let _ = app.emit("config-changed", ());
    let _ = app.emit("toolbar-refresh", ());
    Ok(outcome)
}

#[tauri::command]
fn open_data_directory() -> Result<(), String> {
    let wide: Vec<u16> = storage::current()
        .data_directory
        .as_os_str()
        .to_string_lossy()
        .encode_utf16()
        .chain(Some(0))
        .collect();
    let result = unsafe {
        windows::Win32::UI::Shell::ShellExecuteW(
            None,
            windows::core::w!("open"),
            windows::core::PCWSTR(wide.as_ptr()),
            None,
            None,
            windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL,
        )
    };
    if result.0 as isize <= 32 {
        return Err("无法打开数据目录".into());
    }
    Ok(())
}

#[tauri::command]
fn list_opencode_mcp(profile_directory: String) -> Result<Vec<serde_json::Value>, String> {
    opencode::mcp_names(&profile_directory)
}

#[tauri::command]
fn get_backend_defaults(state: State<AppState>) -> serde_json::Value {
    let app = config_path().parent().unwrap().to_path_buf();
    let home = std::path::PathBuf::from(std::env::var_os("USERPROFILE").unwrap_or_default());
    let npm = std::path::PathBuf::from(std::env::var_os("APPDATA").unwrap_or_default())
        .join("npm/node_modules");
    let node = std::env::var_os("PATH")
        .and_then(|paths| {
            std::env::split_paths(&paths)
                .map(|p| p.join("node.exe"))
                .find(|p| p.is_absolute() && p.is_file())
        })
        .unwrap_or_default();
    config::backend_defaults(&state.config.lock().unwrap(), &app, &home, &npm, &node)
}

#[tauri::command]
fn get_shortcut_error(state: State<AppState>) -> Option<String> {
    state.shortcut_error.lock().unwrap().clone()
}

#[tauri::command]
fn save_config(
    app: AppHandle,
    state: State<AppState>,
    config: ai::AppConfig,
) -> Result<(), String> {
    let mut current = state.config.lock().unwrap();
    let saved = config::save(&config_path(), &config)?;
    state.mcp.update_servers(saved.mcp_servers.clone());
    let _ = app.state::<Arc<screenshot_job::ScreenshotService>>().check_current(&saved);
    screenshot_commands::refresh_hotkey(&app, &saved);
    *current = saved;
    let _ = app.emit("config-changed", ());
    Ok(())
}

#[tauri::command]
fn show_settings(app: AppHandle) {
    if let Some(w) = app.get_webview_window("chat") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        let _ = w.emit("open-settings", ());
    }
}

/// Probe a provider: GET {baseUrl}/models — mirrors AiService.testConnection.
#[tauri::command]
async fn test_provider(provider: ai::AiProvider) -> Result<Vec<String>, String> {
    let url = format!("{}/models", provider.base_url.trim_end_matches('/'));
    let api_key = provider
        .api_key
        .clone()
        .or_else(|| std::env::var("CLIPROXY_API_KEY").ok())
        .or_else(|| std::env::var("OPENAI_API_KEY").ok())
        .unwrap_or_default();
    let client = reqwest::Client::new();
    let mut req = client.get(&url).timeout(std::time::Duration::from_secs(8));
    if !api_key.is_empty() {
        req = req.header("Authorization", format!("Bearer {}", api_key));
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("request failed: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    let v: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    Ok(v.get("data")
        .and_then(|d| d.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|m| m.get("id").and_then(|i| i.as_str()).map(String::from))
                .take(50)
                .collect()
        })
        .unwrap_or_default())
}

/// Initialize a configured action. The action window owns its conversation lifecycle.
#[tauri::command]
async fn run_action(
    app: AppHandle,
    state: State<'_, AppState>,
    action_id: String,
    selected_text: Option<String>,
    request_id: Option<String>,
    allow_ai: Option<bool>,
    ai_target: Option<obsidian_template::AiTarget>,
) -> Result<Option<obsidian_write::WriteReceipt>, String> {
    let selection = state.last_selection.lock().unwrap().clone();
    let text = selected_text
        .or_else(|| selection.as_ref().map(|s| s.text.clone()))
        .filter(|s| !s.trim().is_empty())
        .ok_or("no selection")?;
    let cfg = state.config.lock().unwrap().clone();
    let item = cfg
        .action_items
        .iter()
        .find(|a| a.id == action_id && a.enabled)
        .ok_or("action unavailable")?;
    obsidian_capture::validate_dispatch(item, request_id.is_some())?;
    if item.obsidian_capture.is_some() {
        let request_id = request_id.ok_or("摘录动作需要 requestId，不能作为 AI 会话执行")?;
        let source = selection
            .as_ref()
            .map(|s| {
                obsidian_capture::source_for_text(
                    &text,
                    &s.text,
                    s.context.as_ref(),
                    &s.source_metadata,
                )
            })
            .unwrap_or_default();
        let actions = app
            .state::<Arc<obsidian_capture::CaptureActions>>()
            .inner()
            .clone();
        return actions
            .execute_async(
                cfg,
                action_id,
                request_id,
                text,
                source,
                allow_ai.unwrap_or(false),
                ai_target,
            )
            .await
            .map(Some);
    }
    if item.search_engine.is_some() {
        return Err("请通过工具条的搜索按钮打开搜索链接".into());
    }
    let mut captured = selection
        .filter(|s| s.text.trim() == text.trim())
        .and_then(|s| s.context);
    // Direct action IPC can originate in the source app, without a toolbar capture.
    if captured.is_none() {
        let (program, title) = context::foreground();
        if matches!(
            program.to_ascii_lowercase().as_str(),
            "winword.exe" | "chrome.exe" | "msedge.exe" | "brave.exe" | "opera.exe" | "vivaldi.exe"
        ) {
            let (x, y) = get_cursor_pos();
            let app2 = app.clone();
            let selected = text.clone();
            captured = tauri::async_runtime::spawn_blocking(move || {
                app2.state::<AppState>()
                    .context
                    .capture(&selected, x, y, &program, &title)
            })
            .await
            .map_err(|e| e.to_string())?;
        }
    }
    let context_text = captured.as_ref().map(|s| s.context_text.as_str());
    let freeform = item.freeform;
    let message = if freeform {
        String::new()
    } else {
        let mut prompt = ai::render_prompt(
            item.prompt.as_deref().filter(|s| !s.is_empty()),
            &text,
            context_text,
        );
        if let Some(context) = context_text {
            if !item.prompt.as_deref().unwrap_or("").contains("{{context}}") {
                prompt.push_str(&format!("\n\n上下文（用于理解选中内容）：\n{}", context));
            }
        }
        format!("> {}\n\n{}", text.replace('\n', "\n> "), prompt)
    };
    let w = app
        .get_webview_window("action")
        .ok_or("action window unavailable")?;
    w.unminimize().map_err(|e| e.to_string())?;
    w.show().map_err(|e| e.to_string())?;
    w.set_focus().map_err(|e| e.to_string())?;
    app.emit("action-init", serde_json::json!({
        "actionId": item.id, "name": item.name, "selectedText": text,
        "context": captured,
        "awaitingInput": freeform,
        "actionContext": ai::ActionContext { action_id: Some(item.id.clone()), action_name: Some(item.name.clone()), parent_session_id: None, profile: None, action_snapshot: Some(item.clone()), selected_text: text.clone(), briefing: item.briefing.clone(), mcp_server_ids: item.mcp_server_ids.clone(), retrieval: item.mcp_retrieval.clone(), pi: item.pi.clone(), opencode:item.opencode.clone(), cli:item.cli.clone(), mcp_answer:item.mcp_answer.clone() },
        "mcpSummary": item.mcp_server_ids.iter().map(|id| cfg.mcp_servers.iter().find(|s| &s.id == id).map(|s| s.name.clone()).unwrap_or_else(|| id.clone())).collect::<Vec<_>>().join("、"),
        "message": message,
    })).map_err(|e| e.to_string())?;
    state.action_ready.store(true, Ordering::Relaxed);
    Ok(None)
}

#[tauri::command]
async fn open_obsidian_capture(app: AppHandle, request_id: String) -> Result<(), String> {
    let actions = app
        .state::<Arc<obsidian_capture::CaptureActions>>()
        .inner()
        .clone();
    let uri = tauri::async_runtime::spawn_blocking(move || actions.note_uri(&request_id))
        .await
        .map_err(|e| e.to_string())??;
    let wide: Vec<u16> = uri.encode_utf16().chain(Some(0)).collect();
    let result = unsafe {
        windows::Win32::UI::Shell::ShellExecuteW(
            None,
            windows::core::w!("open"),
            windows::core::PCWSTR(wide.as_ptr()),
            None,
            None,
            windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL,
        )
    };
    if result.0 as isize <= 32 {
        return Err(
            "无法打开 Obsidian；请确认已安装并注册 obsidian:// 协议。摘录已经保存，不会重新写入"
                .into(),
        );
    }
    Ok(())
}

#[tauri::command]
fn write_clipboard(text: String) -> Result<(), String> {
    arboard::Clipboard::new()
        .map_err(|e| e.to_string())?
        .set_text(text)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn open_search(url: String) -> Result<(), String> {
    let parsed = reqwest::Url::parse(&url).map_err(|e| e.to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Only HTTP(S) search URLs are supported".into());
    }
    let wide: Vec<u16> = url.encode_utf16().chain(Some(0)).collect();
    let result = unsafe {
        windows::Win32::UI::Shell::ShellExecuteW(
            None,
            windows::core::w!("open"),
            windows::core::PCWSTR(wide.as_ptr()),
            None,
            None,
            windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL,
        )
    };
    if result.0 as isize <= 32 {
        return Err("Cannot open search URL".into());
    }
    Ok(())
}

// ---------- Chat (port of chat-service / session-store) ----------

fn emit_ai(app: &AppHandle, request_id: &str, event: ai::StreamEvent) {
    // Broadcast is required by the current window listeners; filter by request.
    let _ = app.emit(
        "ai-event",
        serde_json::json!({ "requestId": request_id, "event": event }),
    );
}

#[tauri::command]
fn show_chat(app: AppHandle) {
    if let Some(w) = app.get_webview_window("chat") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        let _ = w.emit("open-chat", ());
    }
}

#[tauri::command]
fn new_session(state: State<AppState>) -> Result<String, String> {
    let store = state.sessions.lock().unwrap();
    let store = store.as_ref().ok_or("session store unavailable")?;
    Ok(store.new_id())
}

#[tauri::command]
fn list_sessions(state: State<AppState>) -> Result<Vec<session::SessionRow>, String> {
    let store = state.sessions.lock().unwrap();
    let store = store.as_ref().ok_or("session store unavailable")?;
    store.list(100)
}

#[tauri::command]
fn get_session(
    state: State<AppState>,
    id: String,
) -> Result<Option<session::SessionWithMessages>, String> {
    let store = state.sessions.lock().unwrap();
    let store = store.as_ref().ok_or("session store unavailable")?;
    store.get(&id)
}

#[tauri::command]
fn list_artifacts(
    state: State<AppState>,
    session_id: String,
) -> Result<Vec<session::ArtifactRow>, String> {
    let store = state.sessions.lock().unwrap();
    store
        .as_ref()
        .ok_or("session store unavailable")?
        .artifacts(&session_id)
}

fn session_artifact(
    state: &AppState,
    session_id: &str,
    id: i64,
) -> Result<artifact::Record, String> {
    let store = state.sessions.lock().unwrap();
    store
        .as_ref()
        .ok_or("session store unavailable")?
        .artifact(session_id, id)
}

fn artifact_image(record: &artifact::Record) -> Result<String, String> {
    use base64::Engine;
    let mime =
        artifact::image_mime(&record.path).ok_or("只允许预览 PNG、JPEG、WebP 和 GIF 图片")?;
    let bytes = artifact::read(record)?;
    let valid = match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        _ => false,
    };
    if !valid {
        return Err("图片格式与文件扩展名不符".into());
    }
    Ok(format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

#[tauri::command]
fn read_artifact(
    state: State<AppState>,
    session_id: String,
    id: i64,
) -> Result<serde_json::Value, String> {
    let record = session_artifact(&state, &session_id, id)?;
    if artifact::image_mime(&record.path).is_some() {
        return Ok(serde_json::json!({"kind":"image","src":artifact_image(&record)?}));
    }
    let ext = std::path::Path::new(&record.path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(ext.as_str(), "md" | "markdown" | "txt" | "csv") {
        let bytes = artifact::read(&record)?;
        if bytes.len() > 2 * 1024 * 1024 {
            return Err("文本预览上限为 2 MiB，请用默认应用打开".into());
        }
        let text = String::from_utf8(bytes).map_err(|_| "文件不是 UTF-8 文本，请用默认应用打开")?;
        Ok(
            serde_json::json!({"kind":if matches!(ext.as_str(),"md"|"markdown") {"markdown"} else {"text"},"text":text}),
        )
    } else {
        artifact::resolve(&record)?;
        Ok(serde_json::json!({"kind":"other"}))
    }
}

#[tauri::command]
fn read_artifact_image(
    state: State<AppState>,
    session_id: String,
    id: i64,
    relative: String,
) -> Result<String, String> {
    let record = session_artifact(&state, &session_id, id)?;
    artifact_image(&artifact::relative_image(&record, &relative)?)
}

#[tauri::command]
fn open_artifact(
    state: State<AppState>,
    session_id: String,
    id: i64,
    folder: bool,
) -> Result<(), String> {
    let record = session_artifact(&state, &session_id, id)?;
    let path = artifact::resolve(&record)?;
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !folder
        && artifact::image_mime(&record.path).is_none()
        && !matches!(
            ext.as_str(),
            "md" | "markdown" | "txt" | "csv" | "pdf" | "docx" | "xlsx" | "pptx"
        )
    {
        return Err("不允许从产物面板执行此类型文件".into());
    }
    let path = if folder {
        path.parent().ok_or("产物目录不可用")?
    } else {
        path.as_path()
    };
    let text = path.to_string_lossy();
    let text = if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        text.strip_prefix(r"\\?\").unwrap_or(&text).to_string()
    };
    let wide: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
    let result = unsafe {
        windows::Win32::UI::Shell::ShellExecuteW(
            None,
            windows::core::w!("open"),
            windows::core::PCWSTR(wide.as_ptr()),
            None,
            None,
            windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL,
        )
    };
    if result.0 as isize <= 32 {
        return Err("无法打开产物；请检查默认应用设置".into());
    }
    Ok(())
}

#[tauri::command]
fn delete_session(state: State<AppState>, id: String) -> Result<(), String> {
    // Kill any live Pi process for this session before its rows disappear.
    state.pi.kill_session(&id);
    let store = state.sessions.lock().unwrap();
    let store = store.as_ref().ok_or("session store unavailable")?;
    store.delete(&id)
}

fn selected_profile(cfg: &ai::AppConfig, id: Option<&str>) -> Result<ai::PromptProfile, String> {
    match id.or(cfg.default_profile_id.as_deref()) {
        Some(id) => cfg
            .prompt_profiles
            .iter()
            .find(|p| p.id == id)
            .cloned()
            .ok_or("所选 Profile 已删除，请重新选择".into()),
        None => Ok(cfg.prompt_profiles.first().cloned().unwrap_or_default()),
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PreparedMessageAction {
    name: String,
    message: String,
    action_context: ai::ActionContext,
}

#[tauri::command]
fn prepare_message_action(
    state: State<AppState>,
    session_id: Option<String>,
    profile_id: Option<String>,
    action_id: String,
    selected_text: String,
) -> Result<PreparedMessageAction, String> {
    prepare_message_action_inner(&state, session_id, profile_id, action_id, selected_text)
}

fn prepare_message_action_inner(
    state: &AppState,
    session_id: Option<String>,
    profile_id: Option<String>,
    action_id: String,
    selected_text: String,
) -> Result<PreparedMessageAction, String> {
    let cfg = state.config.lock().unwrap().clone();
    let parent = if let Some(id) = &session_id {
        Some(
            state
                .sessions
                .lock()
                .unwrap()
                .as_ref()
                .ok_or("session store unavailable")?
                .get(id)?
                .ok_or("parent session unavailable")?,
        )
    } else {
        None
    };
    let profile = parent
        .as_ref()
        .and_then(|s| s.profile_snapshot.clone())
        .or_else(|| {
            parent
                .as_ref()
                .and_then(|s| s.action_context.as_ref())
                .and_then(|a| a.profile.clone())
        });
    let profile = match profile {
        Some(p) => p,
        None => selected_profile(&cfg, profile_id.as_deref())?,
    };
    build_message_action(&cfg, profile, session_id, action_id, selected_text)
}

fn build_message_action(
    cfg: &ai::AppConfig,
    profile: ai::PromptProfile,
    session_id: Option<String>,
    action_id: String,
    selected_text: String,
) -> Result<PreparedMessageAction, String> {
    let item = cfg
        .action_items
        .iter()
        .find(|a| {
            a.id == action_id
                && a.enabled
                && a.search_engine.is_none()
                && a.obsidian_capture.is_none()
                && profile.action_ids.contains(&a.id)
        })
        .ok_or("action unavailable for profile")?;
    let explicit = item.pi.is_some()
        || item.opencode.is_some()
        || item.cli.is_some()
        || item.mcp_answer.is_some();
    let context = ai::ActionContext {
        action_id: Some(item.id.clone()),
        action_name: Some(item.name.clone()),
        parent_session_id: session_id,
        profile: Some(profile.clone()),
        action_snapshot: Some(item.clone()),
        selected_text: selected_text.clone(),
        briefing: item.briefing.clone(),
        retrieval: item.mcp_retrieval.clone(),
        mcp_answer: item.mcp_answer.clone(),
        mcp_server_ids: if !explicit
            && item.mcp_server_ids.is_empty()
            && item.mcp_retrieval.is_none()
        {
            profile.mcp_server_ids.clone()
        } else {
            item.mcp_server_ids.clone()
        },
        pi: if explicit {
            item.pi.clone()
        } else {
            profile.pi.clone()
        },
        opencode: if explicit {
            item.opencode.clone()
        } else {
            profile.opencode.clone()
        },
        cli: if explicit {
            item.cli.clone()
        } else {
            profile.cli.clone()
        },
    };
    let message = if item.freeform {
        String::new()
    } else {
        ai::render_prompt(item.prompt.as_deref(), &selected_text, None)
    };
    Ok(PreparedMessageAction {
        name: item.name.clone(),
        message,
        action_context: context,
    })
}

/// Chat-window message actions run in the action window, never inline in chat.
/// The window owns request lifecycle and Stop; the child session still links its
/// parent so reopening the parent restores the result card.
fn message_action_init_payload(
    cfg: &ai::AppConfig,
    prepared: PreparedMessageAction,
) -> serde_json::Value {
    let context = prepared.action_context;
    let action_id = context.action_id.clone();
    let selected_text = context.selected_text.clone();
    let summary = context
        .mcp_server_ids
        .iter()
        .map(|id| {
            cfg.mcp_servers
                .iter()
                .find(|s| &s.id == id)
                .map(|s| s.name.clone())
                .unwrap_or_else(|| id.clone())
        })
        .collect::<Vec<_>>()
        .join("、");
    let awaiting_input = context
        .action_snapshot
        .as_ref()
        .map(|a| a.freeform)
        .unwrap_or(false);
    serde_json::json!({
        "actionId": action_id,
        "name": prepared.name,
        "selectedText": selected_text,
        "actionContext": context,
        "mcpSummary": summary,
        "message": prepared.message,
        "awaitingInput": awaiting_input,
    })
}

#[tauri::command]
fn run_message_action(
    app: AppHandle,
    state: State<AppState>,
    session_id: Option<String>,
    profile_id: Option<String>,
    action_id: String,
    selected_text: String,
) -> Result<(), String> {
    if selected_text.trim().is_empty() {
        return Err("no selection".into());
    }
    let prepared =
        prepare_message_action_inner(&state, session_id, profile_id, action_id, selected_text)?;
    let cfg = state.config.lock().unwrap().clone();
    let window = app
        .get_webview_window("action")
        .ok_or("action window unavailable")?;
    window.unminimize().map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    app.emit("action-init", message_action_init_payload(&cfg, prepared))
        .map_err(|e| e.to_string())?;
    state.action_ready.store(true, Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
fn get_message_tasks(
    state: State<AppState>,
    session_id: String,
) -> Result<Vec<session::SessionWithMessages>, String> {
    state
        .sessions
        .lock()
        .unwrap()
        .as_ref()
        .ok_or("session store unavailable")?
        .message_tasks(&session_id)
}

#[cfg(test)]
mod message_action_tests {
    use super::*;
    #[test]
    fn obsidian_capture_cannot_enter_message_action_conversations() {
        let mut cfg = ai::AppConfig::default();
        cfg.action_items = serde_json::from_value(
            serde_json::json!([{"id":"capture","enabled":true,"obsidianCapture":{}}]),
        )
        .unwrap();
        let profile: ai::PromptProfile =
            serde_json::from_value(serde_json::json!({"id":"p","actionIds":["capture"]})).unwrap();
        assert!(
            build_message_action(&cfg, profile, None, "capture".into(), "private text".into())
                .is_err()
        );
    }

    #[test]
    fn linked_actions_render_only_selection_and_explicit_backend_wins() {
        let mut cfg = ai::AppConfig::default();
        let profile: ai::PromptProfile = serde_json::from_value(serde_json::json!({
            "id":"p","systemPrompt":"system","userPromptTemplate":"DO NOT APPLY {{text}}",
            "actionIds":["explain","search"],"mcpServerIds":["profile-tools"],
            "cli":{"launcher":"fixture.exe"}
        }))
        .unwrap();
        let inherited = build_message_action(
            &cfg,
            profile.clone(),
            Some("parent".into()),
            "explain".into(),
            "literal {{context}}".into(),
        )
        .unwrap();
        assert!(inherited.action_context.cli.is_some());
        assert_eq!(
            inherited.action_context.mcp_server_ids,
            vec!["profile-tools"]
        );
        assert_eq!(
            inherited.action_context.parent_session_id.as_deref(),
            Some("parent")
        );
        assert!(inherited.message.contains("literal {{context}}"));
        assert!(!inherited.message.contains("DO NOT APPLY"));
        let direct = build_message_action(
            &cfg,
            profile.clone(),
            None,
            "search".into(),
            "only selection".into(),
        )
        .unwrap();
        assert!(direct.action_context.mcp_answer.is_some());
        assert!(direct.action_context.cli.is_none());
        assert!(direct.action_context.mcp_server_ids.is_empty());
        assert!(direct.action_context.action_snapshot.unwrap().cli.is_none());
        assert!(
            build_message_action(&cfg, Default::default(), None, "explain".into(), "x".into())
                .is_err()
        );
        cfg.action_items
            .iter_mut()
            .find(|a| a.id == "explain")
            .unwrap()
            .enabled = false;
        assert!(build_message_action(&cfg, profile, None, "explain".into(), "x".into()).is_err());
        let legacy: ai::ActionContext = serde_json::from_value(
            serde_json::json!({"selectedText":"x","mcpServerIds":[],"retrieval":null}),
        )
        .unwrap();
        assert!(legacy.profile.is_none());
        assert!(legacy.cli.is_none());
    }

    #[test]
    fn message_action_payload_matches_action_window_contract() {
        let mut cfg = ai::AppConfig::default();
        cfg.mcp_servers = vec![serde_json::from_value(serde_json::json!({
            "id":"corpus","name":"本地语料","transport":"http","url":"http://fixture"
        }))
        .unwrap()];
        let profile: ai::PromptProfile = serde_json::from_value(serde_json::json!({
            "id":"p","actionIds":["explain"],"mcpServerIds":["corpus"]
        }))
        .unwrap();
        let prepared = build_message_action(
            &cfg,
            profile,
            Some("parent".into()),
            "explain".into(),
            "选中文本".into(),
        )
        .unwrap();
        let payload = message_action_init_payload(&cfg, prepared);
        assert_eq!(payload["actionId"], "explain");
        assert_eq!(payload["name"], "Explain");
        assert_eq!(payload["selectedText"], "选中文本");
        assert_eq!(payload["actionContext"]["parentSessionId"], "parent");
        assert_eq!(payload["actionContext"]["selectedText"], "选中文本");
        assert_eq!(payload["mcpSummary"], "本地语料");
        assert!(payload["message"].as_str().unwrap().contains("选中文本"));
        // Message actions capture no context snapshot; the panel stays hidden.
        assert!(payload["context"].is_null());
    }
}

#[tauri::command]
async fn chat_send(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    message: String,
    request_id: String,
    source: Option<String>,
    profile_id: Option<String>,
    action_context: Option<ai::ActionContext>,
) -> Result<(), String> {
    // lazily create session row, append user message, then stream reply and append it
    let cfg = state.config.lock().unwrap().clone();
    let mut provider = cfg
        .default_provider_id
        .as_ref()
        .and_then(|id| cfg.ai_providers.iter().find(|p| &p.id == id))
        .or_else(|| cfg.ai_providers.first())
        .cloned();
    let stored = {
        let store = state.sessions.lock().unwrap();
        store
            .as_ref()
            .ok_or("session store unavailable")?
            .get(&session_id)?
    };
    let is_action = stored
        .as_ref()
        .map_or(source.as_deref() == Some("action"), |s| {
            s.row.source == "action"
        });
    let action_context = if is_action {
        stored
            .as_ref()
            .and_then(|s| s.action_context.clone())
            .or(action_context)
    } else {
        None
    };
    obsidian_capture::validate_chat_context(&cfg, action_context.as_ref())?;
    let profile = if is_action {
        action_context.as_ref().and_then(|a| a.profile.clone())
    } else {
        Some(
            match stored.as_ref().and_then(|s| s.profile_snapshot.clone()) {
                Some(p) => p,
                None => selected_profile(
                    &cfg,
                    stored
                        .as_ref()
                        .and_then(|s| s.row.profile_id.as_deref())
                        .or(profile_id.as_deref()),
                )?,
            },
        )
    };
    let pi_config = if is_action {
        action_context.as_ref().and_then(|a| a.pi.clone())
    } else {
        profile.as_ref().and_then(|p| p.pi.clone())
    };
    let opencode_config = if is_action {
        action_context.as_ref().and_then(|a| a.opencode.clone())
    } else {
        profile.as_ref().and_then(|p| p.opencode.clone())
    };
    let cli_config = if is_action {
        action_context.as_ref().and_then(|a| a.cli.clone())
    } else {
        profile.as_ref().and_then(|p| p.cli.clone())
    };
    let native_session = stored.as_ref().and_then(|s| s.opencode_session.clone());
    let direct = action_context.as_ref().and_then(|a| a.mcp_answer.clone());
    if [
        pi_config.is_some(),
        opencode_config.is_some(),
        cli_config.is_some(),
        direct.is_some(),
    ]
    .iter()
    .filter(|&&v| v)
    .count()
        > 1
    {
        return Err("动作只能配置一个执行后端（Pi、OpenCode、自定义 CLI 或 MCP 直接回答）".into());
    }
    if pi_config.is_none()
        && opencode_config.is_none()
        && cli_config.is_none()
        && direct.is_none()
        && provider.is_none()
    {
        return Err("AI 未配置".into());
    }
    let pi_request = Some(state.pi.reserve(&session_id, &request_id)?);
    if let Some(model) = profile
        .as_ref()
        .and_then(|p| p.model_override.as_ref())
        .filter(|m| !m.is_empty())
    {
        if let Some(provider) = provider.as_mut() {
            provider.model = model.clone();
        }
    }
    let message = match profile
        .as_ref()
        .filter(|_| !is_action)
        .and_then(|p| p.user_prompt_template.as_deref())
        .filter(|t| !t.is_empty())
    {
        Some(template) if template.contains("{{text}}") => template.replace("{{text}}", &message),
        Some(template) => format!("{template}\n\n{message}"),
        None => message,
    };
    let history: Vec<session::ChatMessage> = {
        let store = state.sessions.lock().unwrap();
        let store = store.as_ref().ok_or("session store unavailable")?;
        let user_msg = session::ChatMessage {
            role: "user".into(),
            content: message.clone(),
        };
        store.append(
            &session_id,
            if is_action { "action" } else { "chat" },
            &[user_msg],
        )?;
        if let Some(context) = &action_context {
            store.set_action_context(&session_id, context)?;
        }
        if !is_action {
            if let Some(profile) = &profile {
                store.set_profile_snapshot(&session_id, profile)?;
            }
        }
        store
            .get(&session_id)?
            .map(|s| s.messages)
            .unwrap_or_default()
    };

    let mut msgs: Vec<serde_json::Value> = history
        .iter()
        .map(|m| serde_json::json!({ "role": m.role, "content": m.content }))
        .collect();

    let app2 = app.clone();
    let sid = session_id.clone();
    dbg_log(if pi_config.is_some() {
        "[chat_send] Pi RPC"
    } else if opencode_config.is_some() {
        "[chat_send] OpenCode"
    } else if cli_config.is_some() {
        "[chat_send] CLI"
    } else if direct.is_some() {
        "[chat_send] MCP answer"
    } else {
        "[chat_send] API"
    });
    tauri::async_runtime::spawn(async move {
        let emit = |ev: ai::StreamEvent| {
            if !matches!(ev, ai::StreamEvent::Done) {
                emit_ai(&app2, &request_id, ev);
            }
        };
        // A request owns its server snapshot, so editing settings cannot reroute a
        // tool call to a different URL halfway through generation.
        let mcp = mcp::McpManager::new(cfg.mcp_servers);
        let mut completed_native = None;
        let mut native_history = history.clone();
        let system = profile
            .as_ref()
            .map(|p| p.system_prompt.as_str())
            .filter(|s| !s.is_empty());
        if let Some(system) = system {
            native_history.insert(
                0,
                session::ChatMessage {
                    role: "system".into(),
                    content: system.into(),
                },
            );
        }
        let mut native_session = native_session;
        if system.is_some() {
            if let Some(native) = &mut native_session {
                native.synced_messages += 1;
            }
        }
        let result = async {
            if let (Some(config), Some(request)) = (&opencode_config, &pi_request) {
                let root = config_path().parent().unwrap().join("opencode-work");
                let (text,mut native) = opencode::answer(config,&native_history,native_session.as_ref(),request,&root,&emit).await?;
                if system.is_some() { native.synced_messages -= 1; }
                completed_native=Some(native);
                return Ok(text);
            }
            if let (Some(config), Some(request)) = (&pi_config, &pi_request) {
                let work = config_path().parent().unwrap().join("pi-work");
                return pi::answer(config, &native_history, request, &work, &emit).await;
            }
            if let (Some(config), Some(request)) = (&cli_config, &pi_request) {
                let work = config_path().parent().unwrap().join("cli-work");
                let model = provider.as_ref().map(|p| p.model.as_str());
                return cli::answer(config, &native_history, request, &work, model, &emit).await;
            }
            if let (Some(target), Some(request)) = (&direct, &pi_request) {
                return tokio::select! {
                    answer = tokio::time::timeout(Duration::from_secs(120),ai::direct_answer(target,&history,&mcp,&emit)) => answer.unwrap_or_else(|_|Err("MCP 回答超时；未完成的回答未写入历史".into())),
                    _ = request.cancelled() => Err("MCP 已停止；未完成的回答未写入历史".into()),
                };
            }
            let api_answer = async {
                let ids = action_context.as_ref().map(|a| a.mcp_server_ids.as_slice())
                    .or_else(|| profile.as_ref().map(|p| p.mcp_server_ids.as_slice())).unwrap_or(&[]);
                let tools = mcp.merged_tools(ids).await?;
                if let Some(action) = &action_context { ai::retrieve(action, &tools, &mcp, &mut msgs, &emit).await?; }
                let system = profile.as_ref().map(|p| p.system_prompt.as_str()).filter(|s| !s.is_empty());
                ai::stream_answer(provider.as_ref().ok_or("AI 未配置")?, system, msgs, tools, &mcp, emit).await
            };
            tokio::select! {
                result = api_answer => result,
                _ = pi_request.as_ref().unwrap().cancelled() => Err("已停止；未完成的回答未写入历史".into()),
            }
        }.await;
        if let Some(request) = &pi_request {
            let artifact_result = request.finish_artifacts().and_then(|records| {
                let state = app2.state::<AppState>();
                let store = state.sessions.lock().unwrap();
                store
                    .as_ref()
                    .ok_or("session store unavailable")?
                    .record_artifacts(&sid, &records)
            });
            let _ = app2.emit(
                "artifacts-changed",
                serde_json::json!({
                    "sessionId":sid,"error":artifact_result.err()
                }),
            );
        }
        match result {
            Ok(full) => {
                dbg_log("[chat_send] stream done");
                let saved = {
                    let state2 = app2.state::<AppState>();
                    let store = state2.sessions.lock().unwrap();
                    store
                        .as_ref()
                        .ok_or_else(|| "session store unavailable".to_string())
                        .and_then(|store| match completed_native {
                            Some(native) => store.complete_opencode(&sid, full, &native),
                            None => store.append(
                                &sid,
                                "chat",
                                &[session::ChatMessage {
                                    role: "assistant".into(),
                                    content: full,
                                }],
                            ),
                        })
                };
                match saved {
                    Ok(()) => emit_ai(&app2, &request_id, ai::StreamEvent::Done),
                    Err(error) => emit_ai(&app2, &request_id, ai::StreamEvent::Error { error }),
                }
            }
            Err(e) => {
                if pi_config.is_some()
                    || opencode_config.is_some()
                    || cli_config.is_some()
                    || direct.is_some()
                {
                    dbg_log("[chat_send] backend failed; details shown in window");
                } else {
                    dbg_log(&format!("[chat_send] stream error: {}", e));
                }
                emit_ai(&app2, &request_id, ai::StreamEvent::Error { error: e });
            }
        }
        // Action-window tasks belong to chat history groups too; notify listeners
        // on every settle so a hidden sidebar never lists stale sessions.
        let _ = app2.emit("session-changed", ());
    });
    Ok(())
}

#[tauri::command]
fn stop_pi(state: State<AppState>, request_id: String) {
    state.pi.cancel(&request_id);
}

// ---------- MCP ----------

#[tauri::command]
async fn list_mcp_tools(
    state: State<'_, AppState>,
    server_id: String,
) -> Result<Vec<mcp::McpTool>, String> {
    state.mcp.get_tools(&server_id).await
}

#[tauri::command]
async fn call_mcp_tool(
    state: State<'_, AppState>,
    server_id: String,
    name: String,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    state.mcp.call_tool(&server_id, &name, args).await
}

// ---------- Bots (Hermes persistent-role module — thin commands over HermesManager) ----------
//
// Command names and camelCase arg keys match frontend/settings.html + chat.html
// invokes exactly. HermesManager is managed as its own Tauri state; it shares
// AppState.sessions (the same Arc<Mutex<Option<SessionStore>>>) — no second DB
// handle. `mgr.clone()` happens before every `.await` so the State borrow never
// crosses an await point; no MutexGuard is held across `.await` anywhere here.

#[tauri::command]
async fn hermes_configure(
    mgr: State<'_, hermes::HermesManager>,
    config: hermes::HermesConnectionConfig,
) -> Result<hermes::ConnectionStatus, hermes::BotError> {
    mgr.clone().configure(config).await
}

#[tauri::command]
fn hermes_connection_status(mgr: State<'_, hermes::HermesManager>) -> hermes::ConnectionStatus {
    mgr.status()
}

#[tauri::command]
async fn hermes_reconnect(
    mgr: State<'_, hermes::HermesManager>,
) -> Result<hermes::ConnectionStatus, hermes::BotError> {
    mgr.clone().reconnect().await
}

#[tauri::command]
async fn list_bots(
    mgr: State<'_, hermes::HermesManager>,
) -> Result<Vec<hermes::BotRow>, hermes::BotError> {
    mgr.clone().list_bots().await
}

#[tauri::command]
async fn describe_bot(
    mgr: State<'_, hermes::HermesManager>,
    id: String,
) -> Result<hermes::BotDescribe, hermes::BotError> {
    mgr.clone().describe(&id).await
}

#[tauri::command]
async fn create_bot(
    mgr: State<'_, hermes::HermesManager>,
    input: hermes::BotCreate,
) -> Result<hermes::BotRow, hermes::BotError> {
    // provision() owns the local `bots` row insert itself (create_bot store
    // call inside run_provision); the first arg is a reserved seam — the row
    // id is minted inside the manager, never here.
    mgr.clone().provision("", input).await
}

#[tauri::command]
async fn update_bot(
    mgr: State<'_, hermes::HermesManager>,
    id: String,
    patch: hermes::BotPatch,
) -> Result<hermes::BotRow, hermes::BotError> {
    mgr.clone().update(&id, patch).await
}

#[tauri::command]
fn archive_bot(
    mgr: State<'_, hermes::HermesManager>,
    id: String,
    archived: bool,
) -> Result<hermes::BotRow, hermes::BotError> {
    mgr.archive(&id, archived)
}

#[tauri::command]
async fn bot_provision_retry(
    mgr: State<'_, hermes::HermesManager>,
    bot_id: String,
) -> Result<hermes::BotRow, hermes::BotError> {
    mgr.clone().provision_retry(&bot_id).await
}

#[tauri::command]
fn bot_confirm_model(
    mgr: State<'_, hermes::HermesManager>,
    confirm_id: String,
    allow: bool,
) -> Result<(), hermes::BotError> {
    mgr.confirm_model(&confirm_id, allow)
}

#[tauri::command]
async fn bot_set_provider_key(
    mgr: State<'_, hermes::HermesManager>,
    bot_id: String,
    slug: String,
    api_key: String,
) -> Result<(), hermes::BotError> {
    // api_key exists only as this in-flight argument — never logged, stored,
    // or returned (design §5).
    mgr.clone().set_provider_key(&bot_id, &slug, &api_key).await
}

#[tauri::command]
async fn list_bot_conversations(
    mgr: State<'_, hermes::HermesManager>,
    bot_id: String,
) -> Result<Vec<hermes::BotConversation>, hermes::BotError> {
    mgr.clone().list_conversations(&bot_id).await
}

#[tauri::command]
async fn create_bot_conversation(
    mgr: State<'_, hermes::HermesManager>,
    bot_id: String,
    title: Option<String>,
) -> Result<hermes::BotConversation, hermes::BotError> {
    mgr.clone().create_conversation(&bot_id, title).await
}

#[tauri::command]
async fn open_bot_conversation(
    mgr: State<'_, hermes::HermesManager>,
    bot_id: String,
    conv_id: Option<String>,
) -> Result<hermes::BotConversationOpen, hermes::BotError> {
    mgr.clone()
        .open_conversation(&bot_id, conv_id.as_deref())
        .await
}

#[tauri::command]
async fn get_bot_history(
    mgr: State<'_, hermes::HermesManager>,
    conv_id: String,
    limit: Option<u32>,
    before_row_id: Option<u64>,
) -> Result<hermes::BotHistory, hermes::BotError> {
    mgr.clone().history(&conv_id, limit, before_row_id).await
}

#[tauri::command]
async fn bot_send(
    mgr: State<'_, hermes::HermesManager>,
    conv_id: String,
    request_id: String,
    text: String,
) -> Result<hermes::SendAck, hermes::BotError> {
    mgr.clone().send(&conv_id, &request_id, &text).await
}

#[tauri::command]
async fn bot_stop(
    mgr: State<'_, hermes::HermesManager>,
    request_id: String,
) -> Result<(), hermes::BotError> {
    mgr.clone().stop(&request_id).await
}

#[tauri::command]
async fn bot_close_conversation(
    mgr: State<'_, hermes::HermesManager>,
    conv_id: String,
) -> Result<(), hermes::BotError> {
    mgr.clone().close_conversation(&conv_id).await
}

#[tauri::command]
async fn bot_delete_conversation(
    mgr: State<'_, hermes::HermesManager>,
    conv_id: String,
) -> Result<(), hermes::BotError> {
    mgr.clone().delete_conversation(&conv_id).await
}

#[tauri::command]
async fn bot_approval_respond(
    mgr: State<'_, hermes::HermesManager>,
    hermes_request_id: String,
    conv_id: String,
    choice: String,
) -> Result<(), hermes::BotError> {
    mgr.clone()
        .answer_approval(&hermes_request_id, &conv_id, &choice)
        .await
}

#[tauri::command]
async fn bot_clarify_respond(
    mgr: State<'_, hermes::HermesManager>,
    hermes_request_id: String,
    conv_id: String,
    answers: std::collections::HashMap<String, Option<String>>,
) -> Result<(), hermes::BotError> {
    mgr.clone()
        .answer_clarify(&hermes_request_id, &conv_id, answers)
        .await
}

/// Probe an MCP server (connect + listTools, not pooled) — mirrors McpManager.testServer.
#[tauri::command]
async fn test_mcp_server(cfg: mcp::McpServerConfig) -> Result<usize, String> {
    let client = mcp::McpClient::new(cfg)?;
    client.initialize().await?;
    client.list_tools().await.map(|t| t.len())
}

// ---------- Obsidian output ----------

/// Save current session content to the vault. `ai_results`/`related` are passed in
/// pre-evaluated by the caller for now ({{"..."}} AI blocks and {{related}} alias
/// index are wired in render_template but the callers resolve them).
#[tauri::command]
async fn save_to_obsidian(
    state: State<'_, AppState>,
    payload: obsidian::SavePayload,
) -> Result<String, String> {
    let ob = state
        .config
        .lock()
        .unwrap()
        .obsidian
        .clone()
        .ok_or("obsidian not configured")?;
    tauri::async_runtime::spawn_blocking(move || {
        obsidian::save(&ob, &payload, &[], &[]).map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn choose_obsidian_vault() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(obsidian_write::choose_vault)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn check_obsidian_config(
    config: obsidian::ObsidianConfig,
) -> Result<obsidian_write::ConfigCheck, String> {
    tauri::async_runtime::spawn_blocking(move || obsidian_write::check_config(&config))
        .await
        .map_err(|e| e.to_string())?
}

/// Explicit settings test only: never uses the clipboard, a model, or live session.
#[tauri::command]
async fn test_obsidian_capture(
    config: obsidian::ObsidianConfig,
    request_id: String,
    expected_absolute_path: String,
) -> Result<obsidian_write::WriteReceipt, String> {
    let journal = storage::current()
        .data_directory
        .join("obsidian-writes.sqlite");
    tauri::async_runtime::spawn_blocking(move || {
        let request = obsidian_write::CaptureRequest {
            request_id,
            text: "Select2AI Obsidian 测试摘录 / Test capture\n这是一条由设置页明确确认的本地测试写入。".into(),
            expected_absolute_path: Some(expected_absolute_path.into()),
            source_metadata: obsidian_write::SourceMetadata { source: "Select2AI 设置测试".into(), ..Default::default() },
            callout_collapsed: false,
            captured_at: None,
            callout_label: None,
            callout_title: None,
        };
        obsidian_write::CaptureWriter::new(journal).append_capture(&config, &request)
    }).await.map_err(|e| e.to_string())?
}

fn log_path() -> std::path::PathBuf {
    storage::current().data_directory.join("debug.log")
}

fn dbg_log(msg: &str) {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let line = format!("[{}] {}\n", ts, msg);
    if let Some(dir) = log_path().parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path())
        .and_then(|mut f| std::io::Write::write_all(&mut f, line.as_bytes()));
    eprintln!("{}", msg);
}

fn main() {
    if std::env::args().any(|arg| arg == "--ocr-worker") {
        if let Err(error) = ocr::worker_main() {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    let mut context = tauri::generate_context!();
    if let Err(error) = storage::initialize(&context.config().identifier) {
        let wide: Vec<u16> = error.encode_utf16().chain(Some(0)).collect();
        unsafe {
            windows::Win32::UI::WindowsAndMessaging::MessageBoxW(
                None,
                windows::core::PCWSTR(wide.as_ptr()),
                windows::core::w!("Select2AI 启动失败"),
                windows::Win32::UI::WindowsAndMessaging::MB_OK
                    | windows::Win32::UI::WindowsAndMessaging::MB_ICONERROR,
            );
        }
        return;
    }
    // Create the configured diagnostics window ourselves so it cannot open a
    // default WebView profile before portable storage has been applied.
    let main_window = context
        .config_mut()
        .app
        .windows
        .iter_mut()
        .find(|window| window.label == "main")
        .unwrap();
    main_window.create = false;
    let main_window = main_window.clone();
    let sessions = session::SessionStore::open().ok();
    // A newly extracted portable build should continue the previous settings
    // instead of starting from defaults. Never touch an existing config.
    if storage::current().portable {
        if let Ok(exe) = std::env::current_exe() {
            match config_import::auto_inherit(
                &storage::current().data_directory,
                &exe,
                &normal_config_path(),
            ) {
                Ok(Some(outcome)) => dbg_log(&format!(
                    "[config] inherited settings from {} ({} endpoints, {} actions)",
                    outcome.summary.source_path,
                    outcome.summary.providers.len(),
                    outcome.summary.action_count
                )),
                Ok(None) => {}
                Err(error) => dbg_log(&format!("[config] inheritance skipped: {error}")),
            }
        }
    }
    let config = load_config();
    let mcp = mcp::McpManager::new(config.mcp_servers.clone());
    let state = AppState {
        config: Mutex::new(config),
        shortcut_error: Mutex::new(None),
        action_ready: AtomicBool::new(false),
        last_selection: Mutex::new(None),
        sessions: Arc::new(Mutex::new(sessions)),
        mcp,
        pi: pi::PiManager::default(),
        context: context::ContextBridge::start(
            std::env::var("SELECT2AI_CONTEXT_PORT")
                .ok()
                .and_then(|s| s.parse().ok())
                .unwrap_or(9527),
        ),
    };
    tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(state)
        .manage(Arc::new(screenshot_job::ScreenshotService::new()))
        .manage(Arc::new(obsidian_capture::CaptureActions::new(
            storage::current()
                .data_directory
                .join("obsidian-writes.sqlite"),
        )))
        .invoke_handler(tauri::generate_handler![
            start_hook,
            screenshot_commands::start_screenshot,
            screenshot_commands::screenshot_get,
            screenshot_commands::screenshot_image,
            screenshot_commands::screenshot_ready,
            screenshot_commands::screenshot_select,
            screenshot_commands::screenshot_retry,
            screenshot_commands::screenshot_save,
            screenshot_commands::screenshot_cancel,
            screenshot_commands::screenshot_hide,
            screenshot_commands::screenshot_show,
            screenshot_commands::screenshot_runtime_status,
            show_toolbar,
            hide_toolbar,
            resize_toolbar,
            hide_action,
            set_action_pinned,
            show_action,
            toggle_action,
            get_selection,
            get_context_status,
            get_config,
            get_storage_info,
            config_migration_hint,
            choose_config_folder,
            inspect_config_import,
            import_config,
            open_data_directory,
            get_backend_defaults,
            list_opencode_mcp,
            get_shortcut_error,
            run_action,
            prepare_message_action,
            run_message_action,
            get_message_tasks,
            show_chat,
            new_session,
            list_sessions,
            get_session,
            list_artifacts,
            read_artifact,
            read_artifact_image,
            open_artifact,
            delete_session,
            chat_send,
            stop_pi,
            write_clipboard,
            open_search,
            save_config,
            show_settings,
            test_provider,
            list_mcp_tools,
            call_mcp_tool,
            test_mcp_server,
            save_to_obsidian,
            choose_obsidian_vault,
            check_obsidian_config,
            test_obsidian_capture,
            open_obsidian_capture,
            hermes_configure,
            hermes_connection_status,
            hermes_reconnect,
            list_bots,
            describe_bot,
            create_bot,
            update_bot,
            archive_bot,
            bot_provision_retry,
            bot_confirm_model,
            bot_set_provider_key,
            list_bot_conversations,
            create_bot_conversation,
            open_bot_conversation,
            get_bot_history,
            bot_send,
            bot_stop,
            bot_close_conversation,
            bot_delete_conversation,
            bot_approval_respond,
            bot_clarify_respond
        ])
        .setup(move |app| {
            tauri::WebviewWindowBuilder::from_config(app, &main_window)?
                .data_directory(storage::current().webview_directory.clone())
                .build()?;
            let config = app.state::<AppState>().config.lock().unwrap().clone();
            let mut errors = Vec::new();
            for (label, name, hotkey) in [
                ("chat", "主窗口", config.chat_hotkey),
                ("action", "Action 窗口", config.action_hotkey),
            ] {
                if !hotkey.trim().is_empty() {
                    if let Err(error) =
                        app.global_shortcut()
                            .on_shortcut(hotkey.as_str(), move |app, _, event| {
                                if event.state == ShortcutState::Pressed {
                                    toggle_window(app, label);
                                }
                            })
                    {
                        let message = format!(
                            "{name}快捷键 {hotkey} 注册失败（可能无效或已被占用）：{error}"
                        );
                        dbg_log(&message);
                        errors.push(message);
                    }
                }
            }
            if !errors.is_empty() {
                *app.state::<AppState>().shortcut_error.lock().unwrap() = Some(errors.join("\n"));
            }

            // Bots module: HermesManager shares the AppState session-store Arc —
            // a second DB handle is never opened (design §3 / T1 report).
            let sessions = app.state::<AppState>().sessions.clone();
            match hermes::HermesManager::<tauri::Wry>::new(app.handle().clone(), sessions) {
                Ok(manager) => {
                    app.manage(manager);
                }
                Err(error) => {
                    let message = format!("Hermes bot 模块初始化失败：{error}");
                    dbg_log(&message);
                    errors.push(message.clone());
                    *app.state::<AppState>().shortcut_error.lock().unwrap() =
                        Some(errors.join("\n"));
                }
            }
            tauri::WebviewWindowBuilder::new(
                app,
                "toolbar",
                tauri::WebviewUrl::App("toolbar.html".into()),
            )
            .title("Select2AI Toolbar")
            .data_directory(storage::current().webview_directory.clone())
            .inner_size(280.0, 44.0)
            .decorations(false)
            .resizable(false)
            .maximizable(false)
            .minimizable(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .visible(false)
            .build()?;
            tauri::WebviewWindowBuilder::new(
                app,
                "action",
                tauri::WebviewUrl::App("action.html".into()),
            )
            .title("Select2AI")
            .data_directory(storage::current().webview_directory.clone())
            .inner_size(500.0, 400.0)
            .decorations(false)
            .skip_taskbar(true)
            .visible(false)
            .build()?;
            tauri::WebviewWindowBuilder::new(
                app,
                "chat",
                tauri::WebviewUrl::App("chat.html".into()),
            )
            .title("Select2AI Chat")
            .data_directory(storage::current().webview_directory.clone())
            .inner_size(700.0, 540.0)
            .decorations(false)
            .visible(true)
            .build()?;
            screenshot_commands::setup(app)?;
            let open = MenuItem::with_id(app, "open-chat", "打开聊天", true, None::<&str>)?;
            let settings = MenuItem::with_id(app, "open-settings", "设置", true, None::<&str>)?;
            let exit = MenuItem::with_id(app, "exit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &settings, &exit])?;
            TrayIconBuilder::with_id("select2ai")
                .icon(
                    app.default_window_icon()
                        .cloned()
                        .ok_or("tray icon unavailable")?,
                )
                .tooltip("Select2AI")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open-chat" => show_chat(app.clone()),
                    "open-settings" => show_settings(app.clone()),
                    "exit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        show_chat(tray.app_handle().clone());
                    }
                })
                .build(app)?;
            // Only hide on close after the tray was successfully created.
            if let Some(chat) = app.get_webview_window("chat") {
                let window = chat.clone();
                chat.on_window_event(move |ev| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = ev {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                });
            }
            // Intercept close on auxiliary windows → hide instead of destroy.
            // Without this, get_webview_window returns None after first close.
            for label in &["toolbar", "action"] {
                if let Some(w) = app.get_webview_window(label) {
                    let wl = w.clone();
                    w.on_window_event(move |ev| {
                        if let tauri::WindowEvent::CloseRequested { api, .. } = ev {
                            api.prevent_close();
                            let _ = wl.hide();
                        }
                    });
                }
            }
            Ok(())
        })
        .run(context)
        .expect("error while running tauri application");
}

#[cfg(test)]
mod hook_tests {
    use super::*;
    use windows::Win32::UI::WindowsAndMessaging::KBDLLHOOKSTRUCT_FLAGS;

    #[test]
    #[ignore = "opens WPF source and temporarily uses clipboard; run on Windows desktop"]
    fn clipboard_selection_rejects_stale_text_but_accepts_identical_copy() {
        use std::io::{BufRead, BufReader};
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        let script = r#"
            $ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8
            Add-Type -AssemblyName PresentationFramework,System.Windows.Forms
            $old=[Windows.Forms.Clipboard]::GetDataObject();$saved=New-Object Windows.Forms.DataObject
            if($old){foreach($format in $old.GetFormats($false)){$saved.SetData($format,$old.GetData($format,$false))}}
            try {
                $window=New-Object Windows.Window;$window.Title='Select2AI copy fixture';$window.Width=500;$window.Height=180;$window.Topmost=$true
                $text=New-Object Windows.Controls.TextBox;$text.Text='Same selection   Different';$window.Content=$text
                $script:stage=0
                $timer=New-Object Windows.Threading.DispatcherTimer;$timer.Interval=[TimeSpan]::FromSeconds(2)
                $timer.Add_Tick({
                    $window.Activate()|Out-Null;$text.Focus()|Out-Null
                    switch($script:stage){
                        0 {[Windows.Forms.Clipboard]::SetText('stale clipboard');$text.Select(0,0)}
                        1 {[Windows.Forms.Clipboard]::SetText('Same selection');$text.Select(0,14)}
                        2 {$text.Select(14,3)}
                        3 {$text.Select(17,9)}
                        4 {$timer.Stop();$window.Close();return}
                    }
                    [Console]::WriteLine($script:stage);$script:stage++
                })
                $window.Add_ContentRendered({$timer.Start()});$window.ShowDialog()|Out-Null
            } finally {if($old){[Windows.Forms.Clipboard]::SetDataObject($saved,$true)}else{[Windows.Forms.Clipboard]::Clear()}}
        "#;
        let mut child = Command::new("powershell.exe")
            .args(["-NoProfile", "-STA", "-Command", script])
            .creation_flags(0x08000000)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                if let Ok(line) = line {
                    let _ = tx.send(line);
                }
            }
        });
        let result = std::panic::catch_unwind(|| {
            for (stage, expected) in [None, Some("Same selection"), None, Some("Different")]
                .into_iter()
                .enumerate()
            {
                let line = rx
                    .recv_timeout(Duration::from_secs(15))
                    .expect("source fixture ready");
                assert_eq!(
                    line.trim_start_matches('\u{feff}').trim(),
                    stage.to_string()
                );
                eprintln!("stage {stage}, foreground {:?}", context::foreground());
                assert_eq!(
                    grab_selection_clipboard().as_deref(),
                    expected,
                    "selection stage {stage}"
                );
            }
        });
        // Let the fixture restore all clipboard formats, including on assertion failure.
        assert!(child.wait().unwrap().success(), "clipboard fixture failed");
        if let Err(error) = result {
            std::panic::resume_unwind(error);
        }
    }

    #[test]
    fn synthetic_copy_release_must_not_end_the_physical_ctrl_hold() {
        let (tx, rx) = mpsc::channel();
        // Exercise the Windows hook boundary without injecting input into live apps.
        let previous = unsafe { std::ptr::replace(std::ptr::addr_of_mut!(TX), Some(tx)) };
        let mut key = KBDLLHOOKSTRUCT {
            vkCode: VK_LCONTROL.0 as u32,
            flags: KBDLLHOOKSTRUCT_FLAGS(0x10),
            ..Default::default()
        };
        unsafe {
            keyboard_hook(
                HC_ACTION as i32,
                WPARAM(WM_KEYUP as usize),
                LPARAM(&key as *const _ as isize),
            );
        }
        let synthetic = rx.try_recv();
        key.flags = KBDLLHOOKSTRUCT_FLAGS(0);
        unsafe {
            keyboard_hook(
                HC_ACTION as i32,
                WPARAM(WM_KEYUP as usize),
                LPARAM(&key as *const _ as isize),
            );
        }
        let physical = rx.try_recv();
        unsafe {
            *std::ptr::addr_of_mut!(TX) = previous;
        }
        assert!(
            matches!(synthetic, Err(mpsc::TryRecvError::Empty)),
            "injected Ctrl+C release must never reset the physical hold state"
        );
        assert!(
            matches!(physical, Ok(HookEvent::CtrlKeyUp { vk }) if vk == VK_LCONTROL.0 as u64),
            "real Ctrl release must still reset the hold"
        );
    }
}
