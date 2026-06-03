// Focused integration smoke test for the bridge-backed CU layer.
// Exercises ScreenshotTaker + ActionPerformer in dry-run mode.

import { ScreenshotTaker } from "./dist/cu/screenshot.js";
import { ActionPerformer } from "./dist/cu/actions.js";

async function main() {
  console.log("[1] ScreenshotTaker.capture()");
  const shot = new ScreenshotTaker();
  const png = await shot.capture();
  console.log(`    → ${png.length} bytes PNG`);

  console.log("[2] ActionPerformer.getWindows()");
  const actor = new ActionPerformer();
  const wins = await actor.getWindows();
  console.log(`    → ${wins.length} visible windows`);
  for (const w of wins.slice(0, 3)) {
    console.log(`      [${w.app}] "${w.title}" id=${w.id} @ ${w.x},${w.y} ${w.width}x${w.height}`);
  }

  console.log("[3] ActionPerformer.focusWindow() (no-op on stale id, expect error)");
  try {
    await actor.focusWindow(0);
    console.log("    → ok (id was 0 but bridge returned without error?)");
  } catch (e) {
    console.log(`    → expected error: ${e.message.slice(0, 80)}`);
  }

  // Enable dry-run via setDryRun so the following calls don't actually
  // hit the desktop. The bridge respects the per-call dry_run flag
  // anyway, but this is the binding-level escape hatch.
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
