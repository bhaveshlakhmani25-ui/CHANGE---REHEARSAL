import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCoverageCollector, type CoverageCollector } from '../../engine/impact/coverage.js';
import { startService, type RunningService } from '../../engine/execution/local-runner.js';

// Every test runs under a temp path with a space in it.
let tmp: string;
let cleanups: (() => unknown)[];

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'coverage test-'));
  vi.stubEnv('TMPDIR', tmp);
  cleanups = [];
});
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  vi.unstubAllEnvs();
  await rm(tmp, { recursive: true, force: true });
});

async function collector(): Promise<CoverageCollector> {
  const created = await createCoverageCollector();
  cleanups.push(() => created.dispose());
  return created;
}

async function start(dir: string, command: string, env?: Record<string, string>): Promise<RunningService> {
  const service = await startService(dir, command, '/health', 10_000, env);
  cleanups.push(() => service.stop());
  return service;
}

const SERVER = `import http from 'node:http';
const routes = {
  '/health': () => 'ok',
  '/pid': () => String(process.pid),
  '/options': () => process.env.NODE_OPTIONS,
  '/preloaded': () => String(globalThis.preloaded),
  '/hang': () => { setTimeout(() => { for (;;); }, 10); return 'hanging'; },
};
http.createServer((req, res) => res.end(routes[req.url]())).listen(process.env.PORT, '127.0.0.1');
process.on('SIGTERM', () => process.exit(0));
`;

async function serverDir(source = SERVER): Promise<string> {
  const dir = path.join(tmp, 'service dir');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'server.mjs'), source);
  return dir;
}

const get = async (service: RunningService, route: string) => (await fetch(service.baseUrl + route)).text();

describe('coverage collector', () => {
  it('gives each snapshot its own dumps, and waits for every live node process', async () => {
    const coverage = await collector();
    const dir = await serverDir();
    await writeFile(path.join(dir, 'parent.cjs'), `require('node:child_process').spawn(process.execPath, ['server.mjs'], { stdio: 'inherit' });`);
    const service = await start(dir, 'node parent.cjs', coverage.env);

    const first = await coverage.snapshot();
    const second = await coverage.snapshot();

    expect(first!.missing).toEqual([]);
    expect(first!.files).toHaveLength(2);
    expect(second!.files).toHaveLength(2);
    expect(second!.files.filter((f) => first!.files.includes(f))).toEqual([]);
    const pid = await get(service, '/pid');
    expect(second!.files.some((f) => path.basename(f).startsWith(`coverage-${pid}-`))).toBe(true);
  });

  it('keeps an existing NODE_OPTIONS and appends the preload', async () => {
    const own = path.join(tmp, 'own.cjs');
    await writeFile(own, 'globalThis.preloaded = true;');
    const existing = `--require ${JSON.stringify(own)}`;
    vi.stubEnv('NODE_OPTIONS', existing);
    const coverage = await collector();
    const service = await start(await serverDir(), 'node server.mjs', coverage.env);

    expect((await get(service, '/options')).startsWith(`${existing} --require `)).toBe(true);
    expect(await get(service, '/preloaded')).toBe('true');
    expect(await coverage.snapshot()).not.toBeNull();
  });

  it('returns null at once when the process is dead or never registered', async () => {
    const coverage = await collector();
    expect(await coverage.snapshot()).toBeNull();

    const service = await start(await serverDir(), 'node server.mjs', coverage.env);
    process.kill(Number(await get(service, '/pid')), 'SIGKILL');
    await new Promise((r) => setTimeout(r, 200));
    const began = Date.now();
    expect(await coverage.snapshot()).toBeNull();
    expect(Date.now() - began).toBeLessThan(1000);
  });

  it('returns null after about 2 s when the process hangs', async () => {
    const coverage = await collector();
    const service = await start(await serverDir(), 'node server.mjs', coverage.env);
    const pid = Number(await get(service, '/pid'));
    cleanups.push(() => process.kill(pid, 'SIGKILL')); // a busy loop never handles SIGTERM
    await get(service, '/hang');
    await new Promise((r) => setTimeout(r, 50));

    const began = Date.now();
    expect(await coverage.snapshot()).toBeNull();
    expect(Date.now() - began).toBeLessThan(3000);
  });

  it('names a process whose coverage was lost while another one answered', async () => {
    const coverage = await collector();
    const dir = await serverDir();
    await writeFile(path.join(dir, 'parent.cjs'), `require('node:child_process').spawn(process.execPath, ['server.mjs']); setInterval(() => {}, 1000);`);
    const service = await start(dir, 'node parent.cjs', coverage.env);
    await coverage.snapshot();
    const pid = Number(await get(service, '/pid'));
    process.kill(pid, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 200));

    expect((await coverage.snapshot())!.missing).toEqual([pid]);
    expect((await coverage.snapshot())!.missing).toEqual([]); // reported once, then forgotten
  });

  it('dispose leaves nothing behind, even when the service exits cleanly afterwards', async () => {
    const coverage = await createCoverageCollector();
    const service = await start(await serverDir(), 'node server.mjs', coverage.env);
    const pid = Number(await get(service, '/pid'));
    await coverage.dispose();
    service.stop();
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), 2000);

    expect(existsSync(coverage.env.NODE_V8_COVERAGE)).toBe(false);
    expect(await readdir(tmp)).toEqual(['service dir']);
    expect(await coverage.snapshot()).toBeNull();
    await coverage.dispose();
  });
});
