import {
  getUiCapability,
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ReadResourceResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { applyDraw, clearDrawn } from "./drawing/draw.js";
import { diagramShape, drawSketchShape } from "./drawing/schema.js";
import type { DrawInput, El } from "./drawing/types.js";
import { graphFromElements, toSummary, type DrawElement } from "./serializer/index.js";
import { UI_RESOURCE_URI, type StoredSketch, type SubmitPayload } from "./shared.js";
import type { SketchStore } from "./store.js";

export const VERSION = "0.3.0";

const MAX_PAYLOAD_BYTES = 20 * 1024 * 1024;
const NODE_KINDS = ["client", "service", "database", "queue", "cache", "external", "note", "process", "document"] as const;

const INSTRUCTIONS = `Sketchpad lets the user draw instead of type: a system design, architecture, data flow, or any mental model.
- Call open_sketchpad only when the user asks to sketch/draw/whiteboard, or agrees when you offer it.
- A submitted sketch arrives as a structured summary (components n1.., boundaries g1.., connections e1.., Mermaid) plus an image when the client supports it. Trust the structure for what is connected; use the image for anything drawn freehand.
- Give feedback on the user's mental model, then use annotate_sketch to pin your key points directly on their drawing.
- To draw a diagram yourself (when asked to draw/diagram something, or to show a corrected design), use draw_sketch, or pass nodes/edges/groups to open_sketchpad. Every change by you or the user creates a new version; get_sketch with afterVersion waits for a newer one.`;

const DRAW_DESCRIPTION = `Draw a complete diagram (architecture, data flow, pipeline) onto a sketch in one call. Nodes are auto-laid out (direction LR or TB) as solid, labeled shapes; edges are arrows glued to them; groups are labeled boundary boxes around their members. Everything you draw is editable and deletable by the user, and appears in get_sketch like hand-drawn parts.
- Needs a sketchId from open_sketchpad (which also accepts nodes/edges/groups to open pre-drawn).
- mode "append" (default) adds to the canvas; re-sending a node id updates that node instead of duplicating it. mode "replace" redraws your diagram from scratch; the user's own drawing is never removed.
- Edge endpoints: node ids from this call, ids you drew earlier, or the user's components by get_sketch id (n1, n2...).
- Group membership: set node.group, or list ids in group.nodeIds. A group may contain other groups (one level).
- Keep labels short (max 120 chars, wraps automatically, "\n" forces a line break). Up to 100 nodes and 200 edges per call.
- Problems (unknown ids, duplicates) do not fail the call: that item is skipped and listed in warnings. Check them.
Example:
{"sketchId":"abc123def456","direction":"LR",
 "nodes":[{"id":"user","label":"User","kind":"client"},
          {"id":"api","label":"API Gateway","kind":"service","group":"backend"},
          {"id":"db","label":"Postgres","kind":"database","group":"backend"}],
 "edges":[{"from":"user","to":"api","label":"HTTPS"},{"from":"api","to":"db","label":"SQL"}],
 "groups":[{"id":"backend","label":"Backend (VPC)"}]}
Returns {sketchId, version, nodeCount, edgeCount, warnings}. The drawing is a new version: to wait for the user's edits to it, call get_sketch with afterVersion set to that version.`;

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
}

const text = (t: string, isError = false): CallToolResult => ({
  content: [{ type: "text", text: t }],
  ...(isError ? { isError: true } : {}),
});

function sketchForModel(sketch: StoredSketch): CallToolResult {
  const content: CallToolResult["content"] = [];
  // Older sketches have no pngVersion; their PNG always matches.
  const imageCurrent = sketch.png && (sketch.pngVersion === undefined || sketch.pngVersion === sketch.version);
  if (imageCurrent) content.push({ type: "image", data: sketch.png!, mimeType: "image/png" });
  const byAi = sketch.lastChangedBy === "ai";
  content.push({
    type: "text",
    text:
      `sketchId: ${sketch.id} (version ${sketch.version}, last changed by ${byAi ? "you (the AI)" : "the user"})\n\n` +
      `${sketch.summary ?? "(no summary)"}\n\n` +
      (imageCurrent ? "" : "(No image of this version yet: the canvas renders it when opened. The structure above is exact.)\n\n") +
      (byAi
        ? `This version is your own drawing. To wait for the user's changes, call get_sketch with afterVersion ${sketch.version}.`
        : `Next: give feedback on the user's mental model. To mark up their drawing, call annotate_sketch ` +
          `with sketchId "${sketch.id}" and refer to parts by id (n1, g1, e1) or label.`),
  });
  return { content };
}

/** Apply a draw_sketch-style change and store it as a new version made by the AI. */
async function drawAndStore(store: SketchStore, sketch: StoredSketch, input: DrawInput) {
  const result = applyDraw((sketch.elements ?? []) as El[], input, sketch.version + 1);
  const graph = graphFromElements(result.elements as DrawElement[]);
  const updated = await store.setElements(sketch.id, {
    elements: result.elements,
    graph,
    summary: toSummary(graph, { title: sketch.title }),
  });
  return { result, version: updated!.version };
}

const hasDiagram = (d: { nodes?: unknown[]; edges?: unknown[]; groups?: unknown[] }) =>
  Boolean(d.nodes?.length || d.edges?.length || d.groups?.length);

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

  registerAppTool(
    server,
    "open_sketchpad",
    {
      title: "Open sketchpad",
      description:
        "Open a sketchpad where the user can draw (system design, architecture, flow, mental model) and send the drawing back to you. " +
        "Use when the user asks to sketch/draw, accepts your offer to, or asks you to draw a diagram for them. " +
        "Optionally pass nodes/edges/groups/direction (same format as draw_sketch) to open it with your diagram already drawn. " +
        "After calling it, stop and wait for the user.",
      inputSchema: {
        title: z.string().max(80).optional().describe("Short title, e.g. 'URL shortener design'."),
        prompt: z
          .string()
          .max(200)
          .optional()
          .describe("One-line instruction shown above the canvas, e.g. 'Draw how a request flows from the user to the database'."),
        ...diagramShape,
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_RESOURCE_URI } },
    },
    async ({ title, prompt, direction, nodes, edges, groups }): Promise<CallToolResult> => {
      let sketch = await store.create(title?.trim() || "Sketch", prompt?.trim() || undefined);
      let drawn = "";
      if (hasDiagram({ nodes, edges, groups })) {
        const { result, version } = await drawAndStore(store, sketch, { mode: "replace", direction, nodes, edges, groups });
        sketch = (await store.get(sketch.id))!;
        drawn =
          ` It opens with your diagram (version ${version}: ${result.nodeCount} nodes, ${result.edgeCount} edges).` +
          (result.warnings.length ? ` Warnings: ${result.warnings.join(" ")}` : "");
      }
      const structuredContent = { sketchId: sketch.id, view: "draw" };

      if (useBrowser()) {
        const how = await openFallback(sketch.id, "draw");
        return {
          ...text(
            `Sketchpad opened (sketchId: ${sketch.id}).${drawn} ${how}\n` +
              `Next: tell the user to draw and press "Send sketch", then call get_sketch with sketchId "${sketch.id}"` +
              `${sketch.version ? ` and afterVersion ${sketch.version}` : ""}. It waits for the drawing; if it returns "pending", call it again.`,
          ),
          structuredContent,
        };
      }
      return {
        ...text(
          `The sketchpad is open in the chat (sketchId: ${sketch.id}).${drawn} The user's drawing will arrive as their next message, ` +
            `so do not call get_sketch now. End your turn with one short sentence inviting them to draw (or edit) and press "Send sketch".`,
        ),
        structuredContent,
      };
    },
  );

  server.registerTool(
    "get_sketch",
    {
      title: "Get sketch",
      description:
        "Get the latest version of a sketch, drawn by the user or by you: a structured summary (components, boundaries, connections, Mermaid) " +
        "plus an image when one has been rendered. Waits up to waitSeconds for a version newer than afterVersion " +
        "(e.g. for the user to press 'Send sketch').",
      inputSchema: {
        sketchId: z.string().describe("The sketchId returned by open_sketchpad."),
        waitSeconds: z.number().int().min(0).max(600).default(50).describe("How long to wait for a submission (default 50)."),
        afterVersion: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Only return a submission newer than this version (use it to wait for a revised sketch)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ sketchId, waitSeconds, afterVersion }): Promise<CallToolResult> => {
      if (!(await store.get(sketchId))) return text(`Unknown sketchId "${sketchId}". Call open_sketchpad first.`, true);
      const sketch = await store.waitForSubmission(sketchId, afterVersion, waitSeconds * 1000);
      if (!sketch) {
        return text(
          `pending: the user has not sent the sketch yet. Call get_sketch again with sketchId "${sketchId}" to keep waiting, ` +
            `or end your turn and ask them to tell you when they have pressed "Send sketch".`,
        );
      }
      return sketchForModel(sketch);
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
        "(drawn dashed so the user can keep or delete them and send a revised version). Refer to parts by id from the summary (n1, g1, e1) or by label. " +
        "Keep it focused: the 2-6 points that matter most.",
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
          .max(12)
          .default([]),
        addNodes: z
          .array(
            z.object({
              label: z.string().max(60),
              kind: z.enum(NODE_KINDS).optional(),
              near: ref.optional().describe("Id or label of the component to place it next to."),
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
      title: "Draw on sketch",
      description: DRAW_DESCRIPTION,
      inputSchema: drawSketchShape,
      annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: UI_RESOURCE_URI } },
    },
    async ({ sketchId, mode, direction, nodes, edges, groups }): Promise<CallToolResult> => {
      const sketch = await store.get(sketchId);
      if (!sketch) return text(`Unknown sketchId "${sketchId}". Call open_sketchpad first (it can draw the diagram too).`, true);
      if (mode === "append" && !hasDiagram({ nodes, edges, groups })) {
        return text("Nothing to draw: pass nodes, edges or groups (or mode \"replace\" with none, or clear_sketch, to remove your drawing).", true);
      }
      const { result, version } = await drawAndStore(store, sketch, { mode, direction, nodes, edges, groups });
      const structuredContent = {
        sketchId,
        version,
        nodeCount: result.nodeCount,
        edgeCount: result.edgeCount,
        warnings: result.warnings,
        totalNodes: result.totalNodes,
        totalEdges: result.totalEdges,
      };
      let next =
        `Drawn as version ${version}. The user can edit it; to wait for their changes call get_sketch with afterVersion ${version}.`;
      if (useBrowser()) next += ` ${await openFallback(sketchId, "draw")}`;
      return {
        content: [
          { type: "text", text: JSON.stringify(structuredContent) },
          { type: "text", text: next },
        ],
        structuredContent: { ...structuredContent, view: "draw" },
      };
    },
  );

  server.registerTool(
    "clear_sketch",
    {
      title: "Clear sketch",
      description:
        "Remove what you drew with draw_sketch (scope \"llm_drawn\", the default), or everything on the canvas including the user's own drawing " +
        "(scope \"all\": only when the user asks for a blank canvas). Creates a new version and returns its number.",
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
      const { png: _png, ...rest } = sketch;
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
