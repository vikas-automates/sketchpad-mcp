import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// React and Excalidraw load from esm.sh at runtime (see the import map in src/ui/app.html),
// which keeps the single-file HTML small. Everything else is inlined.
const CDN = {
  react: "https://esm.sh/react@19.0.0",
  "react-dom": "https://esm.sh/react-dom@19.0.0?deps=react@19.0.0",
  "react-dom/client": "https://esm.sh/react-dom@19.0.0/client?deps=react@19.0.0",
  "react/jsx-runtime": "https://esm.sh/react@19.0.0/jsx-runtime",
  "@excalidraw/excalidraw": "https://esm.sh/@excalidraw/excalidraw@0.18.1?deps=react@19.0.0,react-dom@19.0.0",
};

// SKETCHPAD_BUNDLE_ALL=1 inlines React and Excalidraw too (used by the end-to-end test, which runs offline).
const bundleAll = process.env.SKETCHPAD_BUNDLE_ALL === "1";

export default defineConfig({
  root: path.resolve(__dirname, "src/ui"),
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: path.resolve(__dirname, bundleAll ? "dist-test" : "dist"),
    emptyOutDir: false,
    rollupOptions: {
      input: path.resolve(__dirname, "src/ui/app.html"),
      external: bundleAll ? [] : Object.keys(CDN),
      output: bundleAll ? {} : { paths: CDN },
    },
  },
});
