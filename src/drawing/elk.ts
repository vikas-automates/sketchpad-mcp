/**
 * Auto layout with ELK (Eclipse Layout Kernel, elkjs): layered (Sugiyama) layout with groups as
 * compound nodes, crossing minimization, orthogonal edge routing around nodes, edge labels placed
 * inline in space reserved for them, and edges into the same node merged onto a shared trunk.
 */
import ELK from "elkjs/lib/elk.bundled.js";
import { union } from "./geom.js";
import type { Box, Pt, Side } from "./types.js";

export interface ElkNodeIn {
  id: string;
  width: number;
  height: number;
  group?: string;
}
export interface ElkGroupIn {
  id: string;
  parent?: string;
  titleWidth: number;
  titleHeight: number;
}
export interface ElkEdgeIn {
  id: string;
  from: string;
  to: string;
  labelWidth?: number;
  labelHeight?: number;
  fromSide?: Side;
  toSide?: Side;
}
export interface ElkResult {
  nodes: Map<string, Box>;
  groups: Map<string, Box>;
  edges: Map<string, { points: Pt[]; label?: Pt }>;
  bbox: Box;
}

/** Inner padding of a group box around its members. */
export const GROUP_PAD = 24;
/** Room for the group title above the members: Excalidraw's text padding + offsets + a gap. */
export const TITLE_CLEARANCE = 5 + 4 + 14;
/** Padding drawn around an edge label (the line is hidden behind it). */
export const LABEL_PAD_X = 8;
export const LABEL_PAD_Y = 4;

interface ElkSection {
  id?: string;
  startPoint: { x: number; y: number };
  endPoint: { x: number; y: number };
  bendPoints?: { x: number; y: number }[];
  incomingSections?: string[];
  outgoingSections?: string[];
}

/** An edge crossing group borders can come back in several sections: chain them start to end. */
function orderSections(sections: ElkSection[]): ElkSection[] {
  if (sections.length < 2) return sections;
  const byId = new Map(sections.map((s) => [s.id, s]));
  let cur = sections.find((s) => !s.incomingSections?.length) ?? sections[0];
  const out: ElkSection[] = [];
  while (cur && !out.includes(cur)) {
    out.push(cur);
    cur = byId.get(cur.outgoingSections?.[0])!;
  }
  return out.length === sections.length ? out : sections;
}

let engine: InstanceType<typeof ELK> | undefined;
const elk = () => (engine ??= new ELK());

const SIDE: Record<Exclude<Side, "auto">, string> = { top: "NORTH", right: "EAST", bottom: "SOUTH", left: "WEST" };

interface ElkNode {
  id: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  children?: ElkNode[];
  ports?: { id: string; width: number; height: number; layoutOptions: Record<string, string> }[];
  layoutOptions?: Record<string, string>;
}

export async function layoutElk(
  nodes: ElkNodeIn[],
  groups: ElkGroupIn[],
  edges: ElkEdgeIn[],
  direction: "LR" | "TB",
): Promise<ElkResult> {
  const N = (id: string) => `n:${id}`;
  const G = (id: string) => `g:${id}`;
  const groupById = new Map(groups.map((g) => [g.id, g]));

  // Only groups that (transitively) contain a node take part; an empty compound node has no size.
  const used = new Set<string>();
  for (const n of nodes) {
    let gid = n.group;
    while (gid && groupById.has(gid) && !used.has(gid)) {
      used.add(gid);
      gid = groupById.get(gid)!.parent;
    }
  }

  const root: ElkNode = {
    id: "root",
    children: [],
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": direction === "LR" ? "RIGHT" : "DOWN",
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.layered.mergeEdges": "true",
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
      "elk.layered.nodePlacement.strategy": "BRANDES_KOEPF",
      "elk.layered.nodePlacement.bk.fixedAlignment": "BALANCED",
      "elk.spacing.nodeNode": "32",
      "elk.layered.spacing.nodeNodeBetweenLayers": "56",
      "elk.spacing.edgeNode": "20",
      "elk.layered.spacing.edgeNodeBetweenLayers": "20",
      "elk.spacing.edgeEdge": "14",
      "elk.layered.spacing.edgeEdgeBetweenLayers": "12",
      "elk.spacing.edgeLabel": "4",
      "elk.spacing.componentComponent": "64",
      "elk.json.edgeCoords": "ROOT",
      "elk.json.shapeCoords": "ROOT",
    },
  };
  const elkNodes = new Map<string, ElkNode>();
  for (const gid of used) {
    const g = groupById.get(gid)!;
    elkNodes.set(G(gid), {
      id: G(gid),
      children: [],
      layoutOptions: {
        "elk.padding": `[top=${Math.ceil(g.titleHeight + TITLE_CLEARANCE)},left=${GROUP_PAD},bottom=${GROUP_PAD},right=${GROUP_PAD}]`,
        "elk.nodeSize.constraints": "MINIMUM_SIZE",
        "elk.nodeSize.minimum": `(${Math.ceil(g.titleWidth + 30)}, 40)`,
      },
    });
  }
  for (const gid of used) {
    const parent = groupById.get(gid)!.parent;
    (parent && used.has(parent) ? elkNodes.get(G(parent))! : root).children!.push(elkNodes.get(G(gid))!);
  }
  for (const n of nodes) {
    const node: ElkNode = { id: N(n.id), width: n.width, height: n.height };
    elkNodes.set(N(n.id), node);
    (n.group && used.has(n.group) ? elkNodes.get(G(n.group))! : root).children!.push(node);
  }

  const ref = (id: string) => (elkNodes.has(N(id)) ? N(id) : G(id));
  const elkEdges = [];
  for (const e of edges) {
    const ends = [
      { id: e.from, side: e.fromSide, tag: "s" },
      { id: e.to, side: e.toSide, tag: "t" },
    ].map(({ id, side, tag }) => {
      const owner = elkNodes.get(ref(id));
      if (!owner) return undefined;
      if (!side || side === "auto") return owner.id;
      const port = `p:${e.id}:${tag}`;
      owner.ports = [...(owner.ports ?? []), { id: port, width: 1, height: 1, layoutOptions: { "elk.port.side": SIDE[side] } }];
      owner.layoutOptions = { ...owner.layoutOptions, "elk.portConstraints": "FIXED_SIDE" };
      return port;
    });
    if (!ends[0] || !ends[1]) continue;
    elkEdges.push({
      id: `e:${e.id}`,
      sources: [ends[0]],
      targets: [ends[1]],
      ...(e.labelWidth
        ? {
            labels: [
              {
                id: `l:${e.id}`,
                text: "label",
                width: e.labelWidth + 2 * LABEL_PAD_X,
                height: (e.labelHeight ?? 0) + 2 * LABEL_PAD_Y,
                layoutOptions: { "elk.edgeLabels.inline": "true", "elk.edgeLabels.placement": "CENTER" },
              },
            ],
          }
        : {}),
    });
  }

  const out = (await elk().layout({ ...root, edges: elkEdges } as never)) as unknown as ElkNode & {
    edges: { id: string; sections?: ElkSection[]; labels?: { x: number; y: number; width: number; height: number }[] }[];
  };

  const nodeBoxes = new Map<string, Box>();
  const groupBoxes = new Map<string, Box>();
  const walk = (n: ElkNode) => {
    for (const c of n.children ?? []) {
      const b = { x1: c.x!, y1: c.y!, x2: c.x! + c.width!, y2: c.y! + c.height! };
      if (c.id.startsWith("n:")) nodeBoxes.set(c.id.slice(2), b);
      else groupBoxes.set(c.id.slice(2), b);
      walk(c);
    }
  };
  walk(out);

  const edgeResult = new Map<string, { points: Pt[]; label?: Pt }>();
  for (const e of out.edges ?? []) {
    const sections = orderSections(e.sections ?? []);
    if (!sections.length) continue;
    const points: Pt[] = [];
    for (const s of sections) {
      for (const p of [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]) {
        const last = points[points.length - 1];
        if (!last || Math.abs(last[0] - p.x) > 0.01 || Math.abs(last[1] - p.y) > 0.01) points.push([p.x, p.y]);
      }
    }
    const l = e.labels?.[0];
    edgeResult.set(e.id.slice(2), { points, ...(l ? { label: [l.x + l.width / 2, l.y + l.height / 2] as Pt } : {}) });
  }
  const bbox = union([...nodeBoxes.values(), ...groupBoxes.values()]);
  return { nodes: nodeBoxes, groups: groupBoxes, edges: edgeResult, bbox };
}
