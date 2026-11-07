import {
  CaptureUpdateAction,
  convertToExcalidrawElements,
  Excalidraw,
  exportToBlob,
  exportToSvg,
  restoreElements,
  WelcomeScreen,
} from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { graphFromElements, toSummary, withoutAiNotes, type DrawElement } from "../serializer/index.js";
import type { StoredSketch, SubmitPayload } from "../shared.js";
import { buildAnnotationSkeletons } from "./annotate.js";
import type { Bridge } from "./bridge.js";
import { PALETTE, paletteSkeleton, type PaletteItem } from "./palette.js";

// Excalidraw's element types are strict; this component treats elements as plain data.
type El = any;

export interface EditorHost {
  /** Whether the editor is showing (app mode: fullscreen or expanded inline). */
  isOpen: boolean;
  open(): Promise<void>;
  close(): Promise<void>;
  /** Pixel height available to the editor, when the host dictates it. */
  height?: number;
}

interface Props {
  bridge: Bridge;
  sketchId: string;
  view: "draw" | "review";
  theme: "light" | "dark";
  /** Only in app mode. Without it the editor fills the page and is always open. */
  editorHost?: EditorHost;
}

const draftKey = (id: string) => `sketchpad:draft:${id}`;

function readDraft(id: string): El[] | undefined {
  try {
    const raw = localStorage.getItem(draftKey(id));
    return raw ? (JSON.parse(raw) as El[]) : undefined;
  } catch {
    return undefined;
  }
}

function writeDraft(id: string, elements: readonly El[]) {
  try {
    localStorage.setItem(draftKey(id), JSON.stringify(elements));
  } catch {
    // Storage can be unavailable in sandboxed frames; drafts are a convenience only.
  }
}

async function fontsReady() {
  try {
    await document.fonts.load("20px Excalifont");
    await document.fonts.ready;
  } catch {
    // Fall back to whatever font is available.
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]+,/, ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

const userElements = (elements: readonly El[]) => withoutAiNotes(elements.filter((el) => !el.isDeleted) as DrawElement[]) as El[];

/** Below this zoom, 16px labels drop under ~10px on screen. */
const MIN_READABLE_ZOOM = 0.6;

/**
 * Zoom to fit the whole drawing (never above 100%). A diagram too big to fit at a readable size
 * opens at MIN_READABLE_ZOOM, anchored at its start (top-left), and the user can press Shift+1 to
 * see it all; the inline card's preview already shows the whole thing.
 */
function zoomToFitReadable(api: ExcalidrawImperativeAPI) {
  const els = api.getSceneElements().filter((el: El) => !el.isDeleted);
  if (!els.length) return;
  const xs = els.flatMap((el: El) => (el.points?.length ? el.points.map((p: number[]) => el.x + p[0]) : [el.x, el.x + el.width]));
  const ys = els.flatMap((el: El) => (el.points?.length ? el.points.map((p: number[]) => el.y + p[1]) : [el.y, el.y + el.height]));
  const box = { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
  const s = api.getAppState();
  const fit = Math.min((s.width * 0.92) / (box.x2 - box.x1 || 1), (s.height * 0.92) / (box.y2 - box.y1 || 1), 1);
  if (fit >= MIN_READABLE_ZOOM) {
    api.scrollToContent(undefined, { fitToViewport: true, viewportZoomFactor: 0.92, maxZoom: 1, animate: false });
    return;
  }
  const zoom = MIN_READABLE_ZOOM;
  const fitsVertically = (box.y2 - box.y1) * zoom < s.height * 0.92;
  api.updateScene({
    appState: {
      zoom: { value: zoom },
      scrollX: 40 / zoom - box.x1,
      scrollY: fitsVertically ? (s.height / zoom - (box.y2 - box.y1)) / 2 - box.y1 : 90 / zoom - box.y1,
    } as never,
    captureUpdate: CaptureUpdateAction.NEVER,
  });
  api.setToast({ message: "Large diagram: zoomed to a readable size. Press Shift+1 to see all of it.", duration: 6000, closable: true });
}

async function renderPng(elements: readonly El[], files: unknown): Promise<string> {
  const blob = await exportToBlob({
    elements: elements as never,
    // 2x so labels stay legible for vision models; capped by maxWidthOrHeight.
    appState: { exportBackground: true, viewBackgroundColor: "#ffffff", exportWithDarkMode: false, exportScale: 2 },
    files: files as never,
    mimeType: "image/png",
    maxWidthOrHeight: 2000,
    exportPadding: 24,
  });
  return blobToBase64(blob);
}

function Preview({ elements }: { elements: readonly El[] }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let cancelled = false;
    const live = elements.filter((el) => !el.isDeleted);
    if (!live.length) {
      if (ref.current) ref.current.innerHTML = "";
      return;
    }
    exportToSvg({
      elements: live,
      appState: { exportBackground: true, viewBackgroundColor: "#ffffff", exportWithDarkMode: false },
      files: null,
      exportPadding: 16,
    })
      .then((svg: SVGSVGElement) => {
        if (cancelled || !ref.current) return;
        svg.removeAttribute("width");
        svg.removeAttribute("height");
        ref.current.replaceChildren(svg);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [elements]);
  return <div className="preview" ref={ref} />;
}

export function Sketchpad({ bridge, sketchId, view, theme, editorHost }: Props) {
  const [sketch, setSketch] = useState<StoredSketch | null>(null);
  const [initialElements, setInitialElements] = useState<El[] | null>(null);
  const [elements, setElements] = useState<El[]>([]);
  const [editorKey, setEditorKey] = useState(0);
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ version: number; payload: SubmitPayload } | null>(null);
  const [copied, setCopied] = useState(false);
  const draftTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const initialToolSet = useRef(false);
  const isTouch = useMemo(() => window.matchMedia?.("(pointer: coarse)").matches ?? false, []);

  const isOpen = editorHost ? editorHost.isOpen : true;
  useEffect(() => {
    if (!isOpen) initialToolSet.current = false;
  }, [isOpen]);

  // Load the sketch and decide what the canvas starts with.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const loaded = await bridge.load(sketchId);
        // Elements the AI drew are generated on the server: let Excalidraw repair/complete them.
        let start: El[] = loaded.elements
          ? (restoreElements(loaded.elements as never, null, { repairBindings: true }) as El[])
          : (readDraft(sketchId) ?? []);
        if (view === "review" && loaded.annotations && loaded.elements) {
          await fontsReady();
          const overlay = convertToExcalidrawElements(buildAnnotationSkeletons(loaded.elements as DrawElement[], loaded.annotations) as never[]);
          start = [...(loaded.elements as El[]), ...overlay];
        }
        if (cancelled) return;
        setSketch(loaded);
        setInitialElements(start);
        setElements(start);
        setEditorKey((k) => k + 1);
        // Give versions the AI drew the canvas' own rendering (sharper than the server's) for get_sketch.
        const live = start.filter((el) => !el.isDeleted);
        if (loaded.version > 0 && (loaded.pngVersion !== loaded.version || loaded.pngSource === "server") && live.length) {
          await fontsReady();
          const png = await renderPng(withoutAiNotes(live as DrawElement[]) as El[], null);
          if (!cancelled) await bridge.snapshot(loaded.id, loaded.version, png).catch(() => {});
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge, sketchId, view]);

  const onChange = useCallback(
    (els: readonly El[]) => {
      clearTimeout(draftTimer.current);
      draftTimer.current = setTimeout(() => {
        const live = els.filter((el) => !el.isDeleted);
        setElements(live);
        writeDraft(sketchId, live);
      }, 300);
    },
    [sketchId],
  );

  /** Close the editor without losing edits made in the last few hundred milliseconds. */
  const closeEditor = useCallback(async () => {
    if (api) {
      clearTimeout(draftTimer.current);
      const live = api.getSceneElements().filter((el: El) => !el.isDeleted);
      setElements(live);
      writeDraft(sketchId, live);
    }
    await editorHost?.close();
  }, [api, editorHost, sketchId]);

  const insert = useCallback(
    (item: PaletteItem) => {
      if (!api) return;
      const s = api.getAppState();
      const zoom = s.zoom.value;
      const view = { x: -s.scrollX, y: -s.scrollY, w: s.width / zoom, h: s.height / zoom };
      const taken = api
        .getSceneElements()
        .map((el: El) => ({ x1: el.x, y1: el.y, x2: el.x + el.width, y2: el.y + el.height }));
      const boundary = item.kind === "boundary";
      // Fill the visible area in reading order (left to right, top to bottom), skipping occupied spots.
      const CELL_W = 230;
      const CELL_H = 150;
      // Keep clear of Excalidraw's style panel (left) and toolbar (top) on wide screens.
      const left = (s.width > 760 ? 250 : 30) / zoom;
      const top = 90 / zoom;
      const cols = Math.max(1, Math.floor((view.w - left - 20) / CELL_W));
      const rows = Math.max(1, Math.floor((view.h - top - 40) / CELL_H));
      let created: El[] = [];
      for (let i = 0; i < cols * rows && !created.length && !boundary; i++) {
        const cx = view.x + left + CELL_W / 2 + (i % cols) * CELL_W;
        const cy = view.y + top + CELL_H / 2 + Math.floor(i / cols) * CELL_H;
        const candidate = paletteSkeleton(item, cx, cy);
        const box = {
          x1: candidate.x - 20,
          y1: candidate.y - 20,
          x2: candidate.x + (candidate.width as number) + 20,
          y2: candidate.y + (candidate.height as number) + 20,
        };
        if (!taken.some((t) => t.x1 < box.x2 && t.x2 > box.x1 && t.y1 < box.y2 && t.y2 > box.y1)) {
          created = convertToExcalidrawElements([candidate] as never[]);
        }
      }
      if (!created.length) {
        created = convertToExcalidrawElements([paletteSkeleton(item, view.x + view.w / 2, view.y + view.h / 2)] as never[]);
      }
      const shape = created.find((el) => el.type !== "text")!;
      api.updateScene({
        elements: [...api.getSceneElementsIncludingDeleted(), ...created],
        appState: { selectedElementIds: { [shape.id]: true } } as never,
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      });
    },
    [api],
  );

  const send = useCallback(async () => {
    if (!api || !sketch) return;
    const els = userElements(api.getSceneElements());
    if (!els.length) {
      setError("Draw something first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await fontsReady();
      const graph = graphFromElements(els as DrawElement[]);
      const summary = toSummary(graph, { title: sketch.title, userNote: note });
      const png = await renderPng(els, api.getFiles());
      const payload: SubmitPayload = { elements: els, png, summary, graph, baseVersion: sketch.version };
      const { version } = await bridge.submit(sketch, payload, note);
      setSketch({ ...sketch, version, lastChangedBy: "user" });
      // Feedback notes are not part of the user's model; drop them so the next round starts clean.
      api.updateScene({ elements: els, captureUpdate: CaptureUpdateAction.NEVER });
      setElements(els);
      writeDraft(sketch.id, els);
      setSent({ version, payload });
      setNote("");
      if (editorHost) await editorHost.close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [api, sketch, note, bridge, editorHost]);

  const copySummary = useCallback(async () => {
    if (!sent) return;
    try {
      await navigator.clipboard.writeText(sent.payload.summary);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setError("Copy failed: your browser blocked clipboard access.");
    }
  }, [sent]);

  const pngHref = useMemo(() => (sent ? `data:image/png;base64,${sent.payload.png}` : undefined), [sent]);

  if (!sketch || !initialElements) {
    return <div className="status">{error ?? "Loading sketchpad…"}</div>;
  }

  const reviewing = view === "review" && Boolean(sketch.annotations);

  // ----- Inline card (app mode, editor closed) -----
  if (!isOpen) {
    const hasDrawing = elements.length > 0;
    return (
      <div className="card">
        <div className="card-head">
          <div>
            <div className="card-title">{reviewing ? `Feedback on "${sketch.title}"` : sketch.title}</div>
            {sketch.prompt && !reviewing && <div className="card-sub">{sketch.prompt}</div>}
            {reviewing && <div className="card-sub">Notes are feedback. Dashed purple items are suggestions: keep or delete them, then resend.</div>}
          </div>
          <button className="primary" onClick={() => editorHost?.open()}>
            {reviewing ? "Review & revise" : hasDrawing ? "Edit sketch" : "Open sketchpad"}
          </button>
        </div>
        {hasDrawing && <Preview elements={elements} />}
        {sent && <div className="ok">Sent to the chat (version {sent.version}).</div>}
        {error && <div className="error">{error}</div>}
      </div>
    );
  }

  // ----- Editor -----
  return (
    <div className="editor" style={editorHost?.height ? { height: editorHost.height } : undefined}>
      <div className="toolbar">
        <div className="palette" role="toolbar" aria-label="Add a component">
          {PALETTE.map((item) => (
            <button key={item.kind} title={`${item.label}: ${item.title}`} onClick={() => insert(item)}>
              + {item.label}
            </button>
          ))}
        </div>
        <div className="send">
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Ask about it (optional)"
            aria-label="Question for the AI"
            onKeyDown={(e) => e.key === "Enter" && !busy && send()}
          />
          {editorHost && (
            <button className="close" onClick={closeEditor} disabled={busy}>
              Close
            </button>
          )}
          <button className="primary" onClick={send} disabled={busy}>
            {busy ? "Sending…" : "Send sketch"}
          </button>
        </div>
      </div>
      {error && <div className="error banner">{error}</div>}
      {reviewing && (
        <div className="hint banner">Notes are feedback (not sent back). Dashed purple items are suggestions: keep or delete them, then press Send sketch.</div>
      )}
      <div className="canvas">
        <Excalidraw
          key={editorKey}
          excalidrawAPI={(instance) => {
            setApi(instance);
            setTimeout(() => zoomToFitReadable(instance), 60);
            // On touch screens, start with the pen: drawing with a finger is the point.
            if (isTouch && !initialToolSet.current) {
              initialToolSet.current = true;
              setTimeout(() => instance.setActiveTool({ type: "freedraw" }), 0);
            }
            // Handle for automated end-to-end tests.
            (window as unknown as { __sketchpadApi?: unknown }).__sketchpadApi = instance;
          }}
          initialData={{ elements, appState: { viewBackgroundColor: "#ffffff" }, scrollToContent: true }}
          theme={theme}
          onChange={onChange}
          UIOptions={{
            canvasActions: { loadScene: false, saveToActiveFile: false, export: false, toggleTheme: false },
            tools: { image: false },
          }}
        >
          <WelcomeScreen>
            <WelcomeScreen.Center>
              <WelcomeScreen.Center.Heading>{sketch.prompt ?? "Sketch your idea"}</WelcomeScreen.Center.Heading>
              <WelcomeScreen.Center.Heading>
                {isTouch
                  ? "Draw boxes and arrows with your finger, or add components from the bar above."
                  : "Add components from the bar above, connect them with arrows (A), double-click to label."}
              </WelcomeScreen.Center.Heading>
            </WelcomeScreen.Center>
            <WelcomeScreen.Hints.ToolbarHint />
          </WelcomeScreen>
        </Excalidraw>
      </div>
      {sent && !editorHost && (
        <div className="overlay">
          <div className="dialog">
            <h2>Sketch sent ✓</h2>
            {bridge.kind === "browser" ? (
              <p>Go back to your AI tool: it picks the sketch up automatically. If it doesn't, tell it "I sent the sketch".</p>
            ) : (
              <p>Copy the summary and paste it into any AI chat, and attach the image for extra context.</p>
            )}
            <div className="dialog-actions">
              <button onClick={copySummary}>{copied ? "Copied ✓" : "Copy summary"}</button>
              <a className="button" href={pngHref} download={`${sketch.title || "sketch"}.png`}>
                Download PNG
              </a>
              <button className="primary" onClick={() => setSent(null)}>
                Keep editing
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
