/**
 * Change Rehearsal — local engine API server
 *
 * Serves the shapes in src/shared/contracts.ts to the CLI and the web UI:
 *   POST /api/rehearsals                              start a run
 *   GET  /api/rehearsals/:id/status                   progress
 *   GET  /api/rehearsals/:id/report                   behavioral diff report
 *   GET  /api/rehearsals/:id/journey-replay/:journey  step-by-step replay
 *   GET  /api/rehearsals/:id/capsule[?journey_id=]    evidence capsule
 *   POST /api/rehearsals/:id/rerun                    rehearse a new candidate ref
 *
 * repo_path "ShopFlow" runs the bundled demo repo. Any other value must be a
 * local git repository with a change-rehearsal.json at the base ref.
 *
 * CHANGE_REHEARSAL_ADVISOR=ollama:<model> adds a local model's notes to unclear rows.
 *
 * shortcut: runs live in memory and execute local processes; this server is for
 * a developer's own machine. Hosted, multi-user runs are Phase 2.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { rehearse, BuildFailedError, type RehearseOutcome } from '../engine/rehearse.js';
import { resolveRepoPath } from '../engine/demo/shopflow-repo.js';
import { EngineError } from '../engine/errors.js';
import { cleanUpOnSignal } from '../engine/execution/cleanup.js';
import { parseAdvisorSpec } from '../engine/advisor/ollama.js';
import { validateExpectedChanges } from '../engine/comparison/declarations.js';
import type {
  ExpectedChange,
  RehearsalStatusResponse,
  RerunRequest,
  RerunResponse,
  StartRehearsalRequest,
  StartRehearsalResponse,
} from '../shared/contracts.js';

interface Run {
  request: StartRehearsalRequest;
  status: RehearsalStatusResponse;
  outcome?: RehearseOutcome;
}

const runs = new Map<string, Run>();
const advisorModel = () => parseAdvisorSpec(process.env.CHANGE_REHEARSAL_ADVISOR ?? '');

class HttpError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

function newRunId(): string {
  return `CR-${randomBytes(4).toString('hex').toUpperCase()}`;
}

/** Validate a client request at the trust boundary. */
export function parseStartRequest(body: unknown): StartRehearsalRequest {
  const b = (body ?? {}) as Record<string, unknown>;
  const str = (key: string) => (typeof b[key] === 'string' ? (b[key] as string).trim() : '');
  const req = {
    repo_path: str('repo_path'),
    base_ref: str('base_ref'),
    candidate_ref: str('candidate_ref'),
    requirement: str('requirement'),
  };
  if (!req.repo_path || !req.base_ref || !req.candidate_ref) {
    throw new HttpError(400, 'INVALID_INPUT_CONTRACT', 'repo_path, base_ref and candidate_ref are required');
  }
  for (const ref of [req.base_ref, req.candidate_ref]) {
    // Refs reach `git worktree add`; a leading "-" would be read as a git option.
    if (ref.startsWith('-') || /[\s\0]/.test(ref)) {
      throw new HttpError(400, 'INVALID_INPUT_CONTRACT', `Invalid git ref: "${ref}"`);
    }
  }
  const expected = b['expected_changes'];
  const problems = expected === undefined ? [] : validateExpectedChanges(expected);
  if (problems.length > 0) {
    throw new HttpError(400, 'INVALID_INPUT_CONTRACT', `expected_changes is invalid: ${problems.join('; ')}`);
  }
  return {
    ...req,
    ...(typeof b['pr_number'] === 'number' ? { pr_number: b['pr_number'] } : {}),
    ...(expected !== undefined ? { expected_changes: expected as ExpectedChange[] } : {}),
  };
}

export function startRun(request: StartRehearsalRequest): StartRehearsalResponse {
  const runId = newRunId();
  const started_at = new Date().toISOString();
  const run: Run = {
    request,
    status: {
      run_id: runId,
      status: 'running',
      phase: 'loading_repository',
      started_at,
      baseline_build_status: 'pending',
      candidate_build_status: 'pending',
    },
  };
  runs.set(runId, run);

  void (async () => {
    try {
      const advisor = advisorModel();
      const repoPath = await resolveRepoPath(request.repo_path);
      run.outcome = await rehearse(
        {
          repoPath,
          baseRef: request.base_ref,
          candidateRef: request.candidate_ref,
          ...(request.requirement ? { requirement: request.requirement } : {}),
          ...(request.expected_changes ? { expectedChanges: request.expected_changes, expectedChangesSource: 'expected_changes' } : {}),
          ...(advisor ? { advisor } : {}),
          runId,
        },
        (p) => Object.assign(run.status, p),
      );
      Object.assign(run.status, { status: 'completed', phase: 'completed' });
    } catch (err) {
      const buildFailed = err instanceof BuildFailedError;
      Object.assign(run.status, {
        status: buildFailed ? 'build_failed' : 'failed',
        error: err instanceof Error ? err.message : String(err),
        error_code: buildFailed ? 'BUILD_FAILURE' : err instanceof EngineError ? err.code : 'REHEARSAL_ENGINE_UNAVAILABLE',
        ...(buildFailed ? { [`${err.side}_build_status`]: 'failed' } : {}),
      });
    } finally {
      run.status.completed_at = new Date().toISOString();
    }
  })();

  return { run_id: runId, status: 'started', started_at };
}

function completedRun(id: string): Run & { outcome: RehearseOutcome } {
  const run = runs.get(id);
  if (!run) throw new HttpError(404, 'RUN_NOT_FOUND', `Rehearsal not found: ${id}`);
  if (!run.outcome) {
    throw new HttpError(409, 'RUN_NOT_COMPLETE', `Rehearsal ${id} is ${run.status.status} (phase: ${run.status.phase})`);
  }
  return run as Run & { outcome: RehearseOutcome };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) throw new HttpError(413, 'INVALID_INPUT_CONTRACT', 'Request body too large');
  }
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new HttpError(400, 'INVALID_INPUT_CONTRACT', 'Body must be JSON');
  }
}

export async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (status: number, payload: unknown) => {
    res.writeHead(status, {
      'content-type': 'application/json',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    });
    res.end(JSON.stringify(payload));
  };

  try {
    if (req.method === 'OPTIONS') return send(204, {});
    const url = new URL(req.url ?? '/', 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean); // ['api', 'rehearsals', id, ...]
    if (parts[0] !== 'api' || parts[1] !== 'rehearsals') {
      if (url.pathname === '/health') return send(200, { ok: true });
      throw new HttpError(404, 'NOT_FOUND', `No route for ${url.pathname}`);
    }
    const [, , id, resource, sub] = parts;

    if (req.method === 'POST' && !id) {
      return send(202, startRun(parseStartRequest(await readJson(req))));
    }
    if (!id) throw new HttpError(404, 'NOT_FOUND', 'Missing run id');

    if (req.method === 'GET' && resource === 'status') {
      const run = runs.get(id);
      if (!run) throw new HttpError(404, 'RUN_NOT_FOUND', `Rehearsal not found: ${id}`);
      return send(200, run.status);
    }
    if (req.method === 'GET' && resource === 'report') return send(200, completedRun(id).outcome.report);
    if (req.method === 'GET' && resource === 'journey-replay' && sub) {
      const replay = completedRun(id).outcome.replays[sub];
      if (!replay) throw new HttpError(404, 'JOURNEY_NOT_FOUND', `No replay for journey "${sub}" (it may not have been exercised)`);
      return send(200, replay);
    }
    if (req.method === 'GET' && resource === 'capsule') {
      const { outcome } = completedRun(id);
      const journeyId = url.searchParams.get('journey_id') ?? outcome.focusJourneyId ?? Object.keys(outcome.capsules)[0];
      const capsule = journeyId ? outcome.capsules[journeyId] : undefined;
      if (!capsule) throw new HttpError(404, 'JOURNEY_NOT_FOUND', `No evidence capsule for journey "${journeyId}"`);
      return send(200, capsule);
    }
    if (req.method === 'POST' && resource === 'rerun') {
      const parent = runs.get(id);
      if (!parent) throw new HttpError(404, 'RUN_NOT_FOUND', `Rehearsal not found: ${id}`);
      const body = (await readJson(req)) as Partial<RerunRequest>;
      const request = parseStartRequest({ ...parent.request, candidate_ref: body.candidate_ref ?? parent.request.candidate_ref });
      const started = startRun(request);
      const response: RerunResponse = {
        new_run_id: started.run_id,
        parent_run_id: id,
        status: 'started',
        scoped_journey_ids: parent.outcome?.report.journeys.map((j) => j.id) ?? [],
      };
      return send(202, response);
    }
    throw new HttpError(404, 'NOT_FOUND', `No route for ${req.method} ${url.pathname}`);
  } catch (err) {
    const e = err instanceof HttpError ? err : new HttpError(500, 'REHEARSAL_ENGINE_UNAVAILABLE', (err as Error).message);
    send(e.status, { contract_version: '0.1', status: 'error', error_code: e.code, message: e.message });
  }
}

export function createApiServer() {
  if (process.env.CHANGE_REHEARSAL_ADVISOR && !advisorModel()) {
    console.error('CHANGE_REHEARSAL_ADVISOR must look like ollama:<model>. Running without an advisor.');
  }
  return createServer((req, res) => void handle(req, res));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 3001);
  cleanUpOnSignal();
  createApiServer().listen(port, '127.0.0.1', () => {
    console.log(`Change Rehearsal engine API on http://127.0.0.1:${port}`);
  });
}
