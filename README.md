<div align="center">

# Change Rehearsal

**Don't just review the diff. Rehearse the behavior.**

Change Rehearsal runs the same user journeys on your base branch and on your change,<br/>
then tells you what actually behaves differently — step by step, with evidence.

[**Live demo →**](https://ibm-bob-hackathon-1i4m.vercel.app/) &nbsp;·&nbsp; [How it works](#how-it-works) &nbsp;·&nbsp; [Run it locally](#run-it-locally) &nbsp;·&nbsp; [Project status](#project-status)

<br/>

<img src="docs/screenshots/01-landing-fold.jpg" alt="Change Rehearsal landing page: baseline and candidate takes of the same journey step, stamped REGRESSION" width="900" />

</div>

---

## The problem

Code review reads **lines**. Reviewers have to run the change in their head to guess what it does to the rest of the system, and that is where regressions slip through.

```diff
-  cache.ttl = 0
+  cache.ttl = 300
```

That diff looks harmless. What it actually does: after an inventory update, the product API keeps serving the old stock count, and checkout sells items that are gone.

Change Rehearsal is built to surface the second sentence, not the first.

## How it works

1. **Say what you meant.** The developer describes the intent of the change in plain words (e.g. *"Add caching to Product API to improve response time"*).
2. **Rehearse both builds.** The engine compiles the affected user journeys and runs them on the **baseline** (base branch) and the **candidate** (your change).
3. **Read the behavioral diff.** Every protected behavior gets a verdict and a confidence level.
4. **Replay the journey.** Step through the run and see exactly where baseline and candidate split.
5. **Keep the evidence.** Export a JSON *evidence capsule* a reviewer can check without rerunning anything.
6. **Act on it.** Mark a divergence as intentional, ignore it with a reason, or ask for a fix *proposal* (never an automatic code change).

### The five verdicts

| Verdict | Meaning |
|---|---|
| **Preserved** | Both builds behave the same. |
| **Intentional change** | Behavior moved, and the PR [declared](#declare-expected-changes) every difference. |
| **Regression** | A protected behavior moved, and the PR did not declare it. |
| **Potentially affected** | The change touches this path, but no scenario proved it either way. |
| **Not exercised** | No scenario reached it — a coverage gap, reported out loud. |

### Noise

Some responses change even when the code does not. To find them, the engine runs each journey on base a second time.

- A value that base itself changes between those two runs is set aside. Each one set aside is listed in the Markdown report (the first 50) and in the JSON report (all of them). The table output does not list them.
- These are always reported: HTTP status changes, added or removed fields, type changes, list length changes and pure reorders. A body that is not JSON is never set aside either.
- If the field set aside is a protected one, the journey is **potentially affected**, not preserved. A regression on another protected field is still a regression.
- The second run needs `service.seedPath`, which resets base to the same starting state. Without it the noise pass is skipped, and the Markdown and JSON reports say why.

### Coverage

The Markdown and JSON reports also list the changed lines that no journey ran. Use it to see what the rehearsal did not test. It never changes a verdict or the exit code.

- **Node services only**, and only JavaScript and TypeScript files. Test files are left out.
- **Transpiled or bundled code can't be mapped** to its source lines. Files known to be affected are listed as not mapped.
- **Worker threads aren't seen.**
- **Work done after a response** can be counted for the next journey.

If a service fails to start with coverage on, it is started once more without it. The run then has no coverage, and the report says why.

## Screenshots

| Rehearsal progress | Behavioral diff |
|---|---|
| <img src="docs/screenshots/02-progress.jpg" alt="Rehearsal progress view with pipeline stages" /> | <img src="docs/screenshots/03-diff.jpg" alt="Behavioral diff with verdict scoreboard and per-behavior table" /> |
| **Journey replay** | **Evidence capsule** |
| <img src="docs/screenshots/04-replay.jpg" alt="Journey replay showing step 3 diverging between baseline and candidate" /> | <img src="docs/screenshots/05-capsule.jpg" alt="Evidence capsule with verdict, evidence, reproduction steps and JSON export" /> |

## The demo scenario

**ShopFlow** is a small product / inventory / cart API that lives in [`examples/shopflow/`](examples/shopflow/). The engine builds it into a real git repo with four branches:

| Branch | What it changes |
|---|---|
| `main` | Baseline |
| `feature/product-cache` | *"Add caching to Product API to improve response time."* Product reads are cached and a `Cache-Control` header is added, but inventory and price writes never invalidate the cache. |
| `refactor/route-helpers` | A behavior-preserving refactor (the control case). |
| `bug/checkout-crash` | Checkout drops the connection instead of answering, so the PR breaks a journey. |

Rehearsing `main` → `feature/product-cache` on the real engine gives one of each verdict:

- **Update Inventory Stock → Regression.** After setting stock to 1, baseline returns `stock: 1` but the candidate still serves the cached `stock: 3`. The protected behavior is contract-derived, so this is a regression.
- **Price Change Visible → Potentially affected.** Same stale-cache bug, but the protected behavior is only inferred, so the engine won't call it a regression.
- **Fetch Product Details → Intentional change.** The branch declares the new `Cache-Control` header in `.change-rehearsal/expected.json`.
- **Add Item and Checkout → Preserved.**
- **User Login → Not exercised.** No scenario covers it, and the report says so.

Rehearsing `main` → `refactor/route-helpers` comes back clean: 4 preserved, 0 regressions. Rehearsing `main` → `bug/checkout-crash` reports **Add Item and Checkout** as broken by the PR.

## Run it locally

Requires **Node.js 20+** and `git`.

```bash
git clone https://github.com/bhaveshlakhmani25-ui/CHANGE---REHEARSAL.git
cd CHANGE---REHEARSAL
npm install
cd web && npm install && cd ..
```

**1. Start the engine** (API on `http://localhost:3001`):

```bash
npm run server
```

**2a. Use the web UI against it:**

```bash
cd web && VITE_REHEARSAL_API_URL=http://localhost:3001 npm run dev
```

The top bar shows **Live engine** when connected. Without `VITE_REHEARSAL_API_URL` the UI runs a built-in simulated demo, which is what the public Vercel site does.

**2b. Or use the CLI:**

```bash
npm run dev -- run --repo ShopFlow --base main --candidate feature/product-cache \
  --requirement "Add caching to Product API" --out table   # or json | markdown
```

`--repo ShopFlow` uses the bundled demo repo; pass a path to rehearse your own repository instead.

**2c. Or skip the server entirely** (this is what CI uses):

```bash
npm run dev -- run --repo ShopFlow --base main --candidate feature/product-cache --local --out markdown
```

`--local` runs the engine inside the CLI process. Progress goes to stderr and the report to stdout. To save only the report, use `npm run -s dev -- … > rehearsal.md`; without `-s`, npm prints its own lines into the file. The exit code says what happened: `1` regression, `4` a journey the PR broke, `2` the engine couldn't run, `0` clean.

### Notes from a local model (optional)

With [Ollama](https://ollama.com) running, a model can add a note to each regression and potentially affected journey:

```bash
npm run dev -- run --repo ShopFlow --base main --candidate feature/product-cache --local --out markdown \
  --requirement "Add caching to Product API" --advisor ollama:<model>
```

- **It is never a verdict.** Notes are marked `advisor (not a verdict)` and don't change the verdicts, the summary or the exit code.
- **It needs a stated intent:** `--requirement`, or a declared change that matched the journey. Without one the model is not asked.
- **Notes can be missing.** An answer that doesn't quote the intent and the diff exactly is dropped. If Ollama can't be reached, the note says so.
- **`--advisor` needs `--local`.** For a server, set `CHANGE_REHEARSAL_ADVISOR=ollama:<model>` where the server runs.
- **Only Ollama is supported**, at `127.0.0.1:11434` unless `OLLAMA_HOST` is set. The code diff and the changed values are sent to that address, so keep it on your own machine.

Tried so far with one real model, `qwen3:8b`, on the demo above: notes took about 20 seconds in total. Its single answers often disagreed, so the engine asks three times and keeps "needs review" if any answer says so. Treat a note as a hint.

### Use it in CI

[docs/ci.md](docs/ci.md) has a GitHub Actions workflow. It rehearses every pull request against its merge base, posts the Markdown report as a single PR comment that is updated on each push, writes it to the job summary, and fails the job on a regression or a broken journey.

**Tests:**

```bash
npm test                                     # engine, CLI, real ShopFlow rehearsals, API server (Vitest)
cd integration && npm install && npm test    # JSON-schema contract validation + E2E smoke
cd ../web && npx vitest run                  # UI tests (Vitest + Testing Library)
```

## Rehearse your own service

Add a `change-rehearsal.json` to your repository. The engine reads it **from the base ref**, so a change can't weaken its own checks. See [`examples/shopflow/baseline/change-rehearsal.json`](examples/shopflow/baseline/change-rehearsal.json) for a full example, or [draft one with `init`](#draft-the-config-with-init).

```json
{
  "service": { "start": "node server.mjs", "healthPath": "/health", "seedPath": "/test/seed" },
  "seed": { "products": [{ "id": "p1", "price": 9.99, "stock": 3 }] },
  "journeys": [
    {
      "id": "inventory-visibility-after-update",
      "name": "Update Inventory Stock",
      "steps": [
        { "description": "Set stock to 1", "method": "PUT", "path": "/inventory/p1", "body": { "stock": 1 } },
        { "description": "Read product", "method": "GET", "path": "/products/p1", "expect": "stock is 1" }
      ]
    }
  ],
  "protectedBehaviors": [
    {
      "id": "pb-inventory-freshness",
      "description": "Product stock reflects the latest inventory write",
      "observable": "stock",
      "expectedOutcome": "stock equals the most recently written value",
      "confidence": "contract_derived",
      "severity": "high",
      "journeys": ["inventory-visibility-after-update"]
    }
  ]
}
```

- **`service.start`** runs in a fresh git worktree for each side, with `PORT` set to a free port. **`seedPath`** (optional) is called with `seed` before each journey so both sides start from the same state. It also makes the second base run of the [noise pass](#noise) possible.
- **Verdicts** come from deterministic rules; no LLM decides anything:
  - A difference on a protected behavior's `observable` field is a **regression** when the behavior's `confidence` is `contract_derived` or stronger. With `inferred` confidence it is only **potentially affected**.
    An `observable` that is a path, such as `body.stock`, covers only the field with that path or last name. Plain words, such as `stock`, match any field with one of those names.
  - A difference the PR [declared](#declare-expected-changes) is expected. If every difference in a journey is declared, the journey is an **intentional change**.
  - `--requirement` text and step `expect` hints never decide a verdict.
- Requests are HTTP/JSON. Transport headers such as `Date` are ignored, and timestamps and UUIDs in bodies are normalized.

### Declare expected changes

When a PR changes behavior on purpose, list the changed fields in `.change-rehearsal/expected.json` and commit it with the PR:

```json
[
  {
    "journey": "product-details",
    "path": "headers.cache-control",
    "change": "added",
    "reason": "product reads are now cacheable"
  }
]
```

- **`path`** is the exact field, without list positions: `body.items.price`, `headers.cache-control`, `status`. There are no wildcards.
- **`change`** is `added`, `removed`, `changed` or `any`.
- **`reason`** is required, and the report quotes it.
- **`journey`** is a journey id from the base config. Leave it out to cover every journey.

Differences you did not declare are judged as before, so an undeclared regression in the same journey is still a regression. A timeout or dropped connection cannot be declared.

You can declare a change to a protected behavior. It then no longer fails the run, but the report lists it under "Intended, overriding protected behavior" with the behavior's id and your reason. Review those entries like code.

To use another file instead of the one in the PR, pass `--expect` with an absolute path:

```bash
npm run dev -- run --repo ShopFlow --base main --candidate feature/product-cache --local \
  --expect /path/to/expected.json --out markdown
```

It replaces the PR's file, it does not add to it. An invalid file stops the run with an error.

**An entry counts only in the PR that adds it.** Entries that are already in the base branch's file are ignored, and the report says how many, so an old entry does not excuse a later change to the same field. You can leave merged entries in the file or remove them. To declare the same change again in a later PR, give it a new `reason`. `--expect` is not compared with base.

### Ignore a field

If a field changes for reasons no PR controls, such as a value that rotates daily, add an `ignore` rule to `change-rehearsal.json`:

```json
"ignore": [
  { "path": "headers.x-build-id", "reason": "changes with every build" }
]
```

`path`, `reason` and the optional `journey` work as in a declared change.

- Rules are read **only from the base ref**. A rule added in a PR does nothing until it is merged.
- Ignored differences are still listed in the Markdown and JSON reports, with the suppressed noise.
- If an ignored field is a protected one and it differs, the journey is **potentially affected**, not preserved.
- The HTTP status cannot be ignored.

### Draft the config with `init`

From this repo, point `init` at your service (use an absolute path):

```bash
npm run dev -- init --repo /path/to/your-service
```

It writes `change-rehearsal.json` there, and will not replace an existing one without `--force`.

- **Journeys:** one per GET route. Routes come from an OpenAPI or Swagger file (JSON or YAML) if it finds one, otherwise from Express or Fastify route calls. Routes with parameters are skipped.
- **Start and health:** `npm start` if `package.json` has a `start` script, otherwise `node <main>`. The health path is `/health`, `/healthz` or `/status` if one is found.
- **Left as TODO:** `seedPath` always, plus the start command, health path or journey path when it finds none. Set `seedPath` to your seed endpoint, or delete it if you have none. Don't run with the placeholder left in: the seed call fails, so state is not reset and noise is not checked. The report then says "Seed step failed".
- **Not written:** `seed` and `protectedBehaviors`. Add protected behaviors yourself; without one, no difference can be a regression.

It matches patterns, it does not run your code. It misses dynamically built routes and hand-written route tables. Prefixes from mounted routers and OpenAPI `servers` need fixing by hand.

Check the draft, then **commit it on the base ref**. It is only read from there.

## Architecture

```
src/            Core engine, API server and CLI (TypeScript)
  engine/         rehearse.ts (end-to-end run), scenario generator, executor + HttpAdapter,
                  local runner (git worktrees), comparator, evidence capsule + report
  server/         local engine API (npm run server), implements src/shared/contracts.ts
  cli/            `change-rehearsal run` with table / json / markdown output
  shared/         contracts.ts — the single source of truth for payload types
integration/    JSON-schema contracts (input, report, error, rehearsal result) + fixtures + E2E smoke test
web/            React 19 + Vite UI, strictly typed against src/shared/contracts.ts
examples/       ShopFlow demo service (baseline + three candidate branches)
docs/           PRD, technical architecture, schema & behavior model, demo plan
bob_sessions/   Exported IBM Bob session screenshots for each contributor's work
```

The layers only talk through the contracts in `src/shared/contracts.ts` and `integration/schemas/`, so the UI, CLI and engine can be developed and tested independently.

## Project status

Change Rehearsal was built for the **IBM Bob hackathon**. The hackathon is over; the project stays public as a working prototype.

What works today:
- **A real end-to-end rehearsal.** The engine checks out both refs as git worktrees, starts both builds, runs the declared journeys against each over HTTP, compares the responses and produces the report, journey replays and evidence capsules.
- **A local engine API** (`npm run server`) that the CLI and the web UI both use.
- **CI-ready CLI.** `--local` runs without a server, `--out markdown` writes a PR-comment-ready report with the changed fields (base → PR), and exit codes fail the job on regressions (`1`) or on journeys the PR broke (`4`).
- **The full UI flow on live data:** submit → progress → behavioral diff → journey replay → evidence capsule → developer actions.
- Engine tests including real ShopFlow rehearsals, web tests (139), and the integration contract checks.

Known limitations:
- **The engine runs on your machine.** Services start as local processes, not in isolated containers, so only rehearse repositories you trust. The public Vercel site still uses the simulated demo.
- **Only HTTP/JSON services, with journeys you declare.** Coverage shows which changed lines they missed, but nothing picks or writes the missing journeys for you.
- **Fix generation is a placeholder.** "Generate fix" returns a canned proposal; it never edits files.
- **The noise pass uses only two base runs.** A field that varies half the time is caught about half the time, so some noise can still show up as a difference.
- **Timestamps and IDs can hide a real change.** ISO 8601 timestamps and UUIDs inside response bodies are masked before comparison, so a change to such a value is not seen.
- **Noise is matched by field name, not list position.** One noisy item covers the same field in the whole list for that step.

Out of scope: performance and I/O regressions, security, non-HTTP side effects, drift inside downstream mocks, and review culture.

What's next:
1. Hosted runs in a sandboxed microVM, so the website can rehearse a GitHub repo.
2. A packaged GitHub Action and an npm release (today the [CI workflow](docs/ci.md) runs the CLI from a clone of this repo).
3. Static impact analysis, and measuring the local model's notes on labelled diffs before they are trusted with more.

## Built with IBM Bob

The team used **IBM Bob** (agentic AI) as an architect and pair-programmer, in separate sessions per area. Session exports live in [`bob_sessions/`](bob_sessions/).

| Contributor | Area |
|---|---|
| **Bhavesh Lakhmani** | Web UI — submission flow, progress, behavioral diff, journey replay, evidence capsule, developer actions |
| **Reuben Raju** | Core engine — change analyzer, behavior model, scenario generator, executor, comparator, evidence capsule |
| **Tashvi Adhlakha** | Integration — contract schemas, vocabulary alignment between layers, backend↔frontend wiring, E2E QA |
