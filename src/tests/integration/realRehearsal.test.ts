/**
 * Phase 1 acceptance: a real rehearsal of the ShopFlow demo repo.
 * Starts both builds as real processes and compares their HTTP behavior.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { EngineError } from '../../engine/errors.js';
import { rehearse, type RehearseInput, type RehearseOutcome } from '../../engine/rehearse.js';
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
    expect(outcome.report.change.affected_files).toEqual(['.change-rehearsal/expected.json', 'server.mjs']);

    const row = (id: string) => outcome.report.behavioral_diff_rows.find((r) => r.journey_id === id)!;
    expect(row('product-details').declarations).toEqual([
      { journey: 'product-details', path: 'headers.cache-control', change: 'added', reason: 'product reads are now cacheable' },
    ]);
    expect(row('price-update-visible').declarations).toBeUndefined();
    expect(summary.declared_overrides).toBeUndefined();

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

    // Fields base disagrees with itself on are listed, and appear nowhere as a difference.
    expect(outcome.report.noise_pass).toEqual({ ran: true });
    for (const noisy of ['body.served_at_ms', 'headers.x-request-id']) {
      expect(outcome.report.suppressed_noise).toContainEqual(
        expect.objectContaining({ path: noisy, kind: 'changed', reason: 'base_unstable' }),
      );
    }
    const changed = outcome.report.regressions[0].evidence.changed_fields!;
    expect(changed).toContainEqual({ path: 'body.stock', base: 1, candidate: 3 });
    // An added field has no base value, which is not the same as null.
    expect(changed).toContainEqual({ path: 'headers.cache-control', base: undefined, candidate: 'public, max-age=60' });
    const shownAsDifferent = JSON.stringify([
      changed,
      outcome.report.regressions[0].evidence.reproduction_steps,
      Object.values(outcome.replays).flatMap((r) => r.steps.map((s) => s.explanation)),
      Object.values(outcome.capsules).map((c) => [c.behavioral_evidence.diff_detail, c.behavioral_evidence.explanation]),
    ]);
    expect(shownAsDifferent).not.toMatch(/served_at_ms|x-request-id/);

    expect(outcome.focusJourneyId).toBe('inventory-visibility-after-update');
    expect(outcome.capsules['inventory-visibility-after-update'].verdict.verdict).toBe('regression');
    expect(phases[0]).toBe('loading_repository');
    expect(phases.at(-1)).toBe('completed');
  }, 60_000);

  /** The ShopFlow cache PR, with `content` as its expected.json. */
  const rehearseDeclaring = async (content: string, extra: Partial<RehearseInput> = {}, editServer = (source: string) => source) => {
    const declaring = await buildShopFlowRepo();
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', declaring, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
    git('checkout', '-q', SHOPFLOW_BRANCHES.regression);
    writeFileSync(path.join(declaring, '.change-rehearsal', 'expected.json'), content);
    const server = path.join(declaring, 'server.mjs');
    writeFileSync(server, editServer(readFileSync(server, 'utf8')));
    git('commit', '-qam', 'declare');
    git('checkout', '-q', SHOPFLOW_BRANCHES.base);
    return rehearse({
      repoPath: declaring, baseRef: SHOPFLOW_BRANCHES.base, candidateRef: SHOPFLOW_BRANCHES.regression, runId: 'CR-TEST-DECLARED', ...extra,
    });
  };
  const everything = ['headers.cache-control', 'body.stock'].map((p) => ({ path: p, change: 'any', reason: 'stale reads are fine' }));

  it('lets the PR declare a protected change, loudly', async () => {
    const { report } = await rehearseDeclaring(JSON.stringify(everything));
    expect(report.summary).toMatchObject({ regressions: 0, declared_overrides: 1 });
    expect(report.behavioral_diff_rows.find((r) => r.journey_id === 'inventory-visibility-after-update')).toMatchObject({
      verdict: 'intentional_change', overrides_protected_behavior: 'pb-inventory-freshness', declarations: everything,
    });
  }, 60_000);

  it('shows only the undeclared fields as evidence of a regression', async () => {
    // The declared fields make the write the widest step; the stale read after it is the regression.
    const declared = ['headers.cache-control', 'body.a', 'body.b', 'body.c'].map((p) => ({ path: p, change: 'added', reason: 'r' }));
    const { report } = await rehearseDeclaring(JSON.stringify(declared), {}, (source) =>
      source.replace('{ ok: true, id, stock: product.stock }', '{ ok: true, id, stock: product.stock, a: 1, b: 1, c: 1 }'),
    );
    expect(report.regressions).toHaveLength(1);
    const { evidence } = report.regressions[0];
    expect(evidence.changed_fields).toEqual([{ path: 'body.stock', base: 1, candidate: 3 }]);
    expect(evidence.candidate_observation.raw_output).toContain('"stock":3');
  }, 60_000);

  it('uses explicit declarations instead of the file of the PR, even when there are none', async () => {
    const { report } = await rehearseDeclaring(JSON.stringify(everything), { expectedChanges: [] });
    expect(report.summary).toMatchObject({ regressions: 1, intentional_changes: 0 });
  }, 60_000);

  it.each([
    ['not JSON', 'SECRET', 'not valid JSON'],
    ['not a list', '{}', 'must be an array'],
    ['about an unknown journey', JSON.stringify([{ ...everything[0], journey: 'SECRET' }]), '[0]: journey'],
  ])('fails before starting anything when expected.json is %s', async (_name, content, message) => {
    const err = await rehearseDeclaring(content).catch((e) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect(err.message).toContain('.change-rehearsal/expected.json');
    expect(err.message).toContain(message);
    expect(err.message).not.toContain('SECRET');
  }, 60_000);

  it('reads ignore rules from base only', async () => {
    const withRule = async (branch: string) => {
      const ruled = await buildShopFlowRepo();
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', ruled, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
      git('checkout', '-q', branch);
      const file = path.join(ruled, 'change-rehearsal.json');
      const config = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...config, ignore: [{ path: 'body.stock', reason: 'hide it' }] }));
      git('commit', '-qam', 'ignore stock');
      git('checkout', '-q', SHOPFLOW_BRANCHES.base);
      const { report } = await rehearse({
        repoPath: ruled, baseRef: SHOPFLOW_BRANCHES.base, candidateRef: SHOPFLOW_BRANCHES.regression, runId: 'CR-TEST-IGNORE',
      });
      return { report, row: report.behavioral_diff_rows.find((r) => r.journey_id === 'inventory-visibility-after-update') };
    };
    expect((await withRule(SHOPFLOW_BRANCHES.regression)).row?.verdict).toBe('regression');
    const { report, row } = await withRule(SHOPFLOW_BRANCHES.base);
    expect(row).toMatchObject({ verdict: 'potentially_affected', note: 'protected field is covered by an ignore rule' });
    expect(report.suppressed_noise).toContainEqual(
      expect.objectContaining({ path: 'body.stock', base_a: 1, candidate: 3, reason: 'ignore_rule' }),
    );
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

  it('skips the noise pass, and says why, when base has no seedPath', async () => {
    const unseeded = await buildShopFlowRepo();
    const file = path.join(unseeded, 'change-rehearsal.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    delete config.service.seedPath;
    writeFileSync(file, JSON.stringify(config));
    execFileSync('git', ['-C', unseeded, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qam', 'no seed']);

    const { report } = await rehearse({
      repoPath: unseeded,
      baseRef: SHOPFLOW_BRANCHES.base,
      candidateRef: SHOPFLOW_BRANCHES.refactor,
      runId: 'CR-TEST-UNSEEDED',
    });
    expect(report.noise_pass?.ran).toBe(false);
    expect(report.noise_pass?.skipped_reason).toContain('seedPath');
    expect(report.suppressed_noise).toBeUndefined();
  }, 60_000);

  it('says why there was no noise pass when no journey has steps', async () => {
    const empty = await buildShopFlowRepo();
    const file = path.join(empty, 'change-rehearsal.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    for (const j of config.journeys) j.steps = [];
    writeFileSync(file, JSON.stringify(config));
    execFileSync('git', ['-C', empty, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qam', 'no steps']);

    const { report } = await rehearse({
      repoPath: empty,
      baseRef: SHOPFLOW_BRANCHES.base,
      candidateRef: SHOPFLOW_BRANCHES.refactor,
      runId: 'CR-TEST-EMPTY',
    });
    expect(report.noise_pass).toEqual({ ran: false, skipped_reason: 'no journey has steps to run' });
  }, 60_000);

  it('finishes and says so when base does not survive its second run', async () => {
    const fragile = await buildShopFlowRepo();
    const file = path.join(fragile, 'server.mjs');
    // Four journeys have steps, so the fifth seed call is the start of the second pass.
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace('products = new Map((body', 'if ((globalThis.seeds = (globalThis.seeds ?? 0) + 1) > 4) process.exit(1);\n    products = new Map((body'),
    );
    execFileSync('git', ['-C', fragile, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qam', 'fragile']);

    const outcome = await rehearse({
      repoPath: fragile,
      baseRef: SHOPFLOW_BRANCHES.base,
      candidateRef: SHOPFLOW_BRANCHES.regression,
      runId: 'CR-TEST-FRAGILE',
    });
    expect(verdictOf(outcome, 'inventory-visibility-after-update')).toBe('regression');
    expect(outcome.report.noise_pass).toEqual({ ran: false, skipped_reason: expect.stringContaining('second run') });
    expect(outcome.report.suppressed_noise).toBeUndefined();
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
