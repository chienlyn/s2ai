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
