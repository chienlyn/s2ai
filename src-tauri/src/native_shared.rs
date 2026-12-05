//! Serde-compatible configuration and persistence DTOs, available in every edition.
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiConfig {
    #[serde(default)] pub research: bool,
    #[serde(default)] pub launcher: String,
    #[serde(default)] pub node_path: String,
    #[serde(default)] pub agent_directory: String,
    #[serde(default)] pub provider: String,
    #[serde(default)] pub model: String,
    #[serde(default = "default_timeout")] pub timeout_seconds: u64,
}
fn default_timeout() -> u64 { 120 }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliConfig {
    pub launcher: String,
    #[serde(default)] pub node_path: String,
    #[serde(default)] pub args: Vec<String>,
    #[serde(default)] pub working_directory: String,
    /// Model hint for the CLI: explicit value wins, otherwise the configured
    /// AI endpoint's model is passed through. Delivered as SELECT2AI_MODEL and
    /// usable as {{model}} inside args.
    #[serde(default)] pub model: String,
    #[serde(default = "default_timeout")] pub timeout_seconds: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenCodeConfig {
    pub launcher: String,
    #[serde(default)] pub node_path: String,
    pub profile_directory: String,
    pub model: String,
    #[serde(default)] pub tools: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")] pub mcp_servers: Vec<String>,
    #[serde(default = "default_websearch", skip_serializing_if = "is_true")] pub websearch: bool,
    #[serde(default = "default_timeout")] pub timeout_seconds: u64,
}
fn default_websearch() -> bool { true }
fn is_true(value: &bool) -> bool { *value }

/// Mutable native state is separate from the immutable action configuration.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSession {
    pub id: String,
    pub directory: PathBuf,
    pub synced_messages: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// 'stdio' or streamable 'http'; legacy SSE is not implemented.
    pub transport: String,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Option<Vec<String>>,
    #[serde(default)]
    pub env: Option<std::collections::HashMap<String, String>>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: Option<std::collections::HashMap<String, String>>,
    /// Explicit declarative output mappings keyed by the user's tool name. No presets.
    #[serde(default, skip_serializing_if="std::collections::HashMap::is_empty")]
    pub result_mappings: std::collections::HashMap<String, crate::agent_loop::ResultMapping>,
}


#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CaptureFormat {
    Plain,
    #[default]
    Quote,
}

fn default_legacy_folder() -> String {
    "Clippings/AI".into()
}
fn default_capture_note() -> String {
    "quotes.md".into()
}
fn default_session_folder() -> String {
    "AI/Sessions".into()
}
fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObsidianConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub vault_path: String,
    #[serde(default = "default_legacy_folder")]
    pub default_folder: String,
    #[serde(default)]
    pub template: String,
    #[serde(default)]
    pub auto_suggest_tags: bool,
    #[serde(default)]
    pub index_folders: Vec<String>,
    #[serde(default)]
    pub exclude_folders: Vec<String>,
    #[serde(default)]
    pub alias_keys: Vec<String>,
    #[serde(default = "default_capture_note")]
    pub capture_note_path: String,
    #[serde(default)]
    pub capture_format: CaptureFormat,
    #[serde(default = "yes")]
    pub create_if_missing: bool,
    #[serde(default)]
    pub create_parent_folders: bool,
    #[serde(default = "yes")]
    pub include_source_title: bool,
    #[serde(default = "yes")]
    pub include_source_link: bool,
    #[serde(default = "yes")]
    pub include_timestamp: bool,
    #[serde(default = "default_session_folder")]
    pub session_folder: String,
}

impl Default for ObsidianConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            vault_path: String::new(),
            default_folder: default_legacy_folder(),
            template: String::new(),
            auto_suggest_tags: true,
            index_folders: vec![],
            exclude_folders: vec![],
            alias_keys: vec!["aliases".into()],
            capture_note_path: default_capture_note(),
            capture_format: CaptureFormat::Quote,
            create_if_missing: true,
            create_parent_folders: false,
            include_source_title: true,
            include_source_link: true,
            include_timestamp: true,
            session_folder: default_session_folder(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavePayload {
    pub title: String,
    pub source: String,
    pub answer: String,
    #[serde(default)]
    pub tags: Vec<String>,
    pub session_id: String,
    #[serde(default)]
    pub context: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureAi {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    pub template: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_template: Option<String>,
    #[serde(flatten, default)]
    pub extensions: std::collections::BTreeMap<String, serde_json::Value>,
}

/// Binds consent to the endpoint/model actually shown, without exposing keys.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AiTarget {
    pub provider_id: String,
    pub base_url: String,
    pub model: String,
}
impl From<&crate::ai::AiProvider> for AiTarget {
    fn from(p: &crate::ai::AiProvider) -> Self {
        Self {
            provider_id: p.id.clone(),
            base_url: p.base_url.clone(),
            model: p.model.clone(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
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
    #[serde(flatten, default)]
    pub extensions: std::collections::BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceMetadata {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureRequest {
    pub request_id: String,
    pub text: String,
    /// Bind a user-confirmed preview to the actual pinned destination.
    #[serde(default)]
    pub expected_absolute_path: Option<PathBuf>,
    #[serde(default)]
    pub source_metadata: SourceMetadata,
    #[serde(default)]
    pub callout_collapsed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub captured_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callout_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callout_title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteReceipt {
    pub request_id: String,
    pub relative_path: String,
    pub absolute_path: String,
    pub operation: String,
    pub bytes_written: u64,
    pub status: WriteStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WriteStatus {
    Written,
    AlreadyWritten,
    Uncertain,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigCheck {
    pub vault_path: String,
    pub relative_path: String,
    pub absolute_path: String,
    pub exists: bool,
    pub parent_exists: bool,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HermesConnectionConfig {
    pub endpoint_url: String,
    /// MVP唯一值 "token_env" (P0.8: gated and non-gated both take ?token=).
    pub auth_mode: String,
    pub env_var_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BotToolPolicy {
    /// → profiles.configure{disabled_skills}
    #[serde(default)]
    pub disabled_skills: Vec<String>,
    /// → profiles.configure{enabled_toolsets}; None = leave remote pin alone
    #[serde(default)]
    pub enabled_toolsets: Option<Vec<String>>,
    /// → profiles.configure{enabled_mcp_servers} (replace semantics)
    #[serde(default)]
    pub enabled_mcp_servers: Option<Vec<String>>,
    // approvals.mode is deliberately NOT here: it goes through
    // config.set{key:"approvals.mode"} alone (P0.9), MVP pinned "manual".
}

// ---------------------------------------------------------------------------
// Create / patch inputs (IPC-facing, camelCase)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotCreate {
    pub name: String,
    /// SOUL body; required — the remote profile is authoritative for it.
    pub soul: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    #[serde(default)]
    pub tool_policy: BotToolPolicy,
    /// true → mirror_credentials:true; only after explicit informed consent
    /// (wide .env/auth.json copy of the launch profile — design §1).
    #[serde(default)]
    pub reuse_launch_credentials: bool,
    /// write ui_meta['hermes-bots'] (bot-mode probe)
    #[serde(default = "default_true")]
    pub bot_mode: bool,
}
fn default_true() -> bool { true }

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotStoredRow {
    pub id: String,
    pub name: String,
    pub remote_profile: String,   // "s2ai-bot-<bot_id>" — deterministic (§2.3)
    pub persona_summary: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    /// BotToolPolicy JSON text
    pub tool_policy_json: String,
    pub archived: bool,
    pub reuse_launch_credentials: bool,
    pub bot_mode_enabled: bool,
    /// draft|creating|marking_owner|configuring|ready|failed|ambiguous (§4.2)
    pub provision_state: String,
    /// Desired-spec JSON — durable resume contract for provision_retry.
    /// NEVER secret-bearing (provider keys transit model.save_key only).
    pub provision_spec_json: String,
    /// Local nonce mirrored into remote ui_meta.s2ai — correlation check
    /// only, NOT a security boundary (ui_meta is mutable per-key CAS).
    pub owner_nonce: Option<String>,
    /// Remote installId observed at provision time (via profiles.list)
    pub install_id_at_create: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotConversation {
    pub id: String,
    pub bot_id: String,
    /// 'canonical' (the cross-lifecycle long chat) | 'chat'
    pub kind: String,
    pub title: String,
    /// Cached remote stored_session_id — a cache, not identity.
    pub remote_stored_key: Option<String>,
    pub archived: bool,
    pub created_at: i64,
    pub updated_at: i64,
}
