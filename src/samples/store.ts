import type { LinkedGeneration } from "../models/match.ts";
import type { Database } from "../db/sqlite.ts";
import { extname, join } from "@std/path";
import { ulid } from "@std/ulid";
import { type DataPaths, diskPath } from "../config/paths.ts";
import {
  allSampleFiles,
  clearThumbPath,
  deleteSampleRow,
  fileMigrationDone,
  getModel,
  getSample,
  insertSample,
  listSamples,
  markFileMigrationDone,
  type MediaSource,
  normalizeModelHash,
  type OutputRow,
  sampleIdByContent,
  type SampleRow,
  samplesWithoutSha256,
  setSampleSha256,
  updateModelMeta,
} from "../db/queries.ts";
import { M4A_BRANDS } from "../inputs/probe.ts";
import { hashFileStreaming } from "../models/hasher.ts";
import { sha256Hex } from "../workflows/hash.ts";
import { logError } from "../log.ts";
import { readPngSize } from "../jobs/png.ts";
import {
  buildSidecar,
  parseSidecar,
  serializeSidecar,
  type Sidecar,
  SidecarError,
  type SidecarOutput,
} from "../jobs/sidecar.ts";
import { mediaUrl } from "../outputs/store.ts";
import { removeThumbnail, writeThumbnail } from "../media/thumbnail.ts";
import {
  type Generation,
  generationFromSidecar,
  type InfotextFields,
  type InfotextFormat,
  NO_INFOTEXT,
  orFromFile,
  rereadInfotext,
} from "../media/infotext.ts";

/**
 * Samples (§8.3): media that shows what a model does, whether or not this app
 * made it. They live in `samples/<model_hash>/` beside a sidecar in the §6.2
 * schema, so **Reuse Parameters works on a sample** exactly as it does on an
 * output — for the ones that came from an output. A dropped file has nothing
 * to reuse: `params: {}`, `workflow: null`, and no Edit in Generate.
 */

export class SampleError extends Error {
  override readonly name = "SampleError";
}

export class SampleNotFoundError extends Error {
  override readonly name = "SampleNotFoundError";
  constructor(id: string) {
    super(`no sample "${id}"`);
  }
}

/**
 * A sidecar's `raw`, with its fields read again from the blob they came from
 * where this build can: a sample imported before the parser learned
 * something then shows it too.
 */
function readRaw(value: unknown): SampleRaw | null {
  if (typeof value !== "object" || value === null) return null;
  const { format, fields } = value as Record<string, unknown>;
  if (typeof format !== "string" || format === "unknown") return null;
  return {
    format: format as InfotextFormat,
    fields: rereadInfotext(value as Record<string, unknown>)?.fields ??
      (typeof fields === "object" && fields !== null
        ? fields as InfotextFields
        : {}),
  };
}

/** The sidecar's own params when it has them, or else what `raw` holds. */
function readGeneration(
  sidecar: Sidecar,
  raw: SampleRaw | null,
): Generation | null {
  if (Object.keys(sidecar.params).length > 0) {
    return generationFromSidecar(sidecar);
  }
  if (raw === null) return null;
  if (raw.format === "forgeui-sidecar") {
    try {
      const { source } = sidecar.raw as { source: unknown };
      return generationFromSidecar(parseSidecar(JSON.stringify(source)));
    } catch { /* the fields alone, then */ }
  }
  return Object.keys(raw.fields).length === 0
    ? null
    : { from: raw.format, ...raw.fields };
}

/** Civitai import arrives in Phase 3; the route says so rather than pretending. */
export class NotImplementedError extends Error {
  override readonly name = "NotImplementedError";
}

/**
 * A sample's generation data as the API hands it out (§8.3,
 * DESIGN-MODEL-IMPORT §5.3): the format and the normalised fields. The
 * untouched blob they were read from stays in the sidecar — it can be a whole
 * ComfyUI graph, and nothing on screen reads it.
 */
export interface SampleRaw {
  format: InfotextFormat;
  fields: InfotextFields;
}

export interface SampleView extends SampleRow {
  media_url: string;
  /** What made it, when the sample came with that; null otherwise. */
  raw: SampleRaw | null;
  /**
   * The same, in one shape wherever the sample came from (§8.3): a
   * promotion's params, or an import's `raw`. Null when nothing is known.
   * The models it names are linked to the library's as it is now.
   */
  generation: LinkedGeneration | null;
  /**
   * True when the sample carries a generation to reuse — a promotion. A
   * dropped file has empty params and offers no Edit in Generate (§8.3).
   */
  reusable: boolean;
}

interface Sniffed {
  kind: "image" | "video";
  ext: string;
}

/** HEIF brands a browser cannot show: HEVC pictures, as iPhones save them. */
const HEIC_BRANDS = new Set([
  "heic",
  "heix",
  "heim",
  "heis",
  "hevc",
  "hevx",
  "hevm",
  "hevs",
  "mif1",
  "msf1",
]);

/** What a QuickTime file from before `ftyp` opens with. */
const QUICKTIME_ATOMS = new Set(["moov", "mdat", "wide", "free", "skip"]);

/** An ISO-BMFF file's brands, the major one first, from its `ftyp` box. */
function isoBrands(bytes: Uint8Array): string[] {
  const latin1 = new TextDecoder("latin1");
  const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .getUint32(0);
  const brands = [latin1.decode(bytes.subarray(8, 12))];
  // The four bytes after the major brand are its version, not a brand.
  for (let at = 16; at + 4 <= Math.min(size, bytes.length, 256); at += 4) {
    brands.push(latin1.decode(bytes.subarray(at, at + 4)));
  }
  return brands;
}

/**
 * What the bytes say they are, and nothing else: a name is hearsay, and an
 * empty file called `.png` is not a picture (§8.3).
 */
export function sniffMedia(bytes: Uint8Array, filename: string): Sniffed {
  const starts = (...signature: number[]) =>
    signature.every((byte, i) => bytes[i] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return { kind: "image", ext: ".png" };
  if (starts(0xff, 0xd8, 0xff)) return { kind: "image", ext: ".jpg" };
  if (starts(0x47, 0x49, 0x46, 0x38)) return { kind: "image", ext: ".gif" };
  if (starts(0x52, 0x49, 0x46, 0x46)) {
    const tag = new TextDecoder("latin1").decode(bytes.subarray(8, 12));
    if (tag === "WEBP") return { kind: "image", ext: ".webp" };
  }
  const box = new TextDecoder("latin1").decode(bytes.subarray(4, 8));
  if (box === "ftyp") {
    // One container for video, sound and pictures; the brands tell them apart.
    const brands = isoBrands(bytes);
    const major = brands[0]!;
    if (M4A_BRANDS.has(major)) {
      throw new SampleError(
        `"${filename}" is sound; a sample is an image or a video`,
      );
    }
    const still = HEIC_BRANDS.has(major);
    // `mif1` is any HEIF picture: the codec is among the compatible brands.
    if (
      major === "avif" || major === "avis" ||
      (still && (brands.includes("avif") || brands.includes("avis")))
    ) {
      return { kind: "image", ext: ".avif" };
    }
    if (still) {
      throw new SampleError(
        `"${filename}" is a HEIC picture, which browsers cannot show; ` +
          `convert it to JPEG or PNG first`,
      );
    }
    return { kind: "video", ext: ".mp4" };
  }
  if (QUICKTIME_ATOMS.has(box)) return { kind: "video", ext: ".mov" };
  if (starts(0x1a, 0x45, 0xdf, 0xa3)) return { kind: "video", ext: ".webm" };
  throw new SampleError(
    `"${filename}" is not an image or a video the app can show`,
  );
}

/** A sample, and whether this call is what made it. */
export interface RecordedSample {
  sample: SampleView;
  created: boolean;
}

export interface ImportSampleInput {
  modelHash: string;
  bytes: Uint8Array;
  filename: string;
  /** Where it came from, when that is known (DESIGN-MODEL-IMPORT §5.4). */
  sourceUrl?: string | null;
  /**
   * The provenance block the sidecar carries and the badge reads. Set by
   * ingest; a file dropped on the model page has none.
   */
  source?: MediaSource | null;
  /** Unmapped generation data, stored as `raw` and never interpreted (§8.3). */
  raw?: unknown;
  /**
   * When it was made, in ms; now unless said. The model page lists samples
   * newest first, so an import that wants its own order says so with this
   * (DESIGN-MODEL-IMPORT §7.2).
   */
  createdAt?: number;
}

/** What a sample's sidecar says about how it was made. */
interface MadeWith {
  raw: SampleRaw | null;
  generation: Generation | null;
}

/** Points out the library's models in what made a sample. */
export type GenerationLinker = (generation: Generation) => LinkedGeneration;

/** `file_migrations` row for {@link SampleStore.migrateGeneration}. */
const GENERATION_MIGRATION = "sample-generation-1";

export class SampleStore {
  #db: Database;
  #paths: DataPaths;
  #now: () => number;
  /**
   * What made each sample, by its id. A sidecar changes only in
   * {@link rereadGeneration}, which drops the entry, so once read it stands.
   */
  #made = new Map<string, MadeWith>();
  /** The library's, once there is one: it is made after this store. */
  #linker: () => GenerationLinker = () => (generation) => generation;

  constructor(options: {
    db: Database;
    paths: DataPaths;
    now?: () => number;
  }) {
    this.#db = options.db;
    this.#paths = options.paths;
    this.#now = options.now ?? Date.now;
  }

  /**
   * How to find a sample's models in the library. Asked for once per call
   * here, so that a page of samples reads the library once.
   */
  linkModelsWith(linker: () => GenerationLinker): void {
    this.#linker = linker;
  }

  list(modelHash: string): SampleView[] {
    const rows = listSamples(this.#db, normalizeModelHash(modelHash));
    if (rows.length === 0) return [];
    const linker = this.#linker();
    return rows.map((row) => this.view(row, linker));
  }

  get(id: string): SampleView | null {
    const row = getSample(this.#db, id);
    return row ? this.view(row) : null;
  }

  require(id: string): SampleView {
    const view = this.get(id);
    if (!view) throw new SampleNotFoundError(id);
    return view;
  }

  view(row: SampleRow, linker = this.#linker()): SampleView {
    const { raw, generation } = this.#madeWith(row);
    return {
      ...row,
      media_url: mediaUrl(row.path),
      raw,
      generation: generation && linker(generation),
      reusable: row.params !== null && Object.keys(row.params).length > 0,
    };
  }

  /**
   * The model's sample with exactly these bytes, if it has one. The same
   * file is one sample, however many ways it arrived (§8.3).
   */
  async duplicateOf(
    modelHash: string,
    bytes: Uint8Array,
  ): Promise<SampleView | null> {
    const id = sampleIdByContent(
      this.#db,
      normalizeModelHash(modelHash),
      await sha256Hex(bytes),
    );
    return id === null ? null : this.get(id);
  }

  /**
   * Drop a file onto the model page: bytes in, sample out (§8.3). Bytes the
   * model already has a sample of give back that sample, and write nothing.
   */
  async import(input: ImportSampleInput): Promise<SampleView> {
    return (await this.add(input)).sample;
  }

  /** {@link import}, saying whether the sample is new or was there already. */
  async add(input: ImportSampleInput): Promise<RecordedSample> {
    const modelHash = this.#requireModel(input.modelHash);
    const sha256 = await sha256Hex(input.bytes);
    const existing = sampleIdByContent(this.#db, modelHash, sha256);
    if (existing !== null) {
      return { sample: this.require(existing), created: false };
    }
    const { kind, ext } = sniffMedia(input.bytes, input.filename);
    const id = ulid();
    const { dir, relativeDir } = await this.#folder(modelHash);
    const file = `${id}${ext}`;
    await Deno.writeFile(join(dir, file), input.bytes);

    const output: SidecarOutput = { file, kind };
    if (ext === ".png") {
      try {
        const size = readPngSize(input.bytes);
        output.width = size.width;
        output.height = size.height;
      } catch {
        // A file we cannot measure is still a sample.
      }
    }
    const createdAt = input.createdAt ?? this.#now();
    const sidecar = buildSidecar({
      job_id: id,
      created_at: new Date(createdAt),
      workflow: null,
      params: {},
      models: [{
        role: "model",
        name: this.#modelName(modelHash),
        hash: modelHash,
      }],
      api_graph: null,
      outputs: [output],
      source: input.source ?? null,
      raw: input.raw ?? null,
    });
    return this.#record({
      id,
      modelHash,
      relativeDir,
      dir,
      file,
      kind,
      sidecar,
      params: null,
      sourceUrl: input.sourceUrl ?? null,
      source: input.source ?? null,
      createdAt,
      sha256,
    });
  }

  /**
   * Promote to sample (§8.3): one sample per checked model, each a hard link
   * to the output's media — one copy of the bytes, however many models used
   * it — beside a copy of the output's sidecar.
   */
  async promote(
    output: OutputRow,
    modelHashes: string[],
  ): Promise<SampleView[]> {
    if (modelHashes.length === 0) {
      throw new SampleError("promote needs at least one model hash");
    }
    const source = diskPath(this.#paths, output.path);
    const sidecarText = await Deno.readTextFile(
      diskPath(this.#paths, output.sidecar_path),
    );
    const sha256 = await hashFileStreaming(source);
    const created: SampleView[] = [];
    for (const raw of modelHashes) {
      const modelHash = this.#requireModel(raw);
      // Promoted to this model already: that sample, not a second one.
      const existing = sampleIdByContent(this.#db, modelHash, sha256);
      if (existing !== null) {
        created.push(this.require(existing));
        continue;
      }
      const id = ulid();
      const ext = extname(output.path) || ".png";
      const { dir, relativeDir } = await this.#folder(modelHash);
      const file = `${id}${ext}`;
      await link(source, join(dir, file));

      // A full copy of the output's record, pointed at the file beside it and
      // certain of the hash it was promoted for.
      const sidecar = parseSidecar(sidecarText, output.sidecar_path);
      const promoted: Sidecar = {
        ...sidecar,
        models: sidecar.models.map((model) =>
          model.hash === null && model.name === this.#modelName(modelHash)
            ? { ...model, hash: modelHash }
            : model
        ),
        outputs: [{
          ...(sidecar.outputs.find((entry) =>
            output.path.endsWith(`/${entry.file}`)
          ) ?? sidecar.outputs[0] ?? { file, kind: output.kind as "image" }),
          file,
        }],
      };
      created.push(
        (await this.#record({
          id,
          modelHash,
          relativeDir,
          dir,
          file,
          kind: output.kind,
          sidecar: promoted,
          params: sidecar.params,
          sourceUrl: null,
          // A promotion came out of this app; only an import has a source.
          source: null,
          sha256,
        })).sample,
      );
    }
    return created;
  }

  /**
   * Remove the sample and its files. The output it was promoted from is
   * untouched: the hard link means deleting one name never takes the bytes
   * out from under the other.
   */
  async remove(id: string): Promise<SampleView> {
    const sample = this.require(id);
    await removeFile(diskPath(this.#paths, sample.path));
    await removeFile(diskPath(this.#paths, sample.sidecar_path));
    await removeThumbnail(this.#paths, sample.path);
    clearThumbPath(this.#db, sample.path);
    deleteSampleRow(this.#db, id);
    return sample;
  }

  async #record(input: {
    id: string;
    modelHash: string;
    relativeDir: string;
    dir: string;
    file: string;
    kind: string;
    sidecar: Sidecar;
    params: Record<string, unknown> | null;
    sourceUrl: string | null;
    source: MediaSource | null;
    createdAt?: number;
    sha256: string;
  }): Promise<RecordedSample> {
    const sidecarName = `${input.id}.json`;
    await Deno.writeTextFile(
      join(input.dir, sidecarName),
      serializeSidecar(input.sidecar),
    );
    const row: SampleRow = {
      id: input.id,
      model_hash: input.modelHash,
      path: `${input.relativeDir}/${input.file}`,
      sidecar_path: `${input.relativeDir}/${sidecarName}`,
      kind: input.kind,
      source_url: input.sourceUrl,
      source: input.source,
      params: input.params,
      created_at: input.createdAt ?? this.#now(),
    };
    try {
      insertSample(this.#db, row, input.sha256);
    } catch (cause) {
      // Without its row the sample does not exist, so neither may its files.
      await removeFile(join(input.dir, input.file));
      await removeFile(join(input.dir, sidecarName));
      // The same bytes arrived twice at once and the other copy was first:
      // that is the sample (§8.3), as if this one had come a moment later.
      const first = sampleIdByContent(this.#db, input.modelHash, input.sha256);
      if (first === null) throw cause;
      return { sample: this.require(first), created: false };
    }
    // A sample is drawn in a grid too (§3.2); best-effort, like an output's.
    await writeThumbnail(this.#paths, row.path);
    return { sample: this.view(row), created: true };
  }

  #backfill: Promise<{ hashed: number; merged: number }> | null = null;

  /**
   * Hash the samples written before samples were hashed (migration 12), and
   * merge the ones that turn out to be the same file of the same model: the
   * earliest is kept, the later copy removed, and a thumbnail that was the
   * later copy moves to the one kept. Callers share the pass in flight;
   * with nothing left unhashed a pass is one query. Ingest waits for it, so
   * a new batch is checked against every sample there is.
   */
  backfillContentHashes(): Promise<{ hashed: number; merged: number }> {
    this.#backfill ??= this.#runBackfill().finally(() => {
      this.#backfill = null;
    });
    return this.#backfill;
  }

  async #runBackfill(): Promise<{ hashed: number; merged: number }> {
    let hashed = 0;
    let merged = 0;
    for (const row of samplesWithoutSha256(this.#db)) {
      let sha256: string;
      try {
        sha256 = await hashFileStreaming(diskPath(this.#paths, row.path));
      } catch (cause) {
        // A sample whose file is gone stays unhashed; it duplicates nothing.
        if (!(cause instanceof Deno.errors.NotFound)) {
          logError(
            `samples: could not hash ${row.path} (${
              cause instanceof Error ? cause.message : cause
            })`,
          );
        }
        continue;
      }
      const kept = sampleIdByContent(this.#db, row.model_hash, sha256);
      if (kept !== null && kept !== row.id) {
        await this.#mergeInto(row.id, kept, row.model_hash);
        merged++;
        continue;
      }
      setSampleSha256(this.#db, row.id, sha256);
      hashed++;
    }
    return { hashed, merged };
  }

  /** Remove a duplicate, keeping the model's thumbnail on the copy kept. */
  async #mergeInto(
    duplicate: string,
    kept: string,
    modelHash: string,
  ): Promise<void> {
    const thumb = getModel(this.#db, modelHash)?.thumb_path ?? null;
    const removed = await this.remove(duplicate);
    if (thumb !== null && removed.path === thumb) {
      updateModelMeta(this.#db, modelHash, {
        thumb_path: this.require(kept).path,
      });
    }
  }

  /** What the sample's sidecar says made it, read once ({@link readRaw}). */
  #madeWith(row: SampleRow): MadeWith {
    const known = this.#made.get(row.id);
    if (known !== undefined) return known;
    let made: MadeWith = { raw: null, generation: null };
    try {
      const sidecar = parseSidecar(
        Deno.readTextFileSync(diskPath(this.#paths, row.sidecar_path)),
        row.sidecar_path,
      );
      const raw = readRaw(sidecar.raw);
      made = { raw, generation: readGeneration(sidecar, raw) };
    } catch {
      // A sample whose sidecar is gone or unreadable still shows its picture.
    }
    this.#made.set(row.id, made);
    return made;
  }

  /**
   * {@link rereadGeneration}, once per data dir. It is not marked done while
   * a file could not be read or written, so the next start tries again.
   */
  async migrateGeneration(): Promise<{ updated: number; failed: number }> {
    if (fileMigrationDone(this.#db, GENERATION_MIGRATION)) {
      return { updated: 0, failed: 0 };
    }
    const result = await this.rereadGeneration();
    if (result.failed === 0) {
      markFileMigrationDone(this.#db, GENERATION_MIGRATION, this.#now());
    }
    return result;
  }

  /**
   * Bring every sample's sidecar up to what this build can read (§8.3). One
   * with no generation data, or none worth the name, gets what its own file
   * carries, which nothing looked for when it was added; one that has some
   * gets its fields read again from the stored blob. A promotion has its params already.
   */
  async rereadGeneration(): Promise<{ updated: number; failed: number }> {
    let updated = 0;
    let failed = 0;
    for (const row of allSampleFiles(this.#db)) {
      try {
        const path = diskPath(this.#paths, row.sidecar_path);
        const sidecar = parseSidecar(
          await Deno.readTextFile(path),
          row.sidecar_path,
        );
        if (Object.keys(sidecar.params).length > 0) continue;
        const raw = await this.#reread(sidecar.raw, row);
        if (
          raw === null || JSON.stringify(raw) === JSON.stringify(sidecar.raw)
        ) continue;
        const temporary = `${path}.tmp`;
        await Deno.writeTextFile(
          temporary,
          serializeSidecar({ ...sidecar, raw }),
        );
        // Deleted while this was reading it: leave nothing behind.
        if (getSample(this.#db, row.id) === null) {
          await removeFile(temporary);
          continue;
        }
        await Deno.rename(temporary, path);
        this.#made.delete(row.id);
        updated++;
      } catch (cause) {
        // A sample whose files are gone has nothing to bring up to date.
        if (cause instanceof Deno.errors.NotFound) continue;
        // One whose sidecar is not a sidecar will not be one next time.
        if (!(cause instanceof SidecarError)) failed++;
        logError(
          `samples: could not reread ${row.path} (${
            cause instanceof Error ? cause.message : cause
          })`,
        );
      }
    }
    return { updated, failed };
  }

  /** The `raw` a sidecar should hold, or null to leave it as it is. */
  async #reread(
    raw: unknown,
    row: { kind: string; path: string },
  ): Promise<unknown> {
    const stored = typeof raw === "object" && raw !== null
      ? raw as Record<string, unknown>
      : {};
    const known = stored.format === undefined || stored.format === "unknown"
      ? NO_INFOTEXT
      : rereadInfotext(stored);
    if (known === null) return null;
    const found = row.kind === "image"
      ? orFromFile(
        known,
        await Deno.readFile(diskPath(this.#paths, row.path)),
      )
      : known;
    if (found.format === "unknown") return null;
    // Read from the same blob, only the fields are new.
    return found === known ? { ...stored, fields: found.fields } : found;
  }

  async #folder(
    modelHash: string,
  ): Promise<{ dir: string; relativeDir: string }> {
    const relativeDir = `samples/${modelHash}`;
    const dir = join(this.#paths.samples, modelHash);
    await Deno.mkdir(dir, { recursive: true });
    return { dir, relativeDir };
  }

  /** A sample belongs to a model, and a model is a hash that exists (§8.3). */
  #requireModel(hash: string): string {
    const normalized = normalizeModelHash(hash);
    if (!getModel(this.#db, normalized)) {
      throw new SampleNotFoundError(hash);
    }
    return normalized;
  }

  #modelName(hash: string): string {
    const model = getModel(this.#db, hash);
    if (!model) return hash;
    return model.path.split("/").pop() ?? model.path;
  }
}

/** One copy of the bytes; a filesystem that cannot link falls back to two. */
async function link(from: string, to: string): Promise<void> {
  try {
    await Deno.link(from, to);
  } catch (cause) {
    if (cause instanceof Deno.errors.AlreadyExists) throw cause;
    await Deno.copyFile(from, to);
  }
}

async function removeFile(path: string): Promise<void> {
  try {
    await Deno.remove(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}
