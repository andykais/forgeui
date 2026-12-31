/**
 * The tools the model sees (DESIGN-AGENT-LOOP §5.1).
 *
 * Everything but `generate` is a fast proxy over ForgeUI's API, called while
 * the model is resident. `generate` is the round of §5.2 and is the only one
 * that takes minutes.
 *
 * Note what is *not* here: a `source` argument. The bridge fills that in from
 * the LLM server (§6.2), so there is no parameter through which the model could
 * set it — the schema is the enforcement, not the server.
 */

import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { encodeBase64 } from "@std/encoding/base64";
import { basename, join, resolve } from "@std/path";
import type {
  ForgeUi,
  MediaBytes,
  ModelListing,
  ModelRow,
  SampleRow,
  StoredInputView,
  SubmitJob,
} from "./forgeui.ts";
import type { LibraryModel } from "../models/match.ts";
import type { LlmHost } from "./llm.ts";
import { describeError } from "./llm.ts";
import { type OnTimeout, runRound } from "./round.ts";
import { registerWorkflowTools } from "./workflow_tools.ts";
import { APP_VERSION } from "../version.ts";

export interface BridgeOptions {
  forge: ForgeUi;
  llm: LlmHost | null;
  /** Ask ComfyUI to drop its weights after each round. */
  freeVram: boolean;
  /** Relay per-job progress; off unless a human is watching (§5.3). */
  progress: boolean;
  /** Ceiling for a round, when the model does not name one. */
  defaultTimeoutMs: number;
  /** What a round past that ceiling does (`--on-timeout`). Default finish. */
  onTimeout?: OnTimeout;
  /** How often a running round tells the client it is alive. Tests shorten it. */
  heartbeatMs?: number;
}

/**
 * How often a round pings the client while it runs.
 *
 * pi restarts its MCP request timeout on every progress notification (§5.1 of
 * MCP-BRIDGE), so a ping well inside its 60 s default keeps the call open for
 * as long as the round takes. That is what lets `--on-timeout finish` work:
 * if pi's own timeout fired instead, pi would answer the model with an error,
 * the model's next turn would reload the LLM, and the bridge would have to
 * cancel the jobs to keep the two out of the same memory.
 */
const HEARTBEAT_MS = 20_000;

const text = (value: unknown) => ({
  content: [{
    type: "text" as const,
    text: typeof value === "string" ? value : JSON.stringify(value, null, 2),
  }],
});

const failure = (cause: unknown) => ({
  // A tool execution error, not a protocol one: the model can usually fix a
  // bad param itself, and ForgeUI's message names which param it was.
  content: [{
    type: "text" as const,
    text: describeError(cause),
  }],
  isError: true,
});

/** A sample strip is a handful of pictures to compare, so smaller still. */
const DEFAULT_SAMPLE_EDGE = 512;
const DEFAULT_SAMPLE_PREVIEWS = 4;
/** Some models have hundreds, and each is a prompt long. */
const DEFAULT_SAMPLE_LIMIT = 10;

const textBlock = (value: string) => ({ type: "text" as const, text: value });

/**
 * A model by any name a caller might have for it: the `name` the listings
 * hand out, the file's own name, its display name or its hash. Hidden
 * models are looked through too — hiding a model tidies the screen, it does
 * not make its samples someone else's business.
 */
async function findModel(
  forge: ForgeUi,
  wanted: string,
): Promise<ModelRow | null> {
  const hash = wanted.replace(/^sha256:/, "").toLowerCase();
  const [visible, hidden] = await Promise.all([
    forge.get<ModelListing>("/api/models"),
    forge.get<ModelListing>("/api/models?hidden=1"),
  ]);
  const all = [...visible.models, ...hidden.models];
  return all.find((model) => model.name === wanted) ??
    all.find((model) => model.filename === wanted) ??
    // Another copy of the same bytes is the same model (§8.1).
    all.find((model) =>
      model.files?.some((file) => file.name === wanted) ?? false
    ) ??
    all.find((model) =>
      model.hash !== null && model.hash.replace(/^sha256:/, "") === hash
    ) ??
    all.find((model) => model.display_name === wanted) ??
    null;
}

/**
 * A model or LoRA with the library's as the one thing a job wants of it, its
 * name; and not at all when its file is gone, since no job could use it. One
 * found by name alone says so, because it is a guess.
 */
function nameLibraryModel<T extends { forgeui_model?: LibraryModel }>(
  { forgeui_model, ...rest }: T,
) {
  if (!forgeui_model?.present) return rest;
  return {
    ...rest,
    forgeui_model: forgeui_model.name,
    ...(forgeui_model.matched_by === "name" && {
      forgeui_model_match: "name" as const,
    }),
  };
}

/**
 * One sample as the tools describe it. `generation` is the server's: one
 * shape for an output, an import and a file, and null when nothing recorded
 * how the picture was made.
 */
async function sampleEntry(forge: ForgeUi, sample: SampleRow) {
  const { path, media_url } = await forge.absolutize(sample);
  const { generation } = sample;
  return {
    id: sample.id,
    kind: sample.kind,
    origin: sample.source
      ? `${sample.source.label}${
        sample.source.url ? ` (${sample.source.url})` : ""
      }`
      : sample.reusable
      ? "promoted from an output"
      : "added as a file",
    path,
    media_url,
    generation: generation && {
      ...nameLibraryModel(generation),
      ...(generation.loras &&
        { loras: generation.loras.map(nameLibraryModel) }),
    },
  };
}

/**
 * Whether an output was made with a model, which is what the UI's Save as
 * sample offers (§8.3). By the name the sidecar recorded first, since its
 * hash is null for a job that ran before the model was hashed; by hash for a
 * file that has been renamed since.
 */
function usedModel(output: OutputDetail, model: ModelRow): boolean {
  const names = [model.name, ...(model.files ?? []).map((file) => file.name)];
  const bare = (hash: string | null) => hash?.replace(/^sha256:/, "");
  const wanted = bare(model.hash);
  return (output.sidecar?.models ?? []).some((used) =>
    names.includes(used.name) ||
    (used.hash !== null && bare(used.hash) === wanted)
  ) || (output.models ?? []).some((used) => bare(used.model_hash) === wanted);
}

/**
 * A file off the bridge's own disk. ForgeUI may be on another machine, so
 * the bytes go up rather than the path across.
 */
async function readBridgeFile(file: string): Promise<Uint8Array> {
  try {
    return await Deno.readFile(file);
  } catch (cause) {
    throw new Error(
      `cannot read ${file}: ${cause instanceof Error ? cause.message : cause}`,
    );
  }
}

/** What a preview is sized to when the model does not say (§6.3). */
const DEFAULT_PREVIEW_EDGE = 768;

/**
 * The most `get_output_file` returns inline. Base64 in a JSON-RPC message
 * grows a file by a third, and a harness holds the whole message in memory;
 * a longer clip goes to disk through `save_to` instead.
 */
const INLINE_LIMIT_MB = 32;

const seconds = (ms: number | null | undefined) =>
  ms === null || ms === undefined ? undefined : Number((ms / 1000).toFixed(3));

function sizeOf(bytes: Uint8Array): string {
  const kb = bytes.length / 1024;
  return kb < 1024 ? `${Math.round(kb)} KB` : `${(kb / 1024).toFixed(1)} MB`;
}

/** `video · 1280×720 · 6.04s`: what the original is, in one line. */
function describeOutput(output: MediaBytes["output"]): string {
  const parts = [output.kind ?? "output"];
  if (output.width && output.height) {
    parts.push(`${output.width}×${output.height}`);
  }
  const duration = seconds(output.duration_ms);
  if (duration !== undefined) parts.push(`${duration}s`);
  return parts.join(" · ");
}

/**
 * The content block for some media: the image and audio types MCP has, and
 * for video — which it has no type for — the clip as an embedded resource,
 * the bytes with their MIME type and the URL they came from.
 */
function mediaBlock(media: MediaBytes, forgeUrl: string) {
  const data = encodeBase64(media.bytes);
  if (media.mimeType.startsWith("image/")) {
    return { type: "image" as const, data, mimeType: media.mimeType };
  }
  if (media.mimeType.startsWith("audio/")) {
    return { type: "audio" as const, data, mimeType: media.mimeType };
  }
  return {
    type: "resource" as const,
    resource: {
      uri: `${forgeUrl}${media.output.media_url ?? ""}`,
      mimeType: media.mimeType,
      blob: data,
    },
  };
}

/**
 * Where `save_to` means: a directory gets the file under the name it has in
 * ForgeUI, anything else is the file's own path.
 */
async function saveTarget(
  saveTo: string,
  outputPath: string | undefined,
  outputId: string,
): Promise<string> {
  const isDir = await Deno.stat(saveTo).then((s) => s.isDirectory)
    .catch(() => false);
  if (!isDir) return saveTo;
  return join(saveTo, outputPath ? basename(outputPath) : outputId);
}

export function createBridgeServer(options: BridgeOptions): McpServer {
  const { forge, llm } = options;
  const server = new McpServer({ name: "forgeui", version: APP_VERSION });

  server.registerTool("list_workflows", {
    description:
      "Every workflow ForgeUI can run: id, name, family and kind. Start here — " +
      "the id is what `generate` takes.",
    inputSchema: z.strictObject({}),
  }, async () => {
    try {
      return text(await forge.get("/api/workflows"));
    } catch (cause) {
      return failure(cause);
    }
  });

  server.registerTool("describe_workflow", {
    description:
      "One workflow in full: every parameter with its type, range, default " +
      "and when it applies, and how to supply any media it takes. Read this " +
      "before writing a prompt — what Illustrious wants is not what Krea " +
      "wants.",
    inputSchema: z.strictObject({
      workflow_id: z.string().describe("id from list_workflows"),
    }),
  }, async ({ workflow_id }) => {
    try {
      const detail = await forge.get<WorkflowDetail>(
        `/api/workflows/${encodeURIComponent(workflow_id)}`,
      );
      // Not the whole route body: it carries `api_json` and `ui_json`, the
      // entire ComfyUI graph twice over. The model binds params, not nodes.
      return text({
        id: detail.id,
        name: detail.name,
        family: detail.family,
        kind: detail.kind,
        category: detail.category,
        description: detail.description,
        runnable: detail.runnable,
        error: detail.error ?? undefined,
        // Whether update_workflow can change it (DESIGN.md §4.9).
        editable: detail.agent != null,
        params: (detail.manifest?.params ?? []).map((param) => {
          const { bind: _bind, ...rest } = param;
          const supply = supplyHint(param);
          return supply ? { ...rest, supply } : rest;
        }),
      });
    } catch (cause) {
      return failure(cause);
    }
  });

  server.registerTool("attach_input", {
    description:
      "Put a file into ForgeUI's input store and get back the value to pass " +
      "for an image, audio, mask or video parameter. This is how one round " +
      "feeds the next: make a picture, make a take, then attach both and " +
      "run ltx2-ia2v on them. Takes either `output_id` — anything `generate` " +
      "returned, attached whole, at full quality, never the downscaled copy " +
      "`get_output_preview` shows you — or `file`, a path on the machine " +
      "running this bridge, for media you did not make here.",
    inputSchema: z.strictObject({
      output_id: z.string().optional().describe(
        "an output id from generate or search_gallery",
      ),
      file: z.string().optional().describe(
        "absolute path to an image, audio or video file on the bridge's own disk",
      ),
    }),
  }, async ({ output_id, file }) => {
    if ((output_id === undefined) === (file === undefined)) {
      return failure("pass exactly one of `output_id` or `file`");
    }
    try {
      let stored: StoredInputView;
      if (output_id !== undefined) {
        stored = await forge.attachOutput(output_id);
      } else {
        stored = await forge.attachFile(
          basename(file!),
          await readBridgeFile(file!),
        );
      }
      return text({
        // Named `value` because that is all it is for: the thing to put in
        // the param. Its shape (a content hash) is not worth reasoning about.
        value: stored.filename,
        kind: stored.kind,
        width: stored.width ?? undefined,
        height: stored.height ?? undefined,
        duration_s: stored.duration_ms === null
          ? undefined
          : Number((stored.duration_ms / 1000).toFixed(3)),
        bytes: stored.bytes,
      });
    } catch (cause) {
      return failure(cause);
    }
  });

  registerLibraryTool(server, forge, {
    name: "list_checkpoints",
    modelClass: "diffusion",
    noun: "checkpoint",
    description:
      "Checkpoints — the base models a workflow generates with, across every " +
      "folder that holds one. Call it with `family` or `workflow_id` to see " +
      "only the ones a workflow can use: a krea2 workflow takes a krea2 " +
      "checkpoint and nothing else. Each carries its trigger words and base model where they are " +
      "known; `descriptions: true` adds the author's Markdown description " +
      "and overview. Each carries `sample_count` (pictures of what it does, which " +
      "get_model_samples shows) and `output_count` (what it has made here). " +
      "`summary` says what a model is and `notes` what was learned using " +
      "it; set_model_summary and set_model_notes write them. " +
      "Pass the `name` back, not the display name.",
  });

  registerLibraryTool(server, forge, {
    name: "list_loras",
    modelClass: "lora",
    noun: "LoRA",
    description:
      "LoRAs in the library. Call it with `family` or `workflow_id`: a LoRA " +
      "trained for one base model does nothing for another, and mixing " +
      "families is the usual cause of a result that ignores the prompt. " +
      "Each one carries the " +
      "strength range its owner set, which is the range worth exploring, " +
      "its trigger words — the words a prompt needs for it to do anything — " +
      "and with `descriptions: true` the author's Markdown description and " +
      "overview, which is where the recommended strength and prompting " +
      "advice usually are. Also " +
      "`sample_count` and `output_count`: how many example pictures it " +
      "has (get_model_samples shows them) and how many outputs it has made. " +
      "`summary` says what a model is and `notes` what was learned using " +
      "it; set_model_summary and set_model_notes write them. " +
      "Pass the `name` back in a workflow's lora list, not the display " +
      'name, as {"name": …, "strength": 0.7} with a strength from that ' +
      "range.",
    strengths: true,
  });

  server.registerTool("get_model_samples", {
    description:
      "The samples on a model's page: pictures or clips of what that " +
      "checkpoint or LoRA does — imported from where it was published, " +
      "added as a file, or promoted from one of its outputs. Look " +
      "before choosing a LoRA or its strength: the samples say what it is " +
      "for far better than its name. Returns each sample's origin, file and " +
      "`generation`: how it was made, in the same fields whether it is an " +
      "output, an import or a file — prompt, negative_prompt, seed, steps, " +
      "cfg, sampler, scheduler, denoise, width, height, model, and loras " +
      "as {name, weight}, the best guide to a LoRA's useful strength. " +
      "`model` and a LoRA's `name` are what the source called them; " +
      "`forgeui_model`, beside either, is the `name` to pass to generate, " +
      "there only when that model is in this library. With " +
      '`forgeui_model_match: "name"` it was found by its file name alone, ' +
      "with no hash or version id to confirm it: check it is the same " +
      "model, by its base and what it is for, before relying on it. A " +
      "field its source did not record is left out, " +
      "`loras_incomplete: true` means LoRAs beyond the ones listed may have " +
      "been used, and `generation` is " +
      "null when nothing was. One made here also has its `workflow` and " +
      "that workflow's other params in `workflow_params`. Newest first, " +
      "10 at a time unless `limit` says otherwise: `has_more` says there " +
      "are others, `offset` reads on, and `sample_count` is the total. " +
      "A small preview follows for the first `previews` of them. Name the model as the listings " +
      "do (`name`), or by its hash. add_model_sample adds one.",
    inputSchema: z.strictObject({
      model: z.string().describe(
        "the `name` from list_checkpoints or list_loras, or the model's hash",
      ),
      limit: z.number().int().min(1).optional().describe(
        "return at most this many samples, default 10",
      ),
      offset: z.number().int().min(0).optional().describe(
        "skip this many first, to read on after `has_more`; default 0",
      ),
      previews: z.number().int().min(0).max(24).optional().describe(
        "how many of the samples returned to attach a picture of, default " +
          "4; 0 attaches none",
      ),
      max_edge: z.number().int().min(128).max(2048).optional().describe(
        "longest edge of each preview in pixels, default 512",
      ),
    }),
  }, async ({ model, limit, offset, previews, max_edge }) => {
    try {
      const row = await findModel(forge, model);
      if (!row) {
        return failure(
          `no model is named "${model}"; list_checkpoints and list_loras ` +
            `give the names to use`,
        );
      }
      const detail = await forge.get<{ samples?: SampleRow[] }>(
        `/api/models/${encodeURIComponent(row.id)}`,
      );
      const all = detail.samples ?? [];
      const start = offset ?? 0;
      const end = start + (limit ?? DEFAULT_SAMPLE_LIMIT);
      const samples = all.slice(start, end);
      const listing = {
        model: row.name,
        display_name: row.display_name,
        sample_count: all.length,
        has_more: all.length > end,
        output_count: row.output_count,
        summary: row.summary ?? undefined,
        notes: row.notes ?? undefined,
        trigger_words: row.trigger_words?.length
          ? row.trigger_words
          : undefined,
        // One model, so its whole write-up: the Markdown the model page
        // shows under Description and Overview.
        description: row.source?.version?.description_text?.trim() ||
          undefined,
        overview: row.source?.model?.description_text?.trim() &&
            row.source.model.description_text.trim() !==
              row.source?.version?.description_text?.trim()
          ? row.source.model.description_text.trim()
          : undefined,
        note: all.length === 0
          ? row.hash === null
            ? "this model is still being hashed; samples belong to a hash"
            : "no samples yet — search_gallery with `model` set to this " +
              "name finds what it has made here instead"
          : undefined,
        samples: await Promise.all(
          samples.map((sample) => sampleEntry(forge, sample)),
        ),
      };
      const shown = samples.slice(0, previews ?? DEFAULT_SAMPLE_PREVIEWS);
      const content: ReturnType<typeof mediaBlock | typeof textBlock>[] = [
        textBlock(JSON.stringify(listing, null, 2)),
      ];
      for (const sample of shown) {
        const media = await forge.mediaAt(sample.media_url, {
          maxEdge: max_edge ?? DEFAULT_SAMPLE_EDGE,
        });
        content.push(textBlock(
          `sample ${sample.id}${
            media.resized ? "" : " (full size: ForgeUI has no ffmpeg)"
          }`,
        ));
        content.push(
          mediaBlock(
            { ...media, output: { media_url: sample.media_url } },
            forge.url,
          ),
        );
      }
      return { content };
    } catch (cause) {
      return failure(cause);
    }
  });

  server.registerTool("add_model_sample", {
    description:
      "Add a picture or clip to a checkpoint's or LoRA's samples: the strip " +
      "on its page that shows what the model does, which get_model_samples " +
      "reads. Takes either `file` — any image or video on the machine " +
      "running this bridge, wherever it came from (HEIC has to be " +
      "converted first) — or `output_id`, " +
      "something made here with this model, which keeps the params that " +
      "made it so the owner can reuse them; an output that did not use the " +
      "model is refused. Prefer `output_id` for anything made " +
      "here. A file's own embedded settings (A1111, SwarmUI, ComfyUI) are " +
      "read and shown with it. One sample per call. Adding a picture the " +
      "model already has changes nothing and returns the sample it is, " +
      "with `added: false`. Samples are what the owner browses to choose a " +
      "model, so add the few that show it best rather than every output of " +
      "a round.",
    inputSchema: z.strictObject({
      model: z.string().describe(
        "the `name` from list_checkpoints or list_loras, or the model's hash",
      ),
      file: z.string().optional().describe(
        "absolute path to an image or video file on the bridge's own disk",
      ),
      output_id: z.string().optional().describe(
        "an output id from generate or search_gallery, made with this model",
      ),
    }),
  }, async ({ model, file, output_id }) => {
    if ((output_id === undefined) === (file === undefined)) {
      return failure("pass exactly one of `file` or `output_id`");
    }
    try {
      const row = await findModel(forge, model);
      if (!row) {
        return failure(
          `no model is named "${model}"; list_checkpoints and list_loras ` +
            `give the names to use`,
        );
      }
      if (row.hash === null) {
        return failure(
          `"${row.name}" is still being hashed, and a sample belongs to a ` +
            `hash; try again in a moment`,
        );
      }
      const hash = row.hash;
      const samplesNow = async () =>
        (await forge.get<{ samples?: SampleRow[] }>(
          `/api/models/${encodeURIComponent(hash)}`,
        )).samples ?? [];

      let sample: SampleRow;
      let added: boolean;
      if (file !== undefined) {
        ({ sample, added } = await forge.addSample(
          hash,
          basename(file),
          await readBridgeFile(file),
        ));
      } else {
        const output = await forge.get<OutputDetail>(
          `/api/outputs/${encodeURIComponent(output_id!)}`,
        );
        if (!usedModel(output, row)) {
          const used = (output.sidecar?.models ?? []).map(({ name }) => name);
          return failure(
            `output ${output_id} was not made with "${row.name}", so it does ` +
              `not show what that model does; ` +
              (used.length > 0
                ? `it used ${used.join(", ")}`
                : "no models are recorded for it"),
          );
        }
        // The route does not say whether the sample is new.
        const before = await samplesNow();
        sample = await forge.promoteOutput(output_id!, hash);
        added = !before.some((entry) => entry.id === sample.id);
      }
      const sample_count = (await samplesNow()).length;
      return text({
        model: row.name,
        display_name: row.display_name,
        added,
        sample_count,
        sample: await sampleEntry(forge, sample),
      });
    } catch (cause) {
      return failure(cause);
    }
  });

  registerModelTextTool(server, forge, {
    name: "set_model_summary",
    field: "summary",
    description:
      "Write a checkpoint's or LoRA's SUMMARY: one or two sentences saying " +
      "what the model IS — its style or subject, the base model it is for, " +
      'what it is best at. e.g. "Painterly watercolour washes for SDXL; ' +
      'strongest on landscapes, weak on faces." It is shown beside the ' +
      "name in list_checkpoints and list_loras, on the Models screen, and " +
      "is searched by their `q`, so it is how you and the owner find the " +
      "right model later. At most 300 characters. It REPLACES the current " +
      "summary; pass an empty string to clear it. Not for observations " +
      "from using it — those are notes (set_model_notes). Write one from " +
      "the model's description, its samples and what it actually did, " +
      "rather than copying the author's marketing.",
    text: z.string().max(300).describe(
      "the whole new summary, one or two sentences; empty clears it",
    ),
  });

  registerModelTextTool(server, forge, {
    name: "set_model_notes",
    field: "notes",
    description:
      "Write a checkpoint's or LoRA's NOTES: annotations — what has been " +
      "learned by using it, for whoever uses it next, you included. " +
      "Working strengths, what it breaks, what it pairs well or badly " +
      'with, prompts that work, a CFG it needs. e.g. "Above 0.9 it bleeds ' +
      "into faces. 0.6 with a low CFG is the sweet spot. Fights the " +
      'film-grain LoRA." Not a description of what the model is — that ' +
      "is the summary (set_model_summary). Notes REPLACE what is there and " +
      "may hold a person's own words: read them first (list_loras or " +
      "get_model_samples show them) and pass back the old text with yours " +
      "added, unless asked to rewrite them. Empty clears them.",
    text: z.string().max(20_000).describe(
      "the whole new notes text, existing notes included; empty clears them",
    ),
  });

  server.registerTool("search_gallery", {
    description:
      "Past outputs, newest first. Filter by project to find this project's " +
      "earlier rounds, or by source to see what was made by a model rather " +
      "than by hand. `q` searches the prompts **and the notes** — what a " +
      "person wrote about a picture after looking at it, which is the " +
      "feedback worth reading before making another one. `model` finds " +
      "what a checkpoint or LoRA has made here. This is the loop's " +
      "memory: it survives you being unloaded and the harness restarting. " +
      "A page that is not the last comes with a `cursor`; pass it back for " +
      "the next one.",
    inputSchema: z.strictObject({
      q: z.string().optional().describe(
        "free text over the prompts and the notes written about an output",
      ),
      model: z.string().optional().describe(
        "only outputs made with this checkpoint or LoRA: the `name` from " +
          "list_checkpoints or list_loras, or its hash",
      ),
      project: z.string().optional(),
      source: z.string().optional(),
      workflow: z.string().optional(),
      kind: z.enum(["image", "video", "audio"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      cursor: z.string().optional().describe(
        "the `cursor` of the previous page, for the one after it",
      ),
    }),
  }, async ({ model, ...args }) => {
    try {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(args)) {
        if (value !== undefined) query.set(key, String(value));
      }
      if (model !== undefined) {
        // The gallery knows a model by its hash (§8.1); the model knows it by
        // the name the listings gave it.
        const row = await findModel(forge, model);
        if (!row) {
          return failure(
            `no model is named "${model}"; list_checkpoints and list_loras ` +
              `give the names to use`,
          );
        }
        if (row.hash === null) {
          return failure(
            `"${row.name}" is still being hashed, and the gallery finds a ` +
              `model's outputs by its hash; try again in a moment`,
          );
        }
        query.set("models", row.hash);
      }
      const page = await forge.get<{ outputs: object[]; cursor: unknown }>(
        `/api/outputs?${query}`,
      );
      return text({
        ...page,
        outputs: await Promise.all(
          page.outputs.map((output) => forge.absolutize(output)),
        ),
      });
    } catch (cause) {
      return failure(cause);
    }
  });

  server.registerTool("get_output", {
    description:
      "What one output is and what made it: the params it was generated " +
      "with (seed resolved, LoRAs with their strengths), its job — " +
      "workflow, when, how long, and the origin saying who asked for it " +
      "and why — the file (an absolute path on the machine running " +
      "ForgeUI), and `notes`: what a person said about it " +
      "afterwards. Read the notes on what you made last time before " +
      "deciding what to make next. `inputs` names the params that hold " +
      "stored media — the picture, a mask someone painted — and for a mask " +
      "the param holding its picture: see one with get_input_preview, or " +
      "pass its value back as it is to use it again. Metadata only: to see " +
      "the output use get_output_preview, and for the file itself " +
      "get_output_file.",
    inputSchema: z.strictObject({ output_id: z.string() }),
  }, async ({ output_id }) => {
    try {
      const detail = await forge.get<OutputDetail>(
        `/api/outputs/${encodeURIComponent(output_id)}`,
      );
      const summary = outputSummary(detail);
      return text({
        ...summary,
        file: await forge.absolutePath(summary.file),
        inputs: await storedInputs(
          forge,
          summary.job.workflow_id,
          summary.params,
        ),
      });
    } catch (cause) {
      return failure(cause);
    }
  });

  server.registerTool("get_output_details", {
    description:
      "For debugging a result, not for choosing what to make next: " +
      "everything ForgeUI recorded about one output, including the " +
      "rewritten ComfyUI graph that was queued, every model with its hash, " +
      "and per-node timings. Hundreds of lines for a run with a few LoRAs. " +
      "get_output has what a round needs.",
    inputSchema: z.strictObject({ output_id: z.string() }),
  }, async ({ output_id }) => {
    try {
      return text(
        await forge.absolutize(
          await forge.get<object>(
            `/api/outputs/${encodeURIComponent(output_id)}`,
          ),
        ),
      );
    } catch (cause) {
      return failure(cause);
    }
  });

  server.registerTool("get_output_preview", {
    description:
      "Look at an output — the convenient way, and the one to reach for " +
      "first. Returns a small copy sized for judging and sharing: a picture " +
      "as a JPEG whose longest edge is `max_edge` (768 unless you say), a " +
      "video as a small, low-bitrate MP4 of the whole clip at that size. " +
      "Enough to critique composition, anatomy, motion and whether it " +
      "matches what was asked, at a fraction of the tokens. Never for " +
      "chaining or keeping: attach_input and get_output_file work from the " +
      "full-quality original. Audio has no smaller copy; use get_output_file.",
    inputSchema: z.strictObject({
      output_id: z.string(),
      max_edge: z.number().int().min(128).max(2048).optional().describe(
        "longest edge in pixels, default 768; smaller is cheaper and enough " +
          "to critique",
      ),
    }),
  }, async ({ output_id, max_edge }) => {
    const edge = max_edge ?? DEFAULT_PREVIEW_EDGE;
    try {
      const media = await forge.media(output_id, { maxEdge: edge });
      const { mimeType, output } = media;
      if (mimeType.startsWith("audio/")) {
        return failure(
          `output ${output_id} is audio, which has no preview; ` +
            `get_output_file returns the take itself`,
        );
      }
      if (!mimeType.startsWith("image/") && !mimeType.startsWith("video/")) {
        return failure(
          `output ${output_id} is ${mimeType}, which cannot be previewed; ` +
            `use get_output for its metadata`,
        );
      }
      if (
        !media.resized && media.bytes.length > INLINE_LIMIT_MB * 1024 * 1024
      ) {
        return failure(
          `ForgeUI has no ffmpeg, so there is no smaller copy of ${output_id}, ` +
            `and the file itself is ${sizeOf(media.bytes)}; ` +
            `get_output_file with save_to writes it to disk`,
        );
      }
      const note = media.resized
        ? `preview, longest edge at most ${edge}px, ${sizeOf(media.bytes)} — ` +
          `the original is ${describeOutput(output)}`
        : `full size (${describeOutput(output)}, ${sizeOf(media.bytes)}): ` +
          `ForgeUI has no ffmpeg, so max_edge=${edge} was not applied`;
      return {
        content: [
          { type: "text" as const, text: note },
          mediaBlock(media, forge.url),
        ],
      };
    } catch (cause) {
      return failure(cause);
    }
  });

  server.registerTool("get_input_preview", {
    description:
      "See a stored input: a picture you attached, or one a past output was " +
      "made from — the `image` or `mask` in get_output's params. Pass that " +
      "value as it is. For a mask, also pass `on`, the picture it was " +
      "painted on, and the mask comes back tinted red over it: the way to " +
      "see what a person painted, or what make_mask drew, before a round.",
    inputSchema: z.strictObject({
      value: z.string().describe(
        "a stored input's value, <sha256>.<ext>, from attach_input, " +
          "make_mask or get_output's params",
      ),
      on: z.string().optional().describe(
        "for a mask: the value of the picture it is for (get_output's " +
          "`inputs` says which param that is)",
      ),
      max_edge: z.number().int().min(128).max(2048).optional().describe(
        "longest edge in pixels, default 768",
      ),
    }),
  }, async ({ value, on, max_edge }) => {
    const edge = max_edge ?? DEFAULT_PREVIEW_EDGE;
    try {
      const sha = storedSha(value);
      if (sha === null) return failure(notAValue("value", value));
      if (on !== undefined) {
        if (storedSha(on) === null) return failure(notAValue("on", on));
        const png = await forge.overlay(sha, on, edge);
        return {
          content: [
            textBlock(`mask ${value} tinted red over ${on}`),
            {
              type: "image" as const,
              data: encodeBase64(png),
              mimeType: "image/png",
            },
          ],
        };
      }
      const input = await forge.get<StoredInputView>(`/api/inputs/${sha}`);
      if (input.kind !== "image") {
        return failure(
          `${value} is ${input.kind}, which has no preview; it is the clip ` +
            `you attached`,
        );
      }
      const media = await forge.mediaAt(input.url, { maxEdge: edge });
      const size = `${input.width}×${input.height}`;
      return {
        content: [
          textBlock(
            media.resized
              ? `${value}: ${size}, shown at most ${edge}px`
              : `${value}: ${size}, full size (ForgeUI has no ffmpeg)`,
          ),
          mediaBlock({ ...media, output: { media_url: input.url } }, forge.url),
        ],
      };
    } catch (cause) {
      return failure(cause);
    }
  });

  server.registerTool("make_mask", {
    description:
      "Draw a mask for an inpaint workflow from shapes: white where the " +
      "picture is repainted, black where it is kept, at the picture's own " +
      "size. Shapes are in fractions of the picture (0–1, from the top-left " +
      "corner), so the numbers you read off a preview are the numbers to " +
      "pass. rect and ellipse take their box {x, y, w, h}; polygon takes " +
      "points. `erase: true` cuts a shape out. `start_from` paints over a " +
      "mask that exists — one a person painted (from get_output's params) " +
      "or one you made — and `invert` repaints everything but the shapes. " +
      "Comes back with the mask's value, `coverage` (the share repainted) " +
      "and the mask tinted red over the picture: look at it before the " +
      "round. Edges are hard; the workflow's grow and feather soften them.",
    inputSchema: z.strictObject({
      image: z.string().optional().describe(
        "the picture's value: attach_input's, or `image` from get_output's " +
          "params",
      ),
      output_id: z.string().optional().describe(
        "instead of image: an output to inpaint, attached for you",
      ),
      shapes: z.array(z.discriminatedUnion("shape", [
        z.strictObject({
          shape: z.enum(["rect", "ellipse"]),
          x: z.number().min(0).max(1),
          y: z.number().min(0).max(1),
          w: z.number().gt(0).max(1),
          h: z.number().gt(0).max(1),
          erase: z.boolean().optional(),
        }),
        z.strictObject({
          shape: z.literal("polygon"),
          // [x, y] as a two-number array, not z.tuple: zod writes a tuple
          // as `items: false`, a boolean schema llama.cpp's grammar builder
          // refuses, failing every chat request that lists the tools.
          points: z.array(z.array(z.number().min(0).max(1)).length(2))
            .min(3).describe("[x, y] pairs, at least three"),
          erase: z.boolean().optional(),
        }),
      ])).describe("drawn in order, each over what is there"),
      start_from: z.string().optional().describe(
        "an existing mask's value to paint over",
      ),
      invert: z.boolean().optional(),
      max_edge: z.number().int().min(128).max(2048).optional().describe(
        "longest edge of the tinted preview, default 768",
      ),
    }),
  }, async ({ image, output_id, max_edge, ...mask }) => {
    if ((image === undefined) === (output_id === undefined)) {
      return failure("pass exactly one of `image` or `output_id`");
    }
    try {
      const picture = image ?? (await forge.attachOutput(output_id!)).filename;
      const made = await forge.post("/api/inputs/mask", {
        image: picture,
        ...mask,
      }) as StoredInputView & { coverage: number };
      const png = await forge.overlay(
        made.sha256,
        picture,
        max_edge ?? DEFAULT_PREVIEW_EDGE,
      );
      return {
        content: [
          textBlock(JSON.stringify(
            {
              mask: made.filename,
              image: picture,
              width: made.width,
              height: made.height,
              coverage: made.coverage,
              use: "pass `mask` as the workflow's mask param and `image` " +
                "as the picture it is for",
            },
            null,
            2,
          )),
          {
            type: "image" as const,
            data: encodeBase64(png),
            mimeType: "image/png",
          },
        ],
      };
    } catch (cause) {
      return failure(cause);
    }
  });

  server.registerTool("get_output_file", {
    description:
      "The output itself, byte for byte — the full-resolution picture, the " +
      "whole video, the audio take — exactly as ComfyUI wrote it. Large: a " +
      "video can be hundreds of megabytes, so to only look at something use " +
      "get_output_preview. Returned inline as an image, audio or video " +
      "block, or with `save_to` written to a path on the machine running " +
      "this bridge and the path handed back instead of the bytes — the way " +
      "to pass a result to another program. Inline stops at " +
      `${INLINE_LIMIT_MB} MB; past that, save_to is the way.`,
    inputSchema: z.strictObject({
      output_id: z.string(),
      save_to: z.string().optional().describe(
        "absolute path of a file to write, or of an existing directory to " +
          "write it into under its own name",
      ),
    }),
  }, async ({ output_id, save_to }) => {
    try {
      const media = await forge.media(output_id);
      if (save_to !== undefined) {
        // Resolved, so `saved` is absolute even when save_to was not.
        const path = resolve(
          await saveTarget(save_to, media.output.path, output_id),
        );
        await Deno.writeFile(path, media.bytes);
        return text({
          saved: path,
          kind: media.output.kind,
          mime_type: media.mimeType,
          bytes: media.bytes.length,
          width: media.output.width ?? undefined,
          height: media.output.height ?? undefined,
          duration_s: seconds(media.output.duration_ms),
        });
      }
      if (media.bytes.length > INLINE_LIMIT_MB * 1024 * 1024) {
        return failure(
          `output ${output_id} is ${sizeOf(media.bytes)}, too big to return ` +
            `inline; pass save_to to write it to disk, or look at it with ` +
            `get_output_preview`,
        );
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `${describeOutput(media.output)}, ${sizeOf(media.bytes)}`,
          },
          mediaBlock(media, forge.url),
        ],
      };
    } catch (cause) {
      return failure(cause);
    }
  });

  server.registerTool("list_templates", {
    description:
      "Templates: saved ways to fill a workflow's params — a combination " +
      "of LoRAs that works, the settings that turn an img2img workflow " +
      "into an upscale. Each names one workflow, the `values` it sets and " +
      "the params it `ask`s whoever uses it to fill in. Pass its id as a " +
      "job's `template` in generate. `problems` says what no longer fits " +
      "its workflow.",
    inputSchema: z.strictObject({
      workflow_id: z.string().optional().describe(
        "only the templates for this workflow",
      ),
    }),
  }, async ({ workflow_id }) => {
    try {
      const { templates } = await forge.get<{ templates: TemplateView[] }>(
        "/api/templates",
      );
      return text({
        templates: templates
          .filter((template) =>
            workflow_id === undefined || template.workflow === workflow_id
          )
          .map(templateEntry),
      });
    } catch (cause) {
      return failure(cause);
    }
  });

  server.registerTool("save_template", {
    description:
      "Save a template: a workflow, the param `values` it sets and the " +
      "params it `ask`s for (a prompt, an image) — what worked, kept so it " +
      "can be run again by you or the owner, who sees it in ForgeUI. " +
      "Without `template_id` it is a new template, its id made from the " +
      "name. With one it updates that template, replacing only the fields " +
      "you pass: `values` and `ask` replace the whole of what was there, " +
      "so read it first (list_templates) and pass back what should stay. " +
      "Updating a bundled template saves a copy that takes its place. " +
      "Values are checked against the workflow as a job's are.",
    inputSchema: z.strictObject({
      template_id: z.string().optional().describe(
        "the template to update; leave out to make a new one",
      ),
      workflow_id: z.string().optional().describe(
        "the workflow it fills; required for a new template, fixed after",
      ),
      name: z.string().optional().describe("required for a new template"),
      description: z.string().optional(),
      values: z.record(z.string(), z.unknown()).optional().describe(
        "param key → value, as generate takes them; seed -1 stays random",
      ),
      ask: z.array(z.string()).optional().describe(
        'param keys whoever uses it must give, e.g. ["prompt"]',
      ),
    }),
  }, async ({ template_id, workflow_id, name, ...fields }) => {
    try {
      let saved: TemplateView;
      if (template_id === undefined) {
        if (name === undefined || workflow_id === undefined) {
          return failure(
            "a new template needs `name` and `workflow_id`; pass " +
              "`template_id` to update one instead",
          );
        }
        saved = await forge.post("/api/templates", {
          name,
          workflow: workflow_id,
          values: fields.values ?? {},
          ask: fields.ask ?? [],
          description: fields.description,
        }) as TemplateView;
      } else {
        saved = await forge.put(
          `/api/templates/${encodeURIComponent(template_id)}`,
          { name, workflow: workflow_id, ...fields },
        ) as TemplateView;
      }
      return text(templateEntry(saved));
    } catch (cause) {
      return failure(cause);
    }
  });

  registerWorkflowTools(server, { forge, llm });

  server.registerTool("gpu_status", {
    description:
      "What is on the GPU right now and how much VRAM is free. Ask before a " +
      "big job: a video workflow needs far more room than an SDXL one.",
    inputSchema: z.strictObject({}),
  }, async () => {
    try {
      const status = await forge.get("/api/system/status").catch(() => null);
      const running = llm === null ? [] : await llm.resident().catch(() => []);
      return text({
        llm_backend: llm === null ? null : llm.backend,
        llm_resident: running,
        llm_model: llm === null ? null : await llm.currentModel(),
        comfyui: status,
      });
    } catch (cause) {
      return failure(cause);
    }
  });

  server.registerTool("generate", {
    description:
      "Make media. Takes a batch — ask for several variants in one call " +
      "rather than one at a time, because the GPU changes hands twice per " +
      "call whether it carries one job or six. Blocks until every job " +
      "finishes; you are unloaded while it runs and will see the results " +
      "when it returns. Name the project and say what you are testing: that " +
      "note is what search_gallery finds later. A param that takes media — " +
      "an image, a clip — wants a value from attach_input, not a filename " +
      "or an id. A job can start from a template (list_templates): name it " +
      "and its values fill the params, yours on top, and the params it " +
      "asks for are yours to give. Every finished job comes back with its " +
      "outputs named — an id to attach, and the file's absolute path on the " +
      "machine running ForgeUI. `params` are checked against the " +
      "workflow as describe_workflow gives it: a key it does not list, or " +
      "a number outside its min/max, refuses the round with what it takes " +
      "— nothing is renamed, dropped or clamped for you. e.g. params " +
      '{"prompt": "…", "steps": 24, "loras": [{"name": ' +
      '"film-grain.safetensors", "strength": 0.7}]}: `strength` is the ' +
      "LoRA's one weight, and what to pass unless you mean to set its model " +
      "and clip halves apart.",
    inputSchema: z.strictObject({
      jobs: z.array(z.strictObject({
        workflow_id: z.string().optional().describe(
          "the workflow to run; may be left out when `template` names one",
        ),
        template: z.string().optional().describe(
          "a template id from list_templates: its values fill the params " +
            "first, and the output records it",
        ),
        params: z.record(z.string(), z.unknown()).optional().describe(
          "keyed by the param keys describe_workflow lists; leave one out " +
            "for its default (or the template's value)",
        ),
        note: z.string().optional().describe(
          "what is different about this one",
        ),
      })).min(1).max(24),
      project: z.string().optional().describe(
        "groups the round with its siblings, e.g. kitchen-lighting",
      ),
      note: z.string().optional().describe(
        "what this round is testing, e.g. pushing the LoRA past 0.9",
      ),
      timeout_s: z.number().int().min(30).max(7200).optional().describe(
        "how long this round should take at most. Past it the round is " +
          "answered as an error with how long each job queued and ran; " +
          "whether the jobs were left to finish depends on how the bridge " +
          "was started",
      ),
    }),
  }, async ({ jobs: requested, project, note, timeout_s }, ctx) => {
    // Templates are applied here, as the panel applies them (§4.8): their
    // values are ordinary job values once filled in. Before the round, so a
    // job that names a missing template or skips what it asks for costs no
    // GPU handover.
    let jobs: SubmitJob[];
    try {
      jobs = await applyTemplates(forge, requested);
    } catch (cause) {
      return failure(cause);
    }
    // Only against a token the client issued: a notification against one it
    // never issued is one the spec says not to send. The model cannot see
    // these — it is unloaded for the whole call (§5.3) — but the client can:
    // per-job lines for a human when `--progress` asks for them, and a
    // heartbeat always, which keeps pi's request timeout from firing while
    // the round is still working.
    const token = ctx.mcpReq._meta?.progressToken;
    const started = Date.now();
    let done = 0;
    let total = jobs.length;
    // The spec wants `progress` to rise with every notification, heartbeats
    // included, so a beat adds a sliver that the next finished job outgrows.
    let beats = 0;
    const notify = (message: string) => {
      if (token === undefined) return;
      const progress = done + Math.min(0.999, beats / 1000);
      void ctx.mcpReq.notify({
        method: "notifications/progress",
        params: { progressToken: token, progress, total, message },
      }).catch(() => {});
    };
    const onProgress = (finished: number, of: number, message: string) => {
      done = finished;
      total = of;
      beats = 0;
      if (options.progress) notify(message);
    };
    const heartbeat = setInterval(() => {
      beats++;
      notify(
        `${done}/${total} done, ${Math.round((Date.now() - started) / 1000)}s`,
      );
    }, options.heartbeatMs ?? HEARTBEAT_MS);
    Deno.unrefTimer(heartbeat);
    try {
      const result = await runRound({
        jobs,
        project,
        note,
        timeoutMs: (timeout_s ?? options.defaultTimeoutMs / 1000) * 1000,
        onTimeout: options.onTimeout ?? "finish",
      }, {
        forge,
        llm,
        freeVram: options.freeVram,
        onProgress,
        // A closed stream or a `notifications/cancelled`: the model's next
        // turn is coming, so the round stops its jobs rather than racing the
        // reload — whatever `--on-timeout` says (§5.3).
        signal: ctx.mcpReq.signal,
      });
      // Past its timeout, the round is an error to the harness — something to
      // look into — even though its work is all there.
      if (result.timed_out) return { ...text(result), isError: true };
      return text(result);
    } catch (cause) {
      return failure(cause);
    } finally {
      clearInterval(heartbeat);
    }
  });

  return server;
}

interface LibraryTool {
  name: string;
  modelClass: "diffusion" | "lora";
  /** What one of these is called, in a message about there being none. */
  noun: string;
  description: string;
  /** LoRAs carry the strength range their owner set; checkpoints do not. */
  strengths?: boolean;
}

/**
 * One of the two library listings.
 *
 * What comes back is a projection, not the API's rows: the Models screen
 * needs two dozen fields per model and this needs five, and the difference is
 * the whole context window when a library holds three hundred LoRAs. `name`
 * is first among them because `name` is what a workflow param binds to — a
 * display name passed to `generate` reaches ComfyUI and fails there.
 */
function registerLibraryTool(
  server: McpServer,
  forge: ForgeUi,
  tool: LibraryTool,
): void {
  server.registerTool(tool.name, {
    description: tool.description,
    inputSchema: z.strictObject({
      family: z.string().optional().describe(
        "exact family, e.g. krea2 or sdxl; list_workflows names the " +
          "family each workflow wants",
      ),
      workflow_id: z.string().optional().describe(
        "instead of family: the workflow you are filling in, whose family " +
          "is used",
      ),
      q: z.string().optional().describe("substring of the name or a tag"),
      tags: z.string().optional().describe("comma-separated; all must match"),
      descriptions: z.boolean().optional().describe(
        "include each model's full Markdown `description` (its version's " +
          "notes) and `overview` (the model's page) as its author wrote " +
          "them — how to prompt it, what strength, what it is for. Long: " +
          "narrow with q or family first",
      ),
    }),
  }, async ({ family: named, workflow_id, q, tags, descriptions }) => {
    try {
      let family = named;
      if (workflow_id !== undefined) {
        const wanted = await familyFor(forge, workflow_id, tool.modelClass);
        if (wanted === null) {
          return failure(
            `${workflow_id} names no family, so nothing narrows by it; ` +
              `leave workflow_id out to list them all`,
          );
        }
        if (named !== undefined && named !== wanted) {
          return failure(
            `${workflow_id} wants family "${wanted}", not "${named}"; ` +
              `pass one or the other`,
          );
        }
        family = wanted;
      }
      // The family is filtered here rather than by the server, so that an
      // answer of "none" can carry the families this class *does* have. A
      // filter that matched nothing and says nothing is what sends a model
      // off to poke ForgeUI's REST API on its own.
      const query = new URLSearchParams({ class: tool.modelClass });
      if (q) query.set("q", q);
      if (tags) query.set("tags", tags);
      const listing = await forge.get<ModelListing>(`/api/models?${query}`);
      // A row whose file has gone keeps its page so its outputs stay linked
      // (§8.1), but it cannot be generated with, so it is not offered here.
      const all = listing.models.filter((model) => model.present !== false);
      const counts = new Map<string, number>();
      for (const model of all) {
        counts.set(model.family, (counts.get(model.family) ?? 0) + 1);
      }
      const matched = family === undefined
        ? all
        : all.filter((model) => model.family === family);
      return text({
        family: family ?? null,
        total: matched.length,
        families: [...counts]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([name, count]) => ({ family: name, count })),
        note: emptyNote(
          tool,
          listing,
          all.length,
          matched.length,
          family,
          // Only when the class is empty: the one case a stray folder explains.
          all.length === 0 ? await strayFolders(forge) : [],
        ),
        // Every one of them. A library is a closed set the owner curated, and
        // a page of it is worse than useless here: the model cannot tell a
        // truncated list from the whole shelf, so it picks from the first
        // sixty and never learns the rest exist.
        models: matched.map((model) =>
          entry(model, tool.strengths ?? false, descriptions ?? false)
        ),
      });
    } catch (cause) {
      return failure(cause);
    }
  });
}

interface ModelTextTool {
  name: string;
  field: "summary" | "notes";
  description: string;
  text: z.ZodString;
}

/**
 * One of the two per-model text fields (DESIGN.md §8.1), written through
 * `PATCH /api/models/:hash` exactly as the model page writes it. The answer
 * is the field as stored next to the other one, so a model that has just
 * written its summary sees the notes it should not have put there.
 */
function registerModelTextTool(
  server: McpServer,
  forge: ForgeUi,
  tool: ModelTextTool,
): void {
  server.registerTool(tool.name, {
    description: tool.description,
    inputSchema: z.strictObject({
      model: z.string().describe(
        "the `name` from list_checkpoints or list_loras, or the model's hash",
      ),
      text: tool.text,
    }),
  }, async ({ model, text: value }) => {
    try {
      const row = await findModel(forge, model);
      if (!row) {
        return failure(
          `no model is named "${model}"; list_checkpoints and list_loras ` +
            `give the names to use`,
        );
      }
      if (row.hash === null) {
        return failure(
          `"${row.name}" is still being hashed, and a model is edited by its ` +
            `hash; try again in a moment`,
        );
      }
      const updated = await forge.patch(
        `/api/models/${encodeURIComponent(row.hash)}`,
        { [tool.field]: value.trim() === "" ? null : value },
      ) as ModelRow;
      return text({
        model: updated.name,
        display_name: updated.display_name,
        summary: updated.summary ?? null,
        notes: updated.notes ?? null,
      });
    } catch (cause) {
      return failure(cause);
    }
  });
}

/** `GET /api/workflows/:id`, narrowed to the half a model can act on. */
interface WorkflowDetail {
  id: string;
  name: string;
  family: string | null;
  kind: string;
  category: string | null;
  description: string | null;
  runnable: boolean;
  error?: string | null;
  /** Set when an agent made it (DESIGN.md §4.9). */
  agent?: { source: string; created_at: number } | null;
  manifest: { params?: ManifestParam[] } | null;
}

interface ManifestParam {
  key: string;
  type: string;
  bind?: unknown;
  step?: number;
  /** An `audio` param whose length this one takes (\u00a711.3). */
  follows?: string;
  [field: string]: unknown;
}

/**
 * How to fill a param the schema alone cannot explain.
 *
 * A media param's value is a store filename, which nothing about `type:
 * "image"` says; and a length that `follows` a clip is the one number the
 * panel fills in for a human, so over the API it is the one number a model
 * silently gets wrong — the default trims the take instead.
 */
function supplyHint(param: ManifestParam): string | undefined {
  const filter = (param.filter ?? {}) as { class?: string; family?: string };
  const narrowed = filter.family ? ` with family "${filter.family}"` : "";
  if (param.type === "lora_list") {
    return `a list of rows, {name, strength}: \`name\` from list_loras` +
      `${narrowed}, \`strength\` for the LoRA as a whole (default 1). Only ` +
      `to split it, strength_model and strength_clip override either half. ` +
      `Nothing else goes in a row; [] for none.`;
  }
  if (param.type === "boxes") {
    return `a list of boxes, background first: {type: "obj" | "text", ` +
      `bbox: [top, left, bottom, right] on a 0-1000 grid over the picture, ` +
      `desc: the caption, text: the words to render (text boxes), ` +
      `character: true to label an object box a character, color_palette: ` +
      `up to five "#rrggbb" (optional)}. [] for a plain prompt.`;
  }
  if (param.type === "seed") {
    return `-1 rolls a new seed each run (get_output shows the one used); ` +
      `a number repeats a result exactly, all else equal`;
  }
  if (param.type === "model" && filter.class === "diffusion") {
    return `a \`name\` from list_checkpoints${narrowed}; leave it out for ` +
      `the default`;
  }
  if (param.type === "model" && filter.class === "lora") {
    return `a \`name\` from list_loras; leave it out for the default`;
  }
  if (param.type === "mask") {
    const of = typeof param.of === "string" ? param.of : "image";
    return `make_mask draws one over the picture in \`${of}\` (white ` +
      `repaints, black keeps); or pass a mask's value from an earlier ` +
      `output's params as it is`;
  }
  if (["image", "video", "audio"].includes(param.type)) {
    return `attach_input first (by output_id, or by file), then pass the ` +
      `\`value\` it returns; or a value from an earlier output's params, ` +
      `as it is`;
  }
  if (typeof param.follows === "string") {
    const step = typeof param.step === "number" && param.step > 0
      ? param.step
      : 1;
    return `the length of the \`${param.follows}\` clip: take duration_s ` +
      `from attach_input and round it UP to the next ${step}. Short cuts ` +
      `the take off mid-word; long leaves padding the model fills.`;
  }
  return undefined;
}

/** A template as `GET /api/templates` serves it, narrowed (§4.8). */
interface TemplateView {
  id: string;
  name: string;
  description: string | null;
  workflow: string;
  values: Record<string, unknown>;
  ask: string[];
  source: "bundled" | "user";
  problems: string[];
}

/** What choosing and using a template takes; not its thumbnail or flags. */
function templateEntry(template: TemplateView) {
  return {
    id: template.id,
    name: template.name,
    description: template.description ?? undefined,
    workflow_id: template.workflow,
    values: template.values,
    ask: template.ask,
    source: template.source,
    problems: template.problems.length > 0 ? template.problems : undefined,
  };
}

interface RequestedJob {
  workflow_id?: string;
  template?: string;
  params?: Record<string, unknown>;
  note?: string;
}

/**
 * A round's jobs with their templates applied: the template's values, then
 * the job's own params over them (§4.8). What it asks for must be among
 * them — the panel holds the Generate button until it is, and this is that
 * button.
 */
async function applyTemplates(
  forge: ForgeUi,
  jobs: RequestedJob[],
): Promise<SubmitJob[]> {
  const cache = new Map<string, Promise<TemplateView>>();
  const fetchTemplate = (id: string) => {
    if (!cache.has(id)) {
      cache.set(
        id,
        forge.get<TemplateView>(`/api/templates/${encodeURIComponent(id)}`)
          .catch(() => {
            throw new Error(
              `no template "${id}"; list_templates gives the ids to use`,
            );
          }),
      );
    }
    return cache.get(id)!;
  };
  return await Promise.all(jobs.map(async (job, index) => {
    const at = `job ${index + 1} of ${jobs.length}`;
    const params = job.params ?? {};
    if (job.template === undefined) {
      if (job.workflow_id === undefined) {
        throw new Error(`${at}: name a workflow_id, or a template`);
      }
      return { workflow_id: job.workflow_id, params, note: job.note };
    }
    const template = await fetchTemplate(job.template);
    if (
      job.workflow_id !== undefined && job.workflow_id !== template.workflow
    ) {
      throw new Error(
        `${at}: template "${template.id}" fills ${template.workflow}, ` +
          `not ${job.workflow_id}`,
      );
    }
    const missing = template.ask.filter((key) =>
      params[key] === undefined || params[key] === null || params[key] === ""
    );
    if (missing.length > 0) {
      throw new Error(
        `${at}: template "${template.id}" asks for ${missing.join(", ")}`,
      );
    }
    return {
      workflow_id: template.workflow,
      params: { ...template.values, ...params },
      note: job.note,
      template: template.id,
    };
  }));
}

/** A stored input's value (§9): `<sha256>.<ext>`, the name ComfyUI knows. */
const STORED_VALUE =
  /^([0-9a-f]{64})\.(png|jpe?g|webp|wav|flac|mp3|opus|ogg|m4a)$/;

function storedSha(value: string): string | null {
  return STORED_VALUE.exec(value)?.[1] ?? null;
}

function notAValue(what: string, value: string): string {
  return `${what}: "${value}" is not a stored input's value — that is ` +
    `<sha256>.<ext>, as attach_input, make_mask and get_output's params ` +
    `give it`;
}

/**
 * Which params of a past output hold stored media, and what each is: the
 * one thing the param value alone does not say. A mask names the param
 * holding its picture (the manifest's `of`), which is what get_input_preview
 * needs to draw it — and the workflow may be gone, so that part is a bonus.
 */
async function storedInputs(
  forge: ForgeUi,
  workflowId: string | null,
  params: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  const stored = Object.entries(params).filter(([, value]) =>
    typeof value === "string" && storedSha(value) !== null
  ) as [string, string][];
  if (stored.length === 0) return undefined;
  const manifest = workflowId === null ? null : await forge.get<WorkflowDetail>(
    `/api/workflows/${encodeURIComponent(workflowId)}`,
  ).then((detail) => detail.manifest).catch(() => null);
  const byKey = new Map((manifest?.params ?? []).map((p) => [p.key, p]));
  const entries = await Promise.all(stored.map(async ([key, value]) => {
    const input = await forge.get<StoredInputView>(
      `/api/inputs/${storedSha(value)}`,
    ).catch(() => null);
    const param = byKey.get(key);
    return [
      key,
      input === null ? { missing: true } : {
        kind: param?.type === "mask" ? "mask" : input.kind,
        width: input.width ?? undefined,
        height: input.height ?? undefined,
        duration_s: seconds(input.duration_ms),
        of: param?.type === "mask" && typeof param.of === "string"
          ? param.of
          : undefined,
      },
    ] as const;
  }));
  return Object.fromEntries(entries);
}

/** `GET /api/outputs/:id`, narrowed to what {@link outputSummary} reads. */
interface OutputDetail {
  id: string;
  job_id: string | null;
  path: string;
  kind: string;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  workflow_id: string | null;
  notes: string | null;
  params: Record<string, unknown>;
  origin: unknown;
  source: unknown;
  generation_ms: number | null;
  /** The models it used that were hashed (§7's `output_models`). */
  models?: { model_hash: string; role: string }[];
  sidecar: {
    /** Every model it used; a hash is null when it was not known yet. */
    models?: { role: string; name: string; hash: string | null }[];
    created_at?: string;
    workflow?: { id?: string; name?: string } | null;
    params?: Record<string, unknown>;
    template?: { name?: string } | null;
  } | null;
}

/**
 * One output as a round needs it: the params, the job, the file. Not the
 * route body, which carries the sidecar whole — the queued graph repeats
 * every model and LoRA the params already name, and with five LoRAs that
 * is six hundred lines of which the model can act on twenty. That is what
 * get_output_details is for.
 */
function outputSummary(detail: OutputDetail) {
  const sidecar = detail.sidecar;
  const params = { ...(sidecar?.params ?? detail.params) };
  // A LoRA's hash is the library's business; name and strength are the
  // round's, in the shape generate is told to send. A model copies what it
  // is shown, so linked halves come back as the one `strength`.
  for (const [key, value] of Object.entries(params)) {
    if (!Array.isArray(value)) continue;
    params[key] = value.map((row) => {
      if (typeof row !== "object" || row === null) return row;
      const { hash: _hash, ...rest } = row as Record<string, unknown>;
      if (
        "strength_model" in rest && rest.strength_model === rest.strength_clip
      ) {
        const { strength_model, strength_clip: _clip, ...named } = rest;
        return { ...named, strength: strength_model };
      }
      return rest;
    });
  }
  return {
    id: detail.id,
    kind: detail.kind,
    file: detail.path,
    width: detail.width ?? undefined,
    height: detail.height ?? undefined,
    duration_s: seconds(detail.duration_ms),
    notes: detail.notes ?? undefined,
    job: {
      id: detail.job_id,
      workflow_id: sidecar?.workflow?.id ?? detail.workflow_id,
      workflow_name: sidecar?.workflow?.name,
      created_at: sidecar?.created_at,
      took_s: seconds(detail.generation_ms),
      origin: detail.origin ?? undefined,
      template: sidecar?.template?.name,
    },
    source: detail.source ?? undefined,
    params,
  };
}

/** What a picker shows: enough to choose with, and nothing the screen needs. */
function entry(model: ModelRow, strengths: boolean, descriptions: boolean) {
  const source = model.source ?? null;
  const description = source?.version?.description_text?.trim() || undefined;
  const overview = source?.model?.description_text?.trim() || undefined;
  return {
    name: model.name,
    display_name: model.display_name,
    family: model.family,
    kind: model.kind,
    tags: model.tags.length > 0 ? model.tags : undefined,
    // What it is (one or two sentences), then what was learned using it.
    summary: model.summary ?? undefined,
    notes: model.notes ?? undefined,
    strength_min: strengths ? model.strength_min : undefined,
    strength_max: strengths ? model.strength_max : undefined,
    // Both, because they answer different questions: samples are what the
    // model's author (or the owner) says it does, outputs are what it has
    // actually made here. get_model_samples shows the first; search_gallery
    // with its name finds the second.
    sample_count: model.sample_count ?? 0,
    output_count: model.output_count,
    // Short, and what decides whether a LoRA does anything at all.
    trigger_words: model.trigger_words?.length
      ? model.trigger_words
      : undefined,
    base_model: source?.version?.base_model ?? undefined,
    source_url: source?.source?.url ?? undefined,
    // The Markdown the model page shows under Description and Overview —
    // the same two names. Each is kilobytes, so only when asked; without
    // asking, `has_description` says whether asking would get anything.
    ...(descriptions
      ? {
        description,
        // Authors often paste the same text in both; once is enough.
        overview: overview !== description ? overview : undefined,
      }
      : { has_description: description || overview ? true : undefined }),
  };
}

/**
 * Why the list is empty, when it is.
 *
 * Two different nothings, and an empty array tells them apart from neither.
 * Either the family excluded everything — in which case the counts beside
 * this say what to ask for instead — or the class itself is empty, which,
 * with folders configured, usually means a folder is filed under the wrong
 * one: these tools ask by class, and a folder name the default table does
 * not know lands in `other`. Both cases end with a model that concludes the
 * bridge is broken and goes looking for ForgeUI's REST API.
 */
/**
 * The family a workflow wants for this class of model: the one its own
 * picker filters by (a `lora_list`'s or a diffusion model param's
 * `filter.family`), else the workflow's.
 */
async function familyFor(
  forge: ForgeUi,
  workflowId: string,
  modelClass: LibraryTool["modelClass"],
): Promise<string | null> {
  const detail = await forge.get<WorkflowDetail>(
    `/api/workflows/${encodeURIComponent(workflowId)}`,
  );
  const picker = (detail.manifest?.params ?? []).find((param) => {
    const filter = param.filter as { class?: string } | undefined;
    return modelClass === "lora"
      ? param.type === "lora_list"
      : param.type === "model" && filter?.class === "diffusion";
  });
  const filtered = (picker?.filter as { family?: string } | undefined)?.family;
  return filtered ?? detail.family ?? null;
}

/**
 * Folders filed as `other` that hold files: what a folder of LoRAs under a
 * name the default table does not know looks like from here.
 */
async function strayFolders(forge: ForgeUi): Promise<string[]> {
  const other = await forge.get<ModelListing>("/api/models?class=other")
    .catch(() => null);
  return [...new Set((other?.models ?? []).map((model) => model.kind))];
}

function emptyNote(
  tool: LibraryTool,
  listing: ModelListing,
  inClass: number,
  matched: number,
  family: string | undefined,
  strays: string[],
): string | undefined {
  if (matched > 0) return undefined;
  if (inClass > 0) {
    return `no ${tool.noun} has family "${family}" — \`families\` lists the ` +
      `ones that do, and leaving family out lists all ${inClass}.`;
  }
  const classes = Object.entries(listing.classes ?? {});
  const folders = classes
    .map(([kind, modelClass]) => `${kind} (${modelClass})`)
    .join(", ");
  if (!folders) return `no model folders are configured at all.`;
  // A folder of the right class that is simply empty is not a filing
  // problem, and saying it is sends someone off to edit config.yaml — unless
  // files are sitting in a folder nothing claims, which is the misfiling.
  const own = classes
    .filter(([, modelClass]) => modelClass === tool.modelClass)
    .map(([kind]) => kind);
  if (own.length > 0 && strays.length === 0) {
    return `the ${own.join(", ")} folder${
      own.length > 1 ? "s hold" : " holds"
    } ` +
      `no ${tool.noun}s yet. Nothing here can be generated with until one is ` +
      `added and the library rescanned.`;
  }
  const stray = strays.length > 0
    ? ` Files sit in ${strays.join(", ")}, which nothing claims (other).`
    : "";
  return `nothing in this library is classed \`${tool.modelClass}\`.${stray} The ` +
    `configured folders are: ${folders}. A folder that holds ${tool.noun}s ` +
    `but is filed under another class has to be named by \`model_classes\` ` +
    `in config.yaml before anything will list it.`;
}
