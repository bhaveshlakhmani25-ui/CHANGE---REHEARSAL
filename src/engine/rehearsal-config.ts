/**
 * Change Rehearsal — target repo configuration (change-rehearsal.json)
 *
 * A target repository declares how to start its service, the seed state, the
 * journeys to rehearse and the behaviors it protects. This module validates
 * that file and converts it into the engine's R03 behavior model.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { validateIgnoreRules, type IgnoreRule } from './comparison/declarations.js';
import type {
  BehaviorJourney,
  BehaviorJourneyStep,
  BehaviorProtectedBehavior,
  BehaviorSeverity,
  ConfidenceLevel,
} from './behavior/model.js';
import { EngineError } from './errors.js';

export const CONFIG_FILE = 'change-rehearsal.json';

export interface RehearsalConfig {
  service: { start: string; healthPath: string; seedPath?: string };
  seed?: unknown;
  journeys: Array<{
    id: string;
    name: string;
    description?: string;
    steps: Array<{ description: string; method?: string; path: string; body?: unknown; expect?: string }>;
  }>;
  protectedBehaviors?: Array<{
    id: string;
    description: string;
    observable: string;
    expectedOutcome: string;
    confidence: ConfidenceLevel;
    severity?: BehaviorSeverity;
    journeys: string[];
  }>;
  ignore?: IgnoreRule[];
}

const CONFIDENCE: ConfidenceLevel[] = ['confirmed', 'test_derived', 'contract_derived', 'inferred'];

export async function loadRehearsalConfig(repoDir: string): Promise<RehearsalConfig> {
  const file = path.join(repoDir, CONFIG_FILE);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    throw new EngineError('FIXTURE_NOT_FOUND', `No ${CONFIG_FILE} at the base ref. Add one to declare journeys and protected behaviors.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new EngineError('BEHAVIOR_INVALID', `${CONFIG_FILE} is not valid JSON: ${(err as Error).message}`);
  }
  const problems = validateConfig(parsed);
  if (problems.length > 0) {
    throw new EngineError('BEHAVIOR_INVALID', `${CONFIG_FILE} is invalid: ${problems.join('; ')}`);
  }
  return parsed as RehearsalConfig;
}

export function validateConfig(value: unknown): string[] {
  const errors: string[] = [];
  const isStr = (v: unknown) => typeof v === 'string' && v.length > 0;
  const c = value as Partial<RehearsalConfig> | null;
  if (!c || typeof c !== 'object') return ['config must be an object'];
  if (!c.service || !isStr(c.service.start) || !isStr(c.service.healthPath)) {
    errors.push('service.start and service.healthPath are required');
  }
  if (!Array.isArray(c.journeys) || c.journeys.length === 0) errors.push('journeys must be a non-empty array');
  const journeyIds = new Set<string>();
  for (const [i, j] of (c.journeys ?? []).entries()) {
    if (!isStr(j?.id) || !isStr(j?.name)) errors.push(`journeys[${i}] needs id and name`);
    if (journeyIds.has(j?.id)) errors.push(`duplicate journey id "${j.id}"`);
    journeyIds.add(j?.id);
    if (!Array.isArray(j?.steps)) errors.push(`journeys[${i}].steps must be an array`);
    for (const [k, s] of (j?.steps ?? []).entries()) {
      if (!isStr(s?.description) || !isStr(s?.path)) errors.push(`journeys[${i}].steps[${k}] needs description and path`);
    }
  }
  for (const [i, b] of (c.protectedBehaviors ?? []).entries()) {
    if (![b?.id, b?.description, b?.observable, b?.expectedOutcome].every(isStr)) {
      errors.push(`protectedBehaviors[${i}] needs id, description, observable, expectedOutcome`);
    }
    if (!CONFIDENCE.includes(b?.confidence)) errors.push(`protectedBehaviors[${i}].confidence must be one of ${CONFIDENCE.join(', ')}`);
    for (const jid of b?.journeys ?? []) {
      if (!journeyIds.has(jid)) errors.push(`protectedBehaviors[${i}] references unknown journey "${jid}"`);
    }
  }
  errors.push(...validateIgnoreRules(c.ignore, journeyIds));
  return errors;
}

/** Convert the config into R03 journeys (with a seed step first) and protected behaviors. */
export function toBehaviorModel(config: RehearsalConfig): {
  journeys: BehaviorJourney[];
  behaviors: BehaviorProtectedBehavior[];
} {
  const seedDataRef = `${CONFIG_FILE}#seed`;
  const journeys = config.journeys.map((j): BehaviorJourney => {
    const declared: BehaviorJourneyStep[] = j.steps.map((s, i) => ({
      id: `${j.id}-step-${i + 1}`,
      sequence: i + 2,
      kind: 'http',
      description: s.description,
      input: { method: s.method ?? 'GET', path: s.path, ...(s.body !== undefined ? { body: s.body } : {}) },
      ...(s.expect ? { expectedHint: s.expect } : {}),
    }));
    const seedStep: BehaviorJourneyStep | null = config.service.seedPath
      ? {
          id: `${j.id}-seed`,
          sequence: 1,
          kind: 'http',
          description: 'Reset service state to the declared seed',
          input: { method: 'POST', path: config.service.seedPath, body: config.seed ?? {} },
        }
      : null;
    return {
      id: j.id,
      name: j.name,
      description: j.description ?? j.name,
      // A journey with no declared steps stays empty so the generator reports it as not exercised.
      steps: declared.length > 0 && seedStep ? [seedStep, ...declared] : declared,
      provenance: { confidence: 'test_derived', sourceKind: 'test', sourceRef: CONFIG_FILE },
      confidence: 'test_derived',
      seedDataRef,
    };
  });

  const behaviors = (config.protectedBehaviors ?? []).map((b): BehaviorProtectedBehavior => ({
    id: b.id,
    description: b.description,
    observable: b.observable,
    expectedOutcome: b.expectedOutcome,
    provenance: {
      confidence: b.confidence,
      sourceKind: b.confidence === 'inferred' ? 'inference' : 'contract',
      sourceRef: CONFIG_FILE,
    },
    confidence: b.confidence,
    relatedJourneyIds: b.journeys,
    ...(b.severity ? { severity: b.severity } : {}),
  }));

  return { journeys, behaviors };
}
