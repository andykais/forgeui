<script lang="ts">
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import TriangleAlert from "@lucide/svelte/icons/triangle-alert";
  import LayoutTemplate from "@lucide/svelte/icons/layout-template";
  import X from "@lucide/svelte/icons/x";
  import Popover from "../Popover.svelte";
  import SaveTemplate from "../SaveTemplate.svelte";
  import { tick, untrack } from "svelte";
  import SeedParam from "./SeedParam.svelte";
  import SizeParam from "./SizeParam.svelte";
  import LoraListParam from "./LoraListParam.svelte";
  import ModelParam from "./ModelParam.svelte";
  import AudioParam from "./AudioParam.svelte";
  import ImageParam from "./ImageParam.svelte";
  import VideoParam from "./VideoParam.svelte";
  import MaskParam from "./MaskParam.svelte";
  import BoxesParam from "./BoxesParam.svelte";
  import type {
    LayoutBox,
    LoraRow,
    Manifest,
    ModelEntry,
    Param,
    Template,
  } from "../../types.ts";
  import { applicableParams } from "../../lib/applies.ts";
  import { groupParams } from "../../lib/sections.ts";

  /**
   * The param panel is rendered from the manifest alone (§4.2, §11.2):
   * required params first, then optional, then the manifest's sections, then
   * a collapsed Advanced section,
   * under a PARAMETERS header that carries Edit and Reset to defaults.
   */
  interface Props {
    manifest: Manifest;
    values: Record<string, unknown>;
    seedLocked: boolean;
    lastSeed: number | null;
    loras?: ModelEntry[];
    checkpoints?: ModelEntry[];
    /** A `model` param picks from its own class, not always `diffusion`. */
    modelsOfClass?: (modelClass: string | undefined) => ModelEntry[];
    /** Keys the panel was filled from that this manifest no longer has (§6.4). */
    warnings?: string[];
    onchange: (key: string, value: unknown) => void;
    onreset: () => void;
    /** Open this workflow's inputs for editing; absent hides the button. */
    onedit?: () => void;
    /** Enter in a text param runs the workflow; absent leaves Enter alone. */
    onsubmit?: () => void;
    onseededit: (value: number) => void;
    onseedroll: () => void;
    onseedlock: () => void;
    /** A picture was just attached: the size can follow it (§11.3). */
    onimage?: (media: { width: number; height: number }) => void;
    /** A clip was attached to `key`, so a length can follow it (§11.3). */
    onaudio?: (key: string, media: { duration_ms: number | null }) => void;
    /**
     * Show each LoRA's file in the picker. Generate does; the workflow page's
     * preview names them by title alone.
     */
    loraFiles?: boolean;
    /**
     * The template the panel was filled from (§4.8): named above the inputs,
     * with what it asks for. `ontemplateclear` lets it go.
     */
    template?: Template | null;
    ontemplateclear?: () => void;
    /**
     * Save as template, offered when given: the workflow and its own
     * manifest (not one a template has marked up), and where a saved one
     * goes. Absent hides it — the workflow page's preview has no run to save.
     */
    saveTemplate?: {
      workflow: string;
      workflowName: string;
      manifest: Manifest;
      onsaved: (template: Template, how: "created" | "updated") => void;
    } | null;
  }

  let {
    manifest,
    values,
    seedLocked,
    lastSeed,
    loras = [],
    checkpoints = [],
    modelsOfClass = () => checkpoints,
    warnings = [],
    loraFiles = true,
    template = null,
    ontemplateclear,
    saveTemplate = null,
    onchange,
    onreset,
    onedit,
    onsubmit,
    onseededit,
    onseedroll,
    onseedlock,
    onimage,
    onaudio,
  }: Props = $props();

  /**
   * Which collapsible groups are open, by id — a section's own, or
   * `advanced`. Unset means the group's default: a section is open unless
   * the manifest says `collapsed`, Advanced is closed (§4.2).
   */
  let opened = $state<Record<string, boolean>>({});
  const ADVANCED = "advanced";
  let savingTemplate = $state(false);
  let paramsEl = $state<HTMLDivElement | undefined>(undefined);

  /**
   * What a picker's popover covers: the panel that scrolls, so the list is
   * the same size wherever in the panel its trigger happens to be (§11.3).
   */
  const pickerFill = $derived(
    paramsEl?.closest<HTMLElement>(".scroll") ?? paramsEl ?? null,
  );

  /**
   * What this workflow is actually using right now (§4.3). A switch in the
   * graph can leave a field doing nothing — Anima's Turbo routes steps and
   * cfg elsewhere, the enhancer's length matters only while the enhancer
   * runs — and a field that silently does nothing cannot be told apart from
   * one that works.
   */
  const applies = $derived(applicableParams(manifest, values));
  const groups = $derived(groupParams(manifest, applies));
  const main = $derived(groups.main);
  const advanced = $derived(groups.advanced);

  /** Every collapsible group, in the order it is shown. */
  const collapsibles = $derived([
    ...groups.sections.map(({ section, params }) => ({
      id: `section:${section.id}`,
      label: section.label,
      description: section.description ?? null,
      params,
      initiallyOpen: !(section.collapsed ?? false),
    })),
    ...(advanced.length > 0
      ? [
          {
            id: ADVANCED,
            label: "Advanced",
            description: null,
            params: advanced,
            initiallyOpen: false,
          },
        ]
      : []),
  ]);

  function isOpen(id: string, initiallyOpen: boolean): boolean {
    return opened[id] ?? initiallyOpen;
  }
  /** Required first, then optional, keeping manifest order within each group. */
  const ordered = $derived([
    ...main.filter((param) => param.required),
    ...main.filter((param) => !param.required),
  ]);

  function label(param: Param): string {
    return param.label ?? param.key;
  }

  function number(event: Event): number {
    return Number((event.currentTarget as HTMLInputElement).value);
  }

  /**
   * A typed number lands inside the field's range once it is committed, not
   * on every keystroke (typing "50" into 4–100 passes through "5"). The
   * server refuses an out-of-range value rather than clamping it (§4.3), so
   * the field is where it is brought into range, in front of the user.
   */
  function inRange(param: { min?: number; max?: number }, value: number): number {
    if (!Number.isFinite(value)) return value;
    let out = value;
    if (param.min !== undefined) out = Math.max(out, param.min);
    if (param.max !== undefined) out = Math.min(out, param.max);
    return out;
  }

  function isModelParam(param: Param): boolean {
    return (
      param.type === "model" || param.type === "text_encoder" || param.type === "vae"
    );
  }

  /**
   * What would stop this param from running, in the terms the server refuses
   * the job in (§5.1): a required field left empty, or a model that is not in
   * the model folders. A collapsed section hides both, so the panel has to
   * say that they are down there.
   */
  function problemOf(param: Param): string | null {
    const value = values[param.key];
    if (isModelParam(param)) {
      const name = typeof value === "string" ? value : "";
      const models = modelsOfClass(param.filter?.class);
      if (name !== "" && models.length > 0) {
        if (!models.some((model) => model.name === name)) return "not found";
      }
    }
    if (!param.required || param.type === "seed") return null;
    const empty =
      value === null ||
      value === undefined ||
      (typeof value === "string" && value.trim().length === 0) ||
      (Array.isArray(value) && value.length === 0);
    return empty ? "required" : null;
  }

  const problems = $derived(
    Object.fromEntries(
      collapsibles.map((group) => [
        group.id,
        group.params
          .filter((param) => problemOf(param) !== null)
          .map((param) => param.key),
      ]),
    ) as Record<string, string[]>,
  );

  /**
   * A problem the user cannot see is a problem they cannot fix, so a
   * collapsed group opens itself when one appears inside it. It opens once
   * per distinct set, so closing it again sticks.
   */
  let announced: Record<string, string> = {};
  $effect(() => {
    const signatures = Object.entries(problems).map(
      ([id, keys]) => [id, keys.join(" ")] as const,
    );
    untrack(() => {
      for (const [id, signature] of signatures) {
        if (signature.length === 0) {
          delete announced[id];
        } else if (signature !== announced[id]) {
          announced[id] = signature;
          opened = { ...opened, [id]: true };
        }
      }
    });
  });

  /**
   * Where a picked model or LoRA hands the caret back: the prompt, so the
   * next thing typed lands in it without a second click.
   */
  const promptKey = $derived(
    (
      manifest.params.find((param) => param.type === "text" && param.required) ??
      manifest.params.find((param) => param.type === "text")
    )?.key ?? null,
  );

  function promptField(): HTMLTextAreaElement | null {
    const key = promptKey;
    if (!key) return null;
    return (
      [...(paramsEl?.querySelectorAll("[data-param]") ?? [])]
        .find((element) => (element as HTMLElement).dataset.param === key)
        ?.querySelector("textarea") ?? null
    );
  }

  /**
   * Picking a model or a LoRA also changes a value, so the panel re-renders
   * on the same turn: wait for that to settle before taking the caret, then
   * again on the next frame, because whichever of the two lands last is the
   * one that decides where the focus ends up.
   */
  async function focusPrompt(): Promise<void> {
    if (!promptKey) return;
    const take = () => {
      const field = promptField();
      if (!field || document.activeElement === field) return;
      field.focus({ preventScroll: true });
      field.setSelectionRange(field.value.length, field.value.length);
      field.scrollIntoView({ block: "nearest" });
    };
    await tick();
    take();
    requestAnimationFrame(take);
  }

  /**
   * Grow with the text, on every keystroke and whenever the value arrives
   * from outside — a workflow being selected, a panel filled from the last
   * job, Reset to defaults.
   *
   * `field-sizing: content` does grow the box, but only until someone drags
   * the resize handle: that writes an inline height, which outranks it for
   * good. There is no way back from that in the UI, and the same textarea is
   * reused when the next workflow also has a `prompt`, so one drag follows
   * you from workflow to workflow. Setting the height here on every input is
   * what makes it unstickable — the handle is off, so nothing else writes to
   * it, and every keystroke reasserts the fit.
   */
  /** The text each box was last sized for, so an unchanged one is left alone. */
  const fitted = new WeakMap<HTMLTextAreaElement, string>();

  function fitTextarea(node: HTMLTextAreaElement, force = false): void {
    // Every param change runs this over every prompt, and a slider sends one
    // per pixel dragged. Measuring costs a reflow, so a box whose text has
    // not moved is not touched at all.
    if (!force && fitted.get(node) === node.value) return;
    fitted.set(node, node.value);
    // `height: auto` momentarily shrinks the panel's content, and the browser
    // clamps the scroll position to the shorter page before the real height
    // comes back. Putting it back is what stops the panel jumping to the top.
    const scroller = node.closest<HTMLElement>(".scroll");
    const top = scroller?.scrollTop;
    node.style.height = "auto";
    node.style.height = `${node.scrollHeight}px`;
    if (scroller && top !== undefined && scroller.scrollTop !== top) {
      scroller.scrollTop = top;
    }
  }

  function autogrow(node: HTMLTextAreaElement) {
    const fit = () => fitTextarea(node);
    // A narrower panel wraps the same text differently, so that one is forced.
    const rewrap = () => fitTextarea(node, true);
    fit();
    node.addEventListener("input", fit);
    globalThis.addEventListener("resize", rewrap);
    return {
      destroy: () => {
        node.removeEventListener("input", fit);
        globalThis.removeEventListener("resize", rewrap);
      },
    };
  }

  /**
   * A value that arrives from outside sizes the box too: the panel filled
   * from the last job on load, `Edit in Generate`, Reset to defaults. Only an
   * input event resizes it on its own, and none of those raise one.
   */
  $effect(() => {
    values;
    const fields = paramsEl?.querySelectorAll<HTMLTextAreaElement>("textarea.text");
    for (const field of fields ?? []) fitTextarea(field);
  });

  /** Enter runs the workflow, Shift+Enter is a newline (§11.4). */
  function onPromptKeydown(event: KeyboardEvent): void {
    if (!onsubmit) return;
    if (event.key !== "Enter" || event.shiftKey || event.altKey) return;
    if (event.ctrlKey || event.metaKey || event.isComposing) return;
    event.preventDefault();
    onsubmit();
  }
</script>

<div class="panel-head row">
  <span class="label">Parameters</span>
  <span class="mono dim count">{applies.length}</span>
  <span class="spacer"></span>
  {#if onedit}
    <button class="link" onclick={onedit} title="Edit this workflow's inputs">
      Edit
    </button>
  {/if}
  {#if saveTemplate}
    <button
      class="link"
      title="Save these inputs as a template: which to keep, and which to ask for"
      onclick={() => (savingTemplate = !savingTemplate)}
    >
      Save as template
    </button>
  {/if}
  <button class="link" onclick={onreset}>Reset to defaults</button>
</div>

{#if template}
  <!--
    Which template filled the panel, and what it still wants: those inputs
    are marked required until filled (§4.8).
  -->
  <div class="from-template row">
    <LayoutTemplate size={12} />
    <span class="template-name">{template.name}</span>
    {#if template.ask.length > 0}
      <span class="dim">
        asks for {template.ask
          .map((key) => manifest.params.find((param) => param.key === key)?.label ?? key)
          .join(", ")}
      </span>
    {/if}
    <span class="spacer"></span>
    {#if ontemplateclear}
      <button
        class="icon"
        title="Stop using this template; the inputs stay as they are"
        aria-label="Stop using the template"
        onclick={ontemplateclear}
      >
        <X size={12} />
      </button>
    {/if}
  </div>
{/if}

{#if saveTemplate}
  <Popover
    open={savingTemplate}
    fill={pickerFill}
    title="Save as template"
    onclose={() => (savingTemplate = false)}
  >
    <SaveTemplate
      workflow={saveTemplate.workflow}
      workflowName={saveTemplate.workflowName}
      manifest={saveTemplate.manifest}
      {values}
      {seedLocked}
      from={template}
      {loras}
      onclose={() => (savingTemplate = false)}
      onsaved={(saved, how) => {
        savingTemplate = false;
        saveTemplate?.onsaved(saved, how);
      }}
    />
  </Popover>
{/if}

{#if warnings.length > 0}
  <p class="warning mono">
    <TriangleAlert size={12} />
    ignored: {warnings.join(", ")} — this workflow no longer exposes
    {warnings.length === 1 ? "it" : "them"}
  </p>
{/if}

<div class="params" bind:this={paramsEl}>
  {#snippet field(param: Param)}
    {@const problem = problemOf(param)}
    <div
      class="param"
      class:problem={problem === "not found"}
      data-param={param.key}
      data-type={param.type}
    >
      <div class="param-label row">
        <span class="name">{label(param)}</span>
        {#if param.required}<span class="required label">required</span>{/if}
      </div>

      {#if param.type === "text"}
        <textarea
          class="text"
          rows="3"
          value={(values[param.key] as string) ?? ""}
          aria-label={label(param)}
          use:autogrow
          onkeydown={onPromptKeydown}
          oninput={(event) =>
            onchange(param.key, (event.currentTarget as HTMLTextAreaElement).value)}
        ></textarea>
      {:else if param.type === "int" || param.type === "float"}
        <div class="row number">
          {#if param.min !== undefined && param.max !== undefined}
            <input
              type="range"
              min={param.min}
              max={param.max}
              step={param.step ?? (param.type === "int" ? 1 : 0.1)}
              value={(values[param.key] as number) ?? 0}
              aria-label={label(param)}
              oninput={(event) => onchange(param.key, number(event))}
            />
          {/if}
          <input
            class="mono narrow"
            type="number"
            min={param.min}
            max={param.max}
            step={param.step ?? (param.type === "int" ? 1 : 0.1)}
            value={(values[param.key] as number) ?? 0}
            aria-label={`${label(param)} value`}
            oninput={(event) => onchange(param.key, number(event))}
            onchange={(event) => {
              const typed = number(event);
              const kept = inRange(param, typed);
              if (kept !== typed) {
                (event.currentTarget as HTMLInputElement).value = String(kept);
                onchange(param.key, kept);
              }
            }}
          />
        </div>
      {:else if param.type === "bool"}
        <label class="toggle">
          <input
            type="checkbox"
            checked={(values[param.key] as boolean) ?? false}
            aria-label={label(param)}
            onchange={(event) =>
              onchange(param.key, (event.currentTarget as HTMLInputElement).checked)}
          />
          <span class="dim">{values[param.key] ? "on" : "off"}</span>
        </label>
      {:else if param.type === "enum"}
        <select
          class="mono"
          value={(values[param.key] as string) ?? ""}
          aria-label={label(param)}
          onchange={(event) =>
            onchange(param.key, (event.currentTarget as HTMLSelectElement).value)}
        >
          {#each param.options ?? [] as option (option)}
            <option value={option}>{option}</option>
          {/each}
        </select>
      {:else if param.type === "seed"}
        <SeedParam
          value={(values[param.key] as number) ?? -1}
          locked={seedLocked}
          {lastSeed}
          onedit={onseededit}
          onroll={onseedroll}
          ontogglelock={onseedlock}
        />
      {:else if param.type === "size"}
        <SizeParam
          {param}
          value={(values[param.key] as [number, number]) ?? [1024, 1024]}
          onchange={(value) => onchange(param.key, value)}
        />
      {:else if param.type === "lora_list"}
        <!--
          No `onpicked` here, unlike a model. Picking a model is the start of
          writing a prompt, so the caret goes there; adding a LoRA is not —
          you are working in this list and usually about to add another, and
          being thrown back up to the prompt took the panel with it.
        -->
        <LoraListParam
          {param}
          value={(values[param.key] as LoraRow[]) ?? []}
          models={loras}
          onchange={(rows) => onchange(param.key, rows)}
          fill={pickerFill}
          showFiles={loraFiles}
        />
      {:else if param.type === "model" || param.type === "text_encoder" || param.type === "vae"}
        <ModelParam
          {param}
          value={(values[param.key] as string) ?? ""}
          models={modelsOfClass(param.filter?.class)}
          onchange={(name) => onchange(param.key, name)}
          onpicked={focusPrompt}
          fill={pickerFill}
        />
      {:else if param.type === "image"}
        <ImageParam
          {param}
          value={(values[param.key] as string) ?? ""}
          onchange={(filename) => onchange(param.key, filename)}
          onattach={onimage}
        />
      {:else if param.type === "mask"}
        {@const under = manifest.params.find((other) => other.key === param.of)}
        <MaskParam
          {param}
          value={(values[param.key] as string) ?? ""}
          image={param.of ? ((values[param.of] as string) ?? "") : ""}
          imageLabel={under?.label ?? param.of ?? "image"}
          onchange={(filename) => onchange(param.key, filename)}
        />
      {:else if param.type === "audio"}
        <AudioParam
          {param}
          value={(values[param.key] as string) ?? ""}
          onchange={(filename) => onchange(param.key, filename)}
          onattach={(media) => onaudio?.(param.key, media)}
        />
      {:else if param.type === "boxes"}
        <BoxesParam
          {param}
          value={(values[param.key] as LayoutBox[]) ?? []}
          aspect={param.size
            ? ((values[param.size] as [number, number]) ?? [1, 1])
            : [1, 1]}
          onchange={(boxes) => onchange(param.key, boxes)}
          onkeydown={onPromptKeydown}
        />
      {:else if param.type === "video"}
        <VideoParam
          {param}
          value={(values[param.key] as string) ?? ""}
          onchange={(filename) => onchange(param.key, filename)}
        />
      {/if}
    </div>
  {/snippet}

  {#each ordered as param (param.key)}
    {@render field(param)}
  {/each}

  <!--
    The manifest's sections, then Advanced (§4.2): one head each — the name,
    the keys inside, a problem badge — because they are the same kind of
    thing, and Advanced is only the one whose name the app chose.
  -->
  {#each collapsibles as group (group.id)}
    {@const open = isOpen(group.id, group.initiallyOpen)}
    {@const issues = problems[group.id] ?? []}
    <div class="group" class:advanced={group.id === ADVANCED} data-group={group.id}>
      <button
        class="group-head"
        aria-expanded={open}
        title={group.description ?? undefined}
        onclick={() => (opened = { ...opened, [group.id]: !open })}
      >
        {#if open}<ChevronDown size={13} />{:else}<ChevronRight size={13} />{/if}
        <span class="group-label">{group.label}</span>
        <span class="mono dim keys">
          {group.params.map((param) => param.key).join(" · ")}
        </span>
        {#if issues.length > 0}
          <span class="badge error problems" title="Something in here needs fixing">
            <TriangleAlert size={11} />
            {issues.length}
          </span>
        {/if}
        <span class="mono dim count">{group.params.length}</span>
      </button>
      {#if open}
        <div class="group-body">
          {#each group.params as param (param.key)}
            {@render field(param)}
          {/each}
        </div>
      {/if}
    </div>
  {/each}
</div>

<style>
  .panel-head {
    padding: 10px 12px 6px;
    gap: 6px;
  }

  .count {
    font-size: 11px;
    /* The one thing in this row that must always be readable. */
    flex: none;
  }

  .link {
    background: transparent;
    color: var(--accent);
    font-size: 11px;
    padding: 2px 4px;
  }

  .warning {
    margin: 0 12px 6px;
    padding: 6px 8px;
    border-radius: var(--radius-control);
    background: #2e2114;
    color: var(--running);
    font-size: 11px;
    display: flex;
    align-items: flex-start;
    gap: 6px;
  }

  .params {
    padding: 0 12px 12px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .param-label {
    margin-bottom: 5px;
    gap: 6px;
  }

  .name {
    font-size: 12px;
    color: var(--text);
  }

  /*
   * Only a value that is wrong is marked, not one that has not been typed
   * yet: `required` already says what an empty field needs.
   */
  .param.problem .name {
    color: var(--error);
  }

  .required {
    color: var(--accent);
  }

  /*
   * The height is set from the content by `autogrow`, so the box always fits
   * what is in it. `resize` is off: a dragged height would be overwritten by
   * the next keystroke, which is worse than not offering the handle.
   */
  textarea.text {
    resize: none;
    min-height: 62px;
    line-height: 1.45;
    overflow-y: hidden;
  }

  .number {
    gap: 8px;
  }

  .number input[type="range"] {
    flex: 1;
  }

  .narrow {
    width: 72px;
    flex: 0 0 auto;
    text-align: right;
  }

  /* No spinners, as on the size and LoRA-strength boxes (§11.5): the arrows
     are noise at this size, they steal the right-hand edge the number is
     aligned to, and there is a slider next to every one of these already. */
  .narrow {
    appearance: textfield;
  }

  .narrow::-webkit-outer-spin-button,
  .narrow::-webkit-inner-spin-button {
    appearance: none;
    margin: 0;
  }

  .toggle {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
  }

  .toggle input {
    width: auto;
    accent-color: var(--accent);
  }

  .group {
    border-top: 1px solid var(--line);
    padding-top: 10px;
  }

  .group-head {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    background: transparent;
    padding: 2px 0;
    font-size: 12px;
    color: var(--text-2);
  }

  .group-head:hover {
    background: transparent;
    color: var(--text);
  }

  .keys {
    font-size: 11px;
    flex: 1;
    /* A flex item will not shrink below its content without this, so a long
       enough key list pushed the count off the end rather than ellipsing. */
    min-width: 0;
    text-align: left;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .problems {
    display: flex;
    align-items: center;
    gap: 3px;
  }

  .group-label {
    flex: none;
  }

  .group-body {
    display: flex;
    flex-direction: column;
    gap: 12px;
    margin-top: 10px;
  }

  .from-template {
    gap: 6px;
    font-size: 11px;
    margin: 0 0 8px;
    padding: 4px 8px;
    border-radius: var(--radius-control);
    background: var(--accent-tint);
    color: var(--accent);
  }

  .from-template .template-name {
    color: var(--text);
  }

  .from-template .icon {
    display: flex;
    background: transparent;
    color: var(--text-4);
    padding: 2px;
  }

  .from-template .icon:hover {
    color: var(--text);
  }
</style>
