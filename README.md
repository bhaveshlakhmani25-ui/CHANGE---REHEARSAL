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
| **Intentional change** | Behavior moved, and the stated intent says it should. |
| **Regression** | Behavior moved and nothing in the intent explains it. |
| **Potentially affected** | The change touches this path, but no scenario proved it either way. |
| **Not exercised** | No scenario reached it — a coverage gap, reported out loud. |

## Screenshots

| Rehearsal progress | Behavioral diff |
|---|---|
| <img src="docs/screenshots/02-progress.jpg" alt="Rehearsal progress view with pipeline stages" /> | <img src="docs/screenshots/03-diff.jpg" alt="Behavioral diff with verdict scoreboard and per-behavior table" /> |
| **Journey replay** | **Evidence capsule** |
| <img src="docs/screenshots/04-replay.jpg" alt="Journey replay showing step 3 diverging between baseline and candidate" /> | <img src="docs/screenshots/05-capsule.jpg" alt="Evidence capsule with verdict, evidence, reproduction steps and JSON export" /> |

## The demo scenario

The live site runs one scenario end to end: **ShopFlow — "Add caching to Product API to improve response time."**

- **Baseline:** after an inventory write, `GET /products/product-99` returns `stock: 1`.
- **Candidate:** the new cache was never invalidated on write, so it returns `stock: 3`.
- **Behavioral diff:** *Update Inventory Stock* → **Regression** (high severity); *Fetch Product Details* → **Intentional change**; *Add Item to Cart* → **Preserved**; *Checkout* → **Potentially affected**; *User Login* → **Not exercised**.
- **Journey replay:** step 3, *Read Inventory*, is where the takes diverge.
- **Evidence capsule:** the exact payloads, verdict, reproduction steps and a downloadable JSON.

> Tip: a requirement containing the word `regression`, `build` or `config` makes the mock engine simulate that failure path, so you can see every outcome state.

## Run it locally

Requires **Node.js 20+**.

```bash
git clone https://github.com/bhaveshlakhmani25-ui/ibm-bob-hackathon.git
cd ibm-bob-hackathon

# Web UI (React + Vite)
cd web
npm install
npm run dev          # http://localhost:5173
```

Tests for each layer:

```bash
# from the repo root
npm install && npm test                      # engine + CLI unit/integration tests (Vitest)
cd integration && npm install && npm test    # JSON-schema contract validation + E2E smoke
cd ../web && npx vitest run                  # UI tests (Vitest + Testing Library)
```

There is also a CLI that talks to the engine API (default `http://localhost:3001`, override with `--api-url` or `REHEARSAL_API_URL`):

```bash
npm run dev -- run --repo ./ShopFlow --base main --candidate feature/product-cache \
  --requirement "Add caching to Product API" --out table   # or json | markdown
```

## Architecture

```
src/            Core engine + CLI (TypeScript)
  engine/         pipeline, types, errors — see ARCHITECTURE.md and API_CONTRACT.md
  cli/            `change-rehearsal run` with table / json / markdown output
  shared/         contracts.ts — the single source of truth for payload types
integration/    JSON-schema contracts (input, report, error, rehearsal result) + fixtures + E2E smoke test
web/            React 19 + Vite UI, strictly typed against src/shared/contracts.ts
docs/           PRD, technical architecture, schema & behavior model, demo plan
bob_sessions/   Exported IBM Bob session screenshots for each contributor's work
```

The layers only talk through the contracts in `src/shared/contracts.ts` and `integration/schemas/`, so the UI, CLI and engine can be developed and tested independently.

## Project status

Change Rehearsal was built for the **IBM Bob hackathon**. The hackathon is over; the project stays public as a working prototype.

What works today:
- The full UI flow: submit → progress → behavioral diff → journey replay → evidence capsule → developer actions.
- The CLI, the engine pipeline modules and their tests, and the integration contracts with schema validation.

Known limitations:
- **The web app runs on a mock engine.** `web/src/services/api.ts` simulates the engine with the ShopFlow scenario; the live LLM comparator endpoints are stubbed.
- **Fix generation is a proposal only.** "Generate fix" returns a suggested change and regression test; it never edits files.
- One root engine test currently fails on `main`; the integration and web suites pass.

Ideas for what's next: wiring the UI to the real engine API, a GitHub PR check that posts the behavioral diff, and running rehearsals against real repositories in an isolated sandbox.

## Built with IBM Bob

The team used **IBM Bob** (agentic AI) as an architect and pair-programmer, in separate sessions per area. Session exports live in [`bob_sessions/`](bob_sessions/).

| Contributor | Area |
|---|---|
| **Bhavesh Lakhmani** | Web UI — submission flow, progress, behavioral diff, journey replay, evidence capsule, developer actions |
| **Reuben Raju** | Core engine — change analyzer, behavior model, scenario generator, executor, comparator, evidence capsule |
| **Tashvi Adhlakha** | Integration — contract schemas, vocabulary alignment between layers, backend↔frontend wiring, E2E QA |
