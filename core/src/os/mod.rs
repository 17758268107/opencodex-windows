//! OS adapter layer.
//!
//! The trait in this module is the **only** surface the rest of the
//! engine (and the Node-side host, via N-API / JSON-RPC) should depend
//! on. Each supported platform provides its own implementation in a
//! sibling module (`windows.rs`, `macos.rs`, `linux.rs`).
//!
//! ## IPC design (Node <-> Rust core)
//!
//! There are three realistic options for talking to this crate from
//! the existing TypeScript host. They are evaluated below; the
//! recommended one is **(a) N-API `cdylib`** with **(b) JSON-RPC over
//! stdio** kept as an opt-in escape hatch for ops/debugging.
//!
//! ### (a) Rust as `cdylib` + N-API  ← recommended
//!
//! - Crate type: `"cdylib"` (already enabled alongside `"rlib"` in
//!   `core/Cargo.toml`).
//! - Bridge: `napi-rs` (`napi_derive`) or `node-addon-api`. The
//!   `core/node-binding/index.js` file shows the JS-side shape.
//! - Pros:
//!   * **Lowest latency.** A `screenshot` call crosses the FFI
//!     boundary only; no process spawn, no `serde_json` encode/decode
//!     round-trip on every call. For a UI-driving agent that can fire
//!     dozens of mouse/key events per second, this is the difference
//!     between smooth and stuttering.
//!   * **Single deployment unit.** `opencodex-core.node` next to
//!     `dist/server.js`. No extra process to supervise on Windows,
//!     where `spawnSync("powershell.exe", …)` is the current
//!     bottleneck (each action is a 30–80 ms process fork).
//!   * **No protocol versioning headaches.** TypeScript and Rust
//!     are compiled together and break together.
//! - Cons:
//!   * Harder to swap the Rust core for a non-Rust impl later.
//!   * Long-running async work (e.g. portal ScreenCast on Linux) ties
//!     up a libuv thread. Mitigated by `tokio` + `napi-rs`'s
//!     `async`/`Promise` support.
//!
//! ### (b) Rust as `bin` + stdio JSON-RPC
//!
//! - Crate type: `"bin"`, line-delimited JSON over stdin/stdout
//!   (`{"id":1,"method":"screenshot","params":[…]}`).
//! - Pros: total decoupling, Rust core is independently deployable
//!   and could be reused by a Python/GUI client, easier to debug
//!   with `curl`-style REPL.
//! - Cons: **~10× slower** for hot paths because every call pays for
//!   `serde_json` + a `read_line` + a write. For an agent that
//!   already struggles with PowerShell spawn overhead, this is the
//!   wrong trade-off.
//!
//! ### (c) Rust as `bin` + gRPC
//!
//! - Pros: cross-machine (drive a remote desktop), strong schema via
//!   `.proto`.
//! - Cons: brings in `tonic` + a protobuf toolchain, every call pays
//!   for HTTP/2 framing, completely overkill for an in-process
//!   automation helper. Revisit only if/when a remote-control use
//!   case actually appears.
//!
//! ### Final recommendation: (a), with a (b) escape hatch.
//!
//! Ship N-API `cdylib` as the default. Behind a `runtime=stdio`
//! flag (e.g. `OPENCODEX_RUNTIME=stdio node …`), the same Rust crate
//! is compiled as a `bin` that speaks JSON-RPC — useful for
//! debugging from the shell, and as a graceful fallback on
//! platforms where the `cdylib` is not yet built.

use std::fmt;
use std::path::PathBuf;

use async_trait::async_trait;
use image::DynamicImage;
use serde::{Deserialize, Serialize};
use thiserror::Error;

// ──────────────────────────────────────────────────────────────────────
//  Public types
// ──────────────────────────────────────────────────────────────────────

/// A pixel-space rectangle in screen coordinates.
///
/// Origin is the top-left of the primary monitor. Coordinates may be
/// negative on multi-monitor setups where a secondary monitor is
/// positioned left of / above the primary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl Rect {
    pub const fn new(x: i32, y: i32, width: i32, height: i32) -> Self {
        Self { x, y, width, height }
    }

    /// Rectangle covering the full virtual screen.
    pub fn full() -> Self {
        Self { x: 0, y: 0, width: i32::MAX, height: i32::MAX }
    }
}

/// Information about a top-level window visible to the user.
///
/// `hwnd` / `id` is opaque to the caller but stable for the lifetime
/// of the window on the host OS. On Windows it is the `HWND` cast to
/// `u64`; on macOS it is the `CGWindowID`; on Linux it is the X11
/// `Window` (XID) when running under X11, or a Wayland object id
/// otherwise.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowInfo {
    /// Opaque, stable window identifier (stringified so it survives
    /// N-API / JSON-RPC round-trips without `u64` truncation issues).
    pub id: String,
    /// Human-readable window title.
    pub title: String,
    /// Owning application / process name (best-effort).
    pub app: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// Mouse button selector.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

/// Logical key. We intentionally **do not** mirror the host OS's
/// virtual-key table 1:1 — instead we expose a small enum that the
/// engine translates per platform. This keeps the JS / N-API surface
/// stable across Windows / macOS / Linux.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum KeyCode {
    // Writing system
    Char(char), // Unicode codepoint; translated to KEYEVENTF_UNICODE /
                // CGEventKeyboardSetUnicodeString / XTestFakeKeyEvent + keysym.
    Enter,
    Escape,
    Backspace,
    Tab,
    Space,
    Delete,

    // Navigation
    Home,
    End,
    PageUp,
    PageDown,
    Up,
    Down,
    Left,
    Right,

    // Modifiers
    Shift,
    Ctrl,
    Alt,
    Meta, // Windows key on Windows, Command on macOS, Super on Linux.

    // Function row
    F1, F2, F3, F4, F5, F6, F7, F8, F9, F10, F11, F12,
}

/// Result of `OsAdapter::run_command`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandOutput {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

// ──────────────────────────────────────────────────────────────────────
//  Error type
// ──────────────────────────────────────────────────────────────────────

/// The single error type the whole `OsAdapter` API returns. Variants
/// are intentionally coarse — the goal is to be machine-classifiable
/// from Node without `unwrap()`-ing strings.
#[derive(Debug, Error)]
pub enum OsError {
    /// The host is not Windows / macOS / Linux, or the current
    /// feature flags don't cover it (e.g. building on FreeBSD).
    #[error("opencodex-core does not support platform `{target}`")]
    UnsupportedPlatform { target: String },

    /// A Win32 / CoreGraphics / X11 call failed. The inner code is
    /// whatever the host API gives us (`GetLastError()`,
    /// `CGError`, X11 error code).
    #[error("native API call `{api}` failed (code = {code:?}): {message}")]
    Native {
        api: &'static str,
        code: Option<i32>,
        message: String,
    },

    /// The platform said the call is not allowed (e.g. macOS Screen
    /// Recording permission missing, Linux portal denied).
    #[error("permission denied: {0}")]
    PermissionDenied(String),

    /// `mouse_click` / `keyboard_press` received a coordinate or
    /// keycode that the adapter cannot map.
    #[error("invalid argument for `{field}`: {reason}")]
    InvalidArgument { field: &'static str, reason: String },

    /// `hwnd` / window id was not found, or the window was closed
    /// between `enumerate_windows` and `focus_window`.
    #[error("window not found: {0}")]
    WindowNotFound(String),

    /// Spawning the requested command failed (e.g. binary missing).
    #[error("failed to spawn command `{cmd}`: {source}")]
    Spawn {
        cmd: String,
        #[source]
        source: std::io::Error,
    },

    /// Image decoding / encoding failed.
    #[error("image codec `{codec}` failed: {message}")]
    Image { codec: &'static str, message: String },

    /// Catch-all so we can add variants without breaking semver.
    #[error("other OS error: {0}")]
    Other(String),
}

impl OsError {
    /// Convenience constructor: wrap a `std::io::Error` from a
    /// `tokio::process::Command` spawn.
    pub fn spawn(cmd: impl Into<String>, source: std::io::Error) -> Self {
        Self::Spawn { cmd: cmd.into(), source }
    }
}

// Convenience: `Result<T, OsError>` everywhere.
pub type OsResult<T> = Result<T, OsError>;

// ──────────────────────────────────────────────────────────────────────
//  The trait
// ──────────────────────────────────────────────────────────────────────

/// The single abstraction the rest of the engine depends on.
///
/// All methods are `async` so that future implementations (e.g. a
/// Linux adapter that talks to `xdg-desktop-portal` over D-Bus) can
/// do their I/O without blocking the executor. The current Windows
/// adapter is fully synchronous under the hood; the `async`/`await`
/// simply resolves immediately on the calling task.
#[async_trait]
pub trait OsAdapter: Send + Sync {
    /// Capture a screenshot of `region` (or the full virtual screen
    /// if `None`). The returned `DynamicImage` is in the engine's
    /// canonical pixel format (sRGB, 8-bit).
    async fn screenshot(&self, region: Option<Rect>) -> Result<DynamicImage, OsError>;

    /// Enumerate all visible top-level windows. Order is not
    /// guaranteed; callers must sort if they need z-order.
    async fn enumerate_windows(&self) -> Result<Vec<WindowInfo>, OsError>;

    /// Bring the window with the given id to the foreground.
    async fn focus_window(&self, hwnd: &str) -> Result<(), OsError>;

    /// Synthesize a mouse click at `(x, y)`. Does **not** move the
    /// cursor first — callers should send a `mouse_move` (added
    /// below) if needed.
    async fn mouse_click(&self, x: i32, y: i32, button: MouseButton) -> Result<(), OsError>;

    /// Type a Unicode string, one codepoint at a time. This is the
    /// "trust the layout" path (no `VkKeyScan`-style remapping).
    async fn keyboard_type(&self, text: &str) -> Result<(), OsError>;

    /// Press and release a single logical key. Holding a modifier
    /// while pressing another key is *not* expressible through this
    /// API; that is by design — combine `keyboard_press` with
    /// `keyboard_hold`/`keyboard_release` (added in the same shape
    /// as the PowerShell helper).
    async fn keyboard_press(&self, key: KeyCode) -> Result<(), OsError>;

    /// Press a modifier-held combo, e.g. `Ctrl+Shift+L` →
    /// `&[Ctrl, Shift, Char('l')]`. All modifiers are held down
    /// before the non-modifier key is tapped, then released in
    /// reverse order.
    async fn keyboard_combo(&self, keys: &[KeyCode]) -> Result<(), OsError>;

    /// Smooth mouse drag: move to `(from_x, from_y)`, press the
    /// left button, interpolate ~20 intermediate positions to
    /// `(to_x, to_y)`, then release. The intermediate step count
    /// is fixed at the implementation level (currently 20).
    async fn mouse_drag(
        &self,
        from_x: i32,
        from_y: i32,
        to_x: i32,
        to_y: i32,
    ) -> Result<(), OsError>;

    /// Mouse-wheel scroll at the given screen position. `dx` and
    /// `dy` are in "lines" (one notch of a typical wheel = ±1
    /// "line", which the implementation multiplies by 120 to match
    /// `WHEEL_DELTA`). Negative `dy` = scroll down.
    async fn mouse_scroll(
        &self,
        x: i32,
        y: i32,
        dx: i32,
        dy: i32,
    ) -> Result<(), OsError>;

    /// Spawn a child process and capture its output. The default
    /// implementation on every platform is a thin wrapper over
    /// `tokio::process::Command`, but it lives on the trait so
    /// future hosts (e.g. a sandboxed macOS app) can override it.
    async fn run_command(&self, cmd: &str, args: &[&str]) -> Result<CommandOutput, OsError>;

    /// Toggle dry-run mode for side-effecting input methods.
    /// When enabled, methods like `mouse_click`, `keyboard_type`,
    /// `focus_window`, etc. log the would-be action to stderr
    /// and return `Ok(())` without actually performing the action.
    /// `screenshot` and `enumerate_windows` are unaffected.
    ///
    /// The default implementation is a no-op — adapters that support
    /// dry-run override this method.
    fn set_dry_run(&self, _on: bool) {}
}

// ──────────────────────────────────────────────────────────────────────
//  Default impls that all adapters get for free
// ──────────────────────────────────────────────────────────────────────

/// Helper module: a default `run_command` implementation shared by
/// every platform adapter. Imported with `use os::default_run_command;`
/// inside each platform module.
pub async fn default_run_command(
    cmd: &str,
    args: &[&str],
) -> Result<CommandOutput, OsError> {
    use tokio::process::Command;

    let mut builder = Command::new(cmd);
    builder
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    let output = builder
        .output()
        .await
        .map_err(|e| OsError::spawn(cmd, e))?;

    Ok(CommandOutput {
        exit_code: output.status.code(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

// Re-export the platform modules. Each is `#[cfg]`-gated.
#[cfg(windows)]
pub mod windows;
#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(target_os = "linux")]
pub mod linux;

// PathBuf helper used by adapters that need a temp file (e.g. the
// BitBlt fallback in `screenshot.ts`). Kept in this module so the
// signatures don't have to mention `std::path::Path` separately in
// every trait method.
#[allow(dead_code)]
pub(crate) fn temp_path(prefix: &str, ext: &str) -> PathBuf {
    let mut p = std::env::temp_dir();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    p.push(format!("{prefix}-{nanos}.{ext}"));
    p
}

/// Helper trait for pretty-printing adapter errors in logs.
pub trait OsErrorExt {
    fn classify(&self) -> &'static str;
}

impl OsErrorExt for OsError {
    fn classify(&self) -> &'static str {
        match self {
            OsError::UnsupportedPlatform { .. } => "unsupported_platform",
            OsError::Native { .. } => "native",
            OsError::PermissionDenied(_) => "permission_denied",
            OsError::InvalidArgument { .. } => "invalid_argument",
            OsError::WindowNotFound(_) => "window_not_found",
            OsError::Spawn { .. } => "spawn",
            OsError::Image { .. } => "image",
            OsError::Other(_) => "other",
        }
    }
}

// `fmt::Display` for `MouseButton` / `KeyCode` is implemented here so
// adapters can use them in log lines without depending on `Debug`.
impl fmt::Display for MouseButton {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            MouseButton::Left => "left",
            MouseButton::Right => "right",
            MouseButton::Middle => "middle",
        })
    }
}
impl fmt::Display for KeyCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            KeyCode::Char(c) => write!(f, "Char({c:?})"),
            other => f.write_str(match other {
                KeyCode::Enter => "Enter",
                KeyCode::Escape => "Escape",
                KeyCode::Backspace => "Backspace",
                KeyCode::Tab => "Tab",
                KeyCode::Space => "Space",
                KeyCode::Delete => "Delete",
                KeyCode::Home => "Home",
                KeyCode::End => "End",
                KeyCode::PageUp => "PageUp",
                KeyCode::PageDown => "PageDown",
                KeyCode::Up => "Up",
                KeyCode::Down => "Down",
                KeyCode::Left => "Left",
                KeyCode::Right => "Right",
                KeyCode::Shift => "Shift",
                KeyCode::Ctrl => "Ctrl",
                KeyCode::Alt => "Alt",
                KeyCode::Meta => "Meta",
                KeyCode::F1 => "F1", KeyCode::F2 => "F2", KeyCode::F3 => "F3",
                KeyCode::F4 => "F4", KeyCode::F5 => "F5", KeyCode::F6 => "F6",
                KeyCode::F7 => "F7", KeyCode::F8 => "F8", KeyCode::F9 => "F9",
                KeyCode::F10 => "F10", KeyCode::F11 => "F11", KeyCode::F12 => "F12",
                KeyCode::Char(_) => unreachable!(),
            }),
        }
    }
}
