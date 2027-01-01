/**
 * Unit tests — formatters
 *
 * Tests pure formatting functions for verdict symbols, labels, and phase display.
 * Does NOT require chalk ANSI output — tests the structural / non-empty correctness.
 */
import { describe, it, expect, vi } from "vitest";
import { renderBehavioralDiffTable } from "../../cli/views/BehavioralDiffTable.js";
import chalk from "chalk";
import type { BehavioralDiffRow, ReportSummary } from "../../shared/contracts.js";
import {
  verdictSymbol,
  verdictLabel,
  confidenceLabel,
  phaseLabel,
  statusIndicator,
  PHASE_ORDER,
} from "../../cli/utils/formatters.js";
import type { Verdict, ConfidenceLevel, RunStatus, RehearsalPhase } from "../../shared/contracts.js";

// Strip ANSI codes for assertion purposes
function strip(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1B\[[0-9;]*m/g, "");
}

const VERDICTS: Verdict[] = [
  "preserved",
  "intentional_change",
  "regression",
  "potentially_affected",
  "not_exercised",
];

const CONFIDENCE_LEVELS: ConfidenceLevel[] = [
  "confirmed",
  "test_derived",
  "contract_derived",
  "inferred",
];

const STATUSES: RunStatus[] = ["running", "completed", "failed", "build_failed"];

describe("verdictSymbol", () => {
  for (const verdict of VERDICTS) {
    it(`returns a non-empty symbol for "${verdict}"`, () => {
      const sym = strip(verdictSymbol(verdict));
      expect(sym.trim()).toBeTruthy();
    });
  }

  it("returns green-colored symbol for preserved", () => {
    // chalk may be disabled in test env; test structural shape instead
    const sym = verdictSymbol("preserved");
    expect(sym).toContain("✓");
  });

  it("returns red-colored symbol for regression", () => {
    const sym = verdictSymbol("regression");
    expect(sym).toContain("✗");
  });
});

describe("verdictLabel", () => {
  for (const verdict of VERDICTS) {
    it(`returns non-empty label for "${verdict}"`, () => {
      const label = strip(verdictLabel(verdict));
      expect(label.trim()).toBeTruthy();
    });
  }

  it("includes the word 'regression' for regression verdict", () => {
    expect(strip(verdictLabel("regression"))).toContain("regression");
  });

  it("includes 'preserved' for preserved verdict", () => {
    expect(strip(verdictLabel("preserved"))).toContain("preserved");
  });
});

describe("confidenceLabel", () => {
  for (const level of CONFIDENCE_LEVELS) {
    it(`returns a non-empty label for "${level}"`, () => {
      const label = strip(confidenceLabel(level));
      expect(label.trim()).toBeTruthy();
    });
  }

  it("includes the word 'test-derived' for test_derived", () => {
    expect(strip(confidenceLabel("test_derived"))).toContain("test-derived");
  });
});

describe("phaseLabel", () => {
  for (const phase of PHASE_ORDER) {
    it(`returns a non-empty human label for phase "${phase}"`, () => {
      const label = phaseLabel(phase as RehearsalPhase);
      expect(label.trim()).toBeTruthy();
    });
  }

  it("returns 'Loading repository' for loading_repository", () => {
    expect(phaseLabel("loading_repository")).toBe("Loading repository");
  });
});

describe("statusIndicator", () => {
  for (const status of STATUSES) {
    it(`returns non-empty indicator for "${status}"`, () => {
      const indicator = strip(statusIndicator(status));
      expect(indicator.trim()).toBeTruthy();
    });
  }
});

describe("PHASE_ORDER", () => {
  it("contains 11 phases (10 pipeline + completed)", () => {
    expect(PHASE_ORDER).toHaveLength(11);
  });

  it("starts with loading_repository", () => {
    expect(PHASE_ORDER[0]).toBe("loading_repository");
  });

  it("ends with completed", () => {
    expect(PHASE_ORDER[PHASE_ORDER.length - 1]).toBe("completed");
  });
});

describe("renderBehavioralDiffTable", () => {
  it("quotes declarations and names an override, without letting them write to the terminal", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      renderBehavioralDiffTable(
        [{
          journey_id: "j", journey_name: "Stock", verdict: "intentional_change", is_expected_change: true,
          declarations: [{ path: "body.stock", change: "any", reason: "fine\u001b[2J" }], overrides_protected_behavior: "pb-1", overrides_protected_behaviors: ["pb-1", "pb-2"],
        }],
        { total_journeys: 1, total_scenarios: 1, preserved: 0, intentional_changes: 1, regressions: 0, not_exercised: 0, potentially_affected: 0, declared_overrides: 1, verdict: "review_required" },
      );
      const text = log.mock.calls.flat().join("\n");
      expect(text).toContain("overrides protected behavior pb-1, pb-2");
      expect(strip(text)).toContain("No regressions, but review required (1 journey overrides protected behavior)");
      expect(text).toContain('"body.stock" any: "fine\\u001b[2J"');
      expect(text).not.toContain("\u001b[2J");
    } finally {
      log.mockRestore();
    }
  });

  const table = (row: Partial<BehavioralDiffRow>, summary: Partial<ReportSummary> = {}) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      renderBehavioralDiffTable(
        [{ journey_id: "j", journey_name: "Stock", verdict: "preserved", is_expected_change: false, ...row }],
        {
          total_journeys: 1, total_scenarios: 1, preserved: 0, intentional_changes: 0, regressions: 0, not_exercised: 0,
          potentially_affected: 0, verdict: "ready_to_merge", ...summary,
        },
      );
      return strip(log.mock.calls.flat().join("\n"));
    } finally {
      log.mockRestore();
    }
  };

  it("is ready to merge only when nothing needs a look", () => {
    expect(table({})).toContain("✓ No regressions — ready to merge");
    const affected = table({ verdict: "potentially_affected" }, { potentially_affected: 1, verdict: "review_required" });
    expect(affected).toContain("No regressions, but review required");
    const broken = table({ verdict: "not_exercised", pr_broke: true }, { not_exercised: 1, pr_broke: 1, verdict: "build_failed" });
    expect(broken).toContain("✗ 1 journey broken by this PR");
    for (const text of [affected, broken]) expect(text).not.toContain("ready to merge");
    expect(table({ verdict: "regression", pr_broke: true }, { regressions: 2, pr_broke: 2 })).toMatch(/2 regressions detected[^]*2 journeys broken by this PR/);
  });

  it("prints the note of a row, whatever its verdict", () => {
    expect(table({ verdict: "potentially_affected", note: "protected field is unstable on base" })).toContain(
      "Stock: protected field is unstable on base",
    );
  });
});
