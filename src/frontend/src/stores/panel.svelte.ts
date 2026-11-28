import { api } from "../api.ts";
import type {
  LayoutBox,
  LoraRow,
  Manifest,
  Param,
  Template,
  WorkflowDetail,
} from "../types.ts";
import { withInputs } from "../types.ts";
import { app } from "./app.svelte.ts";
import { plain } from "../lib/state.svelte.ts";
import { applicableParams } from "../lib/applies.ts";
import { sizeForImage } from "../lib/size.ts";

/**
 * The Generate param panel (§11.2, §11.3). Selecting a workflow fills the
 * panel from the most recent job for that workflow, falling back to manifest
 * defaults — the job history *is* the sticky-defaults store, there is no
 * separate one.
 */

export function defaultFor(param: Param): unknown {
  switch (param.type) {
    case "text":
      return (param.default as string) ?? "";
    case "int":
    case "float":
      return (param.default as number) ?? param.min ?? 0;
    case "bool":
      return (param.default as boolean) ?? false;
    case "enum":
      return (param.default as string) ?? param.options?.[0] ?? "";
    case "seed":
      return (param.default as number) ?? -1;
    case "size":
      return [...((param.default as [number, number]) ?? [1024, 1024])];
    case "model":
    case "text_encoder":
    case "vae":
      return (param.default as string) ?? "";
    case "lora_list":
      return ((param.default as LoraRow[]) ?? []).map((row) => ({ ...row }));
    case "boxes":
      return structuredClone((param.default as LayoutBox[] | undefined) ?? []);
    default:
      return null;
  }
}

export function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

/**
 * Reuse Parameters' mapping (§6.4): fill by key, keep manifest defaults for
 * keys the caller did not send, and report keys the manifest no longer has so
 * the panel can warn about them.
 */
export function fillValues(
  manifest: Manifest,
  params: Record<string, unknown>,
): { values: Record<string, unknown>; warnings: string[] } {
  const values: Record<string, unknown> = {};
  for (const param of manifest.params) {
    const provided = params[param.key];
    values[param.key] = provided === undefined
      ? defaultFor(param)
      : plain(provided);
  }
  const known = new Set(manifest.params.map((param) => param.key));
  return {
    values,
    warnings: Object.keys(params).filter((key) => !known.has(key)),
  };
}

class PanelState {
  workflowId = $state<string | null>(null);
  detail = $state<WorkflowDetail | null>(null);
  values = $state<Record<string, unknown>>({});
  /** Keys the last job had that this manifest no longer exposes (§6.4). */
  warnings = $state<string[]>([]);
  /** §11.3: 🔒 pins the field; unlocked means a fresh seed each run. */
  seedLocked = $state(false);
  /** The seed the last run actually used, shown greyed while unlocked. */
  lastSeed = $state<number | null>(null);
  /**
   * The template this panel was filled from (§4.8), while it still applies:
   * what it asks for is required here. Choosing a workflow, or filling the
   * panel any other way, drops it.
   */
  template = $state<Template | null>(null);
  submitting = $state(false);
  submitError = $state<string | null>(null);
  loading = $state(false);
  /**
   * Keys the user has edited since the current fill started. Filling the panel
   * from the last job is a round trip, and whatever was typed during it has to
   * survive.
   */
  #touched = new Set<string>();

  /**
   * The workflow's manifest, with what the applied template asks for marked
   * required (§4.8) — so the panel badges it and Generate waits for it, by
   * the same rule as any required field. The server checks the workflow's
   * own manifest: asking is the panel's rule, not the job's.
   */
  get manifest(): Manifest | null {
    const manifest = this.detail?.manifest ?? null;
    const ask = this.template?.ask ?? [];
    if (!manifest || ask.length === 0) return manifest;
    return {
      ...manifest,
      params: manifest.params.map((param) =>
        ask.includes(param.key) ? { ...param, required: true } as Param : param
      ),
    };
  }

  /** The workflow's own manifest, whatever a template asks for. */
  get workflowManifest(): Manifest | null {
    return this.detail?.manifest ?? null;
  }

  get params(): Param[] {
    return this.manifest?.params ?? [];
  }

  /** §11.3: blocked while ComfyUI is away or a required param is empty. */
  get missingRequired(): string[] {
    if (!this.manifest) return [];
    // Only the params that apply (§4.3): a field the workflow is ignoring is
    // not on screen, so letting it block the button would refuse the job with
    // nothing to go and fill in. The server checks the same way.
    return applicableParams(this.manifest, this.values)
      .filter(
        (param) =>
          param.required && param.type !== "seed" &&
          isEmpty(this.values[param.key]),
      )
      .map((param) => param.label ?? param.key);
  }

  get canSubmit(): boolean {
    return (
      app.comfyReady &&
      this.manifest !== null &&
      this.detail?.runnable === true &&
      this.missingRequired.length === 0 &&
      !this.submitting
    );
  }

  async select(id: string): Promise<void> {
    if (this.workflowId === id && this.detail) return;
    this.template = null;
    this.workflowId = id;
    this.loading = true;
    this.submitError = null;
    this.#touched.clear();
    try {
      const detail = await api.workflow(id);
      this.detail = detail;
      const manifest = detail.manifest;
      if (!manifest) {
        this.values = {};
        return;
      }
      // The most recent job for this workflow is where the panel starts.
      const [last] = await api.jobs({ workflow_id: id, limit: 1 });
      this.#fill(manifest, last?.params ?? {});
      const seed = last?.params ? this.#seedOf(manifest, last.params) : null;
      this.lastSeed = seed;
      if (!this.seedLocked) this.#unlockSeed(manifest);
    } finally {
      this.loading = false;
    }
  }

  /**
   * `Edit in Generate →`: fill by key, warn on keys that are gone (§6.4).
   *
   * And make sure the panel being filled is on screen: every way in — Reuse
   * parameters from any screen, a failed job's card, an upscale — is asking
   * to edit before generating, which a media layout gives no room to do.
   */
  async editWith(
    id: string,
    params: Record<string, unknown>,
    template: Template | null = null,
  ): Promise<void> {
    // Reuse parameters fills the panel from a run, not from a template.
    this.template = template;
    const layout = app.layout("generate");
    if (withInputs(layout) !== layout) {
      app.setLayout("generate", withInputs(layout));
    }
    this.workflowId = id;
    this.loading = true;
    this.#touched.clear();
    try {
      const detail = await api.workflow(id);
      this.detail = detail;
      if (!detail.manifest) return;
      this.#fill(detail.manifest, params);
      const seed = this.#seedOf(detail.manifest, params);
      if (seed !== null && seed >= 0) {
        // Reusing parameters means reusing the seed, so it arrives locked.
        this.seedLocked = true;
        this.lastSeed = seed;
      }
    } finally {
      this.loading = false;
    }
  }

  #fill(manifest: Manifest, params: Record<string, unknown>): void {
    const filled = fillValues(manifest, params);
    // Anything typed while this was in flight wins over the stored value.
    for (const key of this.#touched) {
      if (key in this.values) filled.values[key] = this.values[key];
    }
    this.values = filled.values;
    this.warnings = filled.warnings;
  }

  #seedOf(manifest: Manifest, params: Record<string, unknown>): number | null {
    const seedParam = manifest.params.find((param) => param.type === "seed");
    if (!seedParam) return null;
    const value = params[seedParam.key];
    return typeof value === "number" && value >= 0 ? value : null;
  }

  #unlockSeed(manifest: Manifest): void {
    const seedParam = manifest.params.find((param) => param.type === "seed");
    if (seedParam) this.set(seedParam.key, -1);
  }

  set(key: string, value: unknown): void {
    this.#touched.add(key);
    this.values = { ...this.values, [key]: value };
  }

  /**
   * §11.2: manifest defaults for everything except text params and attached
   * inputs — what the user authored is kept, a drawn layout included.
   */
  resetToDefaults(): void {
    if (!this.manifest) return;
    this.#touched.clear();
    const values = { ...this.values };
    for (const param of this.manifest.params) {
      if (
        param.type === "text" ||
        param.type === "boxes" ||
        param.type === "image" ||
        param.type === "mask" ||
        param.type === "video" ||
        param.type === "audio"
      ) {
        continue;
      }
      values[param.key] = defaultFor(param);
    }
    this.values = values;
    this.seedLocked = false;
  }

  /**
   * Apply a template (§4.8): fill its workflow with what it sets, over
   * whatever the panel would have held. Given an output, it is Reuse image
   * with that template (§10) — the run's picture and words under it.
   *
   * Nothing about the job is special: the values are ordinary values, there
   * to be changed before generating.
   */
  async applyTemplate(
    template: Template,
    from: { output?: { id: string }; sourceParams?: Record<string, unknown> } =
      {},
  ): Promise<void> {
    if (from.output) {
      await this.reuseImage(from.output, {
        workflow: template.workflow,
        template,
        sourceParams: from.sourceParams ?? {},
        sameFamily: true,
      });
      return;
    }
    if (!(await api.workflow(template.workflow)).manifest) {
      throw new Error(`"${template.workflow}" has no inputs to fill`);
    }
    await this.editWith(template.workflow, plain(template.values), template);
  }

  /**
   * Reuse image (§10): open a workflow — or a template on one — with an
   * output's picture in its first `image` param, adopted so the lineage
   * holds, and the run that made it under the rest:
   *
   * - its words always: every `text` param the two share by key, which is
   *   the prompt that otherwise had to be copied across by hand;
   * - the rest it shares only within the same family, because another
   *   family's LoRAs are not LoRAs this model can load;
   * - a template's values over all of that;
   * - a mask never: it was painted for some other picture, if any.
   */
  async reuseImage(
    output: { id: string },
    target: {
      workflow: string;
      template?: Template | null;
      sourceParams: Record<string, unknown>;
      sameFamily: boolean;
    },
  ): Promise<void> {
    const manifest = (await api.workflow(target.workflow)).manifest;
    if (!manifest) {
      throw new Error(`"${target.workflow}" has no inputs to fill`);
    }
    const imageKey = manifest.params.find((param) => param.type === "image")
      ?.key;
    if (!imageKey) {
      throw new Error(`"${target.workflow}" has no image to put it in`);
    }
    // Only the keys this workflow actually has. `editWith` warns about the
    // rest, which is right when a workflow has changed under a saved run and
    // wrong here: an img2img workflow has no `size` because it takes that
    // from the picture, and saying so on every reuse is noise.
    const carried: Record<string, unknown> = {};
    for (const param of manifest.params) {
      if (!(param.key in target.sourceParams)) continue;
      if (
        param.type === "image" ||
        param.type === "mask" ||
        param.type === "video" ||
        param.type === "audio"
      ) {
        continue;
      }
      if (param.type === "text" || target.sameFamily) {
        carried[param.key] = target.sourceParams[param.key];
      }
    }
    const params: Record<string, unknown> = {
      ...carried,
      ...(target.template ? plain(target.template.values) : {}),
    };
    for (const param of manifest.params) {
      if (param.type === "mask") params[param.key] = "";
    }
    // The picture last: it is the one thing neither the run nor a template
    // can supply.
    params[imageKey] = (await api.adoptOutput(output.id)).filename;
    await this.editWith(target.workflow, params, target.template ?? null);
  }

  // --------------------------------------------------------------- the size

  /** The `size` param, if this workflow states one at all. */
  get sizeParam(): Param | null {
    return this.params.find((param) => param.type === "size") ?? null;
  }

  /**
   * Generate at the shape of the picture that was just attached (§11.3).
   *
   * An image-to-video run wants the output to match its first frame, and
   * before this the panel made you say so twice: attach the image, then
   * remember to pick the ratio it already has, or type its pixels in. Getting
   * it wrong is not a small thing — the model letterboxes or crops, and you
   * find out several minutes later.
   *
   * Only the workflows that have both an image and a size are affected; an
   * upscale states a `scale` instead and is left alone. Returns the size it
   * set, so a caller can say so.
   */
  sizeFromImage(width: number, height: number): [number, number] | null {
    const param = this.sizeParam;
    if (!param) return null;
    const next = sizeForImage(param, width, height);
    if (!next) return null;
    const current = this.values[param.key] as [number, number] | undefined;
    if (current && current[0] === next[0] && current[1] === next[1]) {
      return null;
    }
    this.set(param.key, next);
    return next;
  }

  /**
   * Generate for as long as the clip that was just attached (§11.3).
   *
   * The same argument as a size following its picture: `ltx2-ia2v` trims the
   * take to the duration and makes that many frames of video, so the two are
   * one decision — and the panel made you take it twice, the second time
   * from memory. Getting it wrong cuts a word off the end, minutes later.
   *
   * Rounded *up* to the param's step. Overshooting leaves a moment of
   * padding, which the model fills; undershooting cuts the take, and a
   * sentence that stops mid-word is not a rounding error anybody wants.
   */
  durationFromAudio(
    audioKey: string,
    durationMs: number | null,
  ): number | null {
    if (durationMs === null || durationMs <= 0) return null;
    const param = this.params.find((other) => other.follows === audioKey);
    if (!param) return null;
    const step = param.step && param.step > 0 ? param.step : 1;
    const seconds = Math.ceil((durationMs / 1000) / step) * step;
    const low = param.min ?? 0;
    const high = param.max ?? Number.MAX_SAFE_INTEGER;
    const next = Number(Math.min(Math.max(seconds, low), high).toFixed(3));
    if (this.values[param.key] === next) return null;
    this.set(param.key, next);
    return next;
  }

  // -------------------------------------------------------------- the LoRAs

  /** The `lora_list` param, if this workflow has one at all. */
  get loraParam(): Param | null {
    return this.params.find((param) => param.type === "lora_list") ?? null;
  }

  /**
   * Put one LoRA into the panel's list at a strength somebody already ran it
   * at (§11.2). A LoRA is only worth anything at the strength it was tuned
   * to, and that number is sitting in the metadata of the output you are
   * looking at — copying it out by hand is the kind of transcription the app
   * exists to avoid.
   *
   * Already in the list: its strengths are moved to these rather than a
   * second row of the same file being added, which ComfyUI would apply
   * twice. The return says which happened, so the caller can say so.
   */
  addLora(row: LoraRow): "added" | "updated" | null {
    const param = this.loraParam;
    if (!param) return null;
    const rows = (this.values[param.key] as LoraRow[] | undefined) ?? [];
    const at = rows.findIndex((existing) => existing.name === row.name);
    if (at < 0) {
      this.set(param.key, [...rows, { ...row }]);
      return "added";
    }
    const before = rows[at]!;
    if (
      before.strength_model === row.strength_model &&
      before.strength_clip === row.strength_clip
    ) {
      return "updated";
    }
    this.set(
      param.key,
      rows.map((existing, i) => i === at ? { ...row } : existing),
    );
    return "updated";
  }

  // --------------------------------------------------------------- the seed

  get seedParam(): Param | null {
    return this.params.find((param) => param.type === "seed") ?? null;
  }

  /**
   * 🎲 re-rolls immediately, in either state (§11.3), inside whatever range
   * the workflow says its node takes. Breeze TTS 2 stops at 2^31 - 1, and
   * rolling past it refused the generation over a number the app picked.
   */
  rollSeed(): void {
    const param = this.seedParam;
    if (!param) return;
    const low = Math.max(0, param.min ?? 0);
    const high = Math.min(param.max ?? 2 ** 32 - 1, Number.MAX_SAFE_INTEGER);
    const seed = low + Math.floor(Math.random() * (high - low + 1));
    this.set(param.key, seed);
    this.seedLocked = true;
  }

  /** 🔒 captures the last run's actual seed rather than what is displayed. */
  toggleSeedLock(): void {
    const param = this.seedParam;
    if (!param) return;
    if (this.seedLocked) {
      this.seedLocked = false;
      this.set(param.key, -1);
      return;
    }
    this.seedLocked = true;
    const seed = this.lastSeed ?? Math.floor(Math.random() * 2 ** 32);
    this.set(param.key, seed);
  }

  /** Typing in the field auto-locks to the typed value; `-1` unlocks. */
  editSeed(value: number): void {
    const param = this.seedParam;
    if (!param) return;
    if (value < 0) {
      this.seedLocked = false;
      this.set(param.key, -1);
      return;
    }
    this.seedLocked = true;
    this.set(param.key, value);
  }

  // ------------------------------------------------------------- submitting

  async submit(): Promise<void> {
    if (!this.workflowId || !this.canSubmit) return;
    this.submitting = true;
    this.submitError = null;
    try {
      // The template the panel was filled from, while it still applies, is
      // recorded on what this makes (§4.8).
      const template =
        this.template?.workflow === this.workflowId ? this.template.id : null;
      const job = await api.submit(this.workflowId, this.values, template);
      // The resolved seed comes back on the job row (§11.3's greyed hint).
      const manifest = this.manifest;
      if (manifest) {
        const seed = this.#seedOf(manifest, job.params);
        if (seed !== null) this.lastSeed = seed;
      }
    } catch (cause) {
      this.submitError = cause instanceof Error ? cause.message : String(cause);
    } finally {
      this.submitting = false;
    }
  }
}

export const panel = new PanelState();
