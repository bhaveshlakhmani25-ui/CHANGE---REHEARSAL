/**
 * Change Rehearsal — HttpAdapter
 *
 * Executes `http` scenario steps against a running service
 * (`target.serviceBaseUrl`). Step input shape:
 *   { method: "GET" | "POST" | ..., path: "/products/1", body?: unknown }
 *
 * Transport headers that differ on every request (date, connection, ...) are
 * dropped before normalization so they never surface as behavioral diffs.
 */

import type { ScenarioPlanStep } from '../scenario/model.js';
import type { StepExecutionResult } from './model.js';
import type { AdapterContext, ExecutionAdapter } from './adapter.js';
import { normalizeHttpObservation } from './normalization.js';

// shortcut: fixed noise list; replace with Diffy-style primary/secondary noise detection in Phase 4.
const TRANSPORT_HEADERS = new Set([
  'date',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
]);

export class HttpAdapter implements ExecutionAdapter {
  public readonly name = 'HttpAdapter';

  canHandle(step: ScenarioPlanStep): boolean {
    return step.kind === 'http';
  }

  async executeStep(step: ScenarioPlanStep, context: AdapterContext): Promise<StepExecutionResult> {
    const started = Date.now();
    const base = context.target.serviceBaseUrl;
    const input = step.input ?? {};
    const method = String(input['method'] ?? 'GET').toUpperCase();
    const path = input['path'];

    if (!base || typeof path !== 'string') {
      return {
        stepId: step.id,
        sequence: step.sequence,
        status: 'error',
        durationMs: 0,
        observations: [],
        executionError: {
          code: 'INVALID_STEP',
          message: !base ? 'Execution target has no serviceBaseUrl' : 'HTTP step input needs a string "path"',
        },
      };
    }

    try {
      const response = await fetch(new URL(path, base), {
        method,
        headers: { 'content-type': 'application/json' },
        ...(input['body'] !== undefined ? { body: JSON.stringify(input['body']) } : {}),
        signal: AbortSignal.timeout(context.timeoutMs),
      });

      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        if (!TRANSPORT_HEADERS.has(key)) headers[key] = value;
      });

      const text = await response.text();
      let body: unknown = text;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        // Non-JSON bodies are compared as text.
      }

      return {
        stepId: step.id,
        sequence: step.sequence,
        status: response.status >= 400 ? 'failed' : 'passed',
        durationMs: Date.now() - started,
        observations: [
          normalizeHttpObservation(response.status, headers, body, `http:${context.target.kind}:${method} ${path}`),
        ],
      };
    } catch (err) {
      const timedOut = err instanceof Error && err.name === 'TimeoutError';
      return {
        stepId: step.id,
        sequence: step.sequence,
        status: timedOut ? 'timed_out' : 'error',
        durationMs: Date.now() - started,
        observations: [],
        executionError: {
          code: timedOut ? 'TIMEOUT' : 'ENV_UNAVAILABLE',
          message: `${method} ${path} failed: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }
  }
}
