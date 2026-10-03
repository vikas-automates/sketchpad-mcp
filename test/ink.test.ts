import { describe, expect, it } from "vitest";
import { graphFromElements, toSummary, type DrawElement } from "../src/serializer/index.js";

let seq = 0;
/** A freehand stroke through absolute points, stored the way Excalidraw stores it (relative to x/y). */
function stroke(points: [number, number][]): DrawElement {
  const [x, y] = points[0];
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return {
    id: `s${++seq}`,
    type: "freedraw",
    x,
    y,
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
    points: points.map(([px, py]) => [px - x, py - y] as [number, number]),
  };
}

/** Densify a polyline the way a finger produces many points. */
function path(...corners: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 1; i < corners.length; i++) {
    const [ax, ay] = corners[i - 1];
    const [bx, by] = corners[i];
    for (let t = 0; t < 10; t++) out.push([ax + ((bx - ax) * t) / 10 + (t % 2), ay + ((by - ay) * t) / 10]);
  }
  out.push(corners[corners.length - 1]);
  return out;
}

/** A hand-drawn box that doesn't quite close. */
const box = (x: number, y: number, w = 150, h = 90) =>
  stroke(path([x, y], [x + w, y + 2], [x + w - 3, y + h], [x + 2, y + h - 2], [x + 6, y + 10]));

function ellipse(cx: number, cy: number, rx: number, ry: number) {
  const pts: [number, number][] = [];
  for (let i = 0; i <= 40; i++) pts.push([cx + rx * Math.cos((i / 40) * 2 * Math.PI), cy + ry * Math.sin((i / 40) * 2 * Math.PI)]);
  return stroke(pts);
}

describe("finger sketches", () => {
  it("recognizes hand-drawn boxes and arrows (hooked or separate heads)", () => {
    const a = box(0, 0);
    const b = box(300, 0);
    const c = ellipse(675, 45, 80, 45);
    // A -> B in one stroke: line, then the pen hooks back to draw the head.
    const ab = stroke(path([150, 45], [298, 45], [280, 30], [298, 45], [282, 60]));
    // B -> C with the head drawn as two separate short strokes.
    const bc = stroke(path([450, 45], [595, 45]));
    const head1 = stroke(path([580, 32], [595, 45]));
    const head2 = stroke(path([580, 58], [595, 45]));
    // A - C underneath, no arrowhead.
    const ac = stroke(path([75, 90], [75, 150], [675, 150], [675, 90]));

    const g = graphFromElements([a, b, c, ab, bc, head1, head2, ac]);
    expect(g.nodes).toHaveLength(3);
    expect(g.nodes.every((n) => n.handDrawn)).toBe(true);
    const pairs = g.edges.map((e) => [e.from, e.to, e.direction]);
    expect(pairs).toContainEqual(["n1", "n2", "directed"]);
    expect(pairs).toContainEqual(["n2", "n3", "directed"]);
    expect(pairs.find((p) => p[2] === "none")).toBeTruthy();
    expect(g.freehandStrokes).toBe(0);

    const summary = toSummary(g);
    expect(summary).toContain("(hand-drawn)");
    expect(summary).toContain("listed as undirected");
  });

  it("treats strokes inside a shape as its handwritten label", () => {
    const shape = box(0, 0, 200, 100);
    const scribble = stroke(path([40, 40], [60, 60], [80, 40], [100, 60], [120, 40]));
    const g = graphFromElements([shape, scribble]);
    expect(g.nodes).toHaveLength(1);
    expect(g.nodes[0].handwriting).toBe(true);
    expect(toSummary(g)).toContain("(handwritten label: read it from the image)");
  });

  it("uses typed text as the label of a hand-drawn shape", () => {
    const shape = box(0, 0, 200, 100);
    const label: DrawElement = { id: "t", type: "text", x: 60, y: 40, width: 80, height: 20, text: "Kafka" };
    const g = graphFromElements([shape, label]);
    expect(g.nodes[0].label).toBe("Kafka");
  });

  it("recognizes a hand-drawn boundary around hand-drawn components", () => {
    const outer = box(-50, -50, 700, 250);
    const g = graphFromElements([outer, box(0, 0), box(300, 0)]);
    expect(g.groups).toHaveLength(1);
    expect(g.nodes.map((n) => n.groupId)).toEqual(["g1", "g1"]);
  });

  it("leaves doodles and lines that connect nothing as freehand", () => {
    const g = graphFromElements([box(0, 0), stroke(path([0, 300], [200, 300]))]);
    expect(g.edges).toHaveLength(0);
    expect(g.freehandStrokes).toBe(1);
  });
});
