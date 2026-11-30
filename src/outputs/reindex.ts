import type { Database } from "../db/sqlite.ts";
import { extname, join } from "@std/path";
import { type DataPaths, storedOutputPath } from "../config/paths.ts";
import {
  allOutputIds,
  deleteOutputRow,
  forgetFileMigration,
  insertOutput,
  insertOutputModels,
  insertRebuiltJob,
  jobExists,
  knownMediaPaths,
  type OutputRow,
  rebuildOutputsFts,
  refreshModelUsage,
  setOutputPixelHash,
  type SidecarModelRef,
} from "../db/queries.ts";
import { promptText, toneText } from "../jobs/completion.ts";
import type { MediaSource, Origin, TemplateRef } from "../db/queries.ts";
import { pixelHash, readPngSize } from "../jobs/png.ts";
import { parseSidecar, type Sidecar } from "../jobs/sidecar.ts";
import { sha256Hex } from "../workflows/hash.ts";
import { pruneThumbnails, THUMBNAIL_MIGRATION } from "../media/thumbnail.ts";

/**
 * The sidecar's `origin` block (§6.2), as the row holds it.
 *
 * A sidecar written before the block existed has none, and that stays
 * unknown: the run was not made by anything we can now name, and filling it
 * in as `ui` would be inventing a fact a rebuild is supposed to recover.
 */
function originOf(sidecar: Sidecar): Origin | null {
  const origin = sidecar.origin;
  if (!origin || typeof origin !== "object") return null;
  const text = (value: unknown) => typeof value === "string" ? value : null;
  const row = {
    source: text(origin.source),
    project: text(origin.project),
    note: text(origin.note),
  };
  return row.source === null && row.project === null && row.note === null
    ? null
    : row;
}

/**
 * The sidecar's `template` block (§4.8, §6.2), as the row holds it. Absent
 * or malformed reads as none: nothing a rebuild can recover was recorded.
 */
function templateOf(sidecar: Sidecar): TemplateRef | null {
  const template = sidecar.template;
  if (!template || typeof template !== "object") return null;
  if (typeof template.id !== "string" || template.id.length === 0) return null;
  return {
    id: template.id,
    name: typeof template.name === "string" ? template.name : template.id,
  };
}

/**
 * The sidecar's `source` block (DESIGN-MODEL-IMPORT §5.4), as the row holds
 * it. Rebuilding this from the file is the whole reason the block is in the
 * sidecar rather than only in a column: a `reindex` that dropped "this came
 * from SwarmUI" would be a `reindex` that loses data.
 */
function sourceOf(sidecar: Sidecar): MediaSource | null {
  const text = (value: unknown) => typeof value === "string" ? value : null;
  const source = sidecar.source;
  if (!source || typeof source !== "object") return null;
  const kind = text(source.kind);
  const label = text(source.label);
  if (kind === null || label === null) return null;
  return {
    ...source,
    kind,
    label,
    url: text(source.url),
    imported_at: text(source.imported_at),
  };
}
import type { ApiGraph, Manifest } from "../workflows/types.ts";

/**
 * `deno task reindex` (§7): the database is a derived index, so it can be
 * thrown away and rebuilt from the files and sidecars on disk. Sidecars are
 * the source of truth; anything a sidecar cannot know (a ComfyUI prompt id,
 * per-node progress) stays null.
 */

export interface ReindexResult {
  sidecars: number;
  outputs: number;
  jobs_created: number;
  output_models: number;
  /** Rows whose files are no longer on disk. */
  removed: string[];
  /** Thumbnails whose media no row names any more (§3.2). */
  thumbnails_removed: number;
  errors: { path: string; message: string }[];
}

export interface ReindexOptions {
  db: Database;
  paths: DataPaths;
  /**
   * Fills in the hashes a sidecar could not know, by name (§8.1). Without it
   * only sidecars that already carry hashes produce `output_models` rows.
   */
  resolveModels?: (models: SidecarModelRef[]) => SidecarModelRef[];
  /**
   * The workflow a sidecar names, for the two columns that are read out of
   * the params rather than stored in the file: which param is the prompt, and
   * which one holds the tone (§4.2, §11.5). Without it both fall back to what
   * a sidecar alone can say, which is the older guess — a rebuild then leaves
   * every tone line blank until the workflow is available again.
   */
  manifestFor?: (workflowId: string | null) => Manifest | null;
  /** Report progress while walking a large outputs tree. */
  onProgress?: (done: number) => void;
}

export async function* sidecarFiles(
  root: string,
): AsyncGenerator<string> {
  let entries: Deno.DirEntry[];
  try {
    entries = [];
    for await (const entry of Deno.readDir(root)) entries.push(entry);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  // Sorted so a rebuild is deterministic, and so days come out in order.
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory) {
      yield* sidecarFiles(path);
    } else if (entry.isFile && extname(entry.name) === ".json") {
      yield path;
    }
  }
}

function sidecarCreatedAt(sidecar: Sidecar): number {
  const parsed = Date.parse(sidecar.created_at);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Rebuild `outputs`, `output_models` and the missing `jobs` rows from every
 * sidecar under `outputs/`.
 */
export async function reindex(options: ReindexOptions): Promise<ReindexResult> {
  const { db, paths } = options;
  const result: ReindexResult = {
    sidecars: 0,
    outputs: 0,
    jobs_created: 0,
    output_models: 0,
    removed: [],
    thumbnails_removed: 0,
    errors: [],
  };
  const seen = new Set<string>();

  for await (const sidecarPath of sidecarFiles(paths.outputs)) {
    const relativeSidecar = storedOutputPath(paths, sidecarPath);
    let sidecar: Sidecar;
    try {
      sidecar = parseSidecar(
        await Deno.readTextFile(sidecarPath),
        relativeSidecar,
      );
    } catch (cause) {
      result.errors.push({
        path: relativeSidecar,
        message: cause instanceof Error ? cause.message : String(cause),
      });
      continue;
    }
    result.sidecars++;
    const createdAt = sidecarCreatedAt(sidecar);
    const dir = join(sidecarPath, "..");
    const manifest = options.manifestFor?.(sidecar.workflow?.id ?? null) ??
      null;

    for (const [index, output] of sidecar.outputs.entries()) {
      const id = `${sidecar.job_id}-${index}`;
      const mediaPath = join(dir, output.file);
      let bytes: Uint8Array;
      try {
        bytes = await Deno.readFile(mediaPath);
      } catch (cause) {
        result.errors.push({
          path: `${relativeSidecar} → ${output.file}`,
          message: cause instanceof Deno.errors.NotFound
            ? "the file named in the sidecar is missing"
            : cause instanceof Error
            ? cause.message
            : String(cause),
        });
        continue;
      }

      let width = typeof output.width === "number" ? output.width : null;
      let height = typeof output.height === "number" ? output.height : null;
      if (extname(output.file).toLowerCase() === ".png") {
        try {
          // The file itself outranks the sidecar for its own dimensions.
          const size = readPngSize(bytes);
          width = size.width;
          height = size.height;
        } catch {
          // Keep whatever the sidecar claimed.
        }
      }

      const row: OutputRow = {
        id,
        job_id: sidecar.job_id,
        path: storedOutputPath(paths, mediaPath),
        sidecar_path: relativeSidecar,
        kind: output.kind,
        width,
        height,
        duration_ms: typeof output.duration_ms === "number"
          ? output.duration_ms
          : null,
        // Hashed from the bytes on disk, exactly as the pipeline does.
        sha256: await sha256Hex(bytes),
        workflow_id: sidecar.workflow?.id ?? null,
        workflow_hash: sidecar.workflow?.hash ?? null,
        family: sidecar.workflow?.family ?? null,
        prompt: promptText(manifest, sidecar.params),
        tone: toneText(manifest, sidecar.params),
        origin: originOf(sidecar),
        source: sourceOf(sidecar),
        // The note a person wrote about this frame, which is in the sidecar
        // precisely so that this pass brings it back (§6.2).
        notes: typeof output.notes === "string" && output.notes.length > 0
          ? output.notes
          : null,
        params: sidecar.params,
        deleted_at: null,
        created_at: createdAt,
        template: templateOf(sidecar),
      };
      // A rebuild replaces whatever was there before.
      deleteOutputRow(db, id);
      insertOutput(db, row);
      // A cache of the file, recomputed from it like the sha256 above (§9).
      if (row.kind === "image") {
        setOutputPixelHash(db, id, (await pixelHash(bytes)) ?? "");
      }
      const models = options.resolveModels?.(sidecar.models) ?? sidecar.models;
      result.output_models += insertOutputModels(db, id, models);
      result.outputs++;
      seen.add(id);
      options.onProgress?.(result.outputs);
    }

    if (!jobExists(db, sidecar.job_id) && seen.size > 0) {
      insertRebuiltJob(db, {
        id: sidecar.job_id,
        origin: originOf(sidecar),
        template: templateOf(sidecar),
        workflow_id: sidecar.workflow?.id ?? null,
        workflow_hash: sidecar.workflow?.hash ?? null,
        params: sidecar.params,
        api_graph: (sidecar.api_graph ?? {}) as ApiGraph,
        created_at: createdAt,
        total_ms: typeof sidecar.timing?.total_ms === "number"
          ? sidecar.timing.total_ms
          : 0,
      });
      result.jobs_created++;
    }
  }

  // Rows the files no longer back: the index follows the disk, not the reverse.
  for (const id of allOutputIds(db)) {
    if (seen.has(id)) continue;
    deleteOutputRow(db, id);
    result.removed.push(id);
  }

  rebuildOutputsFts(db);
  // Reindex can bring in outputs from before thumbnails, or from another
  // install; the next boot's thumbnail migration checks them all again and
  // draws what is missing (§3.2).
  forgetFileMigration(db, THUMBNAIL_MIGRATION);
  // And the thumbnails of rows it just dropped — media deleted outside the
  // app — go too; nothing else would ever remove them. An output deleted in
  // the last day keeps its own: its undo window may still be open.
  result.thumbnails_removed = await pruneThumbnails(
    paths,
    knownMediaPaths(db, Date.now() - 24 * 60 * 60 * 1000),
  );
  // `output_count` and `last_used_at` are derived from what was just rebuilt.
  refreshModelUsage(db);
  return result;
}
