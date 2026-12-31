import type { InfotextFields, InfotextLora } from "./infotext.ts";

/**
 * What a ComfyUI API graph says a picture was made with (DESIGN.md §8.3).
 *
 * Nothing is guessed. The graph is walked back from what it saves to the
 * sampler that made it, and from the sampler along its own links: `positive`
 * to the text that was encoded, `model` through the LoRAs to the loader,
 * `sigmas` to the steps. A link that ends somewhere this does not know — two
 * prompts combined, text a language model wrote — leaves its field out, since
 * a missing prompt is better than the wrong one.
 */

interface Node {
  class_type: string;
  inputs: Record<string, unknown>;
}
type Link = [string, number];

const isLink = (value: unknown): value is Link =>
  Array.isArray(value) && value.length === 2 &&
  (typeof value[0] === "string" || typeof value[0] === "number") &&
  typeof value[1] === "number";

const has = (node: Node, ...keys: string[]) =>
  keys.every((key) => node.inputs[key] !== undefined);

/** Far longer than any real chain; what stops a graph that loops. */
const MAX_HOPS = 200;

export function fieldsFromGraph(value: unknown): InfotextFields {
  const graph = readNodes(value);
  const found = lastSampler(graph);
  return found === null ? {} : new Walk(graph).read(found);
}

function readNodes(value: unknown): Map<string, Node> {
  const nodes = new Map<string, Node>();
  if (typeof value !== "object" || value === null) return nodes;
  for (const [id, node] of Object.entries(value)) {
    const { class_type, inputs } = (node ?? {}) as Partial<Node>;
    if (
      typeof class_type === "string" && typeof inputs === "object" &&
      inputs !== null
    ) {
      nodes.set(id, { class_type, inputs });
    }
  }
  return nodes;
}

/** `KSampler` and its kind, `SamplerCustom`, or `SamplerCustomAdvanced`. */
function isSampler(node: Node): boolean {
  return has(node, "latent_image") &&
    (has(node, "positive", "model") || has(node, "guider"));
}

/**
 * The sampler nearest what the graph saves: with two passes, the one that
 * finished the picture. Null when what is saved came from two samplers side
 * by side, as nothing says which of them this file is.
 */
function lastSampler(graph: Map<string, Node>): Node | null {
  const consumed = new Set<string>();
  for (const node of graph.values()) {
    for (const input of Object.values(node.inputs)) {
      if (isLink(input)) consumed.add(String(input[0]));
    }
  }
  const samplers = new Set<Node>();
  const seen = new Set<string>();
  const ends = [...graph.keys()].filter((id) => !consumed.has(id));
  const saves = ends.filter((id) => /save/i.test(graph.get(id)!.class_type));
  const queue = saves.length > 0 ? saves : ends;
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const node = graph.get(id);
    if (node === undefined) continue;
    if (isSampler(node)) {
      samplers.add(node);
      continue;
    }
    for (const input of Object.values(node.inputs)) {
      if (isLink(input)) queue.push(String(input[0]));
    }
  }
  return samplers.size === 1 ? [...samplers][0]! : null;
}

class Walk {
  readonly #graph: Map<string, Node>;

  constructor(graph: Map<string, Node>) {
    this.#graph = graph;
  }

  read(sampler: Node): InfotextFields {
    const fields: InfotextFields = {};
    const set = <K extends keyof InfotextFields>(
      key: K,
      value: InfotextFields[K] | undefined,
    ) => {
      if (value !== undefined && value !== "") fields[key] = value;
    };
    // `SamplerCustomAdvanced` keeps the model, prompts and cfg on a guider.
    const guider = this.#node(sampler.inputs.guider) ?? sampler;
    set(
      "prompt",
      this.#prompt(
        guider.inputs.positive ??
          // `BasicGuider` has one prompt and no negative.
          guider.inputs.conditioning,
      ),
    );
    set("negative_prompt", this.#prompt(guider.inputs.negative));
    set("cfg", this.#number(guider.inputs.cfg));
    const { model, loras } = this.#model(guider.inputs.model);
    set("model", model);
    if (loras.length > 0) fields.loras = loras;

    const noise = this.#node(sampler.inputs.noise);
    set(
      "seed",
      this.#number(
        sampler.inputs.seed ?? sampler.inputs.noise_seed ??
          noise?.inputs.noise_seed,
      ),
    );
    set(
      "sampler",
      this.#string(
        sampler.inputs.sampler_name ??
          this.#node(sampler.inputs.sampler)?.inputs.sampler_name,
      ),
    );
    // One node holds the schedule, or a chain of them ending in it.
    for (
      let node: Node | null = has(sampler, "sigmas")
          ? this.#node(sampler.inputs.sigmas)
          : sampler,
        hops = 0;
      node !== null && hops < MAX_HOPS;
      node = this.#node(node.inputs.sigmas), hops++
    ) {
      if (fields.steps === undefined) {
        set("steps", this.#number(node.inputs.steps));
      }
      if (fields.scheduler === undefined) {
        set("scheduler", this.#string(node.inputs.scheduler));
      }
      if (fields.denoise === undefined) {
        set("denoise", this.#number(node.inputs.denoise));
      }
    }
    const latent = this.#node(sampler.inputs.latent_image);
    if (latent?.class_type.startsWith("Empty")) {
      const width = this.#number(latent.inputs.width);
      const height = this.#number(latent.inputs.height);
      if (width !== undefined && height !== undefined) {
        fields.width = width;
        fields.height = height;
      }
    }
    return fields;
  }

  /** The node a link leads to, through any switch set in the graph. */
  #node(value: unknown): Node | null {
    for (let hops = 0; isLink(value) && hops < MAX_HOPS; hops++) {
      const node = this.#graph.get(String(value[0]));
      if (node === undefined) return null;
      if (!has(node, "switch")) return node;
      const on = this.#literal(node.inputs.switch);
      if (typeof on !== "boolean") return null;
      value = on ? node.inputs.on_true : node.inputs.on_false;
    }
    return null;
  }

  /** A widget's value, or that of the primitive node wired into it. */
  #literal(value: unknown): unknown {
    for (let hops = 0; isLink(value) && hops < MAX_HOPS; hops++) {
      const { inputs } = this.#node(value) ?? { inputs: {} };
      value = (inputs as Node["inputs"]).value ??
        (inputs as Node["inputs"]).seed;
    }
    return value;
  }

  #number(value: unknown): number | undefined {
    const literal = this.#literal(value);
    return typeof literal === "number" && Number.isFinite(literal)
      ? literal
      : undefined;
  }

  #string(value: unknown): string | undefined {
    const literal = this.#literal(value);
    return typeof literal === "string" ? literal : undefined;
  }

  /** Back along a conditioning link to the text that was encoded. */
  #prompt(value: unknown): string | undefined {
    for (let hops = 0; hops < MAX_HOPS; hops++) {
      const node = this.#node(value);
      // Zeroed-out conditioning is the prompt's shape with nothing in it.
      if (node === null || node.class_type === "ConditioningZeroOut") {
        return undefined;
      }
      if (has(node, "text")) return this.#string(node.inputs.text);
      // SDXL's encoder has two prompts, nearly always the same one.
      if (has(node, "text_g", "text_l")) {
        const text = this.#string(node.inputs.text_g);
        return text === this.#string(node.inputs.text_l) ? text : undefined;
      }
      if (has(node, "conditioning")) {
        value = node.inputs.conditioning;
      } else if (has(node, "positive", "negative")) {
        // A ControlNet takes both and gives both back, in that order.
        value = isLink(value) && value[1] === 1
          ? node.inputs.negative
          : node.inputs.positive;
      } else {
        return undefined;
      }
    }
    return undefined;
  }

  /** Back along a model link: the LoRAs, in the order applied, and the file. */
  #model(value: unknown): { model?: string; loras: InfotextLora[] } {
    const loras: InfotextLora[] = [];
    for (let hops = 0; hops < MAX_HOPS; hops++) {
      const node = this.#node(value);
      if (node === null) break;
      const lora = this.#string(node.inputs.lora_name);
      if (lora !== undefined) {
        loras.unshift(loraOf(
          lora,
          this.#number(node.inputs.strength_model),
          this.#number(node.inputs.strength_clip),
        ));
      }
      const file = this.#string(node.inputs.ckpt_name) ??
        this.#string(node.inputs.unet_name);
      if (file !== undefined) return { model: file, loras };
      value = node.inputs.model;
    }
    return { loras };
  }
}

/** One LoRA; the text encoder's weight only when it is not the model's. */
export function loraOf(
  name: string,
  weight: number | undefined,
  clip: number | undefined,
): InfotextLora {
  return {
    name,
    ...(weight === undefined ? {} : { weight }),
    ...(clip === undefined || clip === weight ? {} : { weight_clip: clip }),
  };
}
