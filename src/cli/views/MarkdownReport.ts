/**
 * Markdown report for PR comments and GitHub job summaries.
 * Pure: report in, Markdown string out. Most urgent sections first; empty sections are omitted.
 */
import type { BehavioralDiffRow, FinalVerdict, RehearsalReport } from "../../shared/contracts.js";

const MAX_CELL = 120;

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
    .replace(/\|/g, "\\|")
    .replace(/`/g, "\\`");
  return flat.length > MAX_CELL ? flat.slice(0, MAX_CELL) + "…" : flat;
}

const bullets = (rows: BehavioralDiffRow[]) => rows.map((r) => `- ${mdCell(r.journey_name)}`);

export function renderMarkdownReport(report: RehearsalReport): string {
  const s = report.summary;
  const rows = report.behavioral_diff_rows;
  const byVerdict = (v: BehavioralDiffRow["verdict"]) => rows.filter((r) => r.verdict === v && !r.pr_broke);
  const broken = rows.filter((r) => r.pr_broke);

  const counts = [
    `${s.total_journeys} journeys`,
    `${s.regressions} regressions`,
    ...(broken.length ? [`${broken.length} broken by PR`] : []),
    `${s.intentional_changes} intended`,
    `${s.potentially_affected} potentially affected`,
    `${s.not_exercised} not exercised`,
    `${s.preserved} preserved`,
  ].join(" · ");

  const out = [`## Change Rehearsal: ${VERDICT_LABEL[s.verdict]}`, "", counts];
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
          "| Journey | Protected behavior | Base | PR |",
          "| --- | --- | --- | --- |",
          ...report.regressions.map(
            (g) =>
              `| ${mdCell(g.journey_name)} | ${mdCell(g.protected_behavior_description)} | ` +
              `${mdCell(g.evidence.baseline_observation.raw_output)} | ${mdCell(g.evidence.candidate_observation.raw_output)} |`,
          ),
        ]
      : [],
  );
  section("Potentially affected", bullets(byVerdict("potentially_affected")));
  section("Intended changes", bullets(byVerdict("intentional_change")));
  section("Not exercised", bullets(byVerdict("not_exercised")));

  out.push(
    "",
    `<sub>${mdCell(report.change.base_ref)} → ${mdCell(report.change.candidate_ref)} · ${mdCell(report.change.diff_summary)}</sub>`,
    "",
  );
  return out.join("\n");
}
