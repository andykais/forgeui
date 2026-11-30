import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { readFileSync } from "node:fs";

/**
 * The SPA is built into `dist/` and served by the Deno process (§2). In dev
 * the API, the websocket and the ComfyUI proxy are forwarded to that process,
 * so the app behaves the same either way.
 */
const backend = process.env.FORGEUI_URL ?? "http://127.0.0.1:7777";

/**
 * The app's version, from the one place it is written (`deno.json`), baked
 * into the bundle so thumbnail URLs can carry it (`lib/media.ts`): a release
 * is a new URL, and a year-long browser cache cannot serve an old picture.
 */
const version: string = JSON.parse(
  readFileSync(new URL("../../deno.json", import.meta.url), "utf8"),
).version;

export default defineConfig({
  plugins: [svelte()],
  define: { __FORGEUI_VERSION__: JSON.stringify(version) },
  server: {
    port: 5173,
    proxy: {
      "/api": { target: backend, changeOrigin: true },
      // `/comfy/…` only: a bare `/comfy` is the app's ComfyUI screen.
      "^/comfy/": { target: backend, changeOrigin: true, ws: true },
      "/ws": { target: backend, ws: true },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // One file each keeps the embedded build easy to reason about.
    assetsInlineLimit: 0,
  },
});
