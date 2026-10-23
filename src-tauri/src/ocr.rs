//! Portable OCR: bounded memory protocol, isolated worker, pinned runtime, no PATH lookup.
use crate::screen_capture::{frame_len, Frame, MAX_CROP_PIXELS};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{LazyLock, Mutex, Arc, atomic::{AtomicBool, Ordering}};
use std::time::{Duration, Instant};

const MAGIC: &[u8; 8] = b"S2OCR001";
const MAX_BMP: usize = 54 + MAX_CROP_PIXELS as usize * 4;
const MAX_OUTPUT: usize = 2 * 1024 * 1024;
const MAX_TEXT: usize = 512 * 1024;
const MAX_LINES: usize = 20_000;
const PINNED_MANIFEST: &[u8] = include_bytes!("../../scripts/prepare-ocr-runtime.manifest.json");

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct OcrDocument {
    pub text: String,
    pub lines: Vec<OcrLine>,
}
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct OcrLine {
    pub text: String,
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub block: u32,
    #[serde(default)]
    pub paragraph: u32,
    #[serde(default)]
    pub confidence: Option<f32>,
}

pub fn runtime_directory() -> PathBuf {
    let adjacent = std::env::current_exe().ok().and_then(|p| p.parent().map(|p| p.join("ocr-runtime")))
        .unwrap_or_else(|| PathBuf::from("ocr-runtime"));
    #[cfg(debug_assertions)]
    if !adjacent.exists() {
        return PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.amp/in/ocr-runtime");
    }
    adjacent
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    schema_version: u32,
    engine: String,
    architecture: String,
    files: Vec<ManifestFile>,
}
#[derive(Deserialize)]
struct ManifestFile { path: String, sha256: String }

/// Revalidate on every call; a missing or replaced model cannot reuse a cached success.
/// The embedded manifest is the trust anchor, not the editable manifest next to the EXE.
pub fn runtime_status() -> Result<(), String> {
    if !cfg!(all(windows, target_arch = "x86_64")) {
        return Err("本地 OCR 运行库仅支持 Windows x64".into());
    }
    let directory = runtime_directory();
    let manifest_file = std::fs::File::open(directory.join("manifest.json"))
        .map_err(|_| "本地 OCR 运行库缺失，请重新解压完整便携包".to_string())?;
    let mut actual = Vec::new();
    manifest_file.take(PINNED_MANIFEST.len() as u64 + 1).read_to_end(&mut actual)
        .map_err(|_| "无法读取 OCR 运行库清单".to_string())?;
    if actual != PINNED_MANIFEST {
        return Err("本地 OCR 运行库清单与此版本不匹配，请重新解压完整便携包".into());
    }
    let manifest: Manifest = serde_json::from_slice(PINNED_MANIFEST)
        .map_err(|_| "内置 OCR 清单无效".to_string())?;
    if manifest.schema_version != 1 || manifest.engine != "tesseract-5.2.0"
        || manifest.architecture != "x86_64" || manifest.files.is_empty()
    {
        return Err("内置 OCR 清单版本无效".into());
    }
    for entry in manifest.files {
        let relative = std::path::Path::new(&entry.path);
        if relative.components().any(|p| !matches!(p, std::path::Component::Normal(_))) {
            return Err("内置 OCR 文件路径无效".into());
        }
        let mut file = std::fs::File::open(directory.join(relative))
            .map_err(|_| format!("OCR 运行库文件缺失：{}；请重新解压完整便携包", entry.path))?;
        if file.metadata().map_err(|_| "无法读取 OCR 文件信息")?.len() > 32 * 1024 * 1024 {
            return Err(format!("OCR 运行库文件尺寸无效：{}", entry.path));
        }
        let mut hash = Sha256::new();
        let mut buffer = [0u8; 64 * 1024];
        loop {
            let n = file.read(&mut buffer).map_err(|_| "读取 OCR 文件失败")?;
            if n == 0 { break; }
            hash.update(&buffer[..n]);
        }
        if format!("{:x}", hash.finalize()) != entry.sha256 {
            return Err(format!("OCR 运行库文件损坏：{}；请重新解压完整便携包", entry.path));
        }
    }
    Ok(())
}

fn language_checked(language: &str) -> Result<(), String> {
    match language {
        "eng" | "chi_sim" | "chi_sim+eng" => Ok(()),
        _ => Err("OCR 语言无效；请选择简体中文、英文或中英混合".into()),
    }
}

fn write_frame(mut output: impl Write, kind: u8, payload: &[u8]) -> Result<(), String> {
    if payload.len() > MAX_BMP { return Err("OCR 帧超过上限".into()); }
    let mut header = [0u8; 13];
    header[..8].copy_from_slice(MAGIC);
    header[8] = kind;
    header[9..13].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    output.write_all(&header).and_then(|_| output.write_all(payload)).map_err(|_| "OCR worker 输入失败".into())
}
#[cfg(test)]
fn write_request(output: impl Write, language: &str, bmp: &[u8]) -> Result<(), String> {
    language_checked(language)?;
    let mut payload = Vec::with_capacity(4 + language.len() + bmp.len());
    payload.extend_from_slice(&(language.len() as u32).to_le_bytes());
    payload.extend_from_slice(language.as_bytes());
    payload.extend_from_slice(bmp);
    write_frame(output, 1, &payload)
}

fn write_pixels(mut output: impl Write, language: &str, frame: &Frame) -> Result<(), String> {
    language_checked(language)?;
    frame.validate(MAX_CROP_PIXELS)?;
    let length = 12 + language.len() + frame.bgra.len();
    let mut header = Vec::with_capacity(25 + language.len());
    header.extend_from_slice(MAGIC);
    header.push(4);
    header.extend_from_slice(&(length as u32).to_le_bytes());
    header.extend_from_slice(&(language.len() as u32).to_le_bytes());
    header.extend_from_slice(language.as_bytes());
    header.extend_from_slice(&frame.width.to_le_bytes());
    header.extend_from_slice(&frame.height.to_le_bytes());
    output.write_all(&header).and_then(|_| output.write_all(&frame.bgra))
        .map_err(|_| "OCR worker 输入失败".into())
}

fn decode_request(kind: u8, payload: &[u8]) -> Result<(Frame, String), String> {
    if !matches!(kind, 1 | 4) || payload.len() < 4 { return Err("OCR worker 请求帧无效".into()); }
    let language_len = u32::from_le_bytes(payload[..4].try_into().unwrap()) as usize;
    if !(1..=16).contains(&language_len) || payload.len() < 4 + language_len + 8 {
        return Err("OCR worker 输入长度无效".into());
    }
    let language = String::from_utf8(payload[4..4 + language_len].to_vec()).map_err(|_| "OCR worker 语言编码错误")?;
    language_checked(&language)?;
    let image = &payload[4 + language_len..];
    let frame = if kind == 1 { decode_bmp(image)? } else {
        let width = u32::from_le_bytes(image[..4].try_into().unwrap());
        let height = u32::from_le_bytes(image[4..8].try_into().unwrap());
        if frame_len(width, height, MAX_CROP_PIXELS)? != image.len() - 8 { return Err("OCR 像素长度错误".into()); }
        Frame { width, height, bgra: image[8..].to_vec() }
    };
    Ok((frame, language))
}
fn read_exact_limited(mut input: impl Read, length: usize, label: &str) -> Result<Vec<u8>, String> {
    let mut data = vec![0; length];
    input.read_exact(&mut data).map_err(|_| format!("OCR worker {label}不完整"))?;
    Ok(data)
}
fn read_frame(mut input: impl Read) -> Result<Option<(u8, Vec<u8>)>, String> {
    let mut header = [0u8; 13];
    let mut read = 0;
    while read < header.len() {
        match input.read(&mut header[read..]) {
            Ok(0) if read == 0 => return Ok(None),
            Ok(0) => return Err("OCR worker 协议头不完整".into()),
            Ok(n) => read += n,
            Err(_) => return Err("OCR worker 协议头读取失败".into()),
        }
    }
    if &header[..8] != MAGIC || !matches!(header[8], 1 | 2 | 3 | 4) { return Err("OCR worker 协议版本错误".into()); }
    let length = u32::from_le_bytes(header[9..13].try_into().unwrap()) as usize;
    if length > if matches!(header[8], 1 | 4) { MAX_BMP } else { MAX_OUTPUT } { return Err("OCR worker 帧长度无效".into()); }
    Ok(Some((header[8], read_exact_limited(input, length, "帧")?)))
}
#[cfg(test)]
fn read_request(input: impl Read) -> Result<(Frame, String), String> {
    let (kind, payload) = read_frame(input)?.ok_or("OCR worker 输入已结束")?;
    decode_request(kind, &payload)
}

// Accept only the precise uncompressed format produced by Frame::bmp. This keeps native
// image decoders away from the IPC boundary and rejects dimensions before allocation.
fn decode_bmp(bmp: &[u8]) -> Result<Frame, String> {
    if bmp.len() < 54 || bmp.len() > MAX_BMP || &bmp[..2] != b"BM" {
        return Err("OCR BMP 无效".into());
    }
    let u32_at = |n| u32::from_le_bytes(bmp[n..n + 4].try_into().unwrap());
    let width = i32::from_le_bytes(bmp[18..22].try_into().unwrap());
    let height = i32::from_le_bytes(bmp[22..26].try_into().unwrap());
    if u32_at(2) as usize != bmp.len() || u32_at(10) != 54 || u32_at(14) != 40
        || width <= 0 || height >= 0 || height == i32::MIN
        || bmp[26..30] != [1, 0, 32, 0] || u32_at(30) != 0
    {
        return Err("OCR BMP 格式不受支持".into());
    }
    let (width, height) = (width as u32, (-height) as u32);
    let length = frame_len(width, height, MAX_CROP_PIXELS)?;
    if length != bmp.len() - 54 || u32_at(34) as usize != length {
        return Err("OCR BMP 像素长度错误".into());
    }
    Ok(Frame { width, height, bgra: bmp[54..].to_vec() })
}

fn validate_document(document: &OcrDocument, width: u32, height: u32) -> Result<(), String> {
    if document.text.len() > MAX_TEXT || document.lines.len() > MAX_LINES {
        return Err("OCR 输出超过上限，请缩小选区".into());
    }
    let mut bytes = 0usize;
    for line in &document.lines {
        bytes = bytes.checked_add(line.text.len()).ok_or("OCR 行文本超限")?;
        if bytes > MAX_TEXT || line.width == 0 || line.height == 0
            || line.confidence.is_some_and(|c| !c.is_finite() || !(0.0..=100.0).contains(&c))
            || line.x.checked_add(line.width).filter(|v| *v <= width).is_none()
            || line.y.checked_add(line.height).filter(|v| *v <= height).is_none()
        {
            return Err("OCR 行位置或文本无效".into());
        }
    }
    Ok(())
}

struct PersistentWorker {
    child: Option<Arc<Mutex<Child>>>,
    stdin: Option<ChildStdin>,
    stdout: Option<BufReader<std::process::ChildStdout>>,
}
impl Drop for PersistentWorker {
    fn drop(&mut self) { self.stop(); }
}
impl PersistentWorker {
    fn stop(&mut self) {
        if let Some(child) = self.child.take() {
            if let Ok(mut child) = child.lock() { let _ = child.kill(); let _ = child.wait(); }
            self.stdin.take();
            self.stdout.take();
        }
    }
    fn ensure(&mut self) -> Result<(), String> {
        if self.child.as_ref().is_some_and(|child| child.lock().ok().is_some_and(|mut c| matches!(c.try_wait(), Ok(None)))) { return Ok(()); }
        self.stop();
        runtime_status()?;
        let executable = std::env::current_exe().map_err(|_| "无法定位 OCR worker")?;
        let mut command = Command::new(executable);
        command.arg("--ocr-worker").current_dir(runtime_directory()).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
            .env_remove("TESSDATA_PREFIX").env_remove("TESSERACT_CONFIGS").env("OMP_THREAD_LIMIT", "2").env("OMP_NUM_THREADS", "2");
        #[cfg(windows)] { use std::os::windows::process::CommandExt; command.creation_flags(0x08000000); }
        let mut child = command.spawn().map_err(|_| "无法启动 OCR worker")?;
        self.stdin = child.stdin.take();
        self.stdout = child.stdout.take().map(BufReader::new);
        self.child = Some(Arc::new(Mutex::new(child)));
        Ok(())
    }
    fn bounded<T>(&mut self, cancelled: &AtomicBool, deadline: Instant, work: impl FnOnce(&mut Self) -> Result<T, String>) -> Result<T, String> {
        self.ensure()?;
        let child = self.child.as_ref().unwrap().clone();
        let (done, receiver) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let watchdog = scope.spawn(move || {
                loop {
                    match receiver.recv_timeout(Duration::from_millis(20)) {
                        Ok(()) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return false,
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    }
                    if cancelled.load(Ordering::SeqCst) || Instant::now() >= deadline {
                        if let Ok(mut process) = child.lock() { let _ = process.kill(); }
                        return true;
                    }
                }
            });
            let result = work(self);
            let _ = done.send(());
            let interrupted = watchdog.join().unwrap_or(true);
            if interrupted || cancelled.load(Ordering::SeqCst) || Instant::now() >= deadline {
                self.stop();
                return Err(if cancelled.load(Ordering::SeqCst) { "OCR 已取消" } else { "OCR 超时（15 秒），worker 已回收，可重试" }.into());
            }
            if result.is_err() { self.stop(); }
            result
        })
    }
    fn exchange(&mut self, language: &str, frame: &Frame, cancelled: &AtomicBool, deadline: Instant) -> Result<OcrDocument, String> {
        self.bounded(cancelled, deadline, |worker| {
            let stdin = worker.stdin.as_mut().ok_or("OCR worker 输入不可用")?;
            write_pixels(&mut *stdin, language, frame)?;
            stdin.flush().map_err(|_| "OCR worker 输入失败")?;
            let stdout = worker.stdout.as_mut().ok_or("OCR worker 输出不可用")?;
            let (kind, payload) = read_frame(stdout)?.ok_or("OCR worker 已退出")?;
            if kind != 2 { return Err("OCR worker 响应帧无效".into()); }
            serde_json::from_slice(&payload).map_err(|_| "OCR worker 返回数据无效".into())
        })
    }
}
static WORKER: LazyLock<Mutex<PersistentWorker>> = LazyLock::new(|| Mutex::new(PersistentWorker { child: None, stdin: None, stdout: None }));
pub fn prewarm(language: &str) -> Result<(), String> {
    language_checked(language)?;
    let cancelled = AtomicBool::new(false);
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut worker = lock_worker(&cancelled, deadline)?;
    worker.bounded(&cancelled, deadline, |worker| {
        let stdin = worker.stdin.as_mut().ok_or("OCR worker 输入不可用")?;
        write_frame(&mut *stdin, 3, language.as_bytes())?;
        stdin.flush().map_err(|_| "OCR 预热失败")?;
        let (kind, payload) = read_frame(worker.stdout.as_mut().ok_or("OCR worker 输出不可用")?)?.ok_or("OCR worker 已退出")?;
        if kind != 2 || payload != b"ready" { return Err("OCR 预热失败".into()); }
        Ok(())
    })
}
fn lock_worker(cancelled: &AtomicBool, deadline: Instant) -> Result<std::sync::MutexGuard<'static, PersistentWorker>, String> {
    loop {
        if cancelled.load(Ordering::SeqCst) { return Err("OCR 已取消".into()); }
        if Instant::now() >= deadline { return Err("OCR 等待超时，可重试".into()); }
        match WORKER.try_lock() {
            Ok(worker) => return Ok(worker),
            Err(std::sync::TryLockError::Poisoned(_)) => return Err("OCR worker 锁不可用".into()),
            Err(std::sync::TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(10)),
        }
    }
}
/// Blocking; one initialized worker stays warm. Deadline includes queue and pipe IO.
pub fn recognize(frame: &Frame, language: &str, cancelled: &AtomicBool) -> Result<OcrDocument, String> {
    frame.validate(MAX_CROP_PIXELS)?;
    language_checked(language)?;
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut worker = lock_worker(cancelled, deadline)?;
    let document = worker.exchange(language, frame, cancelled, deadline)?;
    validate_document(&document, frame.width, frame.height)?;
    Ok(document)
}

/// Must be selected by main BEFORE Tauri initialization. stdout is protocol-only.
pub fn worker_main() -> Result<(), String> {
    let mut input = std::io::stdin().lock();
    let mut output = std::io::stdout().lock();
    let mut engines = std::collections::HashMap::<String, native::Engine>::new();
    loop {
        let Some((kind, payload)) = read_frame(&mut input)? else { return Ok(()); };
        if kind == 3 {
            let language = String::from_utf8(payload).map_err(|_| "OCR 预热语言无效")?;
            language_checked(&language)?; runtime_status()?;
            #[cfg(windows)]
            if !engines.contains_key(&language) {
                if engines.len() >= 2 { engines.clear(); }
                engines.insert(language.clone(), native::Engine::new(&language)?);
            }
            write_frame(&mut output, 2, b"ready")?; output.flush().map_err(|_| "OCR 输出写入失败")?; continue;
        }
        let (frame, language) = decode_request(kind, &payload)?;
        runtime_status()?;
        #[cfg(windows)]
        let document = {
            if !engines.contains_key(&language) {
                if engines.len() >= 2 { engines.clear(); }
                engines.insert(language.clone(), native::Engine::new(&language)?);
            }
            engines.get(&language).unwrap().recognize(&frame)?
        };
        #[cfg(not(windows))]
        let document: OcrDocument = { let _ = (&frame, &language, &mut engines); return Err("OCR 仅支持 Windows".into()); };
        validate_document(&document, frame.width, frame.height)?;
        let encoded = serde_json::to_vec(&document).map_err(|_| "OCR 输出编码失败")?;
        if encoded.len() > MAX_OUTPUT { return Err("OCR 输出超过上限".into()); }
        write_frame(&mut output, 2, &encoded)?;
        output.flush().map_err(|_| "OCR 输出写入失败")?;
    }
}

#[cfg(windows)]
/// Cheap row projection chooses one preprocessing pass, never a second recognition.
fn prepare_gray(frame: &Frame) -> (Vec<u8>, u32) {
    let gray: Vec<u8> = frame.bgra.chunks_exact(4)
        .map(|p| ((u32::from(p[2]) * 77 + u32::from(p[1]) * 150 + u32::from(p[0]) * 29) >> 8) as u8).collect();
    if u64::from(frame.width) * u64::from(frame.height) > 1_000_000 { return (gray, 1); }
    let width = frame.width as usize;
    let background = (u32::from(gray[0]) + u32::from(gray[width - 1])
        + u32::from(gray[gray.len() - width]) + u32::from(gray[gray.len() - 1])) / 4;
    let mut bands = Vec::new(); let mut height = 0u32;
    for row in gray.chunks_exact(width) {
        let ink = row.iter().filter(|p| u32::from(**p).abs_diff(background) > 48).count();
        if ink >= (width / 200).max(2) { height += 1; }
        else if height > 0 { bands.push(height); height = 0; }
    }
    if height > 0 { bands.push(height); }
    bands.retain(|h| *h >= 4);
    bands.sort_unstable();
    if bands.is_empty() || !(5..=16).contains(&bands[bands.len() / 2]) { return (gray, 1); }
    let target_width = width * 2;
    let target_height = frame.height as usize * 2;
    let mut enlarged = vec![0; target_width * target_height];
    for y in 0..target_height {
        let sy = y / 2; let ny = (sy + 1).min(frame.height as usize - 1);
        for x in 0..target_width {
            let sx = x / 2; let nx = (sx + 1).min(width - 1);
            let a = u16::from(gray[sy * width + sx]); let b = u16::from(gray[sy * width + nx]);
            let c = u16::from(gray[ny * width + sx]); let d = u16::from(gray[ny * width + nx]);
            enlarged[y * target_width + x] = match (x % 2, y % 2) {
                (0, 0) => a, (1, 0) => (a + b) / 2, (0, 1) => (a + c) / 2, _ => (a + b + c + d) / 4,
            } as u8;
        }
    }
    (enlarged, 2)
}

#[cfg(windows)]
mod native {
    use super::*;
    use std::ffi::{c_char, c_int, c_void, CString};
    use std::os::windows::ffi::OsStrExt;
    type Handle = *mut c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn LoadLibraryExW(path: *const u16, file: Handle, flags: u32) -> Handle;
        fn GetProcAddress(module: Handle, name: *const u8) -> *mut c_void;
        fn FreeLibrary(module: Handle) -> i32;
        fn SetDllDirectoryW(path: *const u16) -> i32;
        fn SetErrorMode(mode: u32) -> u32;
    }
    struct Library(Handle);
    impl Drop for Library { fn drop(&mut self) { unsafe { FreeLibrary(self.0); } } }
    impl Library {
        fn load(name: &str) -> Result<Self, String> {
            let path = runtime_directory().join(name);
            let path: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
            // DLL_LOAD_DIR | SYSTEM32. Neither cwd nor PATH participates in dependency search.
            let handle = unsafe { LoadLibraryExW(path.as_ptr(), std::ptr::null_mut(), 0x100 | 0x800) };
            if handle.is_null() { return Err(format!("加载 OCR 组件 {} 失败：{}", name, std::io::Error::last_os_error())); }
            Ok(Self(handle))
        }
        unsafe fn symbol<T: Copy>(&self, name: &'static [u8]) -> Result<T, String> {
            let ptr = GetProcAddress(self.0, name.as_ptr());
            if ptr.is_null() { return Err("OCR 运行库缺少必要 C API".into()); }
            // All callers specify a C ABI function pointer matching Tesseract 5 capi.h.
            if std::mem::size_of::<T>() != std::mem::size_of_val(&ptr) {
                return Err("OCR 函数指针尺寸无效".into());
            }
            Ok(std::mem::transmute_copy(&ptr))
        }
    }
    type Delete = unsafe extern "C" fn(Handle);
    struct ApiHandle(Handle, Delete);
    impl Drop for ApiHandle { fn drop(&mut self) { unsafe { (self.1)(self.0); } } }
    struct Text(*mut c_char, unsafe extern "C" fn(*const c_char));
    impl Drop for Text { fn drop(&mut self) { unsafe { (self.1)(self.0); } } }
    unsafe fn text(ptr: *mut c_char, free: unsafe extern "C" fn(*const c_char)) -> Result<String, String> {
        if ptr.is_null() { return Err("OCR 文本读取失败".into()); }
        let owned = Text(ptr, free);
        // Avoid unbounded CStr::from_ptr even for output from the isolated native library.
        let mut length = 0;
        while length <= MAX_TEXT {
            if *owned.0.add(length) == 0 {
                return String::from_utf8(std::slice::from_raw_parts(owned.0 as *const u8, length).to_vec())
                    .map_err(|_| "OCR 输出编码无效".into());
            }
            length += 1;
        }
        Err("OCR 输出文字超过上限".into())
    }
    fn tessdata_path() -> Result<CString, String> {
        // The worker is isolated. A Unicode cwd plus ASCII model filenames avoids this
        // native build's narrow-filename limitation without copying private images/models.
        std::env::set_current_dir(runtime_directory().join("tessdata"))
            .map_err(|_| "无法访问 OCR 模型目录")?;
        CString::new(".").map_err(|_| "OCR 模型路径无效".into())
    }
    pub(super) struct Engine {
        api: ApiHandle,
        set_image: unsafe extern "C" fn(Handle, *const u8, c_int, c_int, c_int, c_int),
        set_resolution: unsafe extern "C" fn(Handle, c_int),
        recognize_image: unsafe extern "C" fn(Handle, Handle) -> c_int,
        get_text: unsafe extern "C" fn(Handle) -> *mut c_char,
        delete_text: unsafe extern "C" fn(*const c_char),
        get_iterator: unsafe extern "C" fn(Handle) -> Handle,
        delete_iterator: Delete,
        page: unsafe extern "C" fn(Handle) -> Handle,
        next: unsafe extern "C" fn(Handle, c_int) -> c_int,
        line_text: unsafe extern "C" fn(Handle, c_int) -> *mut c_char,
        bounds: unsafe extern "C" fn(Handle, c_int, *mut c_int, *mut c_int, *mut c_int, *mut c_int) -> c_int,
        beginning: unsafe extern "C" fn(Handle, c_int) -> c_int,
        confidence: unsafe extern "C" fn(Handle, c_int) -> f32,
        clear: unsafe extern "C" fn(Handle),
        _libraries: Vec<Library>,
    }
    impl Engine {
        pub(super) fn new(language: &str) -> Result<Self, String> {
            unsafe {
                SetErrorMode(0x0001 | 0x0002 | 0x8000);
                let empty = [0u16];
                if SetDllDirectoryW(empty.as_ptr()) == 0 { return Err("无法限制 OCR DLL 搜索路径".into()); }
                let libraries = vec![
                    Library::load("vcruntime140.dll")?, Library::load("vcruntime140_1.dll")?,
                    Library::load("msvcp140.dll")?, Library::load("leptonica-1.82.0.dll")?,
                    Library::load("tesseract50.dll")?,
                ];
                let lib = libraries.last().unwrap();
                let create: unsafe extern "C" fn() -> Handle = lib.symbol(b"TessBaseAPICreate\0")?;
                let delete: Delete = lib.symbol(b"TessBaseAPIDelete\0")?;
                let init: unsafe extern "C" fn(Handle, *const c_char, *const c_char, c_int) -> c_int = lib.symbol(b"TessBaseAPIInit2\0")?;
                let api = ApiHandle(create(), delete);
                if api.0.is_null() { return Err("无法分配 OCR 引擎".into()); }
                let path = tessdata_path()?;
                let language = CString::new(language).map_err(|_| "OCR 语言无效")?;
                if init(api.0, path.as_ptr(), language.as_ptr(), 1) != 0 { return Err("OCR 模型初始化失败，请检查完整运行库".into()); }
                Ok(Self {
                    api, set_image: lib.symbol(b"TessBaseAPISetImage\0")?, set_resolution: lib.symbol(b"TessBaseAPISetSourceResolution\0")?,
                    recognize_image: lib.symbol(b"TessBaseAPIRecognize\0")?, get_text: lib.symbol(b"TessBaseAPIGetUTF8Text\0")?, delete_text: lib.symbol(b"TessDeleteText\0")?,
                    get_iterator: lib.symbol(b"TessBaseAPIGetIterator\0")?, delete_iterator: lib.symbol(b"TessResultIteratorDelete\0")?, page: lib.symbol(b"TessResultIteratorGetPageIterator\0")?,
                    next: lib.symbol(b"TessResultIteratorNext\0")?, line_text: lib.symbol(b"TessResultIteratorGetUTF8Text\0")?, bounds: lib.symbol(b"TessPageIteratorBoundingBox\0")?,
                    beginning: lib.symbol(b"TessPageIteratorIsAtBeginningOf\0")?,
                    confidence: lib.symbol(b"TessResultIteratorConfidence\0")?,
                    clear: lib.symbol(b"TessBaseAPIClear\0")?,
                    _libraries: libraries,
                })
            }
        }
        pub(super) fn recognize(&self, frame: &Frame) -> Result<OcrDocument, String> {
            unsafe {
                struct Clear<'a>(&'a Engine);
                impl Drop for Clear<'_> { fn drop(&mut self) { unsafe { (self.0.clear)(self.0.api.0); } } }
                let _clear = Clear(self);
                let (gray, scale) = prepare_gray(frame);
                let width = frame.width * scale; let height = frame.height * scale;
                (self.set_image)(self.api.0, gray.as_ptr(), width as c_int, height as c_int, 1, width as c_int);
                (self.set_resolution)(self.api.0, (96 * scale) as c_int);
                if (self.recognize_image)(self.api.0, std::ptr::null_mut()) != 0 { return Err("OCR 识别失败".into()); }
                let full_text = text((self.get_text)(self.api.0), self.delete_text)?;
                let mut lines = Vec::new();
                let raw_iterator = (self.get_iterator)(self.api.0);
                if !raw_iterator.is_null() {
                    let iterator = ApiHandle(raw_iterator, self.delete_iterator);
                    let mut total_bytes = 0usize;
                    let (mut block, mut paragraph) = (0, 0);
                    loop {
                        let (mut left, mut top, mut right, mut bottom) = (0, 0, 0, 0);
                        let page_iterator = (self.page)(iterator.0);
                        if page_iterator.is_null() { return Err("OCR 行迭代器无效".into()); }
                        if (self.beginning)(page_iterator, 0) != 0 { block += 1; }
                        if (self.beginning)(page_iterator, 1) != 0 { paragraph += 1; }
                        if (self.bounds)(page_iterator, 2, &mut left, &mut top, &mut right, &mut bottom) != 0 {
                            if left < 0 || top < 0 || right <= left || bottom <= top || right as u32 > width || bottom as u32 > height { return Err("OCR 行边界无效".into()); }
                            let raw = (self.line_text)(iterator.0, 2);
                            if !raw.is_null() {
                                let value = text(raw, self.delete_text)?;
                                total_bytes = total_bytes.checked_add(value.len()).ok_or("OCR 行文字超限")?;
                                if total_bytes > MAX_TEXT || lines.len() >= MAX_LINES { return Err("OCR 行文字超过上限".into()); }
                                if !value.trim().is_empty() {
                                    let confidence = (self.confidence)(iterator.0, 2);
                                    let (x, y) = (left as u32 / scale, top as u32 / scale);
                                    let (right, bottom) = ((right as u32).div_ceil(scale).min(frame.width), (bottom as u32).div_ceil(scale).min(frame.height));
                                    lines.push(OcrLine { text: value.trim_end_matches(['\r', '\n']).to_owned(), x, y,
                                        width: right - x, height: bottom - y, block, paragraph,
                                        confidence: confidence.is_finite().then_some(confidence.clamp(0.0, 100.0)) });
                                }
                            }
                        }
                        if (self.next)(iterator.0, 2) == 0 { break; }
                    }
                }
                Ok(OcrDocument { text: full_text, lines })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Frame { Frame { width: 2, height: 1, bgra: vec![0, 1, 2, 255, 3, 4, 5, 255] } }
    #[test]
    fn protocol_roundtrip_and_rejects_truncated_data() {
        let frame = fixture();
        let mut wire = Vec::new();
        write_request(&mut wire, "chi_sim+eng", &frame.bmp().unwrap()).unwrap();
        let (actual, language) = read_request(wire.as_slice()).unwrap();
        assert_eq!(actual.bgra, frame.bgra);
        assert_eq!(language, "chi_sim+eng");
        assert!(read_request(&wire[..wire.len() - 1]).is_err());
        let (kind, _) = read_frame(wire.as_slice()).unwrap().unwrap();
        assert_eq!(kind, 1);
        let mut direct = Vec::new();
        write_pixels(&mut direct, "eng", &frame).unwrap();
        let (pixels, language) = read_request(direct.as_slice()).unwrap();
        assert_eq!(pixels.bgra, frame.bgra);
        assert_eq!(language, "eng");
        assert!(read_request(&direct[..direct.len() - 1]).is_err());
    }
    #[test]
    fn protocol_rejects_lengths_before_allocating_and_language_injection() {
        let mut wire = MAGIC.to_vec();
        wire.push(1);
        wire.extend_from_slice(&u32::MAX.to_le_bytes());
        assert!(read_frame(wire.as_slice()).is_err());
        assert!(write_request(Vec::new(), "../eng", &fixture().bmp().unwrap()).is_err());
        assert!(language_checked("eng --foo").is_err());
    }
    #[test]
    fn bmp_rejects_dimensions_encoding_and_inconsistent_lengths() {
        let mut bmp = fixture().bmp().unwrap();
        bmp[18..22].copy_from_slice(&i32::MAX.to_le_bytes());
        assert!(decode_bmp(&bmp).is_err());
        let mut bmp = fixture().bmp().unwrap();
        bmp[30] = 1;
        assert!(decode_bmp(&bmp).is_err());
        let mut bmp = fixture().bmp().unwrap();
        bmp[22..26].copy_from_slice(&1i32.to_le_bytes());
        assert!(decode_bmp(&bmp).is_err());
    }
    #[test]
    fn output_rejects_impossible_boxes_and_excessive_text() {
        let line = OcrLine { text: "x".into(), x: u32::MAX, y: 0, width: 1, height: 1, block: 0, paragraph: 0, confidence: None };
        assert!(validate_document(&OcrDocument { text: "x".into(), lines: vec![line] }, 2, 1).is_err());
        assert!(validate_document(&OcrDocument { text: "x".repeat(MAX_TEXT + 1), lines: vec![] }, 2, 1).is_err());
    }
    #[test]
    fn embedded_manifest_paths_and_digest_lengths_are_valid() {
        let manifest: Manifest = serde_json::from_slice(PINNED_MANIFEST).unwrap();
        assert_eq!(manifest.schema_version, 1);
        assert!(manifest.files.iter().any(|f| f.path == "tessdata/chi_sim.traineddata"));
        assert!(manifest.files.iter().any(|f| f.path == "tesseract50.dll"));
        for file in manifest.files {
            assert!(std::path::Path::new(&file.path).components().all(|c| matches!(c, std::path::Component::Normal(_))));
            assert_eq!(file.sha256.len(), 64);
            assert!(file.sha256.bytes().all(|b| b.is_ascii_hexdigit()));
        }
    }
    #[cfg(windows)]
    #[test]
    fn watchdog_kills_blocked_pipe_on_timeout_and_cancel() {
        use std::os::windows::process::CommandExt;
        for cancel in [false, true] {
            let mut child = Command::new("powershell.exe").args(["-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 60"])
                .creation_flags(0x08000000).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
            let mut worker = PersistentWorker { stdin: child.stdin.take(), stdout: child.stdout.take().map(BufReader::new), child: Some(Arc::new(Mutex::new(child))) };
            let cancelled = AtomicBool::new(cancel);
            let start = Instant::now();
            let result = worker.bounded(&cancelled, start + Duration::from_millis(100), |worker| read_frame(worker.stdout.as_mut().unwrap()));
            assert!(result.is_err());
            assert!(start.elapsed() < Duration::from_secs(3));
            assert!(worker.child.is_none());
        }
    }
    #[cfg(windows)]
    #[test]
    fn small_text_preprocessing_is_single_pass_and_bounded() {
        let mut frame = Frame { width: 100, height: 80, bgra: vec![255; 100 * 80 * 4] };
        for y in 10..20 { for x in 10..80 { let i = (y * 100 + x) * 4; frame.bgra[i..i+3].fill(0); } }
        let (gray, scale) = prepare_gray(&frame);
        assert_eq!(scale, 2); assert_eq!(gray.len(), 100 * 80 * 4);
        assert_eq!(prepare_gray(&Frame { width: 1, height: 1, bgra: vec![255;4] }).1, 1);
    }
}
