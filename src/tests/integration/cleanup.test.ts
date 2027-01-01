/** Nothing a run started may outlive it: not a stubborn service, and nothing at all when the run is interrupted. */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startService } from '../../engine/execution/local-runner.js';

let dir: string;
beforeEach(() => void (dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cr-cleanup-')))));
afterEach(() => {
  for (const pid of pids()) if (alive(pid)) process.kill(pid, 'SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

const pidFile = () => path.join(dir, 'pids');
const pids = () => (existsSync(pidFile()) ? readFileSync(pidFile(), 'utf8').trim().split('\n').map(Number) : []);
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const until = async (done: () => boolean, what: () => string) => {
  for (const end = Date.now() + 20_000; !done(); ) {
    if (Date.now() > end) throw new Error(`timed out waiting until ${what()}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** Ignores SIGTERM and never answers /hang. With `healthy` false it never becomes healthy either. */
const server = (healthy = true) => `
process.on('SIGTERM', () => {});
require('fs').appendFileSync(${JSON.stringify(pidFile())}, process.pid + '\\n');
require('http').createServer((req, res) => {
  if (req.url === '/hang') return require('fs').writeFileSync(${JSON.stringify(path.join(dir, 'hanging'))}, '');
  res.statusCode = ${healthy ? 200 : 503};
  res.end('{}');
}).listen(process.env.PORT, '127.0.0.1');
`;

describe('stopping a service', () => {
  it('ends one that ignores SIGTERM', async () => {
    writeFileSync(path.join(dir, 'server.js'), server());
    const service = await startService(dir, 'node server.js', '/health');
    expect(pids().map(alive)).toEqual([true]);
    await service.stop();
    expect(pids().map(alive)).toEqual([false]);
  }, 20_000);

  it('ends one that never became healthy', async () => {
    writeFileSync(path.join(dir, 'server.js'), server(false));
    await expect(startService(dir, 'node server.js', '/health', 1500)).rejects.toThrow('not healthy');
    expect(pids().map(alive)).toEqual([false]);
  }, 20_000);
});

describe('interrupting run --local', () => {
  const interrupt = async (signal: NodeJS.Signals, healthy: boolean, ready: () => boolean, times = 1) => {
    const repo = path.join(dir, 'repo');
    const temp = path.join(dir, 'tmp');
    mkdirSync(repo);
    mkdirSync(temp);
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
    writeFileSync(path.join(repo, 'server.js'), server(healthy));
    writeFileSync(path.join(repo, 'package.json'), '{"name":"svc"}');
    writeFileSync(path.join(repo, 'change-rehearsal.json'), JSON.stringify({
      service: { start: 'node server.js', healthPath: '/health' },
      journeys: [{ id: 'hang', name: 'Hang', steps: [{ description: 'hang', method: 'GET', path: '/hang' }] }],
    }));
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-q', '-b', 'pr');
    writeFileSync(path.join(repo, 'note.txt'), 'x');
    git('add', '.');
    git('commit', '-qm', 'pr');

    const cli = spawn(
      process.execPath,
      ['--import', 'tsx', 'src/cli/index.ts', 'run', '--repo', repo, '--base', 'main', '--candidate', 'pr', '--local', '--out', 'markdown'],
      { env: { ...process.env, TMPDIR: temp }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    cli.stdout.on('data', (d) => (stdout += d));
    cli.stderr.on('data', (d) => (stderr += d));
    const closed = new Promise<number | string | null>((r) => cli.on('close', (code, sig) => r(code ?? sig)));
    try {
      await until(ready, () => `the run was under way: ${stderr}`);
      for (let i = 0; i < times; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, 700));
        cli.kill(signal);
      }
      const code = await closed;
      return { code, stdout, stderr, worktrees: git('worktree', 'list').trim().split('\n').length, left: readdirSync(temp).filter((f) => f.includes('rehearsal')) };
    } finally {
      cli.kill('SIGKILL');
    }
  };

  it('stops the services, removes the worktrees and reports no verdict', async () => {
    const result = await interrupt('SIGTERM', true, () => existsSync(path.join(dir, 'hanging')));
    expect(result).toMatchObject({ code: 143, stdout: '', worktrees: 1, left: [] });
    expect(result.stderr).not.toMatch(/comparing|completed/);
    expect(pids().map(alive)).toEqual([false, false]);
  }, 40_000);

  it('does the same while a service is still starting', async () => {
    const result = await interrupt('SIGINT', false, () => pids().length === 1);
    expect(result).toMatchObject({ code: 130, stdout: '', worktrees: 1, left: [] });
    expect(pids().map(alive)).toEqual([false]);
  }, 40_000);

  it('exits at once on a second signal, and still leaves no service', async () => {
    const result = await interrupt('SIGINT', true, () => existsSync(path.join(dir, 'hanging')), 2);
    expect(result).toMatchObject({ code: 130, stdout: '' });
    await until(() => !pids().some(alive), () => 'the services were gone');
  }, 40_000);
});
