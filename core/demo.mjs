// End-to-end demo for the opencodex Rust core + UIA path.
//
// 1. Spawns the Rust bridge (or reuses one if already up), calls
//    `screenshot()` and saves the PNG to ./demo-screenshot.png.
// 2. Calls `enumerateWindows()` and prints the top 5 visible windows.
// 3. Exercises the interactive input methods in DRY-RUN mode
//    (`focusWindow` / `mouseClick` / `keyboardType` / `keyboardPress`)
//    so we verify the dispatcher round-trip without ever sending
//    a real input event.
// 4. Runs an external command through `runCommand`.
// 5. Switches to the UIA path (PowerShell + UIAutomationClient) and
//    prints a control-type histogram of the foreground window.
// 6. Cross-checks: the Rust `enumerateWindows` list should overlap
//    the UIA foreground window's title.
//
// Run with: `node --experimental-strip-types core/demo.mjs`

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const {
  ping,
  screenshot,
  enumerateWindows,
  setDryRun,
  focusWindow,
  mouseClick,
  keyboardType,
  keyboardPress,
  runCommand,
  BRIDGE_PATH,
} = require("./node-binding/index.cjs");

const __dirname = dirname(fileURLToPath(import.meta.url));

function header(title) {
  const bar = "─".repeat(Math.max(8, 60 - title.length));
  console.log(`\n── ${title} ${bar}`);
}

async function rustPath() {
  header("Path 1: Rust core (cdylib-free, stdio JSON-RPC)");
  console.log(`bridge: ${BRIDGE_PATH}`);

  const pong = await ping();
  console.log(`ping    : ${pong}`);

  const t0 = Date.now();
  const { png, width, height } = await screenshot(null);
  const tShot = Date.now() - t0;
  const out = join(__dirname, "..", "demo-screenshot.png");
  writeFileSync(out, png);
  console.log(`screenshot: ${width}x${height} PNG (${png.length} bytes, ${tShot} ms) → ${out}`);

  const t1 = Date.now();
  const windows = await enumerateWindows();
  const tEnum = Date.now() - t1;
  console.log(`windows  : ${windows.length} visible, returned in ${tEnum} ms`);
  console.log("top 5:");
  for (const w of windows.slice(0, 5)) {
    console.log(`  [${w.app || "?"}] "${w.title}" @ ${w.x},${w.y} ${w.width}x${w.height}`);
  }

  // Interactive input methods — dry-run only. We enable dry-run
  // first so nothing in this section actually moves the cursor or
  // types into the foreground window.
  header("Path 1b: input methods (DRY RUN)");
  await setDryRun(true);

  const fakeHwnd = windows[0]?.id || "0";
  console.log(`focusWindow(hwnd=${fakeHwnd}, dry)`);
  console.log("  →", await focusWindow(fakeHwnd, { dryRun: true }));

  console.log("mouseClick(960, 540, 'left', dry)");
  console.log("  →", await mouseClick(960, 540, "left", { dryRun: true }));

  console.log("mouseClick(960, 540, 'right', dry)");
  console.log("  →", await mouseClick(960, 540, "right", { dryRun: true }));

  console.log("keyboardType('hello from opencodex', dry)");
  console.log("  →", await keyboardType("hello from opencodex", { dryRun: true }));

  console.log("keyboardPress('Enter', dry)");
  console.log("  →", await keyboardPress("Enter", { dryRun: true }));

  console.log("keyboardPress('Tab', dry)");
  console.log("  →", await keyboardPress("Tab", { dryRun: true }));

  // runCommand is not affected by dry-run; it actually runs.
  header("Path 1c: runCommand (real)");
  const out2 = await runCommand("cmd", ["/c", "echo hello from opencodex"]);
  console.log("  exit_code:", out2.exit_code);
  console.log("  stdout   :", JSON.stringify(out2.stdout));

  await setDryRun(false);

  return windows;
}

async function uiaPath() {
  header("Path 2: UIA (PowerShell + UIAutomationClient)");
  // The PoC is in src/cu-v2/cu-v2-uia.ts. We import it via Node's
  // experimental TS support (run with --experimental-strip-types).
  let uiaMod;
  try {
    uiaMod = await import("../src/cu-v2/cu-v2-uia.ts");
  } catch (e) {
    console.log(`(UIA import failed: ${e.message})`);
    return null;
  }
  if (uiaMod && typeof uiaMod.snapshotForeground === "function") {
    try {
      const snap = await uiaMod.snapshotForeground();
      const counts = {};
      const walk = (n) => {
        counts[n.controlType] = (counts[n.controlType] || 0) + 1;
        for (const c of n.children) walk(c);
      };
      walk(snap.tree);
      console.log(`process: ${snap.process}    title: "${snap.windowTitle}"`);
      console.log("control-type histogram:");
      for (const [k, v] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
        console.log(`  ${k.padEnd(16)} ${v}`);
      }
      return { title: snap.windowTitle, app: snap.process };
    } catch (e) {
      console.log(`(UIA walker failed: ${e.message})`);
      return null;
    }
  }
  return null;
}

async function crossCheck(rustWindows, uiaForeground) {
  header("Cross-check");
  if (!uiaForeground) {
    console.log("(UIA path did not return a foreground title; skipping)");
    return;
  }
  const uiaTitle = uiaForeground.title?.toLowerCase() || "";
  const matches = rustWindows.filter((w) =>
    (w.title || "").toLowerCase().includes(uiaTitle.slice(0, 12)) ||
    uiaTitle.includes((w.title || "").toLowerCase().slice(0, 12))
  );
  console.log(`UIA foreground title: "${uiaForeground.title}"`);
  console.log(`Rust window list contains ${matches.length} windows whose title overlaps`);
  if (matches.length > 0) {
    console.log("matches:");
    for (const m of matches) {
      console.log(`  [${m.app || "?"}] "${m.title}"`);
    }
  }
}

async function main() {
  console.log("OpenCodex dual-path demo (Rust core + UIA)\n");
  try {
    const rustWindows = await rustPath();
    const uiaFg = await uiaPath();
    await crossCheck(rustWindows, uiaFg);
    console.log("\n✓ demo complete");
    console.log("  - PNG saved to: demo-screenshot.png");
    console.log("  - Top-5 visible windows printed above");
    console.log("  - Input methods exercised in DRY RUN");
    console.log("  - runCommand() actually ran cmd /c echo");
    console.log("  - UIA histogram printed above");
  } catch (err) {
    console.error("\n✗ demo failed:", err.message);
    process.exit(1);
  }
}

main();
