import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Config } from "../types.ts";

/**
 * What counts as one of §11.4's navigation keys. The bindings are bare keys
 * and several are now plain letters, so what does *not* count matters as
 * much as what does.
 */

vi.mock("../api.ts", () => ({ api: {} }));

const { app, matchesBinding } = await import("./app.svelte.ts");

function press(key: string, modifiers: Partial<KeyboardEventInit> = {}) {
  return app.keyAction(new KeyboardEvent("keydown", { key, ...modifiers }));
}

describe("the key bindings", () => {
  beforeEach(() => {
    app.config = {
      keys: {
        select_prev: ["ArrowLeft", "a"],
        select_next: ["ArrowRight", "d"],
        select_up: ["ArrowUp", "w"],
        select_down: ["ArrowDown", "s"],
        fullscreen: ["f"],
        close: ["Escape"],
        open_workflows: ["Alt+w"],
      },
    } as unknown as Config;
  });

  test("the arrows and their letters mean the same thing", () => {
    expect(press("ArrowLeft")).toBe("select_prev");
    expect(press("a")).toBe("select_prev");
    expect(press("ArrowRight")).toBe("select_next");
    expect(press("d")).toBe("select_next");
    expect(press("ArrowUp")).toBe("select_up");
    expect(press("w")).toBe("select_up");
    expect(press("ArrowDown")).toBe("select_down");
    expect(press("s")).toBe("select_down");
  });

  test("a chord is never one of them", () => {
    // Otherwise Ctrl+A would move the selection on its way to selecting all,
    // and Cmd+S would on its way to saving.
    expect(press("a", { ctrlKey: true })).toBeNull();
    expect(press("a", { metaKey: true })).toBeNull();
    expect(press("s", { ctrlKey: true })).toBeNull();
    expect(press("s", { metaKey: true })).toBeNull();
    expect(press("d", { altKey: true })).toBeNull();
    expect(press("f", { ctrlKey: true })).toBeNull();
    // The arrows are no different: Ctrl+ArrowLeft is a word jump, not this.
    expect(press("ArrowLeft", { ctrlKey: true })).toBeNull();
  });

  test("shift alone still counts, and an unbound key never does", () => {
    // Shift is how a capital arrives; it is not a chord of its own here.
    expect(press("a", { shiftKey: true })).toBe("select_prev");
    expect(press("q")).toBeNull();
    expect(press("Tab")).toBeNull();
  });

  test("a chord binding matches only with exactly its modifiers", () => {
    expect(press("w", { altKey: true })).toBe("open_workflows");
    // Bare `w` is select_up; held with Alt it is the chord, not the arrow.
    expect(press("w")).toBe("select_up");
    expect(press("w", { altKey: true, ctrlKey: true })).toBeNull();
    expect(press("w", { ctrlKey: true })).toBeNull();
    expect(press("w", { metaKey: true })).toBeNull();
    // Shift is allowed through, as for the bare keys: Alt+W is Alt+w.
    expect(press("W", { altKey: true, shiftKey: true })).toBe("open_workflows");
  });

  test("a chord's letter is matched by its physical key, for Option on a Mac", () => {
    // Option+W types ∑; the key underneath is still W.
    expect(press("∑", { altKey: true, code: "KeyW" })).toBe("open_workflows");
    expect(press("∑", { code: "KeyW" })).toBeNull();
  });

  test("a key named for what it is, not what it types, still matches", () => {
    // The space bar's `key` is " "; a binding that says Space means it.
    const space = (modifiers: Partial<KeyboardEventInit>) =>
      new KeyboardEvent("keydown", { key: " ", code: "Space", ...modifiers });
    expect(
      matchesBinding("Ctrl+Shift+Space", space({ ctrlKey: true, shiftKey: true })),
    ).toBe(true);
    expect(matchesBinding("Ctrl+Space", space({ ctrlKey: true }))).toBe(true);
    expect(matchesBinding("Ctrl+Space", space({}))).toBe(false);
    expect(matchesBinding("Space", space({}))).toBe(true);
    // Or by its physical code, written out.
    expect(
      matchesBinding(
        "Alt+KeyW",
        new KeyboardEvent("keydown", { key: "w", code: "KeyW", altKey: true }),
      ),
    ).toBe(true);
    // A bare letter stays exact: z is undo, Z is redo.
    expect(
      matchesBinding("z", new KeyboardEvent("keydown", { key: "Z", code: "KeyZ" })),
    ).toBe(false);
    expect(matchesBinding("Esc", new KeyboardEvent("keydown", { key: "Escape" }))).toBe(
      true,
    );
  });

  test("how a binding reads on screen", () => {
    expect(app.keyLabel("open_workflows")).toBe("Alt+W");
    expect(app.keyLabel("close")).toBe("Escape");
    expect(app.keyLabel("nothing")).toBeNull();
  });

  test("no config means no bindings, rather than a guess at them", () => {
    app.config = null;
    expect(press("a")).toBeNull();
    expect(press("ArrowLeft")).toBeNull();
  });
});
