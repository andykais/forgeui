import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { type TestApp, withTestApp } from "../fixtures/app.ts";
import { writeFakeSafetensors } from "../fixtures/models.ts";
import type { ModelView } from "../../src/models/library.ts";

/**
 * What the workflow picker shows beside each workflow (DESIGN §12): its
 * output count and the models of its family, through `GET /api/workflows`.
 * And the Breeze builds, filed as `breeze-tts` by the folder they are in
 * (§8.1), which is what puts them in that count.
 */

interface Summary {
  id: string;
  family: string | null;
  output_count: number;
  models: { checkpoints: number; loras: number | null } | null;
}

async function withLibrary(body: (app: TestApp) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "forgeui-counts-" });
  try {
    const checkpoints = join(dir, "checkpoints");
    const loras = join(dir, "loras");
    const breeze = join(dir, "breezetts2");
    await writeFakeSafetensors(
      join(checkpoints, "v1-5-pruned-emaonly-fp16.safetensors"),
      { name: "sd15" },
    );
    await writeFakeSafetensors(join(loras, "film-grain.safetensors"), {
      name: "grain",
    });
    // One build, laid out as the pack downloads it (DESIGN-AUDIO §4.4).
    await writeFakeSafetensors(
      join(breeze, "Breeze-TTS-2", "Breeze-TTS-2-int8-hybrid.safetensors"),
      { name: "breeze" },
    );
    await withTestApp(body, {
      comfy: true,
      argv: [
        "--models-dir",
        `checkpoints=${checkpoints}`,
        "--models-dir",
        `loras=${loras}`,
        "--models-dir",
        `breezetts2=${breeze}`,
      ],
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

async function workflows(app: TestApp): Promise<Map<string, Summary>> {
  const body = await app.json<{ workflows: Summary[] }>("/api/workflows");
  return new Map(body.workflows.map((row) => [row.id, row]));
}

Deno.test("a Breeze build is filed as breeze-tts by its folder", async () => {
  await withLibrary(async (app) => {
    await app.models.rescan();
    const { models } = await app.json<{ models: ModelView[] }>(
      "/api/models?class=other",
    );
    const build = models.find((model) =>
      model.filename === "Breeze-TTS-2-int8-hybrid.safetensors"
    );
    assertEquals(build?.family, "breeze-tts");
  });
});

Deno.test("the workflow list carries each workflow's outputs and its family's models", async () => {
  await withLibrary(async (app) => {
    // Hashed as well as scanned: a model's family can only be set once it
    // has a hash to keep it under.
    await app.json("/api/maintenance/rescan-models", { method: "POST" });
    await app.models.idle();
    // Filed by hand, as a header the fake file cannot carry would have.
    const { models } = await app.json<{ models: ModelView[] }>(
      "/api/models?class=lora",
    );
    await app.json(`/api/models/${models[0]!.id}`, {
      method: "PATCH",
      body: JSON.stringify({ family: "sd15" }),
    });

    let rows = await workflows(app);
    // Its build counts as a checkpoint; it takes no LoRAs, so none counted.
    assertEquals(rows.get("breeze-tts-clone")?.models, {
      checkpoints: 1,
      loras: null,
    });
    assertEquals(rows.get("sd15")?.output_count, 0);
    // Frame interpolation runs on any video: no family, so nothing to count.
    assertEquals(rows.get("frame-interpolate")?.models, null);

    const job = await app.json<{ id: string }>("/api/jobs", {
      method: "POST",
      body: JSON.stringify({
        workflow_id: "sd15",
        params: { prompt: "a granite bowl of figs" },
      }),
    });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const row = await app.json<{ status: string }>(`/api/jobs/${job.id}`);
      if (row.status === "done") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await app.jobs.idle();

    rows = await workflows(app);
    assertEquals(rows.get("sd15")?.output_count, 1);
    assertEquals(rows.get("sd15")?.models?.loras, 1);
  });
});
