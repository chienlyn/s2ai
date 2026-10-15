// select2ai-tauri prototype
// Validate on Windows (tc):
//   1. Ctrl long-press state machine (WH_KEYBOARD_LL, ported from Electron selection-service.ts)
//   2. Selection text via clipboard fallback (Ctrl+C + read) — UIA comes later
//   3. Toolbar window shown at cursor
// Trigger validated here is 'ctrlkey' (hold Ctrl ≥350ms). 'selected' (every left-button
// release) is deliberately not wired: without UIA text extraction it false-fires on
// every click, which is expected at this stage.

use std::sync::atomic::{AtomicI64, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager, State};
use windows::Win32::Foundation::{LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP,
    VK_CONTROL, VK_C, VK_LCONTROL, VK_RCONTROL,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GetCursorPos, GetMessageW, KBDLLHOOKSTRUCT,
    SetWindowsHookExW, TranslateMessage, UnhookWindowsHookEx, HC_ACTION, HHOOK,
    WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN, WM_LBUTTONUP,
    WM_MBUTTONDOWN, WM_MOUSEWHEEL, WM_RBUTTONDOWN, WM_SYSKEYDOWN, WM_SYSKEYUP,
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
mod obsidian;
mod mcp;
mod ai;
mod session;

#[derive(Debug, Clone, serde::Serialize)]
struct LastSelection {
    text: String,
    x: i32,
    y: i32,
}

struct AppState {
    config: Mutex<ai::AppConfig>,
    last_selection: Mutex<Option<LastSelection>>,
    sessions: Mutex<Option<session::SessionStore>>,
    mcp: mcp::McpManager,
}

fn config_path() -> std::path::PathBuf {
    // %APPDATA%\Select2AI\config.json — mirrors the Electron build's location
    let base = std::env::var("APPDATA")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    base.join("Select2AI").join("config.json")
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
    CtrlKeyDown { vk: u64, injected: bool },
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
        // LLKHF_INJECTED = 0x10 — marks our own SendInput Ctrl+C so we don't
        // mistake the synthetic Ctrl for the user's hold (mirrors Electron's
        // isReaderCopyKey: injected events carry a zero scan code + 0x10 flag).
        let injected = (kb.flags.0 & 0x10) != 0;
        let vk = kb.vkCode as u64;

        let ev = match wparam.0 as u32 {
            WM_KEYDOWN | WM_SYSKEYDOWN => {
                if is_ctrl_vk(vk) {
                    Some(HookEvent::CtrlKeyDown { vk, injected })
                } else {
                    Some(HookEvent::OtherKeyDown)
                }
            }
            WM_KEYUP | WM_SYSKEYUP => {
                if is_ctrl_vk(vk) { Some(HookEvent::CtrlKeyUp { vk }) } else { None }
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
        let mk = |vk: u16, up: bool| INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: windows::Win32::UI::Input::KeyboardAndMouse::VIRTUAL_KEY(vk),
                    wScan: 0,
                    dwFlags: if up { KEYEVENTF_KEYUP } else { Default::default() },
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
        std::thread::sleep(Duration::from_millis(80));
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
            match ev {
                HookEvent::CtrlKeyDown { vk, injected } => {
                    // Skip our own SendInput Ctrl+C (injected), and auto-repeat keydowns
                    // (state>0 already means holding).
                    if injected { continue; }
                    let state = CTRL_STATE.load(Ordering::SeqCst);
                    if state == -1 { continue; }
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
                                pull_selection_with_retry(&app2, 0);
                            }
                        });
                    }
                }
                HookEvent::CtrlKeyUp { vk } => {
                    if vk != CTRL_KEYCODE.load(Ordering::SeqCst) { continue; }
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
    if let Some(text) = grab_selection_clipboard() {
        dbg_log(&format!("[pull] got selection len={}", text.len()));
        let (x, y) = get_cursor_pos();
        {
            let state = app.state::<AppState>();
            *state.last_selection.lock().unwrap() =
                Some(LastSelection { text: text.clone(), x, y });
        }
        let _ = app.emit("selection", serde_json::json!({ "text": text, "x": x, "y": y }));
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
    if let Some(w) = app.get_webview_window("toolbar") {
        let _ = w.set_position(tauri::Position::Physical(tauri::PhysicalPosition { x, y: y + 12 }));
        let _ = w.show();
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
fn get_selection(state: State<AppState>) -> Option<LastSelection> {
    state.last_selection.lock().unwrap().clone()
}

#[tauri::command]
fn get_config(state: State<AppState>) -> ai::AppConfig {
    state.config.lock().unwrap().clone()
}

#[tauri::command]
fn save_config(state: State<AppState>, config: ai::AppConfig) -> Result<(), String> {
    state.mcp.update_servers(config.mcp_servers.clone());
    *state.config.lock().unwrap() = config.clone();
    let path = config_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn show_settings(app: AppHandle) {
    if let Some(w) = app.get_webview_window("settings") {
        let _ = w.show();
        let _ = w.set_focus();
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
    let resp = req.send().await.map_err(|e| format!("request failed: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    let v: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    Ok(v.get("data")
        .and_then(|d| d.as_array())
        .map(|a| a.iter().filter_map(|m| m.get("id").and_then(|i| i.as_str()).map(String::from)).take(50).collect())
        .unwrap_or_default())
}

/// Run an action on the last selection: render prompt → stream into action window.
/// `action_id` is 'explain' | 'translate' for now (built-in prompts mirror Electron's DEFAULT_ACTION_ITEMS).
#[tauri::command]
async fn run_action(app: AppHandle, state: State<'_, AppState>, action_id: String) -> Result<(), String> {
    dbg_log(&format!("[run_action] called action_id={}", action_id));
    let sel = state
        .last_selection
        .lock()
        .unwrap()
        .clone()
        .ok_or("no selection")?;
    let cfg = state.config.lock().unwrap().clone();
    let provider = cfg
        .default_provider_id
        .as_ref()
        .and_then(|id| cfg.ai_providers.iter().find(|p| &p.id == id))
        .or_else(|| cfg.ai_providers.first())
        .cloned();
    let provider = match provider {
        Some(p) => p,
        None => {
            let _ = app.emit_to("action", "ai-event", ai::StreamEvent::Error {
                error: "AI 未配置——在 %APPDATA%\\Select2AI\\config.json 填 aiProviders".into(),
            });
            return Err("AI 未配置".into());
        }
    };

    let prompt = match action_id.as_str() {
        "explain" => ai::render_prompt(
            Some("选中内容：{{text}}\n\n请用中文简明解释选中内容。"),
            &sel.text,
            None,
        ),
        "translate" => ai::render_prompt(
            Some("Translate the following into English (keep it if already English, improve fluency).\n\n{{text}}"),
            &sel.text,
            None,
        ),
        _ => sel.text.clone(),
    };

    // show action window, then stream events into it
    if let Some(w) = app.get_webview_window("action") {
        let _ = w.show();
        let _ = w.set_focus();
        let _ = w.emit("action-init", serde_json::json!({
            "actionId": action_id,
            "selectedText": sel.text,
        }));
    }

    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        dbg_log(&format!("[run_action] provider='{}' model='{}' url='{}/chat/completions'",
                  provider.name, provider.model, provider.base_url.trim_end_matches('/')));
        let emit = |ev: ai::StreamEvent| {
            let r = app2.emit_to("action", "ai-event", ev);
            if let Err(e) = &r { dbg_log(&format!("[run_action] emit_to failed: {}", e)); }
        };
        let msgs = vec![serde_json::json!({ "role": "user", "content": prompt })];
        match ai::stream_answer(&provider, None, msgs, emit).await {
            Ok(_) => dbg_log("[run_action] stream done"),
            Err(e) => {
                dbg_log(&format!("[run_action] stream error: {}", e));
                let _ = app2.emit_to("action", "ai-event", ai::StreamEvent::Error { error: e });
            }
        }
    });
    Ok(())
}

// ---------- Chat (port of chat-service / session-store) ----------

#[tauri::command]
fn show_chat(app: AppHandle) {
    if let Some(w) = app.get_webview_window("chat") {
        let _ = w.show();
        let _ = w.set_focus();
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
fn get_session(state: State<AppState>, id: String) -> Result<Option<session::SessionWithMessages>, String> {
    let store = state.sessions.lock().unwrap();
    let store = store.as_ref().ok_or("session store unavailable")?;
    store.get(&id)
}

#[tauri::command]
fn delete_session(state: State<AppState>, id: String) -> Result<(), String> {
    let store = state.sessions.lock().unwrap();
    let store = store.as_ref().ok_or("session store unavailable")?;
    store.delete(&id)
}

#[tauri::command]
async fn chat_send(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    message: String,
) -> Result<(), String> {
    // lazily create session row, append user message, then stream reply and append it
    let cfg = state.config.lock().unwrap().clone();
    let provider = cfg
        .default_provider_id
        .as_ref()
        .and_then(|id| cfg.ai_providers.iter().find(|p| &p.id == id))
        .or_else(|| cfg.ai_providers.first())
        .cloned();
    let provider = match provider {
        Some(p) => p,
        None => {
            let _ = app.emit_to("chat", "ai-event", ai::StreamEvent::Error {
                error: "AI 未配置".into(),
            });
            return Err("AI 未配置".into());
        }
    };

    let history: Vec<session::ChatMessage> = {
        let store = state.sessions.lock().unwrap();
        let store = store.as_ref().ok_or("session store unavailable")?;
        let user_msg = session::ChatMessage { role: "user".into(), content: message.clone() };
        store.append(&session_id, "chat", &[user_msg])?;
        store.get(&session_id)?.map(|s| s.messages).unwrap_or_default()
    };

    let msgs: Vec<serde_json::Value> = history
        .iter()
        .map(|m| serde_json::json!({ "role": m.role, "content": m.content }))
        .collect();

    let app2 = app.clone();
    let sid = session_id.clone();
    dbg_log(&format!("[chat_send] provider='{}' model='{}'", provider.name, provider.model));
    tauri::async_runtime::spawn(async move {
        let emit = |ev: ai::StreamEvent| {
            let r = app2.emit_to("chat", "ai-event", ev);
            if let Err(e) = &r { dbg_log(&format!("[chat_send] emit_to failed: {}", e)); }
        };
        match ai::stream_answer(&provider, None, msgs, emit).await {
            Ok(full) => {
                dbg_log("[chat_send] stream done");
                // append assistant reply
                let state2 = app2.state::<AppState>();
                let store = state2.sessions.lock().unwrap();
                if let Some(store) = store.as_ref() {
                    let _ = store.append(
                        &sid,
                        "chat",
                        &[session::ChatMessage { role: "assistant".into(), content: full }],
                    );
                }
            }
            Err(e) => {
                dbg_log(&format!("[chat_send] stream error: {}", e));
                let _ = app2.emit_to("chat", "ai-event", ai::StreamEvent::Error { error: e });
            }
        }
    });
    Ok(())
}

// ---------- MCP ----------

#[tauri::command]
async fn list_mcp_tools(state: State<'_, AppState>, server_id: String) -> Result<Vec<mcp::McpTool>, String> {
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

/// Probe an MCP server (connect + listTools, not pooled) — mirrors McpManager.testServer.
#[tauri::command]
async fn test_mcp_server(cfg: mcp::McpServerConfig) -> Result<usize, String> {
    if cfg.transport == "stdio" {
        return Err("stdio transport not yet implemented in Tauri build".into());
    }
    let client = mcp::McpClient::new(cfg)?;
    client.initialize().await?;
    client.list_tools().await.map(|t| t.len())
}

// ---------- Obsidian output ----------

/// Save current session content to the vault. `ai_results`/`related` are passed in
/// pre-evaluated by the caller for now ({{"..."}} AI blocks and {{related}} alias
/// index are wired in render_template but the callers resolve them).
#[tauri::command]
fn save_to_obsidian(state: State<AppState>, payload: obsidian::SavePayload) -> Result<String, String> {
    let cfg = state.config.lock().unwrap().clone();
    let ob = cfg.obsidian.ok_or("obsidian not configured")?;
    let path = obsidian::save(&ob, &payload, &[], &[])?;
    Ok(path.to_string_lossy().to_string())
}

fn log_path() -> std::path::PathBuf {
    let base = std::env::var("APPDATA")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    base.join("Select2AI").join("debug.log")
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
    let sessions = session::SessionStore::open().ok();
    let config = load_config();
    let mcp = mcp::McpManager::new(config.mcp_servers.clone());
    let state = AppState {
        config: Mutex::new(config),
        last_selection: Mutex::new(None),
        sessions: Mutex::new(sessions),
        mcp,
    };
    tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            start_hook,
            show_toolbar,
            hide_toolbar,
            get_selection,
            get_config,
            run_action,
            show_chat,
            new_session,
            list_sessions,
            get_session,
            delete_session,
            chat_send,
            save_config,
            show_settings,
            test_provider,
            list_mcp_tools,
            call_mcp_tool,
            test_mcp_server,
            save_to_obsidian
        ])
        .setup(|app| {
            tauri::WebviewWindowBuilder::new(
                app,
                "toolbar",
                tauri::WebviewUrl::App("toolbar.html".into()),
            )
            .title("Select2AI Toolbar")
            .inner_size(280.0, 44.0)
            .decorations(false)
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
            .inner_size(500.0, 400.0)
            .decorations(false)
            .visible(false)
            .build()?;
            tauri::WebviewWindowBuilder::new(
                app,
                "chat",
                tauri::WebviewUrl::App("chat.html".into()),
            )
            .title("Select2AI Chat")
            .inner_size(700.0, 540.0)
            .visible(false)
            .build()?;
            tauri::WebviewWindowBuilder::new(
                app,
                "settings",
                tauri::WebviewUrl::App("settings.html".into()),
            )
            .title("Select2AI Settings")
            .inner_size(640.0, 520.0)
            .visible(false)
            .build()?;
            // Intercept close on auxiliary windows → hide instead of destroy.
            // Without this, get_webview_window returns None after first close.
            for label in &["toolbar", "action", "chat", "settings"] {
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
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
