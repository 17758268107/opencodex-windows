/**
 * OpenCodex — Main Entrypoint (Windows)
 * Unifies the Model Context Protocol (MCP) Computer Use Tools
 * and the Responses HTTP Proxy Gateway.
 *
 * Windows rewrite notes:
 *   - Screenshot cache path is os.tmpdir()-based (was hardcoded /tmp/).
 *   - Logs database is still at %USERPROFILE%\.codex (cross-platform via os.homedir()).
 *   - The 'open' browser-launch line is commented out as on macOS to avoid
 *     spawning a tab on every restart.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, Tool } from "@modelcontextprotocol/sdk/types.js";

import { ProxyServer } from "./proxy/index.js";
import { ScreenshotTaker } from "./cu/screenshot.js";
import { ActionPerformer } from "./cu/actions.js";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";


const TOOLS: Tool[] = [
  {
    name: "screenshot",
    description: "Captures the current screen and returns a PNG file path. Vision models can read the image directly to identify element positions.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "click",
    description: "Clicks the mouse at screen coordinate (x, y). Replaces the accessibility-tree element_index approach.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        button: { type: "string", enum: ["left", "right"], default: "left" },
        clicks: { type: "number", default: 1 }
      },
      required: ["x", "y"]
    }
  },
  {
    name: "drag",
    description: "Drags from the start point to the end point. Useful for swipes, dragging files, selecting text, etc.",
    inputSchema: {
      type: "object",
      properties: {
        from_x: { type: "number" },
        from_y: { type: "number" },
        to_x: { type: "number" },
        to_y: { type: "number" }
      },
      required: ["from_x", "from_y", "to_x", "to_y"]
    }
  },
  {
    name: "scroll",
    description: "Mouse wheel scroll. Negative delta_y = scroll down, positive = up. Optionally specify the scroll position.",
    inputSchema: {
      type: "object",
      properties: {
        delta_x: { type: "number", default: 0 },
        delta_y: { type: "number", default: -3 },
        x: { type: "number", default: 0 },
        y: { type: "number", default: 0 }
      }
    }
  },
  {
    name: "page_scroll",
    description: "Whole-page scroll (PageDown/PageUp keystroke simulation).",
    inputSchema: {
      type: "object",
      properties: {
        direction: { type: "string", enum: ["down", "up"] },
        pages: { type: "number", default: 1 }
      },
      required: ["direction"]
    }
  },
  {
    name: "type_text",
    description: "Types text into the currently focused input field.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"]
    }
  },
  {
    name: "press_key",
    description: "Presses a keyboard shortcut. Examples: ctrl+l, Return, Tab, Escape, ctrl+shift+p, etc.",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string" } },
      required: ["key"]
    }
  },
  {
    name: "get_windows",
    description: "Lists all visible windows (ID, title, owning app, position, size).",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "focus_window",
    description: "Activates the window with the given ID. Use get_windows first to obtain the ID.",
    inputSchema: {
      type: "object",
      properties: { window_id: { type: "number" } },
      required: ["window_id"]
    }
  }
];

class OpenCodex {
  private mcp: Server;
  private proxy: ProxyServer;
  private screenshotTaker: ScreenshotTaker;
  private actionPerformer: ActionPerformer;

  constructor() {
    this.mcp = new Server({ name: "opencodex-windows", version: "1.0.0" }, { capabilities: { tools: {} } });
    this.screenshotTaker = new ScreenshotTaker();
    this.actionPerformer = new ActionPerformer();
    this.proxy = new ProxyServer();
    this.setupMcpHandlers();
  }

  private setupMcpHandlers() {
    this.mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

    this.mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
      const { name, arguments: args } = req.params;

      switch (name) {
        case "screenshot": {
          const png = await this.screenshotTaker.capture();
          // Cross-platform cache path. On Windows this resolves to %TEMP%\opencodex_screenshot.png
          const cachePath = path.join(os.tmpdir(), "opencodex_screenshot.png");
          fs.writeFileSync(cachePath, png);
          return {
            content: [
              { type: "text", text: `[OpenCodexScreenshotCached: ${cachePath}] Capture complete (${(png.length / 1024).toFixed(0)} KB)` }
            ]
          };
        }
        case "click": {
          const { x, y, button = "left", clicks = 1 } = args as any;
          await this.actionPerformer.click(x, y, button, clicks);
          return { content: [{ type: "text", text: `Clicked screen coordinate (${x}, ${y})` }] };
        }
        case "drag": {
          const { from_x, from_y, to_x, to_y } = args as any;
          await this.actionPerformer.drag(from_x, from_y, to_x, to_y);
          return { content: [{ type: "text", text: `Dragged from (${from_x}, ${from_y}) to (${to_x}, ${to_y})` }] };
        }
        case "scroll": {
          const { delta_x = 0, delta_y = -3, x = 0, y = 0 } = args as any;
          await this.actionPerformer.scroll(x, y, delta_x, delta_y);
          return { content: [{ type: "text", text: `Mouse-wheel scroll (dx=${delta_x}, dy=${delta_y}) done` }] };
        }
        case "page_scroll": {
          const { direction, pages = 1 } = args as any;
          await this.actionPerformer.pageScroll(direction, pages);
          return { content: [{ type: "text", text: `Page ${direction === "down" ? "down" : "up"} ${pages} time(s)` }] };
        }
        case "type_text": {
          const { text } = args as any;
          await this.actionPerformer.typeText(text);
          return { content: [{ type: "text", text: `Typed text (${text.length} chars)` }] };
        }
        case "press_key": {
          const { key } = args as any;
          await this.actionPerformer.pressKey(key);
          return { content: [{ type: "text", text: `Pressed: ${key}` }] };
        }
        case "get_windows": {
          const windows = await this.actionPerformer.getWindows();
          const lines = windows.map((w: any) => {
            return `  [${w.id}] ${w.app} - "${w.title}" (${w.x},${w.y}) ${w.width}x${w.height}`;
          });
          return { content: [{ type: "text", text: `Found ${windows.length} visible window(s):\n${lines.join("\n")}` }] };
        }
        case "focus_window": {
          const { window_id } = args as any;
          await this.actionPerformer.focusWindow(window_id);
          return { content: [{ type: "text", text: `Switched focus to window #${window_id}` }] };
        }
        default:
          throw new Error(`Unknown tool: ${name}`);
      }
    });
  }

  private checkAndCleanupLogsDatabase() {
    try {
      const homeDir = os.homedir();
      const logsPath = path.join(homeDir, ".codex", "logs_2.sqlite");
      if (fs.existsSync(logsPath)) {
        const stats = fs.statSync(logsPath);
        const sizeMB = stats.size / (1024 * 1024);
        console.log(`[OpenCodex] Checking logs_2.sqlite size: ${sizeMB.toFixed(2)} MB`);
        if (sizeMB > 150) {
          console.log(`[OpenCodex] logs_2.sqlite size (${sizeMB.toFixed(2)} MB) exceeds 150MB threshold. Initiating auto-cleanup...`);
          const filesToDelete = [
            logsPath,
            `${logsPath}-wal`,
            `${logsPath}-shm`
          ];
          for (const f of filesToDelete) {
            if (fs.existsSync(f)) {
              fs.unlinkSync(f);
            }
          }
          console.log("[OpenCodex] Auto-cleanup complete. logs_2.sqlite has been successfully reset!");
        }
      }
    } catch (err: any) {
      console.error(`[OpenCodex] Error during logs_2.sqlite auto-cleanup:`, err.message);
    }
  }

  async start() {
    this.checkAndCleanupLogsDatabase();
    this.proxy.start(8765);
    const url = "http://localhost:8765/dashboard";
    console.log(`[OpenCodex] Dashboard → ${url}`);
    // Commented out to prevent infinite browser tabs opening when MCP server restarts
    // try {
    //   execSync(`start "" "${url}"`, { timeout: 3000, shell: true });
    // } catch {}
    const transport = new StdioServerTransport();
    await this.mcp.connect(transport);
    console.log("[OpenCodex] MCP Server connected and ready.");
  }
}

new OpenCodex().start().catch((err) => {
  console.error("[OpenCodex] Failed to start:", err);
  process.exit(1);
});
