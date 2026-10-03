#!/usr/bin/env node
/**
 * End-to-end test of the CLI flow (Claude Code, Codex, ...), with a real MCP client and a real browser:
 *   open_sketchpad -> draw in the browser -> Send -> get_sketch -> annotate_sketch -> review -> resend.
 *
 * Runs offline: needs `SKETCHPAD_BUNDLE_ALL=1 vite build` (dist-test/app.html) and serves
 * Excalidraw's CSS/fonts from node_modules instead of esm.sh.
 * Usage: pnpm e2e   (screenshots land in e2e-output/)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright";

const OUT = "e2e-output";
fs.mkdirSync(OUT, { recursive: true });
const EXCALIDRAW_DIST = "node_modules/@excalidraw/excalidraw/dist/prod";

const client = new Client({ name: "e2e", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: "node",
    args: ["dist/index.js"],
    env: { ...process.env, SKETCHPAD_NO_BROWSER: "1", SKETCHPAD_HTML: path.resolve("dist-test/app.html") },
    stderr: "inherit",
  }),
);

const textOf = (res) => res.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
const urlIn = (text) => text.match(/http:\/\/127\.0\.0\.1:\d+\/sketch\/\S+/)[0];

const tools = (await client.listTools()).tools.map((t) => t.name);
console.log("model-visible tools:", tools.join(", "));
assert.ok(tools.includes("open_sketchpad") && tools.includes("get_sketch") && tools.includes("annotate_sketch"));
const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
assert.deepEqual(prompts, ["sketch"]);

// 1. Open: this client has no MCP Apps support, so the sketchpad opens in a browser tab.
const opened = await client.callTool({
  name: "open_sketchpad",
  arguments: { title: "URL shortener", prompt: "Draw how a short link gets resolved" },
});
const openText = textOf(opened);
const sketchId = opened.structuredContent.sketchId;
console.log("open_sketchpad ->", openText.split("\n")[0]);
assert.match(openText, /get_sketch/);

// While nobody has drawn yet, get_sketch reports pending.
assert.match(textOf(await client.callTool({ name: "get_sketch", arguments: { sketchId, waitSeconds: 0 } })), /^pending/);

// CHROMIUM_PATH lets sandboxes with a preinstalled browser skip `playwright install`.
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
page.on("pageerror", (err) => console.error("[page error]", err.message));
await page.route(/esm\.sh\/@excalidraw\/excalidraw@[^/]+\/dist\/prod\/(.*)$/, (route) => {
  const rel = new URL(route.request().url()).pathname.replace(/^.*\/dist\/prod\//, "");
  const file = path.join(EXCALIDRAW_DIST, rel);
  return fs.existsSync(file) ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
});

await page.goto(urlIn(openText));
await page.waitForFunction(() => window.__sketchpadApi, null, { timeout: 30000 });
await page.waitForTimeout(500);

// 2. Draw: three components from the palette, then two arrows dragged between them.
for (const label of ["Client", "Service", "Database"]) await page.getByRole("button", { name: `+ ${label}` }).click();
// Click an empty spot of the canvas (focus it and clear the selection), like a person would.
await page.mouse.click(1000, 700);

/** Viewport coordinates of a scene point. */
const toScreen = (x, y) =>
  page.evaluate(
    ([sx, sy]) => {
      const api = window.__sketchpadApi;
      const s = api.getAppState();
      return [(sx + s.scrollX) * s.zoom.value + s.offsetLeft, (sy + s.scrollY) * s.zoom.value + s.offsetTop];
    },
    [x, y],
  );
const shapes = await page.evaluate(() =>
  window.__sketchpadApi
    .getSceneElements()
    .filter((e) => e.customData?.kind)
    .map((e) => ({ kind: e.customData.kind, x: e.x, y: e.y, w: e.width, h: e.height })),
);
const byKind = Object.fromEntries(shapes.map((s) => [s.kind, s]));
assert.equal(shapes.length, 3);

const drag = async (from, to) => {
  await page.evaluate(() => window.__sketchpadApi.setActiveTool({ type: "arrow" }));
  await page.waitForFunction(() => window.__sketchpadApi.getAppState().activeTool.type === "arrow");
  const [x1, y1] = await toScreen(from.x + from.w / 2, from.y + from.h / 2);
  const [x2, y2] = await toScreen(to.x + to.w / 2, to.y + to.h / 2);
  await page.mouse.move(x1, y1);
  await page.mouse.down();
  await page.mouse.move((x1 + x2) / 2, (y1 + y2) / 2, { steps: 5 });
  await page.mouse.move(x2, y2, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.press("Escape");
};
await drag(byKind.client, byKind.service);
await drag(byKind.service, byKind.database);

// Label the first arrow: double-click its middle and type.
const arrows = await page.evaluate(() =>
  window.__sketchpadApi.getSceneElements().filter((e) => e.type === "arrow").map((e) => ({ x: e.x, y: e.y, p: e.points })),
);
assert.equal(arrows.length, 2, "two arrows drawn");
const a0 = [...arrows].sort((p, q) => p.x - q.x)[0]; // the Client -> Service arrow
const last = a0.p[a0.p.length - 1];
const [mx, my] = await toScreen(a0.x + last[0] / 2, a0.y + last[1] / 2);
await page.mouse.click(1000, 700); // deselect the arrow drawn last
await page.mouse.dblclick(mx, my);
await page.keyboard.type("GET /abc123");
await page.keyboard.press("Escape");
await page.waitForTimeout(300);

await page.getByLabel("Question for the AI").fill("Will this scale to 10k reads/sec?");
await page.screenshot({ path: `${OUT}/1-drawing.png` });
await page.getByRole("button", { name: "Send sketch" }).click();
await page.getByText("Sketch sent").waitFor({ timeout: 15000 });
await page.screenshot({ path: `${OUT}/2-sent.png` });

// 3. The model receives image + structure.
const got = await client.callTool({ name: "get_sketch", arguments: { sketchId, waitSeconds: 5 } });
const image = got.content.find((c) => c.type === "image");
assert.ok(image && image.data.length > 1000, "PNG returned to the model");
fs.writeFileSync(`${OUT}/3-model-sees.png`, Buffer.from(image.data, "base64"));
const summary = textOf(got);
fs.writeFileSync(`${OUT}/3-model-sees.md`, summary);
console.log("\n----- what the model receives -----\n" + summary + "\n-----------------------------------\n");
assert.match(summary, /n1: "Client" \[client\]/);
assert.match(summary, /n2: "Service" \[service\]/);
assert.match(summary, /n3: "Database" \[database\]/);
assert.match(summary, /n1 "Client" -> n2 "Service" : "GET \/abc123"/);
assert.match(summary, /n2 "Service" -> n3 "Database"/);
assert.match(summary, /User's question: Will this scale/);

// 4. Round trip: the model draws feedback onto the sketch.
const annotated = await client.callTool({
  name: "annotate_sketch",
  arguments: {
    sketchId,
    summary: "Good core flow. At 10k reads/sec the database becomes the bottleneck.",
    notes: [
      { target: "n3", text: "Every redirect hits the DB. Add a cache in front of it.", severity: "issue" },
      { target: "e1", text: "Use 301 vs 302? Affects analytics.", severity: "question" },
      { target: "n1", text: "Clear entry point.", severity: "praise" },
    ],
    addNodes: [{ label: "Redis cache", kind: "cache", near: "Service" }],
    addEdges: [{ from: "Service", to: "Redis cache", label: "lookup first" }],
  },
});
const reviewText = textOf(annotated);
console.log("annotate_sketch ->", reviewText.split("\n")[0]);
await page.goto(urlIn(reviewText));
await page.waitForFunction(() => window.__sketchpadApi?.getSceneElements().some((e) => e.customData?.sketchpadRole), null, {
  timeout: 30000,
});
await page.waitForTimeout(800);
await page.screenshot({ path: `${OUT}/4-review.png` });

// 5. The user keeps the suggestion and resends; feedback notes are not sent back.
await page.getByRole("button", { name: "Send sketch" }).click();
await page.getByText("Sketch sent").waitFor({ timeout: 15000 });
const v2 = await client.callTool({ name: "get_sketch", arguments: { sketchId, waitSeconds: 5, afterVersion: 1 } });
const summary2 = textOf(v2);
fs.writeFileSync(`${OUT}/5-resend.md`, summary2);
assert.match(summary2, /version 2/);
assert.match(summary2, /"Redis cache" \[cache\]/);
assert.match(summary2, /"Service" -> n\d "Redis cache" : "lookup first"/);
assert.doesNotMatch(summary2, /Every redirect hits the DB/);

await browser.close();
await client.close();
console.log("E2E PASSED. Screenshots in", OUT);
