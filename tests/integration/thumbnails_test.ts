import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { startTestApp, type TestApp, withTestApp } from "../fixtures/app.ts";
import { writeTinyPng } from "../fixtures/png.ts";
import { tinyWav } from "../fixtures/wav.ts";
import { buildSidecar, serializeSidecar } from "../../src/jobs/sidecar.ts";
import { ffmpegAvailable } from "../../src/media/audio.ts";
import {
  migrateThumbnails,
  THUMB_EDGE,
  THUMBNAIL_MIGRATION,
  thumbnailPath,
} from "../../src/media/thumbnail.ts";
import {
  fileMigrationDone,
  forgetFileMigration,
  markFileMigrationDone,
  mediaPathsForThumbnails,
} from "../../src/db/queries.ts";
import type { Database } from "../../src/db/sqlite.ts";
import type { DataPaths } from "../../src/config/paths.ts";

/**
 * Thumbnails (§3.2, §12 `GET /api/thumbnails/*`): a 500px WebP of every
 * image and video, drawn at completion, for a new sample, and once for
 * everything older by the boot migration — never on request — and cached by
 * the browser for good.
 *
 * Drawing is ffmpeg's job, so what needs a drawing skips itself on a machine
 * without it, the way the audio tests do. The refusals do not.
 */

const haveFfmpeg = await ffmpegAvailable();

async function dimensions(path: string): Promise<[number, number]> {
  const { stdout } = await new Deno.Command("ffprobe", {
    args: [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height",
      "-of",
      "csv=p=0",
      path,
    ],
    stdout: "piped",
    stderr: "null",
  }).output();
  const [width, height] = new TextDecoder().decode(stdout).trim().split(",")
    .map(Number);
  return [width!, height!];
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * A picture, a clip and a take, filed as completion would have and picked up
 * by reindex — which writes no thumbnails, so these start without one, like
 * every output from before thumbnails existed.
 */
async function importOutputs(app: TestApp): Promise<{
  image: string;
  video: string;
  audio: string;
}> {
  const dir = join(app.paths.outputs, "2026", "03", "04");
  await Deno.mkdir(dir, { recursive: true });
  const files = {
    image: { id: "01JTHUMBIMAGE000000000000", ext: "png" },
    video: { id: "01JTHUMBVIDEO000000000000", ext: "mp4" },
    audio: { id: "01JTHUMBAUDIO000000000000", ext: "wav" },
  } as const;
  await writeTinyPng(join(dir, `${files.image.id}-0.png`), {
    width: 1200,
    height: 800,
  });
  await Deno.writeFile(join(dir, `${files.audio.id}-0.wav`), tinyWav());
  const { code } = await new Deno.Command("ffmpeg", {
    args: [
      "-nostdin",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=1280x720:rate=12:duration=1",
      "-pix_fmt",
      "yuv420p",
      join(dir, `${files.video.id}-0.mp4`),
    ],
  }).output();
  assertEquals(code, 0, "ffmpeg could not make the fixture clip");

  for (const [kind, { id, ext }] of Object.entries(files)) {
    const sidecar = buildSidecar({
      job_id: id,
      created_at: "2026-03-04T05:06:07Z",
      workflow: {
        id: "krea2",
        name: "Flux Krea 2",
        hash: "sha256:deadbeef",
        family: "flux",
        kind: kind as "image" | "video" | "audio",
      },
      params: { prompt: `a ${kind}`, seed: 1 },
      models: [],
      api_graph: { "9": { class_type: "SaveImage", inputs: {} } },
      outputs: [{
        file: `${id}-0.${ext}`,
        kind: kind as "image" | "video" | "audio",
      }],
      timing: { total_ms: 1, nodes: { "9": 1 } },
    });
    await Deno.writeTextFile(
      join(dir, `${id}.json`),
      serializeSidecar(sidecar),
    );
  }
  await app.json("/api/maintenance/reindex", { method: "POST" });
  const path = (id: string, ext: string) => `outputs/2026/03/04/${id}-0.${ext}`;
  return {
    image: path(files.image.id, files.image.ext),
    video: path(files.video.id, files.video.ext),
    audio: path(files.audio.id, files.audio.ext),
  };
}

Deno.test("a thumbnail lives under thumbnails/ at the media's stored path", () => {
  const paths = {
    outputs: "/elsewhere/outputs",
    inputs: "/data/inputs",
    samples: "/data/samples",
    thumbnails: "/data/thumbnails",
  } as Parameters<typeof thumbnailPath>[0];
  // Keyed by the stored path, not the disk: `outputs.dir` moving the outputs
  // to another disk leaves every thumbnail valid.
  assertEquals(
    thumbnailPath(paths, "outputs/2026/03/04/01J-0.png"),
    "/data/thumbnails/outputs/2026/03/04/01J-0.png.webp",
  );
  assertEquals(
    thumbnailPath(paths, "samples/abc/01J.mp4"),
    "/data/thumbnails/samples/abc/01J.mp4.webp",
  );
});

Deno.test("the thumbnail route refuses what the media route refuses", async () => {
  await withTestApp(async (app) => {
    for (
      const path of [
        "/api/thumbnails/config.yaml",
        "/api/thumbnails/outputs/../config.yaml",
        "/api/thumbnails/outputs/%2e%2e/config.yaml",
      ]
    ) {
      const refused = await app.fetch(path);
      assertEquals(refused.status, 400, path);
      await refused.body?.cancel();
    }
    const missing = await app.fetch(
      "/api/thumbnails/outputs/2026/01/01/nope.png",
    );
    assertEquals(missing.status, 404);
    // Not cached: the client falls back to the media, and asks again later.
    assertEquals(missing.headers.get("cache-control"), "no-store");
    await missing.body?.cancel();
  });
});

/** The migration as boot runs it, against this app's database. */
function migrate(db: Database, paths: DataPaths) {
  return migrateThumbnails({
    paths,
    stored: mediaPathsForThumbnails(db),
    isDone: () => fileMigrationDone(db, THUMBNAIL_MIGRATION),
    markDone: () => markFileMigrationDone(db, THUMBNAIL_MIGRATION, Date.now()),
  });
}

Deno.test({
  name:
    "the route never draws: a thumbnail the migration has not made is a 404",
  ignore: !haveFfmpeg,
  fn: async () => {
    await withTestApp(async (app) => {
      const { image } = await importOutputs(app);
      const response = await app.fetch(`/api/thumbnails/${image}`);
      assertEquals(response.status, 404);
      await response.body?.cancel();
      assert(!await exists(thumbnailPath(app.paths, image)));
    });
  },
});

Deno.test({
  name: "the migration draws a 500px WebP for every image and video, once",
  ignore: !haveFfmpeg,
  fn: async () => {
    await withTestApp(async (app) => {
      const { image, video, audio } = await importOutputs(app);
      // Reindex asks the next boot to check again; boot already marked a
      // fresh install done with nothing to draw.
      assert(!fileMigrationDone(app.db, THUMBNAIL_MIGRATION));

      const first = await migrate(app.db, app.paths);
      assertEquals(
        { ran: first.ran, total: first.total, drawn: first.drawn },
        { ran: true, total: 2, drawn: 2 },
      );
      assertEquals(first.failed, []);
      assert(fileMigrationDone(app.db, THUMBNAIL_MIGRATION));
      assertEquals(
        await dimensions(thumbnailPath(app.paths, image)),
        [THUMB_EDGE, 333],
      );
      // A video is its first frame.
      assertEquals(
        await dimensions(thumbnailPath(app.paths, video)),
        [THUMB_EDGE, 281],
      );
      // Sound's picture is the waveform (§2.2).
      assert(!await exists(thumbnailPath(app.paths, audio)));

      // Recorded, so it does not run again — not even a stat per file.
      await Deno.remove(thumbnailPath(app.paths, image));
      const again = await migrate(app.db, app.paths);
      assertEquals(again.ran, false);
      assert(!await exists(thumbnailPath(app.paths, image)));

      // Forgotten, it walks again and draws only what is missing.
      forgetFileMigration(app.db, THUMBNAIL_MIGRATION);
      const third = await migrate(app.db, app.paths);
      assertEquals({ drawn: third.drawn, skipped: third.skipped }, {
        drawn: 1,
        skipped: 1,
      });
    });
  },
});

Deno.test({
  name: "a file ffmpeg cannot read is logged, and does not stop the migration",
  ignore: !haveFfmpeg,
  fn: async () => {
    await withTestApp(async (app) => {
      const { image, video } = await importOutputs(app);
      await Deno.writeTextFile(
        join(app.paths.outputs, image.slice("outputs/".length)),
        "not a picture",
      );
      const result = await migrate(app.db, app.paths);
      assertEquals(result.failed, [image]);
      assertEquals(result.drawn, 1);
      assert(await exists(thumbnailPath(app.paths, video)));
      assert(fileMigrationDone(app.db, THUMBNAIL_MIGRATION));
    });
  },
});

Deno.test({
  name: "boot runs the migration before the server answers",
  ignore: !haveFfmpeg,
  fn: async () => {
    const dataDir = await Deno.makeTempDir({ prefix: "forgeui-thumbs-" });
    let image = "";
    const first = await startTestApp({ dataDir });
    try {
      image = (await importOutputs(first)).image;
    } finally {
      await first.shutdown();
    }
    const second = await startTestApp({ dataDir });
    try {
      assert(fileMigrationDone(second.db, THUMBNAIL_MIGRATION));
      const response = await second.fetch(`/api/thumbnails/${image}?v=0.1.0`);
      assertEquals(response.status, 200);
      assertEquals(response.headers.get("content-type"), "image/webp");
      assertEquals(
        response.headers.get("cache-control"),
        "private, max-age=31536000, immutable",
      );
      const bytes = new Uint8Array(await response.arrayBuffer());
      // RIFF....WEBP
      assertEquals(new TextDecoder().decode(bytes.slice(8, 12)), "WEBP");
    } finally {
      await second.dispose();
    }
  },
});

Deno.test({
  name: "a finished job's outputs have their thumbnails, which go when they do",
  ignore: !haveFfmpeg,
  fn: async () => {
    await withTestApp(async (app) => {
      app.outputs.undoWindowMs = 50;
      const job = await app.json<{ id: string }>("/api/jobs", {
        method: "POST",
        body: JSON.stringify({
          workflow_id: "krea2",
          params: { prompt: "a granite bowl of figs" },
        }),
      });
      const deadline = Date.now() + 5000;
      let status = "queued";
      while (!["done", "error", "cancelled"].includes(status)) {
        if (Date.now() > deadline) throw new Error(`job ${job.id} stuck`);
        await new Promise((resolve) => setTimeout(resolve, 10));
        status = (await app.json<{ status: string }>(`/api/jobs/${job.id}`))
          .status;
      }
      await app.jobs.idle();
      assertEquals(status, "done");

      const id = `${job.id}-0`;
      const { path } = await app.json<{ path: string }>(`/api/outputs/${id}`);
      const file = thumbnailPath(app.paths, path);
      assert(await exists(file), "completion draws the thumbnail");

      await app.fetch(`/api/outputs/${id}`, { method: "DELETE" });
      const gone = Date.now() + 3000;
      while (await exists(file)) {
        if (Date.now() > gone) throw new Error(`${file} was not removed`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }, { comfy: true });
  },
});
