import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { readFileSync } from "node:fs";

/**
 * The app's version, from the one place it is written (`deno.json`), baked
 * into the bundle so thumbnail URLs can carry it (`lib/media.ts`): a release
 * is a new URL, and a year-long browser cache cannot serve an old picture.
 */
const version: string = JSON.parse(
  readFileSync(new URL("../../deno.json", import.meta.url), "utf8"),
).version;

/** Component tests for the param panel (§14.1) run against jsdom. */
export default defineConfig({
  plugins: [svelte({ hot: false })],
  define: { __FORGEUI_VERSION__: JSON.stringify(version) },
  // Without this, Svelte's server build is resolved and mount() is missing.
  resolve: { conditions: ["browser"] },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts"],
    setupFiles: ["./src/test-setup.ts"],
  },
});
