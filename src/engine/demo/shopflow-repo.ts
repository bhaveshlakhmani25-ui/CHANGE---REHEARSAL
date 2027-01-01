/**
 * Builds the ShopFlow demo as a real git repository from examples/shopflow/:
 *   main                    — baseline
 *   feature/product-cache   — adds a product cache that is never invalidated (regression); declares its Cache-Control header
 *   refactor/route-helpers  — behavior-preserving refactor (control case)
 *   bug/checkout-crash      — checkout drops the connection (a PR that breaks a journey)
 */

import { execFile } from 'node:child_process';
import { copyFile, cp, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// src/engine/demo → repo root (also holds for dist/engine/demo)
export const SHOPFLOW_EXAMPLE_DIR = fileURLToPath(new URL('../../../examples/shopflow/', import.meta.url));

export const SHOPFLOW_BRANCHES = {
  base: 'main',
  regression: 'feature/product-cache',
  refactor: 'refactor/route-helpers',
  broken: 'bug/checkout-crash',
} as const;

export async function buildShopFlowRepo(dir?: string): Promise<string> {
  const repo = dir ?? (await mkdtemp(path.join(tmpdir(), 'shopflow-demo-')));
  const git = (...args: string[]) =>
    exec('git', ['-C', repo, '-c', 'user.name=Change Rehearsal', '-c', 'user.email=demo@change-rehearsal.local', ...args]);
  const put = (variant: string, file: string) =>
    copyFile(path.join(SHOPFLOW_EXAMPLE_DIR, variant, file), path.join(repo, file));

  await exec('git', ['init', '-q', '-b', SHOPFLOW_BRANCHES.base, repo]);
  await put('baseline', 'server.mjs');
  await put('baseline', 'change-rehearsal.json');
  await put('baseline', 'package.json');
  await git('add', '.');
  await git('commit', '-q', '-m', 'ShopFlow baseline');

  for (const [branch, variant, message] of [
    [SHOPFLOW_BRANCHES.regression, 'product-cache', 'Add caching to Product API to improve response time'],
    [SHOPFLOW_BRANCHES.refactor, 'safe-refactor', 'Refactor route helpers (no behavior change)'],
    [SHOPFLOW_BRANCHES.broken, 'checkout-crash', 'Rework checkout'],
  ] as const) {
    await git('checkout', '-q', '-b', branch, SHOPFLOW_BRANCHES.base);
    await put(variant, 'server.mjs');
    if (branch === SHOPFLOW_BRANCHES.regression) {
      await cp(path.join(SHOPFLOW_EXAMPLE_DIR, variant, '.change-rehearsal'), path.join(repo, '.change-rehearsal'), { recursive: true });
      await git('add', '.change-rehearsal');
    }
    await git('commit', '-q', '-am', message);
  }
  await git('checkout', '-q', SHOPFLOW_BRANCHES.base);
  return repo;
}

const DEMO_ALIASES = new Set(['shopflow', 'demo:shopflow']);
let demoRepo: Promise<string> | null = null;

/** "ShopFlow" / "demo:shopflow" build the demo repo once per process; any other value is a path, returned as-is. */
export function resolveRepoPath(repoPath: string): Promise<string> {
  if (DEMO_ALIASES.has(repoPath.trim().toLowerCase())) {
    demoRepo ??= buildShopFlowRepo();
    return demoRepo;
  }
  return Promise.resolve(repoPath);
}
