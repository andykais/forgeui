/**
 * Reading generation data back out of an image (DESIGN-MODEL-IMPORT §6).
 *
 * Four tools write their settings into the file itself, in four shapes, and
 * this reads all of them into one. It is pure: bytes in, a record out, no I/O
 * and no network. Three callers want it — the sample drop zone that already
 * exists, `forge models` when the API has no `meta` for an image, and the
 * SwarmUI/ComfyUI importers that do not exist yet.
 *
 * What it produces is `raw` in the §8.3 sense: stored and shown, never mapped
 * onto a workflow's params. `fields` is the closed subset the UI renders;
 * everything else stays in `source`, untouched, for the day mapping arrives.
 */

import { fieldsFromGraph, loraOf } from "./comfy_graph.ts";
import { readTextChunks } from "../jobs/png.ts";
import { parseSidecar, type Sidecar, SidecarError } from "../jobs/sidecar.ts";

export type InfotextFormat =
  | "civitai-meta"
  | "a1111-infotext"
  | "comfyui-workflow"
  | "forgeui-sidecar"
  | "unknown";

/**
 * The closed list of §5.3. Everything here is optional: a parse that got half
 * of it is worth more than an error, because a prompt you can read beats a
 * stack trace.
 */
export interface InfotextFields {
  prompt?: string;
  negative_prompt?: string;
  seed?: number;
  steps?: number;
  cfg?: number;
  sampler?: string;
  scheduler?: string;
  denoise?: number;
  width?: number;
  height?: number;
  model?: string;
  model_hash?: string;
  /** Civitai's id for the checkpoint's version, when the source named it. */
  model_version_id?: number;
  clip_skip?: number;
  loras?: InfotextLora[];
  /**
   * There may be LoRAs beyond the ones listed: the graph passes a node that
   * can add some and cannot be read. Never false, only absent.
   */
  loras_incomplete?: true;
}

/**
 * One LoRA a picture was made with. Sources name them three different ways
 * — A1111 by file name and a short hash, Civitai's own generator by version
 * id alone, sometimes with the version's name — so everything but `name` is
 * optional, and `name` is the best of whatever was given.
 */
export interface InfotextLora {
  name: string;
  weight?: number;
  /** The text encoder's weight, when it was given one of its own. */
  weight_clip?: number;
  /** A1111's short hash, or the sha256 when this app recorded the LoRA. */
  hash?: string;
  model_version_id?: number;
}

export interface Infotext {
  format: InfotextFormat;
  fields: InfotextFields;
  /** The original blob the fields were read out of, unmodified. */
  source: unknown;
  /** Civitai's `meta`, when it said too little and the file said more. */
  meta?: Record<string, unknown>;
}

/** A file this build cannot read is `unknown`, never an exception. */
export const NO_INFOTEXT: Infotext = {
  format: "unknown",
  fields: {},
  source: null,
};

// --------------------------------------------------------------- A1111 text

/**
 * The A1111 grammar, which is three parts and no delimiter between the first
 * two beyond a line that happens to start with `Negative prompt:`:
 *
 *     a prompt, possibly several lines
 *     Negative prompt: also possibly several lines
 *     Steps: 30, Sampler: DPM++ 2M Karras, CFG scale: 7, Seed: 123, Size: 768x768
 *
 * The settings line is only the *last* line, and only when it parses as
 * `Key: value` pairs — a prompt whose final line contains a colon is common
 * and must not be eaten.
 */
export function parseA1111(text: string): Infotext {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let settings: Record<string, string> = {};
  let body = lines;

  const last = lines[lines.length - 1] ?? "";
  const parsed = parseSettingsLine(last);
  if (parsed !== null) {
    settings = parsed;
    body = lines.slice(0, -1);
  }

  const negativeAt = body.findIndex((line) =>
    line.trimStart().toLowerCase().startsWith("negative prompt:")
  );
  const prompt = (negativeAt < 0 ? body : body.slice(0, negativeAt))
    .join("\n").trim();
  const negative = negativeAt < 0 ? "" : [
    body[negativeAt]!.trimStart().slice("negative prompt:".length),
    ...body.slice(negativeAt + 1),
  ].join("\n").trim();

  const fields: InfotextFields = {};
  if (prompt) fields.prompt = prompt;
  if (negative) fields.negative_prompt = negative;
  assignSettings(fields, settings);
  const loras = lorasInPrompt(prompt);
  if (loras.length > 0) fields.loras = loras;
  return { format: "a1111-infotext", fields, source: text };
}

/**
 * `Steps: 30, Sampler: DPM++ 2M Karras, Hashes: {"model":"abc"}` — split on
 * commas that are not inside quotes or braces, because both appear in real
 * values and a naive `split(",")` mangles every one of them.
 */
function parseSettingsLine(line: string): Record<string, string> | null {
  const trimmed = line.trim();
  if (trimmed.length === 0 || !/^[A-Za-z][\w .+/-]*:/.test(trimmed)) {
    return null;
  }

  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const char = trimmed[i];
    if (char === '"' && trimmed[i - 1] !== "\\") quoted = !quoted;
    else if (!quoted && (char === "{" || char === "[")) depth++;
    else if (!quoted && (char === "}" || char === "]")) depth--;
    else if (char === "," && !quoted && depth === 0) {
      parts.push(trimmed.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(trimmed.slice(start));

  const out: Record<string, string> = {};
  for (const part of parts) {
    const colon = part.indexOf(":");
    if (colon <= 0) continue;
    const key = part.slice(0, colon).trim().toLowerCase();
    const value = part.slice(colon + 1).trim().replace(/^"|"$/g, "");
    if (key.length > 0) out[key] = value;
  }
  // A "settings line" with one pair and no recognised key is a prompt that
  // ended in a colon, not settings.
  return Object.keys(out).length > 1 ||
      KNOWN_KEYS.has(Object.keys(out)[0] ?? "")
    ? out
    : null;
}

const KNOWN_KEYS = new Set([
  "steps",
  "sampler",
  "scheduler",
  "cfg scale",
  "seed",
  "size",
  "model",
  "model hash",
  "denoising strength",
  "clip skip",
]);

function assignSettings(
  fields: InfotextFields,
  settings: Record<string, string>,
): void {
  const num = (value: string | undefined) => {
    if (value === undefined) return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const set = <K extends keyof InfotextFields>(
    key: K,
    value: InfotextFields[K] | undefined,
  ) => {
    if (value !== undefined) fields[key] = value;
  };

  set("steps", num(settings["steps"]));
  set("cfg", num(settings["cfg scale"] ?? settings["cfg"]));
  set("seed", num(settings["seed"]));
  set("denoise", num(settings["denoising strength"] ?? settings["denoise"]));
  set("clip_skip", num(settings["clip skip"]));
  set("sampler", settings["sampler"] || undefined);
  set("scheduler", settings["scheduler"] || undefined);
  set("model", settings["model"] || undefined);
  set("model_hash", settings["model hash"] || undefined);

  const size = settings["size"];
  const match = size?.match(/^(\d+)\s*[x×]\s*(\d+)$/);
  if (match) {
    fields.width = Number(match[1]);
    fields.height = Number(match[2]);
  }
}

// ------------------------------------------------------------ civitai meta

/**
 * Civitai's `meta`, which is A1111's vocabulary as an object — the same keys
 * in camelCase, plus `resources` naming the LoRAs.
 */
export function parseCivitaiMeta(meta: Record<string, unknown>): Infotext {
  const fields: InfotextFields = {};
  const str = (value: unknown) =>
    typeof value === "string" && value.length > 0 ? value : undefined;
  const num = (value: unknown) => {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string") {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    return undefined;
  };
  const set = <K extends keyof InfotextFields>(
    key: K,
    value: InfotextFields[K] | undefined,
  ) => {
    if (value !== undefined) fields[key] = value;
  };

  set("prompt", str(meta.prompt));
  set("negative_prompt", str(meta.negativePrompt));
  set("seed", num(meta.seed));
  set("steps", num(meta.steps));
  set("cfg", num(meta.cfgScale));
  set("sampler", str(meta.sampler));
  set("scheduler", str(meta.scheduler));
  set("denoise", num(meta.denoise ?? meta["Denoising strength"]));
  set("model", str(meta.Model));
  set("width", num(meta.width));
  set("height", num(meta.height));

  const size = str(meta.Size)?.match(/^(\d+)\s*[x×]\s*(\d+)$/);
  if (size && fields.width === undefined) {
    fields.width = Number(size[1]);
    fields.height = Number(size[2]);
  }

  const hashes = meta.hashes;
  if (typeof hashes === "object" && hashes !== null) {
    const model = (hashes as Record<string, unknown>).model;
    if (typeof model === "string") fields.model_hash = model;
  }

  set("clip_skip", num(meta.clipSkip ?? meta["Clip skip"]));

  // Three ways of saying what else was loaded, depending on what made the
  // picture: A1111's `resources` (file name, short hash, weight), Civitai's
  // own generator's `civitaiResources` (version id, sometimes the version's
  // name) and its `additionalResources` (AIR URNs). The same LoRA can appear
  // in two of them, so they are merged on the version id where there is one.
  const loras: InfotextLora[] = [];
  const byVersion = new Map<number, InfotextLora>();
  const addLora = (lora: InfotextLora) => {
    const known = lora.model_version_id === undefined
      ? undefined
      : byVersion.get(lora.model_version_id);
    if (known) {
      // Keep the better name: a version's name beats a bare URN.
      if (known.name.startsWith("urn:") && !lora.name.startsWith("urn:")) {
        known.name = lora.name;
      }
      known.weight ??= lora.weight;
      return;
    }
    loras.push(lora);
    if (lora.model_version_id !== undefined) {
      byVersion.set(lora.model_version_id, lora);
    }
  };

  for (const record of records(meta.resources)) {
    const name = str(record.name);
    if (name === undefined) continue;
    if (record.type === "lora") {
      const lora: InfotextLora = { name };
      const weight = num(record.weight);
      if (weight !== undefined) lora.weight = weight;
      const hash = str(record.hash);
      if (hash !== undefined) lora.hash = hash;
      addLora(lora);
    } else if (record.type === "model" && fields.model === undefined) {
      fields.model = name;
    }
  }

  for (const record of records(meta.civitaiResources)) {
    const versionId = num(record.modelVersionId);
    const versionName = str(record.modelVersionName);
    if (record.type === "checkpoint") {
      if (versionId !== undefined) fields.model_version_id = versionId;
      // A URN or nothing at all says less than the version's own name.
      if (
        versionName !== undefined &&
        (fields.model === undefined || fields.model.startsWith("urn:"))
      ) {
        fields.model = versionName;
      }
    } else if (record.type === "lora" && versionId !== undefined) {
      const lora: InfotextLora = {
        name: versionName ?? `Civitai version ${versionId}`,
        model_version_id: versionId,
      };
      const weight = num(record.weight);
      if (weight !== undefined) lora.weight = weight;
      addLora(lora);
    }
  }

  for (const record of records(meta.additionalResources)) {
    const name = str(record.name);
    if (name === undefined || record.type !== "lora") continue;
    const lora: InfotextLora = { name };
    const weight = num(record.strength ?? record.weight);
    if (weight !== undefined) lora.weight = weight;
    const versionId = airVersionId(name);
    if (versionId !== undefined) lora.model_version_id = versionId;
    addLora(lora);
  }
  if (loras.length > 0) fields.loras = loras;

  // `Model` is sometimes an AIR URN, which names the version exactly.
  const air = fields.model === undefined
    ? undefined
    : airVersionId(fields.model);
  if (air !== undefined) fields.model_version_id ??= air;

  return { format: "civitai-meta", fields, source: meta };
}

/** The objects in a list that may not be a list, or may hold anything. */
function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is Record<string, unknown> =>
    typeof entry === "object" && entry !== null
  );
}

/**
 * The version id in an AIR URN: `urn:air:sd1:lora:civitai:580018@646924`
 * is model 580018, version 646924.
 */
function airVersionId(value: string): number | undefined {
  const match = value.match(/^urn:air:[^:]+:[^:]+:civitai:\d+@(\d+)/);
  return match ? Number(match[1]) : undefined;
}

/**
 * `<lora:name:0.8>` in an A1111 prompt, which is how that UI records the
 * LoRAs it loaded — the settings line only has their hashes.
 */
function lorasInPrompt(prompt: string): InfotextLora[] {
  const loras: InfotextLora[] = [];
  for (const match of prompt.matchAll(/<lora:([^:>]+)(?::([^:>]+))?[^>]*>/g)) {
    const lora: InfotextLora = { name: match[1]!.trim() };
    const weight = match[2] === undefined ? NaN : Number(match[2]);
    if (Number.isFinite(weight)) lora.weight = weight;
    loras.push(lora);
  }
  return loras;
}

// ------------------------------------------------------------------- files

/**
 * What an image says about itself. The order is deliberate: this app's own
 * sidecar first, because importing your own output back in should restore the
 * real thing rather than a re-parse of it.
 */
export function readInfotext(bytes: Uint8Array): Infotext {
  const png = pngText(bytes);
  if (png !== null) {
    const embedded = png["forgeui"];
    if (embedded !== undefined) {
      const sidecar = tryParseSidecar(embedded);
      if (sidecar !== null) {
        return sidecarInfotext(sidecar);
      }
    }
    // SwarmUI writes JSON under the same keyword A1111 uses plain text under.
    const parameters = png["parameters"];
    if (parameters !== undefined) {
      const swarm = trySwarmUi(parameters);
      if (swarm !== null) return swarm;
      return parseA1111(parameters);
    }
    const prompt = png["prompt"];
    const workflow = png["workflow"];
    if (prompt !== undefined || workflow !== undefined) {
      return comfyWorkflow(prompt, workflow);
    }
  }

  const comment = exifUserComment(bytes);
  if (comment !== null) return trySwarmUi(comment) ?? parseA1111(comment);
  return NO_INFOTEXT;
}

function pngText(bytes: Uint8Array): Record<string, string> | null {
  try {
    return readTextChunks(bytes);
  } catch {
    return null;
  }
}

function tryParseSidecar(text: string): Sidecar | null {
  try {
    return parseSidecar(text, "embedded sidecar");
  } catch (cause) {
    if (cause instanceof SidecarError) return null;
    throw cause;
  }
}

/** Params that have a field of their own; the rest are the workflow's. */
const PARAM_FIELDS = new Set([
  "prompt",
  "negative",
  "negative_prompt",
  "seed",
  "steps",
  "cfg",
  "denoise",
  "sampler",
  "scheduler",
  "size",
  "model",
  "loras",
]);

/**
 * One of this app's own sidecars, as the fields any other source gives. The
 * params say what was asked for and the queued graph what ran, and they
 * differ: a workflow can fix its sampler in the graph, or have a turbo switch
 * that swaps the steps. So the prompt, seed and size are the params' and the
 * settings the graph's, each filling in what the other lacks.
 */
export function fieldsFromSidecar(sidecar: Sidecar): InfotextFields {
  const { params } = sidecar;
  const str = (key: string) => {
    const value = params[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  const num = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const hashOf = (name: string | undefined) =>
    sidecar.models.find((entry) => entry.name === name)?.hash
      ?.replace(/^sha256:/, "");

  const ran = fieldsFromGraph(sidecar.api_graph);
  const model = ran.model ??
    (sidecar.models.find((entry) =>
      entry.role === "checkpoint" || entry.role === "unet"
    ) ?? sidecar.models.find((entry) => entry.role !== "lora"))?.name;
  const size = Array.isArray(params.size) ? params.size : [];
  const loras = ran.loras ?? lorasInParams(params.loras) ??
    sidecar.models.filter((entry) => entry.role === "lora")
      .map((entry) => ({ name: entry.name }));

  const fields: InfotextFields = {
    prompt: str("prompt") ?? ran.prompt,
    negative_prompt: str("negative") ?? str("negative_prompt") ??
      ran.negative_prompt,
    seed: num(params.seed) ?? ran.seed,
    steps: ran.steps ?? num(params.steps),
    cfg: ran.cfg ?? num(params.cfg),
    sampler: ran.sampler ?? str("sampler"),
    scheduler: ran.scheduler ?? str("scheduler"),
    denoise: ran.denoise ?? num(params.denoise),
    width: num(size[0]) ?? ran.width,
    height: num(size[1]) ?? ran.height,
    model,
    model_hash: hashOf(model),
    loras_incomplete: ran.loras_incomplete,
    loras: loras.length === 0 ? undefined : loras.map((lora) => {
      const hash = hashOf(lora.name);
      return hash === undefined ? lora : { ...lora, hash };
    }),
  };
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  );
}

function lorasInParams(value: unknown): InfotextLora[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const num = (weight: unknown) =>
    typeof weight === "number" ? weight : undefined;
  return records(value).filter((row) => typeof row.name === "string")
    .map((row) =>
      loraOf(
        row.name as string,
        num(row.strength_model),
        num(row.strength_clip),
      )
    );
}

/**
 * What a sample was made with, in the one shape every source is read into
 * (§8.3): the same fields for an output of this app, a Civitai import and a
 * file that carried its own settings.
 */
export interface Generation extends InfotextFields {
  /** What the fields were read from. */
  from: InfotextFormat;
  /** The ForgeUI workflow that made it, when one did. */
  workflow?: { id: string; name: string };
  /** That workflow's own params, the ones with no field above. */
  workflow_params?: Record<string, unknown>;
}

export function generationFromSidecar(sidecar: Sidecar): Generation {
  const rest = Object.entries(sidecar.params).filter(([key, value]) =>
    !PARAM_FIELDS.has(key) && value !== null && value !== ""
  );
  const { workflow } = sidecar;
  return {
    from: "forgeui-sidecar",
    ...(workflow === null
      ? {}
      : { workflow: { id: workflow.id, name: workflow.name } }),
    ...fieldsFromSidecar(sidecar),
    ...(rest.length === 0 ? {} : { workflow_params: Object.fromEntries(rest) }),
  };
}

/**
 * A stored `raw` read again from the blob it came from, with today's parser:
 * the blob is the record and `fields` only ever a reading of it. Null when
 * there is no format, or no blob it can be read from.
 */
export function rereadInfotext(raw: Record<string, unknown>): Infotext | null {
  const { meta } = raw;
  const read = rereadSource(raw.format, raw.source);
  return read === null || typeof meta !== "object" || meta === null
    ? read
    : withMeta(read, meta as Record<string, unknown>);
}

/** A file's own settings, with what Civitai knew about it over them. */
function withMeta(file: Infotext, meta: Record<string, unknown>): Infotext {
  return {
    ...file,
    fields: { ...file.fields, ...parseCivitaiMeta(meta).fields },
    meta,
  };
}

/**
 * What is already known about a picture, or what its file says when that is
 * more. Civitai's `meta` can hold as little as a size, on a file that still
 * carries its prompt; both blobs are kept then.
 */
export function orFromFile(known: Infotext, bytes: Uint8Array): Infotext {
  const tells = ({ fields }: Infotext) =>
    fields.prompt !== undefined || fields.seed !== undefined ||
    fields.steps !== undefined;
  if (tells(known)) return known;
  const file = readInfotext(bytes);
  if (known.format === "unknown") return file;
  if (!tells(file)) return known;
  return known.format === "civitai-meta"
    ? withMeta(file, known.source as Record<string, unknown>)
    : file;
}

function rereadSource(format: unknown, source: unknown): Infotext | null {
  if (typeof source === "string") {
    return format === "a1111-infotext" ? parseA1111(source) : null;
  }
  if (typeof source !== "object" || source === null) return null;
  const record = source as Record<string, unknown>;
  switch (format) {
    case "civitai-meta":
      return parseCivitaiMeta(record);
    case "a1111-infotext":
      return swarmUi(record);
    case "comfyui-workflow":
      return comfyWorkflow(record.prompt, record.workflow);
    case "forgeui-sidecar": {
      const sidecar = tryParseSidecar(JSON.stringify(record));
      return sidecar === null ? null : sidecarInfotext(sidecar);
    }
    default:
      return null;
  }
}

function sidecarInfotext(sidecar: Sidecar): Infotext {
  return {
    format: "forgeui-sidecar",
    fields: fieldsFromSidecar(sidecar),
    source: sidecar,
  };
}

/**
 * SwarmUI writes `{"sui_image_params": {...}}` under `parameters`, where
 * A1111 writes plain text. Same keyword, different worlds.
 */
function trySwarmUi(text: string): Infotext | null {
  if (!text.trimStart().startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  return swarmUi(parsed as Record<string, unknown>);
}

function swarmUi(parsed: Record<string, unknown>): Infotext | null {
  const params = parsed.sui_image_params;
  if (typeof params !== "object" || params === null) return null;
  const record = params as Record<string, unknown>;

  const fields: InfotextFields = {};
  const str = (key: string) => {
    const value = record[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  const num = (key: string) => {
    const value = record[key];
    return typeof value === "number" && Number.isFinite(value)
      ? value
      : undefined;
  };
  const set = <K extends keyof InfotextFields>(
    key: K,
    value: InfotextFields[K] | undefined,
  ) => {
    if (value !== undefined) fields[key] = value;
  };
  set("prompt", str("prompt"));
  set("negative_prompt", str("negativeprompt"));
  set("seed", num("seed"));
  set("steps", num("steps"));
  set("cfg", num("cfgscale"));
  set("sampler", str("sampler"));
  set("scheduler", str("scheduler"));
  set("width", num("width"));
  set("height", num("height"));
  set("model", str("model"));
  // Two lists in step, the weights as numbers or as text.
  if (Array.isArray(record.loras)) {
    const weights = Array.isArray(record.loraweights) ? record.loraweights : [];
    const loras = record.loras.flatMap((name, i) => {
      if (typeof name !== "string") return [];
      const weight = weights[i] === undefined ? NaN : Number(weights[i]);
      return [loraOf(
        name,
        Number.isFinite(weight) ? weight : undefined,
        undefined,
      )];
    });
    if (loras.length > 0) fields.loras = loras;
  }
  return { format: "a1111-infotext", fields, source: parsed };
}

/**
 * ComfyUI writes the API graph under `prompt` and the editor graph under
 * `workflow`. The fields are what the API graph's own links lead to
 * (`comfy_graph.ts`); both graphs are kept whole beside them.
 */
function comfyWorkflow(prompt: unknown, workflow: unknown): Infotext {
  const json = (value: unknown) => {
    if (typeof value !== "string") return value;
    // Python writes NaN for a node that is never cached; JSON has no such
    // thing, and one of them is no reason to lose the graph.
    for (const text of [value, value.replace(/([[:,]\s*)NaN\b/g, "$1null")]) {
      try {
        return JSON.parse(text) as unknown;
      } catch { /* the next reading, or the text itself */ }
    }
    return value;
  };
  const graph = json(prompt);
  return {
    format: "comfyui-workflow",
    fields: fieldsFromGraph(graph),
    source: { prompt: graph, workflow: json(workflow) },
  };
}

/**
 * The A1111 infotext a JPEG or WebP carries, which lives in EXIF
 * `UserComment` (tag 0x9286) — usually UTF-16BE behind an eight-byte
 * character-code prefix, occasionally plain ASCII.
 *
 * This walks the TIFF header rather than pulling in an EXIF library: one tag
 * out of one IFD is not worth a dependency, and the failure mode we want is
 * "no infotext" rather than "threw inside someone else's parser".
 */
export function exifUserComment(bytes: Uint8Array): string | null {
  const tiff = findTiffHeader(bytes);
  if (tiff === null) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const little = bytes[tiff] === 0x49;
  const u16 = (at: number) => view.getUint16(at, little);
  const u32 = (at: number) => view.getUint32(at, little);
  if (tiff + 8 > bytes.length || u16(tiff + 2) !== 0x2a) return null;

  const ifd0 = tiff + u32(tiff + 4);
  const exifIfd = findTag(bytes, view, ifd0, 0x8769, little);
  for (const ifd of [exifIfd === null ? null : tiff + exifIfd, ifd0]) {
    if (ifd === null) continue;
    const found = readUserComment(bytes, view, tiff, ifd, little);
    if (found !== null) return found;
  }
  return null;
}

/** `Exif\0\0` inside an APP1 segment, whatever container wraps it. */
function findTiffHeader(bytes: Uint8Array): number | null {
  const limit = Math.min(bytes.length - 6, 1 << 16);
  for (let i = 0; i < limit; i++) {
    if (
      bytes[i] === 0x45 && bytes[i + 1] === 0x78 && bytes[i + 2] === 0x69 &&
      bytes[i + 3] === 0x66 && bytes[i + 4] === 0 && bytes[i + 5] === 0
    ) {
      const tiff = i + 6;
      const order = bytes[tiff];
      if (order === 0x49 || order === 0x4d) return tiff;
    }
  }
  return null;
}

function findTag(
  bytes: Uint8Array,
  view: DataView,
  ifd: number,
  tag: number,
  little: boolean,
): number | null {
  if (ifd + 2 > bytes.length) return null;
  const count = view.getUint16(ifd, little);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > bytes.length) return null;
    if (view.getUint16(entry, little) !== tag) continue;
    return view.getUint32(entry + 8, little);
  }
  return null;
}

function readUserComment(
  bytes: Uint8Array,
  view: DataView,
  tiff: number,
  ifd: number,
  little: boolean,
): string | null {
  if (ifd + 2 > bytes.length) return null;
  const count = view.getUint16(ifd, little);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > bytes.length) return null;
    if (view.getUint16(entry, little) !== 0x9286) continue;
    const length = view.getUint32(entry + 4, little);
    if (length <= 8) return null;
    const at = tiff + view.getUint32(entry + 8, little);
    if (at + length > bytes.length) return null;
    return decodeUserComment(bytes.subarray(at, at + length), little);
  }
  return null;
}

function decodeUserComment(data: Uint8Array, little: boolean): string | null {
  const prefix = new TextDecoder("latin1").decode(data.subarray(0, 8));
  const body = data.subarray(8);
  let text: string;
  if (prefix.startsWith("UNICODE")) {
    text = new TextDecoder(little ? "utf-16le" : "utf-16be").decode(body);
  } else if (prefix.startsWith("ASCII")) {
    text = new TextDecoder("latin1").decode(body);
  } else {
    text = new TextDecoder("utf-8").decode(data);
  }
  const trimmed = text.replace(/\0+$/, "").trim();
  return trimmed.length > 0 ? trimmed : null;
}
