/**
 * Rules people write about fields, each with a reason:
 *   - expected changes, the differences a PR's author says are meant. They come from the PR, so they
 *     are untrusted: errors name the entry, never its content.
 *   - ignore rules, fields the base config never counts.
 */

import { readFile } from 'node:fs/promises';
import type { ExpectedChange } from '../../shared/contracts.js';
import { EngineError } from '../errors.js';
import { contractPath } from './matching.js';
import type { ObservationFieldDiff } from './model.js';

/** Where a PR declares its expected changes, relative to its root. */
export const EXPECTED_FILE = '.change-rehearsal/expected.json';

const CHANGES: unknown[] = ['added', 'removed', 'changed', 'any'];

/** Problems with the declarations; unknown journeys are reported only when `journeyIds` is given. */
export function validateExpectedChanges(value: unknown, journeyIds?: ReadonlySet<string>): string[] {
  if (!Array.isArray(value)) return ['must be an array'];
  return value.flatMap((entry, i) => {
    const errors = fieldRuleErrors(entry, ['journey', 'path', 'change', 'reason'], journeyIds);
    if (isObject(entry) && !CHANGES.includes(entry['change'])) errors.push(`change must be one of ${CHANGES.join(', ')}`);
    return errors.map((e) => `[${i}]: ${e}`);
  });
}

/** A field that never counts against a PR, e.g. a value that rotates daily. Read from the base config only. */
export interface IgnoreRule {
  /** Journey id; absent means any journey. */
  journey?: string;
  path: string;
  reason: string;
}

export function validateIgnoreRules(value: unknown, journeyIds: ReadonlySet<string>): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return ['ignore must be an array'];
  return value.flatMap((entry, i) => {
    const errors = fieldRuleErrors(entry, ['journey', 'path', 'reason'], journeyIds);
    // "http_response" is the whole response, status included.
    if (errors.length === 0 && ['status', 'http_response'].includes(contractPath(entry.path))) errors.push('status cannot be ignored');
    return errors.map((e) => `ignore[${i}]: ${e}`);
  });
}

/** Checks both kinds of rule share. */
function fieldRuleErrors(entry: unknown, allowed: string[], journeyIds?: ReadonlySet<string>): string[] {
  if (!isObject(entry)) return ['must be an object'];
  const isText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
  const errors = ['path', 'reason'].filter((k) => !isText(entry[k])).map((k) => `${k} must be a non-empty string`);
  const { journey } = entry;
  if (journey !== undefined && !isText(journey)) errors.push('journey must be a non-empty string when present');
  else if (isText(journey) && journeyIds && !journeyIds.has(journey)) errors.push('journey is not a journey id at the base ref');
  // A misspelled "journey" would silently widen the entry to every journey.
  if (Object.keys(entry).some((k) => !allowed.includes(k))) errors.push(`has an unknown field (allowed: ${allowed.join(', ')})`);
  return errors;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Validated declarations, or an EngineError that names `source`. */
export function checkExpectedChanges(value: unknown, source: string, journeyIds?: ReadonlySet<string>): ExpectedChange[] {
  const errors = validateExpectedChanges(value, journeyIds);
  if (errors.length > 0) throw new EngineError('BEHAVIOR_INVALID', `${source} is invalid: ${errors.join('; ')}`);
  return value as ExpectedChange[];
}

export async function readExpectedChanges(file: string, source: string, journeyIds?: ReadonlySet<string>): Promise<ExpectedChange[]> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    throw new EngineError('BEHAVIOR_INVALID', `${source} could not be read (${(err as NodeJS.ErrnoException).code})`, err);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The parser's own message quotes the file.
    throw new EngineError('BEHAVIOR_INVALID', `${source} is not valid JSON`);
  }
  return checkExpectedChanges(parsed, source, journeyIds);
}

/** Whether the rule is about this contract path in this journey. */
export function coversField(rule: { journey?: string; path: string }, journeyId: string, path: string): boolean {
  return (rule.journey === undefined || rule.journey === journeyId) && contractPath(rule.path) === path;
}

/** Whether the declaration covers this difference: same journey, contract path and kind. */
export function declares(declaration: ExpectedChange, journeyId: string, diff: ObservationFieldDiff): boolean {
  return (
    coversField(declaration, journeyId, contractPath(diff.field)) &&
    (declaration.change === 'any' || declaration.change === (diff.kind ?? 'changed'))
  );
}
