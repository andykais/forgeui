import { assertEquals } from "@std/assert";
import {
  exifUserComment,
  generationFromSidecar,
  type InfotextFields,
  orFromFile,
  parseA1111,
  parseCivitaiMeta,
  readInfotext,
  rereadInfotext,
} from "../../src/media/infotext.ts";
import { buildSidecar, serializeSidecarAscii } from "../../src/jobs/sidecar.ts";
import { fieldsFromGraph } from "../../src/media/comfy_graph.ts";
import {
  readChunks,
  serializeChunks,
  withTextChunk,
} from "../../src/jobs/png.ts";
import { tinyPng } from "../fixtures/png.ts";

const blank = () => tinyPng({ width: 1, height: 1 });

/**
 * DESIGN-MODEL-IMPORT §6. The A1111 grammar is the fiddly one — its settings
 * line is only the last line, its values contain commas, and a prompt that
 * ends in a colon must not be eaten as settings.
 */

Deno.test("A1111: prompt, negative prompt and settings", () => {
  const text = [
    "a photograph of an astronaut riding a horse",
    "Negative prompt: blurry, watermark",
    "Steps: 30, Sampler: DPM++ 2M Karras, CFG scale: 7, Seed: 2870305590, Size: 768x512, Model hash: 6ce0161689, Model: v1-5-pruned-emaonly",
  ].join("\n");
  const { format, fields } = parseA1111(text);
  assertEquals(format, "a1111-infotext");
  assertEquals(
    fields,
    {
      prompt: "a photograph of an astronaut riding a horse",
      negative_prompt: "blurry, watermark",
      steps: 30,
      cfg: 7,
      seed: 2870305590,
      sampler: "DPM++ 2M Karras",
      model: "v1-5-pruned-emaonly",
      model_hash: "6ce0161689",
      width: 768,
      height: 512,
    } satisfies InfotextFields,
  );
});

Deno.test("A1111: no negative prompt, and a multi-line prompt", () => {
  const text = "line one\nline two\nSteps: 20, Seed: 5";
  const { fields } = parseA1111(text);
  assertEquals(fields.prompt, "line one\nline two");
  assertEquals(fields.negative_prompt, undefined);
  assertEquals(fields.steps, 20);
});

Deno.test("A1111: a quoted value holding commas stays whole", () => {
  const text =
    'a cat\nSteps: 30, Hashes: {"model":"abc","lora:x":"def"}, Seed: 1, Sampler: Euler a';
  const { fields } = parseA1111(text);
  assertEquals(fields.seed, 1);
  assertEquals(fields.sampler, "Euler a");
  assertEquals(fields.steps, 30);
});

Deno.test("A1111: a prompt whose last line merely contains a colon", () => {
  // No settings line at all. Eating this as settings would lose the prompt,
  // which is the whole content of the file.
  const text = "a portrait\nlighting: dramatic and warm";
  const { fields } = parseA1111(text);
  assertEquals(fields.prompt, "a portrait\nlighting: dramatic and warm");
  assertEquals(fields.steps, undefined);
});

Deno.test("A1111: nothing parseable still yields the prompt", () => {
  const { fields } = parseA1111("just some words");
  assertEquals(fields.prompt, "just some words");
});

Deno.test("civitai meta: camelCase keys, hashes and lora resources", () => {
  const meta = {
    prompt: "a fox",
    negativePrompt: "blurry",
    steps: 28,
    cfgScale: 4.5,
    seed: 12345,
    sampler: "Euler",
    Size: "1024x1024",
    Model: "dreamshaper",
    hashes: { model: "abc123" },
    resources: [
      { type: "lora", name: "detail", weight: 0.8 },
      { type: "checkpoint", name: "dreamshaper" },
      { type: "lora", name: "style" },
    ],
  };
  const { format, fields } = parseCivitaiMeta(meta);
  assertEquals(format, "civitai-meta");
  assertEquals(fields.prompt, "a fox");
  assertEquals(fields.negative_prompt, "blurry");
  assertEquals(fields.cfg, 4.5);
  assertEquals(fields.width, 1024);
  assertEquals(fields.height, 1024);
  assertEquals(fields.model_hash, "abc123");
  assertEquals(fields.loras, [
    { name: "detail", weight: 0.8 },
    { name: "style" },
  ]);
});

/*
 * The next three are cut down from real answers of Civitai's images endpoint
 * (September 2026), one per way an image says what it was made with.
 */

Deno.test("civitai meta: A1111's resources carry each LoRA's short hash", () => {
  const { fields } = parseCivitaiMeta({
    prompt: "a lighthouse",
    Model: "dreamshaper_8",
    "Model hash": "879db523c3",
    hashes: { model: "879db523c3", "lora:more_details": "3b8aa1d351ef" },
    clipSkip: 2,
    resources: [
      {
        hash: "d1131f7207d6",
        name: "epi_noiseoffset2",
        type: "lora",
        weight: 0.65,
      },
      { hash: "3b8aa1d351ef", name: "more_details", type: "lora", weight: 0.4 },
      { hash: "879db523c3", name: "dreamshaper_8", type: "model" },
    ],
  });
  assertEquals(fields.model, "dreamshaper_8");
  assertEquals(fields.model_hash, "879db523c3");
  assertEquals(fields.clip_skip, 2);
  assertEquals(fields.loras, [
    { name: "epi_noiseoffset2", weight: 0.65, hash: "d1131f7207d6" },
    { name: "more_details", weight: 0.4, hash: "3b8aa1d351ef" },
  ]);
});

Deno.test("civitai meta: the site's generator names LoRAs by version", () => {
  const { fields } = parseCivitaiMeta({
    prompt: "an abstract painting",
    cfgScale: 7,
    clipSkip: 2,
    resources: [],
    civitaiResources: [
      { type: "checkpoint", modelVersionId: 290640, modelVersionName: "V6" },
      {
        type: "lora",
        weight: 1,
        modelVersionId: 1467389,
        modelVersionName: "Pony v2",
      },
      {
        type: "lora",
        weight: 0.8,
        modelVersionId: 1558543,
        modelVersionName: "Abstract Painting",
      },
      { type: "embed", modelVersionId: 106916, modelVersionName: "v1.0" },
    ],
  });
  assertEquals(fields.model, "V6");
  assertEquals(fields.model_version_id, 290640);
  assertEquals(fields.loras, [
    { name: "Pony v2", model_version_id: 1467389, weight: 1 },
    { name: "Abstract Painting", model_version_id: 1558543, weight: 0.8 },
  ]);
});

Deno.test("civitai meta: AIR URNs and version ids, one LoRA each", () => {
  const { fields } = parseCivitaiMeta({
    Model: "urn:air:sd1:checkpoint:civitai:4384@128713",
    // The same two LoRAs twice over: once untyped, once typed, and again
    // as URNs. Each is listed once.
    civitaiResources: [
      { weight: 1, modelVersionId: 646924 },
      { type: "checkpoint", modelVersionId: 128713 },
      { type: "lora", weight: 1, modelVersionId: 646924 },
      { type: "lora", weight: 0.5, modelVersionId: 87153 },
    ],
    additionalResources: [
      {
        name: "urn:air:sd1:lora:civitai:580018@646924",
        type: "lora",
        strength: 1,
      },
      {
        name: "urn:air:sd1:lora:civitai:82098@87153",
        type: "lora",
        strength: 0.5,
      },
    ],
  });
  assertEquals(fields.model_version_id, 128713);
  assertEquals(fields.loras, [
    { name: "Civitai version 646924", model_version_id: 646924, weight: 1 },
    { name: "Civitai version 87153", model_version_id: 87153, weight: 0.5 },
  ]);
});

Deno.test("A1111: LoRAs are read from the prompt's <lora:…> tags", () => {
  const { fields } = parseA1111(
    "a fox <lora:add_detail:0.7>, <lora:film grain:1>\nSteps: 20, Clip skip: 2",
  );
  assertEquals(fields.loras, [
    { name: "add_detail", weight: 0.7 },
    { name: "film grain", weight: 1 },
  ]);
  assertEquals(fields.clip_skip, 2);
});

Deno.test("civitai meta: an empty object is not an error", () => {
  const { format, fields } = parseCivitaiMeta({});
  assertEquals(format, "civitai-meta");
  assertEquals(fields, {});
});

Deno.test("readInfotext: a PNG carrying A1111 text under `parameters`", () => {
  const png = withTextChunk(
    blank(),
    "parameters",
    "a cat\nNegative prompt: dog\nSteps: 12, Seed: 7",
  );
  const { format, fields } = readInfotext(png);
  assertEquals(format, "a1111-infotext");
  assertEquals(fields.prompt, "a cat");
  assertEquals(fields.negative_prompt, "dog");
  assertEquals(fields.steps, 12);
});

Deno.test("readInfotext: SwarmUI's JSON under the same keyword", () => {
  const png = withTextChunk(
    blank(),
    "parameters",
    JSON.stringify({
      sui_image_params: {
        prompt: "a swarm cat",
        negativeprompt: "blurry",
        steps: 20,
        cfgscale: 7,
        seed: 99,
        model: "flux-dev",
        loras: ["grain", "fog"],
        loraweights: ["0.7", "1"],
        width: 1024,
        height: 768,
      },
    }),
  );
  const { format, fields } = readInfotext(png);
  assertEquals(format, "a1111-infotext");
  assertEquals(fields.prompt, "a swarm cat");
  assertEquals(fields.cfg, 7);
  assertEquals(fields.width, 1024);
  assertEquals(fields.model, "flux-dev");
  assertEquals(fields.loras, [
    { name: "grain", weight: 0.7 },
    { name: "fog", weight: 1 },
  ]);
});

Deno.test("readInfotext: a ComfyUI graph that saves nothing keeps the graph, with no fields", () => {
  const png = withTextChunk(
    blank(),
    "prompt",
    JSON.stringify({ "3": { class_type: "KSampler", inputs: { seed: 1 } } }),
  );
  const { format, fields, source } = readInfotext(png);
  assertEquals(format, "comfyui-workflow");
  assertEquals(fields, {});
  const graph = source as { prompt: Record<string, unknown> };
  assertEquals(Object.keys(graph.prompt), ["3"]);
});

/** A LoRA'd KSampler graph as the editor queues it, seed wired in. */
const COMFY_GRAPH = {
  "1": {
    class_type: "CheckpointLoaderSimple",
    inputs: { ckpt_name: "base.safetensors" },
  },
  "2": {
    class_type: "LoraLoader",
    inputs: {
      model: ["1", 0],
      clip: ["1", 1],
      lora_name: "first.safetensors",
      strength_model: 0.8,
      strength_clip: 0.8,
    },
  },
  "3": {
    class_type: "LoraLoader",
    inputs: {
      model: ["2", 0],
      clip: ["2", 1],
      lora_name: "second.safetensors",
      strength_model: 0.5,
      strength_clip: 1,
    },
  },
  "4": {
    class_type: "CLIPTextEncode",
    inputs: { text: "a heron", clip: ["3", 1] },
  },
  "5": {
    class_type: "CLIPTextEncode",
    inputs: { text: "blurry", clip: ["3", 1] },
  },
  "6": {
    class_type: "ControlNetApplyAdvanced",
    inputs: { positive: ["4", 0], negative: ["5", 0], strength: 1 },
  },
  "7": {
    class_type: "EmptyLatentImage",
    inputs: { width: 832, height: 1216, batch_size: 1 },
  },
  "8": { class_type: "PrimitiveInt", inputs: { value: 77 } },
  "9": {
    class_type: "KSampler",
    inputs: {
      model: ["3", 0],
      positive: ["6", 0],
      negative: ["6", 1],
      latent_image: ["7", 0],
      seed: ["8", 0],
      steps: 24,
      cfg: 6.5,
      sampler_name: "dpmpp_2m",
      scheduler: "karras",
      denoise: 1,
    },
  },
  "10": { class_type: "VAEDecode", inputs: { samples: ["9", 0] } },
  "11": { class_type: "SaveImage", inputs: { images: ["10", 0] } },
};

const COMFY_FIELDS: InfotextFields = {
  prompt: "a heron",
  negative_prompt: "blurry",
  cfg: 6.5,
  model: "base.safetensors",
  loras: [
    { name: "first.safetensors", weight: 0.8 },
    { name: "second.safetensors", weight: 0.5, weight_clip: 1 },
  ],
  seed: 77,
  sampler: "dpmpp_2m",
  steps: 24,
  scheduler: "karras",
  denoise: 1,
  width: 832,
  height: 1216,
};

Deno.test("readInfotext: a ComfyUI graph is read by following its links", () => {
  // Python's NaN, which ComfyUI writes and JSON does not have.
  const text = JSON.stringify(COMFY_GRAPH).replace(
    '"batch_size":1',
    '"batch_size":1,"is_changed":[NaN]',
  );
  const { format, fields, source } = readInfotext(
    withTextChunk(blank(), "prompt", text),
  );
  assertEquals(format, "comfyui-workflow");
  assertEquals(fields, COMFY_FIELDS);
  // Read again from what was stored, the same.
  assertEquals(rereadInfotext({ format, source })?.fields, COMFY_FIELDS);
});

Deno.test("a ComfyUI graph leaves out what its links do not settle", () => {
  const combined = {
    ...COMFY_GRAPH,
    "6": {
      class_type: "ConditioningCombine",
      inputs: { conditioning_1: ["4", 0], conditioning_2: ["5", 0] },
    },
  };
  const fields = fieldsFromGraph(combined);
  assertEquals(fields.prompt, undefined);
  assertEquals(fields.seed, 77);

  // Two samplers, each with its own save: nothing says which made the file.
  assertEquals(
    fieldsFromGraph({
      ...COMFY_GRAPH,
      "12": COMFY_GRAPH["9"],
      "13": { class_type: "VAEDecode", inputs: { samples: ["12", 0] } },
      "14": { class_type: "SaveImage", inputs: { images: ["13", 0] } },
    }),
    {},
  );
  // A loop ends, rather than hanging the page that asked.
  fieldsFromGraph({
    ...COMFY_GRAPH,
    "2": { class_type: "LoraLoader", inputs: { model: ["3", 0] } },
    "8": { class_type: "PrimitiveInt", inputs: { value: ["8", 0] } },
  });
  assertEquals(fieldsFromGraph("not a graph"), {});
});

Deno.test("a ComfyUI graph: a node with several outputs settles none of them", () => {
  const config = (inputs: Record<string, unknown>, wired: object) =>
    fieldsFromGraph({
      ...COMFY_GRAPH,
      "8": { class_type: "Config", inputs },
      "9": {
        ...COMFY_GRAPH["9"],
        inputs: { ...COMFY_GRAPH["9"].inputs, ...wired },
      },
    });
  const fields = config({ steps: 30, cfg: 4, seed: 999 }, {
    steps: ["8", 0],
    cfg: ["8", 1],
    seed: ["8", 2],
  });
  assertEquals([fields.steps, fields.cfg, fields.seed], [
    undefined,
    undefined,
    undefined,
  ]);
  // A seed node has the one setting, and only a seed is read from it.
  assertEquals(config({ seed: 999 }, { seed: ["8", 0] }).seed, 999);
  assertEquals(config({ seed: 999 }, { steps: ["8", 0] }).steps, undefined);
});

Deno.test("a ComfyUI graph: prompts from text nodes and per-encoder prompts", () => {
  const prompt = (encoder: Record<string, unknown>, text = {}) =>
    fieldsFromGraph({
      ...COMFY_GRAPH,
      "4": { class_type: "Encode", inputs: { clip: ["3", 1], ...encoder } },
      "20": { class_type: "Text Multiline", inputs: text },
    }).prompt;
  assertEquals(prompt({ text: ["20", 0] }, { text: "a fox" }), "a fox");
  assertEquals(prompt({ clip_l: "", t5xxl: "a fox" }), "a fox");
  assertEquals(prompt({ clip_l: "a fox", t5xxl: "a fox" }), "a fox");
  assertEquals(prompt({ clip_l: "fox", t5xxl: "a fox in snow" }), undefined);
});

Deno.test("a ComfyUI graph says when its LoRAs may not be all of them", () => {
  const first = { name: "first.safetensors", weight: 0.8 };
  // Node 3, between the first LoRA and the sampler, is each of these.
  const through = (class_type: string, inputs: Record<string, unknown>) => {
    const { loras, loras_incomplete, model } = fieldsFromGraph({
      ...COMFY_GRAPH,
      "3": { class_type, inputs },
    });
    return { loras, loras_incomplete, model };
  };
  const model = "base.safetensors";
  assertEquals(
    through("Power Lora Loader (rgthree)", {
      model: ["2", 0],
      PowerLoraLoaderHeaderWidget: { type: "PowerLoraLoaderHeaderWidget" },
      lora_1: { on: true, lora: "b.safetensors", strength: 0.8 },
      lora_2: { on: false, lora: "off.safetensors", strength: 1 },
      lora_3: { on: true, lora: "c.safetensors", strength: 1, strengthTwo: 0 },
    }),
    {
      loras: [first, { name: "b.safetensors", weight: 0.8 }, {
        name: "c.safetensors",
        weight: 1,
        weight_clip: 0,
      }],
      loras_incomplete: undefined,
      model,
    },
  );
  assertEquals(through("ModelSamplingSD3", { model: ["2", 0], shift: 3 }), {
    loras: [first],
    loras_incomplete: undefined,
    model,
  });
  assertEquals(
    through("CR Apply LoRA Stack", { model: ["2", 0], lora_stack: ["8", 0] }),
    { loras: [first], loras_incomplete: true, model },
  );
  assertEquals(
    through("ModelMergeSimple", { model1: ["2", 0], model2: ["1", 0] }),
    { loras: undefined, loras_incomplete: true, model: undefined },
  );
});

Deno.test("orFromFile: a Civitai meta with only a size gives way to the file", () => {
  const png = withTextChunk(blank(), "parameters", "a fox\nSteps: 9, Seed: 4");
  const thin = parseCivitaiMeta({ Size: "34x9" });
  const raw = orFromFile(thin, png);
  const fields = { prompt: "a fox", steps: 9, seed: 4, width: 34, height: 9 };
  assertEquals(raw.format, "a1111-infotext");
  assertEquals(raw.fields, fields);
  assertEquals(raw.meta, { Size: "34x9" });
  assertEquals(rereadInfotext({ ...raw })?.fields, fields);
  // One that says something stands, and so does a thin one on a bare file.
  const full = parseCivitaiMeta({ prompt: "a hen" });
  assertEquals(orFromFile(full, png), full);
  assertEquals(orFromFile(thin, blank()), thin);
});

Deno.test("readInfotext: text outside Latin-1, in an iTXt chunk", () => {
  const body = new TextEncoder().encode(
    "parameters\0\0\0\0\0een reiger 鷺\nSteps: 9, Seed: 4",
  );
  const chunks = readChunks(blank());
  chunks.splice(1, 0, { type: "iTXt", data: body });
  const { fields } = readInfotext(serializeChunks(chunks));
  assertEquals(fields.prompt, "een reiger 鷺");
  assertEquals(fields.steps, 9);
});

Deno.test("generationFromSidecar: settings from the graph that ran, the rest from the params", () => {
  const generation = generationFromSidecar(buildSidecar({
    job_id: "01JOB",
    created_at: new Date(0),
    workflow: { id: "w", name: "W", hash: "h", family: null, kind: "image" },
    params: {
      prompt: "asked for",
      seed: 77,
      size: [832, 1216],
      // The turbo switch is on: these 50 steps are not the ones that ran.
      steps: 50,
      turbo: true,
      loras: [{ name: "first.safetensors", strength_model: 0.8 }],
    },
    models: [{ role: "lora", name: "first.safetensors", hash: "sha256:ab" }],
    api_graph: COMFY_GRAPH,
    outputs: [{ file: "a.png", kind: "image" }],
  }));
  assertEquals(generation, {
    ...COMFY_FIELDS,
    from: "forgeui-sidecar",
    workflow: { id: "w", name: "W" },
    prompt: "asked for",
    loras: [
      { name: "first.safetensors", weight: 0.8, hash: "ab" },
      { name: "second.safetensors", weight: 0.5, weight_clip: 1 },
    ],
    workflow_params: { turbo: true },
  });
});

Deno.test("readInfotext: our own sidecar wins over everything else", () => {
  const sidecar = buildSidecar({
    job_id: "01JOB",
    created_at: new Date(0),
    workflow: {
      id: "sd15",
      name: "SD 1.5",
      hash: "h",
      family: "sd15",
      kind: "image",
    },
    params: { prompt: "ours", seed: 42, steps: 8 },
    models: [{ role: "checkpoint", name: "sd15.safetensors", hash: "abc" }],
    api_graph: null,
    outputs: [{ file: "a.png", kind: "image" }],
  });
  const png = withTextChunk(
    withTextChunk(blank(), "parameters", "theirs\nSteps: 99"),
    "forgeui",
    serializeSidecarAscii(sidecar),
  );
  const { format, fields } = readInfotext(png);
  assertEquals(format, "forgeui-sidecar");
  assertEquals(fields.prompt, "ours");
  assertEquals(fields.seed, 42);
  assertEquals(fields.model, "sd15.safetensors");
  assertEquals(fields.model_hash, "abc");
});

Deno.test("readInfotext: a PNG with nothing in it", () => {
  assertEquals(readInfotext(blank()).format, "unknown");
});

Deno.test("readInfotext: bytes that are not an image at all", () => {
  assertEquals(
    readInfotext(new TextEncoder().encode("hello")).format,
    "unknown",
  );
});

Deno.test("exifUserComment: UTF-16 behind the UNICODE prefix", () => {
  const text = "a jpeg cat\nSteps: 4, Seed: 3";
  const jpeg = jpegWithUserComment(text);
  assertEquals(exifUserComment(jpeg), text);
  const { format, fields } = readInfotext(jpeg);
  assertEquals(format, "a1111-infotext");
  assertEquals(fields.prompt, "a jpeg cat");
  assertEquals(fields.seed, 3);
});

Deno.test("exifUserComment: absent where there is no EXIF", () => {
  assertEquals(exifUserComment(blank()), null);
});

/**
 * A minimal big-endian JPEG: SOI, an APP1 holding a TIFF header with one IFD
 * entry for UserComment, then EOI. Enough to exercise the walk; not a file any
 * decoder would render.
 */
function jpegWithUserComment(text: string): Uint8Array {
  const prefix = new TextEncoder().encode("UNICODE\0");
  const body = new Uint8Array(text.length * 2);
  const bodyView = new DataView(body.buffer);
  for (let i = 0; i < text.length; i++) {
    bodyView.setUint16(i * 2, text.charCodeAt(i), false); // UTF-16BE
  }
  const comment = new Uint8Array(prefix.length + body.length);
  comment.set(prefix, 0);
  comment.set(body, prefix.length);

  // TIFF: header (8) + IFD count (2) + one entry (12) + next-IFD (4).
  const ifdAt = 8;
  const dataAt = ifdAt + 2 + 12 + 4;
  const tiff = new Uint8Array(dataAt + comment.length);
  const view = new DataView(tiff.buffer);
  tiff[0] = 0x4d;
  tiff[1] = 0x4d; // big endian
  view.setUint16(2, 0x2a, false);
  view.setUint32(4, ifdAt, false);
  view.setUint16(ifdAt, 1, false); // one entry
  view.setUint16(ifdAt + 2, 0x9286, false); // UserComment
  view.setUint16(ifdAt + 4, 7, false); // UNDEFINED
  view.setUint32(ifdAt + 6, comment.length, false);
  view.setUint32(ifdAt + 10, dataAt, false);
  view.setUint32(ifdAt + 14, 0, false); // no next IFD
  tiff.set(comment, dataAt);

  const header = new TextEncoder().encode("Exif\0\0");
  // SOI + APP1 marker + the segment (which counts its own length word) + EOI.
  const app1 = new Uint8Array(2 + 2 + (2 + header.length + tiff.length) + 2);
  const appView = new DataView(app1.buffer);
  app1[0] = 0xff;
  app1[1] = 0xd8; // SOI
  app1[2] = 0xff;
  app1[3] = 0xe1; // APP1
  const segment = new Uint8Array(2 + header.length + tiff.length);
  new DataView(segment.buffer).setUint16(0, segment.length, false);
  segment.set(header, 2);
  segment.set(tiff, 2 + header.length);
  app1.set(segment, 4);
  appView.setUint16(app1.length - 2, 0xffd9, false); // EOI
  return app1;
}
