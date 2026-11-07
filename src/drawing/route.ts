/**
 * Edge routing outside the auto layout: edges of manually placed nodes, edges added by a patch,
 * waypoints (via), and straight / curved routes. Orthogonal routes avoid every node: first the
 * cheap candidates (straight, L and Z shapes between the facing sides), then an A* search over
 * a sparse grid built from the obstacles' borders.
 */
import { center, exitPoint, exitPointEllipse, inflate, segmentHitsBox, simplify, union } from "./geom.js";
import type { Box, Pt, Side } from "./types.js";

export interface RouteEnd {
  box: Box;
  ellipse?: boolean;
  side?: Side;
}

export interface RouteOptions {
  route: "orthogonal" | "straight" | "curved";
  via?: Pt[];
  direction: "LR" | "TB";
}

/** Clearance between a routed edge and the nodes it passes. */
const MARGIN = 10;
/** How far an orthogonal edge leaves a node before it may turn. */
const STUB = 20;
const BEND_COST = 40;

type RealSide = Exclude<Side, "auto">;
const NORMAL: Record<RealSide, Pt> = { top: [0, -1], right: [1, 0], bottom: [0, 1], left: [-1, 0] };

function portOf(b: Box, side: RealSide): Pt {
  const [cx, cy] = center(b);
  if (side === "top") return [cx, b.y1];
  if (side === "bottom") return [cx, b.y2];
  if (side === "left") return [b.x1, cy];
  return [b.x2, cy];
}

const hits = (pts: Pt[], obstacles: Box[]) => {
  for (let i = 1; i < pts.length; i++) for (const o of obstacles) if (segmentHitsBox(pts[i - 1], pts[i], o)) return true;
  return false;
};

function cost(pts: Pt[]): number {
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += Math.abs(pts[i][0] - pts[i - 1][0]) + Math.abs(pts[i][1] - pts[i - 1][1]);
  return len + BEND_COST * Math.max(0, pts.length - 2);
}

/** Sides to try, best first: facing sides along the main direction, then the others. */
function sideOrder(from: Box, to: Box, direction: "LR" | "TB"): RealSide[] {
  const [ax, ay] = center(from);
  const [bx, by] = center(to);
  const dx = bx - ax;
  const dy = by - ay;
  const h: RealSide = dx >= 0 ? "right" : "left";
  const v: RealSide = dy >= 0 ? "bottom" : "top";
  const horizontalFirst = Math.abs(dx) * (direction === "LR" ? 1.3 : 1) >= Math.abs(dy) * (direction === "TB" ? 1.3 : 1);
  const first = horizontalFirst ? [h, v] : [v, h];
  const opposite: Record<RealSide, RealSide> = { top: "bottom", bottom: "top", left: "right", right: "left" };
  return [...first, opposite[first[1]], opposite[first[0]]];
}

const OPPOSITE: Record<RealSide, RealSide> = { top: "bottom", bottom: "top", left: "right", right: "left" };

/** A* over the grid of obstacle borders. Returns the inner path between the two stubs. */
function gridRoute(start: Pt, goal: Pt, obstacles: Box[], region: Box): Pt[] | undefined {
  const inRegion = obstacles.filter((o) => o.x2 >= region.x1 && o.x1 <= region.x2 && o.y2 >= region.y1 && o.y1 <= region.y2);
  const uniq = (v: number[]) => [...new Set(v.map((n) => Math.round(n * 10) / 10))].sort((p, q) => p - q);
  const xs = uniq([start[0], goal[0], region.x1, region.x2, ...inRegion.flatMap((o) => [o.x1, o.x2])]);
  const ys = uniq([start[1], goal[1], region.y1, region.y2, ...inRegion.flatMap((o) => [o.y1, o.y2])]);
  if (xs.length * ys.length > 250_000) return undefined;
  const xi = new Map(xs.map((x, i) => [x, i]));
  const yi = new Map(ys.map((y, i) => [y, i]));
  const sx = xi.get(Math.round(start[0] * 10) / 10)!;
  const sy = yi.get(Math.round(start[1] * 10) / 10)!;
  const gx = xi.get(Math.round(goal[0] * 10) / 10)!;
  const gy = yi.get(Math.round(goal[1] * 10) / 10)!;
  const W = xs.length;
  const key = (ix: number, iy: number, d: number) => (iy * W + ix) * 5 + d;
  const best = new Map<number, number>();
  const prev = new Map<number, number>();
  // Binary heap of [f, g, ix, iy, dir].
  const heap: [number, number, number, number, number][] = [];
  const push = (n: [number, number, number, number, number]) => {
    heap.push(n);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  const h = (ix: number, iy: number) => Math.abs(xs[ix] - goal[0]) + Math.abs(ys[iy] - goal[1]);
  const startKey = key(sx, sy, 4);
  best.set(startKey, 0);
  push([h(sx, sy), 0, sx, sy, 4]);
  const DIRS: [number, number][] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  let expanded = 0;
  while (heap.length && expanded < 200_000) {
    const [, g, ix, iy, d] = pop();
    const k = key(ix, iy, d);
    if (g > (best.get(k) ?? Infinity)) continue;
    expanded++;
    if (ix === gx && iy === gy) {
      const path: Pt[] = [];
      let cur: number | undefined = k;
      while (cur !== undefined) {
        const cell = Math.floor(cur / 5);
        path.push([xs[cell % W], ys[Math.floor(cell / W)]]);
        cur = prev.get(cur);
      }
      return simplify(path.reverse());
    }
    for (let nd = 0; nd < 4; nd++) {
      const nx = ix + DIRS[nd][0];
      const ny = iy + DIRS[nd][1];
      if (nx < 0 || ny < 0 || nx >= W || ny >= ys.length) continue;
      const p: Pt = [xs[ix], ys[iy]];
      const q: Pt = [xs[nx], ys[ny]];
      if (inRegion.some((o) => segmentHitsBox(p, q, o))) continue;
      const ng = g + Math.abs(q[0] - p[0]) + Math.abs(q[1] - p[1]) + (d !== 4 && d !== nd ? BEND_COST : 0);
      const nk = key(nx, ny, nd);
      if (ng < (best.get(nk) ?? Infinity)) {
        best.set(nk, ng);
        prev.set(nk, k);
        push([ng + h(nx, ny), ng, nx, ny, nd]);
      }
    }
  }
  return undefined;
}

/**
 * Route one edge. `others` are the boxes of every node except the two ends.
 * Returns absolute points and whether the route is clear of all nodes.
 */
export function routeEdge(a: RouteEnd, b: RouteEnd, others: Box[], opts: RouteOptions): { points: Pt[]; clear: boolean } {
  const obstacles = others.map((o) => inflate(o, MARGIN));
  const ends = [inflate(a.box, MARGIN - 2), inflate(b.box, MARGIN - 2)];
  const exit = (end: RouteEnd, toward: Pt): Pt => {
    if (end.side && end.side !== "auto") return portOf(end.box, end.side);
    return end.ellipse ? exitPointEllipse(end.box, toward) : exitPoint(end.box, toward);
  };

  if (opts.via?.length) {
    const via = opts.via;
    const start = exit(a, via[0]);
    const end = exit(b, via[via.length - 1]);
    let pts: Pt[] = [start, ...via, end];
    if (opts.route === "orthogonal") {
      const ortho: Pt[] = [pts[0]];
      for (let i = 1; i < pts.length; i++) {
        const p = ortho[ortho.length - 1];
        const q = pts[i];
        if (p[0] !== q[0] && p[1] !== q[1]) ortho.push([q[0], p[1]]);
        ortho.push(q);
      }
      pts = simplify(ortho);
    }
    return { points: pts, clear: !hits(pts, obstacles) };
  }

  if (opts.route === "straight") {
    const pts = [exit(a, center(b.box)), exit(b, center(a.box))];
    return { points: pts, clear: !hits(pts, obstacles) };
  }

  const sidesA: RealSide[] = a.side && a.side !== "auto" ? [a.side] : sideOrder(a.box, b.box, opts.direction);
  const sidesB: RealSide[] = b.side && b.side !== "auto" ? [b.side] : sideOrder(b.box, a.box, opts.direction);
  const pairs: [RealSide, RealSide][] = [];
  for (const sa of sidesA) for (const sb of sidesB) pairs.push([sa, sb]);
  // Facing pairs first (right->left when b is to the right, ...).
  pairs.sort((p, q) => Number(q[1] === OPPOSITE[q[0]]) - Number(p[1] === OPPOSITE[p[0]]) || sidesA.indexOf(p[0]) - sidesA.indexOf(q[0]));

  const all = [...obstacles, ...ends];
  let bestPath: Pt[] | undefined;
  let bestCost = Infinity;
  const consider = (pts: Pt[], penalty = 0) => {
    const s = simplify(pts);
    if (s.some((p, i) => i > 0 && Math.abs(p[0] - s[i - 1][0]) > 0.01 && Math.abs(p[1] - s[i - 1][1]) > 0.01)) return;
    // Must not cut through other nodes, nor back through its own ends (except the stubs).
    if (hits(s, obstacles) || hits(s.slice(1, -1), ends)) return;
    const c = cost(s) + penalty;
    if (c < bestCost) {
      bestCost = c;
      bestPath = s;
    }
  };
  // Facing sides that overlap: a straight line through the middle of the overlap.
  const ov = (a1: number, a2: number, b1: number, b2: number) => [Math.max(a1, b1), Math.min(a2, b2)] as const;
  if (!a.side || a.side === "auto") {
    const [oy1, oy2] = ov(a.box.y1, a.box.y2, b.box.y1, b.box.y2);
    const [ox1, ox2] = ov(a.box.x1, a.box.x2, b.box.x1, b.box.x2);
    if (oy2 - oy1 > 8) {
      const y = (oy1 + oy2) / 2;
      if (b.box.x1 > a.box.x2) consider([[a.box.x2, y], [b.box.x1, y]]);
      if (a.box.x1 > b.box.x2) consider([[a.box.x1, y], [b.box.x2, y]]);
    }
    if (ox2 - ox1 > 8) {
      const x = (ox1 + ox2) / 2;
      if (b.box.y1 > a.box.y2) consider([[x, a.box.y2], [x, b.box.y1]]);
      if (a.box.y1 > b.box.y2) consider([[x, a.box.y1], [x, b.box.y2]]);
    }
  }
  pairs.forEach(([sa, sb], rank) => {
    const pa = portOf(a.box, sa);
    const pb = portOf(b.box, sb);
    const na = NORMAL[sa];
    const nb = NORMAL[sb];
    const sA: Pt = [pa[0] + na[0] * STUB, pa[1] + na[1] * STUB];
    const sB: Pt = [pb[0] + nb[0] * STUB, pb[1] + nb[1] * STUB];
    const mx = (sA[0] + sB[0]) / 2;
    const my = (sA[1] + sB[1]) / 2;
    const penalty = rank * 15;
    if (Math.abs(sA[0] - sB[0]) < 0.01 || Math.abs(sA[1] - sB[1]) < 0.01) consider([pa, sA, sB, pb], penalty);
    consider([pa, sA, [sB[0], sA[1]], sB, pb], penalty);
    consider([pa, sA, [sA[0], sB[1]], sB, pb], penalty);
    consider([pa, sA, [mx, sA[1]], [mx, sB[1]], sB, pb], penalty);
    consider([pa, sA, [sA[0], my], [sB[0], my], sB, pb], penalty);
    // Facing sides close together: turn halfway between them instead of after a full stub.
    if (sb === OPPOSITE[sa]) {
      const hx = (pa[0] + pb[0]) / 2;
      const hy = (pa[1] + pb[1]) / 2;
      if (sa === "left" || sa === "right") consider([pa, [hx, pa[1]], [hx, pb[1]], pb], penalty);
      else consider([pa, [pa[0], hy], [pb[0], hy], pb], penalty);
    }
  });
  if (!bestPath) {
    const region = inflate(union([a.box, b.box]), 400);
    for (const [sa, sb] of pairs.slice(0, 4)) {
      const pa = portOf(a.box, sa);
      const pb = portOf(b.box, sb);
      const sA: Pt = [pa[0] + NORMAL[sa][0] * STUB, pa[1] + NORMAL[sa][1] * STUB];
      const sB: Pt = [pb[0] + NORMAL[sb][0] * STUB, pb[1] + NORMAL[sb][1] * STUB];
      const inner = gridRoute(sA, sB, all, union([region, inflate(union([a.box, b.box, ...others]), 60)]));
      if (inner) consider([pa, ...inner, pb]);
      if (bestPath) break;
    }
  }
  if (bestPath) return { points: bestPath, clear: true };
  const pts = [exit(a, center(b.box)), exit(b, center(a.box))];
  return { points: pts, clear: false };
}
