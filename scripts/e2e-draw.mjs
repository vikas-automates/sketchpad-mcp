#!/usr/bin/env node
/**
 * End-to-end test of AI drawing: a real MCP client calls draw_sketch with a 22-node diagram, the
 * reference MCP Apps host renders it in Chromium, and the test checks with the browser's real font
 * metrics that every label fits its box and Excalidraw kept every label as drawn, that the editor
 * zooms to fit, and the round trip: the user drags one node and renames another in the real editor,
 * presses Send, and get_sketch(afterVersion) reports exactly those two changes. Then patch / clear.
 * Usage: node scripts/e2e-draw.mjs   (screenshots: e2e-output/draw-*.png)
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import { chromium } from "playwright";

const OUT = "e2e-output";
fs.mkdirSync(OUT, { recursive: true });
const EXCALIDRAW_DIST = "node_modules/@excalidraw/excalidraw/dist/prod";
const MCP_PORT = 3903;
const diagram = JSON.parse(fs.readFileSync("test/fixtures/acceptance-22.json", "utf8"));
const LAYOUT_PROBLEMS = ["overlap", "edge_crosses_node", "label_overlap", "outside_group", "group_overlap", "off_canvas"];

let mcpUrl = process.env.SKETCHPAD_SERVER_URL;
let server;
if (!mcpUrl) {
  server = spawn("node", ["dist/index.js", "--http"], {
    env: { ...process.env, PORT: String(MCP_PORT), SKETCHPAD_HTML: path.resolve("dist-test/app.html") },
    stdio: ["ignore", "inherit", "inherit"],
  });
  mcpUrl = `http://127.0.0.1:${MCP_PORT}/mcp`;
  await new Promise((r) => setTimeout(r, 800));
}
process.on("exit", () => server?.kill());

const statics = express().use(express.static("dist-test"));
const httpServer = await new Promise((r) => {
  const s = statics.listen(0, "127.0.0.1", () => r(s));
});
const hostUrl = `http://127.0.0.1:${httpServer.address().port}/host.html?server=${encodeURIComponent(mcpUrl)}`;

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on("pageerror", (err) => console.error("[page error]", err.message));
await page.route(/esm\.sh\/@excalidraw\/excalidraw@[^/]+\/dist\/prod\/(.*)$/, (route) => {
  const rel = new URL(route.request().url()).pathname.replace(/^.*\/dist\/prod\//, "");
  const file = path.join(EXCALIDRAW_DIST, rel);
  return fs.existsSync(file) ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
});
await page.goto(hostUrl);
await page.waitForFunction(() => window.__mount);

// 1. The model draws the whole diagram in one call (no sketchId: a new sketch opens in the chat).
const drawn = await page.evaluate((d) => window.__mount("draw_sketch", d), diagram);
const report = JSON.parse(drawn.content.find((c) => c.type === "text").text);
const sketchId = report.sketchId;
console.log("draw_sketch ->", JSON.stringify({ version: report.version, nodes: report.nodeCount, edges: report.edgeCount, groups: report.groupCount, warnings: report.warnings.length }));
assert.equal(report.nodeCount, 22);
assert.equal(report.edgeCount, 25);
assert.equal(report.groupCount, 2);
assert.deepEqual(report.warnings.filter((w) => LAYOUT_PROBLEMS.includes(w.type)), []);
const serverPng = drawn.content.find((c) => c.type === "image");
assert.ok(serverPng, "draw_sketch returns a PNG");
fs.writeFileSync(`${OUT}/draw-0-server-png.png`, Buffer.from(serverPng.data, "base64"));

const frame = page.frameLocator("iframe").first();
await frame.getByRole("button", { name: "Edit sketch" }).waitFor({ timeout: 30000 });
await page.waitForTimeout(800);
await page.screenshot({ path: `${OUT}/draw-1-card.png`, fullPage: true });

// 2. get_sketch: ids the model chose, origin, positions, and an image.
const got = await page.evaluate((id) => window.__callTool("get_sketch", { sketchId: id, waitSeconds: 0 }), sketchId);
const summary = got.content.find((c) => c.type === "text").text;
fs.writeFileSync(`${OUT}/draw-2-summary.md`, summary);
assert.ok(got.content.some((c) => c.type === "image"), "get_sketch returns an image");
assert.match(summary, /version 1, last changed by you \(the AI\)/);
assert.match(summary, /## Components \(22\)/);
assert.match(summary, /## Connections \(25\)/);
assert.match(summary, /- emb_i: "Embedding \(FastAPI\)" \(sublabel "BAAI\/bge-small-en-v1\.5 Output: dense vector"\) \[by AI\]/);
assert.match(summary, /## Positions/);

// 3. Open the editor: zoom-to-fit, and real text measurement against every box.
await frame.getByRole("button", { name: "Edit sketch" }).click();
await page.waitForFunction(() => window.__host.displayModes.includes("fullscreen"));
const inner = page.frames().find((f) => f !== page.mainFrame());
await inner.waitForFunction(() => window.__sketchpadApi?.getSceneElements().length > 50, null, { timeout: 30000 });
await page.waitForTimeout(1200);
await page.screenshot({ path: `${OUT}/draw-3-editor.png` });

const check = await inner.evaluate(() => {
  const api = window.__sketchpadApi;
  const els = api.getSceneElements();
  const byId = new Map(els.map((e) => [e.id, e]));
  const ctx = document.createElement("canvas").getContext("2d");
  const problems = [];
  let checked = 0;
  const words = (s) => s.replace(/\s+/g, " ").trim();
  for (const shape of els.filter((e) => e.customData?.llm === "node")) {
    const id = shape.customData.llmId;
    const texts = [byId.get(`${shape.id}-t`), byId.get(`${shape.id}-s`)].filter(Boolean);
    let blockTop = Infinity;
    let blockBottom = -Infinity;
    for (const text of texts) {
      ctx.font = `${text.fontSize}px Helvetica, Arial, sans-serif`;
      const widest = Math.max(...text.text.split("\n").map((l) => ctx.measureText(l).width));
      const room = shape.type === "ellipse" ? shape.width * Math.SQRT1_2 - 10 : shape.width - 10;
      if (widest > room) problems.push(`${id}: text ${Math.round(widest)}px wide, room ${Math.round(room)}px`);
      if (words(text.text) !== words(text.originalText)) problems.push(`${id}: Excalidraw rewrapped the text to "${text.text}"`);
      blockTop = Math.min(blockTop, text.y);
      blockBottom = Math.max(blockBottom, text.y + text.text.split("\n").length * text.fontSize * text.lineHeight);
    }
    const inset = shape.type === "ellipse" ? (shape.height * (1 - Math.SQRT1_2)) / 2 : 0;
    if (blockTop < shape.y + inset - 1 || blockBottom > shape.y + shape.height - inset + 1) problems.push(`${id}: text does not fit vertically`);
    checked++;
  }
  // Edge labels: Excalidraw keeps the text as drawn (no re-wrap on a short arrow).
  for (const arrow of els.filter((e) => e.customData?.llm === "edge")) {
    const t = els.find((e) => e.containerId === arrow.id);
    if (t && words(t.text) !== words(t.originalText)) problems.push(`${arrow.customData.llmId}: label rewrapped to "${t.text}"`);
  }
  const s = api.getAppState();
  return { checked, problems, zoom: s.zoom.value };
});
console.log(`labels checked: ${check.checked}, zoom after opening: ${check.zoom.toFixed(2)}`);
assert.equal(check.checked, 22);
assert.deepEqual(check.problems, []);
assert.ok(check.zoom <= 1, "never zooms in past 100%");
assert.ok(check.zoom >= 0.6 - 1e-9, "never opens below a readable zoom (labels >= ~10px)");

// 4. Round trip in the real editor: drag "rrf", rename "tool", press Send.
await inner.evaluate(() => {
  const api = window.__sketchpadApi;
  const els = api.getSceneElementsIncludingDeleted().map((e) => ({ ...e }));
  const shapeOf = (id) => els.find((e) => e.customData?.llm === "node" && e.customData.llmId === id);
  const rrf = shapeOf("rrf");
  for (const e of els) if ([rrf.id, `${rrf.id}-t`, `${rrf.id}-s`].includes(e.id)) Object.assign(e, { x: e.x + 40, y: e.y + 60, version: e.version + 1 });
  const tool = shapeOf("tool");
  const t = els.find((e) => e.id === `${tool.id}-t`);
  Object.assign(t, { text: "Retrieval tool", originalText: "Retrieval tool", version: t.version + 1 });
  api.updateScene({ elements: els });
});
await page.waitForTimeout(500);
await frame.getByRole("button", { name: "Send sketch" }).click();
const diff = await page.evaluate((id) => window.__callTool("get_sketch", { sketchId: id, waitSeconds: 20, afterVersion: 1 }), sketchId);
const changes = diff.structuredContent.changes.map((c) => `${c.id} ${c.change} ${c.origin}`).sort();
console.log("user changes seen by the model:", JSON.stringify(changes));
assert.deepEqual(changes, ["rrf moved agent", "tool relabeled agent"]);
fs.writeFileSync(`${OUT}/draw-4-diff.md`, diff.content.find((c) => c.type === "text").text);

// 5. Patch: the user's move survives, the label edit survives unless the model changes it.
const patched = await page.evaluate(
  (id) =>
    window.__mount("draw_sketch", {
      sketchId: id,
      nodes: [{ id: "eval", label: "Offline evals" }, { id: "doc", label: "Documents (PDF, HTML)" }],
      edges: [{ from: "rerank", to: "eval" }],
      remove: ["qdrant->adj"],
    }),
  sketchId,
);
const p = JSON.parse(patched.content.find((c) => c.type === "text").text);
console.log("draw_sketch(patch) ->", JSON.stringify({ version: p.version, created: p.created, updated: p.updated, removed: p.removed, warnings: p.warnings.length }));
assert.equal(p.version, 3);
assert.deepEqual(p.removed, ["qdrant->adj"]);
const v3 = await page.evaluate((id) => window.__callTool("get_sketch", { sketchId: id, waitSeconds: 0, afterVersion: 2 }), sketchId);
const v3changes = v3.structuredContent.changes.map((c) => `${c.id} ${c.change}`).sort();
assert.ok(v3changes.includes("eval added") && v3changes.includes("qdrant->adj removed") && v3changes.includes("doc relabeled"), JSON.stringify(v3changes));
assert.ok(!v3changes.some((c) => c.startsWith("rrf ") || c.startsWith("tool ")), "the user's edits were kept");
await page.frameLocator("iframe").nth(1).getByRole("button", { name: "Edit sketch" }).waitFor({ timeout: 30000 });
await page.waitForTimeout(800);
await page.screenshot({ path: `${OUT}/draw-5-patch-card.png`, fullPage: true });

// 6. Errors draw nothing.
const bad = await page.evaluate((id) => window.__callTool("draw_sketch", { sketchId: id, edges: [{ from: "kb", to: "ghost" }] }), sketchId);
assert.equal(bad.isError, true);
assert.match(bad.content[0].text, /to "ghost" is not a node or group id/);

const cleared = await page.evaluate((id) => window.__callTool("clear_sketch", { sketchId: id }), sketchId);
assert.equal(cleared.structuredContent.version, 4);
assert.equal(cleared.structuredContent.removedNodes, 23);

await browser.close();
httpServer.close();
console.log("DRAW E2E PASSED. Screenshots in", OUT);
process.exit(0);
