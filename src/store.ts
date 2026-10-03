import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Annotations, StoredSketch, SubmitPayload } from "./shared.js";

/**
 * Keeps sketches for the lifetime of the server process and mirrors them to
 * the OS temp folder, so a restarted local server still knows recent sketches.
 * Nothing leaves the user's machine in local mode.
 */
export class SketchStore {
  private sketches = new Map<string, StoredSketch>();
  private events = new EventEmitter();
  private dir: string | undefined;

  constructor(options: { persist?: boolean } = {}) {
    this.events.setMaxListeners(100);
    if (options.persist) {
      this.dir = path.join(os.tmpdir(), "sketchpad-mcp");
      try {
        fs.mkdirSync(this.dir, { recursive: true });
      } catch {
        this.dir = undefined;
      }
    }
  }

  create(title: string, prompt?: string): StoredSketch {
    const now = new Date().toISOString();
    const sketch: StoredSketch = {
      id: crypto.randomUUID().replace(/-/g, "").slice(0, 12),
      title,
      status: "open",
      version: 0,
      createdAt: now,
      updatedAt: now,
    };
    if (prompt) sketch.prompt = prompt;
    this.put(sketch);
    return sketch;
  }

  get(id: string): StoredSketch | undefined {
    const cached = this.sketches.get(id);
    if (cached || !this.dir || !/^[a-f0-9]{12}$/.test(id)) return cached;
    try {
      const loaded = JSON.parse(fs.readFileSync(path.join(this.dir, `${id}.json`), "utf8")) as StoredSketch;
      this.sketches.set(id, loaded);
      return loaded;
    } catch {
      return undefined;
    }
  }

  submit(id: string, payload: SubmitPayload): StoredSketch | undefined {
    const sketch = this.get(id);
    if (!sketch) return undefined;
    const updated: StoredSketch = {
      ...sketch,
      ...payload,
      status: "submitted",
      version: sketch.version + 1,
      updatedAt: new Date().toISOString(),
    };
    // A new version from the user replaces the feedback drawn on the old one.
    delete updated.annotations;
    this.put(updated);
    this.events.emit(`submitted:${id}`, updated);
    return updated;
  }

  annotate(id: string, annotations: Annotations): StoredSketch | undefined {
    const sketch = this.get(id);
    if (!sketch) return undefined;
    const updated = { ...sketch, annotations, updatedAt: new Date().toISOString() };
    this.put(updated);
    return updated;
  }

  /**
   * Resolves with the sketch once it has a submission newer than `afterVersion`,
   * or with undefined after `timeoutMs`.
   */
  waitForSubmission(id: string, afterVersion: number, timeoutMs: number): Promise<StoredSketch | undefined> {
    const current = this.get(id);
    if (current && current.version > afterVersion) return Promise.resolve(current);
    if (timeoutMs <= 0) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const done = (sketch?: StoredSketch) => {
        clearTimeout(timer);
        this.events.off(`submitted:${id}`, done);
        resolve(sketch);
      };
      const timer = setTimeout(() => done(undefined), timeoutMs);
      this.events.on(`submitted:${id}`, done);
    });
  }

  private put(sketch: StoredSketch) {
    this.sketches.set(sketch.id, sketch);
    if (!this.dir) return;
    try {
      fs.writeFileSync(path.join(this.dir, `${sketch.id}.json`), JSON.stringify(sketch));
    } catch {
      // Persistence is best effort; memory still has it.
    }
  }
}
