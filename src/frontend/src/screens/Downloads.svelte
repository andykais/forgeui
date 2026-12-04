<script lang="ts">
  import GripVertical from "@lucide/svelte/icons/grip-vertical";
  import ArrowUpToLine from "@lucide/svelte/icons/arrow-up-to-line";
  import RotateCcw from "@lucide/svelte/icons/rotate-ccw";
  import ScrollText from "@lucide/svelte/icons/scroll-text";
  import X from "@lucide/svelte/icons/x";
  import { api, ApiError } from "../api.ts";
  import { app } from "../stores/app.svelte.ts";
  import { navigate, opensElsewhere, router, setQuery } from "../router.svelte.ts";
  import { absoluteTime, clock, relativeTime } from "../lib/format.ts";
  import type { DownloadEntry, DownloadRun, DownloadStatus } from "../types.ts";

  /**
   * Downloads (DESIGN-DOWNLOAD-QUEUE §5): the queue `forge models --queue`
   * works through. This page orders it and shows what each run did; it never
   * starts, stops or makes a download itself.
   */
  $effect(() => {
    void app.refreshDownloads().catch(() => {});
  });

  const list = $derived(app.downloads);
  /** Finished rows are history: shown on asking, `?all=1`. */
  const showAll = $derived(router.current.query.get("all") === "1");
  const finished = (status: DownloadStatus) =>
    status === "succeeded" || status === "skipped";
  const entries = $derived(
    (list?.entries ?? []).filter((entry) => showAll || !finished(entry.status)),
  );
  const hidden = $derived((list?.counts.succeeded ?? 0) + (list?.counts.skipped ?? 0));

  /** A clock for the running rows' elapsed time. */
  let now = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(timer);
  });

  // --------------------------------------------------------------- adding

  let text = $state("");
  let adding = $state(false);
  let report = $state<{ tone: "ok" | "error"; lines: string[] } | null>(null);

  const lineCount = $derived(
    text.split("\n").filter((line) => line.trim() !== "").length,
  );

  async function add(at: "top" | "bottom") {
    if (lineCount === 0 || adding) return;
    adding = true;
    try {
      const result = await api.addDownloads(text, at);
      await app.refreshDownloads();
      const lines: string[] = [];
      if (result.added.length > 0) {
        lines.push(
          `added ${result.added.length} to the ${at === "top" ? "top" : "bottom"}`,
        );
      }
      for (const duplicate of result.duplicates) {
        const entry = list?.entries.find((e) => e.id === duplicate.id);
        lines.push(
          `already queued: ${duplicate.url}${entry ? ` (${describeShort(entry)})` : ""}`,
        );
      }
      for (const line of result.invalid) lines.push(`not a link: ${line}`);
      report = {
        tone: result.duplicates.length + result.invalid.length > 0 ? "error" : "ok",
        lines,
      };
      // What could not be added stays in the box, to fix or clear.
      text = result.invalid.join("\n");
    } catch (cause) {
      report = { tone: "error", lines: [message(cause)] };
    } finally {
      adding = false;
    }
  }

  // ------------------------------------------------------------- the rows

  async function act(work: () => Promise<unknown>) {
    try {
      await work();
      await app.refreshDownloads();
    } catch (cause) {
      report = { tone: "error", lines: [message(cause)] };
    }
  }

  const movable = (entry: DownloadEntry) => entry.status !== "running";

  /** Drag to reorder: only the grip arms it, as on the LoRA rows (§11.3). */
  let grabbed = $state<string | null>(null);
  let dragging = $state<string | null>(null);
  let over = $state<string | null>(null);

  function drop(target: DownloadEntry) {
    const from = dragging;
    dragging = null;
    grabbed = null;
    over = null;
    if (from === null || from === target.id) return;
    const ids = entries.map((e) => e.id);
    const downward = ids.indexOf(from) < ids.indexOf(target.id);
    void act(() =>
      api.moveDownload(from, downward ? { after: target.id } : { before: target.id }),
    );
  }

  // ------------------------------------------------------------- the logs

  let open = $state<string | null>(null);
  let runs = $state<DownloadRun[]>([]);
  let runId = $state<string | null>(null);
  let log = $state("");
  let logSize = 0;

  async function toggleLogs(entry: DownloadEntry) {
    if (open === entry.id) {
      open = null;
      return;
    }
    open = entry.id;
    runs = [];
    log = "";
    runs = await api.downloadRuns(entry.id).catch(() => []);
    await showRun(runs[0]?.id ?? null);
  }

  async function showRun(id: string | null) {
    runId = id;
    log = "";
    logSize = 0;
    if (id !== null) await followLog();
  }

  async function followLog() {
    if (open === null || runId === null) return;
    const part = await api.downloadLog(open, runId, logSize).catch(() => null);
    if (part === null) return;
    log += part.text;
    logSize = part.size;
  }

  // A running run's log grows: read what is new every two seconds, and the
  // run list once it finishes so its status is current.
  $effect(() => {
    const entry = list?.entries.find((e) => e.id === open);
    if (!entry || entry.status !== "running") return;
    const timer = setInterval(() => void followLog(), 2000);
    return () => clearInterval(timer);
  });
  $effect(() => {
    const entry = list?.entries.find((e) => e.id === open);
    if (!entry) return;
    const latest = entry.latest?.id ?? null;
    if (latest !== null && !runs.some((run) => run.id === latest)) {
      void api.downloadRuns(entry.id).then((fresh) => {
        runs = fresh;
        if (runId === null || runId !== fresh[0]?.id) void showRun(fresh[0]?.id ?? null);
      });
    } else if (latest !== null && entry.latest!.status !== runs[0]?.status) {
      void api.downloadRuns(entry.id).then((fresh) => {
        runs = fresh;
        void followLog();
      });
    }
  });

  // ---------------------------------------------------------- formatting

  const LABELS: Record<DownloadStatus, string> = {
    pending: "pending",
    running: "running",
    succeeded: "done",
    skipped: "skipped",
    failed: "failed",
    interrupted: "interrupted",
  };

  /**
   * What the Status column says. A failure is named by its kind —
   * `rate-limited`, `needs-login`, `not-found` — rather than a bare "failed";
   * what exactly happened is in the run's log. The hover says it in a line.
   */
  function statusOf(entry: DownloadEntry): {
    label: string;
    tone: "error" | null;
    title: string;
  } {
    const run = entry.latest;
    switch (entry.status) {
      case "failed":
        return {
          label: run?.failure ?? "failed",
          tone: "error",
          title: run?.reason ?? "",
        };
      case "interrupted":
        return {
          label: "interrupted",
          tone: "error",
          title: "the worker stopped before this run finished",
        };
      case "pending":
        return {
          label: "pending",
          tone: null,
          title: run
            ? `retry: the last run was ${run.failure ?? LABELS[run.status === "running" ? "interrupted" : run.status]}`
            : "not run yet",
        };
      case "succeeded":
      case "skipped":
        return {
          label: LABELS[entry.status],
          tone: null,
          title: run ? didWhat(run) || run.result?.note || "" : "",
        };
      default:
        return {
          label: LABELS[entry.status],
          tone: null,
          title: run ? `on ${run.host}` : "",
        };
    }
  }

  /** How long a run took, or has taken so far; a dead one stops at its last beat. */
  function elapsed(entry: DownloadEntry): string {
    const run = entry.latest;
    if (run === null) return "";
    const start = Date.parse(run.started_at);
    const end = run.finished_at
      ? Date.parse(run.finished_at)
      : entry.status === "running"
        ? now
        : Date.parse(run.updated_at);
    return clock(end - start);
  }

  function progressOf(run: DownloadRun): string {
    const p = run.progress;
    if (p === null) return "looking it up";
    if (p.stage === "weights") {
      return p.total > 0
        ? `weights ${Math.floor((p.done / p.total) * 100)}%`
        : `weights ${(p.done / 2 ** 20).toFixed(0)} MB`;
    }
    if (p.stage === "samples") return `samples ${p.done}/${p.total}`;
    return p.stage;
  }

  /** "kept metadata, samples" / "fetched samples" — what a run did. */
  function didWhat(run: DownloadRun): string {
    const r = run.result;
    if (r === null) return "";
    const parts: string[] = [];
    if (r.fetched.length > 0) parts.push(`fetched ${r.fetched.join(", ")}`);
    if (r.kept.length > 0) parts.push(`kept ${r.kept.join(", ")}`);
    return parts.join(" · ");
  }

  function describeShort(entry: DownloadEntry): string {
    const when = entry.latest?.finished_at
      ? relativeTime(Date.parse(entry.latest.finished_at))
      : null;
    return when ? `${statusOf(entry).label} ${when}` : statusOf(entry).label;
  }

  /** The link without its scheme, which every row would repeat. */
  function shortUrl(url: string): string {
    return url.replace(/^https?:\/\/(www\.)?/, "");
  }

  function message(cause: unknown): string {
    if (cause instanceof ApiError) return cause.message;
    return cause instanceof Error ? cause.message : String(cause);
  }

  function goModel(event: MouseEvent, hash: string) {
    if (opensElsewhere(event)) return;
    event.preventDefault();
    navigate(`/models/${hash}`);
  }
</script>

<section class="downloads">
  <header>
    <h1>Downloads</h1>
    {#if list}
      <span class="mono dim counts">
        {list.counts.pending} pending · {list.counts.running} running ·
        {list.counts.succeeded + list.counts.skipped} done ·
        <span class:fail={list.counts.failed + list.counts.interrupted > 0}
          >{list.counts.failed + list.counts.interrupted} failed</span
        >
      </span>
    {/if}
    <span class="spacer"></span>
    <label class="toggle dim">
      <input
        type="checkbox"
        checked={showAll}
        onchange={(event) =>
          setQuery({
            all: (event.currentTarget as HTMLInputElement).checked ? "1" : null,
          })}
      />
      show done{#if !showAll && hidden > 0}&nbsp;({hidden}){/if}
    </label>
  </header>

  <div class="table scroll">
    {#if list === null}
      <p class="dim empty">loading…</p>
    {:else if list.entries.length === 0}
      <div class="empty intro">
        <p>No downloads queued.</p>
        <p class="dim">
          Paste links below, one a line. Then run, wherever the models should land:
        </p>
        <code class="mono">forge models --queue --download-model --download-samples</code>
        <p class="dim">
          This page keeps the list and shows each run; <span class="mono"
            >forge models</span
          >
          does the downloading.
        </p>
      </div>
    {:else if entries.length === 0}
      <p class="dim empty">
        Nothing left to do: {hidden} done. Tick <strong>show done</strong> to see them.
      </p>
    {:else}
      <table>
        <thead>
          <tr>
            <th class="grip-col" aria-label="Order"></th>
            <th>Link</th>
            <th class="status-col">Status</th>
            <th class="num">Duration</th>
            <th class="last-col">Last ran</th>
            <th class="actions-col" aria-label="Actions"></th>
          </tr>
        </thead>
        <tbody>
          {#each entries as entry (entry.id)}
            {@const run = entry.latest}
            <tr
              class:dragging={dragging === entry.id}
              class:over={over === entry.id && dragging !== entry.id}
              class:open={open === entry.id}
              draggable={grabbed === entry.id}
              ondragstart={() => (dragging = entry.id)}
              ondragend={() => {
                dragging = null;
                grabbed = null;
                over = null;
              }}
              ondragover={(event) => {
                if (dragging === null) return;
                event.preventDefault();
                over = entry.id;
              }}
              ondrop={() => drop(entry)}
            >
              <td class="grip-col">
                {#if movable(entry)}
                  <span
                    class="grip"
                    title="Drag to reorder"
                    role="presentation"
                    onpointerdown={() => (grabbed = entry.id)}
                    onpointerup={() => (grabbed = null)}
                    onpointercancel={() => (grabbed = null)}
                  >
                    <GripVertical size={13} />
                  </span>
                {/if}
              </td>
              <td class="link">
                {#if entry.model}
                  {#if entry.model.imported}
                    <a
                      class="model"
                      href={`/models/${entry.model.hash}`}
                      onclick={(event) => goModel(event, entry.model!.hash)}
                      >{entry.model.name ?? entry.model.hash.slice(0, 10)}</a
                    >
                  {:else}
                    <span
                      class="model"
                      title="Fetched; the app imports it on its next rescan"
                      >{entry.model.name ?? entry.model.hash.slice(0, 10)}
                      <span class="dim waiting">· waiting for import</span></span
                    >
                  {/if}
                {/if}
                <a
                  class="url mono"
                  class:sub={entry.model !== null}
                  href={entry.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  title={entry.url}>{shortUrl(entry.url)}</a
                >
              </td>
              <td class="status-cell">
                <span
                  class="badge status"
                  class:running={entry.status === "running"}
                  class:error={statusOf(entry).tone === "error"}
                  class:ok={entry.status === "succeeded"}
                  title={statusOf(entry).title}
                >
                  {statusOf(entry).label}
                </span>
                {#if entry.status === "running" && run}
                  <span class="mono progress">{progressOf(run)}</span>
                {/if}
              </td>
              <td class="num mono dim">
                {entry.status === "pending" ? "" : elapsed(entry)}
              </td>
              <td
                class="mono dim last"
                title={run ? absoluteTime(Date.parse(run.started_at)) : ""}
              >
                {run ? relativeTime(Date.parse(run.started_at)) : "never"}
              </td>
              <td class="actions-col">
                <div class="actions">
                  {#if entry.runs > 0}
                    <button
                      class="icon"
                      class:on={open === entry.id}
                      title="Logs"
                      aria-label="Logs"
                      onclick={() => void toggleLogs(entry)}
                    >
                      <ScrollText size={13} />
                      <span class="mono small">{entry.runs}</span>
                    </button>
                  {/if}
                  {#if entry.status === "failed" || entry.status === "interrupted" || entry.status === "skipped" || entry.status === "succeeded"}
                    <button
                      class="icon"
                      title="Retry: run it again on the next pass"
                      aria-label="Retry"
                      onclick={() => void act(() => api.retryDownload(entry.id))}
                    >
                      <RotateCcw size={13} />
                    </button>
                  {/if}
                  {#if movable(entry)}
                    <button
                      class="icon"
                      title="Move to top"
                      aria-label="Move to top"
                      onclick={() =>
                        void act(() => api.moveDownload(entry.id, { top: true }))}
                    >
                      <ArrowUpToLine size={13} />
                    </button>
                    <button
                      class="icon"
                      title="Remove, with its history"
                      aria-label="Remove"
                      onclick={() => void act(() => api.removeDownload(entry.id))}
                    >
                      <X size={13} />
                    </button>
                  {/if}
                </div>
              </td>
            </tr>
            {#if open === entry.id}
              <tr class="log-row">
                <td></td>
                <td colspan="5">
                  <div class="runs">
                    {#each runs as r, i (r.id)}
                      <button
                        class="run-tab"
                        class:active={runId === r.id}
                        onclick={() => void showRun(r.id)}
                      >
                        <span class="mono">#{runs.length - i}</span>
                        <span class="dim">{relativeTime(Date.parse(r.started_at))}</span>
                        <span class="dim"
                          >· {r.status === "running" && entry.status === "interrupted"
                            ? "interrupted"
                            : r.status}</span
                        >
                      </button>
                    {/each}
                  </div>
                  {#if runId}
                    {@const shown = runs.find((r) => r.id === runId)}
                    {#if shown}
                      <p class="command mono dim">ran on {shown.host} · pid {shown.pid}</p>
                    {/if}
                    <pre class="log mono">{log || "(nothing logged yet)"}</pre>
                  {/if}
                </td>
              </tr>
            {/if}
          {/each}
        </tbody>
      </table>
    {/if}
  </div>

  <footer class="composer">
    <textarea
      class="mono"
      rows="3"
      placeholder="Paste links, one a line — Civitai, the archive, Hugging Face, Tensor.Art"
      bind:value={text}
      aria-label="Links to queue"
    ></textarea>
    <div class="row buttons">
      {#if report}
        <div class="report" class:error={report.tone === "error"} role="status">
          {#each report.lines as line, i (i)}<div class="mono">{line}</div>{/each}
        </div>
      {/if}
      <span class="spacer"></span>
      <button
        disabled={lineCount === 0 || adding}
        title="Put these first: they run before everything already queued"
        onclick={() => void add("top")}
      >
        <ArrowUpToLine size={13} /> Add to top
      </button>
      <button
        class="primary"
        disabled={lineCount === 0 || adding}
        title="Queue these after everything already queued"
        onclick={() => void add("bottom")}
      >
        Add to bottom{#if lineCount > 1}&nbsp;({lineCount}){/if}
      </button>
    </div>
  </footer>
</section>

<style>
  .downloads {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-height: 0;
    padding: 10px 12px 0;
    gap: 8px;
  }

  header {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  h1 {
    font-size: 15px;
    font-weight: 500;
    margin: 0;
  }

  .counts {
    font-size: 11px;
  }

  .fail {
    color: var(--error);
  }

  .toggle {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    cursor: pointer;
  }

  .toggle input {
    width: auto;
    accent-color: var(--accent);
  }

  .table {
    flex: 1;
    min-height: 0;
    background: var(--app);
    border-radius: var(--radius-card);
  }

  .empty {
    font-size: 12px;
    margin: 0;
  }

  .empty strong {
    color: var(--text-2);
    font-weight: 500;
  }

  .intro p {
    margin: 0 0 8px;
  }

  .intro code {
    display: inline-block;
    margin: 4px 0 12px;
    padding: 6px 10px;
    background: var(--raised);
    border-radius: var(--radius-input);
    color: var(--text-2);
    font-size: 12px;
  }

  table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
  }

  th {
    text-align: left;
    font-weight: 400;
    font-size: 11px;
    color: var(--text-4);
    padding: 8px 8px 6px;
    position: sticky;
    top: 0;
    background: var(--app);
    z-index: 1;
  }

  td {
    padding: 6px 8px;
    border-top: 1px solid var(--line);
    vertical-align: middle;
    font-size: 12px;
    overflow: hidden;
  }

  .num {
    text-align: right;
  }

  .status-col {
    width: 170px;
  }

  .status-cell {
    white-space: nowrap;
  }

  .last-col {
    width: 96px;
  }

  .num {
    width: 72px;
  }

  .last {
    white-space: nowrap;
  }

  .progress {
    margin-left: 6px;
    font-size: 11px;
    color: var(--text-2);
  }

  .waiting {
    font-size: 11px;
  }

  .grip-col {
    width: 26px;
    padding-right: 0;
  }

  .actions-col {
    width: 128px;
  }

  tr.dragging {
    opacity: 0.4;
  }

  tr.over td {
    box-shadow: inset 0 2px 0 var(--accent);
  }

  tr.open td {
    background: var(--panel);
  }

  .grip {
    display: inline-flex;
    color: var(--text-4);
    cursor: grab;
  }

  .grip:hover {
    color: var(--text-2);
  }

  .link {
    white-space: nowrap;
  }

  .link > * {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .model {
    color: var(--text);
  }

  a.model {
    color: var(--accent);
  }

  .url {
    color: var(--text-2);
    font-size: 11px;
  }

  .url.sub {
    color: var(--text-4);
    font-size: 10px;
  }

  .badge.ok {
    background: #172416;
    color: var(--ok);
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 2px;
  }

  button.icon {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 4px 6px;
    background: transparent;
    color: var(--text-3);
  }

  button.icon:hover {
    background: var(--control);
    color: var(--text);
  }

  button.icon.on {
    background: var(--control-selected);
    color: var(--text);
  }

  .small {
    font-size: 10px;
  }

  .log-row td {
    background: var(--panel);
    border-top: 0;
    padding-top: 0;
  }

  .runs {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-bottom: 6px;
  }

  .run-tab {
    font-size: 11px;
    padding: 2px 8px;
    display: inline-flex;
    gap: 5px;
    background: var(--raised);
  }

  .run-tab.active {
    background: var(--control-selected);
  }

  .command {
    font-size: 11px;
    margin: 0 0 4px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .log {
    margin: 0 0 8px;
    padding: 8px 10px;
    background: var(--canvas);
    border-radius: var(--radius-input);
    font-size: 11px;
    line-height: 1.5;
    color: var(--text-2);
    max-height: 280px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-all;
  }

  .composer {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-bottom: 8px;
  }

  textarea {
    resize: vertical;
    min-height: 56px;
    font-size: 12px;
  }

  .buttons {
    align-items: flex-start;
  }

  .buttons button {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    white-space: nowrap;
  }

  .primary {
    background: var(--accent);
    color: #08191d;
  }

  .primary:hover:not(:disabled) {
    background: var(--accent);
    filter: brightness(1.1);
  }

  .report {
    font-size: 11px;
    color: var(--ok);
    min-width: 0;
    overflow: hidden;
  }

  .report div {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .report.error {
    color: var(--text-3);
  }
</style>
