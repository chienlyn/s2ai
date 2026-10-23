//! One memory-only screenshot job. Closing a window never cancels or replays it.
use crate::{
    ai::{AiProvider, AppConfig, ScreenshotMode, VisionAdapter},
    obsidian_capture::{self, CaptureActions},
    obsidian_template::AiTarget,
    obsidian_write::{self, SourceMetadata, WriteStatus},
    ocr::{self, OcrDocument},
    ocr_typeset::{self, TypesetResult},
    screen_capture::{self, Frame, MonitorFrame},
};
use futures_util::future::BoxFuture;
use serde::Serialize;
use std::{path::PathBuf, time::Instant, sync::{Arc, Mutex, MutexGuard, atomic::{AtomicBool, AtomicU64, Ordering}}};

const MAX_FRAME_BYTES: usize = 256 * 1024 * 1024;
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotView {
    pub task_id: String,
    pub state: String,
    pub error: Option<String>,
    pub raw_text: String,
    pub formatted_text: String,
    pub warnings: Vec<String>,
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub action_name: String,
    pub relative_path: Option<String>,
    pub busy: bool,
    pub can_save: bool,
    pub can_save_raw: bool,
    pub can_retry: bool,
    pub dispatched: bool,
    pub mode: String,
    pub ocr_ms: u64,
    pub processing_ms: u64,
}

/// Save-time syntax/reference validation only; removable vaults may be offline.
pub fn validate_settings(cfg: &AppConfig) -> Result<(), String> {
    let Some(shot) = &cfg.screenshot else { return Ok(()); };
    if !shot.hotkey.trim().is_empty()
        && shot.hotkey.parse::<tauri_plugin_global_shortcut::Shortcut>().is_err()
    {
        return Err("截图快捷键无效".into());
    }
    if !matches!(shot.language.as_str(), "eng" | "chi_sim" | "chi_sim+eng") {
        return Err("OCR 语言需为 eng、chi_sim 或 chi_sim+eng".into());
    }
    if !shot.enabled { return Ok(()); }
    let item = cfg.action_items.iter().find(|a| a.id == shot.action_id && a.enabled)
        .ok_or("请选择已启用的 Obsidian 摘录动作")?;
    obsidian_capture::effective_config(cfg, item)?;
    if shot.mode != ScreenshotMode::Local {
        let provider = resolve_provider(cfg, shot.provider_id.as_ref())?;
        if shot.mode == ScreenshotMode::Vision {
            if !shot.allow_image_upload { return Err("视觉模式需明确允许将裁剪截图发送给所选提供商".into()); }
            crate::ocr_vision::validate(&provider)?;
        } else { crate::obsidian_template::validate_provider(&provider)?; }
    }
    if let Some(ai) = &item.obsidian_capture.as_ref().unwrap().ai {
        let provider = resolve_provider(cfg, ai.provider_id.as_ref())?;
        crate::obsidian_template::validate_provider(&provider)?;
    }
    Ok(())
}

fn resolve_provider(cfg: &AppConfig, id: Option<&String>) -> Result<AiProvider, String> {
    let id = id.or(cfg.default_provider_id.as_ref()).ok_or("请指定截图 AI 提供商或默认提供商")?;
    cfg.ai_providers.iter().find(|p| &p.id == id).cloned().ok_or_else(|| "截图或摘录动作的 AI 提供商不存在".to_string())
}

trait Worker: Send + Sync {
    fn recognize(&self, frame: Arc<Frame>, language: String, cancelled: Arc<AtomicBool>) -> BoxFuture<'static, Result<OcrDocument, String>>;
    fn typeset(&self, provider: AiProvider, doc: OcrDocument) -> BoxFuture<'static, Result<TypesetResult, String>>;
    fn vision(&self, provider: AiProvider, adapter: VisionAdapter, frame: Arc<Frame>) -> BoxFuture<'static, Result<TypesetResult, String>> {
        Box::pin(crate::ocr_vision::generate(provider, adapter, frame))
    }
}
struct LocalWorker;
impl Worker for LocalWorker {
    fn recognize(&self, frame: Arc<Frame>, language: String, cancelled: Arc<AtomicBool>) -> BoxFuture<'static, Result<OcrDocument, String>> {
        Box::pin(async move {
            tauri::async_runtime::spawn_blocking(move || ocr::recognize(&frame, &language, &cancelled))
                .await.map_err(|e| e.to_string())?
        })
    }
    fn typeset(&self, provider: AiProvider, doc: OcrDocument) -> BoxFuture<'static, Result<TypesetResult, String>> {
        Box::pin(async move { ocr_typeset::generate(&provider, &doc).await })
    }
}

#[derive(Clone)]
struct Commit {
    text: String,
    source: SourceMetadata,
}
struct Job {
    view: ScreenshotView,
    cfg: AppConfig,
    source: SourceMetadata,
    provider: Option<AiProvider>,
    frame: Option<Arc<Frame>>,
    document: Option<OcrDocument>,
    typeset: Option<TypesetResult>,
    selected: bool,
    expected_path: Option<PathBuf>,
    commit: Option<Commit>,
    dispatched: bool,
    guard_error: Option<String>,
    cancelled: Arc<AtomicBool>,
    cancel_notify: Arc<tokio::sync::Notify>,
    processing_started: Option<Instant>,
}

pub struct ScreenshotService {
    job: Mutex<Option<Job>>,
    gate: tokio::sync::Mutex<()>,
    worker: Arc<dyn Worker>,
}
impl Default for ScreenshotService {
    fn default() -> Self { Self::new() }
}
impl ScreenshotService {
    pub fn new() -> Self {
        Self { job: Mutex::new(None), gate: tokio::sync::Mutex::new(()), worker: Arc::new(LocalWorker) }
    }
    fn lock(&self) -> Result<MutexGuard<'_, Option<Job>>, String> {
        self.job.lock().map_err(|_| "截图服务不可用，请核对笔记后重启".into())
    }
    fn job<'a>(slot: &'a mut Option<Job>, id: &str) -> Result<&'a mut Job, String> {
        slot.as_mut().filter(|j| j.view.task_id == id).ok_or_else(|| "截图任务已过期，请重新开始".into())
    }
    fn live(job: &Job) -> Result<(), String> {
        if job.view.state == "cancelled" { return Err("截图任务已取消".into()); }
        if let Some(error) = &job.guard_error { return Err(error.clone()); }
        Ok(())
    }

    pub fn begin(&self, cfg: AppConfig, mut source: SourceMetadata, frame: MonitorFrame) -> Result<ScreenshotView, String> {
        validate_settings(&cfg)?;
        let shot = cfg.screenshot.as_ref().filter(|s| s.enabled).ok_or("请先启用截图 OCR")?;
        let provider = if shot.mode == ScreenshotMode::Local { None } else { Some(resolve_provider(&cfg, shot.provider_id.as_ref())?) };
        let item = cfg.action_items.iter().find(|a| a.id == shot.action_id && a.enabled).ok_or("截图摘录动作不可用")?;
        let size = (frame.frame.width as usize).checked_mul(frame.frame.height as usize).and_then(|s| s.checked_mul(4)).ok_or("截图尺寸溢出")?;
        if size == 0 || size > MAX_FRAME_BYTES || size != frame.frame.bgra.len() {
            return Err("截图尺寸无效或超过 256 MiB，请降低屏幕分辨率".into());
        }
        let mut slot = self.lock()?;
        if slot.as_ref().is_some_and(|j| j.view.busy || !matches!(j.view.state.as_str(), "written" | "cancelled")) {
            return Err("已有未解决截图，请继续处理或明确取消；未覆盖原任务".into());
        }
        // Do not inherit a selection URL. The supplied title must be captured by
        // the screenshot adapter before moving focus, never from last-selection.
        source.url.clear();
        source.source = if shot.mode == ScreenshotMode::Vision { "截图视觉识别（Markdown）" } else { "截图 OCR（本地排版）" }.into();
        let view = ScreenshotView {
            task_id: format!("screenshot-{}-{}-{}", std::process::id(), chrono::Utc::now().timestamp_micros(), NEXT_ID.fetch_add(1, Ordering::Relaxed)),
            state: "selecting".into(), error: None, raw_text: String::new(), formatted_text: String::new(), warnings: vec![],
            width: frame.frame.width, height: frame.frame.height, x: frame.x, y: frame.y,
            action_name: item.name.clone(), relative_path: None, busy: false,
            can_save: false, can_save_raw: false, can_retry: false, dispatched: false,
            mode: match shot.mode { ScreenshotMode::Local => "local", ScreenshotMode::Vision => "vision", ScreenshotMode::TextAi => "textAi" }.into(),
            ocr_ms: 0, processing_ms: 0,
        };
        *slot = Some(Job { view: view.clone(), cfg, source, provider, frame: Some(Arc::new(frame.frame)),
            document: None, typeset: None, selected: false, expected_path: None, commit: None, dispatched: false, guard_error: None,
            cancelled: Arc::new(AtomicBool::new(false)), cancel_notify: Arc::new(tokio::sync::Notify::new()), processing_started: None });
        Ok(view)
    }

    /// Stops an edited/deleted action from silently continuing an older job.
    /// Provider endpoints remain frozen in cfg even when settings change.
    pub fn check_current(&self, current: &AppConfig) -> Result<(), String> {
        let mut slot = self.lock()?;
        let Some(job) = slot.as_mut() else { return Ok(()); };
        if job.dispatched || matches!(job.view.state.as_str(), "written" | "cancelled") { return Ok(()); }
        let result = (|| {
            let original = job.cfg.screenshot.as_ref().unwrap();
            current.screenshot.as_ref().filter(|s| s.enabled && s.action_id == original.action_id)
                .ok_or("截图功能已停用或动作已改变；原截图未写入")?;
            let now = current.screenshot.as_ref().unwrap();
            if now.mode != original.mode || now.vision_adapter != original.vision_adapter
                || (original.mode == ScreenshotMode::Vision && (!now.allow_image_upload || now.provider_id != original.provider_id)) {
                return Err("截图处理模式或上传授权已改变；请取消并重新截图".to_string());
            }
            if original.mode == ScreenshotMode::Vision {
                let old = resolve_provider(&job.cfg, original.provider_id.as_ref())?;
                let new = resolve_provider(current, now.provider_id.as_ref())?;
                if AiTarget::from(&old) != AiTarget::from(&new) {
                    return Err("截图上传端点或模型已改变；请取消并重新截图".to_string());
                }
            }
            let frozen_action = job.cfg.action_items.iter().find(|a| a.id == original.action_id).unwrap();
            let action = current.action_items.iter().find(|a| a.enabled && a.id == original.action_id)
                .ok_or("截图摘录动作已停用或删除；原截图未写入")?;
            let old = obsidian_capture::effective_config(&job.cfg, frozen_action)?;
            let new = obsidian_capture::effective_config(current, action)?;
            if serde_json::to_value(&old).map_err(|e| e.to_string())? != serde_json::to_value(&new).map_err(|e| e.to_string())?
                || serde_json::to_value(&frozen_action.obsidian_capture).map_err(|e| e.to_string())? != serde_json::to_value(&action.obsidian_capture).map_err(|e| e.to_string())? {
                return Err("截图摘录目标或动作模式已改变；请还原设置后继续，或取消并重新截图".to_string());
            }
            Ok(())
        })();
        job.guard_error = result.as_ref().err().cloned();
        if let Some(error) = &job.guard_error { job.view.error = Some(error.clone()); }
        result
    }

    fn snapshot(job: &Job) -> ScreenshotView {
        let mut view = job.view.clone();
        let precommit = !job.dispatched && !view.busy && job.guard_error.is_none() && matches!(view.state.as_str(), "preview" | "failed");
        view.can_save = precommit && job.typeset.is_some();
        view.can_save_raw = precommit && job.document.is_some();
        view.can_retry = view.state == "failed" && job.selected && !view.busy && job.guard_error.is_none();
        view.dispatched = job.dispatched;
        view
    }
    pub fn view(&self) -> Result<ScreenshotView, String> {
        self.lock()?.as_ref().map(Self::snapshot).ok_or_else(|| "没有截图任务".into())
    }
    pub fn image(&self, task_id: &str) -> Result<Vec<u8>, String> {
        let frame = { let mut slot = self.lock()?; Self::job(&mut slot, task_id)?.frame.clone().ok_or("截图已释放，请开始新任务")? };
        frame.bmp()
    }
    pub fn cancel(&self, task_id: &str) -> Result<(), String> {
        let mut slot = self.lock()?;
        let job = Self::job(&mut slot, task_id)?;
        if job.dispatched && (job.view.busy || !matches!(job.view.state.as_str(), "failed" | "uncertain")) {
            return Err("摘录动作正在执行或已完成，不能取消或声称撤销写入；请核对笔记".into());
        }
        if job.dispatched {
            // Explicit abandon retires memory only; it never rolls a note back.
            job.view.warnings.push("已明确放弃此任务；可能已写入的内容不会撤销，新截图可能重复，请先核对笔记".into());
        }
        job.view.state = "cancelled".into();
        job.cancelled.store(true, Ordering::SeqCst);
        job.cancel_notify.notify_one();
        if !job.view.busy { Self::release_payload(job); }
        // Keep busy while an in-flight worker finishes; begin cannot replace it.
        Ok(())
    }

    pub async fn select(self: Arc<Self>, captures: Arc<CaptureActions>, task_id: String, x: u32, y: u32, width: u32, height: u32) -> Result<ScreenshotView, String> {
        let _gate = self.gate.try_lock().map_err(|_| "截图任务正在处理")?;
        {
            let mut slot = self.lock()?;
            let job = Self::job(&mut slot, &task_id)?;
            if job.view.state != "selecting" || job.view.busy { return Err("截图已框选，不能再次改变原任务".into()); }
            let cropped = screen_capture::crop(job.frame.as_ref().ok_or("截图已释放")?, x, y, width, height)?;
            job.view.x = job.view.x.checked_add(i32::try_from(x).map_err(|_| "截图坐标溢出")?).ok_or("截图坐标溢出")?;
            job.view.y = job.view.y.checked_add(i32::try_from(y).map_err(|_| "截图坐标溢出")?).ok_or("截图坐标溢出")?;
            job.view.width = width;
            job.view.height = height;
            job.frame = Some(Arc::new(cropped));
            job.selected = true;
            job.view.busy = true;
            job.view.error = None;
            job.processing_started = Some(Instant::now());
        }
        let result = self.process(&task_id, captures).await;
        self.settle(&task_id, result)
    }

    pub async fn retry(self: Arc<Self>, captures: Arc<CaptureActions>, task_id: String) -> Result<ScreenshotView, String> {
        let _gate = self.gate.try_lock().map_err(|_| "截图任务正在处理")?;
        {
            let mut slot = self.lock()?;
            let job = Self::job(&mut slot, &task_id)?;
            if job.view.state != "failed" || !job.selected || job.view.busy {
                return Err("此截图不能重试；写入结果不确定时请手动核对笔记".into());
            }
            job.view.busy = true;
            job.view.error = None;
        }
        let result = self.process(&task_id, captures).await;
        self.settle(&task_id, result)
    }

    pub async fn save(self: Arc<Self>, captures: Arc<CaptureActions>, task_id: String, formatted_text: Option<String>, raw: bool) -> Result<ScreenshotView, String> {
        let _gate = self.gate.try_lock().map_err(|_| "截图任务正在处理")?;
        {
            let mut slot = self.lock()?;
            let job = Self::job(&mut slot, &task_id)?;
            Self::live(job)?;
            if job.dispatched || job.view.busy || !matches!(job.view.state.as_str(), "preview" | "failed") {
                return Err("只可在提交前确认预览；已提交文本不能编辑或改为原文保存".into());
            }
            let mut source = job.source.clone();
            let text = if raw {
                if formatted_text.is_some() { return Err("OCR 原文保存不接受编辑文本".into()); }
                source.source = "截图 OCR（未 AI 排版）".into();
                job.document.as_ref().ok_or("尚无可保存的 OCR 原文")?.text.clone()
            } else {
                let typeset = job.typeset.as_ref().ok_or("AI 排版尚未成功，请重试或明确保存 OCR 原文")?;
                formatted_text.unwrap_or_else(|| typeset.markdown.clone())
            };
            ocr_typeset::validate_markdown(&text)?;
            job.view.formatted_text = text.clone();
            job.commit = Some(Commit { text, source });
            job.view.busy = true;
            job.view.error = None;
        }
        let result = self.dispatch(&task_id, captures).await;
        self.settle(&task_id, result)
    }

    fn release_payload(job: &mut Job) {
        job.frame = None;
        job.document = None;
        job.typeset = None;
        job.commit = None;
        job.view.raw_text.clear();
        job.view.formatted_text.clear();
    }
    fn settle(&self, id: &str, result: Result<(), String>) -> Result<ScreenshotView, String> {
        let mut slot = self.lock()?;
        let job = Self::job(&mut slot, id)?;
        job.view.busy = false;
        if job.view.state != "cancelled" {
            if let Err(error) = result { job.view.state = "failed".into(); job.view.error = Some(error); }
        }
        if let Some(started) = job.processing_started.take() { job.view.processing_ms = started.elapsed().as_millis() as u64; }
        if matches!(job.view.state.as_str(), "written" | "cancelled") { Self::release_payload(job); }
        Ok(Self::snapshot(job))
    }

    async fn preflight(&self, id: &str) -> Result<(), String> {
        let (config, expected) = {
            let mut slot = self.lock()?;
            let job = Self::job(&mut slot, id)?;
            Self::live(job)?;
            let action_id = &job.cfg.screenshot.as_ref().unwrap().action_id;
            let action = job.cfg.action_items.iter().find(|a| &a.id == action_id).unwrap();
            (obsidian_capture::effective_config(&job.cfg, action)?, job.expected_path.clone())
        };
        let checked = tauri::async_runtime::spawn_blocking(move || {
            let checked = obsidian_write::check_target(&config)?;
            if !checked.exists && !config.create_if_missing { return Err("笔记不存在且未允许创建；未发送 AI 请求或写入".to_string()); }
            if !checked.parent_exists && !config.create_parent_folders { return Err("目标父文件夹不存在且未允许创建；未发送 AI 请求或写入".to_string()); }
            if expected.as_ref().is_some_and(|p| p != &PathBuf::from(&checked.absolute_path)) {
                return Err("截图已确认的笔记路径发生变化；未发送 AI 请求或写入".into());
            }
            Ok(checked)
        }).await.map_err(|e| e.to_string())??;
        let mut slot = self.lock()?;
        let job = Self::job(&mut slot, id)?;
        Self::live(job)?;
        job.expected_path = Some(checked.absolute_path.into());
        job.view.relative_path = Some(checked.relative_path);
        Ok(())
    }

    async fn process(&self, id: &str, captures: Arc<CaptureActions>) -> Result<(), String> {
        let (mode, committed, ready) = {
            let mut slot = self.lock()?;
            let job = Self::job(&mut slot, id)?;
            Self::live(job)?;
            (job.cfg.screenshot.as_ref().unwrap().mode, job.commit.is_some(), job.typeset.is_some())
        };
        if committed { return self.dispatch(id, captures).await; }
        if mode == ScreenshotMode::Vision {
            if !ready {
                self.preflight(id).await?;
                let (provider, adapter, frame, notify) = {
                    let mut slot = self.lock()?;
                    let job = Self::job(&mut slot, id)?;
                    Self::live(job)?;
                    job.view.state = "visionRecognizing".into();
                    (job.provider.clone().ok_or("视觉提供商不可用")?, job.cfg.screenshot.as_ref().unwrap().vision_adapter,
                        job.frame.clone().ok_or("截图已释放")?, job.cancel_notify.clone())
                };
                let started = Instant::now();
                let result = tokio::select! {
                    result = self.worker.vision(provider, adapter, frame) => result?,
                    _ = notify.notified() => return Err("截图任务已取消".into()),
                };
                let mut slot = self.lock()?;
                let job = Self::job(&mut slot, id)?;
                Self::live(job)?;
                job.view.ocr_ms = started.elapsed().as_millis() as u64;
                job.view.formatted_text = result.markdown.clone();
                job.view.warnings = result.warnings.clone();
                job.typeset = Some(result);
            }
        } else {
            let ocr_work = {
                let mut slot = self.lock()?;
                let job = Self::job(&mut slot, id)?;
                Self::live(job)?;
                if job.document.is_none() {
                    job.view.state = "recognizing".into();
                    Some((job.frame.clone().ok_or("截图已释放")?, job.cfg.screenshot.as_ref().unwrap().language.clone(), job.cancelled.clone()))
                } else { None }
            };
            if let Some((frame, language, cancelled)) = ocr_work {
                let started = Instant::now();
                let doc = self.worker.recognize(frame, language, cancelled).await?;
                ocr_typeset::validate_markdown(&doc.text)?;
                let mut slot = self.lock()?;
                let job = Self::job(&mut slot, id)?;
                Self::live(job)?;
                job.view.ocr_ms = started.elapsed().as_millis() as u64;
                job.view.raw_text = doc.text.clone();
                job.document = Some(doc);
            }
            let model_work = {
                let mut slot = self.lock()?;
                let job = Self::job(&mut slot, id)?;
                Self::live(job)?;
                if job.typeset.is_none() {
                    let shot = job.cfg.screenshot.as_ref().unwrap();
                    let action = job.cfg.action_items.iter().find(|a| a.id == shot.action_id).unwrap();
                    let skip = shot.skip_typesetting_for_ai && action.obsidian_capture.as_ref().unwrap().ai.is_some();
                    let doc = job.document.as_ref().unwrap();
                    let mut local = if skip { Some(TypesetResult { markdown: doc.text.clone(), warnings:
                        if doc.lines.iter().any(|l| l.confidence.is_some_and(|c| c < 70.0)) { vec!["部分文字识别置信度偏低，请核对后执行动作".into()] } else { vec![] } }) }
                        else { ocr_typeset::local_typeset(doc)? };
                    if mode == ScreenshotMode::TextAi && !skip && local.as_ref().is_some_and(|r| r.warnings.iter().any(|w| w.contains("版面"))) {
                        local = None;
                    }
                    if let Some(local) = local {
                        job.view.formatted_text = local.markdown.clone();
                        job.view.warnings = local.warnings.clone();
                        job.typeset = Some(local);
                        None
                    } else if mode == ScreenshotMode::Local {
                        let result = TypesetResult { markdown: doc.text.clone(), warnings: vec!["未获得版面坐标，已保留 OCR 原文，请核对".into()] };
                        job.view.formatted_text = result.markdown.clone();
                        job.view.warnings = result.warnings.clone();
                        job.typeset = Some(result);
                        None
                    } else {
                        ocr_typeset::validate_source(&doc.text)?;
                        job.view.state = "typesetting".into();
                        Some((job.provider.clone().ok_or("排版提供商不可用")?, doc.clone(), job.cancel_notify.clone()))
                    }
                } else { None }
            };
            if let Some((provider, doc, notify)) = model_work {
                self.preflight(id).await?;
                let result = tokio::select! {
                    result = self.worker.typeset(provider, doc) => result?,
                    _ = notify.notified() => return Err("截图任务已取消".into()),
                };
                let mut slot = self.lock()?;
                let job = Self::job(&mut slot, id)?;
                Self::live(job)?;
                job.source.source = "截图 OCR（AI 排版）".into();
                job.view.formatted_text = result.markdown.clone();
                job.view.warnings = result.warnings.clone();
                job.typeset = Some(result);
            }
        }
        {
            let mut slot = self.lock()?;
            let job = Self::job(&mut slot, id)?;
            Self::live(job)?;
            if job.cfg.screenshot.as_ref().unwrap().preview_before_save || !job.view.warnings.is_empty() {
                job.view.state = "preview".into();
                return Ok(());
            }
            job.commit = Some(Commit { text: job.typeset.as_ref().unwrap().markdown.clone(), source: job.source.clone() });
        }
        self.dispatch(id, captures).await
    }

    async fn dispatch(&self, id: &str, captures: Arc<CaptureActions>) -> Result<(), String> {
        self.preflight(id).await?;
        let (cfg, action_id, text, source, allow_ai, target, path) = {
            let mut slot = self.lock()?;
            let job = Self::job(&mut slot, id)?;
            Self::live(job)?;
            if matches!(job.view.state.as_str(), "uncertain" | "written") { return Err("此写入已结束，不能再次提交".into()); }
            let shot = job.cfg.screenshot.as_ref().unwrap();
            let action = job.cfg.action_items.iter().find(|a| a.id == shot.action_id).unwrap();
            let ai = action.obsidian_capture.as_ref().unwrap().ai.as_ref();
            let target = ai.map(|ai| resolve_provider(&job.cfg, ai.provider_id.as_ref()).map(|p| AiTarget::from(&p))).transpose()?;
            let commit = job.commit.as_ref().ok_or("尚未确认截图内容")?;
            // Atomic with cancel: once this bit is set no cancellation promises a
            // rollback, even while the configured action's second AI pass runs.
            job.dispatched = true;
            job.view.state = if ai.is_some() { "actionProcessing" } else { "writing" }.into();
            (job.cfg.clone(), shot.action_id.clone(), commit.text.clone(), commit.source.clone(), ai.is_some(), target, job.expected_path.clone().unwrap())
        };
        let receipt = captures.execute_bound_async(cfg, action_id, id.into(), text, source, allow_ai, target, path).await?;
        let mut slot = self.lock()?;
        let job = Self::job(&mut slot, id)?;
        job.view.relative_path = Some(receipt.relative_path);
        job.view.state = match receipt.status { WriteStatus::Written | WriteStatus::AlreadyWritten => "written", WriteStatus::Uncertain => "uncertain" }.into();
        if receipt.status == WriteStatus::Uncertain {
            job.view.error = Some("写入结果不确定，请核对笔记；不会自动重试或回滚".into());
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "screenshot_job_tests.rs"]
mod tests;
