/**
 * One draw_sketch call against a sketch store: draw, summarize, render, save as a new version.
 * Runs in the MCP server process locally, and inside the sketch's Durable Object on Cloudflare
 * (so the layout and rendering CPU is spent where the data lives, in one step).
 */
import { graphFromElements, toSummary, withoutAiNotes, type DrawElement } from "../serializer/index.js";
import type { SketchStore } from "../store.js";
import { applyDraw } from "./draw.js";
import type { DrawInput, DrawResult, El } from "./types.js";

export interface DrawRequest {
  sketchId: string;
  input: DrawInput;
  title?: string;
  image: boolean;
}

export type DrawResponse =
  | { ok: false; errors: string[] }
  | ({ ok: true; version: number; png?: string; ms: { layout: number; render: number } } & Omit<DrawResult, "elements">);

export type PngRenderer = (elements: readonly Record<string, any>[]) => Promise<string | undefined>;

export async function drawOnSketch(store: SketchStore, req: DrawRequest, render?: PngRenderer): Promise<DrawResponse | undefined> {
  const sketch = await store.get(req.sketchId);
  if (!sketch) return undefined;
  const t0 = Date.now();
  const out = await applyDraw((sketch.elements ?? []) as El[], req.input, sketch.version + 1);
  if (!out.ok) return { ok: false, errors: out.errors };
  const t1 = Date.now();
  const title = req.title?.trim() || sketch.title;
  const graph = graphFromElements(out.elements as DrawElement[]);
  let png: string | undefined;
  if (req.image && render && out.elements.length) {
    try {
      png = await render(withoutAiNotes(out.elements as DrawElement[]) as Record<string, any>[]);
    } catch {
      png = undefined;
    }
  }
  const t2 = Date.now();
  const updated = await store.setElements(sketch.id, {
    elements: out.elements,
    graph,
    summary: toSummary(graph, { title }),
    ...(png ? { png } : {}),
    ...(req.title?.trim() ? { title } : {}),
  });
  const { elements: _elements, ok: _ok, ...result } = out;
  return { ok: true, version: updated!.version, ...(png ? { png } : {}), ms: { layout: t1 - t0, render: t2 - t1 }, ...result };
}
