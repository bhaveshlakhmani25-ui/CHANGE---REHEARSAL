# Phase 4 Slice 1: CI-ready CLI and PR output Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One CLI command runs a rehearsal in CI, with no server to start, prints a Markdown report and exits with a code that fails the job on regressions or on journeys the PR broke.

**Architecture:**
- The engine marks rows where the base ran but the PR timed out or errored (`pr_broke`).
- The CLI derives its exit code from the report alone, so `--local` (in-process `rehearse()`) and server mode behave the same.
- A pure renderer turns the report into Markdown for stdout, `$GITHUB_STEP_SUMMARY` and a PR comment.

**Tech Stack:** TypeScript, Node ≥20, commander, vitest, tsx. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-13-engine-phase-4-design.md` (slice 1, plus decision #1).

**Scope:** This plan covers slice 1 only. Slices 2–5 get their own plans, written once this one ships, so they build on the real code.

## Global Constraints

- No new runtime dependencies.
- Contract changes in `src/shared/contracts.ts` are additive and optional (snake_case).
- Small commits, one per task. Never stage `web/debug.test.tsx`, `.claude/`, `web/tsconfig.app.tsbuildinfo` or the deleted `bob_sessions/bhavesh/B01_repository_architecture.png`. Stage files by path.
- Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Keep green: root `npm test` (604 before this plan), `npx tsc --noEmit`, and `cd web && npx vitest run` (139).
- Exit codes: `OK 0`, `REGRESSIONS 1`, `EXECUTION_FAILURE 2`, `INVALID_CONFIG 3`, new `PR_BROKE_JOURNEY 4`.
- Server mode stays the CLI default. `--local` is opt-in.

## Review Focus

1. **Both a regression and a PR-broken journey in one run.** Exit `PR_BROKE_JOURNEY`, because it is listed first. Test in Task 2.
2. **Journey values containing `|`, backticks, `<script>` or newlines.** These must not break the Markdown table or inject HTML into the PR comment. Test in Task 3.
3. **A very long response body** (for example a 10 KB JSON). The Markdown cell is capped at 120 characters and ends with `…`. Test in Task 3.
4. **A journey inconclusive on both sides** (`user-login`, which has no steps). It stays `not_exercised`, without `pr_broke`, and does not fail the job. Test in Task 1.
5. **`--local` when the base or PR service fails to start.** Exit `EXECUTION_FAILURE` with the side named, and no stack trace. Test in Task 4.

---

### Task 1: Engine marks journeys the PR broke

**Files:**
- Create: `examples/shopflow/checkout-crash/server.mjs`
- Modify: `src/engine/demo/shopflow-repo.ts`, `src/shared/contracts.ts`, `src/engine/rehearse.ts`
- Test: `src/tests/integration/realRehearsal.test.ts`

**Interfaces:**
- Produces:
  - `BehavioralDiffRow.pr_broke?: true`
  - `ReportSummary.pr_broke?: number`
  - `SHOPFLOW_BRANCHES.broken = 'bug/checkout-crash'`

- [ ] **Step 1: Add the fixture.** Copy `examples/shopflow/baseline/server.mjs` to `examples/shopflow/checkout-crash/server.mjs`. The `POST /checkout` handler destroys the socket (`req.socket.destroy()`) instead of answering. Every other route is unchanged. In `buildShopFlowRepo`, add branch `bug/checkout-crash` off `main`, committing that file as `server.mjs`, the same way `feature/product-cache` is built. Add `broken: 'bug/checkout-crash'` to `SHOPFLOW_BRANCHES`.

- [ ] **Step 2: Write the failing test** in `realRehearsal.test.ts`:

```ts
it('marks a journey the PR broke, and only that one', async () => {
  const o = await rehearse({ repoPath: repo, baseRef: SHOPFLOW_BRANCHES.base,
    candidateRef: SHOPFLOW_BRANCHES.broken, runId: 'CR-TEST-BROKE' });
  const row = (id: string) => o.report.behavioral_diff_rows.find((r) => r.journey_id === id)!;
  expect(row('add-to-cart-and-checkout').pr_broke).toBe(true);
  expect(row('user-login').verdict).toBe('not_exercised');
  expect(row('user-login').pr_broke).toBeUndefined();
  expect(row('product-details').pr_broke).toBeUndefined();
  expect(o.report.summary.pr_broke).toBe(1);
  expect(o.report.summary.regressions).toBe(0);
});
```

Also add `expect(outcome.report.summary.pr_broke ?? 0).toBe(0)` to the existing cache-branch test.

- [ ] **Step 3: Run it to make sure it fails.** Run `npx vitest run src/tests/integration/realRehearsal.test.ts`. Expected: FAIL, `pr_broke` is undefined.

- [ ] **Step 4: Implement.**
  - In `contracts.ts`, add the two optional fields. Doc comment: "base ran, PR timed out / errored / was blocked".
  - In `rehearse.ts`, after `buildReport`, look at each `comparison.differences` entry where `verdict === 'INCONCLUSIVE'`, `baselineStatus === 'passed'` and `candidateStatus` is `'timed_out' | 'error' | 'blocked'`. Find the row with `row.scenario_id === d.scenarioId` and set `pr_broke: true`.
  - Set `report.summary.pr_broke` to the count, only when it is greater than 0.
  - If the row's journey id doesn't match the ones the test uses, read `journeyId` on the difference record instead.

- [ ] **Step 5: Run the tests and make sure they pass.** Run `npx vitest run src/tests/integration/realRehearsal.test.ts`, then `npm test` and `npx tsc --noEmit`. Expected: all pass.

- [ ] **Step 6: Commit.** `feat(engine): flag journeys the PR broke (base ran, PR errored)`

---

### Task 2: Exit code comes from the report

**Files:**
- Modify: `src/cli/utils/exitCodes.ts`, `src/cli/commands/run.ts`, `src/cli/views/RehearsalDashboard.ts`
- Test: `src/tests/unit/exitCodes.test.ts` (new)

**Interfaces:**
- Consumes: `ReportSummary.pr_broke` (Task 1)
- Produces: `EXIT.PR_BROKE_JOURNEY = 4` and `exitCodeForReport(report: Pick<RehearsalReport, 'summary'>): ExitCode`

- [ ] **Step 1: Write the failing test.**

```ts
const s = (o: Partial<ReportSummary>) => ({ summary: { regressions: 0, ...o } as ReportSummary });
it('ok when clean', () => expect(exitCodeForReport(s({}))).toBe(EXIT.OK));
it('regressions', () => expect(exitCodeForReport(s({ regressions: 2 }))).toBe(EXIT.REGRESSIONS));
it('pr broke', () => expect(exitCodeForReport(s({ pr_broke: 1 }))).toBe(EXIT.PR_BROKE_JOURNEY));
it('pr broke wins over regressions', () =>
  expect(exitCodeForReport(s({ pr_broke: 1, regressions: 3 }))).toBe(EXIT.PR_BROKE_JOURNEY));
it('not_exercised alone passes', () => expect(exitCodeForReport(s({ not_exercised: 4 }))).toBe(EXIT.OK));
```

- [ ] **Step 2: Run it to make sure it fails.** Run `npx vitest run src/tests/unit/exitCodes.test.ts`. Expected: FAIL, the export is missing.

- [ ] **Step 3: Implement.**
  - Add `PR_BROKE_JOURNEY: 4` and `exitCodeForReport` to `exitCodes.ts`.
  - In `run.ts`, replace `report.summary.regressions > 0 ? EXIT.REGRESSIONS : EXIT.OK` with `exitCodeForReport(report)`.
  - Delete the dead `"partial"` branch in `RehearsalDashboard.ts`. No such status exists in `RunStatus` or the server.
  - Update the `--help` text if it lists exit codes. Grep for `EXIT.` and `exit code` to check.

- [ ] **Step 4: Run the tests and make sure they pass.** Run `npm test` and `npx tsc --noEmit`. Expected: all pass.

- [ ] **Step 5: Commit.** `feat(cli): derive exit code from the report; PR-broken journeys fail with code 4`

---

### Task 3: Markdown report renderer

**Files:**
- Create: `src/cli/views/MarkdownReport.ts`
- Test: `src/tests/unit/markdownReport.test.ts` (new)

**Interfaces:**
- Consumes: `RehearsalReport` (contracts), with `pr_broke` from Task 1
- Produces: `renderMarkdownReport(report: RehearsalReport): string` and `mdCell(value: string): string`

**Layout.** The order is fixed. Empty sections are omitted, except the summary.
1. `## Change Rehearsal: <verdict label>`. Label is `Ready to merge` or `Review required`, with `Build failed` for `build_failed`. Then one line of counts: `N journeys · R regressions · B broken by PR · I intended · P potentially affected · X not exercised · S preserved`. Leave out `B broken by PR` when it is 0.
2. `### Broken by this PR`: table `Journey | Base | PR`. PR is the candidate status text.
3. `### Regressions`: table `Journey | Protected behavior | Base | PR`. Values come from `regression.evidence.*_observation.raw_output`.
4. `### Potentially affected`: bullet list of journey names.
5. `### Intended changes`: bullet list of journey names. Slice 3 will add the declarations here.
6. `### Not exercised`: bullet list of journey names.
7. A footer line with the base ref → PR ref and the diff summary.

`mdCell` handles escaping and the length cap:
- `|` → `\|`
- `` ` `` → ``\` ``
- `<` → `&lt;`, `>` → `&gt;`, `&` → `&amp;`
- newlines and tabs → a space
- cap 120 characters, then `…`

Preserved journeys are only counted, not listed.

- [ ] **Step 1: Write the failing tests.** Build a report from `SHOPFLOW_REPORT` (`src/tests/mocks/engineMock.ts`), using structured clones with overrides.
  - The first heading is `## Change Rehearsal: Review required`, and the counts line includes `1 regressions`.
  - The `### Regressions` heading appears before `### Not exercised`.
  - `mdCell('a|b')` gives `a\|b`.
  - `mdCell('<script>x</script>')` contains no `<`.
  - `mdCell('l1\nl2')` gives `l1 l2`.
  - `mdCell('x'.repeat(500))` has length 121 and ends with `…`.
  - With one row set to `pr_broke: true`, `### Broken by this PR` appears before `### Regressions`.
  - A clean report (all preserved) has no `###` sections, and its label is `Ready to merge`.

- [ ] **Step 2: Run them to make sure they fail.** Run `npx vitest run src/tests/unit/markdownReport.test.ts`. Expected: FAIL, the module is missing.

- [ ] **Step 3: Implement** `renderMarkdownReport` and `mdCell` in `MarkdownReport.ts`. Use plain string building, with no chalk.

- [ ] **Step 4: Run them to make sure they pass.** Run `npx vitest run src/tests/unit/markdownReport.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.** `feat(cli): Markdown report renderer for PR comments and job summaries`

---

### Task 4: `--local` runs, `--out markdown` and the GitHub job summary

**Files:**
- Modify: `src/cli/commands/run.ts`, `src/server/index.ts`, `src/engine/demo/shopflow-repo.ts`
- Test: `src/tests/integration/runLocal.test.ts` (new)

**Interfaces:**
- Consumes:
  - `rehearse()` and `BuildFailedError` (`src/engine/rehearse.ts`)
  - `exitCodeForReport` (Task 2)
  - `renderMarkdownReport` (Task 3)
- Produces:
  - `resolveRepoPath(repo: string): Promise<string>`, moved from the server's private `resolveRepo` into `shopflow-repo.ts`. It keeps the `shopflow` / `demo:shopflow` aliases and builds the demo repo once.
  - `RunOptions.local?: boolean`

- [ ] **Step 1: Write the failing tests** in `runLocal.test.ts`. Stub `console.log` and `console.error` to collect output. Set `process.env.GITHUB_STEP_SUMMARY` to a temp file, and restore it afterwards.
  - `runCommand({ repo: 'ShopFlow', base: 'main', candidate: 'feature/product-cache', local: true, out: 'markdown' })` resolves to `EXIT.REGRESSIONS`. The output contains `### Regressions`, and the summary file contains the same Markdown.
  - The same call with `candidate: 'refactor/route-helpers'` resolves to `EXIT.OK`.
  - With `candidate: 'bug/checkout-crash'` it resolves to `EXIT.PR_BROKE_JOURNEY`.
  - With `candidate: 'no-such-branch'` it resolves to `EXIT.EXECUTION_FAILURE`. The error output contains `no-such-branch` and no `    at ` stack lines.
  - With `GITHUB_STEP_SUMMARY` unset and `out: 'table'`, no file is written and nothing throws.

- [ ] **Step 2: Run them to make sure they fail.** Run `npx vitest run src/tests/integration/runLocal.test.ts`. Expected: FAIL, because `local` is ignored and the command tries to reach the API.

- [ ] **Step 3: Implement.**
  - Move `resolveRepo` and `DEMO_ALIASES` into `shopflow-repo.ts` as `resolveRepoPath`, and import it in the server. Server behavior is unchanged.
  - In `runCommand`, after validation:
    - When `opts.local` is set, call `rehearse({ repoPath: await resolveRepoPath(repoArg(opts.repo)), baseRef, candidateRef, requirement, runId: 'CR-LOCAL-' + Date.now() })` with a progress callback that prints the phase names to stderr.
    - Catch `BuildFailedError` and `EngineError`: print `message` to stderr and return `EXIT.EXECUTION_FAILURE`.
    - Otherwise use the server path as today.
  - Both paths then go through a shared `emitReport(report, opts)`:
    - `json` prints JSON.
    - `markdown` prints `renderMarkdownReport`.
    - `table` uses the existing table.
    - When `process.env.GITHUB_STEP_SUMMARY` is set, it appends the Markdown to that file with `fs.appendFileSync`, whatever `--out` is.
    - It returns `exitCodeForReport(report)`.
  - Register `.option("--local", "Run the engine in-process (no API server needed; for CI)")`.
  - Markdown, JSON and table output go to stdout. Progress goes to stderr, so `> rehearsal.md` captures only the report.

- [ ] **Step 4: Run the tests and make sure they pass.** Run `npm test` and `npx tsc --noEmit`. Expected: all pass, and `engineServer.test.ts` is still green after the alias move.

- [ ] **Step 5: Smoke test it by hand.** Run `npx tsx src/cli/index.ts run --repo ShopFlow --base main --candidate feature/product-cache --local --out markdown; echo "exit=$?"`. Expected: the Markdown report on stdout, then `exit=1`. Check that no `node server.mjs` processes are left over (`pgrep -fl "node server.mjs"` prints nothing).

- [ ] **Step 6: Commit.** `feat(cli): --local in-process runs, --out markdown and GitHub step summary`

---

### Task 5: CI guide and README

**Files:**
- Create: `docs/ci.md`
- Modify: `README.md`

- [ ] **Step 1: Write `docs/ci.md`.** It contains a GitHub Actions workflow on `pull_request` with these steps:
  1. `actions/checkout@v4` with `fetch-depth: 0`.
  2. `actions/setup-node@v4` with Node 22.
  3. `npm ci`.
  4. `npx tsx src/cli/index.ts run --repo . --base "$(git merge-base origin/${{ github.base_ref }} HEAD)" --candidate "${{ github.sha }}" --local --out markdown > rehearsal.md`. Wrap it in `set +e` … `code=$?` … `set -e` so the comment step still runs when the rehearsal fails.
  5. Post the comment: `gh pr comment ${{ github.event.pull_request.number }} --body-file rehearsal.md --edit-last || gh pr comment ... --body-file rehearsal.md`, with `GH_TOKEN: ${{ github.token }}` and `permissions: pull-requests: write`.
  6. `exit $code`.

  Below the workflow, add a table of the exit codes 0–4 and their meanings. Add a note that the service runs unsandboxed, so only trusted PRs should run this (no `pull_request_target` on forks).

- [ ] **Step 2: Update the README.**
  - Add the `--local` and `--out markdown` usage to "Run locally".
  - Add a "Use it in CI" link to `docs/ci.md`.
  - In project status, move "Markdown output" and "CI exit codes" to "works today".

  Keep the claims honest: no npm package and no packaged Action yet.

- [ ] **Step 3: Check the workflow YAML by eye.** Look at the indentation, the `${{ }}` expressions and the `permissions` block. Do not add a dependency for this.

- [ ] **Step 4: Commit.** `docs: CI guide for running Change Rehearsal on pull requests`

---

## Done when

- `npm test`, `npx tsc --noEmit` and the web `npx vitest run` all pass.
- The manual smoke test in Task 4 prints Markdown and exits 1.
- `git log` shows five small commits on `feat/phase4-engine`.
