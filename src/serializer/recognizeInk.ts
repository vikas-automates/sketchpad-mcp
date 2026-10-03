import type { DrawElement } from "./fromExcalidraw.js";

/**
 * Finger/pen sketches arrive as freehand strokes, which carry no structure. This recognizes the
 * two things that matter for a diagram, without changing what the user sees:
 *   - a closed loop is a component (or a boundary, if it encloses other components)
 *   - a stroke from one component to another is a connection; an arrowhead drawn at an end
 *     (a hook in the same stroke, or a separate short stroke) gives its direction
 * Everything else (handwriting, doodles) stays freehand and is described as "see image".
 */

type Pt = [number, number];
interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const SNAP = 28;
const MIN_SHAPE = 30;
const ARROWHEAD_MAX = 60;

const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);

function pointsOf(el: DrawElement): Pt[] {
  return (el.points ?? []).map(([px, py]) => [el.x + px, el.y + py] as Pt);
}

function bounds(pts: Pt[]): Box {
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
}

function pathLength(pts: Pt[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += dist(pts[i - 1], pts[i]);
  return total;
}

const near = (b: Box, p: Pt, pad: number) => p[0] >= b.x1 - pad && p[0] <= b.x2 + pad && p[1] >= b.y1 - pad && p[1] <= b.y2 + pad;

function isClosedLoop(pts: Pt[]): boolean {
  if (pts.length < 8) return false;
  const b = bounds(pts);
  const w = b.x2 - b.x1;
  const h = b.y2 - b.y1;
  if (w < MIN_SHAPE || h < MIN_SHAPE) return false;
  const gap = dist(pts[0], pts[pts.length - 1]);
  // Ends meet (allowing a sloppy close), and the stroke actually goes around rather than back and forth.
  return gap <= Math.max(24, 0.3 * Math.min(w, h)) && pathLength(pts) >= 1.3 * (w + h);
}

/**
 * If the stroke ends with a hook (pen goes past the tip and back), returns the tip index.
 * The tip is the point farthest from the other end; a meaningful path after it is the arrowhead.
 */
function hookTip(pts: Pt[], fromStart: boolean): number | undefined {
  const anchor = fromStart ? pts[pts.length - 1] : pts[0];
  let tip = 0;
  pts.forEach((p, i) => {
    if (dist(p, anchor) > dist(pts[tip], anchor)) tip = i;
  });
  const tail = fromStart ? pts.slice(0, tip + 1) : pts.slice(tip);
  const tailLength = pathLength(tail);
  return tailLength > 10 && tailLength > 0.12 * pathLength(pts) ? tip : undefined;
}

export interface InkResult {
  /** Input elements with recognized strokes replaced by equivalent rectangles/arrows. */
  elements: DrawElement[];
  /** Ids of synthetic elements that came from hand-drawn strokes. */
  handDrawn: Set<string>;
}

export function recognizeInk(elements: readonly DrawElement[]): InkResult {
  const handDrawn = new Set<string>();
  const strokes = elements.filter((el) => el.type === "freedraw" && (el.points?.length ?? 0) > 1);
  if (!strokes.length) return { elements: [...elements], handDrawn };

  const replaced = new Map<string, DrawElement | null>(); // null = consumed (arrowhead)

  // 1. Closed loops -> rectangles.
  const shapeBoxes: Box[] = elements
    .filter((el) => ["rectangle", "ellipse", "diamond"].includes(el.type))
    .map((el) => ({ x1: el.x, y1: el.y, x2: el.x + el.width, y2: el.y + el.height }));
  for (const s of strokes) {
    const pts = pointsOf(s);
    if (!isClosedLoop(pts)) continue;
    const b = bounds(pts);
    shapeBoxes.push(b);
    replaced.set(s.id, { id: s.id, type: "rectangle", x: b.x1, y: b.y1, width: b.x2 - b.x1, height: b.y2 - b.y1 });
    handDrawn.add(s.id);
  }

  const shapeAt = (p: Pt): number => {
    let best = -1;
    shapeBoxes.forEach((b, i) => {
      if (!near(b, p, SNAP)) return;
      const area = (b.x2 - b.x1) * (b.y2 - b.y1);
      if (best < 0 || area < (shapeBoxes[best].x2 - shapeBoxes[best].x1) * (shapeBoxes[best].y2 - shapeBoxes[best].y1)) best = i;
    });
    return best;
  };
  const insideAnyShape = (b: Box) => shapeBoxes.some((s) => b.x1 >= s.x1 && b.y1 >= s.y1 && b.x2 <= s.x2 && b.y2 <= s.y2);

  // 2. Strokes between two different shapes -> connections.
  const connectors: { el: DrawElement; start: Pt; end: Pt; startHead: boolean; endHead: boolean }[] = [];
  for (const s of strokes) {
    if (replaced.has(s.id)) continue;
    const pts = pointsOf(s);
    const b = bounds(pts);
    // Strokes fully inside a shape are handwriting, not connections.
    if (insideAnyShape(b) || pathLength(pts) < 40) continue;
    const endTip = hookTip(pts, false);
    const startTip = hookTip(pts, true);
    const start = startTip !== undefined ? pts[startTip] : pts[0];
    const end = endTip !== undefined ? pts[endTip] : pts[pts.length - 1];
    const a = shapeAt(start);
    const c = shapeAt(end);
    if (a < 0 || c < 0 || a === c) continue;
    connectors.push({ el: s, start, end, startHead: startTip !== undefined, endHead: endTip !== undefined });
  }

  // 3. Short separate strokes at a connector's end are its arrowhead.
  for (const s of strokes) {
    if (replaced.has(s.id) || connectors.some((c) => c.el === s)) continue;
    const pts = pointsOf(s);
    const b = bounds(pts);
    if (Math.hypot(b.x2 - b.x1, b.y2 - b.y1) > ARROWHEAD_MAX) continue;
    for (const c of connectors) {
      if (near(b, c.end, 12)) c.endHead = true;
      else if (near(b, c.start, 12)) c.startHead = true;
      else continue;
      replaced.set(s.id, null);
      break;
    }
  }

  for (const c of connectors) {
    replaced.set(c.el.id, {
      id: c.el.id,
      type: "arrow",
      x: c.start[0],
      y: c.start[1],
      width: c.end[0] - c.start[0],
      height: c.end[1] - c.start[1],
      points: [
        [0, 0],
        [c.end[0] - c.start[0], c.end[1] - c.start[1]],
      ],
      startArrowhead: c.startHead ? "arrow" : null,
      endArrowhead: c.endHead ? "arrow" : null,
    });
    handDrawn.add(c.el.id);
  }

  const out: DrawElement[] = [];
  for (const el of elements) {
    if (!replaced.has(el.id)) out.push(el);
    else if (replaced.get(el.id)) out.push(replaced.get(el.id)!);
  }
  return { elements: out, handDrawn };
}
