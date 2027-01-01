import { afterEach, describe, expect, it, vi } from 'vitest';
import { addAdvisorNotes } from '../../engine/rehearse.js';
import type { BehavioralDiffRow } from '../../shared/contracts.js';
import { fakeOllama } from '../mocks/fakeOllama.js';

const row = (id: string, patch: Partial<BehavioralDiffRow> = {}): BehavioralDiffRow => ({
  journey_id: id, journey_name: id, scenario_id: id, verdict: 'potentially_affected', is_expected_change: false, ...patch,
});
const difference = (scenarioId: string, fields = ['http_response.body.items[0].price']) => ({
  scenarioId,
  stepResults: [{ fieldDiffs: fields.map((field) => ({ field, baselineValue: 1, candidateValue: 2, kind: 'changed' as const })) }],
});
const file = (path: string, content?: string) => ({
  path,
  changeType: 'modified' as const,
  hunks: content ? [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, content }] : [],
});
const code = [file('src/a.js', '@@ -1 +1 @@\n-old\n+new')];

afterEach(() => vi.unstubAllEnvs());

async function ask(reply: (i: number) => string | number, rows: BehavioralDiffRow[], over: { files?: typeof code; fields?: string[]; requirement?: string } = {}) {
  const fake = await fakeOllama(reply);
  vi.stubEnv('OLLAMA_HOST', fake.host);
  try {
    await addAdvisorNotes('m', rows, rows.map((r) => difference(r.journey_id, over.fields)), over.files ?? code, over.requirement ?? 'raise prices');
  } finally {
    await fake.close();
  }
  return fake.requests;
}

describe('addAdvisorNotes', () => {
  it.each([
    ['the intent is empty', { requirement: ' ' }],
    ['the change has no readable code diff', { files: [file('logo.png')] }],
    ['only the declarations changed', { files: [file('.change-rehearsal/expected.json', '@@ -1 +1 @@\n+[]')] }],
    ['the row has no field differences', { fields: [] }],
  ])('makes no call when %s', async (_name, over) => {
    const rows = [row('a')];
    expect(await ask(() => 500, rows, over)).toEqual([]);
    expect(rows[0].advisor).toBeUndefined();
  });

  it.each(['preserved', 'intentional_change', 'not_exercised'] as const)('makes no call for a %s row', async (verdict) => {
    expect(await ask(() => 500, [row('a', { verdict })])).toEqual([]);
  });

  it('keeps earlier answers and stops calling once Ollama is unavailable', async () => {
    const answer = { suggestion: 'needs_review', intent_quote: 'raise prices', field: 'body.items.price', diff_quote: '+new' };
    const rows = [row('a'), row('b', { verdict: 'preserved' }), row('c'), row('d')];
    const requests = await ask((i) => (i < 3 ? JSON.stringify(answer) : 500), rows);
    const unavailable = { unavailable: 'Ollama answered HTTP 500' };
    expect(rows.map((r) => r.advisor)).toEqual([answer, undefined, unavailable, unavailable]);
    expect(requests).toHaveLength(4);
  });

  it('asks about the next row after an answer that was dropped', async () => {
    const rows = [row('a'), row('b')];
    expect(await ask(() => 'garbage', rows)).toHaveLength(6);
    expect(rows.map((r) => r.advisor)).toEqual([undefined, undefined]);
  });
});
