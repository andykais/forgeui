/**
 * The arithmetic of the `boxes` editor (§4.3.1), kept out of the component
 * so it can be tested without a pointer. A `bbox` is `[top, left, bottom,
 * right]` on a 0–1000 grid; a point is `[x, y]` on the same grid.
 */

import type { LayoutBox } from "../types.ts";

export const BOX_GRID = 1000;
/** `CreateBoundingBoxes` keeps the first five colours. */
export const MAX_PALETTE = 5;
/** Smaller than this on either side is a click, not a box. */
export const MIN_BOX = 15;

type Bbox = LayoutBox["bbox"];

function clamp(value: number): number {
  return Math.max(0, Math.min(BOX_GRID, Math.round(value)));
}

/** A pixel offset inside a `width` × `height` canvas, on the grid. */
export function fromPoint(
  x: number,
  y: number,
  width: number,
  height: number,
): [number, number] {
  if (width <= 0 || height <= 0) return [0, 0];
  return [clamp((x / width) * BOX_GRID), clamp((y / height) * BOX_GRID)];
}

/** The box two corners span, whichever way the drag went. */
export function normalise(a: [number, number], b: [number, number]): Bbox {
  return [
    Math.min(a[1], b[1]),
    Math.min(a[0], b[0]),
    Math.max(a[1], b[1]),
    Math.max(a[0], b[0]),
  ];
}

/** Moved by `dx`, `dy`, stopping at the canvas edge without changing size. */
export function moveBox(bbox: Bbox, dx: number, dy: number): Bbox {
  const [top, left, bottom, right] = bbox;
  const x = Math.max(-left, Math.min(BOX_GRID - right, Math.round(dx)));
  const y = Math.max(-top, Math.min(BOX_GRID - bottom, Math.round(dy)));
  return [top + y, left + x, bottom + y, right + x];
}

/** The bottom-right corner dragged to `to`, never smaller than a box. */
export function resizeBox(bbox: Bbox, to: [number, number]): Bbox {
  const [top, left] = bbox;
  return [
    top,
    left,
    Math.max(top + MIN_BOX, clamp(to[1])),
    Math.max(left + MIN_BOX, clamp(to[0])),
  ];
}

/** Its own first colour if it has one, else what kind of box it is. */
export function boxColor(box: LayoutBox): string {
  const first = box.color_palette?.[0];
  if (first) return first;
  if (box.type === "text") return "var(--series-2)";
  return box.character ? "var(--ok)" : "var(--accent)";
}

/** What a box says in one line: its words if it has any, else its caption. */
export function boxSummary(box: LayoutBox): string {
  if (box.type === "text" && box.text) {
    return `“${box.text.replace(/\s+/g, " ")}”`;
  }
  return box.desc || (box.type === "text" ? "text" : "object");
}
