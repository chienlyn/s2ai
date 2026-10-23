#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod build_identity;
fn main() {
    if build_identity::handle_build_info() { return; }
    std::hint::black_box("SELECT2AI_EDITION_CORE");
    std::hint::black_box(concat!("SELECT2AI_FRONTEND_SHA256_", env!("SELECT2AI_FRONTEND_SHA256")));
    std::hint::black_box(concat!("SELECT2AI_FEATURES_", env!("SELECT2AI_BUILD_FEATURES"), "_END"));
    select2ai_core::run(tauri::generate_context!(), select2ai_core::AssemblyOptions::default());
}
