#!/usr/bin/env node
/**
 * Runs the in-chat and phone end-to-end tests against the Cloudflare Worker, locally (`wrangler dev`,
 * no Cloudflare account needed), so the hosted version is tested on every CI run.
 */
import { execSync, spawn } from "node:child_process";

const PORT = 8787;
execSync("node scripts/gen-worker-html.mjs dist-test/app.html", { stdio: "inherit" });
const worker = spawn("npx", ["wrangler", "dev", "--port", String(PORT), "--ip", "127.0.0.1"], {
  stdio: ["ignore", "ignore", "inherit"],
  detached: true,
});
const stop = () => {
  try {
    process.kill(-worker.pid);
  } catch {}
};
process.on("exit", stop);

try {
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) break;
    } catch {}
    if (i > 60) throw new Error("wrangler dev did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }
  const env = { ...process.env, SKETCHPAD_SERVER_URL: `http://127.0.0.1:${PORT}/mcp` };
  execSync("node scripts/e2e-app.mjs", { stdio: "inherit", env });
  execSync("node scripts/e2e-mobile.mjs", { stdio: "inherit", env });
  execSync("node scripts/e2e-draw.mjs", { stdio: "inherit", env });
} finally {
  stop();
  // Leave the production UI embedded, not the large offline test build.
  execSync("node scripts/gen-worker-html.mjs", { stdio: "inherit" });
}
console.log("WORKER E2E PASSED");
