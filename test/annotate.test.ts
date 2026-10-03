import { describe, expect, it } from "vitest";
import { graphFromElements, type DrawElement } from "../src/serializer/index.js";
import { buildAnnotationSkeletons, wrap } from "../src/ui/annotate.js";

const shape = (id: string, x: number, y: number, label: string): DrawElement[] => [
  { id, type: "rectangle", x, y, width: 160, height: 80 },
  { id: `${id}-t`, type: "text", x: x + 20, y: y + 30, width: 80, height: 20, text: label, containerId: id },
];

const sketch: DrawElement[] = [
  ...shape("api", 0, 0, "API"),
  ...shape("db", 400, 0, "DB"),
  {
    id: "e",
    type: "arrow",
    x: 160,
    y: 40,
    width: 240,
    height: 0,
    points: [
      [0, 0],
      [240, 0],
    ],
    startBinding: { elementId: "api" },
    endBinding: { elementId: "db" },
    endArrowhead: "arrow",
  },
];

type Box = { x: number; y: number; width: number; height: number };
const intersects = (a: Box, b: Box) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

describe("buildAnnotationSkeletons", () => {
  it("places suggestions without overlapping the sketch, and resolves ids and labels", () => {
    const out = buildAnnotationSkeletons(sketch, {
      summary: "Solid start; the DB is a single point of failure.",
      notes: [
        { target: "n2", text: "Single point of failure: add a replica.", severity: "issue" },
        { target: "e1", text: "Sync call — what happens when the DB is slow?", severity: "question" },
        { text: "General note", severity: "praise" },
      ],
      addNodes: [{ label: "Cache", kind: "cache", near: "API" }],
      addEdges: [
        { from: "API", to: "Cache", label: "read-through" },
        { from: "nope", to: "API" },
      ],
    });

    const suggestions = out.filter((s) => (s.customData as any)?.sketchpadRole === "ai-suggestion");
    const notes = out.filter((s) => (s.customData as any)?.sketchpadRole === "ai-note");
    // One node + one resolvable edge; the unresolvable edge is dropped.
    expect(suggestions.map((s) => s.type)).toEqual(["rectangle", "arrow"]);
    expect((suggestions[0].customData as any).kind).toBe("cache");
    // 3 note boxes, 2 leader lines (general note has no target), 1 summary text.
    expect(notes.filter((n) => n.type === "rectangle")).toHaveLength(3);
    expect(notes.filter((n) => n.type === "arrow")).toHaveLength(2);
    expect(notes.filter((n) => n.type === "text")).toHaveLength(1);

    const userBoxes = sketch.filter((e) => e.type === "rectangle") as Box[];
    for (const s of out.filter((o) => o.type === "rectangle") as unknown as Box[]) {
      for (const u of userBoxes) expect(intersects(s, u)).toBe(false);
    }
  });

  it("keeps the user's graph unchanged when AI notes are present", () => {
    const out = buildAnnotationSkeletons(sketch, {
      notes: [{ target: "API", text: "ok" }],
      addNodes: [],
      addEdges: [],
    });
    // Simulate the converted elements: note rectangle + leader arrow, flagged as ai-note.
    const converted: DrawElement[] = out.map((s, i) => ({
      id: `ai${i}`,
      type: s.type,
      x: s.x,
      y: s.y,
      width: (s.width as number) ?? 0,
      height: (s.height as number) ?? 0,
      points: s.points as any,
      customData: s.customData as any,
    }));
    const before = graphFromElements(sketch);
    const after = graphFromElements([...sketch, ...converted]);
    expect(after).toEqual(before);
  });

  it("wraps long text", () => {
    expect(wrap("one two three four five", 9)).toBe("one two\nthree\nfour five");
  });
});
