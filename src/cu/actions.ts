/**
 * Action performer — thin wrapper over the Rust core bridge.
 *
 * Every method here ultimately dispatches to a `SendInput` call
 * (or `SetForegroundWindow` for focus) in the Rust core. The
 * legacy PowerShell + C#-P/Invoke implementation is gone — the
 * Rust bridge is the single source of truth for Windows input.
 *
 * The class shape (`ActionPerformer` with `click`, `drag`, `scroll`,
 * `typeText`, `pressKey`, `pageScroll`, `getWindows`, `focusWindow`)
 * is preserved verbatim so `src/server.ts` doesn't need any changes.
 */

import * as bridge from "./core-bridge.js";

/** Mirrors the legacy `WindowInfo` shape: `id` is a number. */
export interface WindowInfo {
  id: number;
  title: string;
  app: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export class ActionPerformer {
  /**
   * Click a mouse button at absolute screen coordinates.
   * `clicks > 1` is emulated client-side via repeated calls.
   */
  async click(x: number, y: number, button: "left" | "right" | "middle" = "left", clicks = 1): Promise<void> {
    return bridge.click(x, y, button, clicks);
  }

  /**
   * Smooth mouse drag.
   * NOTE: legacy signature is `(fromX, toX, fromY, toY)` — argument
   * order is `(x1, x2, y1, y2)`. We unpack to the more intuitive
   * `(fromX, fromY, toX, toY)` before calling the bridge.
   */
  async drag(fromX: number, toX: number, fromY: number, toY: number): Promise<void> {
    return bridge.drag(fromX, fromY, toX, toY);
  }

  /** Mouse-wheel scroll at the given screen position. */
  async scroll(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    return bridge.scroll(x, y, deltaX, deltaY);
  }

  /** Type a Unicode string into the focused control. */
  async typeText(text: string): Promise<void> {
    await bridge.typeText(text);
  }

  /**
   * Press a single key or a `cmd+shift+l`-style combo. The bridge
   * splits on `+` and maps aliases (e.g. `cmd` → `Meta`,
   * `escape` → `Escape`, `pgup` → `PageUp`).
   */
  async pressKey(key: string): Promise<void> {
    await bridge.pressKey(key);
  }

  /** Page-up / page-down by emitting PageUp/PageDown keypresses. */
  async pageScroll(direction: "up" | "down", pages = 1): Promise<void> {
    return bridge.pageScroll(direction, pages);
  }

  /** List all visible top-level windows. */
  async getWindows(): Promise<WindowInfo[]> {
    return bridge.enumerateWindows();
  }

  /** Focus / bring-to-front a window by its HWND. */
  async focusWindow(windowId: number): Promise<void> {
    await bridge.focusWindow(windowId);
  }
}
