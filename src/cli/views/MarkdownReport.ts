/**
 * Markdown report for PR comments and GitHub job summaries.
 * Pure: report in, Markdown string out. Most urgent sections first; empty sections are omitted.
 */
import { needsReview, overriddenBehaviors, reportNotices } from "../utils/formatters.js";
import type { AdvisorAnswer, BehavioralDiffRow, FinalVerdict, Regression, RehearsalReport } from "../../shared/contracts.js";

const MAX_CELL = 120;
const MAX_FIELDS = 8;
const MAX_NOISE = 50; // a noisy field in a long list must not push the report past GitHub's comment limit
const MAX_COVERAGE = 50; // files or journeys per list, for the same reason
const MAX_RANGES = 8;
const MAX_OVERRIDES = 50; // overriding declarations per journey: generous, because a reviewer must see them
const MAX_REPORT = 65_000; // GitHub refuses a comment over 65,536 characters
const ABSENT = "(absent)";

const VERDICT_LABEL: Record<FinalVerdict, string> = {
  ready_to_merge: "Ready to merge",
  review_required: "Review required",
  build_failed: "Build failed",
};

/**
 * Make an untrusted value safe in Markdown: no pipes, code spans, HTML, line breaks, control characters,
 * links, images or mentions. GitHub links bare URLs, @names and #numbers even when they are escaped, so those
 * get a zero-width space. In "www." it goes before the dot: after it, GitHub would still make a link.
 */
const mdEscape = (value: string): string =>
  value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\p{Cc}/gu, "") // before the rest, so that removing one cannot join up a link
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\\|`[\]]/g, "\\$&")
    .replace(/[@#](?=\w)/g, "$&\u200b")
    .replace(/:(?=\/\/)|www(?=\.)/gi, "$&\u200b");

/** Escape an untrusted value and cap it for one table cell. */
export function mdCell(value: string): string {
  const flat = mdEscape(value);
  return flat.length > MAX_CELL ? flat.slice(0, MAX_CELL) + "…" : flat;
}

const display = (v: unknown): string => (v === undefined ? ABSENT : typeof v === "string" ? v : JSON.stringify(v));

/** Flatten a JSON value into dotted leaf paths (body.items.0.price → "9.99"). */
function leaves(value: unknown, prefix = "", out = new Map<string, string>()): Map<string, string> {
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) leaves(v, prefix ? `${prefix}.${k}` : k, out);
  } else {
    out.set(prefix, display(value));
  }
  return out;
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** The fields that differ between the base and PR observation, as [path, base, pr]. */
function changedFields(g: Regression): [string, string, string][] {
  const { changed_fields } = g.evidence;
  if (changed_fields) return changed_fields.map((f) => [f.path, display(f.base), display(f.candidate)]);
  const base = leaves(parse(g.evidence.baseline_observation.raw_output), "");
  const pr = leaves(parse(g.evidence.candidate_observation.raw_output), "");
  const paths = [...new Set([...base.keys(), ...pr.keys()])].sort();
  return paths
    .filter((p) => base.get(p) !== pr.get(p))
    .map((p) => [p || "(response)", base.get(p) ?? ABSENT, pr.get(p) ?? ABSENT]);
}

function regressionRows(g: Regression): string[] {
  const fields = changedFields(g);
  const shown = fields.slice(0, MAX_FIELDS).map(
    ([field, base, pr]) =>
      `| ${mdCell(g.journey_name)} | ${mdCell(g.protected_behavior_description)} | ${mdCell(field)} | ${mdCell(base)} | ${mdCell(pr)} |`,
  );
  if (fields.length > MAX_FIELDS) {
    shown.push(`| ${mdCell(g.journey_name)} | | …and ${fields.length - MAX_FIELDS} more fields | | |`);
  }
  return shown;
}

/** The quotes were written by a model that read untrusted text. */
const advisorNote = (a: AdvisorAnswer): string =>
  "advisor (not a verdict): " +
  ("unavailable" in a
    ? `unavailable, ${mdCell(a.unavailable)}`
    : `${a.suggestion === "likely_intended" ? "likely intended" : "needs review"}; ` +
      `intent "${mdCell(a.intent_quote)}", field ${mdCell(a.field)}, diff "${mdCell(a.diff_quote)}"`);

/** What changed in a journey: overriding fields first, then undeclared ones. A change seen in several steps is listed once. */
function fieldLines(r: BehavioralDiffRow): string[] {
  const rank = (f: { declared?: true; overrides?: string[] }) => (f.overrides ? 0 : f.declared ? 2 : 1);
  const lines = [...(r.changed_fields ?? [])]
    .sort((a, b) => rank(a) - rank(b))
    .map((f) => {
      const mark = f.overrides ? " (declared, overrides)" : f.declared ? " (declared)" : "";
      return `  - ${mdCell(f.path)}: ${mdCell(display(f.base))} → ${mdCell(display(f.candidate))}${mark}`;
    });
  const unique = [...new Set(lines)];
  return [
    ...unique.slice(0, MAX_FIELDS),
    ...(unique.length > MAX_FIELDS ? [`  - …and ${unique.length - MAX_FIELDS} more fields`] : []),
  ];
}

/** One bullet per journey, with what changed and the declarations that matched it quoted below. `textOf` returns escaped text. */
const bullets = (rows: BehavioralDiffRow[], textOf = (r: BehavioralDiffRow) => (r.note ? mdCell(r.note) : "")) =>
  rows.flatMap((r) => {
    const text = textOf(r);
    // The PR writes these, so the ones that override must not be pushed out of sight: first, with their own cap.
    const quoted = (overriding: boolean) => [
      ...new Set(
        (r.declarations ?? [])
          .filter((d) => !!d.overrides === overriding)
          .map((d) => `  - declared: ${mdCell(d.path)} ${d.change}: ${mdCell(d.reason)}`),
      ),
    ];
    const overrides = quoted(true);
    const others = quoted(false);
    return [
      `- ${mdCell(r.journey_name)}${text ? `: ${text}` : ""}`,
      ...(r.advisor ? [`  - ${advisorNote(r.advisor)}`] : []),
      ...fieldLines(r),
      ...overrides.slice(0, MAX_OVERRIDES),
      ...(overrides.length > MAX_OVERRIDES ? [`  - …and ${overrides.length - MAX_OVERRIDES} more overriding`] : []),
      ...others.slice(0, MAX_FIELDS),
      ...(others.length > MAX_FIELDS ? [`  - …and ${others.length - MAX_FIELDS} more declared`] : []),
    ];
  });

/** Collapsed block: what was not counted against the PR, and how far to trust that. */
function noiseBlock(report: RehearsalReport): string[] {
  const pass = report.noise_pass;
  const items = report.suppressed_noise ?? [];
  if (!pass && items.length === 0) return [];
  const nameOf = (id: string) => report.behavioral_diff_rows.find((r) => r.journey_id === id)?.journey_name ?? id;
  const title = items.length ? `Suppressed noise (${items.length})` : pass?.ran ? "No noise found" : "Noise check skipped";
  const lines = ["", "<details>", `<summary>${title}</summary>`, ""];
  if (items.length) {
    lines.push("| Journey | Step | Field | Base run 1 | Base run 2 (example) | PR |", "| --- | --- | --- | --- | --- | --- |");
    for (const n of items.slice(0, MAX_NOISE)) {
      const cells = [
        nameOf(n.journey_id),
        display(n.step_index),
        n.path,
        n.kind === "added" ? ABSENT : display(n.base_a),
        n.reason === "ignore_rule" ? "(ignore rule)" : display(n.base_b),
        n.kind === "removed" ? ABSENT : display(n.candidate),
      ];
      lines.push(`| ${cells.map(mdCell).join(" | ")} |`);
    }
    if (items.length > MAX_NOISE) lines.push(`| …and ${items.length - MAX_NOISE} more | | | | | |`);
    lines.push("");
  }
  if (pass?.ran) {
    lines.push(
      "Base was run twice. A field that varies only half the time is caught about half the time, so some noise can still show up as a difference.",
      "",
    );
  }
  if (pass?.skipped_reason) lines.push(`Noise check ${pass.ran ? "incomplete" : "skipped"}: ${mdCell(pass.skipped_reason)}`, "");
  return [...lines, "</details>"];
}

/** [3, 4, 5, 9] → "3–5, 9" */
function lineRanges(lines: number[]): string {
  const ranges: [number, number][] = [];
  for (const line of lines) {
    const last = ranges.at(-1);
    if (last && line === last[1] + 1) last[1] = line;
    else ranges.push([line, line]);
  }
  return capped(ranges.map(([from, to]) => (from === to ? `${from}` : `${from}–${to}`)), MAX_RANGES).join(", ");
}

const capped = (items: string[], max: number): string[] =>
  items.length > max ? [...items.slice(0, max), `…and ${items.length - max} more`] : items;

/** Collapsed block: which changed lines the journeys ran, and what that cannot show. */
function coverageBlock(report: RehearsalReport): string[] {
  const c = report.coverage;
  if (!c) return [];
  const missed = c.unexercised.reduce((n, u) => n + u.lines.length, 0);
  const title = c.unavailable
    ? "Coverage unavailable"
    : missed
      ? `Changed lines no journey ran (${missed})`
      : c.unreliable_files.length
        ? "Coverage incomplete"
        : "No unexercised JavaScript or TypeScript changes found";
  const lines = ["", "<details>", `<summary>${title}</summary>`, ""];
  const list = (items: string[]) => lines.push(...capped(items, MAX_COVERAGE).map((item) => `- ${item}`), "");
  const journeys = (touches: boolean) =>
    c.journeys
      .filter((j) => j.touches_change === touches)
      .map((j) => mdCell(report.behavioral_diff_rows.find((r) => r.journey_id === j.journey_id)?.journey_name ?? j.journey_id));

  if (missed) list(c.unexercised.map((u) => `${mdCell(u.file)}: ${lineRanges(u.lines)}`));
  if (c.unreliable_files.length) {
    lines.push("Coverage of these files could not be mapped to their lines, so a journey may use them without being listed:", "");
    list(c.unreliable_files.map(mdCell));
  }
  const ran = journeys(true);
  if (ran.length) lines.push(`Ran changed lines: ${capped(ran, MAX_COVERAGE).join(", ")}`, "");
  // An unmapped file may hold the lines a journey did run.
  const didNotRun = c.unreliable_files.length ? [] : journeys(false);
  if (didNotRun.length) lines.push(`Did not run a changed JavaScript or TypeScript line: ${capped(didNotRun, MAX_COVERAGE).join(", ")}`, "");
  return [
    ...lines,
    "Limits: coverage works for JavaScript and TypeScript in Node services only. It cannot map transpiled or bundled code and does not see worker threads and cluster workers. Work a service does after a response is sent can be counted for the next journey.",
    "",
    "</details>",
  ];
}

const sizeOf = (lines: string[]): number => lines.reduce((n, line) => n + line.length + 1, 0);

/** Whole lines up to `max` characters, with a note when some are left out. */
function cut(lines: string[], max: number): string[] {
  if (sizeOf(lines) <= max) return lines;
  const note = ["", "_…cut here to fit GitHub's comment limit; `--out json` has everything._"];
  let left = max - sizeOf(note);
  const end = lines.findIndex((line) => (left -= line.length + 1) < 0);
  return [...lines.slice(0, end), ...note];
}

/**
 * Keep the report below GitHub's comment limit: drop the collapsed blocks first, then cut from the end.
 * Each urgent section has its own share, so that a long one cannot push the next one out.
 */
function fit(head: string[], urgent: string[][], rest: string[], blocks: string[], footer: string[]): string[] {
  const full = [...head, ...urgent.flat(), ...rest, ...blocks, ...footer];
  if (sizeOf(full) <= MAX_REPORT) return full;
  const end = [
    ...(blocks.length ? ["", "_Suppressed noise and coverage details are left out to fit GitHub's comment limit; `--out json` has them._"] : []),
    ...footer,
  ];
  const room = MAX_REPORT - sizeOf(end);
  const share = (room - sizeOf(head)) / urgent.length;
  const top = sizeOf([...head, ...urgent.flat()]) <= room ? urgent.flat() : urgent.flatMap((lines) => cut(lines, share));
  return [...cut([...head, ...top, ...rest], room), ...end];
}

export function renderMarkdownReport(report: RehearsalReport): string {
  const s = report.summary;
  const rows = report.behavioral_diff_rows;
  const byVerdict = (v: BehavioralDiffRow["verdict"]) => rows.filter((r) => r.verdict === v && !r.pr_broke);
  const broken = rows.filter((r) => r.pr_broke);
  const overriding = rows.filter((r) => r.overrides_protected_behavior);

  const counts = [
    `${s.total_journeys} journeys`,
    `${s.regressions} regressions`,
    ...(broken.length ? [`${broken.length} broken by PR`] : []),
    `${s.intentional_changes} intended`,
    ...(s.declared_overrides ? [`${s.declared_overrides} overriding protected behavior`] : []),
    `${s.potentially_affected} potentially affected`,
    // A broken row keeps verdict not_exercised in the engine; count it only as broken.
    `${s.not_exercised - broken.filter((r) => r.verdict === "not_exercised").length} not exercised`,
    `${s.preserved} preserved`,
  ].join(" · ");

  // The engine labels a PR-side crash build_failed; say what actually happened.
  const verdict = s.verdict === "ready_to_merge" && needsReview(rows) ? "review_required" : s.verdict;
  const headline = broken.length ? "Broken by this PR" : VERDICT_LABEL[verdict];
  const head = [`## Change Rehearsal: ${headline}`, "", counts];
  for (const notice of reportNotices(report)) head.push("", mdEscape(notice));
  // Not only in the collapsed block: the reason can be that the PR only started on a second try.
  if (report.coverage?.unavailable) head.push("", `Coverage unavailable: ${mdEscape(report.coverage.unavailable)}.`);
  const section = (title: string, lines: string[]) => (lines.length ? ["", `### ${title}`, "", ...lines] : []);

  const broke = section(
    "Broken by this PR",
    broken.map((r) => `- ${mdCell(r.journey_name)}: base ran it; the PR timed out or dropped the connection`),
  );
  const regressionNotes = rows.flatMap((r) =>
    r.verdict === "regression" && r.advisor ? [`- ${mdCell(r.journey_name)}: ${advisorNote(r.advisor)}`] : [],
  );
  const regressions = section(
    "Regressions",
    report.regressions.length
      ? [
          "| Journey | Protected behavior | Field | Base | PR |",
          "| --- | --- | --- | --- | --- |",
          ...report.regressions.flatMap(regressionRows),
          ...(regressionNotes.length ? ["", ...regressionNotes] : []),
        ]
      : [],
  );
  // Listed by override, not verdict: a journey with other open differences overrides the behavior just the same.
  const overrides = section(
    "Intended, overriding protected behavior",
    bullets(overriding, (r) => `intended: overrides protected behavior ${overriddenBehaviors(r).map(mdCell).join(", ")}`),
  );
  const rest = [
    ...section("Potentially affected", bullets(byVerdict("potentially_affected"))),
    ...section("Intended changes", bullets(byVerdict("intentional_change").filter((r) => !overriding.includes(r)))),
    ...section("Not exercised", bullets(byVerdict("not_exercised"))),
  ];
  const footer = [
    "",
    `<sub>${mdCell(report.change.base_ref)} → ${mdCell(report.change.candidate_ref)} · ${mdCell(report.change.diff_summary)}</sub>`,
    "",
  ];
  return fit(
    head,
    [broke, regressions, overrides].filter((lines) => lines.length > 0),
    rest,
    [...noiseBlock(report), ...coverageBlock(report)],
    footer,
  ).join("\n");
}
