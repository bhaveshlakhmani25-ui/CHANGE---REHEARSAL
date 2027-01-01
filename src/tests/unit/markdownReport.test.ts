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

  it('uses changed_fields when the engine sent them, telling absent from null', () => {
    const md = renderMarkdownReport(
      report((r) => {
        r.regressions[0].evidence.baseline_observation.raw_output = '{"body":{"served_at_ms":1}}';
        r.regressions[0].evidence.candidate_observation.raw_output = '{"body":{"served_at_ms":2}}';
        r.regressions[0].evidence.changed_fields = [
          { path: 'body.stock', base: 1, candidate: 3 },
          { path: 'headers.cache-control', base: undefined, candidate: 'a|b' },
          { path: 'body.note', base: null, candidate: { x: 1 } },
        ];
      }),
    );
    expect(md).toContain('| body.stock | 1 | 3 |');
    expect(md).toContain('| headers.cache-control | (absent) | a\\|b |');
    expect(md).toContain('| body.note | null | {"x":1} |');
    expect(md).not.toContain('served_at_ms');
  });

  const noise = {
    journey_id: 'j|1', step_index: 2, path: 'body.<b>', kind: 'changed' as const,
    base_a: 'a|1', base_b: '</details>', candidate: 3, reason: 'base_unstable' as const,
  };
  const HONESTY =
    'Base was run twice. A field that varies only half the time is caught about half the time, so some noise can still show up as a difference.';

  it('lists suppressed noise in a collapsed block with every value escaped', () => {
    const md = renderMarkdownReport(
      report((r) => {
        r.noise_pass = { ran: true };
        r.suppressed_noise = [noise];
      }),
    );
    const block = md.slice(md.indexOf('<details>'), md.indexOf('</details>'));
    expect(block).toContain('| j\\|1 | 2 | body.&lt;b&gt; | a\\|1 | &lt;/details&gt; | 3 |');
    expect(block).toContain(HONESTY);
    expect(md.match(/<\/details>/g)).toHaveLength(1);
  });

  it('says so when more noise was suppressed than it lists', () => {
    const md = renderMarkdownReport(
      report((r) => {
        r.noise_pass = { ran: true };
        r.suppressed_noise = Array.from({ length: 60 }, () => noise);
      }),
    );
    expect(md).toContain('…and 10 more');
  });

  it('says why the noise pass was skipped, without claiming base ran twice', () => {
    const md = renderMarkdownReport(report((r) => (r.noise_pass = { ran: false, skipped_reason: 'no <seedPath>' })));
    expect(md).toContain('no &lt;seedPath&gt;');
    expect(md).not.toContain(HONESTY);
  });

  it('has no noise block for a report without a noise pass', () => {
    expect(renderMarkdownReport(report())).not.toContain('<details>');
  });

  it('marks a field an ignore rule covers instead of showing an absent second base run', () => {
    const { base_b: _, ...once } = noise;
    const md = renderMarkdownReport(report((r) => (r.suppressed_noise = [{ ...once, reason: 'ignore_rule' }])));
    expect(md).toContain('| a\\|1 | (ignore rule) | 3 |');
  });

  it('says absent, not null, for an ignored field that was added or removed', () => {
    const ignored = { journey_id: 'j', step_index: 2, path: 'body.x', reason: 'ignore_rule' as const };
    const md = renderMarkdownReport(
      report((r) => {
        r.suppressed_noise = [
          { ...ignored, kind: 'added', base_a: null, candidate: 7 },
          { ...ignored, kind: 'removed', base_a: 8, candidate: null },
          { ...ignored, kind: 'changed', base_a: null, candidate: 9 },
        ];
      }),
    );
    expect(md).toContain('| (absent) | (ignore rule) | 7 |');
    expect(md).toContain('| 8 | (ignore rule) | (absent) |');
    expect(md).toContain('| null | (ignore rule) | 9 |');
  });

  describe('declared changes', () => {
    const declared = { path: 'headers.<x>', change: 'added' as const, reason: 'a|b is meant' };
    const QUOTE = '  - declared: headers.&lt;x&gt; added: a\\|b is meant';
    const between = (md: string, from: string, to: string) => md.slice(md.indexOf(from), md.indexOf(to));

    it('quotes path, change and reason under an intended journey', () => {
      const md = renderMarkdownReport(
        report((r) => {
          Object.assign(r.behavioral_diff_rows[1], { journey_name: 'Details', verdict: 'intentional_change', declarations: [declared] });
        }),
      );
      expect(md).toContain(`### Intended changes\n\n- Details\n${QUOTE}`);
      expect(md).not.toContain('overrid');
    });

    it('lists overrides directly after regressions, and not again as plain intended changes', () => {
      const md = renderMarkdownReport(
        report((r) => {
          Object.assign(r.behavioral_diff_rows[1], {
            journey_name: 'Stock', verdict: 'intentional_change', declarations: [declared], overrides_protected_behavior: 'pb-<1>',
          });
          r.summary.declared_overrides = 1;
        }),
      );
      expect(md.match(/^### .*/gm)!.slice(0, 2)).toEqual(['### Regressions', '### Intended, overriding protected behavior']);
      expect(md).toContain(`- Stock: intended: overrides protected behavior pb-&lt;1&gt;\n${QUOTE}`);
      expect(md).not.toContain('### Intended changes');
      expect(md.split('\n')[2]).toContain('1 overriding protected behavior');
    });

    it('shows an override even when the journey is not intended as a whole', () => {
      const md = renderMarkdownReport(
        report((r) => {
          Object.assign(r.behavioral_diff_rows[1], {
            journey_name: 'Mixed', verdict: 'potentially_affected', declarations: [declared], overrides_protected_behavior: 'pb-1',
          });
        }),
      );
      expect(between(md, '### Intended, overriding', '### Potentially affected')).toContain('- Mixed');
      expect(between(md, '### Potentially affected', '<sub>')).toContain('- Mixed');
    });

    it('caps a long list and says so', () => {
      const md = renderMarkdownReport(
        report((r) => {
          Object.assign(r.behavioral_diff_rows[1], { verdict: 'intentional_change', declarations: Array.from({ length: 30 }, () => declared) });
        }),
      );
      expect(md.split(QUOTE)).toHaveLength(9);
      expect(md).toContain('  - …and 22 more declared');
    });
  });

  it('shows the note of a potentially affected journey', () => {
    const md = renderMarkdownReport(
      report((r) => {
        r.behavioral_diff_rows[0] = { ...r.behavioral_diff_rows[0], verdict: 'potentially_affected', note: 'unstable <x>' };
      }),
    );
    expect(md).toContain(': unstable &lt;x&gt;');
  });
});
