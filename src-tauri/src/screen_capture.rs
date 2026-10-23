//! Physical-pixel screenshots. All images stay in memory and allocations are bounded.

pub const MAX_MONITOR_PIXELS: u64 = 64_000_000;
pub const MAX_CROP_PIXELS: u64 = 16_000_000;

#[derive(Clone, Debug)]
pub struct Frame {
    pub width: u32,
    pub height: u32,
    /// Top-down, four bytes per pixel, blue/green/red/opaque alpha.
    pub bgra: Vec<u8>,
}

#[derive(Clone, Debug)]
pub struct MonitorFrame {
    pub x: i32,
    pub y: i32,
    pub frame: Frame,
}

pub(crate) fn frame_len(width: u32, height: u32, max_pixels: u64) -> Result<usize, String> {
    let pixels = u64::from(width) * u64::from(height);
    if width == 0 || height == 0 || width > i32::MAX as u32 || height > i32::MAX as u32
        || pixels > max_pixels
    {
        return Err("截图尺寸为空或超过像素上限，请缩小选区".into());
    }
    usize::try_from(pixels.checked_mul(4).ok_or("截图尺寸溢出")?)
        .map_err(|_| "截图尺寸溢出".into())
}

impl Frame {
    pub(crate) fn validate(&self, max_pixels: u64) -> Result<(), String> {
        if self.bgra.len() != frame_len(self.width, self.height, max_pixels)? {
            return Err("截图像素数据长度无效".into());
        }
        Ok(())
    }

    /// 32-bit top-down BI_RGB BMP. Browsers display the BGR channels without alpha.
    pub fn bmp(&self) -> Result<Vec<u8>, String> {
        self.validate(MAX_MONITOR_PIXELS)?;
        let size = 54usize.checked_add(self.bgra.len()).ok_or("预览尺寸溢出")?;
        let mut out = Vec::with_capacity(size);
        out.extend_from_slice(b"BM");
        out.extend_from_slice(&(size as u32).to_le_bytes());
        out.extend_from_slice(&[0; 4]);
        out.extend_from_slice(&54u32.to_le_bytes());
        out.extend_from_slice(&40u32.to_le_bytes());
        out.extend_from_slice(&(self.width as i32).to_le_bytes());
        out.extend_from_slice(&(-(self.height as i32)).to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&32u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&(self.bgra.len() as u32).to_le_bytes());
        out.extend_from_slice(&[0; 16]);
        out.extend_from_slice(&self.bgra);
        Ok(out)
    }

    pub fn png(&self) -> Result<Vec<u8>, String> {
        self.validate(MAX_CROP_PIXELS)?;
        let rgb: Vec<u8> = self.bgra.chunks_exact(4).flat_map(|p| [p[2], p[1], p[0]]).collect();
        let mut bytes = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut bytes, self.width, self.height);
            encoder.set_color(png::ColorType::Rgb);
            encoder.set_depth(png::BitDepth::Eight);
            encoder.set_compression(png::Compression::Fast);
            let mut writer = encoder.write_header().map_err(|_| "截图 PNG 编码失败")?;
            writer.write_image_data(&rgb).map_err(|_| "截图 PNG 编码失败")?;
        }
        if bytes.len() > 7 * 1024 * 1024 { return Err("截图压缩后仍过大，请缩小选区".into()); }
        Ok(bytes)
    }
}

pub fn crop(frame: &Frame, x: u32, y: u32, width: u32, height: u32) -> Result<Frame, String> {
    frame.validate(MAX_MONITOR_PIXELS)?;
    let len = frame_len(width, height, MAX_CROP_PIXELS)?;
    if x.checked_add(width).filter(|v| *v <= frame.width).is_none()
        || y.checked_add(height).filter(|v| *v <= frame.height).is_none()
    {
        return Err("截图选区超出当前显示器，请重新框选".into());
    }
    let mut bgra = Vec::with_capacity(len);
    let stride = frame.width as usize * 4;
    let row_len = width as usize * 4;
    for row in y..y + height {
        let start = row as usize * stride + x as usize * 4;
        bgra.extend_from_slice(&frame.bgra[start..start + row_len]);
    }
    Ok(Frame { width, height, bgra })
}

#[cfg(windows)]
mod native {
    use super::*;
    use std::ffi::c_void;
    type Handle = *mut c_void;
    #[repr(C)]
    #[derive(Default)]
    struct Point { x: i32, y: i32 }
    #[repr(C)]
    #[derive(Default)]
    struct Rect { left: i32, top: i32, right: i32, bottom: i32 }
    #[repr(C)]
    struct MonitorInfo { size: u32, monitor: Rect, work: Rect, flags: u32 }
    #[repr(C)]
    struct BitmapInfoHeader {
        size: u32, width: i32, height: i32, planes: u16, bit_count: u16,
        compression: u32, size_image: u32, x_pixels: i32, y_pixels: i32,
        used: u32, important: u32,
    }
    #[link(name = "user32")]
    extern "system" {
        fn GetCursorPos(point: *mut Point) -> i32;
        fn MonitorFromPoint(point: Point, flags: u32) -> Handle;
        fn GetMonitorInfoW(monitor: Handle, info: *mut MonitorInfo) -> i32;
        fn GetDC(window: Handle) -> Handle;
        fn ReleaseDC(window: Handle, dc: Handle) -> i32;
        fn SetThreadDpiAwarenessContext(context: Handle) -> Handle;
    }
    #[link(name = "gdi32")]
    extern "system" {
        fn CreateCompatibleDC(dc: Handle) -> Handle;
        fn DeleteDC(dc: Handle) -> i32;
        fn CreateDIBSection(dc: Handle, info: *const BitmapInfoHeader, usage: u32,
            bits: *mut *mut c_void, section: Handle, offset: u32) -> Handle;
        fn SelectObject(dc: Handle, object: Handle) -> Handle;
        fn DeleteObject(object: Handle) -> i32;
        fn BitBlt(dest: Handle, x: i32, y: i32, width: i32, height: i32,
            source: Handle, source_x: i32, source_y: i32, operation: u32) -> i32;
        fn GdiFlush() -> i32;
    }
    struct DpiGuard(Handle);
    impl Drop for DpiGuard {
        fn drop(&mut self) { unsafe { SetThreadDpiAwarenessContext(self.0); } }
    }
    struct DesktopDc(Handle);
    impl Drop for DesktopDc {
        fn drop(&mut self) { unsafe { ReleaseDC(std::ptr::null_mut(), self.0); } }
    }
    struct MemoryDc(Handle);
    impl Drop for MemoryDc {
        fn drop(&mut self) { unsafe { DeleteDC(self.0); } }
    }
    struct Bitmap(Handle);
    impl Drop for Bitmap {
        fn drop(&mut self) { unsafe { DeleteObject(self.0); } }
    }
    struct Selected(Handle, Handle);
    impl Drop for Selected {
        fn drop(&mut self) { unsafe { SelectObject(self.0, self.1); } }
    }
    fn error(stage: &str) -> String {
        format!("截图失败（{}）：{}", stage, std::io::Error::last_os_error())
    }

    pub(super) fn capture() -> Result<MonitorFrame, String> {
        // This scope makes GDI and monitor coordinates physical even on mixed-DPI desktops.
        unsafe {
            let old = SetThreadDpiAwarenessContext((-4isize) as Handle);
            if old.is_null() { return Err(error("DPI")); }
            let _dpi = DpiGuard(old);
            let mut point = Point::default();
            if GetCursorPos(&mut point) == 0 { return Err(error("光标")); }
            let monitor = MonitorFromPoint(point, 0);
            if monitor.is_null() { return Err("光标不在可用显示器内".into()); }
            let mut info = MonitorInfo {
                size: std::mem::size_of::<MonitorInfo>() as u32,
                monitor: Rect::default(), work: Rect::default(), flags: 0,
            };
            if GetMonitorInfoW(monitor, &mut info) == 0 { return Err(error("显示器")); }
            let width = info.monitor.right.checked_sub(info.monitor.left)
                .and_then(|v| u32::try_from(v).ok()).ok_or("显示器宽度无效")?;
            let height = info.monitor.bottom.checked_sub(info.monitor.top)
                .and_then(|v| u32::try_from(v).ok()).ok_or("显示器高度无效")?;
            let len = frame_len(width, height, MAX_MONITOR_PIXELS)?;
            let desktop = DesktopDc(GetDC(std::ptr::null_mut()));
            if desktop.0.is_null() { return Err(error("桌面DC")); }
            let dc = MemoryDc(CreateCompatibleDC(desktop.0));
            if dc.0.is_null() { return Err(error("内存DC")); }
            let header = BitmapInfoHeader {
                size: 40, width: width as i32, height: -(height as i32), planes: 1,
                bit_count: 32, compression: 0, size_image: len as u32,
                x_pixels: 0, y_pixels: 0, used: 0, important: 0,
            };
            let mut bits = std::ptr::null_mut();
            let bitmap = Bitmap(CreateDIBSection(desktop.0, &header, 0, &mut bits,
                std::ptr::null_mut(), 0));
            if bitmap.0.is_null() || bits.is_null() { return Err(error("DIB")); }
            let previous = SelectObject(dc.0, bitmap.0);
            if previous.is_null() || previous as isize == -1 { return Err(error("位图选择")); }
            let _selected = Selected(dc.0, previous);
            if BitBlt(dc.0, 0, 0, width as i32, height as i32, desktop.0,
                info.monitor.left, info.monitor.top, 0x00CC0020 | 0x40000000) == 0
            {
                return Err(error("屏幕复制"));
            }
            if GdiFlush() == 0 { return Err(error("屏幕同步")); }
            let mut bgra = std::slice::from_raw_parts(bits as *const u8, len).to_vec();
            // A protected/locked surface can yield black without a GDI error. Never OCR it.
            if bgra.chunks_exact(4).all(|p| p[0] == 0 && p[1] == 0 && p[2] == 0) {
                return Err("显示器图像为空或受系统保护，请解锁后重新截图".into());
            }
            for pixel in bgra.chunks_exact_mut(4) { pixel[3] = 255; }
            Ok(MonitorFrame { x: info.monitor.left, y: info.monitor.top,
                frame: Frame { width, height, bgra } })
        }
    }
}

pub fn capture_cursor_monitor() -> Result<MonitorFrame, String> {
    #[cfg(windows)]
    { native::capture() }
    #[cfg(not(windows))]
    { Err("截图仅支持 Windows".into()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn crop_preserves_top_down_rows_and_channels() {
        let frame = Frame { width: 3, height: 2, bgra: (0u8..24).collect() };
        let selected = crop(&frame, 1, 0, 2, 2).unwrap();
        assert_eq!(selected.bgra, [4u8..12, 16..24].into_iter().flatten().collect::<Vec<_>>());
        assert_eq!((selected.width, selected.height), (2, 2));
    }
    #[test]
    fn crop_rejects_overflow_bounds_and_malformed_frames() {
        let frame = Frame { width: 2, height: 2, bgra: vec![0; 16] };
        assert!(crop(&frame, u32::MAX, 0, 1, 1).is_err());
        assert!(crop(&frame, 1, 1, 2, 1).is_err());
        assert!(crop(&frame, 0, 0, 0, 1).is_err());
        assert!(crop(&Frame { bgra: vec![], ..frame }, 0, 0, 1, 1).is_err());
    }
    #[test]
    fn pixel_limits_checked_before_allocation() {
        assert_eq!(frame_len(4000, 4000, MAX_CROP_PIXELS).unwrap(), 64_000_000);
        assert!(frame_len(4001, 4000, MAX_CROP_PIXELS).is_err());
        assert!(frame_len(8001, 8000, MAX_MONITOR_PIXELS).is_err());
        assert!(frame_len(u32::MAX, u32::MAX, MAX_MONITOR_PIXELS).is_err());
    }
    #[test]
    fn bmp_has_correct_size_offset_and_negative_height() {
        let frame = Frame { width: 1, height: 2, bgra: vec![7; 8] };
        let bmp = frame.bmp().unwrap();
        assert_eq!(&bmp[..2], b"BM");
        assert_eq!(u32::from_le_bytes(bmp[2..6].try_into().unwrap()), 62);
        assert_eq!(u32::from_le_bytes(bmp[10..14].try_into().unwrap()), 54);
        assert_eq!(i32::from_le_bytes(bmp[22..26].try_into().unwrap()), -2);
        assert_eq!(&bmp[54..], frame.bgra);
    }
}
