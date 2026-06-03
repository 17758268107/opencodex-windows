//! macOS implementation of [`OsAdapter`].
//!
//! Skeleton only — same shape as `windows.rs`. Each method body
//! documents the AppKit / CoreGraphics / CoreFoundation call(s) the
//! real implementation will use, plus the recommended Rust crate
//! (see the commented-out `[target.'cfg(target_os = "macos")']`
//! dependency block in `core/Cargo.toml`).
//!
//! ## Real-API mapping
//!
//! | `OsAdapter` method        | Apple framework API                                          |
//! |---------------------------|---------------------------------------------------------------|
//! | `screenshot`              | `CGDisplayCreateImage(display_id, …)` (full screen,         |
//! |                           | per-display). For a region: `CGImageCreateWithImageInRect`. |
//! |                           | The user **must** have granted Screen Recording permission |
//! |                           | in System Settings → Privacy & Security; without it,        |
//! |                           | `CGDisplayCreateImage` returns a black image and an        |
//! |                           | opaque failure. Detect with `CGPreflightScreenCaptureAccess`|
//! |                           | / `CGRequestScreenCaptureAccess` and return                 |
//! |                           | `OsError::PermissionDenied`.                                |
//! | `enumerate_windows`       | `CGWindowListCopyWindowInfo([.optionOnScreenOnly,           |
//! |                           | .excludeDesktopElements], kCGNullWindowID)`. Walk the      |
//! |                           | returned `CFArray<CFDictionary<CFString,CFTypeRef>>` and  |
//! |                           | pull `kCGWindowNumber`, `kCGWindowName`, `kCGWindowOwnerName`,|
//! |                           | `kCGWindowBounds` (a `CGRect`-shaped dictionary).          |
//! | `focus_window`            | AppKit: `NSRunningApplication` matching the window's PID  |
//! |                           | → `activateWithOptions(.activateIgnoringOtherApps)`.       |
//! |                           | The `NSWindow` is private; raise via the `AXObserver`      |
//! |                           | `kAXRaiseAction` or simply by activating the app.         |
//! | `mouse_click`             | `CGEventCreateMouseEvent` with                                |
//! |                           | `kCGEventLeftMouseDown/Up`, `kCGEventRightMouseDown/Up`,  |
//! |                           | `kCGEventOtherMouseDown/Up` (button == 2 for middle).      |
//! |                           | Post with `CGEventPost(kCGHIDEventTap, event)`.            |
//! | `keyboard_type`           | `CGEventCreateKeyboardEvent` for each Unicode scalar via   |
//! |                           | `CGEventKeyboardSetUnicodeString`, then `CGEventPost`.   |
//! |                           | Unicode-string variant bypasses the keyboard layout, so  |
//! |                           | a `Char('é')` typed on a US layout still works.           |
//! | `keyboard_press`          | `CGEventCreateKeyboardEvent` with the matching            |
//! |                           | `CGKeyCode`. A small `KeyCode → CGKeyCode` table lives   |
//! |                           | next to this file in the real impl.                       |
//! | `run_command`             | `tokio::process::Command` (see `os::default_run_command`).|
//!
//! ## Required entitlements (for the eventual app bundle)
//!
//! - `com.apple.security.app-sandbox` (optional but recommended) —
//!   no extra entitlement for input synthesis, but it **does**
//!   require an `NSCustomUsageDescription` for any `NSScreen`
//!   access on macOS 14+.
//! - Hard requirement outside the bundle: Screen Recording
//!   permission. Inside the bundle, Apple now allows the binary to
//!   *attempt* capture; the user is prompted the first time and
//!   must approve in System Settings.
//!
//! ## Why the click-through happens through CGEvent, not NSEvent
//!
//! `NSEvent`'s `mouseEventWithType:location:…` requires an `NSView`
//! to deliver to, which a headless agent doesn't have. `CGEvent` at
//! the `kCGHIDEventTap` level is the only documented way to
//! synthesize input that doesn't belong to your own app.

use async_trait::async_trait;
use image::DynamicImage;

use super::{
    default_run_command, CommandOutput, KeyCode, MouseButton, OsAdapter, OsError,
    OsResult, Rect, WindowInfo,
};

/// The macOS adapter. Skeleton.
#[derive(Debug, Default, Clone)]
pub struct MacosAdapter {
    _private: (),
}

impl MacosAdapter {
    pub fn new() -> OsResult<Self> {
        if !cfg!(target_os = "macos") {
            return Err(OsError::UnsupportedPlatform {
                target: std::env::consts::OS.to_string(),
            });
        }
        Ok(Self { _private: () })
    }
}

#[async_trait]
impl OsAdapter for MacosAdapter {
    async fn screenshot(&self, region: Option<Rect>) -> OsResult<DynamicImage> {
        // TODO(real-impl):
        //   1. CGPreflightScreenCaptureAccess() → if false, return
        //      OsError::PermissionDenied("Screen Recording").
        //   2. CGDirectDisplayID primary = CGMainDisplayID();
        //   3. CGImageRef img = CGDisplayCreateImage(primary, nullptr);
        //   4. If `region` is Some, replace with
        //      CGImageCreateWithImageInRect(img, rect).
        //   5. Write to an in-memory CGBitmapContext in RGBA8,
        //      then `image::RgbaImage::from_raw(..)` → DynamicImage.
        let _ = region;
        Err(OsError::Other("MacosAdapter::screenshot is a stub".into()))
    }

    async fn enumerate_windows(&self) -> OsResult<Vec<WindowInfo>> {
        // TODO(real-impl): CGWindowListCopyWindowInfo + CFDictionary
        // walk via the `core-foundation` crate (CFArray, CFDictionary,
        // CFString, CFNumber). Convert to Vec<WindowInfo> here.
        Ok(Vec::new())
    }

    async fn focus_window(&self, hwnd: &str) -> OsResult<()> {
        // TODO(real-impl): `hwnd` is a CGWindowID as decimal.
        //   1. Look up the window's `kCGWindowOwnerPID`.
        //   2. `[NSRunningApplication runningApplicationWithProcessId: pid]`
        //   3. `[app activateWithOptions: NSApplicationActivateIgnoringOtherApps]`
        //      (Objective-C bridge via the `objc` crate).
        let _ = hwnd;
        Err(OsError::Other("MacosAdapter::focus_window is a stub".into()))
    }

    async fn mouse_click(&self, x: i32, y: i32, button: MouseButton) -> OsResult<()> {
        // TODO(real-impl): CGEventCreateMouseEvent + CGEventPost.
        //   let btn = match button {
        //       MouseButton::Left   => kCGEventLeftMouseDown/Up,
        //       MouseButton::Right  => kCGEventRightMouseDown/Up,
        //       MouseButton::Middle => kCGEventOtherMouseDown/Up (button=2),
        //   };
        //   CGEventRef ev = CGEventCreateMouseEvent(
        //       nullptr, btn, CGPointMake(x as f64, y as f64),
        //       kCGMouseButtonLeft);
        //   CGEventPost(kCGHIDEventTap, ev);
        //   CFRelease(ev);
        let _ = (x, y, button);
        Err(OsError::Other("MacosAdapter::mouse_click is a stub".into()))
    }

    async fn keyboard_type(&self, text: &str) -> OsResult<()> {
        // TODO(real-impl): for each char in text.chars() {
        //     let down = CGEventCreateKeyboardEvent(nullptr, 0, true);
        //     CGEventKeyboardSetUnicodeString(down, 1, &utf16);
        //     CGEventPost(kCGHIDEventTap, down); CFRelease(down);
        //     // (and the matching up event)
        // }
        let _ = text;
        Err(OsError::Other("MacosAdapter::keyboard_type is a stub".into()))
    }

    async fn keyboard_press(&self, key: KeyCode) -> OsResult<()> {
        // TODO(real-impl):
        //   - For KeyCode::Char(c): same path as keyboard_type.
        //   - For named keys: translate to a CGKeyCode via a table
        //     similar to the `VK_MAP` in `windows.rs`.
        let _ = key;
        Err(OsError::Other("MacosAdapter::keyboard_press is a stub".into()))
    }

    async fn run_command(&self, cmd: &str, args: &[&str]) -> OsResult<CommandOutput> {
        default_run_command(cmd, args).await
    }
}
