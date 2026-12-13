/**
 * Exit codes for the Change Rehearsal CLI.
 * Documented in docs/BHAVESH_IMPLEMENTATION_PLAN.md §5.1
 */
import type { RehearsalReport } from "../../shared/contracts.js";
export const EXIT = {
  /** Completed, no open regressions */
  OK: 0,
  /** Completed, one or more regressions found */
  REGRESSIONS: 1,
  /** Execution / build failure */
  EXECUTION_FAILURE: 2,
  /** Invalid config / unsupported repository */
  INVALID_CONFIG: 3,
  /** Base ran a journey that the PR timed out / errored on */
  PR_BROKE_JOURNEY: 4,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** Exit code for a finished rehearsal: a PR-broken journey outranks regressions. */
export function exitCodeForReport(report: Pick<RehearsalReport, 'summary'>): ExitCode {
  if ((report.summary.pr_broke ?? 0) > 0) return EXIT.PR_BROKE_JOURNEY;
  return report.summary.regressions > 0 ? EXIT.REGRESSIONS : EXIT.OK;
}
