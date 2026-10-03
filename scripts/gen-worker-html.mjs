#!/usr/bin/env node
// Embeds the built UI into the Worker as a module: node scripts/gen-worker-html.mjs [path/to/app.html]
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const source = process.argv[2] ?? "dist/app.html";
// Before the first build there is no UI yet; a placeholder keeps type-checking working.
const html = existsSync(source) ? readFileSync(source, "utf8") : "<!-- run pnpm build -->";
writeFileSync("src/worker/ui-html.generated.ts", `// Generated from ${source} by scripts/gen-worker-html.mjs. Do not edit.\nexport default ${JSON.stringify(html)};\n`);
console.log(`Embedded ${source} (${(html.length / 1024).toFixed(0)} KB) into src/worker/ui-html.generated.ts`);
