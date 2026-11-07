/** Small geometry helpers shared by layout, routing and the warning checks. */
import type { Box, Pt } from "./types.js";

export function union(boxes: Box[]): Box {
  if (!boxes.length) return { x1: 0, y1: 0, x2: 0, y2: 0 };
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const b of boxes) {
    x1 = Math.min(x1, b.x1);
    y1 = Math.min(y1, b.y1);
    x2 = Math.max(x2, b.x2);
    y2 = Math.max(y2, b.y2);
  }
  return { x1, y1, x2, y2 };
}

export const shift = (b: Box, dx: number, dy: number): Box => ({ x1: b.x1 + dx, y1: b.y1 + dy, x2: b.x2 + dx, y2: b.y2 + dy });
export const inflate = (b: Box, d: number): Box => ({ x1: b.x1 - d, y1: b.y1 - d, x2: b.x2 + d, y2: b.y2 + d });
export const center = (b: Box): Pt => [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2];
export const width = (b: Box) => b.x2 - b.x1;
export const height = (b: Box) => b.y2 - b.y1;
export const boxAt = (x: number, y: number, w: number, h: number): Box => ({ x1: x, y1: y, x2: x + w, y2: y + h });

/** Strict overlap (touching edges do not count). */
export const overlaps = (a: Box, b: Box, gap = 0) => a.x1 < b.x2 + gap && a.x2 + gap > b.x1 && a.y1 < b.y2 + gap && a.y2 + gap > b.y1;
export const contains = (outer: Box, inner: Box, tol = 0.5) =>
  inner.x1 >= outer.x1 - tol && inner.y1 >= outer.y1 - tol && inner.x2 <= outer.x2 + tol && inner.y2 <= outer.y2 + tol;

/** Does segment p-q pass through the interior of box b? (Liang-Barsky clipping.) */
export function segmentHitsBox(p: Pt, q: Pt, b: Box): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = q[0] - p[0];
  const dy = q[1] - p[1];
  const clip = (den: number, num: number): boolean => {
    if (den === 0) return num < 0;
    const t = num / den;
    if (den > 0) {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    }
    return true;
  };
  // Strict interior: shrink by a hair so a line running along a border does not count.
  const e = 0.01;
  if (
    clip(dx, b.x1 + e - p[0]) &&
    clip(-dx, p[0] - (b.x2 - e)) &&
    clip(dy, b.y1 + e - p[1]) &&
    clip(-dy, p[1] - (b.y2 - e))
  ) {
    return t1 - t0 > 1e-6 || (t0 === t1 && dx === 0 && dy === 0);
  }
  return false;
}

export const polylineHitsBox = (pts: Pt[], b: Box) => pts.some((p, i) => i > 0 && segmentHitsBox(pts[i - 1], p, b));

/** Point where the ray from the box center towards `toward` leaves the box. */
export function exitPoint(b: Box, toward: Pt): Pt {
  const [cx, cy] = center(b);
  const dx = toward[0] - cx;
  const dy = toward[1] - cy;
  if (!dx && !dy) return [cx, cy];
  const t = Math.min(dx ? width(b) / 2 / Math.abs(dx) : Infinity, dy ? height(b) / 2 / Math.abs(dy) : Infinity);
  return [cx + dx * t, cy + dy * t];
}

/** Same as exitPoint for an ellipse inscribed in the box. */
export function exitPointEllipse(b: Box, toward: Pt): Pt {
  const [cx, cy] = center(b);
  const dx = toward[0] - cx;
  const dy = toward[1] - cy;
  if (!dx && !dy) return [cx, cy];
  const a = width(b) / 2;
  const c = height(b) / 2;
  const t = 1 / Math.sqrt((dx * dx) / (a * a) + (dy * dy) / (c * c));
  return [cx + dx * t, cy + dy * t];
}

export const round = (n: number) => Math.round(n * 10) / 10;

/** Drop repeated and collinear middle points. */
export function simplify(pts: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && Math.abs(last[0] - p[0]) < 0.01 && Math.abs(last[1] - p[1]) < 0.01) continue;
    out.push(p);
    while (out.length >= 3) {
      const [a, b, c] = out.slice(-3);
      const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
      const sameDir = (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]) >= 0;
      if (Math.abs(cross) < 0.01 && sameDir) out.splice(out.length - 2, 1);
      else break;
    }
  }
  return out;
}

export function polylineLength(pts: Pt[]): number {
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return len;
}

/** The point halfway along the polyline. */
export function midpointOf(pts: Pt[]): Pt {
  let rest = polylineLength(pts) / 2;
  for (let i = 1; i < pts.length; i++) {
    const seg = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    if (seg >= rest && seg > 0) {
      const t = rest / seg;
      return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t];
    }
    rest -= seg;
  }
  return pts[pts.length - 1];
}

/**
 * Make `label` (a point on the path) the exact middle point of the polyline, which is where
 * Excalidraw draws an arrow's label. Points are only added on existing segments, so the drawn
 * path does not change.
 */
export function centerOnLabel(points: Pt[], label: Pt): Pt[] {
  if (points.length < 2) return points;
  let pts = points.map((p) => [p[0], p[1]] as Pt);
  // Find the segment the label lies on (closest), and insert it as a vertex.
  let bestSeg = 1;
  let bestD = Infinity;
  let bestPt: Pt = label;
  for (let i = 1; i < pts.length; i++) {
    const [a, b] = [pts[i - 1], pts[i]];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, ((label[0] - a[0]) * dx + (label[1] - a[1]) * dy) / len2)) : 0;
    const proj: Pt = [a[0] + dx * t, a[1] + dy * t];
    const d = Math.hypot(proj[0] - label[0], proj[1] - label[1]);
    if (d < bestD) {
      bestD = d;
      bestSeg = i;
      bestPt = proj;
    }
  }
  pts.splice(bestSeg, 0, bestPt);
  pts = pts.filter((p, i) => i === 0 || Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) > 0.01 || i === bestSeg);
  const idx = pts.findIndex((p) => p === bestPt);
  if (idx <= 0 || idx >= pts.length - 1) return points;
  const left = pts.slice(0, idx + 1);
  const right = pts.slice(idx);
  const split = (side: Pt[]) => {
    let longest = 1;
    const len = (k: number) => Math.hypot(side[k][0] - side[k - 1][0], side[k][1] - side[k - 1][1]);
    for (let i = 1; i < side.length; i++) if (len(i) > len(longest)) longest = i;
    const [a, b] = [side[longest - 1], side[longest]];
    side.splice(longest, 0, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
  };
  while (left.length < right.length) split(left);
  while (right.length < left.length) split(right);
  return [...left, ...right.slice(1)];
}
