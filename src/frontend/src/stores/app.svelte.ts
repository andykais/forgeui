import { api } from "../api.ts";
import {
  type ComfyStatus,
  type Config,
  type DownloadsList,
  FAMILIES,
  type HashingProgress,
  type Job,
  type Layout,
  type ModelEntry,
  type Output,
  type RescanProgress,
  type Template,
  type TileSize,
  type UiScreen,
  type WorkflowSummary,
} from "../types.ts";
import { diskPath } from "../lib/paths.ts";
import { decodePreviewFrame } from "../lib/preview.ts";
import { plain } from "../lib/state.svelte.ts";

/**
 * Everything the screens share, in one place: the config (including the UI
 * preferences that live in `config.yaml`), ComfyUI's state, the workflow list,
 * and the jobs and outputs of this session. All of it is fed by `/ws`, so a
 * refresh rebuilds the same view (§5 step 6, §7).
 */

/** How far back the session grid reads; the route's own ceiling is 500. */
const SESSION_JOBS = 200;

class AppState {
  config = $state<Config | null>(null);
  comfy = $state<ComfyStatus | null>(null);
  dataDir = $state<string>("");
  /** Where `outputs/…` paths are on disk; `outputs.dir` may move it (§3). */
  outputsDir = $state<string>("");
  /**
   * When the server came up. Generate shows "this session's jobs" (§11.2),
   * and that is the line: a browser reload is the same session, a restart of
   * the app is a new one. Zero until the first status lands, which lets
   * everything through rather than hiding the session while it loads.
   */
  startedAt = $state<number>(0);
  workflows = $state<WorkflowSummary[]>([]);
  /** Every template (§4.8); the Upscale action reads it. */
  templates = $state<Template[]>([]);
  /** The download queue, pushed on `/ws` as `forge models --queue` works. */
  downloads = $state<DownloadsList | null>(null);
  loras = $state<ModelEntry[]>([]);
  /** Everything that can drive a generation, from every diffusion folder. */
  checkpoints = $state<ModelEntry[]>([]);
  /**
   * The other classes a `model` param can pick from — a workflow names its
   * text encoder and VAE as well as its base model (§5), and each picker asks
   * for its own class.
   */
  clips = $state<ModelEntry[]>([]);
  vaes = $state<ModelEntry[]>([]);
  /** ESRGAN and friends, for a workflow that scales with a model (§10). */
  upscalers = $state<ModelEntry[]>([]);
  /** The model library's two background passes (§8.1), pushed on `/ws`. */
  rescan = $state<RescanProgress | null>(null);
  hashing = $state<HashingProgress | null>(null);
  /**
   * The families the server knows, from `/api/families`. The constant is only
   * a fallback: the filters and the family pickers must not go stale when the
   * server's list grows (§8.1).
   */
  serverFamilies = $state<string[]>([]);

  /** Recent jobs, newest first: the session grid and the queue strip (§11.1). */
  jobs = $state<Job[]>([]);
  /** Output rows by id, and the ids each job produced. */
  outputs = $state<Record<string, Output>>({});
  /** Blob URLs of ComfyUI's preview frames, by job id (§5 step 6). */
  previews = $state<Record<string, string>>({});
  connected = $state(false);
  loaded = $state(false);
  error = $state<string | null>(null);

  #socket: WebSocket | null = null;
  #reconnect: ReturnType<typeof setTimeout> | null = null;
  /** So a socket opening can tell a first connection from a reconnection. */
  #everConnected = false;
  /** Coalesces the model refetch a burst of finished outputs would ask for. */
  #modelRefresh: ReturnType<typeof setTimeout> | null = null;

  get comfyReady(): boolean {
    return this.comfy?.state === "running";
  }

  /**
   * The jobs Generate calls "this session's": the ones this run of the app
   * has queued (§11.2). Before `started_at` lands there is no line to draw,
   * so everything is in — a list that flashes empty on every load would be
   * worse than one that settles a moment later.
   */
  get sessionJobs(): Job[] {
    if (this.startedAt === 0) return this.jobs;
    return this.jobs.filter((job) => job.created_at >= this.startedAt);
  }

  get activeJobs(): Job[] {
    return this.jobs.filter((job) => job.status === "queued" || job.status === "running");
  }

  get runningJob(): Job | null {
    return this.jobs.find((job) => job.status === "running") ?? null;
  }

  workflow(id: string | null | undefined): WorkflowSummary | null {
    if (!id) return null;
    return this.workflows.find((workflow) => workflow.id === id) ?? null;
  }

  /**
   * Everything an output's picture can be reused in (§10): each runnable
   * workflow with an `image` param, with its templates under it — the
   * Generate picker's own shape. The output's family comes first, then the
   * rest by family and name, so its img2img, inpaint and Upscale 2× are at
   * the top and nothing else is out of reach. Images only: none of these
   * graphs take a video.
   */
  reuseTargetsFor(output: { family: string | null; kind: string } | null): ReuseGroup[] {
    if (!output || output.kind !== "image") return [];
    const takers = this.workflows.filter(
      (workflow) => workflow.runnable && workflow.image_param !== null,
    );
    const byWorkflow = new Map<string, Template[]>();
    for (const template of this.templates) {
      if (template.problems.length > 0) continue;
      byWorkflow.set(template.workflow, [
        ...(byWorkflow.get(template.workflow) ?? []),
        template,
      ]);
    }
    const rank = (workflow: WorkflowSummary) =>
      output.family !== null && workflow.family === output.family ? 0 : 1;
    return [...takers]
      .sort(
        (a, b) =>
          rank(a) - rank(b) ||
          // A workflow nobody filed under a family goes after those that are.
          Number(a.family === null) - Number(b.family === null) ||
          (a.family ?? "").localeCompare(b.family ?? "") ||
          a.name.localeCompare(b.name),
      )
      .map((workflow) => ({
        workflow,
        sameFamily: rank(workflow) === 0,
        // An upscale first under its workflow: it is what Reuse image was
        // called before it took everything else in (§10).
        templates: [...(byWorkflow.get(workflow.id) ?? [])].sort(
          (a, b) =>
            Number(b.action === "upscale") - Number(a.action === "upscale") ||
            a.name.localeCompare(b.name),
        ),
      }));
  }

  jobOutputs(job: Job): Output[] {
    return job.outputs
      .map((id) => this.outputs[id])
      .filter(
        (output): output is Output => output !== undefined && output.deleted_at === null,
      );
  }

  async load(): Promise<void> {
    try {
      const [config, status, workflows, templates, jobs, outputs] = await Promise.all([
        api.config(),
        api.systemStatus(),
        api.workflows(),
        // A failure here costs the Upscale button, not the app.
        api.templates().catch(() => []),
        // A session's worth, because the results grid is now scoped to the
        // session and its count is shown beside the time it began (§11.2):
        // forty would have made a busy session read as forty jobs for ever.
        api.jobs({ status: "all", limit: SESSION_JOBS }),
        api.outputs({ limit: 120 }),
      ]);
      this.config = config;
      this.comfy = status.comfy;
      this.dataDir = status.data_dir;
      this.outputsDir = status.outputs_dir;
      this.startedAt = status.started_at ?? 0;
      this.workflows = workflows;
      this.templates = templates;
      this.jobs = jobs;
      this.outputs = Object.fromEntries(
        outputs.outputs.map((output) => [output.id, output]),
      );
      this.loaded = true;
      this.connect();
      this.refreshModels();
    } catch (cause) {
      this.error = cause instanceof Error ? cause.message : String(cause);
    }
  }

  /** A stored media path as an absolute one, for showing and copying (§3). */
  diskPath(path: string): string {
    return diskPath(this.dataDir, this.outputsDir, path);
  }

  /** After a reconnection: where this session starts, and what is in it. */
  async #resync(): Promise<void> {
    try {
      const [status, jobs] = await Promise.all([
        api.systemStatus(),
        api.jobs({ status: "all", limit: SESSION_JOBS }),
      ]);
      this.comfy = status.comfy;
      this.dataDir = status.data_dir;
      this.outputsDir = status.outputs_dir;
      this.startedAt = status.started_at ?? 0;
      this.jobs = jobs;
    } catch {
      // The socket is up; the next status message will carry ComfyUI's state
      // either way, and a failed resync is not worth an error banner.
    }
  }

  async refreshModels(): Promise<void> {
    const [loras, checkpoints, clips, vaes, upscalers, families] = await Promise.all([
      api.modelsOfKind("loras").catch(() => []),
      api.modelsOfClass("diffusion").catch(() => []),
      api.modelsOfClass("clip").catch(() => []),
      api.modelsOfClass("vae").catch(() => []),
      api.modelsOfClass("upscale").catch(() => []),
      api.families().catch(() => []),
    ]);
    this.loras = loras;
    this.checkpoints = checkpoints;
    this.clips = clips;
    this.vaes = vaes;
    this.upscalers = upscalers;
    this.serverFamilies = families
      .map((count) => count.family)
      .filter((family) => family !== "unset");
  }

  /**
   * Every family a chip or a picker should offer: what the server validates
   * against, plus anything the models on disk are already filed as, so a
   * family that only exists in the library is still selectable. `unset` is
   * not one of these — it is how the UI spells "no family".
   */
  get families(): string[] {
    const names = new Set<string>([...this.serverFamilies, ...FAMILIES]);
    for (const model of this.allModels) {
      if (model.family && model.family !== "unset") names.add(model.family);
    }
    // A family the config hides is not one to offer, file a model as, or
    // filter by: it is out of sight entirely (§8.1).
    const hidden = new Set(this.config?.ui.hidden_families ?? []);
    return [...names].filter((name) => !hidden.has(name));
  }

  /** Which architectures this machine has been told it does not run (§8.1). */
  get hiddenFamilies(): string[] {
    return this.config?.ui.hidden_families ?? [];
  }

  setHiddenFamilies(families: string[]): void {
    this.#patchUi({ hidden_families: families }, (ui) => {
      ui.hidden_families = families;
    });
    // Which models are listed changes with it, so the lists are refetched.
    void this.refreshModels();
  }

  /** The list a `model` param of this class picks from. */
  modelsOfClass(modelClass: string | undefined): ModelEntry[] {
    switch (modelClass) {
      case "clip":
        return this.clips;
      case "vae":
        return this.vaes;
      case "lora":
        return this.loras;
      case "upscale":
        return this.upscalers;
      default:
        return this.checkpoints;
    }
  }

  /** Every model the app knows about, for counts that span the library. */
  get allModels(): ModelEntry[] {
    return [
      ...this.checkpoints,
      ...this.loras,
      ...this.clips,
      ...this.vaes,
      ...this.upscalers,
    ];
  }

  /** Everything the pickers and the models filter name, by hash. */
  model(hash: string | null | undefined): ModelEntry | null {
    if (!hash) return null;
    return (
      this.allModels.find((model) => model.hash === hash || model.id === hash) ?? null
    );
  }

  /**
   * The model a workflow's filename refers to — `name` is the path under the
   * model folder, which is exactly what a graph binds and what a sidecar
   * records, so it identifies a file where a role does not.
   */
  modelByName(name: string | null | undefined): ModelEntry | null {
    if (!name) return null;
    return this.allModels.find((model) => model.name === name) ?? null;
  }

  /**
   * The model a recorded path refers to — telemetry files a model by its
   * path under the models folder, which is the one thing about a model that
   * does not change while it sits there. A path with nothing behind it is a
   * model that has since gone, and there is no page to send anyone to.
   */
  modelByPath(path: string | null | undefined): ModelEntry | null {
    if (!path) return null;
    return this.allModels.find((model) => model.path === path) ?? null;
  }

  /** A model's display name, wherever one is named (§8.1). */
  modelName(hash: string | null | undefined): string {
    const model = this.model(hash);
    if (model) return model.display_name;
    return hash ? `${hash.slice(0, 8)}…` : "unknown";
  }

  /** After a template is saved or deleted anywhere in this tab (§4.8). */
  async refreshDownloads(): Promise<void> {
    this.downloads = await api.downloads();
  }

  async refreshTemplates(): Promise<void> {
    this.templates = await api.templates();
  }

  async refreshWorkflows(): Promise<void> {
    this.workflows = await api.workflows();
  }

  // ------------------------------------------------------------------ events

  connect(): void {
    if (this.#socket) return;
    const url = `${location.origin.replace("http", "ws")}/ws`;
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    this.#socket = socket;
    socket.onopen = () => {
      const reconnected = this.#everConnected;
      this.connected = true;
      this.#everConnected = true;
      // The app is local, so a socket that comes back is usually a server
      // that restarted — which is a new session, and the jobs of the old one
      // are no longer this one's (§11.2). Nothing else notices a restart, so
      // without this the boundary stays where the last page load put it.
      if (reconnected) void this.#resync();
    };
    socket.onmessage = (event) => this.#onMessage(event);
    socket.onclose = () => {
      this.connected = false;
      this.#socket = null;
      // The app is local; a dropped socket means the server restarted.
      if (this.#reconnect === null) {
        this.#reconnect = setTimeout(() => {
          this.#reconnect = null;
          this.connect();
        }, 1000);
      }
    };
  }

  #onMessage(event: MessageEvent): void {
    if (typeof event.data !== "string") {
      const frame = decodePreviewFrame(new Uint8Array(event.data as ArrayBuffer));
      if (!frame) return;
      const url = URL.createObjectURL(
        new Blob([frame.image as BlobPart], {
          type: frame.format === 1 ? "image/jpeg" : "image/png",
        }),
      );
      const previous = this.previews[frame.jobId];
      this.previews = { ...this.previews, [frame.jobId]: url };
      if (previous) URL.revokeObjectURL(previous);
      return;
    }
    const message = JSON.parse(event.data) as { type: string; data: unknown };
    switch (message.type) {
      case "system_status":
        this.comfy = message.data as ComfyStatus;
        break;
      case "rescan_progress":
        this.rescan = message.data as RescanProgress;
        break;
      case "hashing_progress": {
        const progress = message.data as HashingProgress;
        const finished = this.hashing?.running === true && !progress.running;
        this.hashing = progress;
        // New hashes mean new identities, counts and thumbnails.
        if (finished) void this.refreshModels();
        break;
      }
      case "job":
        this.#mergeJob(message.data as Job);
        break;
      case "downloads":
        this.downloads = message.data as DownloadsList;
        break;
      case "output":
      case "output_deleted": {
        const output = message.data as Output;
        this.outputs = {
          ...this.outputs,
          [output.id]: {
            ...output,
            media_url: output.media_url ?? `/api/media/${output.path}`,
          },
        };
        if (message.type === "output" && output.deleted_at === null) {
          this.#touchWorkflow(output.workflow_id, {
            lastJobAt: output.created_at,
            lastOutputId: output.id,
          });
          // Every model this output used has a newer latest-generation, so
          // the picture beside it in the pickers is out of date (§8.1).
          if (output.models.length > 0) this.#refreshModelsSoon();
        }
        break;
      }
    }
  }

  /**
   * Refetch the model lists once the outputs stop arriving. The thumbnail a
   * model is pictured by is resolved on the server — which of its sample and
   * its latest generation, and whether one was chosen by hand — so the
   * client asks rather than guessing, and asking once after a batch beats
   * four requests per image.
   */
  #refreshModelsSoon(): void {
    if (this.#modelRefresh !== null) clearTimeout(this.#modelRefresh);
    this.#modelRefresh = setTimeout(() => {
      this.#modelRefresh = null;
      void this.refreshModels();
    }, 600);
  }

  #mergeJob(job: Job): void {
    const index = this.jobs.findIndex((existing) => existing.id === job.id);
    if (index < 0) {
      this.jobs = [job, ...this.jobs];
    } else {
      const next = [...this.jobs];
      next[index] = job;
      this.jobs = next;
    }
    // `last run` is on the workflow summary, which `/ws` does not resend; a
    // job is the news that it moved, so patch it here rather than making the
    // panel wait for a reload (§11.2).
    this.#touchWorkflow(job.workflow_id, { lastJobAt: job.created_at });
    if (job.status !== "running" && this.previews[job.id]) {
      const { [job.id]: done, ...rest } = this.previews;
      URL.revokeObjectURL(done);
      this.previews = rest;
    }
  }

  /** Move a workflow summary forward in place; never backward in time. */
  #touchWorkflow(
    id: string | null,
    at: { lastJobAt?: number; lastOutputId?: string },
  ): void {
    if (!id) return;
    const index = this.workflows.findIndex((workflow) => workflow.id === id);
    if (index < 0) return;
    const current = this.workflows[index]!;
    const lastJobAt = Math.max(current.last_job_at ?? 0, at.lastJobAt ?? 0);
    const lastOutputId = at.lastOutputId ?? current.last_output_id;
    if (
      lastJobAt === (current.last_job_at ?? 0) &&
      lastOutputId === current.last_output_id
    ) {
      return;
    }
    const next = [...this.workflows];
    next[index] = {
      ...current,
      last_job_at: lastJobAt === 0 ? null : lastJobAt,
      last_output_id: lastOutputId,
    };
    this.workflows = next;
  }

  // ------------------------------------------------- ui preferences (§3.1)

  tileSize(screen: UiScreen): TileSize {
    return this.config?.ui.tile_size[screen] ?? "small";
  }

  setTileSize(screen: UiScreen, size: TileSize): void {
    this.#patchUi({ tile_size: { [screen]: size } }, (ui) => {
      ui.tile_size[screen] = size;
    });
  }

  /**
   * How this screen is arranged (§11.3). The layout carries what the
   * metadata toggle used to: three of the five have a metadata pane and two
   * do not, so there is one answer rather than two that can disagree.
   */
  layout(screen: UiScreen): Layout {
    return this.config?.ui.layout[screen] ?? "columns";
  }

  setLayout(screen: UiScreen, layout: Layout): void {
    this.#patchUi({ layout: { [screen]: layout } }, (ui) => {
      ui.layout[screen] = layout;
    });
  }

  sidebarCollapsed(screen: UiScreen): boolean {
    return this.config?.ui.sidebar_collapsed[screen] ?? false;
  }

  setSidebarCollapsed(screen: UiScreen, collapsed: boolean): void {
    this.#patchUi({ sidebar_collapsed: { [screen]: collapsed } }, (ui) => {
      ui.sidebar_collapsed[screen] = collapsed;
    });
  }

  filmstripCollapsed(screen: UiScreen): boolean {
    return this.config?.ui.filmstrip_collapsed[screen] ?? false;
  }

  setFilmstripCollapsed(screen: UiScreen, collapsed: boolean): void {
    this.#patchUi({ filmstrip_collapsed: { [screen]: collapsed } }, (ui) => {
      ui.filmstrip_collapsed[screen] = collapsed;
    });
  }

  get railExpanded(): boolean {
    return this.config?.ui.rail_expanded ?? false;
  }

  setRailExpanded(expanded: boolean): void {
    this.#patchUi({ rail_expanded: expanded }, (ui) => {
      ui.rail_expanded = expanded;
    });
  }

  /**
   * The order the Workflows screen was dragged into (§4.6). Applied to the
   * list held here as well as saved, so the Generate picker follows on the
   * same frame rather than after the next fetch.
   */
  reorderWorkflows(ids: string[]): void {
    const at = new Map(ids.map((id, index) => [id, index]));
    this.workflows = [...this.workflows].sort(
      (a, b) => (at.get(a.id) ?? Infinity) - (at.get(b.id) ?? Infinity),
    );
    this.#patchUi({ workflow_order: ids }, (ui) => {
      ui.workflow_order = ids;
    });
  }

  /** What a model tile falls back to when none was chosen by hand (§8.1). */
  setModelThumbnail(choice: Config["ui"]["model_thumbnail"]): void {
    this.#patchUi({ model_thumbnail: choice }, (ui) => {
      ui.model_thumbnail = choice;
    });
    // Every tile in the app changes, so the lists behind them are refetched.
    void this.refreshModels();
  }

  /** How a painted mask is drawn, in the editor and the panel (§10). */
  get maskView(): Config["ui"]["mask_view"] {
    return this.config?.ui.mask_view ?? "tint";
  }

  setMaskView(view: Config["ui"]["mask_view"]): void {
    this.#patchUi({ mask_view: view }, (ui) => {
      ui.mask_view = view;
    });
  }

  /** Optimistic locally, then persisted: Settings has no save button (§11.2). */
  #patchUi(patch: unknown, apply: (ui: Config["ui"]) => void): void {
    if (!this.config) return;
    const next = plain(this.config);
    apply(next.ui);
    this.config = next;
    api.patchConfig({ ui: patch }).catch((cause) => {
      this.error = cause instanceof Error ? cause.message : String(cause);
    });
  }

  /**
   * The keyboard behaviours, read from `config.yaml` only (§11.4).
   *
   * A chord is never one of these. The bindings are bare keys, and several
   * are now plain letters, so without this `Ctrl+A` would move the selection
   * on its way to selecting all — and `Cmd+S` would too.
   */
  keyAction(event: KeyboardEvent): string | null {
    const keys = this.config?.keys;
    if (!keys) return null;
    for (const [action, bindings] of Object.entries(keys)) {
      if (bindings.some((binding) => matchesBinding(binding, event))) return action;
    }
    return null;
  }

  /** How an action's first binding reads on screen: `Alt+W`. */
  keyLabel(action: string): string | null {
    const binding = this.config?.keys?.[action]?.[0];
    if (!binding) return null;
    const parts = binding.split("+");
    const key = parts.pop()!;
    return [...parts, key.length === 1 ? key.toUpperCase() : key].join("+");
  }
}

const MODIFIERS = ["Alt", "Ctrl", "Meta", "Shift"] as const;

/**
 * Key names a person writes that are not what `KeyboardEvent.key` reports:
 * the space bar is " ", which nobody can read in a YAML list.
 */
const KEY_ALIASES: Record<string, string> = {
  Space: " ",
  Spacebar: " ",
  Esc: "Escape",
  Plus: "+",
};

/**
 * Whether one binding from `config.yaml` is this key press (§11.4).
 *
 * A bare binding (`a`, `ArrowLeft`) never matches a press that carries ctrl,
 * meta or alt — otherwise Ctrl+A would move the selection on its way to
 * selecting all; shift is how a capital arrives, so it is allowed. A chord
 * (`Alt+w`) matches only with exactly those modifiers held, and its letter
 * is matched by the physical key as well, because on a Mac Option+W types
 * `∑` rather than `w`.
 */
export function matchesBinding(binding: string, event: KeyboardEvent): boolean {
  const parts = binding.split("+");
  // `+` on its own, or a key name that happens to end in `+`.
  const key = parts.length > 1 && parts.at(-1) === "" ? "+" : parts.pop()!;
  const held = new Set(parts.filter((part) => part !== ""));
  if (![...held].every((part) => (MODIFIERS as readonly string[]).includes(part))) {
    return false;
  }
  // What `event.key` says for a key whose name is not what it types: the
  // space bar arrives as " ", so a binding that says `Space` must mean that.
  const typed = KEY_ALIASES[key] ?? key;
  if (held.size === 0) {
    if (event.ctrlKey || event.metaKey || event.altKey) return false;
    // Exact, so `z` (undo) and `Z` (redo) stay two bindings; a key may also
    // be named by its physical code (`Space`, `KeyW`).
    return event.key === typed || (key.length > 1 && event.code === key);
  }
  if (
    event.altKey !== held.has("Alt") ||
    event.ctrlKey !== held.has("Ctrl") ||
    event.metaKey !== held.has("Meta") ||
    (held.has("Shift") && !event.shiftKey)
  ) {
    return false;
  }
  if (event.key.toLowerCase() === typed.toLowerCase()) return true;
  if (key.length > 1 && event.code === key) return true;
  if (/^[a-z]$/i.test(key)) return event.code === `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return event.code === `Digit${key}`;
  return false;
}

/** What a Reuse image row opens (§10): a workflow, or a template on it. */
export interface ReuseTarget {
  workflow: WorkflowSummary;
  template: Template | null;
  sameFamily: boolean;
}

/** One workflow Reuse image offers, with its templates (§10). */
export interface ReuseGroup {
  workflow: WorkflowSummary;
  /** The output's own family: its runs' seeds and LoRAs carry over. */
  sameFamily: boolean;
  templates: Template[];
}

export const app = new AppState();
