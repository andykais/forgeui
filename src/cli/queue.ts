/**
 * `forge models --queue` (DESIGN-DOWNLOAD-QUEUE §4): work through the queue
 * the downloads page keeps, top first, running each link exactly as
 * `forge models --url <link> <the same flags>` would and recording each run
 * where the page reads it.
 *
 * Files only, like the rest of `forge models`: nothing here opens `app.db`.
 */

import { join } from "@std/path";
import {
  DownloadQueue,
  type EntryStatus,
  type EntryView,
  type RunHandle,
  type RunResult,
} from "../downloads/queue.ts";
import { DownloadError } from "./download.ts";
import { label } from "./existing.ts";
import {
  LookupError,
  type ModelsCommandResult,
  runModels,
  type RunModelsOptions,
} from "./models.ts";
import { overwriteFlag, toOverwrite } from "./overwrite.ts";

/** The kinds a failed run can carry (`error.txt`'s, and two of the queue's). */
export const FAILURE_KINDS = [
  "not-found",
  "rate-limited",
  "needs-login",
  "paid",
  "server-error",
  "unreachable",
  "download-failed",
  "refused",
  "interrupted",
  "error",
] as const;

const STATUS_WORDS: readonly string[] = [
  "pending",
  "succeeded",
  "skipped",
  "failed",
  "interrupted",
];

/** What `--queue-filter-status` and `--queue-filter-url` leave in. */
export interface QueueFilter {
  /** Statuses and failure kinds, normalized: `RATE_LIMITED` → `rate-limited`. */
  statuses: ReadonlySet<string>;
  url: RegExp | null;
  /** `--queue-limit`: how many runs, at most; null for no limit. */
  limit: number | null;
}

export class QueueUsageError extends Error {
  override readonly name = "QueueUsageError";
}

/** The default: what has not been run yet, and what a dead worker left. */
export const DEFAULT_STATUSES: readonly string[] = ["pending", "interrupted"];

export function parseQueueFilter(options: {
  status?: string | string[];
  url?: string;
  limit?: number;
}): QueueFilter {
  const given =
    (Array.isArray(options.status)
      ? options.status
      : options.status === undefined
      ? []
      : [options.status])
      .flatMap((value) => value.split(","))
      .map((word) => word.trim().toLowerCase().replaceAll("_", "-"))
      .filter((word) => word !== "");
  const known = [...STATUS_WORDS, ...FAILURE_KINDS];
  for (const word of given) {
    if (!known.includes(word)) {
      throw new QueueUsageError(
        `--queue-filter-status does not know "${word}"; it takes ` +
          `${STATUS_WORDS.join(", ")}, or a failure: ` +
          `${FAILURE_KINDS.join(", ")}`,
      );
    }
  }
  let url: RegExp | null = null;
  if (options.url !== undefined) {
    try {
      url = new RegExp(options.url, "i");
    } catch (cause) {
      throw new QueueUsageError(
        `--queue-filter-url: ${cause instanceof Error ? cause.message : cause}`,
      );
    }
  }
  if (
    options.limit !== undefined &&
    (!Number.isInteger(options.limit) || options.limit < 1)
  ) {
    throw new QueueUsageError("--queue-limit takes a whole number above 0");
  }
  return {
    statuses: new Set(given.length > 0 ? given : DEFAULT_STATUSES),
    url,
    limit: options.limit ?? null,
  };
}

/** Whether a filter takes an entry in its current state. */
export function matches(entry: EntryView, filter: QueueFilter): boolean {
  if (filter.url !== null && !filter.url.test(entry.url)) return false;
  if (entry.status === "running") return false;
  if (filter.statuses.has(entry.status)) return true;
  const failure = entry.latest?.failure ?? null;
  return (entry.status === "failed" || entry.status === "interrupted") &&
    failure !== null && filter.statuses.has(failure);
}

export interface QueueRunOptions {
  /** Everything a single `runModels` takes but the link itself. */
  base: Omit<RunModelsOptions, "url" | "log" | "progress">;
  filter: QueueFilter;
  /** Keep waiting for new entries instead of exiting when none match. */
  watch?: boolean;
  pollMs?: number;
  host?: string;
  pid?: number;
  say?: (line: string) => void;
  /** Stops the loop; the run in flight is recorded as interrupted. */
  signal?: AbortSignal;
  /** Tests swap the run itself. */
  run?: (options: RunModelsOptions) => Promise<ModelsCommandResult>;
}

export interface QueueSummary {
  ran: number;
  succeeded: number;
  skipped: number;
  failed: number;
}

export async function runQueue(
  options: QueueRunOptions,
): Promise<QueueSummary> {
  const say = options.say ?? ((line: string) => console.log(line));
  const run = options.run ?? runModels;
  const queue = new DownloadQueue({
    root: join(options.base.paths.imports, "queue"),
  });
  const who = {
    host: options.host ?? hostname(),
    pid: options.pid ?? Deno.pid,
  };
  const summary: QueueSummary = { ran: 0, succeeded: 0, skipped: 0, failed: 0 };
  // An entry is taken at most once per attempt: a filter that names failed
  // entries would otherwise retry the same one for ever.
  const tried = new Set<string>();
  let waiting = false;

  while (options.filter.limit === null || summary.ran < options.filter.limit) {
    if (options.signal?.aborted) break;
    const next = (await queue.list()).find((entry) =>
      !tried.has(`${entry.id}:${entry.attempt}`) &&
      matches(entry, options.filter)
    );
    if (next === undefined) {
      if (!options.watch) break;
      if (!waiting) say("queue: nothing to do; waiting for new links");
      waiting = true;
      await sleep(options.pollMs ?? 3_000, options.signal);
      continue;
    }
    waiting = false;
    tried.add(`${next.id}:${next.attempt}`);
    const command = describe(next.url, options.base);
    const handle = await queue.start(next.id, { ...who, command });
    if (handle === null) continue; // another worker has it
    summary.ran++;
    say(`queue: ${next.url}`);
    // Retry pressed, or a filter that named a failure: a recorded not-found
    // is asked again rather than skipped.
    const retryFailed = next.attempt > 0 || next.status === "failed" ||
      next.status === "interrupted";
    const outcome = await runOne(
      handle,
      next.url,
      options,
      run,
      say,
      retryFailed,
    );
    summary[outcome]++;
  }
  say(
    `queue: ${summary.ran} run${summary.ran === 1 ? "" : "s"} — ` +
      `${summary.succeeded} succeeded, ${summary.skipped} skipped, ` +
      `${summary.failed} failed`,
  );
  return summary;
}

async function runOne(
  handle: RunHandle,
  url: string,
  options: QueueRunOptions,
  run: (options: RunModelsOptions) => Promise<ModelsCommandResult>,
  say: (line: string) => void,
  retryFailed: boolean,
): Promise<"succeeded" | "skipped" | "failed"> {
  const write = (line: string) => {
    say(line);
    handle.log(line).catch(() => {});
  };
  await handle.log(`$ ${handle.run.command}`);
  const started = Date.now();
  /** The log's last line: how the run ended, and how long it took. */
  const ended = (status: string, failure?: string | null) =>
    write(
      `— ${status}${failure ? ` (${failure})` : ""} after ${
        seconds(Date.now() - started)
      }`,
    );
  const stop = new Promise<"stopped">((resolve) => {
    if (options.signal?.aborted) resolve("stopped");
    options.signal?.addEventListener("abort", () => resolve("stopped"), {
      once: true,
    });
  });
  try {
    const result = await Promise.race([
      run({
        ...options.base,
        url,
        log: write,
        progress: (progress) => handle.progress(progress),
        retryFailed,
        queued: true,
      }),
      stop,
    ]);
    if (result === "stopped") {
      ended("stopped", "interrupted");
      await handle.finish({
        status: "failed",
        failure: "interrupted",
        reason: "the worker was stopped before this run finished",
      });
      return "failed";
    }
    const end = outcomeOf(result);
    ended(end.status, end.failure);
    await handle.finish(end);
    return end.status;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    write(message);
    ended("failed", kindOf(cause));
    await handle.finish({
      status: "failed",
      failure: kindOf(cause),
      reason: message.split("\n")[0]!.trim(),
    });
    return "failed";
  }
}

/** A finished run, as `run.json` records it. */
function outcomeOf(result: ModelsCommandResult): {
  status: "succeeded" | "skipped" | "failed";
  result: RunResult;
  failure?: string | null;
  reason?: string | null;
} {
  const have = result.existing;
  const sha256 = result.batch?.model.sha256 ?? have?.hash ?? null;
  const display_name = result.batch?.model.display_name ??
    (have ? label(have) || null : null);
  const summary: RunResult = {
    sha256,
    display_name,
    fetched: result.fetched ?? [],
    kept: result.kept ?? [],
    note: null,
  };
  if (have !== undefined) {
    // An earlier not-found or a refused batch stands in the way: nothing
    // could be fetched, which the page says as a failure, not a skip.
    if (have.state === "fetch-failed" || have.state === "import-failed") {
      return {
        status: "failed",
        result: summary,
        failure: have.failure ??
          (have.state === "fetch-failed" ? "not-found" : "refused"),
        reason: `an earlier run: ${have.reason ?? "no reason recorded"}`,
      };
    }
    summary.note = have.state === "imported"
      ? "already imported, with everything asked for"
      : "already fetched, waiting for the app to import it";
    return { status: "skipped", result: summary };
  }
  if (result.nothingNew) {
    summary.note = "the source has no samples beyond those already here";
    return { status: "skipped", result: summary };
  }
  summary.note = "fetched, waiting for the app to import it";
  return { status: "succeeded", result: summary };
}

function kindOf(cause: unknown): string {
  if (cause instanceof LookupError || cause instanceof DownloadError) {
    return cause.kind;
  }
  return "error";
}

/** The command a run stands for, as it would be typed. */
function describe(
  url: string,
  base: QueueRunOptions["base"],
): string {
  const parts = ["forge models", "--url", url];
  if (base.source !== "auto") parts.push("--import-source", base.source);
  if (base.downloadSamples > 0) {
    parts.push("--download-samples", String(base.downloadSamples));
  }
  if (base.downloadModel) parts.push("--download-model");
  const overwrite = toOverwrite(base.overwrite ?? null);
  if (overwrite !== null) parts.push(overwriteFlag(overwrite));
  return parts.join(" ");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

export type { EntryStatus };

/**
 * Which machine a run is on, for the page. `forge` is not granted sys access,
 * so the environment's name is the fallback, then nothing in particular.
 */
function hostname(): string {
  try {
    return Deno.hostname();
  } catch {
    return Deno.env.get("HOSTNAME") ?? Deno.env.get("COMPUTERNAME") ??
      "unknown";
  }
}

function seconds(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, "0")}s`;
}
