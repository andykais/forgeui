import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { contractTest } from "./env.ts";
import {
  buildGraphs,
  describeVerdict,
  loadWorkflow,
  postGraphs,
} from "./graphs.ts";

/**
 * The bundled-graph check, shown to fail. `bundled_graphs_test.ts` passes
 * when ComfyUI refuses nothing, which a check that never looked would do as
 * well. These are user workflows (`tests/fixtures/contract-workflows/`), each
 * broken one way, sent through the same `buildGraphs` and `postGraphs`. Each
 * names the variants ComfyUI must refuse, at which node and for what reason,
 * and every other variant of it must still pass, so a check that refuses
 * everything fails here too.
 */

const FIXTURES = fromFileUrl(
  new URL("../fixtures/contract-workflows/", import.meta.url),
);

interface Refusal {
  status: number;
  node: string;
  type: string;
}

/** Workflow id → the variants that must be refused, by label suffix. */
const CASES: Record<string, Record<string, Refusal>> = {
  // An enum option the node does not offer. The default option passes.
  "bad-enum": {
    "sampler=eulr": { status: 400, node: "5", type: "value_not_in_list" },
  },
  // A link from the checkpoint's MODEL output into VAEDecode's LATENT input.
  "wrong-link": {
    "defaults": { status: 400, node: "6", type: "return_type_mismatch" },
  },
  // KSampler with no negative conditioning.
  "missing-input": {
    "defaults": { status: 400, node: "5", type: "required_input_missing" },
  },
  // The manifest's range is wider than KSampler's: steps=1 passes, the
  // manifest's max of 20000 is past the node's 10000.
  "steps-past-max": {
    "steps=20000": { status: 400, node: "5", type: "value_bigger_than_max" },
  },
  // Two output nodes, and only the save is broken: ComfyUI queues the
  // preview, answers 200 and lists the save in node_errors. This is the case
  // that makes "a 200 is not enough" a rule rather than a guess.
  "broken-save-beside-preview": {
    "defaults": { status: 200, node: "7", type: "return_type_mismatch" },
  },
};

for (const [id, refusals] of Object.entries(CASES)) {
  contractTest(
    `a real ComfyUI refuses the broken workflow "${id}", and the check says so`,
    async () => {
      const workflow = await loadWorkflow(join(FIXTURES, id), id, "user");
      const verdicts = await postGraphs(buildGraphs(workflow));
      const labels = verdicts.map((v) => v.label);
      for (const variant of Object.keys(refusals)) {
        assert(
          labels.includes(`${id} [${variant}]`),
          `no variant "${variant}" among ${JSON.stringify(labels)}`,
        );
      }
      for (const verdict of verdicts) {
        const variant = verdict.label.slice(id.length + 2, -1);
        const expected = refusals[variant];
        if (!expected) {
          assert(
            verdict.accepted,
            `expected a pass, got ${describeVerdict(verdict)}`,
          );
          continue;
        }
        assertEquals(verdict.accepted, false, verdict.label);
        assertEquals(verdict.status, expected.status, describeVerdict(verdict));
        const types = verdict.nodeErrors[expected.node]?.errors.map((e) =>
          e.type
        ) ?? [];
        assert(
          types.includes(expected.type),
          `expected ${expected.type} at node "${expected.node}", got ${
            describeVerdict(verdict)
          }`,
        );
      }
    },
    { placeholders: true },
  );
}
