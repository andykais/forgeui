import { assert, assertEquals, assertThrows } from "@std/assert";
import { keyBetween, keysBetween } from "../../src/downloads/order.ts";

Deno.test("order keys sort between their neighbours (DESIGN-DOWNLOAD-QUEUE §2.2)", () => {
  const first = keyBetween(null, null);
  const after = keyBetween(first, null);
  const before = keyBetween(null, first);
  assert(before < first && first < after);
  const middle = keyBetween(first, after);
  assert(first < middle && middle < after);
  assertThrows(() => keyBetween(after, first), RangeError);
});

Deno.test("order keys always leave room, however often the top is taken", () => {
  let top = keyBetween(null, null);
  const seen = [top];
  for (let i = 0; i < 500; i++) {
    top = keyBetween(null, top);
    seen.push(top);
  }
  const sorted = [...seen].sort();
  assertEquals(sorted, [...seen].reverse());
  assert(!seen.some((key) => key.endsWith("0")), "no key ends in the lowest");

  // And between two adjacent keys, repeatedly.
  let low = "A";
  const high = "B";
  for (let i = 0; i < 200; i++) {
    const key = keyBetween(low, high);
    assert(low < key && key < high, `${low} < ${key} < ${high}`);
    low = key;
  }
});

Deno.test("keysBetween hands out keys in order", () => {
  const keys = keysBetween("a", "b", 5);
  assertEquals(keys.length, 5);
  assertEquals([...keys].sort(), keys);
  assert(keys.every((key) => "a" < key && key < "b"));
});
