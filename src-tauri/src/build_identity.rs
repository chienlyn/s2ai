// Included only by the two executable entry points, never by the Core library.
// Referenced bytes survive release LTO. The runtime branch reads these very same
// bytes; a separately edited sidecar cannot change this executable's identity.
pub fn handle_build_info() -> bool {
    let metadata = std::hint::black_box(env!("SELECT2AI_BUILD_IDENTITY_JSON"));
    std::hint::black_box(concat!("SELECT2AI_BUILD_IDENTITY_V2_", env!("SELECT2AI_BUILD_IDENTITY_HEX"), "_END"));
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--build-info")) {
        use std::io::Write;
        let mut stdout = std::io::stdout().lock();
        stdout.write_all(metadata.as_bytes()).expect("write build identity");
        stdout.write_all(b"\n").expect("write build identity newline");
        stdout.flush().expect("flush build identity");
        return true;
    }
    false
}
