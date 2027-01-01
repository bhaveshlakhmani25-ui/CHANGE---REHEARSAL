import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { declares, readExpectedChanges, validateExpectedChanges } from '../../engine/comparison/declarations.js';
import { EngineError } from '../../engine/errors.js';
import type { ExpectedChange } from '../../shared/contracts.js';

const ok: ExpectedChange = { journey: 'j', path: 'headers.cache-control', change: 'added', reason: 'reads are cacheable' };

describe('validateExpectedChanges', () => {
  it('accepts an empty list, every change kind and an entry without a journey', () => {
    expect(validateExpectedChanges([])).toEqual([]);
    const { journey: _, ...anywhere } = ok;
    const all = (['added', 'removed', 'changed', 'any'] as const).map((change) => ({ ...anywhere, change }));
    expect(validateExpectedChanges(all, new Set(['j']))).toEqual([]);
  });

  it.each([null, undefined, {}, 'x', { length: 0 }])('rejects %j, which is not an array', (value) => {
    expect(validateExpectedChanges(value)).toEqual(['must be an array']);
  });

  it.each([
    ['a null entry', null, 'must be an object'],
    ['a missing path', { ...ok, path: undefined }, 'path'],
    ['an empty path', { ...ok, path: ' ' }, 'path'],
    ['a missing reason', { ...ok, reason: undefined }, 'reason'],
    ['an empty reason', { ...ok, reason: '' }, 'reason'],
    ['a missing change', { ...ok, change: undefined }, 'change'],
    ['an unknown change', { ...ok, change: 'SECRET' }, 'change'],
    ['a journey that is not a string', { ...ok, journey: 7 }, 'journey'],
    ['an unknown journey', { ...ok, journey: 'SECRET' }, 'journey'],
    // "jouney" would otherwise silently widen the declaration to every journey.
    ['a misspelled field', { path: ok.path, change: 'any', reason: 'r', SECRET: 'j' }, 'unknown field'],
  ])('rejects %s, naming the entry but not its content', (_name, entry, mentions) => {
    const errors = validateExpectedChanges([ok, entry], new Set(['j']));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^\[1\]/);
    expect(errors[0]).toContain(mentions);
    expect(errors[0]).not.toContain('SECRET');
  });
});

describe('declares', () => {
  const diff = (field: string, kind: 'added' | 'removed' | 'changed' = 'added') => ({ field, kind, baselineValue: null, candidateValue: 1 });
  const matches = (d: Partial<ExpectedChange>, field = 'http_response.headers.Cache-Control', kind?: 'added' | 'removed' | 'changed') =>
    declares({ ...ok, ...d }, 'j', diff(field, kind));

  it('needs the journey, the contract path and the kind', () => {
    expect(matches({})).toBe(true);
    expect(matches({ journey: undefined })).toBe(true);
    expect(matches({ journey: 'other' })).toBe(false);
    expect(matches({ path: 'headers.etag' })).toBe(false);
    expect(matches({ change: 'changed' })).toBe(false);
    expect(matches({ change: 'any' }, undefined, 'removed')).toBe(true);
  });

  it('ignores header case and array indexes, and never covers fields below the path', () => {
    expect(matches({ path: 'headers.Cache-Control' })).toBe(true);
    expect(matches({ path: 'body.items.price' }, 'http_response.body.items[2].price')).toBe(true);
    expect(matches({ path: 'body' }, 'http_response.body.stock')).toBe(false);
  });
});

describe('readExpectedChanges', () => {
  const file = (content: string) => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'cr-expect-')), 'expected.json');
    writeFileSync(f, content);
    return f;
  };

  it('reads a valid file', async () => {
    expect(await readExpectedChanges(file(JSON.stringify([ok])), 'expected.json')).toEqual([ok]);
  });

  it.each([
    ['broken JSON', 'SECRET token', 'expected.json is not valid JSON'],
    ['an invalid entry', '[{"path":"SECRET"}]', 'expected.json is invalid: [0]'],
  ])('reports %s by source, without the content', async (_name, content, message) => {
    const err = await readExpectedChanges(file(content), 'expected.json').catch((e) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect(err.message).toContain(message);
    expect(err.message).not.toContain('SECRET');
  });

  it('reports a file it cannot read', async () => {
    await expect(readExpectedChanges(tmpdir(), 'expected.json')).rejects.toThrow('expected.json could not be read');
    await expect(readExpectedChanges(path.join(tmpdir(), 'cr-nope.json'), 'expected.json')).rejects.toThrow(EngineError);
  });
});
