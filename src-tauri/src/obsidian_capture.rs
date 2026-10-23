//! Selection capture actions append notes, never enter conversation backends.
//! Freeze source/config/target on first use; retries keep that exact request.
use crate::{
    ai::{ActionItem, AppConfig},
    context::Snapshot,
    obsidian::{CaptureFormat, ObsidianConfig},
    obsidian_template::{AiTarget, CaptureAi, Template},
    obsidian_write::{
        self, CaptureRequest, CaptureWriter, SourceMetadata, WriteReceipt, WriteStatus,
    },
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Instant,
};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureAction {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<CaptureFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub create_if_missing: Option<bool>,
    #[serde(default)]
    pub collapsed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai: Option<CaptureAi>,
}

pub fn validate_action(item: &ActionItem) -> Result<(), String> {
    if let Some(capture) = &item.obsidian_capture {
        if item.prompt.is_some()
            || item.search_engine.is_some()
            || item.freeform
            || item.pi.is_some()
            || item.opencode.is_some()
            || item.cli.is_some()
            || item.mcp_answer.is_some()
            || item.mcp_retrieval.is_some()
            || !item.mcp_server_ids.is_empty()
        {
            return Err(format!(
                "“{}”为 Obsidian 摘录动作，不能同时配置会话提示词、MCP、CLI、搜索或自由指令；AI 整理请使用摘录内的 AI 模板",
                item.name
            ));
        }
        if let Some(path) = &capture.note_path {
            obsidian_write::validate_relative(path, true)?;
        }
        if let Some(ai) = &capture.ai {
            Template::parse_with_title(&ai.template, ai.title_template.as_deref())?;
            if ai
                .provider_id
                .as_ref()
                .is_some_and(|id| id.trim().is_empty())
            {
                return Err("AI providerId 不能为空，请删除字段以继承默认提供商".into());
            }
        }
    }
    Ok(())
}

pub fn validate_dispatch(item: &ActionItem, capture_request: bool) -> Result<(), String> {
    validate_action(item)?;
    if capture_request && item.obsidian_capture.is_none() {
        return Err(
            "摘录动作类型已改变；原请求不能转为 AI 执行，请核对笔记后明确开始新动作".into(),
        );
    }
    Ok(())
}

pub fn validate_chat_context(
    cfg: &AppConfig,
    context: Option<&crate::ai::ActionContext>,
) -> Result<(), String> {
    if context.is_some_and(|ctx| {
        ctx.action_snapshot
            .as_ref()
            .is_some_and(|a| a.obsidian_capture.is_some())
            || ctx.action_id.as_ref().is_some_and(|id| {
                cfg.action_items
                    .iter()
                    .any(|a| &a.id == id && a.obsidian_capture.is_some())
            })
    }) {
        return Err("Obsidian 摘录不能作为 AI 会话执行，请使用划词工具栏".into());
    }
    Ok(())
}

pub fn effective_config(cfg: &AppConfig, item: &ActionItem) -> Result<ObsidianConfig, String> {
    validate_action(item)?;
    let capture = item
        .obsidian_capture
        .as_ref()
        .ok_or("不是 Obsidian 摘录动作")?;
    let mut ob = cfg
        .obsidian
        .clone()
        .filter(|o| o.enabled)
        .ok_or("请先在设置 → Obsidian 中启用并保存 vault 配置")?;
    if let Some(path) = &capture.note_path {
        ob.capture_note_path = path.clone();
    }
    if let Some(format) = capture.format {
        ob.capture_format = format;
    }
    if let Some(create) = capture.create_if_missing {
        ob.create_if_missing = create;
    }
    obsidian_write::validate_settings(&ob)?;
    Ok(ob)
}

/// Metadata is captured before focus moves to the toolbar. An arbitrary IPC text
/// must never inherit a different selection's title/URL or the toolbar's title.
pub fn source_for_text(
    text: &str,
    captured_text: &str,
    snapshot: Option<&Snapshot>,
    fallback: &SourceMetadata,
) -> SourceMetadata {
    if text != captured_text {
        return SourceMetadata::default();
    }
    snapshot
        .filter(|s| s.selected_text == captured_text)
        .map(|s| SourceMetadata {
            title: s.title.clone(),
            url: s.url.clone(),
            source: s.source.clone(),
        })
        .unwrap_or_else(|| fallback.clone())
}

#[derive(Clone)]
struct AiWork {
    provider: crate::ai::AiProvider,
    template: Template,
    text: String,
    source: SourceMetadata,
    timestamp: String,
}
struct FrozenCapture {
    action_id: String,
    original_text: String,
    config: ObsidianConfig,
    request: CaptureRequest,
    ai: Option<AiWork>,
    rendered: bool,
    created: Instant,
    receipt: Option<WriteReceipt>,
}

pub struct CaptureActions {
    writer: CaptureWriter,
    jobs: Mutex<HashMap<String, FrozenCapture>>,
    // Same request is single-flight; unrelated plain captures never wait for HTTP.
    pipelines: Mutex<HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>>,
}
impl CaptureActions {
    pub fn new(journal_path: PathBuf) -> Self {
        Self {
            writer: CaptureWriter::new(journal_path),
            jobs: Mutex::new(HashMap::new()),
            pipelines: Mutex::new(HashMap::new()),
        }
    }

    fn pipeline(&self, id: &str) -> Result<std::sync::Arc<tokio::sync::Mutex<()>>, String> {
        let mut pipelines = self.pipelines.lock().map_err(|_| "摘录服务不可用")?;
        pipelines.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = pipelines.get(id).and_then(std::sync::Weak::upgrade) { return Ok(lock); }
        let lock = std::sync::Arc::new(tokio::sync::Mutex::new(()));
        pipelines.insert(id.into(), std::sync::Arc::downgrade(&lock));
        Ok(lock)
    }

    pub async fn execute_async(
        self: Arc<Self>,
        cfg: AppConfig,
        action_id: String,
        request_id: String,
        text: String,
        source: SourceMetadata,
        allow_ai: bool,
        ai_target: Option<AiTarget>,
    ) -> Result<WriteReceipt, String> {
        let pipeline = self.pipeline(&request_id)?;
        let _guard = pipeline.lock().await;
        let service = self.clone();
        let id = request_id.clone();
        let work = tauri::async_runtime::spawn_blocking(move || {
            service.prepare(
                &cfg,
                &action_id,
                &id,
                &text,
                source,
                allow_ai,
                ai_target.as_ref(),
            )
        })
        .await
        .map_err(|e| e.to_string())??;
        if let Some(work) = work {
            let response = work.template.generate(&work.provider, &work.text).await?;
            let rendered =
                work.template
                    .render(&response, &work.text, &work.source, &work.timestamp)?;
            let title = work.template.render_title(&response, &work.text, &work.source, &work.timestamp)?;
            self.cache_rendered_with_title(&request_id, rendered, title)?;
        }
        let service = self.clone();
        tauri::async_runtime::spawn_blocking(move || service.finish(&request_id))
            .await
            .map_err(|e| e.to_string())?
    }

    /// Screenshot jobs preflight before their first model call and keep that
    /// destination through the optional action-template model and final write.
    pub async fn execute_bound_async(
        self: Arc<Self>,
        cfg: AppConfig,
        action_id: String,
        request_id: String,
        text: String,
        source: SourceMetadata,
        allow_ai: bool,
        ai_target: Option<AiTarget>,
        expected_path: PathBuf,
    ) -> Result<WriteReceipt, String> {
        let pipeline = self.pipeline(&request_id)?;
        let _guard = pipeline.lock().await;
        let service = self.clone();
        let id = request_id.clone();
        let work = tauri::async_runtime::spawn_blocking(move || {
            let work = service.prepare(&cfg, &action_id, &id, &text, source, allow_ai, ai_target.as_ref())?;
            let jobs = service.jobs.lock().map_err(|_| "摘录服务不可用")?;
            let job = jobs.get(&id).ok_or("摘录请求已过期")?;
            if job.request.expected_absolute_path.as_ref() != Some(&expected_path) {
                return Err("截图确认的目标路径已改变；未发送动作 AI 请求或写入".into());
            }
            Ok::<_, String>(work)
        }).await.map_err(|e| e.to_string())??;
        if let Some(work) = work {
            let response = work.template.generate(&work.provider, &work.text).await?;
            let rendered = work.template.render(&response, &work.text, &work.source, &work.timestamp)?;
            let title = work.template.render_title(&response, &work.text, &work.source, &work.timestamp)?;
            self.cache_rendered_with_title(&request_id, rendered, title)?;
        }
        let service = self.clone();
        tauri::async_runtime::spawn_blocking(move || service.finish(&request_id))
            .await.map_err(|e| e.to_string())?
    }

    #[cfg(test)]
    fn execute(
        &self,
        cfg: &AppConfig,
        action_id: &str,
        request_id: &str,
        text: &str,
        source: SourceMetadata,
    ) -> Result<WriteReceipt, String> {
        self.prepare(cfg, action_id, request_id, text, source, false, None)?;
        self.finish(request_id)
    }

    fn prepare(
        &self,
        cfg: &AppConfig,
        action_id: &str,
        request_id: &str,
        text: &str,
        source: SourceMetadata,
        allow_ai: bool,
        ai_target: Option<&AiTarget>,
    ) -> Result<Option<AiWork>, String> {
        let item = cfg
            .action_items
            .iter()
            .find(|a| a.id == action_id && a.enabled)
            .ok_or("摘录动作已停用或删除")?;
        let mut current = effective_config(cfg, item)?;
        let capture = item.obsidian_capture.as_ref().unwrap();
        if capture.ai.is_some() != allow_ai {
            return Err("摘录模式已改变或尚未确认 AI 发送；请核对笔记并明确开始新摘录".into());
        }
        let mut jobs = self
            .jobs
            .lock()
            .map_err(|_| "摘录服务不可用，请检查笔记后重启")?;
        if let Some(job) = jobs.get(request_id) {
            if job.action_id != action_id || job.original_text != text {
                return Err("请求 ID 已用于不同选区或动作，未写入".into());
            }
            if job.ai.is_some() != capture.ai.is_some() {
                return Err("摘录模式已改变；原请求不会转为 AI 发送或原文写入".into());
            }
            if let Some(work) = &job.ai {
                if ai_target != Some(&AiTarget::from(&work.provider)) {
                    return Err("AI 确认目标与原请求不同；未发送，请明确开始新摘录".into());
                }
            }
        } else {
            let timestamp = chrono::Local::now()
                .format("%Y-%m-%d %H:%M:%S %:z")
                .to_string();
            let ai = if let Some(ai) = &capture.ai {
                let provider_id = ai
                    .provider_id
                    .as_ref()
                    .or(cfg.default_provider_id.as_ref())
                    .ok_or("请在 AI 端点中选择默认提供商，或在摘录动作中指定提供商")?;
                let provider = cfg
                    .ai_providers
                    .iter()
                    .find(|p| &p.id == provider_id)
                    .ok_or("摘录使用的 AI 提供商不存在，请重新配置")?
                    .clone();
                crate::obsidian_template::validate_provider(&provider)?;
                if ai_target != Some(&AiTarget::from(&provider)) {
                    return Err("AI 端点或模型已改变，与确认信息不一致；未发送，请重新确认".into());
                }
                current.capture_format = CaptureFormat::Quote;
                Some(AiWork {
                    provider,
                    template: Template::parse_with_title(&ai.template, ai.title_template.as_deref())?,
                    text: text.into(),
                    source: source.clone(),
                    timestamp: timestamp.clone(),
                })
            } else {
                None
            };
            let request = CaptureRequest {
                request_id: request_id.into(),
                text: text.into(),
                expected_absolute_path: None,
                source_metadata: source,
                callout_collapsed: capture.collapsed,
                captured_at: Some(timestamp),
                callout_label: ai.as_ref().map(|_| "AI 整理".into()),
                callout_title: None,
            };
            obsidian_write::validate_request(&request)?;

            // Bounded private in-memory source snapshots; never discard unresolved
            // requests to make room. Completed snapshots may expire from this UI API.
            if jobs.len() >= 128 {
                let oldest = jobs
                    .iter()
                    .filter(|(_, job)| {
                        job.receipt.as_ref().is_some_and(|r| {
                            matches!(r.status, WriteStatus::Written | WriteStatus::AlreadyWritten)
                        })
                    })
                    .min_by_key(|(_, job)| job.created)
                    .map(|(id, _)| id.clone());
                if let Some(id) = oldest {
                    jobs.remove(&id);
                } else {
                    return Err("待核对摘录过多，请检查笔记并重启应用后继续；未开始新写入".into());
                }
            }
            jobs.insert(
                request_id.into(),
                FrozenCapture {
                    action_id: action_id.into(),
                    original_text: text.into(),
                    config: current,
                    request,
                    rendered: ai.is_none(),
                    ai,
                    created: Instant::now(),
                    receipt: None,
                },
            );
        }
        let job = jobs.get_mut(request_id).unwrap();
        // Freeze even preflight failures: adopting edited settings/source on a
        // retry would redirect the old selection without an explicit new action.
        if job.request.expected_absolute_path.is_none() {
            let checked = obsidian_write::check_target(&job.config)?;
            job.request.expected_absolute_path = Some(checked.absolute_path.into());
        }
        if !job.rendered {
            let checked = obsidian_write::check_target(&job.config)?;
            if !checked.exists && !job.config.create_if_missing {
                return Err("笔记不存在，且未允许创建；未发送 AI 请求".into());
            }
            if !checked.parent_exists && !job.config.create_parent_folders {
                return Err("父文件夹不存在，且未允许创建；未发送 AI 请求".into());
            }
        }
        Ok(if job.rendered { None } else { job.ai.clone() })
    }


    fn cache_rendered_with_title(&self, request_id: &str, text: String, title: Option<String>) -> Result<(), String> {
        let mut jobs = self.jobs.lock().map_err(|_| "摘录服务不可用")?;
        let job = jobs.get_mut(request_id).ok_or("摘录请求已过期")?;
        let mut request = job.request.clone();
        request.text = text;
        request.callout_title = title;
        obsidian_write::validate_request(&request)?;
        job.request = request;
        job.rendered = true;
        Ok(())
    }

    fn finish(&self, request_id: &str) -> Result<WriteReceipt, String> {
        let mut jobs = self.jobs.lock().map_err(|_| "摘录服务不可用")?;
        let job = jobs.get_mut(request_id).ok_or("摘录请求已过期")?;
        if !job.rendered {
            return Err("AI 尚未完整生成；未写入".into());
        }
        let receipt = self.writer.append_capture(&job.config, &job.request)?;
        job.receipt = Some(receipt.clone());
        Ok(receipt)
    }

    /// Only previously issued, verified receipts can open notes; frontend paths
    /// are not capabilities. Revalidate confinement and existence before opening.
    pub fn note_uri(&self, request_id: &str) -> Result<String, String> {
        let jobs = self.jobs.lock().map_err(|_| "摘录服务不可用")?;
        let job = jobs
            .get(request_id)
            .ok_or("摘录回执已过期，请在 Obsidian 中手动打开笔记")?;
        let receipt = job
            .receipt
            .as_ref()
            .filter(|r| matches!(r.status, WriteStatus::Written | WriteStatus::AlreadyWritten))
            .ok_or("此摘录尚未确认写入成功，不能按成功回执打开")?;
        let checked = obsidian_write::check_config(&job.config)?;
        if !checked.exists || checked.absolute_path != receipt.absolute_path {
            return Err("原笔记已移动、删除或 vault 已改变，请手动核对目标；不会重新写入".into());
        }
        Ok(note_uri_for_path(&receipt.absolute_path))
    }
}

fn note_uri_for_path(path: &str) -> String {
    let path = if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        path.strip_prefix(r"\\?\").unwrap_or(path).to_string()
    };
    let mut uri = url::Url::parse("obsidian://open").unwrap();
    uri.query_pairs_mut().append_pair("path", &path);
    uri.into()
}

#[cfg(test)]
#[path = "obsidian_capture_ai_tests.rs"]
mod ai_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    struct Fixture {
        base: PathBuf,
        cfg: AppConfig,
        actions: CaptureActions,
    }
    impl Fixture {
        fn new() -> Self {
            let base = std::env::temp_dir().join(format!(
                "select2ai-capture-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir_all(base.join("vault")).unwrap();
            let cfg = AppConfig { obsidian: Some(ObsidianConfig { enabled: true,
                vault_path: base.join("vault").to_string_lossy().into_owned(), ..Default::default() }),
                action_items: serde_json::from_value(serde_json::json!([
                    {"id":"capture","enabled":true,"obsidianCapture":{}},
                    {"id":"override","enabled":true,"obsidianCapture":{"notePath":"other.md","format":"plain","createIfMissing":true}}
                ])).unwrap(), ..Default::default() };
            let actions = CaptureActions::new(base.join("app/writes.sqlite"));
            Self { base, cfg, actions }
        }
        fn run(&self, id: &str, text: &str) -> Result<WriteReceipt, String> {
            self.actions
                .execute(&self.cfg, "capture", id, text, SourceMetadata::default())
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.base).unwrap();
        }
    }

    #[test]
    fn local_actions_work_without_any_ai_and_freeze_config_text_and_source() {
        let mut f = Fixture::new();
        let source = SourceMetadata {
            title: "Original page".into(),
            url: "https://example.com/source".into(),
            source: "browser".into(),
        };
        let first = f
            .actions
            .execute(&f.cfg, "capture", "freeze", "原文 {{text}}\nsecond", source)
            .unwrap();
        assert_eq!(first.status, WriteStatus::Written);
        let before = fs::read(&first.absolute_path).unwrap();
        f.cfg.obsidian.as_mut().unwrap().capture_note_path = "changed.md".into();
        let again = f
            .actions
            .execute(
                &f.cfg,
                "capture",
                "freeze",
                "原文 {{text}}\nsecond",
                SourceMetadata::default(),
            )
            .unwrap();
        assert_eq!(again.status, WriteStatus::AlreadyWritten);
        assert_eq!(again.absolute_path, first.absolute_path);
        assert_eq!(fs::read(&first.absolute_path).unwrap(), before);
        assert!(!f.base.join("vault/changed.md").exists());
        assert!(String::from_utf8(before).unwrap().contains("Original page"));
        assert!(f.run("freeze", "different").is_err());
        f.cfg.obsidian.as_mut().unwrap().enabled = false;
        assert!(f.run("freeze", "原文 {{text}}\nsecond").is_err());
    }

    #[test]
    fn overrides_inherit_creation_policies_and_open_uris_only_use_issued_receipts() {
        let mut f = Fixture::new();
        f.cfg.obsidian.as_mut().unwrap().create_if_missing = false;
        assert!(f.run("no-create", "text").is_err());
        let receipt = f
            .actions
            .execute(
                &f.cfg,
                "override",
                "overridden",
                "中文 [# &?]\nraw",
                SourceMetadata::default(),
            )
            .unwrap();
        assert_eq!(receipt.relative_path, "other.md");
        assert_eq!(
            fs::read_to_string(&receipt.absolute_path).unwrap(),
            "中文 [# &?]\nraw\n\n"
        );
        let uri = url::Url::parse(&f.actions.note_uri("overridden").unwrap()).unwrap();
        assert_eq!(uri.scheme(), "obsidian");
        assert_eq!(uri.host_str(), Some("open"));
        let params: Vec<_> = uri.query_pairs().collect();
        assert_eq!(params.len(), 1);
        assert_eq!(params[0].0, "path");
        assert!(params[0].1.ends_with("other.md"));
        assert!(f.actions.note_uri("unissued").is_err());
        fs::remove_file(receipt.absolute_path).unwrap();
        assert!(f.actions.note_uri("overridden").is_err());
    }

    #[test]
    fn local_action_conflicts_and_unsafe_overrides_are_rejected() {
        for field in [
            "prompt",
            "searchEngine",
            "freeform",
            "pi",
            "opencode",
            "cli",
            "mcpAnswer",
            "mcpRetrieval",
            "mcpServerIds",
        ] {
            let mut value = serde_json::json!({"id":"capture","obsidianCapture":{}});
            value[field] = match field {
                "freeform" => serde_json::json!(true),
                "mcpServerIds" => serde_json::json!(["tools"]),
                "pi" => serde_json::json!({"launcher":"fixture.js"}),
                "opencode" => {
                    serde_json::json!({"launcher":"fixture.exe","profileDirectory":"fixture","model":"test/model"})
                }
                "cli" => serde_json::json!({"launcher":"fixture.exe"}),
                "mcpAnswer" | "mcpRetrieval" => {
                    serde_json::json!({"serverId":"tools","toolName":"x","arguments":{}})
                }
                _ => serde_json::json!(""),
            };
            let item: ActionItem = serde_json::from_value(value).unwrap();
            assert!(validate_action(&item).is_err(), "accepted {field}");
        }
        let item: ActionItem = serde_json::from_value(
            serde_json::json!({"id":"bad","obsidianCapture":{"notePath":"../escape.md"}}),
        )
        .unwrap();
        assert!(validate_action(&item).is_err());

        let item: ActionItem = serde_json::from_value(
            serde_json::json!({"id":"empty","obsidianCapture":{"notePath":""}}),
        )
        .unwrap();
        assert!(validate_action(&item).is_err());
        let old: ActionItem =
            serde_json::from_value(serde_json::json!({"id":"old","prompt":"{{text}}"})).unwrap();
        assert!(old.obsidian_capture.is_none());
        assert!(validate_dispatch(&old, true).is_err());
        assert!(validate_dispatch(&old, false).is_ok());
        assert!(validate_action(&old).is_ok());
    }

    #[test]
    fn source_metadata_requires_exact_matching_snapshot_and_never_exports_context() {
        let snapshot = Snapshot {
            selected_text: "quote".into(),
            context_text: "private full context".into(),
            url: "https://example.com".into(),
            title: "Page".into(),
            source: "chrome".into(),
        };
        let fallback = SourceMetadata {
            title: "Document".into(),
            source: "editor.exe".into(),
            url: String::new(),
        };
        assert_eq!(
            source_for_text("other", "quote", Some(&snapshot), &fallback).url,
            ""
        );
        assert_eq!(
            source_for_text("quote", "quote", Some(&snapshot), &fallback).title,
            "Page"
        );
        assert_eq!(
            source_for_text("quote", "quote", None, &fallback).title,
            "Document"
        );
        assert!(!serde_json::to_string(&source_for_text(
            "quote",
            "quote",
            Some(&snapshot),
            &fallback
        ))
        .unwrap()
        .contains("private"));
    }

    #[test]
    fn chat_context_cannot_bypass_local_action_with_a_missing_snapshot() {
        let f = Fixture::new();
        let ctx: crate::ai::ActionContext = serde_json::from_value(serde_json::json!({
            "actionId":"capture","selectedText":"private","mcpServerIds":[],"retrieval":null
        }))
        .unwrap();
        assert!(validate_chat_context(&f.cfg, Some(&ctx)).is_err());
        assert!(validate_chat_context(&f.cfg, None).is_ok());
    }

    #[test]
    fn preflight_failure_still_freezes_original_config_and_source() {
        let mut f = Fixture::new();
        let bad = f.base.join("vault/quotes.md");
        fs::write(&bad, [0xff, 0xfe]).unwrap();
        let source = SourceMetadata {
            title: "Original source".into(),
            ..Default::default()
        };
        assert!(f
            .actions
            .execute(&f.cfg, "capture", "preflight", "original", source)
            .is_err());
        f.cfg.obsidian.as_mut().unwrap().capture_note_path = "changed.md".into();
        assert!(f.run("preflight", "original").is_err());
        assert!(!f.base.join("vault/changed.md").exists());
        fs::write(&bad, "Fixed original target").unwrap();
        let receipt = f.run("preflight", "original").unwrap();
        assert_eq!(receipt.relative_path, "quotes.md");
        assert!(fs::read_to_string(&bad)
            .unwrap()
            .contains("Original source"));
        assert!(!f.base.join("vault/changed.md").exists());
    }

    #[test]
    fn uri_encoding_preserves_unc_and_special_characters() {
        for (input, expected) in [
            (r"\\?\C:\Vault\中文 #&?.md", r"C:\Vault\中文 #&?.md"),
            (
                r"\\?\UNC\server\share\Vault\quotes.md",
                r"\\server\share\Vault\quotes.md",
            ),
        ] {
            let uri = url::Url::parse(&note_uri_for_path(input)).unwrap();
            assert_eq!(
                uri.query_pairs().collect::<Vec<_>>(),
                vec![("path".into(), expected.into())]
            );
        }
    }

    #[test]
    fn external_edit_after_success_is_uncertain_on_retry_not_replayed() {
        let f = Fixture::new();
        let receipt = f.run("edited", "once").unwrap();
        fs::write(&receipt.absolute_path, "external replacement").unwrap();
        assert_eq!(
            f.run("edited", "once").unwrap().status,
            WriteStatus::Uncertain
        );
        assert!(f.actions.note_uri("edited").is_err());
        assert_eq!(
            fs::read_to_string(receipt.absolute_path).unwrap(),
            "external replacement"
        );
    }
}
