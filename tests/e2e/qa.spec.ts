import { expect, type Page, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { seedDownloads } from "./seed-downloads.ts";

/**
 * The visual QA walk: every screen, and the states of it worth looking at,
 * photographed into one folder for `deno task qa` to lay out as a contact
 * sheet (`scripts/visual_qa.ts`). Not part of any suite.
 *
 * Nothing in here asserts the app is right — that is the reviewer's eye, and
 * the other specs' job. A step that cannot reach its state is photographed
 * anyway, as whatever the screen shows instead, and marked failed on the
 * sheet: a broken screen is exactly what this is for, so it must not stop
 * the walk. Console errors and uncaught exceptions are counted per shot.
 *
 * When a change adds a screen or a state someone would want to see, add a
 * `shot()` for it here.
 */
const out = process.env.FORGEUI_QA_DIR;
const comfyUrl = "http://127.0.0.1:8296";

test.skip(!out, "run through `deno task qa`, which sets FORGEUI_QA_DIR");
test.describe.configure({ mode: "serial" });

interface Entry {
  file: string;
  group: string;
  title: string;
  note: string;
  viewport: string;
  url: string;
  error: string | null;
  console: string[];
}

const entries: Entry[] = [];
const consoleBuffer: string[] = [];

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function watchConsole(page: Page) {
  page.on("console", (message) => {
    if (message.type() === "error") consoleBuffer.push(message.text());
  });
  page.on("pageerror", (error) => consoleBuffer.push(`uncaught: ${error.message}`));
}

/** Let media decode and animations finish, without ever failing the shot. */
async function settle(page: Page) {
  await page
    .waitForFunction(
      () =>
        [...document.querySelectorAll<HTMLImageElement>("img")].every(
          (image) => image.complete,
        ),
      null,
      { timeout: 5_000 },
    )
    .catch(() => {});
  await page.waitForTimeout(300);
}

/**
 * Bring the page to a state with `setup`, then photograph it. `setup` may
 * fail; the shot is taken regardless and carries the error.
 */
async function shot(
  page: Page,
  group: string,
  title: string,
  note: string,
  setup?: () => Promise<unknown>,
  /** The state is an error on purpose; its console errors are not news. */
  expectErrors = false,
) {
  let error: string | null = null;
  try {
    await setup?.();
  } catch (caught) {
    error = (caught instanceof Error ? caught.message : String(caught))
      // deno-lint-ignore no-control-regex
      .replace(/\x1b\[[0-9;]*m/g, "")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .slice(0, 4)
      .join("\n");
  }
  await settle(page);
  const viewport = page.viewportSize();
  const file = `${String(entries.length + 1).padStart(3, "0")}-${slug(group)}-${
    slug(title)
  }.jpg`;
  await page
    .screenshot({ path: join(out!, "shots", file), type: "jpeg", quality: 72 })
    .catch((caught) => {
      error ??= `screenshot failed: ${caught}`;
    });
  entries.push({
    file,
    group,
    title,
    note,
    viewport: viewport ? `${viewport.width}×${viewport.height}` : "?",
    url: page.url().replace(/^https?:\/\/[^/]+/, ""),
    error,
    console: consoleBuffer.splice(0).filter(() => !expectErrors),
  });
  // After every shot, so a walk that dies part way still leaves a sheet.
  writeFileSync(join(out!, "manifest.json"), JSON.stringify(entries, null, 2));
}

async function connected(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByText("ComfyUI connected")).toBeVisible({ timeout: 30_000 });
}

async function pickWorkflow(page: Page, name: RegExp) {
  await page.locator(".workflow-card").click();
  await page.getByRole("button", { name }).first().click();
  await expect(page.locator('[data-panel-loading="false"]')).toBeVisible();
}

async function generate(page: Page, workflow: RegExp, prompt: string) {
  await pickWorkflow(page, workflow);
  await page.locator('[data-param="prompt"] textarea').fill(prompt);
  await page.getByRole("button", { name: "Generate", exact: true }).click();
}

/** Every scrolled container to its end, for the bottom half of long screens. */
async function scrollToBottom(page: Page) {
  await page.evaluate(() => {
    for (const element of document.querySelectorAll<HTMLElement>("*")) {
      const style = getComputedStyle(element);
      if (
        /(auto|scroll)/.test(style.overflowY) &&
        element.scrollHeight > element.clientHeight
      ) {
        element.scrollTop = element.scrollHeight;
      }
    }
  });
}

async function closePopovers(page: Page) {
  await page.keyboard.press("Escape");
  await page.mouse.click(5, 5);
  await page.mouse.move(0, 0);
}

/** The LoRA fixture serve.ts writes, as the library has it. */
async function aLora(page: Page): Promise<string | null> {
  const body = await (await page.request.get("/api/models?kind=loras")).json();
  return body.models?.[0]?.id ?? null;
}

const GENERATE_LAYOUTS = {
  columns: "3 vertical columns: input, media, metadata",
  split: "2 vertical columns: input, then media above metadata",
  wide: "2 vertical columns: input, media — no metadata",
  top: "2 horizontal rows: media, then input — no metadata",
  "top-split": "Media across the top; input and metadata in 2 columns below",
  "media-split": "Media and metadata, in 2 columns — no input panel",
  media: "Just media — no input panel, no metadata",
} as const;

const GALLERY_LAYOUTS = {
  columns: "2 vertical columns: media, metadata",
  split: "2 horizontal rows: media, then metadata",
  wide: "Media only — no metadata",
} as const;

async function chooseLayout(page: Page, label: string) {
  await page.locator(".trigger").first().click();
  await page.getByRole("button", { name: label, exact: true }).click();
}

test.beforeAll(() => {
  mkdirSync(join(out!, "shots"), { recursive: true });
});

test("a fresh install, before anything has been made", async ({ page }) => {
  watchConsole(page);
  const group = "Empty";
  await shot(page, group, "Generate", "First launch: nothing generated yet.", () =>
    connected(page, "/generate"));
  await shot(page, group, "Gallery", "No outputs at all.", () =>
    page.goto("/gallery"));
  await shot(page, group, "Models", "Two fixture LoRAs, possibly still hashing.", () =>
    page.goto("/models"));
  await shot(page, group, "Telemetry", "Only this walk's own requests recorded.", () =>
    page.goto("/telemetry"));
});

test("Generate", async ({ page, request }) => {
  watchConsole(page);
  const group = "Generate";
  await connected(page, "/generate");

  await shot(page, group, "Workflow picker", "The dialog: every workflow and template, grouped by family and kind, with outputs, checkpoints and LoRAs.", () =>
    page.locator(".workflow-card").click());
  await shot(page, group, "Workflow picker, searching", "\"upscale\": each Upscale 2× under the workflow it belongs to.", () =>
    page.getByLabel("Search workflows").fill("upscale"));
  await closePopovers(page);

  await shot(page, group, "Panel filled", "Krea 2 Turbo with a prompt, Advanced open.", async () => {
    await pickWorkflow(page, /^Krea 2 Turbo$/);
    await page
      .locator('[data-param="prompt"] textarea')
      .fill("overgrown concrete stairwell at dusk, volumetric fog, 35mm");
    await page.getByRole("button", { name: /^Advanced/ }).click();
  });

  await shot(page, group, "LoRA picker", "The Add menu of the LoRA chain.", () =>
    page.getByRole("button", { name: /Add/ }).first().click());
  await shot(page, group, "LoRA chain", "Two LoRAs added to the chain.", async () => {
    await page.getByRole("button", { name: /film-grain-35mm/ }).first().click();
    await page.getByRole("button", { name: /Add/ }).first().click();
    await page.getByRole("button", { name: /soft-studio-light/ }).first().click();
  });

  await shot(page, group, "Running and queued", "One job mid-flight, one waiting behind it.", async () => {
    const button = page.getByRole("button", { name: "Generate", exact: true });
    await button.click();
    await button.click();
    await expect(page.locator(".card.running")).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(".card.queued").first()).toBeVisible();
    await page.waitForTimeout(800);
  });
  await expect(page.locator(".card.running, .card.queued")).toHaveCount(0, {
    timeout: 60_000,
  }).catch(() => {});

  // A running job stopped from its own card: the fake holds the job mid-graph
  // until it is interrupted, so the card is there to be cancelled.
  await shot(page, group, "Running job cancelled", "Cancel on the running card interrupts it.", async () => {
    await request.post(`${comfyUrl}/__fake/scenario?name=cancel-while-running`);
    await generate(page, /^Illustrious XL$/, "a kite over salt flats, cancelled mid-run");
    const card = page.locator(".card.running");
    await expect(card).toBeVisible({ timeout: 30_000 });
    await card.getByRole("button", { name: "Cancel" }).click();
    await expect(page.locator(".card.cancelled")).toBeVisible({ timeout: 30_000 });
  });

  await shot(page, group, "Failed job", "The fake ComfyUI errors mid-graph.", async () => {
    await request.post(`${comfyUrl}/__fake/scenario?name=error-mid-graph`);
    await generate(page, /^Illustrious XL$/, "a heron in reeds, this one fails");
    await expect(page.locator(".card.failed")).toBeVisible({ timeout: 30_000 });
  });

  // A graph ComfyUI will not queue at all, as opposed to one that fails while
  // running: the reasons are per node, one line each (DESIGN §12).
  await shot(page, group, "Refused by ComfyUI", "A graph ComfyUI will not queue: one line per failing node.", async () => {
    const sd15 = await (await request.get("/api/workflows/sd15")).json();
    const graph = structuredClone(sd15.api_json);
    graph["3"].class_type = "KSamplerTurbo";
    delete graph["9"].inputs.filename_prefix;
    const created = await request.post("/api/workflows", {
      data: {
        id: "qa-refused",
        name: "Refused graph",
        manifest: { ...sd15.manifest, name: "Refused graph" },
        api_json: graph,
      },
    });
    expect(created.status()).toBe(201);
    // The picker lists what was there when the page loaded.
    await connected(page, "/generate");
    await generate(page, /^Refused graph/, "a lighthouse on a cliff");
    await expect(page.locator(".submit-error")).toContainText("KSamplerTurbo");
  }, true);
  await closePopovers(page);
  await request.delete("/api/workflows/qa-refused").catch(() => {});

  await shot(page, group, "Session grid", "Several finished generations.", async () => {
    for (const prompt of ["a granite bowl of figs, north light", "a fox asleep on warm stone"]) {
      const before = await page.locator(".tile").count();
      await generate(page, /^Illustrious XL$/, prompt);
      await expect(page.locator(".tile")).toHaveCount(before + 1, { timeout: 60_000 });
    }
  });

  await shot(page, group, "Focused output", "A tile opened: panel, viewer, metadata.", async () => {
    await page.locator(".tile .surface").first().click();
    await expect(page.getByRole("button", { name: "Reuse parameters →" })).toBeVisible();
  });
  await shot(page, group, "Fullscreen", "`f` in the focused view.", () =>
    page.keyboard.press("f"));
  await page.keyboard.press("Escape");

  await shot(page, group, "Layout picker", "The layout menu open.", () =>
    page.locator(".trigger").first().click());
  await closePopovers(page);
  for (const [layout, label] of Object.entries(GENERATE_LAYOUTS)) {
    if (layout === "columns") continue;
    await shot(page, group, `Layout: ${layout}`, label, () => chooseLayout(page, label));
  }
  await chooseLayout(page, GENERATE_LAYOUTS.columns).catch(() => {});
  await page.keyboard.press("Escape");

  await shot(page, group, "Table view", "The session grid as a table.", () =>
    page.getByRole("button", { name: "Table" }).first().click());
  await page.getByRole("button", { name: /tiles/ }).first().click().catch(() => {});
});

test("Gallery", async ({ page }) => {
  watchConsole(page);
  const group = "Gallery";
  await shot(page, group, "Tiles", "Every output, with the day divider.", async () => {
    await page.goto("/gallery");
    await expect(page.locator(".tile").first()).toBeVisible();
  });
  await shot(page, group, "Small tiles", "The denser grid.", () =>
    page.getByRole("button", { name: "Small tiles" }).click());
  await shot(page, group, "Table", "MODELS chips, size, seed, duration.", () =>
    page.getByRole("button", { name: "Table" }).click());
  await page.getByRole("button", { name: "Small tiles" }).click().catch(() => {});

  await shot(page, group, "Workflow filter", "The workflow chip's menu.", () =>
    page.getByRole("button", { name: /^Workflow/ }).first().click());
  await closePopovers(page);
  await shot(page, group, "Models filter", "The models chip's menu.", () =>
    page.getByRole("button", { name: /^Models/ }).first().click());
  await closePopovers(page);
  await shot(page, group, "Sort menu", "The sort chip's menu.", () =>
    page.getByRole("button", { name: /^Sort|Newest|Oldest/ }).first().click());
  await closePopovers(page);

  await shot(page, group, "Viewer", "Metadata sidebar, FILES, filmstrip.", async () => {
    await page.locator(".tile .surface").first().click();
    await expect(page.getByText("Files")).toBeVisible();
  });
  await shot(page, group, "Viewer bottom", "The sidebar scrolled to its end.", () =>
    scrollToBottom(page));
  await shot(page, group, "Viewer 1:1", "Actual pixels instead of fit.", () =>
    page.getByRole("button", { name: "1:1" }).click());
  await page.getByRole("button", { name: "Fit" }).click().catch(() => {});
  for (const [layout, label] of Object.entries(GALLERY_LAYOUTS)) {
    if (layout === "columns") continue;
    await shot(page, group, `Layout: ${layout}`, label, () => chooseLayout(page, label));
  }
  await chooseLayout(page, GALLERY_LAYOUTS.columns).catch(() => {});

  await shot(page, group, "Delete and undo", "No confirmation; an undo toast.", async () => {
    await page.getByRole("button", { name: "Delete" }).click();
    await expect(page.getByRole("button", { name: "Undo" })).toBeVisible();
  });
  await page.getByRole("button", { name: "Undo" }).click().catch(() => {});
});

test("Models", async ({ page }) => {
  watchConsole(page);
  const group = "Models";
  await shot(page, group, "No diffusion models", "The default tab, empty here.", () =>
    page.goto("/models"));
  await shot(page, group, "LoRAs", "The library as cards.", async () => {
    await page.goto("/models?class=lora");
    await expect(page.locator("[data-model]").first()).toBeVisible();
  });
  await shot(page, group, "LoRAs table", "The library as a table.", () =>
    page.locator('button[title="Table"]').click());
  await shot(page, group, "Search by sha256", "A hash prefix, with sha256: in front, finds its model.", async () => {
    const body = await (await page.request.get("/api/models?class=lora")).json();
    const hash = body.models?.find((model: { hash: string | null }) => model.hash)?.hash;
    if (!hash) throw new Error("no hashed LoRA in /api/models");
    const search = page.getByPlaceholder(/Search by name/);
    await search.fill(`sha256:${hash.slice(0, 10)}`);
    await search.press("Enter");
    await expect(page.locator(".count")).toContainText("1 model");
  });
  await page.goto("/models?class=lora&view=table");

  const id = await aLora(page).catch(() => null);
  await shot(page, group, "Model page", "A LoRA's page: header, strengths, outputs.", async () => {
    if (!id) throw new Error("no LoRA in /api/models");
    await page.goto(`/models/${id}`);
    await expect(page.getByLabel("Display name")).toBeVisible();
  });
  await shot(page, group, "Model page bottom", "Scrolled to its outputs.", () =>
    scrollToBottom(page));

  await shot(page, group, "Samples strip", "Three samples uploaded through the route.", async () => {
    await page.evaluate(async (model) => {
      for (const colour of ["#b84", "#48b", "#8b4"]) {
        const canvas = new OffscreenCanvas(320, 200);
        const context = canvas.getContext("2d")!;
        context.fillStyle = colour;
        context.fillRect(0, 0, 320, 200);
        const form = new FormData();
        form.set("file", await canvas.convertToBlob(), "sample.png");
        await fetch(`/api/models/${model}/samples`, { method: "POST", body: form });
      }
    }, id);
    await page.reload();
    await expect(page.getByRole("button", { name: /^Open sample/ }).first()).toBeVisible();
  });
  await shot(page, group, "Sample menu", "Hovering a sample.", async () => {
    await page.locator("figure.sample").first().hover();
    await page.waitForTimeout(300);
  });
  await shot(page, group, "Sample viewer", "A sample at full size.", () =>
    page.getByRole("button", { name: /^Open sample/ }).first().click());
  await page.keyboard.press("Escape");

  await shot(page, group, "Model with a copy", "Two identical files: one model, the copy listed under the file in use.", async () => {
    const body = await (await page.request.get("/api/models?kind=loras")).json();
    const grain = (body.models as { id: string; filename: string }[])
      .find((model) => model.filename === "film-grain-35mm.safetensors");
    if (!grain) throw new Error("no film-grain LoRA in /api/models");
    await page.goto(`/models/${grain.id}`);
    await expect(page.getByText("also at zz-backup/film-grain-35mm.safetensors")).toBeVisible();
  });

  await shot(page, group, "Not found", "A model id that does not exist.", () =>
    page.goto("/models/does-not-exist"), true);
});

test("Workflows", async ({ page, request }) => {
  watchConsole(page);
  const group = "Workflows";
  await shot(page, group, "List", "Every bundled workflow.", async () => {
    await page.goto("/workflows");
    await expect(page.getByRole("heading", { name: "Workflows" })).toBeVisible();
  });
  await shot(page, group, "Row actions", "A row's more-actions menu.", () =>
    page.getByRole("button", { name: /^More actions for/ }).first().click());
  await closePopovers(page);

  await shot(page, group, "Manifest editor", "Krea 2 Turbo, with the panel preview.", async () => {
    await page.getByRole("cell", { name: "Krea 2 Turbo", exact: true }).click();
    await expect(page.getByText("Panel preview")).toBeVisible();
  });
  await shot(page, group, "Exposed only", "The editor filtered to exposed params.", () =>
    page.getByRole("button", { name: "Exposed", exact: false }).first().click());
  await shot(page, group, "Editor bottom", "Scrolled to the hidden inputs.", () =>
    scrollToBottom(page));
  await shot(page, group, "Not found", "A workflow id that does not exist.", () =>
    page.goto("/workflows/does-not-exist"), true);

  // A workflow an agent made through forge mcp, badged in the list and on
  // its page (DESIGN §4.9).
  const sd15 = await (await request.get("/api/workflows/sd15")).json();
  const made = await request.post("/api/workflows", {
    data: {
      id: "qa-agent-made",
      name: "SD 1.5 (8 steps)",
      manifest: { ...sd15.manifest, name: "SD 1.5 (8 steps)" },
      api_json: sd15.api_json,
      agent: "llm:qwen3.5-9b",
    },
  });
  expect(made.status()).toBe(201);
  await shot(page, group, "Agent-made workflow", "Badged in the list (its hover, a native title, names the model).", async () => {
    await page.goto("/workflows");
    await expect(
      page.locator("tr", { hasText: "SD 1.5 (8 steps)" }).locator(".badge", { hasText: "by agent" }),
    ).toBeVisible();
  });
  await shot(page, group, "Agent-made workflow page", "The badge on the workflow's own page.", async () => {
    await page.locator("td .name", { hasText: "SD 1.5 (8 steps)" }).click();
    await expect(page.getByText("by agent")).toBeVisible();
  });
  await request.delete("/api/workflows/qa-agent-made").catch(() => {});
});

test("Templates", async ({ page }) => {
  watchConsole(page);
  const group = "Templates";
  await shot(page, group, "List", "The bundled Upscale 2× templates, one per family.", async () => {
    await connected(page, "/templates");
    await expect(page.getByRole("heading", { name: "Templates" })).toBeVisible();
  });
  await shot(page, group, "Bundled template", "Upscale 2×: what it sets, asks for and leaves open.", async () => {
    await page.getByRole("row", { name: /Krea 2 Turbo \(img2img\)/ }).click();
    await expect(page.getByLabel("Template name")).toHaveValue("Upscale 2×");
  });

  await shot(page, group, "Save as template", "Saving the panel: each input saved, asked or open.", async () => {
    await connected(page, "/generate");
    await pickWorkflow(page, /^Krea 2 Turbo$/);
    await page.getByRole("button", { name: "Reset to defaults" }).click();
    await page.locator('[data-param="prompt"] textarea').fill("a heron in reeds");
    await page.getByRole("button", { name: "Save as template" }).click();
    await page.getByLabel("Template name").fill("Quiet herons");
  });
  await shot(page, group, "Applied template", "The panel follows it: its strip says what it asks for.", async () => {
    await page.getByRole("button", { name: "Save template" }).click();
    await expect(page.locator(".from-template")).toContainText("Quiet herons");
  });
  await shot(page, group, "Picker with templates", "Templates as smaller rows under their workflow.", async () => {
    await page.locator(".workflow-card").click();
    await page.locator("[data-workflow-dialog] .template-option").filter({ hasText: "Quiet herons" })
      .scrollIntoViewIfNeeded();
  });
  await closePopovers(page);

  await shot(page, group, "Workflow's templates", "A workflow's page links each of its templates.", async () => {
    await page.goto("/workflows/krea2-img2img");
    await expect(page.locator("[data-workflow-templates]")).toBeVisible();
  });
  await shot(page, group, "User template", "One the user saved: deletable, linked to its workflow.", async () => {
    await page.goto("/templates");
    await page.getByRole("cell", { name: "Quiet herons" }).click();
    await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
  });
  await shot(page, group, "Not found", "A template id that does not exist.", () =>
    page.goto("/templates/does-not-exist"), true);
});

test("Inpaint", async ({ page }) => {
  watchConsole(page);
  const group = "Inpaint";
  await shot(page, group, "Reuse image", "Everything that takes a picture, its own family first.", async () => {
    await connected(page, "/generate");
    await page.locator(".tile .surface").first().click();
    await page.getByRole("button", { name: "Reuse image" }).click();
    await expect(page.locator("[data-reuse-menu]")).toBeVisible();
  });
  await shot(page, group, "Inpaint panel", "Reused into Illustrious XL (inpaint): the picture, the prompt, the Mask section.", async () => {
    await page.locator("[data-reuse-menu] .reuse-option", {
      hasText: "Illustrious XL (inpaint)",
    }).click();
    await expect(page.locator(".workflow-card")).toContainText("Illustrious XL (inpaint)");
    await page.locator('[data-group="section:mask"]').scrollIntoViewIfNeeded();
  });

  const canvas = page.locator("[data-mask-canvas]");
  const stroke = async () => {
    await expect(canvas).toHaveAttribute("data-ready", "true");
    const box = (await canvas.boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.6);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) {
      await page.mouse.move(
        box.x + box.width * (0.3 + 0.4 * (i / 12)),
        box.y + box.height * (0.6 - 0.15 * Math.sin(i / 2)),
      );
    }
    await page.mouse.up();
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.3);
  };
  await shot(page, group, "Mask editor", "A stroke in the tint; the brush ring follows the pointer.", async () => {
    await page.getByRole("button", { name: "Mask: paint the mask" }).click();
    await stroke();
  });
  await shot(page, group, "Mask editor, white", "The same mask drawn solid white.", () =>
    page.getByRole("dialog").getByRole("radio", { name: "White" }).click());
  await shot(page, group, "Mask painted", "Done: the panel's thumbnail follows the White view.", async () => {
    await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("button", { name: "Mask: edit the mask" })).toBeVisible();
    await page.locator('[data-group="section:mask"]').scrollIntoViewIfNeeded();
  });
  // Back to the tint, which is the default every other shot assumes.
  await page.getByRole("button", { name: "Mask: edit the mask" }).click().catch(() => {});
  await page.getByRole("dialog").getByRole("radio", { name: "Tint" }).click().catch(() => {});
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click().catch(() => {});

  await shot(page, group, "Mask section collapsed", "Mask, grow and feather folded under one head.", () =>
    page.locator('[data-group="section:mask"] button.group-head').click());
  await page.locator('[data-group="section:mask"] button.group-head').click().catch(() => {});
  await shot(page, group, "Mask cleared", "A picture of another size: the mask goes, and says why.", async () => {
    await page.locator('[data-param="image"] input[type="file"]').setInputFiles(
      // Any picture of another size than the run's: a screenshot from docs/.
      join(dirname(fileURLToPath(import.meta.url)), "../../docs/screenshots/phase-1/gallery-table.png"),
    );
    await expect(page.locator('[data-param="mask"]')).toContainText("so it was cleared");
  });
});

test("Frame interpolation", async ({ page }) => {
  watchConsole(page);
  const group = "Frame interpolation";
  await connected(page, "/generate");
  await shot(page, group, "Empty panel", "The first workflow that takes a video: video, multiplier, model.", () =>
    pickWorkflow(page, /Frame Interpolation/));
  await shot(page, group, "Video attached", "A clip in the video param: a player, its size and length.", async () => {
    // Drawn by ffmpeg rather than committed: two seconds of its test card.
    const clip = join(out!, "clip.mp4");
    execFileSync("ffmpeg", [
      "-nostdin", "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=size=320x192:rate=12:duration=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", clip,
    ]);
    await page.locator('[data-param="video"] input[type="file"]').setInputFiles(clip);
    await expect(page.locator('[data-param="video"] video')).toBeVisible();
    await expect(page.locator('[data-param="video"]')).toContainText("320×192");
  });
});

test("MOSS-Image", async ({ page }) => {
  watchConsole(page);
  const group = "MOSS-Image";
  await connected(page, "/generate");

  /** One workflow's panel as it opens, then with Advanced open at its end. */
  const panel = async (name: RegExp, label: string, note: string, advanced: string) => {
    await shot(page, group, label, note, () => pickWorkflow(page, name));
    await shot(page, group, `${label}, advanced`, advanced, async () => {
      // Advanced opens by itself when a param in it needs attention (a
      // LoRA file the fake library does not have), so only open it if shut.
      const head = page.getByRole("button", { name: /^Advanced/ });
      if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
      await scrollToBottom(page);
    });
  };

  await panel(
    /^MOSS-Image$/,
    "Text to image",
    "Prompt, the enhancer switch (on by default), a real negative, model and size.",
    "Sampling, skip-layer guidance, the loaders; Enhancer length shows while enhance is on.",
  );
  await panel(
    /^MOSS-Image \(layout\)/,
    "Layout",
    "Prompt and the layout canvas, shaped like Size; empty, it says how to start.",
    "The same sampling set as text to image, no enhancer.",
  );
  const canvas = page.locator("[data-boxes-canvas]");
  /** Drag across the canvas between two points given as fractions of it. */
  const drag = async (from: [number, number], to: [number, number]) => {
    const box = (await canvas.boundingBox())!;
    await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) {
      await page.mouse.move(
        box.x + box.width * (from[0] + (to[0] - from[0]) * (i / 8)),
        box.y + box.height * (from[1] + (to[1] - from[1]) * (i / 8)),
      );
    }
    await page.mouse.up();
  };
  await shot(page, group, "Layout, a box drawn", "Dragged on the canvas: box 1, selected, its fields underneath.", async () => {
    await page.locator('[data-param="boxes"]').scrollIntoViewIfNeeded();
    await drag([0.15, 0.3], [0.85, 0.95]);
    await page.getByLabel("Box caption").fill("a fox asleep on a mossy stone");
    await page.getByLabel("Character").check();
    await expect(page.locator('[data-box="1"]')).toBeVisible();
  });
  await shot(page, group, "Layout, a text box", "A second box made a text box: the words to render, and how they look.", async () => {
    await drag([0.05, 0.05], [0.95, 0.25]);
    await page.getByRole("radio", { name: "Text" }).click();
    await page.getByLabel("Box text").fill("SLEEPING FOX");
    await page.getByLabel("Box caption").fill("tall cream serif capitals across the top");
    await page.getByLabel("Add a colour").click();
    await expect(page.locator('[data-box="2"]')).toContainText("SLEEPING FOX");
  });
  await shot(page, group, "Layout, wide size", "16:9: the canvas takes the new shape, and the boxes keep their places.", async () => {
    await page.getByRole("button", { name: "16:9", exact: true }).click();
    await page.locator('[data-param="boxes"]').scrollIntoViewIfNeeded();
  });
  await shot(page, group, "Layout, Poster template", "The bundled Poster template: the official example's six boxes.", async () => {
    await page.locator(".workflow-card").click();
    await page.locator("[data-workflow-dialog] .template-option").filter({ hasText: "Poster" }).click();
    await expect(page.locator(".from-template")).toContainText("Poster");
    await expect(page.locator('[data-box="6"]')).toBeVisible();
    await page.locator('[data-param="boxes"]').scrollIntoViewIfNeeded();
  });
  await shot(page, group, "Layout job's details", "The Poster run: its layout listed box by box, in the model's order.", async () => {
    await page.getByRole("button", { name: "Generate", exact: true }).click();
    const tile = page.locator(".tile").filter({ hasText: "Dark fantasy" }).first();
    await expect(tile).toBeVisible({ timeout: 30_000 });
    await tile.locator(".surface").click();
    await expect(page.locator(".layout-boxes")).toBeVisible();
    await page.locator(".layout-boxes").scrollIntoViewIfNeeded();
  });
  await closePopovers(page);
  await connected(page, "/generate");
  await panel(
    /^MOSS-Image \(edit\)/,
    "Edit",
    "A picture and an instruction; the edit LoRA does the rest.",
    "Megapixels, sampling, the edit LoRA and its strength, the loaders.",
  );
  await panel(
    /^MOSS-Image \(depth control\)/,
    "Depth control",
    "A photo whose depth is kept, the prompt, control strength and how long it holds.",
    "Megapixels, sampling, shift, the control LoRA, the loaders.",
  );
  await panel(
    /^MOSS-Image \(img2img\)/,
    "img2img",
    "The family img2img shape: image, creativity, scale, prompt, negative.",
    "The upscale-model switch (off, so no picker) and the sampling set.",
  );
  await shot(page, group, "img2img, upscale model on", "Ticked, the upscale-model picker appears, empty: generating asks for a file.", async () => {
    await page.locator('[data-param="use_upscale_model"] input[type="checkbox"]').check();
    await page.locator('[data-param="upscale_model"]').scrollIntoViewIfNeeded();
  });
  await panel(
    /^MOSS-Image \(inpaint\)/,
    "Inpaint",
    "Image, prompt, negative, creativity, and the Mask section.",
    "The sampling set and the loaders.",
  );
});

test("Downloads", async ({ page }) => {
  watchConsole(page);
  const group = "Downloads";
  await shot(page, group, "Empty", "Nothing queued: how to start a worker.", async () => {
    await connected(page, "/downloads");
    await expect(page.getByText("No downloads queued.")).toBeVisible();
  });
  // Every state at once, written the way the app and `forge models --queue`
  // write the folder; the running row's heartbeat is fresh for a minute.
  const dataDir = process.env.FORGEUI_E2E_DATA_DIR ??
    join(dirname(fileURLToPath(import.meta.url)), ".tmp-qa-data");
  seedDownloads(dataDir);
  await shot(page, group, "Queue", "Running, pending, failed (with why), interrupted; done hidden.", async () => {
    await connected(page, "/downloads");
    await expect(page.getByText("weights 40%")).toBeVisible();
  });
  await shot(page, group, "Show done", "Finished rows too: the model each fetched, waiting for import.", async () => {
    await page.getByLabel(/show done/).check();
    await expect(page.getByText("CyberRealistic · v9.0")).toBeVisible();
  });
  await shot(page, group, "Logs", "A run's log, one tab per run.", async () => {
    await page.locator("tr", { hasText: "CyberRealistic" }).getByRole("button", { name: "Logs" }).click();
    await expect(page.locator("pre.log")).toContainText("wrote");
  });
  await shot(page, group, "Added to top", "Ctrl-free: two buttons. One added, one already queued, one not a link.", async () => {
    await page.locator("tr", { hasText: "CyberRealistic" }).getByRole("button", { name: "Logs" }).click();
    await page.getByLabel("Links to queue").fill(
      "https://civitai.red/models/77777?modelVersionId=88888\n" +
        "https://civitai.red/models/4201?modelVersionId=130072\nnot a link",
    );
    await page.getByRole("button", { name: /Add to top/ }).click();
    await expect(page.getByText(/already queued/)).toBeVisible();
  });
});

test("ComfyUI, Telemetry, Settings", async ({ page }) => {
  watchConsole(page);
  // Loaded directly rather than through the rail: a bare /comfy is the app's
  // screen, and the iframe inside it is what reaches the proxy.
  await shot(page, "ComfyUI", "Editor", "The embedded editor (a stand-in here).", async () => {
    await connected(page, "/comfy");
    await page.waitForTimeout(1_500);
  });
  await shot(page, "ComfyUI", "Editing a workflow", "Krea 2 Turbo, with the Save & return toolbar.", async () => {
    await connected(page, "/comfy?workflow=krea2");
    await page.waitForTimeout(1_500);
  });

  const group = "Telemetry";
  await shot(page, group, "API requests", "The default report, bars.", async () => {
    await page.goto("/telemetry");
    await expect(page.locator(".chart svg")).toBeVisible();
  });
  await shot(page, group, "Line graph", "The smoothed line.", () =>
    page.getByRole("button", { name: "Line" }).click());
  await page.getByRole("button", { name: "Bars" }).click().catch(() => {});
  await shot(page, group, "Raw entry", "A row's sidebar.", async () => {
    await page.locator("tbody tr").first().click();
    await expect(page.locator(".sidebar")).toBeVisible();
  });
  await page.keyboard.press("Escape");
  for (const report of ["Output Size", "Model Size", "Memory Usage", "Telemetry Log Size"]) {
    await shot(page, group, report, `The ${report} report.`, () =>
      page.getByRole("button", { name: new RegExp(report) }).click());
  }

  await shot(page, "Settings", "Top", "Connection, with the log open.", async () => {
    await page.goto("/settings");
    await expect(page.getByRole("heading", { name: "ComfyUI connection" })).toBeVisible();
    await page.getByRole("button", { name: "View log" }).click();
  });
  await shot(page, "Settings", "Bottom", "Storage, keyboard, maintenance.", () =>
    scrollToBottom(page));
});

test("edge states", async ({ page }) => {
  watchConsole(page);
  const group = "Edge";
  await shot(page, group, "Server unreachable", "Every /api request refused.", async () => {
    await page.route("**/api/**", (route) => route.abort());
    await page.goto("/generate");
    await expect(page.getByText("Is the ForgeUI server still running?")).toBeVisible();
  }, true);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await shot(page, group, "Queue strip collapsed", "The strip folded away.", async () => {
    await connected(page, "/gallery");
    await page.getByLabel("Collapse the queue strip").click();
  });
  await page.getByLabel("Show the queue").click().catch(() => {});
});

/** Half of a 1920×1080 screen, the window beside an editor (narrow.spec.ts). */
test("half a screen", async ({ page }) => {
  watchConsole(page);
  await page.setViewportSize({ width: 960, height: 990 });
  const group = "Narrow 960";
  const screens: [string, string][] = [
    ["Generate", "/generate"],
    ["Gallery", "/gallery"],
    ["Models", "/models"],
    ["Downloads", "/downloads"],
    ["Workflows", "/workflows"],
    ["Templates", "/templates"],
    ["Telemetry", "/telemetry"],
    ["Settings", "/settings"],
  ];
  for (const [title, path] of screens) {
    await shot(page, group, title, `${path} at half a screen.`, () => connected(page, path));
  }
  await shot(page, group, "Generate focused", "A tile opened, narrow.", async () => {
    await connected(page, "/generate");
    await page.locator(".tile .surface").first().click();
    await expect(page.getByRole("button", { name: "Reuse parameters →" })).toBeVisible();
  });
  await shot(page, group, "Gallery viewer", "The viewer, narrow.", async () => {
    await connected(page, "/gallery");
    await page.locator(".tile .surface").first().click();
    await expect(page.getByText("Files")).toBeVisible();
  });
  const id = await aLora(page).catch(() => null);
  await shot(page, group, "Model page", "A LoRA's page, narrow.", () =>
    page.goto(`/models/${id}`));
  await shot(page, group, "Manifest editor", "The editor, narrow.", async () => {
    await page.goto("/workflows");
    await page.getByRole("cell", { name: "Krea 2 Turbo", exact: true }).click();
  });
});
