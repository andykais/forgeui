import { assertEquals } from "@std/assert";

/**
 * `scripts/comfy-pins.sh` is what `setup-comfy.sh` installs for the contract
 * tests; the Containerfile's ARG defaults are what ships. They are kept as
 * two copies so the image builds without reading a script, and this is what
 * stops them drifting: a ComfyUI or node pack bumped in one place only would
 * have the tests pass against something no user runs.
 */

function assignments(text: string, pattern: RegExp): Map<string, string> {
  const out = new Map<string, string>();
  for (const match of text.matchAll(pattern)) out.set(match[1]!, match[2]!);
  return out;
}

Deno.test("the Containerfile ships the ComfyUI and node packs the tests pin", async () => {
  const pins = assignments(
    await Deno.readTextFile("scripts/comfy-pins.sh"),
    /^([A-Z_]+)=(\S+)$/gm,
  );
  const args = assignments(
    await Deno.readTextFile("Containerfile"),
    /^ARG ([A-Z_]+)=(\S+)$/gm,
  );
  // Every pin, so a pack added to comfy-pins.sh is held to it without a list
  // kept here as well.
  assertEquals(
    pins.has("COMFY_VERSION"),
    true,
    "comfy-pins.sh has no COMFY_VERSION",
  );
  for (const name of pins.keys()) {
    assertEquals(
      args.get(name),
      pins.get(name),
      `Containerfile ARG ${name} differs from scripts/comfy-pins.sh`,
    );
  }
});
