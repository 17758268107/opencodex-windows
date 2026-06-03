/**
 * OpenCodex Computer-Use v2 — Plan A: Windows UI Automation (UIA) PoC
 *
 * Goal:  drop-in alternative to cu/actions.ts that does NOT inject OS-level
 *        input events. Instead, we walk the live UIA control tree of a
 *        foreground window, expose it as structured JSON, and let the agent
 *        decide. The same engine can drive controls via UIA InvokePattern /
 *        ValuePattern (no SendInput, no SetCursorPos).
 *
 * This file is a runnable PoC. It assumes Notepad is open. It:
 *   1. Spawns a PowerShell child that consumes the UIA COM API through
 *      C# P/Invoke (UIAutomationClient + UIAutomationTypes).
 *   2. Collects the visible control tree, focused control, and process name.
 *   3. Prints the JSON tree to stdout for the calling LLM.
 *
 * Replace the 30-line PowerShell body with a production UIA walker that
 * exposes the full tree (descendants, patterns, properties). The TS layer
 * stays the same: a pure async function returning JSON.
 */

import { spawnSync } from "node:child_process";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface UiaNode {
  name: string;
  controlType: string;
  automationId: string;
  className: string;
  value?: string;
  bounds?: { x: number; y: number; w: number; h: number };
  children: UiaNode[];
}

export interface UiaSnapshot {
  process: string;
  windowTitle: string;
  focused?: UiaNode;
  tree: UiaNode;
}

// ─── PowerShell: walk UIA tree of the foreground window ──────────
const POWERSHELL_BODY = String.raw`
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes

$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Window)
$top  = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)

if ($top -eq $null) {
  Write-Output '{"process":"","windowTitle":"","tree":{"name":"","controlType":"Window","automationId":"","className":"","children":[]}}'
  exit 0
}

function Get-CtName($ct) {
  return ($ct.ProgrammaticName -split '\.')[-1]
}

function Walk($e) {
  $node = [PSCustomObject]@{
    name         = $e.Current.Name
    controlType  = Get-CtName $e.Current.ControlType
    automationId = $e.Current.AutomationId
    className    = $e.Current.ClassName
    children     = @()
  }
  $kids = $e.FindAll(
    [System.Windows.Automation.TreeScope]::Children,
    [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($k in $kids) {
    $child = Walk $k
    if ($null -ne $child) { $node.children += $child }
  }
  return $node
}

# Resolve owning process via P/Invoke (GetWindowThreadProcessId).
$sig = @"
[DllImport("user32.dll")]
public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
"@
$t = Add-Type -MemberDefinition $sig -Name "UiaWin32" -Namespace "OpenCodex" -PassThru
$hwnd = $top.Current.NativeWindowHandle
$procId = 0
if ($hwnd -ne 0) {
  $pidOut = 0
  [void]$t::GetWindowThreadProcessId([IntPtr]$hwnd, [ref]$pidOut)
  $procId = $pidOut
}
$procName = ""
if ($procId -ne 0) {
  $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
  if ($proc) { $procName = $proc.ProcessName }
}

$tree = Walk $top
[PSCustomObject]@{
  process     = $procName
  windowTitle = $top.Current.Name
  tree        = $tree
} | ConvertTo-Json -Depth 20 -Compress
`;

export async function snapshotForeground(): Promise<UiaSnapshot> {
  const scriptPath = join(tmpdir(), `oc-uia-${Date.now()}.ps1`);
  try {
    writeFileSync(scriptPath, POWERSHELL_BODY, "utf-8");
    const r = spawnSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath,
    ], { timeout: 15000, encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 });
    if (r.status !== 0) {
      throw new Error(`UIA walker failed: ${(r.stderr || r.stdout || "").toString().trim()}`);
    }
    return JSON.parse(r.stdout.trim()) as UiaSnapshot;
  } finally {
    try { unlinkSync(scriptPath); } catch {}
  }
}

// ─── 50-line TS driver: list Notepad's menu / edit / button structure ─────
async function main() {
  console.log("[cu-v2/uia] snapshotting foreground window via UIA COM…");
  const snap = await snapshotForeground();
  console.log(`[cu-v2/uia] process=${snap.process} title="${snap.windowTitle}"`);

  // Flatten the tree so we can show counts per control type, like:
  //   Button x 3, Edit x 1, MenuItem x 12, …
  const counts: Record<string, number> = {};
  const walk = (n: UiaNode) => {
    counts[n.controlType] = (counts[n.controlType] || 0) + 1;
    for (const c of n.children) walk(c);
  };
  walk(snap.tree);

  console.log("[cu-v2/uia] control-type histogram:");
  for (const [k, v] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${k.padEnd(16)} ${v}`);
  }

  // Pretty-print first 8 named nodes so the human reviewer sees real labels.
  const named: UiaNode[] = [];
  const collect = (n: UiaNode) => {
    if (n.name) named.push(n);
    for (const c of n.children) collect(c);
  };
  collect(snap.tree);
  console.log("[cu-v2/uia] sample named controls:");
  for (const n of named.slice(0, 8)) {
    console.log(`  [${n.controlType}] "${n.name}" autoId=${n.automationId}`);
  }
}

if (process.argv[1] && import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}`) {
  main().catch((e) => {
    console.error("[cu-v2/uia] fatal:", e.message);
    process.exit(1);
  });
}
