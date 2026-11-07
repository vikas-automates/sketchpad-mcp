/**
 * Compact per-version snapshots of a sketch and the diff between two of them, so the model can see
 * exactly what the user changed after it drew ("moved kb", "renamed doc", "added n3").
 * AI-drawn parts are keyed by the AI's ids; the user's own parts by their element ids (their
 * n1/e1 ids depend on position and can change between versions).
 */
import { graphFromElements, type DrawElement } from "./fromExcalidraw.js";

export interface SnapItem {
  /** Id as get_sketch shows it in that version (the AI's id, or n1 / g1 / e1). */
  id: string;
  type: "node" | "group" | "edge";
  origin: "agent" | "user";
  label: string;
  sublabel?: string;
  kind?: string;
  group?: string;
  from?: string;
  to?: string;
  direction?: string;
  dashed?: boolean;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export interface Snapshot {
  version: number;
  items: Record<string, SnapItem>;
  notes: string[];
  freehand: number;
}

export interface Change {
  id: string;
  type: "node" | "group" | "edge" | "note" | "freehand";
  origin: "agent" | "user";
  change: "added" | "removed" | "moved" | "resized" | "relabeled" | "restyled" | "regrouped" | "reconnected";
  before?: unknown;
  after?: unknown;
}

const r = (v: number) => Math.round(v);

export function snapshotOf(elements: readonly unknown[], version: number): Snapshot {
  const els = (elements as DrawElement[]).filter((el) => !el.isDeleted);
  const graph = graphFromElements(els);
  const byId = new Map(els.map((el) => [el.id, el]));
  const keyOf = new Map<string, string>();
  const items: Record<string, SnapItem> = {};
  const geo = (elementId: string) => {
    const el = byId.get(elementId);
    return el ? { x: r(el.x), y: r(el.y), w: r(el.width), h: r(el.height) } : {};
  };
  for (const g of graph.groups) {
    const key = g.llmId ?? `el:${g.elementId}`;
    keyOf.set(g.id, key);
    items[key] = { id: g.id, type: "group", origin: g.origin, label: g.label, ...geo(g.elementId) };
  }
  for (const n of graph.nodes) {
    const key = n.llmId ?? `el:${n.elementId}`;
    keyOf.set(n.id, key);
    items[key] = {
      id: n.id,
      type: "node",
      origin: n.origin,
      label: n.label,
      ...(n.sublabel ? { sublabel: n.sublabel } : {}),
      ...(n.kind ? { kind: n.kind } : {}),
      ...geo(n.elementId),
    };
  }
  for (const n of graph.nodes) if (n.groupId) items[keyOf.get(n.id)!].group = keyOf.get(n.groupId);
  for (const g of graph.groups) if (g.parentId) items[keyOf.get(g.id)!].group = keyOf.get(g.parentId);
  for (const e of graph.edges) {
    const key = e.llmId ?? `el:${e.elementId}`;
    items[key] = {
      id: e.id,
      type: "edge",
      origin: e.origin,
      label: e.label ?? "",
      ...(e.from ? { from: keyOf.get(e.from) } : {}),
      ...(e.to ? { to: keyOf.get(e.to) } : {}),
      direction: e.direction,
      dashed: e.dashed,
    };
  }
  return { version, items, notes: graph.notes, freehand: graph.freehandStrokes };
}

/** Changes from `a` to `b`. Moves under 4px (a nudge) are ignored. */
export function diffSnapshots(a: Snapshot, b: Snapshot): Change[] {
  const out: Change[] = [];
  const name = (s: Snapshot, key: string | undefined) => (key ? (s.items[key]?.id ?? key.replace(/^el:/, "")) : undefined);
  for (const [key, after] of Object.entries(b.items)) {
    const before = a.items[key];
    const base = { id: after.id, type: after.type, origin: after.origin };
    if (!before || before.type !== after.type) {
      out.push({
        ...base,
        change: "added",
        after: after.type === "edge" ? { from: name(b, after.from), to: name(b, after.to), label: after.label || undefined } : { label: after.label, x: after.x, y: after.y },
      });
      continue;
    }
    if (before.label !== after.label || (before.sublabel ?? "") !== (after.sublabel ?? "")) {
      out.push({ ...base, change: "relabeled", before: [before.label, before.sublabel].filter(Boolean).join(" / "), after: [after.label, after.sublabel].filter(Boolean).join(" / ") });
    }
    if (after.type !== "edge") {
      const dx = (after.x ?? 0) - (before.x ?? 0);
      const dy = (after.y ?? 0) - (before.y ?? 0);
      if (Math.abs(dx) >= 4 || Math.abs(dy) >= 4) out.push({ ...base, change: "moved", before: { x: before.x, y: before.y }, after: { x: after.x, y: after.y } });
      if (Math.abs((after.w ?? 0) - (before.w ?? 0)) >= 4 || Math.abs((after.h ?? 0) - (before.h ?? 0)) >= 4) {
        out.push({ ...base, change: "resized", before: { w: before.w, h: before.h }, after: { w: after.w, h: after.h } });
      }
      if (before.group !== after.group) out.push({ ...base, change: "regrouped", before: name(a, before.group) ?? null, after: name(b, after.group) ?? null });
      if ((before.kind ?? "") !== (after.kind ?? "")) out.push({ ...base, change: "restyled", before: before.kind ?? null, after: after.kind ?? null });
    } else {
      if (before.from !== after.from || before.to !== after.to) {
        out.push({ ...base, change: "reconnected", before: { from: name(a, before.from), to: name(a, before.to) }, after: { from: name(b, after.from), to: name(b, after.to) } });
      }
      if (before.direction !== after.direction || before.dashed !== after.dashed) {
        out.push({ ...base, change: "restyled", before: { direction: before.direction, dashed: before.dashed }, after: { direction: after.direction, dashed: after.dashed } });
      }
    }
  }
  for (const [key, before] of Object.entries(a.items)) {
    if (!b.items[key]) out.push({ id: before.id, type: before.type, origin: before.origin, change: "removed", before: { label: before.label } });
  }
  const notesAdded = b.notes.filter((n) => !a.notes.includes(n));
  const notesRemoved = a.notes.filter((n) => !b.notes.includes(n));
  for (const n of notesAdded) out.push({ id: "note", type: "note", origin: "user", change: "added", after: n });
  for (const n of notesRemoved) out.push({ id: "note", type: "note", origin: "user", change: "removed", before: n });
  if (b.freehand !== a.freehand) out.push({ id: "freehand", type: "freehand", origin: "user", change: b.freehand > a.freehand ? "added" : "removed", before: a.freehand, after: b.freehand });
  return out;
}

const fmt = (v: unknown) => (typeof v === "string" ? `"${v}"` : JSON.stringify(v));

/** One line per change, for the model. */
export function describeChanges(changes: Change[]): string {
  if (!changes.length) return "- (no changes)";
  return changes
    .map((c) => {
      const who = c.origin === "agent" ? "" : " (user's)";
      switch (c.change) {
        case "added":
          return `- added ${c.type} ${c.id}${who}: ${fmt(c.after)}`;
        case "removed":
          return `- removed ${c.type} ${c.id}${who}${c.before ? `: ${fmt(c.before)}` : ""}`;
        default:
          return `- ${c.change} ${c.type} ${c.id}${who}: ${fmt(c.before)} -> ${fmt(c.after)}`;
      }
    })
    .join("\n");
}
