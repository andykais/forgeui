import { assertEquals, assertStringIncludes } from "@std/assert";
import { type TestApp, withTestApp } from "../fixtures/app.ts";
import type { ApiGraph } from "../../src/workflows/types.ts";

/**
 * `moss-image-layout` and the `boxes` param (DESIGN §4.3.1), through
 * `POST /api/jobs`: the boxes a job names reach the graph as the element
 * JSON `CreateBoundingBoxes` reads, and the character numbers reach the
 * layout node.
 */

interface JobResponse {
  id: string;
  status: string;
  params: Record<string, unknown>;
  api_graph: ApiGraph;
}

/** Node ids in the bundled graph. */
const ELEMENTS = "7";
const LAYOUT = "9";

async function submit(app: TestApp, params: Record<string, unknown>) {
  return await app.fetch("/api/jobs", {
    method: "POST",
    body: JSON.stringify({ workflow_id: "moss-image-layout", params }),
  });
}

const title = {
  type: "text",
  bbox: [40, 0, 300, 1000],
  text: "MOSS",
  desc: "huge serif capitals",
};
const knight = {
  type: "obj",
  bbox: [300, 150, 1000, 850],
  desc: "a kneeling knight",
  character: true,
};

Deno.test("a layout job carries its boxes into the graph and the sidecar params", async () => {
  await withTestApp(async (app) => {
    const response = await submit(app, {
      prompt: "a dark fantasy poster",
      boxes: [title, knight],
    });
    assertEquals(response.status, 201, await response.clone().text());
    const job = await response.json() as JobResponse;

    assertEquals(JSON.parse(job.api_graph[ELEMENTS]!.inputs.value as string), [
      {
        type: "text",
        bbox: [40, 0, 300, 1000],
        desc: "huge serif capitals",
        text: "MOSS",
      },
      { type: "obj", bbox: [300, 150, 1000, 850], desc: "a kneeling knight" },
    ]);
    // The knight is the second box: the layout node counts text boxes too.
    assertEquals(job.api_graph[LAYOUT]!.inputs.character_boxes, "2");
    assertEquals(job.api_graph[LAYOUT]!.inputs.prompt, "a dark fantasy poster");
    // What Reuse Parameters fills the editor back in from.
    assertEquals((job.params.boxes as unknown[]).length, 2);
    await app.jobs.idle();
  }, { comfy: true });
});

Deno.test("a layout job with a box out of range is refused with the box named", async () => {
  await withTestApp(async (app) => {
    const response = await submit(app, {
      prompt: "a poster",
      boxes: [title, { ...knight, bbox: [300, 150, 1200, 850] }],
    });
    assertEquals(response.status, 400);
    assertStringIncludes(await response.text(), "box 2");
  });
});

Deno.test("the Poster template fills the layout workflow without problems", async () => {
  await withTestApp(async (app) => {
    const { templates } = await app.json<{
      templates: {
        id: string;
        problems: string[];
        values: { boxes: unknown[] };
      }[];
    }>("/api/templates");
    const poster = templates.find((t) => t.id === "moss-image-layout-poster");
    assertEquals(poster?.problems, []);
    assertEquals(poster?.values.boxes.length, 6);
  });
});
