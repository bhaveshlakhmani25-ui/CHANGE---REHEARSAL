import { describe, expect, it } from 'vitest';
import { EXIT, exitCodeForReport } from '../../cli/utils/exitCodes.js';
import type { ReportSummary } from '../../shared/contracts.js';

const s = (o: Partial<ReportSummary>) => ({ summary: { regressions: 0, ...o } as ReportSummary });

describe('exitCodeForReport', () => {
  it('ok when clean', () => expect(exitCodeForReport(s({}))).toBe(EXIT.OK));
  it('regressions', () => expect(exitCodeForReport(s({ regressions: 2 }))).toBe(EXIT.REGRESSIONS));
  it('pr broke', () => expect(exitCodeForReport(s({ pr_broke: 1 }))).toBe(EXIT.PR_BROKE_JOURNEY));
  it('pr broke wins over regressions', () =>
    expect(exitCodeForReport(s({ pr_broke: 1, regressions: 3 }))).toBe(EXIT.PR_BROKE_JOURNEY));
  it('not_exercised alone passes', () => expect(exitCodeForReport(s({ not_exercised: 4 }))).toBe(EXIT.OK));
});
