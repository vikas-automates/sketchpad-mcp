import { spawn } from "node:child_process";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import type { BrowserConfig, SubmitPayload } from "./shared.js";
import type { SketchStore } from "./store.js";

/**
 * For MCP clients that cannot show UI inside the chat (Claude Code, Codex CLI,
 * Copilot CLI, Gemini CLI, ...): serve the same sketchpad page on localhost and
 * open it in the user's browser.
 *
 * Bound to 127.0.0.1 only, on a random port, and every request must carry a
 * random per-process token, so other sites and machines cannot read or write sketches.
 */
export class BrowserFallback {
  private baseUrl: Promise<string> | undefined;
  private readonly token = crypto.randomBytes(16).toString("hex");

  constructor(
    private readonly store: SketchStore,
    private readonly loadHtml: () => Promise<string>,
  ) {}

  /** Opens the sketchpad page in the browser and returns a sentence for the model. */
  async open(sketchId: string, view: BrowserConfig["view"]): Promise<string> {
    const url = await this.urlFor(sketchId, view);
    return openInBrowser(url)
      ? `Opened in the user's browser. If nothing appeared, give them this link: ${url}`
      : `Ask the user to open this link: ${url}`;
  }

  /** Starts the local server (once) and returns the page URL for a sketch. */
  async urlFor(sketchId: string, view: BrowserConfig["view"]): Promise<string> {
    this.baseUrl ??= this.start();
    return `${await this.baseUrl}/sketch/${sketchId}?view=${view}&token=${this.token}`;
  }

  private start(): Promise<string> {
    const app = express();
    app.use(express.json({ limit: "25mb" }));

    const authorized = (req: express.Request) =>
      req.query.token === this.token || req.get("x-sketchpad-token") === this.token;

    app.get("/sketch/:id", async (req, res) => {
      if (!authorized(req)) return void res.status(403).send("Missing or wrong token.");
      const sketch = await this.store.get(req.params.id);
      if (!sketch) return void res.status(404).send("Unknown sketch.");
      const config: BrowserConfig = {
        sketchId: sketch.id,
        token: this.token,
        view: req.query.view === "review" ? "review" : "draw",
      };
      const html = await this.loadHtml();
      // JSON.stringify output is safe inside <script> once "<" is escaped.
      const inject = `<script>window.__SKETCHPAD__=${JSON.stringify(config).replace(/</g, "\\u003c")}</script>`;
      res.type("html").send(html.replace("<head>", `<head>${inject}`));
    });

    app.get("/api/sketches/:id", async (req, res) => {
      if (!authorized(req)) return void res.status(403).json({ error: "forbidden" });
      const sketch = await this.store.get(req.params.id);
      if (!sketch) return void res.status(404).json({ error: "not found" });
      res.json(sketch);
    });

    app.post("/api/sketches/:id", async (req, res) => {
      if (!authorized(req)) return void res.status(403).json({ error: "forbidden" });
      const body = req.body as Partial<SubmitPayload>;
      if (!Array.isArray(body.elements) || typeof body.png !== "string" || typeof body.summary !== "string" || !body.graph) {
        return void res.status(400).json({ error: "elements, png, summary and graph are required" });
      }
      const updated = await this.store.submit(req.params.id, body as SubmitPayload);
      if (!updated) return void res.status(404).json({ error: "not found" });
      res.json({ ok: true, version: updated.version });
    });

    app.post("/api/sketches/:id/snapshot", async (req, res) => {
      if (!authorized(req)) return void res.status(403).json({ error: "forbidden" });
      const { version, png } = req.body as { version?: number; png?: string };
      if (typeof version !== "number" || typeof png !== "string") return void res.status(400).json({ error: "version and png are required" });
      res.json({ stored: await this.store.snapshot(req.params.id, version, png) });
    });

    return new Promise((resolve, reject) => {
      const server = app.listen(Number(process.env.SKETCHPAD_PORT ?? 0), "127.0.0.1", () => {
        const { port } = server.address() as AddressInfo;
        resolve(`http://127.0.0.1:${port}`);
      });
      server.on("error", reject);
      // Do not keep the process alive just for this server; the MCP transport owns the lifetime.
      server.unref();
    });
  }
}

/** Best-effort: open a URL in the default browser. Returns false if that is not possible. */
export function openInBrowser(url: string): boolean {
  if (process.env.SKETCHPAD_NO_BROWSER === "1") return false;
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
