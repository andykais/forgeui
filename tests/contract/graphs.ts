import { join } from "@std/path";
import { loadWorkflowDir } from "../../src/workflows/loader.ts";
import { coerceParams } from "../../src/workflows/coerce.ts";
import { rewriteGraph } from "../../src/workflows/rewrite.ts";
import type {
  ApiGraph,
  LayoutBox,
  Manifest,
  Param,
  Workflow,
  WorkflowSource,
} from "../../src/workflows/types.ts";
import { tinyPng } from "../fixtures/png.ts";
import { tinyWav } from "../fixtures/wav.ts";
import { COMFY_URL, INPUT_DIR, PLACEHOLDER_DIR } from "./env.ts";

/**
 * Build a workflow's graphs the way the app queues them, and post them to a
 * real ComfyUI for its verdict. Both halves of the check share it:
 * `bundled_graphs_test.ts`, which wants every bundled workflow to pass, and
 * `negative_graphs_test.ts`, which feeds broken workflows through the same
 * code and wants each refused for the right reason. That second test is what
 * shows this machinery can fail at all.
 *
 * Model files are found by extension ({@link MODEL_FILE}) and written as
 * zero-byte stand-ins into a folder ComfyUI lists under every model key
 * (`scripts/with_comfy.ts`); input media get one stand-in per kind. ComfyUI
 * validates a whole graph inside `POST /prompt` before it opens a file, so
 * that is all a verdict needs.
 */

/**
 * File extensions ComfyUI loads from a model folder (weights, and the configs
 * `CheckpointLoader` and the like take); a value ending in one is a model file.
 */
export const MODEL_FILE =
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

/**
 * Answers to every param a run needs one for, whatever the workflow calls it.
 *
 * A model picker left empty gets a stand-in filename, as if the user had
 * picked a file. That is deliberate: this check is about whether ComfyUI
 * accepts the graph a user can build, and a user who turns on "Use an
 * upscale model" picks one. It also means this check can never notice a
 * picker the app lets through empty; the job pipeline refuses that before
 * ComfyUI sees it, and `tests/integration/jobs_test.ts` ("an upscale model
 * switched on but not picked is refused before ComfyUI sees it") is the test
 * for that.
 */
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

/** A workflow from disk, or a thrown error naming why it has no manifest. */
export async function loadWorkflow(
  dir: string,
  id: string,
  source: WorkflowSource,
): Promise<Workflow> {
  const workflow = await loadWorkflowDir(dir, id, source);
  if (!workflow.manifest) throw new Error(`${id}: ${workflow.error}`);
  return workflow;
}

export interface BuiltGraph {
  /** `<workflow id> [<variant>]`, e.g. `sd15 [steps=100]`. */
  label: string;
  graph: ApiGraph;
  /** Input files the graph names, by filename. */
  inputs: Map<string, Uint8Array>;
}

/** Every variant of a workflow, through `coerceParams` and `rewriteGraph`. */
export function buildGraphs(workflow: Workflow): BuiltGraph[] {
  const manifest = workflow.manifest!;
  const inputs = new Map<string, Uint8Array>();
  for (const param of manifest.params) {
    const file = inputFile(param.type);
    if (file) inputs.set(file[0], file[1]);
  }
  const base = baseAnswers(manifest);
  return variants(manifest).map(([name, change]) => {
    const { values } = coerceParams(manifest, { ...base, ...change }, {
      randomSeed: () => 42,
    });
    const { graph } = rewriteGraph({
      manifest,
      graph: workflow.apiGraph,
      params: values,
      jobId: `CONTRACT${workflow.id.toUpperCase().replace(/[^A-Z0-9]/g, "")}`,
    });
    return { label: `${workflow.id} [${name}]`, graph, inputs };
  });
}

export interface NodeErrors {
  [id: string]: {
    class_type: string;
    errors: { type: string; message: string; details: string }[];
  };
}

/** What ComfyUI said to one graph. */
export interface Verdict {
  label: string;
  status: number;
  nodeErrors: NodeErrors;
  /** `error.message` and `details`, for a refusal that names no node. */
  error: string;
  /**
   * A 200 with empty `node_errors`. A 200 alone is not enough: with more
   * than one output node, ComfyUI queues the outputs that validate and
   * reports the rest in `node_errors`.
   */
  accepted: boolean;
}

/** One line for a refused graph, naming each node and why. */
export function describeVerdict(verdict: Verdict): string {
  const nodes = Object.entries(verdict.nodeErrors).flatMap(([id, node]) =>
    node.errors.map((error) =>
      `node "${id}" (${node.class_type}): ${error.type}: ${
        error.details || error.message
      }`
    )
  ).join("; ");
  return `${verdict.label}: ${
    nodes || `${verdict.status} ${verdict.error}`.trim()
  }`;
}

/**
 * Post each graph to ComfyUI and collect its verdict. The stand-in files go
 * in first and come out after, and whatever ComfyUI queued is cleared: those
 * runs fail at the first loader on their own, and are never asserted on.
 */
export async function postGraphs(graphs: BuiltGraph[]): Promise<Verdict[]> {
  const written: string[] = [];
  const inputs = new Map(graphs.flatMap(({ inputs }) => [...inputs]));
  for (const [name, bytes] of inputs) {
    await Deno.writeFile(join(INPUT_DIR!, name), bytes);
    written.push(join(INPUT_DIR!, name));
  }
  for (
    const name of new Set(graphs.flatMap(({ graph }) => [...modelFiles(graph)]))
  ) {
    const path = join(PLACEHOLDER_DIR!, name);
    await Deno.mkdir(join(path, ".."), { recursive: true });
    await Deno.writeFile(path, new Uint8Array());
    written.push(path);
  }

  const verdicts: Verdict[] = [];
  try {
    for (const { label, graph } of graphs) {
      const response = await fetch(`${COMFY_URL}/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: graph, client_id: "forgeui-contract" }),
      });
      const body = await response.json() as {
        error?: { message?: string; details?: string };
        node_errors?: NodeErrors;
      };
      const nodeErrors = body.node_errors ?? {};
      verdicts.push({
        label,
        status: response.status,
        nodeErrors,
        error: `${body.error?.message ?? ""} ${body.error?.details ?? ""}`
          .trim(),
        accepted: response.ok && Object.keys(nodeErrors).length === 0,
      });
    }
  } finally {
    await fetch(`${COMFY_URL}/queue`, {
      method: "POST",
      body: JSON.stringify({ clear: true }),
    }).then((r) => r.body?.cancel());
    await fetch(`${COMFY_URL}/interrupt`, { method: "POST" })
      .then((r) => r.body?.cancel());
    for (const path of written) await Deno.remove(path).catch(() => {});
  }
  return verdicts;
}
