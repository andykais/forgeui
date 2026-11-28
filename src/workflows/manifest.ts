import { MODEL_CLASSES, type ModelClass } from "../config/types.ts";
import {
  type ApiGraph,
  type BoolSwitch,
  type EnumSource,
  FAMILIES,
  type Family,
  isLink,
  type LoraChain,
  type LoraRow,
  type Manifest,
  type ManifestOutput,
  type ManifestSection,
  MODEL_PARAM_CLASS,
  type ModelFilter,
  type ModelParamType,
  type Param,
  PARAM_TYPES,
  type ParamType,
  type ParamWhen,
  WORKFLOW_CATEGORIES,
  WORKFLOW_KINDS,
  type WorkflowCategory,
  type WorkflowKind,
} from "./types.ts";
import { CORE_NODES, outputSlot, PACK_OF_NODE } from "./nodes.ts";
import { whenChain } from "./visibility.ts";
import { parseBoxes } from "./boxes.ts";

export class ManifestError extends Error {
  override readonly name = "ManifestError";
}

function fail(where: string, expected: string): never {
  throw new ManifestError(`${where}: expected ${expected}`);
}

function record(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(where, "an object");
  }
  return value as Record<string, unknown>;
}

function str(value: unknown, where: string): string {
  if (typeof value !== "string") fail(where, "a string");
  return value;
}

function nonEmptyStr(value: unknown, where: string): string {
  const text = str(value, where);
  if (text.trim().length === 0) fail(where, "a non-empty string");
  return text;
}

function num(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail(where, "a number");
  }
  return value;
}

function bool(value: unknown, where: string): boolean {
  if (typeof value !== "boolean") fail(where, "true or false");
  return value;
}

function array(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) fail(where, "a list");
  return value;
}

function oneOf<T extends string>(
  value: unknown,
  where: string,
  allowed: readonly T[],
): T {
  const text = str(value, where);
  if (!allowed.includes(text as T)) {
    fail(where, `one of ${allowed.join(", ")}`);
  }
  return text as T;
}

function nullable<T>(
  value: unknown,
  read: (value: unknown) => T,
): T | null {
  return value === null || value === undefined ? null : read(value);
}

/** `"6.text"` → node `6`, input `text`. */
export function parseBind(
  bind: string,
  where: string,
): { node: string; input: string } {
  const dot = bind.indexOf(".");
  if (dot <= 0 || dot === bind.length - 1) {
    fail(where, 'a "<node_id>.<input>" binding');
  }
  return { node: bind.slice(0, dot), input: bind.slice(dot + 1) };
}

function assertBindTarget(
  graph: ApiGraph | null,
  bind: string,
  where: string,
): void {
  const { node, input } = parseBind(bind, where);
  if (!graph) return;
  const target = graph[node];
  if (!target) {
    throw new ManifestError(`${where}: no node "${node}" in workflow.api.json`);
  }
  if (!(input in target.inputs)) {
    throw new ManifestError(
      `${where}: node ${node} (${target.class_type}) has no input "${input}"`,
    );
  }
  if (isLink(target.inputs[input])) {
    throw new ManifestError(
      `${where}: node ${node}.${input} is fed by a link, so it cannot be bound`,
    );
  }
}

/** `"1.MODEL"` → the node and the slot the chain starts from (§4.4). */
export function assertChainSource(
  graph: ApiGraph | null,
  reference: string,
  where: string,
): void {
  const { node, input: outputName } = parseBind(reference, where);
  if (!graph) return;
  const target = graph[node];
  if (!target) {
    throw new ManifestError(`${where}: no node "${node}" in workflow.api.json`);
  }
  if (outputSlot(target.class_type, outputName) === null) {
    throw new ManifestError(
      `${where}: ${target.class_type} has no output "${outputName}" ` +
        `(use a slot index such as "${node}.0" for nodes the app has no schema for)`,
    );
  }
}

function assertChainTarget(
  graph: ApiGraph | null,
  bind: string,
  where: string,
): void {
  const { node, input } = parseBind(bind, where);
  if (!graph) return;
  const target = graph[node];
  if (!target) {
    throw new ManifestError(`${where}: no node "${node}" in workflow.api.json`);
  }
  if (!isLink(target.inputs[input])) {
    throw new ManifestError(
      `${where}: node ${node}.${input} must be fed by a link for the LoRA chain to rewire it`,
    );
  }
}

/**
 * A checkbox that re-links one input (§4.4). Both sources are validated as
 * chain sources — they have to name an output that exists — and the input
 * itself has to be one a link can feed, so a graph that the manifest has
 * drifted from is rejected at load rather than at submit.
 */
function boolSwitch(
  graph: ApiGraph | null,
  value: unknown,
  where: string,
): BoolSwitch {
  const raw = record(value, where);
  const input = nonEmptyStr(raw.input, `${where}.input`);
  const on = nonEmptyStr(raw.on, `${where}.on`);
  const off = nonEmptyStr(raw.off, `${where}.off`);
  assertChainTarget(graph, input, `${where}.input`);
  assertChainSource(graph, on, `${where}.on`);
  assertChainSource(graph, off, `${where}.off`);
  return { input, on, off };
}

/**
 * `{ "param": "turbo", "is": false }` — when this param applies at all
 * (§4.3). The key it names is checked against the manifest afterwards, once
 * every param is known; here there is only the shape.
 */
function paramWhen(value: unknown, where: string): ParamWhen {
  const raw = record(value, where);
  const is = raw.is;
  if (
    typeof is !== "string" && typeof is !== "number" && typeof is !== "boolean"
  ) {
    fail(`${where}.is`, "a string, a number or a boolean to compare against");
  }
  return { param: nonEmptyStr(raw.param, `${where}.param`), is };
}

function filter(value: unknown, where: string): ModelFilter | undefined {
  if (value === undefined) return undefined;
  const raw = record(value, where);
  const out: ModelFilter = {};
  if (raw.family !== undefined) {
    out.family = oneOf<Family>(raw.family, `${where}.family`, FAMILIES);
  }
  if (raw.class !== undefined) {
    out.class = oneOf<ModelClass>(raw.class, `${where}.class`, MODEL_CLASSES);
  }
  return out;
}

function loraRows(value: unknown, where: string): LoraRow[] {
  return array(value, where).map((row, i) => {
    const at = `${where}[${i}]`;
    const raw = record(row, at);
    const strengthModel = num(raw.strength_model ?? 1, `${at}.strength_model`);
    return {
      name: nonEmptyStr(raw.name, `${at}.name`),
      strength_model: strengthModel,
      strength_clip: num(
        raw.strength_clip ?? strengthModel,
        `${at}.strength_clip`,
      ),
    };
  });
}

function chain(value: unknown, where: string): LoraChain {
  const raw = record(value, where);
  const modelTo = array(raw.model_to, `${where}.model_to`).map((entry, i) =>
    nonEmptyStr(entry, `${where}.model_to[${i}]`)
  );
  if (modelTo.length === 0) {
    fail(`${where}.model_to`, "at least one input to rewire");
  }
  const clipFrom = nullable(
    raw.clip_from,
    (v) => nonEmptyStr(v, `${where}.clip_from`),
  );
  const clipTo = raw.clip_to === null || raw.clip_to === undefined
    ? null
    : array(raw.clip_to, `${where}.clip_to`).map((entry, i) =>
      nonEmptyStr(entry, `${where}.clip_to[${i}]`)
    );
  if ((clipFrom === null) !== (clipTo === null || clipTo.length === 0)) {
    throw new ManifestError(
      `${where}: clip_from and clip_to must both be set, or both be null for ` +
        `model-only LoRAs (§4.4)`,
    );
  }
  return {
    model_from: nonEmptyStr(raw.model_from, `${where}.model_from`),
    clip_from: clipFrom,
    model_to: modelTo,
    clip_to: clipTo && clipTo.length > 0 ? clipTo : null,
  };
}

function validateParam(
  value: unknown,
  where: string,
  graph: ApiGraph | null,
): Param {
  const raw = record(value, where);
  const key = nonEmptyStr(raw.key, `${where}.key`);
  if (!/^[a-z][a-z0-9_]*$/.test(key)) {
    fail(
      `${where}.key`,
      "a lower_snake_case identifier (it is the key in params and sidecars)",
    );
  }
  const at = `${where} (${key})`;
  const type = oneOf<ParamType>(raw.type, `${at}.type`, PARAM_TYPES);
  const common = {
    key,
    ...(raw.label !== undefined
      ? { label: nonEmptyStr(raw.label, `${at}.label`) }
      : {}),
    ...(raw.description !== undefined
      ? { description: str(raw.description, `${at}.description`) }
      : {}),
    ...(raw.required !== undefined
      ? { required: bool(raw.required, `${at}.required`) }
      : {}),
    ...(raw.advanced !== undefined
      ? { advanced: bool(raw.advanced, `${at}.advanced`) }
      : {}),
    ...(raw.when !== undefined
      ? { when: paramWhen(raw.when, `${at}.when`) }
      : {}),
    ...(raw.section !== undefined
      ? { section: nonEmptyStr(raw.section, `${at}.section`) }
      : {}),
  };
  if (common.section !== undefined && common.advanced === true) {
    fail(
      `${at}.section`,
      "a param in a section is not also advanced; it is in one or the other",
    );
  }

  const scalarBind = (): string => {
    const bind = nonEmptyStr(raw.bind, `${at}.bind`);
    assertBindTarget(graph, bind, `${at}.bind`);
    return bind;
  };

  /**
   * A model pick may land in more than one input: one file read by several
   * loaders is one choice, not several (§4.6). Every target is checked, so a
   * list that names a node the graph has not got fails at load like any
   * other binding.
   */
  const modelBind = (): string | string[] => {
    if (!Array.isArray(raw.bind)) return scalarBind();
    const binds = array(raw.bind, `${at}.bind`);
    if (binds.length === 0) fail(`${at}.bind`, "at least one input to bind");
    return binds.map((bind, i) => {
      const one = nonEmptyStr(bind, `${at}.bind[${i}]`);
      assertBindTarget(graph, one, `${at}.bind[${i}]`);
      return one;
    });
  };

  switch (type) {
    case "text":
      return {
        ...common,
        type,
        bind: scalarBind(),
        ...(raw.default !== undefined
          ? { default: str(raw.default, `${at}.default`) }
          : {}),
      };
    case "int":
    case "float": {
      const min = raw.min === undefined ? undefined : num(raw.min, `${at}.min`);
      const max = raw.max === undefined ? undefined : num(raw.max, `${at}.max`);
      const step = raw.step === undefined
        ? undefined
        : num(raw.step, `${at}.step`);
      if (min !== undefined && max !== undefined && min > max) {
        throw new ManifestError(`${at}: min ${min} is above max ${max}`);
      }
      if (step !== undefined && step <= 0) {
        fail(`${at}.step`, "a positive number");
      }
      const value = raw.default === undefined
        ? undefined
        : num(raw.default, `${at}.default`);
      if (value !== undefined && type === "int" && !Number.isInteger(value)) {
        fail(`${at}.default`, "a whole number");
      }
      return {
        ...common,
        type,
        bind: scalarBind(),
        ...(value !== undefined ? { default: value } : {}),
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
        ...(step !== undefined ? { step } : {}),
        ...(raw.follows !== undefined
          ? { follows: nonEmptyStr(raw.follows, `${at}.follows`) }
          : {}),
      };
    }
    case "bool": {
      // A checkbox either sets a widget or picks which of two sources feeds
      // one input; `bind.switch` is the second (§4.4).
      const switched = typeof raw.bind === "object" && raw.bind !== null &&
        !Array.isArray(raw.bind);
      const bind = switched
        ? {
          switch: boolSwitch(
            graph,
            (raw.bind as Record<string, unknown>).switch,
            `${at}.bind.switch`,
          ),
        }
        : scalarBind();
      return {
        ...common,
        type,
        bind,
        ...(raw.default !== undefined
          ? { default: bool(raw.default, `${at}.default`) }
          : {}),
      };
    }
    case "enum": {
      const options = raw.options === undefined
        ? undefined
        : array(raw.options, `${at}.options`).map((option, i) =>
          nonEmptyStr(option, `${at}.options[${i}]`)
        );
      // A source is a model class or a `model_folders` key, and kinds are
      // open-ended, so anything non-empty is accepted rather than an enum.
      const source: EnumSource | undefined = raw.source === undefined
        ? undefined
        : nonEmptyStr(raw.source, `${at}.source`);
      if (!options && !source) {
        throw new ManifestError(
          `${at}: an enum needs either options or a source`,
        );
      }
      if (options && options.length === 0) {
        fail(`${at}.options`, "at least one option");
      }
      const value = raw.default === undefined
        ? undefined
        : nonEmptyStr(raw.default, `${at}.default`);
      if (value !== undefined && options && !options.includes(value)) {
        throw new ManifestError(
          `${at}.default: "${value}" is not one of the options`,
        );
      }
      return {
        ...common,
        type,
        bind: scalarBind(),
        ...(options ? { options } : {}),
        ...(source ? { source } : {}),
        ...(value !== undefined ? { default: value } : {}),
      };
    }
    case "seed": {
      const min = raw.min === undefined ? undefined : num(raw.min, `${at}.min`);
      const max = raw.max === undefined ? undefined : num(raw.max, `${at}.max`);
      if (min !== undefined && max !== undefined && min > max) {
        throw new ManifestError(`${at}: min is greater than max`);
      }
      return {
        ...common,
        type,
        bind: scalarBind(),
        ...(raw.default !== undefined
          ? { default: num(raw.default, `${at}.default`) }
          : {}),
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
      };
    }
    case "size": {
      const bind = record(raw.bind, `${at}.bind`);
      const w = nonEmptyStr(bind.w, `${at}.bind.w`);
      const h = nonEmptyStr(bind.h, `${at}.bind.h`);
      assertBindTarget(graph, w, `${at}.bind.w`);
      assertBindTarget(graph, h, `${at}.bind.h`);
      const size = array(raw.default, `${at}.default`);
      if (size.length !== 2) {
        fail(`${at}.default`, "[width, height] — the base resolution");
      }
      const width = num(size[0], `${at}.default[0]`);
      const height = num(size[1], `${at}.default[1]`);
      if (width <= 0 || height <= 0) {
        fail(`${at}.default`, "positive dimensions");
      }
      const step = raw.step === undefined
        ? undefined
        : num(raw.step, `${at}.step`);
      if (step !== undefined && ![8, 16, 32, 64].includes(step)) {
        fail(`${at}.step`, "8, 16, 32 or 64");
      }
      return {
        ...common,
        type,
        bind: { w, h },
        default: [width, height],
        ...(step !== undefined ? { step: step as 8 | 16 | 32 | 64 } : {}),
      };
    }
    case "model":
    case "text_encoder":
    case "vae":
    case "checkpoint": {
      // `checkpoint` is the old spelling from when a model could only come
      // from the checkpoints folder; it parses to a `model` param whose class
      // defaults to `diffusion`, which is the same set widened (§5, §14).
      const kind: ModelParamType = type === "checkpoint" ? "model" : type;
      const parsed = filter(raw.filter, `${at}.filter`) ?? {};
      return {
        ...common,
        type: kind,
        bind: modelBind(),
        filter: { class: MODEL_PARAM_CLASS[kind], ...parsed },
        ...(raw.default !== undefined
          ? { default: str(raw.default, `${at}.default`) }
          : {}),
      };
    }
    case "lora_list": {
      const bind = record(raw.bind, `${at}.bind`);
      const parsed = chain(bind.chain, `${at}.bind.chain`);
      assertChainSource(
        graph,
        parsed.model_from,
        `${at}.bind.chain.model_from`,
      );
      if (parsed.clip_from) {
        assertChainSource(
          graph,
          parsed.clip_from,
          `${at}.bind.chain.clip_from`,
        );
      }
      parsed.model_to.forEach((target, i) =>
        assertChainTarget(graph, target, `${at}.bind.chain.model_to[${i}]`)
      );
      parsed.clip_to?.forEach((target, i) =>
        assertChainTarget(graph, target, `${at}.bind.chain.clip_to[${i}]`)
      );
      const parsedFilter = filter(raw.filter, `${at}.filter`);
      return {
        ...common,
        type,
        bind: { chain: parsed },
        ...(parsedFilter ? { filter: parsedFilter } : {}),
        ...(raw.default !== undefined
          ? { default: loraRows(raw.default, `${at}.default`) }
          : {}),
      };
    }
    case "image":
    case "mask":
    case "video":
    case "audio":
      return {
        ...common,
        type,
        bind: scalarBind(),
        ...(raw.of !== undefined
          ? { of: nonEmptyStr(raw.of, `${at}.of`) }
          : {}),
      };
    case "boxes": {
      const bind = record(raw.bind, `${at}.bind`);
      const elements = nonEmptyStr(bind.elements, `${at}.bind.elements`);
      assertBindTarget(graph, elements, `${at}.bind.elements`);
      const characters = bind.characters === undefined
        ? undefined
        : nonEmptyStr(bind.characters, `${at}.bind.characters`);
      if (characters !== undefined) {
        assertBindTarget(graph, characters, `${at}.bind.characters`);
      }
      let boxes;
      try {
        boxes = raw.default === undefined ? undefined : parseBoxes(raw.default);
      } catch (error) {
        throw new ManifestError(`${at}.default: ${(error as Error).message}`);
      }
      return {
        ...common,
        type,
        bind: { elements, ...(characters ? { characters } : {}) },
        ...(raw.size !== undefined
          ? { size: nonEmptyStr(raw.size, `${at}.size`) }
          : {}),
        ...(boxes !== undefined ? { default: boxes } : {}),
      };
    }
  }
}

function validateSection(value: unknown, where: string): ManifestSection {
  const raw = record(value, where);
  const id = nonEmptyStr(raw.id, `${where}.id`);
  if (!/^[a-z][a-z0-9_]*$/.test(id)) {
    fail(`${where}.id`, "a lower_snake_case identifier");
  }
  return {
    id,
    label: nonEmptyStr(raw.label, `${where}.label`),
    ...(raw.description !== undefined
      ? { description: str(raw.description, `${where}.description`) }
      : {}),
    ...(raw.collapsed !== undefined
      ? { collapsed: bool(raw.collapsed, `${where}.collapsed`) }
      : {}),
  };
}

function validateOutput(
  value: unknown,
  where: string,
  graph: ApiGraph | null,
): ManifestOutput {
  const raw = record(value, where);
  const node = nonEmptyStr(raw.node, `${where}.node`);
  if (graph && !(node in graph)) {
    throw new ManifestError(
      `${where}.node: no node "${node}" in workflow.api.json`,
    );
  }
  return {
    node,
    kind: oneOf<WorkflowKind>(raw.kind, `${where}.kind`, WORKFLOW_KINDS),
  };
}

export interface ValidateManifestOptions {
  /** Checked against `manifest.id`; the directory name wins. */
  id?: string;
  /** When given, every bind is checked against the graph. */
  graph?: ApiGraph | null;
}

/**
 * A node from a pack the app knows about must be declared in `requires`
 * (§4.6).
 *
 * This is the half of the requirement that can be checked without a running
 * ComfyUI. It is deliberately narrow: a node type the app has never heard of
 * passes, because a user may install any pack and the app has no list of
 * every node in the world. What it catches is the one case it can be sure
 * about — a graph using, say, a Breeze node while claiming to need nothing —
 * where saying so at load beats "node type not found" at queue time.
 */
/**
 * A manifest field that names a `text` param, checked against the params the
 * manifest actually declares. Only text, because both fields are captions:
 * pointing `prompt` at a seed would put a number under every tile.
 */
function textParamKey(
  value: unknown,
  params: Param[],
  where: string,
): string {
  const key = nonEmptyStr(value, where);
  const param = params.find((candidate) => candidate.key === key);
  if (!param) {
    throw new ManifestError(`${where}: no param "${key}"`);
  }
  if (param.type !== "text") {
    throw new ManifestError(
      `${where}: "${key}" is a ${param.type} param, and only text can be read`,
    );
  }
  return key;
}

function assertNodesCovered(graph: ApiGraph, requires: string[]): void {
  const declared = new Set(requires);
  for (const [id, node] of Object.entries(graph)) {
    const type = node.class_type;
    if (type in CORE_NODES) continue;
    const provider = PACK_OF_NODE[type];
    if (!provider || declared.has(provider.id)) continue;
    throw new ManifestError(
      `manifest.requires: node ${id} is "${type}", which comes from ` +
        `${provider.id}; add it to requires`,
    );
  }
}

/**
 * Validate a `manifest.json` against the closed param type set (§4.3) and,
 * when the graph is available, against the nodes it binds to.
 */
export function validateManifest(
  value: unknown,
  options: ValidateManifestOptions = {},
): Manifest {
  const graph = options.graph ?? null;
  const raw = record(value, "manifest");
  const id = nonEmptyStr(raw.id, "manifest.id");
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) {
    fail("manifest.id", "a lowercase directory-safe id");
  }
  if (options.id !== undefined && options.id !== id) {
    throw new ManifestError(
      `manifest.id: "${id}" does not match the directory "${options.id}"`,
    );
  }

  const params: Param[] = array(raw.params, "manifest.params").map(
    (param, i) => validateParam(param, `manifest.params[${i}]`, graph),
  );
  const seen = new Set<string>();
  for (const param of params) {
    if (seen.has(param.key)) {
      throw new ManifestError(`manifest.params: duplicate key "${param.key}"`);
    }
    seen.add(param.key);
  }
  for (const param of params) {
    if (
      param.type === "mask" && param.of !== undefined && !seen.has(param.of)
    ) {
      throw new ManifestError(
        `manifest.params (${param.key}).of: no param "${param.of}"`,
      );
    }
  }
  // A layout's canvas takes the aspect of a size param (§4.3.1).
  for (const param of params) {
    if (param.type !== "boxes" || param.size === undefined) continue;
    const size = params.find((other) => other.key === param.size);
    if (!size) {
      throw new ManifestError(
        `manifest.params (${param.key}).size: no param "${param.size}"`,
      );
    }
    if (size.type !== "size") {
      throw new ManifestError(
        `manifest.params (${param.key}).size: "${param.size}" is a ` +
          `${size.type} param, and the canvas takes its shape from a size`,
      );
    }
  }
  // A length that follows a clip has to name one (§11.3).
  for (const param of params) {
    if (param.type !== "int" && param.type !== "float") continue;
    if (param.follows === undefined) continue;
    const followed = params.find((other) => other.key === param.follows);
    if (!followed) {
      throw new ManifestError(
        `manifest.params (${param.key}).follows: no param "${param.follows}"`,
      );
    }
    if (followed.type !== "audio") {
      throw new ManifestError(
        `manifest.params (${param.key}).follows: "${param.follows}" is a ` +
          `${followed.type} param, and only an audio param has a length`,
      );
    }
  }
  for (const param of params) {
    const when = param.when;
    if (!when) continue;
    if (!seen.has(when.param)) {
      throw new ManifestError(
        `manifest.params (${param.key}).when.param: no param "${when.param}"`,
      );
    }
    if (when.param === param.key) {
      throw new ManifestError(
        `manifest.params (${param.key}).when.param: a param cannot decide ` +
          `whether it applies itself`,
      );
    }
    // Conditions that depend on each other in a circle have no value either
    // could hold that would settle them, so the panel would be left guessing.
    if (whenChain(params, param) === null) {
      throw new ManifestError(
        `manifest.params (${param.key}).when: this condition depends on ` +
          `itself through another param`,
      );
    }
  }
  const sections = raw.sections === undefined
    ? []
    : array(raw.sections, "manifest.sections").map((section, i) =>
      validateSection(section, `manifest.sections[${i}]`)
    );
  const sectionIds = new Set<string>();
  for (const section of sections) {
    if (sectionIds.has(section.id)) {
      throw new ManifestError(
        `manifest.sections: duplicate id "${section.id}"`,
      );
    }
    sectionIds.add(section.id);
  }
  for (const param of params) {
    if (param.section !== undefined && !sectionIds.has(param.section)) {
      throw new ManifestError(
        `manifest.params (${param.key}).section: no section "${param.section}"`,
      );
    }
  }
  // A heading with nothing under it is a caption that silently disappears.
  for (const section of sections) {
    if (!params.some((param) => param.section === section.id)) {
      throw new ManifestError(
        `manifest.sections (${section.id}): no param is in this section`,
      );
    }
  }
  const loraLists = params.filter((param) => param.type === "lora_list");
  if (loraLists.length > 1) {
    throw new ManifestError(
      "manifest.params: only one lora_list param is supported per workflow",
    );
  }

  const requires = raw.requires === undefined
    ? []
    : array(raw.requires, "manifest.requires").map((pack, i) =>
      nonEmptyStr(pack, `manifest.requires[${i}]`)
    );
  if (graph) assertNodesCovered(graph, requires);

  // Both name params, so both are checked against the list that was just
  // built: a key that no longer exists is a caption that silently disappears,
  // which is exactly the kind of thing nobody notices for a month.
  const prompt = nullable(
    raw.prompt,
    (value) => textParamKey(value, params, "manifest.prompt"),
  );
  const tone = raw.tone === undefined ? [] : array(raw.tone, "manifest.tone")
    .map((key, i) => textParamKey(key, params, `manifest.tone[${i}]`));
  const toneSeen = new Set<string>();
  for (const key of tone) {
    if (toneSeen.has(key)) {
      throw new ManifestError(`manifest.tone: duplicate key "${key}"`);
    }
    toneSeen.add(key);
  }

  return {
    id,
    name: nonEmptyStr(raw.name, "manifest.name"),
    family: nullable(
      raw.family,
      (v) => oneOf<Family>(v, "manifest.family", FAMILIES),
    ),
    kind: oneOf<WorkflowKind>(raw.kind, "manifest.kind", WORKFLOW_KINDS),
    category: nullable(
      raw.category,
      (v) =>
        oneOf<WorkflowCategory>(v, "manifest.category", WORKFLOW_CATEGORIES),
    ),
    description: nullable(
      raw.description,
      (v) => str(v, "manifest.description"),
    ),
    requires,
    prompt,
    tone,
    sections,
    params,
    // An empty list is a draft: it loads and lists, but cannot be submitted.
    outputs: array(raw.outputs, "manifest.outputs").map((output, i) =>
      validateOutput(output, `manifest.outputs[${i}]`, graph)
    ),
  };
}

/** Field order for a manifest written back to disk, matching §4.2. */
export function serializeManifest(manifest: Manifest): string {
  const ordered = {
    id: manifest.id,
    name: manifest.name,
    family: manifest.family,
    kind: manifest.kind,
    category: manifest.category,
    description: manifest.description,
    requires: manifest.requires,
    prompt: manifest.prompt,
    tone: manifest.tone,
    // Only when there are any: every manifest written before sections would
    // otherwise gain an empty list on its next save.
    ...(manifest.sections.length > 0 ? { sections: manifest.sections } : {}),
    params: manifest.params,
    outputs: manifest.outputs,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/**
 * Param types whose `default` is a value the graph also holds. Everything
 * else states something the graph cannot:
 *
 * - `seed`'s `-1` means "randomise at submit" (§4.3); the graph holds a
 *   concrete number, and taking it would silently pin every generation to
 *   that seed.
 * - `size`'s default is the workflow's *base* resolution, which the ratio
 *   presets resolve against — a different thing from the current width and
 *   height (§4.3), and its bind is not scalar anyway.
 * - `image` / `mask` / `video` default to nothing; a filename left in a
 *   bundled `LoadImage` is not a default anyone chose.
 * - `lora_list` has no scalar bind.
 */
const GRAPH_BACKED_TYPES: readonly ParamType[] = [
  "text",
  "int",
  "float",
  "bool",
  "enum",
  "model",
  "text_encoder",
  "vae",
];

function matchesType(type: ParamType, value: unknown): boolean {
  switch (type) {
    case "text":
    case "enum":
    case "model":
    case "text_encoder":
    case "vae":
      return typeof value === "string";
    case "int":
    case "float":
      return typeof value === "number";
    case "bool":
      return typeof value === "boolean";
    default:
      return false;
  }
}

/**
 * Fill in the defaults the graph already carries.
 *
 * A scalar-bound param and the input it binds are the same fact written
 * twice, and two copies drift: changing a loader in the ComfyUI editor left
 * the panel showing the old filename, and the panel then overwrote the edit
 * at submit. So the manifest states a `default` only where it means something
 * the graph cannot, and otherwise the graph is the default.
 *
 * This runs on load, not on save: the file on disk keeps what its author
 * wrote, and the resolved copy is what the app hands to the panel and to
 * {@link coerceParams} so both agree.
 */
export function resolveDefaults(manifest: Manifest, graph: ApiGraph): Manifest {
  const params = manifest.params.map((param): Param => {
    // Narrow first: only these types have both a scalar bind and a default
    // the graph could supply.
    if (!GRAPH_BACKED_TYPES.includes(param.type)) return param;
    const scalar = param as Extract<Param, { bind: string | string[] }> & {
      default?: unknown;
    };
    if (scalar.default !== undefined) return param;
    /**
     * A model pick may bind several inputs, and they hold the same filename —
     * that is the point of the list — so the first one is the default. Read
     * nothing and the param defaults to empty, which then *overwrites* every
     * loader with an empty name at submit: the graph's own value has to come
     * back out of it.
     */
    const first = Array.isArray(scalar.bind) ? scalar.bind[0] : scalar.bind;
    if (typeof first !== "string") return param;
    let node: string, input: string;
    try {
      ({ node, input } = parseBind(first, param.key));
    } catch {
      return param;
    }
    const value = graph[node]?.inputs?.[input];
    if (value === undefined || isLink(value)) return param;
    if (!matchesType(param.type, value)) return param;
    return { ...param, default: value, default_from: "graph" } as Param;
  });
  return { ...manifest, params };
}

/**
 * The defaults in a raw manifest body that were the graph's rather than
 * anybody's choice, taken back out (§4.6).
 *
 * `GET /api/workflows/:id` serves the resolved manifest, so a screen that
 * edits a manifest and sends it back sends every graph-filled default with
 * it. Written to disk, those would become explicit, and an explicit default
 * outranks the graph: the next edit of a loader in ComfyUI would change
 * nothing anybody submits without naming the file. Each one is marked
 * `default_from: "graph"`, and a marked default is dropped here, before the
 * body is validated and saved.
 */
export function withoutGraphDefaults(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const body = raw as { params?: unknown };
  if (!Array.isArray(body.params)) return raw;
  return {
    ...body,
    params: body.params.map((param) => {
      if (typeof param !== "object" || param === null) return param;
      const { default_from, ...rest } = param as Record<string, unknown>;
      if (default_from !== "graph") return rest;
      const { default: _derived, ...declared } = rest;
      return declared;
    }),
  };
}

/**
 * Defaults a user copy's manifest holds only because an older build saved
 * the graph's values into it (§4.6), which this build would otherwise read
 * as chosen.
 *
 * A default is taken to be one of those when the bundled manifest names
 * none for that param, the value is exactly what the *bundled* graph's
 * input holds — what the screen was showing when it saved — and the user
 * copy's own graph has since been edited to hold something else. A default
 * somebody set on purpose is never the bundled graph's own value with the
 * graph then changed away from it; one written by the save is exactly that.
 */
export function staleCopiedDefaults(
  user: Manifest,
  userGraph: ApiGraph,
  bundled: Manifest,
  bundledGraph: ApiGraph,
): string[] {
  const stale: string[] = [];
  const bundledParams = new Map(bundled.params.map((p) => [p.key, p]));
  for (const param of user.params) {
    if (!GRAPH_BACKED_TYPES.includes(param.type)) continue;
    const scalar = param as Param & { default?: unknown; bind?: unknown };
    if (scalar.default === undefined) continue;
    const original = bundledParams.get(param.key) as
      | (Param & { default?: unknown })
      | undefined;
    if (!original || original.default !== undefined) continue;
    const first = Array.isArray(scalar.bind) ? scalar.bind[0] : scalar.bind;
    if (typeof first !== "string") continue;
    let node: string, input: string;
    try {
      ({ node, input } = parseBind(first, param.key));
    } catch {
      continue;
    }
    const was = bundledGraph[node]?.inputs?.[input];
    const now = userGraph[node]?.inputs?.[input];
    if (was === undefined || now === undefined || isLink(now)) continue;
    const same = (a: unknown, b: unknown) =>
      JSON.stringify(a) === JSON.stringify(b);
    if (same(scalar.default, was) && !same(now, was)) stale.push(param.key);
  }
  return stale;
}
