//! `opencodex-core` — Node-callable stdio JSON-RPC binary.
//!
//! Protocol
//! --------
//! One JSON object per line on stdin, one per line on stdout.
//! No `Content-Length` framing — pure newline-delimited JSON.
//!
//! Methods
//! -------
//!   ping                      → "pong"
//!   shutdown                  → "bye", then exit
//!   set_dry_run               → { on: bool }  (process-wide toggle)
//!   screenshot                → { png_base64, width, height }
//!   enumerate_windows         → { windows: [...] }
//!   focus_window              → { ok: true }   (errors → standard error block)
//!   mouse_click               → { ok: true }
//!   mouse_drag                → { ok: true }   (from_x/y → to_x/y, ~20 steps)
//!   mouse_scroll              → { ok: true }   (x,y, dx, dy; lines; WHEEL_DELTA=120)
//!   keyboard_type             → { ok: true }
//!   keyboard_press            → { ok: true }   (single key, no modifier)
//!   keyboard_combo            → { ok: true }   (e.g. Ctrl+Shift+L)
//!   run_command               → { stdout, stderr, exit_code, ok }
//!
//! Error envelope
//! -------------
//! `{"id": N, "error": {"code": "native", "message": "SendInput returned 0"}}`

use std::io::{self, BufRead, Write};
use std::sync::Arc;

use base64::Engine;
use opencodex_core::os::{
    MouseButton, OsAdapter, OsErrorExt, Rect, WindowInfo,
};
use opencodex_core::os::windows::WindowsAdapter;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Deserialize)]
struct Request {
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Serialize)]
struct Response {
    id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<ErrorBody>,
}

#[derive(Debug, Serialize)]
struct ErrorBody {
    code: String,
    message: String,
}

#[derive(Debug, Serialize)]
struct ScreenshotResult {
    png_base64: String,
    width: u32,
    height: u32,
}

#[derive(Debug, Serialize)]
struct WindowListResult {
    windows: Vec<WindowInfo>,
}

fn ok(id: Option<Value>, result: Value) -> Response {
    Response { id, result: Some(result), error: None }
}

fn err(id: Option<Value>, code: impl Into<String>, message: impl Into<String>) -> Response {
    Response {
        id,
        result: None,
        error: Some(ErrorBody { code: code.into(), message: message.into() }),
    }
}

fn classify(code: &str) -> &'static str {
    match code {
        "unsupported_platform" => "unsupported_platform",
        "native" => "native",
        "permission_denied" => "permission_denied",
        "invalid_argument" => "invalid_argument",
        "window_not_found" => "window_not_found",
        "spawn" => "spawn",
        "image" => "image",
        _ => "other",
    }
}

fn param_str<'a>(p: &'a Value, key: &str) -> Result<&'a str, Response> {
    p.get(key)
        .and_then(|v| v.as_str())
        .ok_or_else(|| err_param(key, "expected a string"))
}
fn param_i64(p: &Value, key: &str) -> Result<i64, Response> {
    p.get(key)
        .and_then(|v| v.as_i64())
        .ok_or_else(|| err_param(key, "expected an integer"))
}
fn param_bool(p: &Value, key: &str) -> Result<bool, Response> {
    p.get(key)
        .and_then(|v| v.as_bool())
        .ok_or_else(|| err_param(key, "expected a boolean"))
}
fn err_param(key: &str, why: &str) -> Response {
    // The id is filled in by the caller; we synthesize a dummy here.
    Response {
        id: None,
        result: None,
        error: Some(ErrorBody {
            code: "invalid_argument".into(),
            message: format!("param {key}: {why}"),
        }),
    }
}

fn map_err(id: Option<Value>, e: opencodex_core::os::OsError) -> Response {
    err(id, classify(&e.classify()), e.to_string())
}

fn parse_button(s: &str) -> Result<MouseButton, String> {
    match s {
        "left" => Ok(MouseButton::Left),
        "right" => Ok(MouseButton::Right),
        "middle" => Ok(MouseButton::Middle),
        other => Err(format!("button must be left|right|middle, got {other:?}")),
    }
}

fn parse_key(s: &str) -> Result<opencodex_core::os::KeyCode, String> {
    use opencodex_core::os::KeyCode::*;
    Ok(match s {
        "Enter" | "enter" => Enter,
        "Escape" | "escape" => Escape,
        "Backspace" | "backspace" => Backspace,
        "Tab" | "tab" => Tab,
        "Space" | "space" => Space,
        "Delete" | "delete" => Delete,
        "Home" => Home,
        "End" => End,
        "PageUp" => PageUp,
        "PageDown" => PageDown,
        "Up" => Up,
        "Down" => Down,
        "Left" => Left,
        "Right" => Right,
        "Shift" => Shift,
        "Ctrl" => Ctrl,
        "Alt" => Alt,
        "Meta" => Meta,
        "F1" => F1, "F2" => F2, "F3" => F3, "F4" => F4,
        "F5" => F5, "F6" => F6, "F7" => F7, "F8" => F8,
        "F9" => F9, "F10" => F10, "F11" => F11, "F12" => F12,
        // Any other single-character key goes through keyboard_type.
        other if other.chars().count() == 1 => Char(other.chars().next().unwrap()),
        other => return Err(format!("unknown key: {other:?}")),
    })
}

async fn handle(req: Request, adapter: &Arc<WindowsAdapter>) -> Response {
    let id = req.id.clone();
    match req.method.as_str() {
        "ping" => ok(id, serde_json::json!("pong")),

        "set_dry_run" => {
            let on = match param_bool(&req.params, "on") {
                Ok(v) => v,
                Err(e) => return Response { id, ..e },
            };
            adapter.set_dry_run(on);
            ok(id, serde_json::json!({ "ok": true, "dry_run": on }))
        }

        "screenshot" => {
            let region = match req.params.get("x") {
                Some(v) => match serde_json::from_value::<Rect>(v.clone()) {
                    Ok(r) => Some(r),
                    Err(e) => return err(id, "invalid_argument", format!("region: {e}")),
                },
                None => None,
            };
            let result: Result<ScreenshotResult, opencodex_core::os::OsError> = async {
                let img = adapter.screenshot(region).await?;
                let (w, h) = (img.width(), img.height());
                let mut png = Vec::new();
                {
                    let mut cursor = io::Cursor::new(&mut png);
                    img.write_to(&mut cursor, image::ImageFormat::Png)
                        .map_err(|e| opencodex_core::os::OsError::Image {
                            codec: "png",
                            message: e.to_string(),
                        })?;
                }
                Ok(ScreenshotResult {
                    png_base64: base64::engine::general_purpose::STANDARD.encode(&png),
                    width: w,
                    height: h,
                })
            }
            .await;
            match result {
                Ok(r) => match serde_json::to_value(&r) {
                    Ok(v) => ok(id, v),
                    Err(e) => err(id, "other", format!("encode: {e}")),
                },
                Err(e) => map_err(id, e),
            }
        }

        "enumerate_windows" => {
            let result = adapter.enumerate_windows().await;
            match result {
                Ok(ws) => match serde_json::to_value(&WindowListResult { windows: ws }) {
                    Ok(v) => ok(id, v),
                    Err(e) => err(id, "other", format!("encode: {e}")),
                },
                Err(e) => map_err(id, e),
            }
        }

        "focus_window" => {
            let hwnd = match param_str(&req.params, "hwnd") {
                Ok(v) => v.to_string(),
                Err(e) => return Response { id, ..e },
            };
            let dry = req.params
                .get("dry_run")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            adapter.set_dry_run(dry);
            match adapter.focus_window(&hwnd).await {
                Ok(()) => ok(id, serde_json::json!({ "ok": true, "dry_run": dry })),
                Err(e) => map_err(id, e),
            }
        }

        "mouse_click" => {
            let x = match param_i64(&req.params, "x") {
                Ok(v) => v,
                Err(e) => return Response { id, ..e },
            };
            let y = match param_i64(&req.params, "y") {
                Ok(v) => v,
                Err(e) => return Response { id, ..e },
            };
            let btn_s = match param_str(&req.params, "button") {
                Ok(v) => v,
                Err(e) => return Response { id, ..e },
            };
            let button = match parse_button(btn_s) {
                Ok(b) => b,
                Err(m) => return err(id, "invalid_argument", m),
            };
            let dry = req.params
                .get("dry_run")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            adapter.set_dry_run(dry);
            match adapter.mouse_click(x as i32, y as i32, button).await {
                Ok(()) => ok(id, serde_json::json!({ "ok": true, "dry_run": dry })),
                Err(e) => map_err(id, e),
            }
        }

        "keyboard_type" => {
            let text = match param_str(&req.params, "text") {
                Ok(v) => v.to_string(),
                Err(e) => return Response { id, ..e },
            };
            let dry = req.params
                .get("dry_run")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            adapter.set_dry_run(dry);
            match adapter.keyboard_type(&text).await {
                Ok(()) => ok(id, serde_json::json!({ "ok": true, "dry_run": dry, "len": text.len() })),
                Err(e) => map_err(id, e),
            }
        }

        "keyboard_press" => {
            let key_s = match param_str(&req.params, "key") {
                Ok(v) => v,
                Err(e) => return Response { id, ..e },
            };
            let key = match parse_key(key_s) {
                Ok(k) => k,
                Err(m) => return err(id, "invalid_argument", m),
            };
            let dry = req.params
                .get("dry_run")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            adapter.set_dry_run(dry);
            match adapter.keyboard_press(key).await {
                Ok(()) => ok(id, serde_json::json!({ "ok": true, "dry_run": dry })),
                Err(e) => map_err(id, e),
            }
        }

        "keyboard_combo" => {
            let key_strs: Vec<String> = match req.params.get("keys") {
                Some(v) => match v.as_array() {
                    Some(arr) => arr
                        .iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect(),
                    None => return err(id, "invalid_argument", "keys: expected an array of strings"),
                },
                None => return err(id, "invalid_argument", "missing param: keys"),
            };
            if key_strs.is_empty() {
                return err(id, "invalid_argument", "keys: must be non-empty");
            }
            let mut keys: Vec<opencodex_core::os::KeyCode> = Vec::with_capacity(key_strs.len());
            for s in &key_strs {
                match parse_key(s) {
                    Ok(k) => keys.push(k),
                    Err(m) => return err(id, "invalid_argument", m),
                }
            }
            let dry = req.params
                .get("dry_run")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            adapter.set_dry_run(dry);
            match adapter.keyboard_combo(&keys).await {
                Ok(()) => ok(id, serde_json::json!({ "ok": true, "dry_run": dry, "n": keys.len() })),
                Err(e) => map_err(id, e),
            }
        }

        "mouse_drag" => {
            let from_x = match param_i64(&req.params, "from_x") {
                Ok(v) => v,
                Err(e) => return Response { id, ..e },
            };
            let from_y = match param_i64(&req.params, "from_y") {
                Ok(v) => v,
                Err(e) => return Response { id, ..e },
            };
            let to_x = match param_i64(&req.params, "to_x") {
                Ok(v) => v,
                Err(e) => return Response { id, ..e },
            };
            let to_y = match param_i64(&req.params, "to_y") {
                Ok(v) => v,
                Err(e) => return Response { id, ..e },
            };
            let dry = req.params
                .get("dry_run")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            adapter.set_dry_run(dry);
            match adapter.mouse_drag(from_x as i32, from_y as i32, to_x as i32, to_y as i32).await {
                Ok(()) => ok(id, serde_json::json!({ "ok": true, "dry_run": dry })),
                Err(e) => map_err(id, e),
            }
        }

        "mouse_scroll" => {
            let x = match param_i64(&req.params, "x") {
                Ok(v) => v,
                Err(e) => return Response { id, ..e },
            };
            let y = match param_i64(&req.params, "y") {
                Ok(v) => v,
                Err(e) => return Response { id, ..e },
            };
            let dx = req.params
                .get("dx")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let dy = req.params
                .get("dy")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let dry = req.params
                .get("dry_run")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            adapter.set_dry_run(dry);
            match adapter.mouse_scroll(x as i32, y as i32, dx as i32, dy as i32).await {
                Ok(()) => ok(id, serde_json::json!({ "ok": true, "dry_run": dry })),
                Err(e) => map_err(id, e),
            }
        }

        "run_command" => {
            let cmd = match param_str(&req.params, "cmd") {
                Ok(v) => v.to_string(),
                Err(e) => return Response { id, ..e },
            };
            let args: Vec<String> = req.params
                .get("args")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let args_ref: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
            match adapter.run_command(&cmd, &args_ref).await {
                Ok(out) => ok(
                    id,
                    serde_json::json!({
                        "ok": out.exit_code == Some(0),
                        "exit_code": out.exit_code,
                        "stdout": out.stdout,
                        "stderr": out.stderr,
                    }),
                ),
                Err(e) => map_err(id, e),
            }
        }

        "shutdown" => {
            let resp = ok(id, serde_json::json!("bye"));
            std::process::exit(0);
        }

        other => err(id, "invalid_argument", format!("unknown method: {other}")),
    }
}

fn main() -> io::Result<()> {
    let _ = env_logger::try_init();
    eprintln!("[opencodex-core] starting (pid={})", std::process::id());

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .worker_threads(2)
        .build()
        .expect("failed to start tokio runtime");
    let adapter = runtime.block_on(async {
        WindowsAdapter::new().map(Arc::new)
    });
    let adapter = match adapter {
        Ok(a) => a,
        Err(e) => {
            let resp = err(None, "adapter_init", format!("adapter init failed: {e}"));
            let mut out = io::stdout().lock();
            serde_json::to_writer(&mut out, &resp).ok();
            out.write_all(b"\n").ok();
            return Ok(());
        }
    };

    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(e) => {
                eprintln!("[opencodex-core] stdin read error: {e}");
                break;
            }
        };
        if line.is_empty() {
            continue;
        }
        let req: Request = match serde_json::from_str(&line) {
            Ok(r) => r,
            Err(e) => {
                let resp = err(None, "parse", format!("{e}: {line}"));
                serde_json::to_writer(&mut stdout, &resp).ok();
                stdout.write_all(b"\n").ok();
                stdout.flush().ok();
                continue;
            }
        };
        let resp = runtime.block_on(handle(req, &adapter));
        if serde_json::to_writer(&mut stdout, &resp).is_ok() {
            stdout.write_all(b"\n").ok();
            stdout.flush().ok();
        }
    }
    eprintln!("[opencodex-core] stdin closed, exiting");
    Ok(())
}
