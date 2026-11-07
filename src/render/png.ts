/**
 * SVG -> PNG with resvg (WebAssembly), so the server can show the model what it drew in the same
 * tool call. The WebAssembly module is passed in by the host (Node reads the file; the Worker
 * imports it), and the font is a small Latin subset of Liberation Sans (metric-compatible with
 * Arial/Helvetica, which the canvas uses), embedded as base64.
 */
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { FONT_BASE64 } from "./font-data.js";
import { elementsToSvg, SVG_FONT } from "./svg.js";

let ready: Promise<void> | undefined;
let font: Uint8Array | undefined;

export type WasmSource = () => Promise<WebAssembly.Module | ArrayBuffer | Uint8Array>;

/** Longest side of the PNG: vision models downscale anything larger. */
const MAX_SIDE = 1568;

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function createPngRenderer(wasm: WasmSource) {
  return async (elements: readonly Record<string, any>[]): Promise<string | undefined> => {
    const svg = elementsToSvg(elements);
    if (!svg) return undefined;
    ready ??= wasm().then((m) => initWasm(m as never));
    await ready;
    font ??= decodeBase64(FONT_BASE64);
    const scale = Math.min(2, MAX_SIDE / Math.max(svg.width, svg.height));
    const resvg = new Resvg(svg.svg, {
      font: { fontBuffers: [font], defaultFontFamily: SVG_FONT, sansSerifFamily: SVG_FONT, loadSystemFonts: false },
      fitTo: { mode: "zoom", value: scale },
      background: "#ffffff",
    });
    const png = resvg.render().asPng();
    resvg.free();
    return toBase64(png);
  };
}

export type PngRenderer = ReturnType<typeof createPngRenderer>;
