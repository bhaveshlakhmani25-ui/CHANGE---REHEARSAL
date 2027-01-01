import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  changedLines,
  createCoverageCollector,
  summarizeCoverage,
  type CoverageCollector,
  type CoverageReport,
  type SideCoverage,
} from '../../engine/impact/coverage.js';
import { addWorktree, startService, type RunningService } from '../../engine/execution/local-runner.js';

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

type Files = Record<string, string | null>; // null deletes the file

/** A git repo with a `base` and a `pr` tag; `pr` is `base` plus the given changes. */
async function twoCommits(base: Files, pr: Files): Promise<string> {
  const repo = await mkdtemp(path.join(tmp, 'repo '));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' });
  git('init', '-q');
  for (const [tag, files] of [['base', base], ['pr', pr]] as const) {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(repo, name);
      await mkdir(path.dirname(file), { recursive: true });
      await (content === null ? rm(file) : writeFile(file, content));
    }
    git('add', '-A');
    git('commit', '-qm', tag);
    git('tag', tag);
  }
  return repo;
}

describe('changedLines', () => {
  it('reads added, deleted and renamed files, and names with spaces, quotes and accents', async () => {
    const body = Array.from({ length: 10 }, (_, i) => `const line${i} = ${i};\n`).join('');
    const repo = await twoCommits(
      { 'old name.js': body, 'gone.js': 'gone();\n', 'sql.js': 'a;\n-- a/x\nb;' },
      {
        'old name.js': null,
        'new dir/né "w".js': body.replace('const line4 = 4;', 'const line4 = 40;'),
        'gone.js': null,
        'my added.js': 'one();\ntwo();\n',
        'sql.js': 'a;\n++ b/x\nc;',
      },
    );
    const found = await changedLines(repo, 'base', 'pr');

    expect(found).toHaveLength(9);
    expect(found).toEqual(expect.arrayContaining([
      { file: 'gone.js', line: 1, side: 'baseline', text: 'gone();' },
      { file: 'my added.js', line: 1, side: 'candidate', text: 'one();' },
      { file: 'my added.js', line: 2, side: 'candidate', text: 'two();' },
      { file: 'old name.js', line: 5, side: 'baseline', text: 'const line4 = 4;' },
      { file: 'new dir/né "w".js', line: 5, side: 'candidate', text: 'const line4 = 40;' },
      // Content that looks like a diff header, and a last line without a newline.
      { file: 'sql.js', line: 2, side: 'baseline', text: '-- a/x' },
      { file: 'sql.js', line: 3, side: 'baseline', text: 'b;' },
      { file: 'sql.js', line: 2, side: 'candidate', text: '++ b/x' },
      { file: 'sql.js', line: 3, side: 'candidate', text: 'c;' },
    ]));
  });

  it("does not depend on the user's git config or on the repo's attributes", async () => {
    const repo = await twoCommits({ 'a.js': 'one();\n', '.gitattributes': '*.js -diff\n' }, { 'a.js': 'two();\n' });
    for (const [key, value] of [['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['color.ui', 'always'], ['diff.external', 'false']]) {
      execFileSync('git', ['-C', repo, 'config', key, value]);
    }
    expect(await changedLines(repo, 'base', 'pr')).toEqual([
      { file: 'a.js', line: 1, side: 'baseline', text: 'one();' },
      { file: 'a.js', line: 1, side: 'candidate', text: 'two();' },
    ]);
  });
});

/** Runs each route as one journey on both refs, and summarizes. */
async function rehearseRoutes(base: Files, pr: Files, routes: string[], command = 'node server.mjs'): Promise<CoverageReport> {
  const repo = await twoCommits(base, pr);
  const run = async (ref: string): Promise<SideCoverage> => {
    const tree = await addWorktree(repo, ref, ref);
    cleanups.push(() => tree.remove());
    const coverage = await collector();
    const service = await start(tree.dir, command, coverage.env);
    const startup = (await coverage.snapshot())!;
    const journeys: SideCoverage['journeys'] = [];
    for (const route of routes) {
      await get(service, route);
      journeys.push({ journeyId: route, snapshot: (await coverage.snapshot())! });
    }
    return { dir: tree.dir, startup, journeys };
  };
  return summarizeCoverage({
    changed: await changedLines(repo, 'base', 'pr'),
    baseline: await run('base'),
    candidate: await run('pr'),
  });
}

/** A server with one handler per line: /health, /a, /b, /never. */
const routesServer = (handlers: string, top = '') => `import http from 'node:http';
${top}
const routes = {
  '/health': () => 'ok',
${handlers}
};
http.createServer((req, res) => res.end(String(routes[req.url]()))).listen(process.env.PORT, '127.0.0.1');
`;

describe('summarizeCoverage', () => {
  it('names the journeys that ran a changed line and the changed lines no journey ran', async () => {
    const handlers = (n: number) => `  '/a': () => {
    return 'a${n}';
  },
  '/b': () => {
    return 'b';
  },
  '/never': () => {
    return 'never${n}';
  },`;
    const report = await rehearseRoutes({ 'server.mjs': routesServer(handlers(1)) }, { 'server.mjs': routesServer(handlers(2)) }, ['/a', '/b']);

    expect(report).toEqual({
      journeys: [
        { journey_id: '/a', touches_change: true },
        { journey_id: '/b', touches_change: false },
      ],
      unexercised: [
        { file: 'server.mjs', lines: [12] },
        { file: 'server.mjs (removed)', lines: [12] },
      ],
      unreliable_files: [],
    });
  });

  it('marks every journey when a changed line runs only at startup', async () => {
    const report = await rehearseRoutes(
      { 'server.mjs': routesServer(`  '/a': () => LIMIT,\n  '/b': () => 'b',`, 'const LIMIT = 1;') },
      { 'server.mjs': routesServer(`  '/a': () => LIMIT,\n  '/b': () => 'b',`, 'const LIMIT = 2;') },
      ['/a', '/b'],
    );
    expect(report.journeys.map((j) => j.touches_change)).toEqual([true, true]);
    expect(report.unexercised).toEqual([]);
  });

  it('credits a line that ran at startup and in a journey to that journey only', async () => {
    const source = (n: number) => routesServer(`  '/a': () => helper(),\n  '/b': () => 'b',`, `function helper() {\n  return ${n};\n}\nhelper();`);
    const report = await rehearseRoutes({ 'server.mjs': source(1) }, { 'server.mjs': source(2) }, ['/a', '/b']);
    expect(report).toEqual({
      journeys: [
        { journey_id: '/a', touches_change: true },
        { journey_id: '/b', touches_change: false },
      ],
      unexercised: [],
      unreliable_files: [],
    });
  });

  it('counts an uncalled function or branch inside code that ran as not run', async () => {
    const handler = (n: number) => `  '/a': () => {
    const unused = () => {
      return ${n};
    };
    if (!unused) {
      return 'branch${n}';
    }
    return 'a';
  },`;
    const report = await rehearseRoutes({ 'server.mjs': routesServer(handler(1)) }, { 'server.mjs': routesServer(handler(2)) }, ['/a']);
    expect(report.journeys).toEqual([{ journey_id: '/a', touches_change: false }]);
    expect(report.unexercised[0]).toEqual({ file: 'server.mjs', lines: [7, 10] });
  });

  it('counts a function that V8 leaves out of a later dump as not run', async () => {
    const source = 'start();\nfunction skipped() {\n  work();\n}\n';
    await writeFile(path.join(tmp, 'a.js'), source);
    const dump = async (n: number, functions: unknown[]) => {
      const file = path.join(tmp, `coverage-1-${n}-0.json`);
      const url = pathToFileURL(path.join(await realpath(tmp), 'a.js')).href;
      await writeFile(file, JSON.stringify({ result: [{ scriptId: '9', url, functions }] }));
      return { files: [file], missing: [] };
    };
    const range = (startOffset: number, endOffset: number, count: number) => ({ ranges: [{ startOffset, endOffset, count }] });
    const script = range(0, source.length, 1);
    const side: SideCoverage = {
      dir: tmp,
      startup: await dump(1, [script, range(9, source.length - 1, 0)]),
      journeys: [{ journeyId: 'j', snapshot: await dump(2, [script]) }],
    };
    const changed = [{ file: 'a.js', line: 3, side: 'candidate' as const, text: '  work();' }];

    expect(await summarizeCoverage({ changed, baseline: side, candidate: side })).toEqual({
      journeys: [{ journey_id: 'j', touches_change: false }],
      unexercised: [{ file: 'a.js', lines: [3] }],
      unreliable_files: [],
    });
  });

  it('judges removed lines on the base run and added lines on the PR run', async () => {
    const report = await rehearseRoutes(
      { 'server.mjs': routesServer(`  '/a': () => {\n    globalThis.removed = 1;\n    return 'a';\n  },\n  '/b': () => {\n    return 'b';\n  },`) },
      { 'server.mjs': routesServer(`  '/a': () => {\n    return 'a';\n  },\n  '/b': () => {\n    if (!routes) {\n      return 'added';\n    }\n    return 'b';\n  },`) },
      ['/a'],
    );
    // /a ran the removed line on the base; /b and its added lines never ran on the PR.
    expect(report.journeys).toEqual([{ journey_id: '/a', touches_change: true }]);
    expect(report.unexercised).toEqual([{ file: 'server.mjs', lines: [9, 10, 11] }]);
  });

  it('skips blank lines, comments, tests and files that are not JavaScript', async () => {
    const noise = `\n// note\n/* one */\n/**\n * doc\n plain\n */\n`;
    const report = await rehearseRoutes(
      { 'server.mjs': routesServer(`  '/a': () => 'a',`) },
      {
        'unused.js': `${noise}/* x */ run();\nconst area = 2\n  * 3;\n`,
        'only-comments.ts': noise,
        'test/helper.js': 'x();\n',
        'src/__tests__/a.js': 'x();\n',
        'src/a.spec.ts': 'x();\n',
        'src/a.test.mjs': 'x();\n',
        'notes.md': 'x\n',
        'latest/real.js': 'x();\n',
      },
      ['/a'],
    );
    expect(report.unexercised).toEqual([
      { file: 'latest/real.js', lines: [1] },
      { file: 'unused.js', lines: [8, 9, 10] },
    ]);
    expect(report.unreliable_files).toEqual([]);
  });

  it('calls a file unreliable when V8 ran other source than the file on disk, or TypeScript nobody loaded', async () => {
    const handlers = (n: number) => `  '/a': () => 'a',\n  '/never': () => {\n    return ${n};\n  },`;
    const report = await rehearseRoutes(
      {
        'server.mjs': routesServer(handlers(1)),
        'src/app.ts': 'export const a = 1;\n',
        // Stands in for a transpiler: the process ran the original, the file on disk is longer.
        'start.mjs': `import { appendFileSync } from 'node:fs';\nawait import('./server.mjs');\nappendFileSync('server.mjs', '// built');\n`,
      },
      { 'server.mjs': routesServer(handlers(2)), 'src/app.ts': 'export const a = 2;\n' },
      ['/a'],
      'node start.mjs',
    );
    expect(report.unreliable_files.sort()).toEqual(['server.mjs', 'src/app.ts']);
    expect(report.unexercised).toEqual([]);
  });

  it('does not call a line unexercised when the process that could have run it gave no coverage', async () => {
    const repo = await twoCommits({ 'server.mjs': SERVER }, { 'server.mjs': SERVER.replace(`'hanging'`, `'hung'`) });
    const tree = await addWorktree(repo, 'pr', 'pr');
    cleanups.push(() => tree.remove());
    const coverage = await collector();
    const service = await start(tree.dir, 'node server.mjs', coverage.env);
    const startup = (await coverage.snapshot())!;
    const pid = Number(await get(service, '/pid'));
    const snapshot = { ...(await coverage.snapshot())!, missing: [pid] };
    const changed = (await changedLines(repo, 'base', 'pr')).filter((c) => c.side === 'candidate');
    const side = (journey: typeof snapshot): SideCoverage => ({ dir: tree.dir, startup, journeys: [{ journeyId: 'j', snapshot: journey }] });

    const lost = await summarizeCoverage({ changed, baseline: side(snapshot), candidate: side(snapshot) });
    expect(lost).toMatchObject({ unexercised: [], unreliable_files: ['server.mjs'] });

    const garbled = { files: [path.join(coverage.env.NODE_V8_COVERAGE, `coverage-${pid}-1-0.json`)], missing: [] };
    await writeFile(garbled.files[0], '{"result":');
    const unreadable = await summarizeCoverage({ changed, baseline: side(garbled), candidate: side(garbled) });
    expect(unreadable).toMatchObject({ unexercised: [], unreliable_files: ['server.mjs'] });
  });

  // Node 20 cannot run TypeScript itself.
  it.skipIf(!('typescript' in process.features))('maps TypeScript that Node runs natively, despite the sourceURL it appends', async () => {
    const source = (n: number) => routesServer(`  '/a': (): string => {\n    return 'a${n}';\n  },\n  '/never': (): string => {\n    return 'n${n}';\n  },`).replace('const routes', 'const routes: any');
    const report = await rehearseRoutes({ 'server.mts': source(1) }, { 'server.mts': source(2) }, ['/a'], 'node --experimental-strip-types server.mts');
    expect(report).toEqual({
      journeys: [{ journey_id: '/a', touches_change: true }],
      unexercised: [{ file: 'server.mts', lines: [9] }, { file: 'server.mts (removed)', lines: [9] }],
      unreliable_files: [],
    });
  });
});

describe('startService', () => {
  it('stops what a command left running when it exits early', async () => {
    await expect(startService(tmp, 'sleep 30 & echo $! > pid; exit 1', '/health', 5000)).rejects.toThrow('exited with code 1');
    const pid = Number(await readFile(path.join(tmp, 'pid'), 'utf8'));
    cleanups.push(() => { try { process.kill(pid); } catch { /* already stopped */ } });
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow('ESRCH'));
  });
});
