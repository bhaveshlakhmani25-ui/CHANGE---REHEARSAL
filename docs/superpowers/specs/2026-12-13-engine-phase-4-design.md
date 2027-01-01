# Change Rehearsal: Phase 4 engine design

Date: 2026-12-13. Branch: `feat/phase4-engine`, stacked on `feat/phase1-real-engine` (PR #19).
Research behind this: `research_notes/Engine phase 4 techniques/` (local only, not committed).

## Intent and why

Phase 1 made the engine real. It runs HTTP journeys on a base ref and a PR ref, diffs the responses field by field, and gives each journey a verdict. This round turns it into something a developer would put on every pull request.

The research says the gap is real and growing:
- Reviewers read the diff and rarely run the branch.
- AI has pushed PR volume and size past what reviewers can keep up with.
- Agents rewrite the tests they break, so green CI no longer means the behaviour held.

Change Rehearsal gives the reviewer runtime evidence that the PR cannot edit. It does that by comparing base and PR on the same journeys.

Three things block real use today:
1. **It doesn't fit CI.** The CLI needs a separately started API server. `--out markdown` does nothing. A journey that times out or crashes on the PR is reported `not_exercised` and the run exits 0, so CI passes on a broken PR.
2. **Noise.** Timestamps, IDs and similar fields would show up as differences on a real service. The research ranks noise as the top complaint about this kind of tool.
3. **No way to state intent.** The only way to mark a change "intended" is a hint string containing the word "intentional". The PR author can't say "I meant to change `price`" in a structured way.

Two more add value once those three are solved:
- **Coverage impact:** which changed lines no journey ran.
- **`init`:** a draft config, so a new repo gets a first result fast.

### Problems this addresses (from the research, ranked by pain × fit)

| # | Developer problem | How this round answers it |
|---|---|---|
| 1 | Refactor or AI change alters behaviour while tests stay green | Base-vs-PR journey diff the PR can't edit (exists), now in CI |
| 2 | Diff-only, rubber-stamp review | Verdicts + evidence posted as a PR comment and job summary (slice 1) |
| 3 | Too many AI PRs, unclear intent | Declared expected changes sort "intended" from "regression" (slice 3) |
| 4 | Noise and flaky diffs | Run base twice, suppress only what base itself disagrees on (slice 2) |
| 5 | Changed code no check exercised | Per-journey coverage, "changed lines not exercised" (slice 4) |
| 6 | Snapshot churn and blind re-baselining | Intended changes are declared and reviewable, never auto-accepted (slice 3) |
| 7 | Mock/contract drift | Partly: journeys hit the real service, not mocks (exists) |

**Out of scope, and the README will say so:** performance and I/O regressions, security, non-HTTP side effects, drift inside downstream mocks, review culture.

## Goals

- One command in CI produces a verdict, a Markdown summary and a correct exit code, with no server to start.
- Differences that the base code itself produces run to run don't count against the PR. Each suppressed one is still listed with its values.
- The PR author can declare expected changes in a structured form. Verdicts honour those declarations deterministically.
- An optional local model (Ollama) can add an advisory note on unclear rows. It never changes a verdict.
- The report says which changed lines no journey ran.
- `change-rehearsal init` writes a draft config from the routes it can find.

## Non-goals

- No Anthropic or Claude API key, and no hosted model. This is a user decision.
- No sandboxing. Services still run as local processes, so only trusted repos.
- Publishing to npm and a packaged GitHub Action are not part of this round; the docs show a workflow that runs the CLI from the repo. Publishing is a separate decision for the user.
- No web UI redesign. The new report fields are additive. UI display of noise and coverage is a follow-up.
- No record/replay proxy and no HAR import yet. The research ranks them #2 for onboarding, but they are a project of their own.
- No numeric tolerance for floats. Neither Diffy nor Keploy uses one.

## Anti-goals (would count as failure even if it "works")

- **Hiding a real regression as noise.** The ShopFlow stock 1-vs-3 regression must stay a regression with every new feature on.
- **The model deciding verdicts,** or any test needing Ollama to be installed.
- **A declared expected change silently passing.** Every declaration-driven verdict shows the declaration that caused it.
- **Blind re-baselining:** an "accept all" button or flag.

## Constraints

- Keep the existing layers: `rehearse.ts` orchestrates; comparison, evidence and execution modules stay where they are; API contracts stay the snake_case types in `src/shared/contracts.ts`, changed only by adding fields.
- No new runtime dependencies unless a slice can't be done without one. None of the designs below needs one.
- Small commits, one per logical change (user preference).
- Tests stay green: root (604), web (139), integration. Every slice adds its own tests against ShopFlow.
- Repo content (journey names, PR text, diffs) is untrusted input wherever it reaches a model or a shell.

## Approaches

### Order of work
- **A. Slice by feature, CI output first (picked, my call).** The order is CI/PR output, then noise, then expected changes with the advisor, then coverage, then `init`. Slice 1 is cheap and covers problems #1 and #2. Each slice ships and is tested on its own.
- **B. Engine depth first** (noise, then coverage, then intent), with CI last. This is more interesting to build, but nobody can use any of it in a PR until the end.
- **C. All at once in one branch.** Rejected because it goes against the small-commit preference and is hard to review.

### Intent judging (the user picked "Both")
- **Deterministic expected-changes list as the authority, plus an optional local Ollama advisor that only suggests (picked by the user).**
- Rejected: model as the judge. Research shows LLM judges accept valid output about 96% of the time but catch invalid output under 25% of the time. The user also ruled out a Claude key.
- Rejected: keyword hint strings only. That is today's behaviour, and it is too loose.

### Noise detection (my call)
- **A. Run base twice and suppress per field, Diffy-style (picked).** This finds noise the service really has, with no rules to write. It costs one extra base run.
- **B. Hand-written ignore rules only,** like Keploy `globalNoise` or Scientist `ignore`. This is precise, but every user has to write rules before the first useful run. Ignore rules are kept as a supplement in slice 3.
- **C. Heuristics** (treat anything that looks like a UUID or timestamp as noise). Rejected because it would hide real changes in fields that happen to look like IDs.

### Impact analysis (my call)
- **A. Per-journey V8 coverage via `NODE_V8_COVERAGE` and `v8.takeCoverage()` (picked).** This is built into Node and needs no dependency. It was prototyped on Node 24: two routes gave different line sets.
- **B. Static call graph** with the TypeScript compiler API. It misses dynamic dispatch and is several times more code. It may come back later as a "could reach this route" hint.
- **C. File-level mapping** (Datadog, jest `--findRelatedTests`). Rejected because a file is too coarse to say which journey touches a change.

## Design by slice

### Slice 1: CI-ready CLI and PR output

**In-process run.**
- `change-rehearsal run --local` calls `rehearse()` directly, so no API server is needed.
- The existing server mode stays the default, so the web UI flow is unchanged.
- Builder's call: whether `--local` becomes the default when `--api-url` isn't given.

**Exit codes.** The exit code is computed from the report, so it works the same in `--local` and server mode.
- `REGRESSIONS` if any regression exists.
- `EXECUTION_FAILURE` for build failures and engine errors.
- A journey inconclusive only on the PR side (base ran, PR timed out or errored): see "Decisions" #1.
- Correction: the dashboard's `partial` branch is dead code. No `partial` status exists in `RunStatus` or the server. The builder deletes it.

**`--out markdown`.** A new renderer (`src/cli/views/MarkdownReport.ts`) prints a Markdown report:
1. A summary line with the overall verdict and counts.
2. Regressions first: journey, step, field, base value → PR value.
3. Potentially affected rows.
4. Intended changes, each with its declaration quoted.
5. Not-exercised journeys.
6. A collapsed `<details>` block with suppressed noise.
7. A collapsed `<details>` block with coverage, once slice 4 lands.

It escapes values (pipes, backticks, HTML) and caps long values.

**`$GITHUB_STEP_SUMMARY`.** When the variable is set, the Markdown report is also appended to it.

**PR comment.**
- `docs/ci.md` gives a GitHub Actions workflow: check out with full history, use the merge base with the target branch as base ref, run `--local --out markdown > rehearsal.md`, then post a sticky comment with `gh pr comment --edit-last` (falling back to a new comment).
- The job's exit code acts as the commit status.
- No packaged Action this round.

**Tests:**
- Markdown renderer snapshot on the ShopFlow cache-branch report.
- Exit code follows the report: a regression gives `REGRESSIONS`; a PR-only inconclusive journey follows Decision #1.
- `--local` run of ShopFlow end to end.

### Slice 2: Noise detection

**How it runs.**
- After the base journeys run, the engine runs every base journey a second time against the same base process.
- Each journey already begins with the seed step, which resets state.
- Builder's call: reuse the process (fast) unless reseeding proves not to reset state. The fallback is a second base instance.

**Refusal rule.** If the config declares no `seedPath`, the noise pass is skipped and the report says why. Without a reset, base run B would see state that run A already changed (stock spent), so a real regression would be learned as noise.

**Field key.** A field key is the step, the path with array indexes dropped (for example `body.items.price`), and the kind of difference.

**What can be noise.** Only a changed scalar value, where base A and base B also differ at the same key with the same kind. Everything else is always reported, never suppressed:
- status code changes;
- added or removed fields;
- type changes, including to or from null;
- array length changes;
- reordering.

Array order stays significant, which matches today's `normalizeBody`.

**Reporting.** Suppressed differences are removed from verdict calculation but kept in a `suppressed_noise` list, with the base A, base B and PR values. If a suppressed field is a protected field's observable, the journey can't be `preserved`: it becomes `potentially_affected`, with the reason "protected field is unstable on base".

**Honesty line.** The report states that with 2 base runs, a field that varies half the time is caught only about half the time, so noise can slip through as a difference.

**Existing masking stays (my call).** `execution/normalization.ts` already masks ISO timestamps and UUIDs in bodies before comparison. That is the heuristic rejected above as a new approach, but it is live and tests rely on it. The README names it as a known limit: a real change inside an ID- or timestamp-shaped body value is hidden. The noise pass covers what the masking doesn't.

**Field diff kinds (builder adds).** Today a field diff doesn't record added, removed or changed, and treats missing the same as `null`. Noise and declaration matching both need the kind, so the builder adds it and tells missing apart from `null`.

**Fixture.** ShopFlow has no volatile field today, so suppression would go untested.
- Add `served_at_ms` (epoch milliseconds, a number, so the masking doesn't hide it) to product responses, and a random `x-request-id` header, in all three ShopFlow servers.
- The volatility is identical on both sides, so it must be suppressed.

**Tests:**
- `served_at_ms` and `x-request-id` are suppressed and listed.
- The stock 1-vs-3 regression is still a regression with the noise pass on.
- No `seedPath` means the noise pass is skipped, with that reason in the report.
- Status, added-field and type-change differences are never suppressed.

Expected location: `src/engine/comparison/noise.ts`, about 120 lines.

### Slice 3: Declared expected changes, ignore rules, and the Ollama advisor

**Declaration format.** The source is the PR side: a file `.change-rehearsal/expected.json` in the candidate tree, or `--expect <file>` on the CLI, or `expected_changes` in the API request.

```json
[{ "journey": "product-details", "path": "headers.cache-control", "change": "added", "reason": "product reads are now cacheable" }]
```

- `journey` is optional; without it the declaration matches the path in any journey.
- `change` is one of `added | removed | changed | any`.
- `reason` is required.
- The declarations are validated at the trust boundary.

**Rule.**
- A difference is an intended change only if a declaration matches its journey, its index-free path and its kind.
- A journey whose remaining differences are all declared gets `intentional_change`. The row quotes each matching declaration.
- Undeclared differences are judged exactly as today.

**This replaces the substring rules.**
- The comparator's "intentional"/"expected change" substring check and the `developer_declaration` shortcut are removed.
- ShopFlow's `product-details` hint moves into `examples/shopflow/product-cache/.change-rehearsal/expected.json`, on the cache branch only, so the existing test still passes.

**Open question for the user:** can a declaration cover a protected field? Yes, loudly: see "Decisions" #2.

**Ignore rules.** `ignore: [{ "journey"?, "path", "reason" }]` in `change-rehearsal.json`, read from the base, so a PR can't add its own.
- These are permanent per-repo noise rules for things the two-run pass can't catch, such as daily-rotating values.
- Ignored differences go to `suppressed_noise` with reason `ignore rule`.

**No "accept all".** There are no stored accept-everything decisions. Accepting a change means declaring it, and a reviewer sees the declaration.

**Ollama advisor (optional, off by default).**
- Enabled with `--advisor ollama:<model>` or the `CHANGE_REHEARSAL_ADVISOR` variable.
- It is asked only about `regression` and `potentially_affected` rows, and only when a requirement or reason text exists.
- Input: the requirement text, the field path, base and PR values, and the code-diff hunk. All are JSON-encoded and marked as untrusted data in the prompt.
- Output: `likely_intended` or `needs_review`. It must also give a verbatim quote from the intent text, the field path, and a verbatim quote from the diff. Code checks all three. If any check fails, the answer is dropped.
- It runs 3 samples with shuffled field order. If any sample says `needs_review`, the answer is `needs_review`.
- Its answer is shown as a separate "advisor" note. It never changes the verdict, the summary or the exit code.
- If Ollama is unreachable or times out (default 20 s per row), the run continues and notes "advisor unavailable".
- Tests use a fake HTTP Ollama, so no test needs Ollama.

**Tests:**
- Declared `cache-control` gives `intentional_change`, with the declaration quoted.
- An undeclared change on the same journey stays `potentially_affected`.
- A declaration on another journey doesn't match.
- An ignore rule suppresses a field.
- An advisor answer with a quote that isn't in the intent text is dropped.
- Advisor unreachable means the run is still complete.
- The advisor never changes a verdict (property test over the fake's answers).

### Slice 4: Coverage impact

**Collecting coverage.**
- The base and PR services start with `NODE_V8_COVERAGE=<tmpdir>` and `NODE_OPTIONS=--require <preload>`. Any existing `NODE_OPTIONS` is kept: the preload is appended, not replaced.
- The preload is about 8 lines. It polls a trigger file. When the engine touches the file between journeys, the preload calls `v8.takeCoverage()`, which writes a snapshot and resets the counters, so one snapshot equals one journey.
- The first snapshot, taken before any journey, is startup coverage.
- A trigger file is used instead of a signal because the process group includes `sh`/`npm`.

**Mapping changed lines.**
- Changed lines are only the `+` and `-` lines of the change, read with `--unified=0`.
- `-` lines are checked against base coverage, `+` lines against PR coverage.
- A line counts as run if any non-blank character on it ran.
- Lines covered only at startup count as affecting every journey.

**Output.**
- Per journey: "touches the change" yes or no.
- Per file: changed lines that no journey ran, with line numbers.
- This goes in the report and the Markdown block.
- It never changes verdicts.
- It is a strong review pointer: "these 6 changed lines were not rehearsed".

**Limits, stated in the report.**
- Node services only.
- Wrong line numbers for transpiled or bundled code. A length check marks such files "coverage unreliable" rather than guessing. Source-map remapping is a follow-up.
- Worker threads aren't seen. (Cluster workers are: measured while building.)

**Legacy stub.** `src/engine/impact/analyzer.ts` is an unimplemented stub used only by the legacy pipeline. The builder removes it if nothing else uses it. It is not a second impact module next to the new one.

**Tests:**
- On the cache branch, the changed cache lines are touched by the product journeys.
- A changed line in a route no journey calls is listed as not exercised.
- A changed line that runs only at startup marks every journey.

### Slice 5: `change-rehearsal init`

- `init` scans the repo for routes, in this order:
  1. an OpenAPI file (`openapi.*`, `swagger.*`);
  2. Fastify or Express route calls found by pattern (`app.get('/x'`, `router.post(`, `fastify.route({`);
  3. otherwise nothing.
- It writes `change-rehearsal.json` with:
  - `start` taken from `package.json` scripts;
  - placeholders for `healthPath` and `seedPath`, each with a TODO;
  - one GET journey per parameter-free GET route.
- It prints what it couldn't fill in.
- It never overwrites an existing config without `--force`.
- Shortcut: pattern matching misses dynamically built routes. That is stated in the output.

**Tests:** fixtures for OpenAPI, Express and Fastify produce valid configs, and an existing config is preserved.

## Report contract additions (all optional fields)

- `RehearsalReport.suppressed_noise[]`: `{ journey_id, step_index, path, kind, base_a, base_b, candidate, reason: 'base_unstable' | 'ignore_rule' }`.
- `RehearsalReport.noise_pass`: `{ ran: boolean, skipped_reason?: string }`.
- `BehavioralDiffRow.declarations[]`: the matching declarations.
- `BehavioralDiffRow.advisor?`: `{ suggestion, intent_quote, field, diff_quote } | { unavailable: string }`.
- `RehearsalReport.coverage?`: `{ journeys: { journey_id, touches_change }[], unexercised: { file, lines }[], unreliable_files: string[] }`.

## Left to the builder

- Module names and file layout within the existing folders.
- Whether `--local` becomes the CLI default.
- Whether the noise pass reuses the base process, or starts a second one if reseeding doesn't reset state.
- Markdown value caps and truncation format.
- The Ollama prompt wording, within the rules above.
- Whether the legacy `impact/analyzer.ts` stub is deleted.

## Decisions (user, 2026-12-13)

1. **A journey that breaks only on the PR fails CI** with its own exit code `PR_BROKE_JOURNEY`, separate from `REGRESSIONS`, listed first in the Markdown. Journeys inconclusive on both sides (like `user-login`) stay `not_exercised` and don't fail. The report gets a `pr_broke` verdict or flag for these rows. The builder picks which, keeping the contract additive.
2. **A declared expected change may cover a protected field, loudly.**
   - The row reads "intended: overrides protected behavior <id>".
   - The summary counts it separately as `declared_overrides`.
   - The Markdown lists it right after regressions.
   - Declarations come from the PR's tree, so they apply only to that PR.
   - Declarations are matched after the protected-behaviour check, so the override is always visible as one.
