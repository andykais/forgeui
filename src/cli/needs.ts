/**
 * What a run of `forge models` still has to fetch (DESIGN-MODEL-IMPORT §3.2,
 * as revised by DESIGN-DOWNLOAD-QUEUE §3).
 *
 * A run asks for up to three parts: the metadata always, the samples with
 * `--download-samples`, the weights with `--download-model`. Each part the
 * import folder already has is kept; each it lacks is fetched; and a part it
 * has is fetched again only where `--overwrite` names that part in every
 * place it is recorded. A run that would keep everything asks nothing.
 *
 * Files only: what the app has in `app.db` is not consulted, so a sample
 * deleted in the app still counts as here (§3, "one limit").
 */

import { basename, join } from "@std/path";
import type { DataPaths } from "../config/paths.ts";
import type { ImportBatch } from "../models/import.ts";
import { importLayout } from "../models/import_layout.ts";
import type { Existing } from "./existing.ts";
import { recordsFor } from "./existing.ts";
import {
  allows,
  type Overwrite,
  type OverwritePart,
  type OverwritePlace,
} from "./overwrite.ts";

/** What becomes of one part: not asked for, kept, fetched, or replaced. */
export type PartPlan = "none" | "keep" | "fetch" | "replace";

export interface Plan {
  metadata: PartPlan;
  samples: PartPlan;
  models: PartPlan;
  /** How many samples to download: the shortfall, or all with `replace`. */
  newSamples: number;
}

/** A batch's `model.json`, and the folder it is in. */
export interface Recorded {
  dir: string;
  batch: ImportBatch;
}

export interface OnRecord {
  /** The batch in `fetched/success/`, whose parts can be carried over. */
  waiting: Recorded | null;
  /** The record the app keeps in `imported/success/`. */
  applied: Recorded | null;
  /** Places with a success record at all, `model.json` or not. */
  metadata: OverwritePlace[];
  samples: { places: OverwritePlace[]; urls: Set<string> };
  models: OverwritePlace[];
}

export type Decision =
  | { go: true; plan: Plan; on: OnRecord }
  /**
   * Nothing is fetched. `why` says whether an earlier failure stands in the
   * way (`failed`) or every part asked for is already here (`complete`).
   */
  | { go: false; why: "failed" | "complete"; record: Existing; on: OnRecord };

export interface Asked {
  samples: number;
  model: boolean;
}

/** Everything the import folder holds for a checksum, by part. */
export async function onRecord(
  paths: DataPaths,
  hash: string,
): Promise<OnRecord> {
  const layout = importLayout(paths.imports);
  const waitingDir = join(layout.fetched.success, hash);
  const appliedDir = join(layout.imported.success, hash);
  const waiting = await readBatch(waitingDir);
  const applied = await readBatch(appliedDir);

  const metadata: OverwritePlace[] = [];
  if (waiting !== null || await isDir(waitingDir)) metadata.push("fetched");
  if (applied !== null || await isDir(appliedDir)) metadata.push("imported");

  const urls = new Set<string>();
  const samplePlaces: OverwritePlace[] = [];
  for (
    const [place, recorded] of [
      ["fetched", waiting],
      ["imported", applied],
    ] as const
  ) {
    const samples = recorded?.batch.samples ?? [];
    if (samples.length > 0) samplePlaces.push(place);
    for (const sample of samples) {
      const url = sample.source?.url;
      urls.add(typeof url === "string" ? url : `${place}:${sample.file}`);
    }
  }

  const models: OverwritePlace[] = [];
  if (waiting !== null && await weightsIn(waiting, paths, "fetched")) {
    models.push("fetched");
  }
  if (applied !== null && await weightsIn(applied, paths, "imported")) {
    models.push("imported");
  }
  return {
    waiting,
    applied,
    metadata,
    samples: { places: samplePlaces, urls },
    models,
  };
}

/**
 * Whether a run goes ahead, and what it fetches if it does.
 *
 * An earlier failure stands in the way only when it is a `not-found` (the
 * sources answered no, and asking again rarely helps) or the app's refusal
 * (fix the batch first), and `--overwrite` does not name its place. Every
 * other kind of failure — a rate limit, a login, a server down — is tried
 * again: nothing of the model is here, so everything is missing.
 */
export async function decide(
  paths: DataPaths,
  hash: string,
  asked: Asked,
  overwrite: Overwrite | null,
  /** Ask again despite a recorded not-found or refusal (the queue's Retry). */
  retryFailed = false,
): Promise<Decision> {
  const records = await recordsFor(paths, hash);
  const on = await onRecord(paths, hash);
  for (const record of retryFailed ? [] : records) {
    if (
      record.state === "fetch-failed" &&
      (record.failure === null || record.failure === "not-found") &&
      !allows(overwrite, "fetched")
    ) {
      return { go: false, why: "failed", record, on };
    }
    if (record.state === "import-failed" && !allows(overwrite, "imported")) {
      return { go: false, why: "failed", record, on };
    }
  }
  const p = plan(on, asked, overwrite);
  if (complete(p)) {
    const record = records.find((r) =>
      r.state === "fetched" || r.state === "imported"
    )!;
    return { go: false, why: "complete", record, on };
  }
  return { go: true, plan: p, on };
}

/** The pure half of {@link decide}: parts on record against parts asked. */
export function plan(
  on: Pick<OnRecord, "metadata" | "samples" | "models">,
  asked: Asked,
  overwrite: Overwrite | null,
): Plan {
  const replaces = (part: OverwritePart, places: OverwritePlace[]) =>
    places.length > 0 &&
    places.every((place) => allows(overwrite, place, part));
  const of = (part: OverwritePart, places: OverwritePlace[]): PartPlan =>
    places.length === 0 ? "fetch" : replaces(part, places) ? "replace" : "keep";

  const metadata = of("metadata", on.metadata);
  const models = asked.model ? of("models", on.models) : "none";
  let samples: PartPlan = "none";
  let newSamples = 0;
  if (asked.samples > 0) {
    const have = on.samples.urls.size;
    if (replaces("samples", on.samples.places)) {
      samples = "replace";
      newSamples = asked.samples;
    } else if (have >= asked.samples) {
      samples = "keep";
    } else {
      samples = "fetch";
      newSamples = asked.samples - have;
    }
  }
  return { metadata, samples, models, newSamples };
}

/** Every part asked for is kept: there is nothing to ask the network. */
export function complete(p: Plan): boolean {
  return p.metadata === "keep" &&
    (p.samples === "none" || p.samples === "keep") &&
    (p.models === "none" || p.models === "keep");
}

/** The parts a plan fetches, in the order they are named elsewhere. */
export function fetching(p: Plan): OverwritePart[] {
  const out: OverwritePart[] = [];
  if (p.metadata === "fetch" || p.metadata === "replace") out.push("metadata");
  if (p.samples === "fetch" || p.samples === "replace") out.push("samples");
  if (p.models === "fetch" || p.models === "replace") out.push("models");
  return out;
}

/** What is here, said as a list: `metadata, 4 samples, the model file`. */
export function describeHere(on: OnRecord): string {
  const parts: string[] = [];
  if (on.metadata.length > 0) parts.push("metadata");
  const count = on.samples.urls.size;
  if (count > 0) parts.push(`${count} sample${count === 1 ? "" : "s"}`);
  if (on.models.length > 0) parts.push("the model file");
  return parts.join(", ");
}

/**
 * Whether a record's weights are still where they would be: in the waiting
 * batch's `model/`, or filed under `<appdata>/models/<kind>/` once applied.
 */
async function weightsIn(
  recorded: Recorded,
  paths: DataPaths,
  place: OverwritePlace,
): Promise<boolean> {
  const files = recorded.batch.files ?? [];
  if (files.length === 0) return false;
  for (const file of files) {
    const at = place === "fetched" && file.filed !== true
      ? join(recorded.dir, file.file)
      : join(paths.downloads, file.kind || "other", basename(file.file));
    if (!(await isFile(at))) return false;
  }
  return true;
}

async function readBatch(dir: string): Promise<Recorded | null> {
  try {
    const batch = JSON.parse(
      await Deno.readTextFile(join(dir, "model.json")),
    ) as ImportBatch;
    return batch?.model ? { dir, batch } : null;
  } catch {
    return null;
  }
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch {
    return false;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}
