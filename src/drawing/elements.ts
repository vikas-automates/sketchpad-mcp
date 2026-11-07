/**
 * Builds Excalidraw elements as plain JSON on the server. The shapes match what the editor
 * itself would create (bound labels, bound arrows), so the user can edit and delete them, and
 * the converter in src/serializer reads them exactly like hand-drawn ones.
 */
import { LINE_HEIGHT, measureBlock, type TextBlock } from "./text.js";
import { LLM_ROLE, type Box, type DrawNodeKind, type El } from "./types.js";

export const NODE_FONT = 16;
export const EDGE_FONT = 14;
export const GROUP_FONT = 18;
/** Font family 2 = Helvetica: crisp and predictable to measure; also tells AI drawings apart from hand-drawn ones. */
export const FONT_FAMILY = 2;

const NODE_TEXT_MAX = 180;
const EDGE_TEXT_MAX = 150;
const PAD_X = 20;
const PAD_Y = 14;
const MIN_W = 140;
const MIN_H = 56;
/** Excalidraw's padding between a container and its bound text. */
const BOUND_TEXT_PADDING = 5;

/** FNV-1a: short, stable element ids derived from the model's ids (so re-drawing updates in place). */
export function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

const slug = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 24).replace(/^-|-$/g, "");

export const elementIds = {
  node: (llmId: string) => `llm-n-${slug(llmId)}-${hash(llmId)}`,
  group: (llmId: string) => `llm-g-${slug(llmId)}-${hash(llmId)}`,
  edge: (key: string) => `llm-e-${hash(key)}`,
  text: (ownerId: string) => `${ownerId}-t`,
};

export const edgeKey = (from: string, to: string) => `${from}→${to}`;

interface KindStyle {
  type: "rectangle" | "ellipse";
  background: string;
  rounded: boolean;
}

const KIND_STYLE: Record<DrawNodeKind, KindStyle> = {
  box: { type: "rectangle", background: "#ffffff", rounded: true },
  client: { type: "rectangle", background: "#a5d8ff", rounded: true },
  service: { type: "rectangle", background: "#d0bfff", rounded: true },
  database: { type: "ellipse", background: "#c3fae8", rounded: false },
  queue: { type: "rectangle", background: "#ffd8a8", rounded: false },
  cache: { type: "rectangle", background: "#ffc9c9", rounded: true },
  external: { type: "rectangle", background: "#e9ecef", rounded: false },
  note: { type: "rectangle", background: "#fff3bf", rounded: false },
  process: { type: "rectangle", background: "#b2f2bb", rounded: true },
  document: { type: "rectangle", background: "#f8f9fa", rounded: false },
};

/** Size of a node so its (wrapped, never truncated) label fits inside with padding. */
export function nodeSize(label: string, kind: DrawNodeKind): { width: number; height: number; text: TextBlock } {
  const text = measureBlock(label, NODE_FONT, NODE_TEXT_MAX);
  let width = Math.max(MIN_W, text.width + 2 * PAD_X);
  let height = Math.max(MIN_H, text.height + 2 * PAD_Y);
  if (KIND_STYLE[kind].type === "ellipse") {
    // Text sits in the ellipse's inscribed rectangle (~71% of each side).
    width = Math.max(MIN_W, Math.ceil((text.width + 2 * PAD_X) / 0.7));
    height = Math.max(MIN_H + 10, Math.ceil((text.height + 2 * PAD_Y) / 0.7));
  }
  return { width: Math.ceil(width), height: Math.ceil(height), text };
}

export function edgeLabelSize(label: string): TextBlock {
  return measureBlock(label, EDGE_FONT, EDGE_TEXT_MAX);
}

export function groupTitleSize(label: string, maxWidth: number): TextBlock {
  return measureBlock(label, GROUP_FONT, Math.max(120, maxWidth - 2 * BOUND_TEXT_PADDING));
}

function seed(id: string): number {
  return parseInt(hash(id), 36) % 2_000_000_000;
}

function base(type: string, id: string, x: number, y: number, width: number, height: number, customData: Record<string, unknown>): El {
  return {
    id,
    type,
    x,
    y,
    width,
    height,
    angle: 0,
    strokeColor: "#1e1e1e",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 0,
    opacity: 100,
    groupIds: [],
    frameId: null,
    index: null,
    roundness: null,
    seed: seed(id),
    version: 1,
    versionNonce: seed(`${id}:nonce`),
    isDeleted: false,
    boundElements: [],
    updated: Date.now(),
    link: null,
    locked: false,
    customData: { sketchpadRole: LLM_ROLE, ...customData },
  };
}

function textElement(
  id: string,
  containerId: string,
  block: TextBlock,
  original: string,
  fontSize: number,
  x: number,
  y: number,
  align: { textAlign: "center" | "left"; verticalAlign: "middle" | "top" },
  customData: Record<string, unknown>,
): El {
  const text = block.lines.join("\n");
  return {
    ...base("text", id, x, y, block.width, block.height, customData),
    strokeWidth: 1,
    text,
    originalText: original,
    fontSize,
    fontFamily: FONT_FAMILY,
    textAlign: align.textAlign,
    verticalAlign: align.verticalAlign,
    containerId,
    lineHeight: LINE_HEIGHT,
    autoResize: true,
  };
}

export interface NodeSpec {
  id: string;
  label: string;
  kind: DrawNodeKind;
  group?: string;
}

/** A node: shape + its bound label. `auto` records the auto-layout position (to notice user moves). */
export function nodeElements(spec: NodeSpec, box: Box, opts: { auto: boolean; version: number }): El[] {
  const id = elementIds.node(spec.id);
  const style = KIND_STYLE[spec.kind];
  const { text } = nodeSize(spec.label, spec.kind);
  const width = box.x2 - box.x1;
  const height = box.y2 - box.y1;
  const shape = {
    ...base(style.type, id, box.x1, box.y1, width, height, {
      llm: "node",
      llmId: spec.id,
      ...(spec.kind !== "box" ? { kind: spec.kind } : {}),
      ...(spec.group ? { group: spec.group } : {}),
      ...(opts.auto ? { auto: { x: box.x1, y: box.y1 } } : { manual: true }),
      drawnAtVersion: opts.version,
    }),
    backgroundColor: style.background,
    roundness: style.rounded ? { type: 3 } : null,
    boundElements: [{ type: "text", id: elementIds.text(id) }],
  };
  const label = textElement(
    elementIds.text(id),
    id,
    text,
    spec.label,
    NODE_FONT,
    box.x1 + (width - text.width) / 2,
    box.y1 + (height - text.height) / 2,
    { textAlign: "center", verticalAlign: "middle" },
    { llm: "label", llmId: spec.id, drawnAtVersion: opts.version },
  );
  return [shape, label];
}

export interface GroupSpec {
  id: string;
  label: string;
  style: "dashed" | "solid";
  parent?: string;
}

/** A group: a labeled boundary box (title top-left inside the box). */
export function groupElements(spec: GroupSpec, rect: Box, version: number): El[] {
  const id = elementIds.group(spec.id);
  const width = rect.x2 - rect.x1;
  const title = groupTitleSize(spec.label, width);
  const shape = {
    ...base("rectangle", id, rect.x1, rect.y1, width, rect.y2 - rect.y1, {
      llm: "group",
      llmId: spec.id,
      groupStyle: spec.style,
      ...(spec.parent ? { parent: spec.parent } : {}),
      drawnAtVersion: version,
    }),
    strokeColor: "#868e96",
    strokeStyle: spec.style,
    roundness: { type: 3 },
    boundElements: [{ type: "text", id: elementIds.text(id) }],
  };
  const label = {
    ...textElement(
      elementIds.text(id),
      id,
      title,
      spec.label,
      GROUP_FONT,
      rect.x1 + BOUND_TEXT_PADDING,
      rect.y1 + BOUND_TEXT_PADDING,
      { textAlign: "left", verticalAlign: "top" },
      { llm: "label", llmId: spec.id, drawnAtVersion: version },
    ),
    strokeColor: "#495057",
  };
  return [shape, label];
}

/** Where Excalidraw puts an arrow's label: the middle point, or the middle of the middle segment. */
export function arrowLabelAnchor(points: [number, number][]): [number, number] {
  const n = points.length;
  if (n % 2 === 1) return points[(n - 1) / 2];
  const a = points[n / 2 - 1];
  const b = points[n / 2];
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

export interface EdgeSpec {
  from: string;
  to: string;
  label?: string;
  style: "solid" | "dashed";
  bidirectional: boolean;
}

/** An arrow along absolute `points`, bound to the two shapes so it follows them when moved. */
export function edgeElements(
  spec: EdgeSpec,
  points: [number, number][],
  fromElementId: string,
  toElementId: string,
  version: number,
): El[] {
  const id = elementIds.edge(edgeKey(spec.from, spec.to));
  const [x0, y0] = points[0];
  const rel = points.map(([x, y]) => [x - x0, y - y0] as [number, number]);
  const xs = rel.map((p) => p[0]);
  const ys = rel.map((p) => p[1]);
  const arrow: El = {
    ...base("arrow", id, x0, y0, Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys), {
      llm: "edge",
      llmId: edgeKey(spec.from, spec.to),
      from: spec.from,
      to: spec.to,
      drawnAtVersion: version,
    }),
    strokeStyle: spec.style,
    roundness: points.length > 2 ? { type: 2 } : null,
    points: rel,
    lastCommittedPoint: null,
    startBinding: { elementId: fromElementId, focus: 0, gap: 4 },
    endBinding: { elementId: toElementId, focus: 0, gap: 4 },
    startArrowhead: spec.bidirectional ? "arrow" : null,
    endArrowhead: "arrow",
    elbowed: false,
  };
  if (!spec.label) return [arrow];
  const block = edgeLabelSize(spec.label);
  const [cx, cy] = arrowLabelAnchor(points);
  arrow.boundElements = [{ type: "text", id: elementIds.text(id) }];
  const label = textElement(
    elementIds.text(id),
    id,
    block,
    spec.label,
    EDGE_FONT,
    cx - block.width / 2,
    cy - block.height / 2,
    { textAlign: "center", verticalAlign: "middle" },
    { llm: "label", llmId: edgeKey(spec.from, spec.to), drawnAtVersion: version },
  );
  return [arrow, label];
}
