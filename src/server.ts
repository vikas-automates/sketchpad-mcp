import {
  getUiCapability,
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ReadResourceResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { openInBrowser, type BrowserFallback } from "./browser-fallback.js";
import { UI_RESOURCE_URI, type StoredSketch, type SubmitPayload } from "./shared.js";
import type { SketchStore } from "./store.js";

export const VERSION = "0.1.0";

const MAX_PAYLOAD_BYTES = 20 * 1024 * 1024;
const NODE_KINDS = ["client", "service", "database", "queue", "cache", "external", "note"] as const;

const INSTRUCTIONS = `Sketchpad lets the user draw instead of type: a system design, architecture, data flow, or any mental model.
- Call open_sketchpad only when the user asks to sketch/draw/whiteboard, or agrees when you offer it.
- A submitted sketch arrives as a structured summary (components n1.., boundaries g1.., connections e1.., Mermaid) plus an image when the client supports it. Trust the structure for what is connected; use the image for anything drawn freehand.
- Give feedback on the user's mental model, then use annotate_sketch to pin your key points directly on their drawing.`;

export interface ServerOptions {
  store: SketchStore;
  /** Returns the built sketchpad HTML (dist/app.html). */
  loadHtml: () => Promise<string>;
  /** Present only for local servers; used when the client cannot render MCP Apps UI. */
  fallback?: BrowserFallback;
  /** Overrides automatic detection (env SKETCHPAD_MODE). */
  forceMode?: "app" | "browser";
}

const text = (t: string, isError = false): CallToolResult => ({
  content: [{ type: "text", text: t }],
  ...(isError ? { isError: true } : {}),
});

function sketchForModel(sketch: StoredSketch): CallToolResult {
  const content: CallToolResult["content"] = [];
  if (sketch.png) content.push({ type: "image", data: sketch.png, mimeType: "image/png" });
  content.push({
    type: "text",
    text:
      `sketchId: ${sketch.id} (version ${sketch.version})\n\n${sketch.summary ?? "(no summary)"}\n\n` +
      `Next: give feedback on the user's mental model. To mark up their drawing, call annotate_sketch ` +
      `with sketchId "${sketch.id}" and refer to parts by id (n1, g1, e1) or label.`,
  });
  return { content };
}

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

  const openFallback = async (sketchId: string, view: "draw" | "review"): Promise<string> => {
    const url = await fallback!.urlFor(sketchId, view);
    const opened = openInBrowser(url);
    return opened
      ? `Opened in the user's browser. If nothing appeared, give them this link: ${url}`
      : `Ask the user to open this link: ${url}`;
  };

  registerAppTool(
    server,
    "open_sketchpad",
    {
      title: "Open sketchpad",
      description:
        "Open a sketchpad where the user can draw (system design, architecture, flow, mental model) and send the drawing back to you. " +
        "Use only when the user asks to sketch/draw, or accepts your offer to. After calling it, stop and wait for the drawing.",
      inputSchema: {
        title: z.string().max(80).optional().describe("Short title, e.g. 'URL shortener design'."),
        prompt: z
          .string()
          .max(200)
          .optional()
          .describe("One-line instruction shown above the canvas, e.g. 'Draw how a request flows from the user to the database'."),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_RESOURCE_URI } },
    },
    async ({ title, prompt }): Promise<CallToolResult> => {
      const sketch = store.create(title?.trim() || "Sketch", prompt?.trim() || undefined);
      const structuredContent = { sketchId: sketch.id, view: "draw" };

      if (useBrowser()) {
        const how = await openFallback(sketch.id, "draw");
        return {
          ...text(
            `Sketchpad opened (sketchId: ${sketch.id}). ${how}\n` +
              `Next: tell the user to draw and press "Send sketch", then call get_sketch with sketchId "${sketch.id}". ` +
              `It waits for the drawing; if it returns "pending", call it again.`,
          ),
          structuredContent,
        };
      }
      return {
        ...text(
          `The sketchpad is open in the chat (sketchId: ${sketch.id}). The user's drawing will arrive as their next message, ` +
            `so do not call get_sketch now. End your turn with one short sentence inviting them to draw and press "Send sketch".`,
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
        "Get the user's submitted drawing: an image plus a structured summary (components, boundaries, connections, Mermaid). " +
        "Waits up to waitSeconds for the user to press 'Send sketch'.",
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
      if (!store.get(sketchId)) return text(`Unknown sketchId "${sketchId}". Call open_sketchpad first.`, true);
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
          .max(8)
          .default([]),
        addEdges: z
          .array(
            z.object({
              from: ref.describe("Id or label; may be the label of a component in addNodes."),
              to: ref,
              label: z.string().max(60).optional(),
            }),
          )
          .max(12)
          .default([]),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_RESOURCE_URI } },
    },
    async ({ sketchId, summary, notes, addNodes, addEdges }): Promise<CallToolResult> => {
      const existing = store.get(sketchId);
      if (!existing) return text(`Unknown sketchId "${sketchId}".`, true);
      if (existing.status !== "submitted") return text("The user has not sent this sketch yet; there is nothing to annotate.", true);

      store.annotate(sketchId, { ...(summary ? { summary } : {}), notes, addNodes, addEdges });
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
      const sketch = store.get(sketchId);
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
      const updated = store.submit(sketchId, parsed);
      if (!updated) return text(`Unknown sketchId "${sketchId}".`, true);
      return text(JSON.stringify({ version: updated.version }));
    },
  );

  // Clients without MCP Apps support would show the UI-only tools to the model; hide them there.
  server.server.oninitialized = () => {
    if (useBrowser()) {
      loadTool.disable();
      submitTool.disable();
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
