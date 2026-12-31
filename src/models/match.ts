import type { Generation, InfotextLora } from "../media/infotext.ts";

/**
 * Which model in the library a sample's generation data is talking about
 * (§8.3). A source names a model by a hash, by Civitai's version id, by a
 * file name, or by some of those, and the hash is not always one of the
 * file: A1111 writes a LoRA's over the weights alone.
 */

/** A name alone is a fair guess; the other two are proof. */
export type MatchedBy = "hash" | "version" | "name";

/** A model of this library, as a sample refers to it. */
export interface LibraryModel {
  /** Its page: `/models/<id>`. */
  id: string;
  /** What a job names it by. */
  name: string;
  display_name: string;
  /** False when its file is gone: it has a page still, but cannot be used. */
  present: boolean;
  matched_by: MatchedBy;
}

export interface MatchCandidate extends Omit<LibraryModel, "matched_by"> {
  hash: string | null;
  /** The Civitai version it was fetched from, when it was. */
  version_id: number | null;
  /** The name of every copy on disk; `name` is one of them. */
  names: string[];
}

/** {@link Generation}, with each model the library has pointed out. */
export interface LinkedGeneration extends Generation {
  forgeui_model?: LibraryModel;
  loras?: (InfotextLora & { forgeui_model?: LibraryModel })[];
}

interface ModelRef {
  name?: string;
  hash?: string;
  version_id?: number;
}

/**
 * The lengths a hash has when it is of the whole file: A1111's and Civitai's
 * short form, and the sha256 itself. One that matches nothing says the file
 * is not here, whatever is here under the same name.
 */
const FILE_HASH_LENGTHS = new Set([10, 64]);

/** What training scripts and diffusers call every model they save. */
const GENERIC_NAMES = new Set([
  "adapter_model",
  "diffusion_pytorch_model",
  "model",
  "pytorch_lora_weights",
  "pytorch_model",
]);

const normalized = (name: string) => name.replaceAll("\\", "/").toLowerCase();

const segments = (name: string) =>
  normalized(name).replace(/\.(safetensors|sft|ckpt|pth?|bin|gguf)$/, "")
    .split("/");

/**
 * Whether two names could be of one file: the same but for an extension, or
 * for folders only one of them has. Two different folders are two models.
 */
function sameName(left: string, right: string): boolean {
  const [short, long] = [segments(left), segments(right)]
    .sort((a, b) => a.length - b.length);
  if (short.length === 1 && GENERIC_NAMES.has(short[0])) return false;
  return short.every((part, i) =>
    part === long[long.length - short.length + i]
  );
}

function byName(
  name: string,
  models: readonly MatchCandidate[],
): MatchCandidate[] {
  const wanted = normalized(name);
  const alike = models.filter((model) =>
    model.names.some((own) => sameName(own, name))
  );
  // The whole name as it is here, extension and all, unless a model that is
  // gone, and whose folder is not known any more, could have had it too.
  const exact = models.filter((model) =>
    model.names.some((own) => normalized(own) === wanted) ||
    (!model.present && alike.includes(model))
  );
  const isFile = /\.[a-z]+$/.test(wanted);
  const generic = segments(name).length === 1 &&
    GENERIC_NAMES.has(segments(name)[0]);
  return isFile && !generic && exact.length === 1 ? exact : alike;
}

/** The one model a reference can only mean and what said so, or null. */
export function matchModel(
  { name, hash, version_id }: ModelRef,
  models: readonly MatchCandidate[],
): { model: MatchCandidate; by: MatchedBy } | null {
  // The same bytes or version twice is one with its file, if only one has it.
  const only = (found: MatchCandidate[], by: MatchedBy) => {
    const pool = found.length > 1
      ? found.filter((model) => model.present)
      : found;
    return pool.length === 1 ? { model: pool[0], by } : null;
  };

  const digest = hash?.replace(/^sha256:/i, "").toLowerCase();
  if (digest !== undefined && /^[0-9a-f]{8,64}$/.test(digest)) {
    const found = only(
      models.filter((model) => model.hash?.startsWith(digest) ?? false),
      "hash",
    );
    if (found) return found;
    if (FILE_HASH_LENGTHS.has(digest.length)) {
      models = models.filter((model) => model.hash === null);
    }
  }
  if (version_id !== undefined) {
    const same = models.filter((model) => model.version_id === version_id);
    const found = only(same, "version");
    if (found || name === undefined) return found;
    // A version can have several files, which the name may tell apart. It is
    // no use beyond them: what comes with an id is often the version's own
    // name, and any number of models have a "v1.0".
    const named = byName(name, same);
    return named.length === 1 ? { model: named[0], by: "version" } : null;
  }
  if (name === undefined) return null;
  // Two of one name are two models, even when one has lost its file.
  const named = byName(name, models);
  return named.length === 1 ? { model: named[0], by: "name" } : null;
}

const link = (found: ReturnType<typeof matchModel>) =>
  found === null ? {} : {
    forgeui_model: {
      id: found.model.id,
      name: found.model.name,
      display_name: found.model.display_name,
      present: found.model.present,
      matched_by: found.by,
    },
  };

/** What made a sample, with its checkpoint and LoRAs found in the library. */
export function linkGeneration(
  generation: Generation,
  library: { models: MatchCandidate[]; loras: MatchCandidate[] },
): LinkedGeneration {
  const { model, model_hash, model_version_id, loras } = generation;
  return {
    ...generation,
    ...link(matchModel({
      name: model,
      hash: model_hash,
      version_id: model_version_id,
    }, library.models)),
    ...(loras === undefined ? {} : {
      loras: loras.map((lora) => ({
        ...lora,
        ...link(matchModel({
          name: lora.name,
          hash: lora.hash,
          version_id: lora.model_version_id,
        }, library.loras)),
      })),
    }),
  };
}
