/** Geometry checks on the finished drawing: what the model should look at and maybe patch. */
import { contains, overlaps, segmentHitsBox } from "./geom.js";
import type { Box, DrawWarning, Pt } from "./types.js";

export interface CheckNode {
  id: string;
  box: Box;
  group?: string;
}
export interface CheckGroup {
  id: string;
  box: Box;
  parent?: string;
  titleBox: Box;
}
export interface CheckEdge {
  id: string;
  from: string;
  to: string;
  points: Pt[];
  labelBox?: Box;
}

const MAX_WARNINGS = 40;
/** A node this far from everything else is probably a typo in manual coordinates. */
const FAR = 4000;

export function checkDrawing(
  nodes: CheckNode[],
  groups: CheckGroup[],
  edges: CheckEdge[],
  userBoxes: { id: string; box: Box }[],
): DrawWarning[] {
  const out: DrawWarning[] = [];
  const add = (w: DrawWarning) => out.push(w);
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const shrink = (b: Box, d: number): Box => ({ x1: b.x1 + d, y1: b.y1 + d, x2: b.x2 - d, y2: b.y2 - d });

  // Nodes on top of each other (or on the user's own shapes).
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      if (overlaps(nodes[i].box, nodes[j].box)) {
        add({ type: "overlap", ids: [nodes[i].id, nodes[j].id], message: `Nodes "${nodes[i].id}" and "${nodes[j].id}" overlap.` });
      }
    }
    for (const u of userBoxes) {
      if (overlaps(nodes[i].box, u.box)) add({ type: "overlap", ids: [nodes[i].id, u.id], message: `Node "${nodes[i].id}" overlaps the user's ${u.id}.` });
    }
  }

  // Group boxes: members inside, non-members outside, siblings apart.
  const ancestorsOf = (gid: string | undefined): string[] => {
    const outA: string[] = [];
    while (gid && !outA.includes(gid)) {
      outA.push(gid);
      gid = groupById.get(gid)?.parent;
    }
    return outA;
  };
  for (const g of groups) {
    for (const n of nodes) {
      const member = ancestorsOf(n.group).includes(g.id);
      if (member && !contains(g.box, n.box, 1)) add({ type: "outside_group", ids: [n.id, g.id], message: `Node "${n.id}" sticks out of its group "${g.id}".` });
      if (!member && overlaps(shrink(g.box, 1), n.box)) add({ type: "outside_group", ids: [n.id, g.id], message: `Node "${n.id}" is not in group "${g.id}" but sits on its box.` });
    }
  }
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      const [a, b] = [groups[i], groups[j]];
      const nested = ancestorsOf(a.id).includes(b.id) || ancestorsOf(b.id).includes(a.id);
      if (!nested && overlaps(a.box, b.box)) add({ type: "group_overlap", ids: [a.id, b.id], message: `Groups "${a.id}" and "${b.id}" overlap.` });
    }
  }

  // Edges through nodes they do not connect; labels on nodes or on each other.
  const nodeIds = new Set(nodes.map((n) => n.id));
  for (const e of edges) {
    const ends = new Set([e.from, e.to]);
    for (const n of nodes) {
      if (ends.has(n.id)) continue;
      // An edge to a group may start anywhere on its border, inside of which are its members.
      if ([e.from, e.to].some((end) => !nodeIds.has(end) && ancestorsOf(n.group).includes(end))) continue;
      const inner = shrink(n.box, 2);
      if (e.points.some((p, k) => k > 0 && segmentHitsBox(e.points[k - 1], p, inner))) {
        add({ type: "edge_crosses_node", ids: [e.id, n.id], message: `Edge "${e.id}" passes through node "${n.id}".` });
      }
    }
    if (e.labelBox) {
      for (const n of nodes) {
        if (overlaps(e.labelBox, shrink(n.box, 2))) add({ type: "label_overlap", ids: [e.id, n.id], message: `The label of edge "${e.id}" overlaps node "${n.id}".` });
      }
      for (const g of groups) {
        if (overlaps(e.labelBox, g.titleBox)) add({ type: "label_overlap", ids: [e.id, g.id], message: `The label of edge "${e.id}" overlaps the title of group "${g.id}".` });
      }
    }
  }
  const labeled = edges.filter((e) => e.labelBox);
  for (let i = 0; i < labeled.length; i++) {
    for (let j = i + 1; j < labeled.length; j++) {
      if (overlaps(labeled[i].labelBox!, labeled[j].labelBox!)) {
        add({ type: "label_overlap", ids: [labeled[i].id, labeled[j].id], message: `The labels of edges "${labeled[i].id}" and "${labeled[j].id}" overlap.` });
      }
    }
  }

  // Far-away nodes (probably wrong manual coordinates): they make the whole canvas zoom out.
  if (nodes.length > 1) {
    for (const n of nodes) {
      let nearest = Infinity;
      for (const m of nodes) {
        if (m === n) continue;
        const dx = Math.max(0, m.box.x1 - n.box.x2, n.box.x1 - m.box.x2);
        const dy = Math.max(0, m.box.y1 - n.box.y2, n.box.y1 - m.box.y2);
        nearest = Math.min(nearest, Math.hypot(dx, dy));
      }
      if (nearest > FAR) add({ type: "off_canvas", ids: [n.id], message: `Node "${n.id}" is ${Math.round(nearest)}px from everything else (check its x/y).` });
    }
  }

  if (out.length > MAX_WARNINGS) {
    const more = out.length - MAX_WARNINGS;
    return [...out.slice(0, MAX_WARNINGS), { type: out[MAX_WARNINGS].type, ids: [], message: `...and ${more} more warning(s).` }];
  }
  return out;
}
