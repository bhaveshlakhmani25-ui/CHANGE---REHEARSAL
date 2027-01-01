import { describe, it, expect } from 'vitest';
import { contractPath, extractFieldDiffs, compareStepObservations, matchSteps } from '../../engine/comparison/matching.js';
import { serializeDifferenceRecord, deserializeDifferenceRecord } from '../../engine/comparison/serialization.js';
import type { BehavioralDifferenceRecord } from '../../engine/comparison/model.js';
import { normalizeHttpObservation } from '../../engine/execution/normalization.js';
import type { ExecutionStatus, ScenarioExecutionResult, StepExecutionResult } from '../../engine/execution/model.js';
import type { IgnoreRule } from '../../engine/comparison/declarations.js';
import { learnNoise, splitNoise } from '../../engine/comparison/noise.js';
import { compareScenario } from '../../engine/comparison/comparator.js';
import type { BehaviorProtectedBehavior } from '../../engine/behavior/model.js';
import type { PairedExecutionResult } from '../../engine/execution/model.js';
import type { ScenarioPlan } from '../../engine/scenario/model.js';
import type { ExpectedChange } from '../../shared/contracts.js';
import { toBehaviorModel } from '../../engine/rehearsal-config.js';
import { generateScenarioPlan } from '../../engine/scenario/generator.js';

const kinds = (a: unknown, b: unknown) => extractFieldDiffs(a, b, 'body').map((d) => d.kind);

describe('field diff kinds', () => {
  it('tells an absent field from a present null', () => {
    expect(kinds({}, { a: null })).toEqual(['added']);
    expect(kinds({ a: null }, { a: 1 })).toEqual(['changed']);
    expect(kinds({ a: 1 }, {})).toEqual(['removed']);
    expect(extractFieldDiffs({}, { a: null }, 'body')[0]).toMatchObject({ baselineValue: null, candidateValue: null });
    // inherited names are not "present"
    expect(kinds({}, { constructor: 1 })).toEqual(['added']);
    expect(kinds([1], [1, null])).toEqual(['added']);
  });

  it('marks a whole missing observation as added or removed', () => {
    const obs = [normalizeHttpObservation(200, {}, { a: 1 }, 's')];
    expect(compareStepObservations([], obs).map((d) => d.kind)).toEqual(['added']);
    expect(compareStepObservations(obs, []).map((d) => d.kind)).toEqual(['removed']);
  });

  it('flags every diff under a reordered array, and only then', () => {
    expect(extractFieldDiffs([1, 2], [2, 1], 'body').map((d) => d.reordered)).toEqual([true, true]);
    const nested = extractFieldDiffs([{ id: 1 }, { id: 2 }], [{ id: 2 }, { id: 1 }], 'body');
    expect(nested.map((d) => d.reordered)).toEqual([true, true]);
    expect(extractFieldDiffs([1, 2], [1, 3], 'body')[0].reordered).toBeUndefined();
  });

  it('builds the contract path', () => {
    expect(contractPath('http_response.body.items[2].price')).toBe('body.items.price');
    expect(contractPath('http_response[1].body.a[0][3]')).toBe('body.a');
    expect(contractPath('http_response.headers.Cache-Control')).toBe('headers.cache-control');
    expect(contractPath('http_response.status')).toBe('status');
  });

  it('survives serialization', () => {
    const record: BehavioralDifferenceRecord = {
      differenceId: 'd', scenarioId: 's', journeyId: 'j', verdict: 'POTENTIAL_DIFFERENCE', summary: 'x', detail: 'y',
      stepResults: [{
        stepId: 'st', sequence: 1, baselineStatus: 'passed', candidateStatus: 'passed', baselineMissing: false,
        candidateMissing: false, fieldDiffs: extractFieldDiffs([1, 2], [2, 1], 'body'),
      }],
      confidence: 'inferred', provenance: { confidence: 'inferred', sourceKind: 'inference', sourceRef: 'r' },
      baselineExecutionStatus: 'passed', candidateExecutionStatus: 'passed',
      comparedAt: '2027-01-01T00:00:00.000Z', comparatorVersion: '1.0',
      suppressed: [{
        stepId: 'st', sequence: 1, path: 'body.t', baseA: 1, baseB: 2, reason: 'base_unstable',
        diff: extractFieldDiffs(1, 3, 'http_response.body.t')[0],
      }],
      note: 'why',
    };
    const out = deserializeDifferenceRecord(serializeDifferenceRecord(record));
    expect(out.stepResults[0].fieldDiffs[0]).toMatchObject({ kind: 'changed', reordered: true });
    expect(out.suppressed).toEqual(record.suppressed);
    expect(out.note).toBe('why');
  });
});

// ---------------------------------------------------------------------------
// Noise rules
// ---------------------------------------------------------------------------

type Step = { body?: unknown; headers?: Record<string, string>; status?: number; exec?: ExecutionStatus; id?: string };

function run(steps: Step[]): ScenarioExecutionResult {
  return {
    steps: steps.map((s, i): StepExecutionResult => {
      const status = s.status ?? 200;
      return {
        stepId: s.id ?? `sstep-${i + 1}`,
        sequence: i + 1,
        status: s.exec ?? (status >= 400 ? 'failed' : 'passed'),
        durationMs: 0,
        observations: [normalizeHttpObservation(status, s.headers ?? {}, s.body ?? null, 's')],
      };
    }),
  } as ScenarioExecutionResult;
}

const seed: Step = { body: { ok: true } };
const journey = (...steps: Step[]) => run([seed, ...steps]);
/** Suppressed paths and what is left, comparing base A to the PR with noise learned from base A and B. */
function judge(a: Step[], b: Step[], pr: Step[]) {
  const baseA = journey(...a);
  const noise = learnNoise(baseA, journey(...b));
  return splitNoise(matchSteps(baseA.steps, journey(...pr).steps), noise);
}
const left = (r: ReturnType<typeof judge>) => r.steps.flatMap((s) => s.fieldDiffs.map((d) => contractPath(d.field)));

describe('noise rules', () => {
  it('suppresses a field base disagrees with itself on, keeping all three values', () => {
    const r = judge([{ body: { t: 1 } }], [{ body: { t: 2 } }], [{ body: { t: 3 } }]);
    expect(left(r)).toEqual([]);
    expect(r.suppressed).toEqual([
      expect.objectContaining({ stepId: 'sstep-2', sequence: 2, path: 'body.t', baseA: 1, baseB: 2, reason: 'base_unstable' }),
    ]);
    expect(r.suppressed[0].diff.candidateValue).toBe(3);
  });

  it('does not suppress the same path in another step', () => {
    const r = judge(
      [{ body: { stock: 1 } }, { body: { stock: 1 } }],
      [{ body: { stock: 2 } }, { body: { stock: 1 } }],
      [{ body: { stock: 1 } }, { body: { stock: 3 } }],
    );
    expect(r.suppressed).toEqual([]);
    expect(r.steps.find((s) => s.stepId === 'sstep-3')!.fieldDiffs).toHaveLength(1);
  });

  it.each([
    ['added field', {}, { x: 1 }, { x: 2 }],
    ['removed field', { x: 1 }, { x: 2 }, {}],
    ['type change', { x: 1 }, { x: 2 }, { x: '1' }],
    ['change to null', { x: 1 }, { x: 2 }, { x: null }],
    ['change from null', { x: null }, { x: 2 }, { x: 1 }],
    ['array length change', { x: [1] }, { x: [2] }, { x: [1, 1] }],
    ['reorder', { x: [1, 2] }, { x: [3, 4] }, { x: [2, 1] }],
  ])('never suppresses: %s', (_name, a, b, pr) => {
    const r = judge([{ body: a }], [{ body: b }], [{ body: pr }]);
    expect(r.suppressed).toEqual([]);
    expect(left(r).length).toBeGreaterThan(0);
  });

  it('never suppresses the HTTP status, but does treat body.status as a field', () => {
    const noise = new Map([[JSON.stringify(['sstep-2', 'status']), 201]]);
    const steps = matchSteps(journey({}).steps, journey({ status: 201 }).steps);
    expect(splitNoise(steps, noise).suppressed).toEqual([]);
    const r = judge([{ body: { status: 'a' } }], [{ body: { status: 'b' } }], [{ body: { status: 'c' } }]);
    expect(r.suppressed).toHaveLength(1);
  });

  it('does not learn from an index shift after an array length change', () => {
    const two = { items: [{ id: 1, price: 10 }, { id: 2, price: 20 }] };
    const one = { items: [{ id: 2, price: 20 }] };
    const r = judge([{ body: two }], [{ body: one }], [{ body: { items: [{ id: 1, price: 99 }, { id: 2, price: 20 }] } }]);
    expect(r.suppressed).toEqual([]);
    expect(left(r)).toEqual(['body.items.price']);
  });

  it('does not suppress a value that moved because the PR array changed length', () => {
    const list = (...v: number[]) => [{ body: { v } }];
    expect(judge(list(1, 2), list(8, 9), list(2)).suppressed).toEqual([]);
  });

  it('learns nothing from an unstable HTTP status step', () => {
    const noise = learnNoise(journey({ body: { t: 1 } }), journey({ status: 500, body: { t: 2 } }));
    expect(noise.size).toBe(0);
  });

  it('never learns or suppresses a whole body', () => {
    const r = judge([{ body: 'id 1 total 10' }], [{ body: 'id 2 total 10' }], [{ body: 'id 3 total 99' }]);
    expect(r.suppressed).toEqual([]);
    expect(left(r)).toEqual(['body']);
    const steps = matchSteps(journey({ body: 'a' }).steps, journey({ body: 'b' }).steps);
    expect(splitNoise(steps, new Map([[JSON.stringify(['sstep-2', 'body']), 'c']])).suppressed).toEqual([]);
  });

  it('does not learn a value that only moved between reordered elements, but still learns the volatile one', () => {
    const items = (...v: [number, number][]) => [{ body: { items: v.map(([p, at]) => ({ p, at })) } }];
    const r = judge(items([10, 1], [20, 2]), items([20, 3], [10, 4]), items([99, 5], [20, 6]));
    expect(left(r)).toEqual(['body.items.p']);
    expect(r.suppressed.map((d) => d.path)).toEqual(['body.items.at', 'body.items.at']);
  });

  it('does not learn from a sliding window', () => {
    const list = (...v: number[]) => [{ body: { v } }];
    expect(judge(list(1, 2), list(2, 3), list(7, 8)).suppressed).toEqual([]);
  });

  it('learns nothing from the first step whose HTTP status differs onwards', () => {
    const t = (n: number, status = 200): Step => ({ status, body: { t: n } });
    const r = judge([t(1), t(1), t(1)], [t(2), t(2, 500), t(2)], [t(3), t(3), t(3)]);
    expect(r.suppressed.map((d) => d.stepId)).toEqual(['sstep-2']);
  });

  it('learns nothing unless the seed and every step ran', () => {
    const a = journey({ body: { t: 1 } });
    const b = (first: Step, second: Step = { body: { t: 2 } }) => run([first, second]);
    expect(learnNoise(a, b(seed)).size).toBe(1);
    expect(learnNoise(a, b({ status: 500 })).size).toBe(0);
    expect(learnNoise(b({ status: 500 }), b(seed)).size).toBe(0);
    for (const exec of ['blocked', 'timed_out', 'error'] as const) {
      expect(learnNoise(a, b(seed, { body: { t: 2 }, exec })).size).toBe(0);
    }
    expect(learnNoise(a, run([])).size).toBe(0);
    expect(learnNoise(a, run([{ body: { t: 2 }, id: 'other' }])).size).toBe(0);
  });

  it('the real planner puts the seed first and hides its -seed id', () => {
    const { journeys } = toBehaviorModel({
      service: { start: 'x', healthPath: '/h', seedPath: '/seed' },
      journeys: [{ id: 'j', name: 'J', steps: [{ description: 'read', path: '/a' }] }],
    });
    const first = generateScenarioPlan(journeys, []).plans[0].steps[0];
    expect(first).toMatchObject({ sequence: 1, sourceStepId: 'j-seed' });
    expect(first.id).not.toMatch(/-seed$/);
  });

  it('does not mutate its input', () => {
    const steps = matchSteps(journey({ body: { t: 1 } }).steps, journey({ body: { t: 3 } }).steps);
    const copy = structuredClone(steps);
    splitNoise(steps, learnNoise(journey({ body: { t: 1 } }), journey({ body: { t: 2 } })));
    expect(steps).toEqual(copy);
  });
});

describe('comparator with noise', () => {
  const behavior = (observable: string, patch: Partial<BehaviorProtectedBehavior> = {}): BehaviorProtectedBehavior => ({
    id: `pb-${observable}`, description: `${observable} is right`, observable, expectedOutcome: 'as written',
    confidence: 'contract_derived', provenance: { confidence: 'contract_derived' }, relatedJourneyIds: ['j'], ...patch,
  });
  /** Base returns `a` then `b`; the PR returns `pr`. */
  function compare(a: Step, b: Step, pr: Step, protectedBehaviors: BehaviorProtectedBehavior[], expectedChanges?: ExpectedChange[], ignore?: IgnoreRule[]) {
    const baseline = { ...journey(a), status: (a.status ?? 200) >= 400 ? 'failed' : 'passed' } as ScenarioExecutionResult;
    const candidate = { ...journey(pr), status: (pr.status ?? 200) >= 400 ? 'failed' : 'passed' } as ScenarioExecutionResult;
    return compareScenario({
      pairedResult: { scenarioId: 's', baseline, candidate } as PairedExecutionResult,
      scenarioPlan: {
        id: 's', confidence: 'inferred', provenance: { confidence: 'inferred' },
        traceability: { sourceJourneyId: 'j', sourceBehaviorIds: [] },
      } as unknown as ScenarioPlan,
      protectedBehaviors,
      noise: learnNoise(baseline, journey(b)),
      expectedChanges,
      ignore,
    });
  }
  const body = (b: unknown, status?: number): Step => ({ body: b, status });
  const UNSTABLE = 'protected field is unstable on base';

  it('preserves a journey whose only differences are noise, and lists them', () => {
    const r = compare(
      body({ stock: 1, served_at_ms: 1 }), body({ stock: 1, served_at_ms: 2 }), body({ stock: 1, served_at_ms: 3 }),
      [behavior('stock')],
    );
    expect(r.verdict).toBe('PRESERVED');
    expect(r.note).toBeUndefined();
    expect(r.suppressed?.map((s) => s.path)).toEqual(['body.served_at_ms']);
    expect(r.stepResults.flatMap((s) => s.fieldDiffs)).toEqual([]);
    expect(r.detail).not.toContain('identical');
  });

  it.each(['confirmed', 'test_derived', 'contract_derived', 'inferred'] as const)(
    'never preserves a journey whose protected field is noisy (%s)',
    (confidence) => {
      const r = compare(body({ stock: 1 }), body({ stock: 2 }), body({ stock: 3 }), [behavior('stock', { confidence })]);
      expect(r).toMatchObject({ verdict: 'POTENTIAL_DIFFERENCE', note: UNSTABLE });
      expect(r.summary).toContain('body.stock');
    },
  );

  it('applies to journeys that fail on both sides, and declarations on other fields do not lift it', () => {
    const pb = [behavior('stock')];
    expect(compare(body({ stock: 1 }, 409), body({ stock: 2 }, 409), body({ stock: 3 }, 409), pb)).toMatchObject({
      verdict: 'POTENTIAL_DIFFERENCE', note: UNSTABLE,
    });
    expect(compare(body({ stock: 1, x: 1 }), body({ stock: 2, x: 1 }), body({ stock: 3, x: 2 }), pb, [{ path: 'body.x', change: 'any', reason: 'r' }])).toMatchObject({
      verdict: 'POTENTIAL_DIFFERENCE', note: UNSTABLE,
    });
  });

  it('still reports a real regression on another protected field', () => {
    const r = compare(
      body({ stock: 1, total: 10 }), body({ stock: 2, total: 10 }), body({ stock: 3, total: 99 }),
      [behavior('stock'), behavior('total')],
    );
    expect(r.verdict).toBe('REGRESSION');
    expect(r.summary).toContain('total is right');
    expect(r.detail).not.toContain('stock');
  });

  it('ignores a protected behavior of another journey', () => {
    const r = compare(body({ stock: 1 }), body({ stock: 2 }), body({ stock: 3 }), [behavior('stock', { relatedJourneyIds: ['other'] })]);
    expect(r.verdict).toBe('PRESERVED');
  });

  it('does not take the word "body" in a behavior for every body field, unless the whole body is protected', () => {
    const noisy = [body({ stock: 1, t: 1 }), body({ stock: 1, t: 2 }), body({ stock: 1, t: 3 })] as const;
    expect(compare(...noisy, [behavior('body.stock')]).verdict).toBe('PRESERVED');
    expect(compare(...noisy, [behavior('body.unit_price')]).verdict).toBe('PRESERVED');
    for (const whole of ['body', 'http_response.body', 'response body']) {
      expect(compare(...noisy, [behavior(whole)]).verdict).toBe('POTENTIAL_DIFFERENCE');
    }
  });

  const price = (n: number) => body({ unit_price: n });
  const requestId = (n: number): Step => ({ headers: { 'x-request-id': `r${n}` } });
  it.each<[string, (n: number) => Step, string?]>([
    ['body.unit_price', (n) => body([{ unit_price: n }])],
    ['response body unit_price', price],
    ['response headers: x-request-id', requestId],
    ['body content', price],
    ['product payload', price, 'The response body must not change'],
    // A dotted path whose last name sits elsewhere, or is only the start of the field name.
    ['body.stock', (n) => body({ product: { stock: n } })],
    ['body.unit', price],
  ])('what is a regression without noise is never preserved with it: %s', (observable, step, description) => {
    const pb = [behavior(observable, description ? { description } : {})];
    expect(compare(step(1), step(1), step(3), pb).verdict).toBe('REGRESSION');
    expect(compare(step(1), step(2), step(3), pb)).toMatchObject({ verdict: 'POTENTIAL_DIFFERENCE', note: UNSTABLE });
  });

  it('keeps other fields of the same object out of a dotted observable', () => {
    const at = (n: number) => body({ items: [{ price: 1, at: n }] });
    expect(compare(at(1), at(2), at(3), [behavior('body.items[0].price')]).verdict).toBe('PRESERVED');
  });

  describe('ignore rules', () => {
    const IGNORED = 'protected field is covered by an ignore rule';
    const rule = (path: string, journey?: string): IgnoreRule => ({ path, reason: 'rotates daily', ...(journey ? { journey } : {}) });
    const pr = (b: unknown, a: unknown, rules: IgnoreRule[], pbs: BehaviorProtectedBehavior[] = [], declared?: ExpectedChange[]) =>
      compare(body(a), body(a), body(b), pbs, declared, rules);

    it('suppresses a matching difference of any kind and keeps the rest', () => {
      const r = pr({ day: 'tue', added: 1, x: 2 }, { day: 'mon', x: 1 }, [rule('body.day', 'j'), rule('body.added')]);
      expect(r.verdict).toBe('POTENTIAL_DIFFERENCE');
      expect(r.suppressed).toMatchObject([
        { path: 'body.added', reason: 'ignore_rule' },
        { path: 'body.day', baseA: 'mon', reason: 'ignore_rule', diff: { candidateValue: 'tue' } },
      ]);
      expect(r.stepResults.flatMap((s) => s.fieldDiffs.map((d) => d.field))).toEqual(['http_response.body.x']);
    });

    it('preserves a journey that differs only there, and does not blame base for it', () => {
      const r = pr({ day: 2 }, { day: 1 }, [rule('body.day')]);
      expect(r.verdict).toBe('PRESERVED');
      expect(r.detail).toContain('ignore rule');
      expect(r.detail).not.toContain('two runs of base');
    });

    it('applies only to its journey and its exact path', () => {
      expect(pr({ day: 2 }, { day: 1 }, [rule('body.day', 'other')]).verdict).toBe('POTENTIAL_DIFFERENCE');
      expect(pr({ day: 2 }, { day: 1 }, [rule('body')]).verdict).toBe('POTENTIAL_DIFFERENCE');
    });

    it('never preserves a journey whose protected field is ignored, even when the field is declared', () => {
      const declared: ExpectedChange[] = [
        { path: 'body.stock', change: 'any', reason: 'r' },
        { path: 'body.x', change: 'any', reason: 'r' },
      ];
      for (const r of [
        pr({ stock: 3 }, { stock: 1 }, [rule('body.stock')], [behavior('stock')]),
        pr({ stock: 3, x: 2 }, { stock: 1, x: 1 }, [rule('body.stock')], [behavior('stock')], declared),
      ]) {
        expect(r).toMatchObject({ verdict: 'POTENTIAL_DIFFERENCE', note: IGNORED });
        expect(r.summary).toContain('body.stock');
        expect(r.detail).not.toContain('Two runs of base');
        expect(r.overridesProtectedBehavior).toBeUndefined();
      }
    });

    it('notes an ignored parent of a protected field', () => {
      for (const observable of ['stock', 'body.stock', 'body.product.stock']) {
        for (const after of [{ product: null }, {}]) {
          const r = pr(after, { product: { stock: 1 } }, [rule('body.product')], [behavior(observable)]);
          expect(r).toMatchObject({ verdict: 'POTENTIAL_DIFFERENCE', note: IGNORED });
          expect(r.summary).toContain('body.product');
        }
      }
      expect(pr({}, { product: { name: 'x' } }, [rule('body.product')], [behavior('stock')]).verdict).toBe('PRESERVED');
    });

    it('notes the unstable field first when another protected field is ignored, and names both', () => {
      const r = compare(
        body({ stock: 1, total: 1 }), body({ stock: 2, total: 1 }), body({ stock: 3, total: 2 }),
        [behavior('stock'), behavior('total')], undefined, [rule('body.total'), rule('body.stock')],
      );
      expect(r).toMatchObject({ verdict: 'POTENTIAL_DIFFERENCE', note: UNSTABLE });
      expect(r.suppressed?.map((s) => [s.path, s.reason])).toEqual([['body.stock', 'base_unstable'], ['body.total', 'ignore_rule']]);
      expect(r.summary).toMatch(/body\.stock.*body\.total/);
    });
  });

  it('recognises a dotted observable whose field name has several words', () => {
    const r = compare(body({ unit_price: 1 }), body({ unit_price: 2 }), body({ unit_price: 3 }), [behavior('body.unit_price')]);
    expect(r).toMatchObject({ verdict: 'POTENTIAL_DIFFERENCE', note: UNSTABLE });
  });
});
