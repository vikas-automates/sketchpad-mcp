import { graphFromElements, withoutAiNotes, type DrawElement } from "../serializer/index.js";
import type { SketchGraph } from "../serializer/types.js";
import type { Annotations, Severity } from "../shared.js";

/**
 * Turns the model's feedback into drawing instructions ("skeletons") placed
 * around the user's sketch. Pure geometry: no Excalidraw import, so it is unit
 * tested in Node; the UI passes the result to convertToExcalidrawElements.
 */

export type Skeleton = Record<string, unknown> & { type: string; x: number; y: number };

interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export const SEVERITY_STYLE: Record<Severity, { label: string; bg: string; stroke: string }> = {
  issue: { label: "Issue", bg: "#ffc9c9", stroke: "#e03131" },
  suggestion: { label: "Suggestion", bg: "#e5dbff", stroke: "#7048e8" },
  question: { label: "Question", bg: "#fff3bf", stroke: "#f08c00" },
  praise: { label: "Nice", bg: "#d3f9d8", stroke: "#2f9e44" },
};
export const SUGGESTION_STROKE = "#7048e8";

const NOTE_WIDTH = 280;
const NODE_W = 210;
const AI_NOTE = { sketchpadRole: "ai-note" };

function boxOf(el: DrawElement): Box {
  const x1 = Math.min(el.x, el.x + el.width);
  const y1 = Math.min(el.y, el.y + el.height);
  return { x1, y1, x2: x1 + Math.abs(el.width), y2: y1 + Math.abs(el.height) };
}

const centerOf = (b: Box): [number, number] => [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2];

function overlaps(a: Box, b: Box, gap = 20): boolean {
  return a.x1 < b.x2 + gap && a.x2 + gap > b.x1 && a.y1 < b.y2 + gap && a.y2 + gap > b.y1;
}

function union(boxes: Box[]): Box {
  if (!boxes.length) return { x1: 0, y1: 0, x2: 0, y2: 0 };
  return {
    x1: Math.min(...boxes.map((b) => b.x1)),
    y1: Math.min(...boxes.map((b) => b.y1)),
    x2: Math.max(...boxes.map((b) => b.x2)),
    y2: Math.max(...boxes.map((b) => b.y2)),
  };
}

/** Point where the line from the box center towards `toward` leaves the box. */
function exitPoint(b: Box, toward: [number, number]): [number, number] {
  const [cx, cy] = centerOf(b);
  const dx = toward[0] - cx;
  const dy = toward[1] - cy;
  if (dx === 0 && dy === 0) return [cx, cy];
  const hw = (b.x2 - b.x1) / 2;
  const hh = (b.y2 - b.y1) / 2;
  const t = Math.min(dx ? hw / Math.abs(dx) : Infinity, dy ? hh / Math.abs(dy) : Infinity);
  return [cx + dx * t, cy + dy * t];
}

export function wrap(text: string, width: number): string {
  const lines: string[] = [];
  for (const paragraph of text.split(/\n/)) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (line && (line + " " + word).length > width) {
        lines.push(line);
        line = word;
      } else {
        line = line ? `${line} ${word}` : word;
      }
    }
    lines.push(line);
  }
  return lines.join("\n");
}

function arrow(from: [number, number], to: [number, number], extra: Record<string, unknown>): Skeleton {
  return {
    type: "arrow",
    x: from[0],
    y: from[1],
    width: to[0] - from[0],
    height: to[1] - from[1],
    points: [
      [0, 0],
      [to[0] - from[0], to[1] - from[1]],
    ],
    endArrowhead: "arrow",
    startArrowhead: null,
    ...extra,
  };
}

/**
 * Build the overlay for `annotations` on top of `elements`.
 * Returns skeletons for: suggested components and connections (dashed purple,
 * kept if the user keeps them) and sticky notes with leader lines (never sent back).
 */
export function buildAnnotationSkeletons(elements: readonly DrawElement[], annotations: Annotations): Skeleton[] {
  const userEls = withoutAiNotes(elements.filter((el) => !el.isDeleted));
  const graph: SketchGraph = graphFromElements(userEls);
  const byId = new Map(userEls.map((el) => [el.id, el]));
  const occupied: Box[] = userEls.filter((el) => el.type !== "arrow" && el.type !== "line").map(boxOf);
  const scene = union(userEls.map(boxOf));
  const out: Skeleton[] = [];

  const suggested = new Map<string, Box>();
  const norm = (s: string) => s.trim().toLowerCase();

  /** Resolve an id (n1/g1/e1) or a label to a box on the canvas. */
  const resolve = (ref: string | undefined): Box | undefined => {
    if (!ref) return undefined;
    const r = ref.trim();
    const node = graph.nodes.find((n) => n.id === r || n.llmId === r) ?? graph.groups.find((g) => g.id === r || g.llmId === r);
    if (node) return boxOf(byId.get(node.elementId)!);
    const edge = graph.edges.find((e) => e.id === r);
    if (edge) {
      const el = byId.get(edge.elementId)!;
      const pts = el.points?.length ? el.points : [[0, 0] as const, [el.width, el.height] as const];
      const [mx, my] = pts[Math.floor(pts.length / 2)];
      const [px, py] = pts.length % 2 === 0 ? pts[pts.length / 2 - 1] : [mx, my];
      const x = el.x + (mx + px) / 2;
      const y = el.y + (my + py) / 2;
      return { x1: x - 4, y1: y - 4, x2: x + 4, y2: y + 4 };
    }
    const wanted = norm(r);
    const labeled =
      [...graph.nodes, ...graph.groups].find((n) => norm(n.label) === wanted) ??
      [...graph.nodes, ...graph.groups].find((n) => n.label && norm(n.label).includes(wanted));
    if (labeled) return boxOf(byId.get(labeled.elementId)!);
    return suggested.get(wanted);
  };

  // 1. Suggested components, placed next to what they relate to without overlapping anything.
  annotations.addNodes.forEach((node) => {
    const anchor = resolve(node.near);
    const text = wrap(node.label, 22);
    const NODE_H = Math.max(70, text.split("\n").length * 25 + 24);
    const candidates: Box[] = [];
    // An explicit position wins; otherwise next to its anchor, then a free slot under the sketch.
    if (node.x !== undefined && node.y !== undefined) candidates.push({ x1: node.x, y1: node.y, x2: node.x + NODE_W, y2: node.y + NODE_H });
    if (anchor) {
      const [cx] = centerOf(anchor);
      const below = { x1: cx - NODE_W / 2, y1: anchor.y2 + 70, x2: cx + NODE_W / 2, y2: anchor.y2 + 70 + NODE_H };
      const right = { x1: anchor.x2 + 90, y1: anchor.y1, x2: anchor.x2 + 90 + NODE_W, y2: anchor.y1 + NODE_H };
      const above = { x1: cx - NODE_W / 2, y1: anchor.y1 - 70 - NODE_H, x2: cx + NODE_W / 2, y2: anchor.y1 - 70 };
      const left = { x1: anchor.x1 - 90 - NODE_W, y1: anchor.y1, x2: anchor.x1 - 90, y2: anchor.y1 + NODE_H };
      candidates.push(below, right, above, left);
    }
    // Fallback: a row under the whole sketch.
    // Fallback: a grid under the whole sketch, enough slots for the maximum number of suggestions.
    for (let k = 0; k < 60; k++) {
      const x = scene.x1 + (k % 6) * (NODE_W + 40);
      const y = scene.y2 + 110 + Math.floor(k / 6) * (NODE_H + 40);
      candidates.push({ x1: x, y1: y, x2: x + NODE_W, y2: y + NODE_H });
    }
    const spot =
      node.x !== undefined && node.y !== undefined
        ? candidates[0]
        : (candidates.find((c) => !occupied.some((o) => overlaps(c, o))) ?? candidates[candidates.length - 1]);
    occupied.push(spot);
    suggested.set(norm(node.label), spot);
    out.push({
      type: "rectangle",
      x: spot.x1,
      y: spot.y1,
      width: NODE_W,
      height: NODE_H,
      strokeColor: SUGGESTION_STROKE,
      backgroundColor: "#f3f0ff",
      fillStyle: "solid",
      strokeStyle: "dashed",
      roundness: { type: 3 },
      label: { text, strokeColor: SUGGESTION_STROKE },
      customData: { sketchpadRole: "ai-suggestion", ...(node.kind ? { kind: node.kind } : {}) },
    });
  });

  // 2. Suggested connections.
  for (const edge of annotations.addEdges) {
    const a = resolve(edge.from);
    const b = resolve(edge.to);
    if (!a || !b) continue;
    const start = exitPoint(a, centerOf(b));
    const end = exitPoint(b, centerOf(a));
    out.push(
      arrow(start, end, {
        strokeColor: SUGGESTION_STROKE,
        strokeStyle: "dashed",
        customData: { sketchpadRole: "ai-suggestion" },
        ...(edge.label ? { label: { text: edge.label, strokeColor: SUGGESTION_STROKE } } : {}),
      }),
    );
  }

  // 3. Sticky notes in a column to the right of everything, each next to its target where possible.
  const all = union(occupied.length ? occupied : [scene]);
  const columnX = all.x2 + 140;
  let nextY = all.y1;
  const notes = annotations.notes
    .map((note) => ({ note, target: resolve(note.target) }))
    .sort((p, q) => (p.target ? centerOf(p.target)[1] : Infinity) - (q.target ? centerOf(q.target)[1] : Infinity));
  for (const { note, target } of notes) {
    const style = SEVERITY_STYLE[note.severity ?? "suggestion"];
    const body = wrap(`${style.label}: ${note.text}`, 26);
    const height = body.split("\n").length * 24 + 36;
    const y = Math.max(nextY, target ? centerOf(target)[1] - height / 2 : nextY);
    nextY = y + height + 20;
    const noteBox = { x1: columnX, y1: y, x2: columnX + NOTE_WIDTH, y2: y + height };
    out.push({
      type: "rectangle",
      x: columnX,
      y,
      width: NOTE_WIDTH,
      height,
      strokeColor: style.stroke,
      backgroundColor: style.bg,
      fillStyle: "solid",
      roundness: { type: 3 },
      label: { text: body, fontSize: 16, textAlign: "left", verticalAlign: "middle" },
      customData: AI_NOTE,
    });
    if (target) {
      const from = exitPoint(noteBox, centerOf(target));
      const to = exitPoint(target, centerOf(noteBox));
      out.push(arrow(from, to, { strokeColor: style.stroke, strokeStyle: "dotted", strokeWidth: 1, customData: AI_NOTE }));
    }
  }

  // 4. Overall summary above the sketch.
  if (annotations.summary?.trim()) {
    const body = wrap(`Feedback: ${annotations.summary.trim()}`, 70);
    out.push({
      type: "text",
      x: all.x1,
      y: all.y1 - 40 - body.split("\n").length * 25,
      text: body,
      fontSize: 18,
      strokeColor: SUGGESTION_STROKE,
      customData: AI_NOTE,
    });
  }

  return out;
}
