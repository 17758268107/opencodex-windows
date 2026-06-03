// opencodex-core — Node.js binding.
//
// Long-lived child process speaking newline-delimited JSON-RPC on stdio.
// One `core-bridge` process is reused for the whole Node lifetime; the
// Rust side stays alive waiting for the next request until stdin closes.
//
// Methods currently exposed:
//   ping()                       → "pong"
//   setDryRun(on)                → { ok, dry_run }    (process-wide toggle)
//   screenshot(region?)          → { png: Buffer, width, height }
//   enumerateWindows()           → WindowInfo[]
//   focusWindow(hwnd, opts)      → { ok }
//   mouseClick(x, y, btn?, opts) → { ok }
//   mouseDrag(fx,fy,tx,ty,opts)  → { ok }             (smooth ~20 steps)
//   mouseScroll(x,y,dx,dy,opts)  → { ok }             (lines; ×120 internally)
//   keyboardType(text, opts)     → { ok, len }
//   keyboardPress(key, opts)     → { ok }             (single key, no modifier)
//   keyboardCombo(keys, opts)    → { ok, n }          (e.g. Ctrl+Shift+L)
//   runCommand(cmd, args?)       → { ok, exit_code, stdout, stderr }
//
// The child process is spawned on first use and respawned transparently
// if it dies. A single in-flight request is supported per `enqueue()`
// call; concurrent callers are pipelined onto the bridge by the
// request-id mapping in `dispatcher`.

'use strict';

const { spawn } = require('node:child_process');
const { Buffer } = require('node:buffer');
const path = require('node:path');
const readline = require('node:readline');
const { EventEmitter } = require('node:events');

const BRIDGE_PATH =
  process.env.OPENCODEX_BRIDGE ||
  path.join(__dirname, '..', '..', 'target', 'debug',
    process.platform === 'win32' ? 'opencodex-core-bridge.exe' : 'opencodex-core-bridge');

class Bridge extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map(); // id → { resolve, reject }
    this.stdoutBuf = '';
    this.restartDelayMs = 250;
  }

  start() {
    if (this.proc) return;
    try {
      this.proc = spawn(BRIDGE_PATH, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      this.emit('error', err);
      return;
    }
    this.proc.stderr.on('data', (chunk) => {
      this.emit('stderr', chunk.toString('utf-8'));
    });
    this.proc.on('exit', (code, signal) => {
      this.emit('exit', { code, signal });
      // Reject any in-flight requests.
      for (const { reject } of this.pending.values()) {
        reject(new Error(`bridge exited (code=${code}, signal=${signal})`));
      }
      this.pending.clear();
      this.proc = null;
      // Auto-restart on unexpected exit.
      if (!this._closing) {
        setTimeout(() => this.start(), this.restartDelayMs);
      }
    });
    const rl = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => this._onLine(line));
  }

  _onLine(line) {
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); } catch (e) {
      this.emit('error', new Error(`bridge sent non-JSON: ${line}`));
      return;
    }
    if (msg.id == null) {
      // unsolicited message — log and move on
      this.emit('message', msg);
      return;
    }
    const waiter = this.pending.get(msg.id);
    if (!waiter) return;
    this.pending.delete(msg.id);
    if (msg.error) {
      const err = new Error(msg.error.message || 'bridge error');
      err.code = msg.error.code;
      waiter.reject(err);
    } else {
      waiter.resolve(msg.result);
    }
  }

  call(method, params = {}) {
    if (!this.proc) this.start();
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      const req = JSON.stringify({ id, method, params }) + '\n';
      this.proc.stdin.write(req, (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  async close() {
    this._closing = true;
    if (this.proc) {
      try {
        await this.call('shutdown');
      } catch {}
      try { this.proc.stdin.end(); } catch {}
      try { this.proc.kill(); } catch {}
    }
  }
}

const bridge = new Bridge();
bridge.start();

/**
 * Health check.
 * @returns {Promise<"pong">}
 */
async function ping() {
  return bridge.call('ping');
}

/**
 * Capture a screenshot.
 * @param {{x:number,y:number,width:number,height:number}|null} region
 * @returns {Promise<{png: Buffer, width: number, height: number}>}
 */
async function screenshot(region) {
  const params = region
    ? { x: region.x, y: region.y, width: region.width, height: region.height }
    : {};
  const res = await bridge.call('screenshot', params);
  return {
    png: Buffer.from(res.png_base64, 'base64'),
    width: res.width,
    height: res.height,
  };
}

/**
 * @returns {Promise<Array<{id:string,title:string,app:string,
 *                          x:number,y:number,width:number,height:number}>>}
 */
async function enumerateWindows() {
  const res = await bridge.call('enumerate_windows');
  return res.windows;
}

/**
 * Toggle dry-run mode for the side-effecting input methods
 * (`focusWindow`, `mouseClick`, `keyboardType`, `keyboardPress`).
 * While enabled, those methods log the would-be action to stderr
 * and return `{ok: true}` without ever calling SendInput.
 *
 * @param {boolean} on
 * @returns {Promise<{ok: true, dry_run: boolean}>}
 */
async function setDryRun(on) {
  return bridge.call('set_dry_run', { on: !!on });
}

/**
 * Focus / bring to front a window by its Win32 HWND (decimal or hex).
 *
 * @param {string|number} hwnd
 * @param {{dryRun?: boolean}} [opts]
 * @returns {Promise<{ok: true}>}
 */
async function focusWindow(hwnd, opts = {}) {
  return bridge.call('focus_window', {
    hwnd: String(hwnd),
    dry_run: opts.dryRun !== false,
  });
}

/**
 * Click a mouse button at absolute screen coordinates.
 *
 * @param {number} x
 * @param {number} y
 * @param {'left'|'right'|'middle'} [button='left']
 * @param {{dryRun?: boolean}} [opts]
 * @returns {Promise<{ok: true}>}
 */
async function mouseClick(x, y, button = 'left', opts = {}) {
  return bridge.call('mouse_click', {
    x, y, button,
    dry_run: opts.dryRun !== false,
  });
}

/**
 * Type a Unicode string into the focused control.
 *
 * @param {string} text
 * @param {{dryRun?: boolean}} [opts]
 * @returns {Promise<{ok: true, len: number}>}
 */
async function keyboardType(text, opts = {}) {
  return bridge.call('keyboard_type', {
    text,
    dry_run: opts.dryRun !== false,
  });
}

/**
 * Press and release a single named key.
 *
 * @param {'Enter'|'Escape'|'Backspace'|'Tab'|'Space'|'Delete'|
 *        'Home'|'End'|'PageUp'|'PageDown'|'Up'|'Down'|'Left'|'Right'|
 *        'Shift'|'Ctrl'|'Alt'|'Meta'|
 *        'F1'|'F2'|'F3'|'F4'|'F5'|'F6'|'F7'|'F8'|'F9'|'F10'|'F11'|'F12'} key
 * @param {{dryRun?: boolean}} [opts]
 * @returns {Promise<{ok: true}>}
 */
async function keyboardPress(key, opts = {}) {
  return bridge.call('keyboard_press', {
    key,
    dry_run: opts.dryRun !== false,
  });
}

/**
 * Press a modifier-held combo, e.g. `Ctrl+Shift+L` →
 * `['Ctrl', 'Shift', 'l']`. The last element is the "main" key that
 * gets tapped; all preceding entries are modifiers held down while
 * the main key is tapped, then released in reverse order.
 *
 * Single-character keys go through the VK (virtual-key) path, so
 * any ASCII letter / digit / common symbol is supported.
 *
 * @param {string[]} keys
 * @param {{dryRun?: boolean}} [opts]
 * @returns {Promise<{ok: true, n: number}>}
 */
async function keyboardCombo(keys, opts = {}) {
  return bridge.call('keyboard_combo', {
    keys,
    dry_run: opts.dryRun !== false,
  });
}

/**
 * Smooth mouse drag: move to (fromX, fromY), press left, interpolate
 * ~20 intermediate positions to (toX, toY), then release.
 *
 * @param {number} fromX
 * @param {number} fromY
 * @param {number} toX
 * @param {number} toY
 * @param {{dryRun?: boolean}} [opts]
 * @returns {Promise<{ok: true}>}
 */
async function mouseDrag(fromX, fromY, toX, toY, opts = {}) {
  return bridge.call('mouse_drag', {
    from_x: fromX, from_y: fromY, to_x: toX, to_y: toY,
    dry_run: opts.dryRun !== false,
  });
}

/**
 * Mouse-wheel scroll at the given screen position. `dx` and `dy` are
 * in "lines" (1 notch = 1 line = 120 WHEEL_DELTA internally).
 * Negative `dy` = scroll down.
 *
 * @param {number} x
 * @param {number} y
 * @param {number} [dx=0]
 * @param {number} [dy=0]
 * @param {{dryRun?: boolean}} [opts]
 * @returns {Promise<{ok: true}>}
 */
async function mouseScroll(x, y, dx = 0, dy = 0, opts = {}) {
  return bridge.call('mouse_scroll', {
    x, y, dx, dy,
    dry_run: opts.dryRun !== false,
  });
}

/**
 * Run an external command and capture its output.
 *
 * @param {string} cmd
 * @param {string[]} [args=[]]
 * @returns {Promise<{ok: boolean, exit_code: number|null,
 *                    stdout: string, stderr: string}>}
 */
async function runCommand(cmd, args = []) {
  return bridge.call('run_command', { cmd, args });
}

module.exports = {
  bridge,
  ping,
  screenshot,
  enumerateWindows,
  setDryRun,
  focusWindow,
  mouseClick,
  mouseDrag,
  mouseScroll,
  keyboardType,
  keyboardPress,
  keyboardCombo,
  runCommand,
  BRIDGE_PATH,
};
