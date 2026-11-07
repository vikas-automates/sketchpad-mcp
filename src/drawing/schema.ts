/**
 * Input schemas for draw_sketch and open_sketchpad's `initial` (zod -> JSON Schema for the model).
 * Types and enums are checked here; every rule that needs an id in its error message (lengths,
 * references, duplicates, manual positions) is checked in validate.ts, so errors can say
 * "node 'emb_i': label is 214 characters; max 200" instead of "nodes.6.label: too long".
 */
import { z } from "zod";
import { DRAW_NODE_KINDS, SIDES } from "./types.js";

export const MAX_NODES = 150;
export const MAX_EDGES = 250;
export const MAX_GROUPS = 20;
export const LIMITS = { nodeLabel: 200, sublabel: 200, edgeLabel: 60, groupLabel: 80, id: 64, via: 20 } as const;

const coord = z.number().finite();
const size = z.number().finite().positive();

export const drawNodeSchema = z
  .object({
    id: z.string().describe("Your own id, unique across nodes and groups, e.g. 'api' or 'vector_db'. Letters, digits, _ - . : (max 64)."),
    label: z.string().describe('Text in the box (max 200 chars). Wraps automatically at ~28 chars; "\\n" forces a line break.'),
    sublabel: z.string().optional().describe('Smaller second line(s) under the label, e.g. "Postgres 16" (max 200, may contain "\\n").'),
    kind: z
      .enum(DRAW_NODE_KINDS)
      .optional()
      .describe('Shape: box (default), service, database (ellipse), queue, cache, client, external, note, process, document, or text (no border).'),
    x: coord.optional().describe("Top-left x. Required for layout 'manual' (new nodes); optional with 'auto' (pins the node)."),
    y: coord.optional(),
    w: size.optional().describe("Width. Optional: boxes are sized to fit the text and only grow."),
    h: size.optional(),
    group: z.string().optional().describe("Id of the group (container) this node is in."),
    style: z.enum(["solid", "dashed"]).optional().describe("Border style (default solid)."),
    tone: z.enum(["neutral", "accent"]).optional().describe("accent highlights the node (default neutral)."),
  })
  .strict();

export const drawEdgeSchema = z
  .object({
    id: z.string().optional().describe('Optional id. Default: "from->to" (e.g. "api->db"); use it to patch or remove the edge.'),
    from: z.string().describe("Node or group id."),
    to: z.string().describe("Node or group id."),
    label: z.string().optional().describe("Short text on the arrow (max 60 chars)."),
    direction: z.enum(["forward", "both", "none"]).optional().describe("forward (default): arrowhead at 'to'; both: at both ends; none: plain line."),
    route: z.enum(["orthogonal", "straight", "curved"]).optional().describe("Default orthogonal (right angles, routed around nodes)."),
    via: z
      .array(z.object({ x: coord, y: coord }).strict())
      .optional()
      .describe("Optional waypoints the edge must pass through (max 20)."),
    fromSide: z.enum(SIDES).optional().describe("Side of 'from' the edge leaves (default auto)."),
    toSide: z.enum(SIDES).optional().describe("Side of 'to' the edge enters (default auto)."),
    style: z.enum(["solid", "dashed"]).optional(),
  })
  .strict();

export const drawGroupSchema = z
  .object({
    id: z.string().describe("Group id, unique across nodes and groups."),
    label: z.string().describe("Title shown in the group's top-left corner (max 80 chars)."),
    children: z.array(z.string()).optional().describe("Node ids (or group ids, max 2 levels of groups) inside it. Alternative to node.group."),
    x: coord.optional().describe("Manual box. Omit to fit the box around its children."),
    y: coord.optional(),
    w: size.optional(),
    h: size.optional(),
    style: z.enum(["dashed", "solid"]).optional().describe("Border style (default dashed)."),
  })
  .strict();

/** The diagram and how to apply it: shared by draw_sketch and open_sketchpad's `initial`. */
export const diagramShape = {
  mode: z
    .enum(["replace", "patch"])
    .optional()
    .describe(
      "replace: remove everything you drew before and draw this diagram (default when creating a sketch). " +
        "patch: apply these nodes/edges/groups/remove to your existing drawing; same id = update in place, everything else stays where it is (default with sketchId).",
    ),
  layout: z
    .enum(["auto", "manual"])
    .optional()
    .describe("auto (default, recommended): layered layout, you give no coordinates. manual: you give x/y for every new node."),
  direction: z.enum(["LR", "TB"]).optional().describe("Auto layout direction: LR = left to right (default), TB = top to bottom."),
  nodes: z.array(drawNodeSchema).max(MAX_NODES, `at most ${MAX_NODES} nodes per call`).optional(),
  edges: z.array(drawEdgeSchema).max(MAX_EDGES, `at most ${MAX_EDGES} edges per call`).optional(),
  groups: z.array(drawGroupSchema).max(MAX_GROUPS, `at most ${MAX_GROUPS} groups per call`).optional(),
  remove: z
    .array(z.string())
    .max(400)
    .optional()
    .describe("patch only: ids of nodes, edges or groups to delete. A node's edges go with it; a group's children stay."),
};

export const drawSketchShape = {
  sketchId: z.string().optional().describe("Omit to create a new sketch (it opens in the chat). Pass it to change an existing sketch."),
  title: z.string().max(80).optional().describe("Sketch title, e.g. 'Hybrid RAG system'."),
  ...diagramShape,
  image: z.boolean().optional().describe("Return a PNG of the result (default true). Set false to save tokens on small patches."),
};

export const drawSketchSchema = z.object(drawSketchShape).strict();
export const diagramSchema = z.object(diagramShape).strict();
export type DiagramArgs = z.infer<typeof diagramSchema>;
