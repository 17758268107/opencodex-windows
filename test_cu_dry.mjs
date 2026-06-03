// Dry-run end-to-end test of all 8 input methods through the bridge.
// Uses the Rust bridge's own dry_run flag (passed per call) so we
// don't have to maintain a separate dry-run mode in TS.

import * as bridge from "./dist/cu/core-bridge.js";

async function main() {
  console.log("[bridge] setting process-wide dry-run ON (defensive)");
  await bridge.setDryRun(true);

  console.log("\n[1] mouseClick x3");
  for (let i = 0; i < 3; i++) {
    await bridge.click(100, 200, "left", 1);
  }
  console.log("    ok");

  console.log("[2] drag 100,100 → 500,500");
  await bridge.drag(100, 100, 500, 500);
  console.log("    ok");

  console.log("[3] scroll up 3 lines at center");
  await bridge.scroll(960, 540, 0, -3);
  console.log("    ok");

  console.log("[4] typeText('hello')");
  await bridge.typeText("hello");
  console.log("    ok");

  console.log("[5] pressKey('enter')");
  await bridge.pressKey("Enter");
  console.log("    ok");

  console.log("[6] pressKey('ctrl+shift+l')");
  await bridge.pressKey("ctrl+shift+l");
  console.log("    ok");

  console.log("[7] pressKey('cmd+a') (alias)");
  await bridge.pressKey("cmd+a");
  console.log("    ok");

  console.log("[8] pageScroll down 2 pages");
  await bridge.pageScroll("down", 2);
  console.log("    ok");

  console.log("[9] runCommand('cmd /c echo from bridge')");
  const r = await bridge.runCommand("cmd", ["/c", "echo from bridge"]);
  console.log(`    exit_code=${r.exit_code} stdout=${JSON.stringify(r.stdout)}`);

  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
