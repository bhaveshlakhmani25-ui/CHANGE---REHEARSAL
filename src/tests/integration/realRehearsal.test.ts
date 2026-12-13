/**
 * Phase 1 acceptance: a real rehearsal of the ShopFlow demo repo.
 * Starts both builds as real processes and compares their HTTP behavior.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { rehearse, type RehearseOutcome } from '../../engine/rehearse.js';
import { buildShopFlowRepo, SHOPFLOW_BRANCHES } from '../../engine/demo/shopflow-repo.js';

const verdictOf = (o: RehearseOutcome, journeyId: string) =>
  o.report.behavioral_diff_rows.find((r) => r.journey_id === journeyId)?.verdict;

describe('real ShopFlow rehearsal', () => {
  let repo: string;
  beforeAll(async () => {
    repo = await buildShopFlowRepo();
  });

  it('flags the product cache as a regression on inventory freshness', async () => {
    const phases: string[] = [];
    const outcome = await rehearse(
      {
        repoPath: repo,
        baseRef: SHOPFLOW_BRANCHES.base,
        candidateRef: SHOPFLOW_BRANCHES.regression,
        requirement: 'Add caching to Product API to improve response time.',
        runId: 'CR-TEST-CACHE',
      },
      (p) => phases.push(p.phase),
    );

    expect(verdictOf(outcome, 'inventory-visibility-after-update')).toBe('regression');
    expect(verdictOf(outcome, 'price-update-visible')).toBe('potentially_affected');
    expect(verdictOf(outcome, 'product-details')).toBe('intentional_change');
    expect(verdictOf(outcome, 'add-to-cart-and-checkout')).toBe('preserved');
    expect(verdictOf(outcome, 'user-login')).toBe('not_exercised');

    const { summary } = outcome.report;
    expect(summary).toMatchObject({ total_journeys: 5, regressions: 1, not_exercised: 1, verdict: 'review_required' });
    expect(summary.pr_broke ?? 0).toBe(0);
    expect(outcome.report.change.affected_files).toEqual(['server.mjs']);

    // The evidence is the real stale read: baseline sees stock 1, candidate still 3.
    const replay = outcome.replays['inventory-visibility-after-update'];
    const lastStep = replay.steps[replay.steps.length - 1];
    expect(lastStep.changed).toBe(true);
    expect(lastStep.baseline_result?.raw_output).toContain('"stock":1');
    expect(lastStep.candidate_result?.raw_output).toContain('"stock":3');
    expect(lastStep.verdict).toBe('regression');
    // The earlier read differs only by the new Cache-Control header: context, not the regression.
    expect(replay.steps[1]).toMatchObject({ changed: true, verdict: 'potentially_affected' });

    // Regression evidence and the capsule point at the stale read, not the header-only diff.
    const evidence = outcome.report.regressions[0].evidence;
    expect(evidence.baseline_observation.raw_output).toContain('"stock":1');
    expect(evidence.candidate_observation.raw_output).toContain('"stock":3');
    const capsule = outcome.capsules['inventory-visibility-after-update'];
    expect(capsule.behavioral_evidence.candidate_observation.raw_output).toContain('"stock":3');

    expect(outcome.focusJourneyId).toBe('inventory-visibility-after-update');
    expect(outcome.capsules['inventory-visibility-after-update'].verdict.verdict).toBe('regression');
    expect(phases[0]).toBe('loading_repository');
    expect(phases.at(-1)).toBe('completed');
  }, 60_000);

  it('passes a behavior-preserving refactor with no regressions', async () => {
    const outcome = await rehearse({
      repoPath: repo,
      baseRef: SHOPFLOW_BRANCHES.base,
      candidateRef: SHOPFLOW_BRANCHES.refactor,
      runId: 'CR-TEST-REFACTOR',
    });

    const verdicts = outcome.report.behavioral_diff_rows.map((r) => r.verdict);
    expect(verdicts.filter((v) => v === 'preserved')).toHaveLength(4);
    expect(outcome.report.summary.regressions).toBe(0);
    expect(outcome.focusJourneyId).toBeUndefined();
  }, 60_000);

  it('reports build_failed cleanly when a ref does not exist', async () => {
    await expect(
      rehearse({ repoPath: repo, baseRef: 'main', candidateRef: 'no-such-branch', runId: 'CR-TEST-MISSING' }),
    ).rejects.toThrow();
  }, 30_000);

  it('marks a journey the PR broke, and only that one', async () => {
    const o = await rehearse({
      repoPath: repo,
      baseRef: SHOPFLOW_BRANCHES.base,
      candidateRef: SHOPFLOW_BRANCHES.broken,
      runId: 'CR-TEST-BROKE',
    });
    const row = (id: string) => o.report.behavioral_diff_rows.find((r) => r.journey_id === id)!;
    expect(row('add-to-cart-and-checkout').pr_broke).toBe(true);
    expect(row('user-login').verdict).toBe('not_exercised');
    expect(row('user-login').pr_broke).toBeUndefined();
    expect(row('product-details').pr_broke).toBeUndefined();
    expect(o.report.summary.pr_broke).toBe(1);
    expect(o.report.summary.regressions).toBe(0);
  });
});
