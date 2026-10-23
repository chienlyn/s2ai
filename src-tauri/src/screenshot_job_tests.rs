use super::*;
use std::{fs, sync::atomic::{AtomicUsize, AtomicBool}};
use tokio::sync::Notify;

struct MockWorker {
    ocr_calls: AtomicUsize,
    model_calls: AtomicUsize,
    fail_once: AtomicBool,
    started: Arc<Notify>,
    release: Arc<Notify>,
    pause: bool,
    warnings: bool,
}
impl MockWorker {
    fn new(fail_once: bool, pause: bool, warnings: bool) -> Self {
        Self { ocr_calls: AtomicUsize::new(0), model_calls: AtomicUsize::new(0), fail_once: AtomicBool::new(fail_once),
            started: Arc::new(Notify::new()), release: Arc::new(Notify::new()), pause, warnings }
    }
}
impl Worker for MockWorker {
    fn recognize(&self, _frame: Arc<Frame>, _language: String, _cancelled: Arc<AtomicBool>) -> BoxFuture<'static, Result<OcrDocument, String>> {
        self.ocr_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(OcrDocument { text: "收入 12%".into(), lines: vec![] }) })
    }
    fn typeset(&self, _provider: AiProvider, doc: OcrDocument) -> BoxFuture<'static, Result<TypesetResult, String>> {
        self.model_calls.fetch_add(1, Ordering::SeqCst);
        let fail = self.fail_once.swap(false, Ordering::SeqCst);
        let (started, release, pause, warnings) = (self.started.clone(), self.release.clone(), self.pause, self.warnings);
        Box::pin(async move {
            started.notify_one();
            if pause { release.notified().await; }
            if fail { return Err("mock incomplete JSON".into()); }
            Ok(TypesetResult { markdown: doc.text, warnings: if warnings { vec!["请核对".into()] } else { vec![] } })
        })
    }
    fn vision(&self, _provider: AiProvider, _adapter: VisionAdapter, _frame: Arc<Frame>) -> BoxFuture<'static, Result<TypesetResult, String>> {
        self.model_calls.fetch_add(1, Ordering::SeqCst);
        let fail = self.fail_once.swap(false, Ordering::SeqCst);
        Box::pin(async move {
            if fail { return Err("mock vision incomplete".into()); }
            Ok(TypesetResult { markdown: "# 图像标题\n\n收入 12%".into(), warnings: vec![] })
        })
    }
}
struct Fixture {
    base: PathBuf,
    cfg: AppConfig,
    service: Arc<ScreenshotService>,
    captures: Arc<CaptureActions>,
    worker: Arc<MockWorker>,
}
impl Fixture {
    fn new(preview: bool, fail_once: bool, pause: bool, warnings: bool) -> Self {
        let base = std::env::temp_dir().join(format!("select2ai-screenshot-job-{}-{}", std::process::id(), NEXT_ID.fetch_add(1, Ordering::SeqCst)));
        fs::create_dir_all(base.join("vault")).unwrap();
        let cfg: AppConfig = serde_json::from_value(serde_json::json!({
            "aiProviders":[{"id":"p","name":"test","baseUrl":"http://127.0.0.1:9/v1","model":"mock"}],
            "defaultProviderId":"p", "actionItems":[{"id":"capture","enabled":true,"name":"test","obsidianCapture":{}}],
            "obsidian":{"enabled":true,"vaultPath":base.join("vault").to_string_lossy(),"captureNotePath":"inbox.md","createIfMissing":true},
            "screenshot":{"enabled":true,"actionId":"capture","previewBeforeSave":preview,"mode":"textAi"}
        })).unwrap();
        let worker = Arc::new(MockWorker::new(fail_once, pause, warnings));
        let service = Arc::new(ScreenshotService { job: Mutex::new(None), gate: tokio::sync::Mutex::new(()), worker: worker.clone() });
        let captures = Arc::new(CaptureActions::new(base.join("writes.sqlite")));
        Self { base, cfg, service, captures, worker }
    }
    fn begin(&self) -> String {
        self.service.begin(self.cfg.clone(), SourceMetadata { title: "screen".into(), url: "https://stale-selection.invalid".into(), source: "stale-selection".into() },
            MonitorFrame { x: -20, y: 10, frame: Frame { width: 2, height: 2, bgra: vec![255;16] } }).unwrap().task_id
    }
    async fn select(&self, id: &str) -> ScreenshotView {
        self.service.clone().select(self.captures.clone(), id.into(), 0, 0, 2, 2).await.unwrap()
    }
    fn note(&self) -> PathBuf { self.base.join("vault/inbox.md") }
}
impl Drop for Fixture { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.base); } }

#[tokio::test]
async fn model_failure_retry_reuses_ocr_then_warning_requires_explicit_precommit_save() {
    let f = Fixture::new(false, true, false, true);
    let id = f.begin();
    assert_eq!(f.select(&id).await.state, "failed");
    assert!(!f.note().exists());
    assert!(f.service.begin(f.cfg.clone(), SourceMetadata::default(), MonitorFrame { x:0,y:0,frame:Frame { width:1,height:1,bgra:vec![0;4] } }).is_err());
    let preview = f.service.clone().retry(f.captures.clone(), id.clone()).await.unwrap();
    assert_eq!(preview.state, "preview");
    assert_eq!(f.worker.ocr_calls.load(Ordering::SeqCst), 1);
    assert_eq!(f.worker.model_calls.load(Ordering::SeqCst), 2);
    assert!(!f.note().exists());
    let saved = f.service.clone().save(f.captures.clone(), id.clone(), Some("人工编辑 12%".into()), false).await.unwrap();
    assert_eq!(saved.state, "written");
    let bytes = fs::read(f.note()).unwrap();
    assert!(f.service.clone().save(f.captures.clone(), id.clone(), Some("different".into()), false).await.is_err());
    assert_eq!(bytes, fs::read(f.note()).unwrap());
    let note = String::from_utf8(bytes).unwrap();
    assert!(note.contains("人工编辑 12%"));
    assert!(!note.contains("stale-selection"));
}

#[tokio::test]
async fn cancel_during_model_prevents_write_and_retains_busy_until_settled() {
    let f = Fixture::new(false, false, true, false);
    let id = f.begin();
    let service = f.service.clone();
    let captures = f.captures.clone();
    let task_id = id.clone();
    let running = tokio::spawn(async move { service.select(captures, task_id, 0, 0, 2, 2).await });
    f.worker.started.notified().await;
    f.service.cancel(&id).unwrap();
    assert!(f.service.view().unwrap().busy);
    f.worker.release.notify_one();
    assert_eq!(running.await.unwrap().unwrap().state, "cancelled");
    assert!(!f.service.view().unwrap().busy);
    assert!(!f.note().exists());
    assert!(f.service.clone().retry(f.captures.clone(), id).await.is_err());
    f.begin();
}

#[tokio::test]
async fn path_preflight_blocks_model_and_explicit_raw_fallback_is_labeled() {
    let mut f = Fixture::new(false, false, false, false);
    f.cfg.obsidian.as_mut().unwrap().create_if_missing = false;
    let id = f.begin();
    assert_eq!(f.select(&id).await.state, "failed");
    assert_eq!(f.worker.model_calls.load(Ordering::SeqCst), 0);
    fs::write(f.note(), "existing\n").unwrap();
    let result = f.service.clone().save(f.captures.clone(), id.clone(), None, true).await.unwrap();
    assert_eq!(result.state, "written");
    assert!(fs::read_to_string(f.note()).unwrap().contains("截图 OCR（未 AI 排版）"));
    assert_eq!(f.worker.model_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn settings_change_while_model_runs_blocks_dispatch_even_without_adapter_recheck() {
    let f = Fixture::new(false, false, true, false);
    let id = f.begin();
    let service = f.service.clone();
    let captures = f.captures.clone();
    let running = tokio::spawn(async move { service.select(captures, id, 0,0,2,2).await });
    f.worker.started.notified().await;
    let mut changed = f.cfg.clone();
    changed.action_items[0].enabled = false;
    assert!(f.service.check_current(&changed).is_err());
    f.worker.release.notify_one();
    assert_eq!(running.await.unwrap().unwrap().state, "failed");
    assert!(!f.note().exists());
}

#[tokio::test]
async fn uncertain_jobs_never_retry_or_edit_and_require_explicit_abandon() {
    let f = Fixture::new(true, false, false, false);
    let id = f.begin();
    {
        let mut slot = f.service.lock().unwrap();
        let job = ScreenshotService::job(&mut slot, &id).unwrap();
        job.dispatched = true;
        job.view.state = "uncertain".into();
        job.view.busy = true;
    }
    assert!(f.service.cancel(&id).is_err());
    {
        let mut slot = f.service.lock().unwrap();
        ScreenshotService::job(&mut slot, &id).unwrap().view.busy = false;
    }
    assert!(f.service.clone().retry(f.captures.clone(), id.clone()).await.is_err());
    assert!(f.service.clone().save(f.captures.clone(), id.clone(), Some("edited".into()), false).await.is_err());
    f.service.cancel(&id).unwrap();
    assert_eq!(f.service.view().unwrap().state, "cancelled");
    assert!(!f.service.view().unwrap().warnings.is_empty());
    f.begin();
}

#[tokio::test]
async fn successful_typeset_is_cached_when_later_preflight_fails_and_retry_keeps_same_id() {
    let mut f = Fixture::new(false, false, true, false);
    f.cfg.obsidian.as_mut().unwrap().create_if_missing = false;
    fs::write(f.note(), "before\n").unwrap();
    let id = f.begin();
    let service = f.service.clone();
    let captures = f.captures.clone();
    let task_id = id.clone();
    let running = tokio::spawn(async move { service.select(captures, task_id, 0,0,2,2).await });
    f.worker.started.notified().await;
    fs::remove_file(f.note()).unwrap();
    f.worker.release.notify_one();
    assert_eq!(running.await.unwrap().unwrap().state, "failed");
    fs::write(f.note(), "restored\n").unwrap();
    let saved = f.service.clone().retry(f.captures.clone(), id.clone()).await.unwrap();
    assert_eq!(saved.state, "written");
    assert_eq!(saved.task_id, id);
    assert_eq!(f.worker.ocr_calls.load(Ordering::SeqCst), 1);
    assert_eq!(f.worker.model_calls.load(Ordering::SeqCst), 1);
}

#[test]
fn invalid_references_never_begin_and_new_service_has_no_restart_replay() {
    let mut f = Fixture::new(true, false, false, false);
    f.cfg.screenshot.as_mut().unwrap().provider_id = Some("missing".into());
    assert!(validate_settings(&f.cfg).is_err());
    f.cfg.screenshot.as_mut().unwrap().provider_id = None;
    f.cfg.action_items[0].enabled = false;
    assert!(validate_settings(&f.cfg).is_err());
    assert!(ScreenshotService::new().view().is_err());
    assert!(ScreenshotService::new().check_current(&f.cfg).is_ok());
}

#[tokio::test]
async fn local_mode_needs_no_provider_and_never_calls_a_model() {
    let mut f = Fixture::new(false, false, false, false);
    f.cfg.screenshot.as_mut().unwrap().mode = ScreenshotMode::Local;
    f.cfg.ai_providers.clear(); f.cfg.default_provider_id = None;
    let id = f.begin();
    // An actual line fixture follows the same deterministic path as native output.
    {
        let mut slot = f.service.lock().unwrap();
        let job = ScreenshotService::job(&mut slot, &id).unwrap();
        job.document = Some(OcrDocument { text: "收入 12%".into(), lines: vec![crate::ocr::OcrLine {
            text: "收入 12%".into(), x: 0, y: 0, width: 2, height: 2, block: 1, paragraph: 1, confidence: Some(99.0) }] });
    }
    let saved = f.select(&id).await;
    assert_eq!(saved.state, "written");
    assert_eq!(f.worker.model_calls.load(Ordering::SeqCst), 0);
    assert!(!saved.can_save && !saved.can_save_raw);
    assert!(saved.raw_text.is_empty() && saved.formatted_text.is_empty());
    assert!(f.service.image(&id).is_err());
    assert!(fs::read_to_string(f.note()).unwrap().contains("本地排版"));
}

#[tokio::test]
async fn vision_is_one_request_no_local_ocr_and_cached_for_save() {
    let mut f = Fixture::new(true, true, false, false);
    { let shot = f.cfg.screenshot.as_mut().unwrap(); shot.mode = ScreenshotMode::Vision; }
    assert!(validate_settings(&f.cfg).is_err());
    f.cfg.screenshot.as_mut().unwrap().allow_image_upload = true;
    let id = f.begin();
    assert_eq!(f.select(&id).await.state, "failed");
    assert_eq!(f.worker.ocr_calls.load(Ordering::SeqCst), 0);
    let preview = f.service.clone().retry(f.captures.clone(), id.clone()).await.unwrap();
    assert_eq!(preview.state, "preview");
    assert!(preview.can_save && !preview.can_save_raw);
    assert!(preview.raw_text.is_empty());
    let saved = f.service.clone().save(f.captures.clone(), id.clone(), None, false).await.unwrap();
    assert_eq!(saved.state, "written");
    assert_eq!(f.worker.model_calls.load(Ordering::SeqCst), 2, "one failed request plus one explicit retry; save adds none");
    assert_eq!(f.worker.ocr_calls.load(Ordering::SeqCst), 0);
    assert!(fs::read_to_string(f.note()).unwrap().contains("视觉识别"));
}

#[tokio::test]
async fn dispatched_failure_exposes_retry_but_not_edit_or_raw_save() {
    let f = Fixture::new(true, false, false, false);
    let id = f.begin();
    {
        let mut slot = f.service.lock().unwrap();
        let job = ScreenshotService::job(&mut slot, &id).unwrap();
        job.dispatched = true; job.selected = true; job.view.state = "failed".into();
    }
    let view = f.service.view().unwrap();
    assert!(view.can_retry && view.dispatched);
    assert!(!view.can_save && !view.can_save_raw);
}
