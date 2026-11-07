/** Input accepted by draw_sketch (and open_sketchpad's `initial`). */

export const DRAW_NODE_KINDS = [
  "box",
  "service",
  "database",
  "queue",
  "cache",
  "client",
  "external",
  "note",
  "text",
  "process",
  "document",
] as const;
export type DrawNodeKind = (typeof DRAW_NODE_KINDS)[number];

export const SIDES = ["top", "right", "bottom", "left", "auto"] as const;
export type Side = (typeof SIDES)[number];

export interface DrawNodeInput {
  id: string;
  label: string;
  sublabel?: string;
  kind?: DrawNodeKind;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  group?: string;
  style?: "solid" | "dashed";
  tone?: "neutral" | "accent";
}

export interface DrawEdgeInput {
  id?: string;
  from: string;
  to: string;
  label?: string;
  direction?: "forward" | "both" | "none";
  route?: "straight" | "orthogonal" | "curved";
  via?: { x: number; y: number }[];
  fromSide?: Side;
  toSide?: Side;
  style?: "solid" | "dashed";
}

export interface DrawGroupInput {
  id: string;
  label: string;
  children?: string[];
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  style?: "solid" | "dashed";
}

export interface DrawInput {
  mode?: "replace" | "patch";
  layout?: "auto" | "manual";
  direction?: "LR" | "TB";
  nodes?: DrawNodeInput[];
  edges?: DrawEdgeInput[];
  groups?: DrawGroupInput[];
  remove?: string[];
}

/** Excalidraw element as plain data (the server never imports Excalidraw). */
export type El = Record<string, any> & { id: string; type: string; x: number; y: number; width: number; height: number };

export type Pt = [number, number];

export interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export type WarningType =
  | "overlap"
  | "edge_crosses_node"
  | "label_overlap"
  | "outside_group"
  | "group_overlap"
  | "off_canvas"
  | "resized"
  | "not_found"
  | "cascade";

export interface DrawWarning {
  type: WarningType;
  ids: string[];
  message: string;
}

export interface IndexEntry {
  id: string;
  kind: string;
  x: number;
  y: number;
  w: number;
  h: number;
  from?: string;
  to?: string;
}

export interface DrawResult {
  elements: El[];
  warnings: DrawWarning[];
  index: IndexEntry[];
  created: string[];
  updated: string[];
  removed: string[];
  nodeCount: number;
  edgeCount: number;
  groupCount: number;
}

/** customData.sketchpadRole of everything draw_sketch creates (kept from v0.3 so older sketches still read). */
export const LLM_ROLE = "llm-drawn";
