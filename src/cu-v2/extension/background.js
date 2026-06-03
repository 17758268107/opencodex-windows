// background.js — service worker (MV3, ES module).
// Bridges the Node host ↔ content scripts:
//   • Listens for commands from the native messaging host (opencodex.exe).
//   • Forwards "snapshot" / "act" requests to the active tab's content script.
//   • Streams replies back through the same native port.
//
// Wire format on the native port: one JSON message per line (NDJSON).
//   in:  { id, op: "snapshot" | "act", ...payload }
//   out: { id, ok, data | err }

const NATIVE_HOST = "com.opencodex.cu_v2";   // must match the host manifest name

let port = null;
function ensurePort() {
  if (port) return port;
  port = chrome.runtime.connectNative(NATIVE_HOST);
  port.onMessage.addListener(async (msg) => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab) return port.postMessage({ id: msg.id, ok: false, err: "no active tab" });
      const reply = await chrome.tabs.sendMessage(tab.id, {
        type: msg.op === "snapshot" ? "snapshot" : "act",
        cmd: msg
      });
      port.postMessage({ id: msg.id, ok: true, data: reply });
    } catch (e) {
      port.postMessage({ id: msg.id, ok: false, err: String(e) });
    }
  });
  port.onDisconnect.addListener(() => { port = null; });
  return port;
}
ensurePort();

// Optional: keyboard shortcut to install/ping the host.
chrome.commands?.onCommand?.addListener(async () => {
  const p = ensurePort();
  p.postMessage({ id: "ping", op: "ping" });
});
