/**
 * The download queue (DESIGN-DOWNLOAD-QUEUE §2): a folder of JSON files in
 * `<import>/queue/` that the page and `forge models --queue` share.
 *
 *   queue/
 *     <entry-id>/
 *       entry.json        written by the page (the server)
 *       claim             exists while a worker runs this entry
 *       runs/<run-id>/
 *         run.json        written by the CLI
 *         log.txt         written by the CLI, appended to as it goes
 *     .staging/           temporary files, renamed into place
 *
 * **Every file has one writer**, so nothing needs a lock but the claim, and
 * that is a single exclusive create. Files are written whole into
 * `.staging/` and renamed over the old copy, so a reader sees the old file
 * or the new one, never half of either. That holds on a disk two containers
 * share, where a shared SQLite file would not (§2.1).
 *
 * Files only: nothing here opens a database, and both sides import it.
 */

import { join } from "@std/path";
import { ulid } from "@std/ulid";
import { keyBetween, keysBetween } from "./order.ts";

export const QUEUE_FORMAT = 1;

/** A `running` run whose heartbeat is older than this is shown interrupted. */
export const STALE_MS = 60_000;

/** `entry.json`: what the page asked for. */
export interface QueueEntry {
  format: number;
  url: string;
  added_at: string;
  /** A fractional key: entries sort by it (`order.ts`). */
  order: string;
  /**
   * Bumped by Retry. An entry is pending when no run was made for its
   * current attempt — counted rather than timed, so two machines' clocks
   * never have to agree.
   */
  attempt: number;
  removed_at: string | null;
}

export type RunStatus = "running" | "succeeded" | "skipped" | "failed";

export interface RunProgress {
  stage: string;
  done: number;
  total: number;
}

export interface RunResult {
  sha256: string | null;
  display_name: string | null;
  /** The parts this run downloaded. */
  fetched: string[];
  /** The parts it found already here and kept. */
  kept: string[];
  /** Where the batch is, or what stood in its way, as a sentence. */
  note: string | null;
}

/** `run.json`: what one attempt did. */
export interface QueueRun {
  format: number;
  id: string;
  /** The entry's `attempt` this run was made for. */
  attempt: number;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
  status: RunStatus;
  command: string;
  host: string;
  pid: number;
  progress: RunProgress | null;
  result: RunResult | null;
  /** `error.txt`'s kinds: `not-found`, `rate-limited`, `needs-login`, … */
  failure: string | null;
  /** The one-line reason a failure gives. */
  reason: string | null;
}

/** What the page shows for an entry, and what a worker filters on. */
export type EntryStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "skipped"
  | "failed"
  | "interrupted";

export const ENTRY_STATUSES: readonly EntryStatus[] = [
  "pending",
  "running",
  "succeeded",
  "skipped",
  "failed",
  "interrupted",
];

export interface EntryView {
  id: string;
  url: string;
  added_at: string;
  order: string;
  attempt: number;
  status: EntryStatus;
  /** The latest run, if any; for a pending retry, the one before it. */
  latest: QueueRun | null;
  runs: number;
}

export interface AddResult {
  added: EntryView[];
  /** Lines naming something already queued, with the entry they match. */
  duplicates: { url: string; id: string }[];
  /** Lines that are not links. */
  invalid: string[];
}

export class QueueError extends Error {
  override readonly name = "QueueError";
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) {
    super(message);
  }
}

export interface QueueOptions {
  /** `<import>/queue`. */
  root: string;
  now?: () => Date;
  /**
   * What makes two links the same entry. Defaults to the trimmed link; the
   * server passes the rule `forge models` matches earlier runs by.
   */
  identity?: (url: string) => string;
}

export class DownloadQueue {
  readonly root: string;
  #now: () => Date;
  #identity: (url: string) => string;

  constructor(options: QueueOptions) {
    this.root = options.root;
    this.#now = options.now ?? (() => new Date());
    this.#identity = options.identity ?? ((url) => url.trim());
  }

  // ------------------------------------------------------------- reading

  /** Every entry not removed, in queue order. */
  async list(): Promise<EntryView[]> {
    const views: EntryView[] = [];
    for (const id of await this.#ids()) {
      const view = await this.get(id);
      if (view !== null) views.push(view);
    }
    return views.sort(byOrder);
  }

  /** One entry, or null when it is missing or removed. */
  async get(id: string): Promise<EntryView | null> {
    const entry = await this.#entry(id);
    if (entry === null || entry.removed_at !== null) return null;
    const runs = await this.runs(id);
    const claimed = await exists(this.#claimPath(id));
    return view(id, entry, runs, claimed, this.#now().getTime());
  }

  /** An entry's runs, newest first. */
  async runs(id: string): Promise<QueueRun[]> {
    const dir = join(this.#dir(id), "runs");
    const runs: QueueRun[] = [];
    let names: string[];
    try {
      names = (await Array.fromAsync(Deno.readDir(dir)))
        .filter((entry) => entry.isDirectory)
        .map((entry) => entry.name);
    } catch {
      return [];
    }
    for (const name of names) {
      const run = await readJson<QueueRun>(join(dir, name, "run.json"));
      if (run !== null && typeof run.id === "string") runs.push(run);
    }
    return runs.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  }

  /**
   * A run's log from a byte offset, so a client can follow one as it grows:
   * `size` is where to ask from next.
   */
  async log(
    id: string,
    runId: string,
    from = 0,
  ): Promise<{ text: string; size: number }> {
    checkId(id);
    checkId(runId);
    const path = join(this.#dir(id), "runs", runId, "log.txt");
    let file: Deno.FsFile;
    try {
      file = await Deno.open(path, { read: true });
    } catch (cause) {
      if (cause instanceof Deno.errors.NotFound) {
        if (await exists(join(this.#dir(id), "runs", runId))) {
          return { text: "", size: 0 };
        }
        throw new QueueError("no such run", 404);
      }
      throw cause;
    }
    try {
      const { size } = await file.stat();
      const start = Math.max(0, Math.min(from, size));
      await file.seek(start, Deno.SeekMode.Start);
      const bytes = new Uint8Array(size - start);
      let read = 0;
      while (read < bytes.length) {
        const n = await file.read(bytes.subarray(read));
        if (n === null) break;
        read += n;
      }
      return {
        text: new TextDecoder().decode(bytes.subarray(0, read)),
        size: start + read,
      };
    } finally {
      file.close();
    }
  }

  // ------------------------------------------------------ the page's side

  /**
   * Links, one per line, at the top or the bottom. A link already queued is
   * not added twice, and neither is one repeated in the same paste; a line
   * that is not a link is turned away on its own, and the rest still land.
   */
  async add(text: string | string[], at: "top" | "bottom"): Promise<AddResult> {
    const lines = (Array.isArray(text) ? text : text.split(/\r?\n/))
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
    const current = await this.list();
    const known = new Map(current.map((e) => [this.#identity(e.url), e.id]));
    const result: AddResult = { added: [], duplicates: [], invalid: [] };
    const fresh: string[] = [];
    for (const line of lines) {
      if (!isLink(line)) {
        result.invalid.push(line);
        continue;
      }
      const key = this.#identity(line);
      const match = known.get(key);
      if (match !== undefined) {
        result.duplicates.push({ url: line, id: match });
        continue;
      }
      known.set(key, "");
      fresh.push(line);
    }
    if (fresh.length === 0) return result;

    const keys = at === "top"
      ? keysBetween(null, current[0]?.order ?? null, fresh.length)
      : keysBetween(current.at(-1)?.order ?? null, null, fresh.length);
    const added_at = isoSeconds(this.#now());
    for (const [i, url] of fresh.entries()) {
      const id = ulid();
      await Deno.mkdir(this.#dir(id), { recursive: true });
      await this.#writeEntry(id, {
        format: QUEUE_FORMAT,
        url,
        added_at,
        order: keys[i]!,
        attempt: 0,
        removed_at: null,
      });
      result.added.push((await this.get(id))!);
    }
    // The ids `known` holds for this paste's own lines were placeholders.
    result.duplicates = result.duplicates.map((d) =>
      d.id === ""
        ? {
          ...d,
          id:
            result.added.find((e) =>
              this.#identity(e.url) === this.#identity(d.url)
            )?.id ?? "",
        }
        : d
    );
    return result;
  }

  /**
   * Puts an entry first, or just before or after another. Only that entry's
   * file is rewritten.
   */
  async move(
    id: string,
    to: { top: true } | { before: string } | { after: string },
  ): Promise<EntryView> {
    const entry = await this.#live(id);
    const others = (await this.list()).filter((e) => e.id !== id);
    let order: string;
    if ("top" in to) {
      order = keyBetween(null, others[0]?.order ?? null);
    } else {
      const anchorId = "before" in to ? to.before : to.after;
      const index = others.findIndex((e) => e.id === anchorId);
      if (index < 0) throw new QueueError("no such entry to move next to", 404);
      const [low, high] = "before" in to
        ? [others[index - 1]?.order ?? null, others[index]!.order]
        : [others[index]!.order, others[index + 1]?.order ?? null];
      order = between(low, high);
    }
    await this.#writeEntry(id, { ...entry, order });
    return (await this.get(id))!;
  }

  /** Retry: the entry is pending again, whatever its last run did. */
  async requeue(id: string): Promise<EntryView> {
    const entry = await this.#live(id);
    if (await this.#claimedLive(id)) {
      throw new QueueError("it is running now", 409);
    }
    await this.#writeEntry(id, { ...entry, attempt: entry.attempt + 1 });
    return (await this.get(id))!;
  }

  /**
   * Removes an entry and its history. Refused while a worker runs it; a
   * claim that has gone stale does not count.
   */
  async remove(id: string): Promise<void> {
    await this.#live(id);
    if (await this.#claimedLive(id)) {
      throw new QueueError("it is running now", 409);
    }
    await Deno.remove(this.#dir(id), { recursive: true });
  }

  // ------------------------------------------------------ a worker's side

  /**
   * Claims an entry for a run: an exclusive create, so of two workers that
   * try at once exactly one gets it. A claim whose run has gone quiet for
   * longer than {@link STALE_MS} is taken over. Null when another worker
   * holds it.
   */
  async start(
    id: string,
    who: { command: string; host: string; pid: number },
  ): Promise<RunHandle | null> {
    const entry = await this.#live(id);
    const runId = ulid();
    const claim = JSON.stringify({
      run: runId,
      host: who.host,
      pid: who.pid,
      at: isoSeconds(this.#now()),
    });
    if (!(await this.#claim(id, claim))) {
      if (!(await this.#stale(id))) return null;
      // Set aside rather than deleted, so the evidence survives, and by a
      // rename, which only one of two workers can win.
      await Deno.mkdir(this.#staging(), { recursive: true });
      try {
        await Deno.rename(
          this.#claimPath(id),
          join(this.#staging(), `claim-${id}-${ulid()}`),
        );
      } catch {
        return null;
      }
      if (!(await this.#claim(id, claim))) return null;
    }
    const dir = join(this.#dir(id), "runs", runId);
    await Deno.mkdir(dir, { recursive: true });
    const now = isoSeconds(this.#now());
    const run: QueueRun = {
      format: QUEUE_FORMAT,
      id: runId,
      attempt: entry.attempt,
      started_at: now,
      updated_at: now,
      finished_at: null,
      status: "running",
      command: who.command,
      host: who.host,
      pid: who.pid,
      progress: null,
      result: null,
      failure: null,
      reason: null,
    };
    const handle = new RunHandle({
      queue: this,
      entryId: id,
      entry,
      dir,
      run,
      now: this.#now,
      write: (path, value) => this.#write(path, value),
      release: () => Deno.remove(this.#claimPath(id)).catch(() => {}),
    });
    await handle.flush();
    return handle;
  }

  // ------------------------------------------------------------ internals

  #dir(id: string): string {
    checkId(id);
    return join(this.root, id);
  }

  #staging(): string {
    return join(this.root, ".staging");
  }

  #claimPath(id: string): string {
    return join(this.#dir(id), "claim");
  }

  async #ids(): Promise<string[]> {
    try {
      return (await Array.fromAsync(Deno.readDir(this.root)))
        .filter((entry) => entry.isDirectory && ID.test(entry.name))
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  async #entry(id: string): Promise<QueueEntry | null> {
    const entry = await readJson<QueueEntry>(join(this.#dir(id), "entry.json"));
    if (entry === null || typeof entry.url !== "string") return null;
    return {
      format: entry.format ?? QUEUE_FORMAT,
      url: entry.url,
      added_at: entry.added_at ?? "",
      order: typeof entry.order === "string" ? entry.order : "V",
      attempt: typeof entry.attempt === "number" ? entry.attempt : 0,
      removed_at: entry.removed_at ?? null,
    };
  }

  async #live(id: string): Promise<QueueEntry> {
    const entry = await this.#entry(id);
    if (entry === null || entry.removed_at !== null) {
      throw new QueueError("no such entry", 404);
    }
    return entry;
  }

  async #writeEntry(id: string, entry: QueueEntry): Promise<void> {
    await this.#write(join(this.#dir(id), "entry.json"), entry);
  }

  async #write(path: string, value: unknown): Promise<void> {
    await Deno.mkdir(this.#staging(), { recursive: true });
    const tmp = join(this.#staging(), `${ulid()}.json`);
    await Deno.writeTextFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
    await Deno.rename(tmp, path);
  }

  async #claim(id: string, body: string): Promise<boolean> {
    try {
      const file = await Deno.open(this.#claimPath(id), {
        write: true,
        createNew: true,
      });
      try {
        await file.write(new TextEncoder().encode(body));
      } finally {
        file.close();
      }
      return true;
    } catch (cause) {
      if (cause instanceof Deno.errors.AlreadyExists) return false;
      throw cause;
    }
  }

  /** Whether a claim exists and its run is still beating. */
  async #claimedLive(id: string): Promise<boolean> {
    if (!(await exists(this.#claimPath(id)))) return false;
    return !(await this.#stale(id));
  }

  /** A claim whose run has not written for {@link STALE_MS}. */
  async #stale(id: string): Promise<boolean> {
    const claim = await readJson<{ run?: string; at?: string }>(
      this.#claimPath(id),
    );
    let last = Date.parse(claim?.at ?? "");
    if (typeof claim?.run === "string" && ID.test(claim.run)) {
      const run = await readJson<QueueRun>(
        join(this.#dir(id), "runs", claim.run, "run.json"),
      );
      if (run !== null) {
        if (run.status !== "running") return true;
        last = Date.parse(run.updated_at);
      }
    }
    if (Number.isNaN(last)) {
      // Unreadable: judge by the file's own age.
      try {
        last = (await Deno.stat(this.#claimPath(id))).mtime?.getTime() ?? 0;
      } catch {
        return true;
      }
    }
    return this.#now().getTime() - last > STALE_MS;
  }
}

/**
 * One run, held by the worker making it: its log, its progress and its
 * heartbeat, and the claim it lets go of when it finishes.
 */
export class RunHandle {
  readonly run: QueueRun;
  readonly entryId: string;
  readonly entry: QueueEntry;
  readonly dir: string;
  #now: () => Date;
  #write: (path: string, value: unknown) => Promise<void>;
  #release: () => Promise<void>;
  #log: Deno.FsFile | null = null;
  #logChain: Promise<void> = Promise.resolve();
  #encoder = new TextEncoder();
  #lastFlush = 0;
  #pending: Promise<void> = Promise.resolve();
  #beat: ReturnType<typeof setInterval> | null = null;

  constructor(input: {
    queue: DownloadQueue;
    entryId: string;
    entry: QueueEntry;
    dir: string;
    run: QueueRun;
    now: () => Date;
    write: (path: string, value: unknown) => Promise<void>;
    release: () => Promise<void>;
  }) {
    this.run = input.run;
    this.entryId = input.entryId;
    this.entry = input.entry;
    this.dir = input.dir;
    this.#now = input.now;
    this.#write = input.write;
    this.#release = input.release;
    // Rewritten every 10 s while nothing else does, so a run that is quiet
    // (a slow lookup) is not mistaken for one whose worker died.
    const beat = setInterval(() => {
      if (Date.now() - this.#lastFlush > 10_000) this.#queueFlush();
    }, 10_000);
    Deno.unrefTimer(beat as unknown as number);
    this.#beat = beat;
  }

  /**
   * Appends a line to `log.txt`, as it is said. Writes are chained, so lines
   * said without waiting land in the order they were said.
   */
  log(line: string): Promise<void> {
    this.#logChain = this.#logChain.then(async () => {
      this.#log ??= await Deno.open(join(this.dir, "log.txt"), {
        append: true,
        create: true,
      });
      await this.#log.write(this.#encoder.encode(`${line}\n`));
    });
    return this.#logChain;
  }

  /** The latest progress; written at most every 2 s. */
  progress(progress: RunProgress): void {
    this.run.progress = progress;
    if (Date.now() - this.#lastFlush >= 2_000) this.#queueFlush();
  }

  /** Writes `run.json` now. */
  async flush(): Promise<void> {
    this.#lastFlush = Date.now();
    this.run.updated_at = isoSeconds(this.#now());
    await this.#write(join(this.dir, "run.json"), this.run);
  }

  /** Records how the run ended and lets go of the claim. */
  async finish(end: {
    status: Exclude<RunStatus, "running">;
    result?: RunResult | null;
    failure?: string | null;
    reason?: string | null;
  }): Promise<void> {
    if (this.#beat !== null) clearInterval(this.#beat);
    this.#beat = null;
    await this.#pending;
    await this.#logChain.catch(() => {});
    this.run.status = end.status;
    this.run.result = end.result ?? null;
    this.run.failure = end.failure ?? null;
    this.run.reason = end.reason ?? null;
    this.run.finished_at = isoSeconds(this.#now());
    await this.flush();
    this.#log?.close();
    this.#log = null;
    await this.#release();
  }

  #queueFlush(): void {
    this.#pending = this.#pending.then(() => this.flush()).catch(() => {});
  }
}

// ----------------------------------------------------------------- views

function view(
  id: string,
  entry: QueueEntry,
  runs: QueueRun[],
  claimed: boolean,
  now: number,
): EntryView {
  const latest = runs[0] ?? null;
  let status: EntryStatus;
  if (latest !== null && latest.status === "running") {
    const quiet = now - Date.parse(latest.updated_at) > STALE_MS;
    status = !claimed || quiet ? "interrupted" : "running";
  } else if (latest === null || latest.attempt < entry.attempt) {
    status = "pending";
  } else {
    status = latest.status;
  }
  // A retry asked for while the last run was interrupted is pending.
  if (
    status === "interrupted" && latest !== null &&
    latest.attempt < entry.attempt
  ) {
    status = "pending";
  }
  return {
    id,
    url: entry.url,
    added_at: entry.added_at,
    order: entry.order,
    attempt: entry.attempt,
    status,
    latest,
    runs: runs.length,
  };
}

function byOrder(a: EntryView, b: EntryView): number {
  if (a.order !== b.order) return a.order < b.order ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * A key between two neighbours that may share a key — two pastes landing at
 * once can — in which case the new one goes just after the lower.
 */
function between(low: string | null, high: string | null): string {
  if (low !== null && high !== null && !(low < high)) {
    return keyBetween(low, null);
  }
  return keyBetween(low, high);
}

// ------------------------------------------------------------------- misc

const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function checkId(id: string): void {
  if (!ID.test(id)) throw new QueueError("no such entry", 404);
}

function isLink(line: string): boolean {
  try {
    const url = new URL(line);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    const value = JSON.parse(await Deno.readTextFile(path));
    return typeof value === "object" && value !== null ? value as T : null;
  } catch {
    return null;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

function isoSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}
