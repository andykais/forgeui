import { assertEquals, assertThrows } from "@std/assert";
import {
  characterNumbers,
  elementsJson,
  parseBoxes,
} from "../../src/workflows/boxes.ts";
import { coerceParams, ParamError } from "../../src/workflows/coerce.ts";
import {
  ManifestError,
  validateManifest,
} from "../../src/workflows/manifest.ts";
import { rewriteGraph } from "../../src/workflows/rewrite.ts";
import type { ApiGraph } from "../../src/workflows/types.ts";

/** The layout half of `moss-image-layout`: a string in, a layout node out. */
const graph: ApiGraph = {
  "1": { class_type: "PrimitiveStringMultiline", inputs: { value: "" } },
  "2": { class_type: "PrimitiveInt", inputs: { value: 1024 } },
  "3": { class_type: "PrimitiveInt", inputs: { value: 1024 } },
  "4": {
    class_type: "MOSSImageLayoutPrompt",
    inputs: { prompt: "", character_boxes: "", element: ["1", 0] },
  },
  "5": {
    class_type: "SaveImage",
    inputs: { filename_prefix: "ForgeUI/out", images: ["4", 0] },
  },
};

const boxesParam = {
  key: "boxes",
  label: "Layout",
  type: "boxes",
  size: "size",
  bind: { elements: "1.value", characters: "4.character_boxes" },
};

function build(params: unknown[]) {
  return validateManifest({
    id: "layout",
    name: "Layout",
    family: null,
    kind: "image",
    category: null,
    description: null,
    params,
    outputs: [{ node: "5", kind: "image" }],
  }, { graph });
}

const sizeParam = {
  key: "size",
  type: "size",
  default: [1024, 1024],
  bind: { w: "2.value", h: "3.value" },
};

const knight = {
  type: "obj",
  bbox: [180, 140, 1000, 900],
  desc: "a knight, kneeling",
  character: true,
};
const title = {
  type: "text",
  bbox: [55, 0, 380, 1000],
  text: "MOSS",
  desc: "huge cream serif capitals",
  color_palette: ["#F0E6D2"],
};

Deno.test("boxes: a layout comes back in one canonical form", () => {
  assertEquals(
    parseBoxes([title, knight, { type: "obj", bbox: [0, 0, 10, 10] }]),
    [
      {
        type: "text",
        bbox: [55, 0, 380, 1000],
        desc: "huge cream serif capitals",
        text: "MOSS",
        color_palette: ["#f0e6d2"],
      },
      {
        type: "obj",
        bbox: [180, 140, 1000, 900],
        desc: "a knight, kneeling",
        character: true,
      },
      // A caption left out is an empty one, not a missing key.
      { type: "obj", bbox: [0, 0, 10, 10], desc: "" },
    ],
  );
  // An agent that serialised the list is read the same.
  assertEquals(parseBoxes(JSON.stringify([knight])), parseBoxes([knight]));
  assertEquals(parseBoxes(""), []);
  assertEquals(parseBoxes(null), []);
});

Deno.test("boxes: a box is refused, not repaired, with what it takes", () => {
  const refused = (value: unknown, message: string) =>
    assertThrows(() => parseBoxes(value), Error, message);
  refused({ type: "obj" }, "expected a list of boxes");
  refused([{ ...knight, colour: "red" }], 'box 1 has no "colour"');
  refused([{ ...knight, type: "person" }], 'type is "obj" or "text"');
  refused([{ ...knight, bbox: [0, 0, 10] }], "four numbers");
  refused([{ ...knight, bbox: [0, 0, 10, 1200] }], "outside 0–1000");
  // Upside down is not silently flipped: it is a box nobody drew.
  refused([{ ...knight, bbox: [500, 0, 100, 10] }], "top above bottom");
  refused([{ ...title, color_palette: ["red"] }], '"#rrggbb"');
  refused(
    [{ ...title, color_palette: Array(6).fill("#000000") }],
    "at most 5",
  );
  refused("[not json", "as JSON");
});

Deno.test("boxes: character is only an object's, and text only a text box's", () => {
  assertEquals(
    parseBoxes([{ ...title, character: true }, { ...knight, text: "x" }]),
    [
      {
        type: "text",
        bbox: [55, 0, 380, 1000],
        desc: "huge cream serif capitals",
        text: "MOSS",
        color_palette: ["#f0e6d2"],
      },
      {
        type: "obj",
        bbox: [180, 140, 1000, 900],
        desc: "a knight, kneeling",
        character: true,
      },
    ],
  );
});

Deno.test("boxes: the element JSON drops character, and the numbers count every box", () => {
  const boxes = parseBoxes([title, knight, { ...knight, character: false }]);
  assertEquals(JSON.parse(elementsJson(boxes)), [
    {
      type: "text",
      bbox: [55, 0, 380, 1000],
      desc: "huge cream serif capitals",
      text: "MOSS",
      color_palette: ["#f0e6d2"],
    },
    { type: "obj", bbox: [180, 140, 1000, 900], desc: "a knight, kneeling" },
    { type: "obj", bbox: [180, 140, 1000, 900], desc: "a knight, kneeling" },
  ]);
  // The knight is the second box, text boxes counted too.
  assertEquals(characterNumbers(boxes), "2");
  assertEquals(elementsJson([]), "");
  assertEquals(characterNumbers([]), "");
});

Deno.test("boxes: the manifest checks both binds, the size it follows, and its default", () => {
  const manifest = build([sizeParam, boxesParam]);
  assertEquals(manifest.params[1], {
    key: "boxes",
    label: "Layout",
    type: "boxes",
    size: "size",
    bind: { elements: "1.value", characters: "4.character_boxes" },
  });
  assertThrows(
    () => build([{ ...boxesParam, bind: { elements: "9.value" } }]),
    ManifestError,
    "9",
  );
  assertThrows(
    () => build([boxesParam]),
    ManifestError,
    'size: no param "size"',
  );
  assertThrows(
    () =>
      build([
        { key: "size", type: "text", bind: "4.prompt" },
        boxesParam,
      ]),
    ManifestError,
    "the canvas takes its shape from a size",
  );
  assertThrows(
    () => build([sizeParam, { ...boxesParam, default: [{ type: "obj" }] }]),
    ManifestError,
    "default: box 1",
  );
});

Deno.test("boxes: a job's layout is checked, and lands in both inputs", () => {
  const manifest = build([sizeParam, boxesParam]);
  assertThrows(
    () => coerceParams(manifest, { boxes: [{ ...knight, bbox: [1, 2, 3] }] }),
    ParamError,
    "boxes: box 1",
  );
  const { values } = coerceParams(manifest, { boxes: [title, knight] });
  const { graph: out } = rewriteGraph({
    manifest,
    graph,
    params: values,
    jobId: "01TEST",
  });
  assertEquals(JSON.parse(out["1"]!.inputs.value as string).length, 2);
  assertEquals(out["4"]!.inputs.character_boxes, "2");

  // No boxes is a plain prompt: nothing for the canvas, no characters.
  const empty = coerceParams(manifest, {}).values;
  assertEquals(empty.boxes, []);
  const { graph: plain } = rewriteGraph({
    manifest,
    graph,
    params: empty,
    jobId: "01TEST",
  });
  assertEquals(plain["1"]!.inputs.value, "");
  assertEquals(plain["4"]!.inputs.character_boxes, "");
});
