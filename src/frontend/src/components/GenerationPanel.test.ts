import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/svelte";
import type { SampleRaw } from "../types.ts";

/**
 * An imported sample's generation data (§8.3): what it shows, and where each
 * model it names links to — here when the library has it, Civitai otherwise.
 */

vi.mock("../stores/toasts.svelte.ts", () => ({ toasts: { message: vi.fn() } }));

const { default: GenerationPanel } = await import("./GenerationPanel.svelte");

const raw: SampleRaw = {
  format: "civitai-meta",
  fields: {
    prompt: "a lighthouse keeper at dusk",
    negative_prompt: "blurry",
    seed: 2870305590,
    steps: 30,
    cfg: 5.5,
    sampler: "DPM++ 2M",
    width: 832,
    height: 1216,
    clip_skip: 2,
    model: "Juggernaut XL v9",
    model_version_id: 290640,
    loras: [
      { name: "Film Grain 35mm", weight: 0.8, model_version_id: 123456 },
      { name: "add_detail", weight: 1, hash: "7c6bad76eb54" },
      { name: "Somebody Else's", weight: 0.4, model_version_id: 999 },
    ],
  },
};

describe("the generation panel", () => {
  test("shows the prompt, the negative and the settings", () => {
    render(GenerationPanel, { raw });
    expect(screen.getByText("a lighthouse keeper at dusk")).toBeTruthy();
    expect(screen.getByText("blurry")).toBeTruthy();
    expect(screen.getByText("2870305590")).toBeTruthy();
    expect(screen.getByText("832 × 1216")).toBeTruthy();
    expect(screen.getByText("clip skip")).toBeTruthy();
    expect(screen.getByText("Civitai")).toBeTruthy();
  });

  test("says so when the LoRAs listed may not be all of them", () => {
    const plain = render(GenerationPanel, { raw });
    expect(screen.queryByText(/could not be read/)).toBeNull();
    plain.unmount();
    const some = render(GenerationPanel, {
      raw: { ...raw, fields: { ...raw.fields, loras_incomplete: true } },
    });
    expect(screen.getByText(/may be others/)).toBeTruthy();
    some.unmount();
    // Also when none of them could be read.
    render(GenerationPanel, {
      raw: { ...raw, fields: { prompt: "a fox", loras_incomplete: true } },
    });
    expect(screen.getByText(/some may have been used/)).toBeTruthy();
  });

  test("a model or LoRA found in the library links to its page", () => {
    const ours = (id: string, display_name: string) => ({
      forgeui_model: {
        id,
        name: `${id}.safetensors`,
        display_name,
        present: true,
        matched_by: id === "aaa" ? ("name" as const) : ("hash" as const),
      },
    });
    const [grain, ...others] = raw.fields.loras!;
    const linked = {
      ...raw,
      fields: {
        ...raw.fields,
        loras: [{ ...grain!, ...ours("aaa", "Film grain (mine)") }, ...others],
      },
    };
    const { unmount } = render(GenerationPanel, {
      raw: { ...linked, fields: { ...linked.fields, ...ours("bbb", "Juggernaut") } },
    });
    const checkpoint = screen.getByText("Juggernaut").closest("a")!;
    expect(checkpoint.getAttribute("href")).toBe("/models/bbb");
    expect(checkpoint.title).toBe("Juggernaut XL v9");
    unmount();
    render(GenerationPanel, {
      raw: linked,
      sourceUrl: "https://civitai.com/images/1",
    });

    const mine = screen.getByText("Film grain (mine)").closest("a")!;
    expect(mine.getAttribute("href")).toBe("/models/aaa");
    expect(mine.title).toContain("matched by file name only");

    // Not ours, but Civitai knows the version.
    const theirs = screen.getByText(/Somebody Else's/).closest("a")!;
    expect(theirs.getAttribute("href")).toBe("https://civitai.com/model-versions/999");
    // Neither ours nor Civitai's: a name, and no link.
    expect(screen.getByText("add_detail").closest("a")).toBeNull();
    // The checkpoint is not in the library either.
    expect(
      screen
        .getByText(/Juggernaut XL v9/)
        .closest("a")!
        .getAttribute("href"),
    ).toBe("https://civitai.com/model-versions/290640");
  });

  test("a mirror's samples link to the mirror", () => {
    render(GenerationPanel, {
      raw,
      sourceUrl: "https://civitai.red/images/26534668",
    });
    expect(
      screen
        .getByText(/Juggernaut XL v9/)
        .closest("a")!
        .getAttribute("href"),
    ).toBe("https://civitai.red/model-versions/290640");
  });
});
