/**
 * Change Rehearsal — coverage impact
 *
 * Collects V8 coverage from a running Node service, one snapshot per journey,
 * and maps the lines a PR changed onto it: which journeys ran a changed line,
 * and which changed lines no journey ran.
 *
 * shortcut: Node main threads only; worker threads are not seen. Collect them
 * too when a real service does its work in workers.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { EngineError } from '../errors.js';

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
    // shortcut: work a handler does after its response counts for the next journey, or for none after the last one; wait for the service to go idle first when real services do much of it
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

export interface ChangedLine {
  /** Path from the repository root. For a renamed file, each side has its own name. */
  file: string;
  line: number;
  side: 'baseline' | 'candidate';
  text: string;
}

export interface SideCoverage {
  /** The worktree the service ran in. */
  dir: string;
  startup: CoverageSnapshot;
  journeys: { journeyId: string; snapshot: CoverageSnapshot }[];
}

export interface CoverageReport {
  journeys: { journey_id: string; touches_change: boolean }[];
  /** PR-side line numbers; removed lines are listed under "<file> (removed)". */
  unexercised: { file: string; lines: number[] }[];
  /** Files whose coverage could not be mapped, so nothing is claimed about their lines. */
  unreliable_files: string[];
}

const SOURCE_FILE = /\.([cm]?[jt]s|[jt]sx)$/;
const TEST_FILE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[^/]+$/;
/** Usually runs as transpiled output, so "never loaded" does not mean "never ran". */
const TRANSPILED_FILE = /\.([cm]?ts|[jt]sx)$/;

/** The added and removed lines of JavaScript and TypeScript files between two refs. */
export async function changedLines(repoPath: string, baseRef: string, candidateRef: string): Promise<ChangedLine[]> {
  const { stdout } = await promisify(execFile)(
    'git',
    [
      // Pin everything that the user's git config or the repo's .gitattributes could change.
      '-C', repoPath, '-c', 'core.quotePath=false', 'diff', '--unified=0', '--inter-hunk-context=0', '--find-renames',
      '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/',
      baseRef, candidateRef, '--',
      ...['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx'].map((ext) => `:(top)*.${ext}`),
    ],
    { maxBuffer: Infinity },
  ).catch((err) => {
    throw new EngineError('GIT_DIFF_FAILED', `git diff failed: ${(err.stderr || err.message).trim()}`, err);
  });

  const changed: ChangedLine[] = [];
  const rows = stdout.split('\n');
  let oldFile = '';
  let newFile = '';
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].startsWith('--- ')) oldFile = headerPath(rows[i]);
    else if (rows[i].startsWith('+++ ')) newFile = headerPath(rows[i]);
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(rows[i]);
    if (!hunk) continue;
    let [oldLine, oldLeft, newLine, newLeft] = hunk.slice(1).map((n) => Number(n ?? 1));
    // Count the lines down, so that content such as "--- x" is never read as a header.
    while (oldLeft + newLeft > 0 && ++i < rows.length) {
      const text = rows[i].slice(1);
      if (rows[i][0] === '-') {
        changed.push({ file: oldFile, line: oldLine++, side: 'baseline', text });
        oldLeft--;
      } else if (rows[i][0] === '+') {
        changed.push({ file: newFile, line: newLine++, side: 'candidate', text });
        newLeft--;
      }
    }
  }
  return changed;
}

/** The path in a `--- a/…` or `+++ b/…` row. Git ends it with a tab if it has spaces, and C-quotes odd characters. */
function headerPath(row: string): string {
  let name = row.slice(4).replace(/\t$/, '');
  if (name.startsWith('"')) {
    name = name.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, code: string) =>
      code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : ({ t: '\t', n: '\n', r: '\r' }[code] ?? code));
  }
  return name.slice(2);
}

/** Call before the collectors are disposed: it reads their files. */
export async function summarizeCoverage(input: {
  changed: ChangedLine[];
  baseline: SideCoverage;
  candidate: SideCoverage;
}): Promise<CoverageReport> {
  const touching = new Set<string>();
  const unexercised: CoverageReport['unexercised'] = [];
  const unreliable = new Set<string>();
  const journeyIds = [...new Set([...input.candidate.journeys, ...input.baseline.journeys].map((j) => j.journeyId))];

  for (const sideName of ['candidate', 'baseline'] as const) {
    const side = input[sideName];
    const changed = input.changed.filter((c) => c.side === sideName && SOURCE_FILE.test(c.file) && !TEST_FILE.test(c.file));
    for (const [file, lines] of await lineRuns(side, changed)) {
      if (!lines) {
        unreliable.add(file);
        continue;
      }
      const missed: number[] = [];
      for (const { line, ran } of lines) {
        const [atStartup, ...inJourney] = ran;
        const ranIn = side.journeys.filter((_, i) => inJourney[i]).map((j) => j.journeyId);
        // Code that runs only at startup (constants, route registration) can affect every journey.
        (atStartup && !ranIn.length ? journeyIds : ranIn).forEach((id) => touching.add(id));
        if (!ran.includes(true)) missed.push(line);
      }
      if (missed.length) unexercised.push({ file: sideName === 'baseline' ? `${file} (removed)` : file, lines: missed });
    }
  }

  return {
    journeys: journeyIds.map((id) => ({ journey_id: id, touches_change: touching.has(id) })),
    unexercised: unexercised.filter((u) => !unreliable.has(u.file.replace(/ \(removed\)$/, ''))),
    unreliable_files: [...unreliable],
  };
}

interface V8Range {
  startOffset: number;
  endOffset: number;
  count: number;
}

interface V8Function {
  ranges: V8Range[]; // the first one spans the whole function
}

/** One script in one dump. */
interface ScriptRun {
  /** 0 is startup, n is the nth journey. */
  snapshot: number;
  pid: number;
  /** The same loaded script across dumps: script ids are unique per process and thread. */
  id: string;
  path: string;
  url: string;
  functions: V8Function[];
}

/** Per changed file: its changed code lines and in which snapshots each ran, or null if that cannot be known. */
async function lineRuns(
  side: SideCoverage,
  changed: ChangedLine[],
): Promise<Map<string, { line: number; ran: boolean[] }[] | null>> {
  const snapshots = [side.startup, ...side.journeys.map((j) => j.snapshot)];
  const paths = new Map<string, string>();
  for (const { file } of changed) {
    // V8 reports real paths, and the temp directory is often a symlink (/var -> /private/var).
    if (!paths.has(file)) paths.set(file, await realpath(path.join(side.dir, file)).catch(() => path.join(side.dir, file)));
  }
  const { runs, lost } = await readRuns(snapshots, new Set(paths.values()));

  const result = new Map<string, { line: number; ran: boolean[] }[] | null>();
  for (const [file, realPath] of paths) {
    const source = await readFile(realPath, 'utf8').catch(() => null);
    if (source === null) {
      result.set(file, null);
      continue;
    }
    const sourceLines = source.split('\n');
    const isCode = codeLines(sourceLines);
    const wanted = changed.filter((c) => c.file === file && isCode[c.line - 1] !== false);
    if (!wanted.length) continue;

    const fileRuns = runs.filter((r) => r.path === realPath);
    const known = knownFunctions(fileRuns);
    const reliable =
      wanted.every((c) => sourceLines[c.line - 1]?.trim() === c.text.trim()) &&
      (fileRuns.length
        ? fileRuns.every((r) => !lost.has(r.pid) && ranSource(source, r, known.get(r.id)!))
        : !lost.size && !TRANSPILED_FILE.test(file));
    if (!reliable) {
      result.set(file, null);
      continue;
    }

    const lineStarts = [0];
    for (const text of sourceLines) lineStarts.push(lineStarts.at(-1)! + text.length + 1);
    const lines = wanted.map((c) => ({ line: c.line, ran: snapshots.map(() => false) }));
    for (const run of fileRuns) {
      const ranAt = executedOffsets(run, known.get(run.id)!, source.length);
      for (const { line, ran } of lines) {
        for (let at = lineStarts[line - 1]; at < lineStarts[line] - 1; at++) {
          if (ranAt[at] && source[at].trim()) ran[run.snapshot] = true;
        }
      }
    }
    result.set(file, lines);
  }
  return result;
}

/** Every run of the given files, and the processes that lost part of their coverage. */
async function readRuns(snapshots: CoverageSnapshot[], paths: Set<string>): Promise<{ runs: ScriptRun[]; lost: Set<number> }> {
  const runs: ScriptRun[] = [];
  const lost = new Set(snapshots.flatMap((s) => s.missing));
  for (const [snapshot, { files }] of snapshots.entries()) {
    for (const file of files) {
      const [, pid, thread] = DUMP_NAME.exec(path.basename(file)) ?? [];
      try {
        const dump = JSON.parse(await readFile(file, 'utf8')) as { result: { scriptId: string; url: string; functions: V8Function[] }[] };
        for (const { scriptId, url, functions } of dump.result) {
          const scriptPath = url.startsWith('file://') ? fileURLToPath(url) : '';
          if (paths.has(scriptPath)) {
            runs.push({ snapshot, pid: Number(pid), id: `${pid}-${thread}-${scriptId}`, path: scriptPath, url, functions });
          }
        }
      } catch {
        lost.add(Number(pid)); // the process died while it wrote the dump
      }
    }
  }
  return { runs, lost };
}

/**
 * The outer range of every function V8 ever reported, per script. After a reset
 * V8 leaves out functions that did not run, and even the script's own range,
 * so a single dump does not show them all.
 */
function knownFunctions(runs: ScriptRun[]): Map<string, Map<string, V8Range>> {
  const known = new Map<string, Map<string, V8Range>>();
  for (const run of runs) {
    const ranges = known.get(run.id) ?? new Map<string, V8Range>();
    for (const { ranges: [outer] } of run.functions) ranges.set(rangeKey(outer), outer);
    known.set(run.id, ranges);
  }
  return known;
}

const rangeKey = (r: V8Range) => `${r.startOffset}-${r.endOffset}`;

/** Whether V8 ran the source as it is on disk, judged by its length; if not, offsets point to the wrong lines. */
function ranSource(source: string, run: ScriptRun, known: Map<string, V8Range>): boolean {
  // Node's own type stripping keeps every offset but appends a sourceURL: the URL, or the path for .cts on Node 22.
  const appended = ['', ...[run.url, run.path].map((name) => `\n\n//# sourceURL=${name}`)];
  return appended.some((suffix) => known.has(rangeKey({ startOffset: 0, endOffset: source.length + suffix.length, count: 0 })));
}

/** 1 for each source offset that ran. The innermost range wins, so paint from the largest to the smallest. */
function executedOffsets(run: ScriptRun, known: Map<string, V8Range>, length: number): Uint8Array {
  const reported = new Set(run.functions.map((f) => rangeKey(f.ranges[0])));
  const omitted = [...known].filter(([key]) => !reported.has(key)).map(([, range]) => ({ ...range, count: 0 }));
  const size = (r: V8Range) => r.endOffset - r.startOffset;
  const painted = new Uint8Array(length);
  for (const r of [...run.functions.flatMap((f) => f.ranges), ...omitted].sort((a, b) => size(b) - size(a))) {
    painted.fill(r.count > 0 ? 1 : 0, r.startOffset, r.endOffset);
  }
  return painted;
}

/**
 * Which lines hold code, not only blanks or comments.
 * shortcut: a block comment counts only if it starts its line; use a real tokenizer if reports list comment lines.
 */
function codeLines(lines: string[]): boolean[] {
  let inComment = false;
  return lines.map((line) => {
    let text = line.trim();
    if (inComment || text.startsWith('/*')) {
      const end = text.indexOf('*/', inComment ? 0 : 2);
      inComment = end === -1;
      text = inComment ? '' : text.slice(end + 2).trim();
    }
    return text !== '' && !text.startsWith('//');
  });
}
