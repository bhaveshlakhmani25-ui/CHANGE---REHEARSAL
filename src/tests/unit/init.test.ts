import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { initCommand } from '../../cli/commands/init.js';
import { validateConfig, type RehearsalConfig } from '../../engine/rehearsal-config.js';

let repo: string;
let out: string[];

beforeEach(() => {
  repo = mkdtempSync(path.join(tmpdir(), 'cr-init-'));
  out = [];
  const capture = (...args: unknown[]) => void out.push(args.join(' '));
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(repo, { recursive: true, force: true });
});

function write(file: string, content: string): void {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), content);
}

const configFile = () => path.join(repo, 'change-rehearsal.json');

async function init(force?: boolean): Promise<RehearsalConfig> {
  expect(await initCommand({ repo, force })).toBe(0);
  const config = JSON.parse(readFileSync(configFile(), 'utf8')) as RehearsalConfig;
  expect(validateConfig(config)).toEqual([]);
  return config;
}

const paths = (c: RehearsalConfig) => c.journeys.map((j) => j.steps[0]!.path).sort();

describe('init: OpenAPI', () => {
  it('drafts one GET journey per parameterless GET path from JSON', async () => {
    write('openapi.json', JSON.stringify({
      openapi: '3.0.0',
      paths: { '/products': { get: {}, post: {} }, '/products/{id}': { get: {} }, '/carts': { post: {} } },
    }));
    const config = await init();
    expect(paths(config)).toEqual(['/products']);
    expect(config.journeys[0]!.steps[0]!.method).toBe('GET');
    expect(out.join('\n')).toContain('1 route with parameters skipped');
  });

  it('reads YAML, ignoring nested get keys, comments and later top-level keys', async () => {
    write('docs/openapi.yaml', [
      'openapi: 3.0.0',
      'paths:   # all routes',
      '    /items:',
      '        get:',
      '            summary: list',
      '    "/health":',
      '        get: {}',
      '',
      '# comment',
      '    /writes:',
      '        post:',
      '            responses:',
      '                get: nope',
      "    '/items/{id}':",
      '        get:',
      'components:',
      '    /not-a-path:',
      '        get:',
    ].join('\r\n'));
    const config = await init();
    expect(paths(config)).toEqual(['/health', '/items']);
    expect(config.service.healthPath).toBe('/health');
  });

  it('wins over route patterns, but health still comes from the code when the spec omits it', async () => {
    write('swagger.json', JSON.stringify({ paths: { '/spec': { get: {} } } }));
    write('server.js', "app.get('/code', h); app.get('/healthz', h);");
    const config = await init();
    expect(paths(config)).toEqual(['/spec']);
    expect(config.service.healthPath).toBe('/healthz');
  });

  it('falls back to route patterns when the spec is unreadable', async () => {
    write('openapi.json', '{ nope');
    write('server.js', "app.get('/code', h);");
    expect(paths(await init())).toEqual(['/code']);
    expect(out.join('\n')).toContain('openapi.json');
  });
});

describe('init: route patterns', () => {
  it('finds Express and Fastify GET routes and skips parameterised and non-GET ones', async () => {
    write('src/a.ts', `
      app.get('/x', h);
      router.get("/y", h);
      app.get('/x/:id', h);
      app.get('/files/*', h);
      router.get('/z/{id}', h);
      app.post('/nope', h);
      app.get('port');
      axios.get('/remote');
      // app.get('/commented', h);
    `);
    write('src/b.mjs', `
      fastify.get('/z', h);
      fastify.route({ method: 'POST', url: '/posted', handler: h });
      fastify.route({ method: 'POST', url: '/proxy', handler: () => fetch(u, { method: 'GET' }) });
      fastify.route({
        url: '/w',
        schema: { querystring: {} },
        method: 'GET',
      });
      fastify.route({ method: ['GET', 'HEAD'], url: '/multi', handler: h });
    `);
    write('src/c.ts', "fastify.get<{ Querystring: Q }>('/typed', h); fastify.route<R>({ method: 'GET', url: '/typed-route' });");
    const config = await init();
    expect(paths(config)).toEqual(['/multi', '/typed', '/typed-route', '/w', '/x', '/y', '/z']);
    expect(out.join('\n')).toContain('3 routes with parameters skipped');
  });

  it('skips vendored, built, hidden, test and symlinked files', async () => {
    for (const dir of ['node_modules/m', 'dist', 'build', '.git', '.cache', 'tests']) {
      write(`${dir}/s.js`, "app.get('/hidden', h);");
    }
    write('s.test.js', "app.get('/hidden', h);");
    const outside = mkdtempSync(path.join(tmpdir(), 'cr-outside-'));
    writeFileSync(path.join(outside, 's.js'), "app.get('/linked', h);");
    symlinkSync(outside, path.join(repo, 'linked'));
    symlinkSync(path.join(outside, 's.js'), path.join(repo, 'l.js'));
    try {
      expect(paths(await init())).toEqual(['/TODO-path']);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('gives one journey per duplicate route and unique ids', async () => {
    write('a.js', "app.get('/a-b', h); app.get('/a/b', h); app.get('/a/b/2', h); app.get('/', h);");
    write('b.js', "router.get('/a/b', h);");
    const config = await init();
    expect(paths(config)).toEqual(['/', '/a-b', '/a/b', '/a/b/2']);
    expect(new Set(config.journeys.map((j) => j.id)).size).toBe(4);
  });
});

describe('init: service settings and output', () => {
  it('uses npm start when scripts.start exists', async () => {
    write('package.json', JSON.stringify({ scripts: { start: 'node x' }, main: 'y.js' }));
    expect((await init()).service.start).toBe('npm start');
  });

  it('uses node <main> without a start script', async () => {
    write('package.json', JSON.stringify({ main: 'src/index.js' }));
    expect((await init()).service.start).toBe('node src/index.js');
  });

  it.each([
    ['a shell-injecting main', JSON.stringify({ main: 'x.js; rm -rf ~' })],
    ['a malformed package.json', '{ nope'],
  ])('leaves start as a TODO for %s', async (_name, pkg) => {
    write('package.json', pkg);
    expect((await init()).service.start).toBe('TODO: command that starts your service on $PORT');
  });

  it('still writes a valid draft with no routes, listing every TODO and the caveats', async () => {
    const config = await init();
    expect(paths(config)).toEqual(['/TODO-path']);
    expect(config.service).toEqual({
      start: 'TODO: command that starts your service on $PORT',
      healthPath: '/TODO-health-path',
      seedPath: '/TODO-seed-path',
    });
    const text = out.join('\n');
    for (const todo of [config.service.start, '/TODO-health-path', '/TODO-seed-path', '/TODO-path']) {
      expect(text).toContain(todo);
    }
    expect(text).toContain('dynamically');
    expect(text).toContain('mounted under a prefix');
    expect(text).toContain('base ref');
  });

  it('leaves an existing config byte-identical without --force and replaces it with it', async () => {
    write('change-rehearsal.json', '{"mine":true}  \n');
    expect(await initCommand({ repo })).toBe(3);
    expect(readFileSync(configFile(), 'utf8')).toBe('{"mine":true}  \n');
    expect((await init(true)).journeys).toHaveLength(1);
  });

  it('does not write through a symlinked config', async () => {
    const target = path.join(repo, 'elsewhere');
    symlinkSync(target, configFile());
    expect(await initCommand({ repo })).toBe(3);
    await init(true);
    expect(existsSync(target)).toBe(false);
  });

  it('exits 3 when the repo is not a directory', async () => {
    expect(await initCommand({ repo: path.join(repo, 'missing') })).toBe(3);
  });
});
