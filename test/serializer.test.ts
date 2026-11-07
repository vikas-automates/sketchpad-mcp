import { describe, expect, it } from "vitest";
import { graphFromElements, toMermaid, toSummary, withoutAiNotes, type DrawElement } from "../src/serializer/index.js";

let seq = 0;
const rect = (x: number, y: number, w = 160, h = 80, extra: Partial<DrawElement> = {}): DrawElement => ({
  id: extra.id ?? `r${++seq}`,
  type: "rectangle",
  x,
  y,
  width: w,
  height: h,
  ...extra,
});
const text = (x: number, y: number, t: string, extra: Partial<DrawElement> = {}): DrawElement => ({
  id: `t${++seq}`,
  type: "text",
  x,
  y,
  width: t.length * 8,
  height: 20,
  text: t,
  originalText: t,
  ...extra,
});
const arrow = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  extra: Partial<DrawElement> = {},
): DrawElement => ({
  id: `a${++seq}`,
  type: "arrow",
  x: x1,
  y: y1,
  width: x2 - x1,
  height: y2 - y1,
  points: [
    [0, 0],
    [x2 - x1, y2 - y1],
  ],
  endArrowhead: "arrow",
  startArrowhead: null,
  ...extra,
});

describe("graphFromElements", () => {
  it("reads bound labels, bindings and palette kinds", () => {
    const client = rect(0, 0, 160, 80, { id: "client", customData: { kind: "client" } });
    const api = rect(300, 0, 160, 80, { id: "api", customData: { kind: "service" } });
    const db = rect(600, 0, 160, 80, { id: "db", type: "ellipse", customData: { kind: "database" } });
    const els = [
      client,
      text(20, 30, "Browser", { containerId: "client" }),
      api,
      text(320, 30, "API", { containerId: "api" }),
      db,
      text(620, 30, "Postgres", { containerId: "db" }),
      arrow(160, 40, 300, 40, { id: "a-http", startBinding: { elementId: "client" }, endBinding: { elementId: "api" } }),
      text(200, 45, "HTTPS", { containerId: "a-http" }),
      arrow(460, 40, 600, 40, { startBinding: { elementId: "api" }, endBinding: { elementId: "db" } }),
    ];

    const g = graphFromElements(els);
    expect(g.nodes.map((n) => [n.id, n.label, n.kind])).toEqual([
      ["n1", "Browser", "client"],
      ["n2", "API", "service"],
      ["n3", "Postgres", "database"],
    ]);
    expect(g.edges.map((e) => [e.from, e.to, e.label, e.direction])).toEqual([
      ["n1", "n2", "HTTPS", "directed"],
      ["n2", "n3", undefined, "directed"],
    ]);

    const mermaid = toMermaid(g);
    expect(mermaid).toContain('n1(["Browser"])');
    expect(mermaid).toContain('n3[("Postgres")]');
    expect(mermaid).toContain('n1 -->|"HTTPS"| n2');
  });

  it("handles how people actually draw: free text on shapes, arrows that end near shapes", () => {
    const els = [
      rect(0, 0, 160, 80, { id: "a" }),
      text(30, 30, "Worker"),
      rect(400, 0, 160, 80, { id: "b" }),
      text(430, 30, "Kafka"),
      // Unbound arrow stopping 15px short of the right box.
      arrow(165, 40, 385, 40),
      // Free text just above the arrow -> edge label.
      text(240, 20, "events"),
    ];
    const g = graphFromElements(els);
    expect(g.nodes.map((n) => n.label)).toEqual(["Worker", "Kafka"]);
    expect(g.edges).toHaveLength(1);
    expect(g.edges[0]).toMatchObject({ from: "n1", to: "n2", label: "events" });
    expect(g.notes).toEqual([]);
  });

  it("treats a box drawn around other boxes as a named boundary", () => {
    const els = [
      rect(0, 0, 800, 400, { id: "vpc" }),
      text(20, 10, "VPC"),
      rect(50, 100, 160, 80, { id: "s1" }),
      text(70, 130, "Auth"),
      rect(500, 100, 160, 80, { id: "s2" }),
      text(520, 130, "Users"),
      arrow(210, 140, 500, 140),
      // Label next to an arrow inside the boundary belongs to the arrow, not the boundary.
      text(320, 120, "gRPC"),
      rect(1000, 100, 160, 80, { id: "ext" }),
      text(1020, 130, "Stripe"),
    ];
    const g = graphFromElements(els);
    expect(g.groups).toEqual([{ id: "g1", label: "VPC", source: "container", elementId: "vpc", origin: "user" }]);
    expect(g.nodes.map((n) => [n.label, n.groupId])).toEqual([
      ["Auth", "g1"],
      ["Users", "g1"],
      ["Stripe", undefined],
    ]);
    expect(g.edges[0]).toMatchObject({ from: "n1", to: "n2", label: "gRPC" });

    expect(toMermaid(g)).toContain('subgraph g1["VPC"]');
    expect(toSummary(g)).toContain("Not connected to anything: n3.");
  });

  it("supports frames and nested boundaries", () => {
    const els: DrawElement[] = [
      { id: "f", type: "frame", x: 0, y: 0, width: 1000, height: 600, name: "Region us-east-1" },
      rect(20, 60, 600, 400, { id: "subnet", frameId: "f" }),
      text(40, 70, "Private subnet", { frameId: "f" }),
      rect(100, 200, 160, 80, { id: "svc", frameId: "f" }),
      text(120, 230, "Orders", { frameId: "f" }),
      rect(700, 200, 160, 80, { id: "lb", frameId: "f" }),
      text(720, 230, "LB", { frameId: "f" }),
    ];
    const g = graphFromElements(els);
    expect(g.groups.map((x) => [x.id, x.label, x.source, x.parentId])).toEqual([
      ["g1", "Region us-east-1", "frame", undefined],
      ["g2", "Private subnet", "container", "g1"],
    ]);
    expect(g.nodes.map((n) => [n.label, n.groupId])).toEqual([
      ["Orders", "g2"],
      ["LB", "g1"],
    ]);
    const mermaid = toMermaid(g);
    expect(mermaid.indexOf('subgraph g2["Private subnet"]')).toBeGreaterThan(mermaid.indexOf("subgraph g1"));
  });

  it("reads arrow direction from arrowheads and ignores decorative lines", () => {
    const els: DrawElement[] = [
      rect(0, 0, 100, 60, { id: "a" }),
      text(20, 20, "A"),
      rect(300, 0, 100, 60, { id: "b" }),
      text(320, 20, "B"),
      // Drawn from A to B but the head is at the start -> B points at A.
      arrow(100, 30, 300, 30, { startArrowhead: "arrow", endArrowhead: null }),
      arrow(100, 50, 300, 50, { startArrowhead: "arrow", endArrowhead: "arrow", strokeStyle: "dashed" }),
      { id: "l1", type: "line", x: 100, y: 10, width: 200, height: 0, points: [[0, 0], [200, 0]] },
      // Underline far from everything.
      { id: "l2", type: "line", x: 0, y: 500, width: 200, height: 0, points: [[0, 0], [200, 0]] },
    ];
    const g = graphFromElements(els);
    expect(g.edges.map((e) => [e.from, e.to, e.direction, e.dashed])).toEqual([
      ["n1", "n2", "none", false],
      ["n2", "n1", "directed", false],
      ["n1", "n2", "both", true],
    ]);
    expect(toMermaid(g)).toContain("n1 <-.-> n2");
  });

  it("ignores deleted elements and AI feedback, and reports loose ends", () => {
    const els: DrawElement[] = [
      rect(0, 0, 100, 60, { id: "a" }),
      text(20, 20, "Cache"),
      rect(300, 0, 100, 60, { id: "gone", isDeleted: true }),
      rect(0, 300, 200, 60, { id: "ai", customData: { sketchpadRole: "ai-note" } }),
      text(10, 310, "SPOF here", { containerId: "ai", customData: { sketchpadRole: "ai-note" } }),
      arrow(100, 30, 250, 30),
      text(600, 600, "TODO: add auth"),
      { id: "p1", type: "freedraw", x: 0, y: 700, width: 50, height: 50 },
    ];
    const g = graphFromElements(els);
    expect(g.nodes.map((n) => n.label)).toEqual(["Cache"]);
    expect(g.edges[0]).toMatchObject({ from: "n1" });
    expect(g.edges[0].to).toBeUndefined();
    expect(g.notes).toEqual(["TODO: add auth"]);
    expect(g.freehandStrokes).toBe(1);

    const summary = toSummary(g, { title: "Cache test", userNote: "Is this enough?" });
    expect(summary).toContain("# Sketch: Cache test");
    expect(summary).toContain("User's question: Is this enough?");
    expect(summary).toContain("(nothing — arrow end not attached)");
    expect(summary).toContain("1 freehand stroke(s)");
    expect(summary).not.toContain("SPOF");
  });

  it("drops text bound to AI notes even when the note itself was already filtered out", () => {
    const els: DrawElement[] = [
      rect(0, 0, 100, 60, { id: "keep" }),
      text(10, 20, "Kept", { containerId: "keep" }),
      rect(300, 0, 100, 60, { id: "note", customData: { sketchpadRole: "ai-note" } }),
      text(310, 20, "Issue: SPOF", { containerId: "note" }),
    ];
    const g = graphFromElements(withoutAiNotes(els));
    expect(g.notes).toEqual([]);
    expect(g.nodes.map((n) => n.label)).toEqual(["Kept"]);
  });

  it("escapes quotes for Mermaid", () => {
    const g = graphFromElements([rect(0, 0, 100, 60, { id: "a" }), text(10, 20, 'say "hi"', { containerId: "a" })]);
    expect(toMermaid(g)).toContain('n1["say #quot;hi#quot;"]');
  });
});
