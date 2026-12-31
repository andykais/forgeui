# ForgeUI — Design Document

Project name: **ForgeUI** (referred to as "the app" below).

## 1. Purpose

A SwarmUI alternative built on the ComfyUI ecosystem. The app never invents
its own generation pipeline: **every generation runs a ComfyUI workflow**, and
the UI is nothing more than the small set of inputs that a workflow chooses to
expose. Complexity is controlled by limiting what each workflow surfaces, not
by building a universal parameter panel.

### Goals (things to keep from SwarmUI)
- Runs on ComfyUI; use its models, custom nodes, and embedded editor.
- Every output is fully reproducible via **Reuse Parameters**.
- Progress indicators show how far a generation has left.
- "Just works" for common image models via bundled workflows.

### Goals (pain points to fix)
- Video is first-class: a video workflow is exactly like an image workflow.
- No cap on gallery history; no separate "recent" vs "history" views.
- Per-workflow parameter panels, with rarely-touched params collapsed.
- Images and videos both get a sidecar with full reproduction data.
- No model downloading, ever. Model folders are **read-only** to the app.
- Model metadata lives inside the app's data dir, never beside safetensors.
- SQLite for all state so it can be inspected with standard tools.
- Browser refresh loses nothing; in-flight jobs reappear where they were.
- Switching models never requires re-tuning VAE/steps/CFG/LoRAs by hand.
- Models and LoRAs are discoverable: click one, see what it produced.

### Non-goals
- Replacing the ComfyUI node editor. Workflow editing happens in the embedded
  ComfyUI UI, as SwarmUI already allows.
- Model management/downloads. The user curates model folders themselves.
- Multi-user / auth (single local user; may revisit).

---

## 2. Tech stack

| Layer | Choice | Notes |
|---|---|---|
| Runtime | Deno (TypeScript) | Single binary via `deno compile`, embeds the frontend. |
| DB | SQLite (WAL mode) | One file under `<appdata>/app.db`. |
| Frontend | Svelte (SPA) | Served by the Deno process. |
| Backend ↔ ComfyUI | HTTP + WebSocket client | `/prompt`, `/history`, `/view`, `/upload/image`, `/ws`. |
| Embedded editor | ComfyUI's own frontend in an iframe | Used to author workflows. |

C# / Python were considered and rejected: nothing from SwarmUI is being
ported, and running inside ComfyUI's process (Python custom node) couples the
app to ComfyUI's lifecycle for no benefit.

### Process model
- The app is a separate process from ComfyUI and always runs on the same
  machine. It launches ComfyUI as a managed child process (default) or
  connects to a local instance the user started themselves; both share the
  same filesystem, which §6.3 and §9 rely on.
- ComfyUI is started with:
  - `--output-directory <appdata>/staging` (see §6.3)
  - `--input-directory <appdata>/comfy-input` (a cache, see §9)
  - `--extra-model-paths-config <appdata>/extra_model_paths.yaml` generated from
    the app's configured (read-only) model folders.

---

## 3. Directory layout

```
<appdata>/
  app.db                    SQLite (derived index; rebuildable — see §7)
  telemetry.db              SQLite (the health log; not an index, see §7.1)
  config.yaml
  extra_model_paths.yaml    generated
  workflows/
    bundled/<id>/           shipped with the app, overwritten on upgrade
    user/<id>/              user-created or user-overridden; never touched by upgrades
      workflow.ui.json      LiteGraph format (for the embedded editor)
      workflow.api.json     prompt format (what gets queued)
      manifest.json         exposed params (§4)
  templates/
    bundled/<id>.json       shipped with the app, overwritten on upgrade (§4.8)
    user/<id>.json          user-created or user-overridden templates
  outputs/YYYY/MM/DD/
    <jobid>-<n>.png|mp4|…   generated media
    <jobid>.json            sidecar: full reproduction record (§6.2)
  inputs/<sha256[0:2]>/<sha256>.<ext>   content-addressed input images/masks (§9)
  samples/<model_hash>/     sample media per model/LoRA (§8.3)
    <file>.<ext>
    <file>.json             sidecar, same schema as outputs
  models-meta/<model_hash>/ thumbnails, civitai json, notes (§8.1)
  thumbnails/               WebP of every image and video, a folder per size; a cache (§3.2)
    500/outputs/YYYY/MM/DD/<jobid>-<n>.png.webp
    500/samples/<model_hash>/<file>.<ext>.webp
  staging/                  ComfyUI writes here; app moves files out
  comfy-input/              ComfyUI reads inputs here; cache, swept on startup
```

Model folders (checkpoints, loras, vae, …) are configured in `config.yaml` and
are **never written to**.

**`outputs.dir` moves the outputs folder.** `outputs/` can live outside
`<appdata>` — on a bigger disk, say — when `config.yaml` sets `outputs.dir`
(null → `<appdata>/outputs`; a relative path is taken from `<appdata>`). It is
read at launch, and `PATCH /api/config` refuses it. The database never records
the folder: every stored media path begins with `outputs/`, `inputs/` or
`samples/`, and that first segment names a folder of the app's, not a folder
under `<appdata>`. One function (`diskPath`, `src/config/paths.ts`) turns a
stored path into a file on disk, and everything that reads, serves or removes
a file goes through it. So nothing in `app.db` changes when files move, and
no reindex is needed:

- **Moving `<appdata>`** whole: start with the new `--data-dir`.
- **Moving the outputs**: stop the app, move the folder, set `outputs.dir` to
  where it went, start the app.

### 3.2 Thumbnails
Every image and video is drawn in a grid by a **500px WebP** (longer side,
never enlarged, alpha kept; a video's first frame), at
`thumbnails/500/<stored path>.webp`. The extension is appended rather than
replaced so `a.png` and `a.mp4` never share one. The size is the folder and
the format is the suffix, so drawing them another way is another path — a
stale file is never served under the new name. It is a cache, not a
record: nothing in `app.db` or a sidecar names it, the path is derived from
the media's stored path, and nothing is lost by deleting the folder — delete
its `file_migrations` row with it and the next boot draws them all again. It is keyed by the stored path, not the disk, so it lives under
`<appdata>` even when `outputs.dir` moves the outputs, and moving them
invalidates nothing. Sound has none — its picture is the waveform (§2.2 of
DESIGN-AUDIO).

- **Drawn** by ffmpeg in two places, both where media is made: at
  completion, for every output, and when a sample is added. **Never on
  request**: the route serves what is on disk or answers 404, so the cost
  of drawing is never spread over weeks of scrolling.
- **Migrated** once for everything that predates thumbnails: at boot, after
  the schema migrations and before the server answers, every live output
  and sample is walked newest first and anything missing is drawn, several
  ffmpeg processes at once, with progress in the log
  (`thumbnails: 1200/5400 (22%)`). When it ends it writes
  `thumbnails-500` into `file_migrations` (§7), and later boots skip it
  without walking anything. Once complete it deletes every other folder in
  `thumbnails/`, which is how a change of size leaves nothing behind. An interrupted run starts again next boot and
  skips what it already drew. A file ffmpeg cannot read is logged and does
  not stop it. With no ffmpeg it does not run and is not recorded, so it
  runs once ffmpeg is installed. `reindex` deletes the row, so outputs it
  brings in are checked on the next boot. Another size is another name
  (`thumbnails-768`) and another folder, so it runs again over every file.
- **Removed** with its media: when an output's undo window closes, and when
  a sample is deleted. Media deleted outside the app (a file manager) loses
  its row at the next `reindex`, which then deletes every thumbnail no row
  names — live outputs, outputs deleted in the last day, samples — and the
  folders that leaves empty, skipping files written in the last ten minutes
  (a job draws its thumbnail before its row exists). So the folder holds
  what the library holds, not everything it ever held: about 2–3% of the
  media it pictures.
- **Served** at a URL laid out as the folder is:
  `/api/thumbnails/500/outputs/…/01J-0.png` is
  `thumbnails/500/outputs/…/01J-0.png.webp`. The client derives it from the
  media URL, with its own copy of the size, which a test holds equal to the
  server's. Another size, or a size that is not a number, is a 404 (400).
- **Cached for good** by the browser (`max-age=31536000, immutable`), which
  is safe because the URL names everything that decides the picture: the
  media's stored path, which never holds other bytes, and the size. A
  change of size is a new URL, so a browser never shows a stale thumbnail
  under it. No app version is in the URL. It would only matter for a
  release that redrew thumbnails at the same size (another quality, say),
  which this layout does not express; if that is ever wanted, the size
  segment becomes a name for the whole recipe.
- **In the browser** `immutable` means "never revalidate", not "keep for
  ever": the browser's own cache budget evicts the least recently used.
  Thumbnails of deleted media and of an old size are never asked for again
  and age out of it.
- **Without ffmpeg** the route answers 404 (uncached) and the client draws
  the media itself, as it did before thumbnails.

### 3.1 Configuration and first run
Settings must be expressible before the app has ever run, so they do not live
in SQLite (which sits inside the data dir and is a rebuildable index).

| Layer | Holds | Set by |
|---|---|---|
| Bootstrap | data dir only | `--data-dir` flag or `FORGEUI_DATA_DIR` env; default `~/.forgeui` |
| `config.yaml` | the top-level blocks below, plus `import` (DESIGN-MODEL-IMPORT §8) and `outputs` (`dir`, read at launch; §3) — five original blocks: `server` (host and port the app itself serves on), `comfy` (`mode: managed \| local_url`, install `path`, `url`, `python` interpreter, `extra_args` appended to the generated launch flags), `model_folders` (folders per kind), `keys` (§11.4), `ui` (rail state, tile size per screen, layout per screen (§11.3), filmstrip collapsed) | hand-edited before first run; Settings writes it on field blur; `GET/PATCH /api/config` |
| Per-run overrides | any `config.yaml` key | CLI flags (`--comfy-path`, `--comfy-url`, `--comfy-mode`, `--models-dir kind=path`, `--host`, `--port`), applied for that process only, never written back |

First run: if `config.yaml` is absent the app writes one with defaults and
empty model folders, starts, and Settings shows a first-run state (no ComfyUI
path / no folders). `extra_model_paths.yaml` is regenerated from
`config.yaml` on every launch. Model folders are launch-time only: changing
them means editing `config.yaml` and restarting the app.

---

## 4. Workflows

A workflow is three files. The Generate UI reads **only** the manifest.

### 4.1 Files
- `workflow.ui.json` — what the embedded ComfyUI editor loads and saves.
- `workflow.api.json` — produced from the editor via `app.graphToPrompt()` at
  save time so the two are always in sync. This is what gets queued.

The embedded editor is ComfyUI's frontend **proxied under the app's origin**
(`/comfy/*` → the local ComfyUI port), so the iframe is same-origin and the
app can call `app.graph.serialize()` / `app.graphToPrompt()` on it. The app
never relies on ComfyUI's own Save button: when editing a workflow, an
app-owned toolbar sits above the iframe with **Save & return** (writes both
json files, returns to the screen that opened the editor) and **Discard**.
ComfyUI's native Save writes to ComfyUI's user dir, which the app ignores.
- `manifest.json` — the exposed inputs and output nodes.

### 4.2 Manifest schema

```json
{
  "id": "krea2",
  "name": "Flux Krea 2",
  "family": "flux",
  "kind": "image",
  "category": null,
  "description": "Text-to-image with Krea 2. VAE and sampler are fixed.",
  "params": [
    { "key": "prompt", "label": "Prompt", "type": "text", "required": true, "bind": "6.text" },
    { "key": "negative", "type": "text", "bind": "7.text", "advanced": true },
    { "key": "seed", "type": "seed", "bind": "3.seed" },
    { "key": "steps", "type": "int", "default": 28, "min": 1, "max": 100, "bind": "3.steps", "advanced": true },
    { "key": "cfg", "type": "float", "default": 3.5, "step": 0.1, "bind": "3.cfg", "advanced": true },
    { "key": "size", "type": "size", "default": [1024, 1024], "bind": { "w": "5.width", "h": "5.height" } },
    { "key": "loras", "type": "lora_list", "filter": { "family": "flux" },
      "bind": { "chain": {
        "model_from": "1.MODEL", "clip_from": "1.CLIP",
        "model_to": ["3.model"], "clip_to": ["6.clip", "7.clip"] } } }
  ],
  "outputs": [ { "node": "9", "kind": "image" } ]
}
```

Field notes:
- `bind` is `"<nodeId>.<inputName>"` for scalar params. Everything not bound is
  hardcoded in the graph (VAE, sampler, scheduler, model path, …).
- `advanced: true` places the param in a collapsed section.
- `section: "<id>"` places the param in a **section** the manifest names in
  a top-level `sections` list: `[{ "id": "mask", "label": "Mask",
  "description"?: "…", "collapsed"?: false }]`. A section is a titled,
  collapsible group for params that belong together — the mask and the two
  numbers that shape its edge — so that the main list stays the handful
  most runs touch and Advanced stays what most runs never do. It is open
  unless it says `collapsed: true`, and, like Advanced, it opens itself when
  a param inside it needs attention (a required one left empty, a model
  that is not on disk). Sections sit after the main params and before
  Advanced, in the order listed, each param in manifest order. A param is in
  a section *or* advanced, never both, a `section` must name a listed id,
  and a listed section must hold at least one param — a section nobody
  fills is a heading that silently disappears. The workflow page shows
  section membership; it is edited in the manifest for now.
- `required: true` blocks submission when empty.
- `family` on the workflow and `filter.family` on `lora_list` / `checkpoint`
  params restrict pickers to compatible models (§8.1).
- `category` (string, optional) tags the workflow's role for UI routing. Known
  value: `img2img` — a workflow exposing `image` (required), `creativity`
  and `scale`, used by **Use image in workflow**, and the workflow the
  bundled Upscale templates fill (§4.8, §10). *Amended:* `upscale` was a
  category too; an upscale is now a template on an img2img workflow.
  Uncategorised workflows are ordinary generators.

### 4.3 Param types (closed set)

| type | widget | bind |
|---|---|---|
| `text` | textarea | scalar |
| `int`, `float` | number/slider | scalar |
| `bool` | toggle | scalar, or `switch` (graph rewrite, §4.4) |
| `enum` | dropdown; `options` in manifest, or `source: "checkpoints"` etc. | scalar |
| `seed` | number + 🎲 + "lock" | scalar; `-1` → random at submit |
| `size` | width×height with ratio presets/aspect lock; `default` is the workflow's base resolution, optional `step` (8, 16, 32 or 64) snaps ratio results to the model's grid | `{w, h}` |
| `checkpoint` | model picker (filtered by family) | scalar (filename) |
| `lora_list` | repeatable rows: lora picker + strength(s) | `chain` (graph rewrite, §4.4) |
| `image` | file picker / drop / paste, thumbnail with the stored size | scalar (`LoadImage.image`), content-addressed (§9) |
| `mask` | painted over the image its `of` names, in the mask editor (§10) | scalar (`LoadImageMask.image`, channel `red`), content-addressed (§9) |
| `video` | file picker / drop, or a dragged video result; a player | scalar (`LoadVideo.file`), content-addressed (§9) |
| `boxes` | boxes drawn on a canvas shaped like the `size` param its `size` names; each box an object or a text, with a caption (§4.3.1) | `{elements, characters?}`: the boxes as element JSON, and which are characters |

**Where a param's value comes from**, first match wins:

1. **The job** — a value the submitter names (the panel, `POST /api/jobs`,
   a `forge mcp` round).
2. **A default somebody set** in `manifest.json`.
3. **The graph** — the literal the bound input holds, so a loader edited in
   ComfyUI is what everything submits unless 1 or 2 says otherwise.

Step 3 is filled in on load and never written back: the API serves each such
default with `"default_from": "graph"`, and a save drops a default marked so.
Without that, a screen that edits the manifest and sends it back would turn
every graph value it was shown into an explicit default, and the next edit
of a loader in ComfyUI would change nothing. An older build did exactly that,
so a user copy is read with those defaults taken back out when it is plain
they were copied rather than chosen: the bundled manifest names none, the
value is exactly the bundled graph's, and the user copy's own graph has since
been changed to something else. The file is not rewritten; its next save
from the workflow page writes it without them.

**What a job's params are checked against** (`coerceParams`, for the panel,
`POST /api/jobs`, a `forge mcp` round and a template alike). A value the
submitter names is either used as given or refused with a message that names
the key and what it takes. It is never quietly changed into something else:
the submitter would see a result and believe it came from the value they
sent. That matters most for an agent, which has no field to look at
afterwards.

- **A key the manifest does not have is refused**, and the message lists the
  keys it does have. *Amended:* an earlier build dropped such keys without
  saying, and an agent that wrote `strength` for `strength_model` ran a
  whole sweep at 1.0. Reuse Parameters' "keys missing from the current
  manifest" (§6.4) is about filling the panel, which takes what it can and
  warns. The panel never submits a key that is not in its manifest.
- **A number outside `min`/`max` is refused**, with the range. Rounding an
  `int` and snapping to `step` are not refusals, because they never take a
  value further than one step. The same holds for a `seed` outside the
  workflow's own range (`-1` stays random). A default that is not the
  submitter's, from the manifest or the graph, is still clamped, because
  nobody asked for it.
- **A `bool` takes `true`/`false`** (or `"true"`/`"false"`, `1`/`0`, from a
  form). Anything else is refused rather than read as false.
- **A model param takes a filename string.**
- **A `lora_list` row takes `name`, `strength`, `strength_model` and
  `strength_clip`, and nothing else.** `strength` sets both halves. This is
  the panel's linked slider, and almost always what is meant.
  `strength_model` or `strength_clip` overrides that half. Without
  `strength`, clip follows `strength_model`. With none of them the row is
  1.0/1.0. The resolved row always records both
  (`{name, strength_model, strength_clip}`), so `strength` never reaches the
  sidecar. A row whose `name` is empty is a picker nobody filled in and is
  dropped. A `name` that is not a string is refused. So is a `name` that
  is not a LoRA in the model folders, the same check a model, text encoder
  or VAE param gets at submit. It is skipped when no LoRA has been scanned
  at all, because then the app cannot see the library. A LoRA's
  `strength_min`/`strength_max` is advice about where it is useful, not a
  limit, so it is not checked here.

#### `when`: a param that only sometimes applies

Any param may carry `"when": { "param": "<key>", "is": <value> }`, and it
applies only while that param holds exactly that value.

A switch in a graph leaves part of the panel doing nothing. Anima's Turbo
routes `steps` and `cfg` through a `ComfySwitchNode` to a different pair of
primitives, so the two fields bound to the first pair go on sitting there
being ignored the moment it is on; Krea 2's enhancer length matters only
while the enhancer is running. **A field that silently does nothing is worse
than no field**, because nothing distinguishes it from one that works. So
Anima exposes both pairs, each behind its side of the switch, and Krea 2's
`max_length` appears with the enhancer.

Equality against one other param, and nothing cleverer: every case so far is
"when this checkbox is on", and an expression language would be a second
thing to learn for no more reach. The comparison is strict — `is: false`
means the boolean, not `"false"` or `0`.

It is **display and validation together**. `required` is checked only on the
params that apply, in `coerceParams` *and* in the panel's submit gate, from
one predicate (`src/workflows/visibility.ts`, mirrored for the panel in
`src/frontend/src/lib/applies.ts`). A required field nobody can see is a
Generate button that refuses with no way to find out why, and if only one
side knew the rule the refusal would simply move from the button to the
server. `required` is therefore checked *after* every value is coerced, not
as each arrives: whether a param applies depends on another param's value,
which is not known until the whole set has been read.

It is **not** graph-level. A param that does not apply still writes whatever
it holds into the graph; the switch routes around that node, so the value is
simply never read. Hiding is about the panel.

Conditions that name a missing key, or that depend on themselves directly or
round a ring, are refused at load — there is no value either could hold that
would settle a ring, so the panel would be left guessing.

#### 4.3.1 `boxes`: a layout drawn as boxes

MOSS-Image's layout workflow places things by box: each box has a caption,
and a text box also renders its words verbatim. ComfyUI draws them on a
canvas in `CreateBoundingBoxes`; typing the same boxes as JSON coordinates
is not a thing anybody should be asked to do, so `boxes` is a param type
with its own editor rather than a text field.

```json
{ "key": "boxes", "label": "Layout", "type": "boxes", "size": "size",
  "bind": { "elements": "7.value", "characters": "9.character_boxes" } }
```

**The value** is a list, background first and foreground last — the order
the model reads them in:

```json
[{ "type": "obj", "bbox": [180, 140, 1000, 900], "desc": "a knight, kneeling", "character": true },
 { "type": "text", "bbox": [55, 0, 380, 1000], "text": "MOSS", "desc": "huge cream serif capitals" }]
```

- `bbox` is `[top, left, bottom, right]` on a 0–1000 grid over the picture,
  the convention `CreateBoundingBoxes` reads; integers, top above bottom
  and left of right. A grid rather than pixels keeps a layout meaning the
  same thing at another size.
- `type` is `obj` or `text`; `desc` is the caption; `text` (text boxes
  only) is the words to render; `color_palette` (optional) is up to five
  `#rrggbb` colours; `character` (objects only) labels the box a character
  rather than an object.
- Nothing else goes in a box, and a box out of range is refused with what
  it takes, like any other value (§4.3). A JSON string of the same list is
  accepted, for an agent that serialised it.

**The bind** writes two inputs. `elements` gets the list as the element
JSON `CreateBoundingBoxes` takes on its `bboxes` input, without
`character`; an empty list writes `""`. `characters`, optional, gets the
1-based positions of the character boxes, `"1, 3"`, which is what
`MOSSImageLayoutPrompt.character_boxes` reads. One param, so the numbers
cannot drift from the boxes they name when one is reordered or deleted.

**`size`**, optional, names the `size` param whose aspect the canvas takes;
without one it is square. The grid is relative, so changing the size never
moves a box.

**The editor**: drag on empty canvas to draw a box, drag a box to move it,
its corner to resize it; the selected box's fields sit under the canvas
(type, caption, text, character, palette), with its place in the order and
Delete. Boxes are numbered as the model counts them.

### 4.4 Graph rewrites

#### `lora_list`
At submit time the server splices `LoraLoader` nodes into the api graph:

1. Start with `model = chain.model_from`, `clip = chain.clip_from`.
2. For each LoRA row, create a `LoraLoader` node `{model, clip, lora_name,
   strength_model, strength_clip}` and set `model`/`clip` to its outputs.
3. Rewire every `model_to` / `clip_to` input to the final `model` / `clip`.
4. Zero rows → no change to the graph.

This avoids depending on third-party stack loader nodes. Workflows using
model-only LoRAs (no CLIP) set `clip_from`/`clip_to` to null and the rewrite
uses `LoraLoaderModelOnly`.

#### `bool` with a `switch` bind

A checkbox usually sets a widget, and a widget cannot turn a branch of the
graph on and off. Some options are a branch: Krea 2's prompt enhancer is four
nodes that either feed the encoder or do not. Rather than ship the workflow
twice — which is what it did at first, and which meant every later change to
Krea 2 had to be made in both copies — a `bool` may bind a `switch`:

```json
"bind": { "switch": { "input": "4.text", "on": "13.STRING", "off": "10.STRING" } }
```

At submit the bound `input` is linked to `on` or to `off` accordingly.
ComfyUI executes only what an output needs, so the side that is not linked
never runs. Both sources are validated against the graph at load, and `input`
must already be fed by a link: an input holding a literal means the manifest
has drifted from its graph, and saying so on load beats a surprise at submit.

**A `model`, `text_encoder` or `vae` param may bind a list**, for the graph
that opens one file in more than one loader:

```json
"bind": ["6.ckpt_name", "1.ckpt_name", "10.ckpt_name"]
```

LTX-2.3 is the case: its diffusion model, its audio VAE and its AV
text-encoder pairing all come out of the same checkpoint, and a pick that
moved only the first would assemble the run out of two different models. One
picker, every input it fills — rather than three pickers nobody can be
expected to keep in step. Every target is checked against the graph at load,
as a single binding is.

### 4.5 Workflow versions
Only the **latest** version of each workflow is exposed in the UI. There is no
version table. Each workflow's content hash (`sha256(api.json + manifest.json)`)
is stamped into every output sidecar so old outputs can be recognised, but
nothing in the DB references workflows by foreign key (§7).

The editor is proxied under this app's origin, which makes ComfyUI's
`localStorage` this origin's too. ComfyUI reopens every tab it had open on
boot, so a session that has edited twenty workflows opens twenty of them — 
none of which the app asked for. Opening the editor screen **drops the
tab-restore keys** before ComfyUI can read them; settings stay, including the
workflow-shaped ones (`Comfy.Settings.Comfy.Workflow.*`). The app keeps
nothing in that storage itself. Several app tabs editing different workflows
are unaffected: this only decides what a fresh editor restores, and each of
them loads its own graph through `loadGraphData`.

### 4.6 Bundled workflows
Shipped under `workflows/bundled/` and overwritten on upgrade. Editing a
bundled workflow in the app copies it to `workflows/user/<id>/` first; the user
copy shadows the bundled one.

Initial set:
| id | family | kind | notes |
|---|---|---|---|
| `krea2` | krea2 | image | prompt, enhance, model, seed, size, loras; steps/cfg/clip/vae/enhancer length advanced. `enhance` is a `switch` bind (§4.4): the prompt enhancer is a checkbox on this workflow, not a second copy of it |
| `illustrious` | sdxl | image | prompt, negative, seed, size, steps/cfg (adv), loras |
| `ltx2-i2v` | ltx-2 | video | the official Comfy-Org LTX-2.3 image-to-video template, flattened out of its subgraph: image (required), prompt, negative, size, duration (seconds — the graph makes `duration * fps + 1` frames), fps, seed, loras, enhance; the models, the distilled LoRA and its strength, the latent upscaler, the sampler and the refine sigmas advanced. Two sampling passes either side of a spatial latent upsample, with an audio latent carried alongside, so it writes a video with sound. `model` binds three loaders at once (§4.4) |
| `minimax-h3-i2v` | minimax-h3 | video | the official Comfy-Org MiniMax H3 image-to-video template, flattened out of its subgraph: image (required), prompt, size (step 32), duration (seconds at 24 fps, rounded up to the model's 17k + 5 frame grid), seed, loras, use_turbo; the model, text encoder, both VAEs, steps, the turbo LoRA, its strength and steps, and the sampler advanced. One pass, video and stereo audio generated together |
| `minimax-h3-ia2v` | minimax-h3 | video | `minimax-h3-i2v` plus an audio take (required) and a start offset; `duration` follows the clip (§11.3). The trimmed clip is anchored at frame 0 by `MiniMaxH3AddGuide`, so the sampler keeps it and draws a picture to fit it |
| `moss-image` | moss-image | image | the official Comfy-Org MOSS-Image text-to-image template, flattened out of its subgraph: prompt (required), enhance, negative, model, size (step 16), seed, loras; steps, cfg, sampler, scheduler, skip-layer guidance, clip, vae and enhancer length advanced. `enhance` is a `switch` bind: `TextGenerateV2` rewrites the prompt into a long caption with the template's own system prompt. Off by default, unlike the template: it is most of the run (57 of 80 s on the first GPU it met), and an agent driving `forge mcp` writes the long caption itself. SFT and Base are one workflow, two picks of `model` |
| `moss-image-layout` | moss-image | image | the official layout (bounding-box) template: prompt (required), boxes, negative, size, seed, loras; the sampling set advanced. `boxes` is the `boxes` param (§4.3.1): drawn on a canvas shaped like `size`, written as element JSON into the `bboxes` input of `CreateBoundingBoxes` and as the character numbers into `MOSSImageLayoutPrompt`. The bundled **Poster** template is the official example. No enhancer: it rewrites the layout away |
| `moss-image-edit` | moss-image | image | the official edit template: image and instruction (required), negative, seed, loras; megapixels, the sampling set, the edit LoRA and its strength, skip-layer guidance and the models advanced. The picture is scaled to about one megapixel and passed to `TextEncodeMOSSImageEdit` as a reference, for both prompts, as in the template |
| `moss-image-control` | moss-image | image | the official color & depth control template, depth half: photo and prompt (required), negative, control strength, control end, seed, loras; megapixels, the sampling set, shift, the control LoRA and the models advanced. MoGe 3 estimates the photo's depth (`geometry_estimation/`). The template's painted color map is left out: there is no param type to paint one with |
| `moss-image-img2img` | moss-image | image | `category: img2img`, the family shape (below) on MOSS-Image: its 25-step er_sde schedule at cfg 2.5 with a real negative and skip-layer guidance. Not from a template |
| `moss-image-inpaint` | moss-image | image | the family inpaint shape on MOSS-Image, creativity 0.75. MOSS-Image has no inpainting model or mask conditioning; this is differential diffusion and a noise mask, as on Krea 2. Not from a template |
| `anima` | anima | image | as above; family-filtered loras |
| `frame-interpolate` | — | video | the first workflow that takes a video: video (required), multiplier (2–8), model. Core RIFE / FILM nodes (ComfyUI v0.20+); one number multiplies both the frames and the frame rate, so the length and the source's sound are kept. The model comes from the `interpolation` class, `frame_interpolation/`, which takes a raw RIFE `flownet.pkl` (4.25 and later) as well as safetensors |
| `flux-klein` | flux2 | image | prompt, model, size, loras, seed, clip |
| `z-image-turbo` | z-image | image | prompt, model, seed, size, loras; few steps by default |
| `sd15` | sd15 | image | prompt, negative, seed, size, loras; steps/cfg advanced |
| `<id>-inpaint` | as its sibling | image | `illustrious-inpaint`, `anima-inpaint`, `z-image-inpaint`, `flux-klein-inpaint`: each family's img2img graph with the scaling taken out and `sd15-inpaint`'s mask put in — the picture unscaled, the **Mask** section (§4.2), differential diffusion on the model, a noise mask on the latent, and the result pasted back through the mask. Creativity 0.75 on the full-schedule models (Illustrious, Anima), 0.85 on the few-step ones (Z-Image, Flux.2 Klein), as on Krea 2 |
| `krea2-inpaint` | krea2 | image | as `sd15-inpaint` on Krea 2 Turbo: image (required), prompt, creativity (0.85), seed, loras; the **Mask** section; steps, cfg, sampler, scheduler, clip, vae and the model advanced |
| `sd15-inpaint` | sd15 | image | image (required), prompt, negative, creativity (0.75), seed, loras; a **Mask** section (§4.2) holding mask (required, `of: image`), grow and feather; steps, cfg, sampler, scheduler and the model advanced. Repaints only what the mask covers and pastes the result back over the original, so everything outside it is the original's own pixels |
| `<id>-img2img` | as its sibling | image | one per image family: `krea2-img2img`, `sd15-img2img`, `illustrious-img2img`, `anima-img2img`, `z-image-img2img`, `flux-klein-img2img`. `category: img2img`; image (required), creativity (0.5), scale (1), prompt, seed, loras; the upscale-model path and the sampling overrides advanced. **Upscale is a bundled template on each** (§4.8, §10), not a workflow of its own |

Display names: Flux Krea 2, Flux Krea 2 (img2img), Illustrious XL,
LTX-2.3 Image to Video, Anima, Flux Klein, Z-Image Turbo,
Stable Diffusion 1.5. This list is final for
v1 and must match the Workflows screen and the use-in-workflow popover in the
mocks.

`sd15` earns its place by being runnable: its weights are a two-gigabyte
download and it produces an image on a CPU in seconds, so it is the workflow
the contract check (§14.1) generates with. The other seven need a GPU and
hand-picked model files. Editing
workflows (Kontext-style) and dedicated upscalers are not bundled;
they are ordinary user workflows added later. *Amended:* inpainting was on
that list. `sd15-inpaint` is bundled for the same reason `sd15` is: the mask
editor (§10) needs a workflow that takes a mask, and this one runs on the
contract check's CPU ComfyUI, so a painted mask is proven against the real
thing rather than the fake. It uses the plain SD 1.5 checkpoint with a
noise mask, not an inpainting checkpoint, so it needs no second download. It has
no `category` yet: a category is for routing, and nothing routes to an
inpaint until **Edit image** (§13, Phase 4) does. `krea2-inpaint` is the
same graph on Krea 2 Turbo — its UNet, Qwen text encoder and VAE, and the
img2img sibling's schedule slice — for trying an inpaint on a model worth
keeping the result of; like every Krea 2 workflow it needs a GPU and the
model files, so only the fake runs it here. *Amended:* every image family
with an img2img sibling now has an inpaint beside it, the same mask graph
on its own loaders and schedule. LTX-2.3 has none: it makes a video, and a
mask painted over its first frame says nothing about the frames after it.

Exact node graphs are authored in ComfyUI and committed as files; the table
above defines the intended manifest surface.

### 4.7 Manifest authoring UI
"Expose inputs" panel: lists every literal node input in `workflow.api.json`
(from `GET /api/workflows/:id/inputs`) with its current value; user ticks
inputs to expose and sets key/label/type/default/advanced. `size` binds two
literal inputs into one row. `lora_list` is not a node input at all — it is
a synthetic **chain** row (§4.4) configured with its own dialog and is not
counted among the literal inputs. Row order is panel order. "Auto-expose
all" generates one advanced param per literal widget value, for a freshly
imported graph. Saving a bundled workflow's manifest creates the user copy
first (§4.6) and changes the workflow hash; existing outputs are unaffected.

### 4.8 Templates

*Added with the img2img workflows.* A **template** is a saved way to fill a
workflow's panel: some of its params set to chosen values, some left for
whoever applies it to fill in. A favourite combination of LoRAs is one; the
numbers that turn an img2img workflow into an upscale are another. Templates
can be made, edited and deleted; **Reuse image** lists them (§10),
**Open in Generate** applies one by hand, and the Generate workflow picker
lists each workflow's templates under it (§11.2). Every output records which
template it was made with (§6.2).

```json
{
  "format": 1,
  "id": "krea2-upscale",
  "name": "Upscale 2×",
  "description": "Twice the size, with a light touch of new detail.",
  "workflow": "krea2-img2img",
  "action": "upscale",
  "values": { "scale": 2, "creativity": 0.2 },
  "ask": ["image"]
}
```

- **One workflow.** A template names one workflow by id and only ever fills
  that workflow's params. LoRAs and models belong to a family anyway, and a
  template that guessed its way across workflows would set keys that do not
  exist on half of them.
- **Each param is in one of three states:**
  - **set** — in `values`: applying the template puts this value in the
    panel. Values are checked against the workflow's param types when saved,
    exactly as a job's are (§4.3), with nothing required; `seed: -1` stays
    "random" rather than being rolled.
  - **ask** — in `ask`: the template leaves it to the person applying it, and
    the panel treats it as **required** for as long as the template is
    applied — a saved set of LoRAs whose prompt still has to be written.
    A param the workflow already requires is required either way; listing it
    says so on the template's own page too.
  - **open** — in neither: whatever the panel would have held anyway, which
    is the workflow default or, for Reuse image, the source output's
    value.

  A key cannot be both set and asked.
- **Applying** fills the panel by key the way Reuse Parameters does (§6.4),
  and the panel shows which template it came from and what it asks for.
  Choosing another workflow drops it. Nothing about the job changes: the
  values are ordinary job values, so where a value comes from is still the
  job, then the manifest default, then the graph (§4.3).
- **Recorded on what it made.** A submit names the template the panel was
  filled from (`template` on `POST /api/jobs`, §12); the job keeps it, and
  the sidecar and every output record it as `{id, name}` (§6.2) — the name
  as it was then, because a template can be renamed or deleted later and
  the output must still say what it came from. It is recorded whatever was
  changed after the template filled the panel: it says where the run
  started, not that every value is the template's. `GET /api/outputs
  ?template=<id>` finds them. A rerun keeps the template of the run it
  repeats, since it replays the same values.
- **`action`** (optional, closed set: `upscale`) says what a template is
  for. *Amended:* the Upscale button looked templates up by it; that button
  is now **Reuse image** (§10), which lists every template on a workflow
  that takes a picture, so `action` only labels the template — the
  Templates screen says what it is used for.
- **Bundled and user**, as workflows are (§4.6): `templates/bundled/` ships
  with the app and is overwritten on upgrade; `templates/user/` is never
  touched by one. Saving a bundled template writes a user copy with the same
  id, which shadows it; deleting that copy brings the bundled one back. A
  bundled template with no copy cannot be deleted.
- **A template outlives its workflow.** No foreign key, as for outputs (§7):
  a template whose workflow is gone, or that sets a key the workflow no
  longer has, still lists — with what is wrong with it — rather than
  vanishing or refusing the whole list.
- **Made from Generate.** **Save as template** in the panel header captures
  the current workflow and lets each param be saved, asked for, or left
  open. Required params start as *ask*, params changed from the workflow's
  default as *set*, everything else as *open*. Opened from a template, the
  same dialog offers to update it.

### 4.9 Workflows an agent makes

An agent driving ForgeUI through `forge mcp` (DESIGN-AGENT-LOOP §5.1) can
write workflows of its own — `create_workflow`, from a graph it writes or as
a copy of an existing workflow (`from_workflow`) — and change them later with
`update_workflow`. It cannot change any other workflow: not a bundled one,
not one a person made. What it makes is an ordinary user workflow in
`workflows/user/<id>/`: it lists on the Workflows screen and in the Generate
picker, opens in the editor, runs from the panel, `POST /api/jobs` and
`generate`, takes templates, and can be edited, duplicated or deleted by a
person like any other.

**The record is `agent.json`**, a fourth file beside the three of §4.1,
written once, by a create that carries `agent`:

```json
{ "source": "llm:qwen-vlm", "created_at": 1763251200000 }
```

`source` is the label a job the agent submits carries as `origin.source`
(§6.2). The file is read only from `workflows/user/`, so a bundled workflow
never has one. Nothing writes it afterwards: a save does not, a duplicate
drops it (a copy someone asked for in the app is theirs), and one that is not
well-formed reads as absent — the workflow becomes a person's, which an agent
cannot change, rather than the other way round. The API serves it as `agent`
(`null` for everything else) on every workflow row. It is not part of the
workflow hash (§4.5) and outputs do not record it.

**The rule, and the two places it is held.** `POST` and `PUT
/api/workflows[/:id]` take an optional `agent`: absent for a person's write,
else the label of the agent the write is made for.

1. *The server.* A `PUT` carrying `agent` to a workflow with no `agent.json`
   is refused with **403** `forbidden` before anything is read or written, so
   a refused write does not even make the user copy a bundled save would. A
   create carrying `agent` that names a taken id is refused with 409 rather
   than renamed to `<id>-2`, which would leave the agent editing, and
   running, something it did not make.
2. *The bridge.* `update_workflow` reads the workflow first and refuses one
   with no record, saying how to copy it instead. `agent` is filled in by the
   bridge as code, from the model the LLM server has loaded, exactly as
   `origin.source` is: no tool has a parameter through which the model could
   name itself, claim a workflow, or leave `agent` out. No tool deletes,
   resets or duplicates a workflow.

Either holds without the other: a bug in the bridge still meets the 403. As
with `source` (§6.2) this is labelling under a single-user trust model, not
security against a hostile client — ForgeUI has no authentication, and
anything that can reach its API can send a `PUT` without `agent`, as the web
UI does. What it guarantees is that the agent, which reaches ForgeUI only
through the bridge's tools, cannot change a workflow it did not make.

The line is agent versus person, not one model versus another: an agent may
change any agent-made workflow, whichever model made it. The label is
whatever llama-swap or Strata has loaded, which changes with the model, so a
per-model rule would lock an agent out of its own work after a swap. A
person's edit leaves the record alone, so a workflow a person has tidied up
stays the agent's to change too.

**Checks, every problem at once.** A graph written by hand fails in more ways
than one exported from the editor, and an agent fixes faster from one list
than from one error per round trip. So a write is checked in three steps,
nothing is saved unless all pass, and each message names the node or param:

1. *Shape* — the server, on every `api_json` it is asked to write (person or
   agent; graphs already on disk load as they are): each node an object with
   a `class_type` and an `inputs` object, each array input a `["<id>",
   <slot>]` link (ComfyUI reads every array input as one, and a numeric id
   is the common slip) to a node that exists.
2. *Nodes* — the bridge, against the `/object_info` of the ComfyUI behind
   ForgeUI (through `/comfy`): the node type exists (with the nearest names
   when it does not), required inputs are present, a link points at an
   output slot the source node has and carries the type the input takes, and
   the graph has an output node. A combo value off the list (for a loader,
   the files on disk today) and an input the node does not declare are
   warnings, returned with a saved workflow. The first still makes ComfyUI
   refuse a run ("Value not in list") until the file exists, and its
   warning says so; it is not an error only because a workflow may be made
   before its model is downloaded. When ComfyUI cannot be reached
   the step is skipped and the answer says so.
3. *Manifest* — the server, as for any save: `validateManifest` against the
   graph, every bind included. The bridge also names any param field the
   manifest does not have (`maximum` for `max`), which validation drops
   without a word.

**What a graph can be built from.** `search_comfy_nodes` and
`describe_comfy_nodes` read the same `/object_info` the check does, so what an
agent is told a node takes is what its graph is checked against
(`src/workflows/node_spec.ts` reads it for both). A search returns one line
per node — inputs as `name: TYPE` with `?` for optional, output types in slot
order, where it comes from (`core`, `api`, `custom: <pack>`) — because the
whole list is ~900 node types and 1.6 MB on a stock 0.34; a third are paid
cloud API nodes, left out unless asked for, as are deprecated ones. A
description gives every input's range, default and choices, and an
API-format example with links as `"<link: TYPE>"` placeholders. An empty
loader list says so: it is the commonest reason a written graph is refused.
A description also says what an agent would otherwise read the raw list
for — an input's editor label, `multiselect` (the value is a list), `upload`
(a file in ComfyUI's input folder, which a ForgeUI workflow exposes as a
media param), ComfyUI's own `advanced` flag, choices fetched at run time —
and `raw: true` returns each named node's entry exactly as ComfyUI serves
it. **Tooltips and descriptions are never cut:** a clipped tooltip is the
sentence that would have said what the input does. They are left out of a
description unless `include_tooltips` is set, and `inputs` narrows a look to
the inputs in question, so the way to read one is list, describe, then
describe again with tooltips for the inputs that matter. Only choice lists
past 100 are shortened (a loader's can run to hundreds), and `raw` has
them all. Nothing is then a reason to read `/object_info` whole, and
both tools say not to: it is megabytes, most of a context window.

ComfyUI's v3 schema changes which input *names* a node takes, and both read
it the same way: a dynamic combo (`COMFY_DYNAMICCOMBO_V3`) holds its option's
key and that option's inputs follow as `<parent>.<child>`; an autogrow input
(`COMFY_AUTOGROW_V3`) is sent as `<parent>.<prefix>0`, `…1`, the first `min`
required and the parent never; a match-type output (`COMFY_MATCHTYPE_V3`)
carries the type of what is wired into the inputs sharing its template, so
the check follows those links upstream rather than read the placeholder —
which the bundled Anima, LTX-2.3 and MiniMax graphs depend on.

**Starting from ComfyUI's own templates, or any editor document.**
`search_comfy_templates` reads the template list ComfyUI serves
(`/templates/index.json`, ~500 on 0.34; those calling paid APIs left out unless
asked for), and `create_workflow` takes `from_comfy_template` or
`editor_json`. Templates and shared workflows are editor documents, not API
graphs, so `src/workflows/editor_graph.ts` converts them the way the editor's
`graphToPrompt()` does: widget values read positionally against `/object_info`
(a seed's control and an upload button each hold a slot the graph never sees,
including the control the editor gives every INT named `seed`/`noise_seed`; a
document saved before a node grew an input gets that input's default), links
followed through `Reroute`, bypassed nodes and subgraph boundaries, subgraphs
flattened to `<instance>:<node>` ids, a promoted widget's value taken from the
instance (positional over the subgraph's value inputs) or from the inner widget
`proxyWidgets` names, `PrimitiveNode` values written into their targets, and
list values wrapped as `{"__value__": […]}`. It is tested against what
ComfyUI's frontend itself produced (tests/golden/editor_graph/, made with
`scripts/editor_oracle.cjs`): of the 514 templates a 0.34 install ships it
agrees on 502; ten use widgets only the editor can fill (a painted canvas, a
rendered 3D view), which the result says, and two hit editor quirks. A node
type the ComfyUI lacks — a custom pack not installed — refuses the import by
name. The imported workflow keeps the document as its `workflow.ui.json`, its
save nodes become its outputs, and it starts with no params: it runs exactly as
the template came until some are exposed.

**What the check refuses.** Only what ComfyUI would: a problem on a node no
output node reaches is a warning, since ComfyUI never runs that node (the
editor emits a few such orphans, and refusing them refused templates ComfyUI
runs). A loader whose list is empty — no file of that kind on disk — is a
warning that says every value will be refused until one is added.

**Deleting and node packs.** `delete_workflow` removes a workflow an agent
made; `DELETE /api/workflows/:id` with `{agent}` in the body is held to the
same record as a save, 403 otherwise. `list_node_packs` lists the custom node
packs ComfyUI loaded (from where each node came from) and the packs ForgeUI's
workflows can `require`, with whether each is installed and which workflows
wait on it; `search_comfy_nodes` filters by `source`. A pack is installed by
whoever runs ComfyUI, never by ForgeUI.

The Workflows screen and a workflow's page badge an agent-made workflow
**by agent**; the hover names the model.

A graph written without an editor document gets no `workflow.ui.json`; the
editor rebuilds one from the api graph (§4.1). A save that replaces
`api_json` without sending `ui_json` removes the old document for the same
reason: it would describe a graph that no longer runs.

---

## 5. Generation pipeline

1. **Validate** params against the manifest; resolve `seed: -1`.
2. **Ingest inputs** (§9): hash, store, upload to ComfyUI.
3. **Rewrite graph**: bind scalars, splice LoRAs, set every output node's
   `filename_prefix` to `<jobid>/out` so all files land in `staging/<jobid>/`.
4. **Persist job** (status `queued`) *before* submitting, so a crash or refresh
   never loses it.
5. `POST /prompt` with the app's `client_id` and a `prompt_id` the app chose
   itself, recorded on the job row before the request goes out so the first
   events cannot arrive before the app knows whose they are. A ComfyUI that
   ignores the supplied id and answers with its own is accommodated.
6. **Progress** via WebSocket: `execution_start`, `executing` (node), `progress`
   (step/max within node), `executed`, `execution_error`. Progress is stored on
   the job row so any client, after any refresh, sees the same state.
   ComfyUI's binary preview frames are relayed to clients as binary `/ws`
   messages prefixed with the job id (push; never polled): `uint32` event (1 =
   preview), `uint32` format (1 = JPEG, 2 = PNG, as ComfyUI tags it), `uint32`
   job id length, the job id in UTF-8, then the image bytes.
   The managed child is launched with **`--preview-method auto`**: ComfyUI's
   own default is `none`, which sends no preview frames at all, so the
   running card sat on its dark ground waiting for one that was never
   coming. A ComfyUI the app did not start (`mode: local_url`) needs the
   same flag passed to it by whoever did.
   Every (re)connection to ComfyUI is followed by a reconcile pass over the
   jobs the app still thinks are in flight, resolving them from `/queue` and
   `/history`; that is how a dropped socket or a ComfyUI that died before
   `executed` ends up settled.
7. On completion: `rename()` `staging/<jobid>/*` → `outputs/YYYY/MM/DD/`, write
   the sidecar, embed a copy of the sidecar in PNG `tEXt` as a convenience
   (videos are not embedded — the sidecar is canonical and MP4 metadata is
   size-limited), index into SQLite, notify clients.
8. On error: job → `failed` with ComfyUI's error payload; staging dir removed.

### 5.1 Progress estimation
Per-node durations are recorded per `workflow_hash` after each successful run.
`node_timings` is seeded from the `timing.nodes` block of every existing
sidecar on first launch after this phase and updated after every successful
job (EWMA, α = 0.3).
Overall progress = elapsed weight of finished nodes + fractional weight of the
current node (from `progress` step/max). First run of a workflow falls back to
equal weights. Displays: percent, ETA, current node label, step x/y.

### 5.2 Queue
Jobs are submitted to ComfyUI immediately (its queue is the queue). One
click of Generate is one job; there is no batch count and the app never
uses in-graph batch sizes — click Generate again for another run. The app
shows queued/running/finished states from its own `jobs` table. Cancel →
`POST /interrupt` (running) or `POST /queue {delete}` (queued).

`jobs` rows are kept forever, including failed and cancelled ones; they are
small, and they are the record of what was attempted (errors, timings), not
just what succeeded. `reindex` recreates a `done` job row for any output whose
job is missing.

---

## 6. Outputs and reproducibility

### 6.1 Principle
**A generated file plus its sidecar is self-sufficient.** Deleting, renaming,
or replacing any workflow must never affect the ability to rerun an old output.

### 6.2 Sidecar schema (`<jobid>.json`)

```json
{
  "app_version": "0.1.0",
  "job_id": "01J…",
  "created_at": "2026-09-03T18:12:04Z",
  "workflow": { "id": "krea2", "name": "Flux Krea 2", "hash": "sha256:…", "family": "flux", "kind": "image" },
  "params": {
    "prompt": "…", "seed": 123456, "steps": 28, "cfg": 3.5, "size": [1024, 1024],
    "loras": [ { "name": "foo.safetensors", "hash": "sha256:…", "strength_model": 0.8, "strength_clip": 0.8 } ],
    "image": { "sha256": "…", "ext": "png", "original_name": "ref.png", "derived_from": "01J…" }
  },
  "models": [ { "role": "checkpoint", "name": "krea2.safetensors", "hash": "sha256:…" } ],
  "origin": { "source": "ui", "project": "herons", "note": "iteration 3, pushing the LoRA past 0.9" },
  "template": { "id": "grainy-herons", "name": "Grainy herons" },
  "api_graph": { "...the fully rewritten prompt-format graph that was queued..." },
  "outputs": [ { "file": "01J…-0.png", "kind": "image", "width": 1024, "height": 1024, "notes": "hands are wrong, the light is right" } ],
  "timing": { "total_ms": 12034, "nodes": { "3": 9800, "8": 1200 } },
  "raw": null
}
```
`raw` holds unmapped source data for imported samples (§8.3).

`notes` on an output is the one field here written *after* the fact: what a
person thought of this picture, typed into the metadata sidebar (§11.2) once
they have looked at it. Per output rather than per job, because two frames of
the same batch are not the same picture. It is in the sidecar and not only in
a column for the usual reason — a rebuild must not lose it — and it is the
only thing in a sidecar that changes after the job that made it, so the copy
embedded in a PNG's `tEXt` chunk is a snapshot of generation time and the
sidecar file stays canonical.

Notes are indexed for search alongside the prompt, so `?q=` finds an output
by what was said about it and not only by what was asked for. That is the
point of writing them down: the MCP bridge's `search_gallery` (DESIGN-AGENT-LOOP
§5.1) is how an LLM reads back the feedback on what it made last time.

`origin` says who asked for this and why. `source` is `ui`, which the web app
sends for itself, or `llm:<model-id>` from the MCP bridge, which reads the
resident model's name from llama-swap and fills it in itself (DESIGN-AGENT-LOOP
§6.2) rather than taking it from a param the model controls. A submit that
names no source stays unnamed: the server never guesses `ui` for it, because
that is the one label the gallery filter exists to tell apart, and a job
posted by a script is not a person at the screen. `project` groups a run with
its siblings and `note` says what it was testing. All three are free text and
optional, capped at 120, 120 and 1000 characters; the block is absent
altogether from sidecars written before it existed, which reads the same as a
submit that said nothing — unknown.

The three fields are denormalised onto `jobs` and `outputs` (§7) so the
gallery can filter by them; the sidecar stays the source of truth and
`reindex` rebuilds them from it.

`template` is the template the panel was filled from when the job was
submitted (§4.8): its id, and its name at that moment, so an output still
says where it came from after the template is renamed or deleted. `null`
for a run that used none, and absent from sidecars written before the field
existed, which reads the same. Denormalised onto `jobs` and `outputs` as
`template_id` / `template_name` (§7), for `?template=`.

### 6.3 Why `rename()` and not copy
ComfyUI writes to `staging/` on the same filesystem; moving is a metadata
operation, so there is exactly one copy of every file. `staging/` is swept on
startup to remove leftovers from crashed jobs.

### 6.4 Reuse Parameters
Available on every output and every sample. Two actions:
- **Edit in Generate →** (load params) — opens the Generate view for
  `workflow.id` (latest version) and fills params by key; no job is created.
  Keys missing from the current manifest are shown as warnings; inputs are
  re-attached from the content-addressed store.
- **Rerun now ⟳** (rerun exact) — enqueues `api_graph` verbatim immediately
  (re-uploading inputs first) and stays on the current screen. Works even if
  the workflow no longer exists. Seed is kept.

---

## 7. Database

SQLite, WAL mode, `<appdata>/app.db`. The DB is a **derived index**: every
row about outputs, inputs, and samples can be rebuilt from files and sidecars
by `app reindex`. No foreign keys point at workflows; `workflow_id` /
`workflow_hash` on outputs are plain text used for filtering only.

```sql
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,            -- ULID
  prompt_id TEXT,                 -- ComfyUI id
  workflow_id TEXT, workflow_hash TEXT,
  status TEXT NOT NULL,           -- queued|running|done|failed|cancelled
  params_json TEXT NOT NULL,
  api_graph_json TEXT NOT NULL,   -- the rewritten graph that was queued (enables retry of failed jobs)
  progress_json TEXT,             -- {pct, eta_ms, node_id, node_label, node_index, node_total, step, max}
  error_json TEXT,
  origin_source TEXT,             -- ui | llm:<model-id>; NULL on rows older than §6.2's origin block
  origin_project TEXT, origin_note TEXT,
  created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
  template_id TEXT, template_name TEXT  -- the template it was made with (§4.8, §6.2); no FK
);

CREATE TABLE outputs (
  id TEXT PRIMARY KEY,            -- <jobid>-<n>
  job_id TEXT,                    -- no FK; index is rebuildable from sidecars
  path TEXT NOT NULL UNIQUE,      -- relative to <appdata>
  sidecar_path TEXT NOT NULL,
  kind TEXT NOT NULL,             -- image|video
  width INTEGER, height INTEGER, duration_ms INTEGER,
  sha256 TEXT,
  workflow_id TEXT, workflow_hash TEXT, family TEXT,
  prompt TEXT,                    -- denormalised for search
  params_json TEXT NOT NULL,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  template_id TEXT, template_name TEXT,  -- from the sidecar's `template` (§6.2); no FK, as for workflows
  pixel_hash TEXT                 -- PNG pixels, how a paste finds its parent (§9); '' = not a PNG; a cache of the file
);
CREATE INDEX outputs_created ON outputs(created_at DESC, id DESC);
CREATE INDEX outputs_workflow ON outputs(workflow_id, created_at DESC);
CREATE INDEX outputs_template ON outputs(template_id, created_at DESC);
CREATE INDEX outputs_pixels ON outputs(pixel_hash) WHERE pixel_hash <> '';
CREATE VIRTUAL TABLE outputs_fts USING fts5(prompt, notes, content='outputs', content_rowid='rowid');

CREATE TABLE models (
  hash TEXT PRIMARY KEY,          -- sha256 of file
  path TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,             -- checkpoint|lora|vae|controlnet|…
  size INTEGER NOT NULL, mtime INTEGER NOT NULL,
  display_name TEXT,              -- editable; NULL → basename(path) minus extension
  family TEXT,                    -- user- or civitai-derived
  civitai_json TEXT, tags_json TEXT,
  summary TEXT,                   -- one or two sentences: what this model is (§8.1)
  notes TEXT,                     -- annotations: what was learned using it (§8.1)
  strength_min REAL, strength_max REAL,  -- what a LoRA's sliders span; NULL → the -2..2 default
  thumb_path TEXT,                -- chosen sample's media, or NULL → most recent output → empty plate
  output_count INTEGER NOT NULL DEFAULT 0,  -- derived from output_models; maintained on insert/delete and by reindex
  last_used_at INTEGER,           -- derived: max(outputs.created_at) over output_models; same maintenance
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE output_models (      -- discoverability: what used what
  output_id TEXT NOT NULL, model_hash TEXT NOT NULL, role TEXT NOT NULL,
  PRIMARY KEY (output_id, model_hash, role)
);
CREATE INDEX output_models_model ON output_models(model_hash);

CREATE TABLE inputs (
  sha256 TEXT PRIMARY KEY,
  path TEXT NOT NULL, ext TEXT NOT NULL,
  kind TEXT NOT NULL,             -- image|mask|video
  width INTEGER, height INTEGER,
  original_name TEXT, derived_from_output TEXT,
  created_at INTEGER NOT NULL,
  pixel_hash TEXT                 -- PNG pixels, for finding the output it came from (§9); '' = not a PNG
);
CREATE TABLE output_inputs (
  output_id TEXT NOT NULL, input_sha256 TEXT NOT NULL, param_key TEXT NOT NULL,
  PRIMARY KEY (output_id, input_sha256, param_key)
);

CREATE TABLE samples (
  id TEXT PRIMARY KEY,
  model_hash TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE, sidecar_path TEXT NOT NULL,
  kind TEXT NOT NULL, source_url TEXT,
  params_json TEXT, created_at INTEGER NOT NULL,
  sha256 TEXT                     -- of the file; NULL until hashed (§8.3)
);
CREATE INDEX samples_model ON samples(model_hash);
-- The same bytes are one sample of a model, however they arrived (§8.3).
CREATE UNIQUE INDEX samples_content ON samples(model_hash, sha256)
  WHERE sha256 IS NOT NULL;

CREATE TABLE node_timings (       -- for progress estimation
  workflow_hash TEXT NOT NULL, node_id TEXT NOT NULL,
  ewma_ms REAL NOT NULL, samples INTEGER NOT NULL,
  PRIMARY KEY (workflow_hash, node_id)
);

CREATE TABLE file_migrations (    -- one-off work on media files, by name (§3.2)
  name TEXT PRIMARY KEY, done_at INTEGER NOT NULL
);
```

Model hashing runs in a background worker; a model is re-hashed only if
`path+size+mtime` changed. Until hashed, a model is identified by path.

### 7.1 Telemetry database

Health reporting lives in its own file, `<appdata>/telemetry.db`, opened with
the same options and pragmas as `app.db` and migrated on its own
`user_version` chain. It is **not** part of the derived index: nothing
reconstructs it, `reindex` does not touch it, and deleting the file costs
history and nothing else. Keeping it separate means a write on every API
request never contends with the WAL the generation loop is using, and the log
can be truncated without touching anything the app needs to run.

Every report is one shape — a number at a point in time, plus the dimensions
that report can be filtered by — so one table holds all of them. The
dimension columns are sparse: each report fills in only its own, and the
raw entry the UI's sidebar shows is kept verbatim in `data_json`.

```sql
CREATE TABLE entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  report TEXT NOT NULL,        -- api_requests|output_size|model_size|memory|telemetry_size
  at INTEGER NOT NULL,         -- epoch ms, when the thing happened
  value REAL NOT NULL,         -- what the graph plots: ms for durations, bytes for sizes
  label TEXT,                  -- the row's name: the path, the output id, the model
  method TEXT,                 -- api_requests
  route TEXT,                  -- api_requests: the route pattern, not the path
  status INTEGER,              -- api_requests
  family TEXT,                 -- output_size, model_size
  model_class TEXT,            -- model_size: diffusion|lora|vae|…
  change TEXT,                 -- model_size: added|deleted
  series TEXT,                 -- memory: vram|ram — one report, two lines
  data_json TEXT NOT NULL      -- the raw entry, verbatim, for the sidebar
);
CREATE INDEX entries_report_at ON entries(report, at DESC, id DESC);

CREATE TABLE model_sizes (     -- what the last model pass saw, so the next one can diff
  path TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  model_class TEXT NOT NULL,
  family TEXT,
  kind TEXT NOT NULL,
  display_name TEXT NOT NULL
);
```

The five reports, and what makes an entry:

| report           | title                | value          | shape  | filters                             | recorded                                                                                |
| ---------------- | -------------------- | -------------- | ------ | ----------------------------------- | --------------------------------------------------------------------------------------- |
| `api_requests`   | API Request Duration | duration in ms | events | method, route, status, min duration | every routed `/api/*` request, once it has answered                                      |
| `output_size`    | Output Size          | bytes          | total  | family                              | one entry per output file a job produced                                                 |
| `model_size`     | Model Size           | bytes          | total  | model class, family                 | one entry per model added or removed, per scan — startup and every Rescan                |
| `memory`         | Memory Usage         | bytes in use   | gauge  | none                                | at the start of a generation, every 10s while one is running, and when it finishes       |
| `telemetry_size` | Telemetry Log Size   | bytes          | gauge  | none                                | every insert into this database **except** its own (§7.1 would otherwise not terminate)  |

**The shape is what an entry *is*, and it decides how the graph reads.**

- **`events`** — something happened, and the value is how it went. Where there
  are no entries, nothing happened, and the line says so: it returns to the
  floor across an idle stretch rather than stepping over an hour of quiet as
  though it were one long request. "Idle" is measured against the report's own
  rhythm — a gap several times the usual one — so a report that only ever
  fires twice an hour is not perforated for it (§11.2).
- **`gauge`** — a level, sampled. A gap is the app not looking, not the level
  falling to nothing, so the line carries straight across it.
- **`total`** — a change: bytes arriving or leaving. The graph plots the
  running total, because the question is what those changes come to: how much
  disk the outputs take, how much the model folders hold. A `deleted` entry
  subtracts, so a model that is removed takes its bytes back out of the line,
  and a model whose file was replaced is recorded as both a deletion and an
  addition so the total moves by the difference rather than counting the file
  twice. The running total is accumulated in SQL rather than in the browser,
  so a series that hits the cap starts at the height the dropped entries left
  it at instead of at zero.

The table underneath is the entries either way: one row each, because *which*
request, output or model is exactly what a table is for — and for the two
reports whose rows are a thing this app can show, the row is a link to it
(§11.2).

**A report may draw more than one line.** `memory` records VRAM and RAM at the
same instant, as two entries that share a timestamp and differ in `series`.
Two lines always carry a legend, and the two colours are assigned in a fixed
order from `--series-1` / `--series-2` (§11.5) — never cycled, never
re-assigned when one line has no data yet.

Four of those are worth spelling out:

- **`api_requests` records the route pattern**, `/api/outputs/:id`, not the
  path it matched. The pattern is a closed set, so the url filter is a list to
  pick from rather than free text, and one output's id cannot crowd out the
  rest. The path the client asked for is in `data_json`. Requests to
  `/api/telemetry/*` are not recorded: looking at the report would otherwise
  be most of what the report shows.
- **`model_size` entries are changes, not an inventory.** Each pass diffs what
  is on disk against `model_sizes`, writes an `added` or `deleted` entry per
  difference, and replaces the table. A rescan that finds nothing new writes
  nothing. Hidden models (§8.1) are diffed too: hiding one is a decision about
  the pickers, not about the disk.
- **`output_size` can be given the history it predates.** Every output in
  `outputs` is an entry that was never written, and the row plus the file on
  disk is all it takes to write it now — stamped with the output's own
  `created_at`, so the line climbs where the generations happened rather than
  all at once at boot. It runs in the background on every launch and is a
  diff, not a one-shot: an output already in the report is skipped, so it is
  safe to repeat and also picks up whatever `reindex` found. An output whose
  file is gone is left alone; a report of sizes does not guess at one. This
  makes the report's history as good as `app.db`'s, which is the most that
  can be said of it.
- **`memory` needs both halves of a pair.** "In use" is the total minus the
  free bytes, so a machine that reports one without the other gets no line
  rather than a row of nulls — and a machine that reports RAM but no VRAM
  still gets its RAM line.
- **`telemetry_size` reads `page_count * page_size`** rather than stat-ing the
  file, so the insert that triggers it stays in-process. `data_json` carries
  the report that caused it and the row count.

No report is rolled up, downsampled or expired: a point is a point, the graph
asks for all of them for all time, and the table pages through them with the
same keyset cursor the gallery uses.

---

## 8. Models, LoRAs, samples

### 8.1 Model library
- Scans configured folders (read-only) on startup and on demand (Rescan).
  Scan and background-hash progress are pushed on `/ws` as `rescan_progress`
  and `hashing_progress` events and shown in the queue strip's status area:
  `{running, folders_done, folders_total, models}` and
  `{running, done, total, current, bytes_done, bytes_total}`, where `done` and
  `total` count the files queued for this pass and `current` is the model's
  name. Both are pushed, never polled.
- A model appears in pickers as soon as it is scanned, identified by `path`.
  The hash is a streamed sha256 of the whole file, so the pass is bounded by
  read speed and a folder of multi-gigabyte checkpoints takes minutes. The
  queue is therefore **smallest first**: a hundred LoRAs behind ten
  checkpoints would otherwise gain no identity until the checkpoints were
  done, and nothing about a model needs its hash to be usable.
  Its `models` row (keyed by `hash`) exists only once the background hasher
  has finished it; until then display name, family, notes, tags and thumbnail
  cannot be edited and the UI shows a `hashing` state. At job completion,
  `output_models` rows are written for every model whose hash is known. When a
  model finishes hashing, a backfill pass inserts `output_models` rows for
  existing outputs whose sidecar `models[].name` matches and whose `hash` is
  `null`; the sidecar is not rewritten. `reindex` applies the same name-based
  resolution for sidecars with `hash: null`.
- **What a model is pictured by**: a thumbnail chosen by hand on its page
  always wins — "Set as thumbnail" is a decision, not a preference. Failing
  that it is whichever of its **first sample** or its **latest generation**
  `ui.model_thumbnail` asks for, with the other as the fallback so a model
  with only one of the two is still not an empty plate. The setting is in
  `config.yaml` and on the Settings page, and it applies everywhere a model
  is pictured.
- **Summary and notes are two different things.** The **summary** is one
  or two sentences saying what the model *is* — "Painterly watercolour
  washes for SDXL; strongest on landscapes" — short enough to read in a
  listing, where it is shown beside the name, and capped at 300 characters
  so it stays that way. The **notes** are annotations:
  what was learned by using it — "above 0.9 it bleeds into faces; pair with
  a low CFG" — open-ended and kept for whoever picks it up next. Both are
  the owner's alone: an import never writes either, and both can be written
  over the MCP bridge (`set_model_summary`, `set_model_notes`,
  DESIGN-AGENT-LOOP §5.1) as well as on the model page.
- Each model has: thumbnail (as above), family, summary, notes,
  tags, optional Civitai metadata (fetched by hash **only when the user
  clicks "Fetch info"**; never automatic). All of this lives in
  `models-meta/<hash>/` and the DB — nothing beside the safetensors.
- **Families are a hardcoded list** in the app — `flux`, `sdxl`, `anima`,
  `ltx`, `z-image`, `wan2`, `qwen-image`, `sd15` — served by
  `GET /api/families` with counts; there is no
  family CRUD and the app attaches no behaviour to a family, it is only the
  matching key between a workflow's `family` and a model's. A family can
  exist with no workflow behind it: filing the models is worth doing before
  there is anything to run them in. A model's family
  is inferred from Civitai `baseModel` when available (mapped onto the
  list), else read from the file itself (§6), else taken from the folder it
  is in where that folder holds one family only (`breezetts2/` is
  `breeze-tts`: its weights drive no picker, so nothing reads their headers,
  but the speech workflows and their builds still belong together), else set
  by the user from the same list, else `unset`. A model can also be **hidden**: kept out of the
  Generate pickers while still listed on Models behind its own filter, for
  the files you cannot identify and might want to delete later.
  `ui.hidden_families` hides a whole architecture the same way — gone from
  the family chips and from every family picker, and every model filed as it
  reads as hidden. It never touches the per-model flag, so turning a family
  back on brings its models back exactly as they were. A probe
  answer records **which detector produced it**, and a scan re-reads any header an older one answered for: a family
  added in a later build otherwise never reached a model already on disk —
  the file had not changed, so no rescan ever looked at it again, and adding
  one did nothing for the people who had those models. `wan2` is one family and not two: ComfyUI builds
  Wan 2.1 and 2.2 from the same config off the same key, so the files do not
  draw the line. Pickers
  filter by family; unfiltered view is one click away.
- **The family is set from the same control everywhere** — the model page,
  a card in the grid, and the Family column of the table — a chip that opens
  a searchable list. It is positioned in viewport coordinates rather than
  absolutely inside its trigger: a card and a table cell both clip their own
  overflow, which swallowed the list whole.
- **A file is identified by its path, a model by its content.** `models` is
  keyed by the sha256, so two identical files at two paths are one model
  there and only one of them is named on the row; `model_files` records what
  each *file* hashed to, which is what the re-hash decision reads. Without
  it the losing path had no row at all — which is what "still hashing" means
  — so it was queued again on every single rescan, for ever, and the count
  never reached zero.

  **Identical files are one model, in every listing and in every run.**
  `GET /api/models` returns one entry per hash, not one per file: two copies
  of a LoRA used to be two rows in the picker under two names, and which file
  a run loaded depended on which row was clicked. The entry is the file the
  `models` row names — its **canonical path** — and `files` lists every copy
  on disk with that content, the canonical one first; `model_files` is where
  they are recorded. The canonical path is stable: a second copy hashed later
  leaves the row naming the first, rather than the row following whichever
  copy was read last. It moves only when it has to — the file is gone at the
  next scan, or it was rewritten into something else — and then to the first
  remaining copy by path, keeping the name, notes and everything else on the
  row; a model is dropped only when no copy is left. A request for a path
  that is one of a model's copies (`GET /api/models/path:…`) answers with the
  model.

  **Generation always uses the canonical file.** A submit that names any
  copy — a template saved before the copies were collapsed, an agent that
  passed the other name — has the name swapped for the canonical one before
  the graph is built, so the job, its sidecar and the graph ComfyUI loads all
  name the one file. A name is relative to its folder and a loader sees only
  the folders of its own kind, so the swap, and a `?kind=` listing, stay
  within the kind the pick came from: a copy in another kind's folder is
  never handed to a loader that cannot see it.

  Keys in the UI follow what a row means: a picker writes a model's **name**
  into the workflow, so it lists one row per name (`byChoice`); the gallery's
  filter is a **hash**, so it lists one per model (`byModel`). With the list
  collapsed both are one row per model, but a file still unhashed has only
  its path, so they stay. The model page lists the other copies under the
  canonical file's name, each with its own Copy path.
- **Hashing progress counts the pass that is running**, not every pass since
  launch. Carrying the totals forward made each rescan report a window onto
  nothing — "74/86", the tail of the last pass plus the head of this one.
  A file the hasher **cannot read** gets no `models` row, and a model with no
  row is "hashing", so one unreadable file wore that badge for ever and said
  nothing about why; it now reads `unreadable` and carries the error.
- **Display name** is editable and separate from the filename. It renders
  everywhere a model is named: model page header and breadcrumb, Models grid
  cards, LoRA/checkpoint pickers, Gallery table MODELS chips, and viewer
  metadata model links. Unset, it falls back to the filename minus extension.
  The **filename is immutable** and appears on the model page metadata line,
  and (amended) in Generate's LoRA picker on the small grey line under the
  title, beside the outputs and last use — two LoRAs can share a title. The
  workflow page's panel preview names them by title alone. Sidecars keep recording filename + hash, so renames never affect
  reproduction. Display names may collide; the hash is the identity.
- A LoRA carries the ends of its own strength sliders, `strength_min` and
  `strength_max`, typed on its model page — only whoever trained or
  downloaded it knows how far it wants to be pushed. Unset means the default
  range of -2 to 2, which is wider than the ±1 most LoRAs want and leaves
  room for the ones that do not. A row added from the picker starts at 1.
- Model page = header (thumb, display name, family, size, full sha256, tags,
  notes, Civitai link, filename + folder with Copy path) + **Samples** strip +
  the standard gallery filtered to `output_models.model_hash = ?`. Header
  fields are edit-in-place (blur commits, esc reverts). **Rescan** (amended)
  sits at the right of the breadcrumb row, full size, on every model page —
  hashed or not, file missing or not — and on the page for a model that
  could not be loaded; it reloads that page once the rescan and its imports
  are done. A component test holds it there: it was lost twice from a row
  of small buttons only some models show.

### 8.2 Model switching
Solved by construction: a workflow bakes in its checkpoint and its defaults.
Choosing a model = choosing a workflow. A workflow may expose a `checkpoint`
param restricted to its family for "same pipeline, different finetune."

### 8.3 Samples
Sample media for a model that did not necessarily come from this app (e.g.
Civitai). Stored in `samples/<model_hash>/` with a sidecar in the same schema
as outputs so **Reuse Parameters works on samples**.

Import paths:
- Drop a file onto the model page.
- Paste a Civitai image/model URL (fetches images and their generation data).
- "Promote to sample" on any output: the models popover (§11.3) lists the
  models that output used, checkpoint then LoRAs, multi-select; one sample
  is created per checked model (hardlink + sidecar copy).
- `forge mcp`'s `add_model_sample`: an agent does the first or the third of
  these through the same routes, for one model at a time. It refuses an
  output that did not use the model, which the popover never offers.

What a file is comes from its bytes, never its name: PNG, JPEG, WebP, GIF or
AVIF, or an MP4, QuickTime or Matroska/WebM video. Sound is refused, and so is
HEIC, which browsers cannot show.

**One file, one sample** (amended). A sample's file is hashed (sha256) when it
is written, and a model never has two samples of the same bytes, whichever
way they arrived: an imported batch listing an image the model already has —
under the same link or another one, in this batch or an earlier — skips it
(or, told to overwrite samples, replaces it; DESIGN-MODEL-IMPORT §7.2); a file
dropped again answers `200` with the sample it already is; promoting an
output again gives back the samples it already made. Different models may
each have the same picture. Samples written before this (migration 12) are
hashed in the background at boot and before each ingest; two that turn out to
be the same file of one model are merged into the earlier, and a thumbnail
that was the later moves to it. The checksum is derived from the file, so it
is not in the sidecar, and it is not on the API.

Imported generation data (A1111-style infotext or Civitai `meta`) is **not
mapped in v1**. It is parsed only enough to be stored as `raw` in the sample's
sidecar (`params` empty, `workflow` null) and shown read-only on the sample so
the prompt/seed/settings are visible next to the image. Samples imported this
way do not offer Edit in Generate; samples promoted from the app's own
outputs carry a full sidecar and behave like any output. Mapping `raw` onto
a workflow's params is a later phase.

Where `raw` comes from: `forge models --download-samples` (Civitai's `meta`
for each image, DESIGN-MODEL-IMPORT §5.3), and a file dropped on the model
page whose own bytes carry settings (A1111 infotext, SwarmUI, ComfyUI, or one
of this app's PNGs). The sample view on the API carries `raw: {format,
fields}` — read from the sidecar, never from a column, so a sample imported
before the parser improved is read with today's parser — and the sample
viewer shows it, or a promotion's params, beside the picture: prompt and
negative with a copy button,
the checkpoint and LoRAs (linked to their page here when the library has
them, to Civitai otherwise), and the settings.

**`generation`: one shape for every sample.** Beside `raw` the sample view
carries what made the picture in the same fields whether it is a promotion,
an import or a file, and it is what `forge mcp` hands an agent:

```json
"generation": {
  "from": "forgeui-sidecar",
  "workflow": { "id": "sd15", "name": "SD 1.5" },
  "prompt": "…", "negative_prompt": "…", "seed": 7, "steps": 20, "cfg": 7,
  "sampler": "euler", "scheduler": "normal", "denoise": 1,
  "width": 512, "height": 512, "model": "…safetensors", "model_hash": "…",
  "loras": [ { "name": "…safetensors", "weight": 0.6, "hash": "…" } ],
  "workflow_params": { "creativity": 0.4 }
}
```

A field nobody recorded is absent, and `generation` is null when none was.
`from` is `raw`'s format, or `forgeui-sidecar` for a promotion. `workflow`
and `workflow_params`, the params with no field of their own, are there only
for what this app made. Its prompt, seed and size come from the params and its
settings from the queued graph, which is what ran: a workflow can fix its
sampler there, or have a turbo switch that swaps the steps. A LoRA has
`weight_clip` only when the text encoder's weight differs.

**`forgeui_model`** stands beside `model`, and in each of the `loras`, when
the library has that model (`src/models/match.ts`): `{ id, name,
display_name, present, matched_by }`, found when the sample is read, so a
model downloaded later links too. `matched_by` is what found it:

- `hash`: a hash of the file. One of the whole file that matches nothing rules
  out a hashed file of the same name.
- `version`: Civitai's version id. The name only picks among that version's
  files; an id the library does not have links nothing.
- `name`: the file name, for want of the other two, with or without its
  extension and its folder. Two different folders are two models, and a name
  every trainer writes (`pytorch_lora_weights`, `model`) needs its folder.

Where two models fit, neither is linked. The viewer links the name to the
model's page. `forge mcp` gives the agent only its `name`, which is what a job
takes, and leaves it out when the file is gone; a match by name alone has
`forgeui_model_match: "name"` beside it, since that one is a guess.

**A ComfyUI graph is read by its links** (`src/media/comfy_graph.ts`): back
from the saved file to the last sampler, then to the text it encoded, the
LoRAs, the loader and the schedule. Where a link leads to something the
reader does not know, or the file could have come from either of two samplers,
the field is left out, never guessed. The LoRAs it could read are listed with
`loras_incomplete: true` when the way to the loader passes a node that may
have added others: a merge, a LoRA stack, or a LoRA node it cannot read.

**Older samples** are brought up to date once, in the background at boot
(`file_migrations`: `sample-generation-1`). One with no `raw` has its own file
read for settings; one with a `raw` has its fields read again from the stored
blob, and its file read too when they hold no prompt, seed or steps. Civitai's
`meta` can be as little as a size; it is then kept as `raw.meta` beside what
the file said, here and in `forge models`. Their sidecars are rewritten; the media is not touched.

---

## 9. Input media (image / mask / video params)

Content-addressed store so inputs reused across many generations are stored
once: `inputs/<sha256[0:2]>/<sha256>.<ext>`.

On submit:
1. Hash the file (uploaded, pasted, painted mask, or picked from gallery).
2. Write to the store if absent. If the source is an app output on the same
   filesystem, hardlink; record `derived_from_output`.
3. `POST /upload/image` to ComfyUI with filename `<sha256>.<ext>` and
   `overwrite=true` (safe: identical content), landing in `comfy-input/`.
4. Bind the param to `<sha256>.<ext>`.
5. Record `output_inputs` rows on completion.

`comfy-input/` is a cache: swept on startup; **Rerun now** re-uploads from
the store as needed. Inputs are ref-counted through `output_inputs`; an orphan
sweep removes unreferenced files (user-triggered, with a dry-run preview).

**What a param holds is `<sha256>.<ext>`**, not a bare hash and not a path.
That is both the store's address and the name ComfyUI knows the file by, so
one value answers every question anyone asks of it later: the panel finds the
thumbnail from it, the graph binds it verbatim, and the upload step finds what
to send by **matching the filename in the graph** rather than by walking the
manifest — which is the only thing that works for a rerun, where the frozen
graph has no manifest behind it any more and `comfy-input/` may have been
swept since. The upload happens before the job row exists: an input the store
has lost is as much a bad request as an empty prompt, and neither should leave
a failed job behind to explain itself.

**A mask is a PNG the size of its image**: white repaints, black keeps,
grey is in between. It is bound through `LoadImageMask` on the `red`
channel, which reads white as 1; the `alpha` channel would read it inverted
(transparent repaints), which is the convention nobody guesses right. It is
stored and uploaded like any other input, so a rerun, Reuse parameters and
the output's inputs carry it with no more machinery. **The submit refuses a
mask whose size is not its image's** (`mask: painted on a W×H picture, but
image is W×H`), because ComfyUI would stretch it over the picture without a
word and repaint somewhere other than where it was painted. The panel gets there
first: when the picture under a mask changes size, the mask is **cleared**,
with a note saying it was painted for a W×H picture — and it is only ever
drawn over a picture it is known to fit, never stretched while the sizes
load. *Amended:* it used to keep the mask and warn, and the thumbnail drew
it stretched over the new picture in the meantime. A same-size swap keeps
it: the strokes still land on pixels.

**A mask can also be drawn from shapes** (`POST /api/inputs/mask`). This is
for `forge mcp`, which has no brush. An agent used to make masks with
ImageMagick, and each step was easy to get wrong without any error: preview
pixels instead of the original's, white on transparent (which reads as keep
everything), a JPEG. It also needed a shell on the bridge's machine.

The body names the image the mask is for and a list of shapes:
`{image, shapes, start_from?, invert?}`.

- **`image`** is a stored input's value. The mask is drawn at that image's
  own recorded size, so it always fits.
- **Each shape** is `rect` or `ellipse` with `{x, y, w, h}`, the top-left
  corner and size of its box, or `polygon` with `points: [[x, y], …]` (at
  least three). Every number is a fraction of the image's width or height,
  from 0 to 1, so the same numbers mean the same place on a preview and on
  the original.
- **A shape paints white**, unless it has `erase: true`, which paints black.
  Shapes apply in order.
- **`start_from`** is an existing mask the shapes paint over: one painted in
  the editor, or an earlier drawn one. It must be the image's size, like any
  mask at submit (§9).
- **`invert`** swaps black and white after the shapes.

Edges are hard; the inpaint workflows' `grow` and `feather` soften them.
Anything out of range is refused rather than clipped, as a job's params
are (§4.3). The result is an 8-bit greyscale PNG, stored like any other
input. The answer is the input's view plus `coverage`, the share of the
picture the mask repaints (0 to 1), which catches a mask that came out
empty or covering everything.

**A mask can be seen over its image**: `GET /api/inputs/:sha256/overlay
?on=<image>&max_edge=` draws the mask tinted red over the picture, scaled
to fit `max_edge` (default 768), as a PNG. This is how an agent checks a
mask before spending a round on it. The editor's tint is drawn in the
browser; this is the same idea for something that only sees images. A
picture that is not a PNG is decoded with ffmpeg, so without it only PNGs
can be shown this way. A mask whose size is not its image's is refused with
the submit's message.

The extension and the recorded dimensions come from the **first bytes of the
file**, never from its name or the browser's `Content-Type`. A `.png` that is
really a JPEG otherwise fails inside ComfyUI's load step, well past the point
where anything useful can be said about it. PNG, JPEG and WebP only.

*Amended:* audio (DESIGN-AUDIO §4.3) and **video** are taken the same way.
A video is MP4, MOV, WebM or MKV, told by its container: MP4 and MOV are
ISO-BMFF like an m4a, so the `ftyp` brand decides (`M4A `/`M4B ` are sound,
`qt  ` is QuickTime, anything else is MP4), and Matroska is WebM when its
DocType says so. A video's frame size is not in its first bytes in any form
worth parsing, so it and the duration come from ffprobe once the file is on
disk, and are null on a machine without ffmpeg. A `video` param shows the
clip as a player; a dragged video result is adopted, as an image is.

**Where an input came from** (`derived_from_output`) is what the lineage
view walks (§11.2), and it is found three ways, first match wins:

1. **Adopted**: the input was one of the app's outputs by id — a dragged
   tile, Reuse image (§10).
2. **The same file**: an uploaded or dropped file whose bytes hash to an
   output's `sha256` — a render saved to disk and dragged back in.
3. **The same picture**: a PNG whose decoded pixels hash to an output's
   `pixel_hash` — sha256 over `"<w>x<h>\n"` and the pixels as 8-bit RGBA.
   This is the paste: a browser copies the *picture*, not the file, and
   re-encodes it on the way to the clipboard, so its bytes match nothing
   while every pixel matches the output it came from. Only PNG is decoded;
   the outputs are PNGs and so is what a clipboard holds.

Several outputs can share a picture — a rerun of one seed makes the same
pixels again — and the parent is the **earliest** surviving one, which is
the one the others repeat. A match is never invented: no hash, no parent.

Both hashes are of the media itself, so they are a cache rather than a
record: `reindex` recomputes them from the files, and they are not written
into the sidecar. `outputs.pixel_hash` and `inputs.pixel_hash` (migration
14) fill in on completion and on upload; what was made or attached before
them is hashed once in the background after boot, outputs first, and every
input with no parent yet is then matched — so the pastes that lost their
history before this find it again.

The "edit this image" vs. "use as inspiration" distinction is not a storage
concept — it is which workflow the image is sent to and a `denoise`/`strength`
param on the img2img-style workflows.

---

## 10. Image-to-image, upscale, and editing

No new architecture: img2img, upscale and (later) editing are all workflows
with an `image` param.
- Every image workflow has an **img2img sibling** (§4.6): `krea2-img2img`
  and one each for sd15, Illustrious, Anima, Z-Image and Flux.2 Klein.
  *Amended:* these were the `<id>-upscale` workflows. An upscale is an
  img2img run at `scale` 2 and a low `creativity`, so the graphs became
  general img2img workflows (scale 1, creativity 0.5 by default) and the
  upscale became a **bundled template** on each (§4.8). LTX-2.3 has none:
  it writes a video, and none of these graphs take one.
  Editing workflows (Kontext /
  Qwen-Image-Edit / Klein-edit / inpaint) are the same shape — `image`
  (+ optional `mask`) + `prompt` — and are added as user workflows later.
- **Reuse image** on every image output opens a menu of everything that
  takes a picture: each runnable workflow with an `image` param, with its
  templates (§4.8) under it as smaller rows — the Generate picker's own
  shape. Workflows of the **output's family come first**, then the rest by
  family and name, so an output's img2img, inpaint and Upscale 2× are at
  the top and nothing else is out of reach. Choosing one opens Generate on
  it with:
  - the picture **adopted** into its first `image` param (§9) — hard-linked,
    never re-uploaded, so the lineage holds;
  - the run's **words**: every `text` param the two share by key, so the
    prompt comes along without a copy and paste;
  - within the **same family** only, the rest of the run's params the
    workflow shares (seed, LoRAs, sampler…): another family's LoRAs are not
    LoRAs this model can load;
  - a template's values over all of that, and its asks still asked;
  - any `mask` empty: it was painted for some other picture, if any.

  *Amended:* this replaces **Upscale image** and the **Use image in
  workflow** that never landed. Upscale was one way to reuse a picture with
  its own button, and the common next step — inpaint what came out — had
  none: it was copy the picture, paste it, then copy and paste the prompt.
  An upscale is now the **Upscale 2×** row under its family's img2img
  workflow, one click further, and every other use is one click at all.
  Image outputs only — none of these graphs take a video.

  *Amended:* it was first its own workflow, so that the numbers that make it
  an upscale — `scale` **2**, `creativity` **0.2** — were the workflow's own
  params rather than values preset by the client, visible and adjustable
  before generating, and changeable by saving a copy. A template keeps all of
  that: the values land in the panel as ordinary values, and a user who wants
  a different upscale edits the template (which makes a user copy) instead
  of keeping a second copy of the whole graph in step with the first. Size is
  relative (`ImageScaleBy`) rather than absolute, so the result follows
  whatever was handed in and there is no source resolution to read off and
  snap.

  **`creativity` is a slice of the model's own schedule, not `KSampler`'s
  `denoise`.** This shipped bound to `denoise` first, and the results were
  grainy and full of invented detail. ComfyUI's `denoise` builds a schedule
  of `int(steps/denoise)` steps and keeps the tail
  (`comfy/samplers.py`, `KSampler.set_steps`), which does two unwanted
  things: the model walks a step spacing it was never distilled for — fatal
  for an 8-step turbo model — and the step *count* never falls as the
  strength does, so a gentle setting still gets eight full steps to redraw
  in. SwarmUI never uses `denoise` for this; every "how much may this
  change" control it has, refiner and init-image alike, is
  `start_at_step = round(steps * (1 - x))` on the model's own schedule.
  The workflow does the same with `BasicScheduler` → `SplitSigmasDenoise` →
  `SamplerCustomAdvanced`, which is that arithmetic exactly. On Krea 2 at 8
  steps the old binding started at sigma 0.434 with 8 steps; the new one at
  0.2 starts at 0.277 with 2. `tests/unit/upscale_schedule_test.ts` pins it.

  **Scaling can use a real upscale model.** `use_upscale_model` (a `switch`
  bind, §4.4) sends the picture through `UpscaleModelLoader` →
  `ImageUpscaleWithModel` instead of a pixel filter, then `model_scale`
  brings the model's own factor back to the `scale` asked for — 0.5 turns a
  4× model into a 2× upscale. Lanczos hands the sampler a blur and every
  detail in the result is invented; an upscale model hands it real edges, so
  less is. Off by default, because it needs a file in `upscale_models/`;
  SwarmUI's default is `pixel-lanczos` too.

  Prompt, seed and LoRAs are prefilled from the source output's sidecar,
  **narrowed to the keys the img2img workflow actually exposes**, under the
  template's values — the
  "ignored: …" warning `editWith` shows is right when a workflow changed
  under a saved run and noise on every upscale. Mechanically identical to
  "use in workflow": the input is hashed into the content-addressed store and
  `derived_from_output` recorded. An upscale is an ordinary derived output,
  not a special case. Resolution is client-side: `GET /api/templates` carries
  each template's `action` and its workflow's `family`, `GET /api/outputs/:id`
  the output's family and kind; the client picks the template,
  `POST /api/inputs` adopts the output, and the panel is filled. No
  upscale-specific route.
- **The size follows the picture.** A workflow that has both an `image` and a
  `size` sets the size from what was just attached: the picture's own shape
  and its own pixels, snapped to the model's grid because that is the only
  size it can actually make, and clamped to a stated min/max. Nothing else —
  not the workflow's own resolution, however far past it the picture is. An
  upscaled frame handed in on purpose is the whole point of handing it in,
  and bringing it down would be overruling a decision already made. It is
  announced in a toast, and the size row still overrules it: this saves you
  saying the same thing twice, it does not take the say away. A workflow with
  no `size` — every img2img workflow, which states a `scale` — is untouched.
- **An `image` param takes a picture four ways**: the file picker, a drop, a
  paste, and a result dragged straight out of the grid — or out of the open
  viewer, which carries the same output id a tile does. Pasting claims the
  zone the pointer is **over** as well as the one with focus — focus alone
  meant clicking (which opens the file dialog) and pressing Escape to get
  back out of it, for something the pointer was already resting on. Anything
  being typed into wins outright, so a screenshot pasted into the prompt box
  is a prompt. A dragged tile carries its **output id**, not its bytes: the
  drop adopts the file the app already wrote rather than uploading a copy of
  it back to itself (§9).
- **The mask editor.** A `mask` param sits under its image as the picture
  with the mask tinted over it, and a **Paint mask** button (**Edit mask**
  once there is one; disabled, saying why, until the image is attached).
  It opens a full-window overlay with the image as large as the window
  allows and the mask over it in the accent colour, and only these tools:
  - **Brush** and **Eraser**, round, with one **size** in the image's own
    pixels (a slider, and `brush_smaller` / `brush_larger`, §11.4); the
    outline of the brush follows the pointer, so its size is never a guess;
  - **Invert**, **Clear**, **Undo** and **Redo** (`undo` / `redo`, §11.4;
    every stroke, invert and clear is one step);
  - **Hide mask**, a toggle, to see the picture underneath;
  - **Tint / White**, how the mask is drawn: the accent at half strength,
    which lets the picture show through, or **solid white**, which does
    not and reads at a glance on a small or busy picture where the tint
    blurs into it. The choice is `ui.mask_view` (`tint` | `white`) in
    `config.yaml`, kept like the other view choices, and the panel's
    thumbnail of the mask follows it.

  **Done** writes the PNG (§9) and sets the param; **Cancel** and `close`
  leave it as it was. A mask with nothing painted on it is no mask: Done
  clears the param rather than uploading a black square. Reopening an
  existing mask paints on top of it.

  *Not SwarmUI's editor.* That one is a layered image editor — layers,
  colour brushes, selections, move — because it edits pictures; this one
  only says *where*. Brush hardness is left out on purpose: how soft the
  edge is belongs to the workflow, as `grow` and `feather` params (§4.6),
  so the same rough mask can be tried at several softnesses, and anything
  that sends a mask without painting it — `forge mcp` — gets the same
  knobs.
- Provenance chain via `derived_from_output` gives a "lineage" view.

---

## 11. UI

### 11.1 Global layout
Left nav rail, with Lucide icons: **Generate** `pencil-sparkles`,
**Gallery** `images`, **Models** `brain`, **Workflows** `workflow`,
**Templates** `layout-template`,
**ComfyUI** `server`, **Telemetry** `activity`, **Settings** `settings`. The rail is a **56px icon
rail by default**,
collapsible to 196px labelled; the state persists. There are no keyboard
shortcuts for switching screens. A persistent **queue strip** pinned to the bottom shows the running
job (one detailed chip with progress), collapsed count chips per workflow for
queued jobs, and connection + VRAM state at the right, on every screen. It
has an idle form rather than disappearing, and collapses to a 6px bar. Queue
state lives **only** here — no screen duplicates it. The strip offers only
*Clear queue* and cancel of the running job; cancelling an individual queued
job is done from its placeholder on the Generate page, and the running job
can be cancelled from its progress card there too.

Every media list (Generate session, Gallery, Models) shares one **tiles /
table toggle** — small tiles, large tiles, table — stored per screen.

### 11.2 Screens

**Generate**
- Workflow selector sits **inside the param panel**, at the top, as a card
  (thumb of last output, name, family/kind badges, last run). Clicking it
  opens a picker grouped by family and kind. *Amended:* each workflow's
  templates (§4.8) are listed under it, inside its family group, as
  smaller indented rows, each with the last picture it made as its
  thumbnail (its workflow's until it has made one); choosing one applies it, and the card names the
  template beside the workflow. *Amended again:* the picker is a **dialog** over the whole screen, not a
  popover off the card. With thirty-odd workflows and their templates a
  326px list was a long scroll, so it opens on a search box (regex ok,
  matching name, family, kind, param keys and template names; a template
  that matches shows under its workflow) and gives each row room for what
  tells two workflows apart: its last picture, the outputs it has made, and
  the checkpoints and LoRAs of its family on disk (`output_count` and
  `models` on `GET /api/workflows`, §12), beside the family and kind badges
  and when it last ran. Arrow keys and Enter choose, Escape closes.
- Param panel rendered from the manifest: required params first, then
  optional, then each **section** the manifest lists (§4.2), then a
  collapsed **Advanced** section. A section's head is its label, the keys
  inside it and a problem badge when one of them needs attention — the same
  head Advanced has, because it is the same kind of thing with a name. A PARAMETERS header row
  carries **Reset to defaults**. Sticky **Generate** button (one click = one job).
  Seed row has 🎲 and 🔒.
- Selecting a workflow populates the panel with the params from the **most
  recent job for that `workflow_id`** (a SQLite lookup on `jobs`), falling
  back to manifest defaults for a never-run workflow or for keys the last job
  lacks; keys the current manifest no longer has are ignored. Seed comes back
  as random unless 🔒 was on. Inputs are re-attached from the content-addressed
  store. A **Reset to defaults** button restores manifest defaults for
  every param except `text` params and attached inputs — what the user
  authored is kept. No separate "sticky defaults" storage exists — the job
  history *is* it.
- Right side: **live results** — the same gallery component, filtered to
  "this session's jobs," with in-progress cards showing percent/ETA/current
  node and streaming previews (ComfyUI binary preview frames). Failed cards
  keep their slot with the error inline plus Retry / Edit in Generate / Copy
  error. **A session is one run of the app**: `GET /api/system/status`
  carries `started_at`, and the header reads `N jobs · since 14:32` so the
  boundary is visible rather than guessed at. A browser reload is the same
  session and a restart is a new one — it used to mean "the last forty jobs
  in the database", which left the previous run's pictures on screen under a
  heading that said they were new. Everything ever made is on Gallery, which
  is where the empty state points. The filmstrip under an open result shows
  **every job still in flight**, the running one and the queue behind it, not
  the running one alone. Queue positions count from the job that runs next:
  ComfyUI runs oldest-first while every list in the UI reads newest-first.
- The viewer's actions are **Reuse parameters**, **Generate again**, **Save
  as sample** and Delete. Reuse parameters fills the panel and leaves the
  view alone — it used to drop back to the grid, taking away the thing you
  were setting the next run up from. The chip over the media reads **latest**
  while it is following (a label: nothing happens when clicked, so nothing
  lights up under the pointer) and **jump to latest** when it is not, which
  is the way back.
- **Focused output view**: clicking a result keeps the params panel left
  (360px) and puts the output in the centre, using **the same viewer layout
  as Gallery**: a metadata sidebar on the right (actions, created, duration,
  params, FILES, inputs, lineage) and a filmstrip along the bottom that
  walks the session's results. Both the sidebar and the filmstrip are
  **collapsible** (chevron on each; collapsed sidebar becomes a thin edge,
  collapsed filmstrip becomes a one-line count bar), and each open/closed
  state persists per screen. There is no separate session rail. Esc returns
  to the full-width grid. See §11.4 for follow-latest behaviour.
- **Metadata sidebar**: every row sits on its own raised plate, so the eye
  finds where the prompt stops and the next param starts without reading it.
  The label sits **above** its value rather than beside it: a label column
  took a fifth of a 306px sidebar away from the part worth reading.
  A model-valued param carries the link to its model page itself, and the
  roles below (unet / clip / vae / loras) list only what no param already
  named — the same LoRA is never shown twice. Each model is resolved by its
  filename, which is what a graph binds and what a sidecar records; a role
  cannot identify one, because a job with three LoRAs has three rows under
  the one `lora` role. **An image param is shown as the picture**, at its own
  shape and no taller than a row can afford: the value is a 64-character
  content hash (§9), which is true and no use to anybody reading it — the
  question an image param raises is *which* image. The name stays on the
  link's title, and the picture links to the file itself. Prompt and seed are
  `user-select: all`, so one click takes the whole value.
- **A LoRA row offers itself to the panel.** Each LoRA in the params carries
  a `+` that adds it to the workflow open in Generate **at the strength this
  run used** — the number that makes a LoRA worth anything is the one
  somebody already found for it, and it is sitting right there in the
  metadata, so it should not have to be read off and typed back in. Model
  and clip strengths stay apart when they differ. A LoRA the panel already
  lists is moved to the new strength rather than added a second time, which
  ComfyUI would apply twice. The `+` is dim rather than hidden — an offer
  nobody can see is not an offer — and it is absent when no workflow is open
  or the open one takes no LoRAs. Its title names the workflow, so it is
  unambiguous from the Gallery, where the panel is off screen.
- **No `dd` holds a value here**, which is why the rows are plain elements
  rather than a description list: Firefox's plain-text serialiser indents the
  contents of a `dd` by four spaces — on every line, blank ones included —
  whenever the selection spans the element, so a copied prompt arrived
  indented. It is the `dd` that does it, not the layout and not the nesting;
  a span inside one is indented too. `Selection.toString()` disagrees with
  what Ctrl+C produces, so only a clipboard round-trip settles it.
- Reuse Parameters lands here with the panel filled in.

**Gallery**
- One infinite, virtualized list (keyset pagination on `created_at, id`) in
  tiles or table form. Finished outputs only — no queue state here. Refresh
  restores exactly this view including scroll offset.
- **Day dividers** group both views by generation date (Today / Yesterday /
  date, with the day's count); headers stick while scrolling. The list endpoint
  returns flat rows; the client inserts dividers from `created_at` and
  fetches per-day counts lazily for the days on screen
  (`GET /api/outputs/days`), so counts may land a moment after the rows.
  No "n of total" position indicator in the viewer.
- Filters, all URL params: `workflow`, `kind` (image/video), `models`
  (multi-select over checkpoints *and* LoRAs, backed by `output_models`,
  selections always **AND**), `q` (prompt full-text), and `sort`
  (`newest` = `created_at desc`, default, or `oldest`). Nothing else is
  sortable — no workflow/model sort, no sortable table columns.
  There is no family filter (workflow implies it) and no date range (sort +
  day dividers cover it).
- Tile: square-cropped media with a 24–26px metadata strip (prompt excerpt,
  workflow badge). Table row: thumb, prompt, workflow, MODELS chips
  (checkpoint first, then LoRAs, `+n` overflow), SIZE (`1024×1024`; video
  `1216×704 · 0:05`), seed, DURATION (generation wall-clock, `31.4s`).
- **Viewer** replaces the browsing area (nav rail and queue strip stay):
  media centre with Fit / 1:1 and a size+zoom chip (video: transport bar),
  metadata sidebar right, filmstrip bottom that walks the same filtered set.
  Sidebar and filmstrip are collapsible, state persisted per screen; this is
  the one viewer component, shared with Generate's focused view. Esc returns
  the grid **to the offset it was left at**, not to the top; when the viewer
  was walked somewhere else first (← / → or a lineage node), the grid lands on
  that output instead. `?output=` is a real link: an output the current
  filters never loaded is fetched on its own rather than closing the viewer.
  Sidebar order: actions, then created (absolute + relative), duration,
  params, FILES, inputs, lineage. Checkpoint and LoRA rows are links to their
  model pages; shift-click filters the grid to them.
- Output actions, named for consequence: **Edit in Generate →** (navigates,
  fills the panel, no job), **Rerun now ⟳** (enqueues immediately, stays
  put), **Reuse image** (§10; *amended* from Use image in workflow and
  Upscale image), **Promote to sample**, **Delete**. No favorites in v1.
- **Delete** has no confirmation: the item disappears and an undo toast
  (~8s) restores it. Deleting from inside the viewer **steps to the next
  oldest** rather than dropping back to the grid — working through a batch
  means deleting the ones that did not come off, and losing the view each
  time makes the next delete a click and a scroll. It falls back to the newer
  one when the oldest goes, and only the last one left closes the viewer. The row is soft-deleted (`deleted_at`) at once; the
  media and sidecar are removed from disk only after the undo window
  closes. A deleted output that is the parent of others appears in their
  LINEAGE as an orphan marker ("?"), not a link; bytes hard-linked into
  `inputs/` stay while any child references them.
- **LINEAGE** is read-only metadata: parents above, children below, each
  node showing the id suffix and the family from that output's sidecar,
  "this" marking the current one. Clicking a node opens it.
- **A thumbnail is drawn by what the file is.** Every small picture of an
  output — a workflow's last run, a model's tile, a lineage node, a sample —
  goes through one component that picks `<video>` or `<img>`, from the `kind`
  where the caller has it and the extension where all it has is a URL. An
  `<img>` pointed at an mp4 draws the browser's broken-image outline, which
  is what every video workflow used to show. *Amended:* an image or video is
  drawn by its WebP thumbnail (§3.2) as a lazy `<img>`, never the full-size
  file and never a `<video>` that fetches a clip to show one frame — a
  Models page of two thousand LoRAs crawled on exactly that. Only when the
  thumbnail is missing does it fall back to the media: a video then is muted
  and seeks a fraction of a second in, because `preload="metadata"` alone
  leaves a black plate with no frame decoded. Gallery and Generate tiles use
  the thumbnail at the small tile size (a video tile takes it as its poster
  and loads the clip only on hover) and the full file at the large one. **A video output can be a model's
  thumbnail**: the query behind it excluded them, so a model that only makes
  videos had an empty plate for ever.
- **A video plays when it is opened**, and only one element plays at a time:
  the page's video and the fullscreen one both exist while fullscreen is up,
  so without pausing the one underneath a clip with sound played its audio
  twice, a frame apart. The position is handed across in both directions.
- **Identifiers**: an output's id is `<ulid>-<n>` and there is no
  secondary human id. Tiles, badges and lineage nodes show the last 5
  characters of the ULID plus index (`…ZM4T-0`); the viewer header shows
  the full id; FILES shows filenames.
- **FILES** block: absolute paths to media and sidecar, each copyable on
  click, left-truncated with `unicode-bidi: plaintext` (never
  `direction: rtl`).

**Models**
- Tabs: one per model **class** — Diffusion models / LoRAs / Text encoders /
  VAEs / other classes — not one per folder. The four folders that hold a
  model you can generate with (`checkpoints`, `Stable-Diffusion`,
  `diffusion_models`, `unet`, §8.2) are one tab, because looking through four
  of them for one model is four times the work. *Amended:* there is no row
  of folder chips under the tabs any more — nobody needed to narrow to one
  folder, and the search already matches a model's path under its folder and
  its filename. The family chips sit under the tabs. The toolbar (search,
  tags, Show hidden, sort, view, Rescan) is one row above both. Both views take the keyboard (§11.4): the tiles walk left
  and right, because an `auto-fill` grid has no column count to step by
  without measuring it, and the table walks up and down, one model to a
  line. Enter opens the highlight, Esc drops it. Both are URL params (`?class=`, `?family=`); `GET /api/models` still takes `kind`. Tiles or table
  of cards with
  thumbnail (chosen sample → most recent output → empty plate), display name,
  family badge (or an inline SET FAMILY control when unset), count of outputs
  (a link into the Gallery filtered to that hash). Search (same matcher as
  the API `q`) + a **tag picker** beside it + family filter including an
  "unset" chip. `q` reaches tags, but only mixed in with names and
  filenames, so `?tags=` is the way to ask for a tag and mean it: comma
  separated, all of them required, a URL param like every other filter. The
  picker lists the ten commonest with their counts and narrows as you type,
  because a text box could only be typed into blind. The model page uses the
  same picker to *edit* a model's tags — typing a name nothing matches offers
  to make it, which is where the first tag of a kind comes from — and each
  tag on that page is a link back to this screen filtered to it, on the tab
  that model is on. **Show hidden** swaps
  the list for the models kept out of the Generate pickers; it is one or the
  other, never both. Every count beside a tab or a chip follows the search,
  the tags and that switch — a count has to say what clicking it would give
  you. The row under the filters carries the total size on disk. No
  multi-select or bulk edits in v1; family is set from the same picker on the
  card, in the table's Family column, or on the model page.
- Model detail page as described in §8.1: header with Copy path, full sha256
  on its own line (`user-select: all`, no truncation, no button), **Hide**
  (out of the Generate inputs, still listed here — the same toggle the grid
  card carries), **Re-read this file** and lookups on **civitaiarchive** and **civitai** built from
  that sha256 — the one identifier that survives a rename or a refiling.
  Re-read is a debugging action: it reads the header and the hash again
  past both caches, which is the only way to correct a wrong cached answer,
  since the ordinary Rescan exists precisely to skip files that have not
  moved. Nothing is sent anywhere; the lookups are ordinary links.
  Continuing: edit-in-place
  display name / family combo / tags / notes; Samples strip (with import drop
  zone and Civitai URL field; "Set as thumbnail" on a sample's hover menu);
  filtered gallery beneath.

**Workflows**
- Table of workflows: a drag grip, thumb (most recent output), name (+ USER
  COPY badge),
  family, kind, PARAMS column listing exposed keys with advanced params
  counted not named, source (bundled/user), last used. **Dragging a row by
  its grip sets the order**, which `config.yaml` keeps as `ui.workflow_order`
  and the Generate picker follows — groups included, so a workflow dragged to
  the top is not left below every family whose name sorts earlier. The list
  holds only the ids that were moved: anything else follows by name, so a new
  workflow needs no list updating and a deleted one leaves no hole. The grip
  alone starts the drag, as on a LoRA row. Header actions:
  **Import .json**, **New in ComfyUI**. Row ⋯ menu: Open in ComfyUI,
  Duplicate, Reset to bundled (only when a user copy exists), Delete (user
  copies only — never shown on bundled rows).
- Detail: manifest editor (§4.7) as one table of every literal input in
  `api.json` — exposed rows full-width editable (key, label, type, default,
  advanced), unexposed rows collapsed to node · input · current value; a live
  panel preview on the right; **Auto-expose all**; Duplicate; "Open in
  ComfyUI" (embedded editor loads `workflow.ui.json`; its Save writes both
  json files and returns here); **Save manifest** (changes the workflow hash;
  existing outputs keep their own graph copy).

**Templates** (§4.8)
- Table of templates: name (+ USER COPY badge on one that shadows a bundled
  template), the workflow it fills (a link) and its family, what it **sets**
  (`scale 2 · creativity 0.2`, LoRAs by title), what it **asks** for, the
  action it serves, and source. A template with a problem — its workflow
  gone, a key the workflow no longer has — says so on its row.
- Selecting a row opens its page: name and description edited in place, and
  every param of its workflow with its state (set / ask / open) switchable
  and its set value shown. **Open in Generate** applies it; saving from
  there offers to update it, which is how a set value is changed. **Delete**
  removes a user template, or a user copy (bringing the bundled one back);
  never shown on a bundled template.

**ComfyUI**
- Full embedded ComfyUI UI (same-origin proxy, §4.1), as an escape hatch.
- When opened from Generate's header ("Edit this workflow in ComfyUI") or
  a Workflows row, the current workflow's `ui.json` is loaded and the
  **Save & return / Discard** toolbar is shown; from the rail item it is
  raw ComfyUI with no toolbar.

**Telemetry**
- One screen per report (§7.1), picked from a row of tabs; the report and
  every filter are URL params, so a view is a link. What an entry is and
  when one is written is on an `info` icon beside the report's title, as its
  `title` — a note for the moment somebody asks, not a line of prose over
  every graph.
- **Two shapes, always both.** A timeline across the top and a table of the
  recorded entries underneath it. The graph holds **every point for all
  time** squeezed into the width available — there is no zoom, no range
  picker and no paging; the table is an endless scroll on the same keyset
  cursor the gallery uses.
- **What the graph plots depends on the report's shape** (§7.1): the entries
  themselves for `events` and `gauge`, the running total for `total`, one
  line per `series` for a report that records more than one thing at a time,
  and — on an `events` report alone — a drop to the floor across a stretch
  with no entries in it. The table always lists the entries themselves.
- The y axis is scaled to the data: its top is rounded up inside the unit it
  is labelled in, and stays within a fifth of the tallest mark — a peak of
  11.2 GB reads 12 GB, never 1.0 TB.
- The timeline is **bars or a line**, toggled in the graph's header and
  remembered in the URL. Bars draw one mark per data point. The line is a
  smoothed mean over a window that follows the point count, so a thousand API
  requests read as a trend rather than as noise — and only the trend is
  drawn, because the bars are already the view that holds every point.
- The table's columns are the graphed value plus whatever that report can be
  filtered by, so the thing a filter narrows is always visible in the rows.
  **Clicking a row opens a right-hand sidebar with the raw entry** — the
  verbatim `data_json` of §7.1 — and Esc closes it.
- **Pointing at a row marks it on the graph.** A dashed line, with a head at
  the top, drops where that entry falls in the timeline — a row is a value
  and a clock time, and *where in the run of them it sits* is the one
  question the table cannot answer. It lands on the centre of the column
  that entry belongs to, so it points at the mark rather than a fraction of
  a pixel beside it, and it is told apart from the pointer's own crosshair
  (thin, solid, dimmer) by being dashed. Focusing a row with the keyboard
  draws it too. An entry older than the drawn span — the graph is capped at
  the newest points, the table is not — draws no line rather than one pinned
  to the edge, which would say it is there when it is not.
- **Two columns name something with a page of its own, and link to it.** An
  `output_size` row is the file the generation wrote — its filename, not the
  id it is filed under — and opens that output in the gallery; a `model_size`
  row opens the model's own page. The column declares what it holds
  (`kind: "output"`, `kind: "model"`) and the screen draws the link. A model
  whose file has since gone has no page, so that row stays plain text: the
  report is a record of what the folders held, and a link that lands nowhere
  is worse than none. Clicking anywhere else in the row still opens the raw
  entry.
- Reports that have filters carry them as chips above the graph
  (`api_requests`: method, url, status, min duration; `output_size`: family;
  `model_size`: model class, family). `memory` and `telemetry_size` have
  none.
  Options come from the data: a filter lists the values actually recorded,
  with how many entries each has.
- The graph and the table read the same filters, so narrowing is one
  operation over both halves.

**Settings**
- ComfyUI connection (managed child process vs. local URL as two radio
  cards; generated launch flags shown read-only for copying), ComfyUI install
  path, model folders (display-only list per kind, with Rescan; missing
  folders marked, not dropped; no add/remove — edit `config.yaml` and
  restart the app), data dir (read-only, set by `--data-dir` / env var at
  launch) with storage counts, maintenance (reindex, sweep staging, sweep
  orphan inputs).
- **Unload VRAM**, on the connection card, in both modes: `POST
  /api/system/free_vram`, the same verb `forge mcp` calls after each round
  (DESIGN-AGENT-LOOP §6.3), for freeing the card by hand — restarting an
  LLM while ComfyUI still holds the last run's weights. ComfyUI unloads
  after any job it is running; the next generation loads the models again.
- **No save button**: editable fields write `config.yaml` on blur.
  `model_folders` is not editable via the UI or `PATCH /api/config`; it is
  read at launch and `extra_model_paths.yaml` is generated from it then.
- **Destructive maintenance is dry-run first**: Sweep orphan inputs shows
  the count and size it would delete, then offers a button naming that
  number.

### 11.3 Interaction notes

- **Model and LoRA pickers** open over the param panel rather than hanging
  off the row that triggered them, so a picker low in the panel is not half
  off the bottom of the screen, and the search box takes the caret as it
  opens. Above the list are chips for the five commonest tags among the
  models it would show, each with the count it would leave; the rest are
  behind one `N more` control with its own search. Choosing more than one
  narrows — a model has to carry all of them. Every picker's list — models,
  LoRAs, families — answers to the up and down arrows and to Enter, from the
  search box, so choosing never needs the mouse. The highlight is a ring
  round the whole option, inset so it cannot shift the row, and it starts
  again at the top whenever the search narrows the list.
- A chip that reads as one control — the tag chip is a tag icon, a label and
  sometimes a ×, all in one rounded box — **lights up whole**. The padding
  belongs to the buttons inside it, never to the chip: padding on the chip is
  a band no button can reach, which is how the tag icon came to sit in an
  unlit margin while the words beside it were highlighted. The hover tint and
  the focus ring both go on the chip; the buttons inside keep only their own
  colour.
- Every in-app link is an `<a href>` whose handler calls `preventDefault()`,
  which is what makes routing work and what took ctrl-click away with it.
  Ctrl, ⌘ and the middle button are the browser's, through `opensElsewhere`;
  shift is left to the caller, because the metadata sidebar gives it a
  meaning of its own. **The middle button never arrives as a `click`** — no
  browser fires one for it — so an anchor middle-clicks natively (its handler
  never runs, so nothing is prevented) while anything that is not an anchor,
  such as a table row, has to answer `onauxclick` itself and call `newTab`.
  A row's own controls stop the click from reaching it but stop nothing on an
  auxclick, so the row skips one whose target sits inside a control.
- A **LoRA row carries its own model's family**, not the workflow's: they are
  the same word on every row only by coincidence, and a LoRA nobody has filed
  read as the workflow's family the moment it was chosen, having said `unset`
  in the list a second earlier.
- The pictures in the pickers follow new outputs: a generation gives every
  model it used a newer latest-generation, so the model lists are refetched
  once the outputs stop arriving. The server resolves which picture a model
  gets (§8.1), so the client asks rather than guessing.
- Param panels are narrow (360px) so results stay visible; textareas
  auto-grow.
- Picking a **model** hands the caret to the prompt: that is the start of
  writing one. Adding a **LoRA** does not — you are working in the list and
  usually about to add another, and being thrown back up to the prompt took
  the panel's scroll with it.
- **LoRA rows**: picker with thumbnail + name, remove button, drag to
  reorder **from the grip alone** — a row that is draggable everywhere means
  a drag on the strength slider moves the row instead of the handle.
  **Linked is the default**: one `strength` slider drives model and clip
  together; the ⛓ toggle unlinks and splits it into two sliders. The sidecar
  always records both values regardless. A slider reaches as far as its own
  model's `strength_min`/`strength_max` say (§8.1), and a row starts at 1.
  The strength beside the slider is an editable number, for the values a
  drag cannot land on; it wears no outline until it takes the caret. No
  number field in the panel shows spin arrows — not these and not the size
  W/H — they are a pixel-hunt for a step nobody wants.
- **Size presets are ratios** (`1:1, 2:3, 3:2, 4:3, 16:9, 9:16, 21:9`); exact
  pixels live on the native `title` tooltip and in the W/H fields. Ratios
  resolve against the workflow's base resolution, so 16:9 is 1344×768 on Flux
  and something else on SDXL.
- **Seed lock**: 🔒 captures the last run's *actual* seed into the field (not
  just whatever is displayed) so the next run repeats it. While unlocked the
  field shows the last-used seed greyed with a "random each run" hint. 🎲
  re-rolls immediately in either state. **Editing the field auto-locks** to
  the typed value; `-1` always means random (the field unlocks and the hint
  returns).
- Progress card is **one tile like every other**: percent, ETA, node label and
  step counter over the streaming preview, sized to fit the square. It spanned
  two columns once, for the numbers' sake; what that actually cost was the
  grid's rhythm, reflowing every finished tile around it for as long as a job
  was in flight. The numbers shrank instead. The preview **fits** rather than
  fills: a frame from the sampler is a handful of pixels to begin with, and
  cropping it only makes the one thing it is for harder to read. The card
  carries a **Cancel** that interrupts the job (`POST /api/jobs/:id/cancel`,
  which sends ComfyUI `/interrupt` naming the job's `prompt_id`, so a stale
  row can never stop another client's prompt); it reads *Cancelling…* until
  ComfyUI's `execution_interrupted` turns the card cancelled, since a node
  that does not check for interrupts — a model load — can take a while to
  stop. Failed cards expose the error inline with Retry.
- Video and image tiles are one component; kind only changes the badge and
  hover playback (muted autoplay).
- Tile actions (Edit in Generate, Rerun now, Use in workflow, Upscale) appear
  as an overlay on hover and stay visible on the **selected** tile; they are
  focusable buttons, so a selected tile's actions are reachable with Tab.
- The LoRA picker is family-filtered to the workflow by default ("Show all" is
  one click and does not persist); already-added LoRAs stay listed, marked
  "added". Rows show output count and last-used time; sorted by recent use,
  then count.
- One popover component (326px) serves the LoRA picker, the models filter,
  the use-in-workflow menu and the promote-to-sample target picker. The
  workflow picker outgrew it and is a dialog (§11.2).

- **Layout (§11.2).** Generate has three panes — the inputs, the media, the
  metadata — and the arrangement is the user's to pick, from a control whose
  options are drawn rather than named: at a glance you are choosing a shape,
  and seven words would each have to be read. The seven are

  | `ui.layout` | Where things go |
  | --- | --- |
  | `columns` | inputs \| media \| metadata — three across, the default |
  | `split` | inputs \| media over metadata |
  | `wide` | inputs \| media, and no metadata |
  | `top` | media across the top, inputs underneath |
  | `top-split` | media across the top, inputs and metadata underneath |
  | `media-split` | media \| metadata, and **no inputs panel** |
  | `media` | media alone |

  **The last two have no inputs panel at all**, for the times the prompt is
  not the thing being worked on: watching a run land, looking back through
  what came out, or letting the MCP bridge drive (DESIGN-AGENT-LOOP). They
  are the only arrangements that hide a pane the screen owns rather than one
  the selection implies, so the way back has to be visible from inside them —
  it is the picker itself, which is in the corner whatever the layout.
  There is no Generate button while one of them is in force; that is the
  point of them, and switching back is one click.
  The panel is hidden, not unmounted, so returning lands on the form as it
  was left rather than on a freshly built one.

  **Only `columns` has three fixed panes** — 360px of params, 306px of
  metadata, the media between them — because it is the only one with three
  of them. `media-split` keeps the metadata's 306px too, but with two panes
  rather than three it fits at any width worth using and needs no fallback.
  Every other split is down the middle, at every width. It was 360px against
  the rest, which is a quarter of a 1600px window and half of a 960px one:
  one arrangement that looked like two, and a diagram that could only be
  right about one of them.

  and they are a per-screen preference in `config.yaml`, like the tile size.
  The options in the picker are **diagrams and nothing else** — a column of
  five sentences had to be read through to find the one you can see — and
  each carries the words in `title` and `aria-label`, naming every panel it
  shows in the order it shows them ("3 vertical columns: input, media,
  metadata").
  The control sits in the screen's **top-right corner** and stays there: it
  began in the media pane's header, which is only against the right edge in
  three of the five arrangements, so the layout control moved when the layout
  did. It floats over whatever pane is under the corner, and that pane leaves
  the room — a header reserves the width, the metadata pane the height.
  An arrangement this window cannot honour is offered greyed out rather than
  silently swapped: below the breakpoint, that is `columns`.
  Gallery and a model's page have no inputs panel at all, so they are
  offered only the first three — `media` and `media-split` would be
  `wide` and `columns` there, the same two shapes under different names — and the diagrams there draw two panes rather than three,
  because a picture of a screen that does not exist is worse than no picture.
  Each pane has its own colour in those diagrams, so an arrangement is read
  by which pane is where and not only by shape; `sidebar_collapsed` is what this replaces, and stays a
  valid key so an older `config.yaml` still loads.

  Two consequences worth stating. Browsing a grid of results nothing is
  selected, so the layout in force is whichever of the five has no metadata
  pane — an empty 306px column beside the tiles would be worse than none.
  And `top-split` gives the leftover width to the inputs rather than the
  metadata: params are fields that use width, and a list of short values
  does not get better for being 1200px wide.

  The panes are placed by **one CSS grid with named areas**, which the viewer
  dissolves into (`display: contents`) rather than nesting inside: one of the
  five puts the metadata beside the *inputs*, and no arrangement of nested
  boxes gets it there.

  The **filmstrip is a row of that grid**, not the last thing in the media
  pane, because "under the media" and "along the bottom" stopped being the
  same place once the metadata could sit below the media: in `split` a strip
  inside the media pane landed halfway down the page with the metadata under
  it. Where the metadata is beside the media the two places coincide, and
  there the sidebar keeps its full height rather than being cut short by a
  strip that has nothing to do with it. On Generate the grid is the screen's,
  not the viewer's, and there the strip stays with the media.

- **Narrow windows.** Down to half a 16:9 screen the layout does not move:
  the metadata sidebar collapses first, then the media centre shrinks, and
  the params panel is the last to give. The filmstrip stays unless the user
  collapses it.

  Below that there is **one breakpoint** — the app in one half of a split
  monitor — and the arrangement turns rather than shrinks. Four of the five
  layouts already fit a narrow window; the one that cannot is `columns`,
  which has no width for a media column between two fixed panes, so it
  becomes `split` — the same thing arrived at by the window rather than by
  the picker. The rule is
  `(max-width: 1100px), (max-aspect-ratio: 8/9)`: width first, because the
  three columns cost `56 + 360 + 306` and 1100px is where what is left over
  falls below the width of the params panel itself. Aspect ratio alone was
  tried and does not survive a real browser — half of a 1920×1080 screen is
  960×1080 as a window but about 960×990 as a viewport, once the tab strip
  and the address bar have taken their share, and 0.97 is nowhere near 8/9.
  The aspect clause is kept for what width misses: a tall, narrow window on
  a large monitor. Side by side, 360px of params and 306px of metadata left the
  media around 240px: a 1024px picture shown at 20%, with the button that
  would have given it its width back pushed off the end of a header that had
  run out of room. Instead:

  - the params panel takes **half the width**, the viewer the other half;
  - inside the viewer, the media takes the **top half of the height** and the
    metadata the bottom half, full width each;
  - the header sheds what it cannot afford — the output id and the words on
    the Back button — and the metadata toggle is the one control that may
    never be squeezed out, because collapsing is what gives the media the
    whole column back. Collapsed, the sidebar's thin edge turns with the
    layout: a bar under the media rather than a strip beside it.

  Gallery gets this too; it is the same viewer.

- **ComfyUI state.** The **Generate** button is disabled whenever ComfyUI is
  not connected, and whenever any `required` param is empty. While ComfyUI
  is starting up, the queue strip's place shows a "ComfyUI starting…"
  indicator; when it is disconnected or failed, the queue strip is not
  shown at all and the Settings connection card carries the error.

### 11.4 Behaviour
- **Follow-latest, sticky (Generate focused view).** While the displayed
  output *is* the newest, the centre updates in place as each result lands
  ("following latest" chip, "newest" badge on the media). Selecting any older
  output stops following: the chip greys to "pinned · <id>", and new results
  appear only in the filmstrip — they never steal the centre. Pressing →
  past the newest, or clicking the chip, resumes following.
- **Keyboard.** Exactly two behaviours are bound, and only while a media
  view or a media list has focus (never inside text inputs):
  - ← / → move selection through the current ordered set (← older, →
    newer); ↑ / ↓ move by row in tile view. Applies to Generate's session
    list and Gallery alike, with auto-scroll to keep the selection visible.
  - **f** toggles fullscreen of the displayed output — media only, no
    chrome, black field. Escape also exits fullscreen and leaves the
    focused/viewer state back to the grid at the same scroll position.

  No screen-switching, generate, or view-toggle shortcuts. All bindings are
  declared in `config.yaml` and are the single source of truth:

  ```yaml
  keys:
    select_prev:  [ArrowLeft, a]
    select_next:  [ArrowRight, d]
    select_up:    [ArrowUp, w]
    select_down:  [ArrowDown, s]
    fullscreen:   [f]
    close:        [Escape]
    brush_smaller: ["["]
    brush_larger:  ["]"]
    undo:         [z]
    redo:         [y, Z]
    open_workflows: [Alt+w]
  ```

  The last four are the mask editor's (§10), and are live only while it is
  open; outside it nothing listens for them. *Amended:* the table had only
  the first six. `undo` is a bare `z` rather than `Ctrl+Z` because a binding
  is never a chord (below) — the same rule that keeps `Ctrl+A` from moving
  the selection.

  A bare binding never matches a chord: several are plain letters, so an
  event carrying ctrl, meta or alt matches none of them — otherwise `Ctrl+A`
  would move the selection on its way to selecting all.

  *Amended:* **`open_workflows` opens the workflow picker (§11.2) on
  Generate, and is a chord: `Alt+w`.** The rule above against screen and
  view shortcuts gave way to the picker being the first thing every run
  goes through. A binding may be written `Alt+<key>` (or `Ctrl+`, `Meta+`,
  `Shift+`, combined), and matches only with exactly those modifiers held;
  the letter is matched by its physical key as well (`KeyW`), because on a
  Mac Option+W types `∑`. A chord types nothing, so unlike the bare keys it
  answers inside a text field too — the prompt is where the hand is when
  the next workflow is wanted. Pressed with the picker open, it closes it.

  **Every screen that shows the viewer owes it these keys.** The model page
  showed the viewer and bound none of them, so its Back button said `esc`
  while the key did nothing — a control that advertises a binding the screen
  does not answer. `esc` unwinds one step at a time there as everywhere: out
  of fullscreen first, then back to the grid. Inside a text field the
  bindings are off, which is what leaves `esc` to revert an edit-in-place
  header (§8.1).

  **On any page opened from a list — a model, a template, a workflow — `close`
  is that page's Back button**, and the Back button says so. One step at a
  time, as above: a viewer, a popover or a dialog open on the page takes it
  first, and a field being typed in keeps it. *Amended:* only the viewer
  answered it before, so leaving a model page you had not opened anything on
  took the mouse; the workflow page had no Back button at all and has one now.
  A workflow's page links each of its templates (§4.8), and a template's page
  links its workflow.

  A first run writes the whole default tree into `config.yaml`, which makes
  the file self-documenting and also **freezes every value in it**: a default
  changed later loses the merge to the stored one, which is how these letters
  reached new installs only. A stored block that still matches a former
  default was never touched by anybody, so it is brought forward on load and
  the file rewritten; a block that was edited matches none of them and is
  left exactly as it is. `SUPERSEDED_KEYS` in `src/config/config.ts` is that
  history — append to it when a default changes again.

  Values are `KeyboardEvent.key` names; a list allows alternates. A key whose
  `key` is not its name may be written by name — `Space` (the space bar's
  `key` is `" "`), `Esc`, `Plus` — or by its physical `KeyboardEvent.code`
  (`Space`, `KeyW`). *Amended:* `Ctrl+Shift+Space` matched nothing, because
  the comparison was against `" "`. Adding a
  new shortcut later means adding a key here, not a hardcoded handler.

### 11.5 Visual system
- **No outlines.** Separation comes from fill steps, not borders: canvas
  `#0d0d0d` · app `#191919` · panel `#1e1e1e` · raised `#232323`/`#262626` ·
  control `#2b2b2b` · selected control `#3d3d3d`. Hairlines only for
  structural edges: `#242424`/`#262626`.
- **Neutral achromatic greys.** Text `#ededed` / `#c8c8c8` / `#9a9a9a` /
  `#6e6e6e` / `#585858`. Accent `#6fb6c8` (tint bg `#15292f`/`#1f3238`),
  running `#e0a253`, error `#e0736a`, ok `#7fbf7a`.
- **Radii**: 4px controls, 6px inputs/buttons/tiles, 8px cards, 10px
  popovers, 12px window.
- **Type**: IBM Plex Sans for UI, IBM Plex Mono for all numbers, paths, ids,
  seeds, badges.
- **Media tiles are always `aspect-ratio: 1`**, cropped to fill, with a
  24–26px metadata strip overlaid at the bottom. Never assume portrait or
  landscape; real dimensions live in metadata.
- Dashed borders survive in exactly two places: drop zones and queued
  placeholders.
- Dark only. There is no light theme.
- Source of truth for visuals: `ComfyUI Frontend Mocks.dc.html` (11 frames,
  1440×900).

---

## 12. HTTP API (app ↔ frontend)

```
GET  /api/workflows                     list (latest versions): id, name, family, kind, category, params summary, source, last_job_at, last_output_id, output_count (its outputs not deleted), models ({checkpoints, loras}: models of its family by class, `checkpoints` being the diffusion and other classes, `loras` null for a workflow with no `lora_list`; null without a family — what the workflow picker shows, §11.2), image_param (the first `image` param's key, or null: what Reuse image lists, §10)
GET  /api/workflows/:id                 manifest + metadata (+ has_user_copy)
GET  /api/workflows/:id/inputs          every literal input of api.json: [{node_id, node_type, node_title, input, value, type_hint}]
PUT  /api/workflows/:id                 save manifest / ui+api json (bundled → creates the user copy); with
                                        `agent` (an agent's write, §4.9) 403 unless the workflow has agent.json;
                                        api_json without ui_json drops the stale ui document
POST /api/workflows                     new: {} (blank, opens the editor) or {ui_json} (Import .json), or
                                        {id?, name, manifest, api_json, agent?}; with `agent` writes agent.json
                                        and a taken id is 409, not renamed (§4.9). Every row carries `agent`
POST /api/workflows/:id/duplicate
POST /api/workflows/:id/reset           delete the user copy, revert to bundled
DELETE /api/workflows/:id               user copies only; 409 for bundled; with {agent} in the body, 403 unless agent.json (§4.9)
GET  /api/templates                     list (§4.8): id, name, description, workflow, workflow_name, family, action, values, ask, source, has_bundled, problems, last_output ({id, kind, media_url} of the newest output made with it, or null)
GET  /api/templates/:id
POST /api/templates                     {name, description?, workflow, values, ask, action?} → a user template; id from the name
PUT  /api/templates/:id                 replace name/description/values/ask/action (bundled → creates the user copy)
DELETE /api/templates/:id               user templates and user copies; 409 for a bundled template with no copy
POST /api/jobs                          {workflow_id, params, origin?, template?}   one job per call; `template` is
                                        the id of the template the panel was filled from (§4.8), which must
                                        exist and fill this workflow; 400 for a param the manifest lacks or a
                                        value it refuses (§4.3), never a silent change, and for a model picker
                                        that applies (§4.3) but names no file; 502 `comfy_rejected`
                                        when ComfyUI refuses the graph, its message ComfyUI's own followed by
                                        one line per failing node (`node "3" (KSampler): Value not in list: …`,
                                        from ComfyUI's `node_errors`, which the body and the job's error also
                                        carry), since "Prompt outputs failed validation" alone names nothing.
                                        A managed ComfyUI's log lines for the refusal go on the job's error as
                                        `comfy_log`: ComfyUI logs without a prompt id, but it validates inside
                                        the `/prompt` request, so the lines its log gained between the request
                                        and the answer — filtered to what validation prints — are this graph's.
                                        They join the message only when `node_errors` gave no reasons.
                                        A 200 whose `node_errors` is not empty is a refusal too: ComfyUI
                                        answers so for a graph of several output nodes when only some fail,
                                        having queued the rest, so the app deletes that prompt from the queue
                                        and fails the job the same way
POST /api/jobs/rerun                    {output_id} | {job_id} (+ origin?)   resubmit a frozen graph (rerun exact / retry failed);
                                        keeps the repeated run's template
POST /api/jobs/:id/cancel
POST /api/jobs/clear                    cancel every queued job
GET  /api/jobs?status=active
GET  /api/jobs?workflow_id=&limit=1        last-used params for a workflow
GET  /api/jobs/:id                      one job row with the ids of its outputs
GET  /api/outputs?cursor&filters…&sort   keyset paginated; filters per §11.2, plus `project` and
                                        `source` from the origin block and `template` (an id, §4.8)
                                        (§6.2), which the screens do not offer yet; sort newest|oldest
                                        rows carry the row of §7 plus media_url, the models chips
                                        and generation_ms (the job's wall clock, for DURATION)
GET  /api/outputs/days?filters&dates=   per-day counts for the given days only (lazy, client-driven);
                                        `tz_offset` in minutes (as getTimezoneOffset() reports it)
                                        so the counts match the dividers the client drew
GET  /api/outputs/count?filters         total under the active filters (lazy)
GET  /api/outputs/:id                   with sidecar contents
PATCH /api/outputs/:id                  {notes} — the sidebar's note; rewrites the sidecar too (§6.2)
GET  /api/outputs/:id/lineage           {parents[], children[]}; each node: id, family, deleted (→ "?" marker)
POST /api/outputs/:id/promote           {model_hashes[]} → one sample per model
DELETE /api/outputs/:id                 soft delete (sets deleted_at); file removal deferred past the undo window
POST /api/outputs/:id/restore           undo within the window (clears deleted_at)
POST /api/system/free_vram              ask ComfyUI to unload its models (`/free`); a verb, the caller decides when
GET  /api/media/*                       serves outputs/inputs/samples
GET  /api/thumbnails/:size/*            the WebP of the media at the same path (§3.2): /api/thumbnails/500/outputs/…;
                                        never draws; cached immutable; 400 when :size is not a number; 404 (no-store)
                                        for another size or when there is none (sound, no ffmpeg)
GET  /api/media/*?max_edge=N             a smaller copy, whole frame, never enlarged (64 ≤ N ≤ 4096): a picture as JPEG,
                                        a video as low-bitrate H.264 MP4 with its sound; audio is served as-is.
                                        Made by ffmpeg per request, not cached; 503 when there is no ffmpeg (DESIGN-AGENT-LOOP §6.3)
GET  /api/config                        contents of config.yaml (effective, after CLI overrides)
PATCH /api/config                       partial update, written to config.yaml
GET  /api/families                      hardcoded list with model/workflow counts
GET  /api/models?kind&class&family&q&tags&hidden&sort  q: substring, case-insensitive, over display name + filename + tags + sha256 (with or without `sha256:`); returns output_count, sample_count, last_used_at, added_at; one entry per model, with `files` (every copy on disk, canonical first) (§8.1)
                                        tags: comma separated, all required; hidden=1 lists the hidden pile instead of the visible one
                                        sort: added (newest first, default) | oldest | name; added_at is the file's creation time, else its mtime
                                        also returns `classes`: the class of every configured folder kind, which is what the Models tabs group by
                                        hashed and unhashed models together; an unhashed one has hash: null and is addressed by `path:<base64url of its path>`
GET  /api/models/:hash
PATCH /api/models/:hash                 display_name, family, summary, notes, tags, hidden, strength_min, strength_max, thumb_sample_id ("Set as thumbnail"); 409 while the model is still unhashed
POST /api/models/:hash/rescan           re-read this one file's header and hash, past both caches (§8.1); returns the model
POST /api/models/:hash/samples          upload or {civitai_url}; generation data stored as raw only; 200 with the existing sample for a file the model already has (§8.3)
DELETE /api/samples/:id
POST /api/models/:hash/fetch-info       explicit Civitai lookup
POST /api/inputs                        upload → {sha256}
POST /api/inputs/mask                   {image, shapes, start_from?, invert?} → a mask drawn from shapes at the
                                        image's size, stored as an input; the view plus `coverage` (§9)
GET  /api/inputs/:sha256/overlay        ?on=<image value>&max_edge= — the mask tinted over its image, PNG (§9)
GET  /api/system/status                 comfy state (starting|running|disconnected|failed), pid, uptime, VRAM free (ComfyUI /system_stats)
                                        plus started_at: when this run of the app began, which is where Generate's session starts (§11.2)
POST /api/system/comfy/restart          managed mode only
GET  /api/system/comfy/log              tail of the child process log
GET  /api/system/storage                counts + bytes for outputs, inputs, samples, app.db, telemetry.db
GET  /ws                                job/progress/output events, system_status, hashing_progress, rescan_progress (JSON) + preview frames (binary, job-id-prefixed)
GET  /api/telemetry/reports             the catalogue: id, title, the value's unit, and each filter with its options and counts
GET  /api/telemetry/:report/series      the lines to draw: [{key, points:[{id, at, value}]}], oldest first, running totals already
                                        accumulated for a cumulative report; `truncated` when the cap bit
GET  /api/telemetry/:report/entries     the table: keyset paginated on (at, id) newest first, each row carrying its raw `data`
POST /api/maintenance/reindex             → {sidecars, outputs, jobs_created, output_models, removed[], thumbnails_removed, errors[]}
POST /api/maintenance/sweep-staging
POST /api/maintenance/sweep-inputs      {dry_run: bool} → {count, bytes, files[]}; dry_run feeds the preview
POST /api/maintenance/rescan-models     → {models, queued, imports: {batches, samples}, progress}; `imports` is what the pass is
                                        applying from import/fetched/success (DESIGN-MODEL-IMPORT §7.1) — what landed when nothing
                                        was queued, else what waits on the hashing — and the Rescan toast appends it
                                        ?wait=1 answers only once the hashing it queued and the import batches after it are
                                        done — the model page's Rescan, which reloads itself (and no other tab) on the answer
```

---

## 13. Build phases

**Phase 1 — core loop**
Deno server, SQLite schema, ComfyUI child-process management, workflow
loading + manifest rendering, scalar bindings + `lora_list` rewrite, job
submission, WS progress, staging→outputs move, sidecars, single gallery with
pagination, Reuse Parameters (both modes), bundled image workflows. Test
scaffolding from §14 (fake ComfyUI, fixture generators) is built in this phase,
not after it.

**Phase 2 — models & discoverability**
Read-only model scan, background hashing, model/LoRA pages with filtered
gallery, family filtering in pickers, samples import (file drop),
promote-to-sample, node-timing-based ETA.

**Phase 3 — inputs & video polish**
Content-addressed inputs, `image`/`video` params, "Use in workflow" + "Upscale image", provenance,
orphan sweeps, LTX bundled workflow verified end-to-end, video previews,
Civitai fetch-info and URL import (raw only).

Landed so far: the store and `POST /api/inputs`, the `image` param widget
(picker, drop, paste), the img2img workflows and Upscale (as bundled
templates, §4.8), `output_inputs` provenance and the lineage view, **Reuse
image** (§10), and parents found by checksum (§9). Still to come in this
phase: `video` params, the orphan sweep, and the rest of the list.

**Phase 4 — editing**
`mask` widget, inpaint/edit bundled workflows.

Landed so far: the mask editor (§10), and an inpaint for every image family
(§4.6), and masks drawn from shapes for `forge mcp` (§9). Still to come:
instruction-edit workflows (Flux.2 Klein, Qwen-Image-Edit).

**Phase 5 — quality**
Manifest auto-generation, embedded ComfyUI save round-trip hardening,
`reindex` robustness, packaging (`deno compile`).

---

## 14. Testing scope

Actually running image or video generation is **out of scope** for the test
suite: no GPU, no real models, no real ComfyUI in the default run. Everything
else is in scope, and the DB is exercised through the server's HTTP/WS
interface rather than through a separate repository layer.

### 14.1 Levels

**Unit (pure functions, no I/O)**
- Manifest validation and param coercion (each type in §4.3, `required`,
  min/max, `seed: -1` resolution).
- Graph rewrite: scalar `bind`, `size` bind, `lora_list` splice (0, 1, N rows;
  model-only LoRAs), `filename_prefix` stamping. Written as **golden tests**:
  `api.json` + params → expected `api.json`, fixtures committed under
  `tests/golden/`.
- Sidecar construction and parsing (round-trip; forward-compat with unknown
  fields).
- Import parsers: A1111 infotext and Civitai `meta` → `raw` (structure
  preserved, nothing mapped).
- Safetensors header parsing and the `path+size+mtime` re-hash decision.
- Progress estimation (§5.1) given a `node_timings` table and a WS event
  sequence.
- Keyset pagination cursor encode/decode and filter → SQL builder.

**Server integration (real SQLite, real filesystem, fake ComfyUI)**
- Each test boots the Deno server in-process against a temp `<appdata>` dir
  and a temp SQLite file (WAL on, same pragmas as production).
- **Every HTTP route in §12 has at least one test** that goes through the
  route, not the DB directly. Assertions may read the DB afterwards to verify
  state, and may inspect the filesystem (outputs, inputs, staging, sidecars).
- Fixtures are generated, not stored: tiny PNGs/MP4s via a helper, fake
  safetensors files (valid JSON header + a few bytes of tensor data) so the
  model scanner and hasher run for real on kilobyte-sized files.
- Coverage targets: job lifecycle (queued → running → done/failed/cancelled),
  staging → outputs rename + sidecar + index, pagination and filters, model
  scan/hash/metadata patch, samples import (file drop; Civitai URL via a
  stubbed fetch), inputs upload/dedup/hardlink/`derived_from`, `reindex`
  rebuilding an identical DB from files, sweeps (staging, orphan inputs)
  including dry-run.

**Fake ComfyUI**
An in-process HTTP+WS server implementing the subset the app uses: `/prompt`,
`/queue`, `/interrupt`, `/history`, `/upload/image`, `/view`, `/ws`. On
`/prompt` it validates the graph shape, writes fixture files to
`staging/<jobid>/` per the graph's output nodes, and emits a scripted event
sequence. Scenarios are data-driven so tests can cover: success, multi-output,
`execution_error` mid-graph, cancel while queued vs. running, WS disconnect
and reconnect mid-job, and process death before `executed` (job marked failed
on restart, staging swept). This is the only place WebSocket behaviour is
tested, and it is tested thoroughly — it is the most fragile boundary in the
app.

**Frontend**
- Component tests for the param panel: one test per param type rendering from
  a manifest, advanced-section collapse, `required` gating, LoRA row
  add/remove/reorder, seed 🎲/🔒.
- Reuse Parameters "load params" mapping into the panel, including the
  missing-key warning.
- One Playwright smoke test (server + fake ComfyUI): submit a job, watch
  progress, see the output card appear, refresh, confirm it is still there.
  Kept to a handful of flows; not a substitute for the layers above.

**Contract check (opt-in, not in default run)**
A test tagged `comfy` that runs against a real local ComfyUI with a trivial
graph needing no models (e.g. `EmptyImage` → `SaveImage`) to verify the
API/WS assumptions the fake is built on. Run manually or in a nightly job.
If it fails, update the fake; never make the default suite depend on it.

### 14.2 Rules
- Hermetic: temp dirs, no network (Civitai calls go through an injectable
  fetch), no shared state between tests, no real model folders.
- `deno test` with `--allow-read/--allow-write` scoped to the temp dir;
  the `comfy` tag is opted into via an env var.
- Golden files are updated deliberately (`UPDATE_GOLDEN=1`), never
  silently.
- A bug fix in the rewrite, sidecar, or job pipeline ships with a test that
  reproduces it.

---

## 15. Open questions (from the mock pass)
1. *(Resolved, then revised)* Upscale is the same-family **`category:
   upscale`** workflow, which carries `creativity` 0.4 and `scale` 2 as its
   own defaults (§10). It was going to be the `img2img` workflow with those
   two preset by the client; a workflow of its own is what makes it
   adjustable and copyable like every other workflow. *Revised again:* it is
   the img2img workflow after all, with the two values in a bundled
   **template** (§4.8) — adjustable and copyable as a template is, without a
   second copy of every graph.
2. *(Resolved)* `display_name` collisions allowed; hash is the identity
   (§8.1).
3. Should notes / Civitai description be searchable anywhere, given they are
   excluded from `q`? Proposed: a "search notes" toggle on the Models page
   only.
4. *(Resolved)* Ratio presets resolve against the `size` param's `default`;
   optional `step` (8|16|32|64) snaps results to the model's grid (§4.3).
