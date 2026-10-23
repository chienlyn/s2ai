//! Screenshot IPC owns window lifecycle; job state and frozen pixels stay in Rust.
use crate::{ai, context, obsidian_capture::CaptureActions, obsidian_write::SourceMetadata, screen_capture, screenshot_job::{ScreenshotService, ScreenshotView}, AppState};
use base64::Engine;
use std::sync::{Arc, Mutex, atomic::{AtomicBool, AtomicU64, Ordering}};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

static SELECTING: AtomicBool = AtomicBool::new(false);
static STARTING: AtomicBool = AtomicBool::new(false);
static VISIBILITY: AtomicU64 = AtomicU64::new(0);
static VISIBLE: AtomicBool = AtomicBool::new(false);
static HOTKEY: Mutex<Option<String>> = Mutex::new(None);
static PREPARED: Mutex<Option<(String, u64)>> = Mutex::new(None);
pub fn selection_active() -> bool { SELECTING.load(Ordering::SeqCst) || STARTING.load(Ordering::SeqCst) }
fn service(app: &AppHandle) -> Arc<ScreenshotService> { app.state::<Arc<ScreenshotService>>().inner().clone() }
fn captures(app: &AppHandle) -> Arc<CaptureActions> { app.state::<Arc<CaptureActions>>().inner().clone() }
fn require_screenshot(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() == "screenshot" { Ok(()) } else { Err("此操作仅可从截图窗口执行".into()) }
}
fn hide(app: &AppHandle) {
    VISIBILITY.fetch_add(1, Ordering::SeqCst);
    VISIBLE.store(false, Ordering::SeqCst);
    *PREPARED.lock().unwrap() = None;
    if let Some(window) = app.get_webview_window("screenshot") { let _ = window.hide(); }
}
fn present(app: &AppHandle, view: &ScreenshotView) -> Result<(), String> {
    let window = app.get_webview_window("screenshot").ok_or("截图窗口不可用")?;
    let generation = VISIBILITY.fetch_add(1, Ordering::SeqCst) + 1;
    if view.state == "selecting" {
        window.hide().map_err(|e| e.to_string())?;
        VISIBLE.store(false, Ordering::SeqCst);
        *PREPARED.lock().unwrap() = Some((view.task_id.clone(), generation));
        window.set_decorations(false).map_err(|e| e.to_string())?;
        window.set_resizable(false).map_err(|e| e.to_string())?;
        window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(view.x, view.y))).map_err(|e| e.to_string())?;
        window.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(view.width, view.height))).map_err(|e| e.to_string())?;
        window.set_cursor_icon(tauri::CursorIcon::Crosshair).map_err(|e| e.to_string())?;
        window.emit("screenshot-prepare", serde_json::json!({"taskId":view.task_id,"generation":generation})).map_err(|e| e.to_string())?;
        return Ok(());
    } else {
        compact(app)?;
    }
    let _ = window.emit("screenshot-refresh", ());
    window.show().map_err(|e| e.to_string())?;
    VISIBLE.store(true, Ordering::SeqCst);
    window.set_focus().map_err(|e| e.to_string())
}
fn compact(app: &AppHandle) -> Result<(), String> {
    let window = app.get_webview_window("screenshot").ok_or("截图窗口不可用")?;
    window.set_cursor_icon(tauri::CursorIcon::Default).map_err(|e| e.to_string())?;
    window.set_decorations(true).map_err(|e| e.to_string())?;
    window.set_resizable(true).map_err(|e| e.to_string())?;
    window.set_size(tauri::Size::Logical(tauri::LogicalSize::new(760.0, 620.0))).map_err(|e| e.to_string())?;
    window.center().map_err(|e| e.to_string())
}
fn finished(app: &AppHandle, generation: u64, result: &Result<ScreenshotView, String>) {
    if matches!(result, Ok(v) if v.state == "written") && generation == VISIBILITY.load(Ordering::SeqCst) && VISIBLE.load(Ordering::SeqCst) {
        hide(app);
    }
    let _ = app.emit("screenshot-refresh", ());
}

#[tauri::command]
pub async fn start_screenshot(app: AppHandle) -> Result<ScreenshotView, String> {
    if STARTING.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return Err("截图正在启动，请勿重复操作".into());
    }
    struct Starting;
    impl Drop for Starting { fn drop(&mut self) { STARTING.store(false, Ordering::SeqCst); } }
    let _starting = Starting;
    let jobs = service(&app);
    if let Ok(view) = jobs.view() {
        if !matches!(view.state.as_str(), "written" | "cancelled") {
            present(&app, &view)?;
            return Ok(view);
        }
    }
    let cfg = app.state::<AppState>().config.lock().map_err(|_| "配置不可用")?.clone();
    let settings = cfg.screenshot.as_ref().ok_or("请先在设置中启用截图识别")?;
    if !settings.enabled { return Err("请先在设置中启用截图识别".into()); }
    crate::screenshot_job::validate_settings(&cfg)?;
    let (program, title) = context::foreground();
    let source = SourceMetadata { title: if program.to_ascii_lowercase().contains("select2ai") { String::new() } else { title }, url: String::new(), source: format!("截图 OCR · {program}") };
    crate::REQUEST_ID.fetch_add(1, Ordering::SeqCst);
    crate::CTRL_STATE.store(-1, Ordering::SeqCst);
    for label in ["toolbar", "screenshot", "action"] {
        if let Some(window) = app.get_webview_window(label) { let _ = window.hide(); }
    }
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    let frame = tauri::async_runtime::spawn_blocking(screen_capture::capture_cursor_monitor).await.map_err(|e| e.to_string())??;
    let view = jobs.begin(cfg, source, frame)?;
    SELECTING.store(true, Ordering::SeqCst);
    if let Err(error) = present(&app, &view) {
        SELECTING.store(false, Ordering::SeqCst);
        let _ = jobs.cancel(&view.task_id);
        return Err(error);
    }
    Ok(view)
}
/// Called only after the exact frozen frame has decoded and painted in the hidden WebView.
#[tauri::command]
pub fn screenshot_ready(app: AppHandle, window: tauri::WebviewWindow, task_id: String, generation: u64) -> Result<(), String> {
    require_screenshot(&window)?;
    let mut prepared = PREPARED.lock().map_err(|_| "截图显示状态不可用")?;
    let current = service(&app).view()?;
    if prepared.as_ref() != Some(&(task_id.clone(), generation)) || generation != VISIBILITY.load(Ordering::SeqCst)
        || current.task_id != task_id || current.state != "selecting" { return Err("截图显示请求已过期".into()); }
    window.show().map_err(|e| e.to_string())?;
    VISIBLE.store(true, Ordering::SeqCst);
    window.set_focus().map_err(|e| e.to_string())?;
    *prepared = None;
    Ok(())
}

#[tauri::command]
pub fn screenshot_get(app: AppHandle) -> Result<ScreenshotView, String> { service(&app).view() }
#[tauri::command]
pub async fn screenshot_image(app: AppHandle, window: tauri::WebviewWindow, task_id: String) -> Result<String, String> {
    require_screenshot(&window)?;
    let jobs = service(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = jobs.image(&task_id)?;
        Ok(format!("data:image/bmp;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
    }).await.map_err(|_| "截图预览任务失败")?
}
#[tauri::command]
pub async fn screenshot_select(app: AppHandle, window: tauri::WebviewWindow, task_id: String, x: u32, y: u32, width: u32, height: u32) -> Result<ScreenshotView, String> {
    require_screenshot(&window)?;
    let view = service(&app).view()?;
    if view.task_id != task_id || view.state != "selecting" || view.busy { return Err("截图任务已过期或已框选".into()); }
    let cfg = app.state::<AppState>().config.lock().map_err(|_| "配置不可用")?.clone();
    service(&app).check_current(&cfg)?;
    compact(&app)?;
    let generation = VISIBILITY.load(Ordering::SeqCst);
    SELECTING.store(false, Ordering::SeqCst);
    let result = service(&app).select(captures(&app), task_id, x, y, width, height).await;
    finished(&app, generation, &result);
    result
}
#[tauri::command]
pub async fn screenshot_retry(app: AppHandle, window: tauri::WebviewWindow, task_id: String) -> Result<ScreenshotView, String> {
    require_screenshot(&window)?;
    let cfg = app.state::<AppState>().config.lock().map_err(|_| "配置不可用")?.clone();
    service(&app).check_current(&cfg)?;
    let generation = VISIBILITY.load(Ordering::SeqCst);
    let result = service(&app).retry(captures(&app), task_id).await;
    finished(&app, generation, &result);
    result
}
#[tauri::command]
pub async fn screenshot_save(app: AppHandle, window: tauri::WebviewWindow, task_id: String, formatted_text: Option<String>, raw: bool) -> Result<ScreenshotView, String> {
    require_screenshot(&window)?;
    let cfg = app.state::<AppState>().config.lock().map_err(|_| "配置不可用")?.clone();
    service(&app).check_current(&cfg)?;
    let generation = VISIBILITY.load(Ordering::SeqCst);
    let result = service(&app).save(captures(&app), task_id, formatted_text, raw).await;
    finished(&app, generation, &result);
    result
}
#[tauri::command]
pub fn screenshot_cancel(app: AppHandle, window: tauri::WebviewWindow, task_id: String) -> Result<(), String> {
    require_screenshot(&window)?;
    service(&app).cancel(&task_id)?;
    SELECTING.store(false, Ordering::SeqCst);
    hide(&app);
    Ok(())
}
#[tauri::command]
pub fn screenshot_hide(app: AppHandle) -> Result<(), String> {
    if SELECTING.load(Ordering::SeqCst) { return Err("请按 Esc 取消框选".into()); }
    hide(&app); Ok(())
}
#[tauri::command]
pub fn screenshot_show(app: AppHandle) -> Result<(), String> {
    let view = service(&app).view()?;
    present(&app, &view)
}
#[tauri::command]
pub async fn screenshot_runtime_status() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(crate::ocr::runtime_status).await.map_err(|_| "OCR 检查任务失败")?
}

pub fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let window = tauri::WebviewWindowBuilder::new(app, "screenshot", tauri::WebviewUrl::App("screenshot.html".into()))
        .title("Select2AI · 截图识别").data_directory(crate::storage::current().webview_directory.clone())
        .inner_size(760.0, 620.0).visible(false).always_on_top(true).skip_taskbar(true).build()?;
    let handle = app.handle().clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            if SELECTING.swap(false, Ordering::SeqCst) {
                if let Ok(view) = service(&handle).view() { let _ = service(&handle).cancel(&view.task_id); }
            }
            hide(&handle);
        }
    });
    let config = app.state::<AppState>().config.lock().unwrap().clone();
    refresh_hotkey(app.handle(), &config);
    if let Some(shot) = config.screenshot.as_ref().filter(|s| s.enabled && s.mode != ai::ScreenshotMode::Vision) {
        let language = shot.language.clone();
        tauri::async_runtime::spawn_blocking(move || { let _ = crate::ocr::prewarm(&language); });
    }
    Ok(())
}
pub fn refresh_hotkey(app: &AppHandle, cfg: &ai::AppConfig) {
    let shortcut = app.global_shortcut();
    if let Some(previous) = HOTKEY.lock().unwrap().take() {
        if let Ok(parsed) = previous.parse::<tauri_plugin_global_shortcut::Shortcut>() {
            if shortcut.unregister(parsed).is_err() {
                *app.state::<AppState>().shortcut_error.lock().unwrap() = Some("无法更新旧截图热键".into());
            }
        }
    }
    let Some(settings) = cfg.screenshot.as_ref().filter(|shot| shot.enabled && !shot.hotkey.trim().is_empty()) else { return; };
    let hotkey = settings.hotkey.clone();
    match shortcut.on_shortcut(hotkey.as_str(), |app, _, event| {
        if event.state == ShortcutState::Pressed {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = start_screenshot(app.clone()).await {
                    let _ = app.emit("screenshot-start-error", error.clone());
                    *app.state::<AppState>().shortcut_error.lock().unwrap() = Some(error);
                }
            });
        }
    }) {
        Ok(()) => *HOTKEY.lock().unwrap() = Some(hotkey),
        Err(error) => *app.state::<AppState>().shortcut_error.lock().unwrap() = Some(format!("截图快捷键注册失败：{error}")),
    }
}
