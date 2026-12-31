import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { decodeBase64 } from "@std/encoding/base64";
import { join } from "@std/path";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { type TestApp, withTestApp } from "../fixtures/app.ts";
import { writeFakeSafetensors } from "../fixtures/models.ts";
import { tinyPng } from "../fixtures/png.ts";
import { ffmpegAvailable } from "../../src/media/audio.ts";
import { withTextChunk } from "../../src/jobs/png.ts";
import { ForgeUi } from "../../src/mcp/forgeui.ts";
import { createBridgeServer } from "../../src/mcp/tools.ts";

/**
 * A model's samples, as the listings count them and as `get_model_samples`
 * shows them (DESIGN-AGENT-LOOP §5.1). Samples are what a LoRA's page says
 * it does; the counts beside `output_count` are what tell a model there is
 * something there worth asking for.
 */

const haveFfmpeg = await ffmpegAvailable();
const LORA = "film-grain-35mm.safetensors";

interface Row {
  id: string;
  name: string;
  filename: string;
  hash: string | null;
  sample_count: number;
  output_count: number;
}

type Block =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

async function callTool(
  app: TestApp,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; content: Block[] }> {
  const handler = createMcpHandler(() =>
    createBridgeServer({
      forge: new ForgeUi({ url: app.url }),
      llm: null,
      freeVram: false,
      progress: false,
      defaultTimeoutMs: 30_000,
    })
  );
  try {
    const response = await handler.fetch(
      new Request("http://bridge/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
    );
    const body = await response.text();
    const data = body.split("\n").find((line) => line.startsWith("data:"));
    assert(data, `no JSON-RPC response in: ${body}`);
    const message = JSON.parse(data.slice("data:".length));
    assert(!message.error, `${name} failed: ${message.error?.message}`);
    return message.result;
  } finally {
    await handler.close();
  }
}

/** One LoRA, hashed, with two samples dropped on its page. */
async function withSamples(
  body: (app: TestApp, lora: Row) => Promise<void>,
  options: { comfy?: boolean } = {},
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "forgeui-mcp-samples-" });
  await writeFakeSafetensors(join(dir, "loras", LORA), { name: "grain" });
  try {
    await withTestApp(async (app) => {
      await app.models.rescan();
      await app.models.idle();
      const { models } = await app.json<{ models: Row[] }>("/api/models");
      const lora = models.find((model) => model.filename === LORA)!;
      assert(lora.hash, "the fixture LoRA is hashed");
      for (const [width, height] of [[640, 400], [300, 600]]) {
        const form = new FormData();
        form.set(
          "file",
          new File([tinyPng({ width, height }) as BlobPart], "sample.png"),
        );
        const response = await app.fetch(`/api/models/${lora.hash}/samples`, {
          method: "POST",
          body: form,
        });
        assertEquals(response.status, 201);
        await response.body?.cancel();
      }
      await body(app, lora);
    }, { ...options, argv: ["--models-dir", `loras=${join(dir, "loras")}`] });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("the model list counts each model's samples beside its outputs", async () => {
  await withSamples(async (app, lora) => {
    const { models } = await app.json<{ models: Row[] }>("/api/models");
    const row = models.find((model) => model.id === lora.id)!;
    assertEquals(row.sample_count, 2);
    assertEquals(row.output_count, 0);
  });
});

Deno.test("list_loras says how many samples and outputs each LoRA has", async () => {
  await withSamples(async (app) => {
    const result = await callTool(app, "list_loras", {});
    const listing = JSON.parse((result.content[0] as { text: string }).text);
    const entry = listing.models.find((model: { name: string }) =>
      model.name.endsWith(LORA)
    );
    assertEquals(entry.sample_count, 2);
    assertEquals(entry.output_count, 0);
  });
});

Deno.test({
  name: "get_model_samples lists a LoRA's samples and shows them small",
  ignore: !haveFfmpeg,
  fn: async () => {
    await withSamples(async (app, lora) => {
      const result = await callTool(app, "get_model_samples", {
        model: lora.name,
        max_edge: 160,
      });
      assert(!result.isError, JSON.stringify(result));
      const listing = JSON.parse((result.content[0] as { text: string }).text);
      assertEquals(listing.sample_count, 2);
      assertEquals(listing.samples.length, 2);
      assertEquals(listing.samples[0].origin, "added as a file");

      // A caption and a picture for each, fitted inside the edge.
      const pictures = result.content.filter((block) => block.type === "image");
      assertEquals(pictures.length, 2);
      for (const picture of pictures) {
        assertEquals(picture.mimeType, "image/jpeg");
        const bytes = decodeBase64(picture.data);
        assertEquals([...bytes.slice(0, 2)], [0xff, 0xd8], "JPEG magic");
      }
    });
  },
});

Deno.test("get_model_samples finds a model by hash, and can skip the pictures", async () => {
  await withSamples(async (app, lora) => {
    const result = await callTool(app, "get_model_samples", {
      model: lora.hash!,
      previews: 0,
    });
    assert(!result.isError, JSON.stringify(result));
    assertEquals(result.content.length, 1, "the list alone");
    const listing = JSON.parse((result.content[0] as { text: string }).text);
    assertEquals(listing.sample_count, 2);
  });
});

Deno.test("get_model_samples names the tools that list models when it cannot find one", async () => {
  await withSamples(async (app) => {
    const result = await callTool(app, "get_model_samples", {
      model: "no-such-lora.safetensors",
    });
    assert(result.isError);
    assertStringIncludes(
      (result.content[0] as { text: string }).text,
      "list_loras",
    );
  });
});

interface Added {
  model: string;
  added: boolean;
  sample_count: number;
  sample: {
    id: string;
    kind: string;
    origin: string;
    generation: Record<string, unknown> | null;
    path: string;
    media_url: string;
  };
}

const answer = (result: { isError?: boolean; content: Block[] }) => {
  const { text } = result.content[0] as { text: string };
  assert(!result.isError, text);
  return JSON.parse(text) as Added;
};

const refusal = (result: { isError?: boolean; content: Block[] }) => {
  const { text } = result.content[0] as { text: string };
  assert(result.isError, `expected a refusal, got: ${text}`);
  return text;
};

const samplesOf = async (app: TestApp, hash: string) =>
  (await app.json<
    { samples: { id: string; reusable: boolean; params: unknown }[] }
  >(`/api/models/${hash}`)).samples;

Deno.test("add_model_sample puts any picture on the bridge's disk on a model's page", async () => {
  await withSamples(async (app, lora) => {
    const dir = await Deno.makeTempDir();
    try {
      // Someone else's picture, carrying the settings it was made with.
      const file = join(dir, "from-elsewhere.png");
      const bytes = withTextChunk(
        tinyPng({ width: 96, height: 64 }),
        "parameters",
        "a heron in reeds\nSteps: 24, Sampler: Euler a, Seed: 7",
      );
      await Deno.writeFile(file, bytes);

      const first = answer(
        await callTool(app, "add_model_sample", { model: lora.name, file }),
      );
      assertEquals(first.model, lora.name);
      assertEquals(first.added, true);
      assertEquals(first.sample_count, 3);
      assertEquals(first.sample.kind, "image");
      assertEquals(first.sample.origin, "added as a file");
      assertEquals(first.sample.generation?.prompt, "a heron in reeds");
      assertEquals(first.sample.generation?.from, "a1111-infotext");
      // Nothing relative: the file and its URL can both be opened as given.
      assertEquals(await Deno.readFile(first.sample.path), bytes);
      const served = await fetch(first.sample.media_url);
      assertEquals(new Uint8Array(await served.arrayBuffer()), bytes);

      // The model page has it; the same bytes again are the same sample.
      assertEquals((await samplesOf(app, lora.hash!)).length, 3);
      const again = answer(
        await callTool(app, "add_model_sample", { model: lora.hash!, file }),
      );
      assertEquals(again.added, false);
      assertEquals(again.sample.id, first.sample.id);
      assertEquals(again.sample_count, 3);
      assertEquals((await samplesOf(app, lora.hash!)).length, 3);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
});

Deno.test("add_model_sample says what is wrong, and adds nothing", async () => {
  await withSamples(async (app, lora) => {
    const dir = await Deno.makeTempDir();
    try {
      const notes = join(dir, "notes.txt");
      await Deno.writeTextFile(notes, "not a picture");
      const model = lora.name;
      const refused = async (args: Record<string, unknown>) =>
        refusal(await callTool(app, "add_model_sample", args));

      assertStringIncludes(await refused({ model }), "exactly one");
      assertStringIncludes(
        await refused({ model, file: notes, output_id: "x" }),
        "exactly one",
      );
      assertStringIncludes(
        await refused({ model, file: notes }),
        "is not an image or a video",
      );
      assertStringIncludes(
        await refused({ model, file: join(dir, "missing.png") }),
        "cannot read",
      );
      assertStringIncludes(
        await refused({ model: "no-such.safetensors", file: notes }),
        "list_loras",
      );
      assertStringIncludes(
        await refused({ model, output_id: "no-such-output" }),
        "no-such-output",
      );
      assertEquals((await samplesOf(app, lora.hash!)).length, 2);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
});

Deno.test("add_model_sample keeps an output's params, as Save as sample does", async () => {
  await withSamples(async (app, lora) => {
    const round = JSON.parse(
      ((await callTool(app, "generate", {
        jobs: [LORA].map((name) => ({
          workflow_id: "sd15",
          params: {
            prompt: "a granite bowl",
            loras: [{ name, strength: 0.6 }],
          },
        })).concat([{
          workflow_id: "sd15",
          params: { prompt: "a granite bowl", loras: [] },
        }]),
      })).content[0] as { text: string }).text,
    );
    const [output_id, without] = round.jobs.map((
      job: { outputs: { id: string }[] },
    ) => job.outputs[0]!.id);
    const args = { model: lora.name, output_id };
    const first = answer(await callTool(app, "add_model_sample", args));
    assertEquals(first.added, true);
    assertEquals(first.sample.origin, "promoted from an output");
    assertEquals(first.sample.generation?.prompt, "a granite bowl");

    const stored = (await samplesOf(app, lora.hash!)).find((sample) =>
      sample.id === first.sample.id
    );
    assertEquals(stored?.reusable, true);
    const again = answer(await callTool(app, "add_model_sample", args));
    assertEquals(again.added, false);
    assertEquals(again.sample.id, first.sample.id);
    assertEquals(again.sample_count, 3);

    // One the LoRA had no part in says nothing about it, as in the UI.
    const refused = refusal(
      await callTool(app, "add_model_sample", {
        model: lora.name,
        output_id: without,
      }),
    );
    assertStringIncludes(refused, "was not made with");
    assertStringIncludes(refused, "it used ");
    assertEquals((await samplesOf(app, lora.hash!)).length, 3);
  }, { comfy: true });
});

Deno.test("get_model_samples gives an output and a file the same generation fields", async () => {
  await withSamples(async (app, lora) => {
    const dir = await Deno.makeTempDir();
    try {
      const round = JSON.parse(
        ((await callTool(app, "generate", {
          jobs: [{
            workflow_id: "sd15",
            params: {
              prompt: "a granite bowl",
              negative: "blurry",
              seed: 7,
              steps: 12,
              cfg: 5.5,
              size: [640, 512],
              loras: [{ name: LORA, strength: 0.6 }],
            },
          }],
        })).content[0] as { text: string }).text,
      );
      const file = join(dir, "elsewhere.png");
      await Deno.writeFile(
        file,
        withTextChunk(
          tinyPng({ width: 64, height: 51 }),
          "parameters",
          "a granite bowl <lora:grain:0.6>\nNegative prompt: blurry\n" +
            "Steps: 12, Sampler: euler, Scheduler: normal, CFG scale: 5.5, " +
            "Seed: 7, Size: 640x512, Model: base, Model hash: abc, " +
            "Denoising strength: 1",
        ),
      );
      const model = lora.name;
      answer(
        await callTool(app, "add_model_sample", {
          model,
          output_id: round.jobs[0].outputs[0].id,
        }),
      );
      answer(await callTool(app, "add_model_sample", { model, file }));

      interface Listing {
        sample_count: number;
        has_more: boolean;
        samples: {
          id: string;
          origin: string;
          path: string;
          media_url: string;
          generation: Record<string, unknown> | null;
        }[];
      }
      const list = async (args: Record<string, unknown> = {}) =>
        answer(
          await callTool(app, "get_model_samples", {
            model,
            previews: 0,
            ...args,
          }),
        ) as unknown as Listing;

      // The newest `limit`, and whether that was all of them.
      const all = await list();
      assertEquals(all.samples.length, 4);
      assertEquals(all.has_more, false);
      const two = await list({ limit: 2 });
      assertEquals(two.sample_count, 4);
      assertEquals(two.has_more, true);
      assertEquals(two.samples, all.samples.slice(0, 2));
      const rest = await list({ limit: 2, offset: 2 });
      assertEquals(rest.has_more, false);
      assertEquals(rest.samples, all.samples.slice(2));

      const of = (origin: string) =>
        all.samples.filter((sample) => sample.origin === origin);
      const promoted = of("promoted from an output")[0]!;
      const dropped = of("added as a file").find((s) => s.generation)!;
      assert((await Deno.stat(promoted.path)).isFile);
      assert(promoted.media_url.startsWith(app.url));

      const shared = {
        negative_prompt: "blurry",
        seed: 7,
        steps: 12,
        cfg: 5.5,
        sampler: "euler",
        scheduler: "normal",
        denoise: 1,
        width: 640,
        height: 512,
      };
      const { workflow, loras, model_hash: _hash, ...made } = promoted
        .generation!;
      assertEquals(made, {
        ...shared,
        from: "forgeui-sidecar",
        prompt: "a granite bowl",
        model: "v1-5-pruned-emaonly-fp16.safetensors",
      });
      assertEquals((workflow as { id: string }).id, "sd15");
      assertEquals(loras, [{
        name: LORA,
        weight: 0.6,
        hash: lora.hash,
        forgeui_model: lora.name,
      }]);
      assertEquals(dropped.generation, {
        ...shared,
        from: "a1111-infotext",
        prompt: "a granite bowl <lora:grain:0.6>",
        model: "base",
        model_hash: "abc",
        loras: [{ name: "grain", weight: 0.6 }],
      });
      // Nothing recorded says so, rather than leaving the field off.
      assertEquals(
        of("added as a file").filter((s) => s.generation === null).length,
        2,
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }, { comfy: true });
});

Deno.test("get_model_samples returns ten unless asked for more", async () => {
  await withSamples(async (app, lora) => {
    // Nine beside the two there are: one more than it gives by default.
    for (let i = 0; i < 9; i++) {
      const form = new FormData();
      const png = tinyPng({ width: 20 + i, height: 10 });
      form.set("file", new File([png as BlobPart], "sample.png"));
      const response = await app.fetch(`/api/models/${lora.hash}/samples`, {
        method: "POST",
        body: form,
      });
      await response.body?.cancel();
    }
    const list = async (args: Record<string, unknown> = {}) => {
      const listing = answer(
        await callTool(app, "get_model_samples", {
          model: lora.name,
          previews: 0,
          ...args,
        }),
      ) as unknown as {
        sample_count: number;
        has_more: boolean;
        samples: unknown[];
      };
      return [listing.samples.length, listing.sample_count, listing.has_more];
    };
    assertEquals(await list(), [10, 11, true]);
    assertEquals(await list({ limit: 11 }), [11, 11, false]);
    assertEquals(await list({ offset: 10 }), [1, 11, false]);
  });
});

Deno.test("a sample names the library's own models, for an agent to generate with", async () => {
  await withSamples(async (app, lora) => {
    const upload = async (settings: string, width: number) => {
      const png = withTextChunk(
        tinyPng({ width, height: 8 }),
        "parameters",
        settings,
      );
      const form = new FormData();
      form.set("file", new File([png as BlobPart], "sample.png"));
      const response = await app.fetch(`/api/models/${lora.hash}/samples`, {
        method: "POST",
        body: form,
      });
      return await response.json() as {
        generation: { loras: { forgeui_model?: Record<string, unknown> }[] };
      };
    };
    const stem = LORA.replace(/\.safetensors$/, "");
    const { generation } = await upload(
      `a fox <lora:${stem}:0.7> <lora:not-here:1>\nSteps: 9, Seed: 1`,
      21,
    );
    // The page wants somewhere to link to.
    assertEquals(generation.loras.map((entry) => entry.forgeui_model), [{
      id: lora.hash,
      name: lora.name,
      display_name: stem,
      present: true,
      matched_by: "name",
    }, undefined]);

    // An agent wants the name a job takes, and no more than that.
    const list = async () =>
      (answer(
        await callTool(app, "get_model_samples", {
          model: lora.name,
          limit: 1,
          previews: 0,
        }),
      ) as unknown as {
        samples: { generation: { loras: Record<string, unknown>[] } }[];
      }).samples[0]!.generation.loras;
    assertEquals(await list(), [
      {
        name: stem,
        weight: 0.7,
        forgeui_model: lora.name,
        forgeui_model_match: "name",
      },
      { name: "not-here", weight: 1 },
    ]);
  });
});

Deno.test("add_model_sample counts what is there when several arrive at once", async () => {
  await withSamples(async (app, lora) => {
    const dir = await Deno.makeTempDir();
    try {
      const files = [10, 20, 30].map((width) => join(dir, `${width}.png`));
      for (const [i, file] of files.entries()) {
        await Deno.writeFile(file, tinyPng({ width: 10 + i, height: 10 }));
      }
      const results = await Promise.all(files.map(async (file) =>
        answer(
          await callTool(app, "add_model_sample", { model: lora.name, file }),
        )
      ));
      assertEquals(results.map((result) => result.added), [true, true, true]);
      assertEquals(Math.max(...results.map((r) => r.sample_count)), 5);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
});

/**
 * What `forge models` brought back about the LoRA, as an ingested batch: the
 * author's two write-ups, already Markdown (DESIGN-MODEL-IMPORT §5.5).
 */
async function importDescriptions(app: TestApp, lora: Row): Promise<void> {
  const dir = join(app.paths.imports, "fetched", "success", lora.hash!);
  await Deno.mkdir(dir, { recursive: true });
  const source = {
    kind: "civitai",
    label: "Civitai",
    url: "https://civitai.com/models/82098?modelVersionId=87153",
    model_id: 82098,
    model_version_id: 87153,
    fetched_at: "2026-10-01T10:00:00Z",
  };
  await Deno.writeTextFile(
    join(dir, "model.json"),
    JSON.stringify({
      format: 1,
      forgecli_version: "0.1.0",
      created_at: "2026-10-01T10:00:00Z",
      model: {
        sha256: lora.hash,
        filename: LORA,
        kind: "loras",
        display_name: "Film Grain 35mm",
        family: "sdxl",
        tags: [],
        trigger_words: ["filmgrain"],
      },
      source,
      civitai: {
        format: 1,
        source,
        creator: null,
        model: {
          name: "Film Grain 35mm",
          type: "LORA",
          tags: [],
          description_html: "<h2>Overview</h2><p>Grain like Portra 400.</p>",
          description_text: "## Overview\n\nGrain like **Portra 400**.",
        },
        version: {
          name: "v1",
          base_model: "SDXL 1.0",
          description_html: "<p>Use 0.6–0.8.</p>",
          description_text: "Use **0.6–0.8**; trigger with `filmgrain`.",
        },
        trigger_words: ["filmgrain"],
      },
      samples: [],
    }),
  );
  await app.models.rescan();
  await app.models.idle();
}

Deno.test("the LoRA listing says there is a description, and gives it when asked", async () => {
  await withSamples(async (app, lora) => {
    await importDescriptions(app, lora);
    const find = (result: { content: Block[] }) =>
      JSON.parse((result.content[0] as { text: string }).text).models.find(
        (model: { name: string }) => model.name.endsWith(LORA),
      );

    // By default, the short facts — and a hint that there is more.
    const brief = find(await callTool(app, "list_loras", {}));
    assertEquals(brief.trigger_words, ["filmgrain"]);
    assertEquals(brief.base_model, "SDXL 1.0");
    assertEquals(brief.has_description, true);
    assertEquals(brief.description, undefined);

    // Asked for, the Markdown as the model page shows it: the version's
    // notes as `description`, the model's page as `overview`.
    const full = find(
      await callTool(app, "list_loras", { descriptions: true }),
    );
    assertEquals(
      full.description,
      "Use **0.6–0.8**; trigger with `filmgrain`.",
    );
    assertEquals(full.overview, "## Overview\n\nGrain like **Portra 400**.");
    assertEquals(full.has_description, undefined);
  });
});

Deno.test("get_model_samples carries the model's description too", async () => {
  await withSamples(async (app, lora) => {
    await importDescriptions(app, lora);
    const result = await callTool(app, "get_model_samples", {
      model: lora.name,
      previews: 0,
    });
    const listing = JSON.parse((result.content[0] as { text: string }).text);
    assertStringIncludes(listing.description, "0.6–0.8");
    assertStringIncludes(listing.overview, "Portra 400");
    assertEquals(listing.trigger_words, ["filmgrain"]);
  });
});

Deno.test("set_model_summary and set_model_notes write two different fields", async () => {
  await withSamples(async (app, lora) => {
    const summary = await callTool(app, "set_model_summary", {
      model: lora.name,
      text: "Fine 35mm grain for SDXL photographs.",
    });
    assert(!summary.isError, JSON.stringify(summary));
    const afterSummary = JSON.parse(
      (summary.content[0] as { text: string }).text,
    );
    assertEquals(afterSummary.summary, "Fine 35mm grain for SDXL photographs.");
    assertEquals(afterSummary.notes, null);

    // By hash works too, and the notes land in their own field.
    const notes = await callTool(app, "set_model_notes", {
      model: lora.hash!,
      text: "0.6 is the sweet spot; above 0.9 it bleeds into faces.",
    });
    assert(!notes.isError, JSON.stringify(notes));

    // Both are on the listing, beside the name.
    const listing = JSON.parse(
      ((await callTool(app, "list_loras", {})).content[0] as { text: string })
        .text,
    );
    const entry = listing.models.find((model: { name: string }) =>
      model.name.endsWith(LORA)
    );
    assertEquals(entry.summary, "Fine 35mm grain for SDXL photographs.");
    assertEquals(
      entry.notes,
      "0.6 is the sweet spot; above 0.9 it bleeds into faces.",
    );

    // And on the page the owner reads, through the same route.
    const row = await app.json<Row & { summary: string; notes: string }>(
      `/api/models/${lora.hash}`,
    );
    assertEquals(row.summary, "Fine 35mm grain for SDXL photographs.");

    // An empty string clears.
    await callTool(app, "set_model_summary", { model: lora.name, text: "" });
    const cleared = await app.json<{ summary: string | null }>(
      `/api/models/${lora.hash}`,
    );
    assertEquals(cleared.summary, null);
  });
});

Deno.test("a summary longer than two sentences is refused before it is sent", async () => {
  await withSamples(async (app, lora) => {
    const handler = await callToolRaw(app, "set_model_summary", {
      model: lora.name,
      text: "x".repeat(301),
    });
    // The schema says 300; the protocol refuses it as an invalid argument
    // or a tool error, depending on the SDK — either way nothing is written.
    assert(handler.refused, "a 301-character summary must not be accepted");
    const row = await app.json<{ summary: string | null }>(
      `/api/models/${lora.hash}`,
    );
    assertEquals(row.summary, null);
  });
});

Deno.test("editing a model that does not exist names the listing tools", async () => {
  await withSamples(async (app) => {
    const result = await callTool(app, "set_model_notes", {
      model: "no-such.safetensors",
      text: "anything",
    });
    assert(result.isError);
    assertStringIncludes(
      (result.content[0] as { text: string }).text,
      "list_loras",
    );
  });
});

/** A call whose answer may be a protocol error rather than a result. */
async function callToolRaw(
  app: TestApp,
  name: string,
  args: Record<string, unknown>,
): Promise<{ refused: boolean }> {
  const handler = createMcpHandler(() =>
    createBridgeServer({
      forge: new ForgeUi({ url: app.url }),
      llm: null,
      freeVram: false,
      progress: false,
      defaultTimeoutMs: 30_000,
    })
  );
  try {
    const response = await handler.fetch(
      new Request("http://bridge/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
    );
    const body = await response.text();
    const data = body.split("\n").find((line) => line.startsWith("data:"));
    if (!data) return { refused: true };
    const message = JSON.parse(data.slice("data:".length));
    return { refused: Boolean(message.error || message.result?.isError) };
  } finally {
    await handler.close();
  }
}
