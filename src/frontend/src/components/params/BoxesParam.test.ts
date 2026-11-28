import { beforeAll, describe, expect, test, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import BoxesParam from "./BoxesParam.svelte";
import type { LayoutBox, Param } from "../../types.ts";
import { fromPoint, moveBox, normalise, resizeBox } from "../../lib/boxes.ts";

/**
 * The `boxes` editor (§4.3.1): the grid arithmetic, and drawing, editing,
 * reordering and deleting boxes through the component.
 */

const param: Param = {
  key: "boxes",
  label: "Layout",
  type: "boxes",
  size: "size",
  bind: { elements: "7.value", characters: "9.character_boxes" },
};

/** The canvas is 400 × 400 px, so a pixel is 2.5 grid units. */
const SIDE = 400;

beforeAll(() => {
  // jsdom lays nothing out and has no pointer events or capture.
  if (!("PointerEvent" in window)) {
    class PointerEvent extends MouseEvent {
      pointerId: number;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
      }
    }
    Object.assign(window, { PointerEvent });
  }
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: SIDE,
    bottom: SIDE,
    width: SIDE,
    height: SIDE,
    toJSON: () => ({}),
  });
});

function mount(value: LayoutBox[] = []) {
  const onchange = vi.fn<(boxes: LayoutBox[]) => void>();
  const view = render(BoxesParam, {
    props: { param, value, aspect: [1024, 1024], onchange },
  });
  return { ...view, onchange };
}

const knight: LayoutBox = {
  type: "obj",
  bbox: [300, 150, 1000, 850],
  desc: "a kneeling knight",
};
const title: LayoutBox = {
  type: "text",
  bbox: [40, 0, 300, 1000],
  text: "MOSS",
  desc: "huge serif capitals",
};

describe("box arithmetic", () => {
  test("a pointer lands on the 0–1000 grid, clamped to the canvas", () => {
    expect(fromPoint(100, 300, 400, 400)).toEqual([250, 750]);
    expect(fromPoint(-20, 900, 400, 400)).toEqual([0, 1000]);
  });

  test("a drag spans the same box whichever way it went", () => {
    expect(normalise([600, 700], [100, 200])).toEqual([200, 100, 700, 600]);
  });

  test("a moved box stops at the edge without shrinking", () => {
    expect(moveBox([100, 100, 300, 400], 800, -500)).toEqual([0, 700, 200, 1000]);
  });

  test("a resized box never turns inside out", () => {
    expect(resizeBox([100, 100, 300, 400], [50, 50])).toEqual([100, 100, 115, 115]);
  });
});

describe("BoxesParam", () => {
  test("an empty layout says how to start", () => {
    mount();
    expect(screen.getByText("Drag to draw a box")).toBeTruthy();
  });

  test("dragging on the canvas draws a box", async () => {
    const { onchange, container } = mount();
    const canvas = container.querySelector("[data-boxes-canvas]")!;
    await fireEvent.pointerDown(canvas, { clientX: 40, clientY: 80, button: 0 });
    await fireEvent.pointerMove(canvas, { clientX: 200, clientY: 280 });
    await fireEvent.pointerUp(canvas, { clientX: 200, clientY: 280 });
    expect(onchange).toHaveBeenCalledWith([
      { type: "obj", bbox: [200, 100, 700, 500], desc: "" },
    ]);
  });

  test("a click on empty canvas draws nothing", async () => {
    const { onchange, container } = mount();
    const canvas = container.querySelector("[data-boxes-canvas]")!;
    await fireEvent.pointerDown(canvas, { clientX: 40, clientY: 80, button: 0 });
    await fireEvent.pointerUp(canvas, { clientX: 41, clientY: 80 });
    expect(onchange).not.toHaveBeenCalled();
  });

  test("dragging a box moves it", async () => {
    const { onchange, container } = mount([title]);
    const box = container.querySelector('[data-box="1"]')!;
    const canvas = container.querySelector("[data-boxes-canvas]")!;
    await fireEvent.pointerDown(box, { clientX: 100, clientY: 40, button: 0 });
    await fireEvent.pointerMove(canvas, { clientX: 100, clientY: 140 });
    await fireEvent.pointerUp(canvas, { clientX: 100, clientY: 140 });
    expect(onchange).toHaveBeenCalledWith([{ ...title, bbox: [290, 0, 550, 1000] }]);
  });

  test("a selected box edits its caption, type and character flag", async () => {
    const { onchange, rerender } = mount([knight]);
    await fireEvent.click(screen.getByRole("option", { name: /1/ }));
    await fireEvent.input(screen.getByLabelText("Box caption"), {
      target: { value: "a knight in mossy armour" },
    });
    expect(onchange).toHaveBeenLastCalledWith([
      { ...knight, desc: "a knight in mossy armour" },
    ]);

    await fireEvent.click(screen.getByLabelText("Character"));
    expect(onchange).toHaveBeenLastCalledWith([{ ...knight, character: true }]);

    // Turning it into a text box drops the character flag and asks for words.
    await rerender({ value: [{ ...knight, character: true }] });
    await fireEvent.click(screen.getByRole("radio", { name: "Text" }));
    expect(onchange).toHaveBeenLastCalledWith([{ ...knight, type: "text", text: "" }]);
  });

  test("boxes reorder and delete, and the numbers follow", async () => {
    const { onchange, rerender } = mount([title, knight]);
    await fireEvent.click(screen.getByRole("option", { name: /2/ }));
    await fireEvent.click(screen.getByLabelText("Move box earlier"));
    expect(onchange).toHaveBeenLastCalledWith([knight, title]);

    await rerender({ value: [knight, title] });
    await tick();
    // The moved box stays selected, now as box 1.
    expect(screen.getByText("Box 1")).toBeTruthy();
    await fireEvent.click(screen.getByLabelText("Delete box"));
    expect(onchange).toHaveBeenLastCalledWith([title]);
  });

  test("the palette holds up to five colours", async () => {
    const full: LayoutBox = {
      ...knight,
      color_palette: ["#111111", "#222222", "#333333", "#444444"],
    };
    const { onchange, rerender } = mount([full]);
    await fireEvent.click(screen.getByRole("option", { name: /1/ }));
    await fireEvent.click(screen.getByLabelText("Add a colour"));
    expect(onchange).toHaveBeenLastCalledWith([
      { ...full, color_palette: [...full.color_palette!, "#808080"] },
    ]);
    await rerender({
      value: [{ ...full, color_palette: [...full.color_palette!, "#808080"] }],
    });
    expect(screen.queryByLabelText("Add a colour")).toBeNull();
  });
});
