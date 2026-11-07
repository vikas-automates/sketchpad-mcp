import type { App } from "@modelcontextprotocol/ext-apps";
import type { BrowserConfig, StoredSketch, SubmitPayload } from "../shared.js";

/**
 * Everything the sketchpad needs from its host. Three hosts:
 * - "app":        inside an MCP Apps client (Claude, ChatGPT, VS Code, Goose) via postMessage
 * - "browser":    a localhost tab opened by the MCP server for CLI clients (Claude Code, Codex, ...)
 * - "standalone": the page opened on its own; Send copies the result for pasting into any AI chat
 */
export interface Bridge {
  kind: "app" | "browser" | "standalone";
  load(sketchId: string): Promise<StoredSketch>;
  /** Store the drawing and hand it to the model. */
  submit(sketch: StoredSketch, payload: SubmitPayload, userNote: string): Promise<{ version: number }>;
  /** Store the canvas' PNG of a version the AI drew, so get_sketch can include the image. */
  snapshot(sketchId: string, version: number, png: string): Promise<void>;
}

export function appBridge(app: App): Bridge {
  const parse = (result: Awaited<ReturnType<App["callServerTool"]>>) => {
    const text = result.content?.find((c) => c.type === "text")?.text ?? "";
    if (result.isError) throw new Error(text || "The sketchpad server returned an error.");
    return JSON.parse(text);
  };

  return {
    kind: "app",
    async load(sketchId) {
      return parse(await app.callServerTool({ name: "sketchpad_load", arguments: { sketchId } })) as StoredSketch;
    },
    async submit(sketch, payload, userNote) {
      const { version } = parse(
        await app.callServerTool({ name: "sketchpad_submit", arguments: { sketchId: sketch.id, payload: JSON.stringify(payload) } }),
      ) as { version: number };

      const caps = app.getHostCapabilities();
      const image = { type: "image" as const, data: payload.png, mimeType: "image/png" };
      const ref = `(sketchId: ${sketch.id}, version ${version})`;
      const ask = userNote.trim() || "Please review my mental model and give me feedback.";

      // Preferred: put the long structured summary (and image) into model context, and post a short
      // message to the chat. Otherwise everything goes into the message itself.
      let contextDelivered = false;
      if (caps?.updateModelContext?.text) {
        try {
          await app.updateModelContext({
            content: [
              { type: "text", text: `The user's sketch ${ref}:\n\n${payload.summary}` },
              ...(caps.updateModelContext.image ? [image] : []),
            ],
          });
          contextDelivered = true;
        } catch {
          contextDelivered = false;
        }
      }
      const imageInMessage = Boolean(caps?.message?.image) && !(contextDelivered && caps?.updateModelContext?.image);
      const text = contextDelivered
        ? `Here's my sketch: "${sketch.title}" ${ref}. ${ask}`
        : `Here's my sketch ${ref}. ${ask}\n\n${payload.summary}`;
      const result = await app.sendMessage({
        role: "user",
        content: [{ type: "text", text }, ...(imageInMessage ? [image] : [])],
      });
      if (result.isError) throw new Error("The chat did not accept the sketch. Try again, or copy it from the menu.");
      return { version };
    },
    async snapshot(sketchId, version, png) {
      await app.callServerTool({ name: "sketchpad_snapshot", arguments: { sketchId, version, png } });
    },
  };
}

export function browserBridge(config: BrowserConfig): Bridge {
  const headers = { "content-type": "application/json", "x-sketchpad-token": config.token };
  const url = (id: string) => `/api/sketches/${encodeURIComponent(id)}`;
  return {
    kind: "browser",
    async load(sketchId) {
      const res = await fetch(url(sketchId), { headers });
      if (!res.ok) throw new Error(`Could not load the sketch (${res.status}). Is the MCP server still running?`);
      return (await res.json()) as StoredSketch;
    },
    async submit(sketch, payload) {
      const res = await fetch(url(sketch.id), { method: "POST", headers, body: JSON.stringify(payload) });
      if (!res.ok) throw new Error(`Could not send the sketch (${res.status}). Is the MCP server still running?`);
      return (await res.json()) as { version: number };
    },
    async snapshot(sketchId, version, png) {
      await fetch(`${url(sketchId)}/snapshot`, { method: "POST", headers, body: JSON.stringify({ version, png }) });
    },
  };
}

export function standaloneBridge(): Bridge {
  let version = 0;
  return {
    kind: "standalone",
    async load(sketchId) {
      const now = new Date().toISOString();
      return { id: sketchId, title: "Sketch", status: "open", version, createdAt: now, updatedAt: now };
    },
    async submit() {
      return { version: ++version };
    },
    async snapshot() {},
  };
}
