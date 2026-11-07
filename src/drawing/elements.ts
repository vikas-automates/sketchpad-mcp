/**
 * Builds Excalidraw elements as plain JSON on the server. The shapes match what the editor itself
 * creates (bound labels, bound arrows), so the user can edit, move and delete them, and the
 * converter in src/serializer reads them like hand-drawn ones.
 *
 * One neutral theme that works in light and dark mode (Excalidraw inverts the canvas in dark
 * mode): dark strokes on white, an optional blue accent, and shapes instead of colors per kind.
 */
import { LINE_HEIGHT, measureBlock, type TextBlock } from "./text.js";
import { LLM_ROLE, type Box, type DrawNodeKind, type El, type Pt } from "./types.js";

export const NODE_FONT = 16;
export const SUB_FONT = 13;
export const EDGE_FONT = 14;
export const GROUP_FONT = 18;
/** Font family 2 = Helvetica: crisp and predictable to measure. */
export const FONT_FAMILY = 2;

/** ~28 characters of 16px Helvetica per line. */
export const NODE_TEXT_MAX = 250;
const EDGE_TEXT_MAX = 180;
const PAD_X = 18;
const PAD_Y = 14;
const PAD_TOP = 12;
const SUB_GAP = 4;
const MIN_W = 140;
const MIN_H = 56;
/** Excalidraw's padding between a container and its bound text. */
export const BOUND_TEXT_PADDING = 5;
/** Share of an ellipse's width/height usable for text (inscribed rectangle). */
const ELLIPSE_INNER = Math.SQRT1_2;

export const INK = "#1e1e1e";
export const SUB_INK = "#5c636a";
export const GROUP_INK = "#868e96";
const ACCENT = { stroke: "#1971c2", fill: "#e7f5ff" };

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
  edge: (llmId: string) => `llm-e-${slug(llmId)}-${hash(llmId)}`,
  text: (ownerId: string) => `${ownerId}-t`,
  sub: (ownerId: string) => `${ownerId}-s`,
};

interface KindStyle {
  type: "rectangle" | "ellipse";
  rounded: boolean;
  fill: string;
  border: boolean;
}

export const KIND_STYLE: Record<DrawNodeKind, KindStyle> = {
  box: { type: "rectangle", rounded: true, fill: "#ffffff", border: true },
  service: { type: "rectangle", rounded: true, fill: "#ffffff", border: true },
  process: { type: "rectangle", rounded: true, fill: "#ffffff", border: true },
  client: { type: "rectangle", rounded: true, fill: "#ffffff", border: true },
  cache: { type: "rectangle", rounded: true, fill: "#ffffff", border: true },
  database: { type: "ellipse", rounded: false, fill: "#ffffff", border: true },
  queue: { type: "rectangle", rounded: false, fill: "#ffffff", border: true },
  document: { type: "rectangle", rounded: false, fill: "#ffffff", border: true },
  external: { type: "rectangle", rounded: false, fill: "#f1f3f5", border: true },
  note: { type: "rectangle", rounded: false, fill: "#fff9db", border: true },
  text: { type: "rectangle", rounded: false, fill: "transparent", border: false },
};

export interface NodeLook {
  label: string;
  sublabel?: string;
  kind: DrawNodeKind;
  style: "solid" | "dashed";
  tone: "neutral" | "accent";
}

export interface NodeSize {
  width: number;
  height: number;
  label: TextBlock;
  sub?: TextBlock;
}

/** Width available to text in a node of the given width (the inverse of nodeSize's width rule). */
export function textRoom(kind: DrawNodeKind, boxWidth: number): number {
  if (kind === "text") return Math.max(40, boxWidth - 16);
  if (KIND_STYLE[kind].type === "ellipse") return Math.max(40, boxWidth * ELLIPSE_INNER - 2 * BOUND_TEXT_PADDING - 8);
  return Math.max(40, boxWidth - 2 * PAD_X);
}

/**
 * Smallest box that holds the (wrapped, never truncated) label and sublabel with padding.
 * `wrapAt` narrows the wrapping width (to keep an existing box's width when its text changes).
 */
export function nodeSize(look: Pick<NodeLook, "label" | "sublabel" | "kind">, wrapAt = NODE_TEXT_MAX): NodeSize {
  const wrap = Math.min(NODE_TEXT_MAX, wrapAt);
  const label = measureBlock(look.label, NODE_FONT, wrap);
  const sub = look.sublabel ? measureBlock(look.sublabel, SUB_FONT, wrap) : undefined;
  const textW = Math.max(label.width, sub?.width ?? 0);
  const textH = sub ? PAD_TOP + label.height + SUB_GAP + sub.height + PAD_TOP : label.height + 2 * PAD_Y;
  if (look.kind === "text") {
    const blockH = sub ? label.height + SUB_GAP + sub.height : label.height;
    return { width: Math.ceil(textW + 16), height: Math.ceil(blockH + 12), label, sub };
  }
  let width = Math.max(MIN_W, textW + 2 * PAD_X);
  let height = Math.max(MIN_H, textH);
  if (KIND_STYLE[look.kind].type === "ellipse") {
    width = Math.max(MIN_W, (textW + 2 * BOUND_TEXT_PADDING + 8) / ELLIPSE_INNER);
    height = Math.max(MIN_H + 10, (textH - (sub ? 0 : 2 * PAD_Y) + 2 * BOUND_TEXT_PADDING + 8) / ELLIPSE_INNER);
  }
  return { width: Math.ceil(width), height: Math.ceil(height), label, sub };
}

export function edgeLabelSize(label: string): TextBlock {
  return measureBlock(label, EDGE_FONT, EDGE_TEXT_MAX);
}

export function groupTitleSize(label: string): TextBlock {
  return measureBlock(label, GROUP_FONT, 10_000);
}

function seed(id: string): number {
  return parseInt(hash(id), 36) % 2_000_000_000;
}

function base(type: string, id: string, b: Box, customData: Record<string, unknown>): El {
  return {
    id,
    type,
    x: b.x1,
    y: b.y1,
    width: b.x2 - b.x1,
    height: b.y2 - b.y1,
    angle: 0,
    strokeColor: INK,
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
    updated: 1,
    link: null,
    locked: false,
    customData: { sketchpadRole: LLM_ROLE, origin: "agent", ...customData },
  };
}

function textElement(
  id: string,
  containerId: string | null,
  block: TextBlock,
  original: string,
  fontSize: number,
  x: number,
  y: number,
  align: { textAlign: "center" | "left"; verticalAlign: "middle" | "top" },
  customData: Record<string, unknown>,
): El {
  return {
    ...base("text", id, { x1: x, y1: y, x2: x + block.width, y2: y + block.height }, customData),
    strokeWidth: 1,
    text: block.lines.join("\n"),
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

/**
 * A node: shape + label (+ sublabel). Without a sublabel the label is the shape's bound text,
 * centered. With one, label and sublabel are two texts stacked at the top and grouped with the
 * shape (Excalidraw allows one bound text per shape), so they move together.
 */
export function nodeElements(llmId: string, look: NodeLook, box: Box, extra: Record<string, unknown>): El[] {
  const id = elementIds.node(llmId);
  const style = KIND_STYLE[look.kind];
  const width = box.x2 - box.x1;
  const height = box.y2 - box.y1;
  // Text wraps at the box's inner width, so a box kept narrow by a patch still holds its text.
  const size = nodeSize(look, textRoom(look.kind, width));
  const accent = look.tone === "accent";
  const cd = {
    llm: "node",
    llmId,
    ...(look.kind !== "box" ? { kind: look.kind } : {}),
    ...(accent ? { tone: "accent" } : {}),
    ...extra,
  };
  const shape: El = {
    ...base(style.type, id, box, cd),
    strokeColor: style.border ? (accent ? ACCENT.stroke : INK) : "transparent",
    backgroundColor: accent && style.border ? ACCENT.fill : style.fill,
    strokeStyle: look.style,
    roundness: style.rounded ? { type: 3 } : null,
  };
  const textCd = { llmId, drawnAtVersion: extra.drawnAtVersion };
  if (!look.sublabel || !size.sub) {
    shape.boundElements = [{ type: "text", id: elementIds.text(id) }];
    const label = textElement(
      elementIds.text(id),
      id,
      size.label,
      look.label,
      NODE_FONT,
      box.x1 + (width - size.label.width) / 2,
      box.y1 + (height - size.label.height) / 2,
      { textAlign: "center", verticalAlign: "middle" },
      { llm: "label", ...textCd },
    );
    return [shape, label];
  }
  const group = `${id}-grp`;
  shape.groupIds = [group];
  const blockH = size.label.height + SUB_GAP + size.sub.height;
  const top = box.y1 + (height - blockH) / 2;
  const label = textElement(
    elementIds.text(id),
    null,
    size.label,
    look.label,
    NODE_FONT,
    box.x1 + (width - size.label.width) / 2,
    top,
    { textAlign: "center", verticalAlign: "top" },
    { llm: "label", ...textCd },
  );
  const sub: El = {
    ...textElement(
      elementIds.sub(id),
      null,
      size.sub,
      look.sublabel,
      SUB_FONT,
      box.x1 + (width - size.sub.width) / 2,
      top + size.label.height + SUB_GAP,
      { textAlign: "center", verticalAlign: "top" },
      { llm: "sublabel", ...textCd },
    ),
    strokeColor: SUB_INK,
  };
  label.groupIds = [group];
  sub.groupIds = [group];
  return [shape, label, sub];
}

/** A group: a labeled boundary box, title in the top-left corner. */
export function groupElements(llmId: string, label: string, style: "solid" | "dashed", box: Box, extra: Record<string, unknown>): El[] {
  const id = elementIds.group(llmId);
  const title = groupTitleSize(label);
  const shape: El = {
    ...base("rectangle", id, box, { llm: "group", llmId, groupStyle: style, ...extra }),
    strokeColor: GROUP_INK,
    strokeStyle: style,
    roundness: { type: 3 },
    boundElements: [{ type: "text", id: elementIds.text(id) }],
  };
  const text = {
    ...textElement(
      elementIds.text(id),
      id,
      title,
      label,
      GROUP_FONT,
      box.x1 + BOUND_TEXT_PADDING + 6,
      box.y1 + BOUND_TEXT_PADDING + 4,
      { textAlign: "left", verticalAlign: "top" },
      { llm: "label", llmId, drawnAtVersion: extra.drawnAtVersion },
    ),
    strokeColor: "#495057",
  };
  return [shape, text];
}

/** Where Excalidraw puts an arrow's label: the middle point, or the middle of the middle segment. */
export function arrowLabelAnchor(points: Pt[]): Pt {
  const n = points.length;
  if (n % 2 === 1) return points[(n - 1) / 2];
  const a = points[n / 2 - 1];
  const b = points[n / 2];
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

export interface EdgeLook {
  label?: string;
  direction: "forward" | "both" | "none";
  route: "straight" | "orthogonal" | "curved";
  style: "solid" | "dashed";
}

/** An arrow along absolute `points`, glued to the two shapes so it follows them when they move. */
export function edgeElements(
  llmId: string,
  look: EdgeLook,
  points: Pt[],
  ends: { fromElementId: string; toElementId: string; from: string; to: string },
  extra: Record<string, unknown>,
): El[] {
  const id = elementIds.edge(llmId);
  const [x0, y0] = points[0];
  const rel = points.map(([x, y]) => [x - x0, y - y0] as Pt);
  const xs = rel.map((p) => p[0]);
  const ys = rel.map((p) => p[1]);
  const arrow: El = {
    ...base(
      "arrow",
      id,
      { x1: x0, y1: y0, x2: x0 + Math.max(...xs) - Math.min(...xs), y2: y0 + Math.max(...ys) - Math.min(...ys) },
      { llm: "edge", llmId, from: ends.from, to: ends.to, route: look.route, ...extra },
    ),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
    strokeStyle: look.style,
    roundness: look.route === "curved" && points.length > 2 ? { type: 2 } : null,
    points: rel,
    lastCommittedPoint: null,
    startBinding: { elementId: ends.fromElementId, focus: 0, gap: 4 },
    endBinding: { elementId: ends.toElementId, focus: 0, gap: 4 },
    startArrowhead: look.direction === "both" ? "arrow" : null,
    endArrowhead: look.direction === "none" ? null : "arrow",
    elbowed: false,
  };
  if (!look.label) return [arrow];
  const block = edgeLabelSize(look.label);
  const [cx, cy] = arrowLabelAnchor(points);
  arrow.boundElements = [{ type: "text", id: elementIds.text(id) }];
  const label = textElement(
    elementIds.text(id),
    id,
    block,
    look.label,
    EDGE_FONT,
    cx - block.width / 2,
    cy - block.height / 2,
    { textAlign: "center", verticalAlign: "middle" },
    { llm: "label", llmId, drawnAtVersion: extra.drawnAtVersion },
  );
  return [arrow, label];
}
