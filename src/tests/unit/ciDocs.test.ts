/** The workflow in docs/ci.md puts the engine's error output, which can quote the PR, into a comment. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

it('the error output cannot leave its code block', () => {
  const command = readFileSync(new URL('../../../docs/ci.md', import.meta.url), 'utf8').match(/^ *(\{ echo .*could not run.*)$/m)![1];
  const dir = mkdtempSync(path.join(tmpdir(), 'cr-ci-'));
  writeFileSync(path.join(dir, 'rehearsal.err'), 'Rehearsal failed: x\n```\n@user\r@org/team \u001b[31m![i](http://evil.test)\n\n~~~\n');
  execFileSync('bash', ['-c', command], { cwd: dir, env: { ...process.env, code: '2' } });

  const [title, blank, ...output] = readFileSync(path.join(dir, 'rehearsal.md'), 'utf8').split('\n');
  expect([title, blank]).toEqual(['## Change Rehearsal: could not run (exit 2)', '']);
  expect(output.join('\n')).toContain('Rehearsal failed: x');
  // An indented block has no fence to close: it goes on as long as every line is indented.
  for (const line of output.filter((l) => l.trim())) expect(line).toMatch(/^ {4}/);
  expect(output.join('')).not.toMatch(/[\r\u001b]/);
});
