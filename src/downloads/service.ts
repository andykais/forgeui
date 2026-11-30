/**
 * The app's side of the download queue (DESIGN-DOWNLOAD-QUEUE §5): the
 * queue the page edits, each entry's model as the library knows it, and a
 * `downloads` event on `/ws` whenever what `GET /api/downloads` would answer
 * changes.
 *
 * The app never downloads anything. Runs are made by `forge models --queue`,
 * in this process's container or another; this only reads what they record.
 * It polls rather than watches the folder, because a file watcher does not
 * see writes another machine makes on a shared mount — and the folder is
 * small enough that reading it every two seconds costs nothing.
 */

import { basename, join } from "@std/path";
import type { Database } from "../db/sqlite.ts";
import type { DataPaths } from "../config/paths.ts";
import { getModel } from "../db/queries.ts";
import { wantedFromUrl } from "../cli/existing.ts";
import type { WsHub } from "../http/ws.ts";
import { DownloadQueue, type EntryStatus, type EntryView } from "./queue.ts";

/** An entry as the page reads it: the queue's view, and its model. */
export interface DownloadView extends EntryView {
  /**
   * The model the latest run was about, once it knew. `imported` says
   * whether the library has it yet: before then a batch is waiting in
   * `fetched/` for the next rescan, and there is no model page to link to.
   */
  model: { hash: string; name: string | null; imported: boolean } | null;
}

export interface DownloadsList {
  entries: DownloadView[];
  counts: Record<EntryStatus, number>;
}

export class DownloadsService {
  readonly queue: DownloadQueue;
  #db: Database;
  #hub: WsHub;
  #timer: ReturnType<typeof setInterval> | null = null;
  #last = "";
  #busy = false;

  constructor(input: { db: Database; paths: DataPaths; hub: WsHub }) {
    this.#db = input.db;
    this.#hub = input.hub;
    this.queue = new DownloadQueue({
      root: join(input.paths.imports, "queue"),
      identity,
    });
  }

  async list(): Promise<DownloadsList> {
    const entries = (await this.queue.list()).map((entry) => this.view(entry));
    const counts = Object.fromEntries(
      ([
        "pending",
        "running",
        "succeeded",
        "skipped",
        "failed",
        "interrupted",
      ] as const)
        .map((status) => [status, 0]),
    ) as Record<EntryStatus, number>;
    for (const entry of entries) counts[entry.status]++;
    return { entries, counts };
  }

  view(entry: EntryView): DownloadView {
    const hash = entry.latest?.result?.sha256 ?? null;
    if (hash === null) return { ...entry, model: null };
    const row = getModel(this.#db, hash);
    return {
      ...entry,
      model: {
        hash,
        name: row?.display_name ?? (row ? basename(row.path) : null) ??
          entry.latest?.result?.display_name ?? null,
        imported: row !== null,
      },
    };
  }

  /** Polls while anyone is listening, every `ms`. */
  start(ms = 2_000): void {
    if (this.#timer !== null) return;
    const timer = setInterval(() => {
      if (this.#hub.size > 0) this.changed().catch(() => {});
    }, ms);
    Deno.unrefTimer(timer as unknown as number);
    this.#timer = timer;
  }

  stop(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Broadcasts the list if it differs from the last one sent. */
  async changed(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      const list = await this.list();
      const text = JSON.stringify(list);
      if (text === this.#last) return;
      this.#last = text;
      this.#hub.broadcast({ type: "downloads", data: list });
    } finally {
      this.#busy = false;
    }
  }
}

/**
 * Two links are the same entry when `forge models` would take them for the
 * same model offline: the same Civitai version, Hugging Face file, archive
 * hash. Anything it cannot read is compared as typed.
 */
function identity(url: string): string {
  const wanted = wantedFromUrl(url.trim());
  return wanted === null ? `url:${url.trim()}` : JSON.stringify(wanted);
}
