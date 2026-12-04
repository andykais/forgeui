import { join } from "@std/path";
import {
  loadWorkflowDir,
  shippedBundledDir,
} from "../../src/workflows/loader.ts";
import { coerceParams } from "../../src/workflows/coerce.ts";
import { rewriteGraph } from "../../src/workflows/rewrite.ts";
import type {
  ApiGraph,
  LayoutBox,
  Manifest,
  Param,
} from "../../src/workflows/types.ts";
import { tinyPng } from "../fixtures/png.ts";
import { tinyWav } from "../fixtures/wav.ts";
import { COMFY_URL, contractTest, INPUT_DIR, PLACEHOLDER_DIR } from "./env.ts";

/**
 * Every bundled workflow, as the app would queue it, validated by a real
 * ComfyUI (issue #65). No GPU and no weights: ComfyUI checks a whole graph
 * inside `POST /prompt`, before it opens any file — node types, required
 * inputs, link types, value ranges, enum values, and that each model file
 * exists. The model files here are zero-byte stand-ins with the right names,
 * which is enough to get through that check and no further.
 *
 * The verdict is the reply to `POST /prompt` and nothing else. Whatever runs
 * afterwards fails within milliseconds at the first loader, on an empty file,
 * and is never asserted on; validation does not wait for the queue, so even a
 * stuck run could not change a result here.
 *
 * Nothing in this file names a workflow, a model or a param key. It walks
 * `workflows/bundled/`, builds each graph through `coerceParams` and
 * `rewriteGraph`, and tries:
 *
 * - the defaults,
 * - each bool param flipped,
 * - each option of each enum param,
 * - each int and float param at its manifest's `min` and at its `max`,
 * - each boxes param with a filled layout,
 * - every bool param flipped at once,
 *
 * because a switch or an enum decides which nodes run and what they hold,
 * and ComfyUI refuses a number outside the node's own range. A new workflow
 * is covered by adding it; a new node pack needs its pin in
 * `scripts/setup-comfy.sh`; a new kind of input file needs a line in
 * {@link inputFile}.
 *
 * Not tried: other combinations of switches and enums than the two above,
 * since the count multiplies, and `size`, whose manifest declares no range.
 * Model files are found by extension ({@link MODEL_FILE}); a loader that
 * takes a name with no extension fails here as "value not in list" until the
 * pattern learns it, loudly rather than silently. All model files share one
 * placeholder folder that every loader lists, so whether a model of a given
 * class sits in a folder its loader can see is not checked here.
 *
 * ```sh
 * FORGEUI_COMFY_CHECKPOINT=0 deno task comfy:setup   # once; no weights needed
 * deno task test:comfy:graphs
 * ```
 *
 * Not covered, because it needs weights: tensor shapes, custom-node runtime
 * errors, what the outputs look like (docs/HARDWARE-CHECKLIST.md).
 */

/**
 * File extensions ComfyUI loads from a model folder (weights, and the configs
 * `CheckpointLoader` and the like take); a value ending in one is a model file.
 */
const MODEL_FILE =
  /\.(safetensors|sft|ckpt|pt|pt2|pth|bin|pkl|gguf|onnx|yaml|json)$/i;

/** One stand-in per input kind, written into ComfyUI's input folder. */
function inputFile(type: Param["type"]): [string, Uint8Array] | null {
  switch (type) {
    case "image":
    case "mask":
      return ["forgeui-contract.png", tinyPng({ width: 64, height: 64 })];
    case "audio":
      return ["forgeui-contract.wav", tinyWav()];
    case "video":
      // ComfyUI's check is that the file exists; it is opened only on a run.
      return ["forgeui-contract.mp4", new Uint8Array()];
    default:
      return null;
  }
}

/** Answers to every param a run needs one for, whatever the workflow calls it. */
function baseAnswers(manifest: Manifest): Record<string, unknown> {
  const answers: Record<string, unknown> = {};
  for (const param of manifest.params) {
    const file = inputFile(param.type);
    if (file) {
      answers[param.key] = file[0];
    } else if (param.type === "text" && param.required) {
      answers[param.key] = "a granite bowl of figs";
    } else if (param.type === "lora_list") {
      answers[param.key] = [{
        name: "forgeui-contract-lora.safetensors",
        strength_model: 0.8,
      }];
    } else if (
      (param.type === "model" || param.type === "text_encoder" ||
        param.type === "vae") && !param.default
    ) {
      // A picker with nothing chosen (the upscale model behind a switch, say)
      // is a user who has not picked yet; stand in for the file they would.
      answers[param.key] = `forgeui-contract-${param.key}.safetensors`;
    }
  }
  return answers;
}

/**
 * A layout with one of each kind of box, so every field `CreateBoundingBoxes`
 * reads is filled and the character list is not empty.
 */
const LAYOUT: LayoutBox[] = [
  { type: "obj", bbox: [0, 0, 1000, 1000], desc: "a misty valley" },
  {
    type: "obj",
    bbox: [300, 150, 1000, 850],
    desc: "a kneeling knight",
    character: true,
  },
  {
    type: "text",
    bbox: [40, 0, 300, 1000],
    desc: "huge serif capitals",
    text: "FORGE",
    color_palette: ["#c8a04a", "#1d1d1d"],
  },
];

/**
 * The defaults, then one change at a time (each bool flipped, each enum
 * option, each number at its manifest's min and max, a filled layout), then
 * every bool flipped at once.
 */
function variants(manifest: Manifest): [string, Record<string, unknown>][] {
  const out: [string, Record<string, unknown>][] = [["defaults", {}]];
  const allFlipped: Record<string, unknown> = {};
  for (const param of manifest.params) {
    if (param.type === "bool") {
      const flipped = !(param.default ?? false);
      out.push([`${param.key}=${flipped}`, { [param.key]: flipped }]);
      allFlipped[param.key] = flipped;
    }
    if (param.type === "enum") {
      for (const option of param.options ?? []) {
        out.push([`${param.key}=${option}`, { [param.key]: option }]);
      }
    }
    // A manifest range wider than the node's is refused only once a user
    // reaches the end of it.
    if (param.type === "int" || param.type === "float") {
      for (const bound of [param.min, param.max]) {
        if (bound !== undefined) {
          out.push([`${param.key}=${bound}`, { [param.key]: bound }]);
        }
      }
    }
    if (param.type === "boxes") {
      out.push([`${param.key}=layout`, { [param.key]: LAYOUT }]);
    }
  }
  if (Object.keys(allFlipped).length > 1) {
    out.push(["every bool flipped", allFlipped]);
  }
  return out;
}

function modelFiles(graph: ApiGraph): Set<string> {
  const names = new Set<string>();
  for (const node of Object.values(graph)) {
    for (const value of Object.values(node.inputs)) {
      if (typeof value === "string" && MODEL_FILE.test(value)) names.add(value);
    }
  }
  return names;
}

interface NodeErrors {
  [id: string]: {
    class_type: string;
    errors: { type: string; message: string; details: string }[];
  };
}

function describe(nodeErrors: NodeErrors): string {
  return Object.entries(nodeErrors).flatMap(([id, node]) =>
    node.errors.map((error) =>
      `node "${id}" (${node.class_type}): ${error.type}: ${
        error.details || error.message
      }`
    )
  ).join("; ");
}

contractTest(
  "every bundled workflow, as the app queues it, passes a real ComfyUI's validation",
  async () => {
    const graphs: { label: string; graph: ApiGraph }[] = [];
    const inputs = new Map<string, Uint8Array>();
    const root = shippedBundledDir();
    for await (const entry of Deno.readDir(root)) {
      if (!entry.isDirectory || entry.name.startsWith(".")) continue;
      const workflow = await loadWorkflowDir(
        join(root, entry.name),
        entry.name,
        "bundled",
      );
      if (!workflow.manifest) {
        throw new Error(`${entry.name}: ${workflow.error}`);
      }
      const manifest = workflow.manifest;
      for (const param of manifest.params) {
        const file = inputFile(param.type);
        if (file) inputs.set(file[0], file[1]);
      }
      const base = baseAnswers(manifest);
      for (const [name, change] of variants(manifest)) {
        const { values } = coerceParams(manifest, { ...base, ...change }, {
          randomSeed: () => 42,
        });
        const { graph } = rewriteGraph({
          manifest,
          graph: workflow.apiGraph,
          params: values,
          jobId: `CONTRACT${
            entry.name.toUpperCase().replace(/[^A-Z0-9]/g, "")
          }`,
        });
        graphs.push({ label: `${entry.name} [${name}]`, graph });
      }
    }

    const written: string[] = [];
    for (const [name, bytes] of inputs) {
      await Deno.writeFile(join(INPUT_DIR!, name), bytes);
      written.push(join(INPUT_DIR!, name));
    }
    for (
      const name of new Set(
        graphs.flatMap(({ graph }) => [...modelFiles(graph)]),
      )
    ) {
      const path = join(PLACEHOLDER_DIR!, name);
      await Deno.mkdir(join(path, ".."), { recursive: true });
      await Deno.writeFile(path, new Uint8Array());
      written.push(path);
    }

    const failures: string[] = [];
    try {
      for (const { label, graph } of graphs) {
        const response = await fetch(`${COMFY_URL}/prompt`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            prompt: graph,
            client_id: "forgeui-contract",
          }),
        });
        const body = await response.json() as {
          prompt_id?: string;
          error?: { message?: string; details?: string };
          node_errors?: NodeErrors;
        };
        // A 200 is not enough: with more than one output node, ComfyUI queues
        // the outputs that validate and reports the rest in node_errors.
        const nodeErrors = body.node_errors ?? {};
        if (!response.ok || Object.keys(nodeErrors).length > 0) {
          failures.push(
            `${label}: ${
              describe(nodeErrors) ||
              `${response.status} ${body.error?.message ?? ""} ${
                body.error?.details ?? ""
              }`.trim()
            }`,
          );
        }
      }
    } finally {
      // The runs behind those prompts fail on their own; don't leave them
      // queued for the next test.
      await fetch(`${COMFY_URL}/queue`, {
        method: "POST",
        body: JSON.stringify({ clear: true }),
      }).then((r) => r.body?.cancel());
      await fetch(`${COMFY_URL}/interrupt`, { method: "POST" })
        .then((r) => r.body?.cancel());
      for (const path of written) await Deno.remove(path).catch(() => {});
    }

    if (failures.length > 0) {
      throw new Error(
        `${failures.length} of ${graphs.length} graphs refused by ComfyUI:\n` +
          failures.map((line) => `  - ${line}`).join("\n"),
      );
    }
    console.log(`${graphs.length} graphs validated`);
  },
  { placeholders: true },
);
