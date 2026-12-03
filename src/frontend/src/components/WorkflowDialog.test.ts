import { describe, expect, test, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/svelte";
import type { Template, WorkflowSummary } from "../types.ts";
import { describeCounts, pickerGroups } from "../lib/workflow-picker.ts";

/**
 * The workflow picker (§11.2): the search, the grouping and the counts, and
 * the dialog that shows them.
 */

vi.mock("../api.ts", () => ({ api: {} }));

const { app } = await import("../stores/app.svelte.ts");
const { default: WorkflowDialog } = await import("./WorkflowDialog.svelte");

function workflow(patch: Partial<WorkflowSummary>): WorkflowSummary {
  return {
    id: "krea2",
    name: "Krea 2 Turbo",
    family: "krea2",
    kind: "image",
    category: null,
    params: { keys: ["prompt", "seed"], advanced: 0 },
    runnable: true,
    last_job_at: null,
    last_output_id: null,
    output_count: 0,
    models: { checkpoints: 0, loras: 0 },
    ...patch,
  } as WorkflowSummary;
}

function template(patch: Partial<Template>): Template {
  return {
    id: "krea2-upscale",
    name: "Upscale 2×",
    description: null,
    workflow: "krea2-img2img",
    workflow_name: "Krea 2 Turbo (img2img)",
    family: "krea2",
    action: "upscale",
    values: { scale: 2, creativity: 0.2 },
    ask: ["image"],
    source: "bundled",
    has_bundled: false,
    problems: [],
    last_output: null,
    ...patch,
  };
}

const workflows = [
  workflow({ output_count: 12, models: { checkpoints: 2, loras: 5 } }),
  workflow({ id: "krea2-img2img", name: "Krea 2 Turbo (img2img)", category: "img2img" }),
  workflow({
    id: "ace-step-song",
    name: "ACE-Step Song",
    family: "ace-step-1.5",
    kind: "audio",
  }),
  workflow({
    id: "frame-interpolate",
    name: "Frame Interpolation",
    family: null,
    kind: "video",
    models: null,
  }),
];
const templates = [template({})];

describe("pickerGroups", () => {
  test("groups by family and kind, or the kind alone without a family", () => {
    const groups = pickerGroups(workflows, templates, "");
    expect(groups.map((group) => group.key)).toEqual([
      "krea2 · image",
      "ace-step-1.5 · audio",
      "video",
    ]);
    expect(groups[0]!.entries[1]!.templates.map((t) => t.name)).toEqual(["Upscale 2×"]);
  });

  test("a template's name finds it under its workflow", () => {
    const groups = pickerGroups(workflows, templates, "upscale");
    expect(groups).toHaveLength(1);
    expect(groups[0]!.entries.map((entry) => entry.workflow.id)).toEqual([
      "krea2-img2img",
    ]);
    expect(groups[0]!.entries[0]!.templates).toHaveLength(1);
  });

  test("a template that no longer fits is left out", () => {
    const broken = template({ problems: ["no param scale"] });
    const groups = pickerGroups(workflows, [broken], "");
    expect(groups[0]!.entries[1]!.templates).toEqual([]);
  });

  test("the counts come from the workflow list, and leave out what does not apply", () => {
    const [krea] = pickerGroups(workflows, templates, "krea2$")[0]!.entries;
    expect(describeCounts(krea!.counts)).toBe("12 outputs · 2 checkpoints · 5 LoRAs");
    const video = pickerGroups(workflows, templates, "frame")[0]!.entries[0]!;
    expect(describeCounts(video.counts)).toBe("0 outputs");
  });
});

describe("WorkflowDialog", () => {
  function mount() {
    app.templates = templates;
    const handlers = { onclose: vi.fn(), onpick: vi.fn(), onpicktemplate: vi.fn() };
    render(WorkflowDialog, {
      props: { open: true, workflows, selected: "krea2", ...handlers },
    });
    return handlers;
  }

  test("lists every workflow with its counts, the current one marked", () => {
    mount();
    expect(screen.getByRole("button", { name: "Krea 2 Turbo" }).className).toContain(
      "current",
    );
    expect(screen.getByText("12 outputs · 2 checkpoints · 5 LoRAs")).toBeTruthy();
    expect(screen.getByText("4 of 4")).toBeTruthy();
  });

  test("the search narrows the list", async () => {
    mount();
    await fireEvent.input(screen.getByLabelText("Search workflows"), {
      target: { value: "audio" },
    });
    expect(screen.getByText("1 of 4")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Krea 2 Turbo" })).toBeNull();
  });

  test("choosing a workflow or a template hands it back; Escape closes", async () => {
    const handlers = mount();
    await fireEvent.click(screen.getByRole("button", { name: "ACE-Step Song" }));
    expect(handlers.onpick).toHaveBeenCalledWith(workflows[2]);
    await fireEvent.click(screen.getByText("Upscale 2×"));
    expect(handlers.onpicktemplate).toHaveBeenCalledWith(templates[0]);
    await fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(handlers.onclose).toHaveBeenCalled();
  });
});
