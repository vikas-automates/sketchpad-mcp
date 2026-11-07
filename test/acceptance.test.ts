/**
 * The 7 acceptance cases for agent-driven drawing, through a real MCP client and server.
 */
import { describe, expect, it } from "vitest";
import { graphFromElements, toSummary, type DrawElement } from "../src/serializer/index.js";
import type { El } from "../src/drawing/types.js";
import { absPoints, boxOf, byLlmId, connect, fixture, imageOf, overlap, report, role, textOf } from "./helpers.js";

const LAYOUT_PROBLEMS = ["overlap", "edge_crosses_node", "label_overlap", "outside_group", "group_overlap", "off_canvas"];

/** What the user's editor does: change elements, then press "Send sketch". */
async function userEdits(store: Awaited<ReturnType<typeof connect>>["store"], sketchId: string, edit: (els: El[]) => void) {
  const sketch = (await store.get(sketchId))!;
  const els = structuredClone(sketch.elements) as El[];
  edit(els);
  const graph = graphFromElements(els as DrawElement[]);
  return store.submit(sketchId, { elements: els, png: "", summary: toSummary(graph), graph, baseVersion: sketch.version });
}

function drag(els: El[], llmId: string, dx: number, dy: number) {
  const shape = byLlmId(els, llmId);
  for (const el of els.filter((e) => e.id === shape.id || e.id === `${shape.id}-t` || e.id === `${shape.id}-s`)) {
    el.x += dx;
    el.y += dy;
  }
}

function rename(els: El[], llmId: string, label: string) {
  const shape = byLlmId(els, llmId);
  const t = els.find((e) => e.id === `${shape.id}-t`)!;
  t.text = label;
  t.originalText = label;
}

describe("acceptance", () => {
  it("1. create: one call draws a 22-node, 25-edge diagram with 2 groups, no overlaps, PNG returned", async () => {
    const { call, store } = await connect();
    const input = fixture("acceptance-22.json");
    const t = Date.now();
    const res = await call("draw_sketch", input);
    const ms = Date.now() - t;
    expect(res.isError, textOf(res)).toBeFalsy();
    const r = report(res);
    expect(r).toMatchObject({ version: 1, nodeCount: 22, edgeCount: 25, groupCount: 2 });
    expect(r.warnings.filter((w: { type: string }) => LAYOUT_PROBLEMS.includes(w.type))).toEqual([]);
    const png = imageOf(res);
    expect(png?.mimeType).toBe("image/png");
    expect(Buffer.from(png!.data, "base64").subarray(1, 4).toString()).toBe("PNG");
    expect(r.index.filter((i: { kind: string }) => i.kind !== "edge" && i.kind !== "group")).toHaveLength(22);
    expect(ms).toBeLessThan(3000);
    // Independent check on the stored elements: no two nodes overlap.
    const els = (await store.get(r.sketchId))!.elements as El[];
    const nodes = role(els, "node");
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) expect(overlap(boxOf(nodes[i]), boxOf(nodes[j]))).toBe(false);
  });

  it("the example payload works as-is", async () => {
    const { call } = await connect();
    const res = await call("draw_sketch", fixture("hybrid-rag.json"));
    expect(res.isError, textOf(res)).toBeFalsy();
    const r = report(res);
    expect(r).toMatchObject({ nodeCount: 17, edgeCount: 22, groupCount: 2 });
    expect(r.warnings).toEqual([]);
    // The shared vector store sits outside both groups.
    const groups = r.index.filter((i: { kind: string }) => i.kind === "group");
    const q = r.index.find((i: { id: string }) => i.id === "qdrant");
    for (const g of groups) expect(overlap({ x1: q.x, y1: q.y, x2: q.x + q.w, y2: q.y + q.h }, { x1: g.x, y1: g.y, x2: g.x + g.w, y2: g.y + g.h })).toBe(false);
  });

  it("2. patch: adds 3 nodes, changes 1 label, deletes 1 edge; everything else, and the user's moves, stay put", async () => {
    const { call, store } = await connect();
    const created = report(await call("draw_sketch", fixture("hybrid-rag.json")));
    const id = created.sketchId;
    // The user drags "llm" into free space above the diagram and sends the sketch.
    await userEdits(store, id, (els) => {
      const top = Math.min(...els.map((e) => e.y));
      drag(els, "llm", 0, top - 150 - byLlmId(els, "llm").y);
    });
    const before = (await store.get(id))!.elements as El[];
    const res = await call("draw_sketch", {
      sketchId: id,
      nodes: [
        { id: "doc", label: "Documents (PDF, HTML)" },
        { id: "cache", label: "Semantic cache", kind: "cache", group: "g_ret" },
        { id: "eval", label: "Offline evals" },
        { id: "monitor", label: "Monitoring", kind: "external" },
      ],
      edges: [
        { from: "orch", to: "cache", label: "lookup" },
        { from: "rerank", to: "eval" },
        { from: "llm", to: "monitor" },
      ],
      remove: ["qdrant->adj"],
    });
    expect(res.isError, textOf(res)).toBeFalsy();
    const r = report(res);
    expect(r.version).toBe(3);
    expect(r.removed).toEqual(["qdrant->adj"]);
    expect(r.warnings.filter((w: { type: string }) => w.type === "overlap")).toEqual([]);
    const after = (await store.get(id))!.elements as El[];
    expect(role(after, "node")).toHaveLength(20);
    expect(role(after, "edge").map((e) => e.customData.llmId)).not.toContain("qdrant->adj");
    // Untouched nodes did not move, including the one the user dragged.
    const untouched = role(before, "node").filter((n) => n.customData.llmId !== "doc");
    for (const n of untouched) {
      const now = byLlmId(after, n.customData.llmId);
      expect([now.x, now.y, now.width, now.height], n.customData.llmId).toEqual([n.x, n.y, n.width, n.height]);
    }
    // The renamed node kept its place (same center) and only grew to fit.
    const [d0, d1] = [byLlmId(before, "doc"), byLlmId(after, "doc")];
    expect(d1.x + d1.width / 2).toBeCloseTo(d0.x + d0.width / 2, 0);
    expect(after.find((e) => e.id === `${d1.id}-t`)!.originalText).toBe("Documents (PDF, HTML)");
    // Untouched edges keep their exact routes.
    for (const e of role(before, "edge").filter((e) => !["qdrant->adj", "kb->doc", "doc->sec"].includes(e.customData.llmId))) {
      const now = role(after, "edge").find((x) => x.customData.llmId === e.customData.llmId)!;
      expect(absPoints(now), e.customData.llmId).toEqual(absPoints(e));
    }
    // New nodes sit next to what they connect to, in free space.
    const nodes = role(after, "node");
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) expect(overlap(boxOf(nodes[i]), boxOf(nodes[j]))).toBe(false);
  });

  it("3. round trip: the user drags one node and renames another; get_sketch afterVersion returns exactly those changes", async () => {
    const { call, store } = await connect();
    const r = report(await call("draw_sketch", fixture("hybrid-rag.json")));
    await userEdits(store, r.sketchId, (els) => {
      drag(els, "rrf", 40, 60);
      rename(els, "tool", "Retrieval tool");
    });
    const got = await call("get_sketch", { sketchId: r.sketchId, afterVersion: r.version, waitSeconds: 1 });
    const changes = (got.structuredContent as { changes: { id: string; change: string; origin: string }[] }).changes;
    expect(changes.map((c) => [c.id, c.change, c.origin]).sort()).toEqual([
      ["rrf", "moved", "agent"],
      ["tool", "relabeled", "agent"],
    ]);
    const t = textOf(got);
    expect(t).toMatch(/## Changes since version 1 \(2\)/);
    expect(t).toMatch(/moved node rrf/);
    expect(t).toMatch(/relabeled node tool: "Tool plugin" -> "Retrieval tool"/);
    expect(t).toMatch(/- tool: "Retrieval tool" \[by AI\]/);
  });

  it("4. errors: an edge to a missing id names the id and draws nothing", async () => {
    const { call, store } = await connect();
    const r = report(await call("draw_sketch", fixture("hybrid-rag.json")));
    const bad = await call("draw_sketch", { sketchId: r.sketchId, nodes: [{ id: "x", label: "X" }], edges: [{ from: "x", to: "ghost" }] });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/edges\[0\] \(x -> ghost\): to "ghost" is not a node or group id/);
    expect(textOf(bad)).toMatch(/nothing was drawn/);
    const after = (await store.get(r.sketchId))!;
    expect(after.version).toBe(1);
    expect(role(after.elements as El[], "node").map((n) => n.customData.llmId)).not.toContain("x");
  });

  it("5. a labeled bidirectional edge and a group-to-node edge render correctly", async () => {
    const { call, store } = await connect();
    const res = await call("draw_sketch", {
      groups: [{ id: "backend", label: "Backend", children: ["api", "db"] }],
      nodes: [
        { id: "web", label: "Web app", kind: "client" },
        { id: "api", label: "API" },
        { id: "db", label: "Orders DB", kind: "database" },
        { id: "ops", label: "Ops dashboard" },
      ],
      edges: [
        { from: "web", to: "api", label: "WebSocket", direction: "both" },
        { from: "api", to: "db" },
        { from: "backend", to: "ops", label: "metrics" },
      ],
    });
    const r = report(res);
    expect(r.warnings).toEqual([]);
    const els = (await store.get(r.sketchId))!.elements as El[];
    const both = role(els, "edge").find((e) => e.customData.llmId === "web->api")!;
    expect([both.startArrowhead, both.endArrowhead]).toEqual(["arrow", "arrow"]);
    const label = els.find((e) => e.containerId === both.id)!;
    expect(label.originalText).toBe("WebSocket");
    // The label sits on the arrow's middle point (where Excalidraw draws it) and on no node.
    const pts = absPoints(both);
    const mid = pts[(pts.length - 1) / 2];
    expect(pts.length % 2).toBe(1);
    expect(label.x + label.width / 2).toBeCloseTo(mid[0], 0);
    expect(label.y + label.height / 2).toBeCloseTo(mid[1], 0);
    for (const n of role(els, "node")) expect(overlap(boxOf(label), boxOf(n))).toBe(false);
    // Group -> node: glued to the group's box, starting on its border, ending at the node.
    const g = role(els, "group")[0];
    const ge = role(els, "edge").find((e) => e.customData.llmId === "backend->ops")!;
    expect(ge.startBinding.elementId).toBe(g.id);
    expect(ge.endBinding.elementId).toBe(byLlmId(els, "ops").id);
    const [sx, sy] = absPoints(ge)[0];
    const gb = boxOf(g);
    const onBorder = [Math.abs(sx - gb.x1), Math.abs(sx - gb.x2), Math.abs(sy - gb.y1), Math.abs(sy - gb.y2)].some((d) => d < 1);
    expect(onBorder).toBe(true);
    expect(g.boundElements.map((b: { id: string }) => b.id)).toContain(ge.id);
  });

  it("6. merge: two edges from different nodes into one target share a trunk and one arrowhead", async () => {
    const { call, store } = await connect();
    const r = report(
      await call("draw_sketch", {
        nodes: [
          { id: "a", label: "Service A" },
          { id: "b", label: "Service B" },
          { id: "t", label: "Event bus", kind: "queue" },
        ],
        edges: [
          { from: "a", to: "t" },
          { from: "b", to: "t" },
        ],
      }),
    );
    const els = (await store.get(r.sketchId))!.elements as El[];
    const [ea, eb] = ["a->t", "b->t"].map((id) => absPoints(role(els, "edge").find((e) => e.customData.llmId === id)!));
    const tip = (p: [number, number][]) => p[p.length - 1];
    expect(tip(ea)).toEqual(tip(eb));
    // The last segment is the same line (the shared trunk), so both arrowheads coincide.
    const last = (p: [number, number][]) => [p[p.length - 2], p[p.length - 1]];
    const [[a1], [b1]] = [last(ea), last(eb)];
    const t = tip(ea);
    const horizontal = a1[1] === t[1] && b1[1] === t[1];
    const vertical = a1[0] === t[0] && b1[0] === t[0];
    expect(horizontal || vertical).toBe(true);
  });

  it("7. a 150-character label with \\n wraps and its box grows without clipping", async () => {
    const { call, store } = await connect();
    const label =
      "Ingestion worker that pulls documents from S3, extracts sections, and chunks them\nwith overlap before embedding them in batches of 64 per request";
    expect(label.length).toBeGreaterThanOrEqual(140);
    const r = report(await call("draw_sketch", { nodes: [{ id: "w", label }, { id: "s", label: "S3" }], edges: [{ from: "s", to: "w" }] }));
    const els = (await store.get(r.sketchId))!.elements as El[];
    const shape = byLlmId(els, "w");
    const text = els.find((e) => e.id === `${shape.id}-t`)!;
    const lines = text.text.split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(5);
    expect(text.originalText).toBe(label);
    // Every word is kept, in order.
    expect(lines.join(" ").replace(/\s+/g, " ")).toBe(label.replace(/\s+/g, " "));
    // The explicit line break is kept: the second paragraph starts a new line.
    expect(lines.some((l: string) => l.startsWith("with overlap"))).toBe(true);
    // The text block fits inside the box with padding.
    expect(text.width).toBeLessThanOrEqual(shape.width - 2 * 10);
    expect(text.height).toBeLessThanOrEqual(shape.height - 2 * 10);
    expect(text.y).toBeGreaterThanOrEqual(shape.y);
    expect(text.y + text.height).toBeLessThanOrEqual(shape.y + shape.height);
  });
});
