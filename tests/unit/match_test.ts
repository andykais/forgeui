import { assertEquals } from "@std/assert";
import {
  linkGeneration,
  type MatchCandidate,
  matchModel,
} from "../../src/models/match.ts";

const model = (
  name: string,
  over: Partial<MatchCandidate> = {},
): MatchCandidate => ({
  id: name,
  name,
  display_name: name,
  present: true,
  hash: null,
  version_id: null,
  names: [name],
  ...over,
});

const HASH = "abcdef0123" + "4".repeat(54);
const grain = model("style/Grain.safetensors", { hash: HASH, version_id: 7 });
const other = model("other.safetensors", { hash: "b".repeat(64) });
const fresh = model("fresh.safetensors");
const library = [grain, other, fresh];
const found = (
  ref: Parameters<typeof matchModel>[0],
  models: MatchCandidate[] = library,
) => matchModel(ref, models)?.name ?? null;

Deno.test("matchModel: a hash of the file decides, whatever it is called", () => {
  assertEquals(found({ hash: HASH, name: "other.safetensors" }), grain.name);
  assertEquals(found({ hash: `sha256:${HASH}` }), grain.name);
  assertEquals(found({ hash: "ABCDEF0123", name: "x" }), grain.name);
  assertEquals(found({ hash: "abc" }), null, "too short to mean anything");
});

Deno.test("matchModel: a file hash that is not here rules its namesakes out", () => {
  const name = "grain.safetensors";
  assertEquals(found({ name, hash: "9".repeat(64) }), null);
  assertEquals(found({ name, hash: "9999999999" }), null);
  // Nobody has hashed this one yet, so it may be the one.
  assertEquals(
    found({ name: "fresh", hash: "9999999999" }),
    fresh.name,
  );
  // A1111's twelve digits for a LoRA are of its weights, and say nothing.
  assertEquals(found({ name, hash: "999999999999" }), grain.name);
});

Deno.test("matchModel: Civitai's version id, and not another version", () => {
  assertEquals(found({ version_id: 7, name: "Film Grain" }), grain.name);
  assertEquals(found({ version_id: 8, name: "grain" }), null);
  assertEquals(found({ version_id: 8, name: "other" }), other.name);
  // Two files of one version: the name tells them apart, or nothing does.
  const pair = [
    model("a.safetensors", { version_id: 7 }),
    model("b.safetensors", { version_id: 7 }),
  ];
  assertEquals(found({ version_id: 7, name: "b" }, pair), "b.safetensors");
  assertEquals(found({ version_id: 7, name: "Film Grain" }, pair), null);
});

Deno.test("matchModel: a name, without its folder or extension", () => {
  for (
    const name of ["style\\Grain.safetensors", "grain", "elsewhere/grain.ckpt"]
  ) assertEquals(found({ name }), grain.name, name);
  assertEquals(found({ name: "grai" }), null);
  // Two of one name: the folder settles it, and without one nothing does.
  const pair = [model("a/x.safetensors"), model("b/x.safetensors")];
  assertEquals(found({ name: "b/x" }, pair), "b/x.safetensors");
  assertEquals(found({ name: "x" }, pair), null);
  // Unless only one of them still has its file.
  const gone = [{ ...pair[0]!, present: false }, pair[1]!];
  assertEquals(found({ name: "x" }, gone), "b/x.safetensors");
});

Deno.test("linkGeneration looks for a model among models and a LoRA among LoRAs", () => {
  const linked = linkGeneration({
    from: "a1111-infotext",
    model: "other",
    loras: [{ name: "grain", weight: 0.5 }, { name: "other" }],
  }, { models: [other], loras: [grain] });
  assertEquals(linked.forgeui_model?.name, other.name);
  assertEquals(linked.loras?.map((lora) => lora.forgeui_model?.name), [
    grain.name,
    undefined,
  ]);
  assertEquals(linked.loras?.[0]?.weight, 0.5);
});
