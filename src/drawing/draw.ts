/**
 * draw_sketch on the canvas data: validates the call, merges it with what the model drew before
 * (same id = update in place), lays out what has no position yet, routes edges, and turns the
 * result into Excalidraw elements next to whatever the user has drawn.
 *
 * Everything the model draws is tagged customData.origin = "agent" (and the v0.3 sketchpadRole),
 * plus the model's own id, so it can be patched, replaced or cleared while the user's own
 * strokes are never touched. The elements are ordinary editable shapes and arrows.
 */
import { graphFromElements, type DrawElement } from "../serializer/index.js";
import {
  edgeElements,
  edgeLabelSize,
  elementIds,
  groupElements,
  groupTitleSize,
  KIND_STYLE,
  BOUND_TEXT_PADDING,
  nodeElements,
  nodeSize,
  textRoom,
  type EdgeLook,
  type NodeLook,
} from "./elements.js";
import { GROUP_PAD, layoutElk, TITLE_CLEARANCE } from "./elk.js";
import { boxAt, center, centerOnLabel, contains, height, inflate, midpointOf, overlaps, round, shift, union, width } from "./geom.js";
import { routeEdge } from "./route.js";
import {
  LLM_ROLE,
  type Box,
  type DrawInput,
  type DrawResult,
  type DrawWarning,
  type El,
  type IndexEntry,
  type Pt,
  type Side,
} from "./types.js";
import { assignEdgeIds, validateDraw } from "./validate.js";
import { checkDrawing } from "./warnings.js";

/** Gap between the model's drawing and the user's own content. */
const GAP = 160;
const USER_PREFIX = "user:";

/** Drawn by the model (copies the user made of such elements get new ids and count as the user's). */
export const isLlmDrawn = (el: El) => el.customData?.sketchpadRole === LLM_ROLE && typeof el.id === "string" && el.id.startsWith("llm-");

function boxOf(el: El): Box {
  if (Array.isArray(el.points) && el.points.length) {
    const xs = el.points.map((p: number[]) => el.x + p[0]);
    const ys = el.points.map((p: number[]) => el.y + p[1]);
    return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
  }
  return { x1: el.x, y1: el.y, x2: el.x + el.width, y2: el.y + el.height };
}

interface NodeM {
  id: string;
  look: NodeLook;
  group?: string;
  box?: Box;
  /** Set when this call created, moved or resized it (its edges must be re-routed). */
  dirty: boolean;
  touched: boolean;
  drawnAt?: number;
  foreign: { id: string; type: string }[];
  ellipse: boolean;
}
interface GroupM {
  id: string;
  label: string;
  style: "solid" | "dashed";
  parent?: string;
  box?: Box;
  manualBox?: Box;
  touched: boolean;
  drawnAt?: number;
}
interface EdgeM {
  id: string;
  from: string;
  to: string;
  look: EdgeLook;
  via?: Pt[];
  fromSide?: Side;
  toSide?: Side;
  points?: Pt[];
  touched: boolean;
  drawnAt?: number;
}
interface Model {
  nodes: Map<string, NodeM>;
  groups: Map<string, GroupM>;
  edges: Map<string, EdgeM>;
}

const textOf = (el: El | undefined) => (el ? String(el.originalText ?? el.text ?? "") : "");

/** Rebuild what the model drew earlier from the canvas (the user may have edited labels or moved things). */
export function readModel(live: El[]): Model {
  const byId = new Map(live.map((el) => [el.id, el]));
  const model: Model = { nodes: new Map(), groups: new Map(), edges: new Map() };
  for (const el of live) {
    if (!isLlmDrawn(el)) continue;
    const cd = el.customData ?? {};
    if (cd.llm === "node" && !model.nodes.has(cd.llmId)) {
      const sub = textOf(byId.get(elementIds.sub(el.id)));
      model.nodes.set(cd.llmId, {
        id: cd.llmId,
        look: {
          label: textOf(byId.get(elementIds.text(el.id))) || cd.llmId,
          ...(sub ? { sublabel: sub } : {}),
          kind: cd.kind ?? "box",
          style: el.strokeStyle === "dashed" ? "dashed" : "solid",
          tone: cd.tone === "accent" ? "accent" : "neutral",
        },
        ...(cd.group ? { group: cd.group } : {}),
        box: boxOf(el),
        dirty: false,
        touched: false,
        drawnAt: cd.drawnAtVersion,
        foreign: ((el.boundElements ?? []) as { id: string; type: string }[]).filter((b) => !b.id.startsWith("llm-")),
        ellipse: el.type === "ellipse",
      });
    } else if (cd.llm === "group" && !model.groups.has(cd.llmId)) {
      model.groups.set(cd.llmId, {
        id: cd.llmId,
        label: textOf(byId.get(elementIds.text(el.id))) || cd.llmId,
        style: (cd.groupStyle ?? el.strokeStyle) === "solid" ? "solid" : "dashed",
        ...(cd.parent ? { parent: cd.parent } : {}),
        box: boxOf(el),
        touched: false,
        drawnAt: cd.drawnAtVersion,
      });
    }
  }
  // Trust a node's group only while it still sits in that group's box (the user may have dragged it out).
  for (const n of model.nodes.values()) {
    const g = n.group ? model.groups.get(n.group) : undefined;
    if (n.group && (!g || !contains(g.box!, { x1: center(n.box!)[0], y1: center(n.box!)[1], x2: center(n.box!)[0], y2: center(n.box!)[1] }))) delete n.group;
  }
  for (const g of model.groups.values()) if (g.parent && !model.groups.has(g.parent)) delete g.parent;
  for (const el of live) {
    const cd = el.customData ?? {};
    if (!isLlmDrawn(el) || cd.llm !== "edge") continue;
    const id = String(cd.llmId).replace("→", "->");
    const exists = (ref: string) => (ref.startsWith(USER_PREFIX) ? byId.has(ref.slice(USER_PREFIX.length)) : model.nodes.has(ref) || model.groups.has(ref));
    // An arrow whose node the user deleted is dropped rather than left dangling.
    if (!cd.from || !cd.to || !exists(cd.from) || !exists(cd.to) || model.edges.has(id)) continue;
    const label = textOf(byId.get(elementIds.text(el.id))) || textOf(live.find((t) => t.containerId === el.id));
    model.edges.set(id, {
      id,
      from: cd.from,
      to: cd.to,
      look: {
        ...(label ? { label } : {}),
        direction: el.startArrowhead && el.endArrowhead ? "both" : el.endArrowhead ? "forward" : "none",
        route: cd.route === "straight" || cd.route === "curved" ? cd.route : "orthogonal",
        style: el.strokeStyle === "dashed" ? "dashed" : "solid",
      },
      points: (el.points as Pt[]).map(([x, y]) => [el.x + x, el.y + y] as Pt),
      touched: false,
      drawnAt: cd.drawnAtVersion,
    });
  }
  return model;
}

/** Remove every model-drawn element, and references to them from the user's shapes. */
export function clearDrawn(elements: readonly El[]): El[] {
  const removed = new Set(elements.filter(isLlmDrawn).map((el) => el.id));
  return elements.filter((el) => !removed.has(el.id)).map((el) => withoutRefs(el, removed));
}

function withoutRefs(el: El, removed: Set<string>): El {
  const bound = (el.boundElements ?? []) as { id: string }[];
  const keep = bound.filter((b) => !removed.has(b.id));
  let next = keep.length === bound.length ? el : { ...el, boundElements: keep };
  for (const side of ["startBinding", "endBinding"] as const) {
    if (next[side] && removed.has(next[side].elementId)) next = { ...next, [side]: null };
  }
  return next;
}

/** Move an end point that sits on an ellipse's bounding box onto the ellipse, along its segment. */
function snapToEllipse(end: Pt, next: Pt, b: Box): Pt {
  const [cx, cy] = center(b);
  const a = width(b) / 2;
  const c = height(b) / 2;
  if (Math.abs(end[1] - next[1]) < 0.5) {
    const t = 1 - ((end[1] - cy) / c) ** 2;
    if (t <= 0) return end;
    const dx = a * Math.sqrt(t);
    return [end[0] <= cx ? cx - dx : cx + dx, end[1]];
  }
  if (Math.abs(end[0] - next[0]) < 0.5) {
    const t = 1 - ((end[0] - cx) / a) ** 2;
    if (t <= 0) return end;
    const dy = c * Math.sqrt(t);
    return [end[0], end[1] <= cy ? cy - dy : cy + dy];
  }
  return end;
}

export type DrawOutcome = { ok: false; errors: string[] } | ({ ok: true } & DrawResult);

export async function applyDraw(existing: readonly El[], input: DrawInput, version: number): Promise<DrawOutcome> {
  const mode = input.mode ?? "patch";
  const direction = input.direction ?? "LR";
  const warnings: DrawWarning[] = [];
  const live = existing.filter((el) => !el.isDeleted);
  const prev = readModel(live);
  const previousLayer = live.filter(isLlmDrawn);
  // Where the previous drawing's boxes were (arrows can bulge out; the layout's frame is its boxes).
  const previousShapes = previousLayer.filter((el) => el.customData?.llm === "node" || el.customData?.llm === "group");
  const previousBox = previousShapes.length ? union(previousShapes.map(boxOf)) : undefined;
  const userEls = live.filter((el) => !isLlmDrawn(el));
  const userById = new Map(userEls.map((el) => [el.id, el]));

  // The user's own components, addressable by their get_sketch ids (n1, n2, ...).
  const fullGraph = graphFromElements(live as DrawElement[]);
  const userNodeEl = new Map(fullGraph.nodes.filter((n) => !n.llmId && userById.has(n.elementId)).map((n) => [n.id, n.elementId]));

  const base: Model = mode === "replace" ? { nodes: new Map(), groups: new Map(), edges: new Map() } : prev;
  const errors = validateDraw(
    input,
    {
      nodes: new Set(base.nodes.keys()),
      groups: new Set(base.groups.keys()),
      edges: new Set(base.edges.keys()),
      groupParent: new Map([...base.groups.values()].map((g) => [g.id, g.parent])),
      nodeGroup: new Map([...base.nodes.values()].map((n) => [n.id, n.group])),
      userNodes: new Set(userNodeEl.keys()),
    },
    mode,
  );
  if (errors.length) return { ok: false, errors };

  const nodes = new Map([...base.nodes].map(([k, v]) => [k, { ...v }]));
  const groups = new Map([...base.groups].map(([k, v]) => [k, { ...v }]));
  const edges = new Map([...base.edges].map(([k, v]) => [k, { ...v }]));
  const created: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];

  // ---- 1. Removals (patch) ----
  for (const raw of input.remove ?? []) {
    const r = raw.trim().replace("→", "->");
    if (nodes.has(r)) {
      nodes.delete(r);
      removed.push(r);
      const cascade = [...edges.values()].filter((e) => e.from === r || e.to === r).map((e) => e.id);
      for (const id of cascade) edges.delete(id);
      if (cascade.length) {
        removed.push(...cascade);
        warnings.push({ type: "cascade", ids: cascade, message: `Removing "${r}" also removed its edge(s): ${cascade.join(", ")}.` });
      }
    } else if (groups.has(r)) {
      const parent = groups.get(r)!.parent;
      groups.delete(r);
      removed.push(r);
      for (const n of nodes.values()) if (n.group === r) n.group = parent;
      for (const g of groups.values()) if (g.parent === r) g.parent = parent;
      const cascade = [...edges.values()].filter((e) => e.from === r || e.to === r).map((e) => e.id);
      for (const id of cascade) edges.delete(id);
      if (cascade.length) removed.push(...cascade);
    } else if (edges.has(r)) {
      edges.delete(r);
      removed.push(r);
    } else {
      warnings.push({ type: "not_found", ids: [r], message: `remove: "${r}" was not found (already removed?).` });
    }
  }

  // ---- 2. Groups and nodes from this call (same id = update) ----
  for (const g of input.groups ?? []) {
    const ex = groups.get(g.id);
    const manual = g.x !== undefined && g.y !== undefined && g.w !== undefined && g.h !== undefined ? boxAt(g.x, g.y, g.w, g.h) : undefined;
    groups.set(g.id, {
      id: g.id,
      label: g.label.trim(),
      style: g.style ?? ex?.style ?? "dashed",
      ...(ex?.parent ? { parent: ex.parent } : {}),
      ...(ex?.box ? { box: ex.box } : {}),
      ...(manual ? { manualBox: manual } : {}),
      touched: true,
      drawnAt: version,
    });
    (ex ? updated : created).push(g.id);
  }
  for (const n of input.nodes ?? []) {
    const ex = nodes.get(n.id);
    const look: NodeLook = {
      label: n.label.trim(),
      ...(n.sublabel !== undefined ? (n.sublabel.trim() ? { sublabel: n.sublabel.trim() } : {}) : ex?.look.sublabel ? { sublabel: ex.look.sublabel } : {}),
      kind: n.kind ?? ex?.look.kind ?? "box",
      style: n.style ?? ex?.look.style ?? "solid",
      tone: n.tone ?? ex?.look.tone ?? "neutral",
    };
    const need = nodeSize(look);
    for (const [k, req] of [
      ["w", need.width],
      ["h", need.height],
    ] as const) {
      const given = n[k];
      if (given !== undefined && given < req) {
        warnings.push({ type: "resized", ids: [n.id], message: `Node "${n.id}": ${k} ${given} is too small for its text; grown to ${req}.` });
      }
    }
    const textChanged = !ex || ex.look.label !== look.label || ex.look.sublabel !== look.sublabel || ex.look.kind !== look.kind;
    let w = Math.max(need.width, n.w ?? 0);
    let h = Math.max(need.height, n.h ?? 0);
    if (ex?.box && !textChanged && n.w === undefined) w = Math.max(need.width, width(ex.box));
    if (ex?.box && !textChanged && n.h === undefined) h = Math.max(need.height, height(ex.box));
    let box: Box | undefined;
    if (n.x !== undefined && n.y !== undefined) box = boxAt(n.x, n.y, w, h);
    else if (ex?.box && textChanged && n.w === undefined && n.h === undefined) box = refitInPlace(n.id, look, ex.box, nodes);
    else if (ex?.box) {
      const [cx, cy] = center(ex.box);
      box = boxAt(cx - w / 2, cy - h / 2, w, h);
    }
    const moved = !ex?.box || !box || Math.abs(box.x1 - ex.box.x1) > 0.5 || Math.abs(box.y1 - ex.box.y1) > 0.5 || Math.abs(box.x2 - ex.box.x2) > 0.5 || Math.abs(box.y2 - ex.box.y2) > 0.5;
    nodes.set(n.id, {
      id: n.id,
      look,
      ...(n.group !== undefined ? { group: n.group } : ex?.group ? { group: ex.group } : {}),
      ...(box ? { box } : {}),
      dirty: moved,
      touched: true,
      drawnAt: version,
      foreign: ex?.foreign ?? [],
      ellipse: KIND_STYLE[look.kind].type === "ellipse",
    });
    (ex ? updated : created).push(n.id);
  }
  for (const g of input.groups ?? []) {
    for (const c of g.children ?? []) {
      if (nodes.has(c)) nodes.get(c)!.group = g.id;
      else if (groups.has(c)) groups.get(c)!.parent = g.id;
    }
  }

  // ---- 3. Edges ----
  const resolveRef = (ref: string) => (nodes.has(ref) || groups.has(ref) ? ref : userNodeEl.has(ref) ? USER_PREFIX + userNodeEl.get(ref) : ref);
  const edgeIds = assignEdgeIds(input.edges ?? []);
  (input.edges ?? []).forEach((e, i) => {
    const id = edgeIds[i];
    const ex = edges.get(id);
    edges.set(id, {
      id,
      from: resolveRef(e.from.trim()),
      to: resolveRef(e.to.trim()),
      look: {
        ...(e.label !== undefined ? (e.label.trim() ? { label: e.label.trim() } : {}) : ex?.look.label ? { label: ex.look.label } : {}),
        direction: e.direction ?? ex?.look.direction ?? "forward",
        route: e.route ?? ex?.look.route ?? "orthogonal",
        style: e.style ?? ex?.look.style ?? "solid",
      },
      ...(e.via?.length ? { via: e.via.map((p) => [p.x, p.y] as Pt) } : {}),
      ...(e.fromSide ? { fromSide: e.fromSide } : {}),
      ...(e.toSide ? { toSide: e.toSide } : {}),
      ...(ex?.points ? { points: ex.points } : {}),
      touched: true,
      drawnAt: version,
    });
    (ex ? updated : created).push(id);
  });

  // ---- 4. Positions for nodes that have none ----
  const groupBoxBefore = new Map([...groups].map(([id, g]) => [id, g.box]));
  const toPlace = [...nodes.values()].filter((n) => !n.box);
  const fixed = [...nodes.values()].filter((n) => n.box);
  const userBoxes = userEls.filter((el) => el.type !== "text" || !el.containerId).map(boxOf);
  const elkGroups = new Set<string>();
  let elkEdges: Map<string, { points: Pt[]; label?: Pt }> | undefined;
  let elkGroupBoxes: Map<string, Box> | undefined;

  if (toPlace.length && (mode === "replace" || !fixed.length)) {
    // Fresh layered layout of everything without a position.
    const placeIds = new Set(toPlace.map((n) => n.id));
    const descendants = (gid: string): NodeM[] => [
      ...[...nodes.values()].filter((n) => n.group === gid),
      ...[...groups.values()].filter((c) => c.parent === gid).flatMap((c) => descendants(c.id)),
    ];
    for (const g of groups.values()) {
      const members = descendants(g.id);
      if (!g.manualBox && members.length && members.every((n) => placeIds.has(n.id))) elkGroups.add(g.id);
    }
    const result = await layoutElk(
      toPlace.map((n) => {
        const s = nodeSize(n.look);
        return { id: n.id, width: s.width, height: s.height, ...(n.group && elkGroups.has(n.group) ? { group: n.group } : {}) };
      }),
      [...elkGroups].map((gid) => {
        const g = groups.get(gid)!;
        const t = groupTitleSize(g.label);
        return { id: gid, ...(g.parent && elkGroups.has(g.parent) ? { parent: g.parent } : {}), titleWidth: t.width, titleHeight: t.height };
      }),
      [...edges.values()]
        .filter((e) => (placeIds.has(e.from) || elkGroups.has(e.from)) && (placeIds.has(e.to) || elkGroups.has(e.to)))
        .map((e) => {
          const l = e.look.label ? edgeLabelSize(e.look.label) : undefined;
          return {
            id: e.id,
            from: e.from,
            to: e.to,
            ...(l ? { labelWidth: l.width, labelHeight: l.height } : {}),
            ...(e.fromSide && e.fromSide !== "auto" && placeIds.has(e.from) ? { fromSide: e.fromSide } : {}),
            ...(e.toSide && e.toSide !== "auto" && placeIds.has(e.to) ? { toSide: e.toSide } : {}),
          };
        }),
      direction,
    );
    // Where the block goes: where the model's drawing was, or beside everything already there.
    const w = width(result.bbox);
    const h = height(result.bbox);
    const beside = (b: Box) => (direction === "LR" ? { x: b.x1, y: b.y2 + GAP } : { x: b.x2 + GAP, y: b.y1 });
    const occupied = [...userBoxes, ...fixed.map((n) => n.box!)];
    let origin = { x: 0, y: 0 };
    if (mode === "replace" && previousBox) origin = { x: previousBox.x1, y: previousBox.y1 };
    else if (occupied.length) origin = beside(union(occupied));
    if (occupied.length && occupied.some((b) => overlaps(boxAt(origin.x, origin.y, w, h), b, 40))) origin = beside(union(occupied));
    const dx = origin.x - result.bbox.x1;
    const dy = origin.y - result.bbox.y1;
    for (const n of toPlace) {
      n.box = shift(result.nodes.get(n.id)!, dx, dy);
      n.dirty = true;
    }
    elkGroupBoxes = new Map([...result.groups].map(([id, b]) => [id, shift(b, dx, dy)]));
    elkEdges = new Map(
      [...result.edges].map(([id, r]) => [
        id,
        { points: r.points.map(([x, y]) => [x + dx, y + dy] as Pt), ...(r.label ? { label: [r.label[0] + dx, r.label[1] + dy] as Pt } : {}) },
      ]),
    );
  } else if (toPlace.length) {
    placeIncrementally(toPlace, nodes, groups, edges, userBoxes, direction);
  }

  // ---- 5. Group boxes (inner groups first) ----
  const depth = (g: GroupM): number => (g.parent && groups.has(g.parent) ? 1 + depth(groups.get(g.parent)!) : 0);
  const groupBoxes = new Map<string, Box>();
  for (const g of [...groups.values()].sort((a, b) => depth(b) - depth(a))) {
    const members = [
      ...[...nodes.values()].filter((n) => n.group === g.id).map((n) => n.box!),
      ...[...groups.values()].filter((c) => c.parent === g.id && groupBoxes.has(c.id)).map((c) => groupBoxes.get(c.id)!),
    ];
    const title = groupTitleSize(g.label);
    const titleRoom = title.height + TITLE_CLEARANCE;
    let fit: Box | undefined;
    if (members.length) {
      const m = union(members);
      fit = { x1: m.x1 - GROUP_PAD, y1: m.y1 - titleRoom, x2: Math.max(m.x2 + GROUP_PAD, m.x1 - GROUP_PAD + title.width + 30), y2: m.y2 + GROUP_PAD };
    }
    let box: Box | undefined;
    if (g.manualBox) box = g.manualBox;
    else if (elkGroupBoxes?.has(g.id)) box = elkGroupBoxes.get(g.id)!;
    else if (g.box && fit) box = contains(g.box, fit) ? g.box : union([g.box, fit]);
    else box = fit ?? g.box;
    if (!box) {
      warnings.push({ type: "not_found", ids: [g.id], message: `Group "${g.id}" has no children; it was not drawn.` });
      continue;
    }
    groupBoxes.set(g.id, box);
  }

  // ---- 6. Edge routes ----
  const nodeBox = (ref: string): Box | undefined =>
    ref.startsWith(USER_PREFIX) ? (userById.get(ref.slice(USER_PREFIX.length)) ? boxOf(userById.get(ref.slice(USER_PREFIX.length))!) : undefined) : (nodes.get(ref)?.box ?? groupBoxes.get(ref));
  const isEllipse = (ref: string) => nodes.get(ref)?.ellipse ?? (ref.startsWith(USER_PREFIX) && userById.get(ref.slice(USER_PREFIX.length))?.type === "ellipse");
  const inGroup = (n: NodeM, gid: string): boolean => {
    let g = n.group;
    while (g) {
      if (g === gid) return true;
      g = groups.get(g)?.parent;
    }
    return false;
  };
  const groupChanged = (gid: string) => {
    const a = groupBoxBefore.get(gid);
    const b = groupBoxes.get(gid);
    return !a || !b || Math.abs(a.x1 - b.x1) + Math.abs(a.y1 - b.y1) + Math.abs(a.x2 - b.x2) + Math.abs(a.y2 - b.y2) > 1;
  };
  const endChanged = (ref: string) => (nodes.has(ref) ? nodes.get(ref)!.dirty : groups.has(ref) ? groupChanged(ref) : false);
  const routed = new Map<string, { points: Pt[]; label?: Pt }>();
  for (const e of edges.values()) {
    const a = nodeBox(e.from);
    const b = nodeBox(e.to);
    if (!a || !b) {
      edges.delete(e.id);
      continue;
    }
    const fromElk = elkEdges?.get(e.id);
    let points: Pt[];
    let label: Pt | undefined;
    if (fromElk && !e.via && e.look.route !== "straight") {
      points = fromElk.points;
      label = fromElk.label;
    } else if (e.points && !endChanged(e.from) && !endChanged(e.to) && (!e.touched || sameRoute(e, base.edges.get(e.id)))) {
      // Unchanged ends and route: keep the exact path (the user may have shaped it by hand).
      routed.set(e.id, { points: e.points });
      continue;
    } else {
      const others = [...nodes.values()]
        .filter((n) => n.id !== e.from && n.id !== e.to && !(groups.has(e.from) && inGroup(n, e.from)) && !(groups.has(e.to) && inGroup(n, e.to)))
        .map((n) => n.box!);
      const r = routeEdge(
        { box: a, ellipse: isEllipse(e.from), ...(e.fromSide ? { side: e.fromSide } : {}) },
        { box: b, ellipse: isEllipse(e.to), ...(e.toSide ? { side: e.toSide } : {}) },
        others,
        { route: e.look.route, direction, ...(e.via ? { via: e.via } : {}) },
      );
      points = r.points;
    }
    if (points.length >= 2 && e.look.route !== "straight" && !e.via) {
      if (isEllipse(e.from)) points = [snapToEllipse(points[0], points[1], a), ...points.slice(1)];
      if (isEllipse(e.to)) points = [...points.slice(0, -1), snapToEllipse(points[points.length - 1], points[points.length - 2], b)];
    }
    if (e.look.label) points = centerOnLabel(points, label ?? midpointOf(points));
    routed.set(e.id, { points: points.map(([x, y]) => [round(x), round(y)] as Pt) });
  }

  // ---- 7. Elements ----
  const stamp = (drawnAt: number | undefined, touched: boolean) => ({ drawnAtVersion: touched ? version : (drawnAt ?? version) });
  const groupEls: El[] = [];
  for (const g of [...groups.values()].sort((a, b) => depth(a) - depth(b))) {
    const box = groupBoxes.get(g.id);
    if (!box) continue;
    groupEls.push(...groupElements(g.id, g.label, g.style, box, { ...(g.parent ? { parent: g.parent } : {}), ...stamp(g.drawnAt, g.touched) }));
  }
  const nodeEls: El[] = [];
  const shapeById = new Map<string, El>();
  for (const n of nodes.values()) {
    const els = nodeElements(n.id, n.look, n.box!, { ...(n.group ? { group: n.group } : {}), ...stamp(n.drawnAt, n.touched) });
    els[0].boundElements = [...els[0].boundElements, ...n.foreign];
    shapeById.set(els[0].id, els[0]);
    nodeEls.push(...els);
  }
  for (const g of groupEls) if (g.customData?.llm === "group") shapeById.set(g.id, g);
  const elementIdOf = (ref: string) =>
    ref.startsWith(USER_PREFIX) ? ref.slice(USER_PREFIX.length) : nodes.has(ref) ? elementIds.node(ref) : elementIds.group(ref);
  const edgeEls: El[] = [];
  const extra = new Map<string, { id: string; type: string }[]>();
  for (const e of edges.values()) {
    const r = routed.get(e.id);
    if (!r) continue;
    const els = edgeElements(
      e.id,
      e.look,
      r.points,
      { fromElementId: elementIdOf(e.from), toElementId: elementIdOf(e.to), from: e.from, to: e.to },
      stamp(e.drawnAt, e.touched),
    );
    edgeEls.push(...els);
    for (const end of [e.from, e.to]) {
      const target = elementIdOf(end);
      extra.set(target, [...(extra.get(target) ?? []), { id: els[0].id, type: "arrow" }]);
    }
  }
  for (const [target, list] of extra) {
    const shape = shapeById.get(target);
    if (shape) shape.boundElements = [...shape.boundElements, ...list];
  }
  const finalIds = new Set([...groupEls, ...nodeEls, ...edgeEls].map((el) => el.id));
  const gone = new Set(previousLayer.map((el) => el.id).filter((id) => !finalIds.has(id)));
  const finalUser = userEls.map((el) => {
    let next = withoutRefs(el, gone);
    const bound = (next.boundElements ?? []) as { id: string }[];
    const kept = bound.filter((b) => !b.id.startsWith("llm-e-"));
    const list = extra.get(el.id) ?? [];
    if (kept.length !== bound.length || list.length) next = { ...next, boundElements: [...kept, ...list] };
    return next;
  });

  // ---- 8. Warnings and the index ----
  const labelBoxOf = (e: EdgeM): Box | undefined => {
    const r = routed.get(e.id);
    if (!e.look.label || !r) return undefined;
    const t = edgeLabelSize(e.look.label);
    const n = r.points.length;
    const [cx, cy] = n % 2 ? r.points[(n - 1) / 2] : [(r.points[n / 2 - 1][0] + r.points[n / 2][0]) / 2, (r.points[n / 2 - 1][1] + r.points[n / 2][1]) / 2];
    return { x1: cx - t.width / 2 - 2, y1: cy - t.height / 2 - 1, x2: cx + t.width / 2 + 2, y2: cy + t.height / 2 + 1 };
  };
  warnings.push(
    ...checkDrawing(
      [...nodes.values()].map((n) => ({ id: n.id, box: n.box!, ...(n.group ? { group: n.group } : {}) })),
      [...groups.values()]
        .filter((g) => groupBoxes.has(g.id))
        .map((g) => {
          const b = groupBoxes.get(g.id)!;
          const t = groupTitleSize(g.label);
          return {
            id: g.id,
            box: b,
            ...(g.parent ? { parent: g.parent } : {}),
            titleBox: boxAt(b.x1 + BOUND_TEXT_PADDING + 6, b.y1 + BOUND_TEXT_PADDING + 4, t.width, t.height),
          };
        }),
      [...edges.values()]
        .filter((e) => routed.has(e.id))
        .map((e) => {
          const lb = labelBoxOf(e);
          return { id: e.id, from: e.from, to: e.to, points: routed.get(e.id)!.points, ...(lb ? { labelBox: lb } : {}) };
        }),
      fullGraph.nodes.filter((n) => !n.llmId && userById.has(n.elementId)).map((n) => ({ id: n.id, box: boxOf(userById.get(n.elementId)!) })),
    ),
  );

  const r1 = (v: number) => Math.round(v);
  const index: IndexEntry[] = [
    ...[...groups.values()]
      .filter((g) => groupBoxes.has(g.id))
      .map((g) => {
        const b = groupBoxes.get(g.id)!;
        return { id: g.id, kind: "group", x: r1(b.x1), y: r1(b.y1), w: r1(width(b)), h: r1(height(b)) };
      }),
    ...[...nodes.values()].map((n) => ({ id: n.id, kind: n.look.kind, x: r1(n.box!.x1), y: r1(n.box!.y1), w: r1(width(n.box!)), h: r1(height(n.box!)) })),
    ...[...edges.values()]
      .filter((e) => routed.has(e.id))
      .map((e) => {
        const b = union(routed.get(e.id)!.points.map(([x, y]) => ({ x1: x, y1: y, x2: x, y2: y })));
        return { id: e.id, kind: "edge", from: e.from, to: e.to, x: r1(b.x1), y: r1(b.y1), w: r1(width(b)), h: r1(height(b)) };
      }),
  ];

  return {
    ok: true,
    elements: [...finalUser, ...groupEls, ...nodeEls, ...edgeEls],
    warnings,
    index,
    created,
    updated,
    removed,
    nodeCount: nodes.size,
    edgeCount: routed.size,
    groupCount: groupBoxes.size,
  };
}

/** Same route options as before (only the label or style changed): the path can stay. */
function sameRoute(e: EdgeM, before: EdgeM | undefined): boolean {
  return Boolean(before) && before!.from === e.from && before!.to === e.to && before!.look.route === e.look.route && !e.via && !e.fromSide && !e.toSide && (before!.look.label ?? "") === (e.look.label ?? "");
}

/**
 * New text for a node that is already on the canvas: keep it where it is and avoid its
 * neighbours. Tries the current width first (text wraps, the box grows taller), then the
 * natural width, each centered or grown towards one side; the first that touches nothing wins.
 */
function refitInPlace(id: string, look: NodeLook, old: Box, nodes: Map<string, NodeM>): Box {
  const others = [...nodes.values()].filter((m) => m.id !== id && m.box).map((m) => inflate(m.box!, 8));
  const [cx, cy] = center(old);
  const sizes = [nodeSize(look, textRoom(look.kind, width(old))), nodeSize(look)].map((s) => ({
    w: s.width,
    h: s.height,
  }));
  const candidates: Box[] = [];
  for (const { w, h } of sizes) {
    candidates.push(boxAt(cx - w / 2, cy - h / 2, w, h));
    candidates.push(boxAt(old.x1, cy - h / 2, w, h));
    candidates.push(boxAt(old.x2 - w, cy - h / 2, w, h));
    candidates.push(boxAt(cx - w / 2, old.y1, w, h));
    candidates.push(boxAt(cx - w / 2, old.y2 - h, w, h));
  }
  return candidates.find((b) => !others.some((o) => overlaps(b, o))) ?? candidates[0];
}

/**
 * Patch mode: put new nodes next to what they connect to, in free space, without moving anything
 * that is already on the canvas (the user's arrangement wins).
 */
function placeIncrementally(
  toPlace: NodeM[],
  nodes: Map<string, NodeM>,
  groups: Map<string, GroupM>,
  edges: Map<string, EdgeM>,
  userBoxes: Box[],
  direction: "LR" | "TB",
) {
  const MAIN_GAP = 90;
  const CLEAR = 30;
  const placedBox = (ref: string): Box | undefined => nodes.get(ref)?.box ?? groups.get(ref)?.box;
  const pending = new Set(toPlace.map((n) => n.id));
  const order: NodeM[] = [];
  // Nodes connected to something already placed go first, so chains grow outward.
  while (pending.size) {
    const next = [...pending].find((id) => [...edges.values()].some((e) => (e.to === id && !pending.has(e.from) && placedBox(e.from)) || (e.from === id && !pending.has(e.to) && placedBox(e.to))));
    const id = next ?? [...pending][0];
    pending.delete(id);
    const n = nodes.get(id)!;
    const s = nodeSize(n.look);
    const w = s.width;
    const h = s.height;
    const preds = [...edges.values()].filter((e) => e.to === id).map((e) => placedBox(e.from)).filter((b): b is Box => Boolean(b));
    const succs = [...edges.values()].filter((e) => e.from === id).map((e) => placedBox(e.to)).filter((b): b is Box => Boolean(b));
    const members = n.group ? [...nodes.values()].filter((m) => m.group === n.group && m.box).map((m) => m.box!) : [];
    const everything = [...nodes.values()].filter((m) => m.box).map((m) => m.box!);
    let x: number;
    let y: number;
    if (preds.length || succs.length) {
      const anchor = union(preds.length ? preds : succs);
      const [cx, cy] = center(anchor);
      if (direction === "LR") {
        x = preds.length ? anchor.x2 + MAIN_GAP : anchor.x1 - MAIN_GAP - w;
        y = cy - h / 2;
      } else {
        x = cx - w / 2;
        y = preds.length ? anchor.y2 + MAIN_GAP : anchor.y1 - MAIN_GAP - h;
      }
    } else if (members.length) {
      const m = union(members);
      [x, y] = direction === "LR" ? [m.x1, m.y2 + 40] : [m.x2 + 40, m.y1];
    } else if (everything.length) {
      const all = union(everything);
      [x, y] = direction === "LR" ? [all.x1, all.y2 + 100] : [all.x2 + 100, all.y1];
    } else {
      [x, y] = [0, 0];
    }
    const myGroups = new Set<string>();
    for (let g = n.group; g; g = groups.get(g)?.parent) myGroups.add(g);
    const blockers = () => [
      ...[...nodes.values()].filter((m) => m.box && m.id !== id).map((m) => inflate(m.box!, CLEAR)),
      ...userBoxes.map((b) => inflate(b, CLEAR)),
      ...[...groups.values()].filter((g) => g.box && !myGroups.has(g.id)).map((g) => inflate(g.box!, 16)),
    ];
    const taken = blockers();
    const free = (b: Box) => !taken.some((t) => overlaps(b, t));
    // A group member should land inside its group's box if there is room (so the box need not grow).
    const home = n.group ? groups.get(n.group)?.box : undefined;
    const inner = home ? { x1: home.x1 + GROUP_PAD, y1: home.y1 + TITLE_CLEARANCE + 24, x2: home.x2 - GROUP_PAD, y2: home.y2 - GROUP_PAD } : undefined;
    let found: Box | undefined;
    const crossStep = direction === "LR" ? h + CLEAR : w + CLEAR;
    const mainStep = direction === "LR" ? w + MAIN_GAP : h + MAIN_GAP;
    for (const pass of inner ? ["inside", "anywhere"] : ["anywhere"]) {
      for (let m = 0; m < 8 && !found; m++) {
        for (let k = 0; k < 17 && !found; k++) {
          const off = (k % 2 ? 1 : -1) * Math.ceil(k / 2) * crossStep;
          const b = direction === "LR" ? boxAt(x + m * mainStep, y + off, w, h) : boxAt(x + off, y + m * mainStep, w, h);
          if (free(b) && (pass === "anywhere" || contains(inner!, b))) found = b;
        }
      }
    }
    n.box = found ?? boxAt(x, y, w, h);
    n.dirty = true;
    order.push(n);
    // Grow its groups now, so the next new node does not land in space the group is about to take.
    for (let g = n.group; g; g = groups.get(g)?.parent) {
      const grp = groups.get(g)!;
      const need = { x1: n.box.x1 - GROUP_PAD, y1: n.box.y1 - GROUP_PAD, x2: n.box.x2 + GROUP_PAD, y2: n.box.y2 + GROUP_PAD };
      grp.box = grp.box ? union([grp.box, need]) : undefined;
    }
  }
}
