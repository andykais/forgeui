import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A download queue in every state the Downloads page shows, written straight
 * into `<data>/import/queue/` the way the app and `forge models --queue`
 * write it (DESIGN-DOWNLOAD-QUEUE §2.2). For the QA walk and the shots: the
 * real worker is covered by the Deno suite.
 */

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function ulid(at: number, n: number): string {
  let time = "";
  let t = at;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  let rest = "";
  let r = n * 7919 + 13;
  for (let i = 0; i < 16; i++) {
    rest += CROCKFORD[r % 32];
    r = Math.floor(r / 32) + i * 3 + n;
  }
  return time + rest;
}

const iso = (ms: number) =>
  new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

interface Seed {
  url: string;
  runs?: {
    status: "running" | "succeeded" | "skipped" | "failed";
    ago: number;
    took: number;
    attempt?: number;
    failure?: string;
    reason?: string;
    result?: {
      sha256: string;
      display_name: string;
      fetched: string[];
      kept: string[];
      note: string | null;
    };
    progress?: { stage: string; done: number; total: number };
    stale?: boolean;
    log: string[];
  }[];
  attempt?: number;
}

export function seedDownloads(dataDir: string, now = Date.now()): void {
  const root = join(dataDir, "import", "queue");
  const command = (url: string) =>
    `forge models --url ${url} --download-samples 4 --download-model`;
  const seeds: Seed[] = [
    {
      url: "https://civitai.red/models/133005?modelVersionId=782002",
      runs: [{
        status: "running",
        ago: 74_000,
        took: 0,
        progress: {
          stage: "weights",
          done: 2_812_000_000,
          total: 6_938_000_000,
        },
        log: [
          "looking up https://civitai.red/models/133005?modelVersionId=782002",
          "found Juggernaut XL · Ragnarok_by_RunDiffusion on civitai.red",
          "downloading juggernautXL_ragnarokBy.safetensors…",
          "  512.0 MB of 6.46 GB",
          "  1.0 GB of 6.46 GB",
          "  1.5 GB of 6.46 GB",
          "  2.0 GB of 6.46 GB",
          "  2.6 GB of 6.46 GB",
        ],
      }],
    },
    { url: "https://civitai.red/models/4201?modelVersionId=130072" },
    {
      url:
        "https://huggingface.co/black-forest-labs/FLUX.1-schnell/blob/main/flux1-schnell.safetensors",
    },
    {
      url: "https://civitai.red/models/618692?modelVersionId=691639",
      runs: [{
        status: "failed",
        ago: 3_600_000,
        took: 4_000,
        failure: "rate-limited",
        reason:
          "GET https://civitai.red/api/v1/model-versions/691639 answered 429: You've hit our hourly API limit (retry after 2640)",
        log: [
          "looking up https://civitai.red/models/618692?modelVersionId=691639",
          "failed: GET https://civitai.red/api/v1/model-versions/691639 answered 429: You've hit our hourly API limit (retry after 2640)",
        ],
      }],
    },
    {
      url: "https://civitai.red/models/1102?modelVersionId=1144",
      runs: [{
        status: "failed",
        ago: 7_200_000,
        took: 9_000,
        failure: "needs-login",
        reason:
          "this model needs a Civitai login to download. Put a key from civitai.com/user/account in config.yaml as import.civitai_token, or set CIVITAI_TOKEN.",
        log: [
          "looking up …",
          "downloading weights…",
          "failed: this model needs a Civitai login to download.",
        ],
      }],
    },
    {
      url: "https://civitai.red/models/46422?modelVersionId=114770",
      runs: [{
        status: "running",
        ago: 900_000,
        took: 0,
        stale: true,
        progress: { stage: "samples", done: 2, total: 4 },
        log: ["looking up …", "found …", "fetching samples"],
      }],
    },
    {
      url: "https://civitai.red/models/15003?modelVersionId=501240",
      runs: [
        {
          status: "failed",
          ago: 86_400_000 * 2,
          took: 3_000,
          failure: "unreachable",
          reason: "could not reach civitai.red: connection timed out",
          log: ["looking up …", "failed: could not reach civitai.red"],
        },
        {
          status: "succeeded",
          ago: 86_400_000,
          took: 154_000,
          attempt: 1,
          result: {
            sha256:
              "6ce0161689b3853acaa03779ec93eafe75a02f4ced659bee03f50797806fa2fa",
            display_name: "CyberRealistic · v9.0",
            fetched: ["metadata", "samples", "models"],
            kept: [],
            note: "fetched, waiting for the app to import it",
          },
          log: [
            "looking up …",
            "CyberRealistic · v9.0 (checkpoints, sd15)",
            "  samples       4 (2 from the model page, 2 from its gallery)",
            "  weights       cyberrealistic_v90.safetensors (2034.4 MiB)",
            "wrote /data/import/fetched/success/6ce01616…",
          ],
        },
      ],
      attempt: 1,
    },
    {
      url: "https://civitai.red/models/25694?modelVersionId=143906",
      runs: [{
        status: "skipped",
        ago: 86_400_000 * 3,
        took: 1_000,
        result: {
          sha256: "a".repeat(64),
          display_name: "epiCRealism · pure Evolution",
          fetched: [],
          kept: ["metadata", "samples", "models"],
          note: "already imported, with everything asked for",
        },
        log: [
          "skipped epiCRealism · pure Evolution: an earlier run already has everything this run asks for (metadata, 4 samples, the model file), so nothing is fetched.",
        ],
      }],
    },
  ];

  seeds.forEach((seed, i) => {
    const id = ulid(now - 10_000_000 + i * 1000, i + 1);
    const dir = join(root, id);
    mkdirSync(join(dir, "runs"), { recursive: true });
    writeFileSync(
      join(dir, "entry.json"),
      JSON.stringify(
        {
          format: 1,
          url: seed.url,
          added_at: iso(now - 10_000_000 + i * 1000),
          order: `V${String.fromCharCode(65 + i)}`,
          attempt: seed.attempt ?? 0,
          removed_at: null,
        },
        null,
        2,
      ),
    );
    (seed.runs ?? []).forEach((run, j) => {
      const started = now - run.ago;
      const runId = ulid(started, 100 + i * 10 + j);
      const runDir = join(dir, "runs", runId);
      mkdirSync(runDir, { recursive: true });
      const running = run.status === "running";
      writeFileSync(
        join(runDir, "run.json"),
        JSON.stringify(
          {
            format: 1,
            id: runId,
            attempt: run.attempt ?? 0,
            started_at: iso(started),
            updated_at: iso(
              running
                ? (run.stale ? started + 30_000 : now)
                : started + run.took,
            ),
            finished_at: running ? null : iso(started + run.took),
            status: run.status,
            command: command(seed.url),
            host: "gpu-box",
            pid: 41237,
            progress: run.progress ?? null,
            result: run.result ?? null,
            failure: run.failure ?? null,
            reason: run.reason ?? null,
          },
          null,
          2,
        ),
      );
      writeFileSync(join(runDir, "log.txt"), `${run.log.join("\n")}\n`);
      if (running && !run.stale) {
        writeFileSync(
          join(dir, "claim"),
          JSON.stringify({
            run: runId,
            host: "gpu-box",
            pid: 41237,
            at: iso(started),
          }),
        );
      }
    });
  });
}
