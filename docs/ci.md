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
        run: |
          set +e
          npx --prefix "$RUNNER_TEMP/cr" tsx "$RUNNER_TEMP/cr/src/cli/index.ts" run \
            --repo "$GITHUB_WORKSPACE" \
            --base "$(git merge-base origin/${{ github.base_ref }} HEAD)" \
            --candidate "${{ github.sha }}" \
            --local --out markdown > rehearsal.md
          echo "code=$?" >> "$GITHUB_OUTPUT"
          exit 0

      - name: Post or update the PR comment
        if: always()
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          gh pr comment ${{ github.event.pull_request.number }} --body-file rehearsal.md --edit-last \
            || gh pr comment ${{ github.event.pull_request.number }} --body-file rehearsal.md

      - name: Fail the job on regressions or broken journeys
        run: exit ${{ steps.rehearse.outputs.code }}
```

What it does:
- **Base ref.** The base is the merge base with the target branch, so the comparison covers only this PR's changes, not unrelated commits on the target branch.
- **Job summary.** The same Markdown also goes to the job summary page, because the CLI appends to `$GITHUB_STEP_SUMMARY` whenever that variable is set.
- **PR comment.** `--edit-last` keeps one comment per PR and updates it on every push, instead of adding a new one each time.
- **Job status.** The last step passes the CLI's exit code on as the job status.

## Exit codes

| Code | Meaning | Fails the job |
|---|---|---|
| 0 | No regressions and no broken journeys | no |
| 1 | At least one regression on a protected behavior | yes |
| 2 | The engine couldn't run: a ref is missing, a service didn't start, or the health check timed out | yes |
| 3 | Invalid arguments or config | yes |
| 4 | The base ran a journey that the PR timed out on or dropped the connection for | yes |

When both 1 and 4 apply, the code is 4.

Some journeys can't run on either side, for example a journey with no steps. Those are listed as "Not exercised" and don't fail the job.
