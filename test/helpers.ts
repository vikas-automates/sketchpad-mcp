import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createPngRenderer } from "../src/render/png.js";
import { createServer } from "../src/server.js";
import { MemoryRepo, SketchStore } from "../src/store.js";
import type { Box, El } from "../src/drawing/types.js";

export const renderPng = createPngRenderer(async () => fs.readFileSync("node_modules/@resvg/resvg-wasm/index_bg.wasm"));

/** A real MCP client talking to the server in memory. */
export async function connect() {
  const store = new SketchStore(new MemoryRepo());
  const server = createServer({ store, loadHtml: async () => "<html></html>", forceMode: "app", renderPng });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as CallToolResult;
  return { store, client, call };
}

export const textOf = (r: CallToolResult) => r.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n");
export const report = (r: CallToolResult) => JSON.parse((r.content.find((c) => c.type === "text") as { text: string }).text);
export const imageOf = (r: CallToolResult) => r.content.find((c) => c.type === "image") as { data: string; mimeType: string } | undefined;

export const fixture = (name: string) => JSON.parse(fs.readFileSync(`test/fixtures/${name}`, "utf8"));

export const boxOf = (el: El): Box => {
  if (el.points?.length) {
    const xs = el.points.map((p: number[]) => el.x + p[0]);
    const ys = el.points.map((p: number[]) => el.y + p[1]);
    return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
  }
  return { x1: el.x, y1: el.y, x2: el.x + el.width, y2: el.y + el.height };
};
export const overlap = (a: Box, b: Box) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
export const absPoints = (el: El): [number, number][] => el.points.map((p: number[]) => [el.x + p[0], el.y + p[1]]);
export const role = (els: El[], llm: string) => els.filter((e) => e.customData?.llm === llm && e.id.startsWith("llm-"));
export const byLlmId = (els: El[], id: string, llm = "node") => els.find((e) => e.customData?.llmId === id && e.customData?.llm === llm)!;
