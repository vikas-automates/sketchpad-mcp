#!/usr/bin/env node
/**
 * End-to-end test of AI drawing (the acceptance test): a real MCP client calls open_sketchpad with
 * the RAG diagram, the reference MCP Apps host renders it in Chromium, and the test checks with the
 * browser's real font metrics that every label fits its box, that nothing overlaps, that the editor
 * zooms to fit, and that get_sketch gets an image of the AI's version. Then append / clear.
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
const rag = JSON.parse(fs.readFileSync("test/fixtures/rag.json", "utf8"));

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

// 1. The model opens a sketchpad with the whole diagram in one call.
const opened = await page.evaluate((diagram) => window.__mount("open_sketchpad", { title: "RAG system", ...diagram }), rag);
const sketchId = opened.structuredContent.sketchId;
console.log("open_sketchpad ->", opened.content[0].text.split("\n")[0]);
assert.match(opened.content[0].text, /22 nodes, 26 edges/);
assert.doesNotMatch(opened.content[0].text, /Warnings/);

const frame = page.frameLocator("iframe").first();
await frame.getByRole("button", { name: "Edit sketch" }).waitFor({ timeout: 30000 });
await page.waitForTimeout(800);
await page.screenshot({ path: `${OUT}/draw-1-card.png`, fullPage: true });

// 2. The canvas rendered a PNG of the AI's version for get_sketch.
let got;
for (let i = 0; i < 30; i++) {
  got = await page.evaluate((id) => window.__callTool("get_sketch", { sketchId: id, waitSeconds: 0 }), sketchId);
  if (got.content.some((c) => c.type === "image")) break;
  await page.waitForTimeout(300);
}
const image = got.content.find((c) => c.type === "image");
assert.ok(image, "get_sketch returns the image the canvas rendered");
fs.writeFileSync(`${OUT}/draw-2-model-sees.png`, Buffer.from(image.data, "base64"));
const summary = got.content.find((c) => c.type === "text").text;
fs.writeFileSync(`${OUT}/draw-2-summary.md`, summary);
assert.match(summary, /version 1, last changed by you \(the AI\)/);
assert.match(summary, /## Components \(22\)/);
assert.match(summary, /## Connections \(26\)/);
assert.match(summary, /"Embedding: FastAPI \+ bge-small-en-v1\.5 \(Dense Vector\)" \[service\] .*\(id: embed\)/);
assert.match(summary, /Ingestion Pipeline/);

// 3. Open the editor: zoom-to-fit, and real text measurement against every box.
await frame.getByRole("button", { name: "Edit sketch" }).click();
await page.waitForFunction(() => window.__host.displayModes.includes("fullscreen"));
const inner = page.frames().find((f) => f !== page.mainFrame());
await inner.waitForFunction(() => window.__sketchpadApi?.getSceneElements().length > 50, null, { timeout: 30000 });
await page.waitForTimeout(1200);
await page.screenshot({ path: `${OUT}/draw-3-editor.png` });

const report = await inner.evaluate(() => {
  const api = window.__sketchpadApi;
  const els = api.getSceneElements();
  const byId = new Map(els.map((e) => [e.id, e]));
  const ctx = document.createElement("canvas").getContext("2d");
  const problems = [];
  let checked = 0;
  for (const shape of els.filter((e) => e.customData?.llm === "node")) {
    const text = byId.get(shape.boundElements.find((b) => b.type === "text").id);
    ctx.font = `${text.fontSize}px Helvetica, Arial, sans-serif`;
    const widest = Math.max(...text.text.split("\n").map((l) => ctx.measureText(l).width));
    const lines = text.text.split("\n").length;
    const roomW = shape.type === "ellipse" ? shape.width * 0.7 - 10 : shape.width - 10;
    const roomH = shape.type === "ellipse" ? shape.height * 0.7 - 10 : shape.height - 10;
    if (widest > roomW) problems.push(`${shape.customData.llmId}: text ${Math.round(widest)}px wide, room ${Math.round(roomW)}px`);
    if (lines * text.fontSize * text.lineHeight > roomH) problems.push(`${shape.customData.llmId}: ${lines} lines do not fit vertically`);
    if (text.text.replace(/\n/g, " ") !== text.originalText) problems.push(`${shape.customData.llmId}: label changed to "${text.text}"`);
    checked++;
  }
  const s = api.getAppState();
  return { checked, problems, zoom: s.zoom.value, elements: els.length };
});
console.log(`labels checked: ${report.checked}, zoom after opening: ${report.zoom.toFixed(2)}`);
assert.equal(report.checked, 22);
assert.deepEqual(report.problems, []);
assert.ok(report.zoom <= 1, "never zooms in past 100%");
assert.ok(report.zoom >= 0.6 - 1e-9, "never opens below a readable zoom (labels >= ~10px)");

// Either everything is visible (fit), or the diagram opened readable at its start (top-left in view).
const view = await inner.evaluate(() => {
  const api = window.__sketchpadApi;
  const s = api.getAppState();
  const v = { x1: -s.scrollX, y1: -s.scrollY, x2: -s.scrollX + s.width / s.zoom.value, y2: -s.scrollY + s.height / s.zoom.value };
  const parts = api.getSceneElements().filter((e) => e.customData?.llm === "node" || e.customData?.llm === "group");
  const all = parts.every((e) => e.x >= v.x1 - 1 && e.y >= v.y1 - 1 && e.x + e.width <= v.x2 + 1 && e.y + e.height <= v.y2 + 1);
  const left = Math.min(...parts.map((e) => e.x));
  const top = Math.min(...parts.map((e) => e.y));
  return { all, startVisible: left >= v.x1 - 1 && top >= v.y1 - 1 && left <= v.x2 && top <= v.y2 };
});
assert.ok(view.all || view.startVisible, "whole diagram, or its start, is in view");
console.log(view.all ? "whole diagram fits at a readable zoom" : "large diagram: opened readable at its start (Shift+1 shows all)");

await frame.getByRole("button", { name: "Close" }).click().catch(() => {});

// 4. Append updates in place; clear removes only what the model drew.
const appended = await page.evaluate(
  (id) =>
    window.__mount("draw_sketch", {
      sketchId: id,
      nodes: [
        { id: "cache", label: "Semantic cache", kind: "cache", group: "retrieval" },
        { id: "orch", label: "Orchestrator (agent loop)", kind: "service", group: "retrieval" },
      ],
      edges: [{ from: "orch", to: "cache", label: "lookup", style: "dashed" }, { from: "orch", to: "ghost" }],
    }),
  sketchId,
);
const res = appended.structuredContent;
console.log("draw_sketch(append) ->", JSON.stringify({ version: res.version, nodeCount: res.nodeCount, edgeCount: res.edgeCount, warnings: res.warnings }));
assert.equal(res.version, 2);
assert.equal(res.nodeCount, 2);
assert.equal(res.edgeCount, 1);
assert.equal(res.totalNodes, 23);
assert.match(res.warnings.join(), /unknown node "ghost"/);
await page.frameLocator("iframe").nth(1).getByRole("button", { name: "Edit sketch" }).waitFor({ timeout: 30000 });
await page.waitForTimeout(800);
await page.screenshot({ path: `${OUT}/draw-5-append-card.png`, fullPage: true });

const v2 = await page.evaluate((id) => window.__callTool("get_sketch", { sketchId: id, waitSeconds: 0, afterVersion: 1 }), sketchId);
const v2text = v2.content.find((c) => c.type === "text").text;
assert.match(v2text, /## Components \(23\)/);
assert.match(v2text, /"Orchestrator \(agent loop\)"/);
assert.doesNotMatch(v2text, /"Orchestrator" /);

const cleared = await page.evaluate((id) => window.__callTool("clear_sketch", { sketchId: id }), sketchId);
assert.equal(cleared.structuredContent.version, 3);
assert.equal(cleared.structuredContent.removedNodes, 23);
const v3 = await page.evaluate((id) => window.__callTool("get_sketch", { sketchId: id, waitSeconds: 0, afterVersion: 2 }), sketchId);
assert.match(v3.content.find((c) => c.type === "text").text, /## Components \(0\)/);

await browser.close();
httpServer.close();
console.log("DRAW E2E PASSED. Screenshots in", OUT);
process.exit(0);
