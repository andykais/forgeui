import { expect, test } from "@playwright/test";

/**
 * The one end-to-end flow §14.1 asks for: submit a job, watch progress, see
 * the output card appear, refresh, and confirm it is still there. Everything
 * below the browser is real — the Deno server, SQLite, the job pipeline and a
 * managed ComfyUI child process (the fake one).
 */
test("submit, watch progress, see the card, refresh, still there", async ({ page }) => {
  await page.goto("/generate");

  // The shell comes up with the rail and the queue strip.
  await expect(page.getByRole("navigation", { name: "Screens" })).toBeVisible();
  await expect(page.getByText("ComfyUI connected")).toBeVisible();

  // Pick a workflow through the card's picker popover (§11.2).
  await page.locator(".workflow-card").click();
  await page.getByRole("button", { name: /^Krea 2 Turbo$/ }).click();
  await expect(page.locator('[data-panel-loading="false"]')).toBeVisible();
  await expect(page.locator(".workflow-card")).toContainText("Krea 2 Turbo");

  // The panel renders from the manifest alone, whatever it declares.
  const prompt = page.locator('[data-param="prompt"] textarea');
  await expect(prompt).toBeVisible();
  await expect(page.locator('[data-param="size"]')).toBeVisible();
  await expect(page.locator('[data-param="seed"]')).toBeVisible();

  // Required params gate the Generate button (§11.3).
  const generate = page.getByRole("button", { name: "Generate", exact: true });
  await expect(generate).toBeDisabled();

  const promptText = `a heron in reeds, take ${Date.now()}`;
  await prompt.fill(promptText);
  await expect(generate).toBeEnabled();

  const before = await page.locator(".tile").count();
  await generate.click();

  // Progress arrives over the websocket, then the card lands in the grid.
  await expect(page.locator(".tile")).toHaveCount(before + 1, { timeout: 30_000 });
  const tile = page.locator(".tile").first();
  await expect(tile).toContainText(promptText.slice(0, 20));

  // A refresh loses nothing: the row and its output come from the database.
  await page.reload();
  await expect(page.locator(".tile").first()).toContainText(promptText.slice(0, 20));

  // The same output is in the gallery, with its day divider.
  await page.getByRole("link", { name: "Gallery" }).click();
  await expect(page.getByText("Today")).toBeVisible();
  await expect(page.locator(".tile").first()).toContainText(promptText.slice(0, 20));

  // Opening it shows the viewer with the sidecar's metadata.
  await page.locator(".tile .surface").first().click();
  await expect(page.getByRole("button", { name: "Reuse parameters →" })).toBeVisible();
  await expect(page.getByText("Files")).toBeVisible();
  await expect(page.getByText("Krea 2 Turbo", { exact: false }).first()).toBeVisible();
  // The sidecar's own numbers, not the row's.
  await expect(page.getByText("duration")).toBeVisible();

  // The id goes to the clipboard, because everything outside this window
  // names an output by it — the MCP bridge's `attach_input` among them. The
  // button says so afterwards; reading the clipboard back needs a permission
  // prompt headless Chromium will not answer.
  await page.getByLabel("Copy output id").click();
  await expect(page.getByRole("button", { name: "Copy output id" }))
    .toContainText("Copied");

  // The note (§6.2): typed here, saved on blur, and really on the server —
  // which is checked through the API rather than by reading the box back,
  // because the box would say the right thing either way.
  const note = `the wing is bent, take ${Date.now()}`;
  await page.getByLabel("Notes").fill(note);
  await page.getByLabel("Notes").blur();
  await expect(async () => {
    const body = await (await page.request.get("/api/outputs?q=bent")).json();
    expect(body.outputs[0]?.notes).toBe(note);
  }).toPass({ timeout: 5000 });

  // Escape returns to the grid (§11.4).
  await page.keyboard.press("Escape");
  await expect(page.getByPlaceholder("Search prompts…")).toBeVisible();
});

test("the workflows screen lists the bundled workflows", async ({ page }) => {
  await page.goto("/workflows");
  await expect(page.getByRole("heading", { name: "Workflows" })).toBeVisible();
  // One of each kind, by the name its manifest carries today. This list
  // went stale silently once already, which is what a `name` assertion is
  // for: the row is what the Generate picker offers.
  for (
    const name of [
      "Krea 2 Turbo",
      "Krea 2 Turbo (img2img)",
      "Illustrious XL",
      "Anima",
      "Flux.2 Klein",
      "Z-Image Turbo",
      "Stable Diffusion 1.5",
      "LTX-2.3 Image to Video",
      "ACE-Step Song",
    ]
  ) {
    await expect(page.getByRole("cell", { name, exact: true })).toBeVisible();
  }

  // The manifest editor opens with the panel preview beside the inputs (§4.7).
  await page.getByRole("cell", { name: "Krea 2 Turbo", exact: true }).click();
  await expect(page.getByText("Panel preview")).toBeVisible();
  // The chain row is synthetic and excluded from the literal-input count.
  await expect(page.getByText("synthetic · rewrites the graph")).toBeVisible();
  await expect(page.getByText(/plus the synthetic LoRA chain/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Save manifest" })).toBeVisible();
});

test("settings shows the connection, the folders and the bindings", async ({ page }) => {
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "ComfyUI connection" })).toBeVisible();
  await expect(page.getByText("--output-directory")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Model folders" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Keyboard" })).toBeVisible();
  await expect(page.getByText("select_prev")).toBeVisible();

  // Reindex is the only maintenance action in Phase 1 (§M4). Match the count
  // the run reports, not the word "sidecars" — that is also in the static
  // description above the button, so a bare /sidecars/ passes before the run
  // finishes and then breaks strict mode once the result lands beside it.
  await page.getByRole("button", { name: "Run reindex" }).click();
  await expect(page.getByText(/\d+ outputs from \d+ sidecars/)).toBeVisible();
});

/**
 * The UI preferences of §3.1 live in `config.yaml`, which means they have to
 * take effect at once *and* survive a reload. Nothing asserted either until
 * the tiles / table toggle turned out to be silently doing nothing.
 */
/**
 * Unload VRAM (§11.2): the bridge's `free_vram`, as a button, for restarting
 * an LLM while ComfyUI still holds the last run's weights.
 */
test("settings can ask ComfyUI to unload its models", async ({ page }) => {
  await page.goto("/settings");
  await expect(page.getByText("ComfyUI connected")).toBeVisible();
  const button = page.getByRole("button", { name: "Unload VRAM" });
  await expect(button).toBeEnabled();
  await button.click();
  await expect(page.getByText(/ComfyUI unloaded its models/)).toBeVisible();
  await expect(button).toBeEnabled();
});

test("ui preferences take effect and persist", async ({ page }) => {
  await page.goto("/gallery");
  await expect(page.getByPlaceholder("Search prompts…")).toBeVisible();

  // Tiles → table.
  await page.getByRole("button", { name: "Table", exact: true }).click();
  await expect(page.locator("table")).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Prompt" })).toBeVisible();
  await expect(page.locator(".tile")).toHaveCount(0);

  // The rail expands to its labelled form.
  await page.getByRole("button", { name: "Expand the rail" }).click();
  await expect(page.getByRole("link", { name: "Gallery" })).toContainText("Gallery");

  // Both are on the config, not just in the page.
  const config = await page.evaluate(() =>
    fetch("/api/config").then((response) => response.json())
  );
  expect(config.ui.tile_size.gallery).toBe("table");
  expect(config.ui.rail_expanded).toBe(true);

  // …so a reload comes back the same way.
  await page.reload();
  await expect(page.locator("table")).toBeVisible();
  await expect(page.getByRole("link", { name: "Gallery" })).toContainText("Gallery");

  // Put it back, and check the other direction persists too.
  await page.getByRole("button", { name: "Small tiles", exact: true }).click();
  await page.getByRole("button", { name: "Collapse the rail" }).click();
  await expect(page.locator("table")).toHaveCount(0);
  const restored = await page.evaluate(() =>
    fetch("/api/config").then((response) => response.json())
  );
  expect(restored.ui.tile_size.gallery).toBe("small");
  expect(restored.ui.rail_expanded).toBe(false);
});

/**
 * The read-only model scan of §M4 reaching the browser: the e2e server drops
 * two fixture LoRAs in a folder and points `model_folders.loras` at it.
 */
test("the LoRA picker lists the scanned folder, and rows link their strengths", async ({
  page,
}) => {
  await page.goto("/generate");
  await page.locator(".workflow-card").click();
  await page.getByRole("button", { name: /^Krea 2 Turbo$/ }).click();
  await expect(page.locator('[data-panel-loading="false"]')).toBeVisible();

  await page.getByRole("button", { name: /Add/ }).click();
  const option = page.getByRole("button", { name: /film-grain-35mm/ });
  await expect(option).toBeVisible();
  await expect(page.getByRole("button", { name: /soft-studio-light/ })).toBeVisible();
  await option.click();

  // Linked strengths are the default; ⛓ splits them into two (§11.3). The
  // row is labelled by what the workflow binds — the path under the loras
  // folder — and `exact` keeps the slider apart from its number box.
  const lora = "film-grain-35mm.safetensors";
  await expect(page.getByLabel(`${lora} strength`, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Unlink strengths" }).click();
  await expect(page.getByLabel(`${lora} model strength`, { exact: true }))
    .toBeVisible();
  await expect(page.getByLabel(`${lora} clip strength`, { exact: true }))
    .toBeVisible();

  // Already-added LoRAs stay listed, marked rather than offered twice.
  await page.getByRole("button", { name: /Add/ }).click();
  await expect(page.getByText("added")).toBeVisible();
});

/**
 * The model library, end to end (§8.1, §8.3): the folders are scanned and
 * hashed at boot, a generation that used a LoRA is findable from that LoRA's
 * page, and promoting it to a sample gives the model a thumbnail.
 *
 * It runs last because it leaves a job, a sample and a renamed model behind,
 * and the tests above expect a quiet data dir.
 */
test("scan, hash, then find a generation from the model that made it", async ({
  page,
}) => {
  // Generate with a LoRA, so there is something to attribute.
  await page.goto("/generate");
  await page.locator(".workflow-card").click();
  await page.getByRole("button", { name: /^Krea 2 Turbo$/ }).click();
  await expect(page.locator('[data-panel-loading="false"]')).toBeVisible();

  const promptText = `a heron in reeds, models take ${Date.now()}`;
  await page.locator('[data-param="prompt"] textarea').fill(promptText);
  await page.getByRole("button", { name: /Add/ }).click();
  await page.getByRole("button", { name: /film-grain-35mm/ }).click();
  await page.getByRole("button", { name: "Generate", exact: true }).click();
  await expect(page.locator(".tile").first()).toContainText(promptText.slice(0, 20), {
    timeout: 30_000,
  });

  // The Models screen lists what the scan found, hashed by now. The rail
  // slot is live rather than the disabled placeholder Phase 1 shipped.
  await page.getByRole("link", { name: "Models" }).click();
  await expect(page).toHaveURL(/\/models$/);
  await page.getByRole("button", { name: "loras" }).click();
  const card = page.locator('[data-model]').filter({ hasText: "film-grain-35mm" });
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute("data-hashing", "false", { timeout: 30_000 });

  // Its page: the header is editable in place, and the outputs are there.
  await card.getByText("film-grain-35mm").first().click();
  const name = page.getByLabel("Display name");
  await expect(name).toHaveValue("film-grain-35mm");
  await name.fill("Film grain 35mm");
  await name.blur();
  await expect(page.getByText("1 output")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator(".tile").first()).toBeVisible();

  // The count is a link into the gallery filtered to this model (§11.2).
  await page.getByText("1 output").click();
  await expect(page).toHaveURL(/\/gallery\?models=[0-9a-f]{64}/);
  await expect(page.locator(".tile")).toHaveCount(1);
  await expect(page.locator(".tile").first()).toContainText(promptText.slice(0, 20));

  // Promote it to a sample of that LoRA, from the viewer.
  await page.locator(".tile .surface").first().click();
  await page.getByRole("button", { name: "Save as sample" }).click();
  await page.getByRole("button", { name: "Film grain 35mm lora", exact: true })
    .click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText(/Saved as 1 sample/)).toBeVisible();

  // The sample is on the model page, and can become its thumbnail (§8.3).
  await page.keyboard.press("Escape");
  await page.goto("/models?class=lora");
  await page.getByText("Film grain 35mm").first().click();
  await expect(page.getByText("Samples")).toBeVisible();
  const sample = page.locator("figure").first();
  await expect(sample).toBeVisible();
  await sample.hover();
  await page.getByLabel(/Set .* as thumbnail/).click();
  await expect(page.getByText("thumbnail")).toBeVisible();
});

test("Alt+W opens the workflow picker, from the prompt too, and closes it", async ({
  page,
}) => {
  await page.goto("/generate?workflow=krea2");
  await expect(page.getByText("ComfyUI connected")).toBeVisible();
  await expect(page.locator('[data-panel-loading="false"]')).toBeVisible();
  const dialog = page.locator("[data-workflow-dialog]");

  // With the caret in the prompt: the chord types nothing, so it still answers.
  const prompt = page.locator('[data-param="prompt"] textarea').first();
  await prompt.click();
  await page.keyboard.press("Alt+w");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Alt+W");

  // The same chord closes it, and nothing was typed into the prompt.
  await page.keyboard.press("Alt+w");
  await expect(dialog).toBeHidden();
  await expect(prompt).not.toHaveValue(/[w∑]$/);

  // And from nowhere in particular; Escape closes it as before.
  await page.locator("body").click({ position: { x: 900, y: 600 } });
  await page.keyboard.press("Alt+w");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("a binding that names the space bar opens the picker with it", async ({
  page,
  request,
}) => {
  // The space bar's `key` is " "; `Space` in config.yaml has to mean it.
  const before = (await (await request.get("/api/config")).json()).keys.open_workflows;
  const patched = await request.patch("/api/config", {
    data: { keys: { open_workflows: ["Ctrl+Shift+Space"] } },
  });
  expect(patched.ok()).toBe(true);
  try {
    await page.goto("/generate?workflow=krea2");
    await expect(page.getByText("ComfyUI connected")).toBeVisible();
    await expect(page.locator('[data-panel-loading="false"]')).toBeVisible();
    const dialog = page.locator("[data-workflow-dialog]");
    await page.locator('[data-param="prompt"] textarea').first().click();
    await page.keyboard.press("Control+Shift+Space");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Ctrl+Shift+Space");
    await page.keyboard.press("Control+Shift+Space");
    await expect(dialog).toBeHidden();
  } finally {
    await request.patch("/api/config", { data: { keys: { open_workflows: before } } });
  }
});
