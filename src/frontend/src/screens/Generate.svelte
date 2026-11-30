<script lang="ts">
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import Grid2x2 from "@lucide/svelte/icons/grid-2x2";
  import Grid3x3 from "@lucide/svelte/icons/grid-3x3";
  import List from "@lucide/svelte/icons/list";
  import LayoutTemplate from "@lucide/svelte/icons/layout-template";
  import { api } from "../api.ts";
  import { app, type ReuseTarget } from "../stores/app.svelte.ts";
  import { panel } from "../stores/panel.svelte.ts";
  import { untrack } from "svelte";
  import { navigate, router, setQuery } from "../router.svelte.ts";
  import { clockTime, relativeTime } from "../lib/format.ts";
  import { afterRemoval } from "../lib/neighbour.ts";
  import { queuePosition } from "../lib/queue.ts";
  import { describeValues } from "../lib/templates.ts";
  import type { Output, Template, TileSize } from "../types.ts";
  import { withoutMetadata } from "../types.ts";
  import LayoutPicker from "../components/LayoutPicker.svelte";
  import ParamPanel from "../components/params/ParamPanel.svelte";
  import Popover from "../components/Popover.svelte";
  import Tile from "../components/Tile.svelte";
  import JobCard from "../components/JobCard.svelte";
  import Viewer from "../components/Viewer.svelte";
  import MediaTable from "../components/MediaTable.svelte";
  import MediaThumb from "../components/MediaThumb.svelte";
  import WorkflowDialog from "../components/WorkflowDialog.svelte";
  import WorkflowDropdown from "../components/WorkflowDropdown.svelte";
  import { toasts } from "../stores/toasts.svelte.ts";

  /**
   * Generate (§11.2): the param panel on the left with the workflow selector
   * inside it, this session's results on the right, and a focused view that
   * keeps the panel and uses the same viewer layout as Gallery.
   */
  let pickerOpen = $state(false);
  /**
   * Which workflow picker to show while two designs are compared:
   * `?picker=dialog` or `?picker=dropdown`; anything else is the popover.
   */
  const pickerDesign = $derived(router.current.query.get("picker"));
  let dialogOpen = $state(false);
  let panelElement = $state<HTMLElement | null>(null);
  /** Outputs per workflow, fetched when a picker opens. */
  let outputCounts = $state<Record<string, number>>({});

  function loadPickerData() {
    void app.refreshTemplates().catch(() => {});
    void Promise.all(
      app.workflows.map(async (workflow) => {
        const count = await api.outputCount({ workflow: workflow.id }).catch(() => null);
        return [workflow.id, count] as const;
      }),
    ).then((pairs) => {
      outputCounts = Object.fromEntries(
        pairs.filter((pair): pair is readonly [string, number] => pair[1] !== null),
      );
    });
  }
  let filter = $state<"all" | "active" | "done">("all");
  let following = $state(true);
  let selectedId = $state<string | null>(null);
  /** True once a result has been opened; the focused view replaces the grid. */
  let focusRequested = $state(false);
  let viewer = $state<ReturnType<typeof Viewer> | null>(null);

  const workflows = $derived(app.workflows.filter((workflow) => workflow.runnable));
  const selectedWorkflow = $derived(app.workflow(panel.workflowId));
  const tileSize = $derived(app.tileSize("generate"));

  /**
   * This session's jobs, newest first, with their outputs (§11.2).
   *
   * "This session" used to mean "the last forty jobs in the database", which
   * is not a session at all: restarting the app left the same pictures on
   * screen under a heading that said they were new. It is now the jobs this
   * run of the app has queued, and the header says when that began.
   */
  const sessionJobs = $derived(
    app.sessionJobs.filter(
      (job) =>
        filter === "all" ||
        (filter === "active"
          ? job.status === "queued" || job.status === "running"
          : job.status === "done"),
    ),
  );
  const sessionOutputs = $derived(
    app.sessionJobs
      .flatMap((job) => app.jobOutputs(job))
      .sort((a, b) =>
        b.created_at === a.created_at
          ? b.id.localeCompare(a.id)
          : b.created_at - a.created_at,
      ),
  );
  /** The header's counts, whole — its tooltip when the pane is too narrow. */
  const sessionSummary = $derived(
    `${app.sessionJobs.length} jobs · ${app.activeJobs.length} active` +
      (app.startedAt > 0 ? ` · since ${clockTime(app.startedAt)}` : ""),
  );
  const queuedJobs = $derived(app.activeJobs.filter((job) => job.status === "queued"));
  /** The running job and the queue behind it, as the filmstrip shows them. */
  const activeJobs = $derived(app.activeJobs);

  const focused = $derived.by(() => {
    if (following) return sessionOutputs[0] ?? null;
    return sessionOutputs.find((output) => output.id === selectedId) ?? null;
  });
  const isFocused = $derived(focusRequested && focused !== null);

  /**
   * The arrangement this screen is in (§11.3), and the one it can manage
   * right now: browsing the results there is nothing selected, so a layout
   * that keeps a metadata pane would keep an empty one.
   */
  const chosenLayout = $derived(app.layout("generate"));
  const layout = $derived(isFocused ? chosenLayout : withoutMetadata(chosenLayout));

  /** The workflow is chosen in the URL, so a refresh keeps the panel (§11.2). */
  $effect(() => {
    const wanted = router.current.query.get("workflow");
    const available = workflows.length;
    untrack(() => {
      if (wanted && wanted !== panel.workflowId) {
        void panel.select(wanted);
      } else if (!wanted && !panel.workflowId && available > 0) {
        const last = [...workflows].sort(
          (a, b) => (b.last_job_at ?? 0) - (a.last_job_at ?? 0),
        )[0];
        if (last) setQuery({ workflow: last.id });
      }
    });
  });

  function pick(id: string) {
    pickerOpen = false;
    dialogOpen = false;
    setQuery({ workflow: id });
  }

  /**
   * Each workflow's templates (§4.8), listed under it in the picker. One that
   * no longer fits its workflow is left out: choosing it could only fail.
   */
  const templatesByWorkflow = $derived.by(() => {
    const byWorkflow = new Map<string, Template[]>();
    for (const template of app.templates) {
      if (template.problems.length > 0) continue;
      byWorkflow.set(template.workflow, [
        ...(byWorkflow.get(template.workflow) ?? []),
        template,
      ]);
    }
    return byWorkflow;
  });

  /** Choosing a template applies it: its workflow, filled as it says. */
  async function pickTemplate(template: Template) {
    pickerOpen = false;
    dialogOpen = false;
    try {
      await panel.applyTemplate(template);
    } catch (cause) {
      toasts.message(cause instanceof Error ? cause.message : "could not apply it");
      return;
    }
    setQuery({ workflow: template.workflow });
  }

  /** The workflow's inputs are edited here, not in ComfyUI (§4.7). */
  function editWorkflow() {
    if (selectedWorkflow) navigate(`/workflows/${selectedWorkflow.id}`);
  }

  /** One path for the button and for Enter in the prompt: one click is one job. */
  function generate() {
    if (!panel.canSubmit) return;
    void panel.submit();
  }

  /**
   * Grouped by family and kind, with the last output as the thumbnail.
   *
   * `workflows` already arrives in the order the Workflows screen was dragged
   * into (§4.6), and both the groups and their contents follow it: a group
   * sits where its best-placed member does. Sorting the group *keys*
   * alphabetically instead meant a workflow dragged to the top still sat
   * below every family whose name came earlier, so the drag appeared to do
   * nothing. With nothing dragged the order is the list's own — by name —
   * rather than by family name, which is the order the Workflows screen
   * shows.
   */
  const grouped = $derived.by(() => {
    const groups = new Map<string, typeof workflows>();
    for (const workflow of workflows) {
      // A workflow with no family is not an unfiled one: the speech
      // workflows pick no model from the library at all, so the group is the
      // kind by itself rather than "UNSET", which on a model means "nobody
      // has filed this yet" and reads as something to go and fix.
      const key = workflow.family
        ? `${workflow.family} · ${workflow.kind}`
        : workflow.kind;
      groups.set(key, [...(groups.get(key) ?? []), workflow]);
    }
    return [...groups.entries()];
  });

  function thumbnailFor(outputId: string | null): string | null {
    if (!outputId) return null;
    return app.outputs[outputId]?.media_url ?? null;
  }

  /** The output says what it is, so a video workflow gets a video thumb. */
  function kindFor(outputId: string | null): string | null {
    if (!outputId) return null;
    return app.outputs[outputId]?.kind ?? null;
  }

  function open(output: Output) {
    selectedId = output.id;
    focusRequested = true;
    following = sessionOutputs[0]?.id === output.id;
  }

  /**
   * Back to the grid. The tile stays selected — a soft highlight is all that
   * means now, and it is where the eye was — but nothing is selected until a
   * tile has been opened in the first place.
   */
  function closeFocused() {
    focusRequested = false;
  }

  /**
   * Reuse parameters: fill the panel from this output and leave the view
   * alone. It used to drop back to the grid, which took away the thing you
   * were looking at while setting up the next run from it — the whole point
   * of the button is to work from what is on screen.
   */
  async function reuseParams(output: Output) {
    const workflowId = output.workflow_id;
    if (!workflowId) return;
    const detail = await api.output(output.id);
    await panel.editWith(workflowId, detail.sidecar?.params ?? output.params);
    setQuery({ workflow: workflowId });
  }

  /**
   * One click to an upscale (§4.8, §10): the template's workflow, the output
   * as its image, the run that made it under the rest, and the template's
   * own numbers — scale 2, creativity 0.2 for the bundled one — on top,
   * there to be adjusted before generating.
   */
  /**
   * Reuse image (§10): Generate on the chosen workflow, or template, with
   * this picture in it and the run that made it under the rest.
   */
  async function reuse(output: Output, target: ReuseTarget) {
    const detail = await api.output(output.id);
    try {
      await panel.reuseImage(output, {
        workflow: target.workflow.id,
        template: target.template,
        sourceParams: detail.sidecar?.params ?? output.params,
        sameFamily: target.sameFamily,
      });
    } catch (cause) {
      toasts.message(
        `Could not reuse it: ${cause instanceof Error ? cause.message : cause}`,
      );
      return;
    }
    setQuery({ workflow: target.workflow.id });
  }

  /**
   * A template saved from the panel (§4.8) is the one the panel now follows:
   * what it asks for is required from here on, as if it had been applied.
   */
  async function templateSaved(template: Template, how: "created" | "updated") {
    panel.template = template;
    toasts.message(
      `${how === "created" ? "Saved" : "Updated"} template “${template.name}”`,
    );
    await app.refreshTemplates().catch(() => {});
  }

  async function rerun(output: Output) {
    await api.rerun({ output_id: output.id });
    following = true;
    selectedId = null;
  }

  /**
   * Delete and keep going. Working through a batch means deleting the ones
   * that did not come off, and dropping back to the grid each time takes the
   * run away: the viewer steps to the next one older instead, to the newer
   * one when that was the oldest, and closes only when nothing is left
   * (§11.2). Worked out before the row goes, because afterwards there is no
   * position left to step from.
   */
  async function remove(output: Output) {
    const next = afterRemoval(sessionOutputs, output.id);
    const { undo_window_ms } = await api.deleteOutput(output.id);
    if (selectedId === output.id || focused?.id === output.id) {
      if (next) {
        selectedId = next.id;
        // The newest is gone, so what is newest now is what we stepped to.
        following = false;
      } else {
        selectedId = null;
        closeFocused();
      }
    }
    toasts.undo(output, undo_window_ms);
  }

  /**
   * A lineage node (§11.2). It is usually in this session — you upscale what
   * you just made — so the viewer stays where it is; anything older lives in
   * the gallery, which can show any output there is.
   */
  function openOutput(id: string) {
    if (sessionOutputs.some((output) => output.id === id)) {
      selectedId = id;
      following = sessionOutputs[0]?.id === id;
      focusRequested = true;
      return;
    }
    navigate(`/gallery?output=${encodeURIComponent(id)}`);
  }

  /** §11.4: two behaviours only, and never while typing. */
  function onKeydown(event: KeyboardEvent) {
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable)
    ) {
      return;
    }
    const action = app.keyAction(event);
    if (!action) return;
    const columns = tileSize === "large" ? 2 : 3;
    // What the arrows are moving from: the open viewer's output, or the
    // selected tile when the grid is what is on screen.
    const current = isFocused
      ? focused
      : (sessionOutputs.find((output) => output.id === selectedId) ?? null);
    const index = current
      ? sessionOutputs.findIndex((output) => output.id === current.id)
      : -1;
    /**
     * The list is newest first and reads left to right, so a step of -1 is
     * the tile to the left and +1 the one to the right. Arrows move the
     * selection and nothing else: only a viewer that is already open follows
     * along, so an arrow key never enlarges anything by itself.
     */
    const move = (delta: number) => {
      // Nothing chosen yet: the first arrow key takes the newest rather than
      // jumping into the middle of the grid.
      const next = index < 0 ? sessionOutputs[0] : sessionOutputs[index + delta];
      if (!next) return;
      selectedId = next.id;
      following = sessionOutputs[0]?.id === next.id;
    };
    switch (action) {
      case "select_prev":
        event.preventDefault();
        move(-1);
        break;
      case "select_next":
        event.preventDefault();
        move(1);
        break;
      case "select_down":
        event.preventDefault();
        move(columns);
        break;
      case "select_up":
        event.preventDefault();
        move(-columns);
        break;
      case "fullscreen":
        if (focused) {
          event.preventDefault();
          viewer?.toggleFullscreen();
        }
        break;
      case "close":
        event.preventDefault();
        if (!viewer?.exitFullscreen()) closeFocused();
        break;
    }
  }

  /** Keep the selected tile on screen while the arrows walk the grid. */
  let gridEl = $state<HTMLDivElement | undefined>(undefined);
  $effect(() => {
    const id = selectedId;
    const grid = gridEl;
    if (!id || !grid) return;
    untrack(() => {
      grid
        .querySelector(`[data-output-id="${CSS.escape(id)}"]`)
        ?.scrollIntoView({ block: "nearest" });
    });
  });

  const sizes: { size: TileSize; icon: typeof List; title: string }[] = [
    { size: "small", icon: Grid3x3, title: "Small tiles" },
    { size: "large", icon: Grid2x2, title: "Large tiles" },
    { size: "table", icon: List, title: "Table" },
  ];
</script>

<svelte:window onkeydown={onKeydown} />

<div class="generate" data-layout={layout}>
  <!--
    The screen's top-right corner, on its own layer: in the viewer's header
    this control sat inside the media pane, and the media pane is only at the
    right edge in three of the five arrangements — so it moved when the
    layout did, which is the one thing a layout control must not do (§11.3).
  -->
  <div class="corner">
    <LayoutPicker screen="generate" />
  </div>
  <!--
    `data-panel-loading` is how anything outside can tell that the panel is
    still being filled from the last job for this workflow: values applied
    while a field is being edited would fight the edit.
  -->
  <section
    class="panel scroll"
    data-panel-loading={panel.loading}
    bind:this={panelElement}
  >
    {#if pickerDesign === "dropdown"}
      <div class="dropdown-wrap">
        <WorkflowDropdown
          selected={selectedWorkflow}
          templateName={panel.template && panel.template.workflow === selectedWorkflow?.id
            ? panel.template.name
            : null}
          {outputCounts}
          fill={panelElement}
          onopen={loadPickerData}
          onpick={(workflow) => pick(workflow.id)}
          onpicktemplate={pickTemplate}
        />
      </div>
    {:else}
    <div class="card-wrap">
      <button
        class="workflow-card"
        onclick={() => {
          if (pickerDesign === "dialog") {
            dialogOpen = true;
            loadPickerData();
            return;
          }
          pickerOpen = !pickerOpen;
          // A template's thumbnail is the last thing it made, which may be
          // the run that just finished.
          if (pickerOpen) void app.refreshTemplates().catch(() => {});
        }}
      >
        <span class="thumb">
          {#if thumbnailFor(selectedWorkflow?.last_output_id ?? null)}
            <MediaThumb
              src={thumbnailFor(selectedWorkflow?.last_output_id ?? null)}
              kind={kindFor(selectedWorkflow?.last_output_id ?? null)}
            />
          {/if}
        </span>
        <span class="card-text">
          <span class="card-name">
            {selectedWorkflow?.name ?? "Choose a workflow"}
            {#if panel.template && panel.template.workflow === selectedWorkflow?.id}
              <span class="card-template">· {panel.template.name}</span>
            {/if}
          </span>
          <span class="card-meta row">
            {#if selectedWorkflow?.family}
              <span class="badge accent">{selectedWorkflow.family}</span>
            {/if}
            {#if selectedWorkflow}
              <span class="badge">{selectedWorkflow.kind}</span>
              <span class="dim"
                >last run {relativeTime(selectedWorkflow.last_job_at)}</span
              >
            {/if}
          </span>
        </span>
        <ChevronDown size={14} />
      </button>

      <Popover open={pickerOpen} title="Workflows" onclose={() => (pickerOpen = false)}>
        {#each grouped as [group, entries] (group)}
          <div class="group label">{group}</div>
          {#each entries as workflow (workflow.id)}
            <button class="option" onclick={() => pick(workflow.id)}>
              <span class="option-thumb">
                {#if thumbnailFor(workflow.last_output_id)}
                  <MediaThumb
                    src={thumbnailFor(workflow.last_output_id)}
                    kind={kindFor(workflow.last_output_id)}
                  />
                {/if}
              </span>
              <span class="option-text">
                <span>{workflow.name}</span>
                <span class="mono dim option-keys">
                  {workflow.params.keys.join(" · ")}
                </span>
              </span>
            </button>
            <!-- The workflow's templates under it, smaller: a way into it, not another workflow. -->
            {#each templatesByWorkflow.get(workflow.id) ?? [] as template (template.id)}
              <button
                class="option template-option"
                title={template.description ?? undefined}
                onclick={() => pickTemplate(template)}
              >
                <!--
                  Its own last picture, or its workflow's until it has one: a
                  template is a way into that workflow, and an empty square
                  says nothing about either.
                -->
                <span class="option-thumb template-thumb">
                  {#if template.last_output}
                    <MediaThumb
                      src={template.last_output.media_url}
                      kind={template.last_output.kind}
                    />
                  {:else if thumbnailFor(workflow.last_output_id)}
                    <MediaThumb
                      src={thumbnailFor(workflow.last_output_id)}
                      kind={kindFor(workflow.last_output_id)}
                    />
                  {/if}
                  <span class="template-mark"><LayoutTemplate size={9} /></span>
                </span>
                <span class="option-text">
                  <span class="template-name">{template.name}</span>
                  <span class="mono dim option-keys">
                    {describeValues(template.values, app.loras)}{template.ask.length > 0
                      ? ` · asks ${template.ask.join(", ")}`
                      : ""}
                  </span>
                </span>
              </button>
            {/each}
          {/each}
        {/each}
      </Popover>
    </div>
    {/if}
    <WorkflowDialog
      open={dialogOpen}
      selected={selectedWorkflow?.id ?? null}
      {outputCounts}
      onclose={() => (dialogOpen = false)}
      onpick={(workflow) => pick(workflow.id)}
      onpicktemplate={pickTemplate}
    />

    {#if panel.manifest}
      <ParamPanel
        manifest={panel.manifest}
        values={panel.values}
        seedLocked={panel.seedLocked}
        lastSeed={panel.lastSeed}
        loras={app.loras}
        checkpoints={app.checkpoints}
        modelsOfClass={(c) => app.modelsOfClass(c)}
        warnings={panel.warnings}
        template={panel.template}
        ontemplateclear={() => (panel.template = null)}
        saveTemplate={panel.workflowId && panel.workflowManifest
          ? {
              workflow: panel.workflowId,
              workflowName: selectedWorkflow?.name ?? panel.workflowId,
              manifest: panel.workflowManifest,
              onsaved: templateSaved,
            }
          : null}
        onedit={selectedWorkflow ? editWorkflow : undefined}
        onsubmit={generate}
        onchange={(key, value) => panel.set(key, value)}
        onreset={() => panel.resetToDefaults()}
        onseededit={(value) => panel.editSeed(value)}
        onseedroll={() => panel.rollSeed()}
        onseedlock={() => panel.toggleSeedLock()}
        onimage={(media) => {
          // Generating at the shape of the picture you just attached is what
          // you meant; saying so out loud is how you know it happened, and
          // the size row is still there to overrule it.
          const set = panel.sizeFromImage(media.width, media.height);
          if (set) toasts.message(`Size set to ${set[0]} × ${set[1]} to match the image`);
        }}
        onaudio={(key, media) => {
          // And the same for a length: the take decides how long the video
          // is, so attaching one sets it rather than leaving you to read the
          // clip and type the number (§11.3).
          const set = panel.durationFromAudio(key, media.duration_ms);
          if (set !== null) {
            toasts.message(`Duration set to ${set}s to match the clip`);
          }
        }}
      />
    {:else if panel.loading}
      <p class="empty">loading…</p>
    {:else}
      <p class="empty">This workflow has no manifest to render.</p>
    {/if}

    <div class="generate-bar">
      {#if panel.submitError}
        <p class="submit-error mono">{panel.submitError}</p>
      {/if}
      <button
        class="generate-button"
        disabled={!panel.canSubmit}
        title={panel.canSubmit
          ? "One click is one job"
          : !app.comfyReady
            ? "ComfyUI is not connected"
            : panel.missingRequired.length > 0
              ? `${panel.missingRequired.join(", ")} required`
              : "Not ready"}
        onclick={generate}
      >
        Generate
      </button>
    </div>
  </section>

  {#if isFocused && focused}
    <Viewer
      bind:this={viewer}
      screen="generate"
      {layout}
      dissolve
      outputs={sessionOutputs}
      selected={focused}
      {activeJobs}
      {following}
      onselect={(output) => {
        selectedId = output.id;
        following = sessionOutputs[0]?.id === output.id;
      }}
      onclose={closeFocused}
      onedit={reuseParams}
      onrerun={rerun}
      ondelete={remove}
      onreuse={reuse}
      onopenoutput={openOutput}
      onfollow={() => {
        following = true;
        selectedId = null;
      }}
    />
  {:else}
    <section class="results">
      <header class="results-head">
        <span class="label" title={sessionSummary}>This session</span>
        <!--
          What "this session" is, spelled out. The heading was already there;
          what was missing was any way to tell which jobs it meant, and a
          restart that left the last run's pictures on screen made it look
          like it meant nothing at all.
        -->
        <span class="mono dim summary">
          {app.sessionJobs.length} jobs · {app.activeJobs.length} active
          {#if app.startedAt > 0}
            <span class="since" title="Everything queued since the app started">
              · since {clockTime(app.startedAt)}
            </span>
          {/if}
        </span>
        <span class="spacer"></span>
        <div class="row filters">
          {#each ["all", "active", "done"] as const as option (option)}
            <button class:active={filter === option} onclick={() => (filter = option)}>
              {option[0].toUpperCase() + option.slice(1)}
            </button>
          {/each}
        </div>
        <div class="row sizes">
          {#each sizes as entry (entry.size)}
            <button
              class:active={tileSize === entry.size}
              title={entry.title}
              aria-label={entry.title}
              onclick={() => app.setTileSize("generate", entry.size)}
            >
              <entry.icon size={14} />
            </button>
          {/each}
        </div>
      </header>

      {#if tileSize === "table"}
        <div class="table-wrap scroll">
          <MediaTable outputs={sessionOutputs} {selectedId} onopen={open} />
        </div>
      {:else}
        <div class="grid scroll" class:large={tileSize === "large"} bind:this={gridEl}>
          {#each sessionJobs as job (job.id)}
            {#if job.status === "done"}
              {#each app.jobOutputs(job) as output (output.id)}
                <Tile {output} selected={selectedId === output.id} onopen={open} />
              {/each}
            {:else}
              <JobCard
                {job}
                position={job.status === "queued"
                  ? queuePosition(queuedJobs, job.id)
                  : undefined}
              />
            {/if}
          {/each}
          {#if app.sessionJobs.length === 0}
            <p class="empty grid-empty">
              Nothing generated this session. Type a prompt and press Generate —
              everything you have ever made is on the Gallery screen.
            </p>
          {/if}
        </div>
      {/if}
    </section>
  {/if}
</div>

<style>
  /*
   * The three panes of §11.3 — the inputs, the media, the metadata — and
   * five ways to arrange them. Named areas rather than nested boxes, because
   * one of the five puts the metadata beside the *inputs* with the media
   * over both, and no amount of nesting gets it there: the viewer dissolves
   * into this grid (`display: contents`) so its media and its metadata are
   * items of it rather than of itself.
   *
   * Browsing the results, `layout` is already the metadata-less form of
   * whatever was chosen, so the `meta` area simply has no item in it.
   */
  .generate {
    flex: 1;
    display: grid;
    position: relative;
    min-height: 0;
    /* The panel and the results share the width; neither may claim more. */
    min-width: 0;
    background: var(--canvas);
  }

  .generate[data-layout="columns"] {
    grid-template-columns:
      var(--panel-width)
      minmax(0, 1fr)
      var(--sidebar-width);
    grid-template-areas: "inputs media meta";
  }

  /*
   * Halves, at every width. Only `columns` keeps fixed panes, because only
   * `columns` has three of them and a media column that has to live between
   * two — everything else is one split down the middle, and says so in the
   * picker's diagram. It used to be 360px of inputs against everything else,
   * which is a quarter of a 1600px window and half of a 960px one: the same
   * arrangement looking like two different ones depending on the screen.
   */
  .generate[data-layout="split"] {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    grid-template-rows: minmax(0, 1fr) minmax(0, 1fr);
    grid-template-areas:
      "inputs media"
      "inputs meta";
  }

  .generate[data-layout="wide"] {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    grid-template-areas: "inputs media";
  }

  .generate[data-layout="top"] {
    grid-template-rows: minmax(0, 1fr) minmax(0, 1fr);
    grid-template-areas:
      "media"
      "inputs";
  }

  .generate[data-layout="top-split"] {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    grid-template-rows: minmax(0, 1fr) minmax(0, 1fr);
    grid-template-areas:
      "media media"
      "inputs meta";
  }

  /*
   * The two without an inputs panel (§11.3): for watching rather than
   * typing. `media-split` keeps the metadata's fixed 306px, which fits
   * beside the media at any width worth using — there are two panes here,
   * not the three that make `columns` need a fallback.
   */
  .generate[data-layout="media-split"] {
    grid-template-columns: minmax(0, 1fr) var(--sidebar-width);
    grid-template-areas: "media meta";
  }

  .generate[data-layout="media"] {
    grid-template-areas: "media";
  }

  /*
   * Hidden, not unmounted: the panel keeps its scroll position and its
   * fields, so coming back from a media layout lands where you left rather
   * than at the top of a freshly built form. `display: none` also takes it
   * out of the grid entirely — a grid item whose named area does not exist
   * is placed in an implicit track, which would put the params back on
   * screen underneath everything.
   */
  .generate[data-layout="media"] .panel,
  .generate[data-layout="media-split"] .panel {
    display: none;
  }

  .panel {
    grid-area: inputs;
    min-width: 0;
    min-height: 0;
    background: var(--panel);
    display: flex;
    flex-direction: column;
  }

  /*
   * Too narrow for three columns (§11.3): 360px of params and 306px of
   * metadata against a 960px window leave the media a sliver. The other four
   * arrangements are halves at every width and need nothing here; this one
   * becomes `split`, which is halves too.
   */
  @media (max-width: 1100px), (max-aspect-ratio: 8 / 9) {
    .generate[data-layout="columns"] {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      grid-template-rows: minmax(0, 1fr) minmax(0, 1fr);
      grid-template-areas:
        "inputs media"
        "inputs meta";
    }
  }

  .card-wrap {
    position: relative;
    padding: 10px;
  }

  .dropdown-wrap {
    padding: 10px 10px 2px;
  }

  .workflow-card {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    text-align: left;
    background: var(--raised-2);
    border-radius: var(--radius-card);
    padding: 8px;
  }

  .thumb {
    width: 38px;
    height: 38px;
    flex: 0 0 auto;
    border-radius: var(--radius-input);
    background: var(--control);
    overflow: hidden;
  }

  .card-text {
    flex: 1;
    min-width: 0;
  }

  .card-name {
    display: block;
    font-size: 13px;
  }

  .card-meta {
    font-size: 11px;
    gap: 6px;
    margin-top: 2px;
  }

  .group {
    padding: 8px 8px 2px;
  }

  .option {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    text-align: left;
    background: transparent;
    padding: 5px 7px;
  }

  .option:hover {
    background: var(--control);
  }

  .option-thumb {
    width: 26px;
    height: 26px;
    flex: 0 0 auto;
    border-radius: var(--radius-control);
    background: var(--control);
    overflow: hidden;
  }

  .option-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
    font-size: 12px;
  }

  /* A template sits under its workflow: indented, smaller, one level down. */
  .template-thumb {
    position: relative;
    width: 20px;
    height: 20px;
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

  .template-option {
    padding: 3px 7px 3px 41px;
    gap: 6px;
    color: var(--text-3);
  }

  .template-option .option-text {
    font-size: 11px;
  }

  .template-option .template-name {
    color: var(--text-2);
  }

  .template-option:hover .template-name {
    color: var(--text);
  }

  .card-template {
    color: var(--accent);
    font-size: 12px;
  }

  .option-keys {
    font-size: 10px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* Sticky, because one click is one job (§11.2). */
  .generate-bar {
    position: sticky;
    bottom: 0;
    margin-top: auto;
    padding: 10px 12px 12px;
    background: linear-gradient(transparent, var(--panel) 30%);
  }

  .generate-button {
    width: 100%;
    height: 34px;
    font-size: 13px;
    background: var(--accent);
    color: #08191d;
  }

  .generate-button:hover:not(:disabled) {
    background: #82c6d6;
  }

  .generate-button:disabled {
    background: var(--control);
    color: var(--text-4);
  }

  /*
   * Solid, because the bar is sticky over a scrolling panel and the gradient
   * behind it is transparent at the top: a refusal has to be readable over
   * whatever param it happens to be sitting on.
   */
  .submit-error {
    margin: 0 0 6px;
    padding: 6px 8px;
    border-radius: var(--radius-control);
    background: #2e1a18;
    font-size: 11px;
    color: var(--error);
    /* A refused graph lists one failing node per line (§12). */
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    max-height: 30vh;
    overflow: auto;
  }

  .corner {
    position: absolute;
    top: 7px;
    right: 8px;
    /* Over the panes, under the fullscreen overlay. */
    z-index: 5;
  }

  /* The media area, when what the media is is a grid of results. */
  .results {
    grid-area: media;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    /* For the header's "since", which is the first thing to go (below). */
    container-type: inline-size;
  }

  .results-head {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 12px;
    /* After the shorthand, or the shorthand puts it back. The corner is
       spoken for (§11.3). */
    padding-right: var(--corner-reserve);
    /* One line at any width. Half a 16:9 screen left the heading and the
       counts a column each, wrapped over four lines beside controls that
       did not wrap at all. */
    white-space: nowrap;
  }

  /*
   * The label's size, not the body's: the counts are the heading's second
   * half, and at 13px beside 11px they read as a different thing. Last to
   * give way — the filters and sizes are what you click — and when it has
   * to, the "since" goes before the counts do.
   */
  .summary {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: 11px;
  }

  .results-head .label,
  .results-head .filters,
  .results-head .sizes {
    flex: none;
  }

  @container (max-width: 660px) {
    .since {
      display: none;
    }
  }

  /* Half a 16:9 screen: no room for the counts at all, so they are the
     heading's tooltip rather than an ellipsis that says "204 …". */
  @container (max-width: 550px) {
    .summary {
      display: none;
    }
  }

  .filters button,
  .sizes button {
    font-size: 11px;
    padding: 3px 8px;
    background: transparent;
    color: var(--text-3);
  }

  .sizes button {
    display: flex;
    padding: 4px 6px;
  }

  .filters button.active,
  .sizes button.active {
    background: var(--control-selected);
    color: var(--text);
  }

  .grid {
    flex: 1;
    /* Without this the grid cannot shrink below its content and the rows
       spill over each other once the results fill the page. */
    min-height: 0;
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    grid-auto-rows: max-content;
    gap: 8px;
    padding: 0 12px 12px;
    align-content: start;
    align-items: start;
  }

  .grid.large {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .grid-empty {
    grid-column: 1 / -1;
  }

  .table-wrap {
    flex: 1;
    padding: 0 12px 12px;
  }
</style>
