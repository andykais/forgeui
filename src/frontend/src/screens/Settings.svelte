<script lang="ts">
  import Check from "@lucide/svelte/icons/check";
  import { api } from "../api.ts";
  import { app } from "../stores/app.svelte.ts";
  import { toasts } from "../stores/toasts.svelte.ts";
  import { bytes, relativeTime, vram } from "../lib/format.ts";
  import { rescanSummary } from "../lib/models.ts";

  /**
   * Settings (§11.2, frame 08), read-only in Phase 1: the connection, the
   * install path, the model folders, the data dir and the key bindings, all
   * as they stand in `config.yaml`. The actions here are Reindex, Rescan,
   * Unload VRAM and ComfyUI's restart; model folders are launch-time only,
   * so they are shown rather than edited.
   */
  let log = $state<string[] | null>(null);
  let reindexing = $state(false);
  let rescanning = $state(false);
  let storage = $state<import("../types.ts").Storage | null>(null);
  let reindexResult = $state<string | null>(null);
  let copied = $state(false);

  const config = $derived(app.config);
  const hiddenFamilies = $derived(app.hiddenFamilies);
  /** Every family, hidden ones included — this is where they come back. */
  const allFamilies = $derived([...new Set([...app.families, ...hiddenFamilies])].sort());

  function toggleFamily(family: string) {
    app.setHiddenFamilies(
      hiddenFamilies.includes(family)
        ? hiddenFamilies.filter((name) => name !== family)
        : [...hiddenFamilies, family],
    );
  }
  const comfy = $derived(app.comfy);
  const managed = $derived(config?.comfy.mode === "managed");

  async function viewLog() {
    const body = await api.comfyLog();
    log = body.available ? body.lines : ["(the app does not own this process)"];
  }

  let freeing = $state(false);

  /**
   * Unload VRAM: ComfyUI drops every model it holds, so something else — an
   * LLM being restarted — can have the card. The same call `forge mcp`
   * makes after each round (DESIGN-AGENT-LOOP §6.3). It works in both modes:
   * it asks ComfyUI to let go, it does not need to own the process.
   *
   * ComfyUI unloads on its own worker loop, after any job it is running, so
   * the number is read again a moment later rather than taken from the
   * answer, which can still be the one from before.
   */
  async function unloadVram() {
    freeing = true;
    try {
      const result = await api.freeVram();
      if (!result.freed) {
        toasts.message(`Nothing to unload: ${result.reason ?? "ComfyUI is not running"}`);
        return;
      }
      // One toast, once the number is worth reading.
      const busy = app.activeJobs.some((job) => job.status === "running");
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const { comfy: after } = await api.systemStatus();
      const now = after.vram_free === null
        ? ""
        : ` — now ${vram(after.vram_free, after.vram_total)}`;
      toasts.message(
        busy
          ? `ComfyUI will unload its models once the running job finishes${now}`
          : `ComfyUI unloaded its models${now}`,
      );
    } catch (cause) {
      toasts.message(cause instanceof Error ? cause.message : "could not unload VRAM");
    } finally {
      freeing = false;
    }
  }

  async function restart() {
    try {
      await api.restartComfy();
      toasts.message("Restarting ComfyUI…");
    } catch (cause) {
      toasts.message(cause instanceof Error ? cause.message : "could not restart");
    }
  }

  /** The storage cards of §11.2; the numbers come from the server (§12). */
  $effect(() => {
    void api
      .storage()
      .then((body) => (storage = body))
      .catch(() => {});
  });

  async function rescanModels() {
    rescanning = true;
    try {
      const result = await api.rescanModels();
      await app.refreshModels();
      toasts.message(rescanSummary(result));
    } catch (cause) {
      toasts.message(cause instanceof Error ? cause.message : "the rescan failed");
    } finally {
      rescanning = false;
    }
  }

  async function reindex() {
    reindexing = true;
    reindexResult = null;
    try {
      const result = await api.reindex();
      reindexResult =
        `${result.outputs} outputs from ${result.sidecars} sidecars` +
        (result.jobs_created > 0 ? `, ${result.jobs_created} job rows recreated` : "") +
        (result.removed.length > 0
          ? `, ${result.removed.length} stale rows dropped`
          : "") +
        (result.errors.length > 0 ? `, ${result.errors.length} sidecars skipped` : "");
    } catch (cause) {
      reindexResult = cause instanceof Error ? cause.message : "reindex failed";
    } finally {
      reindexing = false;
    }
  }

  function copyDataDir() {
    navigator.clipboard?.writeText(app.dataDir);
    copied = true;
    setTimeout(() => (copied = false), 1200);
  }
</script>

<section class="settings scroll">
  <header class="row">
    <h1>Settings</h1>
    <span class="spacer"></span>
    <span class="mono dim">
      read-only in this phase · edit <code>config.yaml</code> and restart
    </span>
  </header>

  <div class="cards">
    <article class="card">
      <div class="row card-head">
        <h2>ComfyUI connection</h2>
        <span class="dot" class:ok={comfy?.state === "running"}></span>
        <span class="mono dim">
          {comfy?.state}
          {#if comfy?.pid}· pid {comfy.pid}{/if}
          {#if comfy?.uptime_ms}· up {relativeTime(Date.now() - comfy.uptime_ms)}{/if}
        </span>
      </div>

      <div class="modes">
        <div class="mode" class:active={managed}>
          <strong>Managed child process</strong>
          <p class="dim">
            The app starts and stops ComfyUI, and passes its own output, input and
            model-path flags.
          </p>
        </div>
        <div class="mode" class:active={!managed}>
          <strong>Connect to a local URL</strong>
          <p class="dim">
            You start ComfyUI yourself with the flags below. Same machine.
          </p>
        </div>
      </div>

      <div class="field">
        <span class="label">ComfyUI install path</span>
        <div class="value mono">{config?.comfy.path ?? "— not set —"}</div>
      </div>
      <div class="field">
        <span class="label">URL</span>
        <div class="value mono">{config?.comfy.url}</div>
      </div>
      <div class="field">
        <span class="label">Launch flags (generated, read-only)</span>
        <pre class="flags mono">{(comfy?.launch_flags ?? []).join("\n")}</pre>
      </div>

      {#if comfy?.error}
        <p class="error-line mono">{comfy.error}</p>
      {/if}

      <!--
        Both modes: this asks ComfyUI to let go of its models, so the app does
        not need to own the process. For freeing the card by hand — an LLM to
        restart while ComfyUI still holds the weights of the last run.
      -->
      <div class="row card-actions">
        <button
          disabled={freeing || comfy?.state !== "running"}
          title="Unload every model ComfyUI holds, so another program can use the GPU. The next generation loads them again."
          onclick={unloadVram}
        >
          {freeing ? "Unloading…" : "Unload VRAM"}
        </button>
        <span class="dim">
          {comfy?.vram_free ? vram(comfy.vram_free, comfy.vram_total) : ""}
        </span>
      </div>
      <div class="row card-actions">
        <button disabled={!managed} onclick={restart}>Restart ComfyUI</button>
        <button disabled={!managed} onclick={viewLog}>View log</button>
        <span class="dim">managed mode only</span>
      </div>
      {#if log}
        <pre class="log mono">{log.slice(-40).join("\n")}</pre>
      {/if}
    </article>

    <article class="card">
      <div class="row card-head">
        <h2>Model folders</h2>
        <span class="badge">read-only</span>
      </div>
      {#each Object.entries(config?.model_folders ?? {}) as [kind, folders] (kind)}
        <div class="folder-row">
          <span class="kind mono">{kind}</span>
          {#if folders.length === 0}
            <span class="dim">— not set —</span>
          {:else}
            <div class="paths">
              {#each folders as folder (folder)}
                <span class="mono">{folder}</span>
              {/each}
            </div>
          {/if}
          {#if kind === "loras"}
            <span class="mono dim count">{app.loras.length}</span>
          {:else if kind === "checkpoints"}
            <span class="mono dim count">{app.checkpoints.length}</span>
          {/if}
        </div>
      {/each}
      <p class="dim note">
        Edited in <code class="mono">config.yaml</code> and applied on app restart;
        <code class="mono">extra_model_paths.yaml</code> is regenerated from it each launch.
      </p>
      <div class="row card-actions">
        <button disabled={rescanning} onclick={rescanModels}>
          {rescanning ? "Rescanning…" : "Rescan"}
        </button>
        {#if app.hashing?.running}
          <span class="mono dim">
            hashing {app.hashing.done}/{app.hashing.total}
          </span>
        {/if}
      </div>
    </article>

    <!--
      The one appearance setting that is not read-only here: it changes what
      you see on every model tile in the app, so it belongs beside the folders
      those models came from rather than buried in `config.yaml` (§8.1).
    -->
    <article class="card">
      <div class="row card-head">
        <h2>Model tiles</h2>
      </div>
      <span class="label">Picture a model with</span>
      <div class="row choices">
        {#each [["first_sample", "its first sample"], ["latest_generated", "the latest thing it made"]] as const as [value, text] (value)}
          <button
            class:active={(config?.ui.model_thumbnail ?? "latest_generated") === value}
            onclick={() => app.setModelThumbnail(value)}
          >
            {text}
          </button>
        {/each}
      </div>
      <p class="dim note">
        A thumbnail set by hand on a model's page wins over both; whichever of these a
        model has none of falls back to the other.
      </p>

      <!--
        For the architectures a machine simply does not run: out of the
        chips, out of every family picker, and their models read as hidden
        so they are out of the Generate inputs too (§8.1). Reversible — the
        per-model flag is untouched, so turning one back on brings its
        models back exactly as they were.
      -->
      <span class="label">Families to keep out of sight</span>
      <div class="row choices wrap">
        {#each allFamilies as family (family)}
          <button
            class:active={hiddenFamilies.includes(family)}
            title={hiddenFamilies.includes(family)
              ? `Show ${family} again`
              : `Hide ${family} and everything filed as it`}
            onclick={() => toggleFamily(family)}
          >
            <span class="family-name">{family}</span>
          </button>
        {/each}
      </div>
      <p class="dim note">
        Hidden families stay in <code class="mono">config.yaml</code> as
        <code class="mono">ui.hidden_families</code>; their models reappear on the Models
        screen under <strong>Show hidden</strong>.
      </p>
    </article>

    <article class="card">
      <div class="row card-head">
        <h2>Data directory</h2>
      </div>
      <button class="path-button mono" onclick={copyDataDir}>
        <span>{app.dataDir}</span>
        {#if copied}<Check size={13} />{:else}<span class="dim">copy</span>{/if}
      </button>
      <p class="dim note">
        Set by <code class="mono">--data-dir</code> at launch, else
        <code class="mono">FORGEUI_DATA_DIR</code>, else
        <code class="mono">~/.forgeui</code>.
      </p>
      {#if app.outputsDir && app.outputsDir !== `${app.dataDir}/outputs`}
        <div class="field">
          <span class="label">Outputs</span>
          <div class="value mono">{app.outputsDir}</div>
        </div>
        <p class="dim note">
          Moved out of the data directory by <code class="mono">outputs.dir</code> in
          <code class="mono">config.yaml</code>, read at launch.
        </p>
      {/if}
      {#if storage}
        <div class="storage">
          {#each [["outputs", storage.outputs], ["samples", storage.samples], ["inputs", storage.inputs], ["staging", storage.staging], ["app.db", storage.db], ["telemetry.db", storage.telemetry]] as const as [label, use] (label)}
            <div class="use">
              <span class="use-label mono dim">{label}</span>
              <span class="use-bytes mono">{bytes(use.bytes)}</span>
              <span class="use-files mono dim">
                {use.files} file{use.files === 1 ? "" : "s"}
              </span>
            </div>
          {/each}
        </div>
      {/if}
      <div class="field">
        <span class="label">App server</span>
        <div class="value mono">
          {config?.server.host}:{config?.server.port}
        </div>
      </div>
    </article>

    <article class="card">
      <div class="row card-head">
        <h2>Keyboard</h2>
        <span class="badge">config.yaml</span>
      </div>
      <p class="dim note">
        The only bindings in the app, and the single source of truth for them.
      </p>
      <div class="keys">
        {#each Object.entries(config?.keys ?? {}) as [action, keys] (action)}
          <div class="key-row">
            <span class="mono">{action}</span>
            <span class="spacer"></span>
            {#each keys as key (key)}<kbd class="mono">{key}</kbd>{/each}
          </div>
        {/each}
      </div>
    </article>

    <article class="card">
      <div class="row card-head">
        <h2>Maintenance</h2>
      </div>
      <div class="maintenance">
        <strong>Reindex</strong>
        <p class="dim">
          Rebuilds <code class="mono">app.db</code> from the files and sidecars on disk. Safe
          to run at any time; nothing on disk is modified.
        </p>
        <div class="row card-actions">
          <button disabled={reindexing} onclick={reindex}>
            {reindexing ? "Reindexing…" : "Run reindex"}
          </button>
          {#if reindexResult}<span class="mono dim">{reindexResult}</span>{/if}
        </div>
      </div>
    </article>
  </div>
</section>

<style>
  .storage {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(96px, 1fr));
    gap: 6px;
    margin-top: 8px;
  }

  .use {
    background: var(--control);
    border-radius: var(--radius-input);
    padding: 6px 8px;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .choices {
    gap: 6px;
    margin: 4px 0 2px;
  }

  .choices button {
    font-size: 12px;
    color: var(--text-3);
  }

  .choices button.active {
    background: var(--accent-tint-2);
    color: var(--accent);
  }

  .choices.wrap {
    flex-wrap: wrap;
  }

  /* A hidden family reads as struck through: off, not selected. */
  .choices.wrap button.active {
    background: var(--control);
    color: var(--text-4);
    text-decoration: line-through;
  }

  .use-label {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .use-bytes {
    font-size: 13px;
    color: var(--text);
  }

  .use-files {
    font-size: 10px;
  }

  .settings {
    flex: 1;
    padding: 10px 12px 16px;
  }

  header {
    padding-bottom: 10px;
  }

  h1 {
    font-size: 15px;
    font-weight: 500;
    margin: 0;
  }

  h2 {
    font-size: 13px;
    font-weight: 500;
    margin: 0;
  }

  .cards {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(420px, 1fr));
    gap: 10px;
    align-items: start;
  }

  .card {
    background: var(--app);
    border-radius: var(--radius-card);
    padding: 12px;
  }

  .card-head {
    margin-bottom: 10px;
  }

  .card-head .mono {
    font-size: 11px;
  }

  .modes {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
    margin-bottom: 10px;
  }

  .mode {
    background: var(--raised);
    border-radius: var(--radius-input);
    padding: 8px;
    font-size: 12px;
    opacity: 0.55;
  }

  .mode.active {
    background: var(--accent-tint);
    opacity: 1;
  }

  .mode p {
    margin: 4px 0 0;
    font-size: 11px;
  }

  .field {
    margin-bottom: 8px;
  }

  .value {
    background: var(--raised);
    border-radius: var(--radius-input);
    padding: 6px 8px;
    font-size: 12px;
    margin-top: 3px;
    overflow-wrap: anywhere;
  }

  .flags,
  .log {
    background: var(--canvas);
    border-radius: var(--radius-input);
    padding: 8px;
    margin: 3px 0 0;
    font-size: 11px;
    color: var(--text-3);
    white-space: pre-wrap;
    max-height: 200px;
    overflow: auto;
  }

  .card-actions {
    margin-top: 8px;
    font-size: 11px;
  }

  .card-actions button {
    font-size: 12px;
  }

  .folder-row {
    display: flex;
    align-items: baseline;
    gap: 10px;
    padding: 4px 0;
    border-top: 1px solid var(--line);
    font-size: 12px;
  }

  .kind {
    width: 96px;
    flex: 0 0 auto;
    font-size: 11px;
    color: var(--text-4);
  }

  .paths {
    flex: 1;
    display: flex;
    flex-direction: column;
    overflow-wrap: anywhere;
  }

  .count {
    font-size: 11px;
  }

  .note {
    font-size: 11px;
    margin: 8px 0 0;
  }

  .path-button {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    text-align: left;
    background: var(--raised);
    font-size: 12px;
  }

  .path-button span:first-child {
    flex: 1;
    overflow-wrap: anywhere;
  }

  .keys {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .key-row {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    padding: 3px 0;
    border-top: 1px solid var(--line);
  }

  kbd {
    background: var(--control);
    border-radius: var(--radius-control);
    padding: 1px 6px;
    font-size: 11px;
  }

  .maintenance strong {
    font-size: 12px;
    font-weight: 500;
  }

  .maintenance p {
    margin: 4px 0 0;
    font-size: 11px;
  }

  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--text-4);
  }

  .dot.ok {
    background: var(--ok);
  }

  .error-line {
    color: var(--error);
    font-size: 11px;
  }
</style>
