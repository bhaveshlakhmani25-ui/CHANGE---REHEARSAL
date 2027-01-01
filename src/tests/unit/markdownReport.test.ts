import { describe, expect, it } from 'vitest';
import { mdCell, renderMarkdownReport } from '../../cli/views/MarkdownReport.js';
import { SHOPFLOW_REPORT } from '../mocks/engineMock.js';
import type { BehavioralDiffRow, RehearsalReport } from '../../shared/contracts.js';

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
  const Z = '\u200b'; // zero-width space: invisible, and stops GitHub from linking
  it.each([
    ['a link', '[x](https://evil.test)', `\\[x\\](https:${Z}//evil.test)`],
    ['an image', '![x](http://evil.test/a.png)', `!\\[x\\](http:${Z}//evil.test/a.png)`],
    ['a reference link', '[x][y]', '\\[x\\]\\[y\\]'],
    ['a bare URL', 'see HTTPS://evil.test', `see HTTPS:${Z}//evil.test`],
    ['a www address', 'see www.evil.test', `see www${Z}.evil.test`],
    ['mentions and mail addresses', '@user @org/team a@b.test', `@${Z}user @${Z}org/team a@${Z}b.test`],
    ['an issue reference', 'org/repo#12', `org/repo#${Z}12`],
    ['a link behind an escaped bracket', '\\[x](y)', '\\\\\\[x\\](y)'],
    ['control characters', 'a\u001b[31mb\u0000c\u009bd\u007f', 'a\\[31mbcd'],
    ['a mention and a URL hidden by control characters', '@\u0001user https:\u0000//x', `@${Z}user https:${Z}//x`],
  ])('neutralises %s', (_name, value, safe) => expect(mdCell(value)).toBe(safe));
  it.each(['body.items.unit_price', 'public, max-age=60', '12.5', '{"x":1}', 'a (b) - c: d!', '2027-01-01T10:00:00Z'])(
    'leaves %s as it is', (value) => expect(mdCell(value)).toBe(value),
  );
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

  it.each([
    ['a journey is potentially affected', { verdict: 'potentially_affected' }],
    ['a protected behavior is overridden', { verdict: 'intentional_change', overrides_protected_behavior: 'pb-1' }],
  ] as [string, Partial<BehavioralDiffRow>][])('asks for a review when %s', (_name, patch) => {
    const md = renderMarkdownReport(
      report((r) => {
        r.behavioral_diff_rows.forEach((row) => (row.verdict = 'preserved'));
        Object.assign(r.behavioral_diff_rows[0], patch);
        r.regressions = [];
        r.summary = { ...r.summary, regressions: 0, verdict: 'ready_to_merge' };
      }),
    );
    expect(md.split('\n')[0]).toBe('## Change Rehearsal: Review required');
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

  it('says outside any collapsed block how many declarations were already on base', () => {
    const md = renderMarkdownReport(report((r) => Object.assign(r, { stale_declarations: 2, noise_pass: { ran: true } })));
    expect(md.slice(0, md.indexOf('<details>'))).toContain('expected.json ignored because they are already on base: 2.');
  });

  it('says outside any collapsed block that a seed step failed', () => {
    const md = renderMarkdownReport(report((r) => Object.assign(r, { seed_failure: 'on <base>', noise_pass: { ran: true } })));
    expect(md.slice(0, md.indexOf('<details>'))).toContain('Seed step failed: on &lt;base&gt;.');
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

  const coverage = {
    journeys: [{ journey_id: 'j|1', touches_change: true }, { journey_id: 'j|2', touches_change: false }],
    unexercised: [{ file: 'src/<b>|x.js', lines: [3, 4, 5, 9] }],
    unreliable_files: [] as string[],
  };
  const LIMITS = [/Node services/, /transpiled or bundled/, /worker threads and cluster workers/, /after a response .* next journey/];

  it('lists the changed lines no journey ran, and the limits, in a collapsed block', () => {
    const md = renderMarkdownReport(report((r) => (r.coverage = coverage)));
    const block = md.slice(md.indexOf('<details>'), md.indexOf('</details>'));
    expect(block).toContain('<summary>Changed lines no journey ran (4)</summary>');
    expect(block).toContain('- src/&lt;b&gt;\\|x.js: 3–5, 9');
    expect(block).toContain('Ran changed lines: j\\|1');
    expect(block).toContain('Did not run a changed JavaScript or TypeScript line: j\\|2');
    for (const limit of LIMITS) expect(block).toMatch(limit);
  });

  it('does not claim that a journey misses the change when a file could not be mapped', () => {
    const md = renderMarkdownReport(
      report((r) => (r.coverage = { ...coverage, unexercised: [], unreliable_files: ['src/<i>.ts'] })),
    );
    expect(md).toContain('<summary>Coverage incomplete</summary>');
    expect(md).toContain('- src/&lt;i&gt;.ts');
    expect(md).toContain('Ran changed lines: j\\|1');
    expect(md).not.toMatch(/did not run|no journey ran|j\\\|2/i);
  });

  it('says why coverage is unavailable and claims nothing else', () => {
    const md = renderMarkdownReport(
      report((r) => (r.coverage = { journeys: [], unexercised: [], unreliable_files: [], unavailable: 'no <answer>' })),
    );
    expect(md).toContain('<summary>Coverage unavailable</summary>');
    // Visible without opening the block: the reason can be that the PR needed a second start.
    expect(md.slice(0, md.indexOf('<details>'))).toContain('Coverage unavailable: no &lt;answer&gt;.');
    expect(md).not.toMatch(/changed line/i);
  });

  it('never cuts the reason coverage is unavailable', () => {
    const unavailable = `${'long reason '.repeat(20)}failing to start intermittently`;
    const md = renderMarkdownReport(report((r) => (r.coverage = { journeys: [], unexercised: [], unreliable_files: [], unavailable })));
    expect(md).toContain(`Coverage unavailable: ${unavailable}.`);
  });

  it('claims nothing about a change without JavaScript or TypeScript', () => {
    const md = renderMarkdownReport(
      report((r) => (r.coverage = { journeys: [{ journey_id: 'readme', touches_change: false }], unexercised: [], unreliable_files: [] })),
    );
    expect(md).toContain('<summary>No unexercised JavaScript or TypeScript changes found</summary>');
    expect(md).toContain('Did not run a changed JavaScript or TypeScript line: readme');
  });

  it('caps a long coverage list', () => {
    const md = renderMarkdownReport(
      report((r) => {
        const lines = Array.from({ length: 30 }, (_, i) => i * 2 + 1);
        r.coverage = { ...coverage, unexercised: Array.from({ length: 60 }, (_, i) => ({ file: `f${i}.js`, lines })) };
      }),
    );
    expect(md).toContain('- f0.js: 1, 3, 5, 7, 9, 11, 13, 15, …and 22 more');
    expect(md).toContain('- …and 10 more');
    expect(md).not.toContain('f50.js');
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

    it('names every overridden behavior in full', () => {
      const ids = ['pb-<1>', ...Array.from({ length: 10 }, (_, i) => `pb-with-a-long-name-${i}`)];
      const md = renderMarkdownReport(
        report((r) => {
          Object.assign(r.behavioral_diff_rows[1], {
            verdict: 'intentional_change', declarations: [declared],
            overrides_protected_behavior: ids[0], overrides_protected_behaviors: ids,
          });
        }),
      );
      expect(md).toContain(`overrides protected behavior pb-&lt;1&gt;, ${ids.slice(1).join(', ')}\n`);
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

    /** `n` different declarations. */
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...declared, path: `body.plain${i}` }));

    it('puts declarations that override first and does not drop them with the others', () => {
      const overrides = Array.from({ length: 10 }, (_, i) => ({ ...declared, path: `body.protected${i}`, overrides: ['pb-1'] }));
      const md = renderMarkdownReport(
        report((r) => {
          Object.assign(r.behavioral_diff_rows[1], {
            verdict: 'intentional_change', overrides_protected_behavior: 'pb-1',
            declarations: [...many(30), ...overrides],
          });
        }),
      );
      for (const o of overrides) expect(md).toContain(`declared: ${o.path} added`);
      expect(md.indexOf('body.protected9')).toBeLessThan(md.indexOf('body.plain0'));
      expect(md.match(/declared: body\.plain/g)).toHaveLength(8);
      expect(md).toContain('  - …and 22 more declared');
    });

    it('caps a long list and says so', () => {
      const md = renderMarkdownReport(
        report((r) => {
          Object.assign(r.behavioral_diff_rows[1], { verdict: 'intentional_change', declarations: many(30) });
        }),
      );
      expect(md.match(/declared: body\.plain/g)).toHaveLength(8);
      expect(md).toContain('  - …and 22 more declared');
    });

    it('quotes a repeated declaration once', () => {
      const md = renderMarkdownReport(
        report((r) => {
          Object.assign(r.behavioral_diff_rows[1], { verdict: 'intentional_change', declarations: [declared, { ...declared }, declared] });
        }),
      );
      expect(md.split(QUOTE)).toHaveLength(2);
      expect(md).not.toContain('more declared');
    });

    it('caps overriding declarations far later, and says so', () => {
      const md = renderMarkdownReport(
        report((r) => {
          Object.assign(r.behavioral_diff_rows[1], {
            verdict: 'intentional_change', overrides_protected_behavior: 'pb-1',
            declarations: many(70).map((d) => ({ ...d, overrides: ['pb-1'] })),
          });
        }),
      );
      expect(md.match(/declared: body\.plain/g)).toHaveLength(50);
      expect(md).toContain('  - …and 20 more overriding');
    });
  });

  describe('changed fields outside regressions', () => {
    const affected = (patch: Partial<BehavioralDiffRow>) =>
      renderMarkdownReport(
        report((r) => Object.assign(r.behavioral_diff_rows[1], { journey_name: 'Price', verdict: 'potentially_affected', ...patch })),
      );

    it('shows what really changed, and which of it was declared', () => {
      const md = affected({
        changed_fields: [
          { path: 'body.a|b', base: 1, candidate: '<b>' },
          { path: 'headers.etag', base: undefined, candidate: 'x', declared: true },
          { path: 'body.gone', base: null, candidate: undefined },
        ],
      });
      expect(md).toContain('- Price\n  - body.a\\|b: 1 → &lt;b&gt;\n  - body.gone: null → (absent)\n  - headers.etag: (absent) → x (declared)');
    });

    it('puts overriding fields first, lists a repeated change once, and counts what it leaves out', () => {
      const plain = Array.from({ length: 12 }, (_, i) => ({ path: `body.f${i}`, base: 1, candidate: 2 }));
      const md = affected({
        verdict: 'intentional_change', overrides_protected_behavior: 'pb-1',
        changed_fields: [...plain, ...plain, { path: 'body.stock', base: 1, candidate: 3, declared: true, overrides: ['pb-1'] }],
      });
      expect(md).toContain('overrides protected behavior pb-1\n  - body.stock: 1 → 3 (declared, overrides)\n  - body.f0: 1 → 2\n');
      expect(md.match(/body\.f\d+: 1 → 2/g)).toHaveLength(7);
      expect(md).toContain('  - …and 5 more fields');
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

  describe('GitHub comment limit', () => {
    const LIMIT = 65_536;
    const long = (i: number) => `${i} `.padEnd(118, 'x');
    const repeat = <T,>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
    const affected = (n: number) =>
      repeat(n, (i): BehavioralDiffRow => ({ journey_id: `a${i}`, journey_name: `affected${long(i)}`, verdict: 'potentially_affected', is_expected_change: false }));
    const noisy = (r: RehearsalReport) => {
      r.noise_pass = { ran: true };
      r.suppressed_noise = repeat(50, (i) => ({
        journey_id: long(i), step_index: 1, path: long(i), kind: 'changed', base_a: long(i), base_b: long(i), candidate: long(i), reason: 'base_unstable',
      }));
      r.coverage = { journeys: [], unexercised: repeat(50, (i) => ({ file: long(i), lines: [i + 1] })), unreliable_files: [] };
    };

    it('drops the collapsed blocks first, and nothing else', () => {
      const md = renderMarkdownReport(
        report((r) => {
          noisy(r);
          r.behavioral_diff_rows.push(...affected(300));
        }),
      );
      expect(md.length).toBeLessThanOrEqual(LIMIT);
      expect(md).not.toMatch(/<\/?(details|summary)>/);
      expect(md).toContain('Suppressed noise and coverage details are left out');
      expect(md.match(/^- affected/gm)).toHaveLength(300);
      expect(md).toContain('<sub>main');
    });

    it('then cuts at a line boundary, keeping headline, counts, regressions and overrides', () => {
      const overriding = repeat(300, (i): BehavioralDiffRow => ({
        journey_id: `o${i}`, journey_name: `override${long(i)}`, verdict: 'intentional_change', is_expected_change: true,
        overrides_protected_behavior: 'pb-1',
        declarations: repeat(60, (k) => ({ path: `body.${long(k)}`, change: 'any', reason: long(k), overrides: ['pb-1'] })),
      }));
      const md = renderMarkdownReport(
        report((r) => {
          noisy(r);
          r.coverage!.unavailable = 'started again';
          r.regressions = repeat(2000, (i) => ({ ...r.regressions[0], journey_name: `regressed${long(i)}` }));
          r.behavioral_diff_rows.push(
            ...affected(500),
            ...overriding,
            ...affected(500).map((row) => ({ ...row, journey_name: `broken${row.journey_name}`, pr_broke: true as const })),
          );
        }),
      );
      expect(md.length).toBeLessThanOrEqual(LIMIT);
      const lines = md.split('\n');
      expect(lines[0]).toBe('## Change Rehearsal: Broken by this PR');
      expect(lines[2]).toContain('500 broken by PR');
      expect(md).toContain('Coverage unavailable: started again.');
      expect(md).toMatch(/^- brokenaffected0 /m);
      expect(md).toMatch(/^\| regressed0 .*\|$/m);
      expect(md).toMatch(/^- override0 .*overrides protected behavior pb-1$/m);
      // Every line that is left is whole.
      for (const line of lines.filter((l) => l.startsWith('| regressed'))) expect(line).toMatch(/ \|$/);
      expect(md).toContain('_…cut here to fit');
      expect(md).toContain('<sub>main');
    });
  });

  const opinion = {
    suggestion: 'likely_intended' as const, intent_quote: 'cache <b>|', field: 'body.`stock`', diff_quote: `</details>${'x'.repeat(500)}`,
  };

  it('shows the advisor notes of regressions and potentially affected journeys, escaped and capped', () => {
    const md = renderMarkdownReport(
      report((r) => {
        r.behavioral_diff_rows = (['regression', 'potentially_affected'] as const).map((verdict) => ({
          ...r.behavioral_diff_rows[0], journey_name: `j|${verdict}`, verdict, advisor: opinion,
        }));
      }),
    );
    const note = 'advisor (not a verdict): likely intended; intent "cache &lt;b&gt;\\|", field body.\\`stock\\`, diff "&lt;/details&gt;xxx';
    const regressions = md.slice(md.indexOf('### Regressions'), md.indexOf('### Potentially affected'));
    // A blank line ends the table, so the note is not read as one of its rows.
    expect(regressions).toContain(`|\n\n- j\\|regression: ${note}`);
    expect(md.slice(md.indexOf('### Potentially affected'))).toContain(`- j\\|potentially_affected\n  - ${note}`);
    expect(md).not.toContain('</details>');
    expect(md).not.toContain('x'.repeat(200));
  });

  it('says why the advisor is unavailable', () => {
    const md = renderMarkdownReport(
      report((r) => {
        r.behavioral_diff_rows[0] = {
          ...r.behavioral_diff_rows[0], verdict: 'potentially_affected', advisor: { unavailable: 'no <answer>' },
        };
      }),
    );
    expect(md).toContain('advisor (not a verdict): unavailable, no &lt;answer&gt;');
  });

  it('has no advisor note without an advisor', () => {
    expect(renderMarkdownReport(report())).not.toContain('advisor');
  });
});
