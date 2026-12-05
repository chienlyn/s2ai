// Session store — port of session-store.ts. SQLite WAL, messages as a whole JSON array.
// Sessions are lazily persisted: `new` only allocates an id; `append` writes on
// first message. An explicit per-session MCP selection may persist an empty chat.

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

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchHit {
    pub id: String,
    pub title: String,
    pub source: String,
    pub created_at: i64,
    pub updated_at: i64,
    /// Index in the original JSON array, including non-displayed roles.
    pub message_index: Option<usize>,
    pub snippet: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchResults {
    pub rows: Vec<SessionSearchHit>,
    pub has_more: bool,
    /// Unsupported rows encountered while scanning, not an inventory of the DB.
    pub unsupported_count: usize,
}

const SEARCH_LIMIT: usize = 50;
const SEARCH_QUERY_LIMIT: usize = 256;
// Stream rows in recency order, without a pre-search LIMIT. Matching is against
// decoded strings in Rust, never the JSON representation (keys, escapes, etc.).
const SEARCH_ROWS_SQL: &str = "SELECT id,title,source,created_at,updated_at,messages
    FROM sessions WHERE source=?1 AND messages != '[]' ORDER BY updated_at DESC,id DESC";

/// Blocking, local-only search. The IPC caller must run this on spawn_blocking,
/// NOT while holding AppState.sessions. A separate read-only WAL reader cannot
/// migrate/create the DB, rewrite unknown fields, or lock the shared writer mutex.
pub fn search_sessions(query: &str, source: &str) -> Result<SessionSearchResults, String> {
    search_sessions_at(&db_path(), query, source)
}

pub fn search_sessions_at(path: &std::path::Path, query: &str, source: &str) -> Result<SessionSearchResults, String> {
    if !matches!(source, "action" | "chat") { return Err("invalid history source".into()); }
    let query = query.trim();
    if query.chars().count() > SEARCH_QUERY_LIMIT { return Err("history query too long".into()); }
    let conn = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "history search unavailable".to_string())?;
    conn.busy_timeout(std::time::Duration::from_millis(250)).map_err(|e| e.to_string())?;
    let mut statement = conn.prepare(SEARCH_ROWS_SQL).map_err(|e| e.to_string())?;
    let mut cursor = statement.query(params![source]).map_err(|e| e.to_string())?;
    let needle = query.to_ascii_lowercase();
    let mut rows = Vec::new();
    let mut unsupported_count = 0;
    while let Some(row) = cursor.next().map_err(|e| e.to_string())? {
        let title: String = row.get(1).map_err(|e| e.to_string())?;
        let raw: String = row.get(5).map_err(|e| e.to_string())?;
        // Deserialization tolerates future object fields but never writes them.
        // Reject incompatible content arrays just as get() does, rather than
        // returning a hit that cannot be opened or mutating legacy history.
        let messages: Vec<ChatMessage> = match serde_json::from_str(&raw) {
            Ok(messages) => messages,
            Err(_) => { unsupported_count += 1; continue; }
        };
        if messages.is_empty() { continue; }
        let found = if needle.is_empty() { None } else {
            messages.iter().enumerate().find_map(|(index, message)| {
                if !matches!(message.role.as_str(), "user" | "assistant") { return None; }
                message.content.to_ascii_lowercase().find(&needle).map(|offset| (index, offset))
            })
        };
        if !needle.is_empty() && found.is_none() && !title.to_ascii_lowercase().contains(&needle) { continue; }
        let snippet = found.map(|(index, offset)| search_snippet(&messages[index].content, offset)).unwrap_or_default();
        rows.push(SessionSearchHit {
            id: row.get(0).map_err(|e| e.to_string())?,
            title: title.chars().take(160).collect(),
            source: row.get(2).map_err(|e| e.to_string())?,
            created_at: row.get(3).map_err(|e| e.to_string())?,
            updated_at: row.get(4).map_err(|e| e.to_string())?,
            message_index: found.map(|(index, _)| index),
            snippet,
        });
        if rows.len() > SEARCH_LIMIT { break; }
    }
    let has_more = rows.len() > SEARCH_LIMIT;
    rows.truncate(SEARCH_LIMIT);
    Ok(SessionSearchResults { rows, has_more, unsupported_count })
}

fn search_snippet(content: &str, byte_offset: usize) -> String {
    // ASCII folding preserves UTF-8 byte offsets. Bound IPC text by Unicode
    // characters, including ellipses; do not slice inside a Chinese/emoji scalar.
    let before = content[..byte_offset].chars().count();
    let start = before.saturating_sub(24);
    let mut chars = content.chars().skip(start);
    let text: String = chars.by_ref().take(96).map(|c| if c.is_whitespace() { ' ' } else { c }).collect();
    let suffix = if chars.next().is_some() { "…" } else { "" };
    format!("{}{}{}", if start > 0 { "…" } else { "" }, text, suffix)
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
    /// Private hosts may extend metadata in this same connection while holding
    /// the existing session mutex; no connection reference may cross an await.
    pub fn connection(&self) -> &Connection { &self.conn }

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

    /// Idempotent migration of base sessions and artifact metadata only.
    /// Extension tables are neither created nor modified by the base product.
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

    /// Explicit per-session consent, separate from the write-once profile snapshot API.
    /// Callers hold the session's request reservation as well as the store mutex.
    pub fn set_mcp_authorization(&self, id: &str, enabled: bool, fallback: Option<&crate::ai::PromptProfile>) -> Result<SessionWithMessages, String> {
        self.update_mcp_selection(id, enabled, None, fallback)
    }

    /// Explicitly select AND authorize tools for this session, not its global
    /// Profile. The IPC validates IDs against the available-server allowlist and
    /// holds the same request reservation/store mutex as set_mcp_authorization.
    /// Only this explicit operation may persist a newly allocated empty chat.
    /// Empty IDs revoke the loop but retain fixed-retrieval links; nonempty
    /// choices must explicitly include every frozen retrieval server.
    pub fn set_mcp_servers(&self, id: &str, server_ids: &[String], fallback: Option<&crate::ai::PromptProfile>) -> Result<SessionWithMessages, String> {
        if id.trim().is_empty() || server_ids.iter().any(|id| id.trim().is_empty()) {
            return Err("会话或 MCP 服务器 ID 不能为空".into());
        }
        self.update_mcp_selection(id, !server_ids.is_empty(), Some(server_ids), fallback)
    }

    fn update_mcp_selection(&self, id: &str, enabled: bool, server_ids: Option<&[String]>, fallback: Option<&crate::ai::PromptProfile>) -> Result<SessionWithMessages, String> {
        let transaction = self.conn.unchecked_transaction().map_err(|e|e.to_string())?;
        if self.get(id)?.is_none() && server_ids.is_some() {
            let profile = fallback.ok_or("会话尚未持久化或已删除")?;
            // If validation below fails, both the empty row and its snapshot
            // roll back with the selection; no native/unsupported row escapes.
            self.ensure_exists(id, "chat")?;
            self.set_profile_snapshot(id, profile)?;
        }
        let saved = self.get(id)?.ok_or("会话尚未持久化或已删除")?;
        if saved.opencode_session.is_some() { return Err("仅 API 关联 MCP 会话支持工具授权".into()); }
        let mut selected_ids = server_ids.map(|ids| ids.to_vec());
        let (column, mut value, ids) = match saved.row.source.as_str() {
            "chat" => {
                let profile = saved.profile_snapshot.as_ref().or(fallback).ok_or("会话缺少 Profile 配置")?;
                if profile.pi.is_some() || profile.opencode.is_some() || profile.cli.is_some() {
                    return Err("仅 API 关联 MCP 会话支持工具授权".into());
                }
                let raw: Option<String> = self.conn.query_row("SELECT profile_snapshot FROM sessions WHERE id=?", params![id], |r|r.get(0)).map_err(|e|e.to_string())?;
                let value = match raw {
                    Some(raw) => serde_json::from_str(&raw).map_err(|e|e.to_string())?,
                    None => serde_json::to_value(profile).map_err(|e|e.to_string())?,
                };
                ("profile_snapshot", value, profile.mcp_server_ids.clone())
            }
            "action" => {
                let context = saved.action_context.as_ref().ok_or("会话缺少动作配置")?;
                if server_ids.is_some() && context.action_snapshot.is_none() {
                    return Err("旧动作会话缺少固定动作快照，不能修改 MCP 选择".into());
                }
                let profile_native = context.profile.as_ref().is_some_and(|p| p.pi.is_some() || p.opencode.is_some() || p.cli.is_some());
                let snapshot_non_api = context.action_snapshot.as_ref().is_some_and(|a| a.pi.is_some() || a.opencode.is_some() || a.cli.is_some() || a.mcp_answer.is_some() || a.obsidian_capture.is_some() || a.search_engine.is_some());
                if context.pi.is_some() || context.opencode.is_some() || context.cli.is_some() || context.mcp_answer.is_some() || profile_native || snapshot_non_api {
                    return Err("仅 API 关联 MCP 会话支持工具授权".into());
                }
                if let Some(ids) = selected_ids.as_mut() {
                    // Fixed retrieval is independent of the on-demand loop. It
                    // must stay linked; never delete/rewrite its configuration
                    // or silently disable it when the user revokes all tools.
                    // Empty selection is revocation, NOT permission to grant
                    // on-demand tools to the retained retrieval server.
                    for retrieval in [context.retrieval.as_ref(), context.action_snapshot.as_ref().and_then(|action| action.mcp_retrieval.as_ref())].into_iter().flatten() {
                        if !ids.contains(&retrieval.server_id) {
                            if server_ids.is_some_and(|requested| requested.is_empty()) {
                                ids.push(retrieval.server_id.clone());
                            } else {
                                return Err("必须保留固定检索所需的 MCP 服务器".into());
                            }
                        }
                    }
                }
                let raw: String = self.conn.query_row("SELECT action_context FROM sessions WHERE id=?", params![id], |r|r.get(0)).map_err(|e|e.to_string())?;
                ("action_context", serde_json::from_str(&raw).map_err(|e|e.to_string())?, context.mcp_server_ids.clone())
            }
            _ => return Err("仅 API 关联 MCP 会话支持工具授权".into()),
        };
        if server_ids.is_none() && !ids.iter().any(|id| !id.trim().is_empty()) { return Err("此会话未关联 MCP 服务器".into()); }
        let object = value.as_object_mut().ok_or("会话快照不是 JSON 对象")?;
        object.insert("agentLoop".into(), enabled.into());
        if let Some(ids) = selected_ids.as_deref() {
            object.insert("mcpServerIds".into(), serde_json::to_value(ids).map_err(|e|e.to_string())?);
        }
        // The action backend ORs these two flags; revocation must clear both.
        if column == "action_context" {
            if let Some(profile) = object.get_mut("profile").and_then(|p| p.as_object_mut()) {
                profile.insert("agentLoop".into(), enabled.into());
                if let Some(ids) = selected_ids.as_deref() {
                    profile.insert("mcpServerIds".into(), serde_json::to_value(ids).map_err(|e|e.to_string())?);
                }
            }
        }
        self.conn.execute(&format!("UPDATE sessions SET {column}=? WHERE id=?"),
            params![serde_json::to_string(&value).map_err(|e|e.to_string())?, id]).map_err(|e|e.to_string())?;
        let updated = self.get(id)?.ok_or("会话已删除")?;
        transaction.commit().map_err(|e|e.to_string())?;
        Ok(updated)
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

}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_search_decodes_literal_substrings_without_rewriting_unknown_fields() {
        let directory = std::env::temp_dir().join(format!("history-search-{}", new_id()));
        let path = directory.join("sessions.db");
        let store = SessionStore::open_at(&path).unwrap();
        store.connection().execute_batch("ALTER TABLE sessions ADD COLUMN future_metadata TEXT DEFAULT 'keep';
            CREATE TABLE private_navigation (opaque TEXT); INSERT INTO private_navigation VALUES ('preserve');").unwrap();
        let original = r#"[{"role":"system","content":"system-only"},{"role":"assistant","content":"\u7ffb\u8bd1 Translation 100%_literal \\\n\"quote\" 😀 <img src=x>","futureMessage":{"keep":true}}]"#;
        store.connection().execute("INSERT INTO sessions(id,created_at,updated_at,title,source,messages,profile_snapshot)
            VALUES ('fixture',1,2,'Title only','chat',?,?)", params![original, r#"{"secret":"configuration-only","future":true}"#]).unwrap();
        store.append("action", "action", &[ChatMessage { role:"user".into(),content:"翻译".into() }]).unwrap();
        for query in ["翻", "翻译", "tion", "TRANSLATION", "100%_literal", "\\", "\"quote\"", "😀", "<img"] {
            let result = search_sessions_at(&path, query, "chat").unwrap();
            assert_eq!(result.rows.len(), 1, "{query}");
            assert_eq!(result.rows[0].message_index, Some(1));
            assert!(result.rows[0].snippet.chars().count() <= 98);
        }
        let title = search_sessions_at(&path, " title ONLY ", "chat").unwrap();
        assert_eq!(title.rows[0].message_index, None);
        assert!(title.rows[0].snippet.is_empty());
        for query in ["role", "assistant", "futureMessage", "configuration-only", "system-only", "u7ffb", "Translation  100", "Translation AND"] {
            assert!(search_sessions_at(&path, query, "chat").unwrap().rows.is_empty(), "{query}");
        }
        assert_eq!(search_sessions_at(&path, "翻译", "action").unwrap().rows[0].id, "action");
        let saved: (String, String, i64) = store.connection().query_row("SELECT messages,future_metadata,updated_at FROM sessions WHERE id='fixture'", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
        assert_eq!(saved, (original.into(), "keep".into(), 2));
        assert_eq!(store.connection().query_row("SELECT opaque FROM private_navigation", [], |r| r.get::<_,String>(0)).unwrap(), "preserve");
        drop(store); std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn history_search_reaches_old_sessions_and_bounds_response_after_matching() {
        let directory = std::env::temp_dir().join(format!("history-search-limit-{}", new_id()));
        let path = directory.join("sessions.db");
        let store = SessionStore::open_at(&path).unwrap();
        for index in 0..125 {
            let messages = serde_json::json!([{"role":"user","content":if index == 0 {"common old-needle"} else {"common"}}]).to_string();
            store.connection().execute("INSERT INTO sessions(id,created_at,updated_at,title,source,messages) VALUES (?,1,?,'title','chat',?)",
                params![format!("fixture-{index:03}"), index, messages]).unwrap();
        }
        assert!(!store.list(100).unwrap().iter().any(|row| row.id == "fixture-000"));
        assert_eq!(search_sessions_at(&path, "old-needle", "chat").unwrap().rows[0].id, "fixture-000");
        for query in ["common", ""] {
            let result = search_sessions_at(&path, query, "chat").unwrap();
            assert_eq!(result.rows.len(), 50); assert!(result.has_more);
            assert_eq!(result.rows[0].id, "fixture-124");
        }
        let huge = format!("{}needle{}", "中文😀".repeat(500), "after".repeat(500));
        let snippet = search_snippet(&huge, huge.find("needle").unwrap());
        assert!(snippet.contains("needle")); assert!(snippet.chars().count() <= 98);
        assert!(snippet.starts_with('…') && snippet.ends_with('…'));
        drop(store); std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn history_search_skips_unsupported_rows_and_never_creates_or_migrates_a_database() {
        let directory = std::env::temp_dir().join(format!("history-search-legacy-{}", new_id()));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("sessions.db");
        assert!(search_sessions_at(&path, "needle", "chat").is_err()); assert!(!path.exists());
        let store = SessionStore::open_at(&path).unwrap();
        for (id, messages) in [("bad-json", "not JSON"), ("wrong-root", "{}"), ("legacy", r#"[{"role":"assistant","content":[{"type":"text","text":"needle"}]}]"#)] {
            store.connection().execute("INSERT INTO sessions(id,created_at,updated_at,title,source,messages) VALUES (?,1,2,'needle','chat',?)", params![id,messages]).unwrap();
        }
        store.append("good", "chat", &[ChatMessage { role:"user".into(),content:"needle".into() }]).unwrap();
        let result = search_sessions_at(&path, "needle", "chat").unwrap();
        assert_eq!(result.rows.len(), 1); assert_eq!(result.unsupported_count, 3);
        assert!(search_sessions_at(&path, "needle", "chat' OR 1=1 --").is_err());
        assert!(search_sessions_at(&path, &"a".repeat(257), "chat").is_err());
        store.delete("good").unwrap();
        assert!(search_sessions_at(&path, "needle", "chat").unwrap().rows.is_empty());
        drop(store); std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn history_search_reads_committed_wal_not_uncommitted_writer_state() {
        let directory = std::env::temp_dir().join(format!("history-search-wal-{}", new_id()));
        let path = directory.join("sessions.db");
        let store = SessionStore::open_at(&path).unwrap();
        store.append("first", "chat", &[ChatMessage { role:"user".into(),content:"committed needle".into() }]).unwrap();
        store.connection().execute_batch("BEGIN IMMEDIATE").unwrap();
        store.append("second", "chat", &[ChatMessage { role:"user".into(),content:"pending needle".into() }]).unwrap();
        let result = search_sessions_at(&path, "needle", "chat").unwrap();
        assert_eq!(result.rows.len(), 1); assert_eq!(result.rows[0].id, "first");
        store.connection().execute_batch("COMMIT").unwrap();
        assert_eq!(search_sessions_at(&path, "needle", "chat").unwrap().rows.len(), 2);
        drop(store); std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn explicit_mcp_authorization_preserves_persisted_sessions_and_unknown_fields() {
        fn metadata(store: &SessionStore, id: &str) -> String {
            store.connection().query_row("SELECT json_array(id,created_at,updated_at,title,profile_id,model,source,messages,opencode_session,future_metadata) FROM sessions WHERE id=?",
                params![id], |r|r.get(0)).unwrap()
        }
        fn snapshot(store: &SessionStore, id: &str, column: &str) -> serde_json::Value {
            let raw: String = store.connection().query_row(&format!("SELECT {column} FROM sessions WHERE id=?"), params![id], |r|r.get(0)).unwrap();
            serde_json::from_str(&raw).unwrap()
        }
        let directory = std::env::temp_dir().join(format!("session-mcp-consent-{}", new_id()));
        let path = directory.join("sessions.db");
        let mut store = SessionStore::open_at(&path).unwrap();
        store.connection().execute_batch("ALTER TABLE sessions ADD COLUMN future_metadata TEXT DEFAULT 'opaque'").unwrap();
        let profile = serde_json::json!({"id":"legacy-profile","mcpServerIds":["exa"],"futureProfile":{"nested":[1,2,3]}});
        let action = serde_json::json!({
            "selectedText":"fixture selection","mcpServerIds":["exa"],"retrieval":null,
            "profile":profile,"actionSnapshot":{"id":"explain","futureAction":"keep"},
            "futureContext":{"keep":true}
        });
        for (id, source) in [("chat", "chat"), ("action", "action"), ("fallback", "chat"), ("other", "chat")] {
            store.append(id, source, &[ChatMessage{role:"user".into(),content:"fixture history".into()}]).unwrap();
            store.connection().execute("UPDATE sessions SET created_at=123,updated_at=456,title='keep title',profile_id='legacy-profile',model='keep model',messages=? WHERE id=?",
                params![r#"[{"role":"user","content":"fixture history","futureMessage":"keep"}]"#, id]).unwrap();
            if id == "action" {
                store.connection().execute("UPDATE sessions SET action_context=? WHERE id=?", params![action.to_string(), id]).unwrap();
            } else if id != "fallback" {
                store.connection().execute("UPDATE sessions SET profile_snapshot=? WHERE id=?", params![profile.to_string(), id]).unwrap();
            }
        }
        let baseline: Vec<_> = ["chat", "action", "fallback", "other"].iter().map(|id| metadata(&store, id)).collect();
        let fallback = crate::ai::PromptProfile {id:"legacy-profile".into(),mcp_server_ids:vec!["exa".into()],..Default::default()};
        assert!(!store.get("chat").unwrap().unwrap().profile_snapshot.unwrap().agent_loop);
        let old_action = store.get("action").unwrap().unwrap().action_context.unwrap();
        assert!(!old_action.agent_loop && !old_action.profile.unwrap().agent_loop);
        assert!(store.set_mcp_authorization("not-persisted", true, Some(&fallback)).is_err());
        for enabled in [true, false] {
            for id in ["chat", "action", "fallback"] {
                let updated = store.set_mcp_authorization(id, enabled, Some(&fallback)).unwrap();
                if id == "action" {
                    let context = updated.action_context.unwrap();
                    assert_eq!(context.agent_loop, enabled);
                    assert_eq!(context.profile.unwrap().agent_loop, enabled);
                    let mut expected = action.clone();
                    expected["agentLoop"] = enabled.into();
                    expected["profile"]["agentLoop"] = enabled.into();
                    assert_eq!(snapshot(&store, id, "action_context"), expected);
                } else {
                    assert_eq!(updated.profile_snapshot.unwrap().agent_loop, enabled);
                    if id == "chat" {
                        let mut expected = profile.clone();
                        expected["agentLoop"] = enabled.into();
                        assert_eq!(snapshot(&store, id, "profile_snapshot"), expected);
                    }
                }
            }
            drop(store);
            store = SessionStore::open_at(&path).unwrap();
            assert_eq!(store.get("chat").unwrap().unwrap().profile_snapshot.unwrap().agent_loop, enabled);
            assert_eq!(store.get("fallback").unwrap().unwrap().profile_snapshot.unwrap().agent_loop, enabled);
            let context = store.get("action").unwrap().unwrap().action_context.unwrap();
            assert_eq!(context.agent_loop || context.profile.unwrap().agent_loop, enabled);
            for (index, id) in ["chat", "action", "fallback", "other"].iter().enumerate() {
                assert_eq!(metadata(&store, id), baseline[index]);
            }
            assert_eq!(snapshot(&store, "other", "profile_snapshot"), profile);
        }
        // A conflicting fallback never replaces an existing snapshot or its unknown fields.
        let replacement = crate::ai::PromptProfile {id:"different".into(),..Default::default()};
        store.set_profile_snapshot("chat", &replacement).unwrap();
        assert_eq!(store.get("chat").unwrap().unwrap().profile_snapshot.unwrap().id, "legacy-profile");
        for rejected in [
            serde_json::json!({"id":"no-servers"}),
            serde_json::json!({"id":"native","mcpServerIds":["exa"],"pi":{}}),
        ] {
            store.connection().execute("UPDATE sessions SET profile_snapshot=? WHERE id='other'", params![rejected.to_string()]).unwrap();
            assert!(store.set_mcp_authorization("other", true, None).is_err());
            assert_eq!(snapshot(&store, "other", "profile_snapshot"), rejected);
        }
        for non_api in ["pi", "mcpAnswer", "obsidianCapture"] {
            let mut rejected = action.clone();
            if non_api == "pi" { rejected["pi"] = serde_json::json!({}); }
            if non_api == "mcpAnswer" { rejected["mcpAnswer"] = serde_json::json!({"serverId":"exa","toolName":"search","arguments":{}}); }
            if non_api == "obsidianCapture" { rejected["actionSnapshot"]["obsidianCapture"] = serde_json::json!({}); }
            store.connection().execute("UPDATE sessions SET action_context=? WHERE id='action'", params![rejected.to_string()]).unwrap();
            assert!(store.set_mcp_authorization("action", true, None).is_err());
            assert_eq!(snapshot(&store, "action", "action_context"), rejected);
        }
        drop(store);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn explicit_mcp_selection_preserves_unknown_fields_history_and_legacy_opt_out() {
        let conn = Connection::open_in_memory().unwrap();
        SessionStore::migrate(&conn).unwrap();
        conn.execute_batch("ALTER TABLE sessions ADD COLUMN future_metadata TEXT DEFAULT 'opaque'").unwrap();
        let store = SessionStore { conn };
        let profile = serde_json::json!({"id":"frozen","systemPrompt":"keep prompt","modelOverride":"keep model","mcpServerIds":["old"],"futureProfile":{"nested":[1,2,3]}});
        let action = serde_json::json!({"selectedText":"keep selection","mcpServerIds":["old"],"retrieval":null,
            "profile":profile,"actionSnapshot":{"id":"api","futureAction":"keep"},"futureContext":[1,2]});
        for (id, source) in [("chat","chat"),("action","action"),("untouched","chat")] {
            store.append(id, source, &[ChatMessage {role:"user".into(),content:"fixture".into()}]).unwrap();
            store.connection().execute("UPDATE sessions SET created_at=10,updated_at=20,title='keep title',profile_id='frozen',model='keep model',messages=? WHERE id=?",
                params![r#"[{"role":"user","content":"fixture","futureMessage":{"keep":true}}]"#,id]).unwrap();
            store.connection().execute("UPDATE sessions SET profile_snapshot=?,action_context=? WHERE id=?",
                params![profile.to_string(),if source == "action" {Some(action.to_string())} else {None},id]).unwrap();
        }
        fn metadata(store: &SessionStore, id: &str) -> String {
            store.connection().query_row("SELECT json_array(id,created_at,updated_at,title,profile_id,model,source,messages,opencode_session,future_metadata) FROM sessions WHERE id=?", params![id], |r|r.get(0)).unwrap()
        }
        let before: Vec<_> = ["chat","action","untouched"].iter().map(|id| metadata(&store,id)).collect();
        let fallback = crate::ai::PromptProfile {id:"changed-global".into(),agent_loop:true,mcp_server_ids:vec!["global-only".into()],..Default::default()};
        for id in ["chat","untouched"] {
            assert!(!store.get(id).unwrap().unwrap().profile_snapshot.unwrap().agent_loop, "reading old linked history cannot authorize it");
        }
        for ids in [vec!["selected".to_string(),"second".to_string()],vec![]] {
            for (id,column,original) in [("chat","profile_snapshot",&profile),("action","action_context",&action)] {
                let updated = store.set_mcp_servers(id,&ids,Some(&fallback)).unwrap();
                let raw: String = store.connection().query_row(&format!("SELECT {column} FROM sessions WHERE id=?"),params![id],|r|r.get(0)).unwrap();
                let actual: serde_json::Value = serde_json::from_str(&raw).unwrap();
                let mut expected = original.clone();
                expected["mcpServerIds"] = serde_json::json!(ids);
                expected["agentLoop"] = (!ids.is_empty()).into();
                if id == "action" {
                    expected["profile"]["mcpServerIds"] = serde_json::json!(ids);
                    expected["profile"]["agentLoop"] = (!ids.is_empty()).into();
                    let context = updated.action_context.unwrap();
                    assert_eq!(context.agent_loop,!ids.is_empty());
                    assert_eq!(context.profile.unwrap().agent_loop,!ids.is_empty());
                    let unchanged_profile: String = store.connection().query_row("SELECT profile_snapshot FROM sessions WHERE id=?",params![id],|r|r.get(0)).unwrap();
                    assert_eq!(serde_json::from_str::<serde_json::Value>(&unchanged_profile).unwrap(),profile);
                } else {
                    assert_eq!(updated.profile_snapshot.unwrap().agent_loop,!ids.is_empty());
                }
                assert_eq!(actual,expected, "only the selected fields may change");
            }
        }
        for (index,id) in ["chat","action","untouched"].iter().enumerate() { assert_eq!(metadata(&store,id),before[index]); }
        let untouched: String = store.connection().query_row("SELECT profile_snapshot FROM sessions WHERE id='untouched'",[],|r|r.get(0)).unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&untouched).unwrap(),profile);
        assert!(fallback.agent_loop); assert_eq!(fallback.mcp_server_ids,vec!["global-only"]);
    }

    #[test]
    fn explicit_mcp_selection_can_create_only_api_empty_chat_and_rolls_back_failures() {
        let conn = Connection::open_in_memory().unwrap();
        SessionStore::migrate(&conn).unwrap();
        let store = SessionStore { conn };
        let fallback = crate::ai::PromptProfile {id:"p".into(),system_prompt:"frozen prompt".into(),agent_loop:true,mcp_server_ids:vec!["default".into()],..Default::default()};
        assert!(store.set_mcp_authorization("missing",true,Some(&fallback)).is_err());
        assert!(store.set_mcp_servers("missing",&["selected".into()],None).is_err());
        assert!(store.get("missing").unwrap().is_none());
        let id = store.new_id();
        assert!(store.get(&id).unwrap().is_none(), "allocating/reading an id is not consent");
        let saved = store.set_mcp_servers(&id,&["selected".into()],Some(&fallback)).unwrap();
        assert_eq!(saved.row.source,"chat"); assert_eq!(saved.row.profile_id.as_deref(),Some("p"));
        assert!(saved.messages.is_empty() && saved.row.title.is_empty());
        let snapshot = saved.profile_snapshot.unwrap();
        assert_eq!(snapshot.mcp_server_ids,vec!["selected"]); assert!(snapshot.agent_loop);
        assert_eq!(snapshot.system_prompt,"frozen prompt");
        let empty = store.set_mcp_servers("explicit-empty",&[],Some(&fallback)).unwrap();
        let snapshot = empty.profile_snapshot.unwrap();
        assert!(!snapshot.agent_loop); assert!(snapshot.mcp_server_ids.is_empty());
        assert!(store.list(100).unwrap().is_empty(), "empty explicitly configured chats stay out of history");
        let native: crate::ai::PromptProfile = serde_json::from_value(serde_json::json!({"id":"native","pi":{}})).unwrap();
        for ids in [vec!["selected".to_string()],vec![]] {
            assert!(store.set_mcp_servers("native-new",&ids,Some(&native)).is_err());
            assert!(store.get("native-new").unwrap().is_none(), "failed creation must roll back its row/snapshot");
        }
        store.connection().execute_batch("CREATE TRIGGER reject_mcp_snapshot BEFORE UPDATE OF profile_snapshot ON sessions BEGIN SELECT RAISE(FAIL,'fixture failure'); END").unwrap();
        assert!(store.set_mcp_servers("write-failure",&["selected".into()],Some(&fallback)).is_err());
        assert!(store.get("write-failure").unwrap().is_none());
    }

    #[test]
    fn explicit_mcp_selection_revokes_tools_without_disabling_fixed_retrieval() {
        let conn = Connection::open_in_memory().unwrap();
        SessionStore::migrate(&conn).unwrap();
        let store = SessionStore { conn };
        store.append("fixed","action",&[ChatMessage {role:"user".into(),content:"fixture".into()}]).unwrap();
        let retrieval = serde_json::json!({"serverId":"fixed","toolName":"retrieve","arguments":{"q":"{{text}}"},"futureRetrieval":{"keep":true}});
        let original = serde_json::json!({"selectedText":"fixture","mcpServerIds":["fixed","old"],"agentLoop":true,"retrieval":retrieval,
            "profile":{"id":"p","mcpServerIds":["old"],"agentLoop":true,"futureProfile":"keep"},
            "actionSnapshot":{"id":"api","mcpServerIds":["fixed","old"],"mcpRetrieval":retrieval,"futureAction":"keep"},"futureContext":"keep"});
        store.connection().execute("UPDATE sessions SET action_context=? WHERE id='fixed'",params![original.to_string()]).unwrap();
        assert!(store.set_mcp_servers("fixed",&["other".into()],None).is_err());
        let read = || -> serde_json::Value {
            let raw: String = store.connection().query_row("SELECT action_context FROM sessions WHERE id='fixed'",[],|r|r.get(0)).unwrap();
            serde_json::from_str(&raw).unwrap()
        };
        assert_eq!(read(),original, "omitting fixed server from a nonempty choice fails atomically");
        let chosen = vec!["fixed".to_string(),"other".to_string()];
        store.set_mcp_servers("fixed",&chosen,None).unwrap();
        let mut expected = original.clone();
        expected["mcpServerIds"] = serde_json::json!(chosen); expected["profile"]["mcpServerIds"] = serde_json::json!(chosen);
        assert_eq!(read(),expected);
        let revoked = store.set_mcp_servers("fixed",&[],None).unwrap().action_context.unwrap();
        assert!(!revoked.agent_loop && !revoked.profile.unwrap().agent_loop);
        assert_eq!(revoked.mcp_server_ids,vec!["fixed"]); assert_eq!(revoked.retrieval.unwrap().server_id,"fixed");
        expected["mcpServerIds"] = serde_json::json!(["fixed"]); expected["profile"]["mcpServerIds"] = serde_json::json!(["fixed"]);
        expected["agentLoop"] = false.into(); expected["profile"]["agentLoop"] = false.into();
        assert_eq!(read(),expected, "fixed configuration/unknown fields remain, but no OR authorization survives");
        // The legacy toggle still revokes only the loop, without replacing IDs.
        store.set_mcp_authorization("fixed",false,None).unwrap(); assert_eq!(read(),expected);
        // A fixed server declared only in the frozen action must also survive.
        let mut snapshot_only = original.clone(); snapshot_only["retrieval"] = serde_json::Value::Null;
        store.connection().execute("UPDATE sessions SET action_context=? WHERE id='fixed'",params![snapshot_only.to_string()]).unwrap();
        assert!(store.set_mcp_servers("fixed",&["other".into()],None).is_err());
        store.set_mcp_servers("fixed",&[],None).unwrap();
        assert_eq!(read()["mcpServerIds"],serde_json::json!(["fixed"]));
        assert_eq!(read()["actionSnapshot"],original["actionSnapshot"]);
    }

    #[test]
    fn explicit_mcp_selection_rejects_legacy_native_direct_and_capture_actions_even_when_revoking() {
        let conn = Connection::open_in_memory().unwrap();
        SessionStore::migrate(&conn).unwrap();
        let store = SessionStore { conn };
        store.append("rejected","action",&[ChatMessage {role:"user".into(),content:"fixture".into()}]).unwrap();
        let base = serde_json::json!({"selectedText":"fixture","mcpServerIds":["old"],"retrieval":null,"profile":{"id":"p"},"actionSnapshot":{"id":"api"}});
        let direct = serde_json::json!({"serverId":"direct","toolName":"answer","arguments":{}});
        for variant in ["legacy","pi","opencode","cli","mcpAnswer","nested-native","snapshot-native","snapshot-direct","obsidianCapture","searchEngine"] {
            let mut rejected = base.clone();
            match variant {
                "legacy" => { rejected.as_object_mut().unwrap().remove("actionSnapshot"); },
                "pi" => { rejected["pi"] = serde_json::json!({}); },
                "opencode" => { rejected["opencode"] = serde_json::json!({"launcher":"fixture","profileDirectory":"fixture","model":"fixture"}); },
                "cli" => { rejected["cli"] = serde_json::json!({"launcher":"fixture"}); },
                "mcpAnswer" => { rejected["mcpAnswer"] = direct.clone(); },
                "nested-native" => { rejected["profile"]["pi"] = serde_json::json!({}); },
                "snapshot-native" => { rejected["actionSnapshot"]["pi"] = serde_json::json!({}); },
                "snapshot-direct" => { rejected["actionSnapshot"]["mcpAnswer"] = direct.clone(); },
                "obsidianCapture" => { rejected["actionSnapshot"]["obsidianCapture"] = serde_json::json!({}); },
                "searchEngine" => { rejected["actionSnapshot"]["searchEngine"] = "Example|https://example.invalid".into(); },
                _ => unreachable!(),
            }
            assert!(serde_json::from_value::<crate::ai::ActionContext>(rejected.clone()).is_ok(),"fixture must exercise policy, not JSON parse failure: {variant}");
            store.connection().execute("UPDATE sessions SET action_context=? WHERE id='rejected'",params![rejected.to_string()]).unwrap();
            for ids in [vec!["selected".to_string()],vec![]] {
                assert!(store.set_mcp_servers("rejected",&ids,None).is_err(),"{variant}");
                let raw: String = store.connection().query_row("SELECT action_context FROM sessions WHERE id='rejected'",[],|r|r.get(0)).unwrap();
                assert_eq!(serde_json::from_str::<serde_json::Value>(&raw).unwrap(),rejected);
            }
        }
        store.connection().execute("UPDATE sessions SET action_context=NULL WHERE id='rejected'",[]).unwrap();
        assert!(store.set_mcp_servers("rejected",&[],None).is_err());
        store.append("native-state","chat",&[ChatMessage {role:"user".into(),content:"fixture".into()}]).unwrap();
        let profile = crate::ai::PromptProfile {id:"p".into(),..Default::default()};
        store.set_profile_snapshot("native-state",&profile).unwrap();
        let native = serde_json::json!({"id":"fixture","directory":"fixture","syncedMessages":1});
        store.connection().execute("UPDATE sessions SET opencode_session=? WHERE id='native-state'",params![native.to_string()]).unwrap();
        for ids in [vec!["selected".to_string()],vec![]] {
            assert!(store.set_mcp_servers("native-state",&ids,None).is_err());
        }
    }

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

    #[test]
    fn base_migration_does_not_create_or_modify_private_tables() {
        let conn = Connection::open_in_memory().unwrap();
        SessionStore::migrate(&conn).unwrap();
        for table in ["bots", "bot_conversations", "hermes_connection"] {
            assert!(table_columns(&conn, table).unwrap().is_empty());
        }
        conn.execute_batch("CREATE TABLE bots (opaque TEXT); INSERT INTO bots VALUES ('preserve future private metadata');
            CREATE TABLE bot_conversations (opaque TEXT); INSERT INTO bot_conversations VALUES ('navigation');
            CREATE TABLE hermes_connection (opaque TEXT); INSERT INTO hermes_connection VALUES ('endpoint');").unwrap();
        SessionStore::migrate(&conn).unwrap();
        assert_eq!(conn.query_row("SELECT opaque FROM bots", [], |r| r.get::<_, String>(0)).unwrap(), "preserve future private metadata");
        assert_eq!(conn.query_row("SELECT opaque FROM bot_conversations", [], |r| r.get::<_, String>(0)).unwrap(), "navigation");
        assert_eq!(conn.query_row("SELECT opaque FROM hermes_connection", [], |r| r.get::<_, String>(0)).unwrap(), "endpoint");
    }

}
