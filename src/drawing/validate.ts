/**
 * Full validation of a draw_sketch call before anything is drawn. Every problem is reported with
 * the id (or position) it concerns and the rule it breaks; one problem rejects the whole call.
 */
import { LIMITS } from "./schema.js";
import type { DrawInput } from "./types.js";

export interface ExistingIds {
  nodes: Set<string>;
  groups: Set<string>;
  edges: Set<string>;
  /** Parent of each existing group. */
  groupParent: Map<string, string | undefined>;
  /** Group of each existing node. */
  nodeGroup: Map<string, string | undefined>;
  /** The user's own components, by get_sketch id (n1, n2, ...). */
  userNodes: Set<string>;
}

const ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;
const EDGE_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:>#-]*$/;
const MAX_ERRORS = 25;

export const edgeIdOf = (from: string, to: string) => `${from}->${to}`;

/** Ids given to edges without one: "from->to", then "from->to#2" for a second edge between the same nodes. */
export function assignEdgeIds(edges: { id?: string; from: string; to: string }[]): string[] {
  const seen = new Map<string, number>();
  return edges.map((e) => {
    if (e.id?.trim()) return e.id.trim();
    const base = edgeIdOf(e.from.trim(), e.to.trim());
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}#${n}`;
  });
}

const chars = (s: string) => [...s].length;

export function validateDraw(input: DrawInput, existing: ExistingIds, mode: "replace" | "patch"): string[] {
  const errors: string[] = [];
  const err = (msg: string) => {
    if (errors.length < MAX_ERRORS) errors.push(msg);
  };
  const layout = input.layout ?? "auto";
  const nodes = input.nodes ?? [];
  const edges = input.edges ?? [];
  const groups = input.groups ?? [];
  const remove = (input.remove ?? []).map((r) => r.trim());

  if (mode === "replace" && remove.length) err('remove: only allowed with mode "patch" (replace already starts from an empty drawing).');
  if (mode === "patch" && !nodes.length && !edges.length && !groups.length && !remove.length) {
    err("Nothing to do: pass nodes, edges, groups or remove.");
  }

  const nodeName = (i: number) => `nodes[${i}]${nodes[i]?.id ? ` (id "${nodes[i].id}")` : ""}`;
  const groupName = (i: number) => `groups[${i}]${groups[i]?.id ? ` (id "${groups[i].id}")` : ""}`;

  const checkId = (where: string, id: string, re = ID_RE) => {
    if (!id.trim()) return err(`${where}: id must not be empty.`);
    if (chars(id) > LIMITS.id) return err(`${where}: id is ${chars(id)} characters; max ${LIMITS.id}.`);
    if (!re.test(id)) return err(`${where}: id "${id}" may only contain letters, digits and _ - . :`);
  };
  const checkText = (where: string, field: string, value: string | undefined, max: number, required: boolean) => {
    if (value === undefined) return;
    if (required && !value.trim()) return err(`${where}: ${field} must not be empty.`);
    if (chars(value) > max) err(`${where}: ${field} is ${chars(value)} characters; max ${max} (shorten it; long text wraps automatically).`);
  };

  // ---- ids: unique across nodes and groups ----
  const removed = new Set(remove);
  const callNodes = new Map<string, number>();
  nodes.forEach((n, i) => {
    checkId(nodeName(i), n.id);
    if (callNodes.has(n.id)) err(`${nodeName(i)}: duplicate node id (also nodes[${callNodes.get(n.id)}]).`);
    else callNodes.set(n.id, i);
    if (removed.has(n.id)) err(`${nodeName(i)}: the same call also removes "${n.id}".`);
  });
  const callGroups = new Map<string, number>();
  groups.forEach((g, i) => {
    checkId(groupName(i), g.id);
    if (callGroups.has(g.id)) err(`${groupName(i)}: duplicate group id (also groups[${callGroups.get(g.id)}]).`);
    else callGroups.set(g.id, i);
    if (callNodes.has(g.id) || (existing.nodes.has(g.id) && !removed.has(g.id))) err(`${groupName(i)}: "${g.id}" is already a node id; ids must be unique across nodes and groups.`);
    if (removed.has(g.id)) err(`${groupName(i)}: the same call also removes "${g.id}".`);
  });
  nodes.forEach((n, i) => {
    if (existing.groups.has(n.id) && !removed.has(n.id) && !callGroups.has(n.id)) err(`${nodeName(i)}: "${n.id}" is already a group id; ids must be unique across nodes and groups.`);
  });

  const finalNodes = new Set([...[...existing.nodes].filter((id) => !removed.has(id)), ...callNodes.keys()]);
  const finalGroups = new Set([...[...existing.groups].filter((id) => !removed.has(id)), ...callGroups.keys()]);

  // ---- nodes ----
  nodes.forEach((n, i) => {
    const where = nodeName(i);
    checkText(where, "label", n.label, LIMITS.nodeLabel, true);
    checkText(where, "sublabel", n.sublabel, LIMITS.sublabel, false);
    const hasX = n.x !== undefined;
    const hasY = n.y !== undefined;
    if (hasX !== hasY) err(`${where}: give both x and y, or neither.`);
    const isNew = !existing.nodes.has(n.id) || mode === "replace";
    if (layout === "manual" && isNew && !(hasX && hasY)) err(`${where}: layout "manual" needs x and y for every new node (or use layout "auto").`);
    for (const k of ["x", "y"] as const) if (n[k] !== undefined && Math.abs(n[k]!) > 100_000) err(`${where}: ${k} = ${n[k]} is too far away (|${k}| <= 100000).`);
    for (const k of ["w", "h"] as const) if (n[k] !== undefined && n[k]! > 4000) err(`${where}: ${k} = ${n[k]} is too large (max 4000).`);
    if (n.group !== undefined && !finalGroups.has(n.group)) err(`${where}: group "${n.group}" does not exist (define it in groups).`);
  });

  // ---- groups ----
  const parentOf = new Map<string, string | undefined>(
    [...existing.groupParent].filter(([id]) => !removed.has(id)).map(([id, p]) => [id, p && !removed.has(p) ? p : undefined]),
  );
  const groupOfNode = new Map<string, string | undefined>([...existing.nodeGroup].filter(([id]) => !removed.has(id)));
  nodes.forEach((n) => {
    if (n.group !== undefined) groupOfNode.set(n.id, n.group);
  });
  const claimedBy = new Map<string, string>();
  groups.forEach((g, i) => {
    const where = groupName(i);
    checkText(where, "label", g.label, LIMITS.groupLabel, true);
    const manual = [g.x, g.y, g.w, g.h].filter((v) => v !== undefined).length;
    if (manual && manual < 4) err(`${where}: give all of x, y, w, h for a manual group box, or none (it then fits its children).`);
    for (const child of g.children ?? []) {
      if (child === g.id) {
        err(`${where}: a group cannot contain itself.`);
        continue;
      }
      if (claimedBy.has(child) && claimedBy.get(child) !== g.id) {
        err(`${where}: "${child}" is already a child of group "${claimedBy.get(child)}"; a node or group can be in one group only.`);
        continue;
      }
      claimedBy.set(child, g.id);
      if (finalNodes.has(child)) {
        const declared = nodes.find((n) => n.id === child)?.group;
        if (declared !== undefined && declared !== g.id) err(`${where}: child "${child}" says group "${declared}"; a node can be in one group only.`);
        groupOfNode.set(child, g.id);
      } else if (finalGroups.has(child)) {
        parentOf.set(child, g.id);
      } else {
        err(`${where}: child "${child}" is not a node or group id.`);
      }
    }
  });
  // Nesting: at most 2 levels of groups, and no cycles.
  for (const gid of finalGroups) {
    const chain = [gid];
    let p = parentOf.get(gid);
    while (p && !chain.includes(p)) {
      chain.push(p);
      p = parentOf.get(p);
    }
    if (p && chain.includes(p)) {
      err(`group "${gid}": nesting forms a cycle (${[...chain, p].join(" -> ")}).`);
      break;
    }
    if (chain.length > 2) err(`group "${gid}": nested ${chain.length} levels deep (${chain.join(" inside ")}); max 2 levels of groups.`);
  }

  // ---- edges ----
  const ids = assignEdgeIds(edges);
  const seenEdge = new Map<string, number>();
  const ancestors = (id: string): string[] => {
    const out: string[] = [];
    let g = finalNodes.has(id) ? groupOfNode.get(id) : parentOf.get(id);
    while (g && !out.includes(g)) {
      out.push(g);
      g = parentOf.get(g);
    }
    return out;
  };
  edges.forEach((e, i) => {
    const id = ids[i];
    const where = `edges[${i}] (${e.id ? `id "${e.id}"` : `${e.from} -> ${e.to}`})`;
    if (e.id !== undefined) checkId(where, e.id, EDGE_ID_RE);
    if (seenEdge.has(id)) err(`${where}: duplicate edge id "${id}" (also edges[${seenEdge.get(id)}]); give one of them an id.`);
    else seenEdge.set(id, i);
    if (finalNodes.has(id) || finalGroups.has(id)) err(`${where}: edge id "${id}" is already a node or group id.`);
    if (removed.has(id)) err(`${where}: the same call also removes "${id}".`);
    checkText(where, "label", e.label, LIMITS.edgeLabel, false);
    const known = (ref: string) => finalNodes.has(ref) || finalGroups.has(ref) || existing.userNodes.has(ref);
    for (const [end, ref] of [
      ["from", e.from],
      ["to", e.to],
    ] as const) {
      if (!known(ref)) {
        const hint = removed.has(ref) ? " (removed in this call)" : "";
        err(`${where}: ${end} "${ref}" is not a node or group id${hint}.`);
      }
    }
    if (e.from === e.to) err(`${where}: from and to are the same ("${e.from}"); self-loops are not supported.`);
    else if (finalGroups.has(e.from) && ancestors(e.to).includes(e.from)) err(`${where}: group "${e.from}" contains "${e.to}"; an edge cannot connect a group to its own member.`);
    else if (finalGroups.has(e.to) && ancestors(e.from).includes(e.to)) err(`${where}: group "${e.to}" contains "${e.from}"; an edge cannot connect a group to its own member.`);
    if ((e.via?.length ?? 0) > LIMITS.via) err(`${where}: at most ${LIMITS.via} via points.`);
    if (e.route === "straight" && e.via?.length) err(`${where}: route "straight" cannot have via points.`);
  });

  return errors;
}
