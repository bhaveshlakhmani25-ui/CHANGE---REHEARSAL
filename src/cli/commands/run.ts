import { appendFileSync, existsSync } from "node:fs";
/**
 * run command — Change Submission Flow (B02)
 *
 * Entry point for starting a rehearsal from the CLI.
 * Corresponds to docs/BHAVESH_IMPLEMENTATION_PLAN.md §5.2
 *
 * Flow:
 *  1. Validate flags
 *  2. Render start screen
 *  3. POST /api/rehearsals → StartRehearsalResponse
 *  4. Hand off to RehearsalDashboard for live progress
 *  5. On completion, hand off to BehavioralDiffTable
 *  6. Exit with appropriate code
 */
import chalk from "chalk";
import type { Command } from "commander";
import path from "node:path";
import type { ExpectedChange, RehearsalReport, StartRehearsalRequest } from "../../shared/contracts.js";
import { startRehearsal, ApiError } from "../utils/apiClient.js";
import { EXIT, exitCodeForReport } from "../utils/exitCodes.js";
import { header, divider, reportNotices } from "../utils/formatters.js";
import { runDashboard } from "../views/RehearsalDashboard.js";
import { renderBehavioralDiffTable } from "../views/BehavioralDiffTable.js";
import { fetchReport } from "../utils/apiClient.js";
import { renderMarkdownReport } from "../views/MarkdownReport.js";
import { rehearse, BuildFailedError } from "../../engine/rehearse.js";
import { readExpectedChanges } from "../../engine/comparison/declarations.js";
import { parseAdvisorSpec } from "../../engine/advisor/ollama.js";
import { EngineError } from "../../engine/errors.js";
import { cleanUpOnSignal } from "../../engine/execution/cleanup.js";
import { resolveRepoPath } from "../../engine/demo/shopflow-repo.js";


/** Resolve local paths; pass anything else (e.g. the "ShopFlow" demo alias) to the engine as-is. */
function repoArg(repo: string): string {
  return existsSync(repo) ? path.resolve(repo) : repo;
}
// ---------------------------------------------------------------------------
// Option types
// ---------------------------------------------------------------------------

export interface RunOptions {
  repo: string;
  base: string;
  candidate: string;
  requirement?: string;
  pr?: string;
  out?: "table" | "json" | "markdown";
  apiUrl?: string;
  /** Run the engine in-process instead of calling the API server (for CI). */
  local?: boolean;
  /** JSON file of expected changes, used instead of the PR's own .change-rehearsal/expected.json. */
  expect?: string;
  /** ollama:<model>, a local model that adds notes to unclear rows. Only with `local`. */
  advisor?: string;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

/** The advisor of a local run: --advisor, else the variable. A server run uses the server's own variable. */
const advisorSpec = (opts: RunOptions): string | undefined =>
  opts.advisor ?? (opts.local ? process.env["CHANGE_REHEARSAL_ADVISOR"] || undefined : undefined);

export function validateRunOptions(opts: RunOptions): ValidationResult {
  const errors: string[] = [];

  if (!opts.repo || opts.repo.trim() === "") {
    errors.push("--repo is required: provide the path to the repository.");
  }
  if (!opts.base || opts.base.trim() === "") {
    errors.push("--base is required: provide the baseline Git ref (e.g. main).");
  }
  if (!opts.candidate || opts.candidate.trim() === "") {
    errors.push("--candidate is required: provide the candidate Git ref (e.g. feature/my-change).");
  }
  if (opts.base && opts.candidate && opts.base.trim() === opts.candidate.trim()) {
    errors.push("--base and --candidate must differ: they point to the same ref.");
  }
  if (opts.pr !== undefined) {
    const prNum = Number(opts.pr);
    if (!Number.isInteger(prNum) || prNum <= 0) {
      errors.push("--pr must be a positive integer (GitHub PR number).");
    }
  }

  if (opts.expect !== undefined && opts.expect.trim() === "") {
    errors.push("--expect needs the path of a JSON file with expected changes.");
  }

  const advisor = advisorSpec(opts);
  if (advisor !== undefined && !parseAdvisorSpec(advisor)) {
    errors.push(`${opts.advisor !== undefined ? "--advisor" : "CHANGE_REHEARSAL_ADVISOR"} must look like ollama:<model>.`);
  }
  if (opts.advisor !== undefined && !opts.local) {
    errors.push("--advisor only works with --local. For a server run, set CHANGE_REHEARSAL_ADVISOR on the server.");
  }

  return { valid: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// Start screen
// ---------------------------------------------------------------------------

export function renderStartScreen(opts: RunOptions): void {
  console.log();
  console.log(header("Change Rehearsal"));
  console.log(divider());
  console.log();
  console.log(`Repository:  ${chalk.cyan(repoArg(opts.repo))}`);
  console.log(`Base:        ${chalk.dim(opts.base)}`);
  console.log(`Candidate:   ${chalk.bold(opts.candidate)}`);
  if (opts.pr) {
    console.log(`PR:          ${chalk.dim("#" + opts.pr)}`);
  }
  console.log();

  if (opts.requirement && opts.requirement.trim() !== "") {
    console.log(chalk.bold("Requirement:"));
    console.log(chalk.italic("  " + opts.requirement.trim()));
    console.log();
  } else {
    console.log(chalk.dim("Requirement: (none provided — intent will be inferred from the diff)"));
    console.log();
  }
}

// ---------------------------------------------------------------------------
// Main run handler
// ---------------------------------------------------------------------------

export async function runCommand(opts: RunOptions): Promise<number> {
  // 1. Validate
  const validation = validateRunOptions(opts);
  if (!validation.valid) {
    console.error(chalk.red.bold("Invalid arguments:"));
    for (const err of validation.errors) {
      console.error(chalk.red("  ✗ " + err));
    }
    console.error();
    return EXIT.INVALID_CONFIG;
  }

  let expectedChanges: ExpectedChange[] | undefined;
  if (opts.expect !== undefined) {
    try {
      expectedChanges = await readExpectedChanges(opts.expect, `--expect ${opts.expect}`);
    } catch (err) {
      console.error(chalk.red.bold("Invalid arguments:"), err instanceof Error ? err.message : String(err));
      return EXIT.INVALID_CONFIG;
    }
  }

  if (opts.local) return runLocal(opts, expectedChanges);

  // 2. Start screen
  renderStartScreen(opts);
  console.log(chalk.dim("[ Starting rehearsal... ]"));
  console.log();

  // 3. Build the request — aligned with StartRehearsalRequest contract §4.1
  const request: StartRehearsalRequest = {
    repo_path: repoArg(opts.repo),
    base_ref: opts.base.trim(),
    candidate_ref: opts.candidate.trim(),
    ...(opts.requirement?.trim() ? { requirement: opts.requirement.trim() } : {}),
    ...(opts.pr ? { pr_number: Number(opts.pr) } : {}),
    ...(expectedChanges ? { expected_changes: expectedChanges } : {}),
  };

  // 4. POST /api/rehearsals
  let runId: string;
  try {
    const response = await startRehearsal(request, opts.apiUrl);
    runId = response.run_id;
    console.log(
      chalk.green("✓ Rehearsal started") +
        "  " +
        chalk.dim("run_id:") +
        " " +
        chalk.bold(runId),
    );
    console.log(chalk.dim("  Status: " + response.status + "   Started: " + response.started_at));
    console.log();
  } catch (err) {
    if (err instanceof ApiError) {
      console.error(chalk.red.bold("Failed to start rehearsal:"), err.message);
      if (err.status === 400) {
        console.error(chalk.dim("Check that --repo, --base, and --candidate are correct."));
      } else if (err.status === 0) {
        console.error(
          chalk.dim("Cannot reach the rehearsal engine at: ") +
            chalk.dim(opts.apiUrl ?? process.env["REHEARSAL_API_URL"] ?? "http://localhost:3001"),
        );
        console.error(chalk.dim("Is the engine running?"));
      }
    } else {
      console.error(chalk.red.bold("Unexpected error:"), err instanceof Error ? err.message : String(err));
    }
    return EXIT.EXECUTION_FAILURE;
  }

  // 5. Hand off to RehearsalDashboard
  const { exitCode: dashboardExitCode, finalStatus } = await runDashboard(runId, opts.apiUrl);

  // "partial" (some journeys not exercised) still has a report whose regressions decide the exit code.
  if (!finalStatus || (finalStatus.status !== "completed" && (finalStatus.status as string) !== "partial")) {
    return dashboardExitCode;
  }

  // 6. Fetch report and render BehavioralDiffTable
  try {
    const report = await fetchReport(runId, opts.apiUrl);

    return emitReport(report, opts);
  } catch (err) {
    console.error(
      chalk.red("Failed to fetch report:"),
      err instanceof Error ? err.message : String(err),
    );
    return EXIT.EXECUTION_FAILURE;
  }
}

// ---------------------------------------------------------------------------
// In-process run (--local) and report output
// ---------------------------------------------------------------------------

/** Run the engine in this process. Progress goes to stderr so stdout carries only the report. */
async function runLocal(opts: RunOptions, expectedChanges?: ExpectedChange[]): Promise<number> {
  cleanUpOnSignal();
  const advisor = parseAdvisorSpec(advisorSpec(opts) ?? "");
  try {
    const { report } = await rehearse(
      {
        repoPath: await resolveRepoPath(repoArg(opts.repo)),
        baseRef: opts.base.trim(),
        candidateRef: opts.candidate.trim(),
        ...(opts.requirement?.trim() ? { requirement: opts.requirement.trim() } : {}),
        ...(expectedChanges ? { expectedChanges, expectedChangesSource: `--expect ${opts.expect}` } : {}),
        ...(advisor ? { advisor } : {}),
        runId: `CR-LOCAL-${Date.now()}`,
      },
      (p) => console.error(chalk.dim(`· ${p.phase}`)),
    );
    return emitReport(report, opts);
  } catch (err) {
    // Any engine failure is exit 2, never 1 (which CI reads as "regression").
    const known = err instanceof BuildFailedError || err instanceof EngineError;
    console.error(chalk.red.bold("Rehearsal failed:"), err instanceof Error ? err.message : String(err));
    if (!known && err instanceof Error && err.stack) console.error(chalk.dim(err.stack));
    return EXIT.EXECUTION_FAILURE;
  }
}

/** Print the report in the chosen format, mirror it to the GitHub job summary, and pick the exit code. */
function emitReport(report: RehearsalReport, opts: RunOptions): number {
  if (opts.out === "json") console.log(JSON.stringify(report, null, 2));
  else if (opts.out === "markdown") console.log(renderMarkdownReport(report));
  else {
    renderBehavioralDiffTable(report.behavioral_diff_rows, report.summary);
    for (const notice of reportNotices(report)) console.log(chalk.yellow(`  ${notice}`));
    // The reason can be that a service only started on a second try.
    if (report.coverage?.unavailable) console.error(chalk.yellow(`Coverage unavailable: ${report.coverage.unavailable}`));
  }

  const summaryFile = process.env["GITHUB_STEP_SUMMARY"];
  if (summaryFile) {
    try {
      appendFileSync(summaryFile, renderMarkdownReport(report) + "\n");
    } catch (err) {
      console.error(chalk.yellow("Could not write the GitHub job summary:"), err instanceof Error ? err.message : String(err));
    }
  }

  return exitCodeForReport(report);
}

// ---------------------------------------------------------------------------
// Commander registration
// ---------------------------------------------------------------------------

export function registerRunCommand(program: Command): void {
  program
    .command("run")
    .description("Start a change rehearsal run")
    .requiredOption("--repo <path>", "Path to the repository")
    .requiredOption("--base <ref>", "Baseline Git ref (e.g. main)")
    .requiredOption("--candidate <ref>", "Candidate Git ref (e.g. feature/my-change)")
    .option("--requirement <text>", "Free-text developer intent / requirement")
    .option("--pr <number>", "GitHub PR number (optional)")
    .option("--expect <file>", "JSON file of expected changes, instead of .change-rehearsal/expected.json in the candidate")
    .option("--advisor <spec>", "Local model that adds notes to unclear rows, as ollama:<model>; never changes a verdict (needs --local)")
    .option("--out <format>", "Output format: table (default) | json | markdown", "table")
    .option("--api-url <url>", "Override the engine API base URL")
    .option("--local", "Run the engine in-process (no API server needed; for CI)")
    .action(async (opts: RunOptions) => {
      const exitCode = await runCommand(opts);
      process.exit(exitCode);
    });
}
