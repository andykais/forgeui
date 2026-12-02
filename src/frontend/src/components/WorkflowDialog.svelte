<script lang="ts">
  import FamilyBadge from "./FamilyBadge.svelte";
  import LayoutTemplate from "@lucide/svelte/icons/layout-template";
  import Search from "@lucide/svelte/icons/search";
  import X from "@lucide/svelte/icons/x";
  import type { Template, WorkflowSummary } from "../types.ts";
  import { app } from "../stores/app.svelte.ts";
  import { focusOnMount } from "../lib/focus.ts";
  import { optionKeys } from "../lib/options.ts";
  import { relativeTime } from "../lib/format.ts";
  import { describeValues } from "../lib/templates.ts";
  import { describeCounts, pickerGroups } from "../lib/workflow-picker.ts";
  import MediaThumb from "./MediaThumb.svelte";

  /**
   * The workflow picker (§11.2): a dialog with a search box over every
   * workflow and template, each row with its last picture and what it has —
   * outputs made, checkpoints and LoRAs of its family.
   */
  interface Props {
    open: boolean;
    /** The workflows it offers: the runnable ones, in the Workflows order. */
    workflows: WorkflowSummary[];
    selected: string | null;
    onclose: () => void;
    onpick: (workflow: WorkflowSummary) => void;
    onpicktemplate: (template: Template) => void;
  }

  let { open, workflows, selected, onclose, onpick, onpicktemplate }: Props = $props();

  let query = $state("");

  const groups = $derived(pickerGroups(workflows, app.templates, query));
  const shown = $derived(groups.reduce((n, group) => n + group.entries.length, 0));

  function thumb(outputId: string | null) {
    const output = outputId ? app.outputs[outputId] : null;
    return output ? { src: output.media_url, kind: output.kind } : null;
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      onclose();
    }
  }

  $effect(() => {
    if (!open) query = "";
  });
</script>

{#if open}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="backdrop" onclick={onclose}></div>
  <div
    class="dialog"
    role="dialog"
    aria-modal="true"
    aria-label="Choose a workflow"
    tabindex="-1"
    data-workflow-dialog
    use:optionKeys
    {onkeydown}
  >
    <div class="search-row">
      <Search size={15} />
      <input
        class="search"
        placeholder="Search workflows and templates… (regex ok)"
        aria-label="Search workflows"
        bind:value={query}
        use:focusOnMount
      />
      <span class="mono dim count">{shown} of {workflows.length}</span>
      {#if app.keyLabel("open_workflows")}
        <kbd class="mono dim shortcut" title="Opens and closes this"
          >{app.keyLabel("open_workflows")}</kbd
        >
      {/if}
      <button class="icon" aria-label="Close" onclick={onclose}><X size={14} /></button>
    </div>
    <div class="list scroll">
      {#each groups as group (group.key)}
        <div class="group label">{group.key}</div>
        {#each group.entries as entry (entry.workflow.id)}
          {@const workflow = entry.workflow}
          {@const picture = thumb(workflow.last_output_id)}
          <button
            class="option row-option"
            class:current={workflow.id === selected}
            aria-label={workflow.name}
            onclick={() => onpick(workflow)}
          >
            <span class="thumb">
              {#if picture}<MediaThumb src={picture.src} kind={picture.kind} />{/if}
            </span>
            <span class="text">
              <span class="name">
                {workflow.name}
                {#if workflow.id === selected}<span class="dim current-mark"
                    >· current</span
                  >{/if}
              </span>
              <span class="mono dim counts">{describeCounts(entry.counts)}</span>
            </span>
            <span class="side">
              <FamilyBadge family={workflow.family} />
              <span class="badge">{workflow.kind}</span>
              <span class="dim when">last run {relativeTime(workflow.last_job_at)}</span>
            </span>
          </button>
          {#each entry.templates as template (template.id)}
            <button
              class="option row-option template template-option"
              title={template.description ?? undefined}
              onclick={() => onpicktemplate(template)}
            >
              <span class="thumb small template-thumb">
                {#if template.last_output}
                  <MediaThumb
                    src={template.last_output.media_url}
                    kind={template.last_output.kind}
                  />
                {/if}
                <span class="template-mark"><LayoutTemplate size={9} /></span>
              </span>
              <span class="text">
                <span class="name">{template.name}</span>
                <span class="mono dim counts"
                  >{describeValues(template.values, app.loras)}{template.ask.length > 0
                    ? ` · asks ${template.ask.join(", ")}`
                    : ""}</span
                >
              </span>
            </button>
          {/each}
        {/each}
      {:else}
        <div class="empty dim">Nothing matches “{query}”.</div>
      {/each}
    </div>
  </div>
{/if}

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgb(0 0 0 / 55%);
    z-index: 40;
  }

  .dialog {
    position: fixed;
    top: 8vh;
    left: 50%;
    transform: translateX(-50%);
    width: min(760px, calc(100vw - 32px));
    max-height: 80vh;
    display: flex;
    flex-direction: column;
    background: var(--panel);
    border-radius: var(--radius-window);
    box-shadow: 0 24px 64px rgb(0 0 0 / 50%);
    z-index: 41;
    overflow: hidden;
  }

  .search-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px 14px;
    border-bottom: 1px solid var(--line);
    color: var(--text-4);
  }

  /* The row is the field: no second box inside it. */
  .search,
  .search:focus,
  .search:focus-visible {
    flex: 1;
    background: transparent;
    border: none;
    outline: none;
    box-shadow: none;
    font-size: 14px;
    padding: 4px 0;
  }

  .count {
    font-size: 11px;
    white-space: nowrap;
  }

  .shortcut {
    font-size: 10px;
    padding: 1px 5px;
    border-radius: var(--radius-control);
    background: var(--raised-2);
  }

  .icon {
    display: flex;
    padding: 4px;
    background: transparent;
    color: var(--text-3);
  }

  .list {
    overflow-y: auto;
    padding: 6px 8px 10px;
  }

  .group {
    padding: 10px 8px 4px;
    font-size: 10px;
    color: var(--text-4);
    text-transform: uppercase;
    letter-spacing: 0.06em;
  }

  .row-option {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 8px;
    background: transparent;
    border-radius: var(--radius-control);
    text-align: left;
  }

  .row-option:hover,
  .row-option:global([data-active="true"]) {
    background: var(--raised-2);
  }

  .row-option.current {
    background: var(--accent-tint);
  }

  .thumb {
    position: relative;
    flex: none;
    width: 40px;
    height: 40px;
    border-radius: var(--radius-control);
    background: var(--raised);
    overflow: hidden;
  }

  .thumb.small {
    width: 26px;
    height: 26px;
  }

  .template {
    padding-left: 28px;
  }

  /* Marks it as a template wherever the picture came from. */
  .template-mark {
    position: absolute;
    right: 0;
    bottom: 0;
    display: flex;
    padding: 1px;
    border-radius: 2px 0 0 0;
    background: rgb(13 13 13 / 80%);
    color: var(--text-2);
  }

  .text {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .name {
    font-size: 13px;
    color: var(--text);
  }

  .current-mark {
    font-size: 11px;
  }

  .counts {
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .side {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .when {
    font-size: 11px;
    min-width: 92px;
    text-align: right;
  }

  .empty {
    padding: 24px;
    text-align: center;
    font-size: 13px;
  }
</style>
