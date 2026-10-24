// Shared by the public application and private assembly build scripts. No private
// source is discovered here: the Pro caller supplies its explicit assembly root.
use std::path::{Path, PathBuf};
use std::process::Command;

pub struct SourceBuild {
    core: PathBuf,
    assembly: PathBuf,
    edition: &'static str,
    profile: String,
    development: bool,
    start: PathBuf,
    output: PathBuf,
}
impl SourceBuild {
    pub fn begin(core: &Path, assembly: &Path, edition: &'static str) -> Self {
        let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("Cargo OUT_DIR"));
        let build = Self {
            core: core.to_path_buf(), assembly: assembly.to_path_buf(), edition,
            profile: std::env::var("PROFILE").expect("Cargo PROFILE"),
            development: std::env::var_os("CARGO_FEATURE_DEVELOPMENT").is_some(),
            start: out.join("source-start.json"), output: out.join("source-identity.json"),
        };
        // Deliberately nonexistent: Cargo must rerun pin validation even if its
        // dependency cache predates a new source file or a replaced approval pin.
        println!("cargo:rerun-if-changed={}", out.join("provenance-always-recheck.absent").display());
        println!("cargo:rerun-if-changed={}", build.core.join("src-tauri/provenance_build.rs").display());
        println!("cargo:rerun-if-env-changed=CARGO_FEATURE_DEVELOPMENT");
        build.invoke("build-start", &build.start);
        build
    }
    fn invoke(&self, command: &str, output: &Path) {
        let mut process = Command::new("node");
        process.arg(self.core.join("scripts/source-provenance.cjs"))
            .arg(command).arg("--core-root").arg(&self.core)
            .arg("--assembly-root").arg(&self.assembly).arg("--edition").arg(self.edition)
            .arg("--profile").arg(&self.profile).arg("--output").arg(output);
        if command == "build-finish" { process.arg("--start").arg(&self.start); }
        if self.development { process.arg("--development"); }
        let result = process.current_dir(&self.assembly).output().expect("Node.js is required for mandatory source provenance");
        print!("{}", String::from_utf8_lossy(&result.stdout));
        if !result.status.success() {
            panic!("mandatory {} source validation failed: {}", self.edition, String::from_utf8_lossy(&result.stderr));
        }
    }
    // This checks the frontend/resource preparation interval, NOT completion of
    // rustc/link.exe. Release wrappers, packaging and gates must verifyBinary()
    // again after Cargo returns; no sidecar can substitute for that check.
    pub fn finish(&self) { self.invoke("build-finish", &self.output); }
}
