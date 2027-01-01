/** `run --local`: the engine runs in-process, with no API server (the CI path). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { runCommand } from '../../cli/commands/run.js';
import { createApiServer } from '../../server/index.js';
import { EXIT } from '../../cli/utils/exitCodes.js';
import { SHOPFLOW_REPORT } from '../mocks/engineMock.js';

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

describe('run --out table', () => {
  it('says on stderr why there is no coverage', async () => {
    const report = structuredClone(SHOPFLOW_REPORT);
    report.coverage = { journeys: [], unexercised: [], unreliable_files: [], unavailable: 'started again' };
    const server = createServer((req, res) => {
      if (req.method === 'POST') return void res.writeHead(202).end('{"run_id":"r","status":"started","started_at":""}');
      res.end(JSON.stringify(req.url?.endsWith('/report') ? report : { run_id: 'r', status: 'completed', phase: 'completed', started_at: '' }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await runCommand({ repo: 'ShopFlow', base: 'main', candidate: 'x', out: 'table', apiUrl });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
    expect(err.join('\n')).toContain('Coverage unavailable: started again');
    expect(out.join('\n')).not.toContain('started again');
  });

  it('says nothing about coverage when it was collected', async () => {
    await run('refactor/route-helpers', 'table');
    expect(err.join('\n')).not.toContain('Coverage');
  });
});

describe('run --expect', () => {
  const declare = (content: string) => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'cr-expect-')), 'mine.json');
    writeFileSync(file, content);
    return file;
  };
  const overrides = JSON.stringify([
    { path: 'body.stock', change: 'any', reason: 'stale reads are fine' },
    { path: 'headers.cache-control', change: 'added', reason: 'cacheable' },
  ]);
  const cachePr = { repo: 'ShopFlow', base: 'main', candidate: 'feature/product-cache', out: 'json' as const };

  it('passes a protected change that is declared, and counts the override', async () => {
    expect(await runCommand({ ...cachePr, local: true, expect: declare(overrides) })).toBe(EXIT.OK);
    expect(JSON.parse(out.join('\n')).summary).toMatchObject({ regressions: 0, declared_overrides: 1 });
  });

  it('sends the declarations to the server', async () => {
    const server = createApiServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      expect(await runCommand({ ...cachePr, apiUrl, expect: declare(overrides) })).toBe(EXIT.OK);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 30_000);

  it.each([
    ['missing', () => path.join(tmpdir(), 'cr-nope.json')],
    ['not JSON', () => declare('SECRET')],
    ['invalid', () => declare('[{"path":"SECRET"}]')],
  ])('exits 3 before starting anything when the file is %s', async (_name, file) => {
    for (const local of [true, false]) {
      // Nothing listens on port 1, so reaching for the server would be exit 2.
      expect(await runCommand({ ...cachePr, local, apiUrl: 'http://127.0.0.1:1', expect: file() })).toBe(EXIT.INVALID_CONFIG);
    }
    expect(err.join('\n')).toContain('--expect');
    expect(err.join('\n')).not.toMatch(/SECRET|running_baseline|loading_repository/);
    expect(out).toEqual([]);
  });
});
