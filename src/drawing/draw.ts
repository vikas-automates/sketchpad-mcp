/**
 * draw_sketch / clear_sketch on the canvas data: turns the model's nodes, edges and groups into
 * Excalidraw elements alongside whatever the user has drawn.
 *
 * Everything the model draws is tagged customData.sketchpadRole = "llm-drawn" (plus its own id),
 * so it can be updated in place (same id = same element), replaced, or cleared, while the user's
 * own strokes are never touched. The elements are ordinary editable shapes and arrows.
 */
import { graphFromElements, type DrawElement } from "../serializer/index.js";
import {
  edgeElements,
  edgeKey,
  edgeLabelSize,
  elementIds,
  groupElements,
  groupTitleSize,
  nodeElements,
  nodeSize,
  type EdgeSpec,
  type GroupSpec,
  type NodeSpec,
} from "./elements.js";
import { GROUP_PAD, layoutGraph, union } from "./layout.js";
import { LLM_ROLE, type Box, type DrawInput, type DrawResult, type El } from "./types.js";

/** Gap between the model's drawing and the user's own content. */
const GAP = 160;
const USER_PREFIX = "user:";

export const isLlmDrawn = (el: El) => el.customData?.sketchpadRole === LLM_ROLE;

/** Bounding box; arrows and lines store points relative to their first point, which may be negative. */
function boxOf(el: El): Box {
  if (Array.isArray(el.points) && el.points.length) {
    const xs = el.points.map((p: number[]) => el.x + p[0]);
    const ys = el.points.map((p: number[]) => el.y + p[1]);
    return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
  }
  return { x1: el.x, y1: el.y, x2: el.x + el.width, y2: el.y + el.height };
}
const overlaps = (a: Box, b: Box) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
const shift = (b: Box, dx: number, dy: number): Box => ({ x1: b.x1 + dx, y1: b.y1 + dy, x2: b.x2 + dx, y2: b.y2 + dy });
const center = (b: Box): [number, number] => [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2];

/** Point where the line from the box center towards `toward` leaves the box. */
function exitPoint(b: Box, toward: [number, number]): [number, number] {
  const [cx, cy] = center(b);
  const dx = toward[0] - cx;
  const dy = toward[1] - cy;
  if (!dx && !dy) return [cx, cy];
  const t = Math.min(dx ? (b.x2 - b.x1) / 2 / Math.abs(dx) : Infinity, dy ? (b.y2 - b.y1) / 2 / Math.abs(dy) : Infinity);
  return [cx + dx * t, cy + dy * t];
}

interface ModelNode extends NodeSpec {
  manual?: { x: number; y: number };
}
interface Model {
  nodes: Map<string, ModelNode>;
  groups: Map<string, GroupSpec>;
  edges: Map<string, EdgeSpec>;
  /** Current element of each model-drawn node / edge, keyed by the model's id. */
  nodeEls: Map<string, El>;
  edgeEls: Map<string, El>;
}

/** Rebuild what the model drew earlier from the canvas (the user may have edited labels or moved things). */
function readModel(elements: El[]): Model {
  const byId = new Map(elements.map((el) => [el.id, el]));
  const labelOf = (el: El) => {
    const t = (el.boundElements ?? []).map((b: { id: string }) => byId.get(b.id)).find((x: El | undefined) => x?.type === "text");
    return (t?.originalText ?? t?.text ?? "") as string;
  };
  const model: Model = { nodes: new Map(), groups: new Map(), edges: new Map(), nodeEls: new Map(), edgeEls: new Map() };
  for (const el of elements) {
    const cd = el.customData ?? {};
    if (!isLlmDrawn(el)) continue;
    if (cd.llm === "node") {
      model.nodes.set(cd.llmId, {
        id: cd.llmId,
        label: labelOf(el) || cd.llmId,
        kind: cd.kind ?? "box",
        ...(cd.group ? { group: cd.group } : {}),
        ...(cd.manual ? { manual: { x: el.x, y: el.y } } : {}),
      });
      model.nodeEls.set(cd.llmId, el);
    } else if (cd.llm === "group") {
      model.groups.set(cd.llmId, {
        id: cd.llmId,
        label: labelOf(el) || cd.llmId,
        style: cd.groupStyle === "solid" ? "solid" : "dashed",
        ...(cd.parent ? { parent: cd.parent } : {}),
      });
    }
  }
  for (const el of elements) {
    const cd = el.customData ?? {};
    if (!isLlmDrawn(el) || cd.llm !== "edge") continue;
    const exists = (ref: string) => (ref.startsWith(USER_PREFIX) ? byId.has(ref.slice(USER_PREFIX.length)) : model.nodes.has(ref));
    // An arrow whose node the user deleted is dropped rather than left dangling.
    if (!exists(cd.from) || !exists(cd.to)) continue;
    const label = labelOf(el);
    model.edges.set(edgeKey(cd.from, cd.to), {
      from: cd.from,
      to: cd.to,
      ...(label ? { label } : {}),
      style: el.strokeStyle === "dashed" ? "dashed" : "solid",
      bidirectional: Boolean(el.startArrowhead),
    });
    model.edgeEls.set(edgeKey(cd.from, cd.to), el);
  }
  return model;
}

/** Remove every model-drawn element, and references to them from the user's shapes. */
export function clearDrawn(elements: readonly El[]): El[] {
  const removed = new Set(elements.filter(isLlmDrawn).map((el) => el.id));
  return elements
    .filter((el) => !removed.has(el.id))
    .map((el) => {
      const bound = (el.boundElements ?? []) as { id: string }[];
      const keep = bound.filter((b) => !removed.has(b.id));
      let next = keep.length === bound.length ? el : { ...el, boundElements: keep };
      for (const side of ["startBinding", "endBinding"] as const) {
        if (next[side] && removed.has(next[side].elementId)) next = { ...next, [side]: null };
      }
      return next;
    });
}

/** Ids of things the model drew, for get_sketch and friends. */
export function countDrawn(elements: readonly El[]): { nodes: number; edges: number } {
  const live = elements.filter((el) => !el.isDeleted && isLlmDrawn(el));
  return {
    nodes: live.filter((el) => el.customData?.llm === "node").length,
    edges: live.filter((el) => el.customData?.llm === "edge").length,
  };
}

export function applyDraw(existing: readonly El[], input: DrawInput, version: number): DrawResult {
  const warnings: string[] = [];
  const mode = input.mode ?? "append";
  const direction = input.direction ?? "LR";
  let elements = existing.filter((el) => !el.isDeleted);
  const previousLayer = elements.filter(isLlmDrawn);
  const previousBox = previousLayer.length ? union(previousLayer.map(boxOf)) : undefined;
  const prev = mode === "replace" ? readModel([]) : readModel(elements);
  if (mode === "replace") elements = clearDrawn(elements);
  const userEls = elements.filter((el) => !isLlmDrawn(el));

  // ---- 1. Nodes and groups from this call (last definition of a duplicate id wins) ----
  const callNodes = new Map<string, ModelNode>();
  for (const n of input.nodes ?? []) {
    if (callNodes.has(n.id)) warnings.push(`Duplicate node id "${n.id}": the last definition was used.`);
    const hasX = typeof n.x === "number";
    const hasY = typeof n.y === "number";
    if (hasX !== hasY) warnings.push(`Node "${n.id}": give both x and y for a manual position; it was auto-placed.`);
    callNodes.set(n.id, {
      id: n.id,
      label: n.label,
      kind: n.kind ?? "box",
      ...(n.group ? { group: n.group } : {}),
      ...(hasX && hasY ? { manual: { x: n.x!, y: n.y! } } : {}),
    });
  }
  const callGroups = new Map<string, GroupSpec & { nodeIds: string[] }>();
  for (const gr of input.groups ?? []) {
    if (callGroups.has(gr.id)) warnings.push(`Duplicate group id "${gr.id}": the last definition was used.`);
    if (callNodes.has(gr.id) || prev.nodes.has(gr.id)) {
      warnings.push(`Group id "${gr.id}" is also a node id; the group was skipped. Use distinct ids.`);
      continue;
    }
    callGroups.set(gr.id, { id: gr.id, label: gr.label, style: gr.style ?? "dashed", nodeIds: gr.nodeIds ?? [] });
  }

  // ---- 2. Merge with what was drawn before (same id = update in place) ----
  const nodes = new Map(prev.nodes);
  for (const [id, n] of callNodes) nodes.set(id, n);
  const groups = new Map<string, GroupSpec>(prev.groups);
  for (const [id, gr] of callGroups) groups.set(id, { id: gr.id, label: gr.label, style: gr.style, ...(prev.groups.get(id)?.parent ? { parent: prev.groups.get(id)!.parent } : {}) });

  for (const gr of callGroups.values()) {
    for (const member of gr.nodeIds) {
      if (nodes.has(member)) {
        const node = nodes.get(member)!;
        if (callNodes.has(member) && node.group && node.group !== gr.id) {
          warnings.push(`Node "${member}" says group "${node.group}" but is listed in group "${gr.id}"; it was put in "${node.group}".`);
          continue;
        }
        nodes.set(member, { ...node, group: gr.id });
      } else if (groups.has(member) && member !== gr.id) {
        groups.set(member, { ...groups.get(member)!, parent: gr.id });
      } else {
        warnings.push(`Group "${gr.id}" lists unknown member "${member}"; ignored.`);
      }
    }
  }
  for (const [id, n] of nodes) {
    if (n.group && !groups.has(n.group)) {
      warnings.push(`Node "${id}" refers to unknown group "${n.group}"; it was drawn outside any group.`);
      const { group: _g, ...rest } = n;
      nodes.set(id, rest);
    }
  }
  for (const [id, gr] of groups) {
    const parent = gr.parent ? groups.get(gr.parent) : undefined;
    if (gr.parent && (!parent || parent.parent)) {
      warnings.push(`Group "${id}" is nested more than one level deep (or in an unknown group); it was drawn at the top level.`);
      const { parent: _p, ...rest } = gr;
      groups.set(id, rest);
    }
  }

  // ---- 3. Edges: endpoints may be new nodes, earlier model nodes, or the user's own shapes ----
  const userGraph = graphFromElements(userEls as DrawElement[]);
  const resolve = (ref: string): string | undefined => {
    if (nodes.has(ref)) return ref;
    const userNode = userGraph.nodes.find((n) => n.id === ref);
    if (userNode) return USER_PREFIX + userNode.elementId;
    const wanted = ref.trim().toLowerCase();
    const byLabel = [...nodes.values()].find((n) => n.label.trim().toLowerCase() === wanted);
    if (byLabel) {
      warnings.push(`Edge endpoint "${ref}" matched node "${byLabel.id}" by label; use node ids.`);
      return byLabel.id;
    }
    const userByLabel = userGraph.nodes.find((n) => n.label.trim().toLowerCase() === wanted);
    if (userByLabel) {
      warnings.push(`Edge endpoint "${ref}" matched the user's component ${userByLabel.id} by label.`);
      return USER_PREFIX + userByLabel.elementId;
    }
    return undefined;
  };
  const edges = new Map(prev.edges);
  const callEdges = new Set<string>();
  for (const e of input.edges ?? []) {
    const from = resolve(e.from);
    const to = resolve(e.to);
    const missing = [!from && e.from, !to && e.to].filter(Boolean);
    if (missing.length) {
      const what = missing.map((m) => (groups.has(m as string) ? `"${m}" is a group (edges connect nodes)` : `unknown node "${m}"`));
      warnings.push(`Edge ${e.from} -> ${e.to} skipped: ${what.join(", ")}.`);
      continue;
    }
    if (from === to) {
      warnings.push(`Edge ${e.from} -> ${e.to} skipped: self-loops are not drawn.`);
      continue;
    }
    const key = edgeKey(from!, to!);
    if (callEdges.has(key)) warnings.push(`Duplicate edge ${e.from} -> ${e.to}: the last definition was used.`);
    callEdges.add(key);
    edges.set(key, {
      from: from!,
      to: to!,
      ...(e.label ? { label: e.label } : {}),
      style: e.style ?? "solid",
      bidirectional: Boolean(e.bidirectional),
    });
  }

  // ---- 4. Layout ----
  const sizes = new Map([...nodes.values()].map((n) => [n.id, nodeSize(n.label, n.kind)]));
  const unmoved = (id: string) => {
    const el = prev.nodeEls.get(id);
    const auto = el?.customData?.auto;
    return auto && Math.abs(el!.x - auto.x) < 2 && Math.abs(el!.y - auto.y) < 2;
  };
  const relayoutAll = mode === "replace" || prev.nodes.size === 0 || [...prev.nodes.keys()].every((id) => !prev.nodes.get(id)!.manual && unmoved(id));
  const autoIds = [...nodes.values()].filter((n) => !n.manual && (relayoutAll || !prev.nodes.has(n.id))).map((n) => n.id);
  const autoSet = new Set(autoIds);

  const layoutGroups = [...groups.values()].map((gr) => {
    const title = groupTitleSize(gr.label, 10_000);
    return { id: gr.id, ...(gr.parent ? { parent: gr.parent } : {}), titleWidth: title.width, titleHeight: title.height };
  });
  const layoutEdges = [...edges.entries()]
    .filter(([, e]) => autoSet.has(e.from) && autoSet.has(e.to))
    .map(([key, e]) => {
      const label = e.label ? edgeLabelSize(e.label) : undefined;
      return { key, from: e.from, to: e.to, ...(label ? { labelWidth: label.width, labelHeight: label.height } : {}) };
    });
  const layout = autoIds.length
    ? layoutGraph(
        autoIds.map((id) => ({ id, width: sizes.get(id)!.width, height: sizes.get(id)!.height, ...(nodes.get(id)!.group ? { group: nodes.get(id)!.group } : {}) })),
        layoutGroups,
        layoutEdges,
        direction,
      )
    : undefined;

  // Where the auto-laid-out block goes: where the model's drawing was (re-layout), or beside
  // everything already on the canvas, and never on top of the user's own content.
  const keptLlm = elements.filter((el) => isLlmDrawn(el) && !(el.customData?.llm === "node" && autoSet.has(el.customData.llmId)));
  const userBox = userEls.length ? union(userEls.map(boxOf)) : undefined;
  let dx = 0;
  let dy = 0;
  if (layout) {
    const w = layout.bbox.x2 - layout.bbox.x1;
    const h = layout.bbox.y2 - layout.bbox.y1;
    const beside = (b: Box) => (direction === "LR" ? { x: b.x1, y: b.y2 + GAP } : { x: b.x2 + GAP, y: b.y1 });
    let origin: { x: number; y: number };
    if (relayoutAll && previousBox) origin = { x: previousBox.x1, y: previousBox.y1 };
    else {
      const occupied = [...userEls, ...keptLlm].map(boxOf);
      origin = occupied.length ? beside(union(occupied)) : { x: 0, y: 0 };
    }
    if (userBox && overlaps({ x1: origin.x, y1: origin.y, x2: origin.x + w, y2: origin.y + h }, userBox)) origin = beside(userBox);
    dx = origin.x - layout.bbox.x1;
    dy = origin.y - layout.bbox.y1;
  }

  const nodeBoxes = new Map<string, Box>();
  for (const n of nodes.values()) {
    const { width, height } = sizes.get(n.id)!;
    if (n.manual) nodeBoxes.set(n.id, { x1: n.manual.x, y1: n.manual.y, x2: n.manual.x + width, y2: n.manual.y + height });
    else if (layout && autoSet.has(n.id)) nodeBoxes.set(n.id, shift(layout.nodes.get(n.id)!, dx, dy));
    else {
      const el = prev.nodeEls.get(n.id)!;
      nodeBoxes.set(n.id, { x1: el.x, y1: el.y, x2: el.x + width, y2: el.y + height });
    }
  }

  // Group boxes: the layout's cluster when every member was auto-placed, else around the members.
  const groupBoxes = new Map<string, Box>();
  const ordered = [...groups.values()].sort((a, b) => Number(Boolean(b.parent)) - Number(Boolean(a.parent)));
  for (const gr of ordered) {
    const memberNodes = [...nodes.values()].filter((n) => n.group === gr.id);
    const childGroups = [...groups.values()].filter((c) => c.parent === gr.id && groupBoxes.has(c.id));
    if (!memberNodes.length && !childGroups.length) {
      if (callGroups.has(gr.id)) warnings.push(`Group "${gr.id}" has no members; it was not drawn.`);
      continue;
    }
    const allAuto = memberNodes.every((n) => autoSet.has(n.id)) && layout?.groups.has(gr.id);
    if (allAuto) groupBoxes.set(gr.id, shift(layout!.groups.get(gr.id)!, dx, dy));
    else {
      const inner = union([...memberNodes.map((n) => nodeBoxes.get(n.id)!), ...childGroups.map((c) => groupBoxes.get(c.id)!)]);
      const title = groupTitleSize(gr.label, 10_000);
      groupBoxes.set(gr.id, {
        x1: inner.x1 - GROUP_PAD,
        y1: inner.y1 - GROUP_PAD - title.height - 5,
        x2: Math.max(inner.x2 + GROUP_PAD, inner.x1 + title.width + GROUP_PAD),
        y2: inner.y2 + GROUP_PAD,
      });
    }
  }

  // ---- 5. Elements ----
  const userById = new Map(userEls.map((el) => [el.id, el]));
  const endpointBox = (ref: string) => (ref.startsWith(USER_PREFIX) ? boxOf(userById.get(ref.slice(USER_PREFIX.length))!) : nodeBoxes.get(ref)!);
  const endpointElementId = (ref: string) => (ref.startsWith(USER_PREFIX) ? ref.slice(USER_PREFIX.length) : elementIds.node(ref));

  const groupEls: El[] = [];
  for (const gr of [...groups.values()].sort((a, b) => Number(Boolean(a.parent)) - Number(Boolean(b.parent)))) {
    const rect = groupBoxes.get(gr.id);
    if (rect) groupEls.push(...groupElements(gr, rect, version));
  }

  const nodeEls: El[] = [];
  const nodeShapeById = new Map<string, El>();
  for (const n of nodes.values()) {
    const [shape, label] = nodeElements(n, nodeBoxes.get(n.id)!, { auto: !n.manual, version: callNodes.has(n.id) ? version : prev.nodeEls.get(n.id)?.customData?.drawnAtVersion ?? version });
    // Keep user arrows that are glued to this node.
    const old = prev.nodeEls.get(n.id);
    const foreign = ((old?.boundElements ?? []) as { id: string; type: string }[]).filter((b) => !b.id.startsWith("llm-"));
    shape.boundElements = [...shape.boundElements, ...foreign];
    nodeShapeById.set(shape.id, shape);
    nodeEls.push(shape, label);
  }

  const edgeEls: El[] = [];
  const extraBindings = new Map<string, { id: string; type: string }[]>();
  let callEdgeCount = 0;
  for (const [key, e] of edges) {
    const fromBox = endpointBox(e.from);
    const toBox = endpointBox(e.to);
    let points = layout?.edges.get(key)?.map(([x, y]) => [x + dx, y + dy] as [number, number]);
    if (!points || points.length < 2) {
      const unchanged = prev.edgeEls.get(key) && !autoSet.has(e.from) && !autoSet.has(e.to) && !callNodes.has(e.from) && !callNodes.has(e.to);
      const old = prev.edgeEls.get(key);
      points = unchanged
        ? (old!.points as [number, number][]).map(([x, y]) => [old!.x + x, old!.y + y] as [number, number])
        : [exitPoint(fromBox, center(toBox)), exitPoint(toBox, center(fromBox))];
    }
    const els = edgeElements(e, points, endpointElementId(e.from), endpointElementId(e.to), callEdges.has(key) ? version : version);
    edgeEls.push(...els);
    if (callEdges.has(key)) callEdgeCount++;
    for (const end of [e.from, e.to]) {
      const target = endpointElementId(end);
      const list = extraBindings.get(target) ?? [];
      list.push({ id: els[0].id, type: "arrow" });
      extraBindings.set(target, list);
    }
  }

  // Register arrows on the shapes they are glued to (model nodes and the user's shapes).
  for (const [target, list] of extraBindings) {
    const shape = nodeShapeById.get(target);
    if (shape) shape.boundElements = [...shape.boundElements, ...list];
  }
  const finalUser = userEls.map((el) => {
    const bound = (el.boundElements ?? []) as { id: string }[];
    const kept = bound.filter((b) => !b.id.startsWith("llm-e-"));
    const list = extraBindings.get(el.id) ?? [];
    return kept.length === bound.length && !list.length ? el : { ...el, boundElements: [...kept, ...list] };
  });

  return {
    elements: [...finalUser, ...groupEls, ...nodeEls, ...edgeEls],
    warnings,
    nodeCount: [...callNodes.keys()].filter((id) => nodeBoxes.has(id)).length,
    edgeCount: callEdgeCount,
    totalNodes: nodes.size,
    totalEdges: edges.size,
  };
}
