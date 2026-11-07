/** Input accepted by draw_sketch (and open_sketchpad's pre-populated diagram). */

export const DRAW_NODE_KINDS = [
  "box",
  "client",
  "service",
  "database",
  "queue",
  "cache",
  "external",
  "note",
  "process",
  "document",
] as const;
export type DrawNodeKind = (typeof DRAW_NODE_KINDS)[number];

export interface DrawNodeInput {
  id: string;
  label: string;
  kind?: DrawNodeKind;
  group?: string;
  /** Manual top-left position; omitted -> auto-layout. */
  x?: number;
  y?: number;
}

export interface DrawEdgeInput {
  from: string;
  to: string;
  label?: string;
  style?: "solid" | "dashed";
  bidirectional?: boolean;
}

export interface DrawGroupInput {
  id: string;
  label: string;
  /** Members: node ids, or ids of other groups (one level of nesting). */
  nodeIds?: string[];
  style?: "dashed" | "solid";
}

export interface DrawInput {
  mode?: "replace" | "append";
  direction?: "LR" | "TB";
  nodes?: DrawNodeInput[];
  edges?: DrawEdgeInput[];
  groups?: DrawGroupInput[];
}

/** Excalidraw element as plain data (the server never imports Excalidraw). */
export type El = Record<string, any> & { id: string; type: string; x: number; y: number; width: number; height: number };

export interface DrawResult {
  elements: El[];
  warnings: string[];
  /** Nodes / edges from this call that are now on the canvas (skipped ones excluded). */
  nodeCount: number;
  edgeCount: number;
  /** All model-drawn nodes / edges on the canvas after this call. */
  totalNodes: number;
  totalEdges: number;
}

/** customData.sketchpadRole of everything draw_sketch creates. */
export const LLM_ROLE = "llm-drawn";

export interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}
