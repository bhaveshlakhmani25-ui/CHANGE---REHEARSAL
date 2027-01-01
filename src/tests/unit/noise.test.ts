import { describe, it, expect } from 'vitest';
import { contractPath, extractFieldDiffs, compareStepObservations } from '../../engine/comparison/matching.js';
import { serializeDifferenceRecord, deserializeDifferenceRecord } from '../../engine/comparison/serialization.js';
import type { BehavioralDifferenceRecord } from '../../engine/comparison/model.js';
import { normalizeHttpObservation } from '../../engine/execution/normalization.js';

const kinds = (a: unknown, b: unknown) => extractFieldDiffs(a, b, 'body').map((d) => d.kind);

describe('field diff kinds', () => {
  it('tells an absent field from a present null', () => {
    expect(kinds({}, { a: null })).toEqual(['added']);
    expect(kinds({ a: null }, { a: 1 })).toEqual(['changed']);
    expect(kinds({ a: 1 }, {})).toEqual(['removed']);
    expect(extractFieldDiffs({}, { a: null }, 'body')[0]).toMatchObject({ baselineValue: null, candidateValue: null });
    // inherited names are not "present"
    expect(kinds({}, { constructor: 1 })).toEqual(['added']);
    expect(kinds([1], [1, null])).toEqual(['added']);
  });

  it('marks a whole missing observation as added or removed', () => {
    const obs = [normalizeHttpObservation(200, {}, { a: 1 }, 's')];
    expect(compareStepObservations([], obs).map((d) => d.kind)).toEqual(['added']);
    expect(compareStepObservations(obs, []).map((d) => d.kind)).toEqual(['removed']);
  });

  it('flags every diff under a reordered array, and only then', () => {
    expect(extractFieldDiffs([1, 2], [2, 1], 'body').map((d) => d.reordered)).toEqual([true, true]);
    const nested = extractFieldDiffs([{ id: 1 }, { id: 2 }], [{ id: 2 }, { id: 1 }], 'body');
    expect(nested.map((d) => d.reordered)).toEqual([true, true]);
    expect(extractFieldDiffs([1, 2], [1, 3], 'body')[0].reordered).toBeUndefined();
  });

  it('builds the contract path', () => {
    expect(contractPath('http_response.body.items[2].price')).toBe('body.items.price');
    expect(contractPath('http_response[1].body.a[0][3]')).toBe('body.a');
    expect(contractPath('http_response.headers.Cache-Control')).toBe('headers.cache-control');
    expect(contractPath('http_response.status')).toBe('status');
  });

  it('survives serialization', () => {
    const record: BehavioralDifferenceRecord = {
      differenceId: 'd', scenarioId: 's', journeyId: 'j', verdict: 'POTENTIAL_DIFFERENCE', summary: 'x', detail: 'y',
      stepResults: [{
        stepId: 'st', sequence: 1, baselineStatus: 'passed', candidateStatus: 'passed', baselineMissing: false,
        candidateMissing: false, fieldDiffs: extractFieldDiffs([1, 2], [2, 1], 'body'),
      }],
      confidence: 'inferred', provenance: { confidence: 'inferred', sourceKind: 'inference', sourceRef: 'r' },
      baselineExecutionStatus: 'passed', candidateExecutionStatus: 'passed',
      comparedAt: '2027-01-01T00:00:00.000Z', comparatorVersion: '1.0',
    };
    const out = deserializeDifferenceRecord(serializeDifferenceRecord(record));
    expect(out.stepResults[0].fieldDiffs[0]).toMatchObject({ kind: 'changed', reordered: true });
  });
});
