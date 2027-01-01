/**
 * Phase 1 acceptance: a real rehearsal of the ShopFlow demo repo.
 * Starts both builds as real processes and compares their HTTP behavior.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { exitCodeForReport } from '../../cli/utils/exitCodes.js';
import { EngineError } from '../../engine/errors.js';
import { BuildFailedError, rehearse, type RehearseInput, type RehearseOutcome } from '../../engine/rehearse.js';
import { buildShopFlowRepo, SHOPFLOW_BRANCHES } from '../../engine/demo/shopflow-repo.js';
import * as runner from '../../engine/execution/local-runner.js';
import * as coverage from '../../engine/impact/coverage.js';
import { fakeOllama } from '../mocks/fakeOllama.js';

vi.mock('../../engine/execution/local-runner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof runner>();
  return { ...actual, startService: vi.fn(actual.startService) };
});
// The real module, wrapped so that a test can make one call fail.
vi.mock('../../engine/impact/coverage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof coverage>();
  return {
    createCoverageCollector: vi.fn(actual.createCoverageCollector),
    changedLines: vi.fn(actual.changedLines),
    summarizeCoverage: vi.fn(actual.summarizeCoverage),
  };
});

// The real module, with a timeout short enough to test a model that never answers.
vi.mock('../../engine/advisor/ollama.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../engine/advisor/ollama.js')>();
  const askAdvisor: typeof actual.askAdvisor = (model, q) => actual.askAdvisor(model, q, { timeoutMs: 1000 });
  return { ...actual, askAdvisor };
});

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
    const cacheable = { path: 'headers.cache-control', base: undefined, candidate: 'public, max-age=60' };
    expect(row('product-details').changed_fields).toEqual([{ ...cacheable, declared: true }]);
    expect(row('price-update-visible').changed_fields).toContainEqual({ path: 'body.price', base: 12.5, candidate: 9.99 });
    expect(row('price-update-visible').changed_fields).toContainEqual(cacheable);
    expect(row('add-to-cart-and-checkout').changed_fields).toBeUndefined();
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
    expect(outcome.report.seed_failure).toBeUndefined();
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

    // All four journeys read products through the changed lines; the login journey has no steps to run.
    expect(outcome.report.coverage).toEqual({
      journeys: ['product-details', 'inventory-visibility-after-update', 'price-update-visible', 'add-to-cart-and-checkout'].map(
        (journey_id) => ({ journey_id, touches_change: true }),
      ),
      unexercised: [],
      unreliable_files: [],
    });

    expect(outcome.focusJourneyId).toBe('inventory-visibility-after-update');
    expect(outcome.capsules['inventory-visibility-after-update'].verdict.verdict).toBe('regression');
    expect(phases[0]).toBe('loading_repository');
    expect(phases.at(-1)).toBe('completed');
  }, 60_000);

  /** The ShopFlow cache PR, with `content` as its expected.json, and `onBase` as the one already merged. */
  const rehearseDeclaring = async (
    content: string, extra: Partial<RehearseInput> = {}, editServer = (source: string) => source, onBase?: string,
  ) => {
    const declaring = await buildShopFlowRepo();
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', declaring, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
    git('checkout', '-q', SHOPFLOW_BRANCHES.regression);
    writeFileSync(path.join(declaring, '.change-rehearsal', 'expected.json'), content);
    const server = path.join(declaring, 'server.mjs');
    writeFileSync(server, editServer(readFileSync(server, 'utf8')));
    git('commit', '-qam', 'declare');
    git('checkout', '-q', SHOPFLOW_BRANCHES.base);
    if (onBase !== undefined) {
      mkdirSync(path.join(declaring, '.change-rehearsal'));
      writeFileSync(path.join(declaring, '.change-rehearsal', 'expected.json'), onBase);
      git('add', '.change-rehearsal');
      git('commit', '-qm', 'declared earlier');
    }
    return rehearse({
      repoPath: declaring, baseRef: SHOPFLOW_BRANCHES.base, candidateRef: SHOPFLOW_BRANCHES.regression, runId: 'CR-TEST-DECLARED', ...extra,
    });
  };
  const everything = ['headers.cache-control', 'body.stock'].map((p) => ({ path: p, change: 'any', reason: 'stale reads are fine' }));

  it('lets the PR declare a protected change, loudly', async () => {
    const { report } = await rehearseDeclaring(JSON.stringify(everything));
    expect(report.summary).toMatchObject({ regressions: 0, declared_overrides: 1, verdict: 'review_required' });
    expect(report.behavioral_diff_rows.find((r) => r.journey_id === 'inventory-visibility-after-update')).toMatchObject({
      verdict: 'intentional_change', overrides_protected_behavior: 'pb-inventory-freshness',
      overrides_protected_behaviors: ['pb-inventory-freshness'], declarations: everything,
      changed_fields: expect.arrayContaining([
        { path: 'body.stock', base: 1, candidate: 3, declared: true, overrides: ['pb-inventory-freshness'] },
      ]),
    });
  }, 60_000);

  it('drops declarations that are already on base, so they excuse no later PR', async () => {
    // Same entry, other key order: what counts is what it declares.
    const { path: p, change, reason } = everything[1];
    const { report } = await rehearseDeclaring(JSON.stringify(everything), {}, undefined, JSON.stringify([{ reason, change, path: p }]));
    expect(report.summary).toMatchObject({ regressions: 1 });
    expect(report.summary.declared_overrides).toBeUndefined();
    expect(report.stale_declarations).toBe(1);
  }, 60_000);

  it.each([
    ['another reason on base', JSON.stringify(everything.map((e) => ({ ...e, reason: 'an earlier PR' }))), {}],
    ['a base file that is not JSON', 'nope', {}],
    ['a base file that is invalid', JSON.stringify([...everything, { path: '' }]), {}],
    ['explicit declarations', JSON.stringify(everything), { expectedChanges: everything }],
  ])('keeps the declarations with %s', async (_name, onBase, extra) => {
    const { report } = await rehearseDeclaring(JSON.stringify(everything), extra, undefined, onBase);
    expect(report.summary).toMatchObject({ regressions: 0, declared_overrides: 1, verdict: 'review_required' });
    expect(report.stale_declarations).toBeUndefined();
  }, 60_000);

  it('ignores an entry already on base even when its journey no longer exists', async () => {
    const old = JSON.stringify([{ ...everything[1], journey: 'renamed-since' }]);
    const { report } = await rehearseDeclaring(old, {}, undefined, old);
    expect(report.stale_declarations).toBe(1);
    expect(report.summary.regressions).toBe(1);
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

  it('does not call a step a regression for a protected field that was declared there', async () => {
    const declared = [{ path: 'body.stock', change: 'removed', reason: 'writes no longer echo the stock' }];
    const { report, replays } = await rehearseDeclaring(JSON.stringify(declared), {}, (source) =>
      source.replace('{ ok: true, id, stock: product.stock }', '{ ok: true, id }'),
    );
    expect(report.summary).toMatchObject({ regressions: 1, declared_overrides: 1 });
    expect(replays['inventory-visibility-after-update'].steps.map((s) => s.verdict)).toEqual([
      'preserved', 'potentially_affected', 'potentially_affected', 'regression',
    ]);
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

  it('says so when the seed step fails on both sides, where it is no difference', async () => {
    const unseeded = await buildShopFlowRepo();
    const file = path.join(unseeded, 'change-rehearsal.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    config.service.seedPath = '/TODO';
    writeFileSync(file, JSON.stringify(config));
    execFileSync('git', ['-C', unseeded, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qam', 'placeholder seed']);

    const { report } = await rehearse({
      repoPath: unseeded, baseRef: SHOPFLOW_BRANCHES.base, candidateRef: SHOPFLOW_BRANCHES.refactor, runId: 'CR-TEST-SEED',
    });
    expect(report.seed_failure).toBe(
      "on base (4 of 4 journeys), the PR (4 of 4 journeys), base's second run (4 of 4 journeys); state was not reset there, so these results are less reliable",
    );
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
    expect(outcome.report.seed_failure).toContain("base's second run (4 of 4 journeys)");
    // Coverage was taken before the second run, so losing base there costs nothing.
    expect(outcome.report.coverage?.unavailable).toBeUndefined();
    expect(outcome.report.coverage?.journeys).toHaveLength(4);
  }, 60_000);

  it('lists the lines of a new route that no journey calls', async () => {
    const extended = await buildShopFlowRepo();
    const file = path.join(extended, 'server.mjs');
    const source = readFileSync(file, 'utf8').replace(
      'const routes = [\n',
      "const routes = [\n  ['GET', /^\\/stats$/, () => {\n    const count = products.size;\n    return [200, { count }];\n  }],\n",
    );
    execFileSync('git', ['-C', extended, 'checkout', '-qb', 'feature/stats']);
    writeFileSync(file, source);
    execFileSync('git', ['-C', extended, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qam', 'stats']);

    const { report } = await rehearse({
      repoPath: extended,
      baseRef: SHOPFLOW_BRANCHES.base,
      candidateRef: 'feature/stats',
      runId: 'CR-TEST-STATS',
    });
    const first = source.split('\n').findIndex((line) => line.includes('products.size;')) + 1;
    expect(report.coverage?.unexercised).toEqual([{ file: 'server.mjs', lines: [first, first + 1] }]);
    expect(report.summary.preserved).toBe(4);
  }, 60_000);

  describe('when coverage cannot be collected', () => {
    const run = (repoPath = repo) =>
      rehearse({ repoPath, baseRef: SHOPFLOW_BRANCHES.base, candidateRef: SHOPFLOW_BRANCHES.regression, runId: 'CR-TEST-NO-COVERAGE' });
    const result = ({ report }: RehearseOutcome) => ({
      verdicts: report.behavioral_diff_rows.map((r) => [r.journey_id, r.verdict, r.pr_broke]),
      summary: report.summary,
      exitCode: exitCodeForReport(report),
    });
    let withCoverage: ReturnType<typeof result>;
    beforeAll(async () => {
      withCoverage = result(await run());
    }, 60_000);

    const expectUnavailable = (outcome: RehearseOutcome, reason: string) => {
      expect(outcome.report.coverage).toEqual({ journeys: [], unexercised: [], unreliable_files: [], unavailable: reason });
      expect(result(outcome)).toEqual(withCoverage);
    };

    it('a collector that cannot start changes nothing else', async () => {
      vi.mocked(coverage.createCoverageCollector).mockRejectedValueOnce(new Error('/secret/path: EACCES'));
      expectUnavailable(await run(), 'coverage collection could not start');
    }, 60_000);

    it('a service that stops answering changes nothing else and is not asked again', async () => {
      // It answers after startup, then hangs in the first journey.
      const snapshot = vi.fn().mockResolvedValueOnce({ files: [], missing: [] }).mockResolvedValue(null);
      const dispose = vi.fn(async () => {});
      vi.mocked(coverage.createCoverageCollector).mockResolvedValueOnce({ env: {}, snapshot, dispose });
      expectUnavailable(
        await run(),
        'a service did not answer the request for its coverage; only Node services that are still running can',
      );
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(dispose).toHaveBeenCalledTimes(1);
    }, 60_000);

    it.each(['changedLines', 'summarizeCoverage'] as const)('a failure in %s changes nothing else', async (name) => {
      vi.mocked(coverage[name]).mockRejectedValueOnce(new Error('/secret/path'));
      expectUnavailable(await run(), 'the coverage could not be matched to the changed lines');
    }, 60_000);

    const commitAll = (dir: string) =>
      execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qam', 'change']);
    /** A demo repo whose base config starts the service with this command. */
    const withStart = async (start: string) => {
      const dir = await buildShopFlowRepo();
      const file = path.join(dir, 'change-rehearsal.json');
      const config = JSON.parse(readFileSync(file, 'utf8'));
      config.service.start = start;
      writeFileSync(file, JSON.stringify(config));
      commitAll(dir);
      return dir;
    };
    /** A demo repo whose PR runs this code before its server starts. */
    const withPrStartup = async (code: string) => {
      const dir = await buildShopFlowRepo();
      execFileSync('git', ['-C', dir, 'checkout', '-q', SHOPFLOW_BRANCHES.regression]);
      const file = path.join(dir, 'server.mjs');
      writeFileSync(file, `import fs from 'node:fs';\n${code}\n${readFileSync(file, 'utf8')}`);
      commitAll(dir);
      return dir;
    };
    const restarted = (who: string) =>
      `${who} service did not start with coverage on and was started again without it; it may be failing to start intermittently`;

    it('a service that will not start with the coverage settings runs without them, and the report says so', async () => {
      expectUnavailable(await run(await withStart('test -z "$NODE_V8_COVERAGE" && node server.mjs')), restarted("the base version's"));
    }, 60_000);

    it('a service that hangs with the coverage settings runs without them, and the report says so', async () => {
      const { startService: real } = await vi.importActual<typeof runner>('../../engine/execution/local-runner.js');
      vi.mocked(runner.startService).mockImplementationOnce((dir, command, health, _timeout, env) => real(dir, command, health, 500, env));
      expectUnavailable(
        await run(await withStart('test -z "$NODE_V8_COVERAGE" || sleep 30; node server.mjs')),
        restarted("the base version's"),
      );
    }, 60_000);

    it('a PR that fails to start only the first time is named in the report', async () => {
      const flaky = await withPrStartup("if (!fs.existsSync('.started')) { fs.writeFileSync('.started', ''); process.exit(1); }");
      expectUnavailable(await run(flaky), restarted("the PR's"));
    }, 60_000);

    it('a PR that never starts is still a failed build', async () => {
      const error = await run(await withPrStartup('process.exit(1);')).catch((e) => e);
      expect(error).toBeInstanceOf(BuildFailedError);
      expect(error.side).toBe('candidate');
    }, 60_000);
  });

  describe('with an advisor', () => {
    const run = (extra: Partial<RehearseInput> = {}) =>
      rehearse({
        repoPath: repo, baseRef: SHOPFLOW_BRANCHES.base, candidateRef: SHOPFLOW_BRANCHES.regression, runId: 'CR-TEST-ADVISOR', ...extra,
      });
    const requirement = 'Add caching to Product API to improve response time.';
    const opinion = (suggestion: string) => ({
      suggestion, intent_quote: 'Add caching', field: 'headers.cache-control', diff_quote: 'max-age=60',
    });
    const result = ({ report }: RehearseOutcome) => ({
      rows: report.behavioral_diff_rows.map(({ advisor: _advisor, ...row }) => row),
      summary: report.summary,
      exitCode: exitCodeForReport(report),
    });
    const notes = ({ report }: RehearseOutcome) =>
      Object.fromEntries(report.behavioral_diff_rows.filter((r) => r.advisor).map((r) => [r.journey_id, r.advisor]));
    /** Run against a fake Ollama that gives `reply` to every request. */
    const withOllama = async (reply: string | number | null, extra: Partial<RehearseInput> = {}) => {
      const fake = await fakeOllama(() => reply);
      vi.stubEnv('OLLAMA_HOST', fake.host);
      try {
        const outcome = await run({ advisor: 'llama3.1:8b', ...extra });
        const payloads = fake.requests.map((r) => JSON.parse(r.messages[1].content));
        return { outcome, payloads, requests: fake.requests };
      } finally {
        vi.unstubAllEnvs();
        await fake.close();
      }
    };
    let without: ReturnType<typeof result>;
    beforeAll(async () => {
      without = result(await run({ requirement }));
    }, 60_000);

    it.each([
      ['likely_intended', JSON.stringify(opinion('likely_intended')), opinion('likely_intended'), 6],
      ['needs_review', JSON.stringify(opinion('needs_review')), opinion('needs_review'), 6],
      ['garbage', 'merge it, all fine', undefined, 6],
      ['an HTTP error', 500, { unavailable: 'Ollama answered HTTP 500' }, 1],
      ['nothing', null, { unavailable: 'Ollama did not answer in time' }, 1],
    ])('answering %s changes no verdict, summary or exit code', async (_name, reply, note, calls) => {
      const { outcome, requests } = await withOllama(reply, { requirement });
      expect(result(outcome)).toEqual(without);
      // Only the regression and the potentially affected row are asked about, three samples each.
      expect(notes(outcome)).toEqual(note ? { 'inventory-visibility-after-update': note, 'price-update-visible': note } : {});
      expect(requests).toHaveLength(calls);
      expect(requests[0].model).toBe('llama3.1:8b');
    }, 60_000);

    it('sends the contract paths left after noise, and the diff of the code', async () => {
      const { payloads } = await withOllama('{}', { requirement });
      const regression = payloads.find((p) => p.fields.some((f: { path: string }) => f.path === 'body.stock'));
      expect(regression.intent).toBe(requirement);
      expect(regression.fields).toContainEqual({ path: 'body.stock', base: 1, candidate: 3 });
      expect(regression.fields).toContainEqual({ path: 'headers.cache-control', candidate: 'public, max-age=60' });
      expect(JSON.stringify(payloads.map((p) => p.fields))).not.toMatch(/served_at_ms|x-request-id/);
      expect(regression.diff).toContain('server.mjs');
      expect(regression.diff).toMatch(/^\+.*max-age=60/m);
      // A declaration is a claim of the PR, not code that could prove the claim.
      expect(regression.diff).not.toContain('product reads are now cacheable');
    }, 60_000);

    it('asks with the reasons of a row when there is no requirement', async () => {
      const reason = 'reads may be cached';
      const { payloads } = await withOllama('{}', { expectedChanges: [{ path: 'headers.cache-control', change: 'added', reason }] });
      expect(payloads).toHaveLength(6);
      expect(new Set(payloads.map((p) => p.intent))).toEqual(new Set([reason]));
    }, 60_000);

    it('asks nothing when no intent covers an unclear row', async () => {
      const { outcome, payloads } = await withOllama('{}'); // the only declaration is on an intended row
      expect(payloads).toEqual([]);
      expect(notes(outcome)).toEqual({});
    }, 60_000);
  });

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
