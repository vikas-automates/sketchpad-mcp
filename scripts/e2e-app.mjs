#!/usr/bin/env node
/**
 * End-to-end test of the in-chat flow (Claude Desktop / claude.ai / ChatGPT / VS Code), using a
 * minimal MCP Apps host (scripts/e2e-host) in a real browser and the server in HTTP mode:
 *   open_sketchpad -> inline card -> fullscreen editor -> Send -> host receives message + context
 *   -> annotate_sketch -> review card.
 * Usage: pnpm e2e   (screenshots land in e2e-output/)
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
const MCP_PORT = 3901;

// SKETCHPAD_SERVER_URL tests an already running server (e.g. `wrangler dev`); otherwise start the Node one.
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
const stopAll = () => server?.kill();
process.on("exit", stopAll);
console.log("testing MCP server at", mcpUrl);

const statics = express().use(express.static("dist-test"));
const httpServer = await new Promise((r) => {
  const s = statics.listen(0, "127.0.0.1", () => r(s));
});
const hostUrl = `http://127.0.0.1:${httpServer.address().port}/host.html?server=${encodeURIComponent(mcpUrl)}`;

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
page.on("pageerror", (err) => console.error("[page error]", err.message));
page.on("console", (msg) => msg.type() === "error" && console.error("[console]", msg.text()));
await page.route(/esm\.sh\/@excalidraw\/excalidraw@[^/]+\/dist\/prod\/(.*)$/, (route) => {
  const rel = new URL(route.request().url()).pathname.replace(/^.*\/dist\/prod\//, "");
  const file = path.join(EXCALIDRAW_DIST, rel);
  return fs.existsSync(file) ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
});

await page.goto(hostUrl);
await page.waitForFunction(() => window.__mount);

// 1. The model calls open_sketchpad; the host renders the UI inline.
const opened = await page.evaluate(() =>
  window.__mount("open_sketchpad", { title: "Chat app backend", prompt: "Draw how a message gets from sender to receiver" }),
);
const openText = opened.content[0].text;
console.log("open_sketchpad ->", openText.split(".")[0]);
assert.match(openText, /open in the chat/);
const sketchId = opened.structuredContent.sketchId;

const frame = page.frameLocator("iframe").first();
await frame.getByRole("button", { name: "Open sketchpad" }).waitFor({ timeout: 30000 });
await page.screenshot({ path: `${OUT}/app-1-inline-card.png` });

// 2. Open the editor: the sketchpad asks the host for fullscreen.
await frame.getByRole("button", { name: "Open sketchpad" }).click();
await page.waitForFunction(() => window.__host.displayModes.includes("fullscreen"));
const inner = page.frames().find((f) => f !== page.mainFrame());
await inner.waitForFunction(() => window.__sketchpadApi, null, { timeout: 30000 });

for (const label of ["Client", "Service", "Queue", "Service", "Client"]) await frame.getByRole("button", { name: `+ ${label}` }).click();
// Rename the 2nd service and client, connect them through the queue.
await inner.evaluate(() => {
  const api = window.__sketchpadApi;
  const els = api.getSceneElements();
  const texts = els.filter((e) => e.type === "text");
  const rename = { 0: "Sender app", 1: "Chat API", 2: "Kafka", 3: "Delivery worker", 4: "Receiver app" };
  const updated = els.map((e) => {
    const i = texts.indexOf(e);
    return i in rename ? { ...e, text: rename[i], originalText: rename[i] } : e;
  });
  api.updateScene({ elements: updated });
});
const boxes = await inner.evaluate(() =>
  window.__sketchpadApi
    .getSceneElements()
    .filter((e) => e.customData?.kind)
    .map((e) => ({ x: e.x, y: e.y, w: e.width, h: e.height })),
);
const toScreen = (x, y) =>
  inner.evaluate(
    ([sx, sy]) => {
      const s = window.__sketchpadApi.getAppState();
      return [(sx + s.scrollX) * s.zoom.value + s.offsetLeft, (sy + s.scrollY) * s.zoom.value + s.offsetTop];
    },
    [x, y],
  );
await page.mouse.click(1200, 800);
for (const [a, b] of [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 4],
]) {
  await inner.evaluate(() => window.__sketchpadApi.setActiveTool({ type: "arrow" }));
  await inner.waitForFunction(() => window.__sketchpadApi.getAppState().activeTool.type === "arrow");
  const [x1, y1] = await toScreen(boxes[a].x + boxes[a].w - 10, boxes[a].y + boxes[a].h / 2);
  const [x2, y2] = await toScreen(boxes[b].x + 10, boxes[b].y + boxes[b].h / 2);
  await page.mouse.move(x1, y1);
  await page.mouse.down();
  await page.mouse.move((x1 + x2) / 2, (y1 + y2) / 2, { steps: 5 });
  await page.mouse.move(x2, y2, { steps: 5 });
  await page.mouse.up();
  await page.mouse.click(1200, 800);
}
await frame.getByLabel("Question for the AI").fill("Where would this lose messages?");
await page.screenshot({ path: `${OUT}/app-2-editor.png` });

// 3. Send: the host gets a short chat message and the structured sketch as model context.
await frame.getByRole("button", { name: "Send sketch" }).click();
await page.waitForFunction(() => window.__host.messages.length === 1, null, { timeout: 15000 });
await page.waitForFunction(() => window.__host.displayModes.at(-1) === "inline");
const host = await page.evaluate(() => window.__host);
const message = host.messages[0].content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join(" ");
const context = host.contexts.at(-1).content;
console.log("chat message ->", message);
console.log("model context ->", context.map((c) => (c.type === "text" ? c.text.split("\n")[0] : `[${c.type} ${c.data.length} b64 chars]`)).join(" | "));
assert.match(message, /Where would this lose messages\?/);
assert.ok(context.some((c) => c.type === "image"), "image delivered via model context");
const summary = context.find((c) => c.type === "text").text;
fs.writeFileSync(`${OUT}/app-3-context.md`, summary);
assert.match(summary, /"Sender app" \[client\] *\n/);
assert.match(summary, /"Chat API" -> n\d "Kafka"/);
assert.match(summary, /"Kafka" -> n\d "Delivery worker"/);
await frame.getByText("Sent to the chat").waitFor();
await page.screenshot({ path: `${OUT}/app-3-sent.png` });

// 4. Round trip: the model annotates; a second tool UI shows the feedback.
await page.evaluate(
  (id) =>
    window.__mount("annotate_sketch", {
      sketchId: id,
      summary: "Clear pipeline. Two places can drop messages.",
      notes: [
        { target: "Delivery worker", text: "If the receiver is offline, where does the message wait?", severity: "issue" },
        { target: "Kafka", text: "Good: decouples sending from delivery.", severity: "praise" },
      ],
      addNodes: [{ label: "Message store", kind: "database", near: "Delivery worker" }],
      addEdges: [{ from: "Delivery worker", to: "Message store", label: "persist undelivered" }],
    }),
  sketchId,
);
const reviewFrame = page.frameLocator("iframe").nth(1);
await reviewFrame.getByRole("button", { name: "Review & revise" }).waitFor({ timeout: 30000 });
await page.waitForTimeout(1000);
await page.screenshot({ path: `${OUT}/app-4-review-card.png`, fullPage: true });

await browser.close();
httpServer.close();
stopAll();
console.log("APP E2E PASSED. Screenshots in", OUT);
process.exit(0);
