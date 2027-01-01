/**
 * Drives the real engine API over HTTP, the way the CLI and web UI do.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createApiServer } from '../../server/index.js';
import { fakeOllama } from '../mocks/fakeOllama.js';
import type {
  EvidenceCapsule,
  JourneyReplayDetail,
  RehearsalReport,
  RehearsalStatusResponse,
  RerunResponse,
  StartRehearsalResponse,
} from '../../shared/contracts.js';

const server = createApiServer();
let base = '';

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const api = async <T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> => {
  const res = await fetch(base + path, { headers: { 'content-type': 'application/json' }, ...init });
  return { status: res.status, body: (await res.json()) as T };
};

async function waitForRun(id: string): Promise<RehearsalStatusResponse> {
  for (let i = 0; i < 200; i++) {
    const { body } = await api<RehearsalStatusResponse>(`/api/rehearsals/${id}/status`);
    if (body.status !== 'running') return body;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('run did not finish');
}

describe('engine API server', () => {
  it('runs the ShopFlow demo end to end', async () => {
    const start = await api<StartRehearsalResponse>('/api/rehearsals', {
      method: 'POST',
      body: JSON.stringify({
        repo_path: 'ShopFlow',
        base_ref: 'main',
        candidate_ref: 'feature/product-cache',
        requirement: 'Add caching to Product API to improve response time.',
      }),
    });
    expect(start.status).toBe(202);
    const id = start.body.run_id;

    const early = await api(`/api/rehearsals/${id}/report`);
    expect([200, 409]).toContain(early.status);

    const final = await waitForRun(id);
    expect(final).toMatchObject({
      status: 'completed',
      phase: 'completed',
      baseline_build_status: 'success',
      candidate_build_status: 'success',
    });

    const report = await api<RehearsalReport>(`/api/rehearsals/${id}/report`);
    expect(report.body.summary.regressions).toBe(1);
    expect(report.body.requirement.text).toContain('caching');

    const replay = await api<JourneyReplayDetail>(`/api/rehearsals/${id}/journey-replay/inventory-visibility-after-update`);
    expect(replay.body.overall_verdict).toBe('regression');

    const capsule = await api<EvidenceCapsule>(`/api/rehearsals/${id}/capsule`);
    expect(capsule.body.journey.journey_id).toBe('inventory-visibility-after-update');
    expect(capsule.body.metadata.run_id).toBe(id);
  }, 60_000);

  it('rejects git refs that look like options', async () => {
    const res = await api<{ error_code: string }>('/api/rehearsals', {
      method: 'POST',
      body: JSON.stringify({ repo_path: 'ShopFlow', base_ref: '--upload-pack=evil', candidate_ref: 'main' }),
    });
    expect(res.status).toBe(400);
    expect(res.body.error_code).toBe('INVALID_INPUT_CONTRACT');
  });

  it('rejects invalid expected_changes without echoing them', async () => {
    const refs = { repo_path: 'ShopFlow', base_ref: 'main', candidate_ref: 'feature/product-cache' };
    for (const expected_changes of [null, 'x', [{ path: 'SECRET', change: 'added' }]]) {
      const res = await api<{ error_code: string; message: string }>('/api/rehearsals', {
        method: 'POST',
        body: JSON.stringify({ ...refs, expected_changes }),
      });
      expect(res.status).toBe(400);
      expect(res.body.error_code).toBe('INVALID_INPUT_CONTRACT');
      expect(res.body.message).toContain('expected_changes');
      expect(res.body.message).not.toContain('SECRET');
    }
  });

  it('names expected_changes when a journey in it does not exist', async () => {
    const expected_changes = [{ journey: 'SECRET', path: 'body.stock', change: 'any', reason: 'r' }];
    const start = await api<StartRehearsalResponse>('/api/rehearsals', {
      method: 'POST',
      body: JSON.stringify({ repo_path: 'ShopFlow', base_ref: 'main', candidate_ref: 'feature/product-cache', expected_changes }),
    });
    const final = await waitForRun(start.body.run_id);
    expect(final.status).toBe('failed');
    expect(final.error).toContain('expected_changes is invalid: [0]: journey');
    expect(final.error).not.toContain('SECRET');
  }, 30_000);

  it('applies expected_changes, and keeps them for a rerun', async () => {
    const expected_changes = [{ path: 'body.stock', change: 'changed', reason: 'stale reads are fine' }];
    const start = await api<StartRehearsalResponse>('/api/rehearsals', {
      method: 'POST',
      body: JSON.stringify({ repo_path: 'ShopFlow', base_ref: 'main', candidate_ref: 'feature/product-cache', expected_changes }),
    });
    const rerun = await api<RerunResponse>(`/api/rehearsals/${start.body.run_id}/rerun`, { method: 'POST', body: '{}' });
    for (const id of [start.body.run_id, rerun.body.new_run_id]) {
      expect((await waitForRun(id)).status).toBe('completed');
      const { body } = await api<RehearsalReport>(`/api/rehearsals/${id}/report`);
      expect(body.summary).toMatchObject({ regressions: 0, declared_overrides: 1 });
    }
  }, 60_000);

  it('adds the notes of the advisor set in CHANGE_REHEARSAL_ADVISOR', async () => {
    const fake = await fakeOllama(() => 500);
    vi.stubEnv('OLLAMA_HOST', fake.host);
    vi.stubEnv('CHANGE_REHEARSAL_ADVISOR', 'ollama:m:1');
    try {
      const start = await api<StartRehearsalResponse>('/api/rehearsals', {
        method: 'POST',
        body: JSON.stringify({ repo_path: 'ShopFlow', base_ref: 'main', candidate_ref: 'feature/product-cache', requirement: 'Cache reads' }),
      });
      expect((await waitForRun(start.body.run_id)).status).toBe('completed');
      const { body } = await api<RehearsalReport>(`/api/rehearsals/${start.body.run_id}/report`);
      expect(body.behavioral_diff_rows.find((r) => r.verdict === 'regression')?.advisor).toEqual({ unavailable: 'Ollama answered HTTP 500' });
      expect(fake.requests.map((r) => r.model)).toEqual(['m:1']);
    } finally {
      vi.unstubAllEnvs();
      await fake.close();
    }
  }, 60_000);

  it('reports a bad CHANGE_REHEARSAL_ADVISOR once at startup and runs without it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('CHANGE_REHEARSAL_ADVISOR', 'gpt');
    try {
      createApiServer();
      const start = await api<StartRehearsalResponse>('/api/rehearsals', {
        method: 'POST',
        body: JSON.stringify({ repo_path: 'ShopFlow', base_ref: 'main', candidate_ref: 'feature/product-cache', requirement: 'Cache reads' }),
      });
      expect((await waitForRun(start.body.run_id)).status).toBe('completed');
      const { body } = await api<RehearsalReport>(`/api/rehearsals/${start.body.run_id}/report`);
      expect(body.behavioral_diff_rows.some((r) => r.advisor)).toBe(false);
      expect(logged.mock.calls.flat().filter((m) => String(m).includes('CHANGE_REHEARSAL_ADVISOR'))).toHaveLength(1);
    } finally {
      logged.mockRestore();
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it('reports a missing branch as a failed run, not a crash', async () => {
    const start = await api<StartRehearsalResponse>('/api/rehearsals', {
      method: 'POST',
      body: JSON.stringify({ repo_path: 'ShopFlow', base_ref: 'main', candidate_ref: 'does-not-exist' }),
    });
    const final = await waitForRun(start.body.run_id);
    expect(final.status).toBe('failed');
    expect(final.error_code).toBe('GIT_REF_NOT_FOUND');
  }, 30_000);

  it('returns 404 for unknown runs', async () => {
    expect((await api('/api/rehearsals/CR-NOPE/status')).status).toBe(404);
  });
});
