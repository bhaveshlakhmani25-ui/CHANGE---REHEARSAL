import { describe, expect, it } from 'vitest';
import { mdCell, renderMarkdownReport } from '../../cli/views/MarkdownReport.js';
import { SHOPFLOW_REPORT } from '../mocks/engineMock.js';
import type { RehearsalReport } from '../../shared/contracts.js';

const report = (patch: (r: RehearsalReport) => void = () => {}) => {
  const r = structuredClone(SHOPFLOW_REPORT) as RehearsalReport;
  patch(r);
  return r;
};

describe('mdCell', () => {
  it('escapes table pipes', () => expect(mdCell('a|b')).toBe('a\\|b'));
  it('escapes a backslash before a pipe', () => expect(mdCell('x\\|y')).toBe('x\\\\\\|y'));
  it('never emits raw HTML', () => expect(mdCell('<script>x</script>')).not.toContain('<'));
  it('flattens newlines', () => expect(mdCell('l1\nl2')).toBe('l1 l2'));
  it('caps long values', () => {
    const cell = mdCell('x'.repeat(500));
    expect(cell).toHaveLength(121);
    expect(cell.endsWith('…')).toBe(true);
  });
});

describe('renderMarkdownReport', () => {
  it('leads with the verdict and counts', () => {
    const md = renderMarkdownReport(report());
    expect(md.split('\n')[0]).toBe('## Change Rehearsal: Review required');
    expect(md).toContain('1 regressions');
  });

  it('lists regressions before journeys that were not exercised', () => {
    const md = renderMarkdownReport(report());
    expect(md.indexOf('### Regressions')).toBeGreaterThan(-1);
    expect(md.indexOf('### Regressions')).toBeLessThan(md.indexOf('### Not exercised'));
  });

  it('puts journeys the PR broke first', () => {
    const md = renderMarkdownReport(
      report((r) => {
        r.behavioral_diff_rows[3].pr_broke = true;
        r.summary.pr_broke = 1;
      }),
    );
    expect(md).toContain('1 broken by PR');
    expect(md.indexOf('### Broken by this PR')).toBeGreaterThan(-1);
    expect(md.indexOf('### Broken by this PR')).toBeLessThan(md.indexOf('### Regressions'));
  });

  it('a clean report has no sections and is ready to merge', () => {
    const md = renderMarkdownReport(
      report((r) => {
        r.behavioral_diff_rows.forEach((row) => (row.verdict = 'preserved'));
        r.regressions = [];
        r.summary = { ...r.summary, regressions: 0, not_exercised: 0, potentially_affected: 0, intentional_changes: 0, verdict: 'ready_to_merge' };
      }),
    );
    expect(md.split('\n')[0]).toBe('## Change Rehearsal: Ready to merge');
    expect(md).not.toContain('###');
  });

  it('escapes journey values inside the regression table', () => {
    const md = renderMarkdownReport(
      report((r) => {
        r.regressions[0].evidence.candidate_observation.raw_output = '{"x":"a|b<img src=x>"}';
      }),
    );
    expect(md).toContain('a\\|b&lt;img');
    expect(md).not.toContain('<img');
  });

  it('shows each changed field with its base and PR value', () => {
    const md = renderMarkdownReport(
      report((r) => {
        r.regressions[0].evidence.baseline_observation.raw_output =
          '{"status":200,"headers":{"content-type":"application/json"},"body":{"id":"p-99","name":"Widget","stock":3}}';
        r.regressions[0].evidence.candidate_observation.raw_output =
          '{"status":200,"headers":{"cache-control":"max-age=60","content-type":"application/json"},"body":{"id":"p-99","name":"Widget","stock":1}}';
      }),
    );
    expect(md).toContain('| body.stock | 3 | 1 |');
    expect(md).toContain('| headers.cache-control | (absent) | max-age=60 |');
    expect(md).not.toContain('body.name');
  });

  it('counts a broken journey once and headlines it', () => {
    const md = renderMarkdownReport(
      report((r) => {
        r.behavioral_diff_rows[3].pr_broke = true; // verdict not_exercised
        r.summary.pr_broke = 1;
        r.summary.verdict = 'build_failed';
      }),
    );
    expect(md.split('\n')[0]).toBe('## Change Rehearsal: Broken by this PR');
    expect(md).toContain('0 not exercised');
  });
});
