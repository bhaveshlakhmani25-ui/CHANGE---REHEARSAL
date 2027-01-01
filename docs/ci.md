# Running Change Rehearsal on pull requests

Change Rehearsal can run on every pull request. It runs the journeys in `change-rehearsal.json` against the PR's base and against the PR. It then posts the behavioral diff as a PR comment and fails the job when behavior regressed or a journey broke.

There is no npm package or packaged GitHub Action yet. The workflow below runs the CLI from a checkout of this repository.

## Requirements

- Your service is a Node HTTP service with a `change-rehearsal.json` at the repo root (see the README, "Rehearse your own service").
- **Only run this on trusted code.** Both builds start as plain processes on the runner, with no sandbox. Use the `pull_request` trigger, never `pull_request_target`. That way a fork's PR runs without your secrets or a write token.

## Workflow

Save as `.github/workflows/change-rehearsal.yml` in the repository you want to rehearse:

```yaml
name: Change Rehearsal
on: pull_request

permissions:
  contents: read
  pull-requests: write

jobs:
  rehearse:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0          # both refs must be available to git worktree

      - uses: actions/setup-node@v4
        with:
          node-version: 22

      - name: Get Change Rehearsal
        run: |
          git clone --depth 1 https://github.com/bhaveshlakhmani25-ui/CHANGE---REHEARSAL.git "$RUNNER_TEMP/cr"
          npm ci --prefix "$RUNNER_TEMP/cr"

      - name: Rehearse base vs PR
        id: rehearse
        env:
          BASE_BRANCH: ${{ github.base_ref }}
        run: |
          set +e
          npx --prefix "$RUNNER_TEMP/cr" tsx "$RUNNER_TEMP/cr/src/cli/index.ts" run \
            --repo "$GITHUB_WORKSPACE" \
            --base "$(git merge-base "origin/$BASE_BRANCH" HEAD)" \
            --candidate "$GITHUB_SHA" \
            --local --out markdown > rehearsal.md 2> rehearsal.err
          code=$?
          echo "code=$code" >> "$GITHUB_OUTPUT"
          # 0, 1 and 4 come with a report; anything else means the engine could not run.
          if [ "$code" != 0 ] && [ "$code" != 1 ] && [ "$code" != 4 ]; then
            # Indented, not fenced: the output can quote the PR, and a line of backticks would end a fence.
            { echo "## Change Rehearsal: could not run (exit $code)"; echo; tail -n 20 rehearsal.err | tr -d '\000-\010\013-\037\177' | sed 's/^/    /'; } > rehearsal.md
          fi
          exit 0

      - name: Post or update the PR comment
        if: always()
        continue-on-error: true   # fork PRs get a read-only token; the job result still comes from the last step
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          gh pr comment ${{ github.event.pull_request.number }} --body-file rehearsal.md --edit-last \
            || gh pr comment ${{ github.event.pull_request.number }} --body-file rehearsal.md

      - name: Fail the job on regressions or broken journeys
        run: exit ${{ steps.rehearse.outputs.code }}
```

What it does:
- **Noise check.** When `service.seedPath` is set, each journey runs a second time on base, so a run takes longer. Differences that base produces by itself are listed in a collapsed "Suppressed noise" block in the PR comment (see the README, "Noise").
- **Declared changes.** A PR can list the differences it means to make in `.change-rehearsal/expected.json` (see the README, "Declare expected changes"). Entries that are already on the base branch are ignored, and the comment says how many. A declared change to a protected behavior does not fail the job. The comment lists it under "Intended, overriding protected behavior", so check that section before merging.
- **Ignore rules.** `ignore` rules come from the base's `change-rehearsal.json`, so a PR can't add one to pass its own check (see the README, "Ignore a field").
- **Long reports.** A comment that would pass GitHub's size limit loses its collapsed blocks first and is then cut at a line, with a note. The regression and override sections stay in, shortened if they have to be. `--out json` has everything.
- **Coverage.** A collapsed block lists the changed lines that no journey ran. It never fails the job (see the README, "Coverage").
- **Base and PR refs.** On `pull_request`, the checkout is GitHub's merge commit (the PR merged into the target branch). The base is the target branch's tip, and the candidate is that merge result. The rehearsal therefore shows what merging this PR would change.
- **When the engine can't run** (exit 2 or 3), the comment says so and shows the last lines of its error output, instead of leaving an older comment in place.
- **Fork PRs.** The token is read-only, so the comment step can't post. That step is allowed to fail, and the job result still comes from the rehearsal.
- **Job summary.** The same Markdown also goes to the job summary page, because the CLI appends to `$GITHUB_STEP_SUMMARY` whenever that variable is set.
- **PR comment.** `--edit-last` keeps one comment per PR and updates it on every push, instead of adding a new one each time.
- **Job status.** The last step passes the CLI's exit code on as the job status.

## Exit codes

| Code | Meaning | Fails the job |
|---|---|---|
| 0 | No regressions and no broken journeys | no |
| 1 | At least one undeclared regression on a protected behavior | yes |
| 2 | The engine couldn't run: a ref is missing, a service didn't start, the health check timed out, or `change-rehearsal.json` or `.change-rehearsal/expected.json` is invalid | yes |
| 3 | Invalid arguments, including an `--expect` file that is missing or malformed | yes |
| 4 | The base ran a journey that the PR timed out on or dropped the connection for | yes |

When both 1 and 4 apply, the code is 4.

Some journeys can't run on either side, for example a journey with no steps. Those are listed as "Not exercised" and don't fail the job.
