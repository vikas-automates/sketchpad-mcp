#!/usr/bin/env node
// Embeds assets/sans.ttf (a Latin subset of Liberation Sans, SIL OFL 1.1) as base64: node scripts/gen-font.mjs
import { readFileSync, writeFileSync } from "node:fs";

const b64 = readFileSync("assets/sans.ttf").toString("base64");
writeFileSync(
  "src/render/font-data.ts",
  `// Generated from assets/sans.ttf by scripts/gen-font.mjs. Sketchpad Sans (subset of Liberation Sans), SIL Open Font License 1.1 (assets/OFL.txt).\nexport const FONT_BASE64 = ${JSON.stringify(b64)};\n`,
);
console.log(`Embedded assets/sans.ttf (${(b64.length / 1024).toFixed(0)} KB base64)`);
