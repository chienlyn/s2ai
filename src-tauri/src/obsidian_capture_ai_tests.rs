use super::*;
use crate::ai::AiProvider;
use serde_json::{json, Value};
use std::{
    fs,
    sync::atomic::{AtomicBool, AtomicU64, Ordering},
    thread::{self, JoinHandle},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tiny_http::{Header, Response, Server};

const TEXT: &str = "原文 {{never_expand}} 🙂\n\n- item\n```rust\nlet x = 1;\n```";
const SIMPLE_TEMPLATE: &str = "### LOCAL-STATIC\n{{概括原文}}\n### 原文\n{{text}}";

struct RecordedRequest {
    method: String,
    path: String,
    authorization: Option<String>,
    body: Value,
}

struct Reply {
    status: u16,
    body: String,
    delay: Duration,
}

impl Reply {
    fn json(body: Value) -> Self {
        Self {
            status: 200,
            body: body.to_string(),
            delay: Duration::ZERO,
        }
    }

    fn slots(slots: Value) -> Self {
        Self::json(json!({
            "choices": [{"finish_reason": "stop", "message": {"content": slots.to_string()}}]
        }))
    }

    fn ok() -> Self {
        Self::slots(json!({"slot0": "生成摘要 {{text}}"}))
    }
}

/// Every request is recorded, including unexpected duplicates. Drop stops and
/// joins even if the test panics; a missing request never blocks teardown.
struct MockModel {
    base_url: String,
    stop: Arc<AtomicBool>,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    worker: Option<JoinHandle<Result<(), String>>>,
}

impl MockModel {
    fn new(replies: Vec<Reply>) -> Self {
        let server = Server::http("127.0.0.1:0").unwrap();
        let addr = server.server_addr().to_ip().unwrap();
        assert!(addr.ip().is_loopback());
        let stop = Arc::new(AtomicBool::new(false));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let thread_stop = stop.clone();
        let thread_requests = requests.clone();
        let worker = thread::spawn(move || {
            let mut replies = replies.into_iter();
            while !thread_stop.load(Ordering::Acquire) {
                let Some(mut request) = server
                    .recv_timeout(Duration::from_millis(25))
                    .map_err(|e| e.to_string())?
                else {
                    continue;
                };
                let mut raw = String::new();
                request
                    .as_reader()
                    .read_to_string(&mut raw)
                    .map_err(|e| e.to_string())?;
                let body = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
                thread_requests.lock().unwrap().push(RecordedRequest {
                    method: request.method().as_str().into(),
                    path: request.url().into(),
                    authorization: request
                        .headers()
                        .iter()
                        .find(|header| header.field.equiv("Authorization"))
                        .map(|header| header.value.as_str().to_owned()),
                    body,
                });
                let reply = replies.next().unwrap_or(Reply {
                    status: 500,
                    body: "unexpected extra model call".into(),
                    delay: Duration::ZERO,
                });
                thread::sleep(reply.delay);
                let response = Response::from_string(reply.body)
                    .with_status_code(reply.status)
                    .with_header(Header::from_bytes("Content-Type", "application/json").unwrap());
                request.respond(response).map_err(|e| e.to_string())?;
            }
            Ok(())
        });
        Self {
            base_url: format!("http://{addr}/v1"),
            stop,
            requests,
            worker: Some(worker),
        }
    }

    fn provider(&self) -> AiProvider {
        AiProvider {
            id: "loopback-provider".into(),
            name: "Local test fixture".into(),
            base_url: self.base_url.clone(),
            // Do not inherit real API credentials from the test environment.
            api_key: Some("no-key".into()),
            model: "loopback-model".into(),
        }
    }

    fn join(&mut self) -> Result<(), String> {
        self.stop.store(true, Ordering::Release);
        match self.worker.take() {
            Some(worker) => worker
                .join()
                .map_err(|_| "mock worker panicked".to_string())?,
            None => Ok(()),
        }
    }

    fn verify(mut self, expected: usize) {
        self.join().unwrap();
        assert_eq!(self.requests.lock().unwrap().len(), expected);
    }
}

impl Drop for MockModel {
    fn drop(&mut self) {
        let _ = self.join();
    }
}

struct Fixture {
    base: PathBuf,
    cfg: AppConfig,
    actions: Arc<CaptureActions>,
}

impl Fixture {
    fn new(mock: &MockModel, template: &str) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let base = std::env::temp_dir().join(format!(
            "select2ai-capture-ai-{}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(base.join("vault")).unwrap();
        let provider = mock.provider();
        let cfg = AppConfig {
            obsidian: Some(ObsidianConfig {
                enabled: true,
                vault_path: base.join("vault").to_string_lossy().into_owned(),
                capture_note_path: "captures.md".into(),
                capture_format: CaptureFormat::Plain,
                include_timestamp: false,
                ..Default::default()
            }),
            action_items: serde_json::from_value(json!([{
                "id": "capture", "enabled": true,
                "obsidianCapture": {"ai": {"template": template}}
            }]))
            .unwrap(),
            default_provider_id: Some(provider.id.clone()),
            ai_providers: vec![provider],
            ..Default::default()
        };
        let actions = Arc::new(CaptureActions::new(base.join("app/writes.sqlite")));
        Self { base, cfg, actions }
    }

    fn target(&self) -> AiTarget {
        AiTarget::from(&self.cfg.ai_providers[0])
    }

    fn capture_mut(&mut self) -> &mut CaptureAction {
        self.cfg.action_items[0].obsidian_capture.as_mut().unwrap()
    }

    fn note(&self) -> PathBuf {
        self.base.join("vault/captures.md")
    }

    fn journal(&self) -> PathBuf {
        self.base.join("app/writes.sqlite")
    }

    fn assert_no_write(&self) {
        assert_eq!(fs::read_dir(self.base.join("vault")).unwrap().count(), 0);
        assert!(
            !self.journal().exists(),
            "generation failure touched the journal"
        );
        assert!(!self.base.join("app").exists());
    }

    async fn run(&self, id: &str, source: SourceMetadata) -> Result<WriteReceipt, String> {
        execute(
            &self.actions,
            self.cfg.clone(),
            id,
            TEXT,
            source,
            true,
            Some(self.target()),
        )
        .await
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.base) {
            if !thread::panicking() {
                panic!(
                    "cannot clean disposable vault {}: {error}",
                    self.base.display()
                );
            }
        }
    }
}

async fn execute(
    actions: &Arc<CaptureActions>,
    cfg: AppConfig,
    id: &str,
    text: &str,
    source: SourceMetadata,
    allow_ai: bool,
    target: Option<AiTarget>,
) -> Result<WriteReceipt, String> {
    tokio::time::timeout(
        Duration::from_secs(15),
        actions.clone().execute_async(
            cfg,
            "capture".into(),
            id.into(),
            text.into(),
            source,
            allow_ai,
            target,
        ),
    )
    .await
    .expect("capture pipeline exceeded the loopback test deadline")
}

fn quote(text: &str) -> String {
    text.lines()
        .map(|line| format!("> {line}"))
        .collect::<Vec<_>>()
        .join("\n")
}

#[tokio::test]
async fn provider_without_api_key_sends_no_authorization_header() {
    let mock = MockModel::new(vec![Reply::ok()]);
    let mut f = Fixture::new(&mock, SIMPLE_TEMPLATE);
    f.cfg.ai_providers[0].api_key = None;
    assert_eq!(
        f.run("no-key", SourceMetadata::default())
            .await
            .unwrap()
            .status,
        WriteStatus::Written
    );
    {
        let requests = mock.requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].authorization, None);
    }
    mock.verify(1);
}

#[tokio::test]
async fn provider_with_explicit_api_key_sends_its_bearer_token() {
    let mock = MockModel::new(vec![Reply::ok()]);
    let mut f = Fixture::new(&mock, SIMPLE_TEMPLATE);
    f.cfg.ai_providers[0].api_key = Some("synthetic-loopback-fixture-token".into());
    assert_eq!(
        f.run("explicit-key", SourceMetadata::default())
            .await
            .unwrap()
            .status,
        WriteStatus::Written
    );
    {
        let requests = mock.requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(
            requests[0].authorization.as_deref(),
            Some("Bearer synthetic-loopback-fixture-token")
        );
    }
    mock.verify(1);
}

#[tokio::test]
async fn http_success_keeps_structure_and_metadata_local_and_retries_without_model_calls() {
    let mock = MockModel::new(vec![Reply::slots(json!({
        "slot0": "第一摘要 {{text}}", "slot1": "第二摘要"
    }))]);
    let template = "### PRIVATE-STATIC-STRUCTURE\n{{概括原文}}\n{{概括原文}}\n### 原文\n{{text}}\n{{title}}\n{{url}}\n{{source}}\n{{timestamp}}";
    let mut f = Fixture::new(&mock, template);
    f.capture_mut().collapsed = true;
    // The callout fallback is independent of local {{title}} substitution.
    f.cfg.obsidian.as_mut().unwrap().include_source_title = false;
    let snapshot = Snapshot {
        selected_text: TEXT.into(),
        context_text: "PRIVATE-FULL-DOCUMENT-CONTEXT".into(),
        title: "PRIVATE-SOURCE-TITLE".into(),
        url: "https://source.invalid/private-metadata".into(),
        source: "PRIVATE-SOURCE-APPLICATION".into(),
    };
    let source = source_for_text(TEXT, TEXT, Some(&snapshot), &SourceMetadata::default());
    let first = f.run("orig", source).await.unwrap();
    assert_eq!(first.request_id, "orig");
    assert_eq!(first.status, WriteStatus::Written);
    assert_eq!(first.relative_path, "captures.md");
    let before = fs::read(f.note()).unwrap();
    let note = String::from_utf8(before.clone())
        .unwrap()
        .replace("\r\n", "\n");
    assert!(note.starts_with("> [!note]- AI 整理\n"), "{note}");
    assert_eq!(note.matches("> [!note]").count(), 1);
    assert!(
        note.contains(&quote(TEXT)),
        "original source was not preserved: {note}"
    );
    assert!(note.contains("> 第一摘要 {{text}}\n> 第二摘要"));
    assert!(note.contains("> ### PRIVATE-STATIC-STRUCTURE"));
    for local in [&snapshot.title, &snapshot.url, &snapshot.source] {
        assert!(note.contains(local));
    }
    let timestamp = {
        let jobs = f.actions.jobs.lock().unwrap();
        let job = &jobs["orig"];
        assert!(job.rendered);
        assert_eq!(job.original_text, TEXT);
        assert_eq!(job.config.capture_format, CaptureFormat::Quote);
        assert_eq!(job.request.request_id, "orig");
        job.request.captured_at.clone().unwrap()
    };
    assert!(note.contains(&format!("> {timestamp}")));
    {
        let requests = mock.requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        let request = &requests[0];
        assert_eq!(request.method, "POST");
        assert_eq!(request.path, "/v1/chat/completions");
        assert_eq!(request.body["model"], "loopback-model");
        assert_eq!(request.body["stream"], false);
        let messages = request.body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["role"], "system");
        assert_eq!(messages[1]["role"], "user");
        let sent: Value = serde_json::from_str(messages[1]["content"].as_str().unwrap()).unwrap();
        assert_eq!(
            sent,
            json!({
                "selectedText": TEXT,
                "tasks": {"slot0": "概括原文", "slot1": "概括原文"}
            })
        );
        let wire = request.body.to_string();
        for forbidden in [
            snapshot.context_text.as_str(),
            snapshot.title.as_str(),
            snapshot.url.as_str(),
            snapshot.source.as_str(),
            "PRIVATE-STATIC-STRUCTURE",
            "### 原文",
            f.cfg.obsidian.as_ref().unwrap().vault_path.as_str(),
            timestamp.as_str(),
        ] {
            assert!(!wire.contains(forbidden), "leaked local data: {forbidden}");
        }
    }
    let retry = f.run("orig", SourceMetadata::default()).await.unwrap();
    assert_eq!(retry.status, WriteStatus::AlreadyWritten);
    assert_eq!(retry.request_id, "orig");
    assert_eq!(retry.absolute_path, first.absolute_path);
    assert_eq!(fs::read(f.note()).unwrap(), before);
    mock.verify(1);
}

#[tokio::test]
async fn invalid_http_or_model_results_never_write_and_manual_retry_regenerates() {
    let cases = vec![
        (
            "http",
            Reply {
                status: 503,
                body: "unavailable".into(),
                delay: Duration::ZERO,
            },
        ),
        (
            "envelope-json",
            Reply {
                status: 200,
                body: "not JSON".into(),
                delay: Duration::ZERO,
            },
        ),
        ("missing-choice", Reply::json(json!({"choices": []}))),
        (
            "malformed-slots",
            Reply::json(json!({"choices": [{
                "finish_reason": "stop", "message": {"content": "not JSON"}
            }]})),
        ),
        ("missing-slot", Reply::slots(json!({}))),
        ("wrong-slot", Reply::slots(json!({"slot9": "wrong"}))),
        ("empty-slot", Reply::slots(json!({"slot0": "  "}))),
        (
            "extra-slot",
            Reply::slots(json!({"slot0": "ok", "slot1": "extra"})),
        ),
        ("non-string-slot", Reply::slots(json!({"slot0": 42}))),
        (
            "length",
            Reply::json(json!({"choices": [{
                "finish_reason": "length", "message": {"content": "{\"slot0\":\"partial\"}"}
            }]})),
        ),
        (
            "tool-call",
            Reply::json(json!({"choices": [{
                "finish_reason": "stop", "message": {
                    "content": "{\"slot0\":\"not accepted\"}",
                    "tool_calls": [{"id": "tool", "type": "function"}]
                }
            }]})),
        ),
        (
            "empty-tool-calls",
            Reply::json(json!({"choices": [{
                "finish_reason": "stop", "message": {
                    "content": "{\"slot0\":\"not accepted\"}", "tool_calls": []
                }
            }]})),
        ),
        (
            "null-content",
            Reply::json(json!({"choices": [{
                "finish_reason": "stop", "message": {"content": null}
            }]})),
        ),
    ];
    for (case, bad_reply) in cases {
        let mock = MockModel::new(vec![bad_reply, Reply::ok()]);
        let f = Fixture::new(&mock, SIMPLE_TEMPLATE);
        assert!(
            f.run(case, SourceMetadata::default()).await.is_err(),
            "accepted {case}"
        );
        f.assert_no_write();
        assert!(
            f.actions.finish(case).is_err(),
            "unfinished output could be written: {case}"
        );
        assert!(!f.actions.jobs.lock().unwrap()[case].rendered);
        assert!(f.actions.note_uri(case).is_err());
        let receipt = f.run(case, SourceMetadata::default()).await.unwrap();
        assert_eq!(receipt.status, WriteStatus::Written, "{case}");
        let before = fs::read(f.note()).unwrap();
        assert_eq!(
            f.run(case, SourceMetadata::default()).await.unwrap().status,
            WriteStatus::AlreadyWritten,
            "{case}"
        );
        assert_eq!(fs::read(f.note()).unwrap(), before);
        mock.verify(2);
    }
}

#[tokio::test]
async fn concurrent_same_request_is_serialized_to_one_model_call_and_one_append() {
    let mut reply = Reply::ok();
    reply.delay = Duration::from_millis(100);
    let mock = MockModel::new(vec![reply]);
    let f = Fixture::new(&mock, SIMPLE_TEMPLATE);
    let (a, b) = tokio::join!(
        f.run("orig", SourceMetadata::default()),
        f.run("orig", SourceMetadata::default())
    );
    let a = a.unwrap();
    let b = b.unwrap();
    assert!(matches!(
        (a.status, b.status),
        (WriteStatus::Written, WriteStatus::AlreadyWritten)
            | (WriteStatus::AlreadyWritten, WriteStatus::Written)
    ));
    assert_eq!(a.absolute_path, b.absolute_path);
    assert_eq!(a.request_id, "orig");
    assert_eq!(b.request_id, "orig");
    let note = fs::read_to_string(f.note()).unwrap();
    assert_eq!(note.matches("生成摘要 {{text}}").count(), 1);
    assert_eq!(note.matches("[!note]").count(), 1);
    assert_eq!(f.actions.jobs.lock().unwrap().len(), 1);
    mock.verify(1);
}

#[tokio::test]
async fn rendered_result_survives_write_failure_and_retry_without_regeneration() {
    let mock = MockModel::new(vec![Reply::ok()]);
    let mut f = Fixture::new(&mock, SIMPLE_TEMPLATE);
    // A directory at the DB path fails deterministically after generation, before
    // note creation, without relying on Windows ACLs or timing a file lock.
    fs::create_dir_all(f.journal()).unwrap();
    let error = f.run("orig", SourceMetadata::default()).await.unwrap_err();
    assert!(error.contains("回执"), "{error}");
    assert!(!f.note().exists());
    let (cached, timestamp) = {
        let jobs = f.actions.jobs.lock().unwrap();
        let job = &jobs["orig"];
        assert!(job.rendered);
        assert!(job.receipt.is_none());
        (job.request.text.clone(), job.request.captured_at.clone())
    };
    assert!(cached.contains("生成摘要 {{text}}"));
    fs::remove_dir(f.journal()).unwrap();
    f.capture_mut().ai.as_mut().unwrap().template = "CHANGED-STATIC {{改写}}".into();
    f.cfg.obsidian.as_mut().unwrap().capture_note_path = "changed.md".into();
    let receipt = f
        .run(
            "orig",
            SourceMetadata {
                title: "CHANGED-SOURCE".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(receipt.status, WriteStatus::Written);
    assert_eq!(receipt.relative_path, "captures.md");
    let before = fs::read(f.note()).unwrap();
    let note = String::from_utf8(before.clone())
        .unwrap()
        .replace("\r\n", "\n");
    assert!(note.contains(&quote(&cached)));
    assert!(!note.contains("CHANGED-STATIC") && !note.contains("CHANGED-SOURCE"));
    assert!(!f.base.join("vault/changed.md").exists());
    {
        let jobs = f.actions.jobs.lock().unwrap();
        assert_eq!(jobs["orig"].request.text, cached);
        assert_eq!(jobs["orig"].request.captured_at, timestamp);
    }
    assert_eq!(
        f.run("orig", SourceMetadata::default())
            .await
            .unwrap()
            .status,
        WriteStatus::AlreadyWritten
    );
    assert_eq!(fs::read(f.note()).unwrap(), before);
    mock.verify(1);
}

#[tokio::test]
async fn failed_preflight_freezes_provider_template_target_source_and_destination() {
    let old = MockModel::new(vec![Reply::ok()]);
    let changed = MockModel::new(vec![]);
    let mut f = Fixture::new(
        &old,
        "OLD-STATIC\n{{概括原文}}\n{{text}}\n{{title}}\n{{timestamp}}",
    );
    f.cfg.obsidian.as_mut().unwrap().create_if_missing = false;
    let original_target = f.target();
    let source = SourceMetadata {
        title: "OLD-SOURCE".into(),
        ..Default::default()
    };
    // prepare inserts the frozen job before this preflight failure, without HTTP.
    assert!(f
        .actions
        .prepare(
            &f.cfg,
            "capture",
            "orig",
            TEXT,
            source,
            true,
            Some(&original_target)
        )
        .is_err());
    f.assert_no_write();
    let timestamp = {
        let jobs = f.actions.jobs.lock().unwrap();
        let work: &AiWork = jobs["orig"].ai.as_ref().unwrap();
        assert_eq!(work.provider.base_url, old.base_url);
        assert_eq!(work.text, TEXT);
        work.timestamp.clone()
    };
    f.cfg.ai_providers[0].base_url = changed.base_url.clone();
    f.cfg.ai_providers[0].model = "changed-model".into();
    f.capture_mut().ai.as_mut().unwrap().template = "NEW-STATIC {{不同指令}}".into();
    f.capture_mut().collapsed = true;
    f.cfg.obsidian.as_mut().unwrap().capture_note_path = "changed.md".into();
    assert!(
        f.run("orig", SourceMetadata::default()).await.is_err(),
        "new consent must not replace frozen consent"
    );
    f.assert_no_write();
    fs::write(f.note(), "Existing original note\n").unwrap();
    let receipt = execute(
        &f.actions,
        f.cfg.clone(),
        "orig",
        TEXT,
        SourceMetadata {
            title: "NEW-SOURCE".into(),
            ..Default::default()
        },
        true,
        Some(original_target),
    )
    .await
    .unwrap();
    assert_eq!(receipt.relative_path, "captures.md");
    let note = fs::read_to_string(f.note()).unwrap();
    assert!(note.contains("OLD-STATIC") && note.contains("OLD-SOURCE"));
    assert!(note.contains(&timestamp));
    assert!(note.contains("> [!note] OLD-SOURCE"));
    assert!(!note.contains("NEW-STATIC") && !note.contains("NEW-SOURCE"));
    assert!(!note.contains("[!note]-"));
    assert!(!f.base.join("vault/changed.md").exists());
    {
        let requests = old.requests.lock().unwrap();
        assert_eq!(requests[0].body["model"], "loopback-model");
        let user: Value =
            serde_json::from_str(requests[0].body["messages"][1]["content"].as_str().unwrap())
                .unwrap();
        assert_eq!(
            user,
            json!({"selectedText": TEXT, "tasks": {"slot0": "概括原文"}})
        );
    }
    old.verify(1);
    changed.verify(0);
}

#[tokio::test]
async fn consent_requires_allow_ai_and_exact_provider_endpoint_and_model_without_network() {
    let mock = MockModel::new(vec![]);
    let f = Fixture::new(&mock, SIMPLE_TEMPLATE);
    let target = f.target();
    let mut wrong_id = target.clone();
    wrong_id.provider_id = "different-provider".into();
    let mut wrong_url = target.clone();
    wrong_url.base_url.push('/');
    let mut wrong_model = target.clone();
    wrong_model.model = "different-model".into();
    for (id, allow, consent) in [
        ("not-allowed", false, Some(target.clone())),
        ("no-consent", false, None),
        ("missing-target", true, None),
        ("wrong-id", true, Some(wrong_id)),
        ("wrong-url", true, Some(wrong_url)),
        ("wrong-model", true, Some(wrong_model)),
    ] {
        assert!(
            execute(
                &f.actions,
                f.cfg.clone(),
                id,
                TEXT,
                SourceMetadata::default(),
                allow,
                consent
            )
            .await
            .is_err(),
            "accepted {id}"
        );
        f.assert_no_write();
    }
    assert!(f.actions.jobs.lock().unwrap().is_empty());
    mock.verify(0);
}

#[tokio::test]
async fn switching_local_and_ai_modes_cannot_reinterpret_an_existing_request() {
    let mock = MockModel::new(vec![]);
    let f = Fixture::new(&mock, SIMPLE_TEMPLATE);
    let mut local = f.cfg.clone();
    local.action_items[0].obsidian_capture.as_mut().unwrap().ai = None;
    assert!(f
        .actions
        .prepare(
            &local,
            "capture",
            "local-orig",
            TEXT,
            SourceMetadata::default(),
            false,
            None
        )
        .unwrap()
        .is_none());
    assert!(f
        .run("local-orig", SourceMetadata::default())
        .await
        .is_err());
    assert!(execute(
        &f.actions,
        f.cfg.clone(),
        "local-orig",
        TEXT,
        SourceMetadata::default(),
        false,
        None
    )
    .await
    .is_err());
    let target = f.target();
    assert!(f
        .actions
        .prepare(
            &f.cfg,
            "capture",
            "ai-orig",
            TEXT,
            SourceMetadata::default(),
            true,
            Some(&target)
        )
        .unwrap()
        .is_some());
    assert!(execute(
        &f.actions,
        local.clone(),
        "ai-orig",
        TEXT,
        SourceMetadata::default(),
        false,
        None
    )
    .await
    .is_err());
    assert!(execute(
        &f.actions,
        local,
        "ai-orig",
        TEXT,
        SourceMetadata::default(),
        true,
        Some(target)
    )
    .await
    .is_err());
    f.assert_no_write();
    mock.verify(0);
}

#[tokio::test]
async fn frozen_request_rejects_changed_text_or_action_before_any_model_call() {
    let mock = MockModel::new(vec![]);
    let mut f = Fixture::new(&mock, SIMPLE_TEMPLATE);
    let target = f.target();
    f.actions
        .prepare(
            &f.cfg,
            "capture",
            "orig",
            TEXT,
            SourceMetadata::default(),
            true,
            Some(&target),
        )
        .unwrap();
    assert!(execute(
        &f.actions,
        f.cfg.clone(),
        "orig",
        "different selection",
        SourceMetadata::default(),
        true,
        Some(target.clone())
    )
    .await
    .is_err());
    let mut other = f.cfg.action_items[0].clone();
    other.id = "other".into();
    f.cfg.action_items.push(other);
    assert!(f
        .actions
        .prepare(
            &f.cfg,
            "other",
            "orig",
            TEXT,
            SourceMetadata::default(),
            true,
            Some(&target)
        )
        .is_err());
    f.assert_no_write();
    mock.verify(0);
}

#[tokio::test]
async fn explicit_action_provider_overrides_default_without_contacting_default() {
    let selected = MockModel::new(vec![Reply::ok()]);
    let default = MockModel::new(vec![]);
    let mut f = Fixture::new(&selected, SIMPLE_TEMPLATE);
    let target = f.target();
    f.capture_mut().ai.as_mut().unwrap().provider_id = Some(target.provider_id.clone());
    let mut default_provider = default.provider();
    default_provider.id = "unused-default".into();
    f.cfg.default_provider_id = Some(default_provider.id.clone());
    f.cfg.ai_providers.push(default_provider);
    assert_eq!(
        f.run("orig", SourceMetadata::default())
            .await
            .unwrap()
            .status,
        WriteStatus::Written
    );
    selected.verify(1);
    default.verify(0);
}

#[test]
fn malformed_ai_action_config_is_rejected_instead_of_using_legacy_template_syntax() {
    for capture in [
        json!({"ai": true}),
        json!({"ai": {}}),
        json!({"ai": {"template": 7}}),
        json!({"ai": {"template": "{{summary}}", "providerId": 7}}),
        json!({"ai": {"template": "{{summary}}", "prompt": "legacy"}}),
        json!({"ai": {"template": "{{summary}}"}, "collapsed": "yes"}),
        json!({"ai": {"template": "{{summary}}"}, "unknown": true}),
    ] {
        assert!(
            serde_json::from_value::<ActionItem>(json!({"id": "bad", "obsidianCapture": capture}))
                .is_err(),
            "accepted malformed capture: {capture}"
        );
    }
    for template in [
        "",
        "{{text}} {{title}} {{url}} {{source}} {{timestamp}}",
        "{{}}",
        "{{\"\"}}",
        "{{summary",
        "}} {{summary}}",
        "{{a{{b}}",
        "{{summary}}\0",
    ] {
        let item: ActionItem = serde_json::from_value(
            json!({"id": "bad", "obsidianCapture": {"ai": {"template": template}}}),
        )
        .unwrap();
        assert!(
            validate_action(&item).is_err(),
            "accepted template: {template:?}"
        );
    }
    for provider_id in ["", "  "] {
        let item: ActionItem = serde_json::from_value(json!({"id": "bad", "obsidianCapture": {"ai": {"template": "{{summary}}", "providerId": provider_id}}})).unwrap();
        assert!(validate_action(&item).is_err());
    }
    let item: ActionItem = serde_json::from_value(json!({"id": "valid", "obsidianCapture": {"collapsed": true, "ai": {"template": "# Heading\n{{\"概括原文\"}}\n{{text}}"}}})).unwrap();
    validate_action(&item).unwrap();
}

#[tokio::test]
async fn missing_or_invalid_provider_config_is_rejected_without_network_or_journal() {
    let mock = MockModel::new(vec![]);
    let f = Fixture::new(&mock, SIMPLE_TEMPLATE);
    let mut configs = Vec::new();
    let mut no_default = f.cfg.clone();
    no_default.default_provider_id = None;
    configs.push(no_default);
    let mut missing = f.cfg.clone();
    missing.ai_providers.clear();
    configs.push(missing);
    let mut unknown = f.cfg.clone();
    unknown.action_items[0]
        .obsidian_capture
        .as_mut()
        .unwrap()
        .ai
        .as_mut()
        .unwrap()
        .provider_id = Some("unknown".into());
    configs.push(unknown);
    // All rejected endpoints remain loopback; even a validation regression must
    // not make a test contact an external model or another machine.
    for suffix in ["?secret=private", "#fragment"] {
        let mut cfg = f.cfg.clone();
        cfg.ai_providers[0].base_url.push_str(suffix);
        configs.push(cfg);
    }
    let mut credentials = f.cfg.clone();
    credentials.ai_providers[0].base_url =
        mock.base_url.replace("http://", "http://user:password@");
    configs.push(credentials);
    let mut empty_model = f.cfg.clone();
    empty_model.ai_providers[0].model = "  ".into();
    configs.push(empty_model);
    for (i, cfg) in configs.into_iter().enumerate() {
        let target = cfg.ai_providers.first().map(AiTarget::from);
        assert!(execute(
            &f.actions,
            cfg,
            &format!("bad-provider-{i}"),
            TEXT,
            SourceMetadata::default(),
            true,
            target
        )
        .await
        .is_err());
        f.assert_no_write();
    }
    assert!(f.actions.jobs.lock().unwrap().is_empty());
    mock.verify(0);
}

#[tokio::test]
async fn slow_ai_does_not_block_unrelated_plain_capture() {
    let mut reply = Reply::ok(); reply.delay = Duration::from_millis(1000);
    let mock = MockModel::new(vec![reply]);
    let f = Fixture::new(&mock, SIMPLE_TEMPLATE);
    let actions = f.actions.clone(); let cfg = f.cfg.clone(); let target = f.target();
    let slow = tokio::spawn(async move { execute(&actions, cfg, "slow-ai", TEXT, SourceMetadata::default(), true, Some(target)).await });
    tokio::time::timeout(Duration::from_secs(3), async {
        while mock.requests.lock().unwrap().is_empty() { tokio::time::sleep(Duration::from_millis(5)).await; }
    }).await.unwrap();
    let mut plain = f.cfg.clone(); plain.action_items[0].obsidian_capture.as_mut().unwrap().ai = None;
    let receipt = tokio::time::timeout(Duration::from_millis(500), execute(&f.actions, plain, "plain-fast", "plain immediate", SourceMetadata::default(), false, None))
        .await.expect("plain capture must not wait for slow model").unwrap();
    assert_eq!(receipt.status, WriteStatus::Written);
    assert!(!slow.is_finished());
    assert_eq!(slow.await.unwrap().unwrap().status, WriteStatus::Written);
    let note = fs::read_to_string(f.note()).unwrap(); assert!(note.contains("plain immediate") && note.contains("生成摘要"));
    mock.verify(1);
}

#[tokio::test]
async fn generated_callout_title_uses_same_request_and_retry_cache() {
    let mock = MockModel::new(vec![Reply::slots(json!({"slot0":"摘要正文","title_slot0":"内容标题 12.5%"}))]);
    let mut f = Fixture::new(&mock, SIMPLE_TEMPLATE);
    f.capture_mut().ai.as_mut().unwrap().title_template = Some("{{A succinct title for the following content}}".into());
    let source = SourceMetadata { title: "Home / X - Google Chrome".into(), url: "https://example.test/source".into(), ..Default::default() };
    assert_eq!(f.run("title-shared", source.clone()).await.unwrap().status, WriteStatus::Written);
    let before = fs::read(f.note()).unwrap();
    assert_eq!(f.run("title-shared", source).await.unwrap().status, WriteStatus::AlreadyWritten);
    assert_eq!(fs::read(f.note()).unwrap(), before);
    let note = String::from_utf8(before).unwrap();
    assert!(note.contains("> [!note] 内容标题 12.5%"));
    assert!(note.contains("Home / X - Google Chrome"));
    let requests = mock.requests.lock().unwrap();
    let payload: Value = serde_json::from_str(requests[0].body["messages"][1]["content"].as_str().unwrap()).unwrap();
    assert_eq!(payload["tasks"].as_object().unwrap().len(), 2);
    assert!(!payload.to_string().contains("Google Chrome"));
    drop(requests); mock.verify(1);
}
