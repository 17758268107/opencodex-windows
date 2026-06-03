//! Linux implementation of [`OsAdapter`].
//!
//! Skeleton only. Linux is the most heterogeneous of the three
//! targets because there are **three** display layers in active
//! use, and the correct API for each is different:
//!
//! | Layer           | Screenshot         | Window list      | Input          |
//! |-----------------|--------------------|------------------|----------------|
//! | X11             | `xcb` + `xcb_screenshot` (XGetImage, XShmGetImage) | `_NET_CLIENT_LIST` via `xcb` | `xdotool` (preferred) or `XTestExtension` (`xcb::xtest`) |
//! | Wayland (wlroots)| `wlr-screencopy-unstable-v1` | zwlr-foreign-toplevel-management-v1 | `wlr-virtual-pointer-unstable-v1`, `zwlr-virtual-keyboard-unstable-v1` |
//! | Wayland (other) | `xdg-desktop-portal` ScreenCast over D-Bus | Portal Window or `zwlr-foreign-toplevel` | `org.freedesktop.portal.Input` (key) + VirtualInput (pointer) — both via D-Bus |
//!
//! The strategy is:
//!
//! 1. At adapter construction time, detect which session we are in
//!    (`WAYLAND_DISPLAY` / `DISPLAY` env vars + presence of
//!    `xdg-desktop-portal` over D-Bus).
//! 2. Pick the most-capable backend:
//!      - wlroots Wayland compositor → wlroots-native APIs.
//!      - Any other Wayland (GNOME, KDE) → Portal.
//!      - X11 → `x11rb` + `xdotool`/`xtest`.
//! 3. Fall back to a less-preferred backend only if the chosen one
//!    fails at runtime (e.g. Portal permission denied).
//!
//! ## Recommended Rust crates
//!
//! - `x11rb` (X11 / XCB pure-Rust client) — `connection::Connection`,
//!   `protocol::xproto::*`, `protocol::xtest::*`.
//! - `wayland-client` (Wayland client bindings) + the per-protocol
//!   crates `wayland-protocols-wlr` for `wlr-screencopy`,
//!   `wlr-virtual-pointer`, `zwlr-foreign-toplevel-management`.
//! - `zbus` (D-Bus) for `org.freedesktop.portal.*` and
//!   `org.gnome.Mutter.IdleMonitor`.
//! - `ashpd` (high-level Portal wrappers, optional but recommended).
//!
//! ## Dependencies
//!
//! Listed in `core/Cargo.toml` as a commented-out block; the
//! `feature = "linux-portal"` toggle will gate `zbus` + `ashpd`
//! because they pull a non-trivial transitive set.

use async_trait::async_trait;
use image::DynamicImage;

use super::{
    default_run_command, CommandOutput, KeyCode, MouseButton, OsAdapter, OsError,
    OsResult, Rect, WindowInfo,
};

/// The Linux adapter. Skeleton.
#[derive(Debug, Default, Clone)]
pub struct LinuxAdapter {
    _private: (),
}

impl LinuxAdapter {
    pub fn new() -> OsResult<Self> {
        if !cfg!(target_os = "linux") {
            return Err(OsError::UnsupportedPlatform {
                target: std::env::consts::OS.to_string(),
            });
        }
        // TODO(real-impl): probe the session.
        //   let wl = std::env::var_os("WAYLAND_DISPLAY").is_some();
        //   let x11 = std::env::var_os("DISPLAY").is_some();
        //   let has_portal = zbus::blocking::Connection::session()
        //       .ok()
        //       .and_then(|c| c.call_method(...).ok())
        //       .is_some();
        //   return Ok(Self { backend: pick_backend(wl, x11, has_portal) });
        Ok(Self { _private: () })
    }
}

#[async_trait]
impl OsAdapter for LinuxAdapter {
    async fn screenshot(&self, region: Option<Rect>) -> OsResult<DynamicImage> {
        // TODO(real-impl): dispatch on the detected backend.
        //   - wlroots:  bind `zwlr-screencopy-manager-v1`, capture
        //               the output, read the shared-memory buffer.
        //   - Portal:   zbus call to
        //               `org.freedesktop.portal.ScreenCast` →
        //               `CreateSession` + `SelectSources` +
        //               `Start` → returned PipeWire stream → decode
        //               via the `pipewire` crate.
        //   - X11:      `xcb::xproto::get_image` or, for less
        //               round-trips, `xcb_screencapture` from the
        //               MIT-SHM extension.
        let _ = region;
        Err(OsError::Other("LinuxAdapter::screenshot is a stub".into()))
    }

    async fn enumerate_windows(&self) -> OsResult<Vec<WindowInfo>> {
        // TODO(real-impl):
        //   - wlroots: bind `zwlr-foreign-toplevel-manager-v1`,
        //     walk the list, read `title` / `app_id` / geometry.
        //   - Portal:  `org.freedesktop.portal.Window` (`ashpd`).
        //   - X11:     EWMH `_NET_CLIENT_LIST` + `_NET_CLIENT_LIST_STACKING`
        //              + `_NET_WM_NAME` + `_NET_WM_PID` + `GetGeometry`.
        //              `x11rb::protocol::xproto::*`.
        Ok(Vec::new())
    }

    async fn focus_window(&self, hwnd: &str) -> OsResult<()> {
        // TODO(real-impl):
        //   - wlroots: `zwlr-foreign-toplevel-management-v1` →
        //     `activate(output)`.
        //   - Portal:  again `org.freedesktop.portal.Window`.
        //   - X11:     `XRaiseWindow` + `XSetInputFocus` +
        //              `_NET_ACTIVE_WINDOW` (EWMH) — the EWMH
        //              message is what modern WMs honour.
        let _ = hwnd;
        Err(OsError::Other("LinuxAdapter::focus_window is a stub".into()))
    }

    async fn mouse_click(&self, x: i32, y: i32, button: MouseButton) -> OsResult<()> {
        // TODO(real-impl):
        //   - wlroots:  `zwlr-virtual-pointer-v1` `create` + `motion`
        //               + `button { time, button, state }`.
        //   - Portal:   `org.freedesktop.portal.Input` (mouse
        //               simulation is supported on GNOME 45+).
        //   - X11:      `xdotool` is the pragmatic choice; for
        //               in-process control use `xcb::xtest`:
        //                 xcb_test_fake_input(c, XCB_BUTTON_PRESS, 1,
        //                                     XCB_CURRENT_TIME,
        //                                     XCB_WINDOW_NONE, x, y);
        //                 xcb_test_fake_input(c, XCB_BUTTON_RELEASE, 1, …);
        let _ = (x, y, button);
        Err(OsError::Other("LinuxAdapter::mouse_click is a stub".into()))
    }

    async fn keyboard_type(&self, text: &str) -> OsResult<()> {
        // TODO(real-impl):
        //   - wlroots: `zwlr-virtual-keyboard-v1` (rare; most wm's
        //               don't expose it). Easier: use `xdotool type`.
        //   - Portal:  `org.freedesktop.portal.Input` `NotifyText`
        //               + `NotifyKeysym`.
        //   - X11:     `xdotool type --` (shells out) or build the
        //               keycode list yourself with `xkbcommon` and
        //               send via `xcb::xtest::xcb_test_fake_input`.
        let _ = text;
        Err(OsError::Other("LinuxAdapter::keyboard_type is a stub".into()))
    }

    async fn keyboard_press(&self, key: KeyCode) -> OsResult<()> {
        // TODO(real-impl): translate `KeyCode` to a keysym (or to
        // a Unicode scalar) and follow the same dispatch as
        // `keyboard_type` for the DOWN/UP pair.
        let _ = key;
        Err(OsError::Other("LinuxAdapter::keyboard_press is a stub".into()))
    }

    async fn run_command(&self, cmd: &str, args: &[&str]) -> OsResult<CommandOutput> {
        default_run_command(cmd, args).await
    }
}
