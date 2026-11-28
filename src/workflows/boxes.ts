/**
 * The `boxes` param's value (§4.3.1): read, checked, and written into the
 * two inputs it binds.
 *
 * A box is `{type, bbox, desc, text?, color_palette?, character?}` with
 * `bbox` as `[top, left, bottom, right]` on a 0–1000 grid — the element
 * shape `CreateBoundingBoxes` reads on its `bboxes` input, plus `character`,
 * which goes to `MOSSImageLayoutPrompt.character_boxes` instead.
 */

import type { LayoutBox } from "./types.ts";

/** The grid a `bbox` is measured on. */
export const BOX_GRID = 1000;
/** `CreateBoundingBoxes` keeps the first five colours of a palette. */
export const MAX_PALETTE = 5;

const BOX_KEYS = ["type", "bbox", "desc", "text", "color_palette", "character"];
const HEX = /^#[0-9a-fA-F]{6}$/;

export class BoxesError extends Error {
  override readonly name = "BoxesError";
}

function kind(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "a list";
  return typeof value;
}

/**
 * Check a submitted layout and return it in its one canonical form. Refuses
 * rather than repairs (§4.3): a box nudged into range is a layout the
 * submitter did not draw. A JSON string of the same list is read first, for
 * an agent that serialised it.
 */
export function parseBoxes(value: unknown): LayoutBox[] {
  let raw = value;
  if (typeof raw === "string") {
    if (raw.trim() === "") return [];
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new BoxesError("expected a list of boxes, or that list as JSON");
    }
  }
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new BoxesError(`expected a list of boxes, got ${kind(raw)}`);
  }
  return raw.map((box, i) => parseBox(box, i + 1));
}

function parseBox(value: unknown, n: number): LayoutBox {
  const at = `box ${n}`;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new BoxesError(`${at} must be an object`);
  }
  const box = value as Record<string, unknown>;
  const unknown = Object.keys(box).filter((key) => !BOX_KEYS.includes(key));
  if (unknown.length > 0) {
    throw new BoxesError(
      `${at} has no ${unknown.map((key) => `"${key}"`).join(", ")}; ` +
        `a box takes ${BOX_KEYS.join(", ")}`,
    );
  }
  if (box.type !== "obj" && box.type !== "text") {
    throw new BoxesError(`${at}: type is "obj" or "text"`);
  }
  const bbox = box.bbox;
  if (
    !Array.isArray(bbox) || bbox.length !== 4 ||
    !bbox.every((v) => typeof v === "number" && Number.isFinite(v))
  ) {
    throw new BoxesError(
      `${at}: bbox is [top, left, bottom, right], four numbers 0–${BOX_GRID}`,
    );
  }
  const [top, left, bottom, right] = bbox.map((v) => Math.round(v)) as [
    number,
    number,
    number,
    number,
  ];
  if ([top, left, bottom, right].some((v) => v < 0 || v > BOX_GRID)) {
    throw new BoxesError(
      `${at}: bbox ${JSON.stringify(bbox)} is outside 0–${BOX_GRID}`,
    );
  }
  if (top >= bottom || left >= right) {
    throw new BoxesError(
      `${at}: bbox is [top, left, bottom, right], with top above bottom ` +
        `and left of right; got ${JSON.stringify(bbox)}`,
    );
  }
  if (box.desc !== undefined && typeof box.desc !== "string") {
    throw new BoxesError(`${at}: desc is the caption, a string`);
  }
  if (box.text !== undefined && typeof box.text !== "string") {
    throw new BoxesError(`${at}: text is the words to render, a string`);
  }
  if (box.character !== undefined && typeof box.character !== "boolean") {
    throw new BoxesError(`${at}: character is true or false`);
  }
  let palette: string[] | undefined;
  if (box.color_palette !== undefined) {
    if (
      !Array.isArray(box.color_palette) ||
      !box.color_palette.every((c) => typeof c === "string" && HEX.test(c))
    ) {
      throw new BoxesError(`${at}: color_palette is a list of "#rrggbb"`);
    }
    if (box.color_palette.length > MAX_PALETTE) {
      throw new BoxesError(
        `${at}: color_palette holds at most ${MAX_PALETTE} colours`,
      );
    }
    palette = (box.color_palette as string[]).map((c) => c.toLowerCase());
  }
  const out: LayoutBox = {
    type: box.type,
    bbox: [top, left, bottom, right],
    desc: (box.desc as string | undefined) ?? "",
  };
  if (box.type === "text") out.text = (box.text as string | undefined) ?? "";
  if (palette && palette.length > 0) out.color_palette = palette;
  if (box.type === "obj" && box.character === true) out.character = true;
  return out;
}

/**
 * The element JSON `CreateBoundingBoxes` reads on `bboxes`: every box but
 * its `character` flag. No boxes is `""`, which it reads as none.
 */
export function elementsJson(boxes: readonly LayoutBox[]): string {
  if (boxes.length === 0) return "";
  return JSON.stringify(
    boxes.map(({ character: _character, ...element }) => element),
  );
}

/**
 * `"1, 3"`: which boxes are characters, counted from 1 over every box, as
 * `MOSSImageLayoutPrompt` counts them.
 */
export function characterNumbers(boxes: readonly LayoutBox[]): string {
  return boxes
    .flatMap((box, i) => (box.character ? [String(i + 1)] : []))
    .join(", ");
}
