/**
 * What the workflow picker lists, whichever shape it takes: workflows grouped
 * by family and kind, each with its templates and the three numbers that say
 * how much it has been used and what it can run with.
 */

import type { ModelEntry, Template, WorkflowSummary } from "../types.ts";
import { byChoice } from "./models.ts";
import { matcher } from "./search.ts";

export interface PickerCounts {
  /** Outputs this workflow has made; `null` until the count has arrived. */
  outputs: number | null;
  /** Diffusion models of its family; `null` for a workflow with no family. */
  checkpoints: number | null;
  /** LoRAs of its family; `null` for a workflow with no family. */
  loras: number | null;
}

export interface PickerEntry {
  workflow: WorkflowSummary;
  counts: PickerCounts;
  /** Its templates that match the search (all of them with no search). */
  templates: Template[];
}

export interface PickerGroup {
  key: string;
  entries: PickerEntry[];
}

/** The group a workflow sits in: family and kind, or the kind alone. */
export function groupKey(workflow: WorkflowSummary): string {
  return workflow.family ? `${workflow.family} · ${workflow.kind}` : workflow.kind;
}

/** How many of `models` belong to `family`, one per name. */
function countFamily(models: ModelEntry[], family: string | null): number | null {
  if (!family) return null;
  return byChoice(models).filter((model) => model.family === family).length;
}

/**
 * The picker's list for a search. A workflow matches on its name, family,
 * kind or params; a template on its name. A workflow that does not match
 * still shows when one of its templates does, so a search for "upscale"
 * lists every Upscale under the workflow it belongs to.
 *
 * Groups keep the order `workflows` arrives in, which is the order the
 * Workflows screen was dragged into (§4.6).
 */
export function pickerGroups(
  workflows: WorkflowSummary[],
  templates: Template[],
  models: { checkpoints: ModelEntry[]; loras: ModelEntry[] },
  outputCounts: Record<string, number>,
  query: string,
): PickerGroup[] {
  const matches = matcher(query);
  const searching = query.trim().length > 0;
  const groups = new Map<string, PickerEntry[]>();
  for (const workflow of workflows) {
    const own = templates.filter(
      (template) => template.workflow === workflow.id && template.problems.length === 0,
    );
    const workflowMatches = matches(
      workflow.name,
      workflow.family,
      workflow.kind,
      workflow.params.keys.join(" "),
    );
    const matchedTemplates =
      searching && !workflowMatches
        ? own.filter((template) => matches(template.name, template.description))
        : own;
    if (!workflowMatches && matchedTemplates.length === 0) continue;
    const key = groupKey(workflow);
    groups.set(key, [
      ...(groups.get(key) ?? []),
      {
        workflow,
        templates: matchedTemplates,
        counts: {
          outputs: outputCounts[workflow.id] ?? null,
          checkpoints: countFamily(models.checkpoints, workflow.family),
          loras: countFamily(models.loras, workflow.family),
        },
      },
    ]);
  }
  return [...groups.entries()].map(([key, entries]) => ({ key, entries }));
}

/** `12 outputs · 3 checkpoints · 8 LoRAs`, leaving out what does not apply. */
export function describeCounts(counts: PickerCounts): string {
  const parts: string[] = [];
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  if (counts.outputs !== null) parts.push(plural(counts.outputs, "output", "outputs"));
  if (counts.checkpoints !== null) {
    parts.push(plural(counts.checkpoints, "checkpoint", "checkpoints"));
  }
  if (counts.loras !== null) parts.push(plural(counts.loras, "LoRA", "LoRAs"));
  return parts.join(" · ");
}
