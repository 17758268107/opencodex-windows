// content.js — runs in every page (and every frame) on document_idle.
// Responsibilities:
//   1. Reply to "snapshot" requests with the page's accessibility tree,
//      active tab URL, frame id, and a flat ref→selector map.
//   2. Apply "click" / "type" / "scroll" commands coming from the SW,
//      targeting either a ref id (preferred) or screen coordinates.
//
// This script does NOT use chrome.* APIs — those live in the SW.

(function () {
  if (window.__opencodex_cu_v2_loaded__) return;
  window.__opencodex_cu_v2_loaded__ = true;

  // Stable id ↔ DOM node map; survives minor DOM changes for one snapshot.
  const refs = new Map();
  let nextRef = 1;

  function snapshot() {
    refs.clear();
    const visit = (node, out) => {
      if (!node) return;
      const el = node.nodeType === 1 ? node : null;
      if (el) {
        const role = el.getAttribute("role")
          || el.tagName.toLowerCase();
        const name = (el.getAttribute("aria-label")
          || el.textContent || "").trim().slice(0, 120);
        const ref = `r${nextRef++}`;
        refs.set(ref, el);
        out.push({ ref, role, name, tag: el.tagName.toLowerCase() });
      }
      for (const c of node.childNodes || []) visit(c, out);
    };
    const list = [];
    visit(document.body, list);
    return {
      url: location.href,
      title: document.title,
      frameId: window === window.top ? 0 : -1,
      nodes: list
    };
  }

  function act(cmd) {
    if (cmd.op === "click" && cmd.ref) {
      const el = refs.get(cmd.ref) || document.querySelector(cmd.ref);
      if (el) { el.click(); return { ok: true }; }
    }
    if (cmd.op === "type" && cmd.ref) {
      const el = refs.get(cmd.ref);
      if (el) { el.focus(); el.value = (el.value || "") + cmd.text; return { ok: true }; }
    }
    if (cmd.op === "scroll") { window.scrollBy(cmd.dx || 0, cmd.dy || 0); return { ok: true }; }
    return { ok: false, err: "unknown op" };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "snapshot") sendResponse(snapshot());
    else if (msg?.type === "act") sendResponse(act(msg.cmd));
    return true; // keep channel open for async response
  });
})();
