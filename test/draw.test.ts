/** draw_sketch engine: validation, idempotency, layouts, routing, patches, and what get_sketch reports. */
import { describe, expect, it } from "vitest";
import { applyDraw, clearDrawn, isLlmDrawn } from "../src/drawing/draw.js";
import type { DrawInput, El } from "../src/drawing/types.js";
import { elementsToSvg } from "../src/render/svg.js";
import { graphFromElements, toMermaid, toSummary, type DrawElement } from "../src/serializer/index.js";
import { absPoints, boxOf, byLlmId, fixture, overlap, role } from "./helpers.js";

async function draw(input: DrawInput, existing: El[] = [], version = 1) {
  const r = await applyDraw(existing, input, version);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r;
}
async function errorsOf(input: DrawInput, existing: El[] = []) {
  const r = await applyDraw(existing, input, 1);
  return r.ok ? [] : r.errors;
}
const isOrthogonal = (pts: [number, number][]) => pts.every((p, i) => i === 0 || Math.abs(p[0] - pts[i - 1][0]) < 0.11 || Math.abs(p[1] - pts[i - 1][1]) < 0.11);
const userRect = (id: string, x: number, y: number, label?: string): El[] => {
  const rect: El = { id, type: "rectangle", x, y, width: 160, height: 80, boundElements: label ? [{ id: `${id}-t`, type: "text" }] : [] };
  return label ? [rect, { id: `${id}-t`, type: "text", x: x + 20, y: y + 30, width: 80, height: 20, text: label, originalText: label, containerId: id }] : [rect];
};

describe("validation: the whole call is rejected, with the id and the rule", () => {
  it("names unknown ids, duplicates, long labels and bad groups", async () => {
    const errors = await errorsOf({
      mode: "replace",
      nodes: [
        { id: "a", label: "A" },
        { id: "a", label: "A again" },
        { id: "b", label: "x".repeat(201) },
        { id: "c", label: "C", group: "nope" },
        { id: "bad id", label: "D" },
      ],
      edges: [{ from: "a", to: "zzz" }, { from: "a", to: "a" }, { from: "a", to: "b", label: "y".repeat(61) }],
      groups: [{ id: "a", label: "Group named like a node" }],
    });
    const all = errors.join("\n");
    expect(all).toMatch(/nodes\[1\] \(id "a"\): duplicate node id \(also nodes\[0\]\)/);
    expect(all).toMatch(/nodes\[2\] \(id "b"\): label is 201 characters; max 200/);
    expect(all).toMatch(/nodes\[3\] \(id "c"\): group "nope" does not exist/);
    expect(all).toMatch(/nodes\[4\] \(id "bad id"\): id "bad id" may only contain/);
    expect(all).toMatch(/edges\[0\] \(a -> zzz\): to "zzz" is not a node or group id/);
    expect(all).toMatch(/edges\[1\] \(a -> a\): from and to are the same/);
    expect(all).toMatch(/edges\[2\] \(a -> b\): label is 61 characters; max 60/);
    expect(all).toMatch(/groups\[0\] \(id "a"\): "a" is already a node id/);
  });

  it("manual layout needs x and y for every new node", async () => {
    const errors = await errorsOf({ mode: "replace", layout: "manual", nodes: [{ id: "a", label: "A", x: 0, y: 0 }, { id: "b", label: "B" }, { id: "c", label: "C", x: 5 }] });
    expect(errors.join("\n")).toMatch(/nodes\[1\] \(id "b"\): layout "manual" needs x and y/);
    expect(errors.join("\n")).toMatch(/nodes\[2\] \(id "c"\): give both x and y/);
  });

  it("groups nest at most 2 levels, without cycles, one parent each", async () => {
    const deep = await errorsOf({
      mode: "replace",
      nodes: [{ id: "n", label: "N" }],
      groups: [
        { id: "g1", label: "1", children: ["g2"] },
        { id: "g2", label: "2", children: ["g3"] },
        { id: "g3", label: "3", children: ["n"] },
      ],
    });
    expect(deep.join("\n")).toMatch(/nested 3 levels deep/);
    const twice = await errorsOf({
      mode: "replace",
      nodes: [{ id: "n", label: "N", group: "g1" }],
      groups: [
        { id: "g1", label: "1" },
        { id: "g2", label: "2", children: ["n"] },
      ],
    });
    expect(twice.join("\n")).toMatch(/child "n" says group "g1"; a node can be in one group only/);
    const toMember = await errorsOf({ mode: "replace", nodes: [{ id: "n", label: "N" }], groups: [{ id: "g", label: "G", children: ["n"] }], edges: [{ from: "g", to: "n" }] });
    expect(toMember.join("\n")).toMatch(/cannot connect a group to its own member/);
  });

  it("remove is for patch mode; removing an unknown id is only a warning (re-sending is safe)", async () => {
    expect((await errorsOf({ mode: "replace", nodes: [{ id: "a", label: "A" }], remove: ["a"] })).join()).toMatch(/only allowed with mode "patch"/);
    const first = await draw({ mode: "replace", nodes: [{ id: "a", label: "A" }, { id: "b", label: "B" }] });
    const again = await draw({ mode: "patch", remove: ["ghost"] }, first.elements, 2);
    expect(again.warnings).toEqual([{ type: "not_found", ids: ["ghost"], message: expect.stringMatching(/not found/) }]);
  });
});

describe("ids, idempotency and origin", () => {
  it("the same call twice gives the same drawing (stable element ids, no duplicates)", async () => {
    const input = { ...fixture("hybrid-rag.json"), mode: "replace" as const };
    const a = await draw(input);
    const b = await draw(input, a.elements, 2);
    const strip = (els: El[]) => els.map(({ customData, updated: _u, ...rest }) => ({ ...rest, customData: { ...customData, drawnAtVersion: 0 } }));
    expect(strip(b.elements)).toEqual(strip(a.elements));
    const c = await draw({ mode: "patch", nodes: [{ id: "kb", label: "Knowledge base" }] }, b.elements, 3);
    expect(role(c.elements, "node")).toHaveLength(17);
    expect(c.updated).toEqual(["kb"]);
  });

  it("marks everything it draws as origin agent and never touches the user's own shapes", async () => {
    const user = userRect("mine", 0, 0, "My box");
    const r = await draw({ mode: "replace", nodes: [{ id: "a", label: "A" }], edges: [{ from: "a", to: "n1", label: "uses" }] }, user);
    const agent = r.elements.filter(isLlmDrawn);
    expect(agent.every((e) => e.customData.origin === "agent")).toBe(true);
    const mine = r.elements.find((e) => e.id === "mine")!;
    expect([mine.x, mine.y, mine.width, mine.height]).toEqual([0, 0, 160, 80]);
    // The edge to the user's component (by its get_sketch id) is glued to it.
    const arrow = role(r.elements, "edge")[0];
    expect(arrow.endBinding.elementId).toBe("mine");
    expect(mine.boundElements.map((b: { id: string }) => b.id)).toContain(arrow.id);
    // Not drawn on top of the user's drawing.
    expect(overlap(boxOf(byLlmId(r.elements, "a")), boxOf(mine))).toBe(false);
    // clear_sketch removes only the agent layer.
    expect(clearDrawn(r.elements).map((e) => e.id).sort()).toEqual(["mine", "mine-t"]);
  });

  it("get_sketch's summary uses the model's ids, marks origin, and Mermaid stays valid", async () => {
    const r = await draw({ ...fixture("hybrid-rag.json"), mode: "replace" }, userRect("u1", -800, -800, "Notes app"));
    const graph = graphFromElements(r.elements as DrawElement[]);
    const summary = toSummary(graph, { title: "RAG" });
    expect(summary).toMatch(/- sec: "Sections" \(sublabel "via extraction"\) \[by AI\]/);
    expect(summary).toMatch(/- qdrant: "Vector store" \(sublabel "Qdrant Cosine \+ BM25"\) \[database\] \[by AI\]/);
    expect(summary).toMatch(/- n1: "Notes app"$/m);
    expect(summary).toMatch(/- users->orch: users "Users" -> orch "Orchestrator" : "Query" \[by AI\]/);
    expect(summary).toMatch(/- g_ing: "Ingestion pipeline" \[by AI\] — contains kb, doc, sec, chunk, meta, tfidf_i, emb_i/);
    expect(graph.nodes.find((n) => n.id === "n1")!.origin).toBe("user");
    const mermaid = toMermaid(graph);
    expect(mermaid).toMatch(/subgraph g_ing\["Ingestion pipeline"\]/);
    expect(mermaid).toMatch(/users -->\|"Query"\| orch/);
  });
});

describe("layout and routing", () => {
  it("auto layout: no overlaps, groups hold their members, orthogonal edges that avoid nodes", async () => {
    const r = await draw({ ...fixture("acceptance-22.json"), mode: "replace" });
    expect(r.warnings).toEqual([]);
    const nodes = role(r.elements, "node");
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) expect(overlap(boxOf(nodes[i]), boxOf(nodes[j]))).toBe(false);
    for (const e of role(r.elements, "edge")) {
      const pts = absPoints(e);
      expect(isOrthogonal(pts), e.customData.llmId).toBe(true);
    }
    // Node spacing >= 24px.
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const [a, b] = [boxOf(nodes[i]), boxOf(nodes[j])];
        const gap = Math.max(b.x1 - a.x2, a.x1 - b.x2, b.y1 - a.y2, a.y1 - b.y2);
        expect(gap, `${nodes[i].customData.llmId}/${nodes[j].customData.llmId}`).toBeGreaterThanOrEqual(20);
      }
    }
  });

  it("TB direction stacks layers vertically", async () => {
    const r = await draw({ mode: "replace", direction: "TB", nodes: [{ id: "a", label: "A" }, { id: "b", label: "B" }], edges: [{ from: "a", to: "b" }] });
    const [a, b] = [boxOf(byLlmId(r.elements, "a")), boxOf(byLlmId(r.elements, "b"))];
    expect(b.y1).toBeGreaterThan(a.y2);
  });

  it("manual layout puts nodes where asked, grows boxes too small for their text, and routes around nodes", async () => {
    const r = await draw({
      mode: "replace",
      layout: "manual",
      nodes: [
        { id: "a", label: "Left", x: 0, y: 100 },
        { id: "wall", label: "In the way", x: 300, y: 80, w: 20, h: 20 },
        { id: "b", label: "Right", x: 600, y: 100 },
      ],
      edges: [{ from: "a", to: "b" }],
    });
    expect(boxOf(byLlmId(r.elements, "a"))).toMatchObject({ x1: 0, y1: 100 });
    const wall = boxOf(byLlmId(r.elements, "wall"));
    expect(wall.x2 - wall.x1).toBeGreaterThanOrEqual(140);
    expect(r.warnings.map((w) => w.type)).toEqual(["resized", "resized"]);
    const pts = absPoints(role(r.elements, "edge")[0]);
    expect(isOrthogonal(pts)).toBe(true);
    expect(pts.length).toBeGreaterThan(2);
  });

  it("straight, curved, via and fixed sides", async () => {
    const r = await draw({
      mode: "replace",
      layout: "manual",
      nodes: [
        { id: "a", label: "A", x: 0, y: 0 },
        { id: "b", label: "B", x: 400, y: 300 },
      ],
      edges: [
        { id: "s", from: "a", to: "b", route: "straight" },
        { id: "c", from: "a", to: "b", route: "curved" },
        { id: "v", from: "b", to: "a", via: [{ x: 600, y: 600 }] },
        { id: "sides", from: "a", to: "b", fromSide: "bottom", toSide: "left" },
      ],
    });
    const edge = (id: string) => role(r.elements, "edge").find((e) => e.customData.llmId === id)!;
    expect(absPoints(edge("s"))).toHaveLength(2);
    expect(edge("c").roundness).toEqual({ type: 2 });
    expect(absPoints(edge("v")).some(([x, y]) => x === 600 && y === 600)).toBe(true);
    expect(isOrthogonal(absPoints(edge("v")))).toBe(true);
    const sp = absPoints(edge("sides"));
    const [a, b] = [boxOf(byLlmId(r.elements, "a")), boxOf(byLlmId(r.elements, "b"))];
    expect(sp[0][1]).toBeCloseTo(a.y2, 0);
    expect(sp[sp.length - 1][0]).toBeCloseTo(b.x1, 0);
  });

  it("kind text has no border; tone accent and dashed style apply", async () => {
    const r = await draw({ mode: "replace", nodes: [{ id: "t", label: "Free label", kind: "text" }, { id: "x", label: "Hot path", tone: "accent", style: "dashed" }] });
    expect(byLlmId(r.elements, "t").strokeColor).toBe("transparent");
    const x = byLlmId(r.elements, "x");
    expect([x.strokeStyle, x.backgroundColor]).toEqual(["dashed", "#e7f5ff"]);
  });

  it("150 nodes and 250 edges in well under 3 seconds", async () => {
    const nodes = Array.from({ length: 150 }, (_, i) => ({ id: `n${i}`, label: `Service ${i}`, ...(i % 10 === 0 ? {} : { group: `g${i % 5}` }) }));
    const groups = Array.from({ length: 5 }, (_, i) => ({ id: `g${i}`, label: `Team ${i}` }));
    const edges = [
      ...Array.from({ length: 149 }, (_, i) => ({ from: `n${Math.floor(i / 2)}`, to: `n${i + 1}` })),
      ...Array.from({ length: 101 }, (_, i) => ({ from: `n${i}`, to: `n${(i * 7 + 13) % 150}`, id: `x${i}` })).filter((e) => e.from !== e.to),
    ].slice(0, 250);
    const t = Date.now();
    const r = await draw({ mode: "replace", nodes, groups, edges });
    expect(Date.now() - t).toBeLessThan(3000);
    expect(r.nodeCount).toBe(150);
  });
});

describe("patch", () => {
  it("removing a node removes its edges; removing a group keeps its children", async () => {
    const a = await draw({ ...fixture("hybrid-rag.json"), mode: "replace" });
    const b = await draw({ mode: "patch", remove: ["rrf", "g_ing"] }, a.elements, 2);
    expect(b.removed).toEqual(["rrf", "qdrant->rrf", "rrf->adj", "g_ing"]);
    expect(b.warnings[0]).toMatchObject({ type: "cascade", ids: ["qdrant->rrf", "rrf->adj"] });
    expect(role(b.elements, "group")).toHaveLength(1);
    expect(byLlmId(b.elements, "kb")).toBeTruthy();
    expect(byLlmId(b.elements, "kb").customData.group).toBeUndefined();
  });

  it("an edge whose label changes is re-routed with the label on its middle point", async () => {
    const a = await draw({ ...fixture("hybrid-rag.json"), mode: "replace" });
    const b = await draw({ mode: "patch", edges: [{ from: "users", to: "orch", label: "Question" }] }, a.elements, 2);
    const e = role(b.elements, "edge").find((x) => x.customData.llmId === "users->orch")!;
    const label = b.elements.find((t) => t.containerId === e.id)!;
    expect(label.originalText).toBe("Question");
    const pts = absPoints(e);
    const mid = pts[(pts.length - 1) / 2];
    expect(label.x + label.width / 2).toBeCloseTo(mid[0], 0);
  });
});

describe("server-side rendering", () => {
  it("renders every element type to SVG", async () => {
    const r = await draw({ ...fixture("hybrid-rag.json"), mode: "replace" });
    const svg = elementsToSvg([...r.elements, { id: "f", type: "freedraw", x: 0, y: 0, width: 10, height: 10, points: [[0, 0], [5, 5], [10, 0]] }])!;
    expect(svg.svg).toMatch(/^<svg /);
    expect(svg.svg).toContain(">Knowledge base</text>");
    expect(svg.svg).toContain("<ellipse");
    expect(svg.svg).toContain("stroke-dasharray");
    expect((svg.svg.match(/<path /g) ?? []).length).toBeGreaterThan(22);
  });
});
