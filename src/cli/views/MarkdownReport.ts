/**
 * Markdown report for PR comments and GitHub job summaries.
 * Pure: report in, Markdown string out. Most urgent sections first; empty sections are omitted.
 */
import type { BehavioralDiffRow, FinalVerdict, Regression, RehearsalReport } from "../../shared/contracts.js";

const MAX_CELL = 120;
const MAX_FIELDS = 8;
const MAX_NOISE = 50; // a noisy field in a long list must not push the report past GitHub's comment limit
const ABSENT = "(absent)";

const VERDICT_LABEL: Record<FinalVerdict, string> = {
  ready_to_merge: "Ready to merge",
  review_required: "Review required",
  build_failed: "Build failed",
};

/** Make an untrusted value safe for one Markdown table cell: no pipes, code spans, HTML or line breaks. */
export function mdCell(value: string): string {
  const flat = value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "\\`");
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

/** One bullet per journey, with the declarations that matched it quoted below. */
const bullets = (rows: BehavioralDiffRow[], textOf = (r: BehavioralDiffRow) => r.note) =>
  rows.flatMap((r) => {
    const text = textOf(r);
    const declared = r.declarations ?? [];
    return [
      `- ${mdCell(r.journey_name)}${text ? `: ${mdCell(text)}` : ""}`,
      ...declared.slice(0, MAX_FIELDS).map((d) => `  - declared: ${mdCell(d.path)} ${d.change}: ${mdCell(d.reason)}`),
      ...(declared.length > MAX_FIELDS ? [`  - …and ${declared.length - MAX_FIELDS} more declared`] : []),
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
  const headline = broken.length ? "Broken by this PR" : VERDICT_LABEL[s.verdict];
  const out = [`## Change Rehearsal: ${headline}`, "", counts];
  const section = (title: string, lines: string[]) => {
    if (lines.length) out.push("", `### ${title}`, "", ...lines);
  };

  section(
    "Broken by this PR",
    broken.map((r) => `- ${mdCell(r.journey_name)}: base ran it; the PR timed out or dropped the connection`),
  );
  section(
    "Regressions",
    report.regressions.length
      ? [
          "| Journey | Protected behavior | Field | Base | PR |",
          "| --- | --- | --- | --- | --- |",
          ...report.regressions.flatMap(regressionRows),
        ]
      : [],
  );
  // Listed by override, not verdict: a journey with other open differences overrides the behavior just the same.
  section(
    "Intended, overriding protected behavior",
    bullets(overriding, (r) => `intended: overrides protected behavior ${r.overrides_protected_behavior}`),
  );
  section("Potentially affected", bullets(byVerdict("potentially_affected")));
  section("Intended changes", bullets(byVerdict("intentional_change").filter((r) => !overriding.includes(r))));
  section("Not exercised", bullets(byVerdict("not_exercised")));

  out.push(
    ...noiseBlock(report),
    "",
    `<sub>${mdCell(report.change.base_ref)} → ${mdCell(report.change.candidate_ref)} · ${mdCell(report.change.diff_summary)}</sub>`,
    "",
  );
  return out.join("\n");
}
