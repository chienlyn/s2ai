// Session store — port of session-store.ts. SQLite WAL, messages as a whole JSON array.
// Sessions are lazily persisted: `new` only allocates an id; `append` writes on first message.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

const ARTIFACT_SCHEMA: &str = "CREATE TABLE IF NOT EXISTS session_artifacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    root TEXT NOT NULL,
    path TEXT NOT NULL,
    size INTEGER NOT NULL,
    UNIQUE(session_id, root, path)
);";

// ---- Hermes Bots module (design: docs/plans/2026-10-21-hermes-bots-design.md §2) ----
// All bot DTOs/entities are defined once in crate::hermes; session.rs owns the
// three tables below plus the SessionStore CRUD that maps them. The `sessions`
// table stays byte-identical (no bot columns): remote Hermes is the transcript
// authority, bot_conversations rows are local navigation entries only.

pub(crate) const BOTS_SCHEMA: &str = "CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    remote_profile TEXT NOT NULL UNIQUE,
    persona_summary TEXT NOT NULL DEFAULT '',
    provider TEXT,
    model TEXT,
    tool_policy TEXT NOT NULL DEFAULT '{}',
    archived INTEGER NOT NULL DEFAULT 0,
    reuse_launch_credentials INTEGER NOT NULL DEFAULT 0,
    bot_mode_enabled INTEGER NOT NULL DEFAULT 1,
    provision_state TEXT NOT NULL DEFAULT 'draft',
    provision_spec TEXT NOT NULL DEFAULT '{}',
    owner_nonce TEXT,
    install_id_at_create TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_bots_archived ON bots(archived, updated_at DESC);

CREATE TABLE IF NOT EXISTS bot_conversations (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id),
    kind TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    remote_stored_key TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS hermes_connection (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    endpoint_url TEXT NOT NULL DEFAULT '',
    auth_mode TEXT NOT NULL DEFAULT 'token_env',
    env_var_name TEXT NOT NULL DEFAULT '',
    install_id TEXT,
    updated_at INTEGER NOT NULL
);";

// Re-export: the struct definitions have exactly one owner (hermes.rs); IPC and
// tests may name them via session:: without importing hermes internals.
pub use crate::native_shared::{BotConversation, BotCreate, BotStoredRow, HermesConnectionConfig};

fn table_columns(conn: &Connection, table: &str) -> Result<Vec<String>, String> {
    conn.prepare(&format!("PRAGMA table_info({table})")).map_err(|e| e.to_string())?
        .query_map([], |r| r.get::<_, String>(1)).map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactRow {
    pub id: i64,
    pub path: String,
    pub size: u64,
    pub missing: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRow {
    pub id: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub title: String,
    pub profile_id: Option<String>,
    pub model: Option<String>,
    /// 'action' = from selection popup; 'chat' = chat window
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionWithMessages {
    #[serde(flatten)]
    pub row: SessionRow,
    pub messages: Vec<ChatMessage>,
    pub action_context: Option<crate::ai::ActionContext>,
    pub profile_snapshot: Option<crate::ai::PromptProfile>,
    pub opencode_session: Option<crate::native_shared::NativeSession>,
}

fn db_path() -> std::path::PathBuf {
    crate::storage::current().data_directory.join("sessions.db")
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn new_id() -> String {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    format!("{:x}-{:x}-{:x}", now_ms(), std::process::id(), NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
}

pub struct SessionStore {
    conn: Connection,
}

impl SessionStore {
    pub fn open() -> Result<Self, String> {
        Self::open_at(&db_path())
    }

    /// Constructor seam for per-instance tests (T1 review): open the store at
    /// an explicit path instead of the process-global APPDATA-derived one.
    /// Same migration + WAL setup as `open()`.
    pub fn open_at(path: &std::path::Path) -> Result<Self, String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let conn = Connection::open(path).map_err(|e| format!("open {}: {}", path.display(), e))?;
        conn.pragma_update(None, "journal_mode", "WAL").map_err(|e| e.to_string())?;
        Self::migrate(&conn)?;
        Ok(Self { conn })
    }

    /// Idempotent schema migration; upgrades any pre-bots sessions.db in place.
    /// `sessions`/`session_artifacts` semantics unchanged; bots tables additive only.
    fn migrate(conn: &Connection) -> Result<(), String> {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                title TEXT NOT NULL DEFAULT '',
                profile_id TEXT,
                model TEXT,
                source TEXT NOT NULL DEFAULT 'chat',
                messages TEXT NOT NULL DEFAULT '[]'
            );
            CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);",
        )
        .map_err(|e| e.to_string())?;
        // Migration: older db may lack `source`
        let _ = conn.execute_batch("ALTER TABLE sessions ADD COLUMN source TEXT NOT NULL DEFAULT 'chat'");
        for (column, ddl) in [
            ("action_context", "ALTER TABLE sessions ADD COLUMN action_context TEXT"),
            ("opencode_session", "ALTER TABLE sessions ADD COLUMN opencode_session TEXT"),
            ("profile_snapshot", "ALTER TABLE sessions ADD COLUMN profile_snapshot TEXT"),
        ] {
            if !table_columns(conn, "sessions")?.iter().any(|c| c == column) {
                conn.execute_batch(ddl).map_err(|e| e.to_string())?;
            }
        }
        conn.execute_batch(ARTIFACT_SCHEMA).map_err(|e|e.to_string())?;
        // Hermes Bots module tables (design §2.1-2.2); additive only.
        conn.execute_batch(BOTS_SCHEMA).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn new_id(&self) -> String {
        new_id()
    }

    pub fn set_profile_snapshot(&self, id: &str, profile: &crate::ai::PromptProfile) -> Result<(), String> {
        self.conn.execute("UPDATE sessions SET profile_snapshot=?, profile_id=? WHERE id=? AND profile_snapshot IS NULL",
            params![serde_json::to_string(profile).map_err(|e|e.to_string())?, if profile.id.is_empty() {None} else {Some(&profile.id)}, id])
            .map(|_|()).map_err(|e|e.to_string())
    }

    pub fn message_tasks(&self, parent: &str) -> Result<Vec<SessionWithMessages>, String> {
        let mut stmt = self.conn.prepare("SELECT id FROM sessions WHERE source='action' ORDER BY created_at, id").map_err(|e|e.to_string())?;
        let ids = stmt.query_map([], |r|r.get::<_,String>(0)).map_err(|e|e.to_string())?
            .collect::<Result<Vec<_>,_>>().map_err(|e|e.to_string())?;
        let mut children = Vec::new();
        for id in ids {
            if self.action_context(&id)?.as_ref().and_then(|a|a.parent_session_id.as_deref()) == Some(parent) {
                if let Some(child) = self.get(&id)? { children.push(child); }
            }
        }
        Ok(children)
    }

    pub fn action_context(&self, id: &str) -> Result<Option<crate::ai::ActionContext>, String> {
        let raw: Option<String> = self.conn.query_row("SELECT action_context FROM sessions WHERE id=?", params![id], |r| r.get(0))
            .optional().map_err(|e| e.to_string())?.flatten();
        raw.map(|s| serde_json::from_str(&s).map_err(|e| format!("Cannot read action configuration: {e}"))).transpose()
    }

    pub fn set_action_context(&self, id: &str, context: &crate::ai::ActionContext) -> Result<(), String> {
        let raw = serde_json::to_string(context).map_err(|e| e.to_string())?;
        self.conn.execute("UPDATE sessions SET action_context=? WHERE id=?", params![raw, id])
            .map(|_| ()).map_err(|e| e.to_string())
    }

    fn ensure_exists(&self, id: &str, source: &str) -> Result<(), String> {
        let exists: bool = self
            .conn
            .query_row("SELECT 1 FROM sessions WHERE id=?", params![id], |_| Ok(true))
            .unwrap_or(false);
        if !exists {
            let now = now_ms();
            self.conn
                .execute(
                    "INSERT INTO sessions (id, created_at, updated_at, title, source, messages) VALUES (?,?,?,'',?,'[]')",
                    params![id, now, now, source],
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn append(&self, id: &str, source: &str, new_msgs: &[ChatMessage]) -> Result<(), String> {
        self.ensure_exists(id, source)?;
        let existing = self.get(id)?;
        let existing_title = existing
            .as_ref()
            .map(|s| s.row.title.clone())
            .filter(|t| !t.is_empty());
        let mut merged = existing.map(|s| s.messages).unwrap_or_default();
        merged.extend(new_msgs.iter().cloned());

        // title = first user message's first 40 chars, if not set
        let title = existing_title
            .or_else(|| {
                new_msgs
                    .iter()
                    .find(|m| m.role == "user" && !m.content.trim().is_empty())
                    .map(|m| m.content.chars().take(40).collect())
            })
            .unwrap_or_default();

        self.conn
            .execute(
                "UPDATE sessions SET messages=?, updated_at=?, title=? WHERE id=?",
                params![serde_json::to_string(&merged).unwrap(), now_ms(), title, id],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// The native branch must never advance without its corresponding final answer.
    pub fn complete_opencode(&self, id: &str, text: String, native: &crate::native_shared::NativeSession) -> Result<(), String> {
        let transaction = self.conn.unchecked_transaction().map_err(|e|e.to_string())?;
        self.append(id,"action",&[ChatMessage{role:"assistant".into(),content:text}])?;
        self.conn.execute("UPDATE sessions SET opencode_session=? WHERE id=?",
            params![serde_json::to_string(native).map_err(|e|e.to_string())?,id]).map_err(|e|e.to_string())?;
        transaction.commit().map_err(|e|e.to_string())
    }

    pub fn get(&self, id: &str) -> Result<Option<SessionWithMessages>, String> {
        let row = self
            .conn
            .query_row(
                "SELECT id, created_at, updated_at, title, profile_id, model, source, messages FROM sessions WHERE id=?",
                params![id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?,
                        r.get::<_, String>(3)?, r.get::<_, Option<String>>(4)?,
                        r.get::<_, Option<String>>(5)?, r.get::<_, String>(6)?,
                        r.get::<_, String>(7)?,
                    ))
                },
            )
            .ok();
        match row {
            None => Ok(None),
            Some((id, ca, ua, title, pid, model, source, msgs)) => Ok(Some(SessionWithMessages {
                row: SessionRow { id: id.clone(), created_at: ca, updated_at: ua, title, profile_id: pid, model, source },
                messages: serde_json::from_str(&msgs).map_err(|e| format!("Cannot read session messages: {}", e))?,
                action_context: self.action_context(&id)?,
                profile_snapshot: {
                    let raw: Option<String> = self.conn.query_row("SELECT profile_snapshot FROM sessions WHERE id=?",params![id],|r|r.get(0)).map_err(|e|e.to_string())?;
                    raw.map(|s|serde_json::from_str(&s).map_err(|e|format!("Cannot read profile snapshot: {e}"))).transpose()?
                },
                opencode_session: {
                    let raw: Option<String> = self.conn.query_row("SELECT opencode_session FROM sessions WHERE id=?",params![id],|r|r.get(0)).map_err(|e|e.to_string())?;
                    raw.map(|s|serde_json::from_str(&s).map_err(|e|format!("Cannot read OpenCode session: {e}"))).transpose()?
                },
            })),
        }
    }

    pub fn list(&self, limit: i64) -> Result<Vec<SessionRow>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, created_at, updated_at, title, profile_id, model, source FROM sessions WHERE messages != '[]' ORDER BY updated_at DESC LIMIT ?",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![limit], |r| {
                Ok(SessionRow {
                    id: r.get(0)?, created_at: r.get(1)?, updated_at: r.get(2)?,
                    title: r.get(3)?, profile_id: r.get(4)?, model: r.get(5)?, source: r.get(6)?,
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    pub fn record_artifacts(&self, id: &str, records: &[crate::artifact::Record]) -> Result<(), String> {
        let transaction = self.conn.unchecked_transaction().map_err(|e|e.to_string())?;
        for record in records {
            self.conn.execute("INSERT INTO session_artifacts (session_id, root, path, size)
                SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM sessions WHERE id=?)
                ON CONFLICT(session_id,root,path) DO UPDATE SET size=excluded.size",
                params![id,record.root.to_string_lossy(),record.path,record.size,id]).map_err(|e|e.to_string())?;
        }
        transaction.commit().map_err(|e|e.to_string())
    }

    pub fn artifacts(&self, id: &str) -> Result<Vec<ArtifactRow>, String> {
        let mut statement = self.conn.prepare("SELECT a.id,a.root,a.path,a.size FROM session_artifacts a
            JOIN sessions s ON s.id=a.session_id WHERE a.session_id=? ORDER BY a.id DESC LIMIT 256").map_err(|e|e.to_string())?;
        let rows = statement.query_map(params![id], |r|Ok((r.get::<_,i64>(0)?,crate::artifact::Record {
            root:r.get::<_,String>(1)?.into(),path:r.get(2)?,size:r.get(3)?
        }))).map_err(|e|e.to_string())?.collect::<Result<Vec<_>,_>>().map_err(|e|e.to_string())?;
        Ok(rows.into_iter().map(|(id,record)|ArtifactRow {
            id,missing:crate::artifact::resolve(&record).is_err(),path:record.path,size:record.size
        }).collect())
    }

    pub fn artifact(&self, session: &str, id: i64) -> Result<crate::artifact::Record, String> {
        self.conn.query_row("SELECT a.root,a.path,a.size FROM session_artifacts a
            JOIN sessions s ON s.id=a.session_id WHERE a.session_id=? AND a.id=?",params![session,id],|r|Ok(crate::artifact::Record {
                root:r.get::<_,String>(0)?.into(),path:r.get(1)?,size:r.get(2)?
            })).optional().map_err(|e|e.to_string())?.ok_or_else(||"产物不属于此会话或已被移除".into())
    }

    pub fn delete(&self, id: &str) -> Result<(), String> {
        let transaction = self.conn.unchecked_transaction().map_err(|e|e.to_string())?;
        self.conn.execute("DELETE FROM session_artifacts WHERE session_id=?", params![id]).map_err(|e|e.to_string())?;
        self.conn.execute("DELETE FROM sessions WHERE id=?", params![id]).map_err(|e| e.to_string())?;
        transaction.commit().map_err(|e|e.to_string())
    }

    // ---------- Hermes Bots storage (design §2; DTOs owned by crate::hermes) ----------

    /// Deterministic remote profile name derived from the local bot id:
    /// `s2ai-bot-<bot_id>` (design §2.3). Same bot_id always yields the same
    /// remote_profile; a 4062 name conflict alone is never ownership proof.
    pub fn remote_profile_name(bot_id: &str) -> String {
        format!("s2ai-bot-{bot_id}")
    }

    /// Fresh local bot id ('bot-' prefixed). The id is generated before any
    /// remote call so a lost `profiles.create` response still leaves a durable
    /// local row to retry against.
    pub fn new_bot_id(&self) -> String {
        format!("bot-{}", new_id())
    }

    /// Unique-per-call ownership nonce written into the remote `ui_meta.s2ai`
    /// marker and kept in `bots.owner_nonce`. Correlation check only — a
    /// uniqueness token (time+pid+counter), NOT random, NOT a security
    /// boundary (design §2.3 — ui_meta is mutable per-key CAS metadata).
    pub fn new_owner_nonce() -> String {
        format!("nonce-{}", new_id())
    }

    /// Insert a fresh `draft` bot row from the create input plus the desired
    /// provision spec. `input` is cloned into the spec alongside
    /// `owner_nonce`; the spec JSON never carries secrets (provider keys only
    /// transit `model.save_key`, never this table).
    pub fn create_bot(&self, input: &BotCreate, owner_nonce: &str) -> Result<BotStoredRow, String> {
        let id = self.new_bot_id();
        let remote_profile = Self::remote_profile_name(&id);
        let now = now_ms();
        let spec = serde_json::json!({
            "name": input.name,
            "soul": input.soul,
            "provider": input.provider,
            "model": input.model,
            "toolPolicy": input.tool_policy,
            "botMode": input.bot_mode,
            "reuseLaunchCredentials": input.reuse_launch_credentials,
            "ownerNonce": owner_nonce,
        });
        self.conn.execute(
            "INSERT INTO bots (id, name, remote_profile, persona_summary, provider, model,
                tool_policy, archived, reuse_launch_credentials, bot_mode_enabled,
                provision_state, provision_spec, owner_nonce, install_id_at_create,
                created_at, updated_at, last_error)
             VALUES (?,?,?,?,?,?,?,0,?,?,'draft',?,?,NULL,?,?,'')",
            params![
                id, input.name, remote_profile,
                input.soul.chars().take(120).collect::<String>(),
                input.provider, input.model,
                serde_json::to_string(&input.tool_policy).map_err(|e| e.to_string())?,
                input.reuse_launch_credentials as i64,
                input.bot_mode as i64,
                spec.to_string(), owner_nonce, now, now,
            ],
        ).map_err(|e| e.to_string())?;
        self.get_bot(&id)?.ok_or_else(|| "bot insert did not persist".into())
    }

    fn bot_from_row(r: &rusqlite::Row) -> rusqlite::Result<BotStoredRow> {
        Ok(BotStoredRow {
            id: r.get(0)?, name: r.get(1)?, remote_profile: r.get(2)?,
            persona_summary: r.get(3)?, provider: r.get(4)?, model: r.get(5)?,
            tool_policy_json: r.get(6)?,
            archived: r.get::<_, i64>(7)? != 0,
            reuse_launch_credentials: r.get::<_, i64>(8)? != 0,
            bot_mode_enabled: r.get::<_, i64>(9)? != 0,
            provision_state: r.get(10)?, provision_spec_json: r.get(11)?,
            owner_nonce: r.get(12)?, install_id_at_create: r.get(13)?,
            created_at: r.get(14)?, updated_at: r.get(15)?, last_error: r.get(16)?,
        })
    }

    const BOT_COLS: &'static str = "id, name, remote_profile, persona_summary, provider, model,
        tool_policy, archived, reuse_launch_credentials, bot_mode_enabled,
        provision_state, provision_spec, owner_nonce, install_id_at_create,
        created_at, updated_at, last_error";

    pub fn get_bot(&self, id: &str) -> Result<Option<BotStoredRow>, String> {
        self.conn.query_row(
            &format!("SELECT {} FROM bots WHERE id=?", Self::BOT_COLS),
            params![id], Self::bot_from_row,
        ).optional().map_err(|e| e.to_string())
    }

    /// All bots newest-first; pass `include_archived=false` for the active list.
    pub fn list_bots(&self, include_archived: bool) -> Result<Vec<BotStoredRow>, String> {
        let sql = if include_archived {
            format!("SELECT {} FROM bots ORDER BY updated_at DESC", Self::BOT_COLS)
        } else {
            format!("SELECT {} FROM bots WHERE archived=0 ORDER BY updated_at DESC", Self::BOT_COLS)
        };
        let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], Self::bot_from_row).map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Local display-name patch; also refreshes `persona_summary` when given.
    /// Remote-facing fields (provider/model/tool_policy/provision_*) are updated
    /// only via `update_bot_provision`/`update_bot_remote_cache` from manager
    /// write-backs — this method never touches them.
    pub fn update_bot_name(&self, id: &str, name: &str, persona_summary: Option<&str>) -> Result<BotStoredRow, String> {
        match persona_summary {
            Some(summary) => self.conn.execute(
                "UPDATE bots SET name=?, persona_summary=?, updated_at=? WHERE id=?",
                params![name, summary, now_ms(), id],
            ),
            None => self.conn.execute(
                "UPDATE bots SET name=?, updated_at=? WHERE id=?",
                params![name, now_ms(), id],
            ),
        }.map_err(|e| e.to_string())?;
        self.get_bot(id)?.ok_or_else(|| format!("unknown bot {id}"))
    }

    /// Pure-local reversible archive. The manager must never emit a remote
    /// `session.archive`/profile DELETE for this (design §1 archiving row).
    pub fn set_bot_archived(&self, id: &str, archived: bool) -> Result<BotStoredRow, String> {
        self.conn.execute(
            "UPDATE bots SET archived=?, updated_at=? WHERE id=?",
            params![archived as i64, now_ms(), id],
        ).map_err(|e| e.to_string())?;
        self.get_bot(id)?.ok_or_else(|| format!("unknown bot {id}"))
    }

    /// Persist provisioning progress so `bot_provision_retry` can resume after
    /// restart. `provision_state` values: draft|creating|marking_owner|
    /// configuring|ready|failed|ambiguous (design §4.2). The desired spec JSON
    /// is rewritten wholesale — it is the durable contract of what remains
    /// unapplied; partial results already applied remotely stay applied
    /// (profiles.configure is per-section nontransactional, P0.3).
    pub fn update_bot_provision(
        &self, id: &str, provision_state: &str,
        provision_spec_json: Option<&str>, last_error: Option<&str>,
        install_id_at_create: Option<&str>,
    ) -> Result<BotStoredRow, String> {
        self.conn.execute(
            "UPDATE bots SET provision_state=?, provision_spec=COALESCE(?, provision_spec),
                last_error=?, install_id_at_create=COALESCE(?, install_id_at_create),
                updated_at=? WHERE id=?",
            params![provision_state, provision_spec_json, last_error, install_id_at_create, now_ms(), id],
        ).map_err(|e| e.to_string())?;
        self.get_bot(id)?.ok_or_else(|| format!("unknown bot {id}"))
    }

    /// Cache remote-observed pin/soul summary after profiles.describe/configure;
    /// the remote profile remains authoritative — these columns are display
    /// caches only.
    pub fn update_bot_remote_cache(
        &self, id: &str, provider: Option<&str>, model: Option<&str>,
        tool_policy_json: Option<&str>, persona_summary: Option<&str>,
    ) -> Result<BotStoredRow, String> {
        self.conn.execute(
            "UPDATE bots SET provider=COALESCE(?, provider), model=COALESCE(?, model),
                tool_policy=COALESCE(?, tool_policy),
                persona_summary=COALESCE(?, persona_summary), updated_at=? WHERE id=?",
            params![provider, model, tool_policy_json, persona_summary, now_ms(), id],
        ).map_err(|e| e.to_string())?;
        self.get_bot(id)?.ok_or_else(|| format!("unknown bot {id}"))
    }

    // ---------- bot_conversations (local navigation rows only) ----------

    /// Insert a navigation row. `kind` is 'canonical'|'chat';
    /// `remote_stored_key` caches the Hermes stored_session_id resolved on open
    /// (a cache, not identity — canonical identity is the remote title "Bot Chat").
    pub fn create_bot_conversation(&self, bot_id: &str, kind: &str, title: &str) -> Result<BotConversation, String> {
        let id = new_id();
        let now = now_ms();
        self.conn.execute(
            "INSERT INTO bot_conversations (id, bot_id, kind, title, remote_stored_key,
                archived, created_at, updated_at) VALUES (?,?,?,?,NULL,0,?,?)",
            params![id, bot_id, kind, title, now, now],
        ).map_err(|e| e.to_string())?;
        self.get_bot_conversation(&id)?.ok_or_else(|| "conversation insert did not persist".into())
    }

    pub fn upsert_bot_conversation(&self, conv: &BotConversation) -> Result<(), String> {
        self.conn.execute(
            "INSERT INTO bot_conversations (id, bot_id, kind, title, remote_stored_key,
                archived, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)
             ON CONFLICT(id) DO UPDATE SET title=excluded.title,
                remote_stored_key=excluded.remote_stored_key,
                archived=excluded.archived, updated_at=excluded.updated_at",
            params![conv.id, conv.bot_id, conv.kind, conv.title, conv.remote_stored_key,
                conv.archived as i64, conv.created_at, conv.updated_at],
        ).map(|_| ()).map_err(|e| e.to_string())
    }

    fn conv_from_row(r: &rusqlite::Row) -> rusqlite::Result<BotConversation> {
        Ok(BotConversation {
            id: r.get(0)?, bot_id: r.get(1)?, kind: r.get(2)?, title: r.get(3)?,
            remote_stored_key: r.get(4)?, archived: r.get::<_, i64>(5)? != 0,
            created_at: r.get(6)?, updated_at: r.get(7)?,
        })
    }

    pub fn get_bot_conversation(&self, id: &str) -> Result<Option<BotConversation>, String> {
        self.conn.query_row(
            "SELECT id, bot_id, kind, title, remote_stored_key, archived, created_at, updated_at
             FROM bot_conversations WHERE id=?",
            params![id], Self::conv_from_row,
        ).optional().map_err(|e| e.to_string())
    }

    /// Conversations of one bot newest-first; canonical rows included.
    pub fn list_bot_conversations(&self, bot_id: &str, include_archived: bool) -> Result<Vec<BotConversation>, String> {
        let sql = if include_archived {
            "SELECT id, bot_id, kind, title, remote_stored_key, archived, created_at, updated_at
             FROM bot_conversations WHERE bot_id=? ORDER BY updated_at DESC"
        } else {
            "SELECT id, bot_id, kind, title, remote_stored_key, archived, created_at, updated_at
             FROM bot_conversations WHERE bot_id=? AND archived=0 ORDER BY updated_at DESC"
        };
        let mut stmt = self.conn.prepare(sql).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![bot_id], Self::conv_from_row).map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Local archive flag on a navigation row; no remote call (design §1).
    pub fn set_bot_conversation_archived(&self, id: &str, archived: bool) -> Result<BotConversation, String> {
        self.conn.execute(
            "UPDATE bot_conversations SET archived=?, updated_at=? WHERE id=?",
            params![archived as i64, now_ms(), id],
        ).map_err(|e| e.to_string())?;
        self.get_bot_conversation(id)?.ok_or_else(|| format!("unknown conversation {id}"))
    }

    /// Cache the resolved remote stored_session_id after a successful open.
    pub fn set_bot_conversation_remote_key(&self, id: &str, remote_stored_key: &str) -> Result<(), String> {
        self.conn.execute(
            "UPDATE bot_conversations SET remote_stored_key=?, updated_at=? WHERE id=?",
            params![remote_stored_key, now_ms(), id],
        ).map(|_| ()).map_err(|e| e.to_string())
    }

    /// Remove a navigation row (only called for non-canonical convs after the
    /// remote session.delete succeeded; canonical rows are never deleted —
    /// design §3 bot_delete_conversation).
    pub fn delete_bot_conversation(&self, id: &str) -> Result<(), String> {
        self.conn.execute("DELETE FROM bot_conversations WHERE id=?", params![id])
            .map(|_| ()).map_err(|e| e.to_string())
    }

    // ---------- hermes_connection (single row, non-secret metadata only) ----------

    /// The one persisted connection row; `install_id` is the value last read
    /// back via profiles.list. Never stores the credential itself — only the
    /// env var name that holds it (design §1.1).
    pub fn get_connection(&self) -> Result<Option<(HermesConnectionConfig, Option<String>)>, String> {
        self.conn.query_row(
            "SELECT endpoint_url, auth_mode, env_var_name, install_id FROM hermes_connection WHERE id=1",
            [], |r| Ok((HermesConnectionConfig {
                endpoint_url: r.get(0)?, auth_mode: r.get(1)?, env_var_name: r.get(2)?,
            }, r.get(3)?)),
        ).optional().map_err(|e| e.to_string())
    }

    /// Upsert the single connection row. `install_id` is preserved unless
    /// explicitly supplied.
    pub fn set_connection(&self, config: &HermesConnectionConfig, install_id: Option<&str>) -> Result<(), String> {
        self.conn.execute(
            "INSERT INTO hermes_connection (id, endpoint_url, auth_mode, env_var_name, install_id, updated_at)
             VALUES (1,?,?,?,?,?)
             ON CONFLICT(id) DO UPDATE SET endpoint_url=excluded.endpoint_url,
                auth_mode=excluded.auth_mode, env_var_name=excluded.env_var_name,
                install_id=COALESCE(excluded.install_id, hermes_connection.install_id),
                updated_at=excluded.updated_at",
            params![config.endpoint_url, config.auth_mode, config.env_var_name, install_id, now_ms()],
        ).map(|_| ()).map_err(|e| e.to_string())
    }

    /// Update only the observed remote install_id (called after each ready+profiles.list).
    pub fn set_connection_install_id(&self, install_id: &str) -> Result<(), String> {
        self.conn.execute(
            "UPDATE hermes_connection SET install_id=?, updated_at=? WHERE id=1",
            params![install_id, now_ms()],
        ).map(|_| ()).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshots_are_write_once_and_children_restore_without_parent_mutation() {
        let conn=Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE sessions (id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER,
            title TEXT, profile_id TEXT, model TEXT, source TEXT, messages TEXT,
            action_context TEXT, opencode_session TEXT, profile_snapshot TEXT)").unwrap();
        conn.execute_batch(ARTIFACT_SCHEMA).unwrap();
        let store=SessionStore{conn};
        store.append("parent","chat",&[ChatMessage{role:"user".into(),content:"private parent text".into()}]).unwrap();
        let mut profile=crate::ai::PromptProfile { id:"p".into(), system_prompt:"original".into(), action_ids:vec!["a".into()], ..Default::default() };
        store.set_profile_snapshot("parent",&profile).unwrap();
        profile.system_prompt="edited".into(); profile.id="different".into();
        store.set_profile_snapshot("parent",&profile).unwrap();
        let saved=store.get("parent").unwrap().unwrap();
        assert_eq!(saved.row.profile_id.as_deref(),Some("p"));
        assert_eq!(saved.profile_snapshot.unwrap().system_prompt,"original");
        store.append("child","action",&[ChatMessage{role:"user".into(),content:"selection only".into()}]).unwrap();
        let context:crate::ai::ActionContext=serde_json::from_value(serde_json::json!({
            "selectedText":"selection only","mcpServerIds":[],"retrieval":null,"parentSessionId":"parent","profile":profile
        })).unwrap();
        store.set_action_context("child",&context).unwrap();
        let children=store.message_tasks("parent").unwrap();
        assert_eq!(children.len(),1); assert_eq!(children[0].row.source,"action");
        assert_eq!(children[0].messages[0].content,"selection only");
        assert_eq!(store.get("parent").unwrap().unwrap().messages.len(),1);
        assert!(store.message_tasks("other").unwrap().is_empty());
        store.append("empty","chat",&[ChatMessage{role:"user".into(),content:"no profile".into()}]).unwrap();
        store.set_profile_snapshot("empty",&Default::default()).unwrap();
        store.set_profile_snapshot("empty",&profile).unwrap();
        assert_eq!(store.get("empty").unwrap().unwrap().profile_snapshot.unwrap().id,"");
        assert!(store.get("empty").unwrap().unwrap().row.profile_id.is_none());
        let directory=std::env::temp_dir().join(format!("session-artifacts-{}",new_id()));
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(directory.join("report.md"),"first").unwrap();
        let mut record=crate::artifact::Record{root:std::fs::canonicalize(&directory).unwrap(),path:"report.md".into(),size:5};
        store.record_artifacts("parent",&[record.clone()]).unwrap();
        let artifact=store.artifacts("parent").unwrap().remove(0);
        assert!(!artifact.missing);
        assert!(store.artifact("child",artifact.id).is_err());
        record.size=7;store.record_artifacts("parent",&[record.clone()]).unwrap();
        let restored=store.artifacts("parent").unwrap();
        assert_eq!(restored.len(),1);assert_eq!(restored[0].id,artifact.id);assert_eq!(restored[0].size,7);
        store.delete("parent").unwrap();
        store.record_artifacts("parent",&[record]).unwrap();
        assert!(store.artifacts("parent").unwrap().is_empty());
        assert!(store.artifact("parent",artifact.id).is_err());
        assert!(directory.join("report.md").is_file(),"deleting metadata must not delete output files");
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn native_branch_and_answer_commit_together() {
        let conn=Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE sessions (
            id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER,
            title TEXT, profile_id TEXT, model TEXT, source TEXT, messages TEXT,
            action_context TEXT, opencode_session TEXT, profile_snapshot TEXT
        )").unwrap();
        let store=SessionStore{conn};
        store.append("native","action",&[ChatMessage{role:"user".into(),content:"TC-7391".into()}]).unwrap();
        let first=crate::native_shared::NativeSession{id:"ses_first".into(),directory:"owned-directory".into(),synced_messages:2};
        store.complete_opencode("native","final answer".into(),&first).unwrap();
        let saved=store.get("native").unwrap().unwrap();
        assert_eq!(saved.messages.len(),2);assert_eq!(saved.messages[1].content,"final answer");
        assert_eq!(saved.opencode_session.unwrap().id,"ses_first");
        // Force the native-state write to fail after the answer update.
        store.conn.execute_batch("CREATE TRIGGER reject_native BEFORE UPDATE OF opencode_session ON sessions BEGIN SELECT RAISE(FAIL,'fixture write failure'); END").unwrap();
        let next=crate::native_shared::NativeSession{id:"ses_next".into(),directory:first.directory.clone(),synced_messages:4};
        assert!(store.complete_opencode("native","must roll back".into(),&next).is_err());
        let saved=store.get("native").unwrap().unwrap();
        assert_eq!(saved.messages.len(),2);assert_eq!(saved.opencode_session.unwrap().id,"ses_first");
    }

    #[test]
    fn unsupported_electron_history_is_not_silently_replaced() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE sessions (
            id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER,
            title TEXT, profile_id TEXT, model TEXT, source TEXT, messages TEXT
        )").unwrap();
        let original = r#"[{"role":"assistant","content":[{"type":"text","text":"keep"}]}]"#;
        conn.execute("INSERT INTO sessions VALUES ('existing', 1, 2, 'keep', NULL, NULL, 'chat', ?)", params![original]).unwrap();
        let store = SessionStore { conn };
        assert!(store.get("existing").is_err());
        assert!(store.append("existing", "chat", &[ChatMessage {
            role: "user".into(), content: "follow-up".into()
        }]).is_err());
        let preserved: String = store.conn.query_row("SELECT messages FROM sessions WHERE id='existing'", [], |r| r.get(0)).unwrap();
        assert_eq!(preserved, original);
    }

    /// Old-db reopen: a pre-bots sessions.db gains the three bot tables on
    /// migrate, sessions/messages stay byte-identical, and the whole public
    /// bots/connection API round-trips — including a pre-existing session that
    /// survives CRUD/archive untouched.
    #[test]
    fn bots_migration_preserves_sessions_and_round_trips() {
        let conn = Connection::open_in_memory().unwrap();
        // A "pre-bots" database: sessions + artifacts only, minimal old columns.
        conn.execute_batch("CREATE TABLE sessions (
            id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER,
            title TEXT, profile_id TEXT, model TEXT, source TEXT, messages TEXT
        )").unwrap();
        conn.execute("INSERT INTO sessions VALUES ('keep', 1, 2, 'old chat', NULL, NULL, 'chat', '[]')", []).unwrap();
        let before: Vec<String> = table_columns(&conn, "sessions").unwrap();
        SessionStore::migrate(&conn).unwrap();
        // Three tables appear; sessions gains only the already-existing
        // migration columns — no bot columns ever.
        for table in ["bots", "bot_conversations", "hermes_connection"] {
            assert!(!table_columns(&conn, table).unwrap().is_empty(), "{table} missing after migrate");
        }
        assert!(!table_columns(&conn, "sessions").unwrap().iter().any(|c| c.starts_with("bot")));
        // Reopen is idempotent — a second migrate over the same db does not fail.
        SessionStore::migrate(&conn).unwrap();
        let store = SessionStore { conn };
        // The pre-existing session row survives intact.
        assert_eq!(store.conn.query_row("SELECT title FROM sessions WHERE id='keep'", [], |r| r.get::<_, String>(0)).unwrap(), "old chat");

        // Deterministic remote naming: 'bot-<hex>' → 's2ai-bot-bot-<hex>' (design §2.3).
        assert_eq!(SessionStore::remote_profile_name("bot-a1b2"), "s2ai-bot-bot-a1b2");
        let create = crate::native_shared::BotCreate {
            name: "Librarian".into(), soul: "You keep the library.".into(),
            provider: Some("openai".into()), model: Some("gpt-5".into()),
            tool_policy: crate::native_shared::BotToolPolicy {
                disabled_skills: vec!["web".into()],
                enabled_toolsets: None, enabled_mcp_servers: None,
            },
            reuse_launch_credentials: false, bot_mode: true,
        };
        let bot = store.create_bot(&create, &SessionStore::new_owner_nonce()).unwrap();
        assert!(bot.id.starts_with("bot-"));
        assert_eq!(bot.remote_profile, SessionStore::remote_profile_name(&bot.id));
        assert_eq!(bot.provision_state, "draft");
        assert!(!bot.archived && !bot.reuse_launch_credentials && bot.bot_mode_enabled);
        // Provision spec persists the desired end-state, never a key.
        let spec: serde_json::Value = serde_json::from_str(&bot.provision_spec_json).unwrap();
        assert_eq!(spec["soul"], "You keep the library.");
        assert!(!bot.provision_spec_json.contains("api_key"));

        // Provision write-back → visible retry state.
        let bot = store.update_bot_provision(&bot.id, "failed", None, Some("configure applied.*=false"), Some("inst-1")).unwrap();
        assert_eq!(bot.provision_state, "failed");
        assert_eq!(bot.last_error.as_deref(), Some("configure applied.*=false"));
        assert_eq!(bot.install_id_at_create.as_deref(), Some("inst-1"));
        let bot = store.update_bot_provision(&bot.id, "ready", None, None, None).unwrap();
        assert_eq!(bot.provision_state, "ready");
        assert_eq!(bot.install_id_at_create.as_deref(), Some("inst-1"), "install id is kept once observed");


        // Display-name patch + remote-cache write-back (unset fields keep values).
        let bot = store.update_bot_name(&bot.id, "Librarian II", Some("keeps shelves")).unwrap();
        assert_eq!(bot.name, "Librarian II");
        assert_eq!(bot.persona_summary, "keeps shelves");
        let bot = store.update_bot_remote_cache(&bot.id, Some("anthropic"), None, None, None).unwrap();
        assert_eq!(bot.provider.as_deref(), Some("anthropic"));
        assert_eq!(bot.model.as_deref(), Some("gpt-5"), "unset fields keep prior values");
        // Reversible local archive.
        let bot = store.set_bot_archived(&bot.id, true).unwrap();
        assert!(bot.archived);
        assert!(store.list_bots(false).unwrap().is_empty());
        assert_eq!(store.list_bots(true).unwrap().len(), 1);
        let bot = store.set_bot_archived(&bot.id, false).unwrap();
        assert!(!bot.archived);

        // Navigation rows: canonical + one ordinary chat.
        let canon = store.create_bot_conversation(&bot.id, "canonical", "Bot Chat").unwrap();
        let chat = store.create_bot_conversation(&bot.id, "chat", "side question").unwrap();
        assert_eq!(store.list_bot_conversations(&bot.id, false).unwrap().len(), 2);
        store.set_bot_conversation_remote_key(&canon.id, "stored-7").unwrap();
        assert_eq!(store.get_bot_conversation(&canon.id).unwrap().unwrap().remote_stored_key.as_deref(), Some("stored-7"));
        store.set_bot_conversation_archived(&chat.id, true).unwrap();
        let visible = store.list_bot_conversations(&bot.id, false).unwrap();
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].kind, "canonical");
        store.delete_bot_conversation(&chat.id).unwrap();
        assert!(store.get_bot_conversation(&chat.id).unwrap().is_none());

        // Connection row: non-secret round trip; env var name only, never a token.
        assert!(store.get_connection().unwrap().is_none());
        store.set_connection(&HermesConnectionConfig {
            endpoint_url: "ws://127.0.0.1:8765/api/ws".into(),
            auth_mode: "token_env".into(),
            env_var_name: "HERMES_TOKEN".into(),
        }, None).unwrap();
        let (cfg, install) = store.get_connection().unwrap().unwrap();
        assert_eq!(cfg.env_var_name, "HERMES_TOKEN");
        assert!(install.is_none());
        store.set_connection_install_id("inst-9").unwrap();
        let (_, install) = store.get_connection().unwrap().unwrap();
        assert_eq!(install.as_deref(), Some("inst-9"));

        // The old session is still untouched after all bot traffic.
        assert_eq!(store.conn.query_row("SELECT title FROM sessions WHERE id='keep'", [], |r| r.get::<_, String>(0)).unwrap(), "old chat");
        let kept_cols: Vec<String> = store.conn.prepare("PRAGMA table_info(sessions)").unwrap()
            .query_map([], |r| r.get::<_, String>(1)).unwrap()
            .collect::<Result<Vec<_>, _>>().unwrap();
        assert!(!kept_cols.iter().any(|c| c.starts_with("bot")), "sessions must never gain bot columns");
    }
}
