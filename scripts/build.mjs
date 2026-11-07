#!/usr/bin/env node
// Build: type-check -> UI (single HTML file) -> server (one bundled JS file, no node_modules needed at runtime).
import { execSync } from "node:child_process";
import { copyFileSync, rmSync } from "node:fs";
import { build } from "esbuild";

const run = (cmd) => execSync(cmd, { stdio: "inherit" });

rmSync("dist", { recursive: true, force: true });
run("tsc -p tsconfig.json");
run("vite build");

await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/index.js",
  bundle: true,
  platform: "node",
  target: "node18",
  format: "esm",
  // Some dependencies (express) use require(); give the ESM bundle a real one.
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
  logLevel: "info",
});
// The PNG renderer's WebAssembly, loaded at runtime from next to dist/index.js.
copyFileSync("node_modules/@resvg/resvg-wasm/index_bg.wasm", "dist/resvg.wasm");
