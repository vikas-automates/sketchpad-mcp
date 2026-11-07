/**
 * Cloudflare Workers entry: the hosted sketchpad for claude.ai, the Claude mobile apps, and any
 * remote MCP client. Same tools as the local server; sketches live in Durable Objects.
 *   Endpoint: https://<worker>.<subdomain>.workers.dev/mcp
 */
import { DurableObject } from "cloudflare:workers";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm";
import html from "./ui-html.generated.js";
import { drawOnSketch, type DrawRequest, type DrawResponse } from "../drawing/service.js";
import { createPngRenderer } from "../render/png.js";
import { createServer, VERSION } from "../server.js";
import type { StoredSketch } from "../shared.js";
import { SketchStore, type SketchRepo } from "../store.js";

const renderPng = createPngRenderer(async () => resvgWasm);

interface Env {
  SKETCHES: DurableObjectNamespace<SketchObject>;
}

/** Sketches are deleted this long after their last change. */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Durable Object values are limited to ~2 MB, so large strings are stored in chunks. */
const CHUNK = 1_000_000;

/** One Durable Object per sketch: strongly consistent, and no database to set up. */
export class SketchObject extends DurableObject<Env> {
  async load(): Promise<StoredSketch | undefined> {
    const meta = await this.ctx.storage.get<StoredSketch>("meta");
    if (!meta) return undefined;
    const png = await this.getBig("png");
    const elements = await this.getBig("elements");
    return { ...meta, ...(png ? { png } : {}), ...(elements ? { elements: JSON.parse(elements) } : {}) };
  }

  async save(sketch: StoredSketch): Promise<void> {
    const { png, elements, ...meta } = sketch;
    await this.ctx.storage.put("meta", meta);
    await this.putBig("png", png);
    await this.putBig("elements", elements ? JSON.stringify(elements) : undefined);
    await this.ctx.storage.setAlarm(Date.now() + RETENTION_MS);
  }

  /** draw_sketch runs here, next to the data: layout, rendering and the save are one step. */
  async draw(req: DrawRequest): Promise<DrawResponse | undefined> {
    const store = new SketchStore({ load: () => this.load(), save: (sketch) => this.save(sketch) });
    return drawOnSketch(store, req, renderPng);
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  private async putBig(key: string, value: string | undefined) {
    const old = (await this.ctx.storage.get<number>(`${key}:n`)) ?? 0;
    const parts: string[] = [];
    for (let i = 0; value && i < value.length; i += CHUNK) parts.push(value.slice(i, i + CHUNK));
    for (let i = 0; i < parts.length; i++) await this.ctx.storage.put(`${key}:${i}`, parts[i]);
    for (let i = parts.length; i < old; i++) await this.ctx.storage.delete(`${key}:${i}`);
    await this.ctx.storage.put(`${key}:n`, parts.length);
  }

  private async getBig(key: string): Promise<string | undefined> {
    const n = (await this.ctx.storage.get<number>(`${key}:n`)) ?? 0;
    if (!n) return undefined;
    const parts: string[] = [];
    for (let i = 0; i < n; i++) parts.push((await this.ctx.storage.get<string>(`${key}:${i}`)) ?? "");
    return parts.join("");
  }
}

// Claude connects server-to-server; CORS only matters for browser-based MCP clients and tests.
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, accept, authorization, mcp-session-id, mcp-protocol-version, last-event-id",
  "access-control-expose-headers": "mcp-session-id",
};

function withCors(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
  return out;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (url.pathname === "/" || url.pathname === "") {
      return new Response(`sketchpad-mcp ${VERSION}\nAdd this URL as a custom connector in Claude: ${url.origin}/mcp\n`, {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });

    const stub = (id: string) => env.SKETCHES.get(env.SKETCHES.idFromName(id));
    const repo: SketchRepo = {
      load: (id) => stub(id).load() as Promise<StoredSketch | undefined>,
      save: (sketch) => stub(sketch.id).save(sketch),
    };
    // Stateless: a fresh server + transport per request; state lives in the Durable Objects.
    const server = createServer({
      store: new SketchStore(repo),
      loadHtml: async () => html,
      forceMode: "app",
      draw: (req) => stub(req.sketchId).draw(req) as Promise<DrawResponse | undefined>,
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return withCors(await transport.handleRequest(request));
  },
} satisfies ExportedHandler<Env>;
