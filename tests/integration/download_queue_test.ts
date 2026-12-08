import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import {
  DownloadQueue,
  QueueError,
  STALE_MS,
} from "../../src/downloads/queue.ts";
import {
  matches,
  parseQueueFilter,
  QueueUsageError,
  runQueue,
} from "../../src/cli/queue.ts";
import { LookupError } from "../../src/cli/civitai_client.ts";
import type {
  ModelsCommandResult,
  RunModelsOptions,
} from "../../src/cli/models.ts";
import { effectiveConfig } from "../../src/config/config.ts";
import { dataPaths } from "../../src/config/paths.ts";

/**
 * The queue folder and the worker that drains it (DESIGN-DOWNLOAD-QUEUE §2,
 * §4), with the run itself swapped for a stand-in: what `runModels` does is
 * `forge_models_test.ts`'s business.
 */

async function withQueue(
  body: (h: {
    queue: DownloadQueue;
    root: string;
    dataDir: string;
    clock: { now: Date };
  }) => Promise<void>,
): Promise<void> {
  const dataDir = await Deno.makeTempDir({ prefix: "forgeui-queue-" });
  const root = join(dataDir, "import", "queue");
  const clock = { now: new Date("2026-11-30T10:00:00Z") };
  const queue = new DownloadQueue({ root, now: () => clock.now });
  try {
    await body({ queue, root, dataDir, clock });
  } finally {
    await Deno.remove(dataDir, { recursive: true }).catch(() => {});
  }
}

const A = "https://civitai.red/models/1?modelVersionId=11";
const B = "https://civitai.red/models/2?modelVersionId=22";
const C = "https://civitai.red/models/3?modelVersionId=33";
const D = "https://huggingface.co/org/repo/blob/main/model.safetensors";

Deno.test("links land at the bottom, or the top, in the order typed", async () => {
  await withQueue(async ({ queue }) => {
    await queue.add(`${A}\n${B}`, "bottom");
    await queue.add([C], "bottom");
    await queue.add(`${D}\n\n  `, "top");
    assertEquals((await queue.list()).map((e) => e.url), [D, A, B, C]);
    const both = await queue.add(
      ["https://civitai.red/models/4", "https://civitai.red/models/5"],
      "top",
    );
    assertEquals(both.added.length, 2);
    assertEquals((await queue.list()).map((e) => e.url).slice(0, 3), [
      "https://civitai.red/models/4",
      "https://civitai.red/models/5",
      D,
    ]);
    // Everything new is pending, with no run behind it.
    assert(
      (await queue.list()).every((e) =>
        e.status === "pending" && e.latest === null
      ),
    );
  });
});

Deno.test("a link already queued is not added twice, and a non-link is turned away", async () => {
  await withQueue(async ({ queue }) => {
    const first = await queue.add([A], "bottom");
    const again = await queue.add(`${A}\nnot a link\n${B}\n${B}`, "bottom");
    assertEquals(again.added.map((e) => e.url), [B]);
    assertEquals(again.invalid, ["not a link"]);
    assertEquals(again.duplicates.map((d) => d.url), [A, B]);
    assertEquals(again.duplicates[0]!.id, first.added[0]!.id);
    assertEquals(again.duplicates[1]!.id, again.added[0]!.id);
    assertEquals((await queue.list()).length, 2);
  });
});

Deno.test("the identity rule decides what counts as the same link", async () => {
  await withQueue(async ({ root }) => {
    const queue = new DownloadQueue({
      root,
      identity: (url) => new URL(url).searchParams.get("modelVersionId") ?? url,
    });
    await queue.add([A], "bottom");
    const again = await queue.add(
      ["https://civitai.com/models/1/some-name?modelVersionId=11"],
      "bottom",
    );
    assertEquals(again.added, []);
    assertEquals(again.duplicates.length, 1);
  });
});

Deno.test("moving an entry rewrites only its own file", async () => {
  await withQueue(async ({ queue, root }) => {
    const { added } = await queue.add([A, B, C, D], "bottom");
    const [a, b, c, d] = added.map((e) => e.id);
    const before = await Promise.all(
      [a, b, c].map((id) => Deno.readTextFile(join(root, id!, "entry.json"))),
    );
    await queue.move(d!, { top: true });
    assertEquals((await queue.list()).map((e) => e.id), [d, a, b, c]);
    assertEquals(
      await Promise.all(
        [a, b, c].map((id) => Deno.readTextFile(join(root, id!, "entry.json"))),
      ),
      before,
    );
    await queue.move(d!, { after: b! });
    assertEquals((await queue.list()).map((e) => e.id), [a, b, d, c]);
    await queue.move(a!, { before: c! });
    assertEquals((await queue.list()).map((e) => e.id), [b, d, a, c]);
    await queue.move(c!, { after: a! });
    assertEquals((await queue.list()).map((e) => e.id), [b, d, a, c]);
    await assertRejects(
      () => queue.move(a!, { before: "01ARZ3NDEKTSV4RRFFQ69G5FAV" }),
      QueueError,
    );
  });
});

Deno.test("a run's status, progress, log and outcome, as the page reads them", async () => {
  await withQueue(async ({ queue, clock }) => {
    const { added: [entry] } = await queue.add([A], "bottom");
    const who = { command: `forge models --url ${A}`, host: "box", pid: 1 };
    const run = (await queue.start(entry!.id, who))!;
    assert(run !== null);
    // A second worker cannot have it while the first is alive.
    assertEquals(await queue.start(entry!.id, who), null);
    await run.log("looking it up");
    run.progress({ stage: "weights", done: 5, total: 10 });
    await run.flush();
    let view = (await queue.get(entry!.id))!;
    assertEquals(view.status, "running");
    assertEquals(view.latest?.progress, {
      stage: "weights",
      done: 5,
      total: 10,
    });
    // Removing or retrying it mid-run is refused.
    await assertRejects(() => queue.remove(entry!.id), QueueError, "running");
    await assertRejects(() => queue.requeue(entry!.id), QueueError, "running");

    await run.log("downloading");
    clock.now = new Date("2026-11-30T10:02:30Z");
    await run.finish({
      status: "failed",
      failure: "rate-limited",
      reason: "answered 429",
    });
    view = (await queue.get(entry!.id))!;
    assertEquals(view.status, "failed");
    assertEquals(view.latest?.failure, "rate-limited");
    assertEquals(view.latest?.started_at, "2026-11-30T10:00:00Z");
    assertEquals(view.latest?.finished_at, "2026-11-30T10:02:30Z");
    const log = await queue.log(entry!.id, view.latest!.id);
    assertEquals(log.text, "looking it up\ndownloading\n");
    // Followed from where the last read stopped.
    assertEquals(
      (await queue.log(entry!.id, view.latest!.id, log.size)).text,
      "",
    );

    // Retry makes it pending again; the failed run stays as history.
    view = await queue.requeue(entry!.id);
    assertEquals(view.status, "pending");
    assertEquals(view.runs, 1);
    const second = (await queue.start(entry!.id, who))!;
    await second.finish({ status: "succeeded" });
    assertEquals((await queue.runs(entry!.id)).map((r) => r.status), [
      "succeeded",
      "failed",
    ]);
  });
});

Deno.test("a worker that dies leaves an interrupted run, which the next one takes over", async () => {
  await withQueue(async ({ queue, clock }) => {
    const { added: [entry] } = await queue.add([A], "bottom");
    const who = { command: "forge models", host: "box", pid: 1 };
    const dead = (await queue.start(entry!.id, who))!;
    // Its heartbeat stops: no finish, no flush.
    clock.now = new Date(clock.now.getTime() + STALE_MS + 1000);
    assertEquals((await queue.get(entry!.id))!.status, "interrupted");
    const next = await queue.start(entry!.id, { ...who, pid: 2 });
    assert(next !== null, "a stale claim is taken over");
    await next.finish({ status: "succeeded" });
    assertEquals((await queue.get(entry!.id))!.status, "succeeded");
    void dead;
  });
});

Deno.test("removing an entry takes its history with it", async () => {
  await withQueue(async ({ queue, root }) => {
    const { added: [entry] } = await queue.add([A], "bottom");
    await queue.remove(entry!.id);
    assertEquals(await queue.list(), []);
    await assertRejects(() => Deno.stat(join(root, entry!.id)));
    await assertRejects(() => queue.remove(entry!.id), QueueError);
  });
});

Deno.test("--queue-filter-status takes statuses and failure kinds, in any case", () => {
  const filter = parseQueueFilter({
    status: ["RATE_LIMITED", "pending,skipped"],
  });
  assertEquals([...filter.statuses], ["rate-limited", "pending", "skipped"]);
  assertEquals([...parseQueueFilter({}).statuses], ["pending", "interrupted"]);
  assertThrows(
    () => parseQueueFilter({ status: "sideways" }),
    QueueUsageError,
    'does not know "sideways"',
  );
  assertThrows(() => parseQueueFilter({ url: "(" }), QueueUsageError);
  assertThrows(() => parseQueueFilter({ limit: 0 }), QueueUsageError);

  const failed = {
    id: "x",
    url: A,
    added_at: "",
    order: "V",
    attempt: 0,
    status: "failed" as const,
    latest: { failure: "rate-limited" } as never,
    runs: 1,
  };
  assert(matches(failed, parseQueueFilter({ status: "rate-limited" })));
  assert(matches(failed, parseQueueFilter({ status: "failed" })));
  assert(!matches(failed, parseQueueFilter({ status: "needs-login" })));
  assert(!matches(failed, parseQueueFilter({})));
  assert(
    matches(failed, parseQueueFilter({ status: "failed", url: "models/1\\?" })),
  );
  assert(
    !matches(
      failed,
      parseQueueFilter({ status: "failed", url: "huggingface" }),
    ),
  );
});

/** A worker over a stand-in for `runModels`, answering per link. */
async function drain(
  dataDir: string,
  answer: (
    url: string,
    say: (line: string) => void,
  ) => Promise<ModelsCommandResult>,
  extra: Partial<Parameters<typeof runQueue>[0]> = {},
) {
  const config = effectiveConfig({});
  const paths = dataPaths(dataDir, config.import);
  const lines: string[] = [];
  const ran: string[] = [];
  const summary = await runQueue({
    base: {
      config,
      paths,
      source: "auto",
      downloadSamples: 4,
      downloadModel: true,
      overwrite: null,
      dryRun: false,
      timeoutMs: 1000,
    },
    filter: parseQueueFilter({}),
    host: "box",
    pid: 7,
    say: (line) => lines.push(line),
    run: (options: RunModelsOptions) => {
      ran.push(options.url!);
      return answer(options.url!, options.log!);
    },
    ...extra,
  });
  return { summary, lines, ran };
}

const fetched = (hash: string): ModelsCommandResult => ({
  dir: "",
  batch: {
    format: 1,
    model: { sha256: hash, display_name: `Model ${hash}` },
  },
  samples: 4,
  skipped: 0,
  files: 1,
  fetched: ["metadata", "samples", "models"],
  kept: [],
});

Deno.test("forge models --queue runs pending links top first and records each", async () => {
  await withQueue(async ({ queue, dataDir }) => {
    await queue.add([A, B, C], "bottom");
    const { summary, ran } = await drain(dataDir, (url, say) => {
      say(`asked about ${url}`);
      if (url === B) {
        return Promise.reject(new LookupError("answered 429", "rate-limited"));
      }
      if (url === C) {
        return Promise.resolve({
          dir: "",
          batch: null,
          samples: 0,
          skipped: 0,
          files: 0,
          kept: ["metadata", "samples", "models"],
          fetched: [],
          existing: {
            hash: "c".repeat(64),
            state: "imported",
            dir: "",
            name: "Model C",
            version: null,
            reason: null,
            failure: null,
            when: null,
            command: null,
          },
        });
      }
      return Promise.resolve(fetched("a".repeat(64)));
    });
    assertEquals(ran, [A, B, C]);
    assertEquals(summary, { ran: 3, succeeded: 1, skipped: 1, failed: 1 });
    const [a, b, c] = await queue.list();
    assertEquals(a!.status, "succeeded");
    assertEquals(a!.latest?.result?.sha256, "a".repeat(64));
    assertEquals(a!.latest?.result?.fetched, ["metadata", "samples", "models"]);
    assertEquals(
      a!.latest?.command,
      `forge models --url ${A} --download-samples 4 --download-model`,
    );
    assertEquals(b!.status, "failed");
    assertEquals(b!.latest?.failure, "rate-limited");
    assertEquals(b!.latest?.reason, "answered 429");
    assertEquals(c!.status, "skipped");
    assertEquals(c!.latest?.result?.display_name, "Model C");
    const log = await queue.log(b!.id, b!.latest!.id);
    assertStringIncludes(log.text, `$ forge models --url ${B}`);
    assertStringIncludes(log.text, `asked about ${B}`);
    assertStringIncludes(log.text, "answered 429\n");
    // The last line says how it ended, once; no advice about --overwrite.
    assertStringIncludes(log.text, "— failed (rate-limited) after ");
    assert(!log.text.includes("--overwrite"));

    // Nothing pending is left: a second worker runs nothing.
    assertEquals((await drain(dataDir, () => Promise.reject())).ran, []);
    // A filter on the failure kind picks the rate-limited one up, once.
    const retry = await drain(
      dataDir,
      () => Promise.resolve(fetched("b".repeat(64))),
      { filter: parseQueueFilter({ status: "RATE_LIMITED" }) },
    );
    assertEquals(retry.ran, [B]);
    assertEquals((await queue.get(b!.id))!.status, "succeeded");
  });
});

Deno.test("--queue-limit and --queue-filter-url narrow what a worker runs", async () => {
  await withQueue(async ({ queue, dataDir }) => {
    await queue.add([A, B, C, D], "bottom");
    const answer = () => Promise.resolve(fetched("d".repeat(64)));
    const hf = await drain(dataDir, answer, {
      filter: parseQueueFilter({ url: "huggingface\\.co" }),
    });
    assertEquals(hf.ran, [D]);
    const two = await drain(dataDir, answer, {
      filter: parseQueueFilter({ limit: 2 }),
    });
    assertEquals(two.ran, [A, B]);
    assertEquals((await drain(dataDir, answer)).ran, [C]);
  });
});

Deno.test("a stopped worker records its run as interrupted, not as running", async () => {
  await withQueue(async ({ queue, dataDir }) => {
    await queue.add([A], "bottom");
    const stop = new AbortController();
    const { summary } = await drain(dataDir, () => {
      stop.abort();
      return new Promise(() => {}); // never answers
    }, { signal: stop.signal });
    assertEquals(summary.failed, 1);
    const [entry] = await queue.list();
    assertEquals(entry!.status, "failed");
    assertEquals(entry!.latest?.failure, "interrupted");
    // The interrupted kind is one a filter can name.
    assert(matches(entry!, parseQueueFilter({ status: "interrupted" })));
  });
});

Deno.test("--watch waits for new links and picks up a retry", async () => {
  await withQueue(async ({ queue, dataDir }) => {
    const stop = new AbortController();
    const seen: string[] = [];
    const worker = drain(dataDir, (url) => {
      seen.push(url);
      if (seen.length === 2) stop.abort();
      return url === A && seen.length === 1
        ? Promise.reject(new LookupError("down", "server-error"))
        : Promise.resolve(fetched("e".repeat(64)));
    }, { watch: true, pollMs: 20, signal: stop.signal });
    await new Promise((r) => setTimeout(r, 50));
    const { added: [entry] } = await queue.add([A], "bottom");
    // Wait for the first run to fail, then press Retry.
    for (let i = 0; i < 100; i++) {
      if ((await queue.get(entry!.id))!.status === "failed") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    await queue.requeue(entry!.id);
    await worker;
    assertEquals(seen, [A, A]);
  });
});
