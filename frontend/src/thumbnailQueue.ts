type Thumbnail = string | null;

type Job = { url: string; name: string; show: (result: Thumbnail) => void };

// The results page contains at most 24 models. Keep one result per slot, including failures.
const maxThumbnails = 24;
const thumbnailTimeout = 35_000;

export class ThumbnailQueue {
  private readonly pending = new Set<Job>();
  private readonly cache = new Map<string, Thumbnail>();
  private active?: { job: Job; controller: AbortController };
  private frame?: number;
  private showing = false;

  connect() {
    const update = () => {
      if (this.canRun()) this.schedule();
      else this.pause();
    };
    const show = () => {
      this.showing = true;
      update();
    };
    const hide = () => {
      this.showing = false;
      this.pause();
    };
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    window.addEventListener("pageshow", show);
    window.addEventListener("pagehide", hide);
    show();
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      window.removeEventListener("pageshow", show);
      window.removeEventListener("pagehide", hide);
      hide();
    };
  }

  enqueue(url: string, name: string, show: Job["show"]) {
    const cached = this.cache.get(url);
    if (cached !== undefined) {
      this.remember(url, cached);
      show(cached);
      return;
    }

    if (this.pending.size >= maxThumbnails) return;
    const job = { url, name, show };
    this.pending.add(job);
    this.schedule();
    return () => {
      this.pending.delete(job);
      if (this.active?.job === job) this.active.controller.abort();
    };
  }

  private canRun() {
    // Links open a separate document for the viewer. Stop before this document is cached
    // or unloaded, and yield to a viewer in the focused tab/window as well.
    return this.showing && document.visibilityState === "visible" && document.hasFocus();
  }

  private pause() {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.active?.controller.abort();
  }

  private schedule() {
    if (this.frame !== undefined || this.active || !this.pending.size || !this.canRun()) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined;
      const job = this.pending.values().next().value;
      if (job && this.canRun()) void this.run(job);
    });
  }

  private remember(url: string, result: Thumbnail) {
    this.cache.delete(url);
    this.cache.set(url, result);
    if (this.cache.size > maxThumbnails) {
      const oldest = this.cache.keys().next().value!;
      this.cache.delete(oldest);
    }
  }

  private async run(job: Job) {
    const controller = new AbortController();
    this.active = { job, controller };
    const timeout = new DOMException("Thumbnail timed out.", "TimeoutError");
    const timer = window.setTimeout(() => controller.abort(timeout), thumbnailTimeout);
    const { signal } = controller;
    let result: Thumbnail = null;
    try {
      const { renderThumbnail } = await import("./renderThumbnail");
      result = await renderThumbnail(job.url, job.name, signal);
    } catch {
      // A failed or timed-out preview gets a placeholder; a cancelled job may be retried.
    } finally {
      window.clearTimeout(timer);
      this.active = undefined;
      if (!signal.aborted || (signal.reason === timeout && this.pending.has(job))) {
        this.pending.delete(job);
        this.remember(job.url, result);
        job.show(result);
      }
      this.schedule();
    }
  }
}
