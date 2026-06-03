/**
 * opencodex-core — TypeScript glue around the Node binding.
 *
 * The Node binding (`core/node-binding/index.cjs`) exposes one Promise-
 * returning function per RPC method. This module:
 *   1. Re-exports the binding functions so callers can `import { … } from "./core-bridge.js"`
 *   2. Adapts the data shapes (e.g. string HWND → number) to match
 *      the existing `ScreenshotTaker` / `ActionPerformer` interface
 *      that `src/server.ts` already depends on.
 *   3. Defaults `dryRun` to `false` for callers in the MCP server
 *      path (PowerShell scripts were real-by-default; we keep that
 *      contract to avoid surprise).
 *
 * If the bridge binary is missing or fails to start, every function
 * throws a clear `Error` with the bridge path embedded so the MCP
 * caller can surface a meaningful error to the model.
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const binding = require("../../core/node-binding/index.cjs") as {
  ping: () => Promise<"pong">;
  screenshot: (region: { x: number; y: number; width: number; height: number } | null) => Promise<{ png: Buffer; width: number; height: number }>;
  enumerateWindows: () => Promise<Array<{ id: string; title: string; app: string; x: number; y: number; width: number; height: number }>>;
  setDryRun: (on: boolean) => Promise<{ ok: true; dry_run: boolean }>;
  focusWindow: (hwnd: string | number, opts?: { dryRun?: boolean }) => Promise<{ ok: true }>;
  mouseClick: (x: number, y: number, button?: "left" | "right" | "middle", opts?: { dryRun?: boolean }) => Promise<{ ok: true }>;
  mouseDrag: (fromX: number, fromY: number, toX: number, toY: number, opts?: { dryRun?: boolean }) => Promise<{ ok: true }>;
  mouseScroll: (x: number, y: number, dx?: number, dy?: number, opts?: { dryRun?: boolean }) => Promise<{ ok: true }>;
  keyboardType: (text: string, opts?: { dryRun?: boolean }) => Promise<{ ok: true; len: number }>;
  keyboardPress: (key: string, opts?: { dryRun?: boolean }) => Promise<{ ok: true }>;
  keyboardCombo: (keys: string[], opts?: { dryRun?: boolean }) => Promise<{ ok: true; n: number }>;
  runCommand: (cmd: string, args?: string[]) => Promise<{ ok: boolean; exit_code: number | null; stdout: string; stderr: string }>;
  bridge: { call(method: string, params?: object): Promise<unknown>; close(): Promise<void> };
  BRIDGE_PATH: string;
};

const {
  ping: _ping,
  screenshot: _screenshot,
  enumerateWindows: _enumerateWindows,
  setDryRun: _setDryRun,
  focusWindow: _focusWindow,
  mouseClick: _mouseClick,
  mouseDrag: _mouseDrag,
  mouseScroll: _mouseScroll,
  keyboardType: _keyboardType,
  keyboardPress: _keyboardPress,
  keyboardCombo: _keyboardCombo,
  runCommand: _runCommand,
  bridge: _bridge,
  BRIDGE_PATH,
} = binding;

/** Re-export the underlying bridge for advanced use (e.g. shutdown). */
export const bridge = _bridge;
export { BRIDGE_PATH };

/**
 * Health check.
 * @returns {Promise<"pong">}
 */
export async function ping(): Promise<"pong"> {
  return _ping();
}

/**
 * Toggle dry-run mode for the side-effecting input methods.
 * Defaults `dryRun=false` in this layer because the MCP server is
 * the real-thing path; the binding default is `true` to keep
 * casual use safe.
 */
export async function setDryRun(on: boolean): Promise<{ ok: true; dry_run: boolean }> {
  return _setDryRun(on);
}

/**
 * Capture a screenshot of the full virtual screen.
 * @returns {Promise<Buffer>} PNG-encoded image.
 */
export async function screenshot(): Promise<Buffer> {
  const { png } = await _screenshot(null);
  return png;
}

/**
 * List all visible top-level windows.
 * @returns {Promise<Array<{id:number,title:string,app:string,
 *          x:number,y:number,width:number,height:number}>>}
 */
export async function enumerateWindows(): Promise<Array<{
  id: number; title: string; app: string;
  x: number; y: number; width: number; height: number;
}>> {
  const raw = await _enumerateWindows();
  // The binding returns `id` as a string (HWND serialized), but the
  // legacy `ActionPerformer` surface expects a number. Convert
  // defensively; fall back to 0 if the string isn't a valid integer.
  return raw.map((w) => ({
    id: Number.isFinite(Number(w.id)) ? Number(w.id) : 0,
    title: w.title,
    app: w.app,
    x: w.x, y: w.y, width: w.width, height: w.height,
  }));
}

/**
 * Focus a window by its Win32 HWND (string or number).
 */
export async function focusWindow(hwnd: string | number): Promise<{ ok: true }> {
  return _focusWindow(hwnd, { dryRun: false });
}

/**
 * Click a mouse button at absolute screen coordinates. Supports
 * multi-click (the legacy `ActionPerformer` semantics).
 */
export async function click(
  x: number, y: number, button: "left" | "right" | "middle" = "left", clicks = 1,
): Promise<void> {
  for (let i = 0; i < clicks; i++) {
    await _mouseClick(x, y, button, { dryRun: false });
  }
}

/**
 * Smooth mouse drag from (fromX, fromY) to (toX, toY).
 *
 * NOTE: the legacy `ActionPerformer.drag` signature is
 * `(fromX, toX, fromY, toY)` — argument order is `(x1, x2, y1, y2)`.
 * This wrapper takes the more intuitive `(fromX, fromY, toX, toY)`
 * and the MCP `drag` handler in `server.ts` adapts accordingly.
 */
export async function drag(
  fromX: number, fromY: number, toX: number, toY: number,
): Promise<void> {
  await _mouseDrag(fromX, fromY, toX, toY, { dryRun: false });
}

/**
 * Mouse-wheel scroll at the given screen position.
 */
export async function scroll(
  x: number, y: number, dx: number, dy: number,
): Promise<void> {
  await _mouseScroll(x, y, dx, dy, { dryRun: false });
}

/**
 * Type a Unicode string into the focused control.
 */
export async function typeText(text: string): Promise<{ ok: true; len: number }> {
  return _keyboardType(text, { dryRun: false });
}

/**
 * Press a single named key, or a `cmd+shift+l` style combo.
 *
 * We split on `+`, lowercase, and map the parts to a `[modifiers…, main]`
 * array that the bridge accepts. Aliases:
 *   - `cmd` / `command` / `meta` / `super` / `win` → `Meta`
 *   - `escape` / `esc` → `Escape`
 *   - `return` → `Enter`
 *   - `pageup` / `pgup` → `PageUp`
 *   - `pagedown` / `pgdn` → `PageDown`
 *   - `control` → `Ctrl`
 *   - `option` → `Alt`
 */
export async function pressKey(key: string): Promise<{ ok: true } | { ok: true; n: number }> {
  const parts = key.split("+").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new Error("pressKey: empty key string");
  }
  if (parts.length === 1) {
    return _keyboardPress(normalizeKey(parts[0]), { dryRun: false });
  }
  const mapped = parts.map(normalizeKey);
  return _keyboardCombo(mapped, { dryRun: false });
}

const KEY_ALIASES: Record<string, string> = {
  esc: "Escape", escape: "Escape",
  enter: "Enter", return: "Enter",
  tab: "Tab",
  space: "Space",
  backspace: "Backspace", delete: "Delete", del: "Delete",
  home: "Home", end: "End",
  pageup: "PageUp", pgup: "PageUp",
  pagedown: "PageDown", pgdn: "PageDown",
  up: "Up", down: "Down", left: "Left", right: "Right",
  shift: "Shift",
  ctrl: "Ctrl", control: "Ctrl",
  alt: "Alt", option: "Alt",
  meta: "Meta", cmd: "Meta", command: "Meta", win: "Meta", super: "Meta",
  f1: "F1", f2: "F2", f3: "F3", f4: "F4",
  f5: "F5", f6: "F6", f7: "F7", f8: "F8",
  f9: "F9", f10: "F10", f11: "F11", f12: "F12",
};

function normalizeKey(s: string): string {
  // If the input is already a canonical form (starts with uppercase
  // and is in our KEY_ALIASES lookup or matches one of the named
  // keys), pass through.
  const lower = s.toLowerCase();
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower];
  // Otherwise assume it's a single character (the bridge accepts the
  // literal `l`, `5`, `+`, etc.).
  return s;
}

/**
 * Page-scroll: `direction` is "up" or "down", `pages` is how many
 * PageUp/PageDown keypresses to emit. Implemented in terms of
 * `keyboardPress` to keep this thin.
 */
export async function pageScroll(direction: "up" | "down", pages = 1): Promise<void> {
  const k = direction === "down" ? "PageDown" : "PageUp";
  for (let i = 0; i < pages; i++) {
    await _keyboardPress(k, { dryRun: false });
  }
}

/**
 * Run an external command and capture its output.
 */
export async function runCommand(
  cmd: string, args: string[] = [],
): Promise<{ ok: boolean; exit_code: number | null; stdout: string; stderr: string }> {
  return _runCommand(cmd, args);
}
