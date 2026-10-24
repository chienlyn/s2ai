//! Core request ownership and cancellation; no optional backend implementation.
use std::{collections::HashMap, path::Path, sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}}, time::Duration};
#[derive(Default)]
pub struct RequestManager { running: Arc<Mutex<HashMap<String, (String, Arc<AtomicBool>)>>> }
pub struct Request {
    session: String,
    id: String,
    cancelled: Arc<AtomicBool>,
    running: Arc<Mutex<HashMap<String, (String, Arc<AtomicBool>)>>>,
    artifacts: Mutex<Option<Result<crate::artifact::Snapshot, String>>>,
}
impl Request {
    pub fn id(&self) -> &str { &self.id }
    pub fn session_id(&self) -> &str { &self.session }
    pub fn is_cancelled(&self) -> bool { self.cancelled.load(Ordering::SeqCst) }
    pub async fn cancelled(&self) {
        while !self.is_cancelled() { tokio::time::sleep(Duration::from_millis(50)).await; }
    }
    pub fn track_artifacts(&self, root: &Path) { *self.artifacts.lock().unwrap() = Some(crate::artifact::Snapshot::begin(root)); }
    pub fn finish_artifacts(&self) -> Result<Vec<crate::artifact::Record>, String> {
        match self.artifacts.lock().unwrap().take() { Some(snapshot) => snapshot?.finish(), None => Ok(Vec::new()) }
    }
}
impl Drop for Request {
    fn drop(&mut self) { self.running.lock().unwrap().remove(&self.session); }
}
impl RequestManager {
    pub fn reserve(&self, session: &str, id: &str) -> Result<Request, String> {
        let mut running = self.running.lock().unwrap();
        if running.contains_key(session) { return Err("此会话仍在处理中，请先停止或等待完成".into()); }
        if running.values().any(|(request, _)| request == id) { return Err("请求 ID 重复".into()); }
        let cancelled = Arc::new(AtomicBool::new(false));
        running.insert(session.into(), (id.into(), cancelled.clone()));
        Ok(Request {session:session.into(),id:id.into(),cancelled,running:self.running.clone(),artifacts:Mutex::new(None)})
    }
    pub fn cancel(&self, id: &str) {
        for (request, cancelled) in self.running.lock().unwrap().values() { if request == id { cancelled.store(true, Ordering::SeqCst); } }
    }
    pub fn kill_session(&self, session: &str) {
        if let Some((_, cancelled)) = self.running.lock().unwrap().get(session) { cancelled.store(true, Ordering::SeqCst); }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reservations_serialize_and_release_and_cancel() {
        let manager = RequestManager::default();
        let request = manager.reserve("one", "id").unwrap();
        assert!(manager.reserve("one", "two").is_err());
        assert!(manager.reserve("two", "id").is_err());
        manager.cancel("id");
        assert!(request.is_cancelled());
        drop(request);
        assert!(manager.reserve("one", "id").is_ok());
    }
}
