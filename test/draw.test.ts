import { describe, expect, it } from "vitest";
import { applyDraw, clearDrawn, isLlmDrawn } from "../src/drawing/draw.js";
import { drawSketchSchema } from "../src/drawing/schema.js";
import type { Box, DrawInput, El } from "../src/drawing/types.js";
import { graphFromElements, toMermaid, type DrawElement } from "../src/serializer/index.js";
import { ragDiagram } from "./fixtures/rag.js";

// ---------- helpers ----------
const boxOf = (el: El): Box => {
  if (el.points?.length) {
    const xs = el.points.map((p: number[]) => el.x + p[0]);
    const ys = el.points.map((p: number[]) => el.y + p[1]);
    return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
  }
  return { x1: el.x, y1: el.y, x2: el.x + el.width, y2: el.y + el.height };
};
const overlap = (a: Box, b: Box) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
const inside = (inner: Box, outer: Box, tol = 0.5) =>
  inner.x1 >= outer.x1 - tol && inner.y1 >= outer.y1 - tol && inner.x2 <= outer.x2 + tol && inner.y2 <= outer.y2 + tol;
const nodesOf = (els: El[]) => els.filter((e) => e.customData?.llm === "node");
const groupsOf = (els: El[]) => els.filter((e) => e.customData?.llm === "group");
const arrowsOf = (els: El[]) => els.filter((e) => e.customData?.llm === "edge");
const byLlmId = (els: El[], id: string) => els.find((e) => e.customData?.llmId === id && e.customData?.llm !== "label")!;
const textOf = (els: El[], owner: El) => els.find((e) => e.type === "text" && e.containerId === owner.id)!;

function expectNoNodeOverlaps(els: El[]) {
  const nodes = nodesOf(els);
  for (let i = 0; i < nodes.length; i++)
    for (let j = i + 1; j < nodes.length; j++)
      expect(overlap(boxOf(nodes[i]), boxOf(nodes[j])), `${nodes[i].customData.llmId} overlaps ${nodes[j].customData.llmId}`).toBe(false);
}

/** Every group box holds its members and no other node. */
function expectGroupsHoldExactlyTheirMembers(els: El[]) {
  for (const g of groupsOf(els)) {
    const gb = boxOf(g);
    for (const n of nodesOf(els)) {
      const member = n.customData.group === g.customData.llmId || groupsOf(els).some((c) => c.customData.parent === g.customData.llmId && c.customData.llmId === n.customData.group);
      if (member) expect(inside(boxOf(n), gb), `${n.customData.llmId} outside ${g.customData.llmId}`).toBe(true);
      else expect(overlap(boxOf(n), gb), `${n.customData.llmId} intrudes into ${g.customData.llmId}`).toBe(false);
    }
  }
}

const userRect = (id: string, x: number, y: number, label?: string): El[] => {
  const rect: El = { id, type: "rectangle", x, y, width: 160, height: 80, boundElements: label ? [{ id: `${id}-t`, type: "text" }] : [] };
  return label ? [rect, { id: `${id}-t`, type: "text", x: x + 20, y: y + 30, width: 80, height: 20, text: label, originalText: label, containerId: id }] : [rect];
};

// ---------- schema ----------
describe("draw_sketch schema", () => {
  const ok = { sketchId: "abc", nodes: [{ id: "a", label: "A" }] };
  const issues = (input: unknown) => {
    const r = drawSketchSchema.safeParse(input);
    return r.success ? [] : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
  };

  it("applies defaults", () => {
    const r = drawSketchSchema.parse(ok);
    expect(r.mode).toBe("append");
    expect(r.direction).toBe("LR");
    expect(r.nodes[0].kind).toBe("box");
    expect(r.edges).toEqual([]);
  });

  it("rejects bad input with clear messages", () => {
    expect(issues({ ...ok, nodes: [{ id: "a" }] }).join()).toMatch(/nodes\.0\.label/);
    expect(issues({ ...ok, nodes: [{ id: "a", label: "x".repeat(121) }] }).join()).toMatch(/at most 120 characters/);
    expect(issues({ ...ok, nodes: [{ id: "a", label: "A", kind: "robot" }] }).join()).toMatch(/nodes\.0\.kind/);
    expect(issues({ ...ok, nodes: [{ id: "", label: "A" }] }).join()).toMatch(/nodes\.0\.id: must not be empty/);
    expect(issues({ ...ok, nodes: [{ id: "a", label: "A", color: "red" }] }).join()).toMatch(/color/);
    expect(issues({ ...ok, mode: "merge" }).join()).toMatch(/mode/);
    expect(issues({ ...ok, edges: [{ from: "a" }] }).join()).toMatch(/edges\.0\.to/);
    expect(issues({ ...ok, edges: [{ from: "a", to: "b", style: "dotted" }] }).join()).toMatch(/edges\.0\.style/);
  });

  it("enforces size limits", () => {
    const nodes = Array.from({ length: 101 }, (_, i) => ({ id: `n${i}`, label: `N${i}` }));
    expect(issues({ sketchId: "abc", nodes }).join()).toMatch(/at most 100 nodes/);
    const edges = Array.from({ length: 201 }, (_, i) => ({ from: "a", to: `b${i}` }));
    expect(issues({ sketchId: "abc", edges }).join()).toMatch(/at most 200 edges/);
  });
});

// ---------- the acceptance diagram ----------
describe("draw_sketch: RAG acceptance diagram", () => {
  const r = applyDraw([], ragDiagram, 1);
  const els = r.elements;

  it("draws every node and edge without warnings", () => {
    expect(r.warnings).toEqual([]);
    expect(r.nodeCount).toBe(22);
    expect(r.edgeCount).toBe(26);
    expect(nodesOf(els)).toHaveLength(22);
    expect(arrowsOf(els)).toHaveLength(26);
  });

  it("lays nodes out without overlaps, each group holding exactly its members", () => {
    expectNoNodeOverlaps(els);
    expectGroupsHoldExactlyTheirMembers(els);
    const [a, b] = groupsOf(els).map(boxOf);
    expect(overlap(a, b)).toBe(false);
  });

  it("uses solid arrows and two dashed group boundaries; the cross-group edge is dashed", () => {
    expect(groupsOf(els).map((g) => g.strokeStyle)).toEqual(["dashed", "dashed"]);
    const dashed = arrowsOf(els).filter((a) => a.strokeStyle === "dashed");
    expect(dashed.map((a) => a.customData.llmId)).toEqual(["embed_query→embed"]);
    expect(nodesOf(els).every((n) => n.strokeStyle === "solid")).toBe(true);
  });

  it("sizes every node to fit its wrapped label, never truncating", () => {
    for (const n of nodesOf(els)) {
      const t = textOf(els, n);
      expect(t.originalText).toBe(ragDiagram.nodes!.find((x) => x.id === n.customData.llmId)!.label);
      expect(t.text.replace(/\n/g, " ")).toBe(t.originalText);
      const shape = boxOf(n);
      // Ellipses hold text in their inscribed rectangle (~70% of each side).
      const room = n.type === "ellipse" ? { x1: shape.x1 + n.width * 0.15, y1: shape.y1 + n.height * 0.15, x2: shape.x2 - n.width * 0.15, y2: shape.y2 - n.height * 0.15 } : shape;
      expect(inside(boxOf(t), room), `label of ${n.customData.llmId} does not fit`).toBe(true);
      expect(t.fontSize).toBeGreaterThanOrEqual(16);
    }
  });

  it("keeps edge labels off the nodes", () => {
    for (const a of arrowsOf(els)) {
      const label = els.find((e) => e.type === "text" && e.containerId === a.id);
      if (!label) continue;
      for (const n of nodesOf(els)) expect(overlap(boxOf(label), boxOf(n)), `label "${label.text}" on ${n.customData.llmId}`).toBe(false);
    }
  });

  it("binds arrows to their nodes in both directions", () => {
    for (const a of arrowsOf(els)) {
      const from = els.find((e) => e.id === a.startBinding.elementId)!;
      const to = els.find((e) => e.id === a.endBinding.elementId)!;
      expect(from.customData.llmId).toBe(a.customData.from);
      expect(to.customData.llmId).toBe(a.customData.to);
      expect(from.boundElements.some((b: { id: string }) => b.id === a.id)).toBe(true);
      expect(to.boundElements.some((b: { id: string }) => b.id === a.id)).toBe(true);
    }
  });

  it("reads back through get_sketch's converter like a hand-drawn sketch", () => {
    const g = graphFromElements(els as DrawElement[]);
    expect(g.nodes).toHaveLength(22);
    expect(g.edges).toHaveLength(26);
    expect(g.groups.map((x) => x.label).sort()).toEqual(["Ingestion Pipeline", "Retrieval + Generation"]);
    const id = (llmId: string) => g.nodes.find((n) => n.llmId === llmId)!.id;
    const pairs = g.edges.map((e) => [e.from, e.to, e.direction]);
    expect(pairs).toContainEqual([id("kb"), id("extract"), "directed"]);
    expect(pairs).toContainEqual([id("orch"), id("llm"), "both"]);
    expect(pairs).toContainEqual([id("embed_query"), id("embed"), "directed"]);
    expect(g.nodes.find((n) => n.llmId === "qdrant_store")!.kind).toBe("database");
    const ingestion = g.groups.find((x) => x.label === "Ingestion Pipeline")!.id;
    expect(g.nodes.filter((n) => n.groupId === ingestion)).toHaveLength(8);
    expect(toMermaid(g)).toMatch(/subgraph g\d\["Ingestion Pipeline"\]/);
  });
});

// ---------- layout features ----------
describe("draw_sketch: layout", () => {
  it("nests a group inside another (one level) and keeps members inside both", () => {
    const r = applyDraw(
      [],
      {
        nodes: [
          { id: "a", label: "Gateway", group: "vpc" },
          { id: "b", label: "Orders", group: "private" },
          { id: "c", label: "Payments", group: "private" },
          { id: "d", label: "Stripe", kind: "external" },
        ],
        edges: [
          { from: "a", to: "b" },
          { from: "b", to: "c" },
          { from: "c", to: "d", label: "charge" },
        ],
        groups: [
          { id: "vpc", label: "VPC", nodeIds: ["private"] },
          { id: "private", label: "Private subnet" },
        ],
      },
      1,
    );
    expect(r.warnings).toEqual([]);
    const vpc = boxOf(byLlmId(r.elements, "vpc"));
    const priv = boxOf(byLlmId(r.elements, "private"));
    expect(inside(priv, vpc)).toBe(true);
    for (const id of ["b", "c"]) expect(inside(boxOf(byLlmId(r.elements, id)), priv)).toBe(true);
    expect(overlap(boxOf(byLlmId(r.elements, "d")), vpc)).toBe(false);
    const g = graphFromElements(r.elements as DrawElement[]);
    expect(g.groups.find((x) => x.label === "Private subnet")!.parentId).toBe(g.groups.find((x) => x.label === "VPC")!.id);
  });

  it("lays out top-to-bottom with direction TB", () => {
    const r = applyDraw([], { direction: "TB", nodes: [{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C" }], edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }] }, 1);
    const [a, b, c] = ["a", "b", "c"].map((id) => boxOf(byLlmId(r.elements, id)));
    expect(b.y1).toBeGreaterThan(a.y2);
    expect(c.y1).toBeGreaterThan(b.y2);
  });

  it("handles cycles and places manual positions exactly", () => {
    const r = applyDraw(
      [],
      {
        nodes: [{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C" }, { id: "m", label: "Manual", x: 2000, y: -500 }],
        edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "c", to: "a" }, { from: "c", to: "m" }],
      },
      1,
    );
    expect(arrowsOf(r.elements)).toHaveLength(4);
    expectNoNodeOverlaps(r.elements);
    const m = byLlmId(r.elements, "m");
    expect([m.x, m.y]).toEqual([2000, -500]);
  });

  it("stress: 30 nodes / 35 edges in 3 groups, no overlaps, every edge drawn", () => {
    const nodes = Array.from({ length: 30 }, (_, i) => ({
      id: `s${i}`,
      label: i % 4 === 0 ? `Service number ${i} with a fairly long descriptive label` : `Node ${i}`,
      group: `g${i % 3}`,
    }));
    const edges = [
      ...Array.from({ length: 29 }, (_, i) => ({ from: `s${i}`, to: `s${i + 1}`, ...(i % 5 === 0 ? { label: `step ${i}` } : {}) })),
      ...Array.from({ length: 6 }, (_, i) => ({ from: `s${i * 5}`, to: `s${(i * 5 + 13) % 30}`, style: "dashed" as const })),
    ];
    const groups = [0, 1, 2].map((i) => ({ id: `g${i}`, label: `Group ${i}` }));
    const t = performance.now();
    const r = applyDraw([], { nodes, edges, groups }, 1);
    const ms = performance.now() - t;
    expect(r.warnings).toEqual([]);
    expect(nodesOf(r.elements)).toHaveLength(30);
    expect(arrowsOf(r.elements)).toHaveLength(35);
    expectNoNodeOverlaps(r.elements);
    expectGroupsHoldExactlyTheirMembers(r.elements);
    expect(ms).toBeLessThan(1000);
  });
});

// ---------- append / replace / ids ----------
describe("draw_sketch: append, replace and idempotent ids", () => {
  const base: DrawInput = { nodes: [{ id: "a", label: "API" }, { id: "b", label: "DB", kind: "database" }], edges: [{ from: "a", to: "b" }] };
  const user = userRect("u1", -800, -800, "My box");

  it("append adds nodes, connects to existing ids, and never touches the user's strokes", () => {
    const v1 = applyDraw(user, base, 1).elements;
    const v2 = applyDraw(v1, { nodes: [{ id: "c", label: "Cache", kind: "cache" }], edges: [{ from: "a", to: "c" }] }, 2);
    expect(v2.warnings).toEqual([]);
    expect(nodesOf(v2.elements).map((n) => n.customData.llmId).sort()).toEqual(["a", "b", "c"]);
    expect(arrowsOf(v2.elements)).toHaveLength(2);
    expect(v2.elements.find((e) => e.id === "u1")).toMatchObject({ x: -800, y: -800 });
    expect(v2.elements.find((e) => e.id === "u1-t")!.text).toBe("My box");
    expectNoNodeOverlaps(v2.elements);
    for (const n of nodesOf(v2.elements)) expect(overlap(boxOf(n), boxOf(user[0]))).toBe(false);
  });

  it("re-sending a node id updates it in place instead of duplicating it", () => {
    const v1 = applyDraw([], base, 1).elements;
    const v2 = applyDraw(v1, { nodes: [{ id: "a", label: "API Gateway (v2)", kind: "service" }] }, 2).elements;
    const a = nodesOf(v2).filter((n) => n.customData.llmId === "a");
    expect(a).toHaveLength(1);
    expect(textOf(v2, a[0]).originalText).toBe("API Gateway (v2)");
    expect(a[0].customData.kind).toBe("service");
    expect(arrowsOf(v2)).toHaveLength(1);
  });

  it("replace redraws the model's diagram from scratch but keeps the user's drawing", () => {
    const v1 = applyDraw(user, base, 1).elements;
    const v2 = applyDraw(v1, { mode: "replace", nodes: [{ id: "x", label: "Only me" }] }, 2).elements;
    expect(nodesOf(v2).map((n) => n.customData.llmId)).toEqual(["x"]);
    expect(arrowsOf(v2)).toHaveLength(0);
    expect(v2.filter((e) => !isLlmDrawn(e)).map((e) => e.id)).toEqual(["u1", "u1-t"]);
  });

  it("when the user has moved the model's nodes, appended ones go beside them without moving anything", () => {
    const v1 = applyDraw([], base, 1).elements;
    const moved = v1.map((e) => (e.customData?.llmId === "a" && e.customData.llm === "node" ? { ...e, x: e.x + 37, y: e.y + 11 } : e));
    const before = boxOf(byLlmId(moved, "a"));
    const v2 = applyDraw(moved, { nodes: [{ id: "c", label: "New" }], edges: [{ from: "b", to: "c" }] }, 2).elements;
    expect(boxOf(byLlmId(v2, "a"))).toEqual(before);
    expectNoNodeOverlaps(v2);
  });

  it("connects to the user's own components by get_sketch id", () => {
    const v = applyDraw(user, { nodes: [{ id: "api", label: "API" }], edges: [{ from: "n1", to: "api", label: "calls" }] }, 1);
    expect(v.warnings).toEqual([]);
    const arrow = arrowsOf(v.elements)[0];
    expect(arrow.startBinding.elementId).toBe("u1");
    expect(v.elements.find((e) => e.id === "u1")!.boundElements.some((b: { id: string }) => b.id === arrow.id)).toBe(true);
    const g = graphFromElements(v.elements as DrawElement[]);
    expect(g.edges[0]).toMatchObject({ label: "calls" });
  });
});

// ---------- warnings ----------
describe("draw_sketch: problems become warnings, not failures", () => {
  it("skips bad edges and reports every problem", () => {
    const r = applyDraw(
      [],
      {
        nodes: [
          { id: "a", label: "A", group: "nowhere" },
          { id: "b", label: "B" },
          { id: "b", label: "B again" },
          { id: "c", label: "C", group: "inner" },
        ],
        edges: [
          { from: "a", to: "ghost" },
          { from: "a", to: "outer" },
          { from: "a", to: "a" },
          { from: "a", to: "b" },
          { from: "a", to: "b", label: "dup" },
        ],
        groups: [
          { id: "outer", label: "Outer", nodeIds: ["middle", "missing"] },
          { id: "middle", label: "Middle", nodeIds: ["inner"] },
          { id: "inner", label: "Inner" },
          { id: "b", label: "Clashes with a node id" },
          { id: "empty", label: "Nobody here" },
        ],
      },
      1,
    );
    const w = r.warnings.join("\n");
    expect(w).toMatch(/Duplicate node id "b"/);
    expect(w).toMatch(/Node "a" refers to unknown group "nowhere"/);
    expect(w).toMatch(/Edge a -> ghost skipped: unknown node "ghost"/);
    expect(w).toMatch(/Edge a -> outer skipped: "outer" is a group/);
    expect(w).toMatch(/self-loops/);
    expect(w).toMatch(/Duplicate edge a -> b/);
    expect(w).toMatch(/Group "outer" lists unknown member "missing"/);
    expect(w).toMatch(/nested more than one level/);
    expect(w).toMatch(/Group id "b" is also a node id/);
    expect(w).toMatch(/Group "empty" has no members/);
    // The good parts are still drawn.
    expect(nodesOf(r.elements)).toHaveLength(3);
    expect(arrowsOf(r.elements)).toHaveLength(1);
    expect(textOf(r.elements, byLlmId(r.elements, "b")).originalText).toBe("B again");
  });
});

describe("clear", () => {
  it("removes only what the model drew and unhooks its arrows from the user's shapes", () => {
    const user = userRect("u1", 0, 0, "Mine");
    const drawn = applyDraw(user, { nodes: [{ id: "x", label: "X" }], edges: [{ from: "x", to: "n1" }] }, 1).elements;
    expect(drawn.find((e) => e.id === "u1")!.boundElements.some((b: { id: string }) => b.id.startsWith("llm-"))).toBe(true);
    const cleared = clearDrawn(drawn);
    expect(cleared.map((e) => e.id)).toEqual(["u1", "u1-t"]);
    expect(cleared[0].boundElements.every((b: { id: string }) => !b.id.startsWith("llm-"))).toBe(true);
  });
});
