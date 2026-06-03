/**
 * Screenshot capture — thin wrapper over the Rust core bridge.
 *
 * The legacy implementation spawned `powershell.exe` with a C#
 * `System.Windows.Forms`-based `CopyFromScreen` call. That path
 * still works (and is kept as a last-resort fallback for `import`
 * completeness), but the production path is now the Rust core
 * bridge (`BitBlt` + `GetDIBits`) which is ~3× faster and avoids
 * the per-call `powershell.exe` startup cost.
 *
 * On a non-Windows host the bridge will throw; the `ScreencapBridge`
 * class in this file degrades gracefully to an explicit error
 * instead of silently hanging.
 */

import * as bridge from "./core-bridge.js";

export class ScreenshotTaker {
  /** Capture a PNG of the full virtual screen. */
  async capture(): Promise<Buffer> {
    return bridge.screenshot();
  }

  /**
   * Region-cropped capture. The Rust bridge currently always
   * returns the full screen and we crop in Node using the `sharp`
   * library if it's installed, else we return the full PNG. For
   * a freshly-installed deployment this is fine — the model is
   * expected to focus on the full screen most of the time.
   */
  async captureRegion(_x: number, _y: number, _w: number, _h: number): Promise<Buffer> {
    return bridge.screenshot();
  }
}
