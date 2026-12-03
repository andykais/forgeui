# Bundled workflows

The 32 workflows of DESIGN §4.6, shipped with the app and copied into
`<appdata>/workflows/bundled/` on every launch. Editing one in the app copies it
to `<appdata>/workflows/user/<id>/` first, and the user copy shadows this one
from then on (§4.6).

| id                    | name                              | family       | kind  | exposed params                                                                                                                                                                                                                                                         |
| --------------------- | --------------------------------- | ------------ | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ace-step-song`       | ACE-Step Song                     | ace-step-1.5 | audio | style, lyrics, duration, bpm, key_scale, time_signature, language, seed, model · language_model, vae, steps, audio_codes, encoder_cfg advanced                                                                                                                         |
| `anima`               | Anima                             | anima        | image | prompt, negative, model, size, seed, loras, turbo · steps/cfg (or the turbo pair, `when` turbo), clip, vae advanced                                                                                                                                                    |
| `anima-img2img`       | Anima (img2img)                   | anima        | image | `category: img2img`; image, creativity, scale, prompt, negative, seed, loras · use_upscale_model, upscale_model, model_scale, steps, cfg, sampler, scheduler, upscale_method, clip, vae, model advanced                                                                |
| `anima-inpaint`       | Anima (inpaint)                   | anima        | image | image, prompt, negative, creativity, seed, loras · **Mask** section: mask (`of` image), grow, feather · steps, cfg, sampler, scheduler, clip, vae, model advanced                                                                                                      |
| `breeze-tts-clone`    | Breeze TTS (voice clone)          | breeze-tts   | audio | reference, transcript, text, direct, instruction (`when` direct), seed · build, cfg_scale (`when` direct), max_new_tokens, temperature, repetition_penalty advanced; **requires `ComfyUI-Breeze-TTS-2`**                                                               |
| `breeze-tts-design`   | Breeze TTS (voice design)         | breeze-tts   | audio | voice, text, seed · build, cfg_scale, max_new_tokens, temperature, repetition_penalty advanced; **requires `ComfyUI-Breeze-TTS-2`**                                                                                                                                    |
| `flux-klein`          | Flux.2 Klein                      | flux2        | image | prompt, model, size, loras, seed, clip · steps, cfg, vae advanced                                                                                                                                                                                                      |
| `flux-klein-img2img`  | Flux.2 Klein (img2img)            | flux2        | image | `category: img2img`; image, creativity, scale, prompt, seed, loras · use_upscale_model, upscale_model, model_scale, steps, cfg, sampler, upscale_method, clip, vae, model advanced                                                                                     |
| `flux-klein-inpaint`  | Flux.2 Klein (inpaint)            | flux2        | image | image, prompt, creativity, seed, loras · **Mask** section: mask (`of` image), grow, feather · steps, cfg, sampler, clip, vae, model advanced                                                                                                                           |
| `frame-interpolate`   | Frame Interpolation               | —            | video | video, multiplier, model; core RIFE / FILM nodes, no custom pack — see below                                                                                                                                                                                           |
| `illustrious`         | Illustrious XL                    | sdxl         | image | prompt, negative, model, size, seed, loras · steps, cfg advanced                                                                                                                                                                                                       |
| `illustrious-img2img` | Illustrious XL (img2img)          | sdxl         | image | `category: img2img`; image, creativity, scale, prompt, negative, seed, loras · use_upscale_model, upscale_model, model_scale, steps, cfg, sampler, scheduler, upscale_method, model advanced                                                                           |
| `illustrious-inpaint` | Illustrious XL (inpaint)          | sdxl         | image | image, prompt, negative, creativity, seed, loras · **Mask** section: mask (`of` image), grow, feather · steps, cfg, sampler, scheduler, model advanced                                                                                                                 |
| `krea2`               | Krea 2 Turbo                      | krea2        | image | prompt, enhance, model, size, seed, loras · steps, cfg, clip, vae, max_length (`when` enhance) advanced                                                                                                                                                                |
| `krea2-img2img`       | Krea 2 Turbo (img2img)            | krea2        | image | `category: img2img`; image, creativity, scale, prompt, seed, loras · use_upscale_model, upscale_model, model_scale, steps, cfg, sampler, scheduler, upscale_method, clip, vae, model advanced                                                                          |
| `krea2-inpaint`       | Krea 2 Turbo (inpaint)            | krea2        | image | image, prompt, creativity, seed, loras · **Mask** section: mask (`of` image), grow, feather · steps, cfg, sampler, scheduler, clip, vae, model advanced                                                                                                                |
| `ltx2-ia2v`           | LTX-2.3 Image + Audio to Video    | ltx-2        | video | image, audio, prompt, negative, size, duration, start, fps, seed, loras, use_distilled, enhance · model, clip, distilled_lora + distilled_strength (`when` use_distilled), latent_upscale_model, enhancer_lora (`when` enhance), sampler, sigmas_base, sigmas advanced |
| `ltx2-i2v`            | LTX-2.3 Image to Video            | ltx-2        | video | image, prompt, negative, size, duration, fps, seed, loras, use_distilled, enhance · model, clip, distilled_lora + distilled_strength (`when` use_distilled), latent_upscale_model, enhancer_lora (`when` enhance), sampler, sigmas_base, sigmas advanced               |
| `minimax-h3-ia2v`     | MiniMax H3 Image + Audio to Video | minimax-h3   | video | image, audio, prompt, size, duration, start, seed, loras, use_turbo · model, clip, vae, audio_vae, steps (`when` not use_turbo), turbo_lora + turbo_strength + turbo_steps (`when` use_turbo), sampler advanced                                                        |
| `minimax-h3-i2v`      | MiniMax H3 Image to Video         | minimax-h3   | video | image, prompt, size, duration, seed, loras, use_turbo · model, clip, vae, audio_vae, steps (`when` not use_turbo), turbo_lora + turbo_strength + turbo_steps (`when` use_turbo), sampler advanced                                                                      |
| `moss-image`          | MOSS-Image                        | moss-image   | image | prompt, enhance, negative, model, size, seed, loras · steps, cfg, sampler, scheduler, slg_end, clip, vae, max_length (`when` enhance) advanced                                                                                                                         |
| `moss-image-control`  | MOSS-Image (depth control)        | moss-image   | image | image, prompt, negative, strength, control_end, seed, loras · megapixels, steps, cfg, scheduler, shift, control_lora, slg_end, clip, vae, model advanced                                                                                                               |
| `moss-image-edit`     | MOSS-Image (edit)                 | moss-image   | image | image, prompt (the instruction), negative, seed, loras · megapixels, steps, cfg, sampler, scheduler, edit_lora, edit_strength, slg_end, clip, vae, model advanced                                                                                                      |
| `moss-image-img2img`  | MOSS-Image (img2img)              | moss-image   | image | `category: img2img`; image, creativity, scale, prompt, negative, seed, loras · use_upscale_model, upscale_model, model_scale, steps, cfg, sampler, scheduler, upscale_method, slg_end, clip, vae, model advanced                                                       |
| `moss-image-inpaint`  | MOSS-Image (inpaint)              | moss-image   | image | image, prompt, negative, creativity, seed, loras · **Mask** section: mask (`of` image), grow, feather · steps, cfg, sampler, scheduler, slg_end, clip, vae, model advanced                                                                                             |
| `moss-image-layout`   | MOSS-Image (layout)               | moss-image   | image | prompt, boxes (drawn on a canvas), negative, size, seed, loras · steps, cfg, sampler, scheduler, slg_end, clip, vae, model advanced                                                                                                                                    |
| `sd15`                | Stable Diffusion 1.5              | sd15         | image | prompt, negative, size, seed, loras · steps, cfg advanced                                                                                                                                                                                                              |
| `sd15-inpaint`        | Stable Diffusion 1.5 (inpaint)    | sd15         | image | image, prompt, negative, creativity, seed, loras · **Mask** section: mask (`of` image), grow, feather · steps, cfg, sampler, scheduler, model advanced                                                                                                                 |
| `sd15-img2img`        | Stable Diffusion 1.5 (img2img)    | sd15         | image | `category: img2img`; image, creativity, scale, prompt, negative, seed, loras · use_upscale_model, upscale_model, model_scale, steps, cfg, sampler, scheduler, upscale_method, model advanced                                                                           |
| `z-image-turbo`       | Z-Image Turbo                     | z-image      | image | prompt, model, size, loras, seed · steps, shift, clip, vae advanced                                                                                                                                                                                                    |
| `z-image-img2img`     | Z-Image Turbo (img2img)           | z-image      | image | `category: img2img`; image, creativity, scale, prompt, seed, loras · use_upscale_model, upscale_model, model_scale, steps, cfg, sampler, scheduler, shift, upscale_method, clip, vae, model advanced                                                                   |
| `z-image-inpaint`     | Z-Image Turbo (inpaint)           | z-image      | image | image, prompt, creativity, seed, loras · **Mask** section: mask (`of` image), grow, feather · steps, cfg, sampler, scheduler, shift, clip, vae, model advanced                                                                                                         |

Each directory holds `workflow.api.json` (what gets queued) and `manifest.json`
(what the Generate panel renders). There is no `workflow.ui.json` yet — see
below.

## Rebuilding one from the official ComfyUI template

`scripts/import_template.ts` turns a ComfyUI workflow template into the flat api
graph this app queues:

```sh
deno run --allow-read --allow-write scripts/import_template.ts \
  <template>.json workflows/bundled/<id>/workflow.api.json
```

Every current template is a **Subgraph**: the saved document has three or four
top-level nodes, one of them a UUID-typed instance of a definition under
`definitions.subgraphs`, and the real graph lives inside. ComfyUI flattens that
at `graphToPrompt()` time because the prompt format has no subgraph concept; the
script does the same offline, splices the parent's output node onto the inner
node that feeds it, and renumbers to `1..n`. Widget order comes from
`src/workflows/nodes.ts`, so a node type missing there is an error naming the
type rather than a wrong guess.

`z-image-turbo`, `anima`, `flux-klein` and `krea2` were rebuilt this way; the
rest are still the placeholders described below.

`ltx2-ia2v` is the official `video_ltx2_3_ia2v` template, imported by the
script. Three things in the importer had to grow first, and each was a real gap
rather than a special case: a `Reroute` is now resolved away as ComfyUI resolves
it (every consumer is pointed at what the reroute was reading); `SaveVideo`'s
`format` is a DynamicCombo carrying a `codec` child, which the schema did not
say; and `TextGenerateLTX2Prompt` was missing its `thinking` and
`use_default_template` widgets, which the first template to use it got away with
only because nothing re-read them. Two nodes are added after the import, because
the subgraph read them from the parent document: `LoadImage` and `LoadAudio`.
The optional-distilled-LoRA switch is added to match `ltx2-i2v`.

`minimax-h3-i2v` is the official `video_minimax_h3_i2v` template, imported by
the script once `MiniMaxH3ImageToVideo`, `MiniMaxH3AddGuide`, `BasicGuider` and
`ImageScaleToTotalPixels` were in `src/workflows/nodes.ts`. As with the LTX
pair, the `LoadImage` the subgraph read from its parent is added after the
import. The parent's `ResolutionSelector` is not: the app's own `size` param
does that job, and follows the attached picture. The template's prompt is
cleared, and its subgraph-instance values (5 seconds, 8 turbo steps) are the
ones kept, since those are what the template actually ran with.
`minimax-h3-ia2v` has no template of its own; it is `minimax-h3-i2v` with three
nodes added (`LoadAudio`, `TrimAudioDuration`, `MiniMaxH3AddGuide`) and the
guider re-pointed at the guide's conditioning.

`ace-step-song` follows the official `audio_ace_step1_5_xl_turbo` template — the
same eight nodes, the same split loaders, the same eight steps at cfg 1 — but
was written out here rather than run through the importer, because the
template's duration and seed are `PrimitiveNode`s, a LiteGraph-only node with no
prompt form. They are a `PrimitiveFloat` and a `PrimitiveInt` here, which is
what the flattened graph needs and what the params bind to.

The two `breeze-tts-*` graphs have no template: they were written from the
pack's own node definitions, and its example workflow is where the widget order
in `src/workflows/nodes.ts` was read from.

## MOSS-Image

The six `moss-image*` workflows follow the official Comfy-Org templates on
<https://docs.comfy.org/tutorials/image/moss-image/moss-image>
(`image_moss_image_*.json` in `Comfy-Org/workflow_templates`), and name the
files those templates name — `moss_image_sft_int8_convrot.safetensors`,
`qwen3.5_9b_w4a8_gptq.safetensors` (the depth template uses
`qwen3.5_9b_int8_convrot.safetensors`), `flux2-vae_small.safetensors`, the edit
and color/depth LoRAs, and `moge_3_vitg_fp16.safetensors` in
`geometry_estimation/`. **They need ComfyUI v0.44.0 or later**; the
Containerfile and `comfy:setup` pin v0.46.4. The MOSS nodes arrived in v0.42.0,
edit and depth control in v0.43.0, and the prompt enhancer's `TextGenerateV2` in
v0.44.0. On an older ComfyUI the first MOSS node in the graph is refused as "not
found". They were written out by a script rather than run through the importer:
two of the templates are not subgraphs, and the layout one keeps its boxes,
resolution and layout prompt in the parent document, which the importer does not
read. None of them has been run here.

- **SFT and Base are one workflow.** The Base templates differ only in the UNet
  file, so Base is a pick of `model`; its official settings are 50 steps, cfg 3,
  euler.
- **The prompt enhancer** is `TextGenerateV2` with the template's own system
  prompt, behind a `switch` bind as on Krea 2. It is **off** by default, where
  the template has it on: the encoder writes a caption of several hundred words
  a token at a time, which was 57 of an 80-second run on the first GPU it met,
  and an agent driving `forge mcp` already writes long captions. The template's
  optional reference image for the enhancer is left out: MOSS-Image itself
  cannot see it.
- **Layout is drawn, with the `boxes` param** (DESIGN §4.3.1): a canvas shaped
  like Size, a box per thing, each an object or a text with a caption.
  `CreateBoundingBoxes` reads the boxes on its `bboxes` input as element JSON,
  which is what the param writes there, so the node's own canvas
  (`editor_state`) is sent empty as `{"__value__": []}` — a bare list would read
  as a link. The same param writes the character boxes' numbers into
  `MOSSImageLayoutPrompt.character_boxes`, so they follow the boxes when one is
  reordered or deleted. The bundled **Poster** template is the official example.
  There is no enhancer on it, as in the template: it would rewrite the layout
  away.
- **Edit** feeds the scaled picture to both `TextEncodeMOSSImageEdit` nodes as
  `images.image_0`, at cfg 4 as the template says. Only one reference: the node
  takes up to ten, but an `image` param cannot be optional yet.
- **Depth control** keeps the depth half of the template. Its color half is a
  `Painter` node the user paints flat color regions in, which nothing in the app
  can do; the template ships it disconnected too.
- **img2img and inpaint are not from a template** — MOSS-Image has neither. They
  are the family shapes below on MOSS-Image's own schedule (25 steps of er_sde,
  cfg 2.5, a real negative, skip-layer guidance). The inpaint is differential
  diffusion and a noise mask: there is no inpainting model or mask conditioning
  for MOSS-Image.

`krea2` changed model in the process. The graph here was **Flux.1 Krea [dev]**,
a Flux-family model; the page it is named after covers **Krea 2**, which runs on
a Qwen3-VL text encoder and is a different architecture. Deriving from the
source made the workflow match its name. There was a `krea2-img2img` holding the
old Flux graph under the Krea name; it has been dropped — it had never been run.
The name is back, on the img2img workflow below, which is a different graph.

**The img2img workflows were written here rather than imported.** Each is its
own family's loaders with `LoadImage` → `ImageScaleBy` → `VAEEncode` in front
and the advanced sampling set behind, so each names the same model files its
sibling does. They were generated rather than drawn by hand, which is what keeps
them the same shape as each other. They began as `<family>-upscale`; an upscale
is now a bundled template on each (`templates/bundled/`, DESIGN.md §4.8): scale
2, creativity 0.2.

`ltx2-i2v` is the official Comfy-Org LTX-2.3 image-to-video template
(`templates/video_ltx2_3_i2v.json`), which ships as a single subgraph node; it
was flattened into an api graph here, because that is the form the app queues.
The text-to-video `ltx` it replaced was the old LTX-Video 0.9.5 graph.

A template holding several variants ships all but one bypassed, so
`--subgraph <n>` picks which one to import — `flux-klein` is variant 1, the
distilled 4B, which the template ships switched off in favour of the base.

## The model filenames are placeholders — except the rebuilt four

`sd15` names the checkpoint `deno task comfy:setup` downloads
(`v1-5-pruned-emaonly-fp16.safetensors`), so it runs as shipped and is what the
contract check generates with (`docs/HARDWARE-CHECKLIST.md`).

The other eleven have never been run: this repository has no GPU and none of
their weights. Every model filename below is a **placeholder** and will not
resolve on your machine until you point it at a file you actually have.

| workflow        | placeholder filenames                                                       |
| --------------- | --------------------------------------------------------------------------- |
| `illustrious`   | `illustriousXL.safetensors`                                                 |
| `ltx2-i2v`      | none — it names the files the official template names                       |
| `ace-step-song` | none — it names the files the official ACE-Step 1.5 XL turbo template names |
| `ltx2-ia2v`     | none — the same four files `ltx2-i2v` names                                 |
| `breeze-tts-*`  | none — the pack resolves a build label to a file itself                     |
| `minimax-h3-*`  | none — they name the files the official MiniMax H3 template names           |

**Fixing them:** open the workflow from the Workflows screen ("Open in
ComfyUI"), pick your real model files in the loader nodes, then use the app's
**Save & return** toolbar. That writes both `workflow.ui.json` and
`workflow.api.json` into your user copy, leaving this bundled copy alone.

## Why there is no `workflow.ui.json`

`workflow.api.json` is normally produced by the embedded editor from the
LiteGraph document at save time (§4.1), and these graphs were authored the other
way round. Until you open one in ComfyUI and save it, the app rebuilds a
LiteGraph document from the api graph so the editor has something to load;
saving replaces it with the editor's own.

## Choices worth knowing about

- **Flux-shaped workflows** (`krea2`, `flux-klein`, `z-image-turbo` and their
  img2img siblings) have no negative prompt: `ConditioningZeroOut` supplies the
  empty negative they expect, and CFG defaults to 1.
- **`ltx2-i2v`** asks for a length in **seconds**, not frames: the graph
  multiplies duration by fps and adds one itself, and the same frame rate
  reaches the conditioning, the audio latent and the written file, so the three
  cannot drift apart. It samples twice — a half-resolution pass, a spatial
  latent upsample, then a refine pass — carrying an audio latent beside the
  video one the whole way, which is why the result has sound. `model` is one
  pick bound to three loaders: the diffusion model, the audio VAE and the AV
  text-encoder pairing all come out of that one checkpoint. LoRAs splice in
  after the distilled LoRA as model-only loaders, because an LTX-2 video LoRA
  has nothing to say to a Gemma text encoder.
- **The `-img2img` workflows** scale with `ImageScaleBy`, so the result is a
  multiple of whatever was handed in rather than a size stated up front: 1 keeps
  it, 2 is an upscale. They then re-run the last `creativity` of the model's own
  schedule (0.5 by default; the Upscale template uses 0.2) so the model reworks
  what was handed in. Everything about it is an ordinary param: save a copy and
  change the numbers, or the scaler, or the model.
- **The two speech workflows are the only ones that need a custom node pack.**
  They say so in `requires`, which is checked at load: a graph using a node the
  app knows belongs to a pack, without declaring that pack, fails with the
  node's name rather than with ComfyUI's "node type not found" later. The
  container installs the pack at a pinned commit, and the README says how to do
  it by hand. Everything else here is core ComfyUI, `ace-step-song` included.
- **`breeze-tts-clone` carries the directed read as a switch**, not as a second
  workflow: `ComfySwitchNode` sends the save node to either Voice Clone (cfg 1,
  no instruction — the reference is the delivery) or Voice Direction (cfg 4, the
  same voice steered by words), and only the reached branch executes.
- **`ltx2-ia2v` is where a take becomes a performance.** `ltx2-i2v` already
  carries an audio latent, but an empty one: the sound it makes is the sound it
  imagined. Here the supplied clip is encoded into that latent and masked with
  `SolidMask(value 0)` — a noise mask of 0 means "keep this" — so the sampler
  cannot regenerate it and has to draw a picture that fits it. That is what
  makes the mouth match. The delta from `ltx2-i2v` is four nodes in
  (`LoadAudio`, `TrimAudioDuration`, `LTXVAudioVAEEncode`, `SetLatentNoiseMask`)
  and one out (`LTXVEmptyLatentAudio`); everything downstream is unchanged.
- **`minimax-h3-ia2v` pins the take differently.** H3's latent is one nested
  video-and-audio pair, and there is no noise mask to hold half of it still.
  Instead `MiniMaxH3AddGuide` encodes the clip with the audio VAE and anchors it
  at frame 0 in the conditioning, where the model reads it every step and never
  denoises it. The guide is cropped to the video's length by the node itself; a
  shorter clip leaves the tail for the model to generate.
- **`minimax-h3-*` count frames at 24 fps on a 17k + 5 grid.** The graph rounds
  `duration x 24` up onto that grid (5 s is 124 frames), so there is no fps
  param: H3 is trained at 24 and the node would snap anything else. The turbo
  LoRA is off by default, as in the template; on, it runs 8 steps instead of 20.
  The size grid is 32, which is why `size` now accepts it.
- **One number is the length of both.** `duration` trims the clip and, through
  `a * b + 1` against the frame rate, sets the frame count, so the video and the
  sound cannot disagree. A clip shorter than the window is padded and the model
  generates the tail — `LTXVConcatAVLatent` does that itself.
- **`ace-step-song` sets its length in two places on purpose.** The text encoder
  is told the duration so it writes an arrangement that fits, and the empty
  latent is told so there is somewhere to put it; both read one
  `PrimitiveFloat`, as the official template wires them, so they cannot drift
  apart. Its seed works the same way.
- `ltx2-i2v` needs a recent ComfyUI: the LTX-2.3 classes it uses
  (`LTXAVTextEncoderLoader`, `LTXVConcatAVLatent`, `LTXVImgToVideoInplace` and
  the rest) arrived with the model.

`frame-interpolate` is written by hand rather than imported: there is no
official template for it. It is the first bundled workflow that takes a video.
`LoadVideo` → `GetVideoComponents` splits the source into frames, sound and
frame rate; `FrameInterpolate` multiplies the frames; and one `PrimitiveInt`
feeds both the interpolator and a `ComfyMathExpression` that multiplies the
frame rate, so the result runs as long as the source and keeps its sound. The
model is picked from the `interpolation` class (`frame_interpolation/`), which
takes RIFE 4.25+ and FILM checkpoints, a raw `flownet.pkl` included.
