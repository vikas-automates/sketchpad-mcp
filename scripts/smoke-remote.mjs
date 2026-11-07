#!/usr/bin/env node
/**
 * Post-deploy check against the live Worker: open a sketchpad with the RAG acceptance diagram, then
 * redraw it with draw_sketch, a few times. This is where the Cloudflare CPU limit really applies
 * (wrangler dev does not enforce it). Usage: node scripts/smoke-remote.mjs https://<worker>/mcp
 */
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const url = new URL(process.argv[2]);
const rag = JSON.parse(fs.readFileSync("test/fixtures/rag.json", "utf8"));
const client = new Client({ name: "sketchpad-smoke", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(url));
const tools = (await client.listTools()).tools.map((t) => t.name);
for (const name of ["open_sketchpad", "get_sketch", "annotate_sketch", "draw_sketch", "clear_sketch"]) {
  if (!tools.includes(name)) throw new Error(`tool ${name} missing; got ${tools.join(", ")}`);
}
let failures = 0;
for (let i = 1; i <= 3; i++) {
  const t = Date.now();
  try {
    const opened = await client.callTool({ name: "open_sketchpad", arguments: { title: "Smoke test", ...rag } });
    if (opened.isError) throw new Error(opened.content[0].text);
    const id = opened.structuredContent.sketchId;
    const drawn = await client.callTool({ name: "draw_sketch", arguments: { sketchId: id, mode: "replace", ...rag } });
    if (drawn.isError) throw new Error(drawn.content[0].text);
    const r = drawn.structuredContent;
    if (r.nodeCount !== 22 || r.edgeCount !== 26 || r.warnings.length) throw new Error(`unexpected result ${JSON.stringify(r)}`);
    const cleared = await client.callTool({ name: "clear_sketch", arguments: { sketchId: id } });
    if (cleared.isError) throw new Error(cleared.content[0].text);
    console.log(`run ${i}: ok in ${Date.now() - t} ms (22 nodes, 26 edges)`);
  } catch (err) {
    failures++;
    console.log(`run ${i}: FAILED after ${Date.now() - t} ms: ${err.message}`);
  }
}
await client.close();
if (failures) {
  console.log(`::error::draw_sketch failed ${failures}/3 times on the live Worker (possibly the free plan's CPU limit).`);
  process.exit(1);
}
console.log("LIVE SMOKE PASSED");
