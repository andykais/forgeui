<script lang="ts">
  import ArrowDown from "@lucide/svelte/icons/arrow-down";
  import ArrowUp from "@lucide/svelte/icons/arrow-up";
  import Plus from "@lucide/svelte/icons/plus";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import X from "@lucide/svelte/icons/x";
  import type { LayoutBox, Param } from "../../types.ts";
  import {
    BOX_GRID,
    MAX_PALETTE,
    MIN_BOX,
    boxColor,
    boxSummary,
    fromPoint,
    moveBox,
    normalise,
    resizeBox,
  } from "../../lib/boxes.ts";

  /**
   * A `boxes` param (§4.3.1): a layout drawn on a canvas shaped like the
   * workflow's size. Drag on empty canvas to draw a box, drag a box to move
   * it, its corner to resize it; the selected box's fields sit underneath.
   * Boxes are numbered as the model counts them, background first.
   */
  interface Props {
    param: Param;
    value: LayoutBox[];
    /** The size param's `[width, height]`, for the canvas's shape. */
    aspect: [number, number];
    onchange: (boxes: LayoutBox[]) => void;
    /**
     * The prompt's own keys, for the box's text fields: Enter generates,
     * Shift+Enter is a new line (§11.2).
     */
    onkeydown?: (event: KeyboardEvent) => void;
  }

  let { param, value, aspect, onchange, onkeydown }: Props = $props();

  let canvas = $state<HTMLDivElement | null>(null);
  let selected = $state<number | null>(null);
  /** A drag in progress: what it is doing, and the boxes as they stand. */
  let drag = $state<{
    mode: "draw" | "move" | "resize";
    index: number;
    start: [number, number];
    origin: LayoutBox | null;
    boxes: LayoutBox[];
  } | null>(null);

  const boxes = $derived(drag?.boxes ?? value);
  const current = $derived(
    selected !== null && selected < boxes.length ? boxes[selected]! : null,
  );
  const label = $derived(param.label ?? param.key);
  const ratio = $derived(aspect[0] > 0 && aspect[1] > 0 ? aspect[0] / aspect[1] : 1);

  /** A pointer as a point on the 0–1000 grid, clamped to the canvas. */
  function point(event: PointerEvent): [number, number] {
    const rect = canvas!.getBoundingClientRect();
    return fromPoint(
      event.clientX - rect.left,
      event.clientY - rect.top,
      rect.width,
      rect.height,
    );
  }

  function begin(event: PointerEvent, mode: "draw" | "move" | "resize", index: number) {
    if (event.button !== 0 || !canvas) return;
    event.preventDefault();
    event.stopPropagation();
    canvas.setPointerCapture(event.pointerId);
    const start = point(event);
    const copy = value.map((box) => ({
      ...box,
      bbox: [...box.bbox] as LayoutBox["bbox"],
    }));
    if (mode === "draw") {
      copy.push({
        type: "obj",
        bbox: [start[1], start[0], start[1], start[0]],
        desc: "",
      });
      index = copy.length - 1;
    }
    selected = index;
    drag = { mode, index, start, origin: copy[index] ?? null, boxes: copy };
  }

  function track(event: PointerEvent) {
    if (!drag || !drag.origin) return;
    const now = point(event);
    const next = [...drag.boxes];
    const origin = drag.origin;
    if (drag.mode === "draw") {
      next[drag.index] = { ...origin, bbox: normalise(drag.start, now) };
    } else if (drag.mode === "move") {
      next[drag.index] = {
        ...origin,
        bbox: moveBox(origin.bbox, now[0] - drag.start[0], now[1] - drag.start[1]),
      };
    } else {
      next[drag.index] = { ...origin, bbox: resizeBox(origin.bbox, now) };
    }
    drag = { ...drag, boxes: next };
  }

  function end(event: PointerEvent) {
    if (!drag) return;
    canvas?.releasePointerCapture(event.pointerId);
    const finished = drag;
    drag = null;
    const box = finished.boxes[finished.index];
    // A click on empty canvas is not a box: it clears the selection.
    if (finished.mode === "draw") {
      const [top, left, bottom, right] = box!.bbox;
      if (bottom - top < MIN_BOX || right - left < MIN_BOX) {
        selected = null;
        return;
      }
    }
    onchange(finished.boxes);
  }

  function update(index: number, patch: Partial<LayoutBox>) {
    const next = value.map((box, i) => {
      if (i !== index) return box;
      const merged: LayoutBox = { ...box, ...patch };
      // A text box renders words and is never a character; an object
      // carries no words. Kept in shape here so the server never has to
      // refuse what the editor made.
      if (merged.type === "text") {
        delete merged.character;
        merged.text ??= "";
      } else {
        delete merged.text;
      }
      if (merged.color_palette && merged.color_palette.length === 0) {
        delete merged.color_palette;
      }
      if (merged.character === false) delete merged.character;
      return merged;
    });
    onchange(next);
  }

  function remove(index: number) {
    onchange(value.filter((_, i) => i !== index));
    selected = null;
  }

  /** Earlier is further back: the model reads background first. */
  function reorder(index: number, by: -1 | 1) {
    const to = index + by;
    if (to < 0 || to >= value.length) return;
    const next = [...value];
    [next[index], next[to]] = [next[to]!, next[index]!];
    onchange(next);
    selected = to;
  }

  function setColor(index: number, at: number, color: string) {
    const palette = [...(value[index]?.color_palette ?? [])];
    palette[at] = color;
    update(index, { color_palette: palette });
  }

  function addColor(index: number) {
    const palette = [...(value[index]?.color_palette ?? []), "#808080"];
    update(index, { color_palette: palette.slice(0, MAX_PALETTE) });
  }

  function removeColor(index: number, at: number) {
    update(index, {
      color_palette: (value[index]?.color_palette ?? []).filter((_, i) => i !== at),
    });
  }

  function pct(value: number): string {
    return `${(value / BOX_GRID) * 100}%`;
  }
</script>

<div class="boxes" data-boxes={param.key}>
  <div class="frame" style:--ratio={ratio}>
    <div
      class="canvas"
      bind:this={canvas}
      role="application"
      aria-label={`${label}: drag to draw a box`}
      data-boxes-canvas
      onpointerdown={(event) => begin(event, "draw", -1)}
      onpointermove={track}
      onpointerup={end}
      onpointercancel={end}
    >
      {#if boxes.length === 0}
        <div class="hint dim">Drag to draw a box</div>
      {/if}
      {#each boxes as box, i (i)}
        {@const [top, left, bottom, right] = box.bbox}
        <div
          class="box"
          class:text={box.type === "text"}
          class:selected={selected === i}
          style:top={pct(top)}
          style:left={pct(left)}
          style:width={pct(right - left)}
          style:height={pct(bottom - top)}
          style:--box={boxColor(box)}
          data-box={i + 1}
          role="button"
          tabindex="-1"
          aria-label={`Box ${i + 1}: ${boxSummary(box)}`}
          onpointerdown={(event) => begin(event, "move", i)}
        >
          <span class="tag mono">{i + 1}</span>
          <span class="caption">{boxSummary(box)}</span>
          <span
            class="corner"
            role="presentation"
            onpointerdown={(event) => begin(event, "resize", i)}
          ></span>
        </div>
      {/each}
    </div>
  </div>

  {#if boxes.length > 0}
    <div class="chips" role="listbox" aria-label={`${label}: boxes, background first`}>
      {#each boxes as box, i (i)}
        <button
          class="chip"
          class:active={selected === i}
          role="option"
          aria-selected={selected === i}
          style:--box={boxColor(box)}
          onclick={() => (selected = selected === i ? null : i)}
        >
          <span class="mono">{i + 1}</span>
          <span class="chip-kind"
            >{box.type === "text" ? "text" : box.character ? "character" : "object"}</span
          >
        </button>
      {/each}
    </div>
  {/if}

  {#if current && selected !== null}
    {@const index = selected}
    <div class="editor" data-box-editor={index + 1}>
      <div class="editor-head">
        <span class="mono">Box {index + 1}</span>
        <div class="kind" role="radiogroup" aria-label="Box type">
          <button
            role="radio"
            aria-checked={current.type === "obj"}
            class:active={current.type === "obj"}
            onclick={() => update(index, { type: "obj" })}>Object</button
          >
          <button
            role="radio"
            aria-checked={current.type === "text"}
            class:active={current.type === "text"}
            onclick={() => update(index, { type: "text" })}>Text</button
          >
        </div>
        <div class="spacer"></div>
        <button
          class="icon"
          title="Earlier: further back"
          aria-label="Move box earlier"
          disabled={index === 0}
          onclick={() => reorder(index, -1)}><ArrowUp size={13} /></button
        >
        <button
          class="icon"
          title="Later: further forward"
          aria-label="Move box later"
          disabled={index === boxes.length - 1}
          onclick={() => reorder(index, 1)}><ArrowDown size={13} /></button
        >
        <button
          class="icon danger"
          title="Delete this box"
          aria-label="Delete box"
          onclick={() => remove(index)}><Trash2 size={13} /></button
        >
      </div>

      {#if current.type === "text"}
        <label class="sub">
          <span class="sub-label">Text</span>
          <textarea
            rows="2"
            value={current.text ?? ""}
            placeholder="The words to render, exactly"
            aria-label="Box text"
            {onkeydown}
            oninput={(event) =>
              update(index, { text: (event.currentTarget as HTMLTextAreaElement).value })}
          ></textarea>
        </label>
      {/if}
      <label class="sub">
        <span class="sub-label">Caption</span>
        <textarea
          rows="2"
          value={current.desc}
          placeholder={current.type === "text"
            ? "How it looks: typeface, colour, what it is printed on"
            : "What is in this box"}
          aria-label="Box caption"
          {onkeydown}
          oninput={(event) =>
            update(index, { desc: (event.currentTarget as HTMLTextAreaElement).value })}
        ></textarea>
      </label>
      {#if current.type === "obj"}
        <label class="toggle">
          <input
            type="checkbox"
            checked={current.character ?? false}
            aria-label="Character"
            onchange={(event) =>
              update(index, {
                character: (event.currentTarget as HTMLInputElement).checked,
              })}
          />
          <span>Character</span>
          <span class="dim">a person or creature, not a thing</span>
        </label>
      {/if}
      <div class="palette">
        <span class="sub-label">Palette</span>
        {#each current.color_palette ?? [] as color, at (at)}
          <span class="swatch">
            <input
              type="color"
              value={color}
              aria-label={`Colour ${at + 1}`}
              oninput={(event) =>
                setColor(index, at, (event.currentTarget as HTMLInputElement).value)}
            />
            <button
              class="unswatch"
              aria-label={`Remove colour ${at + 1}`}
              onclick={() => removeColor(index, at)}><X size={10} /></button
            >
          </span>
        {/each}
        {#if (current.color_palette?.length ?? 0) < MAX_PALETTE}
          <button
            class="icon"
            title="Add a colour"
            aria-label="Add a colour"
            onclick={() => addColor(index)}><Plus size={13} /></button
          >
        {/if}
      </div>
    </div>
  {:else if boxes.length > 0}
    <div class="dim note">Select a box to caption it.</div>
  {/if}
</div>

<style>
  .boxes {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  /* As wide as the panel, unless that would make a tall canvas taller than
     the panel can show; then as tall as allowed, centred. */
  .frame {
    display: flex;
    justify-content: center;
  }

  .canvas {
    position: relative;
    width: min(100%, calc(340px * var(--ratio)));
    aspect-ratio: var(--ratio);
    background:
      linear-gradient(var(--line-2) 1px, transparent 1px) 0 0 / 10% 10%,
      linear-gradient(90deg, var(--line-2) 1px, transparent 1px) 0 0 / 10% 10%,
      var(--raised);
    border-radius: var(--radius-input);
    overflow: hidden;
    cursor: crosshair;
    touch-action: none;
    user-select: none;
  }

  .hint {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    font-size: 12px;
    pointer-events: none;
  }

  .box {
    position: absolute;
    box-sizing: border-box;
    border: 1.5px solid var(--box);
    background: color-mix(in srgb, var(--box) 14%, transparent);
    border-radius: 3px;
    cursor: move;
    overflow: hidden;
  }

  .box.text {
    border-style: dashed;
  }

  .box.selected {
    background: color-mix(in srgb, var(--box) 26%, transparent);
    box-shadow: 0 0 0 1px var(--canvas);
    z-index: 1;
  }

  .tag {
    position: absolute;
    top: 0;
    left: 0;
    font-size: 10px;
    padding: 0 4px;
    background: var(--box);
    color: var(--canvas);
    border-bottom-right-radius: 3px;
  }

  .caption {
    position: absolute;
    top: 15px;
    left: 4px;
    right: 4px;
    font-size: 10px;
    line-height: 1.25;
    color: var(--text-2);
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    -webkit-box-orient: vertical;
    pointer-events: none;
  }

  .corner {
    position: absolute;
    right: 0;
    bottom: 0;
    width: 10px;
    height: 10px;
    background: var(--box);
    cursor: nwse-resize;
    border-top-left-radius: 3px;
  }

  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }

  .chip {
    display: flex;
    gap: 5px;
    align-items: center;
    font-size: 11px;
    padding: 3px 7px;
    background: var(--raised);
    color: var(--text-3);
    border-left: 3px solid var(--box);
  }

  .chip.active {
    background: var(--accent-tint);
    color: var(--text);
  }

  .editor {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px;
    background: var(--raised);
    border-radius: var(--radius-input);
  }

  .editor-head {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
  }

  .spacer {
    flex: 1;
  }

  .kind {
    display: flex;
    gap: 2px;
  }

  .kind button {
    font-size: 11px;
    padding: 3px 8px;
    background: var(--control);
    color: var(--text-3);
  }

  .kind button.active {
    background: var(--accent-tint);
    color: var(--accent);
  }

  .icon {
    display: flex;
    padding: 4px 5px;
    background: var(--control);
    color: var(--text-3);
  }

  .icon:disabled {
    opacity: 0.4;
  }

  .icon.danger:hover {
    color: var(--error);
  }

  .sub {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .sub-label {
    font-size: 11px;
    color: var(--text-4);
  }

  .sub textarea {
    background: var(--control);
    resize: vertical;
    font-size: 12px;
  }

  .toggle {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
  }

  .toggle input {
    width: auto;
    flex: none;
    accent-color: var(--accent);
  }

  .palette {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .swatch {
    position: relative;
    display: flex;
  }

  .swatch input {
    width: 24px;
    height: 20px;
    padding: 0;
    border: none;
    background: none;
    cursor: pointer;
  }

  .unswatch {
    position: absolute;
    top: -6px;
    right: -6px;
    display: none;
    padding: 1px;
    border-radius: 50%;
    background: var(--control-selected);
    color: var(--text);
  }

  .swatch:hover .unswatch {
    display: flex;
  }

  .note {
    font-size: 11px;
  }
</style>
