/** `run --local`: the engine runs in-process, with no API server (the CI path). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCommand } from '../../cli/commands/run.js';
import { EXIT } from '../../cli/utils/exitCodes.js';

let out: string[];
let err: string[];
const saved = { log: console.log, error: console.error, summary: process.env.GITHUB_STEP_SUMMARY };
let summaryFile: string;

beforeEach(() => {
  out = [];
  err = [];
  console.log = (...a: unknown[]) => void out.push(a.join(' '));
  console.error = (...a: unknown[]) => void err.push(a.join(' '));
  summaryFile = path.join(mkdtempSync(path.join(tmpdir(), 'cr-summary-')), 'summary.md');
  process.env.GITHUB_STEP_SUMMARY = summaryFile;
});

afterEach(() => {
  console.log = saved.log;
  console.error = saved.error;
  if (saved.summary === undefined) delete process.env.GITHUB_STEP_SUMMARY;
  else process.env.GITHUB_STEP_SUMMARY = saved.summary;
});

const run = (candidate: string, out: 'markdown' | 'table' = 'markdown') =>
  runCommand({ repo: 'ShopFlow', base: 'main', candidate, local: true, out });

describe('run --local', () => {
  it('fails on the cache regression and prints only Markdown to stdout', async () => {
    expect(await run('feature/product-cache')).toBe(EXIT.REGRESSIONS);
    const stdout = out.join('\n');
    expect(stdout.startsWith('## Change Rehearsal: Review required')).toBe(true);
    expect(stdout).toContain('### Regressions');
    expect(readFileSync(summaryFile, 'utf8')).toContain('### Regressions');
  });

  it('passes the behavior-preserving refactor', async () => {
    expect(await run('refactor/route-helpers')).toBe(EXIT.OK);
  });

  it('fails with its own code when the PR breaks a journey', async () => {
    expect(await run('bug/checkout-crash')).toBe(EXIT.PR_BROKE_JOURNEY);
    expect(out.join('\n')).toContain('### Broken by this PR');
  });

  it('reports a missing branch without a stack trace', async () => {
    expect(await run('no-such-branch')).toBe(EXIT.EXECUTION_FAILURE);
    const stderr = err.join('\n');
    expect(stderr).toContain('no-such-branch');
    expect(stderr).not.toMatch(/^\s+at /m);
  });

  it('writes no summary file when GITHUB_STEP_SUMMARY is unset', async () => {
    delete process.env.GITHUB_STEP_SUMMARY;
    expect(await run('refactor/route-helpers', 'table')).toBe(EXIT.OK);
    expect(existsSync(summaryFile)).toBe(false);
  });

  it('still exits with the report code when the job summary cannot be written', async () => {
    process.env.GITHUB_STEP_SUMMARY = tmpdir(); // a directory: appendFileSync throws
    expect(await run('feature/product-cache')).toBe(EXIT.REGRESSIONS);
    expect(err.join('\n')).toContain('job summary');
  });
});
