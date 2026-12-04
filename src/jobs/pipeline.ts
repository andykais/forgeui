import type { Database } from "../db/sqlite.ts";
import { join } from "@std/path";
import { ulid } from "@std/ulid";
import { type DataPaths, diskPath } from "../config/paths.ts";
import { ComfyHttpError } from "../comfy/client.ts";
import {
  describeNodeErrors,
  REFUSAL_LOGGED,
  validationLog,
} from "../comfy/errors.ts";
import type { ComfyEvent, ComfyImageRef } from "../comfy/events.ts";
import type { ComfyManager } from "../comfy/manager.ts";
import {
  failInterruptedJobs,
  getJob,
  getJobByPromptId,
  getOutput,
  insertJob,
  type JobError,
  type JobRow,
  jobsInFlight,
  listOutputsForJob,
  nodeTimingsFor,
  type Origin,
  type OutputRow,
  type Progress,
  setJobPromptId,
  type SidecarModelRef,
  type TemplateRef,
  updateJobProgress,
  updateJobStatus,
} from "../db/queries.ts";
import type { WsHub } from "../http/ws.ts";
import type { OutputStore } from "../outputs/store.ts";
import type { TelemetryStore } from "../telemetry/store.ts";
import type { MemoryMonitor } from "../telemetry/memory.ts";
import { isOutputNodeType } from "../workflows/nodes.ts";
import { coerceParams } from "../workflows/coerce.ts";
import { rewriteGraph } from "../workflows/rewrite.ts";
import { applicableParams } from "../workflows/visibility.ts";
import {
  WorkflowNotFoundError,
  type WorkflowStore,
} from "../workflows/loader.ts";
import type { ApiGraph, LoraRow, Manifest } from "../workflows/types.ts";
import { isRunnable, MODEL_PARAM_CLASS } from "../workflows/types.ts";
import type { ModelClass } from "../config/types.ts";
import {
  completeJob,
  type JobOutputImages,
  removeStagingDir,
} from "./completion.ts";
import { completedProgress, ProgressTracker } from "./progress.ts";
import { parseSidecar } from "./sidecar.ts";
import { log, logError, oneLine, seconds } from "../log.ts";
import { INPUT_FILENAME, type InputStore } from "../inputs/store.ts";
import type { TemplateStore } from "../templates/store.ts";

/**
 * The job pipeline (§5): validate, rewrite, persist, submit, follow the
 * websocket, and move the results out of staging. Every state a job can be in
 * is on its row, so a browser refresh or an app restart loses nothing (§5
 * step 4, §7).
 */

/** A bad request: the route maps this to 400. */
export class JobRequestError extends Error {
  override readonly name = "JobRequestError";
}

export class ComfyOfflineError extends Error {
  override readonly name = "ComfyOfflineError";
  constructor(state: string) {
    super(`ComfyUI is not connected (${state})`);
  }
}

export class JobNotFoundError extends Error {
  override readonly name = "JobNotFoundError";
  constructor(id: string) {
    super(`no job "${id}"`);
  }
}

export class JobSubmitError extends Error {
  override readonly name = "JobSubmitError";
  readonly nodeErrors: Record<string, unknown>;
  /** The job row exists: a rejected submission is still a recorded attempt. */
  readonly job: JobRow;

  constructor(
    message: string,
    job: JobRow,
    nodeErrors: Record<string, unknown>,
  ) {
    super(message);
    this.job = job;
    this.nodeErrors = nodeErrors;
  }
}

/** How long a refused submit waits for ComfyUI's log to catch up. */
const REFUSAL_LOG_WAIT_MS = 500;

/** How often a job's progress is written to the database while it runs. */
const PROGRESS_WRITE_INTERVAL_MS = 250;

interface LiveJob {
  jobId: string;
  promptId: string | null;
  tracker: ProgressTracker;
  images: Map<string, ComfyImageRef[]>;
  lastWriteAt: number;
  finalized: boolean;
}

export interface SubmitJobBody {
  workflow_id?: unknown;
  params?: unknown;
  origin?: unknown;
  /** The id of the template the panel was filled from (§4.8). */
  template?: unknown;
}

export interface RerunJobBody {
  output_id?: unknown;
  job_id?: unknown;
  origin?: unknown;
}

/** What one origin field may hold, before it is written down (§6.2). */
const ORIGIN_LIMITS: Record<string, number> = {
  source: 120,
  project: 120,
  note: 1000,
};

/**
 * The `origin` block of a submit (§6.2).
 *
 * Absent means unknown, and stays unknown. The web app names itself `ui` and
 * the bridge fills `source` in from llama-swap (DESIGN-AGENT-LOOP §5.1) — so
 * a caller that says nothing is one we genuinely cannot name, and guessing
 * `ui` for it would file someone else's job under the one label the gallery
 * filter exists to tell apart. The model, meanwhile, has no parameter through
 * which to set `source` at all.
 *
 * Capped because this is free text from a client and it lands in a row, a
 * sidecar and a PNG chunk; a note that ran to a megabyte would be in all
 * three for ever.
 */
export function readOrigin(raw: unknown): Origin {
  if (raw === undefined || raw === null) {
    return { source: null, project: null, note: null };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new JobRequestError("origin: expected {source, project, note}");
  }
  const body = raw as Record<string, unknown>;
  const field = (key: string): string | null => {
    const value = body[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") {
      throw new JobRequestError(`origin.${key}: expected a string`);
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    if (trimmed.length > ORIGIN_LIMITS[key]!) {
      throw new JobRequestError(
        `origin.${key}: at most ${ORIGIN_LIMITS[key]} characters`,
      );
    }
    return trimmed;
  };
  return {
    source: field("source"),
    project: field("project"),
    note: field("note"),
  };
}

export interface JobRunnerOptions {
  db: Database;
  paths: DataPaths;
  workflows: WorkflowStore;
  comfy: ComfyManager;
  hub: WsHub;
  /** Used to broadcast outputs in the shape the API returns them. */
  outputs: OutputStore;
  /** The content-addressed input store an `image` param names (§9). */
  inputs?: InputStore;
  /** What a submit's `template` is checked against (§4.8). */
  templates?: TemplateStore;
  /** Fills in the hashes of models the library has already hashed (§8.1). */
  resolveModels?: (models: SidecarModelRef[]) => SidecarModelRef[];
  /** Whether a model of this class is on disk under this name (§5.1). */
  modelExists?: (name: string, modelClass: ModelClass) => boolean;
  /**
   * The name to generate with for a model picked by this name: the copy its
   * row names, when the pick is another file with the same bytes (§8.1).
   */
  canonicalModelName?: (name: string, modelClass: ModelClass) => string;
  /**
   * Whether a graph may fetch weights while it runs. Read per submit rather
   * than captured, so changing it in Settings takes effect without a restart.
   */
  allowModelDownloads?: () => boolean;
  /** The output-size report; absent in tests that do not care (§7.1). */
  telemetry?: TelemetryStore;
  /** Opens and closes the Memory Usage report's sampling window (§7.1). */
  memory?: MemoryMonitor;
  now?: () => number;
}

/**
 * Inputs whose `true` means "fetch the weights from the internet if they are
 * not here" (§4.6). Read off the packs this repo installs; a pack that
 * spells it differently is not covered, which is why this is a guard rather
 * than a guarantee.
 */
const DOWNLOAD_INPUTS = [
  "download_if_missing",
  "auto_download",
  "download_model",
] as const;

export class JobRunner {
  #db: Database;
  #paths: DataPaths;
  #workflows: WorkflowStore;
  #comfy: ComfyManager;
  #hub: WsHub;
  #outputs: OutputStore;
  #inputs: InputStore | null;
  #templates: TemplateStore | null;
  #resolveModels?: (models: SidecarModelRef[]) => SidecarModelRef[];
  #modelExists?: (name: string, modelClass: ModelClass) => boolean;
  #canonicalModelName?: (name: string, modelClass: ModelClass) => string;
  #allowModelDownloads?: () => boolean;
  #telemetry?: TelemetryStore;
  #memory?: MemoryMonitor;
  #now: () => number;
  #live = new Map<string, LiveJob>();
  #byPrompt = new Map<string, string>();
  /** The job whose node last reported executing; preview frames belong to it. */
  #currentJobId: string | null = null;
  #chain: Promise<void> = Promise.resolve();

  constructor(options: JobRunnerOptions) {
    this.#db = options.db;
    this.#paths = options.paths;
    this.#workflows = options.workflows;
    this.#comfy = options.comfy;
    this.#hub = options.hub;
    this.#outputs = options.outputs;
    this.#inputs = options.inputs ?? null;
    this.#templates = options.templates ?? null;
    this.#resolveModels = options.resolveModels;
    this.#modelExists = options.modelExists;
    this.#canonicalModelName = options.canonicalModelName;
    this.#allowModelDownloads = options.allowModelDownloads;
    this.#telemetry = options.telemetry;
    this.#memory = options.memory;
    this.#now = options.now ?? Date.now;
  }

  /** Resolves once every event handled so far has finished its work. */
  async idle(): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const chain = this.#chain;
      await chain;
      if (chain === this.#chain) return;
    }
  }

  // --------------------------------------------------------------- submitting

  async submit(body: SubmitJobBody): Promise<JobRow> {
    const workflowId = typeof body.workflow_id === "string"
      ? body.workflow_id
      : "";
    if (workflowId.length === 0) {
      throw new JobRequestError("workflow_id is required");
    }
    const workflow = this.#workflows.get(workflowId);
    if (!workflow) throw new WorkflowNotFoundError(workflowId);
    if (workflow.error !== null || !workflow.manifest) {
      throw new JobRequestError(
        `workflow "${workflowId}" cannot run: ${
          workflow.error ?? "no manifest"
        }`,
      );
    }
    if (!isRunnable(workflow)) {
      throw new JobRequestError(
        `workflow "${workflowId}" has no output node yet; open it in ComfyUI and save`,
      );
    }
    const params = typeof body.params === "object" && body.params !== null
      ? body.params as Record<string, unknown>
      : {};
    // Before the work, with the other request-shape checks: a bad origin is a
    // bad request, and finding out after the GPU has run is no use to anyone.
    const origin = readOrigin(body.origin);
    const template = this.#readTemplate(body.template, workflowId);
    // Params are checked before the connection: what is wrong with the panel
    // is wrong whether or not ComfyUI happens to be up, and saying so is more
    // use than "not connected".
    const coerced = coerceParams(workflow.manifest, params).values;
    const values = this.#canonicalModels(workflow.manifest, coerced);
    try {
      this.#assertModelsPicked(workflow.manifest, values);
      this.#assertModelsPresent(workflow.manifest, values);
      this.#assertMasksFit(workflow.manifest, values);
      this.#assertNoRuntimeDownloads(workflow.apiGraph);
      this.#assertConnected();
    } catch (cause) {
      // A refusal never reaches a job row, so this is the only record of it.
      logError(
        `generate refused for ${workflowId}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      );
      throw cause;
    }
    const jobId = ulid();
    const { graph } = rewriteGraph({
      manifest: workflow.manifest,
      graph: workflow.apiGraph,
      params: values,
      jobId,
    });

    return await this.#persistAndSubmit({
      jobId,
      workflowId,
      workflowHash: workflow.hash,
      params: values,
      graph,
      origin,
      template,
    });
  }

  /**
   * The template a submit says the panel was filled from (§4.8), as the job
   * records it: its id, and its name now. It has to exist and fill this
   * workflow — a record that named a template it could not have been is
   * worse than none.
   */
  #readTemplate(raw: unknown, workflowId: string): TemplateRef | null {
    if (raw === undefined || raw === null || raw === "") return null;
    if (typeof raw !== "string") {
      throw new JobRequestError("template: expected a template id");
    }
    const template = this.#templates?.get(raw);
    if (!template) throw new JobRequestError(`template: no template "${raw}"`);
    if (template.workflow !== workflowId) {
      throw new JobRequestError(
        `template: "${raw}" fills ${template.workflow}, not ${workflowId}`,
      );
    }
    return { id: template.id, name: template.name };
  }

  /** `Rerun now ⟳`: the frozen graph, verbatim apart from where it writes. */
  async rerun(body: RerunJobBody): Promise<JobRow> {
    this.#assertConnected();
    const source = await this.#frozenGraph(body);
    const jobId = ulid();
    const graph = restampOutputs(source.graph, jobId);
    return await this.#persistAndSubmit({
      jobId,
      workflowId: source.workflowId,
      workflowHash: source.workflowHash,
      params: source.params,
      graph,
      // A rerun is its own run: the origin is whoever asked for *this* one,
      // not whoever asked for the original. Inheriting it would file a
      // person's rerun under the model that made the first.
      origin: readOrigin(body.origin),
      // The template, though, is kept: a rerun replays the same values, and
      // they came from where the original's did (§4.8).
      template: source.template,
    });
  }

  async #frozenGraph(body: RerunJobBody): Promise<{
    graph: ApiGraph;
    params: Record<string, unknown>;
    workflowId: string | null;
    workflowHash: string | null;
    template: TemplateRef | null;
  }> {
    if (typeof body.job_id === "string" && body.job_id.length > 0) {
      const job = getJob(this.#db, body.job_id);
      if (!job) throw new JobNotFoundError(body.job_id);
      if (Object.keys(job.api_graph).length === 0) {
        throw new JobRequestError(`job "${job.id}" has no graph to rerun`);
      }
      return {
        graph: job.api_graph,
        params: job.params,
        workflowId: job.workflow_id,
        workflowHash: job.workflow_hash,
        template: job.template,
      };
    }
    if (typeof body.output_id === "string" && body.output_id.length > 0) {
      const output = getOutput(this.#db, body.output_id);
      if (!output) throw new JobNotFoundError(body.output_id);
      // The sidecar is the source of truth, and it works even if the
      // workflow has been deleted since (§6.1).
      const sidecar = parseSidecar(
        await Deno.readTextFile(diskPath(this.#paths, output.sidecar_path)),
        output.sidecar_path,
      );
      if (!sidecar.api_graph || Object.keys(sidecar.api_graph).length === 0) {
        throw new JobRequestError(
          `output "${output.id}" has no api_graph in its sidecar`,
        );
      }
      return {
        graph: sidecar.api_graph as ApiGraph,
        params: sidecar.params,
        workflowId: sidecar.workflow?.id ?? output.workflow_id,
        workflowHash: sidecar.workflow?.hash ?? output.workflow_hash,
        template: output.template,
      };
    }
    throw new JobRequestError("rerun needs an output_id or a job_id");
  }

  /**
   * Push every stored input the graph names up to ComfyUI (§9 steps 3-4).
   *
   * Found by the filename rather than by walking the manifest, because the
   * frozen graph a rerun replays has no manifest behind it any more — and
   * `comfy-input/` is a cache that is swept on startup, so a rerun of a job
   * from last week has to put the file back before it can run. A stored
   * input's name *is* its sha256, so the graph says what it needs.
   */
  async #uploadInputs(graph: ApiGraph): Promise<void> {
    if (!this.#inputs) return;
    const wanted = new Set<string>();
    for (const node of Object.values(graph)) {
      for (const value of Object.values(node.inputs)) {
        if (typeof value !== "string") continue;
        const match = INPUT_FILENAME.exec(value);
        if (match) wanted.add(match[1]!);
      }
    }
    for (const sha256 of wanted) {
      const stored = this.#inputs.get(sha256);
      if (!stored) {
        throw new JobRequestError(
          `the input ${sha256.slice(0, 12)}… is not in the store any more; ` +
            `attach it again`,
        );
      }
      const bytes = await this.#inputs.read(sha256);
      await this.#comfy.client.uploadImage(
        stored.filename,
        bytes,
        stored.contentType,
      );
    }
  }

  /** §9 step 5: what each finished output was generated from. */
  #linkInputs(outputIds: string[], params: Record<string, unknown>): void {
    if (!this.#inputs || outputIds.length === 0) return;
    for (const [key, value] of Object.entries(params)) {
      if (typeof value !== "string") continue;
      const match = INPUT_FILENAME.exec(value);
      if (!match) continue;
      for (const outputId of outputIds) {
        this.#inputs.link(outputId, match[1]!, key);
      }
    }
  }

  async #persistAndSubmit(input: {
    jobId: string;
    workflowId: string | null;
    workflowHash: string | null;
    params: Record<string, unknown>;
    graph: ApiGraph;
    origin: Origin;
    template: TemplateRef | null;
  }): Promise<JobRow> {
    // Truncated to the second because the sidecar is the source of truth and
    // §6.2 records `created_at` to the second: this keeps the row, the sidecar
    // and the `outputs/YYYY/MM/DD` directory in exact agreement, so `reindex`
    // reproduces the row rather than approximating it. Durations come from
    // started_at/finished_at, which stay at millisecond precision.
    // The files first, and before the row: a graph that names an input
    // ComfyUI has never seen fails at load, and an input the store has lost
    // is as much a bad request as an empty prompt is — neither should leave
    // a failed job behind to explain (§9).
    await this.#uploadInputs(input.graph);
    const createdAt = Math.floor(this.#now() / 1000) * 1000;
    insertJob(this.#db, {
      id: input.jobId,
      workflow_id: input.workflowId,
      workflow_hash: input.workflowHash,
      params: input.params,
      api_graph: input.graph,
      origin: input.origin,
      template: input.template,
      created_at: createdAt,
    });
    // The prompt id is ours and is recorded first, so events that arrive
    // while `/prompt` is still in flight already have a job to belong to.
    const promptId = crypto.randomUUID();
    setJobPromptId(this.#db, input.jobId, promptId);
    this.#byPrompt.set(promptId, input.jobId);
    this.#live.set(input.jobId, {
      jobId: input.jobId,
      promptId,
      tracker: new ProgressTracker(input.graph, {
        now: this.#now,
        weights: nodeTimingsFor(this.#db, input.workflowHash),
      }),
      images: new Map(),
      lastWriteAt: 0,
      finalized: false,
    });
    this.#broadcastJob(input.jobId);
    // Before the POST, because the row is what makes it a queued job and
    // ComfyUI can answer `execution_start` before `/prompt` returns.
    log(
      `job ${input.jobId} queued — ${this.#labelFor(input.workflowId)}${
        this.#promptOf(input.workflowId, input.params)
      }`,
    );

    // Where ComfyUI's log is before it sees this graph: a refusal's reasons
    // are printed while the request is in flight (DESIGN §12).
    const logMark = this.#comfy.logMark();
    try {
      const { prompt_id } = await this.#comfy.client.prompt(
        input.graph,
        promptId,
      );
      if (prompt_id !== promptId) {
        // An older ComfyUI ignored our id; go with the one it chose.
        setJobPromptId(this.#db, input.jobId, prompt_id);
        this.#byPrompt.set(prompt_id, input.jobId);
        const live = this.#live.get(input.jobId);
        if (live) live.promptId = prompt_id;
      }
      this.#broadcastJob(input.jobId);
      return this.#requireJob(input.jobId);
    } catch (cause) {
      const nodeErrors = cause instanceof ComfyHttpError
        ? cause.nodeErrors
        : {};
      const comfyLog = logMark === null || !(cause instanceof ComfyHttpError)
        ? []
        : await this.#refusalLog(logMark);
      let message = cause instanceof Error ? cause.message : String(cause);
      // The reasons are normally in node_errors, already in the message. When
      // ComfyUI's answer carried none, its log is the only account there is.
      if (describeNodeErrors(nodeErrors).length === 0 && comfyLog.length > 0) {
        message = `${message}\nComfyUI's log while it checked the graph:\n${
          comfyLog.join("\n")
        }`;
      }
      // The card's header names the node a run failed at; a refused graph
      // names the first node ComfyUI refused, the rest are in the message.
      const [firstId, first] = Object.entries(nodeErrors)[0] ?? [];
      const firstType = (first as { class_type?: unknown } | undefined)
        ?.class_type;
      const error: JobError = {
        type: "submit_failed",
        message,
        ...(firstId === undefined ? {} : {
          node_id: firstId,
          node_type: typeof firstType === "string" ? firstType : null,
        }),
        node_errors: nodeErrors,
        ...(comfyLog.length > 0 ? { comfy_log: comfyLog } : {}),
      };
      this.#fail(input.jobId, error);
      throw new JobSubmitError(
        error.message,
        this.#requireJob(input.jobId),
        error.node_errors ?? {},
      );
    }
  }

  /**
   * ComfyUI's log lines about a refused prompt, read on from `mark`.
   *
   * ComfyUI logs `invalid prompt: …` just before it answers, but the line
   * comes through a pipe and can land a moment after the answer does, so
   * wait briefly for it rather than read a log that is still arriving.
   */
  async #refusalLog(mark: number): Promise<string[]> {
    const deadline = Date.now() + REFUSAL_LOG_WAIT_MS;
    while (
      !this.#comfy.logSince(mark).some((line) => REFUSAL_LOGGED.test(line)) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return validationLog(this.#comfy.logSince(mark));
  }

  // -------------------------------------------------------------- cancelling

  /** `POST /api/jobs/:id/cancel`: interrupt if running, dequeue if queued. */
  async cancel(id: string): Promise<JobRow> {
    const job = getJob(this.#db, id);
    if (!job) throw new JobNotFoundError(id);
    if (job.status !== "queued" && job.status !== "running") return job;

    if (job.prompt_id && job.status === "running") {
      await this.#comfy.client.interrupt(job.prompt_id).catch(() => {});
      // ComfyUI answers with execution_interrupted; if the socket is down the
      // next reconcile settles it from /history.
      return this.#requireJob(id);
    }
    if (job.prompt_id) {
      await this.#comfy.client.deleteQueued([job.prompt_id]).catch(() => {});
    }
    await this.#markCancelled(id);
    return this.#requireJob(id);
  }

  /** `POST /api/jobs/clear`: cancel every queued job, leave the running one. */
  async clearQueue(): Promise<JobRow[]> {
    const queued = jobsInFlight(this.#db).filter((job) =>
      job.status === "queued"
    );
    if (queued.length === 0) return [];
    await this.#comfy.client.clearQueue().catch(() => {});
    for (const job of queued) await this.#markCancelled(job.id);
    return queued.map((job) => this.#requireJob(job.id));
  }

  async #markCancelled(id: string): Promise<void> {
    if (!this.#inFlight(id)) return;
    updateJobStatus(this.#db, id, {
      status: "cancelled",
      finished_at: this.#now(),
    });
    await removeStagingDir(this.#paths, id);
    this.#forget(id);
    this.#broadcastJob(id);
    log(`job ${id} cancelled`);
  }

  // ------------------------------------------------------------------ events

  /** Wired to the ComfyUI websocket; ordering per job is preserved. */
  handleEvent(event: ComfyEvent): void {
    if (event.type === "preview") {
      if (this.#currentJobId) {
        this.#hub.broadcastPreview(
          this.#currentJobId,
          event.format,
          event.bytes,
        );
      }
      return;
    }
    if (event.type === "status") {
      this.#hub.broadcast({
        type: "system_status",
        data: this.#comfy.status(),
      });
      return;
    }
    const promptId = event.prompt_id;
    if (!promptId) return;
    const jobId = this.#jobIdFor(promptId);
    if (!jobId) return;

    switch (event.type) {
      case "execution_start": {
        const live = this.#ensureLive(jobId);
        live.tracker.start();
        this.#currentJobId = jobId;
        // A generation is under way: the Memory Usage report samples now,
        // every ten seconds, and again when this closes (§7.1).
        this.#memory?.generationStarted(jobId);
        updateJobStatus(this.#db, jobId, {
          status: "running",
          started_at: this.#now(),
          progress: live.tracker.snapshot(),
        });
        this.#broadcastJob(jobId);
        log(`job ${jobId} started — ${live.tracker.nodeTotal} nodes`);
        return;
      }
      case "execution_cached": {
        const live = this.#ensureLive(jobId);
        live.tracker.cached(event.nodes);
        this.#publishProgress(live, true);
        return;
      }
      case "executing": {
        const live = this.#ensureLive(jobId);
        this.#currentJobId = jobId;
        live.tracker.executing(event.node);
        if (event.node === null) {
          // Older ComfyUI marks the end of a prompt this way.
          this.#enqueue(() => this.#finalize(jobId));
          return;
        }
        this.#publishProgress(live, true);
        return;
      }
      case "progress": {
        const live = this.#ensureLive(jobId);
        live.tracker.progress(event.node, event.value, event.max);
        this.#publishProgress(live, false);
        return;
      }
      case "executed": {
        const live = this.#ensureLive(jobId);
        if (event.images.length > 0) live.images.set(event.node, event.images);
        return;
      }
      case "execution_success":
        this.#enqueue(() => this.#finalize(jobId));
        return;
      case "execution_error":
        this.#enqueue(async () => {
          await this.#failAndClean(jobId, {
            type: event.exception_type,
            message: event.exception_message,
            node_id: event.node_id,
            node_type: event.node_type,
            traceback: event.traceback,
          });
        });
        return;
      case "execution_interrupted":
        this.#enqueue(() => this.#markCancelled(jobId));
        return;
    }
  }

  #publishProgress(live: LiveJob, force: boolean): void {
    const progress = live.tracker.snapshot();
    const now = this.#now();
    // Throttle the writes, not the pushes: clients see every frame, while the
    // row keeps a recent-enough copy for a refresh (§5 step 6).
    if (force || now - live.lastWriteAt >= PROGRESS_WRITE_INTERVAL_MS) {
      live.lastWriteAt = now;
      updateJobProgress(this.#db, live.jobId, progress);
    }
    this.#broadcastJob(live.jobId, progress);
  }

  // -------------------------------------------------------------- finishing

  async #finalize(jobId: string, images?: JobOutputImages[]): Promise<void> {
    const live = this.#live.get(jobId);
    if (live?.finalized) return;
    const job = getJob(this.#db, jobId);
    if (!job || (job.status !== "running" && job.status !== "queued")) return;
    if (live) live.finalized = true;

    const at = this.#now();
    live?.tracker.finish(at);
    const collected = images ??
      [...(live?.images ?? new Map())].map(([node, files]) => ({
        node,
        files,
      }));

    try {
      const manifest = this.#manifestFor(job);
      const result = await completeJob({
        db: this.#db,
        paths: this.#paths,
        job,
        manifest,
        images: collected,
        timing: {
          total_ms: live?.tracker.totalMs(at) ?? 0,
          nodes: live?.tracker.timings() ?? {},
        },
        createdAt: new Date(job.created_at),
        resolveModels: this.#resolveModels,
      });
      updateJobStatus(this.#db, jobId, {
        status: "done",
        finished_at: at,
        progress: completedProgress(live?.tracker.nodeTotal ?? 1),
        error: null,
      });
      this.#forget(jobId);
      this.#broadcastJob(jobId);
      log(
        `job ${jobId} finished in ${
          seconds(
            live?.tracker.totalMs(at) ??
              at - (job.started_at ?? job.created_at),
          )
        } — ${result.outputs.length} output${
          result.outputs.length === 1 ? "" : "s"
        }${result.outputs.map((output) => `\n  ${output.path}`).join("")}`,
      );
      this.#linkInputs(
        result.outputs.map((output) => output.id),
        job.params,
      );
      for (const output of result.outputs) {
        this.#hub.broadcast({
          type: "output",
          data: this.#outputs.view(output),
        });
      }
      await this.#recordOutputSizes(result.outputs);
    } catch (cause) {
      await this.#failAndClean(jobId, {
        type: "completion_failed",
        message: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }

  async #failAndClean(jobId: string, error: JobError): Promise<void> {
    this.#fail(jobId, error);
    await removeStagingDir(this.#paths, jobId);
  }

  #fail(jobId: string, error: JobError): void {
    if (!this.#inFlight(jobId)) return;
    updateJobStatus(this.#db, jobId, {
      status: "failed",
      finished_at: this.#now(),
      error,
    });
    this.#forget(jobId);
    this.#broadcastJob(jobId);
    logError(
      `job ${jobId} failed — ${error.type}: ${oneLine(error.message, 160)}${
        error.node_id ? ` (node ${error.node_id})` : ""
      }`,
    );
  }

  // ------------------------------------------------------------- recovering

  /**
   * Startup (§M2): a job that was running when the app stopped is recorded as
   * failed, and staging directories with no job behind them are swept (§6.3).
   */
  async sweepAtStartup(): Promise<{ failed: string[]; removed: string[] }> {
    const failed = failInterruptedJobs(this.#db, {
      type: "app_restarted",
      message: "the app restarted while this job was running",
    }, this.#now());
    for (const id of failed) this.#broadcastJob(id);

    const keep = new Set(jobsInFlight(this.#db).map((job) => job.id));
    const removed: string[] = [];
    try {
      for await (const entry of Deno.readDir(this.#paths.staging)) {
        if (!entry.isDirectory || keep.has(entry.name)) continue;
        await Deno.remove(join(this.#paths.staging, entry.name), {
          recursive: true,
        });
        removed.push(entry.name);
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return { failed, removed };
  }

  /**
   * Called on every (re)connection: ask ComfyUI what became of the jobs the
   * app still thinks are in flight. This is how a disconnect mid-job, or a
   * ComfyUI that died before `executed`, ends up resolved.
   */
  async reconcile(): Promise<void> {
    const inFlight = jobsInFlight(this.#db);
    if (inFlight.length === 0) return;

    let queued: Set<string>;
    try {
      const queue = await this.#comfy.client.queue();
      queued = new Set(
        [...queue.running, ...queue.pending].map((item) => item.prompt_id),
      );
    } catch {
      return; // Not connected after all; the next reconnect tries again.
    }

    for (const job of inFlight) {
      if (!job.prompt_id) {
        // Never made it to ComfyUI, and the submit path already failed it.
        continue;
      }
      this.#byPrompt.set(job.prompt_id, job.id);
      if (queued.has(job.prompt_id)) continue;

      const history = await this.#comfy.client.history(job.prompt_id).catch(
        () => null,
      );
      if (history === null) {
        await this.#failAndClean(job.id, {
          type: "lost",
          message: "ComfyUI has no record of this job",
        });
        continue;
      }
      const interrupted = history.messages.some(
        ([type]) => type === "execution_interrupted",
      );
      if (interrupted) {
        await this.#markCancelled(job.id);
        continue;
      }
      if (history.status === "error") {
        const [, data] = history.messages.find(([type]) =>
          type === "execution_error"
        ) ?? [];
        await this.#failAndClean(job.id, {
          type: typeof data?.exception_type === "string"
            ? data.exception_type
            : "execution_error",
          message: typeof data?.exception_message === "string"
            ? data.exception_message
            : "ComfyUI reported an error while the app was not listening",
          node_id: typeof data?.node_id === "string" ? data.node_id : null,
        });
        continue;
      }
      const images = Object.entries(history.outputs).map(([node, files]) => ({
        node,
        files,
      }));
      if (images.length === 0) {
        await this.#failAndClean(job.id, {
          type: "lost",
          message: "ComfyUI finished this job without writing any files",
        });
        continue;
      }
      // It finished while the app was away: pick the results up now.
      this.#ensureLive(job.id).tracker.start(job.started_at ?? job.created_at);
      await this.#finalize(job.id, images);
    }
  }

  // ----------------------------------------------------------------- helpers

  jobWithOutputs(id: string): JobRow & { outputs: string[] } {
    const job = getJob(this.#db, id);
    if (!job) throw new JobNotFoundError(id);
    return {
      ...job,
      outputs: listOutputsForJob(this.#db, id).map((output) => output.id),
    };
  }

  /** True while the job can still change state on its own. */
  #inFlight(id: string): boolean {
    const status = getJob(this.#db, id)?.status;
    return status === "queued" || status === "running";
  }

  /**
   * One model, one file (§8.1): a pick of any copy of a model is generated
   * with as the copy the model's row names, so the job, its sidecar and the
   * graph ComfyUI loads all agree on one path however the copy was chosen —
   * a picker, a template saved before the copies were collapsed, or an
   * agent that passed the other name.
   */
  #canonicalModels(
    manifest: Manifest,
    values: Record<string, unknown>,
  ): Record<string, unknown> {
    const canonical = this.#canonicalModelName;
    if (!canonical) return values;
    const out = { ...values };
    for (const param of manifest.params) {
      const value = out[param.key];
      if (param.type === "lora_list") {
        if (!Array.isArray(value)) continue;
        out[param.key] = (value as LoraRow[]).map((row) => ({
          ...row,
          name: canonical(row.name, "lora"),
        }));
        continue;
      }
      if (
        param.type !== "model" && param.type !== "text_encoder" &&
        param.type !== "vae"
      ) {
        continue;
      }
      if (typeof value !== "string" || value.length === 0) continue;
      const modelClass = param.filter?.class ?? MODEL_PARAM_CLASS[param.type];
      out[param.key] = canonical(value, modelClass);
    }
    return out;
  }

  /**
   * Refuse a model param that applies (§4.3) but names no file.
   *
   * A workflow can ship a picker empty on purpose, because no one file is
   * right for everyone: the img2img upscale model is the case. Left empty
   * where the run reads it, ComfyUI refuses the graph after the GPU has
   * changed hands; said here, it names the field to fill. A picker on a
   * branch a switch turns off carries a `when`, so it does not apply and is
   * not asked for.
   *
   * Applicability is the manifest's alone. A user workflow with an empty
   * picker on a branch no output reaches, and no `when` saying so, ran
   * before (ComfyUI skips nodes no output needs) and is refused now; the fix
   * is a `when` on that param, not reachability logic here.
   */
  #assertModelsPicked(
    manifest: Manifest,
    values: Record<string, unknown>,
  ): void {
    const unpicked = applicableParams(manifest, values).filter((param) =>
      (param.type === "model" || param.type === "text_encoder" ||
        param.type === "vae") &&
      (typeof values[param.key] !== "string" || values[param.key] === "")
    );
    if (unpicked.length > 0) {
      throw new JobRequestError(
        `no model picked for ${
          unpicked.map((param) => param.label ?? param.key).join(", ")
        }. Pick one, or turn off the setting that needs it.`,
      );
    }
  }

  /**
   * Refuse a job whose model, text encoder, VAE or LoRA is not on disk. The bundled
   * workflows ship the filenames their source template used, which are not
   * the filenames on anyone else's machine, and without this the job is
   * queued and ComfyUI fails somewhere the user has to go digging for. Naming
   * the param and the value is enough to fix it in the panel.
   *
   * Only the params that apply (§4.3). A model on a branch the run has
   * switched off is not a model the run needs: LTX-2.3 carries a LoRA for its
   * prompt enhancer, and checking it with the enhancer off refused every
   * generation over a file that would never have been opened.
   */
  #assertModelsPresent(
    manifest: Manifest,
    values: Record<string, unknown>,
  ): void {
    if (!this.#modelExists) return;
    const missing: string[] = [];
    for (const param of applicableParams(manifest, values)) {
      // A LoRA row names a file just as a loader does, and a misspelt one
      // used to be found only by ComfyUI, after the GPU had changed hands.
      if (param.type === "lora_list") {
        for (const row of values[param.key] as LoraRow[]) {
          if (this.#modelExists(row.name, "lora")) continue;
          missing.push(`${param.label ?? param.key} ("${row.name}")`);
        }
        continue;
      }
      if (
        param.type !== "model" && param.type !== "text_encoder" &&
        param.type !== "vae"
      ) {
        continue;
      }
      const name = values[param.key];
      if (typeof name !== "string" || name.length === 0) continue;
      const modelClass = param.filter?.class ?? MODEL_PARAM_CLASS[param.type];
      if (this.#modelExists(name, modelClass)) continue;
      missing.push(`${param.label ?? param.key} ("${name}")`);
    }
    if (missing.length > 0) {
      throw new JobRequestError(
        `not in your model folders: ${missing.join(", ")}. ` +
          `Pick one that is, or add the file and rescan.`,
      );
    }
  }

  /**
   * Refuse a mask painted on a picture of another size (§9). ComfyUI would
   * stretch it over the image without a word, and repaint somewhere other
   * than where it was painted — the panel can say "repaint it", a finished
   * job cannot. Inputs the store does not know are left to the upload step,
   * which has its own, better message for them.
   */
  #assertMasksFit(manifest: Manifest, values: Record<string, unknown>): void {
    if (!this.#inputs) return;
    for (const param of applicableParams(manifest, values)) {
      if (param.type !== "mask" || param.of === undefined) continue;
      const mask = this.#storedInput(values[param.key]);
      const image = this.#storedInput(values[param.of]);
      if (!mask || !image) continue;
      if (mask.width === null || image.width === null) continue;
      if (mask.width === image.width && mask.height === image.height) continue;
      throw new JobRequestError(
        `${param.key}: painted on a ${mask.width}×${mask.height} picture, ` +
          `but ${param.of} is ${image.width}×${image.height}; paint it again ` +
          `over this image`,
      );
    }
  }

  #storedInput(value: unknown) {
    if (typeof value !== "string") return null;
    const match = value.match(INPUT_FILENAME);
    return match ? this.#inputs?.get(match[1]!) ?? null : null;
  }

  /**
   * Refuse a graph that would fetch weights while it runs (§4.6).
   *
   * Several node packs offer an input that downloads a checkpoint on first
   * use. It is meant kindly, and it makes a generation unpredictable: the
   * run either takes ten seconds or five gigabytes, depending on what is
   * already on disk, and it fails with a network error rather than a missing
   * file. Weights should be something you put there on purpose.
   *
   * A name list rather than something cleverer, because the prompt format
   * carries no notion of "this input reaches the network" — these are the
   * spellings the packs this repo knows about use. It is not exhaustive and
   * cannot be; `comfy.allow_model_downloads` turns the whole check off.
   */
  #assertNoRuntimeDownloads(graph: ApiGraph): void {
    if (this.#allowModelDownloads?.() ?? false) return;
    const offenders: string[] = [];
    for (const [id, node] of Object.entries(graph)) {
      for (const input of DOWNLOAD_INPUTS) {
        if (node.inputs[input] === true) {
          offenders.push(`node ${id} (${node.class_type}).${input}`);
        }
      }
    }
    if (offenders.length > 0) {
      throw new JobRequestError(
        `this graph would download models while it runs: ` +
          `${offenders.join(", ")}. Turn that input off and put the weights ` +
          `on disk yourself, or set comfy.allow_model_downloads: true.`,
      );
    }
  }

  /** The workflow's name if it still exists, else the id the job carries. */
  #labelFor(workflowId: string | null): string {
    if (!workflowId) return "a frozen graph";
    return this.#workflows.get(workflowId)?.manifest?.name ?? workflowId;
  }

  /**
   * What the log line calls this run by: the param the workflow names as its
   * prompt, then its first text param, which is the same thing everywhere a
   * workflow has only one. A rerun has no workflow to ask, so it falls back
   * to the names a prompt goes by.
   */
  #promptOf(
    workflowId: string | null,
    params: Record<string, unknown>,
  ): string {
    const manifest = workflowId
      ? this.#workflows.get(workflowId)?.manifest
      : null;
    const keys = manifest
      ? [
        ...(manifest.prompt ? [manifest.prompt] : []),
        ...manifest.params.filter((param) => param.type === "text").map((
          param,
        ) => param.key),
      ]
      : ["prompt", "positive", "text"];
    for (const key of keys) {
      const value = params[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return `: ${oneLine(value)}`;
      }
    }
    return "";
  }

  #assertConnected(): void {
    if (!this.#comfy.connected) {
      throw new ComfyOfflineError(this.#comfy.state);
    }
  }

  #manifestFor(job: JobRow): Manifest | null {
    if (!job.workflow_id) return null;
    return this.#workflows.get(job.workflow_id)?.manifest ?? null;
  }

  #jobIdFor(promptId: string): string | null {
    const known = this.#byPrompt.get(promptId);
    if (known) return known;
    const job = getJobByPromptId(this.#db, promptId);
    if (!job) return null;
    this.#byPrompt.set(promptId, job.id);
    return job.id;
  }

  #ensureLive(jobId: string): LiveJob {
    const existing = this.#live.get(jobId);
    if (existing) return existing;
    const job = getJob(this.#db, jobId);
    const live: LiveJob = {
      jobId,
      promptId: job?.prompt_id ?? null,
      tracker: new ProgressTracker(job?.api_graph ?? {}, {
        now: this.#now,
        weights: nodeTimingsFor(this.#db, job?.workflow_hash ?? null),
      }),
      images: new Map(),
      lastWriteAt: 0,
      finalized: false,
    };
    this.#live.set(jobId, live);
    return live;
  }

  /**
   * One entry per file the job produced (§7.1). The size is read from disk
   * because the row does not carry one, and a file that has already moved on
   * is simply not reported.
   */
  async #recordOutputSizes(outputs: OutputRow[]): Promise<void> {
    const telemetry = this.#telemetry;
    if (!telemetry || outputs.length === 0) return;
    for (const output of outputs) {
      let bytes: number;
      try {
        bytes = (await Deno.stat(diskPath(this.#paths, output.path))).size;
      } catch {
        continue;
      }
      telemetry.recordOutput({
        output_id: output.id,
        path: output.path,
        bytes,
        kind: output.kind,
        family: output.family,
        workflow_id: output.workflow_id,
        job_id: output.job_id,
        created_at: output.created_at,
      });
    }
  }

  #forget(jobId: string): void {
    this.#memory?.generationFinished(jobId);
    const live = this.#live.get(jobId);
    if (live?.promptId) this.#byPrompt.delete(live.promptId);
    this.#live.delete(jobId);
    if (this.#currentJobId === jobId) this.#currentJobId = null;
  }

  #requireJob(id: string): JobRow {
    const job = getJob(this.#db, id);
    if (!job) throw new JobNotFoundError(id);
    return job;
  }

  #broadcastJob(id: string, progress?: Progress): void {
    const job = getJob(this.#db, id);
    if (!job) return;
    this.#hub.broadcast({
      type: "job",
      data: {
        ...job,
        ...(progress ? { progress } : {}),
        outputs: job.status === "done"
          ? listOutputsForJob(this.#db, id).map((output) => output.id)
          : [],
      },
    });
  }

  #enqueue(work: () => Promise<void>): void {
    this.#chain = this.#chain.then(work).catch((error) => {
      console.error("job pipeline failed:", error);
    });
  }
}

/**
 * A frozen graph writes into its original job's staging directory, so a rerun
 * has to be re-stamped or its files would land under the old job id (§5 step
 * 3). Nothing else about the graph is touched — that is the point of a rerun.
 */
export function restampOutputs(graph: ApiGraph, jobId: string): ApiGraph {
  const copy = structuredClone(graph);
  let stamped = 0;
  for (const node of Object.values(copy)) {
    const isOutput = isOutputNodeType(node.class_type) ||
      typeof node.inputs.filename_prefix === "string";
    if (!isOutput) continue;
    node.inputs.filename_prefix = `${jobId}/out`;
    stamped++;
  }
  if (stamped === 0) {
    throw new JobRequestError(
      "this graph has no save node, so it cannot be rerun",
    );
  }
  return copy;
}
