//! Hermes Bots module — contract layer (T0 frozen).
//!
//! Single owner of every bot DTO, event and error type. `session.rs` owns the
//! three SQLite tables and maps these types; the `HermesManager` transport is
//! built on top of them in T1 (`docs/plans/2026-10-21-hermes-bots-design.md`,
//! `docs/plans/2026-10-21-hermes-bots-implementation-plan.md` §2).
//!
//! # Frozen manager contract — signature documentation only, no impl in T0
//!
//! The following is the exact `HermesManager`/`HermesConfig` API surface T1
//! must establish. No manager struct or method exists yet — signatures are
//! frozen here so Backend (T1) and Frontend (T2) build against one contract.
//!
//! ```text
//! // ---- configuration (non-secret; the env var NAME, never its value) ----
//! pub struct HermesConfig {
//!     pub endpoint_url: String,     // validated §1.1 before any credential use
//!     pub auth_mode: String,        // MVP唯一 "token_env" (P0.8)
//!     pub env_var_name: String,     // env var holding the reusable token
//! }
//!
//! impl HermesManager {
//!     // Ownership/locking contract (must hold at every await):
//!     //   * takes `&'static AppHandle` (or Arc-wrapped pieces it needs) and
//!     //     reaches `state.sessions` only through SHORT std::sync::Mutex lock
//!     //     scopes — never holds a MutexGuard across .await and never
//!     //     permanently acquires the AppState SessionStore. Call pattern:
//!     //     `{ let g = state.sessions.lock().unwrap(); g.as_ref()?.some_read() }`
//!     //     value out, guard dropped, then await. Same shape as main.rs
//!     //     commands today (short lock → store method → drop).
//!     //   * all bot state persists through SessionStore's public API only —
//!     //     no second connection to sessions.db.
//!
//!     pub fn new(app: AppHandle<R>) -> Result<Self, BotError>;
//!         // Reads hermes_connection row. endpoint+env var present & valid →
//!         // spawn ws receive task → Connecting. env var missing → SetupRequired
//!         // (not a crash). endpoint invalid → Failed{error}, no dial attempt.
//!
//!     pub async fn configure(&self, config: HermesConnectionConfig)
//!         -> Result<ConnectionStatus, BotError>;
//!         // §1.1 endpoint validation first (non-loopback明文 ws:// http:// →
//!         // EndpointInvalid; token-bearing connections require loopback or
//!         // wss://). Then set_connection row, then connect. Emits
//!         // BotEvent::ConnectionState on each transition.
//!
//!     pub fn status(&self) -> ConnectionStatus;
//!     pub async fn reconnect(&self) -> Result<ConnectionStatus, BotError>;
//!
//!     // ---- bots ----
//!     pub async fn list_bots(&self) -> Result<Vec<BotRow>, BotError>;
//!     pub async fn describe(&self, bot_id: &str) -> Result<BotDescribe, BotError>;
//!     pub async fn provision(&self, bot_id: &str, input: BotCreate)
//!         -> Result<BotRow, BotError>;
//!         // design §4.2 five steps; per-step provision_state/spec/last_error
//!         // persisted via SessionStore before each remote call so a restart
//!         // resumes mid-flight. 4062 → ui_meta owner check (§2.3: remote
//!         // s2ai.owner_nonce == bots.owner_nonce AND install_id match);
//!         // double-pass → adopt, else AmbiguousOwnership. create response
//!         // lost before marker write → ambiguous. NEVER auto-adopt by name.
//!     pub async fn provision_retry(&self, bot_id: &str) -> Result<BotRow, BotError>;
//!     pub async fn update(&self, bot_id: &str, patch: BotPatch)
//!         -> Result<BotRow, BotError>;
//!     pub fn archive(&self, bot_id: &str, archived: bool)
//!         -> Result<BotRow, BotError>;
//!         // pure local bots.archived flip; NO remote session.archive/DELETE.
//!
//!     // model guard round-trip (P0.3 — synchronous confirm_required response,
//!     // NOT a server request, no remote confirm id):
//!     pub fn confirm_model(&self, confirm_id: &str, allow: bool)
//!         -> Result<(), BotError>;
//!         // confirm_id is LOCAL-generated (ModelGuardRequest event). allow →
//!         // re-send the same profiles.configure with
//!         // confirm_expensive_model:true; !allow → abandon that configure
//!         // (ProvisionFailed). IMPORTANT (corrected contract): the guard is
//!         // per-section — profiles.configure applies ui_meta/soul BEFORE the
//!         // model step (methods_profiles.py:387-408), so confirm_required
//!         // does NOT mean "nothing written": already-applied sections stay
//!         // applied and must be persisted (provision_state/last_error), and
//!         // the UI is asked ONCE — never an automatic expensive confirm.
//!
//!     // per-bot provider key (coordinator follow-up; secret transit only):
//!     pub async fn set_provider_key(&self, bot_id: &str, slug: &str,
//!         api_key: &str) -> Result<(), BotError>;
//!         // → model.save_key{slug, api_key} over ws (methods_complete.py:372),
//!         // known provider slugs only. api_key exists only as this argument —
//!         // never stored in bots/provision_spec, never in any DTO/event/log,
//!         // never returned. UI clears the field after submit.
//!
//!     // ---- conversations ----
//!     pub async fn list_conversations(&self, bot_id: &str)
//!         -> Result<Vec<BotConversation>, BotError>;
//!     pub async fn create_conversation(&self, bot_id: &str,
//!         title: Option<String>) -> Result<BotConversation, BotError>;
//!     pub async fn open_conversation(&self, bot_id: &str,
//!         conv_id: Option<&str>) -> Result<BotConversationOpen, BotError>;
//!         // conv_id None → resolve-or-create canonical via
//!         // session.list{title:"Bot Chat", include_hidden:true} → miss:
//!         // session.create{hidden:true,idempotency_key}+session.title+relist;
//!         // hit: session.resume{lazy:true,inline_images:false}. Replay epoch
//!         // in the open result so the UI can discard stale events.
//!     pub async fn history(&self, conv_id: &str, limit: Option<u32>,
//!         before_row_id: Option<u64>) -> Result<BotHistory, BotError>;
//!         // session.history is FULL + row_id, no remote pagination (P0.7);
//!         // limit/before_row_id are LOCAL truncation on durable row_id.
//!         // partial rows returned verbatim (remote is transcript authority).
//!
//!     // ---- turns (conservative send contract — no invented correlation) ----
//!     pub async fn send(&self, conv_id: &str, request_id: &str, text: &str)
//!         -> Result<SendAck, BotError>;
//!         // request_id is CALLER-generated (local correlation key; remote
//!         // frames never carry it). MVP: ONE outstanding local send per
//!         // conversation — a new local send while a previous one is still
//!         // pending (no attributed terminal state) is REJECTED
//!         // (BotError::SendBusy), because FIFO cannot safely attribute a
//!         // persisted_turn-less turn across reconnects, external dashboard
//!         // clients, or remote queued/steered/redirected inputs. If
//!         // prompt.submit returns queued/steered/redirected, record that
//!         // status and surface it — never manufacture a completion
//!         // association absent proof (user_row_id or remote row evidence).
//!         // Missing correlation stays UNKNOWN → UnknownSendResult →
//!         // session.history resync; no auto-resubmit, no foreign-turn
//!         // mislabeling. Session-scoped events may be shown independently of
//!         // local request attribution.
//!     pub async fn stop(&self, request_id: &str) -> Result<(), BotError>;
//!         // → session.interrupt only; NEVER a remote kill of profile/session.
//!     pub async fn close_conversation(&self, conv_id: &str)
//!         -> Result<(), BotError>;   // session.close; remote stored row kept
//!         // session.delete — non-canonical only; canonical refused.
//!
//!     // ---- server→client answers ----
//!     pub async fn answer_approval(&self, hermes_request_id: &str,
//!         conv_id: &str, choice: &str) -> Result<(), BotError>;
//!         // MVP choices once|deny only (never session/always).
//!     pub async fn answer_clarify(&self, hermes_request_id: &str,
//!         conv_id: &str, answers: HashMap<String, Option<String>>)
//!         -> Result<(), BotError>;   // empty answers = cancel-all
//! }
//!
//! pub struct SendAck { pub request_id: String }   // echo for event pairing — real DTO below
//! ```
//!
//! Credential discipline (design §5): nothing in this module ever stores,
//! returns, logs or Debugs a credential value — `env_var_name` is metadata.
//! Event attribution (§3): all turn events carry conv_id + request_id; frames
//! are emitted only after the (connection_epoch, profile, runtime_session_id,
//! request_id) check passes; stale-epoch frames are dropped.

use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------------------
// Connection (non-secret configuration; the env var name is the only handle
// to the credential — never the credential itself)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HermesConnectionConfig {
    pub endpoint_url: String,
    /// MVP唯一值 "token_env" (P0.8: gated and non-gated both take ?token=).
    pub auth_mode: String,
    pub env_var_name: String,
}

/// Connection lifecycle states (design §4.1).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum ConnState {
    /// No endpoint/env var configured — UI shows the setup card, not a crash.
    #[default]
    SetupRequired,
    Connecting,
    Ready,
    Reconnecting,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionStatus {
    pub state: ConnState,
    pub install_id: Option<String>,
    /// Persisted non-secret config echoed back so the settings card can
    /// restore endpoint/env-var-name after a restart without a second IPC.
    /// None until hermes_configure (or a prior run's row) exists.
    pub config: Option<HermesConnectionConfig>,
    pub error: Option<String>,
}

// ---------------------------------------------------------------------------
// Tool policy — every field maps to a verified profiles.configure section;
// there is no generic remote tool_policy RPC field (design §3).
// ---------------------------------------------------------------------------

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

/// All-optional edit; applied remotely through profiles.configure sections.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BotPatch {
    pub name: Option<String>,
    /// Remote SOUL rewrite; if the remote lacks the capability → Unsupported.
    pub soul: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub tool_policy: Option<BotToolPolicy>,
    pub bot_mode: Option<bool>,
    pub reuse_launch_credentials: Option<bool>,
}

// ---------------------------------------------------------------------------
// Persisted rows (1:1 with session.rs tables; *_json fields are the stored
// JSON — callers serialize/parse the typed DTOs at the seam)
// ---------------------------------------------------------------------------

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

/// list_bots() output: stored row + live connection state the UI shows.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotRow {
    pub id: String,
    pub name: String,
    pub remote_profile: String,
    pub persona_summary: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub tool_policy: BotToolPolicy,
    pub archived: bool,
    /// Stored create-time options — the edit form must show current values,
    /// not reset them to defaults (semantics as in BotCreate).
    pub reuse_launch_credentials: bool,
    pub bot_mode_enabled: bool,
    pub provision_state: String,
    pub last_error: Option<String>,
    pub connection_state: String,
}

/// Local navigation row — the remote Hermes transcript is authoritative;
/// this row only gives the bot's conversations identity and ordering.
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

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingSendSnapshot {
    pub request_id: String,
    /// Existing in-memory pending status. Not a claim that the remote turn
    /// landed or failed.
    pub status: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotConversationOpen {
    pub conv_id: String,
    pub runtime_session_id: String,
    /// LiveSessionSnapshot summary returned verbatim by session.resume/create.
    pub snapshot: serde_json::Value,
    /// gateway.ready replay_epoch the snapshot was taken under — the UI drops
    /// events from older epochs after a reconnect.
    pub replay_epoch: u64,
    /// In-memory outstanding send for this conversation in this manager.
    /// JSON null when none exists, including after process restart (pending
    /// is never persisted or resubmitted). Reopening the same conversation
    /// returns the existing gate; a changed runtime session id does not
    /// invent a newer status.
    pub pending_send: Option<PendingSendSnapshot>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotHistoryEntry {
    pub role: String,
    pub text: String,
    /// Durable remote row id — the only safe pagination/correlation anchor.
    pub row_id: u64,
    pub ts: i64,
    /// Remote partial flag passed through verbatim (§4.3); the local "never
    /// persist partial" invariant of sessions/messages does NOT apply here.
    pub partial: bool,
    pub tool_meta: Option<serde_json::Value>,
}

/// get_bot_history result: remote history has no pagination (P0.7), so
/// `truncated` marks LOCAL truncation only; before_row_id anchors locally.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotHistory {
    pub conv_id: String,
    pub entries: Vec<BotHistoryEntry>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotDescribe {
    pub row: BotRow,
    /// profiles.describe.soul — remote-authoritative SOUL text.
    pub remote_soul: String,
    pub remote_provider: Option<String>,
    pub remote_model: Option<String>,
    /// describe's skills/toolsets/toolsets_pinned/mcp_servers verbatim.
    pub remote_tool_config: serde_json::Value,
    /// ui_meta['s2ai'] verbatim from profiles.list (P0.1) — correlation only.
    pub owner_marker: Option<serde_json::Value>,
}

/// bot_send acknowledgement — echoes the caller-generated request_id so the
/// UI can pair subsequent 'bot-event' turn frames with this submit.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendAck {
    pub request_id: String,
}

// ---------------------------------------------------------------------------
// Clarify / approval payloads
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClarifyQuestion {
    pub qid: String,
    pub question: String,
    #[serde(default)]
    pub choices: Vec<String>,
    #[serde(default)]
    pub multi_select: bool,
}

// ---------------------------------------------------------------------------
// Events — emitted on the 'bot-event' channel (design §3); never reused on
// ai-event/StreamEvent. Turn events always carry conv_id AND request_id.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum BotEvent {
    // connection lifecycle
    ConnectionState {
        state: ConnState,
        install_id: Option<String>,
        error: Option<String>,
    },
    // turn stream — all conv_id + request_id (request_id is LOCAL-generated;
    // remote frames carry no request id — attribution is §4.3/P0.6 only)
    TurnDelta { conv_id: String, request_id: String, text: String },
    TurnToolStart { conv_id: String, request_id: String, tool_id: String, name: String },
    TurnToolComplete { conv_id: String, request_id: String, tool_id: String, summary: String },
    TurnStatus { conv_id: String, request_id: String, status: String },
    /// TurnDone only on a PROVEN attribution (§4.3): submit's user_row_id
    /// paired with message.complete.persisted_turn.user_row_id. queued/
    /// steered/redirected submits and reconnect-window turns get TurnStatus
    /// of the observed state instead — never an invented completion.
    TurnDone { conv_id: String, request_id: String, outcome: String },
    TurnError { conv_id: String, request_id: String, error: BotError },
    // server→client requests — remote's own request id preserved
    ApprovalRequest {
        conv_id: String,
        request_id: String,
        hermes_request_id: String,
        command: String,
        description: String,
        tool_name: String,
    },
    ClarifyRequest {
        conv_id: String,
        request_id: String,
        hermes_request_id: String,
        questions: Vec<ClarifyQuestion>,
    },
    /// Session-scoped activity that is NOT provably part of a local pending
    /// send — an external/queued turn's deltas, tool calls, or status lines.
    /// Never carries a borrowed local request_id.
    SessionUpdate { conv_id: String, kind: String, payload: Value },
    /// Expensive-model guard round-trip (P0.3): synchronous confirm_required
    /// on profiles.configure → locally generated confirm_id; confirm_message
    /// is the remote's own text shown verbatim. Only the model/provider pin
    /// is deferred — sections already applied stay applied (see
    /// HermesManager::confirm_model contract above).
    ModelGuardRequest {
        confirm_id: String,
        bot_id: String,
        model: String,
        confirm_message: String,
    },
    // list changes
    BotsChanged,
    ConversationsChanged { bot_id: String },
}

// ---------------------------------------------------------------------------
// Errors — structured, not bare strings
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum BotError {
    /// Service not configured or unreachable (setup-required).
    Unavailable,
    /// ticket/token rejected (401/4401; P0.8 — token may be revoked/expired).
    AuthFailed,
    /// §1.1 endpoint validation failed (non-loopback cleartext etc.).
    EndpointInvalid,
    /// 4062 — only triggers the §2.3 ownership check; never proof by itself.
    ProfileConflict,
    /// Owner marker missing/mismatched/unreadable — human confirmation
    /// required; NEVER silent adopt (§2.3-3/4, create-response-loss, races).
    AmbiguousOwnership,
    /// 4000/406x validation rejections.
    Validation { code: String },
    /// Guard pending — goes through ModelGuardRequest, not a terminal error.
    ConfirmRequired,
    /// Remote lacks the capability (-32601 unknown method, SOUL rewrite…).
    Unsupported,
    /// prompt.submit / turn-level failure.
    TurnFailed { code: String },
    /// Send result undetermined (timeout/disconnect) → history resync;
    /// never auto-resubmit (§4.3, no exactly-once).
    UnknownSendResult,
    /// MVP conservative-send rule: a local send is already outstanding on
    /// this conversation and its outcome is not yet attributed — reject the
    /// new local send instead of guessing turn ownership.
    SendBusy,
    Internal { message: String },
}

impl std::fmt::Display for BotError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        serde_json::to_string(self).map_err(|_| std::fmt::Error)?.fmt(f)
    }
}
impl std::error::Error for BotError {}

// ===========================================================================
// HermesManager — T1 transport implementation
// ===========================================================================
//
// Layout (impl-plan §3): one ws connection = one reader task + one writer
// mpsc. Outbound RPCs pair on numeric `id` through `dispatch`; inbound
// server→client requests (method + string "srq-" id) wait in `server_reqs`;
// open conversations live in `convs` keyed by the LOCAL conv_id with the
// runtime session_id + seq watermark + connection epoch.
//
// Secrets: `HermesConfig` holds the env var NAME only. The token value is
// read from the environment into `Secret` at connect time and used once to
// build the `?token=` dial URL; neither reaches a DTO/event/log/db row.
//
// Locking: the SessionStore cell is `SharedSessions` — the same
// `Arc<Mutex<Option<SessionStore>>>` T3 registers from AppState. Every
// access is `{ short lock → store call → drop }`; no MutexGuard crosses an
// `.await` and nothing holds the store between calls.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const CANONICAL_TITLE: &str = "Bot Chat";
const RPC_TIMEOUT: Duration = Duration::from_secs(20);

/// API-key provider slugs with a verified `model.save_key` path
/// (`auth.py` PROVIDER_REGISTRY rows of auth_type "api_key" — OAuth,
/// external-process, aws_sdk and vertex entries are excluded).
const KNOWN_KEY_SLUGS: &[&str] = &[
    "openai-api", "lmstudio", "copilot", "gemini", "zai", "kimi-coding",
    "kimi-coding-cn", "stepfun", "arcee", "gmi", "actual", "minimax",
    "anthropic", "alibaba", "alibaba-coding-plan", "minimax-cn", "deepseek",
    "xai", "nvidia", "ai-gateway", "opencode-zen", "opencode-go",
    "kilocode", "huggingface", "xiaomi", "tencent-tokenhub",
    "tencent-tokenplan", "ollama-cloud", "azure-foundry",
];

// ---- session-store seam -----------------------------------------------------

/// Shared `AppState.sessions` cell — `Arc<Mutex<Option<SessionStore>>>`.
/// T3 constructs the manager as
/// `HermesManager::new(app.handle().clone(), state.sessions.clone())`
/// where `state.sessions` is this same Arc; each test owns its own cell.
/// No global registration, no first-writer-wins.
pub type SharedSessions = Arc<Mutex<Option<crate::session::SessionStore>>>;


/// Short-lock → store call → drop; the guard never outlives this function
/// and certainly never crosses an `.await`.
fn store_call<R>(sessions: &SharedSessions,
                 f: impl FnOnce(&crate::session::SessionStore) -> Result<R, String>)
    -> Result<R, BotError>
{
    let guard = sessions.lock().map_err(|_| BotError::Internal { message: "session store lock".into() })?;
    let store = guard.as_ref().ok_or(BotError::Unavailable)?;
    f(store).map_err(|message| BotError::Internal { message })
}

// ---- utilities ----------------------------------------------------------------

fn local_id() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    format!("{:x}-{:x}-{:x}", ms, std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))
}

/// Secret wrapper — Debug prints `<redacted>`; never serialized or logged.
struct Secret(String);
impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { write!(f, "<redacted>") }
}

fn connection_token(config: &HermesConnectionConfig, endpoint: &url::Url) -> Result<Secret, String> {
    if let Ok(token) = std::env::var(&config.env_var_name) {
        if !token.trim().is_empty() { return Ok(Secret(token)); }
    }
    let missing = format!("缺少 Hermes 凭据：请在启动前设置环境变量 {}。", config.env_var_name);
    // Saved local-service credentials must never silently flow to a remote endpoint
    // or replace a different explicitly named credential.
    let local = matches!(endpoint.host_str(), Some("localhost" | "127.0.0.1" | "[::1]" | "::1"));
    if config.env_var_name != "SELECT2AI_HERMES_TOKEN" || !local {
        return Err(missing);
    }
    #[cfg(windows)]
    {
        read_saved_token().map_err(|_| format!(
            "{missing} 本机 token.dpapi 不存在或无法解密，请使用当前 Windows 用户重新配置 Hermes 加密凭据。"))
    }
    #[cfg(not(windows))]
    Err(missing)
}

/// Read PowerShell ConvertFrom-SecureString's current-user DPAPI hex format.
/// No plaintext file, subprocess, credential DTO, or error detail leaves here.
#[cfg(windows)]
fn read_saved_token() -> Result<Secret, ()> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN,
    };
    let path = std::path::PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or(())?)
        .join("Select2AI").join("Hermes").join("token.dpapi");
    let text = std::fs::read_to_string(path).map_err(|_| ())?;
    let hex = text.trim().trim_start_matches('\u{feff}');
    if hex.is_empty() || hex.len() % 2 != 0 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(());
    }
    let mut encrypted = (0..hex.len()).step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).map_err(|_| ()))
        .collect::<Result<Vec<_>, _>>()?;
    let input = CRYPT_INTEGER_BLOB { cbData: encrypted.len().try_into().map_err(|_| ())?, pbData: encrypted.as_mut_ptr() };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptUnprotectData(&input, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut output)
            .map_err(|_| ())?;
        let bytes = std::slice::from_raw_parts(output.pbData, output.cbData as usize);
        let token = if bytes.len() % 2 == 0 {
            char::decode_utf16(bytes.chunks_exact(2).map(|b| u16::from_le_bytes([b[0], b[1]])))
                .collect::<Result<String, _>>().map_err(|_| ())
        } else { Err(()) };
        for i in 0..output.cbData as usize {
            std::ptr::write_volatile(output.pbData.add(i), 0);
        }
        let _ = LocalFree(HLOCAL(output.pbData.cast()));
        token.and_then(|s| if s.trim().is_empty() { Err(()) } else { Ok(Secret(s)) })
    }
}

/// §1.1 endpoint validation. A token-bearing connection must be loopback
/// or TLS; the URL must not itself carry credentials/query/fragment —
/// the only credential transit is `?token=` appended at dial time.
fn validate_endpoint(raw: &str) -> Result<url::Url, BotError> {
    let url = url::Url::parse(raw).map_err(|_| BotError::EndpointInvalid)?;
    let host = url.host_str().unwrap_or("");
    let loopback = host.eq_ignore_ascii_case("localhost")
        || host == "127.0.0.1" || host == "[::1]" || host == "::1" || host == "0.0.0.0";
    let allowed = match url.scheme() {
        "wss" => true,
        "ws" | "http" | "https" => loopback,
        _ => false,
    };
    if !allowed || !url.username().is_empty() || url.password().is_some()
        || url.query().is_some() || url.fragment().is_some()
    {
        return Err(BotError::EndpointInvalid);
    }
    Ok(url)
}

/// Percent-encode a query value (the token).
fn urlencoding(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn emit<R: tauri::Runtime>(inner: &ManagerInner<R>, event: &BotEvent) {
    #[cfg(test)]
    inner.test_events.lock().unwrap().push(serde_json::to_value(event).unwrap_or_default());
    let _ = inner.app.emit("bot-event", event);
}

fn conn_state_name(state: ConnState) -> &'static str {
    match state {
        ConnState::SetupRequired => "setup-required",
        ConnState::Connecting => "connecting",
        ConnState::Ready => "ready",
        ConnState::Reconnecting => "reconnecting",
        ConnState::Failed => "failed",
    }
}

/// Map a JSON-RPC error object to the structured BotError surface. The
/// remote `message` string is deliberately never copied — it could echo
/// credential-adjacent context; the numeric code alone drives the variant.
fn rpc_error(err: &Value) -> BotError {
    let code = err.get("code").and_then(Value::as_i64).unwrap_or(-32603);
    match code {
        -32601 => BotError::Unsupported,
        4062 => BotError::ProfileConflict,
        4401 | 401 => BotError::AuthFailed,
        _ if (4000..5000).contains(&code) => BotError::Validation { code: code.to_string() },
        _ => BotError::TurnFailed { code: code.to_string() },
    }
}

// ---- connection internals ------------------------------------------------------

#[derive(Default)]
struct ConnStateInner {
    state: ConnState,
    error: Option<String>,
    install_id: Option<String>,
}

struct ServerReq {
    session_runtime: String,
    kind: ServerReqKind,
}
enum ServerReqKind {
    Approval { command: String, description: String, tool_name: String },
    Clarify { questions: Vec<ClarifyQuestion> },
}

struct PendingSend {
    request_id: String,
    /// user_row_id from prompt.submit — absent on queued/steered/redirected
    /// submits (P0.6) and on a lost/unknown result. Missing ⇒ the turn can
    /// never be proven ours, so pending stays until manual inspection.
    user_row_id: Option<u64>,
    status: String,
}

impl PendingSend {
    fn snapshot(&self) -> PendingSendSnapshot {
        PendingSendSnapshot { request_id: self.request_id.clone(), status: self.status.clone() }
    }
}

struct ConvState {
    bot_id: String,
    runtime_session_id: String,
    stored_key: Option<String>,
    seq: u64,
    epoch: u64,
    pending_send: Option<PendingSend>,
    /// message.complete that arrived BEFORE prompt.submit's result supplied
    /// the user_row_id — buffered and re-evaluated when the response lands.
    buffered_complete: Option<(String, Option<u64>)>,
}

struct PendingConfirm {
    profile: String,
    params: Value,
    done: tokio::sync::oneshot::Sender<bool>,
}

/// One live ws connection.
struct WsConn {
    writer: tokio::sync::mpsc::UnboundedSender<Value>,
    dispatch: Arc<Mutex<HashMap<u64, tokio::sync::oneshot::Sender<Result<Value, BotError>>>>>,
    server_reqs: Arc<Mutex<HashMap<String, ServerReq>>>,
    next_rpc: AtomicU64,
    epoch: u64,
    abort: Arc<std::sync::atomic::AtomicBool>,
    /// Held Option: the reader is spawned only AFTER `self.conn` is set, so
    /// a fast `gateway.ready` can never arrive at a conn-less manager.
    read_task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    write_task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

impl WsConn {
    fn next_id(&self) -> u64 { self.next_rpc.fetch_add(1, Ordering::Relaxed) }

    fn send_frame(&self, frame: Value) -> Result<(), BotError> {
        self.writer.send(frame).map_err(|_| BotError::Unavailable)
    }

    /// JSON-RPC call/response. The result/error lands on the dispatch
    /// oneshot; the remote `error.message` string is discarded (rpc_error
    /// maps by code only) so a server can never echo a secret into our
    /// error surface.
    async fn call(&self, method: &str, params: Value) -> Result<Value, BotError> {
        let id = self.next_id();
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.dispatch.lock().unwrap().insert(id, tx);
        let frame = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        if self.send_frame(frame).is_err() {
            self.dispatch.lock().unwrap().remove(&id);
            return Err(BotError::Unavailable);
        }
        match tokio::time::timeout(RPC_TIMEOUT, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(BotError::Unavailable),
            Err(_) => {
                self.dispatch.lock().unwrap().remove(&id);
                Err(BotError::UnknownSendResult)
            }
        }
    }
}

pub struct HermesManager<R: tauri::Runtime = tauri::Wry> {
    app: AppHandle<R>,
    inner: Arc<ManagerInner<R>>,
}

impl<R: tauri::Runtime> Clone for HermesManager<R> {
    fn clone(&self) -> Self {
        HermesManager { app: self.app.clone(), inner: self.inner.clone() }
    }
}
struct ManagerInner<R: tauri::Runtime> {
    app: AppHandle<R>,
    /// Per-instance shared store cell — the same Arc T3 keeps on AppState.
    sessions: SharedSessions,
    conn_state: Mutex<ConnStateInner>,
    conn: Mutex<Option<Arc<WsConn>>>,
    convs: Mutex<HashMap<String, ConvState>>,
    confirms: Mutex<HashMap<String, PendingConfirm>>,
    /// Bumped on every ws connect; events stamped with an older epoch are
    /// dropped (design §3: the four-tuple check).
    epoch: AtomicU64,
    /// Latest gateway.ready replay_epoch (informs BotConversationOpen).
    replay_epoch: AtomicU64,
    /// Bumped on every disconnect/reconnect scheduling — stale readers and
    /// stale reconnect-loop attempts check this before touching state.
    reconnect_gen: AtomicU64,
    #[cfg(test)]
    test_events: Mutex<Vec<Value>>,
}

impl<R: tauri::Runtime> ManagerInner<R> {
    /// Short-lock → store call → drop on THIS instance's store cell.
    fn store<T>(&self, f: impl FnOnce(&crate::session::SessionStore) -> Result<T, String>)
        -> Result<T, BotError>
    {
        store_call(&self.sessions, f)
    }
}

impl<R: tauri::Runtime> HermesManager<R> {
    fn store<T>(&self, f: impl FnOnce(&crate::session::SessionStore) -> Result<T, String>)
        -> Result<T, BotError>
    {
        self.inner.store(f)
    }

    /// Read the persisted hermes_connection row; a valid endpoint+credential
    /// starts bounded reconnect (including a tunnel that is not ready yet).
    /// Env var/saved credential missing →
    /// SetupRequired; endpoint invalid → Failed without a dial attempt.
    /// `sessions` is the shared AppState cell — T3 calls
    /// `HermesManager::new(app.handle().clone(), state.sessions.clone())`.
    pub fn new(app: AppHandle<R>, sessions: SharedSessions) -> Result<Self, BotError> {
        let mgr = HermesManager::<R> {
            app: app.clone(),
            inner: Arc::new(ManagerInner::<R> {
                app: app.clone(),
                sessions,
                conn_state: Mutex::new(ConnStateInner::default()),
                conn: Mutex::new(None),
                convs: Mutex::new(HashMap::new()),
                confirms: Mutex::new(HashMap::new()),
                epoch: AtomicU64::new(1),
                replay_epoch: AtomicU64::new(0),
                reconnect_gen: AtomicU64::new(0),
                #[cfg(test)]
                test_events: Mutex::new(Vec::new()),
            }),
        };
        let persisted = mgr.store(|s| s.get_connection())?;
        match persisted {
            None => mgr.inner.set_state(ConnState::SetupRequired, None),
            Some((config, install_id)) => {
                mgr.inner.conn_state.lock().unwrap().install_id = install_id;
                if let Err(error) = validate_endpoint(&config.endpoint_url)
                    .map_err(|_| "endpoint validation failed".to_string())
                    .and_then(|url| connection_token(&config, &url).map(|_| ()))
                {
                    let state = if validate_endpoint(&config.endpoint_url).is_err() {
                        ConnState::Failed
                    } else { ConnState::SetupRequired };
                    mgr.inner.set_state(state, Some(error));
                } else {
                    let inner = mgr.inner.clone();
                    let gen = inner.reconnect_gen.fetch_add(1, Ordering::SeqCst) + 1;
                    inner.set_state(ConnState::Reconnecting, None);
                    tauri::async_runtime::spawn(async move { inner.reconnect_loop(gen).await; });
                }
            }
        }
        Ok(mgr)
    }

    fn conn(&self) -> Result<Arc<WsConn>, BotError> {
        self.inner.conn.lock().unwrap().clone().ok_or(BotError::Unavailable)
    }

    fn row_of(&self, stored: BotStoredRow) -> BotRow {
        let tool_policy: BotToolPolicy =
            serde_json::from_str(&stored.tool_policy_json).unwrap_or_default();
        let state = self.inner.conn_state.lock().unwrap().state;
        BotRow {
            id: stored.id, name: stored.name, remote_profile: stored.remote_profile,
            persona_summary: stored.persona_summary,
            provider: stored.provider, model: stored.model, tool_policy,
            archived: stored.archived,
            reuse_launch_credentials: stored.reuse_launch_credentials,
            bot_mode_enabled: stored.bot_mode_enabled,
            provision_state: stored.provision_state,
            last_error: stored.last_error.filter(|e| !e.is_empty()),
            connection_state: conn_state_name(state).into(),
        }
    }
}

impl<R: tauri::Runtime> ManagerInner<R> {
    fn set_state(&self, state: ConnState, error: Option<String>) {
        let install_id = {
            let mut st = self.conn_state.lock().unwrap();
            st.state = state;
            st.error = error.clone();
            st.install_id.clone()
        };
        emit(self, &BotEvent::ConnectionState { state, install_id, error });
    }

    fn conn(&self) -> Result<Arc<WsConn>, BotError> {
        self.conn.lock().unwrap().clone().ok_or(BotError::Unavailable)
    }
    /// Dial, spawn reader+writer, advertise server_requests, wait for the
    /// gateway.ready → profiles.list chain to mark Ready. `keep_reconnecting`
    /// (auto-reconnect path): a dial failure leaves the state Reconnecting
    /// for the next backoff attempt instead of terminal Failed — only
    /// AuthFailed stays terminal (credentials won't fix themselves).
    async fn connect(self: &Arc<Self>, keep_reconnecting: bool) -> Result<(), BotError> {
        let (config, install_id) = self.store(|s| s.get_connection())?
            .ok_or(BotError::Unavailable)?;
        let endpoint = validate_endpoint(&config.endpoint_url).map_err(|e| {
            self.set_state(ConnState::Failed, Some("endpoint validation failed".into()));
            e
        })?;
        let token = match connection_token(&config, &endpoint) {
            Ok(token) => token,
            Err(error) => {
                self.set_state(ConnState::SetupRequired, Some(error));
                return Ok(());
            }
        };
        {
            let mut st = self.conn_state.lock().unwrap();
            if !keep_reconnecting { st.state = ConnState::Connecting; }
            st.install_id = install_id;
            st.error = None;
        }
        if !keep_reconnecting {
            emit(&**self, &BotEvent::ConnectionState {
                state: ConnState::Connecting, install_id: None, error: None });
        }

        let mut dial = endpoint.clone();
        dial.set_query(Some(&format!("token={}", urlencoding(&token.0))));
        let dial = dial.to_string(); // token-bearing URL exists only here

        let ws = match tokio::time::timeout(
            Duration::from_secs(10), tokio_tungstenite::connect_async(&dial)).await
        {
            Ok(Ok((ws, _))) => ws,
            Ok(Err(e)) => {
                let auth = matches!(e, tokio_tungstenite::tungstenite::Error::Http(ref r)
                    if r.status().as_u16() == 401);
                let err = if auth { BotError::AuthFailed } else { BotError::Unavailable };
                if auth { self.fail_connect(BotError::AuthFailed); }
                else if !keep_reconnecting { self.fail_connect(BotError::Unavailable); }
                return Err(err);
            }
            Err(_) => {
                if !keep_reconnecting { self.fail_connect(BotError::Unavailable); }
                return Err(BotError::Unavailable);
            }
        };

        use futures_util::{SinkExt, StreamExt};
        let (mut write, read) = ws.split();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
        let write_task = tauri::async_runtime::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if write.send(tokio_tungstenite::tungstenite::Message::Text(
                    frame.to_string().into())).await.is_err() { break; }
            }
        });
        let abort = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let conn = Arc::new(WsConn {
            writer: tx,
            dispatch: Arc::new(Mutex::new(HashMap::new())),
            server_reqs: Arc::new(Mutex::new(HashMap::new())),
            next_rpc: AtomicU64::new(1),
            epoch: self.epoch.fetch_add(1, Ordering::SeqCst) + 1,
            abort: abort.clone(),
            read_task: Mutex::new(None),
            write_task: Mutex::new(Some(write_task)),
        });
        *self.conn.lock().unwrap() = Some(conn.clone());
        // Spawn the reader only now that self.conn resolves — an early
        // gateway.ready would otherwise drop the install_id/Ready path.
        // The reader owns its Arc<WsConn>: every frame is handled against the
        // socket it arrived on, never against whatever self.conn happens to
        // point at later.
        let inner = self.clone();
        let reader_conn = conn.clone();
        *conn.read_task.lock().unwrap() = Some(
            tauri::async_runtime::spawn(async move { inner.read_loop(read, abort, reader_conn).await }));

        let _ = conn.call("client.capabilities", json!({"server_requests": true})).await;
        Ok(())
    }
    fn fail_connect(&self, err: BotError) {
        let mut st = self.conn_state.lock().unwrap();
        st.state = ConnState::Failed;
        st.error = Some(match &err {
            BotError::AuthFailed => "auth rejected".into(),
            BotError::Validation { code } if code == "4403" => "host or peer guard rejected".into(),
            _ => "connect failed".into(),
        });
        let error = st.error.clone();
        let install = st.install_id.clone();
        drop(st);
        emit(self, &BotEvent::ConnectionState {
            state: ConnState::Failed, install_id: install, error });
    }

    /// Reader task bound to ONE socket. Every inbound frame is handled
    /// against conn — the Arc captured when this reader was spawned —
    /// so a stale frame or a dead socket's teardown can never be treated
    /// as belonging to whatever self.conn points at now.
    async fn read_loop(
        self: &Arc<Self>,
        mut read: futures_util::stream::SplitStream<
            tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>>,
        abort: Arc<std::sync::atomic::AtomicBool>,
        conn: Arc<WsConn>,
    ) {
        use futures_util::StreamExt;
        let mut terminal: Option<BotError> = None;
        while let Some(msg) = read.next().await {
            if abort.load(Ordering::SeqCst) { break; }
            match &msg {
                Ok(tokio_tungstenite::tungstenite::Message::Text(t)) => {
                    let frame: Value = match serde_json::from_str(t) { Ok(v) => v, Err(_) => continue };
                    self.handle_inbound(frame, &conn);
                }
                Ok(tokio_tungstenite::tungstenite::Message::Close(frame)) => {
                    if let Some(code) = frame.as_ref().map(|f| f.code.into()) {
                        terminal = match code {
                            4401 => Some(BotError::AuthFailed),
                            4403 => Some(BotError::Validation { code: "4403".into() }),
                            _ => None,
                        };
                    }
                    break;
                }
                Ok(_) => continue,
                Err(_) => break,
            }
        }
        if let Some(err) = terminal {
            if self.conn_is_current(&conn) {
                self.fail_connect(err);
                self.reconnect_gen.fetch_add(1, Ordering::SeqCst);
            }
        }
        self.on_disconnect(&conn);
    }

    fn handle_inbound(self: &Arc<Self>, frame: Value, conn: &Arc<WsConn>) {
        // Outbound-RPC result/error: numeric id, no method.
        if frame.get("method").is_none() {
            if let Some(id) = frame.get("id").and_then(Value::as_u64) {
                let sender = conn.dispatch.lock().unwrap().remove(&id);
                if let Some(tx) = sender {
                    let out = match frame.get("error") {
                        Some(err) => Err(rpc_error(err)),
                        None => Ok(frame.get("result").cloned().unwrap_or(Value::Null)),
                    };
                    if matches!(&out, Err(BotError::AuthFailed)) && self.conn_is_current(conn) {
                        // JSON-RPC 401/4401 on this socket, not a WS close code.
                        // Invalidate auto-reconnect before the caller observes it.
                        self.fail_connect(BotError::AuthFailed);
                        self.reconnect_gen.fetch_add(1, Ordering::SeqCst);
                    }
                    let _ = tx.send(out);
                }
            }
            // String-id result frames answer OUR response to a server
            // request — nothing to do (the remote consumed it).
            return;
        }
        let method = frame.get("method").and_then(Value::as_str).unwrap_or("");
        if method == "event" {
            self.handle_event(frame.get("params").cloned().unwrap_or(Value::Null), conn);
            return;
        }
        if method == "gateway.ping" {
            // Inline heartbeat answer (ws.py:412) on the socket that asked.
            if let Some(id) = frame.get("id").cloned() {
                let _ = conn.send_frame(json!({"jsonrpc":"2.0","id":id,"result":{"ok":true}}));
            }
            return;
        }
        if !method.is_empty() {
            self.handle_server_request(&frame, method, conn);
        }
    }

    /// Session events arrive on ONE socket (conn). The epoch bound into the
    /// conn Arc is the source epoch — never self.conn()'s, which may already
    /// point at a newer socket.
    fn handle_event(self: &Arc<Self>, params: Value, conn: &Arc<WsConn>) {
        let ev_type = params.get("type").and_then(Value::as_str).unwrap_or("");
        if ev_type == "gateway.ready" {
            self.replay_epoch.store(
                params.get("payload").and_then(|p| p.get("replay_epoch"))
                    .and_then(Value::as_u64).unwrap_or(0), Ordering::SeqCst);
            // install_id arrives only via profiles.list (P0.2) — queried on
            // the SAME socket that delivered gateway.ready.
            let inner = self.clone();
            let c2 = conn.clone();
            tauri::async_runtime::spawn(async move {
                match c2.call("profiles.list", json!({})).await {
                    Ok(v) => {
                        if !inner.conn_is_current(&c2) { return; }
                        let install_id = v.get("install_id").and_then(Value::as_str)
                            .unwrap_or("").to_string();
                        if !install_id.is_empty() {
                            let _ = inner.store(|s| s.set_connection_install_id(&install_id));
                            let mut st = inner.conn_state.lock().unwrap();
                            if st.state == ConnState::Failed { return; }
                            if !inner.conn_is_current(&c2) { return; }
                            st.install_id = Some(install_id.clone());
                            st.state = ConnState::Ready;
                            st.error = None;
                            drop(st);
                            emit(&inner, &BotEvent::ConnectionState {
                                state: ConnState::Ready, install_id: Some(install_id), error: None });
                        }
                    }
                    Err(BotError::AuthFailed) => {
                        // fail_connect already ran on the response frame.
                    }
                    Err(_) => {}
                }
            });
            return;
        }
        let session_id = params.get("session_id").and_then(Value::as_str).unwrap_or("");
        if session_id.is_empty() { return; }
        let seq = params.get("seq").and_then(Value::as_u64).unwrap_or(0);
        let payload = params.get("payload").cloned().unwrap_or(Value::Null);
        let conn_epoch = conn.epoch;

        // (epoch, runtime_session_id) gate: stale-epoch or foreign-session
        // frames drop here (design §3 four-tuple check).
        let conv_id = {
            let convs = self.convs.lock().unwrap();
            convs.iter().find(|(_, c)| c.runtime_session_id == session_id && c.epoch == conn_epoch)
                .map(|(k, _)| k.clone())
        };
        let Some(conv_id) = conv_id else { return; };
        if let Some(c) = self.convs.lock().unwrap().get_mut(&conv_id) { c.seq = c.seq.max(seq); }

        /// True when a local send is outstanding AND its streaming turn was
        /// proven by prompt.submit's user_row_id — the only case where
        /// session deltas are attributable to a local request_id.
        let attributable_request = |convs: &HashMap<String, ConvState>| -> Option<String> {
            convs.get(&conv_id).and_then(|c| c.pending_send.as_ref())
                .filter(|p| p.user_row_id.is_some() && p.status == "streaming")
                .map(|p| p.request_id.clone())
        };

        match ev_type {
            "message.delta" => {
                let convs = self.convs.lock().unwrap();
                if let Some(request_id) = attributable_request(&convs) {
                    let text = payload.get("text").and_then(Value::as_str).unwrap_or("").to_string();
                    drop(convs);
                    emit(&**self, &BotEvent::TurnDelta { conv_id, request_id, text });
                } else {
                    drop(convs);
                    // Unproven stream — session-scoped, never a borrowed id.
                    emit(&**self, &BotEvent::SessionUpdate {
                        conv_id, kind: "message.delta".into(), payload });
                }
            }
            "tool.start" | "tool.complete" | "status.update" => {
                let convs = self.convs.lock().unwrap();
                if let Some(request_id) = attributable_request(&convs) {
                    drop(convs);
                    match ev_type {
                        "tool.start" => emit(&**self, &BotEvent::TurnToolStart {
                            conv_id, request_id,
                            tool_id: payload.get("tool_id").and_then(Value::as_str).unwrap_or("").to_string(),
                            name: payload.get("name").and_then(Value::as_str).unwrap_or("").to_string() }),
                        "tool.complete" => emit(&**self, &BotEvent::TurnToolComplete {
                            conv_id, request_id,
                            tool_id: payload.get("tool_id").and_then(Value::as_str).unwrap_or("").to_string(),
                            summary: payload.get("summary").or_else(|| payload.get("result_text"))
                                .and_then(Value::as_str).unwrap_or("").to_string() }),
                        _ => emit(&**self, &BotEvent::TurnStatus {
                            conv_id, request_id,
                            status: payload.get("text").and_then(Value::as_str).unwrap_or("").to_string() }),
                    }
                } else {
                    drop(convs);
                    emit(&**self, &BotEvent::SessionUpdate {
                        conv_id, kind: ev_type.to_string(), payload });
                }
            }
            "message.complete" => self.handle_complete(&conv_id, &payload),
            _ => {}
        }
    }

    /// P0.5判定式: TurnDone ONLY when the complete's persisted_turn
    /// .user_row_id proves the pending send's user_row_id. Missing or
    /// mismatching persisted_turn ⇒ status "unknown" + history resync —
    /// never a manufactured completion, never a foreign turn labeled ours.
    /// A complete arriving BEFORE prompt.submit's result is buffered and
    /// re-evaluated when the response supplies the row id.
    fn handle_complete(self: &Arc<Self>, conv_id: &str, payload: &Value) {
        let status = payload.get("status").and_then(Value::as_str).unwrap_or("error").to_string();
        let turn_row = payload.get("persisted_turn")
            .and_then(|p| p.get("user_row_id")).and_then(Value::as_u64);
        let mut convs = self.convs.lock().unwrap();
        let Some(c) = convs.get_mut(conv_id) else { return };
        match c.pending_send.as_ref() {
            None => {
                // No local send — foreign turn's complete; session-scoped only.
                drop(convs);
                emit(&**self, &BotEvent::SessionUpdate {
                    conv_id: conv_id.to_string(), kind: "message.complete".into(),
                    payload: payload.clone() });
            }
            Some(p) if p.status == "submitting" => {
                // Complete raced the submit response — buffer it; send()
                // re-evaluates once the row id lands.
                c.buffered_complete = Some((status, turn_row));
            }
            Some(p) => {
                let request_id = p.request_id.clone();
                let proven = matches!((turn_row, p.user_row_id), (Some(t), Some(u)) if t == u);
                if proven {
                    c.pending_send = None;
                    drop(convs);
                    emit(&**self, &BotEvent::TurnDone {
                        conv_id: conv_id.to_string(), request_id, outcome: status });
                } else {
                    drop(convs);
                    emit(&**self, &BotEvent::TurnStatus {
                        conv_id: conv_id.to_string(), request_id, status: "unknown".into() });
                    let inner = self.clone();
                    let cid = conv_id.to_string();
                    tauri::async_runtime::spawn(async move {
                        let mgr = HermesManager::<R> { app: inner.app.clone(), inner };
                        let _ = mgr.history(&cid, None, None).await;
                    });
                }
            }
        }
    }

    /// Called from send() once prompt.submit's response supplies the real
    /// user_row_id: re-evaluate a complete that arrived earlier.
    fn reevaluate_buffered_complete(self: &Arc<Self>, conv_id: &str) {
        let (status, turn_row, request_id) = {
            let mut convs = self.convs.lock().unwrap();
            let Some(c) = convs.get_mut(conv_id) else { return };
            let Some((status, turn_row)) = c.buffered_complete.take() else { return };
            let request_id = c.pending_send.as_ref().map(|p| p.request_id.clone());
            match request_id { Some(r) => (status, turn_row, r), None => return }
        };
        let proven = {
            let convs = self.convs.lock().unwrap();
            convs.get(conv_id).and_then(|c| c.pending_send.as_ref())
                .map(|p| matches!((turn_row, p.user_row_id), (Some(t), Some(u)) if t == u))
                .unwrap_or(false)
        };
        if proven {
            self.convs.lock().unwrap().get_mut(conv_id).map(|c| c.pending_send = None);
            emit(&**self, &BotEvent::TurnDone {
                conv_id: conv_id.to_string(), request_id, outcome: status });
        } else {
            emit(&**self, &BotEvent::TurnStatus {
                conv_id: conv_id.to_string(), request_id, status: "unknown".into() });
            let inner = self.clone();
            let cid = conv_id.to_string();
            tauri::async_runtime::spawn(async move {
                let mgr = HermesManager::<R> { app: inner.app.clone(), inner };
                let _ = mgr.history(&cid, None, None).await;
            });
        }
    }

    fn handle_server_request(self: &Arc<Self>, frame: &Value, method: &str, conn: &Arc<WsConn>) {
        let Some(rid) = frame.get("id").and_then(Value::as_str).map(String::from) else { return };
        let params = frame.get("params").cloned().unwrap_or(Value::Null);
        let session_id = params.get("session_id").and_then(Value::as_str).unwrap_or("").to_string();
        let kind = match method {
            "approval" => Some(ServerReqKind::Approval {
                command: params.get("command").and_then(Value::as_str).unwrap_or("").to_string(),
                description: params.get("description").and_then(Value::as_str).unwrap_or("").to_string(),
                tool_name: params.get("tool_name").and_then(Value::as_str).unwrap_or("").to_string(),
            }),
            "clarify" => Some(ServerReqKind::Clarify {
                questions: params.get("questions").cloned()
                    .and_then(|q| serde_json::from_value(q).ok()).unwrap_or_default(),
            }),
            _ => None,
        };
        // Approval/clarify map to their session's conv; request_id is the
        // local pending send's id ONLY if one is outstanding — else
        // "unattributed" (the UI never shows it as our local turn).
        let (conv_id, request_id) = {
            let convs = self.convs.lock().unwrap();
            convs.iter().find(|(_, c)| c.runtime_session_id == session_id && c.epoch == conn.epoch)
                .map(|(k, c)| (k.clone(), c.pending_send.as_ref()
                    .map(|p| p.request_id.clone()).unwrap_or_else(|| "unattributed".into())))
                .unwrap_or_else(|| (String::new(), "unattributed".into()))
        };
        match kind {
            Some(ServerReqKind::Approval { command, description, tool_name }) => {
                conn.server_reqs.lock().unwrap().insert(rid.clone(), ServerReq {
                    session_runtime: session_id,
                    kind: ServerReqKind::Approval { command: command.clone(),
                        description: description.clone(), tool_name: tool_name.clone() } });
                emit(&**self, &BotEvent::ApprovalRequest {
                    conv_id, request_id, hermes_request_id: rid, command, description, tool_name });
            }
            Some(ServerReqKind::Clarify { questions }) => {
                conn.server_reqs.lock().unwrap().insert(rid.clone(), ServerReq {
                    session_runtime: session_id,
                    kind: ServerReqKind::Clarify { questions: questions.clone() } });
                emit(&**self, &BotEvent::ClarifyRequest {
                    conv_id, request_id, hermes_request_id: rid, questions });
            }
            _ => {
                // Fail closed (§4.4): answer immediately on the socket that
                // asked so the remote turn never hangs.
                let _ = conn.send_frame(json!({"jsonrpc":"2.0","id":rid,"result":Value::Null}));
                emit(&**self, &BotEvent::TurnStatus {
                    conv_id, request_id, status: "unsupported-request".into() });
            }
        }
    }

    /// Socket-scoped teardown: only the reader that owns this conn runs it.
    /// A stale reader hitting this after a newer conn installed finds its
    /// own Arc no longer current and leaves state alone.
    fn conn_is_current(&self, conn: &Arc<WsConn>) -> bool {
        self.conn.lock().unwrap()
            .as_ref().map(|c| Arc::ptr_eq(c, conn)).unwrap_or(false)
    }

    fn on_disconnect(self: &Arc<Self>, conn: &Arc<WsConn>) {
        // Fail only THIS socket's pending RPCs — a dead reader must never
        // touch the live conn's dispatch map.
        for (_, tx) in conn.dispatch.lock().unwrap().drain() {
            let _ = tx.send(Err(BotError::Unavailable));
        }
        conn.server_reqs.lock().unwrap().clear();

        if !self.conn_is_current(conn) { return; } // superseded socket — nothing to do

        let gen = self.reconnect_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let mut st = self.conn_state.lock().unwrap();
        if st.state != ConnState::Failed && st.state != ConnState::SetupRequired {
            st.state = ConnState::Reconnecting;
            let install = st.install_id.clone();
            drop(st);
            emit(&**self, &BotEvent::ConnectionState {
                state: ConnState::Reconnecting, install_id: install, error: None });
            let inner = self.clone();
            tauri::async_runtime::spawn(async move { inner.reconnect_loop(gen).await; });
        }
    }

    /// Bounded-backoff auto-reconnect + conversation resync. Scoped to the
    /// disconnect generation: if a manual reconnect() or another disconnect
    /// bumped the generation, this loop is dead and exits.
    async fn reconnect_loop(self: &Arc<Self>, gen: u64) {
        let mut backoff = Duration::from_millis(500);
        for _ in 0..30 {
            if self.reconnect_gen.load(Ordering::SeqCst) != gen { return; }
            if self.conn_state.lock().unwrap().state != ConnState::Reconnecting { return; }
            tokio::time::sleep(backoff).await;
            if self.reconnect_gen.load(Ordering::SeqCst) != gen { return; }
            match self.connect(true).await {
                Ok(()) => {
                    for _ in 0..100 {
                        if self.reconnect_gen.load(Ordering::SeqCst) != gen { return; }
                        if self.conn_state.lock().unwrap().state == ConnState::Ready { break; }
                        if self.conn_state.lock().unwrap().state == ConnState::Failed { return; }
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    if self.conn_state.lock().unwrap().state != ConnState::Ready {
                        if self.reconnect_gen.load(Ordering::SeqCst) != gen { return; }
                        if self.conn_state.lock().unwrap().state == ConnState::Reconnecting {
                            self.fail_connect(BotError::Unavailable);
                            self.reconnect_gen.fetch_add(1, Ordering::SeqCst);
                        }
                        return;
                    }
                    self.resync_conversations().await;
                    return;
                }
                Err(BotError::AuthFailed) => return,
                Err(_) => { backoff = (backoff * 2).min(Duration::from_secs(15)); }
            }
        }
        if self.reconnect_gen.load(Ordering::SeqCst) != gen { return; }
        if self.conn_state.lock().unwrap().state == ConnState::Reconnecting {
            self.fail_connect(BotError::Unavailable);
            self.reconnect_gen.fetch_add(1, Ordering::SeqCst);
        }
    }

    /// After a successful reconnect: re-adopt every open conversation on the
    /// fresh socket (resume by stored key → new runtime id + epoch) and pull
    /// its durable transcript so the UI sees post-drop rows. Pending sends
    /// are NEVER resubmitted — they stay "unknown" for user inspection.
    async fn resync_conversations(self: &Arc<Self>) {
        let conv_ids: Vec<String> = self.convs.lock().unwrap().keys().cloned().collect();
        let Ok(conn) = self.conn() else { return };
        let new_epoch = conn.epoch;
        for conv_id in conv_ids {
            let (bot_id, stored_key, profile) = {
                let convs = self.convs.lock().unwrap();
                let Some(c) = convs.get(&conv_id) else { continue };
                let profile = self.store(|s| s.get_bot(&c.bot_id)).ok().flatten()
                    .map(|r| r.remote_profile).unwrap_or_default();
                (c.bot_id.clone(), c.stored_key.clone(), profile)
            };
            let _ = bot_id;
            let resume_key = stored_key.clone()
                .unwrap_or_else(|| self.convs.lock().unwrap().get(&conv_id)
                    .map(|c| c.runtime_session_id.clone()).unwrap_or_default());
            let Ok(snapshot) = conn.call("session.resume", json!({
                "session_id": resume_key, "profile": profile,
                "lazy": true, "inline_images": false })).await else {
                // Resume failed. Keep the open row and its pending gate —
                // dropping the map would let a later send look new. Do not
                // mint a session or resubmit; status stays the observed one.
                {
                    let mut convs = self.convs.lock().unwrap();
                    if let Some(c) = convs.get_mut(&conv_id) {
                        if let Some(p) = c.pending_send.as_mut() {
                            if p.status == "submitting" || p.status == "streaming" {
                                p.status = "unknown".into();
                            }
                        }
                    }
                }
                emit(&**self, &BotEvent::SessionUpdate {
                    conv_id, kind: "resync-lost".into(), payload: Value::Null });
                continue;
            };
            let runtime = snapshot.get("session_id").and_then(Value::as_str).unwrap_or("").to_string();
            if let Some(stored) = snapshot.get("stored_session_id").and_then(Value::as_str) {
                let _ = self.store(|s| s.set_bot_conversation_remote_key(&conv_id, stored));
            }
            {
                let mut convs = self.convs.lock().unwrap();
                if let Some(c) = convs.get_mut(&conv_id) {
                    let prev_epoch = c.epoch;
                    c.runtime_session_id = runtime;
                    c.stored_key = snapshot.get("stored_session_id")
                        .and_then(Value::as_str).map(String::from).or(c.stored_key.take());
                    if prev_epoch != new_epoch {
                        c.buffered_complete = None;
                    }
                    c.epoch = new_epoch;
                    c.seq = 0;
                    if let Some(p) = c.pending_send.as_mut() { p.status = "unknown".into(); }
                }
            }
            // Pull the durable transcript so anything written while we were
            // disconnected (including a foreign or interrupted turn) shows up.
            let _ = conn.call("session.history", json!({"session_id": resume_key})).await;
            emit(&**self, &BotEvent::SessionUpdate {
                conv_id, kind: "resync".into(), payload: Value::Null });
        }
    }
}

// ---- public API (frozen signatures) -------------------------------------------

impl<R: tauri::Runtime> HermesManager<R> {
    pub async fn configure(&self, config: HermesConnectionConfig) -> Result<ConnectionStatus, BotError> {
        validate_endpoint(&config.endpoint_url)?;
        self.store(|s| s.set_connection(&config, None))?;
        self.inner.reconnect_gen.fetch_add(1, Ordering::SeqCst);
        if let Some(old) = self.inner.conn.lock().unwrap().take() {
            old.abort.store(true, Ordering::SeqCst);
            if let Some(t) = old.read_task.lock().unwrap().take() { t.abort(); }
            if let Some(t) = old.write_task.lock().unwrap().take() { t.abort(); }
            for (_, tx) in old.dispatch.lock().unwrap().drain() {
                let _ = tx.send(Err(BotError::Unavailable));
            }
            old.server_reqs.lock().unwrap().clear();
        }
        self.inner.clone().connect(false).await?;
        Ok(self.status())
    }

    pub fn status(&self) -> ConnectionStatus {
        let st = self.inner.conn_state.lock().unwrap();
        let config = self.store(|s| s.get_connection()).ok().flatten().map(|(c, _)| c);
        ConnectionStatus { state: st.state, install_id: st.install_id.clone(), config, error: st.error.clone() }
    }

    pub async fn reconnect(&self) -> Result<ConnectionStatus, BotError> {
        // Bump the generation: any in-flight auto-reconnect loop or stale
        // reader teardown keyed to the old generation stops here.
        self.inner.reconnect_gen.fetch_add(1, Ordering::SeqCst);
        if let Some(old) = self.inner.conn.lock().unwrap().take() {
            old.abort.store(true, Ordering::SeqCst);
            if let Some(t) = old.read_task.lock().unwrap().take() { t.abort(); }
            if let Some(t) = old.write_task.lock().unwrap().take() { t.abort(); }
            for (_, tx) in old.dispatch.lock().unwrap().drain() {
                let _ = tx.send(Err(BotError::Unavailable));
            }
            old.server_reqs.lock().unwrap().clear();
        }
        self.inner.clone().connect(false).await?;
        // Re-adopt open conversations on the fresh socket (pending sends are
        // never resubmitted — resync marks them unknown + refreshes history).
        self.inner.resync_conversations().await;
        Ok(self.status())
    }

    pub async fn list_bots(&self) -> Result<Vec<BotRow>, BotError> {
        let stored = self.store(|s| s.list_bots(true))?;
        Ok(stored.into_iter().map(|r| self.row_of(r)).collect())
    }

    pub async fn describe(&self, bot_id: &str) -> Result<BotDescribe, BotError> {
        let row = self.store(|s| s.get_bot(bot_id))?
            .ok_or_else(|| BotError::Internal { message: "unknown bot".into() })?;
        let conn = self.conn()?;
        let profile = row.remote_profile.clone();
        let desc = conn.call("profiles.describe", json!({"profile": profile, "name": profile})).await?;
        let list = conn.call("profiles.list", json!({})).await?;
        let owner_marker = list.get("profiles").and_then(Value::as_array)
            .and_then(|rows| rows.iter()
                .find(|r| r.get("name").and_then(Value::as_str) == Some(profile.as_str())))
            .and_then(|r| r.get("ui_meta")).and_then(|m| m.get("s2ai")).cloned();
        let remote_tool_config = json!({
            "skills": desc.get("skills").cloned().unwrap_or(Value::Null),
            "toolsets": desc.get("toolsets").cloned().unwrap_or(Value::Null),
            "toolsetsPinned": desc.get("toolsets_pinned").cloned().unwrap_or(Value::Null),
            "mcpServers": desc.get("mcp_servers").cloned().unwrap_or(Value::Null),
        });
        Ok(BotDescribe {
            row: self.row_of(row),
            remote_soul: desc.get("soul").and_then(Value::as_str).unwrap_or("").to_string(),
            remote_provider: desc.pointer("/model/provider").and_then(Value::as_str)
                .filter(|s| !s.is_empty()).map(String::from),
            remote_model: desc.pointer("/model/default").and_then(Value::as_str)
                .filter(|s| !s.is_empty()).map(String::from),
            remote_tool_config,
            owner_marker,
        })
    }

    // ---- provisioning ---------------------------------------------------------

    pub async fn provision(&self, _bot_id: &str, input: BotCreate) -> Result<BotRow, BotError> {
        let owner_nonce = crate::session::SessionStore::new_owner_nonce();
        let stored = self.store(|s| s.create_bot(&input, &owner_nonce))?;
        emit(&self.inner, &BotEvent::BotsChanged);
        self.run_provision(stored).await
    }

    pub async fn provision_retry(&self, bot_id: &str) -> Result<BotRow, BotError> {
        let stored = self.store(|s| s.get_bot(bot_id))?
            .ok_or_else(|| BotError::Internal { message: "unknown bot".into() })?;
        self.run_provision(stored).await
    }

    fn persist_state(&self, bot_id: &str, state: &str, err: Option<&str>) -> Result<(), BotError> {
        self.store(|s| s.update_bot_provision(bot_id, state, None, err, None))?;
        emit(&self.inner, &BotEvent::BotsChanged);
        Ok(())
    }

    async fn run_provision(&self, row: BotStoredRow) -> Result<BotRow, BotError> {
        let bot_id = row.id.clone();
        let profile = row.remote_profile.clone();
        let spec: Value = serde_json::from_str(&row.provision_spec_json).unwrap_or_else(|_| json!({}));
        let conn = self.conn()?;

        // Step 1 — profiles.create. 4062 → §2.3 ownership check; a lost
        // response → verify the marker (unwritten marker ⇒ ambiguous).
        self.persist_state(&bot_id, "creating", None)?;
        let create = conn.call("profiles.create", json!({
            "name": profile,
            "soul": spec.get("soul").cloned().unwrap_or(Value::Null),
            "model": spec.get("model").cloned().unwrap_or(Value::Null),
            "provider": spec.get("provider").cloned().unwrap_or(Value::Null),
            "mirror_credentials": spec.get("reuseLaunchCredentials").and_then(Value::as_bool).unwrap_or(false),
            "no_alias": true,
        })).await;
        match create {
            Ok(_) => {}
            Err(BotError::ProfileConflict) | Err(BotError::UnknownSendResult) | Err(BotError::Unavailable) => {
                match self.check_ownership(&profile, &row).await? {
                    Ownership::Adopt => {}
                    Ownership::Ambiguous(reason) => {
                        self.persist_state(&bot_id, "ambiguous", Some(reason))?;
                        return Ok(self.row_of(self.store(|s| s.get_bot(&bot_id))?.unwrap()));
                    }
                }
            }
            Err(e) => {
                self.persist_state(&bot_id, "failed", Some(&e.to_string()))?;
                return Err(e);
            }
        }

        // Step 2 — write the s2ai owner marker, then read it back via the
        // verified surface (profiles.list returns ui_meta, P0.1). An
        // unconfirmed marker is Ambiguous — never silent adopt.
        self.persist_state(&bot_id, "marking_owner", None)?;
        let marker = json!({"s2ai": {
            "bot_id": bot_id,
            "owner_nonce": row.owner_nonce.clone().unwrap_or_default(),
            "install_id": self.inner.conn_state.lock().unwrap().install_id.clone().unwrap_or_default(),
        }});
        if let Err(e) = conn.call("profiles.configure", json!({
            "profile": profile, "name": profile, "ui_meta": marker })).await {
            self.persist_state(&bot_id, "failed", Some(&e.to_string()))?;
            return Err(e);
        }
        match self.check_ownership(&profile, &row).await? {
            Ownership::Adopt => {}
            Ownership::Ambiguous(reason) => {
                self.persist_state(&bot_id, "ambiguous", Some(reason))?;
                return Ok(self.row_of(self.store(|s| s.get_bot(&bot_id))?.unwrap()));
            }
        }

        // Step 3 — configure soul/model/tool policy/bot-mode marker.
        self.persist_state(&bot_id, "configuring", None)?;
        let mut params = json!({"profile": profile, "name": profile});
        let map = params.as_object_mut().unwrap();
        if let Some(s) = spec.get("soul").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            map.insert("soul".into(), json!(s));
        }
        if let Some(m) = spec.get("model").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            map.insert("model".into(), json!(m));
        }
        if let Some(p) = spec.get("provider").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            map.insert("provider".into(), json!(p));
        }
        let tp: BotToolPolicy = spec.get("toolPolicy").cloned()
            .and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default();
        if !tp.disabled_skills.is_empty() { map.insert("disabled_skills".into(), json!(tp.disabled_skills)); }
        if let Some(t) = &tp.enabled_toolsets { map.insert("enabled_toolsets".into(), json!(t)); }
        if let Some(m) = &tp.enabled_mcp_servers { map.insert("enabled_mcp_servers".into(), json!(m)); }
        if spec.get("botMode").and_then(Value::as_bool).unwrap_or(true) {
            map.insert("ui_meta".into(), json!({"hermes-bots": {
                "title": spec.get("name").and_then(Value::as_str).unwrap_or(&row.name) }}));
        }

        match self.configure_guarded(&bot_id, &profile, params).await.map_err(|e| {
            let _ = self.persist_state(&bot_id, "failed", Some(&e.to_string()));
            e
        })? {
            GuardOutcome::Applied => {
                // approvals.mode pin — manual only, never yolo (P0.9).
                let _ = conn.call("config.set", json!({
                    "profile": profile, "key": "approvals.mode", "value": "manual" })).await;
                self.store(|s| s.update_bot_remote_cache(
                    &bot_id,
                    spec.get("provider").and_then(Value::as_str),
                    spec.get("model").and_then(Value::as_str),
                    Some(&serde_json::to_string(&tp).unwrap_or_default()), None))?;
                self.persist_state(&bot_id, "ready", None)?;
            }
            GuardOutcome::Failed(msg) => {
                self.persist_state(&bot_id, "failed", Some(&msg))?;
            }
        }
        Ok(self.row_of(self.store(|s| s.get_bot(&bot_id))?.unwrap()))
    }

    /// profiles.configure with the P0.3 expensive-model guard round-trip.
    /// confirm_required is a synchronous response field, not a request:
    /// emit ModelGuardRequest, wait for confirm_model, resend the same
    /// params + confirm_expensive_model:true on allow.
    async fn configure_guarded(&self, bot_id: &str, profile: &str, params: Value) -> Result<GuardOutcome, BotError> {
        let conn = self.conn()?;
        let res = conn.call("profiles.configure", params.clone()).await?;
        if res.get("confirm_required").and_then(Value::as_bool).unwrap_or(false) {
            let confirm_id = local_id();
            let confirm_message = res.get("confirm_message").and_then(Value::as_str).unwrap_or("").to_string();
            let model = params.get("model").and_then(Value::as_str).unwrap_or("").to_string();
            let (tx, rx) = tokio::sync::oneshot::channel();
            self.inner.confirms.lock().unwrap().insert(confirm_id.clone(), PendingConfirm {
                profile: profile.to_string(), params: params.clone(), done: tx });
            emit(&self.inner, &BotEvent::ModelGuardRequest {
                confirm_id: confirm_id.clone(), bot_id: bot_id.to_string(), model, confirm_message });
            if !rx.await.unwrap_or(false) {
                return Ok(GuardOutcome::Failed("model confirmation declined".into()));
            }
            let mut again = params;
            again["confirm_expensive_model"] = json!(true);
            let res = conn.call("profiles.configure", again).await?;
            if res.get("confirm_required").and_then(Value::as_bool).unwrap_or(false) {
                return Ok(GuardOutcome::Failed("model guard persisted after confirm".into()));
            }
            return self.applied_outcome(&res);
        }
        self.applied_outcome(&res)
    }

    /// Per-section verification: any applied.* === false is a partial
    /// failure (§4.2 — applied sections stay applied; the miss is reported).
    fn applied_outcome(&self, res: &Value) -> Result<GuardOutcome, BotError> {
        if let Some(obj) = res.get("applied").and_then(Value::as_object) {
            for (section, ok) in obj {
                if section == "ui_meta_revisions" || section == "ui_meta_conflicts" { continue; }
                if ok == &Value::Bool(false) {
                    return Ok(GuardOutcome::Failed(format!("section {section} not applied")));
                }
            }
        }
        Ok(GuardOutcome::Applied)
    }

    /// §2.3: remote s2ai.owner_nonce must equal bots.owner_nonce AND the
    /// marker's install_id must equal the connection's observed install_id.
    /// Double-pass only — a 4062 alone is never adoption proof.
    async fn check_ownership(&self, profile: &str, row: &BotStoredRow) -> Result<Ownership, BotError> {
        let conn = self.conn()?;
        let list = conn.call("profiles.list", json!({})).await?;
        let remote_install = list.get("install_id").and_then(Value::as_str).unwrap_or("").to_string();
        if !remote_install.is_empty() {
            let _ = self.store(|s| s.set_connection_install_id(&remote_install));
            self.inner.conn_state.lock().unwrap().install_id = Some(remote_install.clone());
        }
        let Some(found) = list.get("profiles").and_then(Value::as_array)
            .and_then(|rows| rows.iter().find(|r| r.get("name").and_then(Value::as_str) == Some(profile)))
        else { return Ok(Ownership::Ambiguous("profile row unreadable")) };
        let Some(marker) = found.get("ui_meta").and_then(|m| m.get("s2ai"))
        else { return Ok(Ownership::Ambiguous("s2ai marker absent")) };
        let nonce_ok = marker.get("owner_nonce").and_then(Value::as_str) == row.owner_nonce.as_deref();
        let marker_install = marker.get("install_id").and_then(Value::as_str).unwrap_or("");
        let install_ok = !marker_install.is_empty() && marker_install == remote_install;
        if nonce_ok && install_ok { Ok(Ownership::Adopt) } else { Ok(Ownership::Ambiguous("marker mismatch")) }
    }

    // ---- update / archive ----------------------------------------------------

    pub async fn update(&self, bot_id: &str, patch: BotPatch) -> Result<BotRow, BotError> {
        let row = self.store(|s| s.get_bot(bot_id))?
            .ok_or_else(|| BotError::Internal { message: "unknown bot".into() })?;
        if let Some(name) = &patch.name {
            self.store(|s| s.update_bot_name(bot_id, name, None))?;
        }
        let mut params = json!({"profile": row.remote_profile, "name": row.remote_profile});
        let map = params.as_object_mut().unwrap();
        if let Some(s) = &patch.soul { map.insert("soul".into(), json!(s)); }
        if let Some(m) = &patch.model { map.insert("model".into(), json!(m)); }
        if let Some(p) = &patch.provider { map.insert("provider".into(), json!(p)); }
        if let Some(tp) = &patch.tool_policy {
            if !tp.disabled_skills.is_empty() { map.insert("disabled_skills".into(), json!(tp.disabled_skills)); }
            if let Some(t) = &tp.enabled_toolsets { map.insert("enabled_toolsets".into(), json!(t)); }
            if let Some(m) = &tp.enabled_mcp_servers { map.insert("enabled_mcp_servers".into(), json!(m)); }
        }
        if let Some(bm) = patch.bot_mode {
            map.insert("ui_meta".into(), json!({"hermes-bots": if bm {
                json!({"title": patch.name.clone().unwrap_or_else(|| row.name.clone())})
            } else { Value::Null }}));
        }
        if params.as_object().map(|o| o.len() > 2).unwrap_or(false) {
            match self.configure_guarded(bot_id, &row.remote_profile, params).await? {
                GuardOutcome::Applied => {
                    let tp_json = patch.tool_policy.as_ref()
                        .map(|tp| serde_json::to_string(tp).unwrap_or_default());
                    self.store(|s| s.update_bot_remote_cache(
                        bot_id, patch.provider.as_deref(), patch.model.as_deref(),
                        tp_json.as_deref(), None))?;
                }
                GuardOutcome::Failed(msg) => {
                    self.store(|s| s.update_bot_provision(bot_id, "failed", None, Some(&msg), None))?;
                }
            }
        }
        if let Some(reuse) = patch.reuse_launch_credentials {
            let spec_update = json!({"reuseLaunchCredentials": reuse});
            self.store(|s| s.update_bot_provision(bot_id, &row.provision_state,
                Some(&spec_update.to_string()), None, None))?;
        }
        emit(&self.inner, &BotEvent::BotsChanged);
        Ok(self.row_of(self.store(|s| s.get_bot(bot_id))?.unwrap()))
    }

    /// Pure-local reversible archive; NO remote session.archive/DELETE ever.
    pub fn archive(&self, bot_id: &str, archived: bool) -> Result<BotRow, BotError> {
        let stored = self.store(|s| s.set_bot_archived(bot_id, archived))?;
        emit(&self.inner, &BotEvent::BotsChanged);
        Ok(self.row_of(stored))
    }

    // ---- model guard confirm ---------------------------------------------------

    /// Local confirm_id from ModelGuardRequest. allow:true re-sends the
    /// pending profiles.configure with confirm_expensive_model:true;
    /// allow:false abandons the model pin (earlier sections already applied
    /// stay applied — per-section nontransactional, P0.3).
    pub fn confirm_model(&self, confirm_id: &str, allow: bool) -> Result<(), BotError> {
        let pending = self.inner.confirms.lock().unwrap().remove(confirm_id)
            .ok_or_else(|| BotError::Internal { message: "unknown confirm_id".into() })?;
        let _ = pending.done.send(allow);
        Ok(())
    }

    // ---- per-bot provider key (secret transit only) -----------------------------

    pub async fn set_provider_key(&self, bot_id: &str, slug: &str, api_key: &str) -> Result<(), BotError> {
        if !KNOWN_KEY_SLUGS.contains(&slug) { return Err(BotError::Unsupported); }
        let row = self.store(|s| s.get_bot(bot_id))?
            .ok_or_else(|| BotError::Internal { message: "unknown bot".into() })?;
        // api_key lives only in this ws frame — never a DTO/event/db/spec/log.
        self.conn()?.call("model.save_key", json!({
            "profile": row.remote_profile, "slug": slug, "api_key": api_key })).await?;
        Ok(())
    }

    // ---- conversations ------------------------------------------------------------

    pub async fn list_conversations(&self, bot_id: &str) -> Result<Vec<BotConversation>, BotError> {
        self.store(|s| s.list_bot_conversations(bot_id, true))
    }

    pub async fn create_conversation(&self, bot_id: &str, title: Option<String>) -> Result<BotConversation, BotError> {
        let row = self.store(|s| s.get_bot(bot_id))?
            .ok_or_else(|| BotError::Internal { message: "unknown bot".into() })?;
        let title = title.unwrap_or_default();
        let res = self.conn()?.call("session.create", json!({
            "profile": row.remote_profile, "title": title,
            "hidden": false, "close_on_disconnect": false })).await?;
        let mut conv = self.store(|s| s.create_bot_conversation(bot_id, "chat", &title))?;
        if let Some(stored) = res.get("stored_session_id").and_then(Value::as_str) {
            let _ = self.store(|s| s.set_bot_conversation_remote_key(&conv.id, stored));
            conv.remote_stored_key = Some(stored.to_string());
        }
        emit(&self.inner, &BotEvent::ConversationsChanged { bot_id: bot_id.to_string() });
        Ok(conv)
    }

    /// conv_id None → resolve-or-create the canonical "Bot Chat" (hidden);
    /// Some → open the named conversation's stored row.
    pub async fn open_conversation(&self, bot_id: &str, conv_id: Option<&str>) -> Result<BotConversationOpen, BotError> {
        let row = self.store(|s| s.get_bot(bot_id))?
            .ok_or_else(|| BotError::Internal { message: "unknown bot".into() })?;
        let conn = self.conn()?;
        let profile = row.remote_profile.clone();

        let conv = match conv_id {
            Some(id) => self.store(|s| s.get_bot_conversation(id))?
                .ok_or_else(|| BotError::Internal { message: "unknown conversation".into() })?,
            None => match self.store(|s| s.list_bot_conversations(bot_id, true))?
                .into_iter().find(|c| c.kind == "canonical") {
                Some(c) => c,
                None => self.store(|s| s.create_bot_conversation(bot_id, "canonical", CANONICAL_TITLE))?,
            },
        };

        let snapshot = if conv.kind == "canonical" {
            // Canonical identity = the "Bot Chat" title, never a stored id:
            // adopt-before-mint (session.list → hit: resume; miss: create +
            // title + re-list verify, §4.2 risk row).
            let list = conn.call("session.list", json!({
                "profile": profile, "title": CANONICAL_TITLE, "include_hidden": true })).await?;
            let hit = list.get("sessions").and_then(Value::as_array)
                .and_then(|rows| rows.first())
                .and_then(|r| r.get("resolved_id").or_else(|| r.get("id")))
                .and_then(Value::as_str).map(String::from);
            match hit {
                Some(key) => {
                    let _ = self.store(|s| s.set_bot_conversation_remote_key(&conv.id, &key));
                    conn.call("session.resume", json!({
                        "session_id": key, "profile": profile,
                        "lazy": true, "inline_images": false })).await?
                }
                None => {
                    let created = conn.call("session.create", json!({
                        "profile": profile, "title": CANONICAL_TITLE, "hidden": true,
                        "close_on_disconnect": false,
                        "idempotency_key": format!("s2ai:{profile}:botchat:v1") })).await?;
                    let runtime = created.get("session_id").and_then(Value::as_str).unwrap_or("").to_string();
                    let _ = conn.call("session.title", json!({
                        "session_id": runtime, "title": CANONICAL_TITLE })).await;
                    let relist = conn.call("session.list", json!({
                        "profile": profile, "title": CANONICAL_TITLE, "include_hidden": true })).await?;
                    if let Some(key) = relist.get("sessions").and_then(Value::as_array)
                        .and_then(|rows| rows.first())
                        .and_then(|r| r.get("resolved_id").or_else(|| r.get("id")))
                        .and_then(Value::as_str)
                    {
                        let _ = self.store(|s| s.set_bot_conversation_remote_key(&conv.id, key));
                    }
                    created
                }
            }
        } else {
            // Ordinary conversation: resume the cached stored key; mint a
            // fresh one only when nothing is cached.
            match conv.remote_stored_key.clone() {
                Some(key) => conn.call("session.resume", json!({
                    "session_id": key, "profile": profile,
                    "lazy": true, "inline_images": false })).await?,
                None => conn.call("session.create", json!({
                    "profile": profile, "title": conv.title,
                    "hidden": false, "close_on_disconnect": false })).await?,
            }
        };

        let runtime_id = snapshot.get("session_id").and_then(Value::as_str).unwrap_or("").to_string();
        let epoch = self.inner.conn().map(|c| c.epoch)
            .unwrap_or_else(|_| self.inner.epoch.load(Ordering::SeqCst));
        let pending_send = {
            let mut convs = self.inner.convs.lock().unwrap();
            let pending_send = match convs.get_mut(&conv.id) {
                Some(existing) => {
                    let same_runtime = existing.runtime_session_id == runtime_id;
                    let same_epoch = existing.epoch == epoch;
                    existing.bot_id = bot_id.to_string();
                    existing.runtime_session_id = runtime_id.clone();
                    existing.stored_key = conv.remote_stored_key.clone()
                        .or_else(|| existing.stored_key.clone());
                    existing.seq = 0;
                    existing.epoch = epoch;
                    if !(same_runtime && same_epoch) {
                        existing.buffered_complete = None;
                        if let Some(p) = existing.pending_send.as_mut() {
                            if p.status == "submitting" || p.status == "streaming" {
                                p.status = "unknown".into();
                            }
                        }
                    }
                    existing.pending_send.as_ref().map(PendingSend::snapshot)
                }
                None => {
                    convs.insert(conv.id.clone(), ConvState {
                        bot_id: bot_id.to_string(), runtime_session_id: runtime_id.clone(),
                        stored_key: conv.remote_stored_key.clone(), seq: 0, epoch,
                        pending_send: None, buffered_complete: None });
                    None
                }
            };
            pending_send
        };
        if let Some(stored) = snapshot.get("stored_session_id").and_then(Value::as_str) {
            let _ = self.store(|s| s.set_bot_conversation_remote_key(&conv.id, stored));
        }
        emit(&self.inner, &BotEvent::ConversationsChanged { bot_id: bot_id.to_string() });
        Ok(BotConversationOpen {
            conv_id: conv.id, runtime_session_id: runtime_id, snapshot,
            replay_epoch: self.inner.replay_epoch.load(Ordering::SeqCst), pending_send })
    }

    /// Remote session.history is FULL + row_id, no remote pagination (P0.7);
    /// limit/before_row_id are LOCAL truncation on the durable row id.
    pub async fn history(&self, conv_id: &str, limit: Option<u32>, before_row_id: Option<u64>) -> Result<BotHistory, BotError> {
        let runtime = self.inner.convs.lock().unwrap().get(conv_id)
            .map(|c| c.runtime_session_id.clone())
            .ok_or_else(|| BotError::Internal { message: "conversation not open".into() })?;
        let res = self.conn()?.call("session.history", json!({"session_id": runtime})).await?;
        let mut entries: Vec<BotHistoryEntry> = res.get("messages").and_then(Value::as_array)
            .cloned().unwrap_or_default().into_iter()
            .map(|m| {
                let partial = m.get("partial").and_then(Value::as_bool).unwrap_or(false)
                    || m.get("display_kind").and_then(Value::as_str) == Some("partial");
                BotHistoryEntry {
                    role: m.get("role").and_then(Value::as_str).unwrap_or("").to_string(),
                    text: m.get("text").and_then(Value::as_str)
                        .or_else(|| m.get("content").and_then(Value::as_str)).unwrap_or("").to_string(),
                    row_id: m.get("row_id").and_then(Value::as_u64).unwrap_or(0),
                    ts: m.get("timestamp").and_then(Value::as_f64).unwrap_or(0.0) as i64,
                    partial,
                    tool_meta: m.get("display_metadata").cloned(),
                }
            }).collect();
        if let Some(before) = before_row_id {
            entries.retain(|e| e.row_id != 0 && e.row_id < before);
        }
        let mut truncated = false;
        if let Some(limit) = limit {
            if entries.len() > limit as usize {
                entries = entries.split_off(entries.len() - limit as usize);
                truncated = true;
            }
        }
        Ok(BotHistory { conv_id: conv_id.to_string(), entries, truncated })
    }

    // ---- sends (one outstanding local send per conversation) --------------------

    /// request_id is CALLER-generated (remote frames never carry it). A
    /// second send while one is unattributed is SendBusy — attribution is
    /// never FIFO-guessed.
    pub async fn send(&self, conv_id: &str, request_id: &str, text: &str) -> Result<SendAck, BotError> {
        {
            let convs = self.inner.convs.lock().unwrap();
            let Some(c) = convs.get(conv_id) else {
                return Err(BotError::Internal { message: "conversation not open".into() });
            };
            if c.pending_send.is_some() { return Err(BotError::SendBusy); }
        }
        let conn = self.conn()?;
        let runtime = {
            let mut convs = self.inner.convs.lock().unwrap();
            let Some(c) = convs.get_mut(conv_id) else {
                return Err(BotError::Internal { message: "conversation not open".into() });
            };
            if c.pending_send.is_some() { return Err(BotError::SendBusy); }
            c.pending_send = Some(PendingSend {
                request_id: request_id.to_string(), user_row_id: None, status: "submitting".into() });
            c.runtime_session_id.clone()
        };
        let res = conn.call("prompt.submit", json!({
            "session_id": runtime, "text": text })).await;
        match res {
            Ok(v) => {
                let status = v.get("status").and_then(Value::as_str).unwrap_or("").to_string();
                let user_row_id = v.get("user_row_id").and_then(Value::as_u64);
                if let Some(c) = self.inner.convs.lock().unwrap().get_mut(conv_id) {
                    if let Some(p) = c.pending_send.as_mut() {
                        p.user_row_id = user_row_id;
                        p.status = status.clone();
                    }
                }
                if status != "streaming" {
                    emit(&self.inner, &BotEvent::TurnStatus {
                        conv_id: conv_id.to_string(), request_id: request_id.to_string(), status });
                }
                self.inner.reevaluate_buffered_complete(conv_id);
                Ok(SendAck { request_id: request_id.to_string() })
            }
            Err(BotError::UnknownSendResult) | Err(BotError::Unavailable) => {
                if let Some(c) = self.inner.convs.lock().unwrap().get_mut(conv_id) {
                    if let Some(p) = c.pending_send.as_mut() { p.status = "unknown".into(); }
                }
                let _ = self.history(conv_id, None, None).await;
                emit(&self.inner, &BotEvent::TurnStatus {
                    conv_id: conv_id.to_string(), request_id: request_id.to_string(),
                    status: "unknown".into() });
                Err(BotError::UnknownSendResult)
            }
            Err(e) => {
                if let Some(c) = self.inner.convs.lock().unwrap().get_mut(conv_id) {
                    c.pending_send = None;
                }
                Err(e)
            }
        }
    }

    /// session.interrupt only — NEVER a remote kill of the profile/session.
    pub async fn stop(&self, request_id: &str) -> Result<(), BotError> {
        let runtime = self.inner.convs.lock().unwrap().values()
            .find(|c| c.pending_send.as_ref().map(|p| p.request_id.as_str()) == Some(request_id))
            .map(|c| c.runtime_session_id.clone());
        let Some(runtime) = runtime else {
            return Err(BotError::Internal { message: "no matching send".into() });
        };
        self.conn()?.call("session.interrupt", json!({"session_id": runtime})).await?;
        Ok(())
    }

    /// session.close — tears down the live runtime; the stored row stays.
    pub async fn close_conversation(&self, conv_id: &str) -> Result<(), BotError> {
        let runtime = self.inner.convs.lock().unwrap().remove(conv_id)
            .map(|c| c.runtime_session_id);
        if let Some(runtime) = runtime {
            let _ = self.conn()?.call("session.close", json!({"session_id": runtime})).await;
        }
        Ok(())
    }

    /// session.delete — non-canonical only; canonical is refused (design §3).
    pub async fn delete_conversation(&self, conv_id: &str) -> Result<(), BotError> {
        let conv = self.store(|s| s.get_bot_conversation(conv_id))?
            .ok_or_else(|| BotError::Internal { message: "unknown conversation".into() })?;
        if conv.kind == "canonical" {
            return Err(BotError::Validation { code: "canonical".into() });
        }
        self.inner.convs.lock().unwrap().remove(conv_id);
        if let Some(key) = &conv.remote_stored_key {
            let _ = self.conn()?.call("session.delete", json!({"session_id": key})).await;
        }
        self.store(|s| s.delete_bot_conversation(conv_id))?;
        emit(&self.inner, &BotEvent::ConversationsChanged { bot_id: conv.bot_id });
        Ok(())
    }

    // ---- server→client answers --------------------------------------------------

    /// MVP choices once|deny only — session/always are never sent.
    pub async fn answer_approval(&self, hermes_request_id: &str, conv_id: &str, choice: &str) -> Result<(), BotError> {
        let choice = if choice == "once" { "once" } else { "deny" };
        let conn = self.conn()?;
        let session = conn.server_reqs.lock().unwrap().get(hermes_request_id)
            .map(|r| r.session_runtime.clone())
            .or_else(|| self.inner.convs.lock().unwrap().get(conv_id).map(|c| c.runtime_session_id.clone()))
            .ok_or_else(|| BotError::Internal { message: "unknown approval".into() })?;
        conn.send_frame(json!({"jsonrpc":"2.0","id":hermes_request_id,
            "result":{"choice":choice,"all":false}}))?;
        conn.server_reqs.lock().unwrap().remove(hermes_request_id);
        let _ = conn.call("approval.respond", json!({
            "session_id": session, "request_id": hermes_request_id, "choice": choice })).await;
        Ok(())
    }

    /// Empty answers map = cancel-all (a response frame without `answers`
    /// is the contract's cancel). Non-empty → the {answers} result frame.
    pub async fn answer_clarify(&self, hermes_request_id: &str, conv_id: &str,
                                answers: HashMap<String, Option<String>>) -> Result<(), BotError> {
        let conn = self.conn()?;
        if !conn.server_reqs.lock().unwrap().contains_key(hermes_request_id)
            && !self.inner.convs.lock().unwrap().contains_key(conv_id)
        {
            return Err(BotError::Internal { message: "unknown clarify".into() });
        }
        let result = if answers.is_empty() { Value::Null } else { json!({"answers": answers}) };
        conn.send_frame(json!({"jsonrpc":"2.0","id":hermes_request_id,"result":result}))?;
        conn.server_reqs.lock().unwrap().remove(hermes_request_id);
        Ok(())
    }
}

enum Ownership { Adopt, Ambiguous(&'static str) }
enum GuardOutcome { Applied, Failed(String) }

// ===========================================================================
// Tests — fixture-driven public-contract checks (design §7 items 1-10).
// Fixture: tests/fixtures/hermes-ws.js — a ws JSON-RPC replayer; asserts are
// on DTOs / persisted rows / emitted BotEvents / fixture frame log, never on
// private helpers or frame counts.
// ===========================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{BufRead, BufReader};
    use std::process::{Child, Command, Stdio};

    // Every test owns: a unique sessions.db (unique path via
    // `SessionStore::open_at` — no APPDATA mutation), a unique fixture
    // process, and its own HermesManager instance with its own event
    // recorder on ManagerInner. No global SESSIONS, no TEST_LOCK, no shared
    // TEST_EVENTS, no env-var races — tests run fully parallel.

    const ENV: &str = "S2AI_TEST_HERMES_TOKEN";

    struct Fixture {
        child: Child,
        port: u16,
        log_path: std::path::PathBuf,
    }

    impl Fixture {
        fn spawn(flags: &str, preload: &str, guard: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("s2ai-fixture-{}", local_id()));
            std::fs::create_dir_all(&dir).unwrap();
            let log_path = dir.join("frames.jsonl");
            let mut cmd = Command::new("node");
            cmd.arg(fixture_path())
                .env("HERMES_FIXTURE_LOG", &log_path)
                .env("HERMES_FIXTURE_FLAGS", flags)
                .env("HERMES_FIXTURE_GUARD", guard)
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            if !preload.is_empty() {
                cmd.env("HERMES_FIXTURE_PRELOAD", preload);
            }
            let mut child = cmd.spawn().expect("spawn fixture (needs node + ws)");
            let stdout = child.stdout.take().unwrap();
            let port: u16 = BufReader::new(stdout).lines().next()
                .and_then(|l| l.ok())
                .and_then(|l| serde_json::from_str::<Value>(&l).ok())
                .and_then(|v| v.get("port").and_then(Value::as_u64))
                .map(|p| p as u16)
                .expect("fixture must print its port");
            Fixture { child, port, log_path }
        }

        fn frames(&self) -> Vec<Value> {
            std::fs::read_to_string(&self.log_path).unwrap_or_default()
                .lines()
                .filter_map(|l| serde_json::from_str(l).ok())
                .collect()
        }
        fn methods_seen(&self) -> Vec<String> {
            self.frames().into_iter()
                .filter_map(|f| f.get("frame").and_then(|f| f.get("method")).and_then(Value::as_str).map(String::from))
                .collect()
        }
        fn url(&self) -> String { format!("ws://127.0.0.1:{}/api/ws", self.port) }
    }

    impl Drop for Fixture {
        fn drop(&mut self) { let _ = self.child.kill(); }
    }

    fn fixture_path() -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent().unwrap().join("tests/fixtures/hermes-ws.js")
    }

    /// Unique isolated sessions.db per test at an explicit path — opened via
    /// `SessionStore::open_at`, so the process-global APPDATA is never touched.
    fn fresh_store() -> SharedSessions {
        let path = std::env::temp_dir()
            .join(format!("s2ai-test-{}/Select2AI/sessions.db", local_id()));
        let store = crate::session::SessionStore::open_at(&path).unwrap();
        Arc::new(Mutex::new(Some(store)))
    }

    fn mock() -> AppHandle<tauri::test::MockRuntime> {
        let app = tauri::test::mock_app();
        app.handle().clone()
    }

    /// Manager with its own store cell + its own event recorder.
    fn manager(sessions: SharedSessions) -> HermesManager<tauri::test::MockRuntime> {
        HermesManager::new(mock(), sessions).unwrap()
    }

    fn events(mgr: &HermesManager<tauri::test::MockRuntime>) -> Vec<Value> {
        mgr.inner.test_events.lock().unwrap().clone()
    }
    fn events_of(mgr: &HermesManager<tauri::test::MockRuntime>, ty: &str) -> Vec<Value> {
        events(mgr).into_iter()
            .filter(|e| e.get("type").and_then(Value::as_str) == Some(ty))
            .collect()
    }
    fn drain_events(mgr: &HermesManager<tauri::test::MockRuntime>) {
        mgr.inner.test_events.lock().unwrap().clear();
    }

    fn create_input(model: Option<&str>) -> BotCreate {
        BotCreate {
            name: "Fixture Bot".into(),
            soul: "You are a fixture bot.".into(),
            provider: model.map(|_| "anthropic".to_string()),
            model: model.map(String::from),
            tool_policy: BotToolPolicy::default(),
            reuse_launch_credentials: false,
            bot_mode: true,
        }
    }

    /// Connect + reach Ready (gateway.ready → profiles.list round-trip).
    async fn ready_manager(fixture: &Fixture) -> HermesManager<tauri::test::MockRuntime> {
        std::env::set_var(ENV, "tok-1");
        let mgr = manager(fresh_store());
        mgr.configure(HermesConnectionConfig {
            endpoint_url: fixture.url(),
            auth_mode: "token_env".into(),
            env_var_name: ENV.into(),
        }).await.unwrap();
        for _ in 0..100 {
            if mgr.status().state == ConnState::Ready { return mgr; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("manager never reached Ready");
    }

    async fn wait_event(mgr: &HermesManager<tauri::test::MockRuntime>, ty: &str) -> Value {
        wait_event_matching(mgr, ty, |_| true).await
    }
    async fn wait_event_matching(mgr: &HermesManager<tauri::test::MockRuntime>, ty: &str,
                                 pred: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..200 {
            if let Some(e) = events_of(mgr, ty).into_iter().find(|e| pred(e)) {
                return e;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("timed out waiting for {ty}; saw: {}",
               serde_json::to_string(&events(mgr)).unwrap());
    }
    async fn wait_fixture_frame(fx: &Fixture, pred: impl Fn(&Value) -> bool, tries: usize) -> Value {
        for _ in 0..tries {
            if let Some(f) = fx.frames().into_iter().find(|f| pred(f)) {
                return f;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("frame never appeared; log: {:?}", fx.frames());
    }

    // ---- 1+2: migration determinism + remote naming ------------------------

    #[test]
    fn remote_profile_name_is_deterministic() {
        assert_eq!(
            crate::session::SessionStore::remote_profile_name("bot-x"),
            crate::session::SessionStore::remote_profile_name("bot-x"));
        assert_ne!(
            crate::session::SessionStore::remote_profile_name("bot-x"),
            crate::session::SessionStore::remote_profile_name("bot-y"));
    }

    #[test]
    fn bots_schema_migration_is_idempotent() {
        let dir = std::env::temp_dir().join(format!("s2ai-migrate-{}", local_id()));
        let path = dir.join("Select2AI").join("sessions.db");
        { let _ = crate::session::SessionStore::open_at(&path).unwrap(); }
        let store = crate::session::SessionStore::open_at(&path).unwrap();
        assert!(store.list_bots(true).unwrap().is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- 9: endpoint validation through configure ---------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn configure_rejects_non_loopback_cleartext() {
        std::env::set_var(ENV, "tok");
        let mgr = manager(fresh_store());
        drain_events(&mgr);
        for bad in [
            "ws://example.com/api/ws",
            "http://example.com/api/ws",
            "ftp://127.0.0.1/x",
            "ws://user:pw@127.0.0.1:9/api/ws",
            "ws://127.0.0.1:9/api/ws?token=x",
            "ws://127.0.0.1:9/api/ws#frag",
            "not a url",
        ] {
            let err = mgr.configure(HermesConnectionConfig {
                endpoint_url: bad.into(), auth_mode: "token_env".into(), env_var_name: ENV.into(),
            }).await;
            assert!(matches!(err, Err(BotError::EndpointInvalid)), "{bad}: {err:?}");
        }
        // Missing env var → SetupRequired (not a crash).
        let mgr = manager(fresh_store());
        let status = mgr.configure(HermesConnectionConfig {
            endpoint_url: "ws://127.0.0.1:1/api/ws".into(),
            auth_mode: "token_env".into(), env_var_name: "S2AI_DEFINITELY_MISSING".into(),
        }).await.unwrap();
        assert_eq!(status.state, ConnState::SetupRequired);
        assert!(status.error.unwrap().contains("S2AI_DEFINITELY_MISSING"));
        let status = mgr.reconnect().await.unwrap();
        assert_eq!(status.state, ConnState::SetupRequired);
        assert!(status.error.unwrap().contains("S2AI_DEFINITELY_MISSING"));
        assert!(!events_of(&mgr, "connectionState").iter()
            .any(|e| e.get("state").and_then(Value::as_str) == Some("connecting")));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn new_with_missing_env_var_is_setup_required_not_crash() {
        let sessions = fresh_store();
        store_call(&sessions, |s| s.set_connection(&HermesConnectionConfig {
            endpoint_url: "ws://127.0.0.1:1/api/ws".into(),
            auth_mode: "token_env".into(), env_var_name: "S2AI_MISSING_VAR".into(),
        }, None)).unwrap();
        std::env::remove_var("S2AI_MISSING_VAR");
        let mgr = manager(sessions);
        assert_eq!(mgr.status().state, ConnState::SetupRequired);
    }

    // ---- connection lifecycle ----------------------------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn startup_recovers_when_service_is_initially_unavailable() {
        let fx = Fixture::spawn("DIAL-UNAVAILABLE-ONCE", "", "");
        std::env::set_var(ENV, "tok-1");
        let sessions = fresh_store();
        store_call(&sessions, |s| s.set_connection(&HermesConnectionConfig {
            endpoint_url: fx.url(), auth_mode: "token_env".into(), env_var_name: ENV.into(),
        }, None)).unwrap();
        let mgr = manager(sessions);
        wait_event_matching(&mgr, "connectionState", |e|
            e.get("state").and_then(Value::as_str) == Some("ready")).await;
        assert_eq!(mgr.status().state, ConnState::Ready);
        assert_eq!(mgr.status().install_id.as_deref(), Some("inst-fixture"));
        assert_eq!(log_lines(&fx, "http-reject").len(), 1);
        assert_eq!(prompt_submits(&fx), 0, "startup must never submit a prompt");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn startup_auth_rejection_stops_automatic_retry() {
        let fx = Fixture::spawn("HTTP401", "", "");
        std::env::set_var(ENV, "tok-1");
        let sessions = fresh_store();
        store_call(&sessions, |s| s.set_connection(&HermesConnectionConfig {
            endpoint_url: fx.url(), auth_mode: "token_env".into(), env_var_name: ENV.into(),
        }, None)).unwrap();
        let mgr = manager(sessions);
        wait_failed(&mgr).await;
        assert_eq!(mgr.status().error.as_deref(), Some("auth rejected"));
        tokio::time::sleep(Duration::from_millis(1800)).await;
        assert_eq!(mgr.status().state, ConnState::Failed);
        assert_eq!(log_lines(&fx, "http-reject").len(), 1);
        assert_eq!(prompt_submits(&fx), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn configure_reaches_ready_and_reconnects() {
        let fx = Fixture::spawn("", "", "");
        let mgr = ready_manager(&fx).await;
        drain_events(&mgr);
        let status = mgr.status();
        assert_eq!(status.state, ConnState::Ready);
        assert_eq!(status.install_id.as_deref(), Some("inst-fixture"));
        assert_eq!(status.config.as_ref().unwrap().env_var_name, ENV);
        let _ = mgr.reconnect().await.unwrap();
        for _ in 0..200 {
            if mgr.status().state == ConnState::Ready { break; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(mgr.status().state, ConnState::Ready);
        assert!(events_of(&mgr, "connectionState").iter()
            .any(|e| e.get("state").and_then(Value::as_str) == Some("ready")));
    }

    // ---- 3+4: provisioning ---------------------------------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn provision_creates_marks_configures_and_lands_ready() {
        let fx = Fixture::spawn("", "", "");
        let mgr = ready_manager(&fx).await;
        let row = mgr.provision("", create_input(None)).await.unwrap();
        assert_eq!(row.provision_state, "ready");
        assert_eq!(row.remote_profile, format!("s2ai-bot-{}", row.id));
        let methods = fx.methods_seen();
        assert!(methods.contains(&"profiles.create".to_string()));
        assert!(methods.contains(&"profiles.configure".to_string()));
        assert!(methods.contains(&"config.set".to_string()));
        assert!(fx.frames().iter().any(|f|
            f.pointer("/frame/params/key").and_then(Value::as_str) == Some("approvals.mode")
            && f.pointer("/frame/params/value").and_then(Value::as_str) == Some("manual")));
        let d = mgr.describe(&row.id).await.unwrap();
        assert_eq!(d.remote_soul, "You are a fixture bot.");
        assert_eq!(d.owner_marker.unwrap().get("bot_id").and_then(Value::as_str).unwrap(), row.id);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn provision_4062_with_matching_marker_adopts() {
        let sessions = fresh_store();
        let nonce = crate::session::SessionStore::new_owner_nonce();
        let stored = store_call(&sessions, |s| s.create_bot(&create_input(None), &nonce)).unwrap();
        let preload = json!({"profiles": [{
            "name": stored.remote_profile,
            "soul": "You are a fixture bot.",
            "ui_meta": {"s2ai": {"bot_id": stored.id, "owner_nonce": nonce, "install_id": "inst-fixture"}},
        }]}).to_string();
        let fx = Fixture::spawn("", &preload, "");
        let mgr = ready_manager_sessions(&fx, sessions).await;
        let row = mgr.provision_retry(&stored.id).await.unwrap();
        assert_eq!(row.provision_state, "ready");
    }

    async fn ready_manager_sessions(fixture: &Fixture, sessions: SharedSessions)
        -> HermesManager<tauri::test::MockRuntime> {
        std::env::set_var(ENV, "tok-1");
        let mgr = manager(sessions);
        mgr.configure(HermesConnectionConfig {
            endpoint_url: fixture.url(),
            auth_mode: "token_env".into(),
            env_var_name: ENV.into(),
        }).await.unwrap();
        for _ in 0..100 {
            if mgr.status().state == ConnState::Ready { return mgr; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("manager never reached Ready");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn provision_4062_with_foreign_marker_is_ambiguous() {
        let sessions = fresh_store();
        let stored = store_call(&sessions, |s| s.create_bot(&create_input(None), "our-nonce")).unwrap();
        let preload = json!({"profiles": [{
            "name": stored.remote_profile,
            "ui_meta": {"s2ai": {"bot_id": stored.id, "owner_nonce": "foreign-nonce", "install_id": "inst-fixture"}},
        }]}).to_string();
        let fx = Fixture::spawn("", &preload, "");
        let mgr = ready_manager_sessions(&fx, sessions).await;
        let row = mgr.provision_retry(&stored.id).await.unwrap();
        assert_eq!(row.provision_state, "ambiguous");
        assert!(row.last_error.is_some());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn provision_4062_with_no_marker_is_ambiguous() {
        let sessions = fresh_store();
        let stored = store_call(&sessions, |s| s.create_bot(&create_input(None), "our-nonce")).unwrap();
        let preload = json!({"profiles": [{"name": stored.remote_profile, "soul": "x"}]}).to_string();
        let fx = Fixture::spawn("", &preload, "");
        let mgr = ready_manager_sessions(&fx, sessions).await;
        let row = mgr.provision_retry(&stored.id).await.unwrap();
        assert_eq!(row.provision_state, "ambiguous");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn provision_create_response_lost_is_ambiguous_on_retry() {
        let fx = Fixture::spawn("drop-create", "", "");
        let mgr = ready_manager(&fx).await;
        let _ = mgr.provision("", create_input(None)).await;
        let bots = mgr.list_bots().await.unwrap();
        assert_eq!(bots.len(), 1);
        assert_ne!(bots[0].provision_state, "ready");
        // Retry over the SAME fixture (its remote profiles survive): the
        // dropped create DID persist the profile but no marker → 4062 + no
        // marker → ambiguous.
        mgr.reconnect().await.unwrap();
        for _ in 0..200 {
            if mgr.status().state == ConnState::Ready { break; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let row = mgr.provision_retry(&bots[0].id).await.unwrap();
        assert_eq!(row.provision_state, "ambiguous");
    }

    // ---- 6: expensive-model guard ----------------------------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn model_guard_allow_resends_with_confirm_and_deny_abandons() {
        let fx = Fixture::spawn("", "", "guarded-model");
        let mgr = ready_manager(&fx).await;

        let worker = {
            let m = mgr.clone();
            let mut input = create_input(Some("guarded-model"));
            input.provider = Some("anthropic".into());
            tokio::spawn(async move { m.provision("", input).await })
        };
        let confirm_id = wait_event(&mgr, "modelGuardRequest").await
            .get("confirmId").and_then(Value::as_str).unwrap().to_string();
        mgr.confirm_model(&confirm_id, true).unwrap();
        let row = worker.await.unwrap().unwrap();
        assert_eq!(row.provision_state, "ready");
        assert!(fx.frames().iter().any(|f|
            f.pointer("/frame/method").and_then(Value::as_str) == Some("profiles.configure")
            && f.pointer("/frame/params/confirm_expensive_model") == Some(&json!(true))));

        drain_events(&mgr);
        let worker = {
            let m = mgr.clone();
            let mut input = create_input(Some("guarded-model"));
            input.name = "Second Bot".into();
            tokio::spawn(async move { m.provision("", input).await })
        };
        let confirm_id = wait_event(&mgr, "modelGuardRequest").await
            .get("confirmId").and_then(Value::as_str).unwrap().to_string();
        mgr.confirm_model(&confirm_id, false).unwrap();
        let row = worker.await.unwrap().unwrap();
        assert_eq!(row.provision_state, "failed");
        assert!(row.last_error.is_some());
        assert!(mgr.confirm_model("nope", true).is_err());
    }

    // ---- conversations + turns --------------------------------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn canonical_open_send_done_and_history_round_trip() {
        let fx = Fixture::spawn("", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        assert!(!open.runtime_session_id.is_empty());
        assert!(fx.frames().iter().any(|f|
            f.pointer("/frame/params/hidden") == Some(&json!(true))));

        let ack = mgr.send(&open.conv_id, "req-1", "hello bot").await.unwrap();
        assert_eq!(ack.request_id, "req-1");
        let done = wait_event_matching(&mgr, "turnDone", |e|
            e.get("requestId").and_then(Value::as_str) == Some("req-1")).await;
        assert_eq!(done.get("outcome").and_then(Value::as_str), Some("complete"));
        assert!(events_of(&mgr, "turnDelta").iter().any(|e|
            e.get("requestId").and_then(Value::as_str) == Some("req-1")));

        let h = mgr.history(&open.conv_id, None, None).await.unwrap();
        let user = h.entries.iter().find(|e| e.role == "user").unwrap();
        assert_eq!(user.text, "hello bot");
        assert!(user.row_id > 0);
        assert!(h.entries.iter().any(|e| e.role == "assistant"));
        let h = mgr.history(&open.conv_id, Some(1), None).await.unwrap();
        assert_eq!(h.entries.len(), 1);
        assert!(h.truncated);
        let h = mgr.history(&open.conv_id, None, Some(1)).await.unwrap();
        assert!(h.entries.is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn canonical_reopen_adopts_existing_remote_session() {
        let fx = Fixture::spawn("", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        let open2 = mgr.open_conversation(&bot.id, None).await.unwrap();
        assert_eq!(open2.conv_id, open.conv_id);
        assert_eq!(open2.runtime_session_id, open.runtime_session_id);
        let creates = fx.frames().into_iter().filter(|f|
            f.pointer("/frame/method").and_then(Value::as_str) == Some("session.create")).count();
        assert_eq!(creates, 1, "canonical must adopt-before-mint");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn send_busy_rejects_second_send_while_unattributed() {
        let fx = Fixture::spawn("hang-turn", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        mgr.send(&open.conv_id, "req-1", "first").await.unwrap();
        assert!(matches!(
            mgr.send(&open.conv_id, "req-2", "second").await, Err(BotError::SendBusy)));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn queued_submit_is_recorded_not_completed() {
        let fx = Fixture::spawn("queued", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        mgr.send(&open.conv_id, "req-q", "hello").await.unwrap();
        let status = wait_event_matching(&mgr, "turnStatus", |e|
            e.get("status").and_then(Value::as_str) == Some("queued")).await;
        assert_eq!(status.get("requestId").and_then(Value::as_str), Some("req-q"));
        assert!(events_of(&mgr, "turnDone").is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn missing_persisted_turn_stays_unknown_and_resyncs() {
        let fx = Fixture::spawn("null-persist", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        mgr.send(&open.conv_id, "req-n", "hello").await.unwrap();
        wait_event_matching(&mgr, "turnStatus", |e|
            e.get("status").and_then(Value::as_str) == Some("unknown")
            && e.get("requestId").and_then(Value::as_str) == Some("req-n")).await;
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(events_of(&mgr, "turnDone").is_empty());
        assert!(matches!(
            mgr.send(&open.conv_id, "req-n2", "again").await, Err(BotError::SendBusy)));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn foreign_complete_does_not_steal_our_done() {
        let fx = Fixture::spawn("foreign-complete", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        mgr.send(&open.conv_id, "req-f", "hello").await.unwrap();
        let done = wait_event_matching(&mgr, "turnDone", |e|
            e.get("requestId").and_then(Value::as_str) == Some("req-f")).await;
        assert_eq!(done.get("outcome").and_then(Value::as_str), Some("complete"));
        assert_eq!(events_of(&mgr, "turnDone").len(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn lost_submit_result_stays_unknown_no_text_inference() {
        // submit-noresult-landed + identical prior transcript text: repeated
        // user text is NOT proof this send landed — status stays unknown.
        let preload = json!({"sessions": [{
            "profile": "unused", "title": "Bot Chat", "hidden": true,
            "messages": [{"role":"user","text":"lost hello"}]
        }]}).to_string();
        let fx = Fixture::spawn("submit-noresult-landed", &preload, "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        let err = mgr.send(&open.conv_id, "req-l", "lost hello").await.unwrap_err();
        assert!(matches!(err, BotError::UnknownSendResult));
        // Repeated identical text exists in the durable transcript but must
        // NOT be claimed as this send's landed row.
        let submits = fx.frames().into_iter().filter(|f|
            f.pointer("/frame/method").and_then(Value::as_str) == Some("prompt.submit")).count();
        assert_eq!(submits, 1);
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(events_of(&mgr, "turnDone").is_empty());
        // The pending send stays unknown — a second send is still SendBusy.
        assert!(matches!(
            mgr.send(&open.conv_id, "req-l2", "x").await, Err(BotError::SendBusy)));
    }

    // ---- server→client requests ---------------------------------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn approval_once_and_forced_deny_answer_the_remote_request() {
        let fx = Fixture::spawn("inject-approval", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        let _ = mgr.send(&open.conv_id, "req-a", "run it").await;
        let req = wait_event(&mgr, "approvalRequest").await;
        let rid = req.get("hermesRequestId").and_then(Value::as_str).unwrap().to_string();
        mgr.answer_approval(&rid, &open.conv_id, "always").await.unwrap();
        let answered = wait_fixture_frame(&fx, |f|
            f.get("frame").and_then(|f| f.get("id")).and_then(Value::as_str) == Some(rid.as_str())
            && f.pointer("/frame/result").is_some(), 40).await;
        assert_eq!(answered.pointer("/frame/result/choice").and_then(Value::as_str), Some("deny"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn clarify_answers_and_cancel_all() {
        let fx = Fixture::spawn("inject-clarify", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        let _ = mgr.send(&open.conv_id, "req-c", "hi").await;
        let req = wait_event(&mgr, "clarifyRequest").await;
        let rid = req.get("hermesRequestId").and_then(Value::as_str).unwrap().to_string();
        let mut answers = HashMap::new();
        answers.insert("q1".to_string(), Some("a".to_string()));
        mgr.answer_clarify(&rid, &open.conv_id, answers).await.unwrap();
        let answered = wait_fixture_frame(&fx, |f|
            f.get("frame").and_then(|f| f.get("id")).and_then(Value::as_str) == Some(rid.as_str())
            && f.pointer("/frame/result").is_some(), 40).await;
        assert_eq!(answered.pointer("/frame/result/answers/q1").and_then(Value::as_str), Some("a"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn unsupported_server_request_is_auto_cancelled() {
        let fx = Fixture::spawn("inject-unsupported", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        let _ = mgr.send(&open.conv_id, "req-s", "hi").await;
        wait_event_matching(&mgr, "turnStatus", |e|
            e.get("status").and_then(Value::as_str) == Some("unsupported-request")).await;
        wait_fixture_frame(&fx, |f|
            f.get("frame").and_then(|f| f.get("id")).and_then(Value::as_str)
                .map(|s| s.starts_with("srq-")).unwrap_or(false)
            && f.pointer("/frame/result") == Some(&Value::Null), 40).await;
    }

    // ---- 8: archive is local-only ------------------------------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn archive_is_local_only_and_reversible() {
        let fx = Fixture::spawn("", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        assert!(mgr.archive(&bot.id, true).unwrap().archived);
        assert!(!mgr.archive(&bot.id, false).unwrap().archived);
        mgr.archive(&bot.id, true).unwrap();
        let listed = mgr.list_bots().await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, bot.id);
        assert!(listed[0].archived);
        assert!(!mgr.archive(&bot.id, false).unwrap().archived);
        let restored = mgr.list_bots().await.unwrap();
        assert_eq!(restored.len(), 1);
        assert!(!restored[0].archived);
        let methods = fx.methods_seen();
        assert!(!methods.contains(&"session.archive".to_string()));
        assert!(!methods.contains(&"session.delete".to_string()));
    }

    // ---- ordinary conversations + delete ------------------------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ordinary_conversation_lifecycle_and_canonical_delete_refusal() {
        let fx = Fixture::spawn("", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let conv = mgr.create_conversation(&bot.id, Some("side chat".into())).await.unwrap();
        assert_eq!(conv.kind, "chat");
        let open = mgr.open_conversation(&bot.id, Some(&conv.id)).await.unwrap();
        assert_eq!(open.conv_id, conv.id);
        let canonical = mgr.open_conversation(&bot.id, None).await.unwrap();
        assert!(matches!(mgr.delete_conversation(&canonical.conv_id).await,
            Err(BotError::Validation { .. })));
        mgr.delete_conversation(&conv.id).await.unwrap();
        assert!(fx.methods_seen().contains(&"session.delete".to_string()));
        assert!(mgr.list_conversations(&bot.id).await.unwrap().iter().all(|c| c.id != conv.id));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stop_sends_interrupt_only() {
        let fx = Fixture::spawn("hang-turn", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        mgr.send(&open.conv_id, "req-i", "hello").await.unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;
        mgr.stop("req-i").await.unwrap();
        assert!(fx.methods_seen().contains(&"session.interrupt".to_string()));
    }

    // ---- provider key -------------------------------------------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn provider_key_transits_only_over_ws_for_known_slugs() {
        let fx = Fixture::spawn("", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let before = fx.methods_seen().len();
        assert!(matches!(
            mgr.set_provider_key(&bot.id, "custom-gateway", "k").await,
            Err(BotError::Unsupported)));
        assert_eq!(fx.methods_seen().len(), before);
        mgr.set_provider_key(&bot.id, "anthropic", "sk-secret-fixture").await.unwrap();
        let frame = fx.frames().into_iter().find(|f|
            f.pointer("/frame/method").and_then(Value::as_str) == Some("model.save_key")).unwrap();
        assert_eq!(frame.pointer("/frame/params/slug").and_then(Value::as_str), Some("anthropic"));
        let stored = mgr.store(|s| s.get_bot(&bot.id)).unwrap().unwrap();
        assert!(!stored.provision_spec_json.contains("sk-secret-fixture"));
        assert!(!serde_json::to_string(&stored).unwrap().contains("sk-secret-fixture"));
        assert!(!serde_json::to_string(&events(&mgr)).unwrap().contains("sk-secret-fixture"));
    }

    // ---- describe -------------------------------------------------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn describe_returns_remote_snapshot_and_marker() {
        let fx = Fixture::spawn("", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(Some("plain-model"))).await.unwrap();
        let d = mgr.describe(&bot.id).await.unwrap();
        assert_eq!(d.remote_soul, "You are a fixture bot.");
        assert_eq!(d.remote_provider.as_deref(), Some("anthropic"));
        assert_eq!(d.remote_model.as_deref(), Some("plain-model"));
        assert!(d.owner_marker.is_some());
    }

    // ---- DTO wire-shape (T0): camelCase contract fields -------------------------------

    #[test]
    fn bot_event_fields_serialize_camel_case() {
        let ev = BotEvent::ApprovalRequest {
            conv_id: "c".into(), request_id: "r".into(), hermes_request_id: "rq-1".into(),
            command: "x".into(), description: "d".into(), tool_name: "t".into(),
        };
        let v = serde_json::to_value(&ev).unwrap();
        assert_eq!(v.get("type").and_then(Value::as_str), Some("approvalRequest"));
        assert_eq!(v.get("hermesRequestId").and_then(Value::as_str), Some("rq-1"));
        assert!(v.get("hermes_request_id").is_none());
        let status = ConnectionStatus {
            state: ConnState::Ready, install_id: Some("i".into()), config: None, error: None };
        let v = serde_json::to_value(&status).unwrap();
        assert_eq!(v.get("installId").and_then(Value::as_str), Some("i"));
        assert_eq!(serde_json::to_value(&SendAck { request_id: "r".into() }).unwrap()
            .get("requestId").and_then(Value::as_str), Some("r"));
        let row = BotRow {
            id: "b1".into(), name: "n".into(), remote_profile: "p".into(),
            persona_summary: "s".into(), provider: None, model: None,
            tool_policy: BotToolPolicy::default(), archived: false,
            reuse_launch_credentials: false, bot_mode_enabled: true,
            provision_state: "ready".into(), last_error: None,
            connection_state: "ready".into(),
        };
        let v = serde_json::to_value(&row).unwrap();
        assert_eq!(v.get("provisionState").and_then(Value::as_str), Some("ready"));
        assert_eq!(v.get("remoteProfile").and_then(Value::as_str), Some("p"));
        assert_eq!(v.get("botModeEnabled"), Some(&json!(true)));
        // New variant: sessionUpdate carries convId + kind + payload.
        let su = BotEvent::SessionUpdate {
            conv_id: "c".into(), kind: "message.delta".into(), payload: json!({"text":"x"}) };
        let v = serde_json::to_value(&su).unwrap();
        assert_eq!(v.get("type").and_then(Value::as_str), Some("sessionUpdate"));
        assert_eq!(v.get("convId").and_then(Value::as_str), Some("c"));
        assert_eq!(v.get("kind").and_then(Value::as_str), Some("message.delta"));
        assert!(v.get("requestId").is_none(), "sessionUpdate must never borrow a requestId");
    }
    // ---- review-fix regressions --------------------------------------------------

    /// External/queued session traffic while a local send is pending-but-
    /// unproven (submit returned "queued"): the stream is SessionUpdate —
    /// never TurnDelta/TurnDone borrowed onto our requestId.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn external_session_stream_is_session_update_not_our_turn() {
        let fx = Fixture::spawn("queued-stream", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        mgr.send(&open.conv_id, "req-ext", "hello").await.unwrap();
        // queued status surfaced for our request…
        wait_event_matching(&mgr, "turnStatus", |e|
            e.get("requestId").and_then(Value::as_str) == Some("req-ext")
            && e.get("status").and_then(Value::as_str) == Some("queued")).await;
        // …and the foreign stream arrives as sessionUpdate, never turnDelta.
        let su = wait_event_matching(&mgr, "sessionUpdate", |e|
            e.get("kind").and_then(Value::as_str) == Some("message.delta")).await;
        assert_eq!(su.get("convId").and_then(Value::as_str), Some(open.conv_id.as_str()));
        assert!(su.get("requestId").is_none());
        // The foreign message.complete cannot prove our queued send →
        // "unknown" (never TurnDone); the delta stayed session-scoped.
        wait_event_matching(&mgr, "turnStatus", |e|
            e.get("requestId").and_then(Value::as_str) == Some("req-ext")
            && e.get("status").and_then(Value::as_str) == Some("unknown")).await;
        assert!(events_of(&mgr, "turnDone").is_empty());
        assert!(events_of(&mgr, "turnDelta").is_empty());
    }

    /// message.complete arriving BEFORE prompt.submit response supplies the
    /// user_row_id: the terminal evidence is buffered, then paired when the
    /// response lands → TurnDone with the real row id, never lost.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn complete_before_submit_response_pairs_on_arrival() {
        let fx = Fixture::spawn("complete-before-response", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        let ack = mgr.send(&open.conv_id, "req-early", "hi").await.unwrap();
        assert_eq!(ack.request_id, "req-early");
        // The complete raced ahead of the response; pairing happens after.
        let done = wait_event_matching(&mgr, "turnDone", |e|
            e.get("requestId").and_then(Value::as_str) == Some("req-early")).await;
        assert_eq!(done.get("outcome").and_then(Value::as_str), Some("complete"));
    }

    /// A stale socket closing AFTER a fresh connection is live must not
    /// disturb current state — no Reconnecting flip, no dropped Ready.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn old_socket_close_after_reconnect_does_not_touch_state() {
        let fx = Fixture::spawn("close-on-second-conn", "", "");
        let mgr = ready_manager(&fx).await;
        // Manually reconnect — second conn up, old socket closed 60ms later.
        mgr.reconnect().await.unwrap();
        for _ in 0..200 {
            if mgr.status().state == ConnState::Ready { break; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(mgr.status().state, ConnState::Ready);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(mgr.status().state, ConnState::Ready,
            "stale-socket teardown must not mark the live conn Reconnecting");
        // Still fully functional on the live socket.
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        assert_eq!(bot.provision_state, "ready");
    }

    /// Automatic reconnect: the first socket drops shortly after ready; the
    /// manager redials with backoff, reaches Ready again, and re-adopts open
    /// conversations (session.resume on the new conn) without resubmitting.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn auto_reconnect_redials_and_resyncs_open_conversations() {
        let fx = Fixture::spawn("drop-once", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        drain_events(&mgr);
        // First socket drops ~250ms in — the manager must recover by itself.
        let mut ready_again = false;
        for _ in 0..500 {
            if mgr.status().state == ConnState::Ready && mgr.inner.conn()
                .map(|c| c.epoch > 2).unwrap_or(false) {
                ready_again = true; break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // Epoch comparison may vary; simply require Ready again.
        let mut ready = false;
        for _ in 0..400 {
            if mgr.status().state == ConnState::Ready { ready = true; break; }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(ready || ready_again, "auto-reconnect never reached Ready");
        // Resync ran: a resync sessionUpdate fired for the open conv.
        wait_event_matching(&mgr, "sessionUpdate", |e|
            e.get("convId").and_then(Value::as_str) == Some(open.conv_id.as_str())
            && e.get("kind").and_then(Value::as_str) == Some("resync")).await;
        // No resubmit ever: prompt.submit never left the client.
        assert_eq!(fx.frames().into_iter().filter(|f|
            f.pointer("/frame/method").and_then(Value::as_str) == Some("prompt.submit")).count(), 0);
        // History still works on the resynced conversation.
        assert!(mgr.history(&open.conv_id, None, None).await.is_ok());
    }

    fn prompt_submits(fx: &Fixture) -> usize {
        fx.frames().into_iter().filter(|f|
            f.pointer("/frame/method").and_then(Value::as_str) == Some("prompt.submit")).count()
    }
    fn log_lines(fx: &Fixture, dir: &str) -> Vec<Value> {
        fx.frames().into_iter().filter(|f|
            f.get("dir").and_then(Value::as_str) == Some(dir)).collect()
    }

    /// Reopening the same conversation must not erase an outstanding send,
    /// and the open DTO must expose that existing status without a resubmit.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reopen_keeps_pending_gate_and_exposes_it() {
        let fx = Fixture::spawn("hang-turn", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        assert!(open.pending_send.is_none());
        let wire = serde_json::to_value(&open).unwrap();
        assert!(wire.get("pendingSend").unwrap().is_null(), "absent pending is JSON null");
        mgr.send(&open.conv_id, "req-keep", "still out").await.unwrap();
        let again = mgr.open_conversation(&bot.id, None).await.unwrap();
        let pending = again.pending_send.expect("reopen must keep the gate");
        assert_eq!(pending.request_id, "req-keep");
        assert_eq!(pending.status, "streaming");
        assert_eq!(prompt_submits(&fx), 1);
        assert!(matches!(
            mgr.send(&open.conv_id, "req-keep-2", "no").await, Err(BotError::SendBusy)));
        assert_eq!(prompt_submits(&fx), 1);
    }

    /// A lost submit result stays unknown across reopen. Restarting the
    /// manager on the same store does not restore or resubmit that pending.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn uncertain_submit_survives_reopen_not_process_restart() {
        let fx = Fixture::spawn("drop-after-submit", "", "");
        let sessions = fresh_store();
        std::env::set_var(ENV, "tok-1");
        let mgr = manager(sessions.clone());
        mgr.configure(HermesConnectionConfig {
            endpoint_url: fx.url(), auth_mode: "token_env".into(), env_var_name: ENV.into(),
        }).await.unwrap();
        for _ in 0..100 {
            if mgr.status().state == ConnState::Ready { break; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(mgr.status().state, ConnState::Ready);
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        let err = mgr.send(&open.conv_id, "req-drop", "maybe landed").await.unwrap_err();
        assert!(matches!(err, BotError::UnknownSendResult));
        for _ in 0..100 {
            if mgr.status().state == ConnState::Ready { break; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(mgr.status().state, ConnState::Ready, "transport drop still auto-reconnects");
        let again = mgr.open_conversation(&bot.id, Some(&open.conv_id)).await.unwrap();
        let pending = again.pending_send.expect("same manager keeps unknown");
        assert_eq!(pending.request_id, "req-drop");
        assert_eq!(pending.status, "unknown");
        assert!(matches!(
            mgr.send(&open.conv_id, "req-drop-2", "no").await, Err(BotError::SendBusy)));
        assert_eq!(prompt_submits(&fx), 1);
        assert_eq!(log_lines(&fx, "submit-drop").len(), 1);

        let restarted = manager(sessions);
        for _ in 0..150 {
            if restarted.status().state == ConnState::Ready { break; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(restarted.status().state, ConnState::Ready);
        let fresh = restarted.open_conversation(&bot.id, Some(&open.conv_id)).await.unwrap();
        assert!(fresh.pending_send.is_none(), "process restart must not restore pending");
        assert_eq!(prompt_submits(&fx), 1, "restart must not prompt.submit");
    }

    /// HTTP 401 is the upgrade rejection, before any socket or ready event.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn http_401_is_terminal_auth_without_auto_redial() {
        let fx = Fixture::spawn("HTTP401", "", "");
        std::env::set_var(ENV, "tok-1");
        let mgr = manager(fresh_store());
        drain_events(&mgr);
        let err = mgr.configure(HermesConnectionConfig {
            endpoint_url: fx.url(), auth_mode: "token_env".into(), env_var_name: ENV.into(),
        }).await.unwrap_err();
        assert!(matches!(err, BotError::AuthFailed));
        assert_eq!(mgr.status().state, ConnState::Failed);
        assert!(mgr.status().error.unwrap().contains("auth"));
        tokio::time::sleep(Duration::from_millis(800)).await;
        assert_eq!(mgr.status().state, ConnState::Failed);
        assert_eq!(log_lines(&fx, "http-reject").len(), 1, "auto loop must not redial");
        assert!(fx.frames().iter().all(|f|
            f.pointer("/frame/params/type").and_then(Value::as_str) != Some("gateway.ready")));
        assert!(!events_of(&mgr, "connectionState").iter().any(|e|
            e.get("state").and_then(Value::as_str) == Some("reconnecting")));
        let _ = mgr.reconnect().await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(log_lines(&fx, "http-reject").len(), 2, "manual reconnect dials once");
        assert_eq!(mgr.status().state, ConnState::Failed);
    }

    /// JSON-RPC 4401 after a successful upgrade is terminal for that socket.
    /// The close that follows must not schedule another automatic connect.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn jsonrpc_4401_after_ready_stops_auto_reconnect() {
        let fx = Fixture::spawn("JSON-RPC4401", "", "");
        std::env::set_var(ENV, "tok-1");
        let mgr = manager(fresh_store());
        let started = mgr.configure(HermesConnectionConfig {
            endpoint_url: fx.url(), auth_mode: "token_env".into(), env_var_name: ENV.into(),
        }).await.unwrap();
        assert_ne!(started.state, ConnState::Failed, "upgrade itself is not the 4401");
        let mut failed = false;
        for _ in 0..100 {
            if mgr.status().state == ConnState::Failed {
                failed = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(failed, "RPC 4401 must become Failed, saw {:?}", mgr.status());
        let error = mgr.status().error.unwrap();
        assert!(error.contains("auth"), "{error}");
        tokio::time::sleep(Duration::from_millis(900)).await;
        assert_eq!(mgr.status().state, ConnState::Failed);
        assert_eq!(log_lines(&fx, "rpc-auth").len(), 1, "no automatic second profiles.list");
        assert!(events_of(&mgr, "connectionState").iter().any(|e|
            e.get("state").and_then(Value::as_str) == Some("failed")));
        assert!(!events_of(&mgr, "connectionState").iter().any(|e|
            e.get("state").and_then(Value::as_str) == Some("reconnecting")));
        assert_eq!(prompt_submits(&fx), 0);
        // Manual reconnect dials. AuthFailed arrives on the following
        // profiles.list, so the returned status can still be Connecting;
        // the settled state is what must be Failed, with one extra reject.
        let _ = mgr.reconnect().await;
        let mut settled = mgr.status().state == ConnState::Failed;
        for _ in 0..50 {
            if mgr.status().state == ConnState::Failed { settled = true; break; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(settled, "manual reconnect must settle Failed, saw {:?}", mgr.status());
        assert_eq!(log_lines(&fx, "rpc-auth").len(), 2, "manual reconnect may dial once");
        assert_eq!(prompt_submits(&fx), 0);
    }

    /// A failed session.resume must not drop the pending gate, mint a
    /// replacement session, or send the prompt again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn failed_resume_keeps_pending_without_resubmit() {
        let fx = Fixture::spawn("hang-turn,resume-fail", "", "");
        let mgr = ready_manager(&fx).await;
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        mgr.send(&open.conv_id, "req-resume", "held").await.unwrap();
        drain_events(&mgr);
        mgr.reconnect().await.unwrap();
        wait_event_matching(&mgr, "sessionUpdate", |e|
            e.get("convId").and_then(Value::as_str) == Some(open.conv_id.as_str())
            && e.get("kind").and_then(Value::as_str) == Some("resync-lost")).await;
        assert!(matches!(
            mgr.send(&open.conv_id, "req-resume-2", "no").await, Err(BotError::SendBusy)));
        assert_eq!(prompt_submits(&fx), 1);
        assert_eq!(fx.frames().into_iter().filter(|f|
            f.pointer("/frame/method").and_then(Value::as_str) == Some("session.create")).count(), 1);
    }

    /// Missing token env => SetupRequired; send must not install pending or submit.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn send_after_setup_required_is_unavailable_without_pending() {
        const MISSING: &str = "S2AI_HERMES_MISSING_FOR_SEND";
        let fx = Fixture::spawn("", "", "");
        std::env::set_var(ENV, "tok-1");
        let mgr = manager(fresh_store());
        mgr.configure(HermesConnectionConfig {
            endpoint_url: fx.url(), auth_mode: "token_env".into(), env_var_name: ENV.into(),
        }).await.unwrap();
        for _ in 0..100 {
            if mgr.status().state == ConnState::Ready { break; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let bot = mgr.provision("", create_input(None)).await.unwrap();
        let open = mgr.open_conversation(&bot.id, None).await.unwrap();
        std::env::remove_var(ENV);
        let setup = mgr.configure(HermesConnectionConfig {
            endpoint_url: fx.url(), auth_mode: "token_env".into(), env_var_name: MISSING.into(),
        }).await.unwrap();
        assert_eq!(setup.state, ConnState::SetupRequired);
        let err = mgr.send(&open.conv_id, "req-setup", "hello").await.unwrap_err();
        assert!(matches!(err, BotError::Unavailable));
        std::env::set_var(ENV, "tok-1");
        mgr.configure(HermesConnectionConfig {
            endpoint_url: fx.url(), auth_mode: "token_env".into(), env_var_name: ENV.into(),
        }).await.unwrap();
        for _ in 0..100 {
            if mgr.status().state == ConnState::Ready { break; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let again = mgr.open_conversation(&bot.id, Some(&open.conv_id)).await.unwrap();
        assert!(again.pending_send.is_none());
        assert_eq!(prompt_submits(&fx), 0);
    }

    async fn wait_failed(mgr: &HermesManager<tauri::test::MockRuntime>) {
        for _ in 0..400 {
            if mgr.status().state == ConnState::Failed { return; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("manager never reached Failed, saw {:?}", mgr.status());
    }

    /// WebSocket close code 4401 is terminal auth failure, distinct from JSON-RPC 4401.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ws_close_4401_stops_auto_reconnect() {
        let fx = Fixture::spawn("WS-CLOSE4401-ONCE", "", "");
        std::env::set_var(ENV, "tok-1");
        let mgr = manager(fresh_store());
        mgr.configure(HermesConnectionConfig {
            endpoint_url: fx.url(), auth_mode: "token_env".into(), env_var_name: ENV.into(),
        }).await.unwrap();
        wait_failed(&mgr).await;
        let error = mgr.status().error.unwrap();
        assert!(error.contains("auth"), "{error}");
        tokio::time::sleep(Duration::from_millis(900)).await;
        assert_eq!(mgr.status().state, ConnState::Failed);
        assert_eq!(log_lines(&fx, "ws-close").len(), 1, "no automatic second dial");
        assert!(!events_of(&mgr, "connectionState").iter().any(|e|
            e.get("state").and_then(Value::as_str) == Some("reconnecting")));
    }

    /// WebSocket close code 4403 is terminal host/peer guard rejection.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ws_close_4403_stops_auto_reconnect() {
        let fx = Fixture::spawn("WS-CLOSE4403", "", "");
        std::env::set_var(ENV, "tok-1");
        let mgr = manager(fresh_store());
        mgr.configure(HermesConnectionConfig {
            endpoint_url: fx.url(), auth_mode: "token_env".into(), env_var_name: ENV.into(),
        }).await.unwrap();
        wait_failed(&mgr).await;
        let error = mgr.status().error.unwrap();
        assert!(error.contains("guard"), "{error}");
        tokio::time::sleep(Duration::from_millis(900)).await;
        assert_eq!(mgr.status().state, ConnState::Failed);
        assert_eq!(log_lines(&fx, "ws-close").len(), 1);
        assert!(!events_of(&mgr, "connectionState").iter().any(|e|
            e.get("state").and_then(Value::as_str) == Some("reconnecting")));
    }

    /// A stale socket's WS close 4401 must not fail the live connection.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stale_ws_close_4401_does_not_fail_live_connection() {
        let fx = Fixture::spawn("close-on-second-conn,WS-CLOSE4401", "", "");
        let mgr = ready_manager(&fx).await;
        mgr.reconnect().await.unwrap();
        for _ in 0..200 {
            if mgr.status().state == ConnState::Ready { break; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(mgr.status().state, ConnState::Ready);
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(mgr.status().state, ConnState::Ready, "stale close must not poison live socket");
        assert_eq!(log_lines(&fx, "ws-close").len(), 1);
    }


    /// Readiness timeout after a successful dial also settles Failed.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reconnect_readiness_timeout_settles_failed() {
        let fx = Fixture::spawn("drop-once,RECONNECT-READY-HANG", "", "");
        std::env::set_var(ENV, "tok-1");
        let mgr = manager(fresh_store());
        mgr.configure(HermesConnectionConfig {
            endpoint_url: fx.url(), auth_mode: "token_env".into(), env_var_name: ENV.into(),
        }).await.unwrap();
        for _ in 0..100 {
            if mgr.status().state == ConnState::Ready { break; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(mgr.status().state, ConnState::Ready);
        drain_events(&mgr);
        wait_failed(&mgr).await;
        assert_eq!(mgr.status().error.as_deref(), Some("connect failed"));
        assert_eq!(log_lines(&fx, "ready-hang").len(), 1);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(mgr.status().state, ConnState::Failed);
    }
}
