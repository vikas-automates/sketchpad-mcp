import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import type { App, McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import type { BrowserConfig } from "../shared.js";
import { appBridge, browserBridge, standaloneBridge } from "./bridge.js";
import { Sketchpad, type EditorHost } from "./Sketchpad.js";
import "./styles.css";

declare global {
  interface Window {
    __SKETCHPAD__?: BrowserConfig;
  }
}

const INLINE_EDITOR_HEIGHT = 620;

/** Inside an MCP Apps host (Claude, ChatGPT, VS Code, Goose, ...). */
function AppHost() {
  const [target, setTarget] = useState<{ sketchId: string; view: "draw" | "review" } | null>(null);
  const [ctx, setCtx] = useState<McpUiHostContext | undefined>();
  const [inlineOpen, setInlineOpen] = useState(false);

  const { app, error } = useApp({
    appInfo: { name: "Sketchpad", version: "0.4.0" },
    // Drawing needs fullscreen on phones: inline, vertical swipes scroll the chat instead.
    capabilities: { availableDisplayModes: ["inline", "fullscreen"] },
    onAppCreated: (created: App) => {
      created.ontoolresult = (result) => {
        const sc = result.structuredContent as { sketchId?: string; view?: string } | undefined;
        // Fall back to the text ("sketchId: abc123") for hosts that drop structuredContent.
        const text = result.content?.map((c) => (c.type === "text" ? c.text : "")).join(" ") ?? "";
        const sketchId = sc?.sketchId ?? text.match(/sketchId:? "?([a-f0-9]{32}|[a-f0-9]{12})/)?.[1];
        const view = sc?.view ?? (/^Feedback/.test(text) ? "review" : "draw");
        if (sketchId) setTarget({ sketchId, view: view === "review" ? "review" : "draw" });
      };
      created.onhostcontextchanged = (changed) => setCtx((prev) => ({ ...prev, ...changed }));
    },
  });

  useEffect(() => {
    if (app) setCtx(app.getHostContext());
  }, [app]);
  // Claude's fonts and color tokens (light/dark), so the sketchpad looks native.
  useHostStyles(app, app?.getHostContext());

  // Keep controls clear of the host's header and the chat composer that overlays fullscreen apps.
  const insets = ctx?.safeAreaInsets ?? { top: 0, right: 0, bottom: 0, left: 0 };
  const hostHeight = (ctx?.containerDimensions as { height?: number } | undefined)?.height ?? window.innerHeight;

  const bridge = useMemo(() => (app ? appBridge(app) : null), [app]);

  const fullscreen = ctx?.displayMode === "fullscreen";
  const editorHost: EditorHost | undefined = app
    ? {
        isOpen: fullscreen || inlineOpen,
        height: fullscreen ? hostHeight - insets.top - insets.bottom : INLINE_EDITOR_HEIGHT,
        open: async () => {
          if (ctx?.availableDisplayModes?.includes("fullscreen")) {
            try {
              const { mode } = await app.requestDisplayMode({ mode: "fullscreen" });
              setCtx((prev) => ({ ...prev, displayMode: mode }));
              if (mode === "fullscreen") return;
            } catch {
              // Fall through to the inline editor.
            }
          }
          setInlineOpen(true);
        },
        close: async () => {
          setInlineOpen(false);
          if (fullscreen) {
            try {
              const { mode } = await app.requestDisplayMode({ mode: "inline" });
              setCtx((prev) => ({ ...prev, displayMode: mode }));
            } catch {
              setCtx((prev) => ({ ...prev, displayMode: "inline" }));
            }
          }
        },
      }
    : undefined;

  if (error) return <div className="status error">Sketchpad error: {error.message}</div>;
  if (!app || !bridge) return <div className="status">Connecting…</div>;
  if (!target) return <div className="status">Opening sketchpad…</div>;

  return (
    <div
      className={fullscreen ? "host fullscreen" : "host"}
      style={
        fullscreen
          ? { padding: `${insets.top}px ${insets.right}px ${insets.bottom}px ${insets.left}px`, height: hostHeight }
          : undefined
      }
    >
      <Sketchpad
        bridge={bridge}
        sketchId={target.sketchId}
        view={target.view}
        theme={ctx?.theme === "dark" ? "dark" : "light"}
        editorHost={editorHost}
      />
    </div>
  );
}

/** A localhost tab opened by the MCP server, or the page opened on its own. */
function PageHost({ config }: { config?: BrowserConfig }) {
  const bridge = useMemo(() => (config ? browserBridge(config) : standaloneBridge()), [config]);
  const dark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
  return (
    <div className="host page">
      <Sketchpad bridge={bridge} sketchId={config?.sketchId ?? "local"} view={config?.view ?? "draw"} theme={dark ? "dark" : "light"} />
    </div>
  );
}

const inFrame = window.parent !== window;
createRoot(document.getElementById("root")!).render(
  <StrictMode>{window.__SKETCHPAD__ || !inFrame ? <PageHost config={window.__SKETCHPAD__} /> : <AppHost />}</StrictMode>,
);
