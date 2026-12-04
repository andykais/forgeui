import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { withTestApp } from "../fixtures/app.ts";
import type {
  DownloadsList,
  DownloadView,
} from "../../src/downloads/service.ts";
import { DownloadQueue } from "../../src/downloads/queue.ts";

/**
 * The downloads routes (DESIGN-DOWNLOAD-QUEUE §5.1), through HTTP and `/ws`.
 * A worker is played by the queue module itself, which is what
 * `forge models --queue` writes through.
 */

const A = "https://civitai.red/models/1?modelVersionId=11";
const B = "https://civitai.red/models/2?modelVersionId=22";
const C = "https://huggingface.co/org/repo/blob/main/model.safetensors";

Deno.test("links are added at the bottom or the top, and duplicates are named", async () => {
  await withTestApp(async (app) => {
    const empty = await app.json<DownloadsList>("/api/downloads");
    assertEquals(empty.entries, []);
    assertEquals(empty.counts.pending, 0);

    const added = await app.fetch("/api/downloads", {
      method: "POST",
      body: JSON.stringify({ urls: `${A}\n${B}` }),
    });
    assertEquals(added.status, 201);
    await app.json("/api/downloads", {
      method: "POST",
      body: JSON.stringify({ urls: [C], at: "top" }),
    });
    let list = await app.json<DownloadsList>("/api/downloads");
    assertEquals(list.entries.map((e) => e.url), [C, A, B]);
    assertEquals(list.counts.pending, 3);

    // The same version under another spelling is the same entry.
    const again = await app.json<{
      added: DownloadView[];
      duplicates: { url: string; id: string }[];
      invalid: string[];
    }>("/api/downloads", {
      method: "POST",
      body: JSON.stringify({
        urls: "https://civitai.com/models/1/name?modelVersionId=11\nhello",
      }),
    });
    assertEquals(again.added, []);
    assertEquals(again.duplicates[0]!.id, list.entries[1]!.id);
    assertEquals(again.invalid, ["hello"]);

    const bad = await app.fetch("/api/downloads", {
      method: "POST",
      body: JSON.stringify({ urls: 3 }),
    });
    assertEquals(bad.status, 400);
    await bad.body?.cancel();
    list = await app.json<DownloadsList>("/api/downloads");
    assertEquals(list.entries.length, 3);
  });
});

Deno.test("entries move, retry and go away through PATCH and DELETE", async () => {
  await withTestApp(async (app) => {
    await app.json("/api/downloads", {
      method: "POST",
      body: JSON.stringify({ urls: [A, B, C] }),
    });
    let { entries } = await app.json<DownloadsList>("/api/downloads");
    const [a, b, c] = entries.map((e) => e.id);

    await app.json(`/api/downloads/${c}`, {
      method: "PATCH",
      body: JSON.stringify({ top: true }),
    });
    await app.json(`/api/downloads/${a}`, {
      method: "PATCH",
      body: JSON.stringify({ after: b }),
    });
    ({ entries } = await app.json<DownloadsList>("/api/downloads"));
    assertEquals(entries.map((e) => e.id), [c, b, a]);

    const nothing = await app.fetch(`/api/downloads/${a}`, {
      method: "PATCH",
      body: JSON.stringify({}),
    });
    assertEquals(nothing.status, 400);
    await nothing.body?.cancel();

    const gone = await app.fetch(`/api/downloads/${b}`, { method: "DELETE" });
    assertEquals(gone.status, 204);
    const missing = await app.fetch(`/api/downloads/${b}`);
    assertEquals(missing.status, 404);
    await missing.body?.cancel();
    const junk = await app.fetch(`/api/downloads/../etc`);
    assertEquals(junk.status, 404);
    await junk.body?.cancel();
  });
});

Deno.test("what a worker records is on the API: status, model, runs and the log", async () => {
  await withTestApp(async (app) => {
    const { added: [entry] } = await app.json<{ added: DownloadView[] }>(
      "/api/downloads",
      { method: "POST", body: JSON.stringify({ urls: [A] }) },
    );
    const socket = await app.socket();
    const worker = new DownloadQueue({
      root: join(app.paths.imports, "queue"),
    });
    const run = (await worker.start(entry!.id, {
      command: `forge models --url ${A}`,
      host: "gpu",
      pid: 9,
    }))!;
    await run.log("looking it up");

    let view = await app.json<DownloadView>(`/api/downloads/${entry!.id}`);
    assertEquals(view.status, "running");
    // Removing or retrying a running entry is refused.
    const busy = await app.fetch(`/api/downloads/${entry!.id}`, {
      method: "DELETE",
    });
    assertEquals(busy.status, 409);
    await busy.body?.cancel();

    await run.finish({
      status: "succeeded",
      result: {
        sha256: "a".repeat(64),
        display_name: "Fetched name",
        fetched: ["metadata"],
        kept: [],
        note: null,
      },
    });
    // The app notices on its own and tells the page.
    await app.downloads.changed();
    const event = await socket.waitFor((m) =>
      m.kind === "json" && m.type === "downloads" &&
      (m.data as unknown as DownloadsList).entries[0]?.status === "succeeded"
    );
    assert(event);

    view = await app.json<DownloadView>(`/api/downloads/${entry!.id}`);
    assertEquals(view.status, "succeeded");
    // Not in the library yet: the batch waits for the next rescan.
    assertEquals(view.model, {
      hash: "a".repeat(64),
      name: "Fetched name",
      imported: false,
    });
    const { runs } = await app.json<{ runs: { id: string }[] }>(
      `/api/downloads/${entry!.id}/runs`,
    );
    assertEquals(runs.length, 1);
    const log = await app.json<{ text: string; size: number }>(
      `/api/downloads/${entry!.id}/runs/${runs[0]!.id}/log`,
    );
    assertEquals(log.text, "looking it up\n");
    const tail = await app.json<{ text: string }>(
      `/api/downloads/${entry!.id}/runs/${runs[0]!.id}/log?from=${log.size}`,
    );
    assertEquals(tail.text, "");

    // Retry makes it pending again.
    view = await app.json<DownloadView>(`/api/downloads/${entry!.id}`, {
      method: "PATCH",
      body: JSON.stringify({ requeue: true }),
    });
    assertEquals(view.status, "pending");
    assertEquals(view.runs, 1);
  });
});
