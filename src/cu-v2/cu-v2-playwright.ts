/**
 * OpenCodex Computer-Use v2 — Plan B: Playwright (browser) PoC
 *
 * 80% of Computer-Use tasks in the wild are "do something in a browser".
 * Playwright gives us a CDP-controlled Chromium with stable selectors,
 * accessibility-tree-based locators, and a no-input-injection click path.
 *
 * PoC:  launch chromium, navigate to example.com, then drive it BOTH ways
 *       (raw coordinates AND Playwright locator) so we can compare.
 * Run:   npx tsx src/cu-v2/cu-v2-playwright.ts
 */

import { chromium } from "playwright-core";

// The adapter that turns Codex's "computer" tool calls into Playwright ops.
// In production this is the entire cu-v2 surface for browser-bound tasks.
// Note: we use an explicit async init() instead of `= await …` in the field
// declaration, so `new BrowserDriver()` still returns a usable instance and
// awaiting init() is the caller's responsibility.
export class BrowserDriver {
  private browser!: import("playwright-core").Browser;
  private page!:    import("playwright-core").Page;

  async init() {
    this.browser = await chromium.launch({ headless: true });
    this.page    = await this.browser.newPage();
  }

  // Adapter entry: accept EITHER (x, y) coords OR a CSS/a11y selector.
  // We pick the branch based on which argument is populated.
  async click(target: { x?: number; y?: number; selector?: string }) {
    if (target.selector) {
      // Semantic click — much more robust to layout shifts.
      await this.page.locator(target.selector).first().click({ timeout: 5000 });
      return { mode: "selector", selector: target.selector };
    }
    if (typeof target.x === "number" && typeof target.y === "number") {
      // Coordinate click — fallback for raw screenshot-based models.
      await this.page.mouse.click(target.x, target.y);
      return { mode: "coords", x: target.x, y: target.y };
    }
    throw new Error("click(): need either {selector} or {x,y}");
  }

  async type(text: string) { await this.page.keyboard.type(text); }
  async url()              { return this.page.url(); }
  async close()            { await this.browser.close(); }
}

// ─── 50-line demonstration: coord click vs. selector click on the same UI ─
async function main() {
  const drv = new BrowserDriver();
  await drv.init();
  try {
    await drv["page"].goto("https://example.com", { waitUntil: "domcontentloaded" });

    console.log("[cu-v2/pw] method A: coordinate click on the 'More information…' link");
    // example.com's link is around (114, 240) on a default viewport
    const r1 = await drv.click({ x: 114, y: 240 });
    console.log("  →", r1);

    await drv["page"].goto("https://example.com", { waitUntil: "domcontentloaded" });

    console.log("[cu-v2/pw] method B: selector click on the same link");
    const r2 = await drv.click({ selector: 'a[href*="iana.org"]' });
    console.log("  →", r2);
    console.log("  → landed at:", await drv.url());

    // Bonus: dump a tiny a11y tree slice so callers can render a snapshot.
    const snap = await drv["page"].accessibility.snapshot({ interestingOnly: true });
    console.log("[cu-v2/pw] a11y root:", JSON.stringify(snap, null, 2).slice(0, 400));
  } finally {
    await drv.close();
  }
}

if (process.argv[1] && import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}`) {
  main().catch((e) => { console.error("[cu-v2/pw] fatal:", e.message); process.exit(1); });
}
