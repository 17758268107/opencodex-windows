//! Windows implementation of [`OsAdapter`].
//!
//! | method              | back-end                                | status |
//! | ------------------- | --------------------------------------- | ------ |
//! | `screenshot`        | DXGI Desktop Duplication → GDI BitBlt fallback | real   |
//! | `enumerate_windows` | `EnumWindows` + `GetWindowTextW` + ...  | real   |
//! | `focus_window`      | `SetForegroundWindow` + thread attach   | real   |
//! | `mouse_click`       | `SendInput` MOUSEINPUT                  | real   |
//! | `keyboard_type`     | `SendInput` KEYBDINPUT + KEYEVENTF_UNICODE | real |
//! | `keyboard_press`    | `SendInput` KEYBDINPUT (virtual-key)    | real   |
//! | `keyboard_combo`    | `SendInput` KEYBDINPUT (multi-key)      | real   |
//! | `mouse_drag`        | `SendInput` + `SetCursorPos` interpolated | real |
//! | `mouse_scroll`      | `SendInput` MOUSEINPUT + WHEEL_DELTA    | real   |
//! | `run_command`       | `tokio::process::Command`               | real   |
//!
//! Every method respects `WindowsAdapter::dry_run` so the demo /
//! integration tests can exercise the dispatcher without ever sending
//! a real input event.

use std::sync::atomic::{AtomicBool, Ordering};

use async_trait::async_trait;
use image::{DynamicImage, RgbaImage};

use super::{
    default_run_command, CommandOutput, KeyCode, MouseButton, OsAdapter, OsError,
    OsResult, Rect, WindowInfo,
};

#[cfg(windows)]
use windows::Win32::Foundation::{BOOL, HWND, LPARAM, RECT};
#[cfg(windows)]
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
    GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
    SRCCOPY,
};
#[cfg(windows)]
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, SetFocus, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
    KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSE_EVENT_FLAGS, MOUSEINPUT, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_HWHEEL,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL,
    VIRTUAL_KEY,
};
#[cfg(windows)]
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetForegroundWindow, GetSystemMetrics, GetWindowRect, GetWindowTextW,
    GetWindowThreadProcessId, IsWindowVisible, SetCursorPos, SetForegroundWindow, ShowWindow,
    SM_CXSCREEN, SM_CYSCREEN, SW_RESTORE,
};
#[cfg(windows)]
use windows::Win32::System::Threading::{
    AttachThreadInput, OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
};
#[cfg(all(windows, feature = "dxgi"))]
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE, D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP, D3D_FEATURE_LEVEL, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1};
#[cfg(all(windows, feature = "dxgi"))]
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, D3D11_CREATE_DEVICE_FLAG, D3D11_CPU_ACCESS_READ, D3D11_MAP_READ,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING, ID3D11Device,
    ID3D11DeviceContext, ID3D11Texture2D,
};
#[cfg(all(windows, feature = "dxgi"))]
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
    DXGI_OUTDUPL_POINTER_SHAPE_INFO, IDXGIFactory1, IDXGIOutput1, IDXGIOutputDuplication,
    IDXGIResource,
};
#[cfg(all(windows, feature = "dxgi"))]
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT, DXGI_FORMAT_B8G8R8A8_UNORM};
#[cfg(windows)]
use windows::core::PWSTR;

/// The Windows adapter.
///
/// `dry_run` is an atomic so the bridge binary can flip it on/off
/// from the JSON-RPC dispatcher (e.g. in response to a `dry_run: true`
/// param the caller sent for testing) without breaking `Sync` /
/// `Send` — required by the `OsAdapter: Send + Sync` bound.
#[derive(Debug)]
pub struct WindowsAdapter {
    dry_run: AtomicBool,
}

impl Default for WindowsAdapter {
    fn default() -> Self {
        Self { dry_run: AtomicBool::new(false) }
    }
}

impl WindowsAdapter {
    pub fn new() -> OsResult<Self> {
        if !cfg!(windows) {
            return Err(OsError::UnsupportedPlatform {
                target: std::env::consts::OS.to_string(),
            });
        }
        Ok(Self::default())
    }

    /// Set / clear dry-run mode.
    ///
    /// While enabled, the input methods (`focus_window`, `mouse_click`,
    /// `keyboard_type`, `keyboard_press`) **do not** call `SendInput`
    /// or any other side-effecting API; they log the would-be action
    /// to stderr and return `Ok(())`. `screenshot`, `enumerate_windows`
    /// and `run_command` are unaffected (they don't move state that
    /// a real user could notice).
    pub fn set_dry_run(&self, on: bool) {
        self.dry_run.store(on, Ordering::SeqCst);
    }
    pub fn is_dry_run(&self) -> bool {
        self.dry_run.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl OsAdapter for WindowsAdapter {
    async fn screenshot(&self, region: Option<Rect>) -> OsResult<DynamicImage> {
        capture_screen(region).await
    }

    async fn enumerate_windows(&self) -> OsResult<Vec<WindowInfo>> {
        list_windows().await
    }

    async fn focus_window(&self, hwnd: &str) -> OsResult<()> {
        do_focus_window(hwnd, self.dry_run.load(Ordering::SeqCst)).await
    }

    async fn mouse_click(&self, x: i32, y: i32, button: MouseButton) -> OsResult<()> {
        do_mouse_click(x, y, button, self.dry_run.load(Ordering::SeqCst)).await
    }

    async fn keyboard_type(&self, text: &str) -> OsResult<()> {
        do_keyboard_type(text, self.dry_run.load(Ordering::SeqCst)).await
    }

    async fn keyboard_press(&self, key: KeyCode) -> OsResult<()> {
        do_keyboard_press(key, self.dry_run.load(Ordering::SeqCst)).await
    }

    async fn keyboard_combo(&self, keys: &[KeyCode]) -> OsResult<()> {
        do_keyboard_combo(keys, self.dry_run.load(Ordering::SeqCst)).await
    }

    async fn mouse_drag(
        &self,
        from_x: i32,
        from_y: i32,
        to_x: i32,
        to_y: i32,
    ) -> OsResult<()> {
        do_mouse_drag(from_x, from_y, to_x, to_y, self.dry_run.load(Ordering::SeqCst)).await
    }

    async fn mouse_scroll(&self, x: i32, y: i32, dx: i32, dy: i32) -> OsResult<()> {
        do_mouse_scroll(x, y, dx, dy, self.dry_run.load(Ordering::SeqCst)).await
    }

    async fn run_command(&self, cmd: &str, args: &[&str]) -> OsResult<CommandOutput> {
        default_run_command(cmd, args).await
    }
}

// ──────────────────────────────────────────────────────────────────
//  screenshot — DXGI Desktop Duplication (fast) + GDI BitBlt fallback
// ──────────────────────────────────────────────────────────────────

async fn capture_screen(region: Option<Rect>) -> OsResult<DynamicImage> {
    tokio::task::spawn_blocking(move || {
        // Try DXGI first (if feature enabled); fall back to BitBlt on any error.
        #[cfg(feature = "dxgi")]
        {
            match capture_screen_dxgi(region) {
                Ok(img) => return Ok(img),
                Err(e) => {
                    log::warn!("[opencodex-core] DXGI screenshot failed ({e}), falling back to BitBlt");
                }
            }
        }
        capture_screen_bitblt(region)
    })
    .await
    .map_err(|e| OsError::Other(format!("screenshot join: {e}")))?
}

fn capture_screen_bitblt(region: Option<Rect>) -> OsResult<DynamicImage> {
    use std::mem::size_of;

    unsafe {
        let (cap_x, cap_y, cap_w, cap_h) = match region {
            Some(r) => (r.x, r.y, r.width, r.height),
            None => {
                let w = GetSystemMetrics(SM_CXSCREEN);
                let h = GetSystemMetrics(SM_CYSCREEN);
                (0, 0, w, h)
            }
        };
        if cap_w <= 0 || cap_h <= 0 {
            return Err(OsError::InvalidArgument {
                field: "region",
                reason: format!("empty region {cap_w}x{cap_h}"),
            });
        }

        let hdc_screen = GetDC(None);
        if hdc_screen.is_invalid() {
            return Err(OsError::Native {
                api: "GetDC",
                code: None,
                message: "GetDC returned null".into(),
            });
        }

        let hdc_mem = CreateCompatibleDC(hdc_screen);
        if hdc_mem.is_invalid() {
            ReleaseDC(None, hdc_screen);
            return Err(OsError::Native {
                api: "CreateCompatibleDC",
                code: None,
                message: "CreateCompatibleDC returned null".into(),
            });
        }
        let hbm = CreateCompatibleBitmap(hdc_screen, cap_w, cap_h);
        if hbm.is_invalid() {
            DeleteDC(hdc_mem);
            ReleaseDC(None, hdc_screen);
            return Err(OsError::Native {
                api: "CreateCompatibleBitmap",
                code: None,
                message: "CreateCompatibleBitmap returned null".into(),
            });
        }
        let prev = SelectObject(hdc_mem, hbm);

        let ok = BitBlt(
            hdc_mem,
            0,
            0,
            cap_w,
            cap_h,
            hdc_screen,
            cap_x,
            cap_y,
            SRCCOPY,
        );
        if ok.is_err() {
            SelectObject(hdc_mem, prev);
            DeleteObject(hbm);
            DeleteDC(hdc_mem);
            ReleaseDC(None, hdc_screen);
            return Err(OsError::Native {
                api: "BitBlt",
                code: None,
                message: format!("BitBlt failed: {ok:?}"),
            });
        }

        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: cap_w,
                biHeight: -cap_h, // negative = top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [Default::default(); 1],
        };
        let mut buf = vec![0u8; (cap_w as usize) * (cap_h as usize) * 4];
        let lines = GetDIBits(
            hdc_mem,
            hbm,
            0,
            cap_h as u32,
            Some(buf.as_mut_ptr() as *mut _),
            &mut bmi,
            DIB_RGB_COLORS,
        );

        SelectObject(hdc_mem, prev);
        DeleteObject(hbm);
        DeleteDC(hdc_mem);
        ReleaseDC(None, hdc_screen);

        if lines == 0 {
            return Err(OsError::Native {
                api: "GetDIBits",
                code: None,
                message: "GetDIBits returned 0 scan lines".into(),
            });
        }

        for px in buf.chunks_exact_mut(4) {
            px.swap(0, 2); // BGRA -> RGBA
        }

        let img = RgbaImage::from_raw(cap_w as u32, cap_h as u32, buf).ok_or_else(|| {
            OsError::Image {
                codec: "rgba",
                message: "from_raw size mismatch".into(),
            }
        })?;
        Ok(DynamicImage::ImageRgba8(img))
    }
}

// ──────────────────────────────────────────────────────────────────
//  DXGI Desktop Duplication screenshot (feature = "dxgi")
// ──────────────────────────────────────────────────────────────────

#[cfg(feature = "dxgi")]
fn capture_screen_dxgi(region: Option<Rect>) -> OsResult<DynamicImage> {
    unsafe {
        // 1. Create D3D11 device
        let mut device: Option<ID3D11Device> = None;
        let mut context: Option<ID3D11DeviceContext> = None;
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            None,
            D3D11_CREATE_DEVICE_FLAG(0),
            Some(&[D3D_FEATURE_LEVEL(0x0b10), D3D_FEATURE_LEVEL(0x0b00)]), // 11.1, 11.0
            7, // D3D11_SDK_VERSION
            Some(&mut device),
            None,
            Some(&mut context),
        )
        .map_err(|e| OsError::Native {
            api: "D3D11CreateDevice",
            code: Some(e.code().0 as i32),
            message: format!("D3D11CreateDevice(HARDWARE) failed: {e}"),
        })?;

        // Fall back to WARP if no GPU
        let device = device.or_else(|| {
            let mut dev = None;
            let mut ctx = None;
            let _ = D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_WARP,
                None,
                D3D11_CREATE_DEVICE_FLAG(0),
                Some(&[D3D_FEATURE_LEVEL(0x0b10), D3D_FEATURE_LEVEL(0x0b00)]),
                7,
                Some(&mut dev),
                None,
                Some(&mut ctx),
            );
            dev
        })
        .ok_or_else(|| OsError::Native {
            api: "D3D11CreateDevice",
            code: None,
            message: "D3D11CreateDevice failed (both HARDWARE and WARP)".into(),
        })?;

        // 2. Get DXGI device → adapter → output → output1
        let dxgi_device: windows::Win32::Graphics::Dxgi::IDXGIDevice = {
            use windows::core::Interface;
            device.cast().map_err(|e| OsError::Native {
                api: "IDXGIDevice::cast",
                code: Some(e.code().0 as i32),
                message: format!("QueryInterface(IDXGIDevice) failed: {e}"),
            })?
        };
        let adapter = dxgi_device.GetAdapter().map_err(|e| OsError::Native {
            api: "GetAdapter",
            code: Some(e.code().0 as i32),
            message: format!("GetAdapter failed: {e}"),
        })?;
        let output = adapter.EnumOutputs(0).map_err(|e| OsError::Native {
            api: "EnumOutputs(0)",
            code: Some(e.code().0 as i32),
            message: format!("EnumOutputs(0) failed: {e}"),
        })?;
        let output1: IDXGIOutput1 = {
            use windows::core::Interface;
            output.cast().map_err(|e| OsError::Native {
                api: "IDXGIOutput1::cast",
                code: Some(e.code().0 as i32),
                message: format!("QueryInterface(IDXGIOutput1) failed: {e}"),
            })?
        };

        // 3. Duplicate output
        let duplication = output1.DuplicateOutput(&device).map_err(|e| OsError::Native {
            api: "DuplicateOutput",
            code: Some(e.code().0 as i32),
            message: format!("DuplicateOutput failed: {e}"),
        })?;

        // 4. Acquire next frame (wait up to 500ms)
        let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource: Option<IDXGIResource> = None;
        duplication
            .AcquireNextFrame(500, &mut frame_info, &mut resource)
            .map_err(|e| OsError::Native {
                api: "AcquireNextFrame",
                code: Some(e.code().0 as i32),
                message: format!("AcquireNextFrame failed: {e}"),
            })?;

        // 5. Get ID3D11Texture2D from the resource
        let resource = resource.ok_or_else(|| OsError::Native {
            api: "AcquireNextFrame",
            code: None,
            message: "AcquireNextFrame returned null resource".into(),
        })?;
        let texture: ID3D11Texture2D = {
            use windows::core::Interface;
            resource.cast().map_err(|e| OsError::Native {
                api: "IDXGIResource::cast(ID3D11Texture2D)",
                code: Some(e.code().0 as i32),
                message: format!("QueryInterface(ID3D11Texture2D) failed: {e}"),
            })?
        };

        // 6. Get texture dimensions
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        texture.GetDesc(&mut desc);

        let (cap_x, cap_y, cap_w, cap_h) = match region {
            Some(r) => (r.x, r.y, r.width, r.height),
            None => (0, 0, desc.Width as i32, desc.Height as i32),
        };
        if cap_w <= 0 || cap_h <= 0 {
            let _ = duplication.ReleaseFrame();
            return Err(OsError::InvalidArgument {
                field: "region",
                reason: format!("empty region {cap_w}x{cap_h}"),
            });
        }

        // 7. Create staging texture (CPU-readable copy)
        let staging_desc = D3D11_TEXTURE2D_DESC {
            Width: cap_w as u32,
            Height: cap_h as u32,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT(DXGI_FORMAT_B8G8R8A8_UNORM.0),
            SampleDesc: windows::Win32::Graphics::Dxgi::Common::DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_STAGING,
            BindFlags: 0,
            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
            MiscFlags: 0,
        };
        let mut staging: Option<ID3D11Texture2D> = None;
        device
            .CreateTexture2D(&staging_desc, None, Some(&mut staging))
            .map_err(|e| {
                let _ = duplication.ReleaseFrame();
                OsError::Native {
                    api: "CreateTexture2D(staging)",
                    code: Some(e.code().0 as i32),
                    message: format!("CreateTexture2D(staging) failed: {e}"),
                }
            })?;
        let staging = staging.ok_or_else(|| {
            let _ = duplication.ReleaseFrame();
            OsError::Native {
                api: "CreateTexture2D(staging)",
                code: None,
                message: "CreateTexture2D returned null".into(),
            }
        })?;

        // 8. Copy the region from the desktop texture to the staging texture
        let ctx = context.ok_or_else(|| {
            let _ = duplication.ReleaseFrame();
            OsError::Native {
                api: "D3D11CreateDevice",
                code: None,
                message: "D3D11CreateDevice returned null context".into(),
            }
        })?;
        let box_region = windows::Win32::Graphics::Direct3D11::D3D11_BOX {
            left: cap_x as u32,
            top: cap_y as u32,
            front: 0,
            right: (cap_x + cap_w) as u32,
            bottom: (cap_y + cap_h) as u32,
            back: 1,
        };
        ctx.CopySubresourceRegion(
            &staging,
            0,
            0,
            0,
            0,
            &texture,
            0,
            Some(&box_region),
        );

        // 9. Map the staging texture
        let mut mapped = windows::Win32::Graphics::Direct3D11::D3D11_MAPPED_SUBRESOURCE::default();
        ctx.Map(
            &staging,
            0,
            D3D11_MAP_READ,
            0,
            Some(&mut mapped),
        )
        .map_err(|e| {
            let _ = duplication.ReleaseFrame();
            OsError::Native {
                api: "Map",
                code: Some(e.code().0 as i32),
                message: format!("Map failed: {e}"),
            }
        })?;

        // 10. Copy pixel data, convert BGRA → RGBA
        let mut buf = vec![0u8; (cap_w as usize) * (cap_h as usize) * 4];
        let src_pitch = mapped.RowPitch as usize;
        let dst_pitch = (cap_w as usize) * 4;
        for y in 0..cap_h as usize {
            let src_row =
                std::slice::from_raw_parts((mapped.pData as *const u8).add(y * src_pitch), dst_pitch);
            let dst_row = &mut buf[y * dst_pitch..(y + 1) * dst_pitch];
            for px in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                let (s, d) = px;
                d[0] = s[2]; // R ← B
                d[1] = s[1]; // G ← G
                d[2] = s[0]; // B ← R
                d[3] = s[3]; // A ← A
            }
        }

        ctx.Unmap(&staging, 0);
        let _ = duplication.ReleaseFrame();

        let img = RgbaImage::from_raw(cap_w as u32, cap_h as u32, buf).ok_or_else(|| {
            OsError::Image {
                codec: "rgba",
                message: "from_raw size mismatch".into(),
            }
        })?;
        Ok(DynamicImage::ImageRgba8(img))
    }
}

// ──────────────────────────────────────────────────────────────────
//  enumerate_windows
// ──────────────────────────────────────────────────────────────────

async fn list_windows() -> OsResult<Vec<WindowInfo>> {
    tokio::task::spawn_blocking(list_windows_blocking)
        .await
        .map_err(|e| OsError::Other(format!("enumerate_windows join: {e}")))?
}

fn list_windows_blocking() -> OsResult<Vec<WindowInfo>> {
    use std::sync::Mutex;

    let collected: Mutex<Vec<WindowInfo>> = Mutex::new(Vec::new());

    unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let collected = &*(lparam.0 as *const Mutex<Vec<WindowInfo>>);
        unsafe {
            if !IsWindowVisible(hwnd).as_bool() {
                return BOOL(1);
            }
            let mut title_buf = [0u16; 256];
            let len = GetWindowTextW(hwnd, &mut title_buf);
            if len == 0 {
                return BOOL(1);
            }
            let title = String::from_utf16_lossy(&title_buf[..len as usize]);
            if title.is_empty() {
                return BOOL(1);
            }
            let mut rect = RECT::default();
            if GetWindowRect(hwnd, &mut rect).is_err() {
                return BOOL(1);
            }
            let width = rect.right - rect.left;
            let height = rect.bottom - rect.top;
            if width <= 0 || height <= 0 {
                return BOOL(1);
            }
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            let app = query_process_name(pid).unwrap_or_default();
            let info = WindowInfo {
                id: format!("{}", hwnd.0 as isize),
                title,
                app,
                x: rect.left,
                y: rect.top,
                width,
                height,
            };
            if let Ok(mut g) = collected.lock() {
                g.push(info);
            }
        }
        BOOL(1)
    }

    unsafe {
        let lparam = LPARAM(&collected as *const _ as isize);
        let _ = EnumWindows(Some(callback), lparam);
    }

    Ok(collected.into_inner().unwrap_or_default())
}

#[cfg(windows)]
fn query_process_name(pid: u32) -> Option<String> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let pwstr = PWSTR(buf.as_mut_ptr());
        let ok = QueryFullProcessImageNameW(handle, windows::Win32::System::Threading::PROCESS_NAME_FORMAT(0), pwstr, &mut len);
        let _ = windows::Win32::Foundation::CloseHandle(handle);
        if ok.is_err() || len == 0 {
            return None;
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        std::path::Path::new(&full)
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s.to_string())
    }
}

#[cfg(not(windows))]
fn query_process_name(_pid: u32) -> Option<String> {
    None
}

// ──────────────────────────────────────────────────────────────────
//  focus_window
// ──────────────────────────────────────────────────────────────────

async fn do_focus_window(hwnd: &str, dry_run: bool) -> OsResult<()> {
    let parsed: isize = hwnd.trim().parse().map_err(|e| OsError::InvalidArgument {
        field: "hwnd",
        reason: format!("not a decimal integer: {e}"),
    })?;
    let raw: usize = parsed as usize;
    tokio::task::spawn_blocking(move || {
        focus_window_blocking(HWND(raw as *mut core::ffi::c_void), dry_run)
    })
    .await
    .map_err(|e| OsError::Other(format!("focus_window join: {e}")))?
}

fn focus_window_blocking(hwnd: HWND, dry_run: bool) -> OsResult<()> {
    if hwnd.0.is_null() {
        return Err(OsError::WindowNotFound("0".into()));
    }
    if dry_run {
        eprintln!("[opencodex-core] DRY RUN: focus_window(hwnd={:?})", hwnd);
        return Ok(());
    }
    unsafe {
        // The foreground-window lockout policy of Windows requires
        // us to attach our thread input to the target's thread
        // before SetForegroundWindow. The standard dance:
        let cur_thread = GetWindowThreadProcessId(GetForegroundWindow(), None);
        let target_thread = GetWindowThreadProcessId(hwnd, None);
        let need_attach = cur_thread != 0
            && target_thread != 0
            && cur_thread != target_thread;
        if need_attach {
            let _ = AttachThreadInput(cur_thread, target_thread, true);
        }
        // Restore if minimized, then bring to foreground, then focus.
        let _ = ShowWindow(hwnd, SW_RESTORE);
        let _ = SetForegroundWindow(hwnd);
        let _ = SetFocus(hwnd);
        if need_attach {
            let _ = AttachThreadInput(cur_thread, target_thread, false);
        }
    }
    Ok(())
}

// ──────────────────────────────────────────────────────────────────
//  mouse_click
// ──────────────────────────────────────────────────────────────────

async fn do_mouse_click(x: i32, y: i32, button: MouseButton, dry_run: bool) -> OsResult<()> {
    tokio::task::spawn_blocking(move || mouse_click_blocking(x, y, button, dry_run))
        .await
        .map_err(|e| OsError::Other(format!("mouse_click join: {e}")))?
}

fn mouse_click_blocking(x: i32, y: i32, button: MouseButton, dry_run: bool) -> OsResult<()> {
    if dry_run {
        eprintln!(
            "[opencodex-core] DRY RUN: mouse_click({x},{y}, button={button})"
        );
        return Ok(());
    }
    unsafe {
        // Step 1: move cursor to (x, y). We use SetCursorPos for the
        // move (it is the supported public way) and then SendInput
        // for the button events. This mirrors the C# helper in
        // src/cu/actions.ts.
        if let Err(e) = SetCursorPos(x, y) {
            return Err(OsError::Native {
                api: "SetCursorPos",
                code: None,
                message: format!("SetCursorPos({x},{y}) failed: {e}"),
            });
        }

        // Step 2: build the down + up events.
        let (down_flag, up_flag) = match button {
            MouseButton::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
            MouseButton::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
            MouseButton::Middle => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        };
        let inputs = [
            make_mouse_input(down_flag),
            make_mouse_input(up_flag),
        ];
        let sent = SendInput(
            &inputs,
            std::mem::size_of::<INPUT>() as i32,
        );
        if sent != inputs.len() as u32 {
            return Err(OsError::Native {
                api: "SendInput",
                code: None,
                message: format!("only {sent}/{} events accepted", inputs.len()),
            });
        }
    }
    Ok(())
}

/// Build a single mouse INPUT with the given event flag.
unsafe fn make_mouse_input(flag: MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: flag,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

// Silence the unused-import warning for MOUSEEVENTF_ABSOLUTE /
// MOUSEEVENTF_VIRTUALDESK / MOUSEEVENTF_MOVE; we keep them imported
// because the helper accepts the full type and future versions of
// the click function will use them (e.g. `mouse_move` absolute).
#[allow(dead_code)]
const _UNUSED_MOUSE_FLAGS: (MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS) = (
    MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_MOVE,
);

// ──────────────────────────────────────────────────────────────────
//  keyboard_type
// ──────────────────────────────────────────────────────────────────

async fn do_keyboard_type(text: &str, dry_run: bool) -> OsResult<()> {
    let chars: Vec<u16> = text.encode_utf16().collect();
    tokio::task::spawn_blocking(move || keyboard_type_blocking(&chars, dry_run))
        .await
        .map_err(|e| OsError::Other(format!("keyboard_type join: {e}")))?
}

fn keyboard_type_blocking(units: &[u16], dry_run: bool) -> OsResult<()> {
    if dry_run {
        eprintln!(
            "[opencodex-core] DRY RUN: keyboard_type({} UTF-16 units: {:?})",
            units.len(),
            units
        );
        return Ok(());
    }
    if units.is_empty() {
        return Ok(());
    }
    unsafe {
        // Send (down + up) for each UTF-16 code unit. Pairing is
        // sent in one big SendInput batch for atomicity.
        let mut inputs: Vec<INPUT> = Vec::with_capacity(units.len() * 2);
        for &u in units {
            inputs.push(make_unicode_input(u, false));
            inputs.push(make_unicode_input(u, true));
        }
        let sent = SendInput(
            &inputs,
            std::mem::size_of::<INPUT>() as i32,
        );
        if sent != inputs.len() as u32 {
            return Err(OsError::Native {
                api: "SendInput",
                code: None,
                message: format!("only {sent}/{} events accepted", inputs.len()),
            });
        }
    }
    Ok(())
}

unsafe fn make_unicode_input(unit: u16, up: bool) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(0),
                wScan: unit,
                dwFlags: if up {
                    KEYEVENTF_UNICODE | KEYEVENTF_KEYUP
                } else {
                    KEYEVENTF_UNICODE
                },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

// ──────────────────────────────────────────────────────────────────
//  keyboard_press
// ──────────────────────────────────────────────────────────────────

async fn do_keyboard_press(key: KeyCode, dry_run: bool) -> OsResult<()> {
    tokio::task::spawn_blocking(move || keyboard_press_blocking(key, dry_run))
        .await
        .map_err(|e| OsError::Other(format!("keyboard_press join: {e}")))?
}

fn keyboard_press_blocking(key: KeyCode, dry_run: bool) -> OsResult<()> {
    if dry_run {
        eprintln!("[opencodex-core] DRY RUN: keyboard_press({key})");
        return Ok(());
    }
    let vk = vk_for_key(key).ok_or_else(|| OsError::InvalidArgument {
        field: "key",
        reason: format!("cannot map {key} to a virtual key"),
    })?;
    unsafe {
        let inputs = [
            make_vk_input(vk, false),
            make_vk_input(vk, true),
        ];
        let sent = SendInput(
            &inputs,
            std::mem::size_of::<INPUT>() as i32,
        );
        if sent != inputs.len() as u32 {
            return Err(OsError::Native {
                api: "SendInput",
                code: None,
                message: format!("only {sent}/{} events accepted", inputs.len()),
            });
        }
    }
    Ok(())
}

unsafe fn make_vk_input(vk: VIRTUAL_KEY, up: bool) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if up { KEYEVENTF_KEYUP } else { Default::default() },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

/// Map our cross-platform [`KeyCode`] enum to a Win32 virtual-key code.
/// Returns `None` for `KeyCode::Char(_)` — that path must go through
/// `keyboard_type` (Unicode) instead.
fn vk_for_key(key: KeyCode) -> Option<VIRTUAL_KEY> {
    use windows::Win32::UI::Input::KeyboardAndMouse::*;
    let v = match key {
        KeyCode::Char(_) => return None, // handled by keyboard_type

        KeyCode::Enter   => VK_RETURN.0,
        KeyCode::Escape  => VK_ESCAPE.0,
        KeyCode::Backspace => VK_BACK.0,
        KeyCode::Tab     => VK_TAB.0,
        KeyCode::Space   => VK_SPACE.0,
        KeyCode::Delete  => VK_DELETE.0,

        KeyCode::Home    => VK_HOME.0,
        KeyCode::End     => VK_END.0,
        KeyCode::PageUp  => VK_PRIOR.0,
        KeyCode::PageDown => VK_NEXT.0,
        KeyCode::Up      => VK_UP.0,
        KeyCode::Down    => VK_DOWN.0,
        KeyCode::Left    => VK_LEFT.0,
        KeyCode::Right   => VK_RIGHT.0,

        KeyCode::Shift   => VK_SHIFT.0,
        KeyCode::Ctrl    => VK_CONTROL.0,
        KeyCode::Alt     => VK_MENU.0,
        KeyCode::Meta    => VK_LWIN.0,

        KeyCode::F1  => VK_F1.0,
        KeyCode::F2  => VK_F2.0,
        KeyCode::F3  => VK_F3.0,
        KeyCode::F4  => VK_F4.0,
        KeyCode::F5  => VK_F5.0,
        KeyCode::F6  => VK_F6.0,
        KeyCode::F7  => VK_F7.0,
        KeyCode::F8  => VK_F8.0,
        KeyCode::F9  => VK_F9.0,
        KeyCode::F10 => VK_F10.0,
        KeyCode::F11 => VK_F11.0,
        KeyCode::F12 => VK_F12.0,
    };
    Some(VIRTUAL_KEY(v))
}

/// Like [`vk_for_key`] but also handles ASCII `Char(_)` keys by mapping
/// letters / digits / common symbols to their Win32 virtual-key codes.
/// Used by `keyboard_combo`, which needs the VK path because pressing
/// the letter in a chord must hold the physical key (not emit a
/// Unicode sequence).
fn vk_for_combo(key: KeyCode) -> Option<VIRTUAL_KEY> {
    if let Some(v) = vk_for_key(key) {
        return Some(v);
    }
    if let KeyCode::Char(c) = key {
        // ASCII A-Z / a-z → 0x41-0x5A (uppercase).
        let upper = c.to_ascii_uppercase();
        if (c.is_ascii_alphabetic() || c.is_ascii_digit()) && (upper as u32) < 0x7F {
            return Some(VIRTUAL_KEY(upper as u16));
        }
        return match c {
            ' ' => Some(VIRTUAL_KEY(0x20)),   // VK_SPACE
            '\t' => Some(VIRTUAL_KEY(0x09)),  // VK_TAB
            '\n' => Some(VIRTUAL_KEY(0x0D)),  // VK_RETURN
            '\r' => Some(VIRTUAL_KEY(0x0D)),
            '-' | '_' => Some(VIRTUAL_KEY(0xBD)),
            '=' | '+' => Some(VIRTUAL_KEY(0xBB)),
            ',' | '<' => Some(VIRTUAL_KEY(0xBC)),
            '.' | '>' => Some(VIRTUAL_KEY(0xBE)),
            '/' | '?' => Some(VIRTUAL_KEY(0xBF)),
            ';' | ':' => Some(VIRTUAL_KEY(0xBA)),
            '\'' | '"' => Some(VIRTUAL_KEY(0xDE)),
            '`' | '~' => Some(VIRTUAL_KEY(0xC0)),
            '[' | '{' => Some(VIRTUAL_KEY(0xDB)),
            ']' | '}' => Some(VIRTUAL_KEY(0xDD)),
            '\\' | '|' => Some(VIRTUAL_KEY(0xDC)),
            _ => None,
        };
    }
    None
}

// ──────────────────────────────────────────────────────────────────
//  keyboard_combo
// ──────────────────────────────────────────────────────────────────

async fn do_keyboard_combo(keys: &[KeyCode], dry_run: bool) -> OsResult<()> {
    if keys.is_empty() {
        return Err(OsError::InvalidArgument {
            field: "keys",
            reason: "must contain at least one key".into(),
        });
    }
    let vks: Vec<VIRTUAL_KEY> = keys
        .iter()
        .map(|k| vk_for_combo(*k).ok_or_else(|| OsError::InvalidArgument {
            field: "key",
            reason: format!("cannot map {k} to a virtual key (use keyboard_type for non-ASCII)"),
        }))
        .collect::<OsResult<Vec<_>>>()?;
    tokio::task::spawn_blocking(move || keyboard_combo_blocking(&vks, dry_run))
        .await
        .map_err(|e| OsError::Other(format!("keyboard_combo join: {e}")))?
}

fn keyboard_combo_blocking(vks: &[VIRTUAL_KEY], dry_run: bool) -> OsResult<()> {
    if dry_run {
        eprintln!("[opencodex-core] DRY RUN: keyboard_combo({} keys)", vks.len());
        return Ok(());
    }
    // Treat the last key as the "main" tap; everything before it
    // is a modifier to hold. The macOS PowerShell helper does the
    // same: all modifiers go down, the main key taps, then we
    // release modifiers in reverse.
    let (mods, main) = vks.split_at(vks.len() - 1);
    unsafe {
        // 1. Press all modifiers
        for &m in mods {
            send_one_vk(m, false);
        }
        // 2. Tap the main key
        for &k in main {
            send_one_vk(k, false);
            send_one_vk(k, true);
        }
        // 3. Release modifiers in reverse order
        for &m in mods.iter().rev() {
            send_one_vk(m, true);
        }
    }
    Ok(())
}

/// Fire one virtual-key event. Caller must ensure the input array
/// is flushed (we use the per-event SendInput call so a crash on
/// any single key doesn't leave the OS in a half-pressed state —
/// subsequent calls are independent).
unsafe fn send_one_vk(vk: VIRTUAL_KEY, up: bool) {
    let inputs = [make_vk_input(vk, up)];
    let _ = SendInput(
        &inputs,
        std::mem::size_of::<INPUT>() as i32,
    );
}

// ──────────────────────────────────────────────────────────────────
//  mouse_drag
// ──────────────────────────────────────────────────────────────────

async fn do_mouse_drag(from_x: i32, from_y: i32, to_x: i32, to_y: i32, dry_run: bool) -> OsResult<()> {
    tokio::task::spawn_blocking(move || mouse_drag_blocking(from_x, from_y, to_x, to_y, dry_run))
        .await
        .map_err(|e| OsError::Other(format!("mouse_drag join: {e}")))?
}

fn mouse_drag_blocking(from_x: i32, from_y: i32, to_x: i32, to_y: i32, dry_run: bool) -> OsResult<()> {
    if dry_run {
        eprintln!(
            "[opencodex-core] DRY RUN: mouse_drag({from_x},{from_y} → {to_x},{to_y})"
        );
        return Ok(());
    }
    const STEPS: i32 = 20;
    unsafe {
        if let Err(e) = SetCursorPos(from_x, from_y) {
            return Err(OsError::Native {
                api: "SetCursorPos",
                code: None,
                message: format!("SetCursorPos({from_x},{from_y}) failed: {e}"),
            });
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
        // Press left button
        let down_inputs = [make_mouse_input(MOUSEEVENTF_LEFTDOWN)];
        let sent = SendInput(&down_inputs, std::mem::size_of::<INPUT>() as i32);
        if sent != 1 {
            return Err(OsError::Native {
                api: "SendInput",
                code: None,
                message: "mouse_drag: left-down not accepted".into(),
            });
        }
        // Interpolate
        for i in 1..=STEPS {
            let t = i as f64 / STEPS as f64;
            let x = (from_x as f64 + (to_x as f64 - from_x as f64) * t) as i32;
            let y = (from_y as f64 + (to_y as f64 - from_y as f64) * t) as i32;
            if let Err(e) = SetCursorPos(x, y) {
                return Err(OsError::Native {
                    api: "SetCursorPos",
                    code: None,
                    message: format!("SetCursorPos({x},{y}) failed: {e}"),
                });
            }
            std::thread::sleep(std::time::Duration::from_millis(12));
        }
        // Release left button
        let up_inputs = [make_mouse_input(MOUSEEVENTF_LEFTUP)];
        let sent = SendInput(&up_inputs, std::mem::size_of::<INPUT>() as i32);
        if sent != 1 {
            return Err(OsError::Native {
                api: "SendInput",
                code: None,
                message: "mouse_drag: left-up not accepted".into(),
            });
        }
    }
    Ok(())
}

// ──────────────────────────────────────────────────────────────────
//  mouse_scroll
// ──────────────────────────────────────────────────────────────────

async fn do_mouse_scroll(x: i32, y: i32, dx: i32, dy: i32, dry_run: bool) -> OsResult<()> {
    tokio::task::spawn_blocking(move || mouse_scroll_blocking(x, y, dx, dy, dry_run))
        .await
        .map_err(|e| OsError::Other(format!("mouse_scroll join: {e}")))?
}

fn mouse_scroll_blocking(x: i32, y: i32, dx: i32, dy: i32, dry_run: bool) -> OsResult<()> {
    if dry_run {
        eprintln!(
            "[opencodex-core] DRY RUN: mouse_scroll({x},{y}, dx={dx}, dy={dy})"
        );
        return Ok(());
    }
    // WHEEL_DELTA on Windows is 120; one notch of a typical wheel
    // = 1 line. The TS caller passes lines, we scale here.
    const WHEEL_DELTA: i32 = 120;
    unsafe {
        if let Err(e) = SetCursorPos(x, y) {
            return Err(OsError::Native {
                api: "SetCursorPos",
                code: None,
                message: format!("SetCursorPos({x},{y}) failed: {e}"),
            });
        }
        std::thread::sleep(std::time::Duration::from_millis(30));
        if dy != 0 {
            let mut inputs = Vec::with_capacity(dy.unsigned_abs() as usize);
            for _ in 0..dy.unsigned_abs() {
                inputs.push(make_scroll_input(MOUSEEVENTF_WHEEL, dy * WHEEL_DELTA));
            }
            let sent = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
            if sent != inputs.len() as u32 {
                return Err(OsError::Native {
                    api: "SendInput",
                    code: None,
                    message: format!("mouse_scroll: vertical only {sent}/{} events accepted", inputs.len()),
                });
            }
        }
        if dx != 0 {
            std::thread::sleep(std::time::Duration::from_millis(30));
            let mut inputs = Vec::with_capacity(dx.unsigned_abs() as usize);
            for _ in 0..dx.unsigned_abs() {
                inputs.push(make_scroll_input(MOUSEEVENTF_HWHEEL, dx * WHEEL_DELTA));
            }
            let sent = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
            if sent != inputs.len() as u32 {
                return Err(OsError::Native {
                    api: "SendInput",
                    code: None,
                    message: format!("mouse_scroll: horizontal only {sent}/{} events accepted", inputs.len()),
                });
            }
        }
    }
    Ok(())
}

/// Build a mouse INPUT that carries wheel data.
unsafe fn make_scroll_input(flag: MOUSE_EVENT_FLAGS, delta: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: delta as u32,
                dwFlags: flag,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}
