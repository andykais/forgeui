import { readFileSync } from "node:fs";

/**
 * The app's version, from the one place it is written (`deno.json` at the
 * repository root), for `vite.config.ts` and `vitest.config.ts` to bake into
 * the bundle: thumbnail URLs carry it (`lib/media.ts`), so a release is a new
 * URL and a year-long browser cache cannot serve an old picture.
 *
 * There is no fallback. A made-up version such as "dev" would be the same
 * string in every release built without the file, and a browser would keep
 * the first release's thumbnails for a year. A build that cannot see
 * `deno.json` — a container stage that copied only `src/frontend/` — fails
 * here and says so.
 */
export function appVersion(): string {
  const url = new URL("../../deno.json", import.meta.url);
  let text: string;
  try {
    text = readFileSync(url, "utf8");
  } catch (cause) {
    throw new Error(
      `the frontend build reads the app version from ${url.pathname}, ` +
        "which is not there; copy deno.json into the build " +
        "(the Containerfile's frontend stage does)",
      { cause },
    );
  }
  const version = JSON.parse(text).version;
  if (typeof version !== "string" || version.length === 0) {
    throw new Error(`${url.pathname} has no "version"`);
  }
  return version;
}
