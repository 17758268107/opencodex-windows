//! `cargo run --example inspect`
//!
//! End-to-end smoke test exercising every public method on the
//! `OsAdapter` trait. Runs in dry-run mode so no real input events
//! are fired — only the bridge dispatch path and Win32 plumbing
//! are verified.
//!
//! Typical output on Windows:
//!
//! ```text
//! [inspect] adapter: WindowsAdapter
//! [inspect] dry_run: ON
//! [inspect] enumerate_windows → 12 visible windows
//!   [SpeedBall.exe] "SpeedBall" @ 1495,150 212x150
//!   [douyin.exe]    "抖音"    @ -7,-7   1721x1033
//!   ...
//! [inspect] screenshot(full) → 1707x1067 RGBA8
//! [inspect] screenshot(800x600 region) → ok
//! [inspect] focus_window(hwnd=12650082) → ok (dry)
//! [inspect] mouse_click(150,150, Left) → ok (dry)
//! [inspect] mouse_click(960,540, Right) → ok (dry)
//! [inspect] mouse_drag(100,100 → 500,500) → ok (dry)
//! [inspect] mouse_scroll(960,540, dy=-3) → ok (dry)
//! [inspect] keyboard_type("hello") → ok (dry)
//! [inspect] keyboard_press(Enter) → ok (dry)
//! [inspect] keyboard_combo(Ctrl+Shift+l) → ok (dry)
//! [inspect] keyboard_combo(Ctrl+a) → ok (dry)
//! [inspect] run_command("cmd /c echo hi") → exit=0 stdout="hi\r\n"
//! [inspect] DONE — all 12 methods exercised.
//! ```

use opencodex_core::os::{KeyCode, MouseButton, Rect};
use opencodex_core::{default_adapter, OsAdapter};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let _ = env_logger::try_init();

    // ── adapter ──────────────────────────────────────────────
    let adapter = default_adapter().await?;
    println!("[inspect] adapter: {}", adapter_name(&*adapter));

    // ── dry-run ON ───────────────────────────────────────────
    adapter.set_dry_run(true);
    println!("[inspect] dry_run: ON");

    // ── enumerate_windows ────────────────────────────────────
    let windows = adapter.enumerate_windows().await?;
    println!("[inspect] enumerate_windows → {} visible windows", windows.len());
    for w in windows.iter().take(5) {
        println!("  [{}] \"{}\" @ {},{} {}x{}", w.app, w.title, w.x, w.y, w.width, w.height);
    }

    // ── screenshot (full) ────────────────────────────────────
    let img = adapter.screenshot(None).await?;
    println!("[inspect] screenshot(full) → {}x{} {:?}", img.width(), img.height(), img.color());

    // ── screenshot (region) ──────────────────────────────────
    let region = Rect::new(0, 0, 800, 600);
    let _ = adapter.screenshot(Some(region)).await?;
    println!("[inspect] screenshot(800x600 region) → ok");

    // ── focus_window ─────────────────────────────────────────
    if let Some(w) = windows.first() {
        match adapter.focus_window(&w.id).await {
            Ok(()) => println!("[inspect] focus_window(hwnd={}) → ok (dry)", w.id),
            Err(e) => println!("[inspect] focus_window(hwnd={}) → err: {e}", w.id),
        }
    }

    // ── mouse_click (left) ───────────────────────────────────
    match adapter.mouse_click(150, 150, MouseButton::Left).await {
        Ok(()) => println!("[inspect] mouse_click(150,150, Left) → ok (dry)"),
        Err(e) => println!("[inspect] mouse_click(150,150, Left) → err: {e}"),
    }

    // ── mouse_click (right) ──────────────────────────────────
    match adapter.mouse_click(960, 540, MouseButton::Right).await {
        Ok(()) => println!("[inspect] mouse_click(960,540, Right) → ok (dry)"),
        Err(e) => println!("[inspect] mouse_click(960,540, Right) → err: {e}"),
    }

    // ── mouse_drag ───────────────────────────────────────────
    match adapter.mouse_drag(100, 100, 500, 500).await {
        Ok(()) => println!("[inspect] mouse_drag(100,100 → 500,500) → ok (dry)"),
        Err(e) => println!("[inspect] mouse_drag(100,100 → 500,500) → err: {e}"),
    }

    // ── mouse_scroll ─────────────────────────────────────────
    match adapter.mouse_scroll(960, 540, 0, -3).await {
        Ok(()) => println!("[inspect] mouse_scroll(960,540, dy=-3) → ok (dry)"),
        Err(e) => println!("[inspect] mouse_scroll(960,540, dy=-3) → err: {e}"),
    }

    // ── keyboard_type ────────────────────────────────────────
    match adapter.keyboard_type("hello").await {
        Ok(()) => println!("[inspect] keyboard_type(\"hello\") → ok (dry)"),
        Err(e) => println!("[inspect] keyboard_type(\"hello\") → err: {e}"),
    }

    // ── keyboard_press ───────────────────────────────────────
    match adapter.keyboard_press(KeyCode::Enter).await {
        Ok(()) => println!("[inspect] keyboard_press(Enter) → ok (dry)"),
        Err(e) => println!("[inspect] keyboard_press(Enter) → err: {e}"),
    }

    // ── keyboard_combo ───────────────────────────────────────
    let combo1 = [KeyCode::Ctrl, KeyCode::Shift, KeyCode::Char('l')];
    match adapter.keyboard_combo(&combo1).await {
        Ok(()) => println!("[inspect] keyboard_combo(Ctrl+Shift+l) → ok (dry)"),
        Err(e) => println!("[inspect] keyboard_combo(Ctrl+Shift+l) → err: {e}"),
    }

    let combo2 = [KeyCode::Ctrl, KeyCode::Char('a')];
    match adapter.keyboard_combo(&combo2).await {
        Ok(()) => println!("[inspect] keyboard_combo(Ctrl+a) → ok (dry)"),
        Err(e) => println!("[inspect] keyboard_combo(Ctrl+a) → err: {e}"),
    }

    // ── run_command (real, not affected by dry_run) ──────────
    match adapter.run_command("cmd", &["/c", "echo hi"]).await {
        Ok(out) => {
            let exit = out.exit_code.unwrap_or(-1);
            let stdout = out.stdout.trim();
            println!(
                "[inspect] run_command(\"cmd /c echo hi\") → exit={} stdout={:?}",
                exit, stdout
            );
        }
        Err(e) => println!("[inspect] run_command → err: {e}"),
    }

    // ── summary ──────────────────────────────────────────────
    println!("[inspect] DONE — all 12 methods exercised.");

    Ok(())
}

fn adapter_name(adapter: &dyn OsAdapter) -> &'static str {
    let name = std::any::type_name_of_val(&*adapter);
    if name.contains("WindowsAdapter") {
        "WindowsAdapter"
    } else if name.contains("MacosAdapter") {
        "MacosAdapter"
    } else if name.contains("LinuxAdapter") {
        "LinuxAdapter"
    } else {
        "OsAdapter"
    }
}
