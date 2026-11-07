import {
  getUiCapability,
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ReadResourceResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { clearDrawn } from "./drawing/draw.js";
import { diagramSchema, drawSketchShape } from "./drawing/schema.js";
import { drawOnSketch, type DrawRequest, type DrawResponse, type PngRenderer } from "./drawing/service.js";
import { DRAW_NODE_KINDS, type DrawInput, type El } from "./drawing/types.js";
import { describeChanges, diffSnapshots, graphFromElements, toSummary, type DrawElement } from "./serializer/index.js";
import { UI_RESOURCE_URI, type StoredSketch, type SubmitPayload } from "./shared.js";
import type { SketchStore } from "./store.js";

export const VERSION = "0.4.0";

const MAX_PAYLOAD_BYTES = 20 * 1024 * 1024;

const INSTRUCTIONS = `Sketchpad is a shared canvas for diagrams: the user can draw, and so can you.
- You can draw complete diagrams yourself with draw_sketch (architecture, data flow, pipelines): one call, auto layout, ids you choose. Check the returned warnings and PNG, then fix things with mode "patch" using the same ids.
- Call open_sketchpad when the user wants to sketch/draw/whiteboard themselves (pass "initial" to open it with your diagram already drawn).
- A sketch the user sends arrives as a structured summary (components, boundaries, connections with ids, Mermaid) plus an image when the client supports it. Parts you drew keep your ids and are marked [by AI].
- get_sketch with afterVersion = the version you drew returns exactly what the user changed since (moved, renamed, added, removed).
- To give feedback on the user's own drawing, use annotate_sketch (sticky notes and dashed suggestions).`;

const DRAW_DESCRIPTION = `Draw a complete diagram (architecture, data flow, pipeline, any boxes-and-arrows) onto a live sketch in one call. You can draw complete diagrams yourself with draw_sketch; use ids you choose; check warnings and the returned PNG, then patch.
- Omit sketchId to create a new sketch (it opens in the chat, already drawn). Pass sketchId to change one; no user action is needed between calls.
- layout "auto" (default): you give no coordinates; boxes are sized to fit their text, laid out in layers (direction LR or TB), groups become containers, and edges are routed with right angles around nodes (edges into the same node share a trunk).
- mode "replace" redraws your whole diagram; mode "patch" (default with sketchId) adds/updates by id and removes ids in "remove"; everything else, including the user's edits, stays where it is.
- Ids: nodes and groups share one namespace; edges default to "from->to". Edges may connect groups too.
- The whole call is validated first: any problem (unknown id, duplicate, label too long, missing x/y with layout manual) rejects it with a precise error and draws nothing.
- Returns sketchId, version, warnings[] (overlaps, edges through nodes, label clashes, far-away nodes, each with ids), an index [{id, kind, x, y, w, h}] for precise follow-up patches, and a PNG of the result.
Example: {"title":"Checkout","direction":"LR","groups":[{"id":"backend","label":"Backend","children":["api","db"]}],
 "nodes":[{"id":"web","label":"Web app","kind":"client"},{"id":"api","label":"API","sublabel":"Node.js"},{"id":"db","label":"Orders DB","kind":"database"}],
 "edges":[{"from":"web","to":"api","label":"HTTPS"},{"from":"api","to":"db"}]}
The drawing is a new version: to wait for the user's edits, call get_sketch with afterVersion set to it.`;

export interface ServerOptions {
  store: SketchStore;
  /** Returns the built sketchpad HTML (dist/app.html). */
  loadHtml: () => Promise<string>;
  /**
   * Present only for local servers: opens the sketchpad in the user's browser when the client
   * cannot render MCP Apps UI, and returns a sentence telling the model how to reach it.
   */
  fallback?: { open(sketchId: string, view: "draw" | "review"): Promise<string> };
  /** Overrides automatic detection (env SKETCHPAD_MODE). */
  forceMode?: "app" | "browser";
  /** Renders a PNG of a drawing (resvg); without it draw_sketch returns no image. */
  renderPng?: PngRenderer;
  /** Runs a draw_sketch call somewhere else (the sketch's Durable Object on Cloudflare). */
  draw?: (req: DrawRequest) => Promise<DrawResponse | undefined>;
}

const text = (t: string, isError = false): CallToolResult => ({
  content: [{ type: "text", text: t }],
  ...(isError ? { isError: true } : {}),
});

/** Positions of the parts of a sketch, for precise follow-up patches. */
function positionsOf(sketch: StoredSketch): string {
  const snap = sketch.snapshots?.find((s) => s.version === sketch.version);
  if (!snap) return "";
  const rows = Object.values(snap.items)
    .filter((i) => i.type !== "edge")
    .map((i) => `${i.id} ${i.type === "group" ? "group" : (i.kind ?? "box")} ${i.x},${i.y} ${i.w}x${i.h}${i.origin === "user" ? " (user's)" : ""}`);
  return rows.length ? `## Positions (id kind x,y wxh)\n${rows.join("\n")}\n\n` : "";
}

function sketchForModel(sketch: StoredSketch, afterVersion = 0): CallToolResult {
  const content: CallToolResult["content"] = [];
  // Older sketches have no pngVersion; their PNG always matches.
  const imageCurrent = sketch.png && (sketch.pngVersion === undefined || sketch.pngVersion === sketch.version);
  if (imageCurrent) content.push({ type: "image", data: sketch.png!, mimeType: "image/png" });
  const byAi = sketch.lastChangedBy === "ai";
  const before = afterVersion > 0 ? sketch.snapshots?.find((s) => s.version === afterVersion) : undefined;
  const now = sketch.snapshots?.find((s) => s.version === sketch.version);
  const changes = before && now ? diffSnapshots(before, now) : undefined;
  const diffText = changes
    ? `## Changes since version ${afterVersion} (${changes.length})\n${describeChanges(changes)}\n\n`
    : afterVersion > 0
      ? `(No record of version ${afterVersion} to compare with; the full sketch follows.)\n\n`
      : "";
  content.push({
    type: "text",
    text:
      `sketchId: ${sketch.id} (version ${sketch.version}, last changed by ${byAi ? "you (the AI)" : "the user"})\n\n` +
      diffText +
      `${sketch.summary ?? "(no summary)"}\n\n` +
      positionsOf(sketch) +
      (imageCurrent ? "" : "(No image of this version yet: the canvas renders it when opened. The structure above is exact.)\n\n") +
      (byAi
        ? `This version is your own drawing. To wait for the user's changes, call get_sketch with afterVersion ${sketch.version}.`
        : `Next: respond to the user. To change parts you drew, use draw_sketch (mode "patch", same ids). ` +
          `To mark up their own drawing, call annotate_sketch with sketchId "${sketch.id}" and refer to parts by id or label.`),
  });
  return { content, structuredContent: { sketchId: sketch.id, version: sketch.version, lastChangedBy: sketch.lastChangedBy ?? null, ...(changes ? { changes } : {}) } };
}

/** The tool result of a successful draw: image + compact JSON (+ how to continue). */
function drawResult(sketchId: string, res: Extract<DrawResponse, { ok: true }>, next: string): CallToolResult {
  const report = {
    sketchId,
    version: res.version,
    nodeCount: res.nodeCount,
    edgeCount: res.edgeCount,
    groupCount: res.groupCount,
    created: res.created.length,
    updated: res.updated,
    removed: res.removed,
    warnings: res.warnings,
    index: res.index,
  };
  return {
    content: [
      ...(res.png ? [{ type: "image" as const, data: res.png, mimeType: "image/png" }] : []),
      { type: "text", text: JSON.stringify(report) },
      {
        type: "text",
        text:
          (res.warnings.length
            ? `${res.warnings.length} warning(s): look at them and the image, then fix with mode "patch" (same ids). `
            : "No layout problems found. ") + next,
      },
    ],
    structuredContent: { ...report, view: "draw" },
  };
}

const rejected = (errors: string[]) =>
  text(`Rejected: nothing was drawn. Fix these and call again:\n${errors.map((e) => `- ${e}`).join("\n")}`, true);

export function createServer(options: ServerOptions): McpServer {
  const { store, loadHtml, fallback, forceMode } = options;
  const server = new McpServer({ name: "sketchpad", title: "Sketchpad", version: VERSION }, { instructions: INSTRUCTIONS });

  /** True when the sketchpad has to open in a browser tab instead of inside the chat. */
  const useBrowser = (): boolean => {
    if (forceMode) return forceMode === "browser" && Boolean(fallback);
    if (!fallback) return false;
    const ui = getUiCapability(server.server.getClientCapabilities());
    return !ui?.mimeTypes?.includes(RESOURCE_MIME_TYPE);
  };

  const openFallback = (sketchId: string, view: "draw" | "review") => fallback!.open(sketchId, view);

  const runDraw = options.draw ?? ((req: DrawRequest) => drawOnSketch(store, req, options.renderPng));

  registerAppTool(
    server,
    "open_sketchpad",
    {
      title: "Open sketchpad",
      description:
        "Open a sketchpad where the user can draw (system design, architecture, flow, mental model) and send the drawing back to you. " +
        "Use when the user asks to sketch/draw/whiteboard or accepts your offer to. " +
        'Optionally pass "initial" (the same fields as draw_sketch) to open it with your diagram already drawn for them to edit. ' +
        "After calling it, stop and wait for the user.",
      inputSchema: {
        title: z.string().max(80).optional().describe("Short title, e.g. 'URL shortener design'."),
        prompt: z
          .string()
          .max(200)
          .optional()
          .describe("One-line instruction shown above the canvas, e.g. 'Draw how a request flows from the user to the database'."),
        initial: diagramSchema.optional().describe("A diagram to open pre-drawn: same fields as draw_sketch (nodes, edges, groups, layout, direction)."),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_RESOURCE_URI } },
    },
    async ({ title, prompt, initial }): Promise<CallToolResult> => {
      let sketch = await store.create(title?.trim() || "Sketch", prompt?.trim() || undefined);
      let drawn = "";
      let image: CallToolResult["content"] = [];
      if (initial && (initial.nodes?.length || initial.groups?.length || initial.edges?.length)) {
        const res = await runDraw({ sketchId: sketch.id, input: { ...initial, mode: "replace" } as DrawInput, image: true });
        if (res && !res.ok) return rejected(res.errors);
        if (res?.ok) {
          sketch = (await store.get(sketch.id))!;
          image = res.png ? [{ type: "image", data: res.png, mimeType: "image/png" }] : [];
          drawn =
            ` It opens with your diagram (version ${res.version}: ${res.nodeCount} nodes, ${res.edgeCount} edges).` +
            (res.warnings.length ? ` Warnings: ${res.warnings.map((w) => w.message).join(" ")}` : "");
        }
      }
      const structuredContent = { sketchId: sketch.id, view: "draw" };

      if (useBrowser()) {
        const how = await openFallback(sketch.id, "draw");
        return {
          content: [
            ...image,
            {
              type: "text",
              text:
                `Sketchpad opened (sketchId: ${sketch.id}).${drawn} ${how}\n` +
                `Next: tell the user to draw and press "Send sketch", then call get_sketch with sketchId "${sketch.id}"` +
                `${sketch.version ? ` and afterVersion ${sketch.version}` : ""}. It waits for the drawing; if it returns "pending", call it again.`,
            },
          ],
          structuredContent,
        };
      }
      return {
        content: [
          ...image,
          {
            type: "text",
            text:
              `The sketchpad is open in the chat (sketchId: ${sketch.id}).${drawn} The user's drawing will arrive as their next message, ` +
              `so do not call get_sketch now. End your turn with one short sentence inviting them to draw (or edit) and press "Send sketch".`,
          },
        ],
        structuredContent,
      };
    },
  );

  server.registerTool(
    "get_sketch",
    {
      title: "Get sketch",
      description:
        "Get the latest version of a sketch, drawn by the user or by you: a structured summary (components, boundaries, connections with ids; " +
        "parts you drew keep your draw_sketch ids and are marked [by AI]), positions, Mermaid, and an image when one exists. " +
        "With afterVersion it waits up to waitSeconds for a newer version and lists exactly what changed since afterVersion " +
        "(moved, relabeled, added, removed, with ids).",
      inputSchema: {
        sketchId: z.string().describe("The sketchId returned by open_sketchpad or draw_sketch."),
        waitSeconds: z.number().int().min(0).max(600).default(50).describe("How long to wait for a newer version (default 50)."),
        afterVersion: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Only return a version newer than this, and list the changes since it (use the version your draw_sketch returned)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ sketchId, waitSeconds, afterVersion }): Promise<CallToolResult> => {
      if (!(await store.get(sketchId))) return text(`Unknown sketchId "${sketchId}". Call open_sketchpad or draw_sketch first.`, true);
      const sketch = await store.waitForSubmission(sketchId, afterVersion, waitSeconds * 1000);
      if (!sketch) {
        return text(
          `pending: no version newer than ${afterVersion} yet (the user has not sent the sketch). Call get_sketch again with sketchId "${sketchId}" to keep waiting, ` +
            `or end your turn and ask them to tell you when they have pressed "Send sketch".`,
        );
      }
      return sketchForModel(sketch, afterVersion);
    },
  );

  const ref = z.string().max(120);
  registerAppTool(
    server,
    "annotate_sketch",
    {
      title: "Annotate sketch",
      description:
        "Draw your feedback onto the user's submitted sketch: sticky notes pinned to parts of it, plus suggested components and connections " +
        "(drawn dashed so the user can keep or delete them and send a revised version). Refer to parts by id from the summary (n1, g1, e1, or your own ids) or by label. " +
        "Keep it focused: the points that matter most. To draw or change a whole diagram yourself, use draw_sketch instead.",
      inputSchema: {
        sketchId: z.string(),
        summary: z.string().max(400).optional().describe("One or two sentences of overall feedback, shown above the drawing."),
        notes: z
          .array(
            z.object({
              target: ref.optional().describe("Id (n1, g1, e1) or label to pin the note to. Omit for a general note."),
              text: z.string().max(280),
              severity: z.enum(["issue", "suggestion", "question", "praise"]).optional(),
            }),
          )
          .max(20)
          .default([]),
        addNodes: z
          .array(
            z.object({
              label: z.string().max(200),
              kind: z.enum(DRAW_NODE_KINDS).optional(),
              near: ref.optional().describe("Id or label of the component to place it next to."),
              x: z.number().finite().optional().describe("Explicit top-left position (with y); overrides near."),
              y: z.number().finite().optional(),
            }),
          )
          .max(40)
          .default([]),
        addEdges: z
          .array(
            z.object({
              from: ref.describe("Id or label; may be the label of a component in addNodes."),
              to: ref,
              label: z.string().max(60).optional(),
            }),
          )
          .max(60)
          .default([]),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_RESOURCE_URI } },
    },
    async ({ sketchId, summary, notes, addNodes, addEdges }): Promise<CallToolResult> => {
      const existing = await store.get(sketchId);
      if (!existing) return text(`Unknown sketchId "${sketchId}".`, true);
      if (!existing.version || !(existing.elements ?? []).length) return text("The sketch is empty; there is nothing to annotate yet.", true);

      await store.annotate(sketchId, { ...(summary ? { summary } : {}), notes, addNodes, addEdges });
      const counts = `${notes.length} note(s), ${addNodes.length} suggested component(s), ${addEdges.length} suggested connection(s)`;
      const structuredContent = { sketchId, view: "review" };

      if (useBrowser()) {
        const how = await openFallback(sketchId, "review");
        return {
          ...text(
            `Feedback drawn on the sketch (${counts}). ${how}\n` +
              `If the user revises and sends it again, call get_sketch with sketchId "${sketchId}" and afterVersion ${existing.version}.`,
          ),
          structuredContent,
        };
      }
      return {
        ...text(
          `Feedback is drawn on the user's sketch (${counts}). They can keep or delete your suggestions and send a revised version, ` +
            `which will arrive as a new message. Briefly explain your main points in chat too.`,
        ),
        structuredContent,
      };
    },
  );

  registerAppTool(
    server,
    "draw_sketch",
    {
      title: "Draw diagram",
      description: DRAW_DESCRIPTION,
      inputSchema: drawSketchShape,
      annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: UI_RESOURCE_URI } },
    },
    async ({ sketchId, title, image, ...diagram }): Promise<CallToolResult> => {
      let id = sketchId?.trim();
      let fresh = false;
      if (id) {
        if (!(await store.get(id))) return text(`Unknown sketchId "${id}". Omit sketchId to create a new sketch.`, true);
      } else {
        id = (await store.create(title?.trim() || "Diagram")).id;
        fresh = true;
      }
      const input = { ...diagram, mode: diagram.mode ?? (fresh ? "replace" : "patch") } as DrawInput;
      const res = await runDraw({ sketchId: id, input, ...(title ? { title } : {}), image: image !== false });
      if (!res) return text(`Unknown sketchId "${id}".`, true);
      if (!res.ok) return rejected(res.errors);
      let next = `Drawn as version ${res.version} (sketchId ${id}). The user sees it in the chat and can edit it; to wait for their changes call get_sketch with afterVersion ${res.version}.`;
      if (useBrowser()) next += ` ${await openFallback(id, "draw")}`;
      return drawResult(id, res, next);
    },
  );

  server.registerTool(
    "clear_sketch",
    {
      title: "Clear sketch",
      description:
        'Remove what you drew with draw_sketch (scope "llm_drawn", the default), or everything on the canvas including the user\'s own drawing ' +
        '(scope "all": only when the user asks for a blank canvas). Creates a new version and returns its number.',
      inputSchema: {
        sketchId: z.string().min(1),
        scope: z.enum(["llm_drawn", "all"]).default("llm_drawn"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({ sketchId, scope }): Promise<CallToolResult> => {
      const sketch = await store.get(sketchId);
      if (!sketch) return text(`Unknown sketchId "${sketchId}".`, true);
      const before = (sketch.elements ?? []) as El[];
      const elements = scope === "all" ? [] : clearDrawn(before);
      const graph = graphFromElements(elements as DrawElement[]);
      const nodesBefore = graphFromElements(before as DrawElement[]).nodes.length;
      const updated = await store.setElements(sketchId, { elements, graph, summary: toSummary(graph, { title: sketch.title }) });
      const result = {
        sketchId,
        version: updated!.version,
        scope,
        removedElements: before.length - elements.length,
        removedNodes: nodesBefore - graph.nodes.length,
      };
      return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
    },
  );

  // ---- Tools only the sketchpad UI can call (hidden from the model) ----

  const loadTool = registerAppTool(
    server,
    "sketchpad_load",
    {
      description: "Load a sketch's metadata, latest drawing and feedback (UI only).",
      inputSchema: { sketchId: z.string() },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ sketchId }): Promise<CallToolResult> => {
      const sketch = await store.get(sketchId);
      if (!sketch) return text(`Unknown sketchId "${sketchId}".`, true);
      const { png: _png, snapshots: _snapshots, ...rest } = sketch;
      return text(JSON.stringify(rest));
    },
  );

  const submitTool = registerAppTool(
    server,
    "sketchpad_submit",
    {
      description: "Store the user's drawing when they press Send (UI only).",
      inputSchema: { sketchId: z.string(), payload: z.string().describe("JSON-encoded SubmitPayload") },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ sketchId, payload }): Promise<CallToolResult> => {
      if (payload.length > MAX_PAYLOAD_BYTES) return text("Sketch is too large to send.", true);
      let parsed: SubmitPayload;
      try {
        parsed = JSON.parse(payload) as SubmitPayload;
      } catch {
        return text("Invalid payload.", true);
      }
      const updated = await store.submit(sketchId, parsed);
      if (!updated) return text(`Unknown sketchId "${sketchId}".`, true);
      return text(JSON.stringify({ version: updated.version }));
    },
  );

  const snapshotTool = registerAppTool(
    server,
    "sketchpad_snapshot",
    {
      description: "Store the canvas' rendering of a version the AI drew (UI only).",
      inputSchema: { sketchId: z.string(), version: z.number().int().min(1), png: z.string().max(MAX_PAYLOAD_BYTES) },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ sketchId, version, png }): Promise<CallToolResult> =>
      text(JSON.stringify({ stored: await store.snapshot(sketchId, version, png) })),
  );

  // Clients without MCP Apps support would show the UI-only tools to the model; hide them there.
  server.server.oninitialized = () => {
    if (useBrowser()) {
      loadTool.disable();
      submitTool.disable();
      snapshotTool.disable();
    }
  };

  registerAppResource(
    server,
    "Sketchpad",
    UI_RESOURCE_URI,
    { mimeType: RESOURCE_MIME_TYPE, description: "Drawing canvas for sketching ideas and receiving feedback on them." },
    async (): Promise<ReadResourceResult> => ({
      contents: [
        {
          uri: UI_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: await loadHtml(),
          _meta: {
            ui: {
              // The canvas library, its CSS and its hand-drawn fonts load from esm.sh.
              csp: { resourceDomains: ["https://esm.sh"], connectDomains: ["https://esm.sh"] },
              prefersBorder: true,
            },
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "sketch",
    {
      title: "Sketch it",
      description: "Open a sketchpad, draw your idea, and get feedback on it.",
      argsSchema: { topic: z.string().optional().describe("What you want to sketch, e.g. 'a chat app backend'") },
    },
    ({ topic }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `I want to sketch ${topic ? `"${topic}"` : "my idea"} instead of describing it in text. ` +
              `Open the sketchpad (open_sketchpad) so I can draw it. When I send it, review my mental model: ` +
              `what is right, what is missing or wrong, and mark the key points on my drawing with annotate_sketch.`,
          },
        },
      ],
    }),
  );

  return server;
}
