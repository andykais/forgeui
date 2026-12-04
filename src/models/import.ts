/**
 * The import folder, and what the app does with what it finds there
 * (DESIGN-MODEL-IMPORT §7.1, §7.2).
 *
 * `forge models` writes batches into `fetched/success/` and exits; this picks
 * them up on boot and around every model rescan, applies each one to the
 * model it names, and moves it on: its `model.json` to `imported/success/`
 * as the record that it happened, or the whole batch to `imported/failure/`
 * with the reason (`import_layout.ts`). The two halves never share a
 * process, a database handle or a lock — they meet on the filesystem, which
 * is what makes "the CLI cannot corrupt anything" true by construction rather
 * than by care.
 *
 * Ingest runs in **two phases around the scan**, because weights force it: a
 * batch carrying a file the library has never seen cannot be applied until
 * that file has been filed, scanned and hashed, and the hash is what the
 * batch is keyed on.
 *
 *   Phase A  file the weights into `<appdata>/models/<kind>/`
 *   …the ordinary scan and the hasher run…
 *   Phase B  apply the metadata and the samples, then keep its model.json
 */

import { basename, extname, join } from "@std/path";
import type { Database } from "../db/sqlite.ts";
import type { DataPaths } from "../config/paths.ts";
import {
  getModel,
  type MediaSource,
  type ModelMetaPatch,
  normalizeModelHash,
  sampleIdsBySource,
  sampleSourceExists,
  updateModelMeta,
} from "../db/queries.ts";
import type { SampleStore } from "../samples/store.ts";
import { sha256Hex } from "../workflows/hash.ts";
import { log, logError } from "../log.ts";
import {
  formatErrorNote,
  type ImportLayout,
  importLayout,
} from "./import_layout.ts";

/** What a batch's `model.json` holds (§5.2). */
export interface ImportBatch {
  format: number;
  forgecli_version?: string;
  created_at?: string;
  /** Replace fields the model already has, rather than only filling blanks. */
  overwrite?: boolean;
  /**
   * Replace a sample the model already has from the same source URL, rather
   * than skipping it (`--overwrite` naming imported samples, §3.2).
   */
  overwrite_samples?: boolean;
  model: {
    sha256: string;
    filename?: string | null;
    kind?: string | null;
    display_name?: string | null;
    family?: string | null;
    tags?: string[];
    notes?: string | null;
    trigger_words?: string[];
  };
  source?: Record<string, unknown> | null;
  /** The §5.5 record, stored whole on the model row. */
  civitai?: Record<string, unknown> | null;
  /** Only with `--download-model`. */
  files?: ImportFile[];
  samples?: ImportSample[];
  [unknownField: string]: unknown;
}

export interface ImportFile {
  file: string;
  kind: string;
  sha256?: string | null;
  size?: number | null;
  source?: Record<string, unknown> | null;
  /** Set by Phase A once the file has been moved, so a crash cannot re-file. */
  filed?: boolean;
}

export interface ImportSample {
  file: string;
  kind?: string;
  width?: number | null;
  height?: number | null;
  source?: Record<string, unknown> | null;
  raw?: unknown;
}

/** The newest format this build can read; a newer batch is refused (§5.2). */
export const IMPORT_FORMAT = 1;

export class ImportError extends Error {
  override readonly name = "ImportError";
}

export interface IngestCounts {
  /** Batches on disk at the start of the pass. */
  found: number;
  /**
   * Sample files in the batches this pass took on: every batch Phase A
   * read and filed, or every batch Phase B applied.
   */
  samples: number;
  /** Weights files moved into the download folder by Phase A. */
  filed: number;
  /** Batches fully applied by Phase B, and moved to `imported/success/`. */
  applied: number;
  /** Batches left alone because their model has not been hashed yet. */
  waiting: number;
  /** Batches moved to `imported/failure/`. */
  failed: number;
}

export function emptyCounts(): IngestCounts {
  return { found: 0, samples: 0, filed: 0, applied: 0, waiting: 0, failed: 0 };
}

export interface ImportInboxOptions {
  db: Database;
  paths: DataPaths;
  /**
   * Absent on the library `deno task reindex` builds, which never ingests —
   * it drives the scanner directly. A batch applied without one keeps its
   * metadata and skips its images rather than failing.
   */
  samples?: SampleStore;
  now?: () => number;
}

export class ImportInbox {
  #db: Database;
  #paths: DataPaths;
  #samples?: SampleStore;
  #now: () => number;
  #layout: ImportLayout;

  constructor(options: ImportInboxOptions) {
    this.#db = options.db;
    this.#paths = options.paths;
    this.#layout = importLayout(options.paths.imports);
    this.#samples = options.samples;
    this.#now = options.now ?? Date.now;
  }

  /**
   * Phase A: move every downloaded weights file into the download folder, so
   * the scan that follows sees it. Nothing else in the batch is touched and
   * the batch stays put — Phase B applies it once the hasher has given the
   * file an identity.
   */
  async file(): Promise<IngestCounts> {
    const counts = emptyCounts();
    for await (const dir of this.#batches()) {
      counts.found++;
      let batch: ImportBatch;
      try {
        batch = await this.#read(dir);
      } catch (cause) {
        counts.failed++;
        await this.#fail(dir, cause);
        continue;
      }
      const samples = (batch.samples ?? []).length;
      if (!batch.files || batch.files.length === 0) {
        counts.samples += samples;
        continue;
      }
      try {
        let moved = false;
        for (const entry of batch.files) {
          if (entry.filed) continue;
          await this.#fileOne(dir, batch, entry);
          entry.filed = true;
          moved = true;
          counts.filed++;
        }
        // Written back before the scan, so a crash between the move and the
        // next pass cannot file the same bytes twice.
        if (moved) await this.#write(dir, batch);
        counts.samples += samples;
      } catch (cause) {
        counts.failed++;
        await this.#fail(dir, cause);
      }
    }
    return counts;
  }

  /**
   * Phase B: apply every batch whose model the library now knows, and keep
   * its `model.json` as history. A batch naming a hash with no row is left
   * exactly as it is — that is a file still being hashed, not an error, and
   * it lands on a later pass.
   */
  async apply(): Promise<IngestCounts> {
    const counts = emptyCounts();
    // A sample from before samples were hashed must be hashed before a batch
    // is checked against it, or its twin would get in (§8.3).
    await this.#samples?.backfillContentHashes();
    const waiting: {
      hash: string;
      name: string;
      filename: string | null;
      carriesWeights: boolean;
    }[] = [];
    for await (const dir of this.#batches()) {
      counts.found++;
      let batch: ImportBatch;
      try {
        batch = await this.#read(dir);
      } catch (cause) {
        counts.failed++;
        await this.#fail(dir, cause);
        continue;
      }
      const hash = normalizeModelHash(batch.model.sha256);
      if (getModel(this.#db, hash) === null) {
        counts.waiting++;
        waiting.push({
          hash,
          name: batch.model.display_name ?? batch.model.filename ?? hash,
          filename: batch.model.filename ?? null,
          // A batch that brought its own weights is mid-flight rather than
          // stuck: Phase A filed them and the hasher has not caught up yet.
          carriesWeights: (batch.files ?? []).length > 0,
        });
        continue;
      }
      try {
        await this.#apply(dir, batch, hash);
        await this.#keep(dir, hash);
        counts.applied++;
        counts.samples += (batch.samples ?? []).length;
      } catch (cause) {
        counts.failed++;
        await this.#fail(dir, cause);
      }
    }
    if (counts.applied > 0 || counts.failed > 0) {
      log(
        `import: applied ${counts.applied} batch${
          counts.applied === 1 ? "" : "es"
        }${counts.failed > 0 ? `, ${counts.failed} failed` : ""}`,
      );
    }

    // A batch whose model is not here yet used to be skipped in silence, on
    // the grounds that it is a normal state rather than an error. It is — and
    // silence still made it look like nothing had happened at all, because
    // from the outside that is exactly what it looks like. Metadata cannot
    // attach to a model the library has no row for, and the only way anyone
    // learns that is if this says so.
    const stuck = waiting.filter((entry) => !entry.carriesWeights);
    if (stuck.length > 0) {
      log(
        `import: ${stuck.length} batch${
          stuck.length === 1 ? " is" : "es are"
        } waiting for a model this library has not seen`,
      );
      for (const entry of stuck.slice(0, 5)) {
        log(
          `  ${entry.name} — ${entry.filename ?? entry.hash.slice(0, 12)} is ` +
            `not in any configured model folder`,
        );
      }
      if (stuck.length > 5) log(`  …and ${stuck.length - 5} more`);
      log(
        `  put the file in a model folder and rescan, or re-run \`forge ` +
          `models\` with --overwrite --download-model to fetch it`,
      );
    }
    return counts;
  }

  // ------------------------------------------------------------- phase A

  async #fileOne(
    dir: string,
    batch: ImportBatch,
    entry: ImportFile,
  ): Promise<void> {
    const from = join(dir, entry.file);
    const bytes = await Deno.readFile(from).catch((cause) => {
      throw new ImportError(
        `${entry.file}: ${cause instanceof Error ? cause.message : cause}`,
      );
    });

    // The batch's own name is what the bytes have to hash to, which makes a
    // truncated or substituted download something this pass catches rather
    // than something a loader discovers at generate time (§5.1).
    const actual = await sha256Hex(bytes);
    const expected = normalizeModelHash(entry.sha256 ?? batch.model.sha256);
    if (actual !== expected) {
      throw new ImportError(
        `${entry.file}: hashes to ${actual}, but the batch says ${expected}`,
      );
    }

    const kind = entry.kind || "other";
    const into = join(this.#paths.downloads, kind);
    await Deno.mkdir(into, { recursive: true });
    // `entry.file` is a path *inside the batch* (`model/x.safetensors`); what
    // gets filed is its name, not its staging location.
    const target = await this.#freeName(into, basename(entry.file), actual);
    if (target === null) return; // already filed by an earlier run
    await move(from, target);
    log(`import: filed ${basename(target)} into ${kind}/`);
  }

  /**
   * A name nothing else is using. A name already taken by *these* bytes means
   * a previous run filed it, and the batch's copy is dropped rather than
   * duplicated.
   */
  async #freeName(
    into: string,
    file: string,
    hash: string,
  ): Promise<string | null> {
    const ext = extname(file);
    const stem = basename(file, ext);
    for (let n = 1; n < 100; n++) {
      const candidate = join(into, n === 1 ? file : `${stem} (${n})${ext}`);
      let existing: Uint8Array;
      try {
        existing = await Deno.readFile(candidate);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return candidate;
        throw error;
      }
      if (await sha256Hex(existing) === hash) return null;
    }
    throw new ImportError(`${file}: a hundred files of that name already`);
  }

  // ------------------------------------------------------------- phase B

  async #apply(
    dir: string,
    batch: ImportBatch,
    hash: string,
  ): Promise<void> {
    const model = getModel(this.#db, hash)!;
    const overwrite = batch.overwrite === true;
    const patch: ModelMetaPatch = {};

    // Fields the user edits are filled only where they are empty, unless the
    // batch says otherwise. A hand-typed display name surviving an import is
    // the default because losing one is the kind of thing you notice a week
    // later (§7.2).
    const fill = <K extends "display_name">(
      key: K,
      value: string | null | undefined,
    ) => {
      if (value === undefined || value === null || value === "") return;
      if (!overwrite && model[key] !== null && model[key] !== "") return;
      patch[key] = value;
    };
    fill("display_name", batch.model.display_name);
    // `notes` are yours alone: ingest never writes them, whatever a batch
    // says (amended §7.2).
    // The family is not a matter of taste. When the source names the base
    // model it was trained on, that is a better answer than a header guess or
    // an earlier pick, so it replaces them; when it does not know, whatever
    // the app has stays (§7.2).
    if (batch.model.family) patch.family = batch.model.family;

    const tags = batch.model.tags ?? [];
    if (tags.length > 0 && (overwrite || model.tags.length === 0)) {
      patch.tags = tags;
    }
    const triggers = batch.model.trigger_words ?? [];
    if (
      triggers.length > 0 && (overwrite || model.trigger_words.length === 0)
    ) {
      patch.trigger_words = triggers;
    }
    // The source record is a cached copy of somebody else's document, not a
    // field anyone edits, so a re-fetch replaces it whole either way (§5.5).
    if (batch.civitai) patch.civitai = batch.civitai;

    if (Object.keys(patch).length > 0) {
      updateModelMeta(this.#db, hash, patch);
    }
    await this.#writeMeta(hash, batch);
    await this.#importSamples(dir, batch, hash);
  }

  /**
   * The raw upstream response, beside the model's other metadata. §8.1 says a
   * model's Civitai data lives in `models-meta/<hash>/` *and* the DB, and this
   * is the half a rebuild could read back.
   */
  async #writeMeta(hash: string, batch: ImportBatch): Promise<void> {
    if (!batch.civitai && !batch.source) return;
    const dir = join(this.#paths.modelsMeta, hash);
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      join(dir, "civitai.json"),
      `${
        JSON.stringify(
          { source: batch.source ?? null, ...batch.civitai },
          null,
          2,
        )
      }\n`,
    );
  }

  async #importSamples(
    dir: string,
    batch: ImportBatch,
    hash: string,
  ): Promise<void> {
    if (this.#samples === undefined) return;
    // The batch's order is the order to show them in — the model's own
    // showcase, then its gallery (§4.3) — and the strip lists newest first,
    // so each one is dated a millisecond before the one ahead of it. The
    // first is still imported first and so has the lowest id, which is what
    // "its first sample" reads for the thumbnail.
    const base = this.#now();
    const written = new Set<string>();
    for (const [index, entry] of (batch.samples ?? []).entries()) {
      const source = toMediaSource(entry.source, this.#now());
      const url = source?.url ?? null;
      // What makes re-running the CLI free: the same image is one sample,
      // however many times it is fetched (§7.2) — unless the batch was told
      // to replace the model's samples, when the new copy takes its place.
      let replaced: string[] = [];
      if (url !== null && sampleSourceExists(this.#db, hash, url)) {
        if (batch.overwrite_samples !== true) continue;
        replaced = sampleIdsBySource(this.#db, hash, url);
      }

      let bytes: Uint8Array;
      try {
        bytes = await Deno.readFile(join(dir, entry.file));
      } catch (cause) {
        // One unreadable image does not fail a batch: the metadata is worth
        // more than the picture, and the batch is deleted either way.
        logError(
          `import: ${entry.file} is missing from its batch (${
            cause instanceof Error ? cause.message : cause
          })`,
        );
        continue;
      }
      // The same file under another link — reposted, or listed twice — is
      // still one sample (§8.3): skipped, or replaced like a link would be.
      // Never one this batch has just written: that would only swap a
      // batch's own copies.
      const same = await this.#samples.duplicateOf(hash, bytes);
      if (same !== null && !replaced.includes(same.id)) {
        if (batch.overwrite_samples !== true || written.has(same.id)) continue;
        replaced.push(same.id);
      }
      // Removed only once the new bytes are in hand. A thumbnail that was the
      // old copy follows it to the new one rather than falling back.
      const thumb = getModel(this.#db, hash)?.thumb_path ?? null;
      let wasThumb = false;
      for (const id of replaced) {
        if ((await this.#samples.remove(id)).path === thumb) wasThumb = true;
      }
      const created = await this.#samples.import({
        modelHash: hash,
        bytes,
        filename: basename(entry.file),
        sourceUrl: url,
        source,
        raw: entry.raw ?? null,
        createdAt: base - index,
      });
      written.add(created.id);
      if (wasThumb) {
        updateModelMeta(this.#db, hash, { thumb_path: created.path });
      }
    }
  }

  // --------------------------------------------------------------- files

  /** Every batch waiting in `fetched/success/`. */
  async *#batches(): AsyncGenerator<string> {
    const from = this.#layout.fetched.success;
    let entries: Deno.DirEntry[];
    try {
      entries = [];
      for await (const entry of Deno.readDir(from)) entries.push(entry);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory || entry.name.startsWith(".")) continue;
      yield join(from, entry.name);
    }
  }

  /**
   * An applied batch's `model.json`, kept in `imported/success/` as the
   * record that it happened and what it said. The rest of the batch has
   * gone where it belongs — samples into the sample store, weights filed —
   * so what is left is dropped. A second import of the same model replaces
   * the first's record: it is the same question, answered again.
   */
  async #keep(dir: string, hash: string): Promise<void> {
    const into = join(this.#layout.imported.success, hash);
    const merged = await mergedRecord(
      join(into, "model.json"),
      join(dir, "model.json"),
    );
    await Deno.remove(into, { recursive: true }).catch(() => {});
    await Deno.mkdir(into, { recursive: true });
    if (merged === null) {
      await move(join(dir, "model.json"), join(into, "model.json"));
    } else {
      await Deno.writeTextFile(
        join(into, "model.json"),
        `${JSON.stringify(merged, null, 2)}\n`,
      );
    }
    await Deno.remove(dir, { recursive: true });
    // An earlier refusal of the same model has been answered now.
    await Deno.remove(join(this.#layout.imported.failure, hash), {
      recursive: true,
    }).catch(() => {});
  }

  async #read(dir: string): Promise<ImportBatch> {
    const path = join(dir, "model.json");
    let text: string;
    try {
      text = await Deno.readTextFile(path);
    } catch (cause) {
      throw new ImportError(
        cause instanceof Deno.errors.NotFound
          ? "no model.json in this batch"
          : `model.json: ${cause instanceof Error ? cause.message : cause}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw new ImportError(
        `model.json: invalid JSON: ${
          cause instanceof Error ? cause.message : cause
        }`,
      );
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw new ImportError("model.json: expected an object");
    }
    const batch = parsed as ImportBatch;
    // A newer writer is refused with a sentence rather than misread (§5.2).
    if (typeof batch.format !== "number" || batch.format > IMPORT_FORMAT) {
      throw new ImportError(
        `model.json: format ${batch.format} is newer than this build reads (${IMPORT_FORMAT})`,
      );
    }
    if (
      typeof batch.model !== "object" || batch.model === null ||
      typeof batch.model.sha256 !== "string" ||
      normalizeModelHash(batch.model.sha256).length !== 64
    ) {
      throw new ImportError("model.json: model.sha256 must be a sha256");
    }
    // The directory is named by the model it is about, and disagreeing with
    // its own contents is the one thing that cannot be recovered from.
    const named = basename(dir).toLowerCase();
    if (/^[0-9a-f]{64}$/.test(named)) {
      const claimed = normalizeModelHash(batch.model.sha256);
      if (named !== claimed) {
        throw new ImportError(
          `the folder is named ${named} but model.json says ${claimed}`,
        );
      }
    }
    return batch;
  }

  async #write(dir: string, batch: ImportBatch): Promise<void> {
    await Deno.writeTextFile(
      join(dir, "model.json"),
      `${JSON.stringify(batch, null, 2)}\n`,
    );
  }

  /**
   * A batch that throws goes to `imported/failure/`, whole, with the reason
   * beside it in `error.txt`, so one bad JSON cannot wedge every boot from
   * now on. Nothing ever retries it: it is yours to look at, fix and move
   * back, or delete — and while it is there, `forge models` leaves that
   * checksum alone unless told `--overwrite` (§3.2).
   */
  async #fail(dir: string, cause: unknown): Promise<void> {
    const message = cause instanceof Error ? cause.message : String(cause);
    logError(`import: ${basename(dir)} refused: ${message}`);
    const failed = join(this.#layout.imported.failure, basename(dir));
    try {
      await Deno.mkdir(this.#layout.imported.failure, { recursive: true });
      await Deno.remove(failed, { recursive: true }).catch(() => {});
      await Deno.rename(dir, failed);
      await Deno.writeTextFile(
        join(failed, "error.txt"),
        formatErrorNote({
          when: new Date(this.#now()).toISOString(),
          failure: "refused",
          message,
        }),
      );
    } catch (error) {
      logError(
        `import: could not set ${basename(dir)} aside: ${
          error instanceof Error ? error.message : error
        }`,
      );
    }
  }
}

/** A `source` block from a batch, with the fields the badge needs assured. */
export function toMediaSource(
  value: Record<string, unknown> | null | undefined,
  now: number,
): MediaSource | null {
  if (!value || typeof value !== "object") return null;
  const kind = typeof value.kind === "string" ? value.kind : null;
  if (kind === null) return null;
  const label = typeof value.label === "string" ? value.label : kind;
  return {
    ...value,
    kind,
    label,
    url: typeof value.url === "string" ? value.url : null,
    imported_at: typeof value.imported_at === "string"
      ? value.imported_at
      : `${new Date(now).toISOString().slice(0, 19)}Z`,
  };
}

/** Rename where the filesystem allows it, copy where it does not. */
async function move(from: string, to: string): Promise<void> {
  try {
    await Deno.rename(from, to);
  } catch {
    await Deno.copyFile(from, to);
    await Deno.remove(from).catch(() => {});
  }
}

/**
 * The record a later batch leaves when the model already had one: the new
 * batch, with the samples and weights the old record listed and the new one
 * does not. A batch that only filled in what was missing (DESIGN-DOWNLOAD-
 * QUEUE §3) carries just the new samples, and the record is what `forge
 * models` counts the next time — it must still list the earlier ones. Null
 * when there was no earlier record to merge.
 */
async function mergedRecord(
  earlierPath: string,
  newerPath: string,
): Promise<ImportBatch | null> {
  let earlier: ImportBatch;
  let newer: ImportBatch;
  try {
    earlier = JSON.parse(await Deno.readTextFile(earlierPath));
    newer = JSON.parse(await Deno.readTextFile(newerPath));
  } catch {
    return null;
  }
  if (typeof earlier !== "object" || earlier === null) return null;
  const urlOf = (sample: ImportSample) =>
    typeof sample.source?.url === "string" ? sample.source.url : null;
  const have = new Set((newer.samples ?? []).map(urlOf).filter(Boolean));
  const older = (earlier.samples ?? []).filter((sample) => {
    const url = urlOf(sample);
    return url !== null && !have.has(url);
  });
  const merged: ImportBatch = { ...newer };
  if (older.length > 0) merged.samples = [...older, ...(newer.samples ?? [])];
  if (!newer.files?.length && earlier.files?.length) {
    merged.files = earlier.files;
  }
  return merged;
}
