import { recognizeInk } from "./recognizeInk.js";
import type { NodeKind, NodeShape, SketchEdge, SketchGraph, SketchGroup, SketchNode } from "./types.js";

/**
 * The subset of an Excalidraw element this module reads. Kept local so the
 * serializer has no dependency on the Excalidraw package and runs anywhere
 * (browser, Node, tests).
 */
export interface DrawElement {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  isDeleted?: boolean;
  text?: string;
  originalText?: string;
  containerId?: string | null;
  frameId?: string | null;
  name?: string | null;
  points?: readonly (readonly [number, number])[];
  startBinding?: { elementId: string } | null;
  endBinding?: { elementId: string } | null;
  startArrowhead?: string | null;
  endArrowhead?: string | null;
  strokeStyle?: string;
  customData?: Record<string, unknown> | null;
}

interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const SHAPE_TYPES = new Set(["rectangle", "ellipse", "diamond"]);
const FRAME_TYPES = new Set(["frame", "magicframe"]);
const NODE_KINDS = new Set<NodeKind>([
  "box",
  "text",
  "client",
  "service",
  "database",
  "queue",
  "cache",
  "external",
  "note",
  "process",
  "document",
]);

/** How far (px) outside a shape an unbound arrow end may land and still count as attached. */
const SNAP_DISTANCE = 24;
/** How close (px) a free text must be to an arrow to count as its label. */
const EDGE_LABEL_DISTANCE = 30;

/**
 * The id draw_sketch gave an element, when the AI drew it. Copies the user makes of such an
 * element keep its customData but get a new element id, so they count as the user's.
 */
export function llmIdOf(el: DrawElement): string | undefined {
  const cd = el.customData;
  return cd?.sketchpadRole === "llm-drawn" && typeof cd.llmId === "string" && el.id.startsWith("llm-")
    ? String(cd.llmId).replace("→", "->")
    : undefined;
}
const llmRole = (el: DrawElement) => (llmIdOf(el) ? (el.customData?.llm as string | undefined) : undefined);

/** Elements the sketchpad itself added as AI feedback, which are not part of the user's model. */

export function isAiNote(el: DrawElement): boolean {
  return el.customData?.sketchpadRole === "ai-note";
}

/** Drop AI feedback elements, including the text bound inside them. */
export function withoutAiNotes<T extends DrawElement>(elements: readonly T[]): T[] {
  const noteIds = new Set(elements.filter(isAiNote).map((el) => el.id));
  return elements.filter((el) => !isAiNote(el) && !(el.containerId && noteIds.has(el.containerId)));
}

function boxOf(el: DrawElement): Box {
  const x1 = Math.min(el.x, el.x + el.width);
  const y1 = Math.min(el.y, el.y + el.height);
  return { x1, y1, x2: x1 + Math.abs(el.width), y2: y1 + Math.abs(el.height) };
}

function area(b: Box): number {
  return (b.x2 - b.x1) * (b.y2 - b.y1);
}

function center(b: Box): [number, number] {
  return [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2];
}

function containsPoint(b: Box, [px, py]: [number, number], pad = 0): boolean {
  return px >= b.x1 - pad && px <= b.x2 + pad && py >= b.y1 - pad && py <= b.y2 + pad;
}

function containsBox(outer: Box, inner: Box, tolerance = 2): boolean {
  return (
    inner.x1 >= outer.x1 - tolerance &&
    inner.y1 >= outer.y1 - tolerance &&
    inner.x2 <= outer.x2 + tolerance &&
    inner.y2 <= outer.y2 + tolerance &&
    area(outer) > area(inner)
  );
}

function absolutePoints(el: DrawElement): [number, number][] {
  const pts = el.points?.length ? el.points : [[0, 0] as const, [el.width, el.height] as const];
  return pts.map(([px, py]) => [el.x + px, el.y + py]);
}

function distanceToSegment(
  [px, py]: [number, number],
  [ax, ay]: [number, number],
  [bx, by]: [number, number],
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function distanceToPolyline(p: [number, number], pts: [number, number][]): number {
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) best = Math.min(best, distanceToSegment(p, pts[i - 1], pts[i]));
  return best;
}

function cleanText(el: DrawElement): string {
  return (el.originalText ?? el.text ?? "").replace(/\s+/g, " ").trim();
}

/** Sort by rows (top to bottom), then left to right — the order people read a diagram. */
function readingOrder(a: Box, b: Box): number {
  const [ax, ay] = center(a);
  const [bx, by] = center(b);
  const rowA = Math.round(ay / 60);
  const rowB = Math.round(by / 60);
  return rowA !== rowB ? rowA - rowB : ax - bx;
}

/**
 * Convert raw Excalidraw elements into a graph of components, connections and groups.
 *
 * Handles the ways people actually draw, not only the "correct" way:
 * - labels typed inside a shape (bound text) or just placed on top of it (free text)
 * - arrows glued to shapes (bindings) or merely ending near them
 * - boundaries drawn as a big box around other boxes, or as Excalidraw frames
 * - finger/pen sketches: closed loops become components, strokes between them connections
 */
export function graphFromElements(elements: readonly DrawElement[]): SketchGraph {
  const ink = recognizeInk(withoutAiNotes(elements.filter((el) => !el.isDeleted)));
  const live = ink.elements;
  const leftoverInk = live.filter((el) => el.type === "freedraw");
  const byId = new Map(live.map((el) => [el.id, el]));

  const shapes = live.filter((el) => SHAPE_TYPES.has(el.type));
  const frames = live.filter((el) => FRAME_TYPES.has(el.type));
  const connectors = live.filter((el) => el.type === "arrow" || el.type === "line");
  const texts = live.filter((el) => el.type === "text");

  const boxes = new Map(live.map((el) => [el.id, boxOf(el)]));
  const box = (el: DrawElement) => boxes.get(el.id)!;

  // A shape drawn around at least one other shape is a boundary (VPC, "Backend", ...), not a component.
  // AI-drawn nodes and groups say what they are; geometry decides only for the user's shapes.
  const containerIds = new Set(
    shapes
      .filter((outer) =>
        llmRole(outer) === "group" ||
        (llmRole(outer) !== "node" && shapes.some((inner) => inner !== outer && containsBox(box(outer), box(inner)))),
      )
      .map((el) => el.id),
  );

  // Bound text (typed inside a shape or on an arrow) is that element's label.
  const labels = new Map<string, string[]>();
  const addLabel = (ownerId: string, text: string) => {
    if (text) labels.set(ownerId, [...(labels.get(ownerId) ?? []), text]);
  };
  const freeTexts: DrawElement[] = [];
  const sublabels = new Map<string, string>();
  for (const t of texts) {
    if (t.containerId && byId.has(t.containerId)) addLabel(t.containerId, cleanText(t));
    // An AI node with a sublabel has its label and sublabel as texts grouped with the shape.
    else if (llmRole(t) === "label" && t.id.endsWith("-t") && byId.has(t.id.slice(0, -2))) addLabel(t.id.slice(0, -2), cleanText(t));
    else if (llmRole(t) === "sublabel" && t.id.endsWith("-s") && byId.has(t.id.slice(0, -2))) sublabels.set(t.id.slice(0, -2), cleanText(t));
    else freeTexts.push(t);
  }

  // Ids first (they only depend on position), labels are filled in at the end.
  // Outer boundaries before the ones nested in them, so g1 is always the outermost.
  const groupEls = [...frames, ...shapes.filter((s) => containerIds.has(s.id))].sort(
    (a, b) => area(box(b)) - area(box(a)) || readingOrder(box(a), box(b)),
  );
  // AI-drawn parts keep the ids the AI gave them; the user's get n1, g1, e1, ... (skipping those).
  const taken = new Set(live.map(llmIdOf).filter((id): id is string => Boolean(id)));
  const numbered = (prefix: string) => {
    let i = 0;
    return () => {
      let id: string;
      do id = `${prefix}${++i}`;
      while (taken.has(id));
      return id;
    };
  };
  const nextGroup = numbered("g");
  const groupIdByEl = new Map(groupEls.map((el) => [el.id, llmIdOf(el) ?? nextGroup()]));
  const nodeEls = shapes.filter((s) => !containerIds.has(s.id)).sort((a, b) => readingOrder(box(a), box(b)));
  const nextNode = numbered("n");
  const nodeIdByEl = new Map(nodeEls.map((el) => [el.id, llmIdOf(el) ?? nextNode()]));
  const nextEdge = numbered("e");

  const refOf = (elementId: string | undefined): string | undefined =>
    elementId ? (nodeIdByEl.get(elementId) ?? groupIdByEl.get(elementId)) : undefined;

  const smallestShapeContaining = (p: [number, number], pad = 0): DrawElement | undefined =>
    shapes
      .filter((s) => containsPoint(box(s), p, pad))
      .sort((a, b) => area(box(a)) - area(box(b)))[0];

  const resolveEnd = (binding: { elementId: string } | null | undefined, point: [number, number]) =>
    refOf(binding?.elementId) ?? refOf(smallestShapeContaining(point, SNAP_DISTANCE)?.id);

  // Edges.
  const edges: SketchEdge[] = [];
  const edgePoints = new Map<SketchEdge, [number, number][]>();
  for (const el of [...connectors].sort((a, b) => readingOrder(box(a), box(b)))) {
    const pts = absolutePoints(el);
    let from = resolveEnd(el.startBinding, pts[0]);
    let to = resolveEnd(el.endBinding, pts[pts.length - 1]);
    // A plain line attached to nothing is decoration (underline, divider), not a connection.
    if (el.type === "line" && !from && !to) continue;

    const startHead = Boolean(el.startArrowhead);
    const endHead = el.type === "arrow" ? Boolean(el.endArrowhead) : false;
    let direction: SketchEdge["direction"] = "none";
    if (startHead && endHead) direction = "both";
    else if (endHead) direction = "directed";
    else if (startHead) {
      direction = "directed";
      [from, to] = [to, from];
    }

    const edgeLlmId = llmIdOf(el);
    const edge: SketchEdge = {
      id: edgeLlmId ?? nextEdge(),
      direction,
      dashed: el.strokeStyle === "dashed" || el.strokeStyle === "dotted",
      elementId: el.id,
      origin: edgeLlmId ? "agent" : "user",
    };
    if (edgeLlmId) edge.llmId = edgeLlmId;
    if (from) edge.from = from;
    if (to) edge.to = to;
    const label = (labels.get(el.id) ?? []).join(" ");
    if (label) edge.label = label;
    if (ink.handDrawn.has(el.id)) edge.handDrawn = true;
    edges.push(edge);
    edgePoints.set(edge, pts);
  }

  // Free text: on a component -> its label; next to an arrow -> the arrow's label;
  // inside a boundary -> the boundary's name; anywhere else -> a note.
  const notes: string[] = [];
  for (const t of [...freeTexts].sort((a, b) => readingOrder(box(a), box(b)))) {
    const text = cleanText(t);
    if (!text) continue;
    const c = center(box(t));
    const owner = smallestShapeContaining(c);
    if (owner && !containerIds.has(owner.id)) {
      addLabel(owner.id, text);
      continue;
    }
    const nearest = edges
      .filter((e) => !e.label)
      .map((e) => ({ e, d: distanceToPolyline(c, edgePoints.get(e)!) }))
      .sort((a, b) => a.d - b.d)[0];
    if (nearest && nearest.d <= EDGE_LABEL_DISTANCE) nearest.e.label = text;
    else if (owner) addLabel(owner.id, text);
    else notes.push(text);
  }
  const labelOf = (elementId: string) => (labels.get(elementId) ?? []).join(" ");

  // Leftover freehand strokes inside a shape are most likely its handwritten label.
  const inked = new Set(
    leftoverInk.map((stroke) => smallestShapeContaining(center(box(stroke)))?.id).filter((id): id is string => Boolean(id)),
  );

  /** The innermost group that encloses an element (by geometry or by frame membership). */
  const enclosingGroup = (el: DrawElement): string | undefined => {
    const b = box(el);
    const enclosing = groupEls
      .filter((g) => g.id !== el.id && (containsBox(box(g), b) || (FRAME_TYPES.has(g.type) && el.frameId === g.id)))
      .sort((a, c) => area(box(a)) - area(box(c)))[0];
    return enclosing ? groupIdByEl.get(enclosing.id) : undefined;
  };

  const groups: SketchGroup[] = groupEls.map((el) => {
    const isFrame = FRAME_TYPES.has(el.type);
    const group: SketchGroup = {
      id: groupIdByEl.get(el.id)!,
      label: (isFrame ? (el.name ?? "").trim() : "") || labelOf(el.id),
      source: isFrame ? "frame" : "container",
      elementId: el.id,
      origin: llmIdOf(el) ? "agent" : "user",
    };
    const parentId = enclosingGroup(el);
    if (parentId) group.parentId = parentId;
    if (inked.has(el.id)) group.handwriting = true;
    const llmId = llmIdOf(el);
    if (llmId) group.llmId = llmId;
    return group;
  });

  const nodes: SketchNode[] = nodeEls.map((el) => {
    const node: SketchNode = {
      id: nodeIdByEl.get(el.id)!,
      label: labelOf(el.id),
      shape: el.type as NodeShape,
      elementId: el.id,
      origin: llmIdOf(el) ? "agent" : "user",
    };
    const sub = sublabels.get(el.id);
    if (sub) node.sublabel = sub;
    const kind = el.customData?.kind as NodeKind | undefined;
    if (kind && NODE_KINDS.has(kind)) node.kind = kind;
    const groupId = enclosingGroup(el);
    if (groupId) node.groupId = groupId;
    if (ink.handDrawn.has(el.id)) node.handDrawn = true;
    if (inked.has(el.id)) node.handwriting = true;
    const llmId = llmIdOf(el);
    if (llmId) node.llmId = llmId;
    return node;
  });

  return {
    nodes,
    edges,
    groups,
    notes,
    freehandStrokes: leftoverInk.length,
  };
}
