# Change Rehearsal — product context

> Inferred from the repo's README, PRD (`docs/CHANGE_REHEARSAL_BUILD_PACK_v2`) and code during the Dec 2026 redesign. The owner confirmed the visual direction (neo-brutalist, textured, riso-print palette); everything else here is read from the docs, not interviewed.

## What it is
A behavioral testing tool for code changes. A developer states the intent of a change; the engine runs the same user journeys on the **baseline** build and the **candidate** build and reports what the change actually did to behavior: preserved, intentional change, regression, potentially affected, not exercised.

## Who uses it
Developers and code reviewers deciding whether a change is safe to merge. Secondary audience: hackathon judges and people landing on the public repo / Vercel demo.

## The core idea to make visible
Two takes of the same journey — baseline vs candidate — compared step by step, with a verdict per behavior and portable evidence.

## Surfaces
- Landing + submission form (Persuade): explain the idea in one viewport, get the visitor to start a rehearsal.
- Rehearsal flow (Operate): progress → behavioral diff → journey replay → evidence capsule → developer actions.

## Truth constraints
- The demo engine is mocked (`web/src/services/api.ts`); the ShopFlow caching scenario is the demo data. Label it as a demo; don't claim customers, benchmarks or integrations that don't exist.
- "Generate fix" produces a proposal only; it never edits code.

## Brand commitments
- Neo-brutalism with texture (grain, halftone), riso-print palette: grey paper, black ink, riso blue = baseline, fluoro pink = candidate.
