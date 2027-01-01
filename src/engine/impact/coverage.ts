/**
 * Change Rehearsal — coverage impact
 *
 * Collects V8 coverage from a running Node service, one snapshot per journey.
 *
 * shortcut: Node main threads only; worker threads are not seen. Collect them
 * too when a real service does its work in workers.
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ACK_TIMEOUT_MS = 2000;
const POLL_MS = 20;
const STOP = 'stop';
const DUMP_NAME = /^coverage-(\d+)-\d+-(\d+)\.json$/; // pid, time, thread

/** What V8 recorded since the previous snapshot. The files live until the collector is disposed. */
export interface CoverageSnapshot {
  files: string[];
  /** Processes whose coverage for this period is lost: they hung, or died without a dump. */
  missing: number[];
}

export interface CoverageCollector {
  /** Pass to the service so that it, and every Node process it starts, records coverage. */
  env: Record<string, string>;
  /** Coverage since the last call. `null` when no process answered within 2 s. Never throws. */
  snapshot(): Promise<CoverageSnapshot | null>;
  /** Stop the recording and delete the files. Call after summarizeCoverage. Never throws. */
  dispose(): Promise<void>;
}

// Runs inside the service, so it may never throw there or keep the process alive.
// A trigger file, not a signal: the process group also holds `sh` and `npm`, which a signal would kill.
const PRELOAD = `'use strict';
try {
  const { readFileSync, writeFileSync } = require('node:fs');
  const v8 = require('node:v8');
  if (require('node:worker_threads').isMainThread) {
    const ack = __dirname + '/pids/' + process.pid;
    let last = '';
    writeFileSync(ack, '');
    const timer = setInterval(() => {
      try {
        const request = readFileSync(__dirname + '/trigger', 'utf8');
        if (request === last) return;
        last = request;
        if (request === '${STOP}') {
          clearInterval(timer);
          v8.stopCoverage();
        } else if (request) {
          v8.takeCoverage();
        }
        writeFileSync(ack, request);
      } catch {}
    }, ${POLL_MS});
    timer.unref();
  }
} catch {}
`;

export async function createCoverageCollector(): Promise<CoverageCollector> {
  const root = await mkdtemp(path.join(tmpdir(), 'rehearsal-coverage-'));
  const dumps = path.join(root, 'dumps');
  const pids = path.join(root, 'pids');
  const trigger = path.join(root, 'trigger');
  const preload = path.join(root, 'preload.cjs');
  await Promise.all([mkdir(dumps), mkdir(pids), writeFile(trigger, ''), writeFile(preload, PRELOAD)]);

  /** Send a request to every registered process; resolves when all live ones have answered. */
  async function ask(request: string): Promise<{ pid: number; acked: boolean; alive: boolean }[]> {
    await writeFile(trigger, request);
    const deadline = Date.now() + ACK_TIMEOUT_MS;
    for (;;) {
      const processes = await Promise.all(
        (await readdir(pids)).map(async (name) => ({
          pid: Number(name),
          acked: (await readFile(path.join(pids, name), 'utf8')) === request,
          alive: isAlive(Number(name)),
        })),
      );
      // shortcut: a wrapper blocked in execSync never answers, so each snapshot costs the full 2 s; skip such pids if that gets slow
      if (processes.every((p) => p.acked || !p.alive) || Date.now() >= deadline) return processes;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }

  const seen = new Set<string>();
  let requests = 0;

  return {
    env: {
      NODE_V8_COVERAGE: dumps,
      // Node's NODE_OPTIONS parser takes double quotes with backslash escapes, like JSON.
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require ${JSON.stringify(preload)}`.trim(),
    },
    async snapshot() {
      try {
        const processes = await ask(String(++requests));
        const fresh = (await readdir(dumps)).filter((name) => DUMP_NAME.test(name) && !seen.has(name));
        fresh.forEach((name) => seen.add(name));
        const dumped = new Set(fresh.map((name) => Number(DUMP_NAME.exec(name)![1])));
        // A dead process is reported once; after that it has nothing left to lose.
        await Promise.all(processes.filter((p) => !p.alive).map((p) => rm(path.join(pids, String(p.pid)), { force: true })));
        if (!processes.some((p) => p.acked)) return null;
        return {
          files: fresh.map((name) => path.join(dumps, name)),
          missing: processes.filter((p) => !dumped.has(p.pid) || (p.alive && !p.acked)).map((p) => p.pid),
        };
      } catch {
        return null;
      }
    },
    async dispose() {
      // Without the stop request, a service that exits later would write its dump and recreate the directory.
      await ask(STOP).catch(() => undefined);
      await rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    },
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
