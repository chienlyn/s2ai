// Session store — port of session-store.ts. SQLite WAL, messages as a whole JSON array.
// Sessions are lazily persisted: `new` only allocates an id; `append` writes on first message.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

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
    pub opencode_session: Option<crate::opencode::NativeSession>,
}

fn db_path() -> std::path::PathBuf {
    let base = std::env::var("APPDATA")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    base.join("Select2AI").join("sessions.db")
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
        let path = db_path();
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let conn = Connection::open(&path).map_err(|e| format!("open {}: {}", path.display(), e))?;
        conn.pragma_update(None, "journal_mode", "WAL").map_err(|e| e.to_string())?;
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
        let has_context = conn.prepare("PRAGMA table_info(sessions)").map_err(|e| e.to_string())?
            .query_map([], |r| r.get::<_, String>(1)).map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?.iter().any(|c| c == "action_context");
        if !has_context {
            conn.execute_batch("ALTER TABLE sessions ADD COLUMN action_context TEXT").map_err(|e| e.to_string())?;
        }
        let has_native = conn.prepare("PRAGMA table_info(sessions)").map_err(|e| e.to_string())?
            .query_map([], |r| r.get::<_, String>(1)).map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?.iter().any(|c| c == "opencode_session");
        if !has_native {
            conn.execute_batch("ALTER TABLE sessions ADD COLUMN opencode_session TEXT").map_err(|e| e.to_string())?;
        }
        Ok(Self { conn })
    }

    pub fn new_id(&self) -> String {
        new_id()
    }

    pub fn set_profile(&self, id: &str, profile_id: Option<&str>) -> Result<(), String> {
        self.conn.execute("UPDATE sessions SET profile_id=? WHERE id=?", params![profile_id, id])
            .map(|_| ()).map_err(|e| e.to_string())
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
    pub fn complete_opencode(&self, id: &str, text: String, native: &crate::opencode::NativeSession) -> Result<(), String> {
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

    pub fn delete(&self, id: &str) -> Result<(), String> {
        self.conn.execute("DELETE FROM sessions WHERE id=?", params![id]).map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_branch_and_answer_commit_together() {
        let conn=Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE sessions (
            id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER,
            title TEXT, profile_id TEXT, model TEXT, source TEXT, messages TEXT,
            action_context TEXT, opencode_session TEXT
        )").unwrap();
        let store=SessionStore{conn};
        store.append("native","action",&[ChatMessage{role:"user".into(),content:"TC-7391".into()}]).unwrap();
        let first=crate::opencode::NativeSession{id:"ses_first".into(),directory:"owned-directory".into(),synced_messages:2};
        store.complete_opencode("native","final answer".into(),&first).unwrap();
        let saved=store.get("native").unwrap().unwrap();
        assert_eq!(saved.messages.len(),2);assert_eq!(saved.messages[1].content,"final answer");
        assert_eq!(saved.opencode_session.unwrap().id,"ses_first");
        // Force the native-state write to fail after the answer update.
        store.conn.execute_batch("CREATE TRIGGER reject_native BEFORE UPDATE OF opencode_session ON sessions BEGIN SELECT RAISE(FAIL,'fixture write failure'); END").unwrap();
        let next=crate::opencode::NativeSession{id:"ses_next".into(),directory:first.directory.clone(),synced_messages:4};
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
}
