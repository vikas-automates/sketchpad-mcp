/**
 * Auto-layout with dagre: layered (Sugiyama) layout with compound groups. dagre is small
 * (~50 KB) and fast enough for the Cloudflare free plan's per-request CPU budget, handles cycles,
 * edges between groups, and reserves room for edge labels so they never sit on a node.
 */
import dagre from "@dagrejs/dagre";
import type { Box } from "./types.js";

export interface LayoutNode {
  id: string;
  width: number;
  height: number;
  group?: string;
}
export interface LayoutGroup {
  id: string;
  parent?: string;
  /** Size of the title shown in the group's top-left corner. */
  titleWidth: number;
  titleHeight: number;
}
export interface LayoutEdge {
  key: string;
  from: string;
  to: string;
  labelWidth?: number;
  labelHeight?: number;
}
export interface LayoutResult {
  nodes: Map<string, Box>;
  groups: Map<string, Box>;
  edges: Map<string, [number, number][]>;
  bbox: Box;
}

/** Inner padding of a group box around its members. */
export const GROUP_PAD = 24;
/** Room a group title needs above the members: Excalidraw's text padding + gap below the title. */
const TITLE_CLEARANCE = 5 + 12;

const boxAround = (cx: number, cy: number, w: number, h: number): Box => ({
  x1: cx - w / 2,
  y1: cy - h / 2,
  x2: cx + w / 2,
  y2: cy + h / 2,
});

export function union(boxes: Box[]): Box {
  return {
    x1: Math.min(...boxes.map((b) => b.x1)),
    y1: Math.min(...boxes.map((b) => b.y1)),
    x2: Math.max(...boxes.map((b) => b.x2)),
    y2: Math.max(...boxes.map((b) => b.y2)),
  };
}

/**
 * Make the label point the exact middle point of the polyline, which is where Excalidraw
 * draws an arrow's label (so the label stays in the space dagre reserved for it).
 */
export function centerOnLabel(points: [number, number][], label: [number, number]): [number, number][] {
  if (points.length < 2) return points;
  let idx = 0;
  points.forEach((p, i) => {
    if (Math.hypot(p[0] - label[0], p[1] - label[1]) < Math.hypot(points[idx][0] - label[0], points[idx][1] - label[1])) idx = i;
  });
  if (idx === 0 || idx === points.length - 1) {
    // Label not on the path (rare): put it in the middle of the longest segment.
    let best = 1;
    for (let i = 1; i < points.length; i++) {
      const len = (k: number) => Math.hypot(points[k][0] - points[k - 1][0], points[k][1] - points[k - 1][1]);
      if (len(i) > len(best)) best = i;
    }
    points = [...points.slice(0, best), label, ...points.slice(best)];
    idx = best;
  }
  const left = points.slice(0, idx + 1);
  const right = points.slice(idx);
  const split = (side: [number, number][]) => {
    let longest = 1;
    for (let i = 1; i < side.length; i++) {
      const len = (k: number) => Math.hypot(side[k][0] - side[k - 1][0], side[k][1] - side[k - 1][1]);
      if (len(i) > len(longest)) longest = i;
    }
    const [a, b] = [side[longest - 1], side[longest]];
    side.splice(longest, 0, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
  };
  while (left.length < right.length) split(left);
  while (right.length < left.length) split(right);
  return [...left, ...right.slice(1)];
}

export function layoutGraph(
  nodes: LayoutNode[],
  groups: LayoutGroup[],
  edges: LayoutEdge[],
  direction: "LR" | "TB",
): LayoutResult {
  const g = new dagre.graphlib.Graph({ compound: true, multigraph: true });
  g.setGraph({
    rankdir: direction,
    nodesep: direction === "LR" ? 46 : 56,
    ranksep: direction === "LR" ? 64 : 64,
    // Also the gap between neighbouring groups.
    edgesep: 50,
    marginx: 0,
    marginy: 0,
  });
  g.setDefaultEdgeLabel(() => ({}));

  // Only groups that (transitively) contain a node are given to dagre; empty clusters break it.
  const groupById = new Map(groups.map((gr) => [gr.id, gr]));
  const used = new Set<string>();
  for (const n of nodes) {
    let gid = n.group;
    while (gid && groupById.has(gid) && !used.has(gid)) {
      used.add(gid);
      gid = groupById.get(gid)!.parent;
    }
  }
  for (const gid of used) g.setNode(gid, {});
  for (const gid of used) {
    const parent = groupById.get(gid)!.parent;
    if (parent && used.has(parent)) g.setParent(gid, parent);
  }
  for (const n of nodes) {
    g.setNode(n.id, { width: n.width, height: n.height });
    if (n.group && used.has(n.group)) g.setParent(n.id, n.group);
  }
  for (const e of edges) {
    const label = e.labelWidth ? { width: e.labelWidth + 12, height: (e.labelHeight ?? 0) + 8, labelpos: "c" as const } : {};
    g.setEdge(e.from, e.to, { ...label }, e.key);
  }

  dagre.layout(g);

  const nodeBoxes = new Map<string, Box>();
  for (const n of nodes) {
    const v = g.node(n.id);
    nodeBoxes.set(n.id, boxAround(v.x!, v.y!, n.width, n.height));
  }

  // Group boxes: dagre's cluster bounds (its margins are ~40-50px, enough for the title), grown
  // only where a title or a nested group needs more room.
  const groupBoxes = new Map<string, Box>();
  const depth = (gid: string) => (groupById.get(gid)?.parent && used.has(groupById.get(gid)!.parent!) ? 1 : 0);
  for (const gid of [...used].sort((a, b) => depth(b) - depth(a))) {
    const v = g.node(gid);
    let box = boxAround(v.x!, v.y!, v.width!, v.height!);
    const members = [
      ...nodes.filter((n) => n.group === gid).map((n) => nodeBoxes.get(n.id)!),
      ...[...used].filter((c) => groupById.get(c)!.parent === gid).map((c) => groupBoxes.get(c)!),
    ];
    if (members.length) {
      const inner = union(members);
      const gr = groupById.get(gid)!;
      box = {
        x1: Math.min(box.x1, inner.x1 - GROUP_PAD),
        y1: Math.min(box.y1, inner.y1 - gr.titleHeight - TITLE_CLEARANCE),
        x2: Math.max(box.x2, inner.x2 + GROUP_PAD, box.x1 + gr.titleWidth + 2 * 5),
        y2: Math.max(box.y2, inner.y2 + GROUP_PAD),
      };
    }
    groupBoxes.set(gid, box);
  }

  const edgePoints = new Map<string, [number, number][]>();
  for (const e of edges) {
    const label = g.edge({ v: e.from, w: e.to, name: e.key });
    let pts = (label.points ?? []).map((p: { x: number; y: number }) => [p.x, p.y] as [number, number]);
    if (e.labelWidth && label.x !== undefined && label.y !== undefined) pts = centerOnLabel(pts, [label.x, label.y]);
    edgePoints.set(e.key, pts);
  }

  const all = [...nodeBoxes.values(), ...groupBoxes.values()];
  const bbox = all.length ? union(all) : { x1: 0, y1: 0, x2: 0, y2: 0 };
  return { nodes: nodeBoxes, groups: groupBoxes, edges: edgePoints, bbox };
}
