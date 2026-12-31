import type { Database } from "../db/sqlite.ts";
import { basename, extname } from "@std/path";
import { decodeBase64Url, encodeBase64Url } from "@std/encoding/base64url";
import type { DataPaths } from "../config/paths.ts";
import type { ConfigStore } from "../config/config.ts";
import {
  firstSamplePathByModel,
  getModel,
  getModelByPath,
  latestOutputPathByModel,
  listModelFiles,
  listModelProbes,
  listModels,
  type ModelMetaPatch,
  type ModelProbeRow,
  type ModelRow,
  normalizeModelHash,
  refreshModelUsage,
  sampleCountByModel,
  setModelPath,
  type SidecarModelRef,
  updateModelMeta,
  upsertModelProbe,
} from "../db/queries.ts";
import { mediaUrl } from "../outputs/store.ts";
import type {
  GenerationLinker,
  SampleStore,
  SampleView,
} from "../samples/store.ts";
import { linkGeneration, type MatchCandidate } from "./match.ts";
import type { WsHub } from "../http/ws.ts";
import type { TelemetryStore } from "../telemetry/store.ts";
import { classOf, KIND_FAMILIES } from "../config/defaults.ts";
import type { ModelClass, ModelThumbnail } from "../config/types.ts";
import { FAMILIES } from "../workflows/types.ts";
import { backfillOutputModels, SidecarModelIndex } from "./backfill.ts";
import { type HashingProgress, ModelHasher } from "./hasher.ts";
import { DETECTOR_VERSION, probeFamily } from "./probe.ts";
import { log, logError, seconds } from "../log.ts";
import { emptyCounts, ImportInbox, type IngestCounts } from "./import.ts";
import {
  ModelScanner,
  type RescanProgress,
  type ScannedModel,
} from "./scan.ts";

/**
 * The model library (§8.1): what is on disk, what has been hashed, and the
 * metadata the user hung off it. A model appears here as soon as it is
 * scanned — identified by `path` — and gains a hash, and with it an editable
 * identity, once the background hasher gets to it.
 */

export class ModelNotFoundError extends Error {
  override readonly name = "ModelNotFoundError";
  constructor(id: string) {
    super(`no model "${id}"`);
  }
}

/** Editing needs a hash, and the hash is not there yet (§8.1). */
export class ModelUnhashedError extends Error {
  override readonly name = "ModelUnhashedError";
  constructor(name: string) {
    super(`"${name}" is still being hashed; its metadata cannot be edited yet`);
  }
}

export interface ModelView {
  /** The hash, or `path:<base64url>` while the file has none. */
  id: string;
  hash: string | null;
  path: string;
  /** What a workflow binds to: the path relative to its model folder. */
  name: string;
  filename: string;
  kind: string;
  /** What the model is for, above the folder it came from (§3). */
  class: ModelClass;
  size: number;
  mtime: number | null;
  /**
   * When this file appeared here (§8.1): its creation time where the
   * filesystem reports one, its mtime otherwise. What the newest-first sort
   * reads; null only for a model whose file is gone and whose row never
   * recorded one.
   */
  added_at: number | null;
  display_name: string;
  family: string;
  /**
   * One or two sentences saying what the model is (§8.1): shown beside its
   * name in a listing. Not `notes`, which are what was learned using it.
   */
  summary: string | null;
  notes: string | null;
  tags: string[];
  thumb_path: string | null;
  /**
   * The ends of this model's strength sliders (§8.1). Always a number: what
   * the row holds is what the owner typed, and this is that or the default.
   */
  strength_min: number;
  strength_max: number;
  /** The chosen sample, else the most recent output, else nothing (§8.1). */
  thumb_url: string | null;
  output_count: number;
  /** Samples on its page (§8.3): what it does, as opposed to what it made. */
  sample_count: number;
  last_used_at: number | null;
  /**
   * Kept out of the Generate pickers (§8.1). The Models screen still lists
   * it, behind its own filter: something you cannot identify and might want
   * to delete later should be out of the way, not gone.
   */
  hidden: boolean;
  /**
   * What this model wants in a prompt (DESIGN-MODEL-IMPORT §5.5). Empty
   * until something fetches it; the model page shows it as a line you can
   * copy, above the source panel.
   */
  trigger_words: string[];
  /**
   * What Civitai knows about it, normalised (§5.5), or null where nobody has
   * fetched anything. The HTML halves are stripped unless the caller asked
   * for them — see `withHtml`.
   */
  source: ModelSource | null;
  /** True until the hash lands; the UI shows the `hashing` badge (§8.1). */
  hashing: boolean;
  /**
   * Why the hasher could not read this file, when it could not. A failed
   * read leaves no `models` row, and a model with no row is "hashing" — so
   * without this a file the hasher will never get through wears the badge
   * for ever and says nothing about why (§8.1).
   */
  hash_error: string | null;
  /** False when the row survives but the file is no longer on disk. */
  present: boolean;
  /**
   * Every file on disk with this content, the one `path` names first (§8.1).
   * Identical files are one model and one entry in a listing; this is where
   * the other copies are. Generation always uses `path` — a pick of any copy
   * is sent as that one. A file nobody has hashed yet is only itself, and a
   * model whose files have all gone has none.
   */
  files: ModelFileView[];
}

/** One copy of a model on disk (§8.1). */
export interface ModelFileView {
  path: string;
  /** What a workflow would bind to for this copy. */
  name: string;
  kind: string;
}

/**
 * The §5.5 source record as a caller sees it. The same shape the record has
 * on disk, minus the two `description_html` fields unless `?html=1` asked
 * for them: plain by default because an MCP asking "what is this LoRA and how
 * do I trigger it" wants the text, and serving markup by default would make
 * every caller strip tags — and some of them would do it wrong (§7.5).
 */
export type ModelSource = Record<string, unknown>;

/**
 * The record without its two `description_html` fields, which is what every
 * caller but the browser gets (§7.5). Dropped rather than emptied, so a
 * reader can tell "not asked for" from "there was none".
 */
export function withoutHtml<T extends { source: ModelSource | null }>(
  view: T,
): T {
  if (view.source === null) return view;
  const strip = (value: unknown) => {
    if (typeof value !== "object" || value === null) return value;
    const { description_html: _dropped, ...rest } = value as Record<
      string,
      unknown
    >;
    return rest;
  };
  return {
    ...view,
    source: {
      ...view.source,
      model: strip(view.source.model),
      version: strip(view.source.version),
    },
  };
}

/** The model page: the header, plus its Samples strip (§8.1, §8.3). */
export interface ModelDetail extends ModelView {
  samples: SampleView[];
}

export interface ModelListFilters {
  kind?: string;
  /** Every kind in the class; `diffusion` is the one picker's grab bag. */
  class?: ModelClass;
  family?: string;
  q?: string;
  /**
   * Tags, all of which a model must carry. `q` reaches tags too, but only
   * mixed in with names — asking for a tag and meaning it is a different
   * question, and one a name that happens to contain the word cannot answer.
   */
  tags?: string[];
  /**
   * Hidden models: `false` or absent lists only the visible ones, `true`
   * lists only the hidden. There is no "both" — the point of the filter is
   * to look at the pile you have set aside, or not to (§8.1).
   */
  hidden?: boolean;
  /**
   * How the list comes back (§8.1). `added` is newest first, which is what a
   * library you are still filling wants: the thing you just downloaded is the
   * thing you are looking for. `name` is the alphabetical order this screen
   * used to have and nothing else offers.
   */
  sort?: ModelSort;
}

/** §8.1's sort dropdown, spelled as the Gallery's is (§11.2). */
/** `POST /api/maintenance/rescan-models`, before its `progress` (§12). */
export interface RescanResult {
  models: number;
  queued: number;
  /**
   * Import batches this rescan is applying (DESIGN-MODEL-IMPORT §7.1), and
   * the samples in them. With nothing to hash they were applied before the
   * answer, and this is what landed; otherwise it is what is on disk to
   * apply once the hashing is done.
   */
  imports: { batches: number; samples: number };
}

export type ModelSort = "added" | "oldest" | "name";

export interface FamilyCount {
  family: string;
  models: number;
}

/**
 * How far a LoRA's strength sliders reach when nobody has said otherwise.
 * Wide enough for the ones that want to be pushed, and every LoRA that is
 * happy at 1 is unbothered by the room either side (§8.1).
 */
export const DEFAULT_STRENGTH_MIN = -2;
export const DEFAULT_STRENGTH_MAX = 2;

/**
 * Whether a file's header has to be read again. The file must be unchanged
 * *and* the cached answer must have come from the detector running now: a
 * family added since is a different answer to the same question, and a cache
 * that cannot tell those apart is why adding one changed nothing for models
 * already on disk — no rescan would ever look at them again (§6).
 */
export function needsProbe(
  seen: ModelProbeRow | undefined,
  model: Pick<ScannedModel, "size" | "mtime">,
): boolean {
  if (!seen) return true;
  if (seen.size !== model.size || seen.mtime !== model.mtime) return true;
  return seen.detector !== DETECTOR_VERSION;
}

/** Which folder kinds a sidecar's role is likely to have come from. */
const ROLE_KINDS: Record<string, string[]> = {
  checkpoint: ["checkpoints"],
  unet: ["unet", "diffusion_models", "checkpoints"],
  lora: ["loras"],
  vae: ["vae"],
  clip: ["clip", "text_encoders"],
};

export function pathId(path: string): string {
  return `path:${encodeBase64Url(new TextEncoder().encode(path))}`;
}

export function decodePathId(id: string): string | null {
  if (!id.startsWith("path:")) return null;
  try {
    return new TextDecoder().decode(decodeBase64Url(id.slice("path:".length)));
  } catch {
    return null;
  }
}

/** `thumb_sample_id` is resolved to a path here rather than by the caller. */
export interface ModelPatch extends ModelMetaPatch {
  thumb_sample_id?: string | null;
}

export interface ModelLibraryOptions {
  db: Database;
  paths: DataPaths;
  config: ConfigStore;
  hub: WsHub;
  /** The Samples strip and "Set as thumbnail" (§8.3). */
  samples?: SampleStore;
  /** The model-size report, written once per scan pass (§7.1). */
  telemetry?: TelemetryStore;
  scanner?: ModelScanner;
  /** The import folder (DESIGN-MODEL-IMPORT §7.1); tests inject their own. */
  inbox?: ImportInbox;
  now?: () => number;
}

export class ModelLibrary {
  readonly scanner: ModelScanner;
  readonly hasher: ModelHasher;
  /** What `forge models` left behind, and what became of it (§7.1). */
  readonly inbox: ImportInbox;
  #db: Database;
  #paths: DataPaths;
  #config: ConfigStore;
  #hub: WsHub;
  #samples?: SampleStore;
  #telemetry?: TelemetryStore;
  #index: SidecarModelIndex | null = null;
  #scanning: Promise<void> | null = null;
  #ingesting: Promise<void> | null = null;
  #imports: IngestCounts = emptyCounts();
  #probes = new Map<string, ModelProbeRow>();
  #now: () => number;
  /** Whether the last progress said the hasher was still going. */
  #hashingWas = false;

  constructor(options: ModelLibraryOptions) {
    this.#db = options.db;
    this.#paths = options.paths;
    this.#config = options.config;
    this.#hub = options.hub;
    this.#samples = options.samples;
    this.#samples?.linkModelsWith(() => this.#linker());
    this.#telemetry = options.telemetry;
    this.#now = options.now ?? Date.now;
    this.#probes = listModelProbes(options.db);
    this.scanner = options.scanner ??
      new ModelScanner(
        () => options.config.config,
        undefined,
        options.paths.downloads,
      );
    this.hasher = new ModelHasher({
      db: options.db,
      now: options.now,
      // What the last scan found is what is on disk, and it is already in
      // memory: no stat per file.
      isPresent: (path) => this.scanner.registry.has(path),
      onProgress: (progress) => this.#broadcastHashing(progress),
      onHashed: async ({ model, hash, fresh }) => {
        if (!fresh) return;
        await this.#backfill(model, hash);
      },
      onDrained: () => {
        // Phase B (§7.1): a batch dropped for a model that was still hashing
        // lands as soon as its hash does, without a second Rescan.
        this.#ingest().catch((error) => {
          logError(
            `import: the pass after hashing failed: ${
              error instanceof Error ? error.message : error
            }`,
          );
        });
      },
    });
    this.inbox = options.inbox ?? new ImportInbox({
      db: options.db,
      paths: options.paths,
      samples: options.samples,
      now: options.now,
    });
  }

  /**
   * Startup and Rescan: file whatever `forge models` downloaded, walk the
   * folders, then hash what is new — and apply the import batches once the
   * hashing has given their models an identity
   * (DESIGN-MODEL-IMPORT §7.1).
   */
  async rescan(
    options: { ingest?: boolean } = {},
  ): Promise<RescanResult> {
    // `import.ingest_on_boot: false` turns the boot pass off; an explicit
    // Rescan always ingests, because that is what the button is for.
    const ingest = options.ingest ?? true;
    if (this.#scanning) await this.#scanning;
    let finish = () => {};
    this.#scanning = new Promise((resolve) => {
      finish = resolve;
    });
    try {
      // Phase A, before the walk, so a downloaded model is one more file the
      // scan finds rather than something that waits for the next pass.
      if (ingest) this.#imports = await this.inbox.file();
      // What this pass is going to import: the batches Phase A did not
      // refuse, and the samples they carry. Phase B narrows it below when
      // it runs now.
      let imports = ingest
        ? {
          batches: this.#imports.found - this.#imports.failed,
          samples: this.#imports.samples,
        }
        : { batches: 0, samples: 0 };
      const result = await this.scanner.rescan((progress) =>
        this.#broadcastRescan(progress)
      );
      // Reading headers is cheap and its answer is what the pickers sort by,
      // so it happens before hashing rather than after it (§6).
      await this.#probe(result.models);
      this.#rehome();
      // A pass over new files may find sidecars to link, so the index the
      // last pass built is stale.
      this.#index = null;
      // What this pass added or lost, against what the last one saw (§7.1).
      // Probing first means the entries carry the family the headers named.
      this.#recordModelSizes();
      const queued = this.hasher.enqueue(result.models);
      this.hasher.start();
      log(
        `models: ${result.models.length} files across ${result.folders} folders in ${
          seconds(result.elapsed_ms)
        }${queued > 0 ? ` — hashing ${queued}` : ""}`,
      );
      // Phase B. With nothing queued the hashes are already in, so the batches
      // can be applied now; otherwise the hasher calls back when it drains and
      // a downloaded model gains its metadata a beat after it appears, which
      // is the behaviour §8.1 already describes for a file copied in by hand.
      if (ingest && queued === 0) {
        await this.#ingest();
        // Applied already, so what landed rather than what was waiting: a
        // batch for a model this library has never seen does not count.
        imports = {
          batches: this.#imports.applied,
          samples: this.#imports.samples,
        };
      }
      return { models: result.models.length, queued, imports };
    } finally {
      finish();
      this.#scanning = null;
    }
  }

  /** Kick the first scan off without making the boot wait for it (§11.3). */
  startBackground(): void {
    this.rescan({ ingest: this.#config.config.import.ingest_on_boot })
      .catch((error) => {
        console.error("the model scan failed:", error);
      });
  }

  stop(): void {
    this.hasher.stop();
  }

  /** Tests: resolves once the scan and the hashing queue have both drained. */
  async idle(): Promise<void> {
    if (this.#scanning) await this.#scanning;
    await this.hasher.idle();
    if (this.#ingesting) await this.#ingesting;
  }

  /**
   * Phase B, serialised: two passes over the same folder would race to delete
   * the same batch, and the hasher can drain while a rescan is still running.
   */
  #ingest(): Promise<void> {
    if (this.#ingesting) return this.#ingesting;
    this.#ingesting = (async () => {
      try {
        const counts = await this.inbox.apply();
        this.#imports = {
          ...counts,
          filed: this.#imports.filed + counts.filed,
        };
        this.#broadcastRescan(this.scanner.progress);
      } finally {
        this.#ingesting = null;
      }
    })();
    return this.#ingesting;
  }

  get progress(): {
    rescan: RescanProgress & { imports: IngestCounts };
    hashing: HashingProgress;
  } {
    return {
      rescan: { ...this.scanner.progress, imports: this.#imports },
      hashing: this.hasher.progress,
    };
  }

  // ------------------------------------------------------------------ views

  list(filters: ModelListFilters = {}): ModelView[] {
    const views: ModelView[] = [];
    const thumbs = this.#thumbs();
    const { groups, unhashed, rows } = this.#copies();
    for (const model of unhashed) {
      if (filters.kind && model.kind !== filters.kind) continue;
      views.push(this.#view(model, null, thumbs, [model]));
    }
    // One entry per model, not per file: identical files share a hash, and
    // listing each would offer the same model twice under two names (§8.1).
    for (const [hash, copies] of groups) {
      const row = rows.get(hash)!;
      const chosen = preferredCopy(row, copies, filters.kind);
      if (!chosen) continue;
      views.push(this.#view(chosen, row, thumbs, copies));
    }
    // A hashed model whose file has gone still has a page and a history, so
    // it stays listed rather than disappearing from under its outputs.
    for (const row of rows.values()) {
      if (groups.has(row.hash)) continue;
      if (filters.kind && row.kind !== filters.kind) continue;
      views.push(this.#view(null, row, thumbs, []));
    }
    const filtered = views.filter((view) =>
      matchesClass(view, filters.class) &&
      matchesFamily(view, filters.family) &&
      view.hidden === (filters.hidden ?? false) &&
      matchesTags(view, filters.tags) &&
      matchesQuery(view, filters.q)
    );
    const byName = (a: ModelView, b: ModelView) =>
      a.display_name.localeCompare(b.display_name) ||
      a.name.localeCompare(b.name);
    const sort = filters.sort ?? "added";
    if (sort === "name") filtered.sort(byName);
    else {
      // A model with no date at all sorts as oldest either way round, rather
      // than jumping to the top of "newest first" on a zero.
      const newest = sort === "added";
      filtered.sort((a, b) => {
        const left = a.added_at;
        const right = b.added_at;
        if (left === right) return byName(a, b);
        if (left === null) return 1;
        if (right === null) return -1;
        return newest ? right - left : left - right;
      });
    }
    return filtered;
  }

  get(id: string): ModelDetail | null {
    const path = decodePathId(id);
    const { groups, rows, hashOf } = this.#copies();
    // A path that belongs to a hashed model is that model, whichever of its
    // copies it names: there is one page per model, not per file (§8.1).
    const hash = path !== null
      ? hashOf.get(path) ?? null
      : normalizeModelHash(id);
    const row = hash !== null ? rows.get(hash) ?? null : null;
    let view: ModelView;
    if (row) {
      const copies = groups.get(row.hash) ?? [];
      const chosen = preferredCopy(row, copies);
      view = this.#view(chosen, row, this.#thumbs(), copies);
    } else {
      const scanned = path !== null
        ? this.scanner.registry.get(path) ?? null
        : null;
      if (!scanned) return null;
      view = this.#view(scanned, null, this.#thumbs(), [scanned]);
    }
    return {
      ...view,
      samples: view.hash ? this.#samples?.list(view.hash) ?? [] : [],
    };
  }

  /**
   * The name generation sends for a model picked by this name (§8.1): the
   * file the model's row names, when the pick is another copy of the same
   * bytes. A copy in a different folder kind is left alone — a loader only
   * sees the folders of its own kind, so swapping across them would hand
   * ComfyUI a name it cannot find — as is anything not yet hashed.
   */
  canonicalName(name: string, modelClass: ModelClass): string {
    const overrides = this.#config.config.model_classes;
    let picked: ScannedModel | null = null;
    for (const model of this.scanner.registry.values()) {
      if (model.name !== name) continue;
      if (classOf(model.kind, overrides) !== modelClass) continue;
      picked = model;
      break;
    }
    if (!picked) return name;
    const { groups, rows, hashOf } = this.#copies();
    const hash = hashOf.get(picked.path);
    const row = hash ? rows.get(hash) : undefined;
    if (!hash || !row) return name;
    const chosen = preferredCopy(row, groups.get(hash) ?? [], picked.kind);
    return chosen?.name ?? name;
  }

  /** Finds the models a sample was made with, hidden ones too (§8.3). */
  #linker(): GenerationLinker {
    const { groups, unhashed, rows } = this.#copies();
    const overrides = this.#config.config.model_classes;
    const candidates = (modelClass: ModelClass): MatchCandidate[] => {
      const ofClass = ({ kind }: { kind: string }) =>
        classOf(kind, overrides) === modelClass;
      const title = (filename: string) => basename(filename, extname(filename));
      const found: MatchCandidate[] = unhashed.filter(ofClass).map((file) => ({
        id: pathId(file.path),
        name: file.name,
        display_name: title(file.filename),
        present: true,
        hash: null,
        version_id: null,
        names: [file.name],
      }));
      for (const row of rows.values()) {
        const all = groups.get(row.hash) ?? [];
        const copies = all.filter(ofClass);
        if (all.length > 0 ? copies.length === 0 : !ofClass(row)) continue;
        const filename = basename(row.path);
        const name = preferredCopy(row, copies)?.name ?? filename;
        const source = row.civitai?.source as Record<string, unknown> | null;
        const version = source?.model_version_id;
        found.push({
          id: row.hash,
          name,
          display_name: row.display_name ?? title(basename(name)),
          present: copies.length > 0,
          hash: row.hash,
          version_id: typeof version === "number" ? version : null,
          names: copies.length > 0 ? copies.map((copy) => copy.name) : [name],
        });
      }
      return found;
    };
    const library = {
      models: candidates("diffusion"),
      loras: candidates("lora"),
    };
    return (generation) => linkGeneration(generation, library);
  }

  /**
   * The files on disk grouped by the model they hashed to, the ones nobody
   * has hashed yet, and every `models` row by hash (§8.1).
   */
  #copies(): {
    groups: Map<string, ScannedModel[]>;
    unhashed: ScannedModel[];
    rows: Map<string, ModelRow>;
    hashOf: Map<string, string>;
  } {
    const files = listModelFiles(this.#db);
    const rows = new Map(listModels(this.#db).map((row) => [row.hash, row]));
    const byPath = new Map([...rows.values()].map((row) => [row.path, row]));
    const groups = new Map<string, ScannedModel[]>();
    const unhashed: ScannedModel[] = [];
    const hashOf = new Map<string, string>();
    for (const model of this.scanner.registry.values()) {
      // The row that names this file first, then what the file hashed to:
      // the same order `#rowFor` has always resolved a path in.
      const hash = byPath.get(model.path)?.hash ??
        files.get(model.path)?.hash;
      if (!hash || !rows.has(hash)) {
        unhashed.push(model);
        continue;
      }
      hashOf.set(model.path, hash);
      const group = groups.get(hash);
      if (group) group.push(model);
      else groups.set(hash, [model]);
    }
    for (const group of groups.values()) {
      group.sort((a, b) => a.path.localeCompare(b.path));
    }
    return { groups, unhashed, rows, hashOf };
  }

  /**
   * After a scan: a model whose file has gone, but which has another copy on
   * disk, is pointed at that copy (§8.1). Otherwise it would read as missing
   * — and be generated with under a name that is no longer there — while
   * identical bytes sit one folder over.
   */
  #rehome(): void {
    const { groups, rows } = this.#copies();
    for (const row of rows.values()) {
      if (this.scanner.registry.has(row.path)) continue;
      const copies = groups.get(row.hash);
      if (!copies || copies.length === 0) continue;
      try {
        setModelPath(this.#db, row.hash, copies[0].path);
      } catch (error) {
        console.error(`could not re-home ${row.path}:`, error);
      }
    }
  }

  /**
   * Read one model's file again from scratch: the header and the hash, both
   * of them, ignoring every cache that would otherwise say "nothing has
   * changed here". That is the point — it exists for when a cached answer is
   * wrong, which no amount of re-running the ordinary scan would fix, since
   * the ordinary scan's whole job is to skip files that have not moved.
   *
   * The hash can come back different (the file really was edited), so the
   * model is resolved by path afterwards rather than by the id it came in
   * as, which may no longer name anything.
   */
  async rescanOne(id: string): Promise<ModelDetail> {
    const view = this.require(id);
    const scanned = this.scanner.registry.get(view.path);
    if (!scanned) throw new ModelNotFoundError(id);

    await this.#probe([scanned], true);
    this.hasher.forget(scanned.path);
    this.hasher.enqueue([scanned]);
    this.hasher.start();
    await this.hasher.idle();

    const after = this.get(pathId(scanned.path));
    if (!after) throw new ModelNotFoundError(id);
    log(`models: re-read ${scanned.name} — ${after.family}`);
    return after;
  }

  require(id: string): ModelDetail {
    const view = this.get(id);
    if (!view) throw new ModelNotFoundError(id);
    return view;
  }

  /** The edit-in-place header (§8.1); 409 until the file has been hashed. */
  patch(id: string, patch: ModelPatch): ModelDetail {
    const view = this.require(id);
    if (view.hash === null) throw new ModelUnhashedError(view.name);
    const { thumb_sample_id, ...meta } = patch;
    if (thumb_sample_id !== undefined) {
      meta.thumb_path = thumb_sample_id === null
        ? null
        : this.#thumbPathOf(view.hash, thumb_sample_id);
    }
    updateModelMeta(this.#db, view.hash, meta);
    return this.require(view.hash);
  }

  /** "Set as thumbnail" (§8.3): the sample has to be one of this model's. */
  #thumbPathOf(hash: string, sampleId: string): string {
    const sample = this.#samples?.get(sampleId);
    if (!sample || sample.model_hash !== hash) {
      throw new ModelNotFoundError(sampleId);
    }
    return sample.path;
  }

  familyCounts(): FamilyCount[] {
    const hidden = this.#hiddenFamilies();
    const counts = new Map<string, number>([["unset", 0]]);
    for (const family of FAMILIES) {
      if (!hidden.has(family)) counts.set(family, 0);
    }
    // `list()` leaves out the hidden ones, and a hidden family's models are
    // hidden, so they are already gone from these counts.
    for (const view of this.list()) {
      if (hidden.has(view.family)) continue;
      counts.set(view.family, (counts.get(view.family) ?? 0) + 1);
    }
    return [...counts].map(([family, models]) => ({ family, models }));
  }

  /**
   * Per family, how many models a workflow of it could run with (§12): its
   * checkpoints — the diffusion class, and `other` for a family like Breeze
   * whose weights are not diffusion-class files — and its LoRAs. Hidden
   * models are left out, as from every picker.
   */
  familyModelCounts(): Map<string, { checkpoints: number; loras: number }> {
    const counts = new Map<string, { checkpoints: number; loras: number }>();
    for (const view of this.list()) {
      if (view.family === "unset") continue;
      const isLora = view.class === "lora";
      if (!isLora && view.class !== "diffusion" && view.class !== "other") {
        continue;
      }
      const entry = counts.get(view.family) ?? { checkpoints: 0, loras: 0 };
      if (isLora) entry.loras++;
      else entry.checkpoints++;
      counts.set(view.family, entry);
    }
    return counts;
  }

  // ------------------------------------------------------------- resolution

  /**
   * Fill in the hashes a sidecar could not know, by the name the graph used.
   * Job completion and `reindex` both go through this, so they agree (§8.1).
   */
  resolveModels(models: readonly SidecarModelRef[]): SidecarModelRef[] {
    return models.map((model) => {
      if (model.hash) return model;
      const scanned = this.#byName(model.name, model.role);
      if (!scanned) return model;
      const row = this.#rowFor(scanned.path, listModelFiles(this.#db));
      return row ? { ...model, hash: row.hash } : model;
    });
  }

  #byName(name: string, role: string): ScannedModel | null {
    const kinds = ROLE_KINDS[role] ?? [];
    let fallback: ScannedModel | null = null;
    for (const model of this.scanner.registry.values()) {
      if (model.name !== name) continue;
      if (kinds.includes(model.kind)) return model;
      fallback ??= model;
    }
    return fallback;
  }

  // ------------------------------------------------------------------ inner

  async #backfill(model: ScannedModel, hash: string): Promise<void> {
    try {
      if (
        this.#index === null ||
        this.#index.stamp !== SidecarModelIndex.stampOf(this.#db)
      ) {
        this.#index = await SidecarModelIndex.build(this.#db, this.#paths);
      }
      backfillOutputModels(this.#db, this.#index, { name: model.name, hash });
    } catch (error) {
      console.error(`could not backfill ${model.name}:`, error);
    }
  }

  /** The families `config.yaml` keeps out of sight entirely (§8.1). */
  #hiddenFamilies(): Set<string> {
    return new Set(this.#config.config.ui.hidden_families);
  }

  /**
   * Every family worth offering: the hardcoded list minus the ones the
   * config hides. A family nobody can see is not one to file a model as.
   */
  familyIsHidden(family: string): boolean {
    return this.#hiddenFamilies().has(family);
  }

  /** Both candidate pictures, plus which the user asked for (§8.1). */
  #thumbs(): ModelThumbs {
    return {
      prefer: this.#config.config.ui.model_thumbnail,
      samples: firstSamplePathByModel(this.#db),
      outputs: latestOutputPathByModel(this.#db),
      sampleCounts: sampleCountByModel(this.#db),
    };
  }

  /**
   * The `models` row a path belongs to. `models` is keyed by content, so two
   * identical files at two paths share one row and only one of them is named
   * on it; going through the per-file hash finds it for both, rather than
   * leaving the other one looking like it had never been hashed (§8.1).
   */
  #rowFor(path: string, files: Map<string, { hash: string }>): ModelRow | null {
    const byPath = getModelByPath(this.#db, path);
    if (byPath) return byPath;
    const hash = files.get(path)?.hash;
    return hash ? getModel(this.#db, hash) : null;
  }

  #view(
    scanned: ScannedModel | null,
    row: ModelRow | null,
    thumbs: ModelThumbs,
    copies: readonly ScannedModel[],
  ): ModelView {
    const path = scanned?.path ?? row!.path;
    const filename = scanned?.filename ?? basename(path);
    const name = scanned?.name ?? filename;
    const failure = this.hasher.failures.get(path);
    const kind = scanned?.kind ?? row!.kind;
    // What the user filed it as wins; the header is the fallback, then the
    // folder where it holds one family, so a fresh library sorts sensibly
    // without anyone tagging anything (§6, §8.1).
    const family = row?.family ?? this.#probes.get(path)?.arch ??
      KIND_FAMILIES[kind] ?? "unset";
    return {
      id: row ? row.hash : pathId(path),
      hash: row?.hash ?? null,
      path,
      name,
      filename,
      kind,
      class: classOf(kind, this.#config.config.model_classes),
      size: scanned?.size ?? row!.size,
      mtime: scanned?.mtime ?? row?.mtime ?? null,
      // A row whose file has gone has only the mtime the hasher recorded.
      added_at: scanned?.added_at ?? row?.mtime ?? null,
      // Unset, a display name falls back to the filename minus its extension.
      display_name: row?.display_name ?? basename(filename, extname(filename)),
      family,
      summary: row?.summary ?? null,
      notes: row?.notes ?? null,
      tags: row?.tags ?? [],
      strength_min: row?.strength_min ?? DEFAULT_STRENGTH_MIN,
      strength_max: row?.strength_max ?? DEFAULT_STRENGTH_MAX,
      trigger_words: row?.trigger_words ?? [],
      source: row?.civitai ?? null,
      thumb_path: row?.thumb_path ?? null,
      thumb_url: thumbUrl(row, thumbs),
      output_count: row?.output_count ?? 0,
      sample_count: row ? thumbs.sampleCounts.get(row.hash) ?? 0 : 0,
      last_used_at: row?.last_used_at ?? null,
      // A family the config hides makes every model in it hidden, without
      // touching the per-model flag: turning the family back on brings them
      // all back exactly as they were (§8.1).
      hidden: (row?.hidden ?? false) || this.#hiddenFamilies().has(family),
      // Still waiting only while nothing has gone wrong: a file that failed
      // to read is not on its way, it is stopped.
      hashing: row === null && !failure,
      hash_error: row === null ? failure ?? null : null,
      present: scanned !== null,
      // The copy this view is of first, then the rest in path order.
      files: [
        ...(scanned ? [scanned] : []),
        ...copies.filter((copy) => copy.path !== scanned?.path),
      ].map((copy) => ({ path: copy.path, name: copy.name, kind: copy.kind })),
    };
  }

  /**
   * Read the header of every file whose size or mtime has moved since the
   * last pass, and remember what it says. A file that cannot be read or is
   * not recognised is recorded with a null arch, so a bad file is attempted
   * once per change rather than on every scan.
   *
   * LoRAs are read as well as the models themselves. A LoRA's family is the
   * one thing that decides whether a workflow can use it, and without this
   * every one of them sat at `unset` forever — there is nothing else to
   * infer it from, and nobody is going to file a hundred of them by hand.
   */
  async #probe(
    models: readonly ScannedModel[],
    force = false,
  ): Promise<void> {
    const overrides = this.#config.config.model_classes;
    for (const model of models) {
      const modelClass = classOf(model.kind, overrides);
      if (modelClass !== "diffusion" && modelClass !== "lora") continue;
      if (!force && !needsProbe(this.#probes.get(model.path), model)) continue;
      let arch: string | null = null;
      try {
        arch = await probeFamily(model.path);
      } catch {
        // Not a safetensors file, or unreadable. Neither is fatal: the model
        // stays listed and the user can still file it by hand (§8.1).
        arch = null;
      }
      const row: ModelProbeRow = {
        path: model.path,
        size: model.size,
        mtime: model.mtime,
        arch,
        detector: DETECTOR_VERSION,
        probed_at: this.#now(),
      };
      this.#probes.set(model.path, row);
      try {
        upsertModelProbe(this.#db, row);
      } catch (error) {
        console.error(`could not record the probe of ${model.name}:`, error);
      }
    }
  }

  /**
   * The model-size report (§7.1): the models on disk now, as this library
   * sees them — display name, class and family included — handed to the
   * telemetry store, which writes one entry per difference. A row whose file
   * has gone is not on disk, so it counts as a deletion.
   */
  #recordModelSizes(): void {
    if (!this.#telemetry) return;
    // Both piles: hiding a model is a decision about the pickers (§8.1), not
    // about the disk, and a report of what the folders hold that lost a
    // model the moment it was hidden would be reporting the wrong thing.
    const models = [...this.list(), ...this.list({ hidden: true })]
      .filter((model) => model.present)
      .map((model) => ({
        path: model.path,
        size: model.size,
        model_class: model.class,
        family: model.family === "unset" ? null : model.family,
        kind: model.kind,
        display_name: model.display_name,
      }));
    this.#telemetry.recordModelPass(models);
  }

  /**
   * The Models page's existing progress line carries the import counters too
   * (DESIGN-MODEL-IMPORT §7.1) — added to the payload it already sends
   * rather than given a socket message of their own.
   */
  #broadcastRescan(progress: RescanProgress): void {
    this.#hub.broadcast({
      type: "rescan_progress",
      data: { ...progress, imports: this.#imports },
    });
  }

  #broadcastHashing(progress: HashingProgress): void {
    // One line at the end of the pass, never one per file: the per-file
    // detail is what `/ws` carries.
    if (this.#hashingWas && !progress.running) {
      log(`models: hashed ${progress.done} of ${progress.total}`);
    }
    this.#hashingWas = progress.running;
    this.#hub.broadcast({ type: "hashing_progress", data: progress });
  }

  /** Folders the requested kind or class is scanned from (Settings, the UI). */
  folders(filter: { kind?: string; class?: ModelClass } = {}): string[] {
    const configured = this.#config.config.model_folders;
    if (filter.kind) return configured[filter.kind] ?? [];
    if (filter.class) {
      const overrides = this.#config.config.model_classes;
      const found: string[] = [];
      for (const [kind, folders] of Object.entries(configured)) {
        if (classOf(kind, overrides) !== filter.class) continue;
        for (const folder of folders) {
          if (!found.includes(folder)) found.push(folder);
        }
      }
      return found;
    }
    return Object.values(configured).flat();
  }

  /**
   * Whether a file of this class is on disk under this name. A workflow binds
   * the folder-relative name ComfyUI resolves, so this is the same question
   * ComfyUI will ask when the graph is queued — asked early enough to say so
   * before anything is submitted.
   */
  hasModelNamed(name: string, modelClass: ModelClass): boolean {
    const overrides = this.#config.config.model_classes;
    let any = false;
    for (const model of this.scanner.registry.values()) {
      if (classOf(model.kind, overrides) !== modelClass) continue;
      any = true;
      if (model.name === name) return true;
    }
    // Nothing of this class has been scanned, so there is no difference here
    // between a name that is missing and a folder that was never configured.
    // Answering "yes" keeps the app usable for someone whose library the app
    // cannot see; the only cost is that ComfyUI reports the failure instead.
    return !any;
  }

  /** Kinds belonging to a class, for the scan a class-filtered list needs. */
  kindsOfClass(modelClass: ModelClass): string[] {
    const overrides = this.#config.config.model_classes;
    return this.scanner.kinds().filter((kind) =>
      classOf(kind, overrides) === modelClass
    );
  }

  /**
   * The class of every configured folder kind, in `config.yaml` order. The
   * Models screen groups its tabs by class — `checkpoints`, `unet`,
   * `diffusion_models` and `Stable-Diffusion` are one tab, because they hold
   * one kind of thing (§8.2) — and only the server knows the mapping, so it
   * is served rather than copied into the UI.
   */
  classes(): Record<string, ModelClass> {
    const overrides = this.#config.config.model_classes;
    return Object.fromEntries(
      this.scanner.kinds().map((kind) => [kind, classOf(kind, overrides)]),
    );
  }
}

/** Usage figures after outputs changed under a set of models. */
export function refreshUsageFor(db: Database, hashes: string[]): void {
  if (hashes.length > 0) refreshModelUsage(db, hashes);
}

/**
 * What a model is pictured by, everywhere it is pictured (§8.1). A thumbnail
 * chosen by hand always wins — "Set as thumbnail" is a decision, not a
 * preference. Failing that it is whatever `ui.model_thumbnail` asks for, and
 * the other one is the fallback, so a model with only one of the two is
 * still not an empty plate.
 */
function thumbUrl(
  row: ModelRow | null,
  thumbs: ModelThumbs,
): string | null {
  if (!row) return null;
  const [first, second] = thumbs.prefer === "first_sample"
    ? [thumbs.samples, thumbs.outputs]
    : [thumbs.outputs, thumbs.samples];
  const path = row.thumb_path ?? first.get(row.hash) ?? second.get(row.hash) ??
    null;
  return path === null ? null : mediaUrl(path);
}

/** Both candidate pictures for every model, and which one is wanted. */
interface ModelThumbs {
  prefer: ModelThumbnail;
  samples: Map<string, string>;
  outputs: Map<string, string>;
  /** Not a picture, but read in the same pass for the same rows. */
  sampleCounts: Map<string, number>;
}

function matchesClass(view: ModelView, modelClass?: ModelClass): boolean {
  if (!modelClass) return true;
  return view.class === modelClass;
}

function matchesFamily(view: ModelView, family?: string): boolean {
  if (!family) return true;
  return view.family === family;
}

/**
 * Every asked-for tag, matched as a case-insensitive substring of one of the
 * model's own. Several narrow rather than widen: a model has to carry all of
 * them, the way the tag chips over the pickers already behave (§11.3).
 */
function matchesTags(view: ModelView, tags?: string[]): boolean {
  if (!tags || tags.length === 0) return true;
  const mine = view.tags.map((tag) => tag.toLowerCase());
  return tags.every((tag) => {
    const needle = tag.trim().toLowerCase();
    return needle.length === 0 || mine.some((own) => own.includes(needle));
  });
}

/**
 * §12's `q`: substring, case-insensitive, over display name, file, summary,
 * tags and the sha256 — with or without `sha256:` in front, since that is
 * how the model page and a sidecar write it.
 */
function matchesQuery(view: ModelView, q?: string): boolean {
  const needle = (q ?? "").trim().toLowerCase();
  if (needle.length === 0) return true;
  const hash = needle.startsWith("sha256:") ? needle.slice(7) : needle;
  if (view.hash && hash.length > 0 && view.hash.includes(hash)) return true;
  return view.display_name.toLowerCase().includes(needle) ||
    view.name.toLowerCase().includes(needle) ||
    view.filename.toLowerCase().includes(needle) ||
    // What it is, in the owner's words: "watercolour" should find the LoRA
    // whose summary says so, whatever its file is called.
    (view.summary?.toLowerCase().includes(needle) ?? false) ||
    view.tags.some((tag) => tag.toLowerCase().includes(needle));
}

/**
 * Which of a model's files stands for it (§8.1): the one its row names while
 * that is on disk, else the first by path. With a folder kind asked for, the
 * same rule within that kind — a name is relative to its folder, and a
 * loader only looks in the folders of its own kind — and nothing at all if
 * no copy is there.
 */
export function preferredCopy(
  row: ModelRow,
  copies: readonly ScannedModel[],
  kind?: string,
): ScannedModel | null {
  const pool = kind ? copies.filter((copy) => copy.kind === kind) : copies;
  return pool.find((copy) => copy.path === row.path) ?? pool[0] ?? null;
}
