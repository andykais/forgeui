import { join } from "@std/path";
import { shippedBundledDir } from "../../src/workflows/loader.ts";
import { contractTest } from "./env.ts";
import {
  buildGraphs,
  type BuiltGraph,
  describeVerdict,
  loadWorkflow,
  postGraphs,
} from "./graphs.ts";

/**
 * Every bundled workflow, as the app would queue it, validated by a real
 * ComfyUI (issue #65). No GPU and no weights: ComfyUI checks a whole graph
 * inside `POST /prompt`, before it opens any file — node types, required
 * inputs, link types, value ranges, enum values, and that each model file
 * exists. The model files here are zero-byte stand-ins with the right names,
 * which is enough to get through that check and no further.
 *
 * The verdict is the reply to `POST /prompt` and nothing else. Whatever runs
 * afterwards fails within milliseconds at the first loader, on an empty file,
 * and is never asserted on; validation does not wait for the queue, so even a
 * stuck run could not change a result here.
 *
 * Nothing in this file names a workflow, a model or a param key. It walks
 * `workflows/bundled/` and, through `graphs.ts`, builds each graph with
 * `coerceParams` and `rewriteGraph` and tries:
 *
 * - the defaults,
 * - each bool param flipped,
 * - each option of each enum param,
 * - each int and float param at its manifest's `min` and at its `max`,
 * - each boxes param with a filled layout,
 * - every bool param flipped at once,
 *
 * because a switch or an enum decides which nodes run and what they hold,
 * and ComfyUI refuses a number outside the node's own range. A new workflow
 * is covered by adding it; a new node pack needs its pin in
 * `scripts/setup-comfy.sh`; a new kind of input file needs a line in
 * `inputFile` there.
 *
 * Not tried: other combinations of switches and enums than the two above,
 * since the count multiplies, and `size`, whose manifest declares no range.
 * Model files are found by extension (`MODEL_FILE`); a loader that
 * takes a name with no extension fails here as "value not in list" until the
 * pattern learns it, loudly rather than silently. All model files share one
 * placeholder folder that every loader lists, so whether a model of a given
 * class sits in a folder its loader can see is not checked here.
 *
 * `negative_graphs_test.ts` feeds broken workflows through the same code and
 * checks each is refused for the right reason, so a pass here is a pass of a
 * check that can fail.
 *
 * ```sh
 * FORGEUI_COMFY_CHECKPOINT=0 deno task comfy:setup   # once; no weights needed
 * deno task test:comfy:graphs
 * ```
 *
 * Not covered, because it needs weights: tensor shapes, custom-node runtime
 * errors, what the outputs look like (docs/HARDWARE-CHECKLIST.md).
 */

contractTest(
  "every bundled workflow, as the app queues it, passes a real ComfyUI's validation",
  async () => {
    const graphs: BuiltGraph[] = [];
    const root = shippedBundledDir();
    for await (const entry of Deno.readDir(root)) {
      if (!entry.isDirectory || entry.name.startsWith(".")) continue;
      const workflow = await loadWorkflow(
        join(root, entry.name),
        entry.name,
        "bundled",
      );
      graphs.push(...buildGraphs(workflow));
    }

    const refused = (await postGraphs(graphs)).filter((v) => !v.accepted);
    if (refused.length > 0) {
      throw new Error(
        `${refused.length} of ${graphs.length} graphs refused by ComfyUI:\n` +
          refused.map((v) => `  - ${describeVerdict(v)}`).join("\n"),
      );
    }
    console.log(`${graphs.length} graphs validated`);
  },
  { placeholders: true },
);
