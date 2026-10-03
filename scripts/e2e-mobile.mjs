#!/usr/bin/env node
/**
 * Phone test: iPhone-sized touch screen, host safe-area insets (header + chat composer overlay),
 * and the sketch drawn with simulated finger strokes. Checks that hand-drawn boxes and arrows
 * reach the model as structure. Usage: pnpm e2e   (screenshots in e2e-output/mobile-*)
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import { chromium, devices } from "playwright";

const OUT = "e2e-output";
fs.mkdirSync(OUT, { recursive: true });
const EXCALIDRAW_DIST = "node_modules/@excalidraw/excalidraw/dist/prod";
const MCP_PORT = 3902;
const INSETS = { top: 56, right: 0, bottom: 84, left: 0 };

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
const insetsParam = [INSETS.top, INSETS.right, INSETS.bottom, INSETS.left].join(",");
const hostUrl = `http://127.0.0.1:${httpServer.address().port}/host.html?insets=${insetsParam}&server=${encodeURIComponent(mcpUrl)}`;

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const context = await browser.newContext({ ...devices["iPhone 13"] });
const page = await context.newPage();
page.on("pageerror", (err) => console.error("[page error]", err.message));
await page.route(/esm\.sh\/@excalidraw\/excalidraw@[^/]+\/dist\/prod\/(.*)$/, (route) => {
  const rel = new URL(route.request().url()).pathname.replace(/^.*\/dist\/prod\//, "");
  const file = path.join(EXCALIDRAW_DIST, rel);
  return fs.existsSync(file) ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
});

await page.goto(hostUrl);
await page.waitForFunction(() => window.__host && window.__mount);
const opened = await page.evaluate(() => window.__mount("open_sketchpad", { title: "Login flow" }));
const sketchId = opened.structuredContent.sketchId;

const frame = page.frameLocator("iframe").first();
await frame.getByRole("button", { name: "Open sketchpad" }).waitFor({ timeout: 30000 });
await page.screenshot({ path: `${OUT}/mobile-1-card.png` });
await frame.getByRole("button", { name: "Open sketchpad" }).tap();
await page.waitForFunction(() => window.__host.displayModes.includes("fullscreen"));
const inner = page.frames().find((f) => f !== page.mainFrame());
await inner.waitForFunction(() => window.__sketchpadApi?.getAppState().activeTool.type === "freedraw", null, { timeout: 30000 });
console.log("touch screen: editor opened fullscreen with the pen selected");

// The toolbar and Send button must sit below the header inset, the canvas above the composer.
const sendBox = await frame.getByRole("button", { name: "Send sketch" }).boundingBox();
assert.ok(sendBox.y >= INSETS.top, `Send button (y=${sendBox.y}) is under the host header`);
const editorBox = await frame.locator(".editor").boundingBox();
const viewport = page.viewportSize();
assert.ok(editorBox.y + editorBox.height <= viewport.height - INSETS.bottom + 1, "editor extends under the chat composer");

// Finger strokes via the touch protocol.
const cdp = await context.newCDPSession(page);
async function fingerStroke(points) {
  const at = ([x, y]) => [{ x, y, radiusX: 4, radiusY: 4, force: 0.5, id: 1 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(points[0]) });
  for (const p of points.slice(1)) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(p) });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.waitForTimeout(150);
}
function densify(...corners) {
  const out = [];
  for (let i = 1; i < corners.length; i++) {
    const [ax, ay] = corners[i - 1];
    const [bx, by] = corners[i];
    for (let t = 0; t < 12; t++) out.push([ax + ((bx - ax) * t) / 12, ay + ((by - ay) * t) / 12]);
  }
  out.push(corners.at(-1));
  return out;
}
// Start below Excalidraw's own tool bar, which floats over the top of the canvas.
const canvasBox = await frame.locator(".canvas").boundingBox();
const top = canvasBox.y + 110;
// Two boxes drawn by finger, then an arrow between them with a hooked head.
await fingerStroke(densify([40, top], [170, top + 2], [168, top + 80], [42, top + 78], [44, top + 6]));
await fingerStroke(densify([220, top + 170], [350, top + 172], [348, top + 250], [222, top + 248], [224, top + 176]));
await fingerStroke(densify([105, top + 82], [285, top + 166], [262, top + 158], [285, top + 166], [276, top + 144]));

const strokeCount = await inner.evaluate(() => window.__sketchpadApi.getSceneElements().filter((e) => e.type === "freedraw").length);
assert.equal(strokeCount, 3, "three finger strokes on the canvas");
await page.screenshot({ path: `${OUT}/mobile-2-drawing.png` });

await frame.getByRole("button", { name: "Send sketch" }).tap();
await page.waitForFunction(() => window.__host.messages.length === 1, null, { timeout: 15000 });
const summary = (await page.evaluate(() => window.__host.contexts.at(-1).content.find((c) => c.type === "text").text));
fs.writeFileSync(`${OUT}/mobile-3-context.md`, summary);
console.log("\n" + summary.split("## Mermaid")[0]);
assert.match(summary, /## Components \(2\)/);
assert.match(summary, /\(hand-drawn\)/);
assert.match(summary, /n1 .* -> n2 .*\(hand-drawn\)/);
await frame.getByText("Sent to the chat").waitFor();
await page.screenshot({ path: `${OUT}/mobile-4-sent.png` });

await browser.close();
httpServer.close();
console.log(`MOBILE E2E PASSED (sketch ${sketchId}). Screenshots in ${OUT}`);
process.exit(0);
