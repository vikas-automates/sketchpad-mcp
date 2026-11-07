/**
 * Types shared by the MCP server and the sketchpad UI.
 * Plain types only (no runtime deps) so the UI bundle stays small.
 */
import type { NodeKind, SketchGraph } from "./serializer/types.js";
import type { Snapshot } from "./serializer/diff.js";

export type Severity = "issue" | "suggestion" | "question" | "praise";

/** Feedback the model draws back onto the user's sketch (the "round trip"). */
export interface Annotations {
  /** One or two sentences shown above the drawing. */
  summary?: string;
  /** Sticky notes pinned next to a component, boundary or connection. */
  notes: { target?: string; text: string; severity?: Severity }[];
  /** Components the model suggests adding (drawn dashed, so the user can keep or delete them). */
  addNodes: { label: string; kind?: NodeKind; near?: string; x?: number; y?: number }[];
  /** Connections the model suggests adding. `from`/`to` may name a suggested node by its label. */
  addEdges: { from: string; to: string; label?: string }[];
}

export type SketchStatus = "open" | "submitted";

/** Who made the latest version: the user (Send sketch) or the AI (draw_sketch / clear_sketch). */
export type ChangedBy = "user" | "ai";

export interface StoredSketch {
  id: string;
  title: string;
  /** Instruction shown above the canvas, e.g. "Draw how a request flows through your system". */
  prompt?: string;
  status: SketchStatus;
  /** Increments on every change: the user sending the sketch, or the AI drawing/clearing it. */
  version: number;
  lastChangedBy?: ChangedBy;
  createdAt: string;
  updatedAt: string;
  /** Raw Excalidraw elements of the latest submission. */
  elements?: unknown[];
  /** Base64 PNG (no data: prefix) of the latest submission. */
  png?: string;
  /** Version the PNG shows. */
  pngVersion?: number;
  /** "server": the server's own rendering (draw_sketch); the canvas replaces it with a sharper one. */
  pngSource?: "server" | "ui";
  /** Compact snapshots of recent versions, for get_sketch's diff (afterVersion). */
  snapshots?: Snapshot[];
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
  /** Version the editor loaded; anything the AI drew after it is merged in, not lost. */
  baseVersion?: number;
}

/** Config the local browser fallback injects into the page. */
export interface BrowserConfig {
  sketchId: string;
  token: string;
  view: "draw" | "review";
}

export const UI_RESOURCE_URI = "ui://sketchpad/app.html";
