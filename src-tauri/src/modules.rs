//! Passive capability snapshots and the narrow host policy boundary.
//! The base product never reads extension preferences or license files.
use serde::Serialize;
use std::sync::Arc;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LicenseSnapshot {
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModuleStatus {
    pub id: String,
    pub name: String,
    pub available: bool,
    pub entitled: bool,
    pub enabled: bool,
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModuleSnapshot {
    pub revision: u64,
    pub edition: String,
    pub development: bool,
    pub license: LicenseSnapshot,
    pub modules: Vec<ModuleStatus>,
}

pub fn free_mcp_status() -> ModuleStatus {
    ModuleStatus { id: "mcp".into(), name: "MCP".into(), available: true,
        entitled: true, enabled: true, active: true, reason: None }
}

/// Implementations own policy storage and recompute time-sensitive state on reads.
pub trait CapabilityProvider: Send + Sync + 'static {
    fn get_snapshot(&self) -> Result<ModuleSnapshot, String>;
}

pub struct ModuleManager {
    provider: Option<Arc<dyn CapabilityProvider>>,
}

impl ModuleManager {
    pub fn new(provider: Option<Arc<dyn CapabilityProvider>>) -> Self { Self { provider } }

    pub fn get_snapshot(&self) -> Result<ModuleSnapshot, String> {
        if let Some(provider) = &self.provider { return provider.get_snapshot(); }
        Ok(ModuleSnapshot { revision: 1, edition: "core".into(), development: false,
            license: LicenseSnapshot { state: "not-applicable".into(), expires_at: None, subject: None },
            modules: vec![free_mcp_status()] })
    }

    /// Gate new execution only; observers, cancellation and cleanup remain usable.
    pub fn require(&self, id: &str) -> Result<(), String> {
        let snapshot = self.get_snapshot()?;
        let status = snapshot.modules.iter().find(|status| status.id == id)
            .ok_or_else(|| format!("Capability {id} is unavailable in this build"))?;
        if status.available && status.entitled && status.enabled && status.active { Ok(()) }
        else { Err(format!("Capability {id} is unavailable: {}", status.reason.as_deref().unwrap_or("inactive"))) }
    }

    pub fn require_active(&self, id: &str) -> Result<(), String> { self.require(id) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_has_free_mcp_and_rejects_unprovided_capabilities() {
        let manager = ModuleManager::new(None);
        let snapshot = manager.get_snapshot().unwrap();
        assert_eq!(snapshot.modules, vec![free_mcp_status()]);
        manager.require("mcp").unwrap();
        for id in ["local-agents", "hermes", "obsidian", "unknown"] {
            assert!(manager.require(id).is_err());
        }
    }

    #[test]
    fn host_errors_and_inconsistent_status_fail_closed() {
        struct Provider;
        impl CapabilityProvider for Provider {
            fn get_snapshot(&self) -> Result<ModuleSnapshot, String> {
                let mut snapshot = ModuleManager::new(None).get_snapshot()?;
                snapshot.modules[0].entitled = false;
                Ok(snapshot)
            }
        }
        assert!(ModuleManager::new(Some(Arc::new(Provider))).require("mcp").is_err());
        struct Broken;
        impl CapabilityProvider for Broken {
            fn get_snapshot(&self) -> Result<ModuleSnapshot, String> { Err("policy unavailable".into()) }
        }
        assert!(ModuleManager::new(Some(Arc::new(Broken))).require("anything").is_err());
    }
}
