/**
 * Types shared by the MCP server and the sketchpad UI.
 * Plain types only (no runtime deps) so the UI bundle stays small.
 */
import type { NodeKind, SketchGraph } from "./serializer/types.js";

export type Severity = "issue" | "suggestion" | "question" | "praise";

/** Feedback the model draws back onto the user's sketch (the "round trip"). */
export interface Annotations {
  /** One or two sentences shown above the drawing. */
  summary?: string;
  /** Sticky notes pinned next to a component, boundary or connection. */
  notes: { target?: string; text: string; severity?: Severity }[];
  /** Components the model suggests adding (drawn dashed, so the user can keep or delete them). */
  addNodes: { label: string; kind?: NodeKind; near?: string }[];
  /** Connections the model suggests adding. `from`/`to` may name a suggested node by its label. */
  addEdges: { from: string; to: string; label?: string }[];
}

export type SketchStatus = "open" | "submitted";

export interface StoredSketch {
  id: string;
  title: string;
  /** Instruction shown above the canvas, e.g. "Draw how a request flows through your system". */
  prompt?: string;
  status: SketchStatus;
  /** Increments every time the user sends (a new version of) the sketch. */
  version: number;
  createdAt: string;
  updatedAt: string;
  /** Raw Excalidraw elements of the latest submission. */
  elements?: unknown[];
  /** Base64 PNG (no data: prefix) of the latest submission. */
  png?: string;
  summary?: string;
  graph?: SketchGraph;
  annotations?: Annotations;
}

/** What the UI sends when the user presses "Send sketch". */
export interface SubmitPayload {
  elements: unknown[];
  png: string;
  summary: string;
  graph: SketchGraph;
}

/** Config the local browser fallback injects into the page. */
export interface BrowserConfig {
  sketchId: string;
  token: string;
  view: "draw" | "review";
}

export const UI_RESOURCE_URI = "ui://sketchpad/app.html";
