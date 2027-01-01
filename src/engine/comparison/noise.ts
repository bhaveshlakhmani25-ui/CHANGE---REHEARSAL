/**
 * Noise rules: fields the base revision disagrees with itself on, run to run, do not count against the PR.
 * Neither do fields an ignore rule names.
 * Everything here errs towards showing a difference; a hidden regression is the worst outcome.
 */

import type { ScenarioExecutionResult, StepExecutionResult } from '../execution/model.js';
import { contractPath, matchSteps } from './matching.js';
import type { ObservationFieldDiff, StepComparisonResult } from './model.js';

export interface SuppressedDiff {
  stepId: string;
  sequence: number;
  diff: ObservationFieldDiff;
  path: string;
  baseA: unknown;
  baseB?: unknown;
  reason: 'base_unstable' | 'ignore_rule';
}

/** Noise key (step + contract path) → a value base B returned there. */
export type NoiseMap = Map<string, unknown>;

// shortcut: contract paths drop array indexes, so a noisy items[0].x also covers items[1].x in that step;
// key on the index too if that ever hides something real.
const noiseKey = (stepId: string, path: string) => JSON.stringify([stepId, path]);

/**
 * Diffs that noise may explain: a same-type scalar change that is not an HTTP status, a whole body,
 * a reorder, or under an array that changed length (indexes shift, so elements no longer line up).
 */
function eligible(diffs: ObservationFieldDiff[]): ObservationFieldDiff[] {
  const resized = diffs
    .filter((d) => (d.kind === 'added' || d.kind === 'removed') && d.field.endsWith(']'))
    .map((d) => d.field.slice(0, d.field.lastIndexOf('[') + 1));
  return diffs.filter(
    (d) =>
      d.kind === 'changed' &&
      !d.reordered &&
      ['string', 'number', 'boolean'].includes(typeof d.baselineValue) &&
      typeof d.baselineValue === typeof d.candidateValue &&
      // A whole (text) body as one value would hide any change in it.
      !['status', 'body'].includes(contractPath(d.field)) &&
      !resized.some((prefix) => d.field.startsWith(prefix)),
  );
}

/** Paths where a base A value turns up among base B's: list elements that do not line up, not noise. */
function movedPaths(diffs: ObservationFieldDiff[]): Set<string> {
  const inB = new Set(diffs.map((d) => JSON.stringify([contractPath(d.field), d.candidateValue])));
  return new Set(
    diffs
      .filter((d) => inB.has(JSON.stringify([contractPath(d.field), d.baselineValue])))
      .map((d) => contractPath(d.field)),
  );
}

const first = (steps: StepExecutionResult[]) => [...steps].sort((a, b) => a.sequence - b.sequence)[0];

/**
 * Compare two runs of the base revision. Only call this for journeys that have a seed step:
 * the planner rewrites step ids, so the seed is recognised as the first step of the run.
 */
export function learnNoise(baseA: ScenarioExecutionResult, baseB: ScenarioExecutionResult): NoiseMap {
  const noise: NoiseMap = new Map();
  const seedA = first(baseA.steps);
  const seedB = first(baseB.steps);
  const seeded = seedA?.status === 'passed' && seedB?.status === 'passed' && seedA.stepId === seedB.stepId;
  const ran = [...baseA.steps, ...baseB.steps].every((s) => s.status === 'passed' || s.status === 'failed');
  if (!seeded || !ran) return noise;

  for (const step of matchSteps(baseA.steps, baseB.steps)) {
    // A different HTTP status means the runs' state has diverged: nothing from here on is comparable.
    if (step.fieldDiffs.some((d) => contractPath(d.field) === 'status')) break;
    const diffs = eligible(step.fieldDiffs);
    const moved = movedPaths(diffs);
    for (const d of diffs) {
      const path = contractPath(d.field);
      if (!moved.has(path)) noise.set(noiseKey(step.stepId, path), d.candidateValue);
    }
  }
  return noise;
}

/**
 * Move the diffs that noise explains, or an ignore rule names, out of the step results.
 * Measured noise is the reason when both apply. The input is left untouched.
 */
export function splitNoise(
  steps: StepComparisonResult[],
  noise: NoiseMap,
  isIgnored: (path: string) => boolean = () => false,
): { steps: StepComparisonResult[]; suppressed: SuppressedDiff[] } {
  const suppressed: SuppressedDiff[] = [];
  const kept = steps.map((step) => {
    const candidates = new Set(eligible(step.fieldDiffs));
    const fieldDiffs = step.fieldDiffs.filter((diff) => {
      const path = contractPath(diff.field);
      const key = noiseKey(step.stepId, path);
      const isNoise = candidates.has(diff) && noise.has(key);
      if (!isNoise && !isIgnored(path)) return true;
      suppressed.push({
        stepId: step.stepId,
        sequence: step.sequence,
        diff,
        path,
        baseA: diff.baselineValue,
        ...(isNoise ? { baseB: noise.get(key), reason: 'base_unstable' } : { reason: 'ignore_rule' }),
      });
      return false;
    });
    return { ...step, fieldDiffs };
  });
  return { steps: kept, suppressed };
}
