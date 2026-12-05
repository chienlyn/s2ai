mod provenance_build;
fn main() {
    let manifest = std::path::PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap());
    let root = manifest.parent().expect("application sources have a repository root");
    let edition = "core";
    let provenance = provenance_build::SourceBuild::begin(root, root, edition);
    println!("cargo:rerun-if-changed=../frontend");
    println!("cargo:rerun-if-changed=../scripts/build.cjs");
    println!("cargo:rerun-if-changed=../package-lock.json");
    println!("cargo:rerun-if-env-changed=CORE_PRO_EDITION");
    let status = std::process::Command::new("node")
        .arg(root.join("scripts/build.cjs"))
        .env("CORE_PRO_EDITION", edition)
        .current_dir(root)
        .status().expect("Node.js is required to build the embedded frontend");
    assert!(status.success(), "frontend build failed for {edition}");
    let enabled = if std::env::var_os("CARGO_FEATURE_DEVELOPMENT").is_some() { "development" } else { "" };
    println!("cargo:rustc-env=SELECT2AI_BUILD_FEATURES={enabled}");
    tauri_build::build();
    provenance.finish();
}
