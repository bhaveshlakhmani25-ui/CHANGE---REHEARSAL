---
name: Change Rehearsal
description: Behavioral testing for code changes, printed as a two-ink riso proof.
colors:
  riso-blue: "#2f5bff"
  riso-blue-tint: "#cfd9ff"
  fluoro-pink: "#ff4f9a"
  fluoro-pink-tint: "#ffd3e6"
  highlighter-yellow: "#ffe14d"
  highlighter-yellow-tint: "#fff3b0"
  stamp-red: "#c9281a"
  stamp-red-tint: "#f9d6d0"
  pass-green: "#0a7a52"
  pass-green-tint: "#c9ecd9"
  paper: "#e9e7e2"
  paper-raised: "#f7f5f0"
  paper-sunk: "#dcd9d2"
  paper-white: "#ffffff"
  ink: "#111111"
  ink-soft: "#3b3833"
  muted: "#5c584f"
typography:
  display:
    fontFamily: "Bricolage Grotesque Variable, Archivo Variable, sans-serif"
    fontSize: "clamp(2.9rem, 6.4vw, 5.6rem)"
    fontWeight: 800
    lineHeight: 0.95
    letterSpacing: "-0.035em"
  headline:
    fontFamily: "Bricolage Grotesque Variable, Archivo Variable, sans-serif"
    fontSize: "clamp(2rem, 4.2vw, 3.4rem)"
    fontWeight: 800
    lineHeight: 1.02
    letterSpacing: "-0.025em"
  title:
    fontFamily: "Bricolage Grotesque Variable, Archivo Variable, sans-serif"
    fontSize: "1.6rem"
    fontWeight: 800
    lineHeight: 1.02
    letterSpacing: "-0.02em"
  body:
    fontFamily: "Archivo Variable, system-ui, sans-serif"
    fontSize: "1.0625rem"
    fontWeight: 400
    lineHeight: 1.55
  button:
    fontFamily: "Archivo Variable, system-ui, sans-serif"
    fontSize: "0.95rem"
    fontWeight: 750
    lineHeight: 1.1
    letterSpacing: "0.01em"
    fontVariation: "'wdth' 88"
  label:
    fontFamily: "Archivo Variable, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 800
    letterSpacing: "0.08em"
    fontVariation: "'wdth' 80"
  mono:
    fontFamily: "JetBrains Mono, ui-monospace, Menlo, monospace"
    fontSize: "0.82rem"
    fontWeight: 400
rounded:
  none: "0px"
spacing:
  gutter: "clamp(1.25rem, 4vw, 3rem)"
  page-max: "1240px"
  panel: "1.5rem"
  stack: "2rem"
components:
  button-primary:
    backgroundColor: "{colors.highlighter-yellow}"
    textColor: "{colors.ink}"
    typography: "{typography.button}"
    rounded: "{rounded.none}"
    padding: "0.6rem 1rem"
  button-primary-lg:
    backgroundColor: "{colors.highlighter-yellow}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
    padding: "0.9rem 1.4rem"
  button-secondary:
    backgroundColor: "{colors.paper-raised}"
    textColor: "{colors.ink}"
    typography: "{typography.button}"
    rounded: "{rounded.none}"
    padding: "0.6rem 1rem"
  button-disabled:
    backgroundColor: "{colors.paper-sunk}"
    textColor: "{colors.muted}"
  input:
    backgroundColor: "{colors.paper-raised}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
    padding: "0.65rem 0.8rem"
  input-focus:
    backgroundColor: "{colors.paper-white}"
  take-baseline-head:
    backgroundColor: "{colors.riso-blue}"
    textColor: "{colors.paper-white}"
  take-candidate-head:
    backgroundColor: "{colors.fluoro-pink}"
    textColor: "{colors.ink}"
  verdict-preserved:
    backgroundColor: "{colors.pass-green-tint}"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    padding: "0.3rem 0.55rem"
  verdict-intentional:
    backgroundColor: "{colors.riso-blue}"
    textColor: "{colors.paper-white}"
  verdict-regression:
    backgroundColor: "{colors.stamp-red}"
    textColor: "{colors.paper-white}"
  verdict-potential:
    backgroundColor: "{colors.highlighter-yellow}"
    textColor: "{colors.ink}"
  verdict-not-exercised:
    backgroundColor: "{colors.paper-sunk}"
    textColor: "{colors.ink-soft}"
  field-label-chip:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.highlighter-yellow}"
    typography: "{typography.label}"
    padding: "0.15rem 0.45rem"
---

# Design System: Change Rehearsal

## Overview

**Creative North Star: "The Two-Take Riso Proof"**

Every screen is a print proof pulled on grey paper with black ink and two riso drums. A code change is a rehearsal with two takes: the baseline is printed in riso blue, the candidate in fluoro pink, and the verdict lands on top as a rubber stamp. The paper carries a fixed SVG grain multiplied over everything (opacity 0.32), and halftone dot fields stand in for shadows and texture.

The form is neo-brutalist and literal: square corners, 2–3px black rules, hard offset shadows that read as a second misregistered print, and buttons that physically press into their shadow. Density is moderate on the landing and tighter in the report screens, where panels are ruled tables and stacked slabs rather than floating cards.

**Key Characteristics:**
- Grey paper, black ink, two process inks with fixed meanings when compared.
- Zero radius everywhere; black rules do the structuring.
- Hard, unblurred offset shadows as the only elevation.
- Verdicts are stamps and stamp-like chips, never soft badges.
- Texture is printed: grain overlay, halftone dots, diagonal hatch for "absent".

## Colors

Two riso inks and a highlighter on grey stock, with red and green kept strictly for verdicts.

### Primary
- **Riso Blue** (riso-blue): the baseline ink. Take-card head, baseline observation labels, the Intentional verdict, focus rings and native `accent-color`, and the dotted Run slab on the landing. Tint (riso-blue-tint) fills the baseline card and completed timeline stages.
- **Fluoro Pink** (fluoro-pink): the candidate ink. Candidate take head and observation labels; also the brand's loud accent (hero `<mark>`, nav hover underline, topbar CTA shadow, active-stage dot). Tint (fluoro-pink-tint) fills the candidate card.

### Secondary
- **Highlighter Yellow** (highlighter-yellow): primary action fill, text selection, active stage, "needs review" verdict, value highlights inside payloads. Tint (highlighter-yellow-tint) backs the requirement/intent strip.

### Tertiary
- **Stamp Red** (stamp-red): regression only: the REGRESSION stamp, regression verdict, failed pills and stages. Tint (stamp-red-tint) for error banners and severity tags.
- **Pass Green** (pass-green, pass-green-tint): preserved and ready verdicts. The tint carries almost all uses; the solid appears only on the final "ready" badge.

### Neutral
- **Paper** (paper): page background and recessed fields inside raised panels.
- **Raised Paper** (paper-raised): panels, inputs, secondary buttons.
- **Sunk Paper** (paper-sunk): scrollbar track and the stripes of the disabled/not-exercised hatch.
- **Paper White** (paper-white): text on blue, red and solid green; focused input background.
- **Ink** (ink): text, every border, every shadow, inverted slabs.
- **Soft Ink** (ink-soft) and **Muted** (muted): secondary copy and hints, placeholders.

### Named Rules
**The Two Takes Rule.** Wherever baseline and candidate sit side by side (take cards, observation pairs, journey splits), baseline is always blue and candidate is always pink. Never swap them, never use a third color for either take.

**The Verdict Ink Rule.** Red means regression and green means preserved/ready. Neither is used decoratively.

## Typography

**Display Font:** Bricolage Grotesque Variable (fallback Archivo Variable, sans-serif)
**Body Font:** Archivo Variable with the width axis (fallback system-ui)
**Label/Mono Font:** JetBrains Mono, for payloads, IDs, route calls, scores and timers only

**Character:** A chunky, slightly quirky grotesque at weight 800 for headings over a workmanlike variable sans that narrows for caps labels and buttons, like a poster set over a job ticket. All three are self-hosted via Fontsource.

### Hierarchy
- **Display** (800, clamp 2.9–5.6rem, 0.95): the landing hero headline only.
- **Headline** (800, clamp 2–3.4rem, 1.02): section titles and the active-phase title.
- **Title** (800, 1.2–1.6rem): take-card heads, outcome titles, empty states, step headings, screen titles.
- **Body** (400, 1.0625rem, 1.55): running copy; ledes capped near 34rem, notes at 44–60ch.
- **Button** (750, 0.95rem, width 88%): all button text.
- **Label** (800, 0.72–0.8rem, uppercase, 0.05–0.1em tracking, width ~80%): field-label chips, verdict badges, status text. Labels name a field or state; they never introduce a heading.
- **Mono** (400/700, 0.78–0.95rem, ligatures off, tabular figures for timers): payloads and identifiers.

### Named Rules
**The Mono Is Data Rule.** JetBrains Mono appears only where the content is machine output (JSON, routes, run IDs, branch names, scores). Interface copy is never mono.

## Layout

Content sits in a 1240px column with a fluid gutter (clamp 1.25rem–3rem). Landing sections alternate between contained columns and full-bleed slabs (the inverted ink "diff vs rehearsal" band, the dotted blue Run section) separated by 3px rules. Report screens are vertical stacks with a 2rem gap; panels use 1.5rem inner padding, and multi-part data (steps, stage timeline, scoreboard counts) is a ruled grid with internal borders instead of gaps.

Breakpoints at 1080px, 860px and 560px reflow grids 5→2→1 (steps, verdicts, scoreboard) and 8→4→2 (stage timeline). At 860px the hero and Run section stack, report tables become one block per row, and the topbar keeps only the CTA.

## Elevation & Depth

Depth is printed, not lit. Every shadow is a hard, unblurred black offset (3px, 6px or 10px by importance); there are no ambient or blurred shadows anywhere. Halftone dot fields sit behind the hero takes and across the Run slab as a secondary "shadow ink". Interaction moves objects along the shadow axis: hover lifts by -2px and grows the shadow, active presses the object fully into it.

### Shadow Vocabulary
- **Small** (`box-shadow: 3px 3px 0 var(--ink)`): buttons, focused inputs, error banners.
- **Default** (`box-shadow: 6px 6px 0 var(--ink)`): take cards, step strip, scoreboard, outcome panels, large buttons.
- **Large** (`box-shadow: 10px 10px 0 var(--ink)`): the outermost screen panel and the submission form.
- **Ink-colored variant** (`3px 3px 0 var(--pink)` / `6px 6px 0 var(--pink)`): ink-filled objects (topbar CTA, JSON preview) take a pink shadow so it stays visible.

### Named Rules
**The Press Rule.** Clickable objects lift to `translate(-2px, -2px)` with a larger shadow on hover and drop to `translate(3px, 3px)` with zero shadow on active, 120ms on the shared ease-out curve.

## Shapes

Zero radius everywhere, including inputs, selects, status dots and spinners. Structure comes from black rules: 3px for panels, slabs and section boundaries; 2px for buttons, inputs, chips and internal cells; 4px currentColor only for stamps. Dashed borders mean "absent or pending" (disabled buttons, pending pills, not-exercised verdicts, empty states), paired with a 135° paper hatch fill.

## Components

### Buttons
Tactile slabs that press into their own shadow.
- **Shape:** square (0px), 2px ink border, small shadow; large size uses a 3px border and default shadow.
- **Primary:** yellow fill, ink text. **Secondary:** raised paper. **Ghost:** transparent, used beside a primary.
- **Hover / Active:** the Press Rule. Focus is a 3px riso-blue outline offset 3px.
- **Disabled:** no shadow, dashed border, hatched paper fill, muted text.

### Chips
- **Verdict badges:** uppercase label type in a 2px ink box; fill by verdict (green tint, blue, red, yellow, hatched for not exercised).
- **Field-label chips:** ink fill with yellow text (REQ, intent) or blue/pink fill for baseline/candidate observation labels.
- **Pills:** build-state pills in paper, green tint, red, or dashed for pending.

### Cards / Containers
- **Corner Style:** square.
- **Background:** raised paper; outcome panels tinted by result (green, red, yellow tint).
- **Shadow Strategy:** default or large hard shadow (see Elevation).
- **Border:** 3px ink; headers separated by a 3px rule.
- **Internal Padding:** 1–1.5rem.

### Inputs / Fields
- **Style:** raised paper, 2px ink border, square; select arrow drawn from two gradient triangles.
- **Focus:** background goes white and gains the small hard shadow; no glow.
- **Error:** red-tint banner with a 3px border and red heading.

### Navigation
Sticky paper topbar with a 3px bottom rule. Wordmark in display 800 beside an overprinted blue/pink square mark (multiply). Links are Archivo 650; hover adds a 3px pink underline. The CTA is an ink block with paper text and a pink hard shadow.

### Overprinted Takes (signature)
Two take cards (blue tint, then pink tint) overlap by 1.25rem with the candidate offset right, over a halftone dot field. Each has a solid ink-colored head. The candidate animates in with a misregistration slide (900ms). A transparent-ink stamp (4px currentColor border, multiply blend, noise mask, rotated -9°) slams onto the candidate at 1050ms. The diff scoreboard reuses the stamp for the overall result at -3°.

## Do's and Don'ts

### Do:
- **Do** keep blue = baseline and pink = candidate in every side-by-side comparison.
- **Do** use hard offset shadows in black (3/6/10px), or pink on ink-filled objects.
- **Do** use the Press Rule on every clickable slab.
- **Do** mark absence with a dashed border plus the 135° paper hatch.
- **Do** honor `prefers-reduced-motion`: all animation and transitions collapse to near-zero.

### Don't:
- **Don't** round corners; radius is always 0.
- **Don't** blur a shadow or use a soft drop shadow.
- **Don't** use red or green outside verdict and result states.
- **Don't** set interface copy in JetBrains Mono.
- **Don't** put uppercase tracked labels above headings as kickers; labels name fields and states only.
- **Don't** use text glyphs (✓ ✗ ⚠ ←) as icons; draw icons as inline SVG.
