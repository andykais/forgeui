# AGENTS.md

ForgeUI — a workflow-first frontend for ComfyUI. Deno + SQLite + Svelte.

**This repository is under active development. Phase 1 is complete** (the core
generation loop: workflows, jobs, outputs, gallery, reindex, UI) and verified
against a real ComfyUI; Phase 2 is under way — M5 through M8 are done, so the
model library, samples and the node-timing ETA have a backend but no screen yet
(M9). The default suite still uses the in-process fake in `tests/fake-comfy/`
and needs nothing, but `deno task comfy:setup` provisions a real CPU-only
ComfyUI that `test:comfy` and `test:e2e:comfy` drive
(`docs/HARDWARE-CHECKLIST.md`).

## Read these first

| Document                         | Why                                                                                                                                                  |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/DESIGN.md`                 | **Authoritative.** Architecture, schema (§7), API (§12), UI (§11). If your change disagrees with it, stop and ask rather than deviating.             |
| `docs/PHASE-1-HANDOFF.md`        | What Phase 1 delivered and the decisions worth knowing.                                                                                              |
| `docs/PHASE-2-HANDOFF.md`        | What Phase 2 delivered, what it looks like, and where Phase 3 picks up.                                                                              |
| `docs/IMPLEMENT-PHASE-1.md`      | The Phase 1 work plan and its conventions.                                                                                                           |
| `docs/IMPLEMENT-PHASE-2.md`      | The Phase 2 work plan, M5–M9. All of it is done; Phase 3 has no plan document yet.                                                                   |
| `docs/HARDWARE-CHECKLIST.md`     | What running against a real ComfyUI proves, how to run it, and what it does not cover.                                                               |
| `docs/MOCK-REVISIONS.md`         | Decided changes to the mocks; overrides the frames in `docs/mocks/`.                                                                                 |
| `docs/DESIGN-MODEL-SELECTION.md` | **Proposal, not decided.** One model picker across `checkpoints`/`diffusion_models`/`unet`/`Stable-Diffusion`; revises §8.2.                         |
| `docs/DESIGN-AGENT-LOOP.md`      | An LLM drives ForgeUI through `forge mcp`, and they take turns with the GPU. The bridge is built; the batch API and job `origin` are not.            |
| `docs/MCP-BRIDGE.md`             | Runbook: wiring `forge mcp`, llama-swap or Strata, and a harness together.                                                                           |
| `docs/DESIGN-MODEL-IMPORT.md`    | `forge models`, the `import/` drop folder, and `source` provenance on imported media. The backend is built; the model page's panel is not.           |
| `docs/DESIGN-LLM-BACKENDS.md`    | `forge mcp` hands the GPU to llama-swap or Strata, chosen by a flag. Built, but for the optional load gate (§5).                                     |
| `docs/DESIGN-DOWNLOAD-QUEUE.md`  | The Downloads page orders links and shows each run; `forge models --queue` runs them. A second `forge models` run fetches only missing parts. Built. |

## Layout

```
src/cli.ts      `forge` — the Cliffy command: serve, reindex, models, mcp
src/cli/        `forge models`: the Civitai (+ archive, Tensor.Art) and Hugging Face clients, the batch writer (DESIGN-MODEL-IMPORT), `--queue` (DESIGN-DOWNLOAD-QUEUE)
src/downloads/  the download queue folder both sides share, and the app's view of it (DESIGN-DOWNLOAD-QUEUE)
src/main.ts     boot order, the App handle tests use
src/mcp/        `forge mcp`: the MCP bridge, a separate process (DESIGN-AGENT-LOOP)
src/config/     config.yaml layers, CLI overrides, extra_model_paths.yaml
src/db/         schema.sql (verbatim DESIGN §7), migrations, all SQL
src/comfy/      http client, ws client, child process, launch flags, proxy
src/workflows/  manifest validation, param coercion, graph rewrite, loader
src/templates/  saved ways to fill a workflow's panel: bundled + user, checked against the workflow (§4.8)
src/jobs/       submit/progress/completion pipeline, node timings, sidecar, png
src/outputs/    gallery queries, soft delete, reindex
src/models/     the folder scan, the background hasher, output_models backfill,
                the import folder and what Civitai's answers mean
src/samples/    per-model sample media: file drop, promote, thumbnails
src/telemetry/  the health log (§7.1): its own SQLite file, the five reports, the VRAM sampler
src/http/       router, routes/*, /ws hub, media, static
src/frontend/   the Svelte app — npm + Vite, the only non-Deno toolchain
tests/          unit/ integration/ golden/ fake-comfy/ fixtures/ e2e/
workflows/bundled/<id>/   the eight workflows of §4.6 (+ README)
templates/bundled/<id>.json   the bundled templates of §4.8 — the Upscale button's (+ README)
```

## Commands

```sh
deno task start --data-dir ./data   # serve the API and the built UI on one port
deno task mcp --http 127.0.0.1:7801      # the MCP bridge (docs/MCP-BRIDGE.md)
deno task compile                   # build the `forge` binary
deno task test                      # unit + golden + server integration (no GPU)
deno task check / lint / fmt         # Deno side only
deno task ui:install                 # once: npm install in src/frontend
deno task ui:build                   # build the SPA into src/frontend/dist
deno task ui:dev                     # Vite dev server, proxying /api /ws /comfy
deno task ui:check / ui:fmt          # svelte-check / prettier
deno task test:ui                    # param-panel component tests (vitest)
deno task test:e2e                   # Playwright smoke test against the built app
FORGEUI_E2E_BROWSER=/path/to/chromium deno task test:e2e   # …where there is no Chrome
UPDATE_GOLDEN=1 deno task test       # accept new golden files, never silently

deno task comfy:setup                # once: a pinned ComfyUI, CPU torch, SD 1.5
deno task comfy:serve                # run that ComfyUI in the foreground
deno task test:comfy                 # §14.1 contract check + the app-level run
deno task test:comfy:graphs          # every bundled workflow validated by real ComfyUI, and broken
                                     #   fixtures it must refuse (no weights;
                                     #   FORGEUI_COMFY_CHECKPOINT=0 deno task comfy:setup skips SD 1.5)
deno task test:e2e:comfy             # the browser half, including the editor

deno task qa                         # every screen and state as one HTML contact sheet
```

`deno check`/`lint`/`fmt` exclude `src/frontend/` and the Playwright specs —
those use the npm toolchain. Run both sides before you call something green.

## Conventions

- TypeScript strict, Deno std + `node:sqlite`, no ORM. The exceptions are
  `forge`'s own dependencies — Cliffy for the command line, the MCP server
  package for `forge mcp`, which speaks a protocol that is not worth
  hand-rolling, and `@huggingface/hub` for `forge models`' Hugging Face lookups.
  **`deno task test` must never need llama-swap or Strata**: the bridge's
  arbitration goes behind an interface (`LlmHost`, `src/mcp/llm.ts`) with a
  fake, as `tests/fake-comfy/` stands in for ComfyUI. Every SQL statement lives
  in `src/db/queries.ts`, one function per query — with the same rule inside
  `src/telemetry/queries.ts` for the telemetry database, which is its own file
  and its own migration chain (§7.1).
- **Open SQLite only through `openDatabase()`** (`src/db/db.ts`), and reach the
  driver only through `src/db/sqlite.ts` — the small wrapper over Deno's
  built-in `node:sqlite` that gives back the positional rows the queries are
  written against. Nothing else imports `node:sqlite`.
- The sidecar is the source of truth; the database is a derived index that
  `deno task reindex` can rebuild. Anything you would store only in the DB about
  an output must also go in the sidecar — and in DESIGN.md first.
- No foreign keys point at workflows. Outputs must stay usable after a workflow
  is deleted; there is a test for it.
- Copy the exact JSON shapes from DESIGN.md (`progress_json`, sidecar,
  manifest). Add fields only by editing DESIGN.md first.
- Never write inside model folders. Never download anything at runtime.
- Every route in §12 that Phase 1 implements has an integration test that goes
  through the route, not the query.
- Websocket payloads share the API's shapes — broadcast what `GET` returns.
- UI: only the keyboard bindings in `config.yaml` `keys` (§11.4); no favorites,
  no batch count, no light theme.
- A model is named by its display name everywhere it appears, and is a link to
  its page wherever it has a hash (§8.1).
- **Civitai and Hugging Face are fetched by `forge models`, never by the
  server.** The CLI writes a batch into `<appdata>/import/fetched/success/`; the
  app ingests it around the model rescan and keeps its `model.json` in
  `import/imported/success/` (DESIGN-MODEL-IMPORT §5.1, §7). Nothing in
  `src/cli/models.ts` or what it imports may open `app.db` — there is a test for
  it. A downloaded model is filed under `<appdata>/models/<kind>/`, which is
  app-owned storage scanned like any other model folder; the folders
  `config.yaml` names stay read-only.

## Testing

No GPU, no models, no real ComfyUI. `tests/fake-comfy/` is an HTTP + WebSocket
stand-in whose per-prompt behaviour is data in `scenarios.ts` (success,
multi-output, error mid-graph, cancel queued, cancel running, disconnect and
reconnect, death before `executed`). `tests/e2e/serve.ts` runs it as a managed
child process behind a stub interpreter, so the whole spawn path is exercised.

`tests/contract/` is the exception: it talks to a real ComfyUI and every test is
ignored unless `FORGEUI_COMFY_URL` is set, so `deno task test` still needs
nothing. `scripts/with_comfy.ts` sets that (and the rest of
`tests/contract/env.ts`) by starting the ComfyUI `scripts/setup-comfy.sh`
provisioned. When the contract check disagrees with the fake, the fake is what
changes. CI runs them in a `comfy` job of their own, in parallel with `test`:
`test:comfy:graphs` without weights on every pull request, and the whole of
`test:comfy` (which includes it) with SD 1.5 on main.

`sd15` is the one bundled workflow that can actually run: its weights are a
download rather than a choice, so it is what the contract check generates with.
Keep it working.

Model hashing never blocks anything: pickers, generation and the gallery all
work with zero hashed models, and anything needing a hash degrades to a `path`
identity or a disabled control (§8.1). Tests drive the library with
`app.models.rescan()`; `startTestApp` leaves the boot pass off so fixtures
cannot race it.

**Every pull request ends with a visual QA pass**: run the `visual-qa` skill
(`.claude/skills/visual-qa/SKILL.md`) after the last code push, look at what it
flags, and link the contact sheet in the PR description. A PR that adds a screen
or a state adds a shot for it to `tests/e2e/qa.spec.ts`.

Prefer a test that goes through the HTTP or WebSocket interface over one that
pokes the database. When a browser-visible change is involved, look at it:
`tests/e2e/shots.spec.ts` and `video.spec.ts` exist for that, and several real
bugs in Phase 1 were only found that way.
