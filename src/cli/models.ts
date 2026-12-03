/**
 * `forge models` (DESIGN-MODEL-IMPORT §3, §4, §5).
 *
 * Resolves a model, fetches what it can, and writes a batch into the import
 * folder. It writes files and nothing else: it never opens `app.db`, never
 * talks to the running server, and never touches a folder `config.yaml`
 * names. What the app does with the batch afterwards is `src/models/import.ts`.
 *
 * The invariant worth stating, because a test asserts it: **nothing in this
 * file or anything it imports opens the database.**
 */

import { basename, extname, join, resolve as resolvePath } from "@std/path";
import { ulid } from "@std/ulid";
import type { Config } from "../config/types.ts";
import type { DataPaths } from "../config/paths.ts";
import {
  type LookupResult,
  normalizeHash,
  originalImageUrl,
  parseModelUrl,
} from "../models/civitai.ts";
import type {
  ImportBatch,
  ImportFile,
  ImportSample,
} from "../models/import.ts";
import { IMPORT_FORMAT } from "../models/import.ts";
import { parseCivitaiMeta, readInfotext } from "../media/infotext.ts";
import { crypto as stdCrypto } from "@std/crypto";
import { encodeHex } from "@std/encoding/hex";
import {
  CIVITAI_AUTH_HINT,
  DownloadError,
  downloadFile,
  HUGGINGFACE_AUTH_HINT,
} from "./download.ts";
import {
  CivitaiClient,
  describeCandidate,
  LookupError,
  type LookupSource,
  NotFoundError,
} from "./civitai_client.ts";
import { HuggingFaceClient } from "./huggingface_client.ts";
import {
  type Existing,
  findExisting,
  label,
  type Wanted,
  wantedFromUrl,
} from "./existing.ts";
import {
  decide,
  type Decision,
  describeHere,
  fetching,
  type OnRecord,
  type Plan,
} from "./needs.ts";
import {
  allows,
  type Overwrite,
  overwriteFlag,
  type OverwritePart,
  placeOf,
  toOverwrite,
} from "./overwrite.ts";
import {
  formatErrorNote,
  type ImportLayout,
  importLayout,
} from "../models/import_layout.ts";
import { parseHuggingFaceUrl } from "../models/huggingface.ts";
import { parseTensorArtUrl } from "../models/tensorart.ts";

export { LookupError, NotFoundError };

export interface ModelsCommandOptions {
  url?: string;
  /** A remote lookup by name: nothing on this machine is consulted. */
  filename?: string;
  /** A file on this machine: hashed, then looked up by that hash. */
  localFile?: string;
  sha256checksum?: string;
  /** Discovery: list what Civitai has under this name and write nothing. */
  search?: string;
  /** `--import-source`: which site answers, or `auto` for the §4.1 order. */
  source: LookupSource;
  downloadSamples: number;
  downloadModel: boolean;
  /**
   * What earlier results this run may replace (§3.2): `true` is a bare
   * `--overwrite`, `false` or null none, and a scope names places and parts.
   */
  overwrite: boolean | Overwrite | null;
  dryRun: boolean;
  timeoutMs: number;
}

export interface ModelsCommandResult {
  /** Where the batch landed, or would have with `--dry-run`. */
  dir: string;
  /** Null for `--search`, which looks things up and writes nothing. */
  batch: ImportBatch | null;
  samples: number;
  /** Of `samples`, how many were the version's own showcase media. */
  showcase?: number;
  skipped: number;
  files: number;
  /**
   * Set when nothing was fetched because this model already was: a batch
   * waiting in the import folder, or one the app has ingested — and
   * `--overwrite` did not reach where it is.
   */
  existing?: Existing;
  /**
   * What was carried over from the batch already waiting, rather than
   * fetched again, because `--overwrite` did not name it or the run did not
   * ask for it.
   */
  kept?: OverwritePart[];
  /** What this run downloaded: the parts it found missing, or replaced. */
  fetched?: OverwritePart[];
  /**
   * Only samples were missing, and the source had none beyond those already
   * here: nothing was written.
   */
  nothingNew?: boolean;
}

export class UsageError extends Error {
  override readonly name = "UsageError";
}

/**
 * Exactly one of the three says which model. Checked here rather than left to
 * cliffy's conflict rules so the message can say what to do instead.
 */
export function requireOneIdentifier(options: ModelsCommandOptions): void {
  const given = [
    options.url !== undefined ? "--url" : null,
    options.filename !== undefined ? "--filename" : null,
    options.localFile !== undefined ? "--local-file" : null,
    options.sha256checksum !== undefined ? "--sha256checksum" : null,
    options.search !== undefined ? "--search" : null,
  ].filter((flag): flag is string => flag !== null);
  if (given.length === 1) return;
  throw new UsageError(
    given.length === 0
      ? "say which model: --local-file for one on this machine, or --url, " +
        "--filename or --sha256checksum for one that is not; --search to " +
        "look by name without importing anything"
      : `${given.join(" and ")} both name a model; pass exactly one`,
  );
}

export interface RunModelsOptions extends ModelsCommandOptions {
  config: Config;
  paths: DataPaths;
  /** Where `CIVITAI_TOKEN` and `HF_TOKEN` are read from; tests pass their own. */
  env?: { get(key: string): string | undefined };
  client?: CivitaiClient;
  log?: (line: string) => void;
  /**
   * How far the run has got: called as weights download (often) and as each
   * sample lands. `forge models --queue` keeps the latest in `run.json`.
   */
  progress?: (progress: RunProgress) => void;
  /**
   * Ask again about a model an earlier run recorded as not found, or the app
   * refused, without `--overwrite`: the queue passes it when Retry was
   * pressed or a filter named the failure (DESIGN-DOWNLOAD-QUEUE §4).
   */
  retryFailed?: boolean;
  /**
   * The run is one of `forge models --queue`'s: a skip says what to do on
   * the Downloads page instead of which command to type or folder to delete.
   */
  queued?: boolean;
}

export interface RunProgress {
  stage: "lookup" | "samples" | "weights";
  done: number;
  /** 0 when not known. */
  total: number;
}

export async function runModels(
  options: RunModelsOptions,
): Promise<ModelsCommandResult> {
  requireOneIdentifier(options);
  const settings = options.config.import;
  const say = options.log ?? ((line: string) => console.log(line));
  const token = civitaiToken(options.config, options.env);
  const hfToken = huggingFaceToken(options.config, options.env);
  const client = options.client ?? new CivitaiClient({
    civitaiUrl: settings.civitai_url,
    archiveUrl: settings.archive_url,
    archiveGalleryUrl: settings.archive_gallery_url,
    timeoutMs: options.timeoutMs,
    token,
    say,
    huggingface: new HuggingFaceClient({
      hubUrl: settings.huggingface_url,
      token: hfToken,
      timeoutMs: options.timeoutMs,
      say,
    }),
  });

  // Discovery writes nothing: it is how you find the URL the other flags
  // want, without anything being on disk first.
  if (options.search !== undefined) {
    const site = options.source === "huggingface"
      ? "Hugging Face"
      : options.source === "tensorart"
      ? "Tensor.Art (through the archive)"
      : "Civitai";
    const found = options.source === "huggingface"
      ? await huggingFace(client).search(options.search)
      : options.source === "tensorart"
      ? await client.searchTensorArt(options.search)
      : await client.search(options.search);
    if (found.length === 0) {
      throw new LookupError(`nothing on ${site} matches "${options.search}"`);
    }
    say(`${found.length} match${found.length === 1 ? "" : "es"}:`);
    for (const candidate of found) say(describeCandidate(candidate));
    return { dir: "", batch: null, samples: 0, skipped: 0, files: 0 };
  }

  // A local file is hashed once, here, for both questions: whether this was
  // already fetched, and — if not — what to ask for.
  let localHash: string | undefined;
  if (options.localFile !== undefined) {
    const path = await resolveLocalFile(options.config, options.localFile);
    say(`hashing ${path}`);
    localHash = await hashFile(path);
  }

  const layout = importLayout(options.paths.imports);

  // A run fetches the parts the import folder lacks and keeps the ones it
  // has, unless `--overwrite` names them; a run that would keep everything
  // asks nothing, found offline where that is possible, so re-running a list
  // of commands costs nothing for the ones already done (§3.2, as revised by
  // DESIGN-DOWNLOAD-QUEUE §3).
  const overwrite = toOverwrite(options.overwrite ?? null);
  const asked = askedFor(options);
  let decision: Decision | null = null;
  {
    const wanted = wantedFor(options, localHash);
    const have = wanted === null
      ? null
      : await findExisting(options.paths, wanted);
    if (have !== null) {
      decision = await decide(
        options.paths,
        have.hash,
        asked,
        overwrite,
        options.retryFailed === true,
      );
      if (!decision.go) {
        return alreadyDone(decision, asked, say, overwrite, options.queued);
      }
    }
  }

  // What a "no" is recorded under: the checksum, when it is known before the
  // answer is, and the answer's once it is.
  let about = hashBefore(options, localHash);
  const miss = (cause: unknown) =>
    options.dryRun
      ? Promise.resolve()
      : recordMiss(layout, options, about, cause);

  let found: LookupResult;
  try {
    found = await resolve(options, client, localHash);
    if (found.sha256 === null) {
      throw new NotFoundError(
        "the model was found but carries no sha256, so nothing could be " +
          "matched to a file on disk",
      );
    }
  } catch (cause) {
    await miss(cause);
    throw cause;
  }
  const sha256 = found.sha256;
  about = sha256;
  // A link nothing here had recorded, for a checksum the folder has anyway —
  // fetched on another machine sharing it, say. The lookup could not be
  // saved, but the samples, the weights and the batch can.
  if (decision === null || !decision.go) {
    decision = await decide(
      options.paths,
      sha256,
      asked,
      overwrite,
      options.retryFailed === true,
    );
    if (!decision.go) {
      return alreadyDone(decision, asked, say, overwrite, options.queued);
    }
  }
  const { plan, on: earlier } = decision;
  const newMetadata = plan.metadata !== "keep";
  const getSamples = plan.samples === "fetch" || plan.samples === "replace";
  const getWeights = plan.models === "fetch" || plan.models === "replace";

  const batch: ImportBatch = {
    format: IMPORT_FORMAT,
    forgecli_version: "0.1.0",
    created_at: isoSeconds(new Date()),
    // Ingest replaces the fields you edited only when the scope reaches what
    // the app has applied; `--overwrite=fetched` refreshes a waiting batch
    // and still only fills blanks.
    overwrite: allows(overwrite, "imported", "metadata"),
    model: {
      sha256: found.sha256,
      filename: found.filename,
      kind: found.kind,
      display_name: found.display_name,
      family: found.family,
      // Deliberately empty. Civitai's tags stay in the source record, where
      // the model page shows them under "their tags": ForgeUI's `tags` are
      // your taxonomy and drive the `?tags=` filter, and importing forty
      // models should not silently add two hundred entries to it (§5.5).
      // Promoting one is a click on the model page, not something ingest
      // decides.
      tags: [],
      trigger_words: found.trigger_words,
    },
    source: found.record.source as unknown as Record<string, unknown>,
    civitai: found.record as unknown as Record<string, unknown>,
    samples: [],
  };
  const kept: OverwritePart[] = [];
  // The metadata this run keeps: the waiting batch's, or what the app
  // applied — never the lookup's, however much newer.
  const earlierMetadata = (earlier.waiting ?? earlier.applied)?.batch ?? null;
  if (!newMetadata && earlierMetadata !== null) {
    batch.model = earlierMetadata.model;
    batch.source = earlierMetadata.source ?? null;
    batch.civitai = earlierMetadata.civitai ?? null;
    batch.overwrite = earlier.waiting?.batch.overwrite === true;
    kept.push("metadata");
  }

  const dir = join(layout.fetched.success, sha256);
  const result: ModelsCommandResult = {
    dir,
    batch,
    samples: 0,
    skipped: 0,
    files: 0,
  };

  // What was found, before anything is downloaded, so a log reads in the
  // order things happened.
  for (const line of summarize(found)) say(line);

  if (options.dryRun) {
    if (getSamples) {
      say(
        plan.samples === "fetch" && earlier.samples.urls.size > 0
          ? `  samples       up to ${plan.newSamples} more, beside the ${earlier.samples.urls.size} already here`
          : `  samples       up to ${plan.newSamples}`,
      );
    }
    if (getWeights) say(`  weights       would be downloaded`);
    if (kept.length > 0 || plan.samples === "keep" || plan.models === "keep") {
      say(`  kept          ${keptParts(plan).join(", ")}, already here`);
    }
    say(`would write ${dir}`);
    return result;
  }

  // Written into `.staging/` and renamed into place, so the app either sees a
  // complete batch or sees nothing: no lock, no handshake, no half-read JSON.
  const staging = join(layout.staging, ulid());
  await Deno.mkdir(staging, { recursive: true });
  try {
    // The waiting batch's samples come along unless this run replaces them;
    // new ones are numbered after them and never repeat a link already here.
    const carried = plan.samples !== "replace" &&
        earlier.waiting?.batch.samples?.length
      ? earlier.waiting.batch.samples
      : [];
    if (carried.length > 0) {
      await carry(earlier.waiting!.dir, staging, carried.map((s) => s.file));
      batch.samples = [...carried];
      if (earlier.waiting!.batch.overwrite_samples === true) {
        batch.overwrite_samples = true;
      }
    }
    if (getSamples) {
      say(
        earlier.samples.urls.size > 0 && plan.samples === "fetch"
          ? `fetching up to ${plan.newSamples} more samples (${earlier.samples.urls.size} already here)…`
          : `fetching up to ${plan.newSamples} samples…`,
      );
      const { samples, skipped, showcase } = await fetchSamples({
        client,
        found,
        staging,
        limit: plan.newSamples,
        known: plan.samples === "fetch" ? earlier.samples.urls : new Set(),
        firstIndex: highestIndex(carried),
        say,
        progress: options.progress,
      });
      batch.samples = [...carried, ...samples];
      result.samples = samples.length;
      result.skipped = skipped;
      result.showcase = showcase;
      say(
        `  samples       ${result.samples}${
          plan.samples === "fetch" && earlier.samples.urls.size > 0
            ? ` more, beside the ${earlier.samples.urls.size} already here`
            : ""
        }${
          result.samples > 0
            ? ` (${result.showcase ?? 0} from the model page, ${
              result.samples - (result.showcase ?? 0)
            } from its gallery)`
            : result.skipped === 0
            ? " (the source has none to give)"
            : ""
        }${
          result.skipped > 0
            ? ` (${result.skipped} could not be downloaded)`
            : ""
        }`,
      );
      // Replacing what the app imported from the same links is the scope's
      // to say, not the fetch's (§7.2).
      if (
        plan.samples === "replace" && allows(overwrite, "imported", "samples")
      ) {
        batch.overwrite_samples = true;
      }
    } else if (carried.length > 0) {
      result.samples = carried.length;
    }
    if (plan.samples === "keep" || (!getSamples && carried.length > 0)) {
      kept.push("samples");
    }

    // Only the samples were missing, and the source has no more than are
    // here already: there is nothing to write.
    if (
      getSamples && result.samples === 0 && !getWeights && !newMetadata
    ) {
      await Deno.remove(staging, { recursive: true }).catch(() => {});
      const count = earlier.samples.urls.size;
      say(
        `nothing new for ${label(existingLabel(batch)) || sha256}: ` +
          (count === 0
            ? "the source has no samples to fetch"
            : `the source has no samples beyond the ${count} already here`),
      );
      return {
        dir,
        batch: null,
        samples: 0,
        skipped: result.skipped,
        files: 0,
        kept: keptParts(plan),
        fetched: [],
        nothingNew: true,
      };
    }

    if (getWeights) {
      const kind = found.record.source.kind;
      const files = await fetchWeights({
        found,
        staging,
        // The Civitai CLI knows nothing of the other sites.
        cli: kind === "civitai" || kind === "civitai-archive"
          ? settings.civitai_cli
          : null,
        // Each site gets its own key and never the other's; which one is
        // decided by where the chosen file is, not where the lookup was.
        tokens: { civitai: token, huggingface: hfToken },
        timeoutMs: options.timeoutMs,
        say,
        progress: options.progress,
      });
      batch.files = files;
      result.files = files.length;
    } else if (earlier.waiting?.batch.files?.length) {
      // An entry already filed by the app has no file left to carry; its
      // entry still says so.
      const files = earlier.waiting.batch.files;
      await carry(
        earlier.waiting.dir,
        staging,
        files.filter((file) => file.filed !== true).map((file) => file.file),
      );
      batch.files = files;
      result.files = files.length;
      kept.push("models");
    }

    await Deno.writeTextFile(
      join(staging, "model.json"),
      `${JSON.stringify(batch, null, 2)}\n`,
    );

    // An existing batch for the same model is replaced: it is the same
    // question asked again, and two answers to it would collide on ingest.
    await Deno.mkdir(layout.fetched.success, { recursive: true });
    await Deno.remove(dir, { recursive: true }).catch(() => {});
    await Deno.rename(staging, dir);
  } catch (cause) {
    await Deno.remove(staging, { recursive: true }).catch(() => {});
    await miss(cause);
    throw cause;
  }
  // An earlier "no" for this checksum has been answered now.
  await Deno.remove(join(layout.fetched.failure, sha256), { recursive: true })
    .catch(() => {});

  if (plan.models === "keep" && !kept.includes("models")) kept.push("models");
  result.kept = kept;
  result.fetched = fetching(plan).filter((part) =>
    part !== "samples" || result.samples > 0
  );
  if (kept.length > 0) {
    say(
      `  kept          ${kept.join(", ")} from ${
        earlier.waiting !== null
          ? "the batch already waiting"
          : "what the app imported"
      }`,
    );
  }
  if (batch.files && batch.files.length > 0) {
    say(
      `  weights       ${
        batch.files.map((file) =>
          file.size == null
            ? basename(file.file)
            : `${basename(file.file)} (${mebibytes(file.size)})`
        ).join(", ")
      }`,
    );
  }
  say(`wrote ${dir}`);
  return result;
}

/**
 * The Civitai key: `CIVITAI_TOKEN` first, then `import.civitai_token`. The
 * environment wins, as it does for every tool that reads both — it is how you
 * use a different key for one run without editing a file.
 */
export function civitaiToken(
  config: Config,
  env: { get(key: string): string | undefined } = Deno.env,
): string | null {
  const fromEnv = env.get("CIVITAI_TOKEN")?.trim();
  if (fromEnv) return fromEnv;
  const fromConfig = config.import.civitai_token?.trim();
  return fromConfig ? fromConfig : null;
}

/** The Hugging Face token: `HF_TOKEN` first, as the Hub's own tools read it. */
export function huggingFaceToken(
  config: Config,
  env: { get(key: string): string | undefined } = Deno.env,
): string | null {
  const fromEnv = env.get("HF_TOKEN")?.trim();
  if (fromEnv) return fromEnv;
  const fromConfig = config.import.huggingface_token?.trim();
  return fromConfig ? fromConfig : null;
}

function huggingFace(client: CivitaiClient): HuggingFaceClient {
  if (client.huggingface === null) {
    throw new LookupError("this client was built without Hugging Face");
  }
  return client.huggingface;
}

/**
 * The run that fetches nothing, and says why and how to make it (§3.2).
 *
 * The decision comes first and the earlier run's result after it, dated and
 * labelled as the earlier run's. Printed the other way round, an old failure
 * read as this run's: "this model needs a Civitai login" from a download
 * tried last week, shown to someone who has set a token since, when all that
 * happened is that nothing was asked.
 */
function alreadyDone(
  decision: Extract<Decision, { go: false }>,
  asked: { samples: number; model: boolean; command: string },
  say: (line: string) => void,
  overwrite: Overwrite | null,
  queued = false,
): ModelsCommandResult {
  const have = decision.record;
  const what = label(have) || have.hash;
  const on = have.when
    ? ` on ${have.when.replace("T", " ").replace(/Z$/, " UTC")}`
    : "";
  const place = placeOf(have.state);
  if (queued) return queuedSkip(decision, asked, say);
  if (decision.why === "complete") {
    say(
      `skipped ${what}: an earlier run${on} already has everything this ` +
        `run asks for (${describeHere(decision.on)}), so nothing is fetched.`,
    );
  } else {
    say(
      `skipped ${what}: an earlier run${on} already has a result for it, ` +
        "and " +
        (overwrite === null
          ? `without --overwrite it is not asked again.`
          : `${overwriteFlag(overwrite)} does not reach ${place}/, where ` +
            "it is."),
    );
  }
  switch (have.state) {
    case "fetched":
      say(`  earlier result: fetched, waiting for the app to import it`);
      say(`    ${have.dir}`);
      break;
    case "imported":
      say(`  earlier result: imported`);
      say(`    ${join(have.dir, "model.json")}`);
      break;
    case "fetch-failed":
      say(
        `  earlier result: ${
          have.failure === null || have.failure === "not-found"
            ? "the lookup found nothing"
            : `it failed (${have.failure})`
        }${have.command ? ` — ${have.command}` : ""}`,
      );
      if (have.reason) say(`    its error: ${have.reason}`);
      say(`    ${join(have.dir, "error.txt")}`);
      break;
    case "import-failed":
      say(`  earlier result: fetched, and the app refused to import it`);
      if (have.reason) say(`    its error: ${have.reason}`);
      say(`    ${join(have.dir, "error.txt")}`);
      break;
  }
  if (decision.why === "failed") {
    // What this run asked for that it is not doing, said rather than dropped.
    const skipped = [
      ...(asked.samples > 0 ? [`up to ${asked.samples} samples`] : []),
      ...(asked.model ? ["the model file"] : []),
    ];
    if (skipped.length > 0) {
      say(`  not fetched this time: ${skipped.join(" and ")}.`);
    }
    say(`to try again: ${asked.command} ${retryFlag(overwrite, place)}`);
  } else {
    say(`to fetch it again: ${asked.command} ${refetchFlag(asked)}`);
  }
  say(`  (or delete ${have.dir})`);
  return {
    dir: have.dir,
    batch: null,
    samples: 0,
    skipped: 0,
    files: 0,
    existing: have,
    kept: decision.why === "complete" ? hereParts(decision.on) : [],
    fetched: [],
  };
}

/**
 * A skip as a queued run's log says it: what stood in the way, once, and
 * what to do on the Downloads page — not the command to type or the folder
 * to delete, which belong to a terminal (DESIGN-DOWNLOAD-QUEUE §4).
 */
function queuedSkip(
  decision: Extract<Decision, { go: false }>,
  asked: { samples: number; model: boolean },
  say: (line: string) => void,
): ModelsCommandResult {
  const have = decision.record;
  const what = label(have) || have.hash;
  const when = have.when
    ? ` (${have.when.replace("T", " ").replace(/Z$/, " UTC")})`
    : "";
  if (decision.why === "complete") {
    say(
      `${what}: already has everything asked for — ` +
        `${describeHere(decision.on)}. Nothing was fetched.`,
    );
    say(
      have.state === "imported"
        ? "  the app has imported it"
        : "  fetched, waiting for the app to import it",
    );
    say(
      `  to download it again, run the queue with ${refetchFlag(asked)}`,
    );
  } else if (have.state === "import-failed") {
    say(`${what}: the app refused an earlier batch for it${when}.`);
    if (have.reason) say(`  ${have.reason}`);
    say("  Nothing was asked. Retry on the Downloads page fetches it again.");
  } else {
    say(`${what}: an earlier run found nothing${when}.`);
    if (have.reason) say(`  ${have.reason}`);
    say("  Nothing was asked. Retry on the Downloads page asks again.");
  }
  return {
    dir: have.dir,
    batch: null,
    samples: 0,
    skipped: 0,
    files: 0,
    existing: have,
    kept: decision.why === "complete" ? hereParts(decision.on) : [],
    fetched: [],
  };
}

/** The parts the import folder has, as `--overwrite` names them. */
function hereParts(on: OnRecord): OverwritePart[] {
  return [
    ...(on.metadata.length > 0 ? ["metadata" as const] : []),
    ...(on.samples.urls.size > 0 ? ["samples" as const] : []),
    ...(on.models.length > 0 ? ["models" as const] : []),
  ];
}

/** The parts a plan keeps as they are. */
function keptParts(plan: Plan): OverwritePart[] {
  return [
    ...(plan.metadata === "keep" ? ["metadata" as const] : []),
    ...(plan.samples === "keep" ? ["samples" as const] : []),
    ...(plan.models === "keep" ? ["models" as const] : []),
  ];
}

/** `--overwrite=` naming what the run asked for, to fetch it all again. */
function refetchFlag(asked: { samples: number; model: boolean }): string {
  if (asked.samples > 0 || asked.model) {
    return overwriteFlag({
      places: new Set(["fetched", "imported"]),
      parts: new Set([
        ...(asked.samples > 0 ? ["samples" as const] : []),
        ...(asked.model ? ["models" as const] : []),
      ]),
    });
  }
  return "--overwrite=metadata";
}

/** The highest `NNNN` among sample files, so new ones are numbered after. */
function highestIndex(samples: ImportSample[]): number {
  let highest = 0;
  for (const sample of samples) {
    const match = basename(sample.file).match(/^(\d+)/);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return highest;
}

/** Enough of a batch for {@link label}. */
function existingLabel(batch: ImportBatch) {
  return { name: batch.model.display_name ?? null, version: null };
}

/**
 * Files of the batch being replaced, into the one replacing it. Linked, not
 * moved: until the new batch is renamed into place the old one must stay
 * whole, and a second name for a checkpoint costs nothing.
 */
async function carry(
  from: string,
  to: string,
  files: string[],
): Promise<void> {
  for (const file of files) {
    const source = join(from, file);
    const target = join(to, file);
    await Deno.mkdir(join(target, ".."), { recursive: true });
    try {
      await Deno.link(source, target);
    } catch (cause) {
      if (cause instanceof Deno.errors.NotFound) continue;
      await Deno.copyFile(source, target);
    }
  }
}

/** The run's own scope, widened to the place that stopped it. */
function retryFlag(
  overwrite: Overwrite | null,
  place: "fetched" | "imported",
): string {
  if (overwrite === null) return "--overwrite";
  return overwriteFlag({
    places: new Set([...overwrite.places, place]),
    parts: overwrite.parts,
  });
}

/** The checksum a run is about before it asks anything, when it says. */
function hashBefore(
  options: ModelsCommandOptions,
  localHash: string | undefined,
): string | null {
  const wanted = wantedFor(options, localHash);
  return wanted !== null && "hash" in wanted
    ? normalizeHash(wanted.hash)
    : null;
}

/**
 * A lookup or download that failed, kept in `fetched/failure/<sha256>/` so it
 * is not asked again without `--overwrite` (§3.2) — with what kind of
 * failure it was, so a not-found can be told from a rate limit when pruning
 * the ones worth another try. Only under a checksum: a link or a filename
 * that finds nothing has none to be filed under. A mistake in the command
 * itself is not about the model, and is not recorded.
 */
async function recordMiss(
  layout: ImportLayout,
  options: ModelsCommandOptions,
  hash: string | null,
  cause: unknown,
): Promise<void> {
  if (hash === null) return;
  if (!(cause instanceof LookupError) && !(cause instanceof DownloadError)) {
    return;
  }
  const dir = join(layout.fetched.failure, hash);
  try {
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      join(dir, "error.txt"),
      formatErrorNote({
        when: isoSeconds(new Date()),
        command: describeRun(options),
        failure: cause.kind,
        message: cause.message,
      }),
    );
  } catch {
    // Not being able to write the note must not hide the error it is about.
  }
}

/** What this run was asked to fetch, for a skip to say it is not. */
function askedFor(options: ModelsCommandOptions) {
  const command = [describeRun(options)];
  if (options.downloadSamples > 0) {
    command.push("--download-samples", String(options.downloadSamples));
  }
  if (options.downloadModel) command.push("--download-model");
  return {
    samples: options.downloadSamples,
    model: options.downloadModel,
    command: command.join(" "),
  };
}

/** The command, as far as it says which model and where to ask. */
function describeRun(options: ModelsCommandOptions): string {
  const parts = ["forge models"];
  const add = (flag: string, value: string | undefined) => {
    if (value !== undefined) parts.push(flag, value);
  };
  add("--url", options.url);
  add("--filename", options.filename);
  add("--local-file", options.localFile);
  add("--sha256checksum", options.sha256checksum);
  if (options.source !== "auto") parts.push("--import-source", options.source);
  return parts.join(" ");
}

// ------------------------------------------------------------------ lookup

/** What to look for among the batches already fetched (`existing.ts`). */
function wantedFor(
  options: ModelsCommandOptions,
  localHash: string | undefined,
): Wanted | null {
  if (options.sha256checksum !== undefined) {
    return { hash: options.sha256checksum };
  }
  if (localHash !== undefined) return { hash: localHash };
  if (options.filename !== undefined) return { filename: options.filename };
  if (options.url !== undefined) return wantedFromUrl(options.url);
  return null;
}

async function resolve(
  options: RunModelsOptions,
  client: CivitaiClient,
  localHash?: string,
): Promise<LookupResult> {
  if (options.sha256checksum !== undefined) {
    return await client.byHash(options.sha256checksum, options.source);
  }

  if (localHash !== undefined) {
    // The exact road: a hash beats every name-based search, and the answer is
    // about *your* file rather than one that happens to share its name.
    return await client.byHash(localHash, options.source);
  }

  if (options.filename !== undefined) {
    // Purely remote (§4.1): this flag is for a model that is *not* here yet,
    // so nothing on this machine is read. `--local-file` is the other one.
    return await client.byFilename(options.filename, options.source);
  }

  // A Hugging Face link is a repo and maybe a file in it, and only the Hub
  // can answer for it (§4.5).
  const hub = parseHuggingFaceUrl(options.url!);
  if (hub !== null) {
    if (options.source !== "auto" && options.source !== "huggingface") {
      throw new UsageError(
        `--url names a Hugging Face repo, which --import-source ` +
          `${sourceName(options.source)} cannot answer for`,
      );
    }
    return await huggingFace(client).byRef(hub);
  }

  // A Tensor.Art link, or the archive's page for one: only the archive's
  // mirror can answer for it (§4.6).
  const tensor = parseTensorArtUrl(options.url!);
  if (tensor !== null) {
    if (options.source !== "auto" && options.source !== "tensorart") {
      throw new UsageError(
        `--url names a Tensor.Art model, which --import-source ` +
          `${sourceName(options.source)} cannot answer for`,
      );
    }
    return await client.byTensorArt(tensor);
  }

  const ref = parseModelUrl(options.url!);
  if (options.source === "huggingface" || options.source === "tensorart") {
    throw new UsageError(
      `--url names a Civitai model, which --import-source ${options.source} ` +
        `cannot answer for; pass a ${
          options.source === "huggingface" ? "huggingface.co" : "tensor.art"
        } link, or drop the flag`,
    );
  }
  // A URL that names a site is asked there first; `--import-source` still
  // wins.
  const source: LookupSource = options.source !== "auto"
    ? options.source
    : ref.site === "archive"
    ? "archive"
    : "auto";

  if (ref.sha256 !== null) return await client.byHash(ref.sha256, source);
  if (ref.image_id !== null) {
    return await client.byImageId(ref.image_id, source);
  }
  if (ref.model_id !== null) {
    return await client.byModelId(ref.model_id, ref.model_version_id, source);
  }
  if (ref.model_version_id !== null) {
    return await client.byVersionId(ref.model_version_id, source);
  }
  throw new LookupError(`nothing in "${options.url}" names a model`);
}

/**
 * What `--local-file` points at: a path, or failing that a filename in one of
 * the configured model folders. A path is the honest reading of the flag; the
 * folder search is what makes `--local-file dreamshaper_8.safetensors` work
 * from any directory, which is how anyone will actually type it.
 */
export async function resolveLocalFile(
  config: Config,
  given: string,
): Promise<string> {
  const direct = resolvePath(given);
  try {
    if ((await Deno.stat(direct)).isFile) return direct;
  } catch {
    // Not a path here; try the configured folders below.
  }
  const found = await findModelFile(config, given);
  if (found !== null) return found;
  throw new UsageError(
    `--local-file: no file at "${given}", and nothing named "${
      basename(given)
    }" in the configured model folders.\n` +
      `If the model is not on this machine, use --filename to look it up by ` +
      `name, or --search to see what is out there.`,
  );
}

/** The configured model folders, walked for a basename match. */
export async function findModelFile(
  config: Config,
  filename: string,
): Promise<string | null> {
  const wanted = basename(filename);
  for (const folders of Object.values(config.model_folders)) {
    for (const folder of folders) {
      const found = await walkFor(folder, wanted, 0);
      if (found !== null) return found;
    }
  }
  return null;
}

async function walkFor(
  root: string,
  wanted: string,
  depth: number,
): Promise<string | null> {
  if (depth > 4) return null;
  let entries: Deno.DirEntry[];
  try {
    entries = [];
    for await (const entry of Deno.readDir(root)) entries.push(entry);
  } catch {
    return null; // a folder that is missing or unreadable holds nothing
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isFile && entry.name === wanted) return path;
    if (entry.isDirectory) {
      const found = await walkFor(path, wanted, depth + 1);
      if (found !== null) return found;
    }
  }
  return null;
}

// ----------------------------------------------------------------- samples

async function fetchSamples(input: {
  client: CivitaiClient;
  found: LookupResult;
  staging: string;
  limit: number;
  progress?: (progress: RunProgress) => void;
  /** Source links of samples already here, never downloaded again. */
  known?: ReadonlySet<string>;
  /** New files are numbered after this. */
  firstIndex?: number;
  say: (line: string) => void;
}): Promise<{ samples: ImportSample[]; skipped: number; showcase: number }> {
  const { client, found, staging, say } = input;
  const known = input.known ?? new Set<string>();
  // Asked of the gallery as if for the whole count: the ones already here
  // come back in it too, and are passed over below.
  const limit = input.limit;
  const reach = limit + known.size;
  const versionId = found.record.source.model_version_id;
  if (found.record.source.kind === "huggingface") {
    // Not a failure: a model card's pictures are decoration, not samples with
    // a prompt behind them, and there is nothing else to fetch.
    say("Hugging Face has no sample images; none were fetched");
    return { samples: [], skipped: 0, showcase: 0 };
  }

  // The version's own media first — what its author chose to show on the
  // model page, in their order — and the gallery (everyone's posts under the
  // version) only to make up a count the showcase cannot reach (§4.3).
  const showcase: Candidate[] = found.images.map((image) => ({
    ...image,
    from: "showcase" as const,
  }));
  const civitai = found.record.source.kind === "civitai" && versionId !== null;
  // A lookup the archive answered has the archive's gallery behind it, from
  // its sister site, and each of its images — the showcase's too — is a post
  // there with the generation data the version object leaves out.
  const archive = found.record.source.kind === "civitai-archive" &&
    versionId !== null && client.archiveGalleryUrl !== null;
  const creator = found.record.creator?.username ?? null;
  const fromApi = (image: Record<string, unknown>): Candidate => ({
    id: typeof image.id === "number" ? image.id : null,
    url: String(image.url ?? ""),
    width: typeof image.width === "number" ? image.width : null,
    height: typeof image.height === "number" ? image.height : null,
    kind: image.type === "video" ? "video" as const : "image" as const,
    page_url: typeof image.id === "number"
      ? `${client.civitaiUrl}/images/${image.id}`
      : null,
    meta: (image.meta ?? null) as Record<string, unknown> | null,
    from: "gallery" as const,
  });
  const fromArchive = (row: Record<string, unknown>): Candidate => ({
    id: typeof row.id === "number" ? row.id : null,
    url: String(row.url ?? ""),
    width: null,
    height: null,
    kind: row.type === "video" ? "video" as const : "image" as const,
    page_url: typeof row.id === "number"
      ? `${client.archiveGalleryUrl}/posts/${row.id}`
      : null,
    meta: null,
    from: "gallery" as const,
  });
  const tried = async (
    what: string,
    ask: () => Promise<Record<string, unknown>[]>,
    as: (row: Record<string, unknown>) => Candidate = fromApi,
  ): Promise<Candidate[]> => {
    try {
      return (await ask()).map(as);
    } catch (cause) {
      // A failure here costs links or extra samples, never the batch.
      say(
        `could not read ${what}: ${
          cause instanceof Error ? cause.message : cause
        }`,
      );
      return [];
    }
  };

  /**
   * The version object's images carry no `id` — checked against the live
   * API — so no page to link a sample back to. The same images, asked for by
   * their author, do; they are matched on the file's key in the CDN path,
   * which both copies share. Any `meta` the version object lacked comes
   * along too.
   */
  if (
    civitai && creator !== null && showcase.some((image) => image.id === null)
  ) {
    const authored = new Map(
      (await tried(
        "the showcase's links",
        () => client.imagesFor(versionId!, 100, { username: creator }),
      )).map((image) => [mediaKey(image.url), image]),
    );
    for (const image of showcase) {
      const match = authored.get(mediaKey(image.url));
      if (!match || image.id !== null) continue;
      image.id = match.id;
      image.page_url = match.page_url;
      image.meta ??= match.meta;
    }
  }

  let gallery: Candidate[] = [];
  const taken = new Set(showcase.map((image) => mediaKey(image.url)));
  if (archive && reach > showcase.length) {
    gallery = (await tried(
      "the archive's gallery",
      // Over-asked by what the showcase holds, as below: the author's own
      // posts are in the gallery too.
      () => client.archiveGallery(versionId!, reach + showcase.length),
      fromArchive,
    )).filter((image) => !taken.has(mediaKey(image.url)));
  }
  if (civitai && reach > showcase.length) {
    gallery = (await tried(
      "the gallery",
      // The most-reacted first: the gallery is everyone's posts, and what
      // people responded to is the best guess at what shows the model off.
      // Over-asked by what the showcase holds: those come back here too.
      () =>
        client.imagesFor(versionId!, reach + showcase.length, {
          sort: "Most Reactions",
        }),
    )).filter((image) => !taken.has(mediaKey(image.url)));
  }
  const candidates = [...showcase, ...gallery];

  /**
   * The archive's post for an image, read only for the ones downloaded: the
   * full-size URL, the dimensions and the `meta` its search rows and the
   * version object lack. Without it the card's URL is upsized by name and
   * the sample has no generation data, which costs nothing else.
   */
  const fromPost = async (image: Candidate) => {
    let post: Record<string, unknown> | null = null;
    try {
      post = await client.archivePost(image.id!);
    } catch {
      return;
    }
    if (post === null) return;
    if (typeof post.url === "string" && post.url.length > 0) {
      image.url = post.url;
    }
    if (typeof post.width === "number") image.width = post.width;
    if (typeof post.height === "number") image.height = post.height;
    const meta = post.meta;
    if (typeof meta === "object" && meta !== null && !Array.isArray(meta)) {
      image.meta ??= meta as Record<string, unknown>;
    }
  };

  const samples: ImportSample[] = [];
  let skipped = 0;
  let fromShowcase = 0;
  let index = input.firstIndex ?? 0;
  for (const image of candidates) {
    if (samples.length >= limit) break;
    if (image.url.length === 0) continue;
    if (known.has(image.page_url ?? originalImageUrl(image.url))) continue;
    if (archive && image.id !== null) await fromPost(image);
    const url = originalImageUrl(image.url);
    let bytes: Uint8Array;
    try {
      bytes = await client.download(url);
    } catch (cause) {
      say(
        `skipped an image: ${cause instanceof Error ? cause.message : cause}`,
      );
      skipped++;
      continue;
    }

    const name = `${String(++index).padStart(4, "0")}${
      extensionFor(url, image.kind)
    }`;
    await Deno.mkdir(join(staging, "samples"), { recursive: true });
    await Deno.writeFile(join(staging, "samples", name), bytes);

    // The API's `meta` where there is one; the file's own infotext otherwise.
    // The archive has neither, which is why a sample from it arrives with its
    // link and its dimensions and nothing else (§4.3).
    const raw = image.meta && Object.keys(image.meta).length > 0
      ? parseCivitaiMeta(image.meta)
      : readInfotext(bytes);

    if (image.from === "showcase") fromShowcase++;
    input.progress?.({
      stage: "samples",
      done: samples.length + 1,
      total: limit,
    });
    samples.push({
      file: `samples/${name}`,
      kind: image.kind,
      width: image.width,
      height: image.height,
      source: {
        kind: found.record.source.kind,
        label: found.record.source.label,
        url: image.page_url ?? url,
        imported_at: null,
      },
      raw: raw.format === "unknown" ? null : raw,
    });
  }

  // Counted in the summary rather than said here, next to what they are of.
  return { samples, skipped, showcase: fromShowcase };
}

/** An image as `fetchSamples` weighs it, and which list it came from. */
type Candidate = LookupResult["images"][number] & {
  from: "showcase" | "gallery";
};

/**
 * What identifies one image on Civitai's CDN whatever size or format the URL
 * asks for: the UUID path segment, the same in a version's image list and in
 * the images endpoint — and on the archive's, where it starts the file name
 * (`<uuid>_small.webp`). The whole URL when there is none.
 */
function mediaKey(url: string): string {
  return url.match(
    /\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[/_]/i,
  )
    ?.[1]?.toLowerCase() ?? originalImageUrl(url);
}

function extensionFor(url: string, kind: "image" | "video"): string {
  const ext = extname(new URL(url).pathname).toLowerCase();
  if (/^\.(png|jpe?g|webp|gif|mp4|webm)$/.test(ext)) return ext;
  return kind === "video" ? ".mp4" : ".jpeg";
}

// ----------------------------------------------------------------- weights

/**
 * The one part that needs a login, and the one part the official CLI still
 * owns: device login, token storage, and a resumable transfer verified
 * against the file's SHA256 (§4.0). The bytes land in the batch; the app
 * files them (§7.2).
 */
async function fetchWeights(input: {
  found: LookupResult;
  staging: string;
  cli: string | null;
  tokens: { civitai: string | null; huggingface: string | null };
  timeoutMs: number;
  say: (line: string) => void;
  progress?: (progress: RunProgress) => void;
}): Promise<ImportFile[]> {
  const { found, staging, cli, say } = input;
  const into = join(staging, "model");
  await Deno.mkdir(into, { recursive: true });

  // The official CLI when it is actually installed — it handles the gated and
  // paid models a plain GET cannot — and a direct download otherwise, which
  // is the common case and must not need a separate install.
  const versionId = found.record.source.model_version_id;
  const wanted = found.files.filter((file) => file.download_url !== null);
  // The file the batch is named after, when the version lists it: a hash
  // lookup may have named its fp16 or pruned variant rather than the primary.
  // Failing that the primary, unless the version ships nothing marked as
  // one: pulling every variant is rarely what "download the model" means.
  const chosen = wanted.find((file) => file.sha256 === found.sha256) ??
    wanted.find((file) => file.primary) ?? wanted[0] ?? null;
  const via = chosen?.download_via ??
    (found.record.source.kind === "huggingface" ? "huggingface" : "civitai");
  const token = via === "huggingface"
    ? input.tokens.huggingface
    : input.tokens.civitai;
  // A token given to ForgeUI wins. The CLI keeps its own login somewhere else
  // entirely, and preferring it whenever it happened to be installed would
  // quietly ignore the key in `config.yaml` — the one thing the person set.
  // It also downloads by version, which means the primary file, so it is no
  // use when the one wanted is a variant.
  if (
    token === null && cli !== null && (chosen?.primary ?? true) &&
    await onPath(cli)
  ) {
    if (versionId === null) {
      throw new LookupError(
        `${cli} downloads by model version id, and this lookup found none`,
      );
    }
    say(`downloading the weights with ${cli}…`);
    await runCivitaiCli(cli, versionId, into, say);
  } else {
    if (chosen === null && found.record.source.kind === "tensorart") {
      // Recorded as needing a login, which is what it is: the bytes are on
      // Tensor.Art, behind its browser session (§4.6).
      throw new LookupError(
        `Tensor.Art serves downloads only to a logged-in browser, and the ` +
          `archive knows no public copy of this file. Download it from ` +
          `${found.record.source.url} and put it in a model folder; the ` +
          `metadata imports without --download-model.`,
        "needs-login",
      );
    }
    if (chosen === null) {
      throw new NotFoundError(
        versionId === null
          ? "this lookup found no downloadable file"
          : `no download URL for model version ${versionId}`,
      );
    }
    say(`downloading ${chosen.name}…`);
    await downloadFile({
      url: chosen.download_url!,
      into,
      fallbackName: chosen.name,
      authHint: via === "huggingface"
        ? HUGGINGFACE_AUTH_HINT
        : CIVITAI_AUTH_HINT,
      // Only Civitai sells downloads, and only its own files.
      paid: via === "civitai"
        ? {
          access: found.paid_access ?? null,
          page: found.record.source.url || null,
        }
        : undefined,
      token,
      timeoutMs: Math.max(input.timeoutMs, 30 * 60_000),
      say,
      onProgress: input.progress === undefined
        ? undefined
        : (done, total) => input.progress!({ stage: "weights", done, total }),
    });
  }

  const files: ImportFile[] = [];
  for await (const entry of Deno.readDir(into)) {
    if (!entry.isFile) continue;
    const path = join(into, entry.name);
    const { size } = await Deno.stat(path);
    files.push({
      file: `model/${entry.name}`,
      kind: found.kind,
      // Hashed from disk rather than from memory: this is a file measured in
      // gigabytes, and ingest checks the same number again before filing it.
      sha256: await hashFile(path),
      size,
      source: {
        kind: found.record.source.kind,
        label: found.record.source.label,
        url: found.files.find((file) => file.name === entry.name)
          ?.download_url ?? null,
      },
    });
  }
  if (files.length === 0) {
    throw new LookupError(`nothing was downloaded into ${into}`);
  }
  // Ingest files the weights by what they hash to and applies the metadata by
  // the batch's name. If those differ, the model lands but its description,
  // samples and trigger words wait forever for a file that never comes.
  if (!files.some((file) => file.sha256 === found.sha256)) {
    throw new NotFoundError(
      `downloaded ${files.map((file) => file.file).join(", ")}, which hashes ` +
        `to ${files.map((file) => file.sha256).join(", ")}, not the ` +
        `${found.sha256} this lookup is about. Nothing was written: that ` +
        `batch could never be matched to its model.`,
    );
  }
  return files;
}

async function runCivitaiCli(
  cli: string,
  versionId: number,
  into: string,
  say: (line: string) => void,
): Promise<void> {
  const command = new Deno.Command(cli, {
    args: ["download", String(versionId), "--output", into],
    stdout: "piped",
    stderr: "piped",
  });
  let status: Deno.CommandStatus;
  try {
    // Through `say`, line by line, so a queued run's log has it too.
    const child = command.spawn();
    await Promise.all([
      lines(child.stdout, say),
      lines(child.stderr, say),
    ]);
    status = await child.status;
  } catch (cause) {
    throw new UsageError(
      `could not run "${cli}": ${
        cause instanceof Error ? cause.message : cause
      }`,
    );
  }
  if (!status.success) {
    throw new UsageError(
      `${cli} download exited ${status.code}. If it asked for a login: ` +
        `run \`${cli} login\`, or set CIVITAI_TOKEN.`,
    );
  }
}

/** Whether a configured helper is really there, before we depend on it. */
async function onPath(command: string): Promise<boolean> {
  try {
    const probe = new Deno.Command(command, {
      args: ["--version"],
      stdout: "null",
      stderr: "null",
    });
    return (await probe.output()).success;
  } catch {
    return false;
  }
}

/** sha256 of a file, streamed: a checkpoint never fits in memory. */
async function hashFile(path: string): Promise<string> {
  const file = await Deno.open(path, { read: true });
  try {
    const digest = await stdCrypto.subtle.digest("SHA-256", file.readable);
    return encodeHex(new Uint8Array(digest));
  } finally {
    // `readable` closes the handle when it drains; closing twice throws.
    try {
      file.close();
    } catch {
      // already closed by the stream
    }
  }
}

function isoSeconds(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

/** Exposed for the CLI's own error path, which prints it beside the usage. */
export function describeHash(value: string): string | null {
  return normalizeHash(value);
}

/** How `--import-source` spells a source, for messages. */
export function sourceName(source: LookupSource): string {
  return source === "civitai"
    ? "civitai.red/civitai.com"
    : source === "archive"
    ? "civitaiarchive"
    : source === "tensorart"
    ? "tensor.art"
    : source;
}

/**
 * `--import-source`, spelled as the sites are. `civitai.red` and `civitai.com`
 * are one API on two hosts (§4.0), so both are the `civitai` source, pointed
 * at the host named.
 */
export function parseImportSource(
  value: string,
): { source: LookupSource; civitaiUrl: string | null } {
  switch (value.trim().toLowerCase()) {
    case "auto":
      return { source: "auto", civitaiUrl: null };
    case "civitai.red":
      return { source: "civitai", civitaiUrl: "https://civitai.red" };
    case "civitai.com":
      return { source: "civitai", civitaiUrl: "https://civitai.com" };
    case "civitaiarchive":
    case "civitaiarchive.com":
      return { source: "archive", civitaiUrl: null };
    case "huggingface":
    case "huggingface.co":
      return { source: "huggingface", civitaiUrl: null };
    case "tensorart":
    case "tensor.art":
      return { source: "tensorart", civitaiUrl: null };
  }
  throw new UsageError(
    `--import-source: expected auto, civitai.red, civitai.com, ` +
      `civitaiarchive, huggingface or tensor.art, got "${value}"`,
  );
}

/**
 * What a run found, said back before it is written: where it came from, and
 * enough of what it holds to tell at a glance whether it is the right model —
 * which version, for which base model, triggered by what. A model's versions
 * differ in exactly those, so they are what is shown.
 */
export function summarize(found: LookupResult): string[] {
  const { record } = found;
  const row = (label: string, value: string) =>
    `  ${label.padEnd(13)} ${value}`;
  const host = (() => {
    try {
      return new URL(record.source.url).host;
    } catch {
      return null;
    }
  })();
  const lines = [
    `from ${record.source.label}${
      host === null ? "" : ` (${host})`
    }: ${record.source.url}`,
  ];
  const name = record.model.name ?? found.display_name ?? found.filename;
  if (name) lines.push(row("model", name));
  if (record.version.name) lines.push(row("version", record.version.name));
  lines.push(row("file", found.filename ?? found.sha256 ?? "unknown"));
  lines.push(row(
    "kind",
    [
      found.kind,
      found.family === null
        ? `family unknown${
          record.version.base_model ? ` (${record.version.base_model})` : ""
        }, the app's is kept`
        : `${found.family}${
          record.version.base_model ? ` (${record.version.base_model})` : ""
        }`,
    ].join(" · "),
  ));
  if (record.creator) lines.push(row("by", record.creator.username));
  if (found.paid_access) {
    // Said before any download is tried: a paid file is refused to any key
    // that has not bought it (§4).
    const ends = found.paid_access.ends_at;
    lines.push(row(
      "access",
      found.paid_access.permanent || ends === null
        ? "paid: its creator charges Buzz to download it"
        : `Early Access until ${
          ends.slice(0, 16).replace("T", " ")
        } UTC: Buzz to download before then`,
    ));
  }
  lines.push(row(
    "trigger words",
    found.trigger_words.length > 0 ? found.trigger_words.join(", ") : "none",
  ));
  if (record.model.tags.length > 0) {
    const shown = record.model.tags.slice(0, 8);
    lines.push(row(
      "their tags",
      `${shown.join(", ")}${
        record.model.tags.length > shown.length
          ? ` +${record.model.tags.length - shown.length}`
          : ""
      }`,
    ));
  }
  const description = record.version.description_text ??
    record.model.description_text;
  lines.push(row(
    "description",
    description
      ? `${description.length.toLocaleString("en")} characters`
      : "none",
  ));
  return lines;
}

function mebibytes(bytes: number): string {
  return bytes >= 1 << 30
    ? `${(bytes / (1 << 30)).toFixed(1)} GiB`
    : `${(bytes / (1 << 20)).toFixed(1)} MiB`;
}

/** A process's output, a line at a time; `\r` progress bars become lines. */
async function lines(
  stream: ReadableStream<Uint8Array>,
  say: (line: string) => void,
): Promise<void> {
  let pending = "";
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    const parts = pending.split(/\r\n|\n|\r/);
    pending = parts.pop() ?? "";
    for (const part of parts) if (part.trim() !== "") say(part);
  }
  if (pending.trim() !== "") say(pending);
}
