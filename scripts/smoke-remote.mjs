#!/usr/bin/env node
/**
 * Post-deploy check against a live Worker, where Cloudflare's CPU limits really apply (wrangler dev
 * does not enforce them): draw the 22-node acceptance diagram with a PNG three times, patch it, read
 * the diff, check an invalid call draws nothing, clear it. With --stress, also try 60 and 150 nodes
 * and report (not fail on) the result.
 * Usage: node scripts/smoke-remote.mjs https://<worker>/mcp [--stress]
 */
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const url = new URL(process.argv[2]);
const stress = process.argv.includes("--stress");
const diagram = JSON.parse(fs.readFileSync("test/fixtures/acceptance-22.json", "utf8"));
const summary = [];
const log = (line) => {
  console.log(line);
  summary.push(line);
};

const client = new Client({ name: "sketchpad-smoke", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(url));
const tools = (await client.listTools()).tools.map((t) => t.name);
for (const name of ["open_sketchpad", "get_sketch", "annotate_sketch", "draw_sketch", "clear_sketch"]) {
  if (!tools.includes(name)) throw new Error(`tool ${name} missing; got ${tools.join(", ")}`);
}
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  if (r.isError) throw new Error(r.content[0].text);
  return r;
};

let failures = 0;
for (let i = 1; i <= 3; i++) {
  const t = Date.now();
  try {
    const drawn = await call("draw_sketch", diagram);
    const r = drawn.structuredContent;
    const problems = r.warnings.filter((w) => w.type !== "resized");
    if (r.nodeCount !== 22 || r.edgeCount !== 25 || problems.length) throw new Error(`unexpected result ${JSON.stringify({ ...r, index: undefined })}`);
    if (!drawn.content.some((c) => c.type === "image")) throw new Error("no PNG returned");
    const id = r.sketchId;
    const drawMs = Date.now() - t;
    const patched = await call("draw_sketch", { sketchId: id, nodes: [{ id: "eval", label: "Offline evals" }], edges: [{ from: "rerank", to: "eval" }], remove: ["qdrant->adj"] });
    if (patched.structuredContent.version !== 2) throw new Error("patch did not make version 2");
    const diff = await call("get_sketch", { sketchId: id, afterVersion: 1, waitSeconds: 0 });
    const changes = diff.structuredContent.changes.map((c) => `${c.id} ${c.change}`).sort();
    if (JSON.stringify(changes) !== JSON.stringify(["eval added", "qdrant->adj removed", "rerank->eval added"])) throw new Error(`unexpected diff ${JSON.stringify(changes)}`);
    const bad = await client.callTool({ name: "draw_sketch", arguments: { sketchId: id, edges: [{ from: "kb", to: "ghost" }] } });
    if (!bad.isError || !/ghost/.test(bad.content[0].text)) throw new Error("an invalid call was not rejected");
    await call("clear_sketch", { sketchId: id });
    log(`run ${i}: ok in ${Date.now() - t} ms (draw 22 nodes + PNG: ${drawMs} ms; then patch, diff, rejected call, clear)`);
  } catch (err) {
    failures++;
    log(`run ${i}: FAILED after ${Date.now() - t} ms: ${err.message.slice(0, 300)}`);
  }
}

if (stress) {
  for (const n of [60, 150]) {
    const nodes = Array.from({ length: n }, (_, i) => ({ id: `n${i}`, label: `Service ${i}`, ...(i % 10 === 0 ? {} : { group: `g${i % 5}` }) }));
    const groups = Array.from({ length: 5 }, (_, i) => ({ id: `g${i}`, label: `Team ${i}` }));
    const edges = Array.from({ length: n - 1 }, (_, i) => ({ from: `n${Math.floor(i / 2)}`, to: `n${i + 1}` }));
    const t = Date.now();
    try {
      const r = (await call("draw_sketch", { nodes, groups, edges })).structuredContent;
      log(`stress ${n} nodes: ok in ${Date.now() - t} ms (${r.warnings.length} warnings)`);
    } catch (err) {
      log(`stress ${n} nodes: FAILED after ${Date.now() - t} ms: ${err.message.slice(0, 200)}`);
      console.log(`::warning::${n}-node draw failed on this Worker (likely the Workers Free plan's CPU limit).`);
    }
  }
}

await client.close();
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n#### ${url.host}\n${summary.map((l) => `- ${l}`).join("\n")}\n`);
if (failures) {
  console.log(`::error::draw_sketch failed ${failures}/3 times on ${url.host} (possibly the Workers Free plan's CPU limit).`);
  process.exit(1);
}
console.log("LIVE SMOKE PASSED");
