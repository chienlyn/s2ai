//! Explicit text handoffs use the same action context and chat request controller.
//! No source-window capture is performed, and a lost UI event cannot send a request.
use crate::{ai, native_shared, AppState};
use std::{sync::Arc, time::{Duration, Instant}};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionStartReceipt {
    pub session_id: String,
    pub request_id: String,
    pub awaiting_input: bool,
}

pub(crate) struct Pending {
    launch_id: String,
    receipt: ActionStartReceipt,
    action: ai::ActionItem,
    context: ai::ActionContext,
    message: String,
    deadline: Instant,
    require_access: Arc<dyn Fn() -> Result<(), String> + Send + Sync>,
    reply: tokio::sync::oneshot::Sender<Result<ActionStartReceipt, String>>,
}

pub(crate) fn context_for(action: &ai::ActionItem, text: &str, target: Option<native_shared::AiTarget>) -> ai::ActionContext {
    ai::ActionContext {
        action_id: Some(action.id.clone()), provider_target: target,
        action_name: Some(action.name.clone()), parent_session_id: None,
        profile: None, action_snapshot: Some(action.clone()), selected_text: text.into(),
        briefing: action.briefing.clone(), mcp_server_ids: action.mcp_server_ids.clone(),
        retrieval: action.mcp_retrieval.clone(), pi: action.pi.clone(),
        opencode: action.opencode.clone(), cli: action.cli.clone(),
        mcp_answer: action.mcp_answer.clone(), agent_loop: action.agent_loop,
    }
}

pub(crate) fn bound_provider(config: &ai::AppConfig, target: &native_shared::AiTarget) -> Result<ai::AiProvider, String> {
    config.ai_providers.iter().find(|p| p.id == target.provider_id)
        .filter(|p| native_shared::AiTarget::from(*p) == *target).cloned()
        .ok_or_else(|| "AI 提供商或模型已改变，请重新确认".into())
}

fn validate_action(config: &ai::AppConfig, action: &ai::ActionItem) -> Result<(), String> {
    if action.search_engine.is_some() || action.obsidian_capture.is_some() {
        return Err("此入口仅支持普通文字动作".into());
    }
    let current = config.action_items.iter().find(|a| a.id == action.id && a.enabled)
        .ok_or("动作已删除或停用")?;
    if serde_json::to_value(current).map_err(|e| e.to_string())?
        != serde_json::to_value(action).map_err(|e| e.to_string())? {
        return Err("动作配置已改变，请重新确认".into());
    }
    Ok(())
}

/// Called only by an in-process host, never by a public screenshot IPC.
pub async fn start_text_action(
    app: AppHandle,
    action: ai::ActionItem,
    text: String,
    provider: Option<ai::AiProvider>,
    require_access: Arc<dyn Fn() -> Result<(), String> + Send + Sync>,
) -> Result<ActionStartReceipt, String> {
    require_access()?;
    if text.trim().is_empty() { return Err("没有可处理的文字".into()); }
    let state = app.state::<AppState>();
    let config = state.config.lock().unwrap().clone();
    validate_action(&config, &action)?;
    crate::require_action(&state.modules, &action)?;
    let provider = provider.or_else(|| config.default_provider_id.as_ref()
        .and_then(|id| config.ai_providers.iter().find(|p| &p.id == id))
        .or_else(|| config.ai_providers.first()).cloned());
    let target = provider.as_ref().map(native_shared::AiTarget::from);
    if let Some(target) = &target { bound_provider(&config, target)?; }
    let receipt = ActionStartReceipt {
        session_id: state.sessions.lock().unwrap().as_ref().ok_or("session store unavailable")?.new_id(),
        request_id: format!("text-{}-{}", std::process::id(), NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)),
        awaiting_input: action.freeform,
    };
    let launch_id = receipt.request_id.clone();
    let context = context_for(&action, &text, target);
    let message = if action.freeform { String::new() } else {
        format!("> {}\n\n{}", text.replace('\n', "\n> "), ai::render_prompt(action.prompt.as_deref(), &text, None))
    };
    let payload = serde_json::json!({
        "actionId":action.id,"name":action.name,"selectedText":text,
        "context":null,"awaitingInput":action.freeform,"actionContext":context,
        "mcpSummary":"","message":message,
        "textLaunch":{"launchId":launch_id,"sessionId":receipt.session_id,"requestId":receipt.request_id}
    });
    let (tx, rx) = tokio::sync::oneshot::channel();
    {
        let mut slot = state.text_launch.lock().unwrap();
        if slot.as_ref().is_some_and(|p| p.deadline > Instant::now()) {
            return Err("另一个文字动作正在启动".into());
        }
        *slot = Some(Pending { launch_id: launch_id.clone(), receipt: receipt.clone(), action,
            context, message, deadline: Instant::now() + Duration::from_secs(8), require_access, reply: tx });
    }
    let delivered = (|| {
        let window = app.get_webview_window("action").ok_or("action window unavailable")?;
        window.unminimize().map_err(|e|e.to_string())?;
        window.show().map_err(|e|e.to_string())?;
        window.set_focus().map_err(|e|e.to_string())?;
        window.emit("action-init", payload).map_err(|e|e.to_string())
    })();
    if let Err(error) = delivered {
        clear(&state, &launch_id);
        return Err(error);
    }
    let result = tokio::time::timeout(Duration::from_secs(8), rx).await;
    clear(&state, &launch_id);
    match result {
        Ok(Ok(value)) => value,
        Ok(Err(_)) => Err("动作窗口未接受任务".into()),
        Err(_) => {
            state.pi.cancel(&receipt.request_id);
            Err("动作启动未获确认，请先检查动作窗口；未自动重试".into())
        }
    }
}
static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn clear(state: &AppState, launch_id: &str) {
    let mut slot = state.text_launch.lock().unwrap();
    if slot.as_ref().is_some_and(|p| p.launch_id == launch_id) { slot.take(); }
}

pub(crate) async fn accept(app: AppHandle, launch_id: String, accepted: bool) -> Result<ActionStartReceipt, String> {
    let state = app.state::<AppState>();
    let pending = {
        let mut slot = state.text_launch.lock().unwrap();
        if !slot.as_ref().is_some_and(|p| p.launch_id == launch_id) {
            return Err("动作启动已过期或已被处理".into());
        }
        slot.take().unwrap()
    };
    let result = async {
        if !accepted { return Err("动作窗口正在处理其他任务".into()); }
        if pending.deadline <= Instant::now() { return Err("动作启动已过期".into()); }
        (pending.require_access)()?;
        let config = state.config.lock().unwrap().clone();
        validate_action(&config, &pending.action)?;
        crate::require_action(&state.modules, &pending.action)?;
        if let Some(target) = &pending.context.provider_target { bound_provider(&config, target)?; }
        if !pending.receipt.awaiting_input {
            crate::chat_send(app.clone(), app.state::<AppState>(), pending.receipt.session_id.clone(),
                pending.message.clone(), pending.receipt.request_id.clone(), Some("action".into()),
                None, Some(pending.context.clone())).await?;
        }
        state.action_ready.store(true, std::sync::atomic::Ordering::Relaxed);
        Ok(pending.receipt.clone())
    }.await;
    let _ = pending.reply.send(result.clone());
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_text_context_has_no_old_selection_and_binds_target() {
        let mut config = ai::AppConfig::default();
        let action = config.action_items.iter().find(|a| a.prompt.is_some()).unwrap().clone();
        let provider = ai::AiProvider { id:"p".into(),name:"P".into(),base_url:"http://localhost/v1".into(),api_key:Some("not-serialized".into()),model:"m".into() };
        config.ai_providers.push(provider.clone());
        let target = native_shared::AiTarget::from(&provider);
        let context = context_for(&action, "截图文字", Some(target.clone()));
        assert_eq!(context.selected_text, "截图文字");
        assert!(context.profile.is_none());
        assert!(context.parent_session_id.is_none());
        assert!(!serde_json::to_string(&context).unwrap().contains("not-serialized"));
        assert!(bound_provider(&config,&target).is_ok());
        config.ai_providers[0].model = "different".into();
        assert!(bound_provider(&config,&target).is_err());
        assert!(validate_action(&config,&action).is_ok());
        config.action_items.iter_mut().find(|a|a.id==action.id).unwrap().prompt=Some("changed".into());
        assert!(validate_action(&config,&action).is_err());
    }
}
