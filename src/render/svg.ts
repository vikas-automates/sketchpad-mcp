/**
 * Excalidraw elements -> SVG, without Excalidraw (the server has no DOM). Draws what diagrams use:
 * rectangles, ellipses, diamonds, arrows and lines (straight, elbow or curved, with arrowheads),
 * text (with a pad behind arrow labels), freehand strokes and frames. Hand-drawn roughness is not
 * reproduced; the point is an accurate picture of positions, text and connections.
 */

type El = Record<string, any>;
type Pt = [number, number];

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const n = (v: number) => (Math.round(v * 10) / 10).toString();

export const SVG_FONT = "Sketchpad Sans";

function stroke(el: El): string {
  const color = el.strokeColor && el.strokeColor !== "transparent" ? el.strokeColor : "none";
  if (color === "none") return 'stroke="none"';
  const w = el.strokeWidth ?? 2;
  const dash = el.strokeStyle === "dashed" ? ` stroke-dasharray="8 ${8 + w}"` : el.strokeStyle === "dotted" ? ` stroke-dasharray="1.5 ${6 + w}" stroke-linecap="round"` : "";
  const opacity = el.opacity !== undefined && el.opacity < 100 ? ` stroke-opacity="${el.opacity / 100}"` : "";
  return `stroke="${esc(color)}" stroke-width="${w}"${dash}${opacity}`;
}

function fill(el: El): string {
  const bg = el.backgroundColor;
  if (!bg || bg === "transparent") return 'fill="none"';
  return `fill="${esc(bg)}"${el.opacity !== undefined && el.opacity < 100 ? ` fill-opacity="${el.opacity / 100}"` : ""}`;
}

/** Excalidraw's adaptive corner radius. */
const radius = (w: number, h: number) => Math.min(32, 0.25 * Math.min(Math.abs(w), Math.abs(h)));

function absPoints(el: El): Pt[] {
  return ((el.points ?? []) as number[][]).map(([x, y]) => [el.x + x, el.y + y]);
}

/** Smooth curve through the points (Catmull-Rom as cubic Beziers), like Excalidraw's round arrows. */
function curvePath(pts: Pt[]): string {
  let d = `M${n(pts[0][0])} ${n(pts[0][1])}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] ?? p2;
    const c1: Pt = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2: Pt = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    d += ` C${n(c1[0])} ${n(c1[1])} ${n(c2[0])} ${n(c2[1])} ${n(p2[0])} ${n(p2[1])}`;
  }
  return d;
}

function arrowhead(tip: Pt, from: Pt, el: El): string {
  const dx = tip[0] - from[0];
  const dy = tip[1] - from[1];
  const len = Math.hypot(dx, dy) || 1;
  const size = Math.min(15, len * 0.6);
  const ux = dx / len;
  const uy = dy / len;
  const a = Math.PI / 7;
  const p = (s: number): Pt => [tip[0] - size * (ux * Math.cos(a) - s * uy * Math.sin(a)), tip[1] - size * (uy * Math.cos(a) + s * ux * Math.sin(a))];
  const [l, r] = [p(1), p(-1)];
  return `<path d="M${n(l[0])} ${n(l[1])} L${n(tip[0])} ${n(tip[1])} L${n(r[0])} ${n(r[1])}" fill="none" ${stroke({ ...el, strokeStyle: "solid" })} stroke-linejoin="round" stroke-linecap="round"/>`;
}

function textSvg(el: El, labelBg?: string): string {
  const fontSize = el.fontSize ?? 20;
  const lh = (el.lineHeight ?? 1.25) * fontSize;
  const lines = String(el.text ?? "").split("\n");
  const anchor = el.textAlign === "center" ? "middle" : el.textAlign === "right" ? "end" : "start";
  const x = el.textAlign === "center" ? el.x + el.width / 2 : el.textAlign === "right" ? el.x + el.width : el.x;
  const color = el.strokeColor && el.strokeColor !== "transparent" ? el.strokeColor : "#1e1e1e";
  let out = "";
  if (labelBg) out += `<rect x="${n(el.x - 4)}" y="${n(el.y - 2)}" width="${n(el.width + 8)}" height="${n(el.height + 4)}" fill="${labelBg}"/>`;
  lines.forEach((line, i) => {
    if (!line) return;
    const baseline = el.y + i * lh + lh / 2 + fontSize * 0.35;
    out += `<text x="${n(x)}" y="${n(baseline)}" font-family="${SVG_FONT}" font-size="${fontSize}" fill="${esc(color)}" text-anchor="${anchor}">${esc(line)}</text>`;
  });
  return out;
}

export interface SvgResult {
  svg: string;
  width: number;
  height: number;
}

export function elementsToSvg(elements: readonly El[], options: { padding?: number; background?: string } = {}): SvgResult | undefined {
  const pad = options.padding ?? 24;
  const bg = options.background ?? "#ffffff";
  const live = elements.filter((el) => !el.isDeleted);
  if (!live.length) return undefined;
  const byId = new Map(live.map((el) => [el.id, el]));
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const el of live) {
    const pts = el.points?.length ? absPoints(el) : [[el.x, el.y] as Pt, [el.x + el.width, el.y + el.height] as Pt];
    for (const [px, py] of pts) {
      x1 = Math.min(x1, px);
      y1 = Math.min(y1, py);
      x2 = Math.max(x2, px);
      y2 = Math.max(y2, py);
    }
  }
  const w = x2 - x1 + 2 * pad;
  const h = y2 - y1 + 2 * pad;
  const body: string[] = [];
  for (const el of live) {
    const sw = stroke(el);
    switch (el.type) {
      case "rectangle": {
        const r = el.roundness ? radius(el.width, el.height) : 0;
        body.push(`<rect x="${n(el.x)}" y="${n(el.y)}" width="${n(el.width)}" height="${n(el.height)}" rx="${n(r)}" ${fill(el)} ${sw}/>`);
        break;
      }
      case "ellipse":
        body.push(`<ellipse cx="${n(el.x + el.width / 2)}" cy="${n(el.y + el.height / 2)}" rx="${n(el.width / 2)}" ry="${n(el.height / 2)}" ${fill(el)} ${sw}/>`);
        break;
      case "diamond": {
        const cx = el.x + el.width / 2;
        const cy = el.y + el.height / 2;
        body.push(`<polygon points="${n(cx)},${n(el.y)} ${n(el.x + el.width)},${n(cy)} ${n(cx)},${n(el.y + el.height)} ${n(el.x)},${n(cy)}" ${fill(el)} ${sw}/>`);
        break;
      }
      case "frame":
      case "magicframe":
        body.push(`<rect x="${n(el.x)}" y="${n(el.y)}" width="${n(el.width)}" height="${n(el.height)}" fill="none" stroke="#bbb" stroke-width="1"/>`);
        if (el.name) body.push(`<text x="${n(el.x)}" y="${n(el.y - 6)}" font-family="${SVG_FONT}" font-size="14" fill="#666">${esc(el.name)}</text>`);
        break;
      case "arrow":
      case "line": {
        const pts = absPoints(el);
        if (pts.length < 2) break;
        const d = el.roundness && pts.length > 2 ? curvePath(pts) : `M${pts.map(([px, py]) => `${n(px)} ${n(py)}`).join(" L")}`;
        body.push(`<path d="${d}" fill="none" ${sw} stroke-linejoin="round" stroke-linecap="round"/>`);
        if (el.endArrowhead) body.push(arrowhead(pts[pts.length - 1], pts[pts.length - 2], el));
        if (el.startArrowhead) body.push(arrowhead(pts[0], pts[1], el));
        break;
      }
      case "freedraw": {
        const pts = absPoints(el);
        if (pts.length) body.push(`<path d="M${pts.map(([px, py]) => `${n(px)} ${n(py)}`).join(" L")}" fill="none" ${sw} stroke-linejoin="round" stroke-linecap="round"/>`);
        break;
      }
      case "text": {
        const container = el.containerId ? byId.get(el.containerId) : undefined;
        body.push(textSvg(el, container && (container.type === "arrow" || container.type === "line") ? bg : undefined));
        break;
      }
      case "image":
        body.push(`<rect x="${n(el.x)}" y="${n(el.y)}" width="${n(el.width)}" height="${n(el.height)}" fill="#f1f3f5" stroke="#adb5bd"/>`);
        break;
      default:
        break;
    }
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${n(w)}" height="${n(h)}" viewBox="${n(x1 - pad)} ${n(y1 - pad)} ${n(w)} ${n(h)}">` +
    `<rect x="${n(x1 - pad)}" y="${n(y1 - pad)}" width="${n(w)}" height="${n(h)}" fill="${bg}"/>` +
    body.join("") +
    `</svg>`;
  return { svg, width: w, height: h };
}
