<script lang="ts">
  import { escapeGoesBack } from "../lib/back.ts";
  import ArrowLeft from "@lucide/svelte/icons/arrow-left";
  import Brain from "@lucide/svelte/icons/brain";
  import Copy from "@lucide/svelte/icons/copy";
  import Eye from "@lucide/svelte/icons/eye";
  import EyeOff from "@lucide/svelte/icons/eye-off";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import { untrack } from "svelte";
  import { api } from "../api.ts";
  import { app } from "../stores/app.svelte.ts";
  import { navigate, opensElsewhere } from "../router.svelte.ts";
  import { panel } from "../stores/panel.svelte.ts";
  import { toasts } from "../stores/toasts.svelte.ts";
  import { bytes, relativeTime } from "../lib/format.ts";
  import { classLabel } from "../lib/models.ts";
  import type { ModelDetail, Output, Sample } from "../types.ts";
  import FamilyPicker from "../components/FamilyPicker.svelte";
  import SamplesStrip from "../components/SamplesStrip.svelte";
  import SampleViewer from "../components/SampleViewer.svelte";
  import SourcePanel from "../components/SourcePanel.svelte";
  import TagPicker from "../components/TagPicker.svelte";
  import Tile from "../components/Tile.svelte";
  import Viewer from "../components/Viewer.svelte";
  import MediaThumb from "../components/MediaThumb.svelte";

  /**
   * The model page (§8.1, §11.2, frame 05): an edit-in-place header — blur
   * commits, Esc reverts — the full sha256 on its own line, the Samples
   * strip, and the gallery filtered to this model beneath.
   *
   * A model with no hash yet cannot be edited at all: the fields are
   * disabled and the badge says why, which is the same thing the API says
   * with a 409 (§8.1).
   */
  let { id }: { id: string } = $props();

  let model = $state<ModelDetail | null>(null);
  let error = $state<string | null>(null);
  let outputs = $state<Output[]>([]);
  let selectedId = $state<string | null>(null);
  let importing = $state(false);
  let rereading = $state(false);
  let rescanning = $state(false);
  let viewer = $state<ReturnType<typeof Viewer> | null>(null);
  /** The sample open at full size, if one is (§8.3). */
  let sampleId = $state<string | null>(null);
  let sampleViewer = $state<ReturnType<typeof SampleViewer> | null>(null);
  /**
   * The outputs grid, for the one thing the keys need from it: how many
   * tiles a row holds, since ↑ / ↓ move by a row and the grid is
   * `auto-fill`, so that number is whatever the width allows.
   */
  let grid = $state<HTMLDivElement | undefined>(undefined);
  let columns = $state(4);
  $effect(() => {
    const el = grid;
    if (!el) return;
    const measure = () => {
      const tracks = getComputedStyle(el).gridTemplateColumns.split(" ").length;
      if (tracks > 0) columns = tracks;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  });

  /**
   * The debugging action of §8.1: when a model is filed as something it
   * plainly is not, this says whether the file or the cache was wrong.
   */
  async function reread() {
    if (!model) return;
    rereading = true;
    const before = model.family;
    try {
      model = await api.rescanModel(model.id);
      await app.refreshModels();
      toasts.message(
        model.family === before
          ? `Re-read it: still ${model.family.toUpperCase()}`
          : `Re-read it: ${before.toUpperCase()} → ${model.family.toUpperCase()}`,
      );
    } catch (cause) {
      toasts.message(cause instanceof Error ? cause.message : "could not re-read it");
    } finally {
      rereading = false;
    }
  }
  /**
   * The Models page's Rescan, from here: import batches, the folder walk and
   * hashing, waited out to the end so the batch for this model has landed —
   * then this page, and only this page, reloads. Nothing pushes model edits
   * to other tabs, so a second tab on the same model keeps what it showed,
   * which is what makes flipping between them a before-and-after.
   *
   * Offered on every model page, and on one that could not be loaded: a
   * model the library does not know yet is the one a rescan is most for.
   */
  async function rescanAll() {
    rescanning = true;
    const before = model;
    try {
      await api.rescanModels({ wait: true });
      await load();
      await app.refreshModels();
      const changed = before && model ? changedFields(before, model) : [];
      toasts.message(
        !before
          ? model
            ? "Rescanned: found it"
            : "Rescanned: still not in the library"
          : changed.length > 0
            ? `Rescanned: ${changed.join(", ")} changed`
            : "Rescanned: nothing changed here",
      );
    } catch (cause) {
      toasts.message(cause instanceof Error ? cause.message : "the rescan failed");
    } finally {
      rescanning = false;
    }
  }

  /** What a rescan moved, in the words the page uses for them. */
  function changedFields(a: ModelDetail, b: ModelDetail): string[] {
    const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
    const fields: [string, unknown, unknown][] = [
      ["name", a.display_name, b.display_name],
      ["family", a.family, b.family],
      ["trigger words", a.trigger_words, b.trigger_words],
      ["tags", a.tags, b.tags],
      ["summary", a.summary, b.summary],
      ["notes", a.notes, b.notes],
      ["source", a.source, b.source],
      ["samples", a.samples.map((s) => s.id), b.samples.map((s) => s.id)],
      ["thumbnail", a.thumb_url, b.thumb_url],
      ["hash", a.hash, b.hash],
    ];
    return fields.filter(([, x, y]) => !same(x, y)).map(([label]) => label);
  }

  /** Named rather than inline, so `model` is narrowed where it is read. */
  function toggleHidden() {
    if (!model) return;
    void patch({ hidden: !model.hidden });
  }

  let nameDraft = $state("");
  let notesDraft = $state("");
  let summaryDraft = $state("");
  /**
   * Where a tag leads: the Models screen, filtered to it, on the tab this
   * model is on. The screen is tabbed by class and falls back to diffusion,
   * so a tag on a LoRA that did not name its class landed on a tab the LoRA
   * was not in and showed nothing.
   */
  function tagHref(tag: string): string {
    const params = new URLSearchParams({ tags: tag });
    if (model && model.class !== "diffusion") params.set("class", model.class);
    return `/models?${params}`;
  }

  /** How many models carry each tag, for the chips beside this model's. */
  const tagCounts = $derived.by(() => {
    const totals = new Map<string, number>();
    for (const entry of app.allModels) {
      for (const tag of entry.tags) totals.set(tag, (totals.get(tag) ?? 0) + 1);
    }
    return totals;
  });
  /** Family counts for the combo, as frame 05 draws them. */
  let familyCounts = $state<Map<string, number>>(new Map());

  const hashing = $derived(model?.hashing ?? false);
  const selected = $derived(outputs.find((output) => output.id === selectedId) ?? null);
  const selectedSample = $derived(
    model?.samples.find((sample) => sample.id === sampleId) ?? null,
  );

  $effect(() => {
    id;
    untrack(() => void load());
  });

  /**
   * A page opened while the file was still being read has to notice when it
   * stops being read: the badge goes, the fields come alive, and the URL
   * becomes the hash the model is now known by (§8.1).
   */
  $effect(() => {
    const running = app.hashing?.running ?? false;
    const done = app.hashing?.done ?? 0;
    void running;
    void done;
    untrack(() => {
      if (model?.hashing) void load();
    });
  });

  async function load() {
    try {
      const detail = await api.model(id);
      model = detail;
      // It was addressed by path because it had no hash; now it has one.
      if (detail.hash && id.startsWith("path:")) {
        navigate(`/models/${detail.hash}`, { replace: true });
      }
      nameDraft = detail.display_name;
      notesDraft = detail.notes ?? "";
      summaryDraft = detail.summary ?? "";
      error = null;
      outputs = detail.hash
        ? (await api.outputs({ models: [detail.hash], limit: 60 })).outputs
        : [];
      void loadFamilyCounts(detail.kind);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
  }

  /** Decoration on the family combo: a failure here is not a failed page. */
  async function loadFamilyCounts(kind: string) {
    try {
      const counts = new Map<string, number>();
      for (const entry of (await api.models({ kind })).models) {
        counts.set(entry.family, (counts.get(entry.family) ?? 0) + 1);
      }
      familyCounts = counts;
    } catch {
      familyCounts = new Map();
    }
  }

  /**
   * Only the field that was written gets its draft resynced: a reply that
   * arrives while another field is being typed into must not overwrite it.
   */
  /** Blank puts the bound back to the default rather than to zero. */
  function setBound(field: "strength_min" | "strength_max", input: HTMLInputElement) {
    const raw = input.value.trim();
    if (raw === "") {
      void patch({ [field]: null });
      return;
    }
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      input.value = String(model?.[field] ?? "");
      return;
    }
    void patch({ [field]: value });
  }

  async function patch(body: Parameters<typeof api.patchModel>[1]) {
    if (!model) return;
    try {
      model = await api.patchModel(model.id, body);
      if ("display_name" in body) nameDraft = model.display_name;
      if ("notes" in body) notesDraft = model.notes ?? "";
      if ("summary" in body) summaryDraft = model.summary ?? "";
      await app.refreshModels();
    } catch (cause) {
      // A 409 means the hasher has not got here yet, which the badge says.
      toasts.message(cause instanceof Error ? cause.message : "could not save that");
      if (model) {
        nameDraft = model.display_name;
        notesDraft = model.notes ?? "";
        summaryDraft = model.summary ?? "";
      }
    }
  }

  function commitName() {
    if (!model || hashing) return;
    if (nameDraft.trim() === model.display_name) return;
    void patch({ display_name: nameDraft.trim() });
  }

  function commitSummary() {
    if (!model || hashing) return;
    if (summaryDraft.trim() === (model.summary ?? "")) return;
    void patch({ summary: summaryDraft.trim() });
  }

  function commitNotes() {
    if (!model || hashing) return;
    if (notesDraft === (model.notes ?? "")) return;
    void patch({ notes: notesDraft });
  }

  async function copy(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      toasts.message(`${what} copied`);
    } catch {
      toasts.message("could not reach the clipboard");
    }
  }

  async function importSamples(files: File[]) {
    if (!model?.hash) return;
    importing = true;
    try {
      for (const file of files) await api.uploadSample(model.hash, file);
      await load();
    } catch (cause) {
      toasts.message(cause instanceof Error ? cause.message : "the import failed");
    } finally {
      importing = false;
    }
  }

  async function deleteSample(sample: Sample) {
    // Deleting from the viewer steps to the next one rather than closing it,
    // as it does for outputs (§11.2); worked out before the row goes.
    if (sampleId === sample.id && model) {
      const at = model.samples.findIndex((entry) => entry.id === sample.id);
      const next = model.samples[at + 1] ?? model.samples[at - 1] ?? null;
      sampleId = next?.id ?? null;
    }
    try {
      await api.deleteSample(sample.id);
      await load();
      await app.refreshModels();
    } catch (cause) {
      toasts.message(cause instanceof Error ? cause.message : "could not delete it");
    }
  }

  /** Only promoted samples have params to reuse (§8.3). */
  async function editSample(sample: Sample) {
    const workflowId =
      (sample.params?.workflow_id as string | undefined) ?? app.workflows[0]?.id;
    if (!workflowId) return;
    await panel.editWith(workflowId, sample.params ?? {});
    navigate(`/generate?workflow=${workflowId}`);
  }

  function openOutput(output: Output) {
    selectedId = output.id;
  }

  async function editInGenerate(output: Output) {
    if (!output.workflow_id) return;
    const detail = await api.output(output.id);
    await panel.editWith(output.workflow_id, detail.sidecar?.params ?? output.params);
    navigate(`/generate?workflow=${output.workflow_id}`);
  }

  async function rerun(output: Output) {
    try {
      await api.rerun({ output_id: output.id });
      toasts.message("Queued");
    } catch (cause) {
      toasts.message(cause instanceof Error ? cause.message : "could not rerun it");
    }
  }

  async function removeOutput(output: Output) {
    await api.deleteOutput(output.id).catch(() => {});
    outputs = outputs.filter((entry) => entry.id !== output.id);
    selectedId = null;
  }

  /**
   * The bindings of §11.4, which every screen that shows the viewer owes it:
   * this page had none, so the Back button said `esc` while the key did
   * nothing, and ← / → and `f` were dead too. They apply only while a take
   * is open — the grid behind it has no selection to walk — and never while
   * a field is being edited, which is what reverts an edit-in-place header.
   */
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
    if (selectedSample) {
      sampleKeys(event);
      return;
    }
    if (!selected) {
      // Nothing open on the page: `close` is the Back button (§11.4).
      escapeGoesBack(event, () => navigate("/models"));
      return;
    }
    const action = app.keyAction(event);
    if (!action) return;
    const index = outputs.findIndex((output) => output.id === selectedId);
    const move = (delta: number) => {
      const next = outputs[index + delta];
      if (next) selectedId = next.id;
    };
    switch (action) {
      // Newest first, reading left to right, as in the gallery (§11.2).
      case "select_prev":
        event.preventDefault();
        move(-1);
        break;
      case "select_next":
        event.preventDefault();
        move(1);
        break;
      case "select_up":
        event.preventDefault();
        move(-columns);
        break;
      case "select_down":
        event.preventDefault();
        move(columns);
        break;
      case "fullscreen":
        event.preventDefault();
        viewer?.toggleFullscreen();
        break;
      case "close":
        event.preventDefault();
        // Fullscreen first: one `esc` leaves the black field, the next
        // leaves the viewer.
        if (!viewer?.exitFullscreen()) selectedId = null;
        break;
    }
  }

  /** The same keys, for the samples: one row of them, so ↑ / ↓ do nothing. */
  function sampleKeys(event: KeyboardEvent) {
    const action = app.keyAction(event);
    switch (action) {
      case "select_prev":
        event.preventDefault();
        sampleViewer?.step(-1);
        break;
      case "select_next":
        event.preventDefault();
        sampleViewer?.step(1);
        break;
      case "fullscreen":
        event.preventDefault();
        sampleViewer?.toggleFullscreen();
        break;
      case "close":
        event.preventDefault();
        if (!sampleViewer?.exitFullscreen()) sampleId = null;
        break;
    }
  }
</script>

<svelte:window onkeydown={onKeydown} />

<!--
  The Models page's Rescan, which is what picks up a `forge models` batch;
  this tab reloads when it has finished, and no other tab does. In the page's
  top row, full size, on every model page whatever state the model is in —
  it has twice been lost from a row of small buttons that only some models
  show, and a test now holds it here.
-->
{#snippet rescanButton()}
  <button
    class="rescan"
    disabled={rescanning}
    title="Rescan the model folders and the import folder, then reload this page"
    onclick={rescanAll}
  >
    <RefreshCw size={13} />
    {rescanning ? "Rescanning…" : "Rescan"}
  </button>
{/snippet}

{#if selectedSample && model}
  <SampleViewer
    bind:this={sampleViewer}
    samples={model.samples}
    selected={selectedSample}
    thumbPath={model.thumb_path}
    onselect={(sample) => (sampleId = sample.id)}
    onclose={() => (sampleId = null)}
    onthumb={(sample) => patch({ thumb_sample_id: sample.id })}
    onedit={editSample}
    ondelete={deleteSample}
  />
{:else if selected}
  <Viewer
    bind:this={viewer}
    screen="models"
    layout={app.layout("models")}
    {outputs}
    {selected}
    onselect={(output) => (selectedId = output.id)}
    onclose={() => (selectedId = null)}
    onedit={editInGenerate}
    onrerun={rerun}
    ondelete={removeOutput}
  />
{:else if error}
  <div class="empty">
    <p class="error mono">{error}</p>
    <div class="empty-actions">
      <button onclick={() => navigate("/models")}>Back to models</button>
      {@render rescanButton()}
    </div>
  </div>
{:else if model}
  <section class="model">
    <nav class="crumbs mono dim">
      <button onclick={() => navigate("/models")}>Models</button>
      <span>/</span>
      <!-- Back to its class's tab: the Models page lists by class, not folder. -->
      <button
        onclick={() =>
          navigate(
            model?.class === "diffusion" ? "/models" : `/models?class=${model?.class}`,
          )}
      >
        {classLabel(model.class)}
      </button>
      <span>/</span>
      <span class="here">{model.display_name}</span>
      <span class="spacer"></span>
      {@render rescanButton()}
    </nav>

    <header class="head">
      <button
        class="back"
        title="Back to models (esc)"
        onclick={() => navigate("/models")}
      >
        <ArrowLeft size={15} />
      </button>

      <div class="thumb">
        {#if model.thumb_url}
          <MediaThumb src={model.thumb_url} />
        {:else}
          <span class="plate"><Brain size={20} /></span>
        {/if}
      </div>

      <div class="identity">
        <div class="name-row">
          <input
            class="name"
            aria-label="Display name"
            disabled={hashing}
            value={nameDraft}
            oninput={(event) =>
              (nameDraft = (event.currentTarget as HTMLInputElement).value)}
            onblur={commitName}
            onkeydown={(event) => {
              if (event.key === "Enter") (event.currentTarget as HTMLInputElement).blur();
              if (event.key === "Escape") {
                nameDraft = model?.display_name ?? "";
                (event.currentTarget as HTMLInputElement).blur();
              }
            }}
          />

          {#if model.display_name !== model.filename.replace(/\.[^.]+$/, "")}
            <!-- The name is editable; the filename it falls back to is not. -->
            <button
              class="reset mono"
              disabled={hashing}
              onclick={() => patch({ display_name: null })}
            >
              Reset to filename
            </button>
          {/if}

          {#if hashing}
            <span class="badge hashing mono" title="Reading the file to identify it">
              hashing
            </span>
          {:else}
            <FamilyPicker
              family={model.family}
              counts={familyCounts}
              onchange={(family) => void patch({ family })}
            />
          {/if}
        </div>

        <div class="usage mono dim">
          <span>{bytes(model.size)}</span>
          <span>·</span>
          {#if model.output_count > 0}
            <a
              class="outputs"
              href={`/gallery?models=${model.hash}`}
              onclick={(event) => {
                if (opensElsewhere(event)) return;
                event.preventDefault();
                navigate(`/gallery?models=${model?.hash}`);
              }}
            >
              {model.output_count} output{model.output_count === 1 ? "" : "s"}
            </a>
          {:else}
            <span>unused</span>
          {/if}
          {#if model.last_used_at}
            <span>·</span>
            <span>last used {relativeTime(model.last_used_at)}</span>
          {/if}
        </div>

        <!-- The filename is immutable and lives only here (§8.1). -->
        <div class="file mono dim">
          <span>{model.name}</span>
          <button
            class="icon"
            title="Copy path"
            onclick={() => copy(model?.path ?? "", "Path")}
          >
            <Copy size={12} />
          </button>
          {#if !model.present}
            <span class="badge mono missing">file missing</span>
          {/if}
        </div>
        <!--
          Identical files are one model (§8.1): generation uses the one above,
          and these are the other copies of the same bytes on disk.
        -->
        {#each (model.files ?? []).slice(1) as other (other.path)}
          <div
            class="file copy mono dim"
            title="Same sha256; generation uses the file above"
          >
            <span>also at {other.name}</span>
            <button
              class="icon"
              title="Copy path"
              onclick={() => copy(other.path, "Path")}
            >
              <Copy size={12} />
            </button>
          </div>
        {/each}

        <div class="hash mono dim">
          {#if model.hash}
            sha256 <span class="value">{model.hash}</span>
          {:else}
            sha256 <span class="value pending">still being read</span>
          {/if}
        </div>

        <!--
          The sha256 is what these two look a model up by, which is the one
          identifier that survives being renamed or refiled. Nothing is sent
          anywhere: they are ordinary links, opened when clicked (§8.1).
        -->
        <div class="lookups mono dim">
          {#if model.hash}
            <!--
              Re-reads the file, header and hash both, past the caches the
              ordinary scan uses to skip files that have not moved — which is
              exactly why the ordinary Rescan cannot fix a wrong cached
              answer (§8.1).
            -->
            <button
              class="reread"
              disabled={rereading}
              title="Read this file again: its header and its hash, ignoring what was cached"
              onclick={reread}
            >
              {rereading ? "Re-reading…" : "Re-read this file"}
            </button>
          {/if}
          {#if model.hash}
            <!--
              Hidden is out of the Generate pickers, not gone: it is still
              here, still in the Models list behind Show hidden (§8.1).
            -->
            <button
              class="reread"
              class:on={model.hidden}
              title={model.hidden
                ? "Offer this in the Generate inputs again"
                : "Keep this out of the Generate inputs; it stays listed on Models"}
              onclick={toggleHidden}
            >
              {#if model.hidden}
                <Eye size={11} /> Hidden
              {:else}
                <EyeOff size={11} /> Hide
              {/if}
            </button>
            <span class="spacer"></span>
            look up
            <a
              href={`https://civitaiarchive.com/sha256/${model.hash}`}
              target="_blank"
              rel="noreferrer noopener">civitaiarchive</a
            >
            <a
              href={`https://civitai.red/search/models?sortBy=models_v9&query=${model.hash}`}
              target="_blank"
              rel="noreferrer noopener">civitai</a
            >
          {/if}
        </div>

        <!--
          What a LoRA's strength sliders reach in the panel (§8.1). Typed by
          hand, because only the person who trained or downloaded it knows
          how far it wants to be pushed; blank is the -2..2 default.
        -->
        {#if model.class === "lora"}
          <div class="strength row">
            <span class="label">strength range</span>
            <input
              class="mono bound"
              type="number"
              step="0.1"
              aria-label="Lowest strength"
              disabled={hashing}
              value={model.strength_min}
              onchange={(event) => setBound("strength_min", event.currentTarget)}
            />
            <span class="dim">to</span>
            <input
              class="mono bound"
              type="number"
              step="0.1"
              aria-label="Highest strength"
              disabled={hashing}
              value={model.strength_max}
              onchange={(event) => setBound("strength_max", event.currentTarget)}
            />
          </div>
        {/if}

        <!--
          The same picker the Models screen filters with, so the tags on
          offer are the ones that exist, with what they already hold beside
          them; typing a name nothing matches offers to make it. Each tag
          here is a link into that screen filtered to it — a tag is only
          worth carrying if it can be followed.
        -->
        <div class="tags">
          {#each model.tags as tag (tag)}
            <a
              class="tag mono"
              href={tagHref(tag)}
              title={`Show everything tagged ${tag}`}
              onclick={(event) => {
                if (opensElsewhere(event)) return;
                event.preventDefault();
                navigate(tagHref(tag));
              }}
            >
              {tag}
              <span class="dim">{tagCounts.get(tag) ?? 1}</span>
            </a>
          {/each}
          {#if !hashing}
            <TagPicker
              models={app.allModels}
              selected={model.tags}
              placeholder="+ tag"
              mode="edit"
              allowCreate
              onchange={(tags: string[]) => void patch({ tags })}
            />
          {/if}
        </div>

        <!--
          Two fields that are easy to confuse, so each says what it is for
          (§8.1): the summary is what the model is, read beside its name in
          every listing; the notes are what was learned using it.
        -->
        <input
          class="summary"
          aria-label="Summary"
          placeholder="Summary — one or two sentences: what this model is"
          maxlength="300"
          disabled={hashing}
          value={summaryDraft}
          oninput={(event) =>
            (summaryDraft = (event.currentTarget as HTMLInputElement).value)}
          onblur={commitSummary}
          onkeydown={(event) => {
            if (event.key === "Enter") (event.currentTarget as HTMLInputElement).blur();
            if (event.key === "Escape") {
              summaryDraft = model?.summary ?? "";
              (event.currentTarget as HTMLInputElement).blur();
            }
          }}
        />

        <textarea
          class="notes"
          aria-label="Notes"
          placeholder="Notes — what you have learned using it: strengths that work, what it breaks, what it pairs with"
          disabled={hashing}
          value={notesDraft}
          oninput={(event) =>
            (notesDraft = (event.currentTarget as HTMLTextAreaElement).value)}
          onblur={commitNotes}
          onkeydown={(event) => {
            if (event.key === "Escape") {
              notesDraft = model?.notes ?? "";
              (event.currentTarget as HTMLTextAreaElement).blur();
            }
          }}
        ></textarea>

        <!--
          What Civitai said about it, and the words it wants in a prompt
          (DESIGN-MODEL-IMPORT §7.5). Below the fields you edit, because this
          is a cached copy of somebody else's document rather than anything
          of yours.
        -->
        <SourcePanel source={model.source} triggerWords={model.trigger_words} />
      </div>
    </header>

    <div class="body">
      {#if model.hash}
        <SamplesStrip
          samples={model.samples}
          thumbPath={model.thumb_path}
          busy={importing}
          onimport={importSamples}
          onthumb={(sample) => patch({ thumb_sample_id: sample.id })}
          ondelete={deleteSample}
          onedit={editSample}
          onopen={(sample) => (sampleId = sample.id)}
        />
      {/if}

      <section class="outputs-section">
        <header>
          <h2>Outputs</h2>
          <span class="mono dim">{model.output_count}</span>
        </header>
        {#if outputs.length === 0}
          <p class="dim empty-line">Nothing has been generated with this model yet.</p>
        {:else}
          <div class="grid" bind:this={grid}>
            {#each outputs as output (output.id)}
              <!-- Open it; the viewer is where the actions live (§11.2). -->
              <Tile {output} onopen={openOutput} />
            {/each}
          </div>
        {/if}
      </section>
    </div>
  </section>
{/if}

<style>
  .model {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: auto;
  }

  .crumbs {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 10px 12px 0;
    font-size: 11px;
  }

  .crumbs .spacer {
    flex: 1;
  }

  /* As the Models page draws its own Rescan. */
  .rescan {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
  }

  .crumbs .rescan {
    text-transform: none;
    font-size: 12px;
    padding: 4px 10px;
    background: var(--control);
    color: var(--text-2);
  }

  .crumbs .rescan:hover:not(:disabled) {
    color: var(--text);
  }

  .empty-actions {
    display: flex;
    gap: 8px;
  }

  .crumbs button {
    background: transparent;
    color: var(--text-3);
    padding: 0;
    font-size: 11px;
    text-transform: capitalize;
  }

  .crumbs button:hover {
    color: var(--accent);
  }

  .crumbs .here {
    color: var(--text-2);
  }

  .reset {
    background: transparent;
    color: var(--text-4);
    font-size: 10px;
    padding: 2px 6px;
  }

  .reset:hover:not(:disabled) {
    color: var(--text-2);
    background: var(--control);
  }

  .head {
    display: flex;
    gap: 12px;
    padding: 12px;
    align-items: flex-start;
  }

  .back {
    background: transparent;
    color: var(--text-3);
    padding: 4px;
  }

  .back:hover {
    color: var(--text);
    background: var(--raised);
  }

  .thumb {
    width: 120px;
    height: 120px;
    border-radius: var(--radius-card);
    overflow: hidden;
    background: var(--control);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--mark);
    flex: 0 0 auto;
  }

  .identity {
    flex: 1;
    min-width: 0;
    max-width: 640px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .name-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .usage {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
  }

  .name {
    background: transparent;
    border: 1px solid transparent;
    color: var(--text);
    font-size: 17px;
    padding: 2px 6px;
    border-radius: var(--radius-input);
    min-width: 0;
    flex: 0 1 auto;
    width: 22ch;
  }

  .name:hover:not(:disabled),
  .name:focus {
    border-color: var(--edge);
    background: var(--control);
  }

  .name:disabled {
    color: var(--text-3);
  }

  .badge {
    font-size: 10px;
    padding: 1px 6px;
    border-radius: var(--radius-control);
    background: var(--control);
    color: var(--text-3);
  }

  .badge.hashing {
    background: var(--accent-tint);
    color: var(--accent);
  }

  .badge.missing {
    background: var(--control);
    color: var(--error);
  }

  .file,
  .hash {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
  }

  .lookups {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 11px;
  }

  .reread {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 10px;
    padding: 2px 6px;
  }

  .reread.on {
    background: var(--accent-tint-2);
    color: var(--accent);
  }

  .reread:hover:not(:disabled) {
    color: var(--text-2);
    background: var(--control);
  }

  .lookups a {
    color: var(--accent);
  }

  .lookups a:hover {
    text-decoration: underline;
  }

  /* Full sha256 on its own line: selectable, never truncated (§11.2). */
  .hash .value {
    user-select: all;
    color: var(--text-3);
    word-break: break-all;
  }

  .hash .value.pending {
    color: var(--text-4);
  }

  .icon {
    background: transparent;
    color: var(--text-4);
    padding: 2px;
  }

  .icon:hover:not(:disabled) {
    color: var(--text-2);
  }

  .outputs {
    color: var(--accent);
  }

  .strength {
    gap: 6px;
    font-size: 12px;
  }

  .bound {
    width: 66px;
    text-align: right;
    font-size: 12px;
    padding: 3px 6px;
  }

  .tags {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    align-items: center;
  }

  /* A link now: a tag is worth carrying only if it can be followed. */
  .tag {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 10px;
    padding: 2px 7px;
    border-radius: var(--radius-control);
    background: var(--control);
    color: var(--text-2);
  }

  .tag:hover {
    background: var(--control-selected);
    color: var(--text);
  }

  .summary {
    background: var(--control);
    border: 1px solid transparent;
    border-radius: var(--radius-input);
    color: var(--text);
    font-size: 12px;
    padding: 6px 8px;
    max-width: 560px;
  }

  .summary:focus {
    border-color: var(--edge);
  }

  .notes {
    background: var(--control);
    border: 1px solid transparent;
    border-radius: var(--radius-input);
    color: var(--text-2);
    font-size: 12px;
    padding: 6px 8px;
    resize: vertical;
    min-height: 44px;
    max-width: 560px;
  }

  .notes:focus {
    border-color: var(--edge);
  }

  .body {
    display: flex;
    flex-direction: column;
    gap: 18px;
    padding: 0 12px 20px;
  }

  .outputs-section header {
    display: flex;
    align-items: baseline;
    gap: 8px;
    margin-bottom: 8px;
  }

  h2 {
    font-size: 12px;
    font-weight: 500;
    color: var(--text-2);
    margin: 0;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 8px;
  }

  .empty-line {
    font-size: 12px;
    margin: 0;
  }

  .empty {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
  }

  .error {
    color: var(--error);
  }
</style>
