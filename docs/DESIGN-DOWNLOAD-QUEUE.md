# Design — the download queue: a page for `forge models` runs

**Status: decided and built.** Revises DESIGN-MODEL-IMPORT §3.2 (what a
second run does) and adds a folder beside the ones in its §5.1. The open
questions of the proposal were settled as §8 records; where this document and
the code disagree, the code was built from §8.

## The problem

Today a list of models is fetched like this:

```
cat queue.txt | while read url; do forge models --url "$url" --download-model --download-samples; done
```

That works, and it leaves three gaps:

1. It is hard to tell which downloads succeeded and which failed.
2. It is hard to tell *why* one failed. The reason went to a terminal that
   has since scrolled or closed. (`fetched/failure/<sha256>/error.txt` keeps
   some of it, but only for a lookup that got as far as a checksum.)
3. Editing the list means either deleting it, and losing track of what
   already worked, or appending to it, and doing the same work twice.

A fourth gap comes from the CLI itself. Without `--overwrite`, a checksum
anywhere in the import folder is skipped (§3.2). So a model fetched once
without samples is skipped by a later `--download-samples` run, and nothing
is downloaded. It should fetch the samples it is missing.

## 1. What this is

- **A page in ForgeUI, `/downloads`**, that keeps the list: add links, put
  them in order, and see each one's status, how long it took, why it failed,
  its logs, and a link to the model it fetched.
- **A queue mode for `forge models`**, `forge models --queue`, that works
  through the list from the top and records each run where the page can read
  it.
- **A change to what a second run does**: it fills in the parts that are
  missing, and `--overwrite=<part>` replaces the parts that are already there.

### 1.1 What it is not

**The app does not download anything.** The page edits the list and shows
what the CLI recorded. It has no start, stop or cancel button. "Never download
anything at runtime" (AGENTS.md) and "Civitai and Hugging Face are fetched by
`forge models`, never by the server" both still hold. The server reads and
writes files in the queue folder. It never makes a request to Civitai or
Hugging Face.

## 2. Storage

Three candidates: a table in `app.db`, a separate SQLite file, or a folder of
JSON files.

### 2.1 Recommendation: a folder of JSON files, in `import/queue/`

**`app.db` is ruled out.** `forge models` never opens `app.db`
(DESIGN-MODEL-IMPORT §3.1), and a test enforces it. A queue the CLI must
update cannot live there.

**A separate SQLite file works, but the problem it solves is small, and it
brings the problem you raised.** Two processes in one container can share a
WAL database safely. Two containers can share it safely only when they run on
the same kernel against a local disk. SQLite's locks, and the shared-memory
file WAL uses, are not reliable across machines or on network file systems
(NFS, SMB, some Docker Desktop volume drivers). A failure there does not
announce itself: two writers can each believe they hold the lock. The usual
workaround, rollback journal mode with retries on busy, gives up most of what
SQLite would have offered here.

**A folder of files avoids that, if every file has one writer.** The design
below gives each file exactly one owner: the page writes what you asked for,
and the CLI writes what happened. Only one step needs coordination, a worker
claiming an entry, and that is a single exclusive create
(`O_CREAT|O_EXCL`). Exclusive create is atomic on local disks and on NFSv3 and
later. Everything else is write to a temporary file, then rename into place,
the same pattern `fetched/.staging/` already uses.

It also fits the rest of the import pipeline:

- `import/` is already the folder the CLI and the app share. A setup that
  mounts it into a second container gets the queue with no extra step.
- It is readable and editable by hand. `grep -l '"failed"'
  import/queue/*/runs/*/run.json` lists failures. You have been managing a
  text file. This is still text files, with the bookkeeping done for you.
- The import folder's rule still holds: the folder is the history.

The cost is speed. To list the queue, the server reads one directory per
entry. At a few hundred entries that takes a few milliseconds. At tens of
thousands it would need an index, and the server can keep that index in
memory.

### 2.2 Layout

```
<appdata>/import/queue/
  <entry-id>/                        one link; id is a ULID
    entry.json                       written by the page (the server)
    claim                            exists while a worker runs this entry
    runs/
      <run-id>/                      one attempt; id is a ULID
        run.json                     written by the CLI
        log.txt                      written by the CLI, appended to as it goes
  .staging/                          temporary files before they are renamed into place
```

**`entry.json`**, owned by the page:

```json
{
  "format": 1,
  "url": "https://civitai.red/models/62437?modelVersionId=66991",
  "added_at": "2026-11-30T10:00:00Z",
  "order": "a0V",
  "requeued_at": null,
  "removed_at": null
}
```

- `order` is a fractional index, a string that sorts between its neighbours.
  Moving one entry rewrites only that entry's file: "move to top" takes a key
  before the current first entry, and a drag takes a key between the two
  entries it lands between. No renumbering, and no file holds the whole order
  for two writers to fight over.
- `requeued_at` is set by **Retry**. An entry is **pending** when it has no run
  that started after `max(added_at, requeued_at)`.
- `removed_at` marks a removal instead of deleting the directory, so a worker
  holding the claim does not find its folder gone. The server deletes removed
  entries that have no claim.

**`run.json`**, owned by the CLI:

```json
{
  "format": 1,
  "started_at": "2026-11-30T10:02:11Z",
  "updated_at": "2026-11-30T10:04:40Z",
  "finished_at": "2026-11-30T10:04:40Z",
  "status": "succeeded",
  "command": "forge models --url … --download-model --download-samples",
  "host": "gpu-box",
  "pid": 41237,
  "progress": { "stage": "weights", "done": 2132573152, "total": 4265146304 },
  "result": {
    "sha256": "6ce0161689b3…",
    "display_name": "SD 1.5 base",
    "fetched": ["metadata", "samples", "models"],
    "kept": [],
    "skipped": null
  },
  "failure": null,
  "reason": null
}
```

- `status` is one of `running`, `succeeded`, `skipped` (nothing was missing,
  §3), or `failed`.
- `failure` uses the kinds `error.txt` already uses (`not-found`,
  `rate-limited`, `needs-login`, `paid`, `server-error`, `unreachable`,
  `download-failed`, `error`). `reason` is the one-line message. The page
  shows both.
- `updated_at` is a heartbeat. The CLI rewrites it with `progress` at most
  every 2 s while it works. A `running` run whose heartbeat is older than 60 s
  is shown as **interrupted**: the worker died, or its container stopped.
  The next worker may take over its claim.
- `log.txt` holds everything that run would have printed. `runModels` already
  takes a `log` callback (`src/cli/models.ts`). In queue mode that callback
  writes each line to the terminal and to the file. The `civitai` subprocess,
  which inherits stdout today, is piped through the same callback.

**`claim`** holds `{ run, host, pid, at }`. A worker creates it with an
exclusive create before starting a run, and deletes it when the run ends. If
the create fails because the file exists, another worker has the entry and
this one moves on to the next pending entry. A claim whose run's heartbeat is
stale may be deleted and taken.

## 3. A second run fills in what is missing

*Revises DESIGN-MODEL-IMPORT §3.2.* A run asks for up to three **parts**:
`metadata` (always), `samples` (with `--download-samples`) and `models` (with
`--download-model`). For each part it asks for:

| The import folder already has it | `--overwrite` names the part | The run |
|---|---|---|
| no | — | fetches it |
| yes | no | keeps it |
| yes | yes | fetches it again and replaces it |

**If every part asked for is already present and none is named in
`--overwrite`, the run makes no request and exits 0**, reported as `skipped`
with the parts it found. Any part that is missing means the run does the
lookup and fetches only the missing parts. The parts it keeps are carried
over as `--overwrite` without that part does today: hard-linked from a waiting
batch, or left as the app has them.

"Present" for each part:

- **metadata**: a `model.json` for the checksum in `fetched/success/` or
  `imported/success/`.
- **models**: that record's `files` lists the weights, and the file exists:
  in the batch's `model/` folder, or under `<appdata>/models/<kind>/` once
  imported.
- **samples**: the record lists at least as many samples as the run asks for
  (`--download-samples 6`, or `import.samples` without a number). If it lists
  fewer, the lookup runs. If the source has no more samples than are already
  recorded, nothing is downloaded and the part counts as present. So "already
  has the number of samples it expects" costs no request when the count is
  met, and one lookup when it is short.

The part words are those `--overwrite` already takes: `metadata`, `samples`,
`models`. `model` is accepted as a synonym for `models`. The place words
(`fetched`, `imported`) keep their meaning.

**Recorded failures.** A checksum in `fetched/failure/` used to be skipped
like anything else. Now nothing is present for a failure, so it is tried
again — every kind except `not-found`, which stays skipped until
`--overwrite` (decided, §8). A batch the app refused (`imported/failure/`)
also stays skipped until `--overwrite`: fetching the same batch again would
be refused the same way.

**The record ingest keeps** (`imported/success/<sha256>/model.json`) is what
the count of samples is read from, so a later batch that brought only the
missing samples must not wipe the earlier ones from it. Ingest merges: the
new batch, plus the samples (by source URL) and files the earlier record
listed and the new one does not.

**One limit.** The CLI cannot open `app.db`, so it counts the samples recorded
in the import folder, not the ones the app currently has. A sample deleted in
the app still counts as present. That is the right answer for a deliberate
deletion, but `--overwrite=samples` is then the only way to get it back.

## 4. `forge models --queue`

```
forge models --queue --download-model --download-samples
forge models --queue --download-model --download-samples --watch
```

- Takes the first pending entry in `order`, claims it, and runs it exactly as
  `forge models --url <entry.url> <the same flags>` would. Then it takes the
  next one. **The flags come from the command line**, as they do in your loop
  today, and each run records its command. Entries carry no flags of their
  own (decided, §8).
- Without `--watch` it exits when nothing is pending. With `--watch` it waits
  and polls the folder every few seconds for new entries.
- Exit status is 0 when every run succeeded or was skipped, and 1 when any
  run failed. A failed run does not stop the queue.
- Several workers, in one container or in several, may run at once. The
  claim keeps them off each other's entries.
- `--url`, `--filename` and the rest still work alone, unchanged. A run that
  is not from the queue writes nothing in `queue/`.
- Ctrl+C records the run in flight as failed with the kind `interrupted`
  and exits 130, rather than leaving the page to notice the heartbeat stop.

**Which entries** (added after the proposal):

| Flag | Takes |
|---|---|
| *(none)* | `pending` and `interrupted` entries |
| `--queue-filter-status <words>` | entries in these states — `pending`, `interrupted`, `failed`, `skipped`, `succeeded` — or failed with these kinds — `rate-limited`, `needs-login`, `paid`, `server-error`, `unreachable`, `download-failed`, `not-found`, `refused`, `interrupted`, `error`. Comma-separated or repeated; any case, `_` for `-`, so `--queue-filter-status=RATE_LIMITED` works |
| `--queue-filter-url <regex>` | entries whose link matches, case-insensitively |
| `--queue-limit <n>` | at most `n` runs, then exit |

Filters combine: `--queue-filter-status=rate-limited --queue-limit=5` retries
five rate-limited entries. A worker takes an entry at most once per attempt,
so a filter that names failed entries does not retry one for ever; **Retry**
on the page bumps the attempt, and a `--watch` worker picks it up.

A run made for a retried entry, or one a filter picked because it failed,
asks again even where the import folder records a `not-found` or a refused
batch (`retryFailed` in `runModels`): pressing Retry is the page's way of
saying `--overwrite` for that failure, and without it Retry would only skip
again.

## 5. The page

`/downloads`, in the rail after Models.

```
┌ Downloads ─────────────────────────────────────────────────────────────────┐
│ 3 pending · 1 running · 41 done · 2 failed                  [ ] show done   │
├──┬───────────────────────────────┬─────────────────┬──────────┬──────────┬──┤
│  │ Link                          │ Status          │ Duration │ Last ran │  │
│⠿ │ civitai.red/models/62437?…    │ RUNNING  wts 50%│     1:12 │ 1m ago   │▤ │
│⠿ │ huggingface.co/…/flux1-dev…   │ PENDING         │          │ never    │⤒✕│
│⠿ │ civitai.red/models/1102?…     │ NEEDS-LOGIN     │     0:04 │ 2h ago   │▤↻⤒✕│
│⠿ │ SD 1.5 base                   │ DONE            │     2:30 │ 1d ago   │▤↻⤒✕│
│  │ civitai.red/models/15003?…    │                 │          │          │  │
├──┴───────────────────────────────┴─────────────────┴──────────┴──────────┴──┤
│ ┌───────────────────────────────────────────────────────────────────────┐  │
│ │ paste links, one per line                                             │  │
│ └───────────────────────────────────────────────────────────────────────┘  │
│                                             [⤒ Add to top] [Add to bottom] │
└────────────────────────────────────────────────────────────────────────────┘
```

**The table**, one row per entry, sorted by `order`:

- **Link**: the link, and above it the model's display name once a run knew
  it. The name links to `/models/<sha256>` (§8.1) once the app has ingested
  it, and says "waiting for import" before that.
- **Status**: `pending`, `running` (with `progress` beside it), `done`,
  `skipped`, `interrupted`, or — for a failed run — **the failure's kind
  itself**: `rate-limited`, `needs-login`, `not-found`, `paid`,
  `server-error`, `unreachable`, `download-failed`, `refused`, `error`.
  *Amended:* there is no separate reason column. What exactly happened is in
  the run's log; the badge's hover gives the one-line reason.
- **Duration**: `finished_at − started_at` of the latest run, ticking while it
  runs; an interrupted run's stops at its last heartbeat.
- **Last ran**: when the latest run started, relative, with the exact time on
  hover; "never" for an entry not yet run.
- **Logs**: expands under the row, one tab per run, newest first. A running
  run's log follows as it grows.
- **Order**: a grip to drag (the same grip-arms-the-drag pattern as the LoRA
  rows in `LoraListParam.svelte`) and a **move to top** button, on every row
  that is not running.
- **Retry** on finished, failed and interrupted rows: the entry is pending
  again, and the next worker pass runs it with that worker's flags. Because a
  second run fetches only what is missing (§3), retrying a done row costs
  nothing unless something is missing; retrying a `not-found` asks the
  sources again rather than skipping it (§4). **Remove** on any row that is
  not running.
- Finished rows are collapsed behind "show done" by default, so the list
  shows what is left to do. A finished row stays in the folder as history
  until you remove it.

**The logs.** A queued run's log is what that run said and nothing a
terminal would add: the command, what the lookup found, each part as it is
fetched (samples, then weights, each with its result), and a last line saying
how it ended — `— succeeded after 2m 34s`, `— failed (rate-limited) after
4.0s`. A failure is said once, as the source said it. A skip says what was
already there, or which earlier result stood in the way and that Retry asks
again — never "pass `--overwrite`" or "delete this folder", which are a
terminal's remedies (`queued` in `runModels`).

**The input** sits at the bottom of the page: a textarea that takes links,
one a line, and **two buttons**, **Add to bottom** (the primary one) and
**Add to top**. No keyboard binding: adding is not frequent enough to need
one, and the two bindings `config.yaml` names stay the only ones (decided,
§8). A line starting with `#` is ignored, so a pasted `queue.txt` with
comments goes in as it is.

- **Duplicates** are caught here, which closes gap 3. A link already in the
  queue (compared after normalising: same Civitai version, Hugging Face file
  or archive hash — the rule `wantedFromUrl` uses) is not added twice. The
  page says "already queued: <link> (done 3d ago)", and Retry or Move to top
  on that row does the rest. Lines that are not links are turned away one by
  one and stay in the box; the rest are added.

### 5.1 API (DESIGN §12 additions)

| Route | Does |
|---|---|
| `GET /api/downloads` | every entry with its latest run, in order |
| `POST /api/downloads` | `{ urls: string[], at: "top" \| "bottom" }` returns `{ added, duplicates, invalid }` |
| `PATCH /api/downloads/:id` | `{ before?: id, after?: id }` to move, `{ requeue: true }` to retry |
| `DELETE /api/downloads/:id` | sets `removed_at`; refused while claimed |
| `GET /api/downloads/:id/runs` | the entry's runs, newest first |
| `GET /api/downloads/:id/runs/:run/log?from=<byte>` | the log, from a byte offset so a client can follow it |

**Live updates.** The server polls `import/queue/` every 2 s while a page is
connected — file watching does not see writes made from another machine on a
network mount, and the folder is small — and after each change it makes. It
broadcasts `downloads` on `/ws` with the same shape `GET` returns, per the
websocket rule, only when that shape has changed.

When a run succeeds, the batch it wrote is ingested on the next rescan, as
today. Nothing about ingest changes.

## 6. Testing

- **CLI**: `--queue` against a temporary data directory with fixture entries:
  order, claim contention between two workers in one process, a stale claim
  taken over, logs captured, the exit status, and that no `app.db` is created
  (the existing invariant test, extended to `--queue`).
- **Fill what is missing**: a model with metadata only, then
  `--download-samples`, fetches samples and nothing else. With the count met,
  it makes no request. `--overwrite=samples` fetches them again.
- **Server**: every route through HTTP (AGENTS.md), duplicate detection, and a
  `downloads` broadcast when a fixture worker writes a `run.json`.
- **UI**: shots in `tests/e2e/qa.spec.ts` (seeded by
  `tests/e2e/seed-downloads.ts`) for empty, every state at once, done rows,
  an expanded log, and the report after Add to top with a duplicate and a
  line that is not a link; and the page at half a screen.

## 7. What lands, in what order

1. **Fill what is missing** (§3). It stands alone and fixes the samples case
   in your current loop with no other change.
2. **The queue folder and `forge models --queue`** (§2, §4).
3. **The routes and the page** (§5).

## 8. Decisions

The proposal's open questions, as settled:

1. **Recorded failures** are retried by default, except `not-found`.
2. **Per-entry flags**: none. The worker's flags apply to every entry.
3. **Keyboard bindings**: none. Two buttons instead.
4. **Importing `queue.txt`**: no command. Paste it into the box.
5. *Added:* **`--queue-filter-status`, `--queue-filter-url` and
   `--queue-limit`** narrow what a worker runs (§4).

## 9. Where it lives

| Piece | File |
|---|---|
| What a run still has to fetch | `src/cli/needs.ts` |
| The queue folder, both sides | `src/downloads/queue.ts`, `src/downloads/order.ts` |
| `forge models --queue` | `src/cli/queue.ts`, `src/cli.ts` |
| The app's side and the routes | `src/downloads/service.ts`, `src/http/routes/downloads.ts` |
| The page | `src/frontend/src/screens/Downloads.svelte` |
| Tests | `tests/integration/download_queue_test.ts`, `downloads_test.ts`, `forge_models_test.ts`; `tests/unit/download_order_test.ts` |
