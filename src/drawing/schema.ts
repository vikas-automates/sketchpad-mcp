/** Input schemas for draw_sketch and open_sketchpad's pre-populated diagram (zod -> JSON Schema for the model). */
import { z } from "zod";
import { DRAW_NODE_KINDS } from "./types.js";

export const MAX_NODES = 100;
export const MAX_EDGES = 200;
export const MAX_GROUPS = 30;

const id = z
  .string()
  .trim()
  .min(1, "must not be empty")
  .max(64, "must be at most 64 characters")
  .describe("Your own short id, unique in the diagram, e.g. 'api' or 'vector_db'.");

/** Edge endpoints: a node id, or one of the user's components by summary id (n3) or exact label. */
const ref = z.string().trim().min(1, "must not be empty").max(120, "must be at most 120 characters");

export const drawNodeSchema = z
  .object({
    id,
    label: z
      .string()
      .trim()
      .min(1, "must not be empty")
      .max(120, "must be at most 120 characters (shorten it; use \\n for line breaks)")
      .describe("Text shown in the box. Long text wraps automatically; use \\n to force a line break."),
    kind: z
      .enum(DRAW_NODE_KINDS)
      .default("box")
      .describe("Shape and color: client, service, database (cylinder-like ellipse), queue, cache, external, note, process, document, or box."),
    group: id.optional().describe("Id of the group this node belongs to."),
    x: z.number().finite().optional().describe("Manual position (top-left). Omit x and y to auto-layout (recommended)."),
    y: z.number().finite().optional(),
  })
  .strict();

export const drawEdgeSchema = z
  .object({
    from: ref.describe("Node id (from this call or drawn earlier), or a user component's id (n1) from get_sketch."),
    to: ref,
    label: z.string().trim().max(80, "must be at most 80 characters").optional().describe("Short text on the arrow, e.g. 'HTTPS'."),
    style: z.enum(["solid", "dashed"]).default("solid"),
    bidirectional: z.boolean().default(false).describe("Arrowheads on both ends."),
  })
  .strict();

export const drawGroupSchema = z
  .object({
    id,
    label: z.string().trim().min(1, "must not be empty").max(80, "must be at most 80 characters"),
    nodeIds: z
      .array(id)
      .max(MAX_NODES)
      .optional()
      .describe("Members: node ids, or ids of other groups to nest them (one level deep)."),
    style: z.enum(["dashed", "solid"]).default("dashed").describe("Boundary line style."),
  })
  .strict();

/** The diagram itself: shared by draw_sketch and open_sketchpad. */
export const diagramShape = {
  direction: z.enum(["LR", "TB"]).default("LR").describe("Auto-layout direction: LR = left to right, TB = top to bottom."),
  nodes: z.array(drawNodeSchema).max(MAX_NODES, `at most ${MAX_NODES} nodes per call`).default([]),
  edges: z.array(drawEdgeSchema).max(MAX_EDGES, `at most ${MAX_EDGES} edges per call`).default([]),
  groups: z.array(drawGroupSchema).max(MAX_GROUPS, `at most ${MAX_GROUPS} groups per call`).default([]),
};

export const drawSketchShape = {
  sketchId: z.string().min(1).describe("The sketchId from open_sketchpad."),
  mode: z
    .enum(["append", "replace"])
    .default("append")
    .describe("append (default): add to the canvas; re-sending a node id updates it. replace: redraw your diagram from scratch (the user's own drawing is kept)."),
  ...diagramShape,
};

export const drawSketchSchema = z.object(drawSketchShape).strict();
