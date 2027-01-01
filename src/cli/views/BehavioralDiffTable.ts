/**
 * BehavioralDiffTable — Core output table of verdicts per journey.
 *
 * Renders BehavioralDiffRow[] from the rehearsal report as a terminal table.
 * Contracts: src/shared/contracts.ts §4.3
 */
import chalk from "chalk";
import Table from "cli-table3";
import type { BehavioralDiffRow, ReportSummary } from "../../shared/contracts.js";
import { verdictSymbol, verdictLabel, confidenceLabel, needsReview, overriddenBehaviors, header, divider } from "../utils/formatters.js";

export function renderBehavioralDiffTable(
  rows: BehavioralDiffRow[],
  summary: ReportSummary,
): void {
  console.log();
  console.log(header("Behavioral Diff"));
  console.log(divider(60));

  const table = new Table({
    head: [
      chalk.bold("Journey"),
      chalk.bold("Verdict"),
      chalk.bold("Source"),
      chalk.bold("Expected"),
    ],
    colWidths: [32, 22, 18, 10],
    style: { head: [], border: ["dim"] },
    chars: {
      top: "─",
      "top-mid": "┬",
      "top-left": "┌",
      "top-right": "┐",
      bottom: "─",
      "bottom-mid": "┴",
      "bottom-left": "└",
      "bottom-right": "┘",
      left: "│",
      "left-mid": "├",
      mid: "─",
      "mid-mid": "┼",
      right: "│",
      "right-mid": "┤",
      middle: "│",
    },
  });

  for (const row of rows) {
    const sourceLabel = row.protected_behavior_source
      ? confidenceLabel(row.protected_behavior_source)
      : chalk.dim("—");

    table.push([
      `${verdictSymbol(row.verdict)}  ${row.journey_name}`,
      verdictLabel(row.verdict),
      sourceLabel,
      row.is_expected_change ? chalk.blue("yes") : chalk.dim("no"),
    ]);
  }

  console.log(table.toString());
  for (const row of rows) if (row.note) console.log(chalk.yellow(`  ${row.journey_name}: ${row.note}`));
  for (const row of rows.filter((r) => r.declarations)) {
    const override = overriddenBehaviors(row).join(", ");
    console.log(`  ${row.journey_name}${override ? chalk.yellow(`: intended: overrides protected behavior ${override}`) : ""}`);
    // Quoted as JSON, so text from the PR cannot send control codes to the terminal.
    for (const d of row.declarations ?? []) {
      console.log(chalk.dim(`    declared: ${JSON.stringify(d.path)} ${d.change}: ${JSON.stringify(d.reason)}`));
    }
  }
  console.log();
  renderSummary(summary, needsReview(rows));
}

function renderSummary(summary: ReportSummary, review: boolean): void {
  console.log(header("Summary"));
  console.log(divider(40));
  console.log(
    `  Journeys:          ${summary.total_journeys}   Scenarios:  ${summary.total_scenarios}`,
  );
  console.log(
    `  ${chalk.green("Preserved:")}         ${summary.preserved}   ` +
    `${chalk.blue("Intentional:")}  ${summary.intentional_changes}`,
  );
  console.log(
    `  ${chalk.red("Regressions:")}       ${summary.regressions}   ` +
    `${chalk.yellow("Affected:")}     ${summary.potentially_affected}   ` +
    `${chalk.dim("Not exercised:")} ${summary.not_exercised}`,
  );
  console.log();

  const n = summary.declared_overrides ?? 0;
  const overrides = n > 0 ? chalk.yellow(` (${n} journey${n > 1 ? "s override" : " overrides"} protected behavior)`) : "";
  const broken = summary.pr_broke ?? 0;
  if (summary.regressions > 0) {
    console.log(chalk.red.bold(`  ✗ ${summary.regressions} regression${summary.regressions > 1 ? "s" : ""} detected`) + overrides);
  } else if (!broken && (review || summary.verdict !== "ready_to_merge")) {
    console.log(chalk.yellow.bold("  ? No regressions, but review required") + overrides);
  } else if (!broken) {
    console.log(chalk.green.bold("  ✓ No regressions — ready to merge"));
  }
  if (broken) console.log(chalk.red.bold(`  ✗ ${broken} journey${broken > 1 ? "s" : ""} broken by this PR`) + (summary.regressions > 0 ? "" : overrides));
  console.log();
}
