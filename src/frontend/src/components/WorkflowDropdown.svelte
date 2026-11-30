<script lang="ts">
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import LayoutTemplate from "@lucide/svelte/icons/layout-template";
  import Search from "@lucide/svelte/icons/search";
  import type { Template, WorkflowSummary } from "../types.ts";
  import { app } from "../stores/app.svelte.ts";
  import { focusOnMount } from "../lib/focus.ts";
  import { relativeTime } from "../lib/format.ts";
  import { describeValues } from "../lib/templates.ts";
  import { describeCounts, pickerGroups } from "../lib/workflow-picker.ts";
  import MediaThumb from "./MediaThumb.svelte";
  import Popover from "./Popover.svelte";

  /**
   * The workflow picker as the LoRA picker's dropdown (design 2): a slim
   * field in the panel, and a list that covers the panel with a search box
   * on top — the same shape, rows and keys as Add LoRA.
   */
  interface Props {
    selected: WorkflowSummary | null;
    /** The template applied to the panel, named beside the workflow. */
    templateName: string | null;
    outputCounts: Record<string, number>;
    /** The panel the list covers. */
    fill: HTMLElement | null;
    onopen: () => void;
    onpick: (workflow: WorkflowSummary) => void;
    onpicktemplate: (template: Template) => void;
  }

  let {
    selected,
    templateName,
    outputCounts,
    fill,
    onopen,
    onpick,
    onpicktemplate,
  }: Props = $props();

  let open = $state(false);
  let query = $state("");

  const groups = $derived(
    pickerGroups(
      app.workflows,
      app.templates,
      { checkpoints: app.checkpoints, loras: app.loras },
      outputCounts,
      query,
    ),
  );

  function thumb(outputId: string | null) {
    const output = outputId ? app.outputs[outputId] : null;
    return output ? { src: output.media_url, kind: output.kind } : null;
  }

  function close() {
    open = false;
    query = "";
  }
</script>

<button
  class="field"
  aria-label="Choose a workflow"
  aria-expanded={open}
  data-workflow-dropdown
  onclick={() => {
    open = !open;
    if (open) onopen();
  }}
>
  <Search size={13} />
  <span class="field-name">
    {selected?.name ?? "Choose a workflow"}
    {#if templateName}<span class="dim">· {templateName}</span>{/if}
  </span>
  {#if selected?.family}<span class="badge accent">{selected.family}</span>{/if}
  <ChevronDown size={13} />
</button>

<Popover {open} {fill} title="Workflows" onclose={close}>
  <input
    class="search"
    placeholder="Search workflows and templates… (regex ok)"
    aria-label="Search workflows"
    bind:value={query}
    use:focusOnMount
  />
  {#each groups as group (group.key)}
    <div class="group label">{group.key}</div>
    {#each group.entries as entry (entry.workflow.id)}
      {@const workflow = entry.workflow}
      {@const picture = thumb(workflow.last_output_id)}
      <button
        class="option"
        class:current={workflow.id === selected?.id}
        onclick={() => {
          close();
          onpick(workflow);
        }}
      >
        <span class="option-thumb">
          {#if picture}<MediaThumb src={picture.src} kind={picture.kind} />{/if}
        </span>
        <span class="option-text">
          <span class="option-name">{workflow.name}</span>
          <span class="option-line mono dim">
            {describeCounts(entry.counts)}
            {#if workflow.last_job_at}· used {relativeTime(workflow.last_job_at)}{/if}
          </span>
        </span>
        <span class="badge">{workflow.kind}</span>
      </button>
      {#each entry.templates as template (template.id)}
        <button
          class="option template"
          title={template.description ?? undefined}
          onclick={() => {
            close();
            onpicktemplate(template);
          }}
        >
          <span class="option-thumb">
            {#if template.last_output}
              <MediaThumb
                src={template.last_output.media_url}
                kind={template.last_output.kind}
              />
            {/if}
            <span class="template-mark"><LayoutTemplate size={9} /></span>
          </span>
          <span class="option-text">
            <span class="option-name">{template.name}</span>
            <span class="option-line mono dim"
              >{describeValues(template.values, app.loras)}{template.ask.length > 0
                ? ` · asks ${template.ask.join(", ")}`
                : ""}</span
            >
          </span>
        </button>
      {/each}
    {/each}
  {:else}
    <p class="empty">Nothing matches.</p>
  {/each}
</Popover>

<style>
  .field {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 7px 10px;
    background: var(--raised);
    border-radius: var(--radius-input);
    color: var(--text-4);
    text-align: left;
  }

  .field:hover {
    background: var(--raised-2);
  }

  .field-name {
    flex: 1;
    min-width: 0;
    color: var(--text);
    font-size: 13px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .search {
    margin-bottom: 4px;
  }

  .group {
    padding: 8px 7px 2px;
    font-size: 10px;
    color: var(--text-4);
    text-transform: uppercase;
    letter-spacing: 0.06em;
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

  .option:hover,
  .option:global([data-active="true"]) {
    background: var(--control);
  }

  .option.current {
    background: var(--accent-tint);
  }

  .option.template {
    padding-left: 22px;
  }

  .option-thumb {
    position: relative;
    width: 24px;
    height: 24px;
    border-radius: var(--radius-control);
    overflow: hidden;
    background: var(--control);
    flex: 0 0 auto;
  }

  .template-mark {
    position: absolute;
    right: 1px;
    bottom: 1px;
    display: flex;
    color: var(--text-3);
  }

  .option-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
  }

  .option-name {
    font-size: 13px;
    color: var(--text);
  }

  .option-line {
    font-size: 10px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .empty {
    font-size: 12px;
    color: var(--text-3);
    padding: 8px 7px;
  }
</style>
