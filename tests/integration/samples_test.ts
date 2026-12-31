import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { withTestApp } from "../fixtures/app.ts";
import { writeFakeSafetensors } from "../fixtures/models.ts";
import { tinyPng } from "../fixtures/png.ts";
import { withTextChunk } from "../../src/jobs/png.ts";
import { parseSidecar } from "../../src/jobs/sidecar.ts";
import type { ModelDetail } from "../../src/models/library.ts";
import type { SampleView } from "../../src/samples/store.ts";
import type { JobRow } from "../../src/db/queries.ts";

/**
 * Samples (§8.3): a file dropped on a model page, and Promote to sample on an
 * output. Both go through the routes; the filesystem is checked afterwards,
 * because "one copy of the bytes" is the point of the hard link.
 */

const CHECKPOINT = "v1-5-pruned-emaonly-fp16.safetensors";
const LORA = "film-grain-35mm.safetensors";

interface Fixtures {
  dir: string;
  argv: string[];
}

async function modelFixtures(): Promise<Fixtures> {
  const dir = await Deno.makeTempDir({ prefix: "forgeui-sample-models-" });
  await writeFakeSafetensors(join(dir, "checkpoints", CHECKPOINT), {
    name: "sd15",
  });
  await writeFakeSafetensors(join(dir, "loras", LORA), { name: "grain" });
  return {
    dir,
    argv: [
      "--models-dir",
      `checkpoints=${join(dir, "checkpoints")}`,
      "--models-dir",
      `loras=${join(dir, "loras")}`,
    ],
  };
}

interface Harness {
  app: import("../fixtures/app.ts").TestApp;
  /** Hashes, keyed by filename, once the library has read the files. */
  hashes: Map<string, string>;
}

async function withSamples(
  body: (h: Harness) => Promise<void>,
  options: { comfy?: boolean } = {},
): Promise<void> {
  const fixtures = await modelFixtures();
  try {
    await withTestApp(async (app) => {
      await app.json("/api/maintenance/rescan-models", { method: "POST" });
      await app.models.idle();
      const listed = await app.json<{ models: ModelDetail[] }>("/api/models");
      const hashes = new Map(
        listed.models.map((model) => [model.filename, model.hash!]),
      );
      await body({ app, hashes });
    }, { argv: fixtures.argv, comfy: options.comfy });
  } finally {
    await Deno.remove(fixtures.dir, { recursive: true });
  }
}

async function upload(
  app: Harness["app"],
  hash: string,
  file: File,
): Promise<Response> {
  const form = new FormData();
  form.set("file", file);
  return await app.fetch(`/api/models/${hash}/samples`, {
    method: "POST",
    body: form,
  });
}

function pngFile(name: string, width = 24, height = 16): File {
  const bytes = tinyPng({ width, height, color: [0x6f, 0xb6, 0xc8] });
  return new File([bytes.buffer as ArrayBuffer], name, { type: "image/png" });
}

Deno.test("a dropped file becomes a sample with its own sidecar", async () => {
  await withSamples(async ({ app, hashes }) => {
    const hash = hashes.get(LORA)!;
    const response = await upload(app, hash, pngFile("reference.png", 24, 16));
    assertEquals(response.status, 201);
    const sample = await response.json() as SampleView;

    assertEquals(sample.model_hash, hash);
    // Kind and size come from the bytes, not from the name (§14.1).
    assertEquals(sample.kind, "image");
    assertEquals(sample.source_url, null);
    assertEquals(sample.path, `samples/${hash}/${sample.id}.png`);
    assertEquals(
      sample.media_url,
      `/api/media/samples/${hash}/${sample.id}.png`,
    );
    // Nothing to reuse: a dropped file has no generation behind it (§8.3).
    assertEquals(sample.reusable, false);
    assertEquals(sample.params, null);

    // The bytes are where the row says, and the media route serves them.
    const media = await app.fetch(sample.media_url);
    assertEquals(media.status, 200);
    assertEquals(media.headers.get("content-type"), "image/png");
    assertEquals(
      (await media.arrayBuffer()).byteLength,
      (await Deno.stat(join(app.paths.root, sample.path))).size,
    );

    // The sidecar is the §6.2 schema, empty where a drop has nothing to say.
    const sidecar = parseSidecar(
      await Deno.readTextFile(join(app.paths.root, sample.sidecar_path)),
    );
    assertEquals(sidecar.job_id, sample.id);
    assertEquals(sidecar.workflow, null);
    assertEquals(sidecar.params, {});
    assertEquals(sidecar.api_graph, null);
    assertEquals(sidecar.raw, null);
    assertEquals(sidecar.models, [{ role: "model", name: LORA, hash }]);
    assertEquals(sidecar.outputs, [{
      file: `${sample.id}.png`,
      kind: "image",
      width: 24,
      height: 16,
    }]);

    // It shows up on the model page.
    const model = await app.json<ModelDetail>(`/api/models/${hash}`);
    assertEquals(model.samples.map((entry) => entry.id), [sample.id]);
    // …and the thumbnail is still unset: a sample is not chosen by arriving.
    assertEquals(model.thumb_path, null);
  });
});

Deno.test("a dropped picture that carries its settings brings them along", async () => {
  // An A1111 PNG, the commonest kind of file anyone drops on a LoRA's page:
  // the settings are in the file, so they come with it, read-only (§8.3).
  await withSamples(async ({ app, hashes }) => {
    const hash = hashes.get(LORA)!;
    const png = withTextChunk(
      tinyPng({ width: 24, height: 16 }),
      "parameters",
      "a fox in snow <lora:film-grain-35mm:0.6>\nNegative prompt: blurry\n" +
        "Steps: 24, Sampler: Euler a, CFG scale: 6, Seed: 42, Size: 24x16",
    );
    const response = await upload(
      app,
      hash,
      new File([png as BlobPart], "fox.png", { type: "image/png" }),
    );
    assertEquals(response.status, 201);
    const sample = await response.json() as SampleView;

    assertEquals(sample.raw?.format, "a1111-infotext");
    assertEquals(sample.raw?.fields.seed, 42);
    assertEquals(sample.raw?.fields.cfg, 6);
    assertEquals(sample.raw?.fields.negative_prompt, "blurry");
    assertEquals(sample.raw?.fields.loras, [
      { name: "film-grain-35mm", weight: 0.6 },
    ]);
    // Still nothing to reuse: raw is shown, never mapped onto params (§8.3).
    assertEquals(sample.reusable, false);

    // And the model page lists it the same way.
    const detail = await app.json<ModelDetail>(`/api/models/${hash}`);
    assertEquals(detail.samples[0]?.raw?.fields.steps, 24);
  });
});

Deno.test("samples from before the app read their settings are migrated once", async () => {
  await withSamples(async ({ app, hashes }) => {
    const hash = hashes.get(LORA)!;
    const drop = async (parameters: string | null, width: number) => {
      const png = tinyPng({ width, height: 16 });
      const bytes = parameters === null
        ? png
        : withTextChunk(png, "parameters", parameters);
      return await (await upload(
        app,
        hash,
        new File([bytes as BlobPart], "a.png"),
      ))
        .json() as SampleView;
    };
    const rewrite = async (sample: SampleView, raw: unknown) => {
      const path = join(app.paths.root, sample.sidecar_path);
      const sidecar = parseSidecar(await Deno.readTextFile(path));
      await Deno.writeTextFile(path, JSON.stringify({ ...sidecar, raw }));
    };
    const rawOf = async (sample: SampleView) =>
      parseSidecar(
        await Deno.readTextFile(join(app.paths.root, sample.sidecar_path)),
      ).raw as { format: string; fields: Record<string, unknown> } | null;

    // As they were left: one whose file nobody read, one read by a parser
    // that knew less, one with nothing to find, and one whose file is gone.
    const unread = await drop("a fox\nSteps: 24, Seed: 42", 10);
    const partial = await drop("a hen\nSteps: 9, Seed: 5", 11);
    const plain = await drop(null, 12);
    const lost = await drop("a cat\nSteps: 3, Seed: 1", 13);
    await rewrite(unread, null);
    await rewrite(partial, {
      format: "a1111-infotext",
      fields: { prompt: "a hen" },
      source: "a hen\nSteps: 9, Seed: 5",
    });
    await rewrite(lost, null);
    // Civitai said its size and nothing else, and the file more than that.
    const thin = await drop("a dog\nSteps: 7, Seed: 8", 14);
    await rewrite(thin, {
      format: "civitai-meta",
      fields: { width: 34, height: 9 },
      source: { Size: "34x9" },
    });
    // Not a sidecar, and never will be: passed over, not tried every start.
    const broken = await drop("an owl\nSteps: 2, Seed: 2", 15);
    await Deno.writeTextFile(join(app.paths.root, broken.sidecar_path), "{");
    await Deno.remove(join(app.paths.root, lost.path));

    // The boot pass ran before any of them existed; run it as an upgrade.
    app.db.exec("DELETE FROM file_migrations WHERE name LIKE 'sample-%'");
    assertEquals(await app.samples.migrateGeneration(), {
      updated: 3,
      failed: 0,
    });
    assertEquals((await rawOf(unread))?.fields.seed, 42);
    assertEquals((await rawOf(partial))?.fields.steps, 9);
    assertEquals(await rawOf(plain), null);
    assertEquals((await rawOf(thin))?.fields, {
      prompt: "a dog",
      steps: 7,
      seed: 8,
      width: 34,
      height: 9,
    });

    const { samples } = await app.json<ModelDetail>(`/api/models/${hash}`);
    const found = samples.find((sample) => sample.id === unread.id)!;
    assertEquals(found.generation, {
      from: "a1111-infotext",
      prompt: "a fox",
      steps: 24,
      seed: 42,
    });
    // Once: a second start has nothing to do.
    await rewrite(unread, null);
    assertEquals(await app.samples.migrateGeneration(), {
      updated: 0,
      failed: 0,
    });
    assertEquals(await rawOf(unread), null);
  });
});

Deno.test("the same file dropped twice is one sample", async () => {
  await withSamples(async ({ app, hashes }) => {
    const hash = hashes.get(LORA)!;
    const first = await upload(app, hash, pngFile("one.png"));
    assertEquals(first.status, 201);
    const sample = await first.json() as SampleView;

    // Under another name, the same bytes: the sample it already is.
    const again = await upload(app, hash, pngFile("two.png"));
    assertEquals(again.status, 200);
    assertEquals((await again.json() as SampleView).id, sample.id);

    // Another model may have the same picture as a sample of its own.
    const other = await upload(
      app,
      hashes.get(CHECKPOINT)!,
      pngFile("one.png"),
    );
    assertEquals(other.status, 201);
    assert((await other.json() as SampleView).id !== sample.id);

    assertEquals(
      (await app.json<ModelDetail>(`/api/models/${hash}`)).samples.length,
      1,
    );
  });
});

Deno.test("samples from before hashing are hashed, and twins merged", async () => {
  // What a database migrated to version 12 holds: rows with no checksum,
  // some of them the same file. The earliest is kept, and the thumbnail
  // follows it if it was the copy removed.
  await withSamples(async ({ app, hashes }) => {
    const hash = hashes.get(LORA)!;
    const unhash = () => app.db.exec("UPDATE samples SET sha256 = NULL");
    const drop = async (file: File) =>
      await (await upload(app, hash, file)).json() as SampleView;

    const first = await drop(pngFile("a.png"));
    unhash();
    const twin = await drop(pngFile("a.png"));
    const other = await drop(pngFile("b.png", 30, 20));
    unhash();
    assert(twin.id !== first.id, "unhashed, the twin got in");
    await app.json(`/api/models/${hash}`, {
      method: "PATCH",
      body: JSON.stringify({ thumb_sample_id: twin.id }),
    });

    assertEquals(await app.samples.backfillContentHashes(), {
      hashed: 2,
      merged: 1,
    });
    const model = await app.json<ModelDetail>(`/api/models/${hash}`);
    assertEquals(
      model.samples.map((s) => s.id).sort(),
      [first.id, other.id].sort(),
    );
    assertEquals(model.thumb_path, first.path);
    await assertMissing(join(app.paths.root, twin.path));

    // Hashed now, so the same file dropped again is the first one.
    assertEquals((await drop(pngFile("a.png"))).id, first.id);
    assertEquals(await app.samples.backfillContentHashes(), {
      hashed: 0,
      merged: 0,
    });
  });
});

/** The head of an ISO-BMFF file: a `ftyp` box with these brands. */
function isoFile(name: string, major: string, ...compatible: string[]): File {
  const brands = [major, "\0\0\0\0", ...compatible].join("");
  const bytes = new Uint8Array(8 + brands.length + 16);
  new DataView(bytes.buffer).setUint32(0, 8 + brands.length);
  bytes.set(new TextEncoder().encode("ftyp" + brands), 4);
  return new File([bytes], name);
}

Deno.test("a file is what its bytes say, whatever the container or the name", async () => {
  await withSamples(async ({ app, hashes }) => {
    const hash = hashes.get(LORA)!;
    const kept: [File, string, string][] = [
      [isoFile("a.avif", "avif", "mif1", "miaf"), "image", ".avif"],
      [isoFile("b.avif", "mif1", "avif", "miaf"), "image", ".avif"],
      [isoFile("c.mp4", "isom", "iso2", "avc1", "mp41"), "video", ".mp4"],
    ];
    for (const [file, kind, ext] of kept) {
      const response = await upload(app, hash, file);
      assertEquals(response.status, 201, file.name);
      const sample = await response.json() as SampleView;
      assertEquals(sample.kind, kind, file.name);
      assert(sample.path.endsWith(ext), sample.path);
      const media = await app.fetch(sample.media_url);
      await media.body?.cancel();
      assertStringIncludes(media.headers.get("content-type")!, `${kind}/`);
    }

    const refused: [File, string][] = [
      [isoFile("a.m4a", "M4A ", "isom"), "is sound"],
      [isoFile("a.heic", "heic", "mif1"), "convert it to JPEG or PNG"],
      [isoFile("b.heic", "mif1", "heic"), "convert it to JPEG or PNG"],
      [new File([], "empty.png"), "not an image or a video"],
      [new File(["not a picture"], "text.png"), "not an image or a video"],
    ];
    for (const [file, why] of refused) {
      const response = await upload(app, hash, file);
      assertEquals(response.status, 400, file.name);
      const { error } = await response.json() as { error: { message: string } };
      assertStringIncludes(error.message, why);
    }
    assertEquals(
      (await app.json<ModelDetail>(`/api/models/${hash}`)).samples.length,
      kept.length,
    );
  });
});

Deno.test("one file dropped several times at once is one sample, and no strays", async () => {
  await withSamples(async ({ app, hashes }) => {
    const hash = hashes.get(LORA)!;
    const responses = await Promise.all(
      [1, 2, 3, 4].map(() => upload(app, hash, pngFile("a.png"))),
    );
    assertEquals(
      responses.map((response) => response.status).sort(),
      [200, 200, 200, 201],
    );
    const samples = await Promise.all(
      responses.map((response) => response.json() as Promise<SampleView>),
    );
    assertEquals(new Set(samples.map((sample) => sample.id)).size, 1);
    const files = [...Deno.readDirSync(join(app.paths.samples, hash))];
    assertEquals(files.length, 2, "the picture and its sidecar");
  });
});

Deno.test("what is not media, and what has no model, are refused", async () => {
  await withSamples(async ({ app, hashes }) => {
    const hash = hashes.get(LORA)!;

    const text = new File([new TextEncoder().encode("not an image")], "a.txt", {
      type: "text/plain",
    });
    const refused = await upload(app, hash, text);
    assertEquals(refused.status, 400);
    assertStringIncludes(
      (await refused.json() as { error: { message: string } }).error.message,
      "not an image or a video",
    );

    const unknown = await upload(app, "f".repeat(64), pngFile("a.png"));
    assertEquals(unknown.status, 404);
    await unknown.body?.cancel();

    // The Civitai form is Phase 3 and says so rather than doing nothing.
    const civitai = await app.fetch(`/api/models/${hash}/samples`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ civitai_url: "https://civitai.com/images/1" }),
    });
    assertEquals(civitai.status, 501);
    assertEquals(
      (await civitai.json() as { error: { code: string } }).error.code,
      "not_implemented",
    );
  });
});

Deno.test("promoting an output hard-links one file to every model", async () => {
  await withSamples(async ({ app, hashes }) => {
    const checkpoint = hashes.get(CHECKPOINT)!;
    const lora = hashes.get(LORA)!;
    const job = await app.json<JobRow>("/api/jobs", {
      method: "POST",
      body: JSON.stringify({
        workflow_id: "sd15",
        params: { prompt: "a granite bowl of figs", seed: 11 },
      }),
    });
    await awaitJob(app, job.id);
    const outputId = `${job.id}-0`;
    const outputPath = join(
      app.paths.root,
      (await app.json<{ path: string }>(`/api/outputs/${outputId}`)).path,
    );

    const response = await app.fetch(`/api/outputs/${outputId}/promote`, {
      method: "POST",
      body: JSON.stringify({ model_hashes: [checkpoint, lora] }),
    });
    assertEquals(response.status, 201);
    const { samples } = await response.json() as { samples: SampleView[] };
    assertEquals(samples.length, 2);
    assertEquals(samples.map((sample) => sample.model_hash), [
      checkpoint,
      lora,
    ]);

    // One copy of the bytes, three names for it (§8.3).
    const original = await Deno.stat(outputPath);
    for (const sample of samples) {
      const stat = await Deno.stat(join(app.paths.root, sample.path));
      assertEquals(stat.size, original.size);
      assertEquals(stat.ino, original.ino, "the sample is a hard link");
      assertEquals(sample.reusable, true, "a promotion carries its params");
      assertEquals(sample.params?.seed, 11);
    }

    // The copied sidecar reproduces the generation, and names the file that
    // sits beside it rather than the output's.
    const promoted = parseSidecar(
      await Deno.readTextFile(join(app.paths.root, samples[0]!.sidecar_path)),
    );
    assertEquals(promoted.job_id, job.id);
    assertEquals(promoted.workflow?.id, "sd15");
    assertEquals(promoted.params.seed, 11);
    assert(promoted.api_graph !== null, "the graph came with it");
    assertEquals(promoted.outputs.length, 1);
    assertEquals(promoted.outputs[0]?.file, `${samples[0]!.id}.png`);
    assertEquals(
      promoted.models.find((model) => model.name === CHECKPOINT)?.hash,
      checkpoint,
    );

    // Promoted again: the same samples, not a second copy of each (§8.3).
    const again = await app.json<{ samples: SampleView[] }>(
      `/api/outputs/${outputId}/promote`,
      {
        method: "POST",
        body: JSON.stringify({ model_hashes: [checkpoint, lora] }),
      },
    );
    assertEquals(
      again.samples.map((sample) => sample.id),
      samples.map((sample) => sample.id),
    );

    // Both model pages show it.
    for (const hash of [checkpoint, lora]) {
      const model = await app.json<ModelDetail>(`/api/models/${hash}`);
      assertEquals(model.samples.length, 1);
    }

    // Deleting a sample takes its row and its files, and nothing else.
    const gone = await app.fetch(`/api/samples/${samples[0]!.id}`, {
      method: "DELETE",
    });
    assertEquals(gone.status, 200);
    await assertMissing(join(app.paths.root, samples[0]!.path));
    await assertMissing(join(app.paths.root, samples[0]!.sidecar_path));
    // The output it came from is untouched, bytes and all.
    assertEquals((await Deno.stat(outputPath)).size, original.size);
    assertEquals(
      (await app.fetch(`/api/outputs/${outputId}`)).status,
      200,
    );
    // …and so is the other model's sample.
    assertEquals(
      (await Deno.stat(join(app.paths.root, samples[1]!.path))).size,
      original.size,
    );
    assertEquals(
      (await app.json<ModelDetail>(`/api/models/${checkpoint}`)).samples,
      [],
    );

    assertEquals(
      (await app.fetch(`/api/samples/${samples[0]!.id}`, { method: "DELETE" }))
        .status,
      404,
    );
  }, { comfy: true });
});

Deno.test("a sample can be made the model's thumbnail", async () => {
  await withSamples(async ({ app, hashes }) => {
    const hash = hashes.get(LORA)!;
    const other = hashes.get(CHECKPOINT)!;
    const sample = await (await upload(app, hash, pngFile("a.png")))
      .json() as SampleView;

    const chosen = await app.json<ModelDetail>(`/api/models/${hash}`, {
      method: "PATCH",
      body: JSON.stringify({ thumb_sample_id: sample.id }),
    });
    assertEquals(chosen.thumb_path, sample.path);
    assertEquals(chosen.thumb_url, sample.media_url);
    // The card reads the same thing the page does.
    const listed = await app.json<{ models: ModelDetail[] }>(
      "/api/models?kind=loras",
    );
    assertEquals(listed.models[0]?.thumb_url, sample.media_url);

    // A sample of another model is not this model's to choose.
    const wrong = await app.fetch(`/api/models/${other}`, {
      method: "PATCH",
      body: JSON.stringify({ thumb_sample_id: sample.id }),
    });
    assertEquals(wrong.status, 404);
    await wrong.body?.cancel();

    // Clearing it drops back to whatever `ui.model_thumbnail` asks for —
    // the newest output by default, of which there are none — and then to
    // the other candidate rather than to an empty plate (§8.1). There is a
    // sample here, so that is what it lands on; nothing is *chosen*, so
    // `thumb_path` is still null.
    const cleared = await app.json<ModelDetail>(`/api/models/${hash}`, {
      method: "PATCH",
      body: JSON.stringify({ thumb_sample_id: null }),
    });
    assertEquals(cleared.thumb_path, null);
    assertEquals(cleared.thumb_url, `/api/media/${sample.path}`);

    // Deleting the chosen sample cannot leave the model pointing at nothing.
    await app.json(`/api/models/${hash}`, {
      method: "PATCH",
      body: JSON.stringify({ thumb_sample_id: sample.id }),
    });
    await app.fetch(`/api/samples/${sample.id}`, { method: "DELETE" });
    assertEquals(
      (await app.json<ModelDetail>(`/api/models/${hash}`)).thumb_path,
      null,
    );
  });
});

Deno.test("with no sample, the newest output is the thumbnail", async () => {
  await withSamples(async ({ app, hashes }) => {
    const checkpoint = hashes.get(CHECKPOINT)!;
    const job = await app.json<JobRow>("/api/jobs", {
      method: "POST",
      body: JSON.stringify({
        workflow_id: "sd15",
        params: { prompt: "a granite bowl of figs", seed: 3 },
      }),
    });
    await awaitJob(app, job.id);

    const model = await app.json<ModelDetail>(`/api/models/${checkpoint}`);
    assertEquals(model.thumb_path, null);
    assertEquals(
      model.thumb_url,
      (await app.json<{ media_url: string }>(`/api/outputs/${job.id}-0`))
        .media_url,
      "the fallback is the most recent output (§8.1)",
    );

    // A deleted output stops standing in for the model.
    await app.fetch(`/api/outputs/${job.id}-0`, { method: "DELETE" });
    assertEquals(
      (await app.json<ModelDetail>(`/api/models/${checkpoint}`)).thumb_url,
      null,
    );
  }, { comfy: true });
});

async function awaitJob(
  app: Harness["app"],
  id: string,
): Promise<void> {
  const deadline = Date.now() + 5000;
  let status = "";
  while (!["done", "failed", "cancelled"].includes(status)) {
    if (Date.now() > deadline) {
      throw new Error(`job ${id} was still "${status}" after 5s`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    status = (await app.json<JobRow>(`/api/jobs/${id}`)).status;
  }
  await app.jobs.idle();
}

async function assertMissing(path: string): Promise<void> {
  try {
    await Deno.stat(path);
    throw new Error(`${path} is still there`);
  } catch (error) {
    assert(error instanceof Deno.errors.NotFound, `${path} is still there`);
  }
}
