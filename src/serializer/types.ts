/**
 * LLM-friendly representation of a sketch.
 *
 * Everything here is derived from the raw drawing so the model gets explicit
 * structure (what is connected to what) instead of having to read pixels.
 */

/** Component kinds that come from the sketchpad palette. */
export type NodeKind =
  | "box"
  | "text"
  | "client"
  | "service"
  | "database"
  | "queue"
  | "cache"
  | "external"
  | "note"
  | "process"
  | "document";

export type NodeShape = "rectangle" | "ellipse" | "diamond";

export interface SketchNode {
  /** Stable, human-readable id (n1, n2, ...) ordered top-to-bottom, left-to-right. */
  id: string;
  /** Text the user wrote in or on the shape. Empty string if unlabeled. */
  label: string;
  shape: NodeShape;
  /** Only set when the user placed the shape from the palette. Never guessed. */
  kind?: NodeKind;
  /** Id of the group (frame or enclosing shape) this node sits in. */
  groupId?: string;
  /** Raw drawing element id; used to place annotations back on the canvas. */
  elementId: string;
  /** Drawn freehand (finger/pen) and recognized as a shape. */
  handDrawn?: boolean;
  /** Set when the AI drew this node with draw_sketch: the id it used (also used as `id`). */
  llmId?: string;
  /** Smaller second line(s) under the label (AI-drawn nodes). */
  sublabel?: string;
  /** Who made it: the AI (draw_sketch) or the user. Edits by the user keep the origin. */
  origin: "agent" | "user";
  /** Freehand strokes inside it, most likely a handwritten label (only readable in the image). */
  handwriting?: boolean;
}

export interface SketchEdge {
  id: string;
  /** Node id, or undefined if this end of the arrow is not attached to anything. */
  from?: string;
  to?: string;
  label?: string;
  /** "directed" = arrowhead at `to`; "both" = arrowheads at both ends; "none" = plain line. */
  direction: "directed" | "both" | "none";
  dashed: boolean;
  elementId: string;
  /** Drawn freehand and recognized as a connection. */
  handDrawn?: boolean;
  /** Set when the AI drew this edge: the id it used (also used as `id`). */
  llmId?: string;
  origin: "agent" | "user";
}

export interface SketchGroup {
  id: string;
  label: string;
  /** "frame" = an Excalidraw frame; "container" = a shape drawn around other shapes. */
  source: "frame" | "container";
  /** Parent group, for nested boundaries (e.g. subnet inside a VPC). */
  parentId?: string;
  elementId: string;
  handwriting?: boolean;
  /** Set when the AI drew this group with draw_sketch: the id it used (also used as `id`). */
  llmId?: string;
  origin: "agent" | "user";
}

export interface SketchGraph {
  nodes: SketchNode[];
  edges: SketchEdge[];
  groups: SketchGroup[];
  /** Free-standing text that is not a label of anything. */
  notes: string[];
  /** Number of freehand pencil strokes (meaning only visible in the image). */
  freehandStrokes: number;
}
