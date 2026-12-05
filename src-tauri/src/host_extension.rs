//! Narrow assembly hooks. The public core owns configuration, sessions and cancellation.
use crate::{ai, native_shared, request_manager::Request, modules::{CapabilityProvider, ModuleSnapshot}};
use futures_util::future::BoxFuture;
use std::sync::Arc;
use tauri::AppHandle;

pub struct BackendRequest {
    pub app: AppHandle,
    pub config: ai::AppConfig,
    pub session_id: String,
    pub history: Vec<crate::session::ChatMessage>,
    pub profile: Option<ai::PromptProfile>,
    pub action: Option<ai::ActionContext>,
    pub provider: Option<ai::AiProvider>,
    pub native_session: Option<native_shared::NativeSession>,
    pub request: Arc<Request>,
    pub emit: Arc<dyn Fn(ai::StreamEvent) + Send + Sync>,
}
pub struct BackendResult {
    pub text: String,
    pub native_session: Option<native_shared::NativeSession>,
}

pub trait HostExtension: Send + Sync + 'static {
    /// Called while holding the data-root lock, before opening application databases.
    fn before_open(&self, _root: &std::path::Path) -> Result<(), String> { Ok(()) }
    fn capability_provider(&self, _root: &std::path::Path) -> Result<Option<Arc<dyn CapabilityProvider>>, String> { Ok(None) }
    fn setup(&self, _app: &AppHandle) -> Result<(), String> { Ok(()) }
    fn reconcile(&self, _app: &AppHandle, _snapshot: &ModuleSnapshot) -> Result<(), String> { Ok(()) }
    fn invoke(&self, _invoke: tauri::ipc::Invoke<tauri::Wry>) -> bool { false }
    /// Optional context selected by an action or profile. Empty means unchanged behavior.
    fn prepare_context(&self, _action: Option<&ai::ActionItem>, _profile: Option<&ai::PromptProfile>, _selected: &str, _surrounding: Option<&str>, _history: &[crate::session::ChatMessage]) -> Result<String, String> { Ok(String::new()) }
    /// Return None for the core API route; an extension must fail visibly for unsupported Pro routes.
    fn answer(&self, _input: BackendRequest) -> Option<BoxFuture<'static, Result<BackendResult, String>>> { None }
    fn capture(&self, _app: AppHandle, _config: ai::AppConfig, _action_id: String, _request_id: String, _text: String, _source: native_shared::SourceMetadata, _allow_ai: bool, _target: Option<native_shared::AiTarget>) -> BoxFuture<'static, Result<native_shared::WriteReceipt, String>> {
        Box::pin(async { Err("Obsidian 模块不可用".into()) })
    }
    fn selection_active(&self) -> bool { false }
    /// Route a config-shortcut command the core does not own. The core only calls
    /// this for commands absent from its own dispatch table; unknown extensions stay no-ops.
    fn dispatch_shortcut(&self, _app: &AppHandle, _command: &str) {}
    fn validate_config(&self, _config: &ai::AppConfig) -> Result<(), String> { Ok(()) }
    /// Called before configuration persistence; errors abort the save. Implementations
    /// must preserve prior registrations on failure and accept the old config for rollback.
    fn update_config_shortcuts(&self, _app: &AppHandle, _config: &ai::AppConfig) -> Result<(), String> { Ok(()) }
    fn forget_session(&self, _app: &AppHandle, _session_id: &str) {}
}

#[derive(Default)]
pub struct AssemblyOptions {
    pub product_name: Option<&'static str>,
    pub extension: Option<Arc<dyn HostExtension>>,
}
