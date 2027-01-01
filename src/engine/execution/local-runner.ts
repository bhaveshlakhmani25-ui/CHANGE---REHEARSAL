/**
 * Change Rehearsal — local runner
 *
 * Checks out a git ref into its own worktree and starts the service there on a
 * free port, so baseline and candidate run side by side without touching the
 * user's working copy.
 *
 * shortcut: local processes, not isolated containers. Fine for repos you trust;
 * hosted runs (Phase 2) must use a sandboxed microVM instead.
 */

import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { EngineError } from '../errors.js';
import { haltIfInterrupted, liveDirs, liveServices } from './cleanup.js';

const exec = promisify(execFile);

/** How long a service may take to shut down by itself. A cancelled GitHub job leaves about 10 s for everything. */
const STOP_GRACE_MS = 2000;

export interface Worktree {
  dir: string;
  remove(): Promise<void>;
}

export async function addWorktree(repoPath: string, ref: string, label: string): Promise<Worktree> {
  await haltIfInterrupted();
  const dir = await mkdtemp(path.join(tmpdir(), `rehearsal-${label}-`));
  const added = exec('git', ['-C', repoPath, 'worktree', 'add', '--detach', dir, ref]);
  const remove = async () => {
    await added.catch(() => undefined); // an interrupted run can get here while git is still writing
    await exec('git', ['-C', repoPath, 'worktree', 'remove', '--force', dir]).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
    liveDirs.delete(remove);
  };
  liveDirs.add(remove);
  try {
    await added;
  } catch (err) {
    await remove();
    throw new EngineError('GIT_REF_NOT_FOUND', `Could not check out "${ref}": ${stderrOf(err)}`, err);
  }
  return { dir, remove };
}

export interface RunningService {
  baseUrl: string;
  /** Resolves when the service and everything it started are gone. Never throws. */
  stop(): Promise<void>;
}

export async function startService(
  dir: string,
  command: string,
  healthPath: string,
  timeoutMs = 20_000,
  extraEnv?: Record<string, string>,
): Promise<RunningService> {
  const port = await freePort();
  await haltIfInterrupted();
  const child = spawn('sh', ['-c', command], {
    cwd: dir,
    env: { ...process.env, PORT: String(port), NODE_ENV: 'test', ...extraEnv },
    detached: true, // own process group, so stop() also kills grandchildren
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let stderr = '';
  child.stderr?.on('data', (chunk) => (stderr = (stderr + chunk).slice(-2000)));
  let exited: number | null = null;
  child.on('exit', (code) => (exited = code ?? -1));

  /** False once the whole process group is gone. */
  const signalGroup = (signal: NodeJS.Signals | 0): boolean => {
    try {
      return child.pid !== undefined && process.kill(-child.pid, signal);
    } catch {
      return false;
    }
  };
  const stop = async () => {
    if (!liveServices.has(live)) return; // the system may have given the id to another process by now
    signalGroup('SIGTERM');
    const grace = Date.now() + STOP_GRACE_MS;
    // The extra second is for the kill to take effect; a zombie nobody collects must not hold up the run.
    while (signalGroup(0) && Date.now() < grace + 1000) {
      if (Date.now() >= grace) signalGroup('SIGKILL');
      await new Promise((r) => setTimeout(r, 25));
    }
    liveServices.delete(live);
  };
  const live = { stop, kill: () => void signalGroup('SIGKILL') };
  liveServices.add(live);

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (exited !== null) {
      await stop(); // the command may have left processes behind
      throw new EngineError('SERVICE_START_FAILED', `"${command}" exited with code ${exited}. ${stderr.trim()}`);
    }
    try {
      const res = await fetch(baseUrl + healthPath, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return { baseUrl, stop };
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  await stop();
  throw new EngineError('SERVICE_HEALTH_CHECK_TIMEOUT', `${baseUrl}${healthPath} not healthy after ${timeoutMs}ms. ${stderr.trim()}`);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

function stderrOf(err: unknown): string {
  const e = err as { stderr?: string; message?: string };
  return (e.stderr || e.message || String(err)).trim();
}
