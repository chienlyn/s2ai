//! Shared authoritative module policy. Keep one manager per application data
//! directory; callers publish the returned snapshots and reconcile services.
//! No preference or license change deletes module data or resumes remote work.
use crate::entitlement::{LicenseError, LicenseVerifier, VerifiedLicense, MAX_LICENSE_BYTES, MODULE_IDS};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

const PREFERENCES_FILE: &str = "modules.json";
const LICENSE_FILE: &str = "module-license.json";
const MAX_PREFERENCES_BYTES: usize = 16 * 1024;
static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Copy, Debug, Default)]
pub struct CompiledModules {
    pub mcp: bool,
    pub local_agents: bool,
    pub hermes: bool,
    pub obsidian: bool,
}

impl CompiledModules {
    pub const fn from_cfg() -> Self {
        Self { mcp: false, local_agents: false, hermes: false, obsidian: false }
    }

    pub fn contains(&self, id: &str) -> bool {
        match id {
            "mcp" => self.mcp,
            "local-agents" => self.local_agents,
            "hermes" => self.hermes,
            "obsidian" => self.obsidian,
            _ => false,
        }
    }

    fn any(&self) -> bool {
        self.mcp || self.local_agents || self.hermes || self.obsidian
    }
}

/// This condition cannot be enabled through configuration, a command, an
/// environment variable, a license field, or a runtime constructor argument.
pub const fn development_authorized() -> bool {
    cfg!(all(debug_assertions, feature = "development"))
}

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

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Preferences {
    schema_version: u32,
    enabled: BTreeMap<String, bool>,
}

impl Preferences {
    fn initial() -> Self {
        Self {
            schema_version: 1,
            enabled: MODULE_IDS.iter().map(|id| ((*id).to_string(), development_authorized())).collect(),
        }
    }

    fn validate(&self) -> Result<(), String> {
        if self.schema_version != 1 || self.enabled.keys().any(|id| !MODULE_IDS.contains(&id.as_str())) {
            return Err("Unsupported module preferences schema or module ID".into());
        }
        Ok(())
    }

    fn is_enabled(&self, id: &str) -> bool {
        self.enabled.get(id).copied().unwrap_or_else(development_authorized)
    }
}

#[derive(Debug)]
enum StoredLicense {
    Missing,
    Invalid,
    Verified(VerifiedLicense),
}

struct State {
    preferences: Preferences,
    license: StoredLicense,
    snapshot: Option<ModuleSnapshot>,
}

pub struct ModuleManager {
    data_dir: PathBuf,
    compiled: CompiledModules,
    verifier: LicenseVerifier,
    state: Mutex<State>,
}

impl ModuleManager {
    pub fn new(
        data_dir: impl AsRef<Path>,
        compiled: CompiledModules,
        verifier: LicenseVerifier,
    ) -> Result<Self, String> {
        let data_dir = data_dir.as_ref().to_path_buf();
        let preferences = match read_limited(&data_dir.join(PREFERENCES_FILE), MAX_PREFERENCES_BYTES) {
            Ok(Some(bytes)) => {
                let value: Preferences = serde_json::from_slice(&bytes)
                    .map_err(|_| "Invalid modules.json; module preferences were not overwritten".to_string())?;
                value.validate()?;
                value
            }
            Ok(None) => Preferences::initial(),
            Err(error) => return Err(format!("Cannot read module preferences: {error}")),
        };
        let license = match read_limited(&data_dir.join(LICENSE_FILE), MAX_LICENSE_BYTES) {
            Ok(None) => StoredLicense::Missing,
            Ok(Some(bytes)) => match std::str::from_utf8(&bytes).ok().and_then(|text| verifier.verify(text).ok()) {
                Some(license) => StoredLicense::Verified(license),
                None => StoredLicense::Invalid,
            },
            // An unreadable or oversized persisted license must never grant access.
            Err(_) => StoredLicense::Invalid,
        };
        Ok(Self {
            data_dir, compiled, verifier,
            state: Mutex::new(State { preferences, license, snapshot: None }),
        })
    }

    /// Recompute against the current wall clock on every call, including expiry.
    /// Main may poll this and emit modules-changed only when revision changes.
    pub fn get_snapshot(&self) -> Result<ModuleSnapshot, String> {
        let mut state = self.lock()?;
        self.refresh(&mut state, unix_now()?)
    }

    /// Saving is serialized with reads/imports; memory changes only after an
    /// atomic replacement succeeds. Enabling never overrides entitlement.
    pub fn set_enabled(&self, id: &str, enabled: bool) -> Result<ModuleSnapshot, String> {
        validate_id(id)?;
        let mut state = self.lock()?;
        let now = unix_now()?;
        let mut next = state.preferences.clone();
        next.enabled.insert(id.to_owned(), enabled);
        let bytes = serde_json::to_vec_pretty(&next)
            .map_err(|_| "Cannot serialize module preferences".to_string())?;
        // Even a matching default must be persisted: it represents an explicit
        // choice and must survive moving between development and release builds.
        atomic_write(&self.data_dir.join(PREFERENCES_FILE), &bytes)
            .map_err(|error| format!("Cannot save module preferences: {error}"))?;
        state.preferences = next;
        self.refresh(&mut state, now)
    }

    /// Invalid, future, or expired imports are rejected without replacing the
    /// previous file or in-memory license, even in a development build.
    pub fn import_license(&self, text: &str) -> Result<ModuleSnapshot, String> {
        let mut state = self.lock()?;
        let now = unix_now()?;
        let verified = self.verifier.verify_at(text, now).map_err(|error| error.to_string())?;
        atomic_write(&self.data_dir.join(LICENSE_FILE), text.as_bytes())
            .map_err(|error| format!("Cannot save module license: {error}"))?;
        state.license = StoredLicense::Verified(verified);
        self.refresh(&mut state, now)
    }

    /// Gate *new* module execution, connection and restoration here. Existing
    /// observers, cancellation and cleanup must not be blocked by this gate.
    pub fn require(&self, id: &str) -> Result<(), String> {
        validate_id(id)?;
        let snapshot = self.get_snapshot()?;
        let status = snapshot.modules.iter().find(|status| status.id == id)
            .ok_or_else(|| "Unknown module".to_string())?;
        if status.active {
            Ok(())
        } else {
            Err(format!("Module {id} is unavailable: {}", status.reason.as_deref().unwrap_or("inactive")))
        }
    }

    pub fn require_active(&self, id: &str) -> Result<(), String> {
        self.require(id)
    }

    fn lock(&self) -> Result<MutexGuard<'_, State>, String> {
        self.state.lock().map_err(|_| "Module policy lock is poisoned".to_string())
    }

    fn refresh(&self, state: &mut State, now: u64) -> Result<ModuleSnapshot, String> {
        let mut next = self.calculate(state, now);
        if let Some(previous) = &state.snapshot {
            next.revision = previous.revision;
            if &next == previous {
                return Ok(previous.clone());
            }
            next.revision = previous.revision.checked_add(1)
                .ok_or_else(|| "Module snapshot revision exhausted".to_string())?;
        } else {
            next.revision = 1;
        }
        state.snapshot = Some(next.clone());
        Ok(next)
    }

    fn calculate(&self, state: &State, now: u64) -> ModuleSnapshot {
        let development = development_authorized();
        let verified = match &state.license {
            StoredLicense::Verified(license) => Some(license),
            _ => None,
        };
        let license_state = if development {
            "development"
        } else if !self.verifier.is_configured() {
            "unconfigured"
        } else {
            match &state.license {
                StoredLicense::Missing => "missing",
                StoredLicense::Invalid => "invalid",
                StoredLicense::Verified(license) => match license.valid_at(now) {
                    Ok(()) => "valid",
                    Err(LicenseError::NotYetValid) => "not-yet-valid",
                    Err(LicenseError::Expired) => "expired",
                    Err(_) => "invalid",
                },
            }
        };
        let license = LicenseSnapshot {
            state: license_state.into(),
            expires_at: verified.map(|license| license.claims().expires_at),
            subject: verified.map(|license| license.claims().subject.clone()),
        };
        let modules = MODULE_IDS.iter().map(|id| {
            let available = self.compiled.contains(id);
            let entitled = development || verified
                .map(|license| license.valid_at(now).is_ok() && license.allows(id))
                .unwrap_or(false);
            let enabled = state.preferences.is_enabled(id);
            let reason = if !available {
                Some("not-compiled")
            } else if !entitled {
                Some(match license_state {
                    "unconfigured" => "license-unconfigured",
                    "invalid" => "license-invalid",
                    "not-yet-valid" => "license-not-yet-valid",
                    "expired" => "license-expired",
                    "valid" => "not-entitled",
                    _ => "license-required",
                })
            } else if !enabled {
                Some("disabled")
            } else {
                None
            };
            ModuleStatus {
                id: (*id).into(),
                name: match *id {
                    "mcp" => "MCP", "local-agents" => "Local Agents",
                    "hermes" => "Hermes", "obsidian" => "Obsidian", _ => unreachable!(),
                }.into(),
                available, entitled, enabled,
                // These four modules are independent capabilities. Profiles and
                // action/context dependencies are checked at execution entrypoints.
                active: available && entitled && enabled,
                reason: reason.map(str::to_owned),
            }
        }).collect();
        ModuleSnapshot {
            revision: 0,
            edition: if self.compiled.any() { "pro" } else { "core" }.into(),
            development, license, modules,
        }
    }
}

fn validate_id(id: &str) -> Result<(), String> {
    if MODULE_IDS.contains(&id) { Ok(()) } else { Err(format!("Unknown module ID: {id}")) }
}

fn unix_now() -> Result<u64, String> {
    SystemTime::now().duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .map_err(|_| "System clock is before the Unix epoch".to_string())
}

fn read_limited(path: &Path, max_bytes: usize) -> std::io::Result<Option<Vec<u8>>> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut bytes = Vec::new();
    file.take(max_bytes as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > max_bytes {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "File exceeds module policy size limit"));
    }
    Ok(Some(bytes))
}

fn atomic_write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path.parent().ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "Missing data directory"))?;
    fs::create_dir_all(parent)?;
    let name = path.file_name().ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "Missing policy filename"))?;
    let mut temporary = None;
    for _ in 0..32 {
        let mut temp_name = name.to_os_string();
        temp_name.push(format!(".{}.{}.tmp", std::process::id(), TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed)));
        let candidate = parent.join(temp_name);
        match OpenOptions::new().write(true).create_new(true).open(&candidate) {
            Ok(file) => { temporary = Some((candidate, file)); break; }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    let (temporary_path, mut file) = temporary.ok_or_else(|| std::io::Error::new(std::io::ErrorKind::AlreadyExists, "Cannot allocate temporary policy file"))?;
    let written = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    let result = written.and_then(|_| replace_file(&temporary_path, path));
    if result.is_err() {
        let _ = fs::remove_file(&temporary_path);
    }
    // Nothing after a successful replacement can return a failure: callers must
    // commit the corresponding in-memory state once the new file is visible.
    #[cfg(not(windows))]
    if result.is_ok() {
        let _ = File::open(parent).and_then(|directory| directory.sync_all());
    }
    result
}

#[cfg(windows)]
fn replace_file(source: &Path, destination: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH};
    let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let destination: Vec<u16> = destination.as_os_str().encode_wide().chain(Some(0)).collect();
    unsafe {
        MoveFileExW(PCWSTR(source.as_ptr()), PCWSTR(destination.as_ptr()), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::Other, error.to_string()))
    }
}

#[cfg(not(windows))]
fn replace_file(source: &Path, destination: &Path) -> std::io::Result<()> {
    fs::rename(source, destination)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::entitlement::{LicenseClaims, LicenseEnvelope, PRODUCT};
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    use ed25519_dalek::{Signer, SigningKey};
    use std::sync::Arc;

    struct TestDirectory(PathBuf);
    impl TestDirectory {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("hupomnema-module-tests-{}-{}", std::process::id(), TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed)));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for TestDirectory {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    fn all_compiled() -> CompiledModules {
        CompiledModules { mcp: true, local_agents: true, hermes: true, obsidian: true }
    }

    fn fixture_license() -> (LicenseVerifier, String, u64) {
        let now = unix_now().unwrap();
        let key = SigningKey::from_bytes(&[41; 32]);
        let verifier = LicenseVerifier::from_public_key("local-v1", &URL_SAFE_NO_PAD.encode(key.verifying_key().to_bytes())).unwrap();
        let claims = LicenseClaims {
            schema_version: 1, product: PRODUCT.into(), subject: "Module fixture".into(),
            issued_at: now - 10, expires_at: now + 3600, not_before: None,
            modules: MODULE_IDS.iter().map(|id| (*id).to_string()).collect(),
        };
        let payload = serde_json::to_vec(&claims).unwrap();
        let text = serde_json::to_string(&LicenseEnvelope {
            signature: URL_SAFE_NO_PAD.encode(key.sign(&payload).to_bytes()),
            payload: URL_SAFE_NO_PAD.encode(payload), key_id: "local-v1".into(),
        }).unwrap();
        (verifier, text, claims.expires_at)
    }

    #[test]
    fn base_modules_are_unavailable_even_with_valid_license() {
        let directory = TestDirectory::new();
        let (verifier, text, _) = fixture_license();
        let manager = ModuleManager::new(&directory.0, CompiledModules::default(), verifier).unwrap();
        manager.import_license(&text).unwrap();
        for id in MODULE_IDS { manager.set_enabled(id, true).unwrap(); }
        let snapshot = manager.get_snapshot().unwrap();
        assert_eq!(snapshot.edition, "core");
        assert!(snapshot.modules.iter().all(|module| !module.available && !module.active));
        assert!(manager.require("mcp").is_err());
        assert!(manager.require("unknown").is_err());
    }

    #[test]
    fn defaults_require_both_development_feature_and_debug_assertions() {
        let directory = TestDirectory::new();
        let manager = ModuleManager::new(&directory.0, all_compiled(), LicenseVerifier::default()).unwrap();
        let snapshot = manager.get_snapshot().unwrap();
        assert_eq!(snapshot.development, cfg!(all(debug_assertions, feature = "development")));
        for module in &snapshot.modules {
            assert_eq!(module.enabled, development_authorized());
            assert_eq!(module.entitled, development_authorized());
            assert_eq!(module.active, development_authorized());
        }
        assert!(!directory.0.join(PREFERENCES_FILE).exists());
        assert_eq!(snapshot.revision, manager.get_snapshot().unwrap().revision);
    }

    #[test]
    fn explicit_preference_persists_and_failed_write_preserves_memory() {
        let directory = TestDirectory::new();
        let manager = ModuleManager::new(&directory.0, all_compiled(), LicenseVerifier::default()).unwrap();
        manager.set_enabled("mcp", true).unwrap();
        let before = manager.get_snapshot().unwrap();
        fs::remove_file(directory.0.join(PREFERENCES_FILE)).unwrap();
        fs::create_dir(directory.0.join(PREFERENCES_FILE)).unwrap();
        assert!(manager.set_enabled("mcp", false).is_err());
        assert_eq!(manager.get_snapshot().unwrap(), before);
        fs::remove_dir(directory.0.join(PREFERENCES_FILE)).unwrap();
        manager.set_enabled("mcp", false).unwrap();
        let reopened = ModuleManager::new(&directory.0, all_compiled(), LicenseVerifier::default()).unwrap();
        assert!(!reopened.get_snapshot().unwrap().modules.iter().find(|module| module.id == "mcp").unwrap().enabled);
    }

    #[test]
    fn failed_license_write_or_invalid_import_preserves_previous_state() {
        let directory = TestDirectory::new();
        let (verifier, text, _) = fixture_license();
        let manager = ModuleManager::new(&directory.0, all_compiled(), verifier).unwrap();
        let before = manager.get_snapshot().unwrap();
        fs::create_dir(directory.0.join(LICENSE_FILE)).unwrap();
        assert!(manager.import_license(&text).is_err());
        assert_eq!(manager.get_snapshot().unwrap(), before);
        fs::remove_dir(directory.0.join(LICENSE_FILE)).unwrap();
        manager.import_license(&text).unwrap();
        let before = manager.get_snapshot().unwrap();
        let persisted = fs::read(directory.0.join(LICENSE_FILE)).unwrap();
        assert!(manager.import_license("invalid").is_err());
        assert_eq!(manager.get_snapshot().unwrap(), before);
        assert_eq!(fs::read(directory.0.join(LICENSE_FILE)).unwrap(), persisted);
    }

    #[test]
    fn expiry_changes_revision_without_clearing_preferences() {
        let directory = TestDirectory::new();
        let (verifier, text, expires) = fixture_license();
        let manager = ModuleManager::new(&directory.0, all_compiled(), verifier).unwrap();
        manager.import_license(&text).unwrap();
        manager.set_enabled("mcp", true).unwrap();
        let persisted = fs::read(directory.0.join(PREFERENCES_FILE)).unwrap();
        let mut state = manager.lock().unwrap();
        let before = manager.refresh(&mut state, expires - 1).unwrap();
        let after = manager.refresh(&mut state, expires).unwrap();
        let status = after.modules.iter().find(|module| module.id == "mcp").unwrap();
        assert!(status.enabled);
        if !development_authorized() {
            assert!(!status.active);
            assert_eq!(after.license.state, "expired");
            assert!(after.revision > before.revision);
        }
        assert_eq!(fs::read(directory.0.join(PREFERENCES_FILE)).unwrap(), persisted);
    }

    #[test]
    fn atomic_write_replaces_existing_file_without_leaving_temporary_files() {
        let directory = TestDirectory::new();
        let path = directory.0.join(PREFERENCES_FILE);
        atomic_write(&path, b"first").unwrap();
        atomic_write(&path, b"replacement").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"replacement");
        assert_eq!(fs::read_dir(&directory.0).unwrap().count(), 1);
    }

    #[test]
    fn corrupt_or_unknown_preferences_fail_without_rewriting_files() {
        let directory = TestDirectory::new();
        let cases = [
            "not json",
            "{\"schemaVersion\":2,\"enabled\":{}}",
            "{\"schemaVersion\":1,\"enabled\":{\"unknown\":true}}",
            "{\"schemaVersion\":1,\"enabled\":{},\"extra\":true}",
            "{\"schemaVersion\":1,\"enabled\":{\"mcp\":\"true\"}}",
        ];
        for text in cases {
            fs::write(directory.0.join(PREFERENCES_FILE), text).unwrap();
            assert!(ModuleManager::new(&directory.0, all_compiled(), LicenseVerifier::default()).is_err());
            assert_eq!(fs::read(directory.0.join(PREFERENCES_FILE)).unwrap(), text.as_bytes());
            assert_eq!(fs::read_dir(&directory.0).unwrap().count(), 1);
        }
    }

    #[test]
    fn unavailable_or_expired_license_never_clears_saved_module_choices() {
        let directory = TestDirectory::new();
        let (verifier, text, expires) = fixture_license();
        let manager = ModuleManager::new(&directory.0, all_compiled(), verifier.clone()).unwrap();
        manager.import_license(&text).unwrap();
        manager.set_enabled("mcp", true).unwrap();
        let base = ModuleManager::new(&directory.0, CompiledModules::default(), verifier).unwrap();
        let mut state = base.lock().unwrap();
        let after = base.refresh(&mut state, expires).unwrap();
        let status = after.modules.iter().find(|module| module.id == "mcp").unwrap();
        assert!(status.enabled);
        assert!(!status.available);
        assert!(!status.active);
        let saved: Preferences = serde_json::from_slice(&fs::read(directory.0.join(PREFERENCES_FILE)).unwrap()).unwrap();
        assert_eq!(saved.enabled.get("mcp"), Some(&true));
    }

    #[test]
    fn concurrent_preferences_do_not_overwrite_other_modules() {
        let directory = TestDirectory::new();
        let manager = Arc::new(ModuleManager::new(&directory.0, all_compiled(), LicenseVerifier::default()).unwrap());
        let threads: Vec<_> = MODULE_IDS.iter().map(|id| {
            let id = *id;
            let manager = Arc::clone(&manager);
            std::thread::spawn(move || { manager.set_enabled(id, true).unwrap(); })
        }).collect();
        for thread in threads { thread.join().unwrap(); }
        assert!(manager.get_snapshot().unwrap().modules.iter().all(|module| module.enabled));
        let reopened = ModuleManager::new(&directory.0, all_compiled(), LicenseVerifier::default()).unwrap();
        assert!(reopened.get_snapshot().unwrap().modules.iter().all(|module| module.enabled));
    }
}
