import type { NodeKind } from "../serializer/types.js";
import type { Skeleton } from "./annotate.js";

export interface PaletteItem {
  kind: NodeKind | "boundary";
  label: string;
  title: string;
}

/** One-click building blocks for system design sketches. Tagged with `kind` so the summary is exact. */
export const PALETTE: PaletteItem[] = [
  { kind: "client", label: "Client", title: "User, browser, mobile app" },
  { kind: "service", label: "Service", title: "API, server, worker" },
  { kind: "database", label: "Database", title: "SQL / NoSQL store" },
  { kind: "queue", label: "Queue", title: "Kafka, SQS, pub/sub" },
  { kind: "cache", label: "Cache", title: "Redis, CDN, memcache" },
  { kind: "external", label: "External", title: "Third-party system" },
  { kind: "boundary", label: "Boundary", title: "Group: VPC, region, team, layer" },
];

const STYLE: Record<PaletteItem["kind"], Record<string, unknown>> = {
  client: { type: "rectangle", backgroundColor: "#a5d8ff", roundness: { type: 3 } },
  service: { type: "rectangle", backgroundColor: "#d0bfff", roundness: { type: 3 } },
  database: { type: "ellipse", backgroundColor: "#c3fae8" },
  queue: { type: "rectangle", backgroundColor: "#ffd8a8" },
  cache: { type: "rectangle", backgroundColor: "#ffc9c9", roundness: { type: 3 } },
  external: { type: "rectangle", backgroundColor: "#e9ecef", strokeStyle: "dashed" },
  note: { type: "rectangle", backgroundColor: "#fff3bf" },
  process: { type: "rectangle", backgroundColor: "#b2f2bb", roundness: { type: 3 } },
  document: { type: "rectangle", backgroundColor: "#f8f9fa" },
  box: { type: "rectangle", backgroundColor: "#ffffff", roundness: { type: 3 } },
  text: { type: "rectangle", backgroundColor: "transparent", strokeColor: "transparent" },
  boundary: { type: "rectangle", backgroundColor: "transparent", strokeStyle: "dashed", strokeColor: "#868e96" },
};

/** Skeleton for a palette item centered at (cx, cy). */
export function paletteSkeleton(item: PaletteItem, cx: number, cy: number): Skeleton {
  const boundary = item.kind === "boundary";
  const width = boundary ? 460 : 170;
  const height = boundary ? 300 : 80;
  return {
    ...STYLE[item.kind],
    type: STYLE[item.kind].type as string,
    x: cx - width / 2,
    y: cy - height / 2,
    width,
    height,
    fillStyle: "solid",
    label: boundary ? { text: item.label, verticalAlign: "top", fontSize: 16 } : { text: item.label },
    ...(boundary ? {} : { customData: { kind: item.kind } }),
  };
}
