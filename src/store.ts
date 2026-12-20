import { snapshotOf } from "./serializer/diff.js";
import type { Annotations, StoredSketch, SubmitPayload } from "./shared.js";

/** Versions kept for get_sketch's diff. */
const SNAPSHOTS_KEPT = 12;

function withSnapshot(sketch: StoredSketch): StoredSketch {
  const snaps = (sketch.snapshots ?? []).filter((s) => s.version !== sketch.version);
  snaps.push(snapshotOf(sketch.elements ?? [], sketch.version));
  return { ...sketch, snapshots: snaps.slice(-SNAPSHOTS_KEPT) };
}

/** Where sketches live: memory + temp files locally, Durable Objects on Cloudflare. */
export interface SketchRepo {
  load(id: string): Promise<StoredSketch | undefined>;
  save(sketch: StoredSketch): Promise<void>;
}

// New ids are 128-bit (32 hex chars): on the hosted Worker the id is the only thing that grants access
// to a sketch, so it must not be guessable. 12-char ids from earlier versions still load.
const ID_PATTERN = /^[a-f0-9]{12}(?:[a-f0-9]{20})?$/;

function newId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sketch lifecycle: create -> submit (version 1, 2, ...) -> annotate. */
export class SketchStore {
  private waiters = new Map<string, Set<(s: StoredSketch) => void>>();

  constructor(private readonly repo: SketchRepo) {}

  async create(title: string, prompt?: string): Promise<StoredSketch> {
    const now = new Date().toISOString();
    const sketch: StoredSketch = { id: newId(), title, status: "open", version: 0, createdAt: now, updatedAt: now };
    if (prompt) sketch.prompt = prompt;
    sketch.snapshots = [snapshotOf([], 0)];
    await this.repo.save(sketch);
    return sketch;
  }

  async get(id: string): Promise<StoredSketch | undefined> {
    return ID_PATTERN.test(id) ? this.repo.load(id) : undefined;
  }

  async submit(id: string, payload: SubmitPayload): Promise<StoredSketch | undefined> {
    const sketch = await this.get(id);
    if (!sketch) return undefined;
    const { baseVersion, ...rest } = payload;
    // The AI may have drawn while the user's editor was open: keep what it drew after the editor loaded.
    const sent = new Set((rest.elements as { id: string }[]).map((el) => el.id));
    const drawnSince = ((sketch.elements ?? []) as { id: string; customData?: Record<string, unknown> }[]).filter(
      (el) =>
        baseVersion !== undefined &&
        el.customData?.sketchpadRole === "llm-drawn" &&
        Number(el.customData.drawnAtVersion) > baseVersion &&
        !sent.has(el.id),
    );
    const updated: StoredSketch = withSnapshot({
      ...sketch,
      ...rest,
      elements: [...rest.elements, ...drawnSince],
      status: "submitted",
      version: sketch.version + 1,
      pngVersion: sketch.version + 1,
      pngSource: "ui",
      lastChangedBy: "user",
      updatedAt: new Date().toISOString(),
    });
    // A new version from the user replaces the feedback drawn on the old one.
    delete updated.annotations;
    await this.repo.save(updated);
    this.notify(updated);
    return updated;
  }

  /** A new version made by the AI (draw_sketch / clear_sketch), with the server's PNG of it if any. */
  async setElements(
    id: string,
    change: { elements: unknown[]; summary: string; graph: StoredSketch["graph"]; png?: string; title?: string },
  ): Promise<StoredSketch | undefined> {
    const sketch = await this.get(id);
    if (!sketch) return undefined;
    const { png, title, ...rest } = change;
    const updated: StoredSketch = withSnapshot({
      ...sketch,
      ...rest,
      ...(title ? { title } : {}),
      version: sketch.version + 1,
      lastChangedBy: "ai",
      updatedAt: new Date().toISOString(),
    });
    delete updated.png;
    delete updated.pngVersion;
    delete updated.pngSource;
    if (png) Object.assign(updated, { png, pngVersion: updated.version, pngSource: "server" });
    delete updated.annotations;
    await this.repo.save(updated);
    this.notify(updated);
    return updated;
  }

  /** Attach the UI's rendering of `version`, if that is still the latest version. */
  async snapshot(id: string, version: number, png: string): Promise<boolean> {
    const sketch = await this.get(id);
    if (!sketch || sketch.version !== version) return false;
    await this.repo.save({ ...sketch, png, pngVersion: version, pngSource: "ui" });
    return true;
  }

  private notify(sketch: StoredSketch) {
    for (const wake of this.waiters.get(sketch.id) ?? []) wake(sketch);
  }

  async annotate(id: string, annotations: Annotations): Promise<StoredSketch | undefined> {
    const sketch = await this.get(id);
    if (!sketch) return undefined;
    const updated = { ...sketch, annotations, updatedAt: new Date().toISOString() };
    await this.repo.save(updated);
    return updated;
  }

  /**
   * Resolves with the sketch once it has a submission newer than `afterVersion`, or undefined
   * after `timeoutMs`. Wakes instantly for submissions in this process and polls the repo for
   * submissions handled elsewhere (another Worker isolate).
   */
  async waitForSubmission(id: string, afterVersion: number, timeoutMs: number): Promise<StoredSketch | undefined> {
    const deadline = Date.now() + timeoutMs;
    let woken: StoredSketch | undefined;
    const listener = (s: StoredSketch) => (woken = s);
    const set = this.waiters.get(id) ?? new Set();
    set.add(listener);
    this.waiters.set(id, set);
    try {
      for (;;) {
        const current = woken ?? (await this.get(id));
        if (current && current.version > afterVersion) return current;
        if (Date.now() >= deadline) return undefined;
        // Short sleeps so an in-process submission is picked up almost immediately.
        for (let i = 0; i < 10 && !woken && Date.now() < deadline; i++) await sleep(100);
      }
    } finally {
      set.delete(listener);
      if (!set.size) this.waiters.delete(id);
    }
  }
}

/** In-memory repo, optionally mirrored to files so a restarted local server keeps recent sketches. */
export class MemoryRepo implements SketchRepo {
  private sketches = new Map<string, StoredSketch>();

  constructor(
    private readonly files?: { read(id: string): Promise<string | undefined>; write(id: string, json: string): Promise<void> },
  ) {}

  async load(id: string) {
    const cached = this.sketches.get(id);
    if (cached || !this.files) return cached;
    const raw = await this.files.read(id).catch(() => undefined);
    if (!raw) return undefined;
    const loaded = JSON.parse(raw) as StoredSketch;
    this.sketches.set(id, loaded);
    return loaded;
  }

  async save(sketch: StoredSketch) {
    this.sketches.set(sketch.id, sketch);
    // Persistence is best effort; memory still has it.
    await this.files?.write(sketch.id, JSON.stringify(sketch)).catch(() => {});
  }
}
