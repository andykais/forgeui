# ComfyUI v0.34.1 → v0.46.4: release highlights

A short summary of what each release added, compiled from the git history
between the tags. Minor releases (`v0.X.0`) are cut from master and carry most
of the changes. Patch releases are mostly partner-node additions, which are
paid cloud API nodes. Commits that a minor release re-lists from earlier patch
releases are counted only once, where they first shipped. Items marked
**[ForgeUI]** matter to this repo (see `COMFYUI-UPGRADE-v0.46.4.md`).

## v0.34.x (Aug 26 – Sep 7)

- **v0.34.1:** Partner nodes: WAN3-Prime, Recraft V4 Styles. Veo 2 / 3.0
  dropped.
- **v0.34.2:** HEVC video now remuxes correctly to mp4/mov (`hvc1`).
- **v0.34.3:** Lower memory for the Trellis 3D remesh. Fixed an attention
  kernel issue with fp32. MiniMax H3 Max option in partner nodes.
- **v0.34.4:** Partner nodes: Meta Muse Image, six new Tripo nodes, Claude
  Fable 5.1.
- **v0.34.5:** Partner nodes that run curated workflows on Comfy Cloud GPUs.
- **v0.34.6:** Retired partner models removed. GPT-6 Astra added.

## v0.35.x (Sep 9 – 14)

- **v0.35.0:** Introduces the **Comfy Compiler** (memory compiler / CUDA
  graphs). **Switch nodes accept disconnected inputs.** New VideoTrim /
  VideoCrop, colour-space conversion, Sparse Attention, File3DToMesh nodes.
  LTXV keyframe and latent-guide nodes. SenseNova U1.5, Pixal3D support. A long
  run of alpha-channel fixes across the image nodes. Respects container cgroup
  memory limits. AVIF in Save Image Advanced. Handles missing workflow media.
- **v0.35.1:** Partner nodes: Tripo v3 API, Gemini 3.8 Flash, MAI image 2.6.
- **v0.35.2:** RAM-cache sizing fix. MiniMax H3 Fun ControlNet works with
  the compiler. Partner nodes: Flux Video Edit, Bria Video Eraser.

## v0.36.0 (Sep 15)

- **Generic loops** in the execution engine (loop boundaries declared in the
  node schema).
- Video Concatenate node. Yue2 music model, Marigold v2. Faster rope on
  llama-family text encoders.
- The assets system splits records from content and gains structured event
  logs.

## v0.37.x (Sep 20 – 25)

- **v0.37.0:** Qwen-Image 2.1 and MoGe 3 support. CUDA graphs and w4a8 gemv
  for Qwen3.x text models. `--fast-disk` is auto-detected and the new
  `--disable-fast-disk` turns it off. The text encoder is kept on the GPU under
  dynamic VRAM. Lower WAN peak VRAM.
- **v0.37.1:** Partner nodes: Hunyuan Image 3.5.
- **v0.37.2:** TextGenerate gains a `system_prompt` input and a separate
  thinking output. Partner nodes: Claude Opus 5.5.
- **v0.37.3:** Ming-image support (pulled again in v0.37.4).
- **v0.37.4:** Reverts Ming-image.

## v0.38.x (Sep 29 – Oct 2)

- **v0.38.0:** **torchaudio dependency removed** [ForgeUI: the Breeze pack still
  needs it, so the Containerfile keeps installing it]. w6a8 quantization.
  Qwen-Image 2.1 union ControlNet and tiny VAE. ID-V2V. SeedVR2 optimised. HDR
  LogC3 / ACEScct colour spaces. Model files can name the attention backend
  per block. Faster Qwen3.5/3.8 on long contexts. Frontend 1.53.6.
- **v0.38.1:** Fixed the int8/int4 cache crash in Qwen Image 2.1.
- **v0.38.2:** Partner nodes: FLUX 3 Image, Grok Imagine Video 1.5 Lite.

## v0.39.x (Oct 5 – 7)

- **v0.39.0:** **`--offline` and `--disable-partner-nodes`**. The old
  `--disable-api-nodes` is now a deprecated alias for `--offline`. 16-bit float
  EXR saving. Higher-quality Save Video defaults. DynamicGroup widget input.
  Pinned memory is turned off automatically on integrated GPUs. Many fixes for
  asset-scan lock contention.
- **v0.39.1:** Partner nodes: Nano Banana 2.1.
- **v0.39.2:** Partner nodes: Kling Virtual Try-On, Vidu Q4, Crystal
  Upscaler.

## v0.40.0 (Oct 13)

- **The assets system is off unless `--enable-assets`** (on by default for the
  Windows standalone build). It now scans the output folder again.
- **Native LoRA stack loader nodes.** LoRAs can replace a model's per-layer
  attention config.
- Websocket messages can carry client-supplied **`workflow_metadata`**, also on
  preview frames.
- Local asset export API. Video metadata extracted on ingest. CameraAngle /
  CreateCameraInfo nodes. LatentOperationBlend.
- Governance enforcement for custom nodes. The `cryptography` dependency is
  removed. ARM64 NVIDIA portable build. CSP now allows `blob:`.

## v0.41.x (Oct 15 – 17)

- **v0.41.0:** Flux3-image support. ReferenceMultiLatent, Latent Geometry,
  ImageSDRToHDR nodes. MiniMax H3 LightVAE. A core `/default_workflow` route.
- **v0.41.1:** Partner nodes: Krea 3 Image.
- **v0.41.2 / v0.41.3:** Workflow-template updates only.

## v0.42.x (Oct 18 – 23)

- **v0.42.0:** MOSS-image support. Qwen 3.x performance part 2. Embedding
  models can load onto Qwen3.5. Fixed the webcam node. CPU no longer claims
  fp8/nvfp4/int8 support. Text generation cleans up after itself.
- **v0.42.1:** Prefetch graph-cleanup synchronisation fix.
- **v0.42.2:** MOSS-image colour-depth control. Partner nodes: FLUX 3 Max.
  Partner sign-in tokens renew themselves.
- **v0.42.3:** Single-head LoRAs for MiniMax-H3 PDD. Partner nodes: FIBO 2.0,
  HeyGen Voice.
- **v0.42.4:** An optional local agent through `comfy-agent`
  (`--enable-agent`).
- **v0.42.5:** Partner nodes: Ideogram SVG, PixVerse V6 Max, Meshy topology.

## v0.43.x (Oct 26 – 30)

- **v0.43.0:** **Branch node.** Pad Image node (mirror, pad to multiple).
  Fibo 2.0. MOSS-image edit LoRAs, merge node and rope scaling. NTK-aware rope
  scaling. **comfy-aimdo 0.6.0 and dynamic-VRAM KV caches.** Flux2 VAE fused
  through comfy-kitchen. ACEScg in EXR. Deploy-to-cloud endpoints. Pillow ≥ 10.1
  is now required.
- **v0.43.1:** `memfd_create` fix. Partner nodes: VEED Dubbing, Patina
  textures.
- **v0.43.2:** Partner nodes: Ideogram region edit, Flux Video Upscale
  targets.

## v0.44.x (Nov 3 – 6)

- **v0.44.0:** TextGenerateV2 with any number of image inputs. A node to set
  the VAE compute dtype. ProRes and chroma-subsampling options for video saving.
  PH3Image support. MiniMax-H3 context windows, latent upscaler and Sol-H3-VAE.
  `execution_meta` in the job-detail API. Fixed `fp8_e4m3fn_fast` under dynamic
  VRAM.
- **v0.44.1:** Partner nodes: GPT Image 2.6, Kling 4.0 Flash, Pika
  audio/video, Tencent HY LLM.
- **v0.44.2:** Partner nodes: Seedance 2.5 at 4K.

## v0.45.x (Nov 10 – 17)

- **v0.45.0:** **Combined parallel linear weights for Qwen 3.x** [ForgeUI: adds
  the `_combined_linear` attribute that forces the Breeze pin bump]. MiniMax-H3
  image model. WeVisOne-VL, RelayVSR. Texture rebaking / UltraTex. Video input
  for Qwen 3.x. Repetition and presence penalty in greedy decoding. A better
  error when the `pixel_space` VAE is picked by mistake. **Breeze TTS 2 partner
  nodes** (paid cloud; not the local pack ForgeUI uses).
- **v0.45.1:** Partner nodes: MiniMax H3 Image, LTX AlphaGen/SDR→HDR/Reframe.
- **v0.45.2:** "Fix for some workflows not working properly" (#17675).
- **v0.45.3 – v0.45.6:** Partner nodes only (Gemini, Seedance 2.5 Flash, Claude
  Fable 5.2, RMBG 3.0, Kling 4.0 Image, HeyGen Avatar 6). Several partner
  nodes move to Comfy Router.

## v0.46.x (Nov 18 – 28)

- **v0.46.0:** **DirectML support removed** (`--directml` is gone).
  `--force-output-rerun`. Video Deflicker node and faster RAFT optical flow.
  Split Image Channels node, and single-channel PNG in Save Image Advanced.
  PAN2 and Qwen3-1.7B text generation. SenseNova thinking and interleaved
  generation. Concatenate Video conforms clips to the first clip's frame rate
  and audio. Fixed a dynamic-VRAM schedule leak between models. Warns when a
  GPU that supports CUDA 13 is not using it. Frontend 1.58.5 → 1.59.6
  [ForgeUI: the embedded-editor load race shows up from frontend 1.59].
- **v0.46.1:** Partner nodes: Ideogram 4.6, Tripo Smart UV.
- **v0.46.2:** Partner nodes: Gemini/HeyGen Decision nodes, Kling 4K/HDR,
  partner audio resampling fix.
- **v0.46.3:** Partner nodes: Gemini 4 Neon, Claude via Comfy Router, Meshy N1,
  TypeSafe, Rodin fixes.
- **v0.46.4:** Partner nodes: MAGI-2, ChatGPT V2 / GPT-6.2.
