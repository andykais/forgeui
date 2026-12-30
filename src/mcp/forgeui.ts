/**
 * ForgeUI, as seen by the bridge (DESIGN-AGENT-LOOP §5).
 *
 * Plain REST and the app's WebSocket (§12) — no auth, because ForgeUI has
 * none and the bridge is a client like the browser is. `origin` travels in the
 * submit body; ForgeUI persists what it understands and ignores the rest,
 * which is what lets the bridge send it before the server side of §6.2 lands.
 */

import { isAbsolute, join } from "@std/path";

export class ForgeUiError extends Error {
  override readonly name = "ForgeUiError";
  /** The HTTP status, when ForgeUI answered at all. */
  readonly status: number | null;
  /** ForgeUI's own message, without the method, path and status. */
  readonly detail: string;

  constructor(message: string, status: number | null = null, detail = message) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

/**
 * ForgeUI answers a bad param with a message worth showing the model
 * verbatim — it names the param, which is what lets it self-correct. §12
 * answers `{error: {code, message}}`; rendering the envelope gives it
 * "[object Object]".
 */
function errorDetail(text: string): string {
  try {
    const body = JSON.parse(text) as {
      error?: { code?: string; message?: string } | string;
    };
    if (typeof body.error === "string") return body.error;
    if (body.error?.message) return body.error.message;
  } catch { /* the text is the detail */ }
  return text.slice(0, 500);
}

/** What `POST /api/jobs` gives back, narrowed to what the bridge reads. */
export interface JobRow {
  id: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  workflow_id: string | null;
  outputs?: string[];
  /** §7's `JobError`: the column is `error_json`, the API says `error`. */
  error?: { type?: string; message?: string; node_id?: string | null } | null;
  /** Epoch ms, as §7 stores them; how long a slow round spent where. */
  created_at?: number;
  started_at?: number | null;
  finished_at?: number | null;
}

/** A model as `GET /api/models` lists it, narrowed to what a picker reads. */
export interface ModelRow {
  /** The hash, or `path:…` while it has none (§8.1). */
  id: string;
  hash: string | null;
  filename: string;
  name: string;
  display_name: string;
  family: string;
  kind: string;
  tags: string[];
  /** One or two sentences: what it is (DESIGN.md §8.1). */
  summary?: string | null;
  /** Annotations: what was learned using it (§8.1). */
  notes: string | null;
  strength_min: number;
  strength_max: number;
  output_count: number;
  sample_count: number;
  /** False once the file is gone; the row survives for its outputs (§8.1). */
  present: boolean;
  /**
   * Every copy on disk, the one generation uses first (§8.1). Identical
   * files are one model; `name` is the one to pass.
   */
  files?: { path: string; name: string; kind: string }[];
  /** What it wants in a prompt (DESIGN-MODEL-IMPORT §5.5). */
  trigger_words?: string[];
  /**
   * The source record `forge models` brought back (§5.5), HTML stripped:
   * both descriptions are Markdown by the time they get here.
   */
  source?: {
    source?: { label?: string; url?: string | null } | null;
    model?: { name?: string | null; description_text?: string | null };
    version?: {
      name?: string | null;
      base_model?: string | null;
      description_text?: string | null;
    };
  } | null;
}

export interface ModelListing {
  models: ModelRow[];
  /** Every configured folder kind and the class it is filed under (§8.2). */
  classes?: Record<string, string>;
}

/** A sample on a model's page (§8.3), as `GET /api/models/:hash` lists it. */
export interface SampleRow {
  id: string;
  kind: string;
  /** Under the data dir as stored; `absolutize` makes it a whole path. */
  path: string;
  media_url: string;
  params: Record<string, unknown> | null;
  source: { label: string; url: string | null } | null;
  reusable: boolean;
  /** Civitai's `meta` or the file's own settings, normalised (§8.3). */
  raw: { format: string; fields: Record<string, unknown> } | null;
  created_at: number;
}

/** One finished file, as `generate` reports it and `attach_input` takes it. */
export interface OutputRef {
  id: string;
  kind: string;
  /** The file, absolute, on ForgeUI's machine. */
  path?: string;
  /** Where ForgeUI serves it, with the server. */
  media_url?: string;
  width?: number | null;
  height?: number | null;
  duration_ms?: number | null;
}

/** An output's bytes, and the row they belong to. */
export interface MediaBytes {
  bytes: Uint8Array;
  mimeType: string;
  /** False when this is the file itself, including when a preview was asked
   * for and ForgeUI could not make one. */
  resized: boolean;
  output: {
    id?: string;
    kind?: string;
    path?: string;
    media_url?: string;
    width?: number | null;
    height?: number | null;
    duration_ms?: number | null;
  };
}

/** What `POST /api/inputs` gives back: media in the store, ready to bind. */
export interface StoredInputView {
  sha256: string;
  ext: string;
  filename: string;
  kind: string;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  bytes: number;
  url: string;
  derived_from_output: string | null;
}

export interface Origin {
  source: string;
  project?: string;
  note?: string;
}

export interface SubmitJob {
  workflow_id: string;
  params: Record<string, unknown>;
  note?: string;
  /** The template the params were filled from, recorded on the output (§4.8). */
  template?: string;
}

const TERMINAL = new Set(["done", "failed", "cancelled"]);

export function isTerminal(status: string): boolean {
  return TERMINAL.has(status);
}

export interface ForgeUiOptions {
  url: string;
  fetch?: typeof fetch;
}

/** The folders ForgeUI's stored media paths are relative to (§3). */
interface MediaRoots {
  data: string;
  outputs: string;
}

/** Fields of an output row that name a stored media file. */
const PATH_FIELDS = ["path", "sidecar_path"] as const;
/** Fields that are a URL path on ForgeUI's own server. */
const URL_FIELDS = ["media_url", "waveform_url", "url"] as const;

export class ForgeUi {
  readonly #url: string;
  readonly #fetch: typeof fetch;
  #roots: Promise<MediaRoots | null> | null = null;

  constructor(options: ForgeUiOptions) {
    this.#url = options.url.replace(/\/+$/, "");
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  get url(): string {
    return this.#url;
  }

  /**
   * Where ForgeUI keeps its files, absolute (`GET /api/system/status`):
   * the data dir, and the outputs folder, which `outputs.dir` can put
   * elsewhere (§3). Asked once; a failure is not remembered, so the next
   * call asks again.
   */
  #mediaRoots(): Promise<MediaRoots | null> {
    this.#roots ??= this.get<{ data_dir?: string; outputs_dir?: string }>(
      "/api/system/status",
    ).then((status) =>
      status.data_dir
        ? {
          data: status.data_dir,
          outputs: status.outputs_dir ?? join(status.data_dir, "outputs"),
        }
        : null
    ).catch(() => {
      this.#roots = null;
      return null;
    });
    return this.#roots;
  }

  /**
   * A stored media path made absolute, as ForgeUI's own `diskPath` does it
   * (§3): the first segment names an app folder — `outputs/` the outputs
   * folder wherever it is, `inputs/` and `samples/` the ones in the data
   * dir. A model handed `outputs/2026/…png` takes it as relative to wherever
   * it happens to be. The path is on ForgeUI's machine.
   */
  async absolutePath(stored: string): Promise<string> {
    if (isAbsolute(stored)) return stored;
    const roots = await this.#mediaRoots();
    if (roots === null) return stored;
    const [first, ...rest] = stored.split("/");
    return first === "outputs"
      ? join(roots.outputs, ...rest)
      : join(roots.data, stored);
  }

  /** A URL path on ForgeUI's server (`/api/media/…`), with the server. */
  absoluteUrl(path: string): string {
    return path.startsWith("/") ? `${this.#url}${path}` : path;
  }

  /**
   * An output row with nothing relative left in it: its file paths under
   * the data dir, its media URLs on ForgeUI's server.
   */
  async absolutize<T extends object>(row: T): Promise<T> {
    const out = { ...row } as Record<string, unknown>;
    for (const field of PATH_FIELDS) {
      if (typeof out[field] === "string") {
        out[field] = await this.absolutePath(out[field] as string);
      }
    }
    for (const field of URL_FIELDS) {
      if (typeof out[field] === "string") {
        out[field] = this.absoluteUrl(out[field] as string);
      }
    }
    return out as T;
  }

  async request(path: string, init?: RequestInit): Promise<unknown> {
    return (await this.#send(path, init)).body;
  }

  async #send(
    path: string,
    init?: RequestInit,
  ): Promise<{ status: number; body: unknown }> {
    const response = await this.#fetch(`${this.#url}${path}`, {
      ...init,
      headers: {
        ...(typeof init?.body === "string"
          ? { "content-type": "application/json" }
          : {}),
        ...init?.headers,
      },
    });
    const text = await response.text();
    if (!response.ok) {
      const detail = errorDetail(text);
      throw new ForgeUiError(
        `${init?.method ?? "GET"} ${path}: ${response.status} ${detail}`,
        response.status,
        detail,
      );
    }
    return {
      status: response.status,
      body: text.trim().length === 0 ? null : JSON.parse(text),
    };
  }

  /**
   * A stored mask tinted over its picture, as PNG bytes (§9): the look a
   * model takes before spending a round on a mask.
   */
  async overlay(
    maskSha: string,
    image: string,
    maxEdge: number,
  ): Promise<Uint8Array> {
    const path = `/api/inputs/${encodeURIComponent(maskSha)}/overlay` +
      `?on=${encodeURIComponent(image)}&max_edge=${maxEdge}`;
    const response = await this.#fetch(`${this.#url}${path}`);
    if (!response.ok) {
      throw new ForgeUiError(
        `GET ${path}: ${response.status} ${errorDetail(await response.text())}`,
      );
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  get<T = unknown>(path: string): Promise<T> {
    return this.request(path) as Promise<T>;
  }

  put(path: string, body: unknown): Promise<unknown> {
    return this.request(path, {
      method: "PUT",
      body: JSON.stringify(body),
    });
  }

  patch(path: string, body: unknown): Promise<unknown> {
    return this.request(path, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  }

  delete(path: string, body?: unknown): Promise<unknown> {
    return this.request(path, {
      method: "DELETE",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  post(path: string, body?: unknown): Promise<unknown> {
    return this.request(path, {
      method: "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /**
   * Submit one job.
   *
   * One call per job is what §12 offers today; the batch API of §6.1 replaces
   * this loop with a single call and a single completion event. The shape here
   * is deliberately the batch's shape already, so that swap is local.
   */
  async submit(job: SubmitJob, origin: Origin): Promise<JobRow> {
    const note = [origin.note, job.note].filter(Boolean).join(" · ");
    return await this.post("/api/jobs", {
      workflow_id: job.workflow_id,
      params: job.params,
      template: job.template,
      origin: { ...origin, note: note.length > 0 ? note : undefined },
    }) as JobRow;
  }

  async job(id: string): Promise<JobRow> {
    return await this.get(`/api/jobs/${encodeURIComponent(id)}`) as JobRow;
  }

  async cancel(id: string): Promise<void> {
    await this.post(`/api/jobs/${encodeURIComponent(id)}/cancel`);
  }

  /** One output row, narrowed to what a chained job needs to name it. */
  async output(id: string): Promise<OutputRef> {
    const row = await this.get<
      OutputRef & { kind?: string }
    >(`/api/outputs/${encodeURIComponent(id)}`);
    return await this.absolutize({
      id,
      kind: row.kind ?? "image",
      path: row.path,
      media_url: row.media_url,
      width: row.width ?? null,
      height: row.height ?? null,
      duration_ms: row.duration_ms ?? null,
    });
  }

  /**
   * Adopt an output into the input store (§9).
   *
   * The file itself, not a copy of it: `adoptOutput` hardlinks where it can,
   * so chaining a 200MB video costs nothing and the bytes the next graph
   * loads are bit-for-bit the ones that came out of the last one.
   */
  attachOutput(outputId: string): Promise<StoredInputView> {
    return this.post("/api/inputs", {
      output_id: outputId,
    }) as Promise<StoredInputView>;
  }

  /** Upload bytes the bridge read off its own disk. */
  async attachFile(
    filename: string,
    bytes: Uint8Array,
  ): Promise<StoredInputView> {
    const { body } = await this.#upload("/api/inputs", filename, bytes);
    return body as StoredInputView;
  }

  /**
   * A file onto a model's page (§8.3): the same upload the page's drop zone
   * makes, so the server's checks and its reading of the file's own settings
   * are the same ones. Bytes the model already has give back that sample,
   * with a 200 rather than a 201.
   */
  async addSample(
    modelHash: string,
    filename: string,
    bytes: Uint8Array,
  ): Promise<{ sample: SampleRow; added: boolean }> {
    const { status, body } = await this.#upload(
      `/api/models/${encodeURIComponent(modelHash)}/samples`,
      filename,
      bytes,
    );
    return { sample: body as SampleRow, added: status === 201 };
  }

  /** Save as sample (§8.3): an output, with its params, onto a model's page. */
  async promoteOutput(outputId: string, modelHash: string): Promise<SampleRow> {
    const { samples } = await this.post(
      `/api/outputs/${encodeURIComponent(outputId)}/promote`,
      { model_hashes: [modelHash] },
    ) as { samples: SampleRow[] };
    return samples[0]!;
  }

  #upload(path: string, filename: string, bytes: Uint8Array) {
    const form = new FormData();
    form.set("file", new File([bytes as BlobPart], filename));
    return this.#send(path, { method: "POST", body: form });
  }

  /**
   * The media bytes for an output (§5.1): the file itself for
   * `get_output_file`, or with `maxEdge` the smaller copy `get_output_preview`
   * shows (§6.3).
   *
   * Via the output's own `media_url` rather than a path built here: §12 serves
   * everything from `/api/media/<path>`, and the row is what knows the path.
   * Guessing a URL shape worked until it did not, which is what the
   * integration test now pins.
   *
   * A ForgeUI with no ffmpeg cannot make the smaller copy and says so with a
   * 503; that comes back as the full file with `resized: false`, so the
   * caller can say what it is handing over rather than fail.
   */
  async media(
    id: string,
    options: { maxEdge?: number } = {},
  ): Promise<MediaBytes> {
    const output = await this.get(
      `/api/outputs/${encodeURIComponent(id)}`,
    ) as MediaBytes["output"];
    if (!output.media_url) {
      throw new ForgeUiError(`output ${id} has no media`);
    }
    return { ...await this.mediaAt(output.media_url, options), output };
  }

  /**
   * Any media URL ForgeUI hands out — an output's, a sample's — with or
   * without `?max_edge=`. The one place the 503 fallback lives, so a sample
   * preview degrades exactly the way an output preview does.
   */
  async mediaAt(
    mediaUrl: string,
    options: { maxEdge?: number } = {},
  ): Promise<Omit<MediaBytes, "output">> {
    const fetchOnce = (maxEdge?: number) =>
      this.#fetch(
        `${this.#url}${mediaUrl}` +
          (maxEdge === undefined ? "" : `?max_edge=${maxEdge}`),
      );
    let response = await fetchOnce(options.maxEdge);
    let resized = options.maxEdge !== undefined;
    if (resized && response.status === 503) {
      await response.body?.cancel();
      response = await fetchOnce();
      resized = false;
    }
    if (!response.ok) {
      throw new ForgeUiError(
        `GET ${mediaUrl}: ${response.status} ${response.statusText}`,
      );
    }
    const mimeType = response.headers.get("content-type") ??
      "application/octet-stream";
    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      mimeType,
      // Audio is served as it is whatever was asked (§12), so only a picture
      // or a clip that came back a different type was actually made smaller.
      resized: resized && !mimeType.startsWith("audio/"),
    };
  }

  /** The app's `/ws` as an async iterator of decoded JSON events (§12). */
  /**
   * The app's `/ws`, already connected.
   *
   * A promise, and not an iterable that connects when it is first pulled:
   * the caller opens this *before* submitting, and "before" has to mean the
   * socket is open by then, not that an object exists which would open one.
   */
  watch(
    signal?: AbortSignal,
  ): Promise<AsyncIterable<{ type: string; data: unknown }>> {
    const url = `${this.#url.replace(/^http/, "ws")}/ws`;
    return watchSocket(url, signal);
  }
}

/**
 * The websocket as an iterator, connected before this resolves.
 *
 * Not an `async function*`: a generator runs none of its body until the
 * first `next()`, so a version of this that opened the socket inside one
 * opened it *after* the jobs were submitted, however early the caller asked
 * for the iterator. Events that landed in between were simply missed, and
 * the round then waited for something that had already happened — which CI
 * found and a fast machine never did.
 *
 * Buffered rather than dropped: a caller that is between `next()` calls when
 * three jobs land in the same tick must still see all three, or a batch never
 * finishes. Binary frames — ComfyUI's previews, relayed by §12 — are skipped.
 */
async function watchSocket(
  url: string,
  signal?: AbortSignal,
): Promise<AsyncIterable<{ type: string; data: unknown }>> {
  const socket = new WebSocket(url);
  const queue: { type: string; data: unknown }[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  let failure: Error | null = null;

  const push = (event: { type: string; data: unknown }) => {
    queue.push(event);
    wake?.();
  };
  const finish = (error: Error | null) => {
    closed = true;
    failure = error;
    wake?.();
  };

  socket.onmessage = (event) => {
    if (typeof event.data !== "string") return;
    try {
      push(JSON.parse(event.data) as { type: string; data: unknown });
    } catch { /* not ours */ }
  };
  socket.onerror = () => finish(new ForgeUiError(`websocket failed: ${url}`));
  socket.onclose = () => finish(null);
  signal?.addEventListener("abort", () => {
    try {
      socket.close();
    } catch { /* already gone */ }
    finish(null);
  });

  await new Promise<void>((resolve, reject) => {
    if (socket.readyState === WebSocket.OPEN) return resolve();
    socket.onopen = () => resolve();
    const fail = () => reject(new ForgeUiError(`could not open ${url}`));
    socket.addEventListener("error", fail, { once: true });
    signal?.addEventListener("abort", fail, { once: true });
  });

  return {
    async *[Symbol.asyncIterator]() {
      try {
        while (true) {
          while (queue.length > 0) yield queue.shift()!;
          if (closed) {
            if (failure) throw failure;
            return;
          }
          await new Promise<void>((resolve) => {
            wake = () => {
              wake = null;
              resolve();
            };
          });
        }
      } finally {
        try {
          socket.close();
        } catch { /* already gone */ }
      }
    },
  };
}
