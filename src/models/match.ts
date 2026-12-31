import type { Generation, InfotextLora } from "../media/infotext.ts";

/**
 * Which model in the library a sample's generation data is talking about
 * (§8.3). A source names a model by a hash, by Civitai's version id, by a
 * file name, or by some of those, and the hash is not always one of the
 * file: A1111 writes a LoRA's over the weights alone.
 */

/** A model of this library, as a sample refers to it. */
export interface LibraryModel {
  /** Its page: `/models/<id>`. */
  id: string;
  /** What a job names it by. */
  name: string;
  display_name: string;
  /** False when its file is gone: it has a page still, but cannot be used. */
  present: boolean;
}

export interface MatchCandidate extends LibraryModel {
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

/** Loosest last. A folder is only how somebody else sorts their models. */
const NAME_KEYS: ((name: string) => string)[] = [
  (name) => name.replaceAll("\\", "/").toLowerCase(),
  (name) =>
    NAME_KEYS[0](name).replace(/\.(safetensors|sft|ckpt|pth?|bin|gguf)$/, ""),
  (name) => NAME_KEYS[1](name).split("/").at(-1)!,
];

/** The one model a reference can only mean, or null. */
export function matchModel(
  { name, hash, version_id }: ModelRef,
  models: readonly MatchCandidate[],
): MatchCandidate | null {
  const only = (found: MatchCandidate[]) => {
    if (found.length === 1) return found[0];
    const present = found.filter((model) => model.present);
    return present.length === 1 ? present[0] : null;
  };

  const digest = hash?.replace(/^sha256:/i, "").toLowerCase();
  if (digest !== undefined && /^[0-9a-f]{8,64}$/.test(digest)) {
    const found = only(
      models.filter((model) => model.hash?.startsWith(digest) ?? false),
    );
    if (found) return found;
    if (FILE_HASH_LENGTHS.has(digest.length)) {
      models = models.filter((model) => model.hash === null);
    }
  }
  if (version_id !== undefined) {
    const same = models.filter((model) => model.version_id === version_id);
    const found = only(same);
    if (found) return found;
    // A version can have several files; any other version is another model.
    models = same.length > 0
      ? same
      : models.filter((model) => model.version_id === null);
  }
  if (name === undefined) return null;
  for (const key of NAME_KEYS) {
    const wanted = key(name);
    const found = models.filter((model) =>
      model.names.some((own) => key(own) === wanted)
    );
    if (found.length > 0) return only(found);
  }
  return null;
}

const link = (found: MatchCandidate | null) =>
  found === null ? {} : {
    forgeui_model: {
      id: found.id,
      name: found.name,
      display_name: found.display_name,
      present: found.present,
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
