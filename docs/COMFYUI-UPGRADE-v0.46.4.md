# Upgrading ComfyUI: v0.34.0 → v0.46.4

What ForgeUI has to change to run on the latest ComfyUI, and how each point was
checked. The range is 50 releases (2026-08-25 → 2026-11-28, 574 commits,
748 files changed). The bundled frontend package goes from 1.49.6 to 1.59.6.

v0.46.4 was tagged on 2026-11-28, the day this was written. If you would rather
wait for it to settle, v0.46.3 differs from it only in partner (paid API) nodes.

## Required changes

These break something if they are left out.

| # | Change | Where | Why |
| - | ------ | ----- | --- |
| 1 | `COMFY_VERSION` `v0.34.0` → `v0.46.4` | `Containerfile` | The upgrade itself. |
| 2 | `BREEZE_NODES_COMMIT` `3461ca6…` (v1.4.6) → `0a7f8db…` (v1.4.8) | `Containerfile` | From v0.45.0 (#17361, "Combine Parallel Linear Weights"), ComfyUI's dynamic-VRAM cast path reads `s._combined_linear` with no fallback (`comfy/ops.py:186`, `comfy/model_prefetch.py:141`). Breeze v1.4.6's own cast shims (`_ComfyLinear`, `_ComfyEmbedding`, the patched RMSNorms) do not have that attribute, so every speech generation on a GPU would fail with `AttributeError`. v1.4.8 adds `_combined_linear = None` to each shim ("Fix ComfyUI and codec compatibility"). Its requirements and node inputs are the same as v1.4.6's. |
| 3 | `await editor.loadGraphData(...)` before marking the editor ready | `src/frontend/src/screens/Comfy.svelte` | `app.loadGraphData()` is async. It clears the canvas after its first `await` and only builds the new graph several awaits later (`validateWorkflow`, `nodeReplacementStore.load()`, …). ForgeUI called it without awaiting and turned on **Save & return** right away. With frontend ≤ 1.58 the gap was too short to notice. With 1.59 it lasts about 200 ms: the canvas sits empty, and a save in that window would capture an empty graph. `test:e2e:comfy` "the embedded editor loads and Save & return captures the graph" fails every time without this fix. Bisecting the frontend package on ComfyUI v0.46.4 showed 1.58.7 passing and 1.59.1 failing. |

## Recommended changes (also made)

| # | Change | Where | Why |
| - | ------ | ----- | --- |
| 4 | Also wait for `app.extensionManager.workflow.tabsRestored` before loading the graph | `Comfy.svelte` | The frontend puts `app` on the window *before* it restores tabs (`GraphCanvas.vue`: `window.app = comfyApp`, then `initializeWorkflow()`). With no tabs to restore, which `forgetOpenTabs` makes sure of, that restore opens a blank workflow. If ForgeUI's graph loads first, the blank workflow replaces it. 1.59 added two more awaits to the restore, so the window is getting wider. `tabsRestored` is part of the public `WorkflowStore` type from 1.58 on. When the field is missing (older frontends), the editor is treated as ready, which is what it always did. I did not reproduce this race in a run; the fix rests on reading the source. It is cheap insurance. |
| 5 | `setup-comfy.sh` default `v0.34.0` → `v0.46.4` | `scripts/setup-comfy.sh` | Keeps `test:comfy` / `test:e2e:comfy` on the same version as the image. |
| 6 | Version references | `README.md`, `docs/HARDWARE-CHECKLIST.md` | "Verified against" now names v0.46.4 (frontend 1.59.6, python 3.13, torch 2.15 CPU). |
| 7 | Comment updates | `src/models/probe.ts`, `Containerfile` | `probe.ts` claimed to mirror "the version setup-comfy.sh pins". It now says it was rechecked at v0.46.4 and explains the MiniMax H3 image case (below). The Containerfile now says why `torchaudio` is still installed: ComfyUI dropped it in v0.38.0 (#16457), but the Breeze pack still imports it. |
| 8 | Stale selector in `comfy.spec.ts` | `tests/e2e/comfy.spec.ts` | **Not caused by the upgrade.** `/^Stable Diffusion 1\.5/` also matches the img2img and inpaint workflows added in #84, so this test failed on a strict-mode violation before any ComfyUI code ran. It is fixed so the browser suite can actually check the upgrade. |

### Found after the upgrade

| # | Change | Where | Why |
| - | ------ | ----- | --- |
| 9 | Keep only `type: "output"` files as a job's outputs, and name the missing source when a cross-device copy fails | `src/jobs/completion.ts`, `tests/fake-comfy/server.ts` | From v0.46, `LoadVideo` reports the video it read as a `type: "input"` preview (`preview_input_video`, `comfy_extras/nodes_video.py`); in v0.34 it reported nothing. ForgeUI took every reported file as an output and looked for the source video in staging, so every `frame-interpolate` job failed. With `outputs.dir` on another filesystem, Linux refuses the rename with EXDEV before it looks the source up, so the error was a bare `No such file or directory: copy staging/… -> outputs/…`. No other bundled workflow's nodes report an input or temp file (checked against v0.46.4 and Breeze v1.4.8). The fake now reports `LoadVideo` the same way. |

## Checked and unchanged (no code change needed)

- **HTTP routes ForgeUI calls:** `/prompt` (incl. a client-supplied
  `prompt_id`), `/queue` (list, `delete`, `clear`), `/interrupt` with
  `prompt_id`, `/free`, `/history/{id}`, `/system_stats`, `/upload/image`
  (`overwrite`), `/object_info`. Their handlers are untouched in `server.py`'s
  diff.
- **Websocket events:** `execution_start`, `execution_cached`, `executing`,
  `progress`, `executed`, `execution_success`, `execution_error`,
  `execution_interrupted`, `status`. The new `workflow_metadata` merge only
  happens when a prompt carries `workflow_metadata` or
  `extra_pnginfo.workflow.id`, and ForgeUI sends neither. Even then it only adds
  keys.
- **`executed.output`** now goes through `register_executed_outputs`. While
  the assets system is off, that is just a deep copy, and assets are off unless
  `--enable-assets` is passed (v0.40.0, #16929). When on, it only adds `id` /
  `preview_id` to each file entry.
- **Binary preview frames:** type `1` (JPEG/PNG) is still what a client gets
  unless it declares `supports_preview_metadata`. ForgeUI does not declare it,
  so `decodePreviewFrame` is unaffected.
- **Launch flags ForgeUI passes:** `--port --listen --output-directory
  --input-directory --extra-model-paths-config --preview-method auto` are all
  unchanged. Removed or deprecated flags (`--directml`, `--disable-api-nodes`
  → `--offline`) are not used anywhere in the repo.
- **Node types:** every `class_type` in `workflows/bundled/*` and
  `templates/bundled/*` still exists. The only node ids removed in the range
  are retired partner nodes (Luma, Sora, Veo, DALL·E, …).
- **Node inputs:** all 26 bundled workflows were run through ForgeUI's own
  `checkGraphAgainstNodes` against a live `/object_info` from v0.34.0 and from
  v0.46.4. The results are identical: no structural errors either way, just
  model files not present locally and the Breeze custom nodes, which are not
  installed in the CPU test setup.
- **`ComfySwitchNode`** (12 workflows): v0.35.0 "Allow disconnected Switch
  inputs" (#16083) only relaxes validation.
- **Model detection** (`src/models/probe.ts`): every discriminator ForgeUI
  copies is unchanged except MiniMax H3. Upstream now keys H3 on
  `video_patch_proj` + `condition_proj` and calls a checkpoint without the
  audio stream `minimax_h3_image`. ForgeUI still requires `audio_patch_proj`,
  so it files the H3 video checkpoints correctly and gives the new image
  checkpoints `null`. A missing family beats a wrong one, as the probe's own
  rule says.
- **`torchaudio`** stays in the Containerfile's torch install. See #7.

## Optional follow-ups (not done)

- **New families for `probe.ts`.** v0.35–v0.46 added detection for
  `minimax_h3_image`, `flux3`, `qwen_image21`, `moss_image`, `fibo2`, `pan2`,
  `ming_image` and others. Only worth adding if ForgeUI ships workflows for
  them.
- **Native "Breeze" partner nodes.** v0.45.0 added *paid cloud* nodes named
  `BreezeVoiceClone`, `BreezeVoiceDesign`, `BreezeTextToSpeech` and others
  (`comfy_api_nodes/nodes_breezeblue.py`). They do not collide with the local
  pack's `BreezeTTS2*` ids. But `forge mcp`'s node catalog and the editor's
  node search will now list both, and an agent could pick the paid one.
  Passing `--disable-partner-nodes` (new in v0.39.0) through
  `comfy.extra_args` or the Containerfile would hide every partner node.
- **`--force-output-rerun`** (v0.46.0) re-runs output nodes on a cache hit.
  ForgeUI does not need it: the job id in `filename_prefix` means a SaveImage
  is never a cache hit, and the contract run's second, cached generation still
  produced its output.

## Verification

Run in this session against a real CPU ComfyUI v0.46.4 provisioned by
`FORGEUI_COMFY_VERSION=v0.46.4 scripts/setup-comfy.sh`:

| Check | Result |
| ----- | ------ |
| `deno task test:comfy` (§14.1 contract + real SD 1.5 generation + inpaint) | 15 passed |
| `deno task test:e2e:comfy` (browser: generate, embedded editor, model library) | 3 passed, twice. Before fix #3 the editor test failed every time. |
| `test:e2e:comfy` with frontend 1.49.6 swapped in (fix #3/#4 backward-compat) | 3 passed |
| `deno task test` | 737 passed, 15 ignored |
| `deno task test:ui` | 223 passed |
| `deno task check` / `lint`, `ui:check`, prettier | clean |
| Bundled workflows vs live `/object_info` (v0.34.0 and v0.46.4) | identical |

### Not verified here

- **The container build itself.** There is no podman and no CUDA base image in
  this environment. The Containerfile edit is just the two version args and a
  comment, and `tests/unit/container_test.ts` passes.
- **Anything GPU-only.** That includes the Breeze fix (#2), which is a CUDA
  dynamic-VRAM path, and real runs of the bundled workflows beyond the SD 1.5
  family (their weights are not in the CPU setup). On a GPU, run
  `breeze-tts-clone` and `breeze-tts-design` once and confirm no
  `_combined_linear` error.
