/**
 * Entry point.
 *   node dist/index.js            -> stdio (Claude Desktop, Claude Code, Codex, Copilot, Cursor, ...)
 *   node dist/index.js --http     -> Streamable HTTP on PORT (default 3001), path /mcp
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import cors from "cors";
import express from "express";
import { BrowserFallback } from "./browser-fallback.js";
import { createServer, VERSION } from "./server.js";
import os from "node:os";
import { MemoryRepo, SketchStore } from "./store.js";

const here = path.dirname(fileURLToPath(import.meta.url));
// Works from dist/index.js and from src/main.ts (tsx).
const htmlPath =
  process.env.SKETCHPAD_HTML ??
  (path.basename(here) === "dist" ? path.join(here, "app.html") : path.join(here, "..", "dist", "app.html"));

let htmlCache: Promise<string> | undefined;
const loadHtml = () =>
  (htmlCache ??= fs.readFile(htmlPath, "utf8").catch((err) => {
    htmlCache = undefined;
    throw new Error(`Sketchpad UI not built (${htmlPath}). Run "pnpm build". ${String(err)}`);
  }));

const forceMode = process.env.SKETCHPAD_MODE === "app" || process.env.SKETCHPAD_MODE === "browser" ? process.env.SKETCHPAD_MODE : undefined;

/** Local sketches are mirrored to <tmp>/sketchpad-mcp so a restarted server still finds them. */
function tempFolderRepo(): MemoryRepo {
  const dir = path.join(os.tmpdir(), "sketchpad-mcp");
  const ready = fs.mkdir(dir, { recursive: true });
  return new MemoryRepo({
    read: async (id) => (await ready, fs.readFile(path.join(dir, `${id}.json`), "utf8")),
    write: async (id, json) => (await ready, fs.writeFile(path.join(dir, `${id}.json`), json)),
  });
}

async function startStdio() {
  const store = new SketchStore(tempFolderRepo());
  const fallback = new BrowserFallback(store, loadHtml);
  const server = createServer({ store, loadHtml, fallback, forceMode });
  await server.connect(new StdioServerTransport());
  console.error(`sketchpad-mcp ${VERSION} running on stdio`);
}

async function startHttp() {
  // Remote/hosted mode: clients connect over HTTPS and render the UI themselves; no browser fallback.
  const store = new SketchStore(new MemoryRepo());
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: "25mb" }));

  app.all("/mcp", async (req, res) => {
    const server = createServer({ store, loadHtml, forceMode: "app" });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("MCP error:", error);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });
  app.get("/", (_req, res) => {
    res.type("text").send(`sketchpad-mcp ${VERSION}. MCP endpoint: /mcp`);
  });

  const port = Number(process.env.PORT ?? 3001);
  app.listen(port, () => console.error(`sketchpad-mcp ${VERSION} listening on http://localhost:${port}/mcp`));
}

(process.argv.includes("--http") ? startHttp() : startStdio()).catch((err) => {
  console.error(err);
  process.exit(1);
});
