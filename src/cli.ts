/**
 * `forge` — the command line (§3.1, DESIGN-AGENT-LOOP §5).
 *
 * `serve` and `reindex` hand straight back to `src/main.ts`, which owns boot
 * order and its own flag parsing; this file adds the subcommand layer and
 * `forge mcp`, the bridge. Keeping the delegation dumb is deliberate — the
 * server's startup path is the one covered by the integration tests, and it
 * should not grow a second way in.
 */

import { Command } from "@cliffy/command";
import { main as runServer } from "./main.ts";
import { loadConfig, resolveDataDir } from "./config/config.ts";
import { ConfigError } from "./config/validate.ts";
import { CivitaiUrlError } from "./models/civitai.ts";
import {
  LookupError,
  type ModelsCommandOptions,
  parseImportSource,
  runModels,
  UsageError,
} from "./cli/models.ts";
import { DownloadError } from "./cli/download.ts";
import { HuggingFaceUrlError } from "./models/huggingface.ts";
import { TensorArtUrlError } from "./models/tensorart.ts";
import { OverwriteError, parseOverwrite } from "./cli/overwrite.ts";
import { parseQueueFilter, QueueUsageError, runQueue } from "./cli/queue.ts";
import { ForgeUi } from "./mcp/forgeui.ts";
import {
  createLlmHost,
  LLM_API_KEY_ENV,
  LlmFlagsError,
  resolveLlmOptions,
} from "./mcp/backends.ts";
import { serveHttp, serveStdio } from "./mcp/serve.ts";
import { createBridgeServer } from "./mcp/tools.ts";
import { ON_TIMEOUT, type OnTimeout } from "./mcp/round.ts";
import { APP_VERSION } from "./version.ts";
import type { Config } from "./config/types.ts";
import type { DataPaths } from "./config/paths.ts";

/** Flags `serve` and `reindex` pass through to `src/main.ts` untouched. */
const PASSTHROUGH = [
  "data-dir",
  "host",
  "port",
  "comfy-mode",
  "comfy-path",
  "comfy-url",
] as const;

function passthrough(
  options: Record<string, unknown>,
  extra: string[],
): string[] {
  const argv: string[] = [];
  for (const flag of PASSTHROUGH) {
    const key = flag.replace(/-(\w)/g, (_, c) => c.toUpperCase());
    const value = options[key];
    if (value !== undefined) argv.push(`--${flag}`, String(value));
  }
  for (const dir of (options.modelsDir as string[] | undefined) ?? []) {
    argv.push("--models-dir", dir);
  }
  return [...argv, ...extra];
}

const serve = new Command()
  .description("Serve the UI and manage ComfyUI.")
  .option(
    "--data-dir <path:string>",
    "Data directory. Default: $FORGEUI_DATA_DIR, else ~/.forgeui.",
  )
  .option("--host <host:string>", "Interface for the app's server.")
  .option("--port <port:number>", "Port for the app's server.")
  .option("--comfy-mode <mode:string>", "managed | local_url.")
  .option("--comfy-path <path:string>", "ComfyUI install directory.")
  .option("--comfy-url <url:string>", "Where ComfyUI listens.")
  .option("--models-dir <spec:string>", "kind=path; repeatable.", {
    collect: true,
  })
  .action(async (options) => {
    Deno.exit(await runServer(passthrough(options, [])));
  });

const reindex = new Command()
  .description("Rebuild app.db from the sidecars on disk.")
  .option(
    "--data-dir <path:string>",
    "Data directory. Default: $FORGEUI_DATA_DIR, else ~/.forgeui.",
  )
  .action(async (options) => {
    Deno.exit(await runServer(passthrough(options, ["reindex"])));
  });

/**
 * `forge models` (DESIGN-MODEL-IMPORT §3). Unlike `serve` and `reindex`, this
 * does not hand back to `src/main.ts`: it never opens `app.db`, and keeping
 * it out of the server's code path is what makes that a property of the
 * command rather than a promise about it.
 */
const models = new Command()
  .description(
    "Fetch model metadata, samples and weights into ForgeUI's import " +
      "folder, for the app to ingest on its next rescan.",
  )
  .option(
    "-d, --data-dir <path:string>",
    "Data directory. Default: $FORGEUI_DATA_DIR, else ~/.forgeui.",
  )
  .option(
    "--url <url:string>",
    "civitai.red, civitai.com or civitaiarchive.com link to a model, a " +
      "model version or an image. The site in the link is tried first.",
  )
  .option(
    "--filename <name:string>",
    "Look up a model by filename on civitai.red and civitaiarchive.com. A " +
      "remote lookup: nothing on this machine is read.",
  )
  .option(
    "--local-file <path:string>",
    "A model file on this machine: hash it and look that hash up. Takes a " +
      "path, or a filename in one of the configured model folders.",
  )
  .option(
    "--sha256checksum <hex:string>",
    "SHA256 of the model file — the identity ForgeUI uses.",
  )
  .option(
    "--search <text:string>",
    "List what Civitai has under this name and write nothing — or Hugging " +
      "Face, with --import-source huggingface. How you find the --url for a " +
      "model that is not on this machine yet.",
  )
  .option(
    "--import-source <name:string>",
    "Where to look. auto tries civitai.red, then civitaiarchive.com, then " +
      "the Tensor.Art and Hugging Face copies the archive knows of. " +
      "civitai.red | civitai.com | civitaiarchive | huggingface | tensor.art " +
      "asks that one only.",
    { default: "auto" },
  )
  .option(
    "--download-samples [n:number]",
    "Download up to <n> images as samples: the model page's own first, " +
      "then its gallery. Without a number, config.yaml's import.samples.",
  )
  .option(
    "--download-model",
    "Download the model weights into the batch. The app files them under " +
      "<appdata>/models/<kind>/ on ingest. Public models need no login; a " +
      "gated one needs CIVITAI_TOKEN.",
  )
  .option(
    "--overwrite [scope:string]",
    "Fetch again what is already here. Without it, a run fetches only the " +
      "parts the import folder lacks — metadata, samples (up to the count " +
      "asked for), weights — and asks nothing when it has them all; a " +
      "not-found or a refused batch is left alone, any other failure is " +
      "tried again. A comma-separated scope narrows it: fetched and " +
      "imported say where (default both), metadata, samples and models " +
      "(or model) say what (default all), so --overwrite=samples replaces " +
      "only the samples.",
  )
  .option(
    "--queue",
    "Work through the download queue the app's Downloads page keeps, top " +
      "first, running each link with the flags given here and recording " +
      "every run (status, time, logs) for the page to show.",
  )
  .option(
    "--watch",
    "With --queue: keep waiting for new links instead of exiting when none " +
      "are left.",
  )
  .option(
    "--queue-filter-status <status:string>",
    "With --queue: run only entries in these states — pending, " +
      "interrupted, failed, skipped, succeeded — or failed with these " +
      "kinds, e.g. rate-limited, needs-login. Comma-separated or repeated. " +
      "Default: pending,interrupted.",
    { collect: true },
  )
  .option(
    "--queue-filter-url <regex:string>",
    "With --queue: run only entries whose link matches this pattern.",
  )
  .option(
    "--queue-limit <n:number>",
    "With --queue: stop after this many runs.",
  )
  .option(
    "--dry-run",
    "Print what would be fetched and written; touch nothing.",
  )
  .option("--json", "Print the resulting model.json instead of a summary.")
  .option("--timeout <ms:number>", "Per-request timeout.", { default: 30_000 })
  .action(async (options) => {
    Deno.exit(await runModelsCommand(options));
  });

const mcp = new Command()
  .description(
    "Run the MCP bridge: the tools an LLM drives ForgeUI with, and the GPU " +
      "handoff between ForgeUI and the LLM server (llama-swap or Strata).",
  )
  .option("--forgeui <url:string>", "ForgeUI's base URL.", {
    default: "http://127.0.0.1:7860",
  })
  .option(
    "--llama-swap <url:string>",
    "Take turns with llama-swap at this URL. Shorthand for " +
      "--llm-backend llama-swap --llm-url <url>. Without an LLM server the " +
      "bridge never evicts anything, which is right when the LLM is not on " +
      "this GPU.",
  )
  .option(
    "--strata <url:string>",
    "Take turns with Strata at this URL. Shorthand for " +
      "--llm-backend strata --llm-url <url>.",
  )
  .option(
    "--llm-backend <backend:string>",
    "The LLM server to take turns with: llama-swap or strata.",
  )
  .option("--llm-url <url:string>", "That server's base URL.")
  .option(
    "--llm-model <id:string>",
    "The name recorded as the generation's source. For llama-swap it is " +
      "also the model id to unload; otherwise whatever is running is used.",
  )
  .option(
    "--llm-api-key <key:string>",
    `Strata's bearer token, if it has one. ${LLM_API_KEY_ENV} keeps it out ` +
      "of the process list.",
  )
  .option(
    "--llm-unload-timeout <seconds:number>",
    "How long the LLM may take to let go of the GPU. Default 60.",
  )
  .option(
    "--llm-busy-wait <seconds:number>",
    "Strata: how long to let a request already running finish before " +
      "refusing the round. Default 30.",
  )
  .option(
    "--llm-reload <mode:string>",
    "Strata: lazy (the next completion loads the model) or eager (the " +
      "bridge loads it once ComfyUI has let go). Default lazy.",
  )
  .option(
    "--llm-load-timeout <seconds:number>",
    "Strata: how long the eager load may take. Default 45.",
  )
  .option("--http <address:string>", "Serve Streamable HTTP on host:port.")
  .option("--stdio", "Serve on stdio instead (the harness launches us).")
  .option("--no-free-vram", "Do not ask ComfyUI to unload after a round.")
  .option(
    "--progress",
    "Relay per-job progress notifications. Only useful if your harness " +
      "renders them — the model is unloaded and never sees them.",
  )
  .option("--timeout <seconds:number>", "Default ceiling for one round.", {
    default: 900,
  })
  .option(
    "--on-timeout <mode:string>",
    "A round past --timeout: finish (let the jobs end, then answer with an " +
      "error saying where the time went) or cancel (stop them and answer " +
      "with what finished). A client that hangs up cancels either way.",
    { default: "finish" },
  )
  .action(async (options) => {
    if (!ON_TIMEOUT.includes(options.onTimeout as OnTimeout)) {
      console.error(
        `forge mcp: --on-timeout must be one of ${ON_TIMEOUT.join(", ")}, ` +
          `not ${JSON.stringify(options.onTimeout)}`,
      );
      Deno.exit(2);
    }
    const onTimeout = options.onTimeout as OnTimeout;
    const forge = new ForgeUi({ url: options.forgeui });
    let llmOptions;
    try {
      llmOptions = resolveLlmOptions(options);
    } catch (cause) {
      if (!(cause instanceof LlmFlagsError)) throw cause;
      console.error(`forge mcp: ${cause.message}`);
      Deno.exit(2);
    }
    const llm = createLlmHost(llmOptions);
    const llmLine = llm === null
      ? "no LLM server"
      : `${llm.backend} at ${llm.url}`;

    const build = () =>
      createBridgeServer({
        forge,
        llm,
        freeVram: options.freeVram,
        progress: options.progress ?? false,
        defaultTimeoutMs: options.timeout * 1000,
        onTimeout,
      });

    if (options.stdio || options.http === undefined) {
      // stdout belongs to the protocol on stdio; anything chatty goes to
      // stderr or it corrupts the stream.
      console.error(`forge mcp: stdio, forgeui at ${forge.url}, ${llmLine}`);
      await serveStdio(build());
      return;
    }

    const [hostname, port] = splitAddress(options.http);
    serveHttp(build, {
      hostname,
      port,
      onListen: ({ hostname, port }) =>
        console.error(
          `forge mcp: http://${hostname}:${port}/mcp, forgeui at ${forge.url}, ` +
            llmLine,
        ),
    });
    await new Promise<void>(() => {});
  });

/**
 * Exit codes are part of the interface (§3): 0 wrote a batch, 1 nothing was
 * found, 2 bad arguments, 3 a download failed or needs a login, 4 the import
 * folder is not writable.
 */
async function runModelsCommand(options: {
  dataDir?: string;
  url?: string;
  filename?: string;
  localFile?: string;
  sha256checksum?: string;
  search?: string;
  importSource: string;
  downloadSamples?: number | boolean;
  downloadModel?: boolean;
  overwrite?: boolean | string;
  dryRun?: boolean;
  json?: boolean;
  timeout: number;
  queue?: boolean;
  watch?: boolean;
  queueFilterStatus?: string[];
  queueFilterUrl?: string;
  queueLimit?: number;
}): Promise<number> {
  try {
    const chosen = parseImportSource(options.importSource);
    const { store } = await loadConfig({
      dataDir: options.dataDir ?? resolveDataDir(),
    });
    const settings = store.config.import;
    // Naming a Civitai host asks that host, whatever config.yaml points at.
    const config = chosen.civitaiUrl === null ? store.config : {
      ...store.config,
      import: { ...settings, civitai_url: chosen.civitaiUrl },
    };
    // `--download-samples` with no number means the configured default;
    // absent entirely it means none.
    const samples = options.downloadSamples === true
      ? settings.samples
      : typeof options.downloadSamples === "number"
      ? options.downloadSamples
      : 0;

    const command: ModelsCommandOptions = {
      url: options.url,
      filename: options.filename,
      localFile: options.localFile,
      sha256checksum: options.sha256checksum,
      search: options.search,
      source: chosen.source,
      downloadSamples: samples,
      downloadModel: options.downloadModel === true,
      overwrite: parseOverwrite(options.overwrite),
      dryRun: options.dryRun === true,
      timeoutMs: options.timeout,
    };
    const queueFlags = options.watch || options.queueFilterStatus ||
      options.queueFilterUrl !== undefined || options.queueLimit !== undefined;
    if (options.queue) {
      return await runQueueCommand(options, command, config, store.paths);
    }
    if (queueFlags) {
      throw new UsageError(
        "--watch and the --queue-filter/--queue-limit flags go with --queue",
      );
    }
    const result = await runModels({
      ...command,
      config,
      paths: store.paths,
    });
    if (options.json && result.batch !== null) {
      console.log(JSON.stringify(result.batch, null, 2));
    }
    return 0;
  } catch (cause) {
    if (
      cause instanceof UsageError || cause instanceof OverwriteError ||
      cause instanceof QueueUsageError ||
      cause instanceof CivitaiUrlError ||
      cause instanceof HuggingFaceUrlError || cause instanceof TensorArtUrlError
    ) {
      console.error(`forge models: ${cause.message}`);
      return cause instanceof UsageError &&
          /login|download|civitai_cli/.test(cause.message)
        ? 3
        : 2;
    }
    if (cause instanceof LookupError) {
      console.error(`forge models: ${cause.message}`);
      return 1;
    }
    // A download that failed — refused, paid, cut off — is said, not thrown:
    // it is an answer about the model, not a bug (exit 3, §3).
    if (cause instanceof DownloadError) {
      console.error(`forge models: ${cause.message}`);
      return 3;
    }
    if (cause instanceof ConfigError) {
      console.error(`forge models: ${cause.message}`);
      return 2;
    }
    if (
      cause instanceof Deno.errors.PermissionDenied ||
      cause instanceof Deno.errors.NotFound
    ) {
      console.error(`forge models: ${cause.message}`);
      return 4;
    }
    throw cause;
  }
}

/**
 * `forge models --queue`: 0 when every run succeeded or was skipped, 1 when
 * any failed (a failure does not stop the queue), 130 when stopped.
 */
async function runQueueCommand(
  options: {
    url?: string;
    filename?: string;
    localFile?: string;
    sha256checksum?: string;
    search?: string;
    json?: boolean;
    watch?: boolean;
    queueFilterStatus?: string[];
    queueFilterUrl?: string;
    queueLimit?: number;
  },
  command: ModelsCommandOptions,
  config: Config,
  paths: DataPaths,
): Promise<number> {
  const named = [
    options.url !== undefined ? "--url" : null,
    options.filename !== undefined ? "--filename" : null,
    options.localFile !== undefined ? "--local-file" : null,
    options.sha256checksum !== undefined ? "--sha256checksum" : null,
    options.search !== undefined ? "--search" : null,
  ].filter((flag) => flag !== null);
  if (named.length > 0) {
    throw new UsageError(
      `--queue takes its links from the queue; drop ${named.join(" and ")}`,
    );
  }
  if (command.dryRun) throw new UsageError("--queue does not take --dry-run");
  const filter = parseQueueFilter({
    status: options.queueFilterStatus,
    url: options.queueFilterUrl,
    limit: options.queueLimit,
  });
  // Ctrl+C records the run in flight as interrupted, rather than leaving the
  // page to notice its heartbeat has stopped.
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  Deno.addSignalListener("SIGINT", onSignal);
  try {
    const summary = await runQueue({
      base: { ...command, config, paths },
      filter,
      watch: options.watch === true,
      signal: stop.signal,
    });
    if (stop.signal.aborted) return 130;
    return summary.failed > 0 ? 1 : 0;
  } finally {
    Deno.removeSignalListener("SIGINT", onSignal);
  }
}

function splitAddress(value: string): [string, number] {
  const at = value.lastIndexOf(":");
  if (at <= 0) throw new Error(`--http: expected host:port, got "${value}"`);
  const port = Number(value.slice(at + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`--http: "${value}" has no usable port`);
  }
  return [value.slice(0, at), port];
}

export const forge = new Command()
  .name("forge")
  .version(APP_VERSION)
  .description("ForgeUI — a workflow-first frontend for ComfyUI.")
  .default("serve")
  .command("serve", serve)
  .command("reindex", reindex)
  .command("models", models)
  .command("mcp", mcp);

if (import.meta.main) {
  await forge.parse(Deno.args);
}
