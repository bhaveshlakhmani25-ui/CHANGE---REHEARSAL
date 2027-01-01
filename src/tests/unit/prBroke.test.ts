import { describe, expect, it } from 'vitest';
import { prBrokenScenarioIds } from '../../engine/rehearse.js';
import type { PairedExecutionResult } from '../../engine/execution/model.js';

const pair = (id: string, base: string, pr: string) =>
  ({ scenarioId: id, baseline: { status: base }, candidate: { status: pr } }) as unknown as PairedExecutionResult;

describe('prBrokenScenarioIds', () => {
  it('flags a PR that errors where base passed', () =>
    expect([...prBrokenScenarioIds([pair('a', 'passed', 'error')])]).toEqual(['a']));
  it('flags a PR that errors where base answered with a 4xx (graded failed)', () =>
    expect([...prBrokenScenarioIds([pair('a', 'failed', 'timed_out')])]).toEqual(['a']));
  it('does not flag a journey that is broken on both sides', () =>
    expect(prBrokenScenarioIds([pair('a', 'error', 'error')]).size).toBe(0));
  it('does not flag a PR that answers', () =>
    expect(prBrokenScenarioIds([pair('a', 'passed', 'failed')]).size).toBe(0));
});
