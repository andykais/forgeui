/** The API shapes the screens use; mirrors src/db/queries.ts and §4.2. */

export type ParamType =
  | "text"
  | "int"
  | "float"
  | "bool"
  | "enum"
  | "seed"
  | "size"
  | "model"
  | "text_encoder"
  | "vae"
  | "lora_list"
  | "image"
  | "mask"
  | "video"
  | "audio"
  | "boxes";

export interface LoraChain {
  model_from: string;
  clip_from: string | null;
  model_to: string[];
  clip_to: string[] | null;
}

/** A `bool` that moves a link rather than setting a literal (§4.4). */
export interface BoolSwitch {
  /** `"<node_id>.<input>"` — the input that changes where it reads from. */
  input: string;
  /** `"<node_id>.<output>"` to link when the box is ticked. */
  on: string;
  /** And when it is not. */
  off: string;
}

/** When a param applies at all: another param's value has to equal `is` (§4.3). */
export interface ParamWhen {
  param: string;
  is: string | number | boolean;
}

export interface Param {
  key: string;
  label?: string;
  description?: string;
  type: ParamType;
  required?: boolean;
  advanced?: boolean;
  /** The `sections` entry it is shown under (§4.2). */
  section?: string;
  when?: ParamWhen;
  default?: unknown;
  /**
   * The server read this default from the graph because the manifest names
   * none (§4.6). Sent back as it came, it is dropped on save, so the graph
   * keeps deciding it — order: the job's own value, a default somebody set,
   * then the graph.
   */
  default_from?: "graph";
  min?: number;
  max?: number;
  step?: number;
  /** A length that follows an `audio` param's clip, by key (§11.3). */
  follows?: string;
  options?: string[];
  source?: string;
  filter?: { family?: string; class?: string };
  /** A list is a model pick that lands in several loaders at once (§4.6). */
  bind:
    | string
    | string[]
    | { w: string; h: string }
    | { chain: LoraChain }
    | { switch: BoolSwitch }
    | { elements: string; characters?: string };
  of?: string;
  /** For `boxes`: the `size` param whose shape the canvas takes (§4.3.1). */
  size?: string;
}

/** One box of a `boxes` param (§4.3.1). */
export interface LayoutBox {
  type: "obj" | "text";
  /** `[top, left, bottom, right]` on a 0–1000 grid over the picture. */
  bbox: [number, number, number, number];
  desc: string;
  text?: string;
  color_palette?: string[];
  character?: boolean;
}

export interface Manifest {
  id: string;
  name: string;
  family: string | null;
  kind: "image" | "video" | "audio";
  category: string | null;
  description: string | null;
  /** Custom node packs this workflow needs, by folder name (§4.6). */
  requires: string[];
  /** The param holding the words the gallery captions a take with (§11.5). */
  prompt: string | null;
  /** The params that say what it sounds like, best first (§11.5). */
  tone: string[];
  /** Titled, collapsible groups params can name (§4.2). */
  sections?: ManifestSection[];
  params: Param[];
  outputs: { node: string; kind: "image" | "video" | "audio" }[];
}

export interface ManifestSection {
  id: string;
  label: string;
  description?: string;
  /** Starts closed; open unless it says so. */
  collapsed?: boolean;
}

export interface WorkflowSummary {
  id: string;
  name: string;
  family: string | null;
  kind: "image" | "video" | "audio";
  category: string | null;
  description: string | null;
  source: "bundled" | "user";
  has_user_copy: boolean;
  has_bundled: boolean;
  hash: string;
  params: { keys: string[]; advanced: number };
  runnable: boolean;
  error: string | null;
  last_job_at: number | null;
  last_output_id: string | null;
  /** Its outputs not deleted (§12). */
  output_count: number;
  /**
   * Models of its family by class; null without a family, and `loras` null
   * for a workflow that takes none (§12).
   */
  models: { checkpoints: number; loras: number | null } | null;
  has_ui_json: boolean;
  /** The first `image` param's key: what Reuse image puts the picture in. */
  image_param: string | null;
  /** Set when an agent made it through `forge mcp` (DESIGN §4.9). */
  agent: { source: string; created_at: number } | null;
}

/**
 * A saved way to fill one workflow's panel (§4.8): the params it sets, the
 * ones it asks for, and — by omission — the ones it leaves open.
 */
export interface Template {
  id: string;
  name: string;
  description: string | null;
  workflow: string;
  workflow_name: string | null;
  family: string | null;
  /** What an action on an output finds it by; `upscale` is the only one. */
  action: "upscale" | null;
  values: Record<string, unknown>;
  ask: string[];
  source: "bundled" | "user";
  /** A user copy that shadows a bundled template of the same id. */
  has_bundled: boolean;
  /** What no longer fits: its workflow gone, a key it no longer has. */
  problems: string[];
  /** The newest output made with it: its thumbnail in the Generate picker. */
  last_output: { id: string; kind: string; media_url: string } | null;
}

/** What a save sends; the server checks it against the workflow. */
export interface TemplateBody {
  name: string;
  description?: string | null;
  workflow?: string;
  action?: Template["action"];
  values: Record<string, unknown>;
  ask: string[];
}

export interface ApiNode {
  class_type: string;
  inputs: Record<string, unknown>;
  _meta?: { title?: string };
}

export interface WorkflowDetail extends WorkflowSummary {
  manifest: Manifest | null;
  api_json: Record<string, ApiNode>;
  ui_json: Record<string, unknown>;
}

export interface LiteralInput {
  node_id: string;
  node_type: string;
  node_title: string | null;
  input: string;
  value: unknown;
  type_hint: string;
  exposed_by: string | null;
}

export interface Progress {
  pct: number;
  eta_ms: number | null;
  node_id: string | null;
  node_label: string | null;
  node_index: number;
  node_total: number;
  step: number;
  max: number;
}

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface JobError {
  type: string;
  message: string;
  node_id?: string | null;
  node_type?: string | null;
  traceback?: string[];
  node_errors?: Record<string, unknown>;
}

export interface Job {
  id: string;
  prompt_id: string | null;
  workflow_id: string | null;
  workflow_hash: string | null;
  status: JobStatus;
  params: Record<string, unknown>;
  api_graph: Record<string, ApiNode>;
  progress: Progress | null;
  error: JobError | null;
  /** The template the panel was filled from when it was submitted (§4.8). */
  template: TemplateRef | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  outputs: string[];
}

/**
 * The template a run was made with (§4.8, §6.2): its id, and its name as it
 * was then — a template renamed or deleted since still reads as it did.
 */
export interface TemplateRef {
  id: string;
  name: string;
}

export interface Output {
  id: string;
  job_id: string | null;
  path: string;
  sidecar_path: string;
  kind: string;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  sha256: string | null;
  workflow_id: string | null;
  workflow_hash: string | null;
  family: string | null;
  prompt: string | null;
  /**
   * What a person made of this one, written afterwards in the metadata
   * sidebar (§6.2). In the sidecar as well as the row, so it survives a
   * rebuild — and searched with the prompt, so `?q=` finds an output by
   * what was said about it.
   */
  notes: string | null;
  params: Record<string, unknown>;
  deleted_at: number | null;
  created_at: number;
  /** The template it was made with (§4.8); null when none. */
  template: TemplateRef | null;
  media_url: string;
  /** The drawn waveform of an audio output (§2.2); null for every other kind. */
  waveform_url: string | null;
  /**
   * What this take was asked to sound like — the voice, the direction, the
   * style tags — which a tile shows above the waveform (§11.5). Null for
   * every other kind, and for a take whose workflow does not say where its
   * tone lives.
   */
  tone: string | null;
  /** The hue that tone picked, and that its waveform is drawn in (§11.5). */
  tone_color: string | null;
  generation_ms: number | null;
  models: { model_hash: string; role: string }[];
}

export interface SidecarOutputEntry {
  file: string;
  kind: string;
  width?: number;
  height?: number;
  duration_ms?: number;
  /** §6.2: the one sidecar field written after the job that made it. */
  notes?: string | null;
}

export interface Sidecar {
  app_version: string;
  job_id: string;
  created_at: string;
  workflow: {
    id: string;
    name: string;
    hash: string;
    family: string | null;
    kind: string;
  } | null;
  params: Record<string, unknown>;
  models: { role: string; name: string; hash: string | null }[];
  api_graph: Record<string, ApiNode> | null;
  outputs: SidecarOutputEntry[];
  timing: { total_ms: number; nodes: Record<string, number> };
  raw: unknown;
}

export interface OutputDetail extends Output {
  sidecar: Sidecar | null;
  sidecar_error: string | null;
}

export interface ComfyStatus {
  state: "starting" | "running" | "disconnected" | "failed";
  mode: "managed" | "local_url";
  url: string;
  pid: number | null;
  uptime_ms: number | null;
  error: string | null;
  device: string | null;
  vram_free: number | null;
  vram_total: number | null;
  comfyui_version: string | null;
  queue_remaining: number;
  launch_flags: string[];
}

export type TileSize = "small" | "large" | "table";
export type UiScreen = "generate" | "gallery" | "models";

/**
 * Where a screen puts its inputs, its media and its metadata (§11.3). The
 * name says where the media goes:
 *
 * - `columns`     inputs | media | metadata
 * - `split`       inputs | media over metadata
 * - `wide`        inputs | media, no metadata
 * - `top`         media across the top, inputs underneath
 * - `top-split`   media across the top, inputs and metadata underneath
 * - `media-split` media | metadata, and no inputs panel
 * - `media`       media alone
 *
 * The last two are for watching rather than typing — while the bridge is
 * driving, or while looking through what came out — and they are the only
 * ones with no inputs panel at all. The way back is the picker itself,
 * which is in the screen's corner whatever the layout.
 */
export const LAYOUTS = [
  "columns",
  "split",
  "wide",
  "top",
  "top-split",
  "media-split",
  "media",
] as const;
export type Layout = (typeof LAYOUTS)[number];

/** The layouts with a metadata pane; the rest simply have none. */
export const LAYOUTS_WITH_METADATA: readonly Layout[] = [
  "columns",
  "split",
  "top-split",
  "media-split",
];

/**
 * The layouts that still show the inputs panel — everything but the two
 * media ones. Generate is the only screen with a panel to hide.
 */
export function hasInputs(layout: Layout): boolean {
  return layout !== "media" && layout !== "media-split";
}

/** Gallery has no inputs panel, so only these three differ there. */
export const GALLERY_LAYOUTS: readonly Layout[] = ["columns", "split", "wide"];

export function hasMetadata(layout: Layout): boolean {
  return LAYOUTS_WITH_METADATA.includes(layout);
}

/**
 * The same arrangement with its metadata pane taken out.
 *
 * Nothing is selected while the grid of results is up, so there is no
 * metadata to put anywhere — and a layout that still reserved the column
 * would hold 306px of empty panel open beside the tiles.
 */
export function withoutMetadata(layout: Layout): Layout {
  if (layout === "top" || layout === "top-split") return "top";
  // A media layout drops to media, not to `wide`: `wide` would put the
  // inputs panel back, which is the one thing these two are for not doing.
  if (layout === "media" || layout === "media-split") return "media";
  return "wide";
}

/**
 * The nearest arrangement that shows the inputs panel.
 *
 * The two media layouts are for watching, and Reuse parameters is the end
 * of watching: it fills a panel that those two hide, so without this the
 * button changed something off screen and appeared to do nothing. Each one
 * keeps what it had — the metadata pane stays for `media-split`.
 */
export function withInputs(layout: Layout): Layout {
  if (layout === "media-split") return "split";
  if (layout === "media") return "wide";
  return layout;
}

export interface Config {
  server: { host: string; port: number };
  comfy: {
    mode: "managed" | "local_url";
    path: string | null;
    url: string;
    python: string | null;
    extra_args: string[];
  };
  model_folders: Record<string, string[]>;
  keys: Record<string, string[]>;
  ui: {
    rail_expanded: boolean;
    tile_size: Record<UiScreen, TileSize>;
    /** Where the inputs, the media and the metadata go (§11.3). */
    layout: Record<UiScreen, Layout>;
    sidebar_collapsed: Record<UiScreen, boolean>;
    filmstrip_collapsed: Record<UiScreen, boolean>;
    /** Workflow ids the user dragged into place, most wanted first (§4.6). */
    workflow_order: string[];
    /** What a model tile falls back to when none was chosen (§8.1). */
    model_thumbnail: "first_sample" | "latest_generated";
    /** Families kept out of sight entirely; their models read as hidden. */
    hidden_families: string[];
    /** How a painted mask is drawn: tinted, or solid white (§10). */
    mask_view: "tint" | "white";
  };
}

export interface ModelEntry {
  /** The hash, or `path:<base64url>` while the file has none (§8.1). */
  id: string;
  hash: string | null;
  path: string;
  /** What a workflow binds to: the path relative to its model folder. */
  name: string;
  filename: string;
  display_name: string;
  family: string;
  kind: string;
  /** What the model is for, above the folder it came from (§3). */
  class: string;
  size: number;
  mtime: number | null;
  /** When the file appeared here: what the newest-first sort reads (§8.1). */
  added_at: number | null;
  /** One or two sentences: what this model is (§8.1). */
  summary: string | null;
  /** Annotations: what was learned using it (§8.1). */
  notes: string | null;
  tags: string[];
  /** The ends of this model's strength sliders; always a number (§8.1). */
  strength_min: number;
  strength_max: number;
  /**
   * What this model wants in a prompt (DESIGN-MODEL-IMPORT §5.5). Empty until
   * `forge models` has fetched it.
   */
  trigger_words: string[];
  /**
   * What Civitai knows about it, normalised (§5.5), or null where nobody has
   * fetched anything. The `description_html` fields are absent unless the
   * request asked for them with `?html=1`.
   */
  source: ModelSource | null;
  thumb_path: string | null;
  thumb_url: string | null;
  output_count: number;
  /** Samples on its page (§8.3). */
  sample_count: number;
  last_used_at: number | null;
  /** True until the background hasher has read the file (§8.1). */
  hashing: boolean;
  /** Why the hasher could not read it; a file that failed is not waiting. */
  hash_error: string | null;
  /** Kept out of the Generate pickers; still listed on Models (§8.1). */
  hidden: boolean;
  present: boolean;
  /**
   * Every file on disk with this content, the one generation uses first
   * (§8.1). Identical files are one model and one entry in a listing.
   */
  files?: { path: string; name: string; kind: string }[];
}

/** The model page: the header, plus its Samples strip (§8.1, §8.3). */
export interface ModelDetail extends ModelEntry {
  samples: Sample[];
}

/** The §5.5 source record, as the model page reads it. */
export interface ModelSource {
  format?: number;
  source?: {
    kind: string;
    label: string;
    url: string | null;
    model_id: number | null;
    model_version_id: number | null;
    fetched_at: string | null;
  };
  creator?: { username: string; url: string | null } | null;
  model?: SourceDescription & { name?: string | null; tags?: string[] };
  version?: SourceDescription & {
    name?: string | null;
    base_model?: string | null;
    published_at?: string | null;
  };
  license?: Record<string, unknown> | null;
  stats?: Record<string, unknown> | null;
}

export interface SourceDescription {
  description_text?: string | null;
  /** Only present when the page asked for it (§7.5). */
  description_html?: string | null;
}

/** Where a sample or an output came from, when this app did not make it. */
export interface MediaSource {
  kind: string;
  label: string;
  url: string | null;
  imported_at: string | null;
}

export interface Sample {
  id: string;
  model_hash: string;
  path: string;
  sidecar_path: string;
  kind: string;
  source_url: string | null;
  /** The §5.4 provenance block; null when this app made it. */
  source: MediaSource | null;
  params: Record<string, unknown> | null;
  created_at: number;
  media_url: string;
  /** Promoted from an output, so Reuse Parameters works on it (§8.3). */
  reusable: boolean;
  /**
   * What made it, when it came with that — Civitai's `meta` or the file's
   * own settings, read-only (§8.3, DESIGN-MODEL-IMPORT §5.3).
   */
  raw: SampleRaw | null;
}

/** `src/media/infotext.ts`'s reading of a sample's generation data. */
export interface SampleRaw {
  format: string;
  fields: {
    prompt?: string;
    negative_prompt?: string;
    seed?: number;
    steps?: number;
    cfg?: number;
    sampler?: string;
    scheduler?: string;
    denoise?: number;
    width?: number;
    height?: number;
    model?: string;
    model_hash?: string;
    model_version_id?: number;
    clip_skip?: number;
    loras?: {
      name: string;
      weight?: number;
      hash?: string;
      model_version_id?: number;
    }[];
  };
}

/**
 * §8.1's list, kept in step with `src/workflows/types.ts` — the server
 * validates a family against that one, so a name missing here is a family the
 * UI cannot offer. It is only the fallback: `app.families` reconciles it with
 * what `/api/families` reports and with what the models on disk are already
 * filed as.
 */
export const FAMILIES = [
  "flux",
  "flux2",
  "krea2",
  "chroma",
  "sdxl",
  "anima",
  "ltx",
  "ltx-2",
  "minimax-h3",
  "moss-image",
  "z-image",
  "wan2",
  "qwen-image",
  "sd15",
  "ace-step",
  "ace-step-1.5",
  "breeze-tts",
] as const;

export interface FamilyCount {
  family: string;
  models: number;
  workflows: number;
}

/** §8.1's two background passes, as they arrive on `/ws`. */
export interface RescanProgress {
  running: boolean;
  folders_done: number;
  folders_total: number;
  models: number;
}

/** What `POST /api/maintenance/rescan-models` answers (§12). */
export interface RescanResult {
  models: number;
  queued: number;
  /** Import batches the rescan is applying, and the samples in them. */
  imports: { batches: number; samples: number };
}

export interface HashingProgress {
  running: boolean;
  done: number;
  total: number;
  current: string | null;
  bytes_done: number;
  bytes_total: number;
}

export interface StorageUse {
  files: number;
  bytes: number;
}

export interface Storage {
  data_dir: string;
  /** Where the outputs are: inside the data dir unless `outputs.dir` says otherwise. */
  outputs_dir: string;
  outputs: StorageUse;
  inputs: StorageUse;
  samples: StorageUse;
  staging: StorageUse;
  db: StorageUse;
  /** The health log of §7.1, which nothing else needs to run. */
  telemetry: StorageUse;
  total: StorageUse;
}

export interface LoraRow {
  name: string;
  strength_model: number;
  strength_clip: number;
}

// ------------------------------------------------------- telemetry (§7.1)

export type TelemetryUnit = "ms" | "bytes";

export interface TelemetryColumn {
  key: string;
  label: string;
  /**
   * `output` and `model` are cells that name something with a page of its
   * own, which the screen draws as a link to it (§11.2).
   */
  kind: "time" | "value" | "text" | "number" | "output" | "model";
}

export interface TelemetryFilterOption {
  value: string | number;
  entries: number;
}

export interface TelemetryFilter {
  /** The URL param, which is also the column it narrows. */
  key: string;
  label: string;
  /** `enum` is picked from `options`; `min` is a number the user types. */
  kind: "enum" | "min";
  column?: string;
  numeric?: boolean;
  unit?: "ms";
  options?: TelemetryFilterOption[];
}

/** One line of a report that draws more than one (§11.2). */
export interface TelemetrySeriesDef {
  key: string;
  label: string;
}

export interface TelemetryReport {
  id: string;
  title: string;
  description: string;
  unit: TelemetryUnit;
  value_label: string;
  columns: TelemetryColumn[];
  filters: TelemetryFilter[];
  /**
   * What an entry is, which is how the graph reads it (§7.1): `events` is
   * something that happened, `gauge` a level that was sampled, `total` a
   * change whose running sum is the line.
   */
  shape: "events" | "gauge" | "total";
  /** The lines the graph draws; absent when it draws one. */
  series?: TelemetrySeriesDef[];
  entries: number;
}

export interface TelemetryPoint {
  id: number;
  at: number;
  value: number;
}

/** One line's points, oldest first; `key` is null for a single-line report. */
export interface TelemetryLine {
  key: string | null;
  points: TelemetryPoint[];
}

export interface TelemetrySeries {
  report: string;
  series: TelemetryLine[];
  /** True when the oldest points were left out to stay under the cap. */
  truncated: boolean;
  total: number;
}

export interface TelemetryEntry {
  id: number;
  report: string;
  at: number;
  value: number;
  label: string | null;
  method: string | null;
  route: string | null;
  status: number | null;
  family: string | null;
  model_class: string | null;
  change: string | null;
  series: string | null;
  /** The raw entry the sidebar shows (§11.2). */
  data: Record<string, unknown>;
}

export interface TelemetryEntryPage {
  report: string;
  entries: TelemetryEntry[];
  cursor: string | null;
}

/**
 * One file in the content-addressed input store (§9). `filename` is what an
 * `image` param holds and what the graph binds; `url` is what the panel and
 * the viewer show.
 */
export interface InputMedia {
  sha256: string;
  ext: string;
  filename: string;
  kind: "image" | "audio" | "video";
  /**
   * Null for audio, which has no dimensions (DESIGN-AUDIO §4.3), and for a
   * video ffprobe could not read.
   */
  width: number | null;
  height: number | null;
  /** Audio and video: how long the clip runs. */
  duration_ms: number | null;
  bytes: number;
  url: string;
  /** The drawn waveform of an attached clip (§2.2); null for a picture. */
  waveform_url: string | null;
  derived_from_output: string | null;
}

/**
 * One output in another's provenance chain (§11.2). A node the app can no
 * longer resolve carries `deleted` and nothing else: it is the "?" marker
 * rather than a link, because the chain still has to say something was there.
 */
export interface LineageNode {
  id: string;
  family: string | null;
  kind: string | null;
  media_url: string | null;
  created_at: number | null;
  deleted: boolean;
}

/** Parents above, children below (§11.2). */
export interface Lineage {
  parents: LineageNode[];
  children: LineageNode[];
}

/** A download queue entry's state (DESIGN-DOWNLOAD-QUEUE §5). */
export type DownloadStatus =
  "pending" | "running" | "succeeded" | "skipped" | "failed" | "interrupted";

/** One `forge models --queue` run, as its `run.json` records it. */
export interface DownloadRun {
  id: string;
  attempt: number;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
  status: "running" | "succeeded" | "skipped" | "failed";
  command: string;
  host: string;
  pid: number;
  progress: { stage: string; done: number; total: number } | null;
  result: {
    sha256: string | null;
    display_name: string | null;
    fetched: string[];
    kept: string[];
    note: string | null;
  } | null;
  failure: string | null;
  reason: string | null;
}

export interface DownloadEntry {
  id: string;
  url: string;
  added_at: string;
  order: string;
  attempt: number;
  status: DownloadStatus;
  latest: DownloadRun | null;
  runs: number;
  model: { hash: string; name: string | null; imported: boolean } | null;
}

export interface DownloadsList {
  entries: DownloadEntry[];
  counts: Record<DownloadStatus, number>;
}

export interface DownloadsAdded {
  added: DownloadEntry[];
  duplicates: { url: string; id: string }[];
  invalid: string[];
}
