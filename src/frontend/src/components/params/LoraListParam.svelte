<script lang="ts">
  import FamilyBadge from "../FamilyBadge.svelte";
  import Plus from "@lucide/svelte/icons/plus";
  import X from "@lucide/svelte/icons/x";
  import Link from "@lucide/svelte/icons/link";
  import Unlink from "@lucide/svelte/icons/unlink";
  import GripVertical from "@lucide/svelte/icons/grip-vertical";
  import Popover from "../Popover.svelte";
  import { matcher } from "../../lib/search.ts";
  import { byChoice } from "../../lib/models.ts";
  import { focusOnMount } from "../../lib/focus.ts";
  import { navigate, opensElsewhere } from "../../router.svelte.ts";
  import TagFilter from "./TagFilter.svelte";
  import type { LoraRow, ModelEntry, Param } from "../../types.ts";
  import { relativeTime } from "../../lib/format.ts";
  import MediaThumb from "../MediaThumb.svelte";

  /**
   * §11.3: repeatable rows, drag to reorder, and linked strengths by default
   * — one slider drives model and clip together until ⛓ splits it. The
   * sidecar records both values either way. The picker is family-filtered to
   * the workflow by default; "Show all" is one click and does not persist,
   * and already-added LoRAs stay listed, marked "added".
   *
   * A LoRA is shown by its title, as every model is (§8.1). On Generate the
   * picker also puts the path it has under its folder — `krea/glow`, not
   * `glow` — on the grey line under the title, beside its outputs and when it
   * was last used, because a folder tree is how people file these and two can
   * share a title. The workflow page's preview leaves the file out
   * (`showFiles`): there the list is only a picture of the panel. The search
   * box matches both either way and takes a regular expression, so
   * `krea.*glow` finds it.
   */
  interface Props {
    param: Param;
    value: LoraRow[];
    models: ModelEntry[];
    onchange: (rows: LoraRow[]) => void;
    /** Called once a LoRA has been added, so the panel can move the caret. */
    onpicked?: () => void;
    /** The panel this picker's list covers, rather than hanging off the row. */
    fill?: HTMLElement | null;
    /** Show each LoRA's file in the picker, beside its outputs (Generate). */
    showFiles?: boolean;
  }

  let {
    param,
    value,
    models,
    onchange,
    onpicked,
    fill = null,
    showFiles = true,
  }: Props = $props();

  let pickerOpen = $state(false);
  let showAll = $state(false);
  let search = $state("");
  let tags = $state<string[]>([]);
  /** Rows whose two strengths are shown separately. */
  let unlinked = $state<Record<string, boolean>>({});
  let dragging = $state<number | null>(null);
  /**
   * Which row the grip has armed for dragging. `draggable` on the whole row
   * meant a drag that started on the strength slider moved the row instead of
   * the handle, so only the grip turns it on.
   */
  let grabbed = $state<number | null>(null);

  const family = $derived(param.filter?.family ?? null);

  /**
   * Everything the family filter and the search leave, before the tags. One
   * row per name: a LoRA reachable through two configured folders is one
   * choice, and the list is keyed on the name it would write.
   */
  const candidates = $derived.by(() => {
    const matches = matcher(search);
    return byChoice(models).filter((model) => {
      // A model nobody has filed yet is not hidden by a family filter: it
      // has no family because the user has not said, not because it is wrong.
      const familyOk =
        showAll || !family || model.family === family || model.family === "unset";
      return familyOk && matches(model.name, model.display_name);
    });
  });

  const listed = $derived(
    tags.length === 0
      ? candidates
      : candidates.filter((model) => tags.every((tag) => model.tags.includes(tag))),
  );

  /**
   * The family of the model this row names — not the workflow's. The badge
   * used to show `param.filter.family`, which is the same word on every row
   * regardless of what was added: a LoRA nobody has filed read as KREA2 the
   * moment it was chosen, having read `unset` in the list a second earlier.
   */
  function familyOf(name: string): string | null {
    const model = models.find((entry) => entry.name === name);
    if (!model || model.family === "unset") return null;
    return model.family;
  }

  /**
   * What a row is called on screen: the model's title, as everywhere else a
   * model appears (§8.1). The row still holds — and the graph still gets —
   * the path; a LoRA that has left the library has only that to show.
   */
  function titleOf(name: string): string {
    return models.find((entry) => entry.name === name)?.display_name || name;
  }

  /** What the sliders on a row reach, from the model it names (§8.1). */
  function boundsOf(name: string): { min: number; max: number } {
    const model = models.find((entry) => entry.name === name);
    return { min: model?.strength_min ?? -2, max: model?.strength_max ?? 2 };
  }

  /** A row is a link to its model page once the file has been hashed (§8.1). */
  function pageOf(name: string): string | null {
    const model = models.find((entry) => entry.name === name);
    return model?.hash ? `/models/${model.hash}` : null;
  }

  /** Typed strengths are clamped to the model's own range before they land. */
  function typeStrength(
    index: number,
    part: "model" | "clip",
    input: HTMLInputElement,
    bounds: { min: number; max: number },
  ) {
    const typed = Number(input.value);
    if (!Number.isFinite(typed)) {
      input.value = String(value[index]?.[`strength_${part}`] ?? 1);
      return;
    }
    setStrength(index, part, Math.min(bounds.max, Math.max(bounds.min, typed)));
  }

  function add(model: ModelEntry) {
    onchange([...value, { name: model.name, strength_model: 1, strength_clip: 1 }]);
    pickerOpen = false;
    search = "";
    tags = [];
    onpicked?.();
  }

  function remove(index: number) {
    onchange(value.filter((_, position) => position !== index));
  }

  function setStrength(index: number, part: "model" | "clip", raw: number) {
    const rows = value.map((row, position) => {
      if (position !== index) return row;
      const linked = !unlinked[row.name];
      if (linked) return { ...row, strength_model: raw, strength_clip: raw };
      return part === "model"
        ? { ...row, strength_model: raw }
        : { ...row, strength_clip: raw };
    });
    onchange(rows);
  }

  function move(from: number, to: number) {
    if (to < 0 || to >= value.length || from === to) return;
    const rows = [...value];
    const [row] = rows.splice(from, 1);
    rows.splice(to, 0, row!);
    onchange(rows);
  }
</script>

<div class="lora-list">
  {#each value as row, index (row.name + index)}
    {@const linked = !unlinked[row.name]}
    {@const bounds = boundsOf(row.name)}
    <div
      class="lora-row"
      class:dragging={dragging === index}
      draggable={grabbed === index}
      role="listitem"
      ondragstart={() => (dragging = index)}
      ondragend={() => {
        dragging = null;
        grabbed = null;
      }}
      ondragover={(event) => event.preventDefault()}
      ondrop={() => {
        if (dragging !== null) move(dragging, index);
        dragging = null;
        grabbed = null;
      }}
    >
      <div class="row head">
        <!-- The only thing that arms the drag, so the sliders stay usable. -->
        <span
          class="grip"
          title="Drag to reorder"
          role="presentation"
          onpointerdown={() => (grabbed = index)}
          onpointerup={() => (grabbed = null)}
          onpointercancel={() => (grabbed = null)}
        >
          <GripVertical size={13} />
        </span>
        <!--
          No spacer beside this: one here and `flex: 1` on the name split the
          row between them, so the name ellipsised with half the row empty.
          It now takes everything up to the badge and clips only there.
        -->
        {#if pageOf(row.name)}
          <a
            class="name link"
            href={pageOf(row.name)}
            title={`${row.name} — open its model page`}
            onclick={(event) => {
              if (opensElsewhere(event)) return;
              event.preventDefault();
              navigate(pageOf(row.name)!);
            }}
          >
            {titleOf(row.name)}
          </a>
        {:else}
          <span class="name" title={row.name}>{titleOf(row.name)}</span>
        {/if}
        {#if familyOf(row.name)}
          <span class="badge accent">{familyOf(row.name)}</span>
        {:else}
          <span class="badge" title="Nobody has filed this one">unset</span>
        {/if}
        <button
          class="icon"
          title="Remove"
          aria-label={`Remove ${row.name}`}
          onclick={() => remove(index)}
        >
          <X size={12} />
        </button>
      </div>

      {#if linked}
        <div class="row strength">
          <span class="strength-label">strength</span>
          <input
            type="range"
            min={bounds.min}
            max={bounds.max}
            step="0.05"
            value={row.strength_model}
            aria-label={`${row.name} strength`}
            oninput={(event) =>
              setStrength(
                index,
                "model",
                Number((event.currentTarget as HTMLInputElement).value),
              )}
          />
          <input
            class="value mono"
            type="number"
            step="0.05"
            min={bounds.min}
            max={bounds.max}
            value={row.strength_model.toFixed(2)}
            aria-label={`${row.name} strength value`}
            onchange={(event) =>
              typeStrength(index, "model", event.currentTarget, bounds)}
          />
          <button
            class="icon"
            title="Unlink model and clip strengths"
            aria-label="Unlink strengths"
            onclick={() => (unlinked = { ...unlinked, [row.name]: true })}
          >
            <Link size={12} />
          </button>
        </div>
      {:else}
        <div class="row strength">
          <span class="strength-label">model</span>
          <input
            type="range"
            min={bounds.min}
            max={bounds.max}
            step="0.05"
            value={row.strength_model}
            aria-label={`${row.name} model strength`}
            oninput={(event) =>
              setStrength(
                index,
                "model",
                Number((event.currentTarget as HTMLInputElement).value),
              )}
          />
          <input
            class="value mono"
            type="number"
            step="0.05"
            min={bounds.min}
            max={bounds.max}
            value={row.strength_model.toFixed(2)}
            aria-label={`${row.name} strength value`}
            onchange={(event) =>
              typeStrength(index, "model", event.currentTarget, bounds)}
          />
          <button
            class="icon"
            title="Link model and clip strengths"
            aria-label="Link strengths"
            onclick={() => {
              const { [row.name]: _gone, ...rest } = unlinked;
              unlinked = rest;
              setStrength(index, "model", row.strength_model);
            }}
          >
            <Unlink size={12} />
          </button>
        </div>
        <div class="row strength">
          <span class="strength-label">clip</span>
          <input
            type="range"
            min={bounds.min}
            max={bounds.max}
            step="0.05"
            value={row.strength_clip}
            aria-label={`${row.name} clip strength`}
            oninput={(event) =>
              setStrength(
                index,
                "clip",
                Number((event.currentTarget as HTMLInputElement).value),
              )}
          />
          <input
            class="value mono"
            type="number"
            step="0.05"
            min={bounds.min}
            max={bounds.max}
            value={row.strength_clip.toFixed(2)}
            aria-label={`${row.name} clip strength value`}
            onchange={(event) => typeStrength(index, "clip", event.currentTarget, bounds)}
          />
          <span class="icon-spacer"></span>
        </div>
      {/if}
    </div>
  {/each}

  <div class="add-wrap">
    <button class="add" onclick={() => (pickerOpen = !pickerOpen)}>
      <Plus size={12} /> Add
    </button>
    <Popover open={pickerOpen} {fill} title="LoRAs" onclose={() => (pickerOpen = false)}>
      <input
        class="search"
        placeholder="Search LoRAs… (regex ok)"
        bind:value={search}
        aria-label="Search LoRAs"
        use:focusOnMount
      />
      {#if family}
        <button class="show-all" onclick={() => (showAll = !showAll)}>
          {#if showAll}Filter to <span class="family-name">{family}</span>{:else}Show all{/if}
        </button>
      {/if}
      <TagFilter
        models={candidates}
        selected={tags}
        onchange={(chosen) => (tags = chosen)}
      />
      {#if models.length === 0}
        <p class="empty">
          No LoRAs found. Point <code class="mono">model_folders.loras</code> at a folder
          in <code class="mono">config.yaml</code> and restart.
        </p>
      {:else if listed.length === 0}
        <p class="empty">Nothing matches.</p>
      {:else}
        {#each listed as model (model.name)}
          {@const added = value.some((row) => row.name === model.name)}
          <button class="option" disabled={added} onclick={() => add(model)}>
            <span class="option-thumb">
              {#if model.thumb_url}
                <MediaThumb src={model.thumb_url} lazy />
              {:else}
                <span class="plate"></span>
              {/if}
            </span>
            <span class="option-text">
              <span class="option-name" title={model.name}
                >{model.display_name || model.name}</span
              >
              <span class="option-line mono dim">
                <span class="option-stats">
                  {model.output_count > 0
                    ? `${model.output_count} output${model.output_count === 1 ? "" : "s"}`
                    : "no outputs"}
                  {#if model.last_used_at}· used {relativeTime(model.last_used_at)}{/if}
                  {#if model.hashing}· hashing{/if}
                </span>
                <!-- The file it is, beside the rest of the grey: what tells two
                     LoRAs with one title apart, and what the search also
                     matches. Last, so a long path is what gets cut. -->
                {#if showFiles}
                  <span class="option-file" title={model.name}>· {model.name}</span>
                {/if}
              </span>
            </span>
            {#if added}
              <span class="dim added">added</span>
            {:else}
              <FamilyBadge family={model.family} />
            {/if}
          </button>
        {/each}
      {/if}
    </Popover>
  </div>
</div>

<style>
  .lora-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .lora-row {
    background: var(--raised);
    border-radius: var(--radius-input);
    padding: 6px 8px 8px;
  }

  .lora-row.dragging {
    opacity: 0.5;
  }

  .grip {
    color: var(--mark);
    cursor: grab;
    display: flex;
  }

  /* A path needs the width, so the name takes the row and ellipsises. */
  .name {
    flex: 1;
    min-width: 0;
    font-size: 12px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .strength {
    margin-top: 4px;
    gap: 6px;
  }

  /* Lower case and wide enough not to clip, as frame 01 draws it. */
  .strength-label {
    width: 54px;
    flex: 0 0 auto;
    font-size: 11px;
    color: var(--text-4);
  }

  .strength input[type="range"] {
    flex: 1;
  }

  /*
   * A number you can type into, that looks like the number it replaced until
   * you do: no plate, no border, and no spinner — the arrows are noise at
   * this size and nobody clicks them.
   */
  .value {
    width: 42px;
    flex: 0 0 auto;
    text-align: right;
    font-size: 11px;
    padding: 1px 2px;
    background: transparent;
    border: 1px solid transparent;
    border-radius: var(--radius-control);
    appearance: textfield;
  }

  .value::-webkit-outer-spin-button,
  .value::-webkit-inner-spin-button {
    appearance: none;
    margin: 0;
  }

  .value:hover {
    border-color: var(--line-2);
  }

  .value:focus,
  .value:focus-visible {
    background: var(--raised-2);
    border-color: var(--accent);
    outline: none;
  }

  .name.link {
    color: var(--text);
  }

  .name.link:hover {
    color: var(--accent);
    text-decoration: underline;
  }

  .icon {
    background: transparent;
    color: var(--text-4);
    padding: 2px 3px;
    display: flex;
  }

  .icon:hover {
    color: var(--text);
    background: var(--control);
  }

  .icon-spacer {
    width: 19px;
  }

  .add-wrap {
    position: relative;
  }

  .add {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    background: transparent;
    color: var(--accent);
    padding: 2px 4px;
    margin-left: auto;
  }

  .search {
    margin-bottom: 4px;
  }

  .show-all {
    font-size: 11px;
    background: transparent;
    color: var(--accent);
    margin-bottom: 4px;
  }

  .option {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    background: transparent;
    text-align: left;
    padding: 5px 7px;
  }

  .option:hover:not(:disabled) {
    background: var(--control);
  }

  .option-thumb {
    width: 24px;
    height: 24px;
    border-radius: var(--radius-control);
    overflow: hidden;
    background: var(--control);
    flex: 0 0 auto;
  }

  .option-thumb .plate {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .option-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
  }

  .option-line {
    display: flex;
    gap: 0.6ch;
    min-width: 0;
    font-size: 10px;
  }

  .option-stats {
    flex: 0 0 auto;
    white-space: nowrap;
  }

  .option-file {
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .added {
    font-size: 10px;
  }

  .option-name {
    flex: 1;
    font-size: 12px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .empty {
    font-size: 11px;
    color: var(--text-4);
    padding: 8px;
    margin: 0;
  }
</style>
