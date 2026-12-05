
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
// Only ever installed once per process; guards against repeated start_hook calls
// orphaning the worker by overwriting the channel sender.
static HOOK_STARTED: AtomicBool = AtomicBool::new(false);

// ---------- Shared app state ----------
pub mod ai;
pub mod ai_mcp;
pub mod agent_loop;
pub mod artifact;
pub mod mcp;
pub mod config;
pub mod config_import;
pub mod context;
pub mod data_import;
pub mod session;
pub mod storage;
pub mod native_shared;
pub mod request_manager;
pub mod native_process;
pub mod native_dialog;
pub mod modules;
pub mod locale;
mod shortcuts;
mod action_start;
pub use action_start::{start_text_action, ActionStartReceipt};
mod host_extension;
pub use host_extension::{HostExtension, AssemblyOptions, BackendRequest, BackendResult};

#[derive(Debug, Clone, serde::Serialize)]
struct LastSelection {
    text: String,
    x: i32,
    y: i32,
    context: Option<context::Snapshot>,
    source_metadata: native_shared::SourceMetadata,
}

pub struct AppState {
    pub config: Mutex<ai::AppConfig>,
    pub shortcut_error: Mutex<Option<String>>,
    shortcuts: Mutex<shortcuts::Runtime>,
    shortcut_recording: AtomicBool,
    action_ready: AtomicBool,
    text_launch: Mutex<Option<action_start::Pending>>,
    last_selection: Mutex<Option<LastSelection>>,
    pub sessions: Arc<Mutex<Option<session::SessionStore>>>,
    pub pi: request_manager::RequestManager,
    pub mcp: mcp::McpManager,
    pub modules: Arc<modules::ModuleManager>,
    pub extension: Option<Arc<dyn HostExtension>>,
    pub product_name: &'static str,
    context: context::ContextBridge,
}

pub fn config_path() -> std::path::PathBuf {
    storage::current().data_directory.join("config.json")
}

fn load_config() -> ai::AppConfig {
    config::load_for_ui(&config_path()).ok()
        .and_then(|value| serde_json::from_value(value).ok()).unwrap_or_default()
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

/// One-shot selection grab for extension shortcuts: the same simulated Ctrl+C
/// and 3×100 ms retry as the toolbar flow, without the toolbar/context side
/// path. Bumping REQUEST_ID supersedes any pending toolbar hold.
pub fn grab_selection_once(app: &AppHandle) -> Option<String> {
    if selection_active(app) || shortcut_recording(app) {
        return None;
    }
    let req = REQUEST_ID.fetch_add(1, Ordering::SeqCst) + 1;
    for attempt in 0..4u32 {
        if let Some(text) = grab_selection_clipboard() {
            return Some(text);
        }
        if attempt == 3 {
            break;
        }
        thread::sleep(Duration::from_millis(100));
        if req != REQUEST_ID.load(Ordering::SeqCst)
            || selection_active(app)
            || shortcut_recording(app)
        {
            return None;
        }
    }
    None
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
        KB_HOOK = match SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), None, 0) {
            Ok(h) => h,
            Err(error) => {
                dbg_log(&format!("[hook] SetWindowsHookExW keyboard failed: {error}"));
                return;
            }
        };
        MOUSE_HOOK = match SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), None, 0) {
            Ok(h) => h,
            Err(error) => {
                dbg_log(&format!("[hook] SetWindowsHookExW mouse failed: {error}"));
                let _ = UnhookWindowsHookEx(KB_HOOK);
                KB_HOOK = HHOOK(std::ptr::null_mut());
                return;
            }
        };
        dbg_log("[hook] installed");
        let mut msg = windows::Win32::UI::WindowsAndMessaging::MSG::default();
        // GetMessageW returns -1 on error (recoverable, keep pumping) and 0 on
        // WM_QUIT (thread exit). Only bail out on 0 so a transient error does not
        // silently kill the hook loop.
        loop {
            match GetMessageW(&mut msg, None, 0, 0).0 {
                0 => break,
                _ => {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
        }
        dbg_log("[hook] thread exit");
        let _ = UnhookWindowsHookEx(KB_HOOK);
        let _ = UnhookWindowsHookEx(MOUSE_HOOK);
    });
}

/// State machine + grab + emit. Mirrors handleKeyDownCtrlkey / handleKeyUpCtrlkey /
/// handleMouseInterfereCtrlkey / pullSelectionWithRetry from the Electron version.
fn spawn_worker(app: AppHandle, rx: mpsc::Receiver<HookEvent>) {
    thread::spawn(move || {
        while let Ok(ev) = rx.recv() {
            if shortcut_recording(&app) {
                suppress_selection();
                match ev {
                    HookEvent::CtrlKeyDown { vk } => CTRL_KEYCODE.store(vk, Ordering::SeqCst),
                    HookEvent::CtrlKeyUp { .. } => {
                        CTRL_STATE.store(0, Ordering::SeqCst);
                        CTRL_KEYCODE.store(0, Ordering::SeqCst);
                    }
                    _ => {}
                }
                continue;
            }
            if selection_active(&app) {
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
    if selection_active(app) || shortcut_recording(app) { return; }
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
        if req != REQUEST_ID.load(Ordering::SeqCst) || selection_active(app) || shortcut_recording(app) {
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
                source_metadata: native_shared::SourceMetadata {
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
    // Idempotent: a second call must not overwrite TX and orphan the worker's
    // receiver, or re-install the low-level hooks.
    if HOOK_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let (tx, rx) = mpsc::channel::<HookEvent>();
    unsafe { TX = Some(tx) };
    spawn_hook_thread();
    spawn_worker(app, rx);
}

#[tauri::command]
fn show_toolbar(app: AppHandle, x: i32, y: i32) {
    if selection_active(&app) || shortcut_recording(&app) { return; }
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
pub(crate) fn dispatch_shortcut(app: &AppHandle, command: &str) {
    match command {
        "chat" | "action" => toggle_window(app, command),
        "toggle-context" | "toggle-execution" => { if let Some(window) = app.get_webview_window("action") { let _ = window.emit("shortcut-command", command); } }
        "toggle-artifacts" | "toggle-sidebar" | "new-session" | "open-settings" => { if let Some(window) = app.get_webview_window("chat") { let _ = window.emit("shortcut-command", command); } }
        command if command.starts_with("run-action:") => { if let Some(window) = app.get_webview_window("toolbar") { let _ = window.emit("shortcut-command", command); } }
        // Config-shortcut commands owned by an assembled edition; free editions have no extension and stay no-ops.
        _ => { if let Some(extension) = app.state::<AppState>().extension.clone() { extension.dispatch_shortcut(app, command); } }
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
fn get_config() -> Result<serde_json::Value, String> {
    config::load_for_ui(&config_path())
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
async fn choose_config_folder(state: State<'_, AppState>) -> Result<Option<String>, String> {
    let locale = locale::snapshot(&state.config.lock().unwrap().ui_locale);
    let title = locale::native_text(&locale.effective, "choose-config-folder").to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        native_dialog::choose_folder(&title)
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
        let state = app.state::<AppState>();
        let mut runtime = state.shortcuts.lock().map_err(|_| "快捷键状态不可用".to_string())?;
        let outcome = config_import::import(std::path::Path::new(&folder), &data)?;
        runtime.require_restart();
        // Import replaces the complete document. Activate it as a unit on restart,
        // rather than leaving native shortcuts and extension resources half updated.
        *state.shortcut_error.lock().unwrap() = Some("配置已导入，重启后生效".into());
        Ok::<_, String>(outcome)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(outcome)
}

#[tauri::command]
async fn inspect_data_import(folder: String) -> Result<data_import::DataImportSummary, String> {
    let root = storage::current().data_directory.clone();
    tauri::async_runtime::spawn_blocking(move || data_import::inspect_data_import(std::path::Path::new(&folder), &root)).await.map_err(|e| e.to_string())?
}
#[tauri::command]
async fn stage_data_import(folder: String) -> Result<data_import::DataImportReceipt, String> {
    let root = storage::current().data_directory.clone();
    tauri::async_runtime::spawn_blocking(move || data_import::stage_data_import(std::path::Path::new(&folder), &root)).await.map_err(|e| e.to_string())?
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
fn get_shortcut_error(state: State<AppState>) -> Option<String> {
    state.shortcut_error.lock().unwrap().clone()
}

#[tauri::command]
fn set_shortcut_recording(app: AppHandle, state: State<AppState>, recording: bool) {
    state.shortcut_recording.store(recording, Ordering::SeqCst);
    if recording { suppress_selection(); }
    // Invalidate queued selection retries even when focus moved during recording.
    if recording && shortcut_recording(&app) {
        if let Some(window) = app.get_webview_window("toolbar") { let _ = window.hide(); }
    }
}

/// A stale page flag cannot suppress shortcuts once the chat window loses focus.
pub fn shortcut_recording(app: &AppHandle) -> bool {
    app.state::<AppState>().shortcut_recording.load(Ordering::SeqCst)
        && app.get_webview_window("chat").is_some_and(|window| window.is_focused().unwrap_or(false))
}

#[tauri::command]
fn save_config(
    app: AppHandle,
    state: State<AppState>,
    config: serde_json::Value,
) -> Result<(), String> {
    let mut runtime = state.shortcuts.lock().map_err(|_| "快捷键状态不可用".to_string())?;
    runtime.ensure_live()?;
    let snapshot = state.modules.get_snapshot()?;
    let editable: Vec<&str> = snapshot.modules.iter().filter(|m| m.active).map(|m| m.id.as_str()).collect();
    let path = config_path();
    let previous = state.config.lock().unwrap().clone();
    let prepared = config::prepare_with_validation(&path, &config, &editable, |candidate| {
        shortcuts::Bindings::from_config(candidate, editable.contains(&"ocr"))?;
        shortcuts::validate_owner_transition(&previous, candidate, editable.contains(&"ocr"))?;
        if editable.contains(&"obsidian") || editable.contains(&"ocr") {
            if let Some(extension) = &state.extension { extension.validate_config(candidate)?; }
        }
        Ok(())
    });
    let (saved, document) = prepared.map_err(|error| {
        *state.shortcut_error.lock().unwrap() = Some(error.clone());
        error
    })?;
    let target = shortcuts::Bindings::from_config(&saved, editable.contains(&"ocr"))?;
    runtime.commit(&mut shortcuts::NativeRegistrar(&app), target, || {
        if let Some(extension) = &state.extension { extension.update_config_shortcuts(&app, &saved)?; }
        if let Err(error) = config::persist(&path, &document) {
            if let Some(extension) = &state.extension {
                if extension.update_config_shortcuts(&app, &previous).is_err() {
                    return Err(format!("{error}；旧截图快捷键恢复失败，请重启"));
                }
            }
            return Err(error);
        }
        Ok(())
    }).map_err(|error| {
        *state.shortcut_error.lock().unwrap() = Some(error.clone());
        error
    })?;
    *state.shortcut_error.lock().unwrap() = None;
    *state.config.lock().unwrap() = saved;
    // Extension reconciliation uses its own shortcut owner. Never unregister_all.
    reconcile_modules(&app)?;
    if refresh_native_locale(&app).is_err() { dbg_log("Native UI language refresh failed"); }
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

#[tauri::command]
fn get_ui_locale(state: State<AppState>) -> locale::LocaleSnapshot {
    locale::snapshot(&state.config.lock().unwrap().ui_locale)
}

fn localized_tray_menu(app: &AppHandle) -> Result<Menu<tauri::Wry>, String> {
    let state = app.state::<AppState>();
    let snapshot = locale::snapshot(&state.config.lock().unwrap().ui_locale);
    let open = MenuItem::with_id(app, "open-chat", locale::native_text(&snapshot.effective, "open-chat"), true, None::<&str>).map_err(|e|e.to_string())?;
    let settings = MenuItem::with_id(app, "open-settings", locale::native_text(&snapshot.effective, "open-settings"), true, None::<&str>).map_err(|e|e.to_string())?;
    let exit = MenuItem::with_id(app, "exit", locale::native_text(&snapshot.effective, "exit"), true, None::<&str>).map_err(|e|e.to_string())?;
    Menu::with_items(app, &[&open, &settings, &exit]).map_err(|e|e.to_string())
}

fn refresh_native_locale(app: &AppHandle) -> Result<(), String> {
    if let Some(tray) = app.tray_by_id("select2ai") {
        tray.set_menu(Some(localized_tray_menu(app)?)).map_err(|e|e.to_string())?;
    }
    let state = app.state::<AppState>();
    let snapshot = locale::snapshot(&state.config.lock().unwrap().ui_locale);
    for (label, key) in [("chat", "chat"), ("toolbar", "toolbar"), ("action", "action")] {
        if let Some(window) = app.get_webview_window(label) {
            window.set_title(&format!("{} · {}", state.product_name, locale::native_text(&snapshot.effective,key))).map_err(|e|e.to_string())?;
        }
    }
    Ok(())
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
    let client = ai::client_for_endpoint(&url)?;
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
    ai_target: Option<native_shared::AiTarget>,
) -> Result<Option<native_shared::WriteReceipt>, String> {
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
    require_action(&state.modules, item)?;
    if item.obsidian_capture.is_some() {
        let extension = state.extension.clone().ok_or("此构建不包含 Obsidian 实现")?;
        let source = selection.as_ref().filter(|s| s.text == text).map(|s| s.source_metadata.clone()).unwrap_or_default();
        return extension.capture(app.clone(), cfg.clone(), action_id, request_id.ok_or("摘录需要 requestId")?, text, source, allow_ai.unwrap_or(false), ai_target).await.map(Some);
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
        if let Some(extension) = &state.extension {
            let prepared = extension.prepare_context(Some(item), None, &text, context_text, &[])?;
            if !prepared.is_empty() { prompt.push_str(&format!("\n\n上下文包：\n{prepared}")); }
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
        "actionContext": action_start::context_for(item, &text, None),
        "mcpSummary": item.mcp_server_ids.iter().map(|id| cfg.mcp_servers.iter().find(|s| &s.id == id).map(|s| s.name.clone()).unwrap_or_else(|| id.clone())).collect::<Vec<_>>().join("、"),
        "message": message,
    })).map_err(|e| e.to_string())?;
    state.action_ready.store(true, Ordering::Relaxed);
    Ok(None)
}

#[tauri::command]
async fn accept_text_action(app: AppHandle, launch_id: String, accepted: bool) -> Result<ActionStartReceipt, String> {
    action_start::accept(app, launch_id, accepted).await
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
async fn search_sessions(query: String, source: String) -> Result<session::SessionSearchResults, String> {
    tauri::async_runtime::spawn_blocking(move || session::search_sessions(&query, &source))
        .await.map_err(|_| "history search unavailable".to_string())?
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
fn set_session_mcp_authorization(
    state: State<AppState>,
    id: String,
    enabled: bool,
) -> Result<session::SessionWithMessages, String> {
    static NEXT_AUTHORIZATION: AtomicU64 = AtomicU64::new(0);
    let request_id = format!("mcp-authorization-{}", NEXT_AUTHORIZATION.fetch_add(1, Ordering::Relaxed));
    let _request = state.pi.reserve(&id, &request_id)?;
    let cfg = state.config.lock().unwrap().clone();
    let store = state.sessions.lock().unwrap();
    let store = store.as_ref().ok_or("session store unavailable")?;
    let saved = store.get(&id)?.ok_or("会话尚未持久化或已删除")?;
    let fallback = if saved.row.source == "chat" && saved.profile_snapshot.is_none() {
        Some(selected_profile(&cfg, saved.row.profile_id.as_deref())?)
    } else { None };
    if let Some(context) = &saved.action_context {
        if context.action_id.as_ref().is_some_and(|id| cfg.action_items.iter().any(|a| &a.id == id && a.obsidian_capture.is_some())) {
            return Err("Obsidian 摘录不能授权 MCP 工具".into());
        }
    }
    let ids = if saved.row.source == "action" {
        saved.action_context.as_ref().map(|a| a.mcp_server_ids.as_slice())
    } else {
        saved.profile_snapshot.as_ref().or(fallback.as_ref()).map(|p| p.mcp_server_ids.as_slice())
    }.unwrap_or(&[]);
    // Revocation remains possible if a linked server was disabled or deleted.
    if enabled && !cfg.mcp_servers.iter().any(|server| server.enabled && ids.contains(&server.id)) {
        return Err("此会话未关联可用的 MCP 服务器".into());
    }
    store.set_mcp_authorization(&id, enabled, fallback.as_ref())
}

#[tauri::command]
fn set_session_mcp_servers(
    state: State<AppState>,
    id: String,
    server_ids: Vec<String>,
    profile_id: Option<String>,
    create: Option<bool>,
) -> Result<session::SessionWithMessages, String> {
    static NEXT_SELECTION: AtomicU64 = AtomicU64::new(0);
    let request_id = format!("mcp-selection-{}", NEXT_SELECTION.fetch_add(1, Ordering::Relaxed));
    let _request = state.pi.reserve(&id, &request_id)?;
    let cfg = state.config.lock().unwrap().clone();
    let store = state.sessions.lock().unwrap();
    let store = store.as_ref().ok_or("session store unavailable")?;
    let saved = store.get(&id)?;
    if saved.is_none() && create != Some(true) { return Err("会话已删除，请新建会话".into()); }
    let fallback = if saved.as_ref().is_none_or(|s| s.row.source == "chat" && s.profile_snapshot.is_none()) {
        Some(selected_profile(&cfg, saved.as_ref().and_then(|s| s.row.profile_id.as_deref()).or(profile_id.as_deref()))?)
    } else { None };
    let context = saved.as_ref().and_then(|s| s.action_context.as_ref());
    if context.is_some_and(|ctx| ctx.action_id.as_ref().is_some_and(|id| cfg.action_items.iter().any(|a| &a.id == id && a.obsidian_capture.is_some()))) {
        return Err("Obsidian 摘录不能授权 MCP 工具".into());
    }
    let profile = saved.as_ref().and_then(|s| s.profile_snapshot.as_ref()).or(fallback.as_ref());
    let old_ids = context.filter(|ctx| ctx.agent_loop || ctx.profile.as_ref().is_some_and(|p| p.agent_loop))
        .map(|ctx| ctx.mcp_server_ids.as_slice())
        .or_else(|| profile.filter(|p| p.agent_loop).map(|p| p.mcp_server_ids.as_slice())).unwrap_or(&[]);
    // Existing unavailable permissions may be removed or retained, never newly
    // granted. Selection cannot enable a globally disabled/deleted connection.
    if server_ids.iter().any(|id| !old_ids.contains(id) && !cfg.mcp_servers.iter().any(|s| s.id == *id && s.enabled)) {
        return Err("MCP 服务器已停用或删除，请先在设置中启用".into());
    }
    store.set_mcp_servers(&id, &server_ids, fallback.as_ref())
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
    artifact::text_preview(&record)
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
fn delete_session(app: AppHandle, state: State<AppState>, id: String) -> Result<(), String> {
    // Kill any live Pi process for this session before its rows disappear.
    state.pi.kill_session(&id);
    if let Some(extension) = &state.extension { extension.forget_session(&app, &id); }
    let store = state.sessions.lock().unwrap();
    let store = store.as_ref().ok_or("session store unavailable")?;
    store.delete(&id)
}

fn selected_profile(cfg: &ai::AppConfig, id: Option<&str>) -> Result<ai::PromptProfile, String> {
    if id == Some("") { return Ok(ai::PromptProfile::default()); }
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
    if let Some(item) = cfg.action_items.iter().find(|a| a.id == action_id) { require_action(&state.modules, item)?; }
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
    let prepared = build_message_action(&cfg, profile, session_id, action_id, selected_text)?;
    validate_answer_policy(&state.modules, state.extension.is_some(), Some(&prepared.action_context), None, false)?;
    Ok(prepared)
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
        provider_target: None,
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
        agent_loop: item.agent_loop || profile.agent_loop,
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
    fn explicit_plain_chat_does_not_inherit_unavailable_default_profile() {
        let cfg: ai::AppConfig = serde_json::from_value(serde_json::json!({"defaultProfileId":"private","promptProfiles":[{"id":"private","cli":{"launcher":"missing.exe"}}]})).unwrap();
        assert!(selected_profile(&cfg, None).unwrap().cli.is_some());
        let plain = selected_profile(&cfg, Some("")).unwrap();
        assert!(plain.id.is_empty());
        assert!(plain.cli.is_none());
    }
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
        // Explicit backend precedence is independent of the core defaults.
        let search = cfg.action_items.iter_mut().find(|a| a.id == "search").unwrap();
        search.search_engine = None;
        search.mcp_answer = Some(serde_json::from_value(serde_json::json!({"serverId":"fixture","toolName":"search","arguments":{}})).unwrap());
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
    // Reserve before reading snapshots so consent cannot change under this send.
    let pi_request = Some(Arc::new(state.pi.reserve(&session_id, &request_id)?));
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
    if let Some(target) = action_context.as_ref().and_then(|a| a.provider_target.as_ref()) {
        provider = Some(action_start::bound_provider(&cfg, target)?);
    }
    if action_context.as_ref().is_some_and(|ctx| ctx.action_snapshot.as_ref().is_some_and(|a| a.obsidian_capture.is_some()) || ctx.action_id.as_ref().is_some_and(|id| cfg.action_items.iter().any(|a| &a.id == id && a.obsidian_capture.is_some()))) {
        return Err("Obsidian 摘录不能作为 AI 会话执行".into());
    }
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
    validate_answer_policy(&state.modules, state.extension.is_some(), action_context.as_ref(), profile.as_ref(), native_session.is_some())?;
    let mcp_ids: Vec<String> = action_context.as_ref().map(|a| a.mcp_server_ids.clone()).or_else(|| profile.as_ref().map(|p| p.mcp_server_ids.clone())).unwrap_or_default();
    if let Some(model) = profile
        .as_ref()
        .and_then(|p| p.model_override.as_ref())
        .filter(|m| !m.is_empty())
    {
        if let Some(provider) = provider.as_mut() {
            provider.model = model.clone();
        }
    }
    let mut message = match profile
        .as_ref()
        .filter(|_| !is_action)
        .and_then(|p| p.user_prompt_template.as_deref())
        .filter(|t| !t.is_empty())
    {
        Some(template) if template.contains("{{text}}") => template.replace("{{text}}", &message),
        Some(template) => format!("{template}\n\n{message}"),
        None => message,
    };
    if let Some(extension) = &state.extension {
        let action = action_context.as_ref().and_then(|ctx| ctx.action_snapshot.as_ref());
        let selected = action_context.as_ref().map(|ctx| ctx.selected_text.as_str()).unwrap_or("");
        let prior_history = stored.as_ref().map(|session| session.messages.as_slice()).unwrap_or(&[]);
        let prepared = extension.prepare_context(action, profile.as_ref(), selected, None, prior_history)?;
        if !prepared.is_empty() { message.push_str(&format!("\n\n上下文包：\n{prepared}")); }
    }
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

    let msgs: Vec<serde_json::Value> = history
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
        let frozen_config = cfg.clone();
        let mut completed_native: Option<native_shared::NativeSession> = None;
        let system = profile
            .as_ref()
            .map(|p| p.system_prompt.as_str())
            .filter(|s| !s.is_empty());
        let result = async {
            let extension = app2.state::<AppState>().extension.clone();
            if let Some(extension) = extension {
                let handle = app2.clone();
                let request_id2 = request_id.clone();
                let input = BackendRequest {
                    app: app2.clone(), config: frozen_config.clone(),
                    session_id: sid.clone(), history: history.clone(), profile: profile.clone(),
                    action: action_context.clone(), provider: provider.clone(), native_session: native_session.clone(),
                    request: pi_request.as_ref().unwrap().clone(),
                    emit: Arc::new(move |event| { if !matches!(event, ai::StreamEvent::Done) { emit_ai(&handle, &request_id2, event); } }),
                };
                if let Some(answer) = extension.answer(input) {
                    let result = answer.await?;
                    completed_native = result.native_session;
                    return Ok(result.text);
                }
            }
            if pi_config.is_some() || opencode_config.is_some() || cli_config.is_some() {
                return Err("此构建未提供请求的执行后端；未回退到 API".into());
            }
            let agent_loop_requested = action_context.as_ref().is_some_and(|action| action.agent_loop) || profile.as_ref().is_some_and(|profile| profile.agent_loop);
            if direct.is_some() || (!mcp_ids.is_empty() && agent_loop_requested) || action_context.as_ref().is_some_and(|a| a.retrieval.is_some()) {
                let mcp = mcp::McpManager::new(frozen_config.mcp_servers.clone());
                let mut execution = agent_loop::Execution::default();
                let operation = async {
                    if let Some(target) = &direct {
                        return ai_mcp::direct_answer(target, &history, &mcp, emit).await;
                    }
                    let mut tools = mcp.merged_tools(&mcp_ids).await?;
                    let mut messages = msgs;
                    if let Some(action) = &action_context {
                        ai_mcp::retrieve(action, &tools, &mcp, &mut messages, &mut execution, emit).await?;
                    }
                    if !agent_loop_requested { tools.clear(); }
                    ai_mcp::stream_answer(provider.as_ref().ok_or("AI 未配置")?, system, messages, tools, &mcp, &mut execution, emit).await
                };
                return tokio::select! {
                    value = tokio::time::timeout(std::time::Duration::from_secs(120), operation) => value.map_err(|_| "MCP 回答超时")?,
                    _ = pi_request.as_ref().unwrap().cancelled() => Err("已停止；未完成的回答未写入历史".into()),
                };
            }
            let api_answer = ai::stream_answer(provider.as_ref().ok_or("AI 未配置")?, system, msgs, emit);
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
                    || !mcp_ids.is_empty()
                    || action_context.as_ref().is_some_and(|a|a.retrieval.is_some())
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
async fn list_mcp_tools(state: State<'_, AppState>, server_id: String) -> Result<Vec<mcp::McpTool>, String> {
    state.mcp.get_tools(&server_id).await
}

#[tauri::command]
async fn call_mcp_tool(state: State<'_, AppState>, server_id: String, name: String, args: serde_json::Value) -> Result<serde_json::Value, String> {
    state.mcp.call_tool(&server_id, &name, args).await
}

#[tauri::command]
async fn test_mcp_server(cfg: mcp::McpServerConfig) -> Result<usize, String> {
    let client = mcp::McpClient::new(cfg)?;
    client.initialize().await?;
    client.list_tools().await.map(|t| t.len())
}
// ---------- Bots (Hermes persistent-role module — thin commands over HermesManager) ----------
//
// Command names and camelCase arg keys match frontend/settings.html + chat.html
// invokes exactly. HermesManager is managed as its own Tauri state; it shares
// AppState.sessions (the same Arc<Mutex<Option<SessionStore>>>) — no second DB
// handle. `mgr.clone()` happens before every `.await` so the State borrow never
// crosses an await point; no MutexGuard is held across `.await` anywhere here.


/// Probe an MCP server (connect + listTools, not pooled) — mirrors McpManager.testServer.

// ---------- Obsidian output ----------

/// Save current session content to the vault. `ai_results`/`related` are passed in
/// pre-evaluated by the caller for now ({{"..."}} AI blocks and {{related}} alias
/// index are wired in render_template but the callers resolve them).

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

pub fn suppress_selection() {
    REQUEST_ID.fetch_add(1, Ordering::SeqCst);
    CTRL_STATE.store(-1, Ordering::SeqCst);
}

fn startup_error(product_name: &str, error: &str) {
    let wide: Vec<u16> = error.encode_utf16().chain(Some(0)).collect();
    let title: Vec<u16> = format!("{product_name} 启动失败").encode_utf16().chain(Some(0)).collect();
    unsafe { windows::Win32::UI::WindowsAndMessaging::MessageBoxW(None, windows::core::PCWSTR(wide.as_ptr()), windows::core::PCWSTR(title.as_ptr()), windows::Win32::UI::WindowsAndMessaging::MB_OK | windows::Win32::UI::WindowsAndMessaging::MB_ICONERROR); }
}
fn selection_active(app: &AppHandle) -> bool {
    app.state::<AppState>().extension.as_ref().is_some_and(|extension| extension.selection_active())
}
fn require_action(policy: &modules::ModuleManager, item: &ai::ActionItem) -> Result<(),String> {
    if item.obsidian_capture.is_some() { policy.require("obsidian")?; }
    if item.pi.is_some() || item.opencode.is_some() || item.cli.is_some() { policy.require("local-agents")?; }
    Ok(())
}

/// Inspect preserved snapshots before executing work or appending user history.
fn validate_answer_policy(policy: &modules::ModuleManager, has_extension: bool, action: Option<&ai::ActionContext>, profile: Option<&ai::PromptProfile>, has_native_session: bool) -> Result<(), String> {
    let native = action.map(|a| a.pi.is_some() || a.opencode.is_some() || a.cli.is_some())
        .unwrap_or_else(|| profile.is_some_and(|p| p.pi.is_some() || p.opencode.is_some() || p.cli.is_some()));
    let snapshot = action.and_then(|a| a.action_snapshot.as_ref());
    if snapshot.is_some_and(|a| a.obsidian_capture.is_some()) {
        return Err("Obsidian 摘录不能作为 AI 会话执行".into());
    }
    let snapshot_native = snapshot.is_some_and(|a| a.pi.is_some() || a.opencode.is_some() || a.cli.is_some());
    if native || snapshot_native || has_native_session {
        policy.require("local-agents")?;
        if !has_extension { return Err("此构建未提供请求的执行后端；未回退到 API".into()); }
        if !native { return Err("历史本地后端配置不完整；未回退到 API".into()); }
    }
    Ok(())
}
pub fn reconcile_modules(app: &AppHandle) -> Result<modules::ModuleSnapshot,String> {
    let state = app.state::<AppState>();
    let snapshot = state.modules.get_snapshot()?;
    let cfg = state.config.lock().unwrap().clone();
    state.mcp.update_servers(cfg.mcp_servers.clone());
    if let Some(extension) = &state.extension { extension.reconcile(app, &snapshot)?; }
    app.emit("modules-changed", &snapshot).map_err(|error|error.to_string())?;
    app.emit("config-changed", ()).map_err(|error|error.to_string())?;
    Ok(snapshot)
}
#[tauri::command]
fn get_modules(app: AppHandle) -> Result<modules::ModuleSnapshot,String> { app.state::<AppState>().modules.get_snapshot() }
fn is_core_command(command: &str) -> bool {
    if matches!(command, "search_sessions" | "get_ui_locale" | "accept_text_action" | "set_session_mcp_authorization" | "set_session_mcp_servers" | "set_shortcut_recording" | "inspect_data_import" | "stage_data_import" | "list_mcp_tools" | "call_mcp_tool" | "test_mcp_server") { return true; }
    matches!(command, "start_hook" | "show_toolbar" | "hide_toolbar" | "resize_toolbar" | "hide_action" | "set_action_pinned" | "show_action" | "toggle_action" | "get_selection" | "get_context_status" | "get_config" | "get_storage_info" | "config_migration_hint" | "choose_config_folder" | "inspect_config_import" | "import_config" | "open_data_directory" | "get_shortcut_error" | "run_action" | "prepare_message_action" | "run_message_action" | "get_message_tasks" | "show_chat" | "new_session" | "list_sessions" | "get_session" | "list_artifacts" | "read_artifact" | "read_artifact_image" | "open_artifact" | "delete_session" | "chat_send" | "stop_pi" | "write_clipboard" | "open_search" | "save_config" | "show_settings" | "test_provider" | "get_modules")
}
pub fn run(mut context: tauri::Context<tauri::Wry>, options: AssemblyOptions) {
    let product_name = options.product_name.unwrap_or("s2ai");
    if let Err(error) = storage::initialize(&context.config().identifier) {
        startup_error(product_name, &error);
        return;
    }
    let root = &storage::current().data_directory;
    let data_guard = match data_import::acquire_data_root_lock(root) {
        Ok(guard) => guard, Err(error) => { startup_error(product_name, &error); return; }
    };
    if let Err(error) = data_import::apply_staged_import_locked(root, &data_guard) { startup_error(product_name, &error); return; }
    let provider = if let Some(extension) = &options.extension {
        if let Err(error) = extension.before_open(root) { startup_error(product_name, &error); return; }
        match extension.capability_provider(root) {
            Ok(provider) => provider,
            Err(error) => { startup_error(product_name, &error); return; }
        }
    } else { None };
    let modules = Arc::new(modules::ModuleManager::new(provider));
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
        shortcuts: Mutex::new(shortcuts::Runtime::default()),
        shortcut_recording: AtomicBool::new(false),
        action_ready: AtomicBool::new(false),
        text_launch: Mutex::new(None),
        last_selection: Mutex::new(None),
        sessions: Arc::new(Mutex::new(sessions)),
        pi: request_manager::RequestManager::default(),
        mcp,
        modules,
        extension: options.extension,
        product_name,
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
        .manage(data_guard)
        .invoke_handler(|invoke| {
            let command = invoke.message.command().to_string();
            if is_core_command(&command) {
                let handler: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync> = Box::new(tauri::generate_handler![
            start_hook,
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
            get_ui_locale,
            get_storage_info,
            config_migration_hint,
            choose_config_folder,
            inspect_config_import,
            import_config,
            inspect_data_import,
            stage_data_import,
            open_data_directory,
            get_shortcut_error,
            set_shortcut_recording,
            run_action,
            accept_text_action,
            prepare_message_action,
            run_message_action,
            get_message_tasks,
            show_chat,
            new_session,
            list_sessions,
            search_sessions,
            get_session,
            set_session_mcp_authorization,
            set_session_mcp_servers,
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
            get_modules,
            list_mcp_tools,
            call_mcp_tool,
            test_mcp_server,
                ]);
                return handler(invoke);
            }
            let extension = invoke.message.webview().app_handle().state::<AppState>().extension.clone();
            if let Some(extension) = extension { return extension.invoke(invoke); }
            false
        })
        .setup(move |app| {
            tauri::WebviewWindowBuilder::from_config(app, &main_window)?
                .data_directory(storage::current().webview_directory.clone())
                .build()?;
            let state = app.state::<AppState>();
            let config = state.config.lock().unwrap().clone();
            let screenshot_active = state.modules.get_snapshot()?.modules.iter().any(|module| module.id == "ocr" && module.active);
            let registration = shortcuts::Bindings::from_config(&config, screenshot_active)
                .and_then(|target| state.shortcuts.lock().unwrap().commit(
                    &mut shortcuts::NativeRegistrar(app.handle()), target, || Ok(()),
                ));
            if let Err(error) = registration {
                dbg_log(&error);
                *state.shortcut_error.lock().unwrap() = Some(error);
            }

            if let Some(extension) = app.state::<AppState>().extension.clone() { extension.setup(app.handle())?; }
            tauri::WebviewWindowBuilder::new(
                app,
                "toolbar",
                tauri::WebviewUrl::App("toolbar.html".into()),
            )
            .title(format!("{product_name} Toolbar"))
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
            .title(product_name)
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
            .title(format!("{product_name} Chat"))
            .data_directory(storage::current().webview_directory.clone())
            .inner_size(700.0, 540.0)
            .decorations(true)
            .visible(true)
            .build()?;
            reconcile_modules(app.handle())?;
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut revision = 0;
                loop {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    if let Ok(snapshot) = handle.state::<AppState>().modules.get_snapshot() {
                        if snapshot.revision != revision {
                            revision = snapshot.revision;
                            let _ = reconcile_modules(&handle);
                        }
                    }
                }
            });
            let menu = localized_tray_menu(app.handle())?;
            TrayIconBuilder::with_id("select2ai")
                .icon(
                    app.default_window_icon()
                        .cloned()
                        .ok_or("tray icon unavailable")?,
                )
                .tooltip(product_name)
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
            refresh_native_locale(app.handle())?;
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
    fn preserved_advanced_routes_are_rejected_before_history_writes() {
        let policy = modules::ModuleManager::new(None);
        let root = std::env::temp_dir().join(format!("base-policy-{}-{}", std::process::id(), now_ms()));
        let store = session::SessionStore::open_at(&root.join("sessions.db")).unwrap();
        for (index, field) in ["pi", "opencode", "cli"].into_iter().enumerate() {
            let mut value = serde_json::json!({"id":"legacy","systemPrompt":"","actionIds":[]});
            value[field] = serde_json::json!({"launcher":"fixture","profileDirectory":"fixture","model":"fixture"});
            let profile: ai::PromptProfile = serde_json::from_value(value).unwrap();
            let id = format!("rejected-{index}");
            let result = validate_answer_policy(&policy, false, None, Some(&profile), false);
            assert!(result.is_err(), "{field} must fail closed");
            if result.is_ok() {
                store.append(&id, "chat", &[session::ChatMessage { role: "user".into(), content: "must not persist".into() }]).unwrap();
            }
            assert!(store.get(&id).unwrap().is_none());
        }
        let item: ai::ActionItem = serde_json::from_value(serde_json::json!({"id":"capture","name":"capture","enabled":true,"obsidianCapture":{}})).unwrap();
        assert!(require_action(&policy, &item).is_err());
        assert!(validate_answer_policy(&policy, false, None, None, true).is_err());
        let free: ai::ActionContext = serde_json::from_value(serde_json::json!({"selectedText":"x","mcpServerIds":[],"retrieval":null,"mcpAnswer":{"serverId":"free","toolName":"answer","arguments":{}}})).unwrap();
        validate_answer_policy(&policy, false, Some(&free), None, false).unwrap();
        struct ExtensionPolicy;
        impl modules::CapabilityProvider for ExtensionPolicy {
            fn get_snapshot(&self) -> Result<modules::ModuleSnapshot, String> {
                let mut snapshot = modules::ModuleManager::new(None).get_snapshot()?;
                let mut status = modules::free_mcp_status();
                status.id = "local-agents".into();
                snapshot.modules.push(status);
                Ok(snapshot)
            }
        }
        let configured = modules::ModuleManager::new(Some(Arc::new(ExtensionPolicy)));
        let profile: ai::PromptProfile = serde_json::from_value(serde_json::json!({"id":"legacy","pi":{}})).unwrap();
        assert!(validate_answer_policy(&configured, false, None, Some(&profile), false).is_err());
        validate_answer_policy(&configured, true, None, Some(&profile), false).unwrap();
        assert!(is_core_command("list_mcp_tools"));
        assert!(is_core_command("call_mcp_tool"));
        assert!(!is_core_command("set_module_enabled"));
        assert!(!is_core_command("import_module_license"));
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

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
