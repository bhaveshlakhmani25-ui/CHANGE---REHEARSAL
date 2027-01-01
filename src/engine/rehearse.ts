/**
 * Change Rehearsal — real end-to-end rehearsal (Phase 1 entry point)
 *
 * repo + base ref + candidate ref
 *   → R01 repository loader + change extractor (git diff)
 *   → change-rehearsal.json at the base ref (journeys + protected behaviors)
 *   → R04 scenario plans
 *   → baseline and candidate started from their own git worktrees
 *   → R05 executor with the HttpAdapter
 *   → R06 comparator → R07 capsule + report
 *
 * Deterministic: no LLM is involved in any verdict. The optional advisor only adds notes afterwards.
 */

import path from 'node:path';
import { askAdvisor } from './advisor/ollama.js';
import { loadRepository } from './repository/loader.js';
import { extractChange } from './change/extractor.js';
import { CONFIG_FILE, loadRehearsalConfig, toBehaviorModel } from './rehearsal-config.js';
import { generateScenarioPlan } from './scenario/generator.js';
import type { ScenarioPlan } from './scenario/model.js';
import type { BehaviorJourney, BehaviorProtectedBehavior } from './behavior/model.js';
import { RehearsalExecutor } from './execution/executor.js';
import { HttpAdapter } from './execution/http-adapter.js';
import type { ExecutionTarget, PairedExecutionResult, ScenarioExecutionResult, StepExecutionResult } from './execution/model.js';
import { haltIfInterrupted } from './execution/cleanup.js';
import { addWorktree, startService, type RunningService, type Worktree } from './execution/local-runner.js';
import { compareAll, violatedBehaviors } from './comparison/comparator.js';
import { checkExpectedChanges, declares, EXPECTED_FILE, readExpectedChanges } from './comparison/declarations.js';
import { contractPath } from './comparison/matching.js';
import { learnNoise, type NoiseMap } from './comparison/noise.js';
import type { BehavioralDifferenceRecord, ObservationFieldDiff, StepComparisonResult } from './comparison/model.js';
import {
  changedLines,
  createCoverageCollector,
  summarizeCoverage,
  type CoverageCollector,
  type CoverageSnapshot,
} from './impact/coverage.js';
import { buildCapsule } from './evidence/capsule.js';
import { buildReport, mapVerdict } from './evidence/report.js';
import { EngineError, isEngineError } from './errors.js';
import type { FileDiff } from './types.js';
import type {
  AdvisorAnswer,
  BehavioralDiffRow,
  BuildStatus,
  ChangedField,
  EvidenceCapsule as UiCapsule,
  ExpectedChange,
  Journey,
  JourneyReplayDetail,
  Observation,
  RehearsalPhase,
  RehearsalReport,
  ReplayStepResult,
  SuppressedNoise,
} from '../shared/contracts.js';

export interface RehearseInput {
  repoPath: string;
  baseRef: string;
  candidateRef: string;
  requirement?: string;
  /** Replaces the PR's own .change-rehearsal/expected.json when given, even if empty. */
  expectedChanges?: unknown;
  /** Ollama model that adds notes to unclear rows. It never changes a verdict. */
  advisor?: string;
  /** What to call them in an error, e.g. "--expect changes.json". */
  expectedChangesSource?: string;
  runId: string;
}

export interface RehearseProgress {
  phase: RehearsalPhase;
  baseline_build_status?: BuildStatus;
  candidate_build_status?: BuildStatus;
}

export interface RehearseOutcome {
  report: RehearsalReport;
  /** Journey replay per journey id (only journeys that ran) */
  replays: Record<string, JourneyReplayDetail>;
  /** UI evidence capsule per journey id (only journeys that ran) */
  capsules: Record<string, UiCapsule>;
  /** Journey the UI should open first: the first regression, else the first difference */
  focusJourneyId?: string;
}

/** Raised when a side cannot be started; the server reports it as build_failed. */
export class BuildFailedError extends Error {
  constructor(public readonly side: 'baseline' | 'candidate', public readonly cause: EngineError) {
    super(`${side} failed to start: ${cause.message}`);
  }
}

const SIDES = ['baseline', 'candidate'] as const;
const PR_BROKE_STATUSES = new Set<string>(['timed_out', 'error', 'blocked']);

/** Scenarios the base answered (any HTTP status, 4xx included) but the PR did not. */
export function prBrokenScenarioIds(paired: PairedExecutionResult[]): Set<string> {
  return new Set(
    paired
      .filter((p) => !PR_BROKE_STATUSES.has(p.baseline.status) && PR_BROKE_STATUSES.has(p.candidate.status))
      .map((p) => p.scenarioId),
  );
}

// Fixed texts: an error message could put local paths into a public PR comment.
const COVERAGE_NOT_STARTED = 'coverage collection could not start';
const COVERAGE_NOT_ANSWERED =
  'a service did not answer the request for its coverage; only Node services that are still running can';
const coverageRestarted = (side: (typeof SIDES)[number]) =>
  `${side === 'candidate' ? "the PR's" : "the base version's"} service did not start with coverage on and was started again without it; it may be failing to start intermittently`;
const COVERAGE_NOT_MAPPED = 'the coverage could not be matched to the changed lines';

const noCoverage = (unavailable: string): NonNullable<RehearsalReport['coverage']> => ({
  journeys: [],
  unexercised: [],
  unreliable_files: [],
  unavailable,
});

export async function rehearse(
  input: RehearseInput,
  onProgress: (p: RehearseProgress) => void = () => {},
): Promise<RehearseOutcome> {
  const startedAt = new Date().toISOString();
  onProgress({ phase: 'loading_repository' });
  const repo = await loadRepository({ localPath: input.repoPath });

  onProgress({ phase: 'extracting_change' });
  const change = await extractChange(repo, { baseRef: input.baseRef, candidateRef: input.candidateRef });
  const affectedFiles = change.diffSummary.filesChanged.map((f) => f.path);
  const diffSummary =
    `${affectedFiles.length} file(s) changed, +${change.diffSummary.insertions} −${change.diffSummary.deletions}` +
    (affectedFiles.length ? `: ${affectedFiles.join(', ')}` : '');

  const worktrees: Worktree[] = [];
  const services: RunningService[] = [];
  const collectors: Partial<Record<(typeof SIDES)[number], CoverageCollector>> = {};
  let coverageLost: string | undefined;
  try {
    onProgress({ phase: 'compiling_journeys' });
    const refs = { baseline: input.baseRef, candidate: input.candidateRef };
    const trees = {} as Record<(typeof SIDES)[number], Worktree>;
    for (const side of SIDES) {
      trees[side] = await addWorktree(repo.localPath, refs[side], side);
      worktrees.push(trees[side]);
    }
    // Journeys and protected behaviors come from the base ref, so a change cannot weaken its own checks.
    const config = await loadRehearsalConfig(trees.baseline.dir);
    const { journeys, behaviors } = toBehaviorModel(config);
    // Read before any service starts, so the PR's code cannot rewrite its declarations.
    const { expectedChanges, stale } = await loadExpectedChanges(
      input, trees.baseline.dir, trees.candidate.dir, new Set(journeys.map((j) => j.id)),
    );

    onProgress({ phase: 'analyzing_impact' });
    onProgress({ phase: 'resolving_protected_behaviors' });
    onProgress({ phase: 'planning_scenarios' });
    const generation = generateScenarioPlan(journeys, behaviors);

    const targets = {} as Record<(typeof SIDES)[number], ExecutionTarget>;
    try {
      for (const side of SIDES) collectors[side] = await createCoverageCollector();
    } catch {
      coverageLost = COVERAGE_NOT_STARTED;
    }
    const builds: RehearseProgress = { phase: 'running_baseline', baseline_build_status: 'pending', candidate_build_status: 'pending' };
    for (const side of SIDES) {
      onProgress({ ...builds, phase: side === 'baseline' ? 'running_baseline' : 'running_candidate' });
      try {
        const start = (env?: Record<string, string>) =>
          startService(trees[side].dir, config.service.start, config.service.healthPath, undefined, env);
        const svc = await start(coverageLost ? undefined : collectors[side]?.env).catch(async (err) => {
          // Coverage must not be what stops a service from starting, so it gets a second try without it.
          if (coverageLost || !(isEngineError(err, 'SERVICE_START_FAILED') || isEngineError(err, 'SERVICE_HEALTH_CHECK_TIMEOUT'))) throw err;
          const second = await start();
          coverageLost = coverageRestarted(side);
          return second;
        });
        services.push(svc);
        targets[side] = { kind: side, revision: refs[side], serviceBaseUrl: svc.baseUrl };
        builds[`${side}_build_status`] = 'success';
      } catch (err) {
        builds[`${side}_build_status`] = 'failed';
        onProgress({ ...builds, phase: side === 'baseline' ? 'running_baseline' : 'running_candidate' });
        throw err instanceof EngineError ? new BuildFailedError(side, err) : err;
      }
    }

    // The first entry is startup, then one per journey. Nothing more is asked once a service fails to answer.
    const snapshots: Record<(typeof SIDES)[number], CoverageSnapshot>[] = [];
    const takeSnapshots = async () => {
      if (coverageLost) return;
      const [baseline, candidate] = await Promise.all(SIDES.map((side) => collectors[side]!.snapshot()));
      if (baseline && candidate) snapshots.push({ baseline, candidate });
      else coverageLost = COVERAGE_NOT_ANSWERED;
    };
    await takeSnapshots();

    const executor = new RehearsalExecutor({ adapter: new HttpAdapter(), stepTimeoutMs: 10_000 });
    const paired: PairedExecutionResult[] = [];
    for (const plan of generation.plans) {
      paired.push(await executor.executeScenarioPair(plan, targets.baseline, targets.candidate, input.runId));
      await takeSnapshots();
    }

    const { noise, pass: noisePass, second } = config.service.seedPath
      ? await runNoisePass(executor, generation.plans, paired, targets.baseline, input.runId)
      : { noise: [], second: [], pass: { ran: false, skipped_reason: `${CONFIG_FILE} has no service.seedPath, so base cannot be reset for a second run` } };

    await haltIfInterrupted();
    onProgress({ ...builds, phase: 'comparing' });
    const comparisonInputs = generation.plans.map((plan, i) => ({
      pairedResult: paired[i],
      scenarioPlan: plan,
      protectedBehaviors: behaviors,
      noise: noise[i],
      expectedChanges,
      ignore: config.ignore,
    }));
    const comparison = compareAll(comparisonInputs);

    onProgress({ ...builds, phase: 'generating_report' });
    const journeyById = new Map(journeys.map((j) => [j.id, j]));
    const engineCapsule = buildCapsule({
      rehearsalRunId: input.runId,
      changeSummary: diffSummary,
      ...(input.requirement ? { requirementSummary: input.requirement } : {}),
      pairedResults: paired,
      differences: comparison.differences,
      scenarioPlans: generation.plans,
      protectedBehaviors: behaviors,
      journeyMetadata: new Map(journeys.map((j) => [j.id, { journeyId: j.id, name: j.name, description: j.description }])),
    });

    const report = buildReport({
      capsule: engineCapsule,
      jsonPath: `artifacts/${input.runId}/capsule.json`,
      markdownPath: `artifacts/${input.runId}/report.md`,
      changeSummary: {
        base_ref: input.baseRef,
        candidate_ref: input.candidateRef,
        diff_summary: diffSummary,
        affected_files: affectedFiles,
      },
      requirement: { text: input.requirement ?? '', source: 'free_text' },
      intent: { description: input.requirement ?? diffSummary, expected_changes: [] },
    });

    // Real journeys (with steps) instead of the capsule's lightweight refs.
    report.journeys = journeys.map(toContractJourney);
    // Journeys the planner could not turn into scenarios are reported, not dropped.
    for (const u of generation.unexercised) {
      report.behavioral_diff_rows.push({
        journey_id: u.sourceId,
        journey_name: u.sourceName,
        verdict: 'not_exercised',
        is_expected_change: false,
      });
      report.summary.not_exercised += 1;
    }
    report.summary.total_journeys = journeys.length;

    // Base ran but the PR didn't: the PR broke the journey (fails CI on its own exit code).
    const prBroken = prBrokenScenarioIds(paired);
    for (const row of report.behavioral_diff_rows) {
      if (row.scenario_id && prBroken.has(row.scenario_id)) row.pr_broke = true;
    }
    if (prBroken.size > 0) report.summary.pr_broke = prBroken.size;

    const sideCoverage = (side: (typeof SIDES)[number]) => ({
      dir: trees[side].dir,
      startup: snapshots[0][side],
      journeys: generation.plans.map((plan, i) => ({
        journeyId: plan.traceability.sourceJourneyId,
        snapshot: snapshots[i + 1][side],
      })),
    });
    report.coverage = coverageLost
      ? noCoverage(coverageLost)
      : await changedLines(repo.localPath, input.baseRef, input.candidateRef)
          .then((changed) =>
            summarizeCoverage({ changed, baseline: sideCoverage('baseline'), candidate: sideCoverage('candidate') }))
          .catch(() => noCoverage(COVERAGE_NOT_MAPPED));

    report.noise_pass = noisePass;
    if (config.service.seedPath) {
      const failure = seedFailure({
        base: paired.map((p) => p.baseline),
        'the PR': paired.map((p) => p.candidate),
        "base's second run": second,
      });
      if (failure) report.seed_failure = failure;
    }
    if (stale > 0) report.stale_declarations = stale;
    const suppressed = comparison.differences.flatMap(toSuppressedNoise);
    if (suppressed.length > 0) report.suppressed_noise = suppressed;
    for (const row of report.behavioral_diff_rows) {
      const diff = comparison.differences.find((d) => d.scenarioId === row.scenario_id);
      if (diff?.note) row.note = diff.note;
      if (diff?.declarations) row.declarations = diff.declarations;
      const plan = generation.plans.find((p) => p.id === row.scenario_id);
      if (diff && plan && diff.stepResults.some((s) => s.fieldDiffs.length > 0)) row.changed_fields = toRowFields(diff, plan, behaviors);
      if (diff?.overridesProtectedBehavior) row.overrides_protected_behavior = diff.overridesProtectedBehavior;
      if (diff?.overridesProtectedBehaviors) row.overrides_protected_behaviors = diff.overridesProtectedBehaviors;
    }
    const overrides = report.behavioral_diff_rows.filter((r) => r.overrides_protected_behavior).length;
    if (overrides > 0) report.summary.declared_overrides = overrides;
    // Not a failure, but a person must look: every view and the JSON read this verdict.
    if (report.summary.verdict === 'ready_to_merge' && (overrides > 0 || report.summary.potentially_affected > 0)) {
      report.summary.verdict = 'review_required';
    }

    const replays: Record<string, JourneyReplayDetail> = {};
    const capsules: Record<string, UiCapsule> = {};
    for (const [i, plan] of generation.plans.entries()) {
      const diff = comparison.differences.find((d) => d.scenarioId === plan.id);
      const journey = journeyById.get(plan.traceability.sourceJourneyId);
      if (!diff || !journey) continue;
      replays[journey.id] = toReplay(input.runId, journey, plan, paired[i], diff, behaviors);
      capsules[journey.id] = toUiCapsule({
        runId: input.runId,
        startedAt,
        report,
        journey,
        replay: replays[journey.id],
        diff,
        behaviors,
      });
    }

    // Regression evidence = the step that diverged most in undeclared fields, not every step's snapshot.
    for (const regression of report.regressions) {
      const diff = comparison.differences.find((d) => d.differenceId === regression.behavioral_difference_id);
      const undeclared = (diff?.stepResults ?? []).map((s) => ({
        sequence: s.sequence,
        fields: undeclaredFields(diff!, s),
      }));
      // Ties go to the later step, where journeys assert.
      const widest = undeclared.reduce((best, s) => (s.fields.length >= best.fields.length ? s : best), { sequence: 0, fields: [] });
      const step = replays[regression.journey_id]?.steps.find((s) => s.sequence === widest.sequence);
      if (step?.baseline_result && step.candidate_result) {
        regression.evidence.baseline_observation = step.baseline_result;
        regression.evidence.candidate_observation = step.candidate_result;
        regression.evidence.changed_fields = widest.fields.map(toChangedField);
      }
    }

    const rows = report.behavioral_diff_rows;
    if (input.advisor) {
      await addAdvisorNotes(input.advisor, rows, comparison.differences, change.diffSummary.filesChanged, input.requirement);
    }
    const focus =
      rows.find((r) => r.verdict === 'regression') ??
      rows.find((r) => r.verdict !== 'preserved' && r.verdict !== 'not_exercised');

    onProgress({ ...builds, phase: 'completed' });
    return { report, replays, capsules, ...(focus ? { focusJourneyId: focus.journey_id } : {}) };
  } finally {
    await haltIfInterrupted(); // the signal handler cleans up, and results from stopped services mean nothing
    await Promise.all(services.map((s) => s.stop()));
    await Promise.all([...worktrees.map((w) => w.remove()), ...Object.values(collectors).map((c) => c.dispose())]);
  }
}

/** Ask the local model about unclear rows, one at a time, and attach its notes. Call it once all verdicts are final. */
export async function addAdvisorNotes(
  model: string,
  rows: BehavioralDiffRow[],
  differences: { scenarioId: string; stepResults: { fieldDiffs: ObservationFieldDiff[] }[] }[],
  files: FileDiff[],
  requirement = '',
): Promise<void> {
  const diff = files
    // The declarations are the PR's claim, so quoting them would not show that the code does it.
    .filter((f) => f.path !== EXPECTED_FILE && f.hunks.length > 0)
    .map((f) => [f.path, ...f.hunks.map((h) => h.content)].join('\n'))
    .join('\n');
  if (!diff) return;

  let unavailable: AdvisorAnswer | undefined;
  for (const row of rows) {
    if (row.verdict !== 'regression' && row.verdict !== 'potentially_affected') continue;
    const fields = differences
      .find((d) => d.scenarioId === row.scenario_id)
      ?.stepResults.flatMap((s) => s.fieldDiffs.map(toChangedField));
    const intent = [requirement, ...(row.declarations ?? []).map((d) => d.reason)].filter((t) => t.trim()).join('\n');
    if (!fields?.length || !intent) continue;
    const answer = unavailable ?? (await askAdvisor(model, { intent, fields, diff }));
    if (!answer) continue;
    if ('unavailable' in answer) unavailable = answer; // the other rows would only wait for the same timeout
    row.advisor = answer;
  }
}

/**
 * Explicit declarations if given, else the PR's own file, else none. Entries of the PR's file that base
 * already has were declared by an earlier PR, so they are dropped and counted as `stale`.
 */
async function loadExpectedChanges(
  input: RehearseInput,
  baseDir: string,
  candidateDir: string,
  journeyIds: Set<string>,
): Promise<{ expectedChanges: ExpectedChange[]; stale: number }> {
  if (input.expectedChanges !== undefined) {
    const source = input.expectedChangesSource ?? 'expected changes';
    return { expectedChanges: checkExpectedChanges(input.expectedChanges, source, journeyIds), stale: 0 };
  }
  let declared: ExpectedChange[];
  try {
    declared = await readExpectedChanges(path.join(candidateDir, EXPECTED_FILE), EXPECTED_FILE);
  } catch (err) {
    if (err instanceof EngineError && (err.cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { expectedChanges: [], stale: 0 };
    throw err;
  }
  // A missing or broken file on base is not this PR's fault, and has nothing to compare with.
  const onBase = await readExpectedChanges(path.join(baseDir, EXPECTED_FILE), EXPECTED_FILE).catch(() => []);
  const key = (e: ExpectedChange) => JSON.stringify([e.journey, e.path, e.change, e.reason]);
  const merged = new Set(onBase.map(key));
  // Journeys are checked last: an old entry whose journey is gone must not stop every later PR.
  const fresh = declared.map((e) => (merged.has(key(e)) ? undefined : e));
  const unknown = fresh.flatMap((e, i) => (e?.journey !== undefined && !journeyIds.has(e.journey) ? [i] : []));
  if (unknown.length > 0) {
    throw new EngineError('BEHAVIOR_INVALID', `${EXPECTED_FILE} is invalid: ${unknown.map((i) => `[${i}]: journey is not a journey id at the base ref`).join('; ')}`);
  }
  const expectedChanges = fresh.filter((e) => e !== undefined);
  return { expectedChanges, stale: declared.length - expectedChanges.length };
}

/** Where the seed step, the first of every journey, did not pass. The same failure on both sides is no difference. */
function seedFailure(runs: Record<string, ScenarioExecutionResult[]>): string | undefined {
  const failed = Object.entries(runs).flatMap(([where, results]) => {
    const n = results.filter((r) => r.steps[0]?.status !== 'passed').length;
    return n > 0 ? [`${where} (${n} of ${results.length} journeys)`] : [];
  });
  return failed.length > 0 ? `on ${failed.join(', ')}; state was not reset there, so these results are less reliable` : undefined;
}

/** Run every base journey again; each starts with the seed step, so only real noise differs. */
async function runNoisePass(
  executor: RehearsalExecutor,
  plans: ScenarioPlan[],
  paired: PairedExecutionResult[],
  baseline: ExecutionTarget,
  runId: string,
): Promise<{ noise: NoiseMap[]; second: ScenarioExecutionResult[]; pass: NonNullable<RehearsalReport['noise_pass']> }> {
  const noise: NoiseMap[] = [];
  const runs: ScenarioExecutionResult[] = [];
  if (plans.length === 0) return { noise, second: runs, pass: { ran: false, skipped_reason: 'no journey has steps to run' } };
  let unfinished = 0;
  for (const [i, plan] of plans.entries()) {
    const second = await executor.executeScenario(plan, baseline, runId);
    runs.push(second);
    if (PR_BROKE_STATUSES.has(second.status) || second.steps[0]?.status !== 'passed') unfinished += 1;
    noise.push(learnNoise(paired[i].baseline, second));
  }
  return {
    noise,
    second: runs,
    pass: {
      ran: unfinished < plans.length,
      ...(unfinished > 0
        ? { skipped_reason: `base could not be seeded or did not finish its second run for ${unfinished} of ${plans.length} journeys` }
        : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Engine → UI contract mappers
// ---------------------------------------------------------------------------

/** An absent side is undefined, which is not the same as null. */
function toChangedField(d: ObservationFieldDiff): ChangedField {
  return {
    path: contractPath(d.field),
    base: d.kind === 'added' ? undefined : d.baselineValue,
    candidate: d.kind === 'removed' ? undefined : d.candidateValue,
  };
}

/** Every difference of a journey, marked when it was declared and when that overrides a protected behavior. */
function toRowFields(
  diff: BehavioralDifferenceRecord,
  plan: ScenarioPlan,
  behaviors: BehaviorProtectedBehavior[],
): NonNullable<BehavioralDiffRow['changed_fields']> {
  return diff.stepResults.flatMap((step) => {
    const undeclared = new Set(undeclaredFields(diff, step));
    return step.fieldDiffs.map((f) => {
      if (undeclared.has(f)) return toChangedField(f);
      const overrides = violatedBehaviors(behaviors, plan, [{ ...step, fieldDiffs: [f] }]).map((b) => b.id);
      return { ...toChangedField(f), declared: true as const, ...(overrides.length > 0 ? { overrides } : {}) };
    });
  });
}

function toSuppressedNoise(diff: BehavioralDifferenceRecord): SuppressedNoise[] {
  return (diff.suppressed ?? []).map((s) => ({
    journey_id: diff.journeyId,
    step_index: s.sequence,
    path: s.path,
    kind: s.diff.kind ?? 'changed',
    base_a: s.baseA,
    ...(s.baseB !== undefined ? { base_b: s.baseB } : {}),
    candidate: s.diff.candidateValue,
    reason: s.reason,
  }));
}

function toContractJourney(j: BehaviorJourney): Journey {
  return {
    id: j.id,
    name: j.name,
    description: j.description,
    type: 'api',
    source: 'developer',
    confidence: j.confidence,
    steps: j.steps.map((s) => ({
      id: s.id,
      sequence: s.sequence,
      action_type: 'http',
      description: s.description,
      input: s.input ?? {},
      ...(s.expectedHint ? { expected_hint: s.expectedHint } : {}),
    })),
  };
}

function toObservation(side: 'baseline' | 'candidate', step: StepExecutionResult | undefined): Observation | null {
  const obs = step?.observations[0];
  if (!step || !obs) return null;
  return {
    side,
    raw_output: JSON.stringify(obs.value),
    normalized_output: (obs.normalizedValue ?? {}) as Record<string, unknown>,
    captured_at: new Date().toISOString(),
  };
}

function describeStep(step: ScenarioPlan['steps'][number]): string {
  const input = step.input ?? {};
  return `${String(input['method'] ?? 'GET')} ${String(input['path'] ?? '')}`;
}

const undeclaredFields = (diff: BehavioralDifferenceRecord, step: StepComparisonResult) =>
  step.fieldDiffs.filter((f) => !diff.declarations?.some((e) => declares(e, diff.journeyId, f)));

function toReplay(
  runId: string,
  journey: BehaviorJourney,
  plan: ScenarioPlan,
  paired: PairedExecutionResult,
  diff: BehavioralDifferenceRecord,
  behaviors: BehaviorProtectedBehavior[],
): JourneyReplayDetail {
  const overall = mapVerdict(diff.verdict);
  // A step only carries the regression if its undeclared fields violate a behavior; other diffs in the journey are context.
  const isRegression = (step: StepComparisonResult) =>
    violatedBehaviors(behaviors, plan, [{ ...step, fieldDiffs: undeclaredFields(diff, step) }]).length > 0;
  const steps: ReplayStepResult[] = [...plan.steps]
    .sort((a, b) => a.sequence - b.sequence)
    .map((step) => {
      const cmp = diff.stepResults.find((r) => r.sequence === step.sequence);
      const changed = !!cmp && (cmp.fieldDiffs.length > 0 || cmp.baselineMissing || cmp.candidateMissing);
      return {
        step_id: step.id,
        sequence: step.sequence,
        name: step.description,
        action: describeStep(step),
        ...(step.expectedObservation ? { expected_hint: step.expectedObservation } : {}),
        baseline_result: toObservation('baseline', paired.baseline.steps.find((s) => s.sequence === step.sequence)),
        candidate_result: toObservation('candidate', paired.candidate.steps.find((s) => s.sequence === step.sequence)),
        verdict: !changed
          ? 'preserved'
          : overall === 'regression' && !isRegression(cmp!)
            ? 'potentially_affected'
            : overall,
        confidence_source: diff.confidence,
        changed,
        ...(changed
          ? {
              explanation: cmp!.fieldDiffs
                .map((f) => `${f.field}: baseline ${JSON.stringify(f.baselineValue)} → candidate ${JSON.stringify(f.candidateValue)}`)
                .join('; '),
            }
          : {}),
      };
    });
  return {
    run_id: runId,
    journey: toContractJourney(journey),
    overall_verdict: overall,
    confidence_source: diff.confidence,
    steps,
  };
}

/** The step with the most diverging fields; ties go to the later step, where journeys assert. */
function mainDivergence(replay: JourneyReplayDetail | undefined): ReplayStepResult | undefined {
  const width = (st: ReplayStepResult) => (st.explanation ? st.explanation.split('; ').length : 0);
  return replay?.steps.filter((st) => st.changed).reduce<ReplayStepResult | undefined>(
    (best, st) => (!best || width(st) >= width(best) ? st : best),
    undefined,
  );
}

const CONFIDENCE_SCORE = { confirmed: 1, test_derived: 0.75, contract_derived: 0.5, inferred: 0.25 } as const;

function toUiCapsule(args: {
  runId: string;
  startedAt: string;
  report: RehearsalReport;
  journey: BehaviorJourney;
  replay: JourneyReplayDetail;
  diff: BehavioralDifferenceRecord;
  behaviors: BehaviorProtectedBehavior[];
}): UiCapsule {
  const { runId, startedAt, report, journey, replay, diff, behaviors } = args;
  const behavior =
    behaviors.find((b) => b.id === diff.protectedBehaviorId) ??
    behaviors.find((b) => b.relatedJourneyIds.includes(journey.id));
  const verdict = replay.overall_verdict;
  const focusStep = mainDivergence(replay) ?? replay.steps[replay.steps.length - 1];
  const empty = (side: 'baseline' | 'candidate'): Observation => ({
    side,
    raw_output: '',
    normalized_output: {},
    captured_at: new Date().toISOString(),
  });
  const regression = report.regressions.find((r) => r.journey_id === journey.id);

  return {
    metadata: { capsule_format_version: '1.0', run_id: runId, generated_at: report.generated_at },
    requirement: report.requirement,
    change: {
      base_ref: report.change.base_ref,
      candidate_ref: report.change.candidate_ref,
      diff_summary: report.change.diff_summary,
      affected_files: report.change.affected_files,
    },
    rehearsal: {
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      baseline_build_status: 'success',
      candidate_build_status: 'success',
    },
    journey: {
      journey_id: journey.id,
      journey_name: journey.name,
      journey_description: journey.description,
      journey_type: 'api',
      journey_source: 'developer',
    },
    ...(behavior
      ? {
          protected_behavior: {
            id: behavior.id,
            description: behavior.description,
            source: behavior.confidence,
            confidence: CONFIDENCE_SCORE[behavior.confidence],
          },
        }
      : {}),
    verdict: {
      verdict,
      final_verdict: report.summary.verdict,
      ...(behavior
        ? {
            protected_behavior_confidence: CONFIDENCE_SCORE[behavior.confidence],
            confidence_source: behavior.confidence,
          }
        : {}),
      ...(regression ? { severity: regression.severity, recommended_action: regression.recommended_action } : {}),
    },
    behavioral_evidence: {
      baseline_observation: focusStep?.baseline_result ?? empty('baseline'),
      candidate_observation: focusStep?.candidate_result ?? empty('candidate'),
      changed: replay.steps.some((s) => s.changed),
      diff_detail: diff.detail,
      explanation: diff.summary,
    },
    replay_steps: replay.steps,
    reproduction: {
      scenario_id: diff.scenarioId,
      steps: replay.steps.map((s) => `${s.sequence}. ${s.action} — ${s.name}`),
    },
  };
}
