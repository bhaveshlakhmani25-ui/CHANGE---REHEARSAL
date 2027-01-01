/**
 * init command — draft change-rehearsal.json for a repository from its OpenAPI
 * document or, failing that, its Express/Fastify GET routes.
 */
import chalk from "chalk";
import type { Command } from "commander";
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CONFIG_FILE, type RehearsalConfig } from "../../engine/rehearsal-config.js";
import { EXIT } from "../utils/exitCodes.js";

const SKIP_DIRS = new Set(["node_modules", "dist", "build", "test", "tests", "__tests__"]);
const SOURCE = /\.(js|mjs|cjs|ts)$/;
const TEST_FILE = /\.(test|spec)\.\w+$/;
const SPEC_FILE = /^(openapi|swagger)\.(json|ya?ml)$/i;
const HEALTH_PATHS = ["/health", "/healthz", "/status"];

const RECEIVER = String.raw`\b(?:app|router|fastify|server|\w+(?:App|Router))\s*\.\s*`;
const QUOTED_PATH = String.raw`(['"\x60])(\/[^'"\x60\n]*)\1`;
const GENERIC = String.raw`\s*(?:<[^(]*>)?\s*`;
const GET_CALL = new RegExp(`${RECEIVER}get${GENERIC}\\(\\s*${QUOTED_PATH}`, "g");
const ROUTE_CALL = new RegExp(`${RECEIVER}route${GENERIC}\\(\\s*(?=\\{)`, "g");
const STRING_OR_BRACE = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|[{}]/g;

/** The object literal starting at `start`, so one route's method never pairs with the next one's url. */
function objectAt(source: string, start: number): string {
  const token = new RegExp(STRING_OR_BRACE);
  token.lastIndex = start;
  let depth = 0;
  for (let m = token.exec(source); m; m = token.exec(source)) {
    if (m[0] === "{") depth++;
    else if (m[0] === "}" && --depth === 0) return source.slice(start, token.lastIndex);
  }
  return "";
}

function codeRoutes(source: string): string[] {
  // shortcut: only whole-line comments are dropped; parse the code if commented-out routes show up in drafts.
  const code = source.replace(/^\s*(\/\/|\*).*$/gm, "");
  const routes = [...code.matchAll(GET_CALL)].map((m) => m[2]!);
  for (const call of code.matchAll(ROUTE_CALL)) {
    const object = objectAt(code, call.index + call[0].length);
    const url = new RegExp(`\\burl\\s*:\\s*${QUOTED_PATH}`).exec(object);
    // The first `method:` is the route's own; a later one belongs to the handler.
    const method = /\bmethod\s*:\s*(\[[^\]]*\]|['"`]\w+['"`])/.exec(object)?.[1] ?? "";
    if (url && /['"`]GET['"`]/i.test(method)) routes.push(url[2]!);
  }
  return routes;
}

/** Path keys under a top-level `paths:`, each with whether it declares `get`. */
function yamlPaths(text: string): Array<[string, boolean]> {
  // shortcut: indentation scan of block style only (no flow style, $ref or anchors); use a YAML parser if specs need them.
  const found: Array<[string, boolean]> = [];
  let inPaths = false;
  let pathIndent = 0;
  let methodIndent = 0;
  for (const line of text.split(/\r?\n/)) {
    const body = line.trim();
    if (!body || body.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      inPaths = /^paths\s*:\s*(#.*)?$/.test(body);
      pathIndent = 0;
    } else if (inPaths) {
      pathIndent ||= indent;
      if (indent === pathIndent) {
        const key = /^(['"]?)(\/.*?)\1\s*:(\s|$)/.exec(body);
        if (key) found.push([key[2]!, false]);
        methodIndent = 0;
      } else if (found.length > 0) {
        methodIndent ||= indent;
        if (indent === methodIndent && /^get\s*:/.test(body)) found[found.length - 1]![1] = true;
      }
    }
  }
  return found;
}

function specPaths(file: string, text: string): Array<[string, boolean]> {
  if (!file.toLowerCase().endsWith(".json")) return yamlPaths(text);
  try {
    const paths = (JSON.parse(text) as { paths?: Record<string, object | null> }).paths ?? {};
    return Object.entries(paths).map(([route, item]) => [route, !!item && "get" in item]);
  } catch {
    return [];
  }
}

function scan(repo: string) {
  const specRoutes: string[] = [];
  const routes: string[] = [];
  const notes: string[] = [];
  let hasSpec = false;

  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    // Dirent reports a symlink as neither file nor directory, so links are never followed.
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && !SKIP_DIRS.has(entry.name)) walk(file);
      } else if (entry.isFile() && SPEC_FILE.test(entry.name)) {
        const paths = specPaths(file, readFileSync(file, "utf8"));
        if (paths.length === 0) notes.push(`No paths could be read from ${JSON.stringify(path.relative(repo, file))}.`);
        else hasSpec = true;
        specRoutes.push(...paths.filter(([, get]) => get).map(([route]) => route));
      } else if (entry.isFile() && SOURCE.test(entry.name) && !TEST_FILE.test(entry.name)) {
        routes.push(...codeRoutes(readFileSync(file, "utf8")));
      }
    }
  };
  walk(repo);
  return { hasSpec, specRoutes, routes, notes };
}

function startCommand(repo: string): string {
  try {
    const pkg = JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8"));
    if (pkg.scripts?.start) return "npm start";
    // `main` ends up in a shell command, so only a plain path is accepted.
    if (typeof pkg.main === "string" && /^[\w./@][\w./@-]*$/.test(pkg.main)) return `node ${pkg.main}`;
  } catch {
    // No readable package.json: fall through to the TODO.
  }
  return "TODO: command that starts your service on $PORT";
}

function draft(repo: string) {
  const { hasSpec, specRoutes, routes, notes } = scan(repo);
  const all = [...new Set(hasSpec ? specRoutes : routes)];
  const usable = all.filter((r) => !/[:{*]/.test(r)).sort();

  const ids = new Set<string>();
  const journeys = (usable.length > 0 ? usable : ["/TODO-path"]).map((route) => {
    const slug = `get-${route.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "root"}`;
    let id = slug;
    for (let n = 2; ids.has(id); n++) id = `${slug}-${n}`;
    ids.add(id);
    return { id, name: `GET ${route}`, steps: [{ description: `GET ${route}`, method: "GET", path: route }] };
  });

  const health = HEALTH_PATHS.find((p) => specRoutes.includes(p) || routes.includes(p));
  const config: RehearsalConfig = {
    service: { start: startCommand(repo), healthPath: health ?? "/TODO-health-path", seedPath: "/TODO-seed-path" },
    journeys,
  };
  return { config, skipped: all.length - usable.length, notes };
}

export async function initCommand(opts: { repo: string; force?: boolean }): Promise<number> {
  const repo = path.resolve(opts.repo);
  const file = path.join(repo, CONFIG_FILE);
  try {
    if (!statSync(repo, { throwIfNoEntry: false })?.isDirectory()) {
      console.error(chalk.red(`Not a directory: ${repo}`));
      return EXIT.INVALID_CONFIG;
    }
    const { config, skipped, notes } = draft(repo);
    // Remove first so --force replaces a symlinked config instead of writing through it.
    if (opts.force) rmSync(file, { force: true });
    writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { flag: "wx" });

    console.log(chalk.green(`Wrote ${file} (journeys: ${config.journeys.length})`));
    if (skipped > 0) console.log(`${skipped} route${skipped === 1 ? "" : "s"} with parameters skipped.`);
    for (const note of notes) console.log(chalk.yellow(note));

    const { start, healthPath, seedPath } = config.service;
    const todos = [start, healthPath, seedPath!, ...config.journeys.map((j) => j.steps[0]!.path)].filter((v) =>
      v.includes("TODO"),
    );
    console.log(chalk.bold("\nFill in before running:"));
    for (const todo of todos) console.log(`  - ${todo}`);
    console.log("Delete service.seedPath if your service has no seed endpoint.");

    console.log(chalk.dim("\nPattern matching misses routes that are built dynamically."));
    console.log(chalk.dim("Routes on a router mounted under a prefix need their paths fixed."));
    console.log(chalk.dim(`Commit ${CONFIG_FILE} on the base ref; it is only read from there.`));
    return EXIT.OK;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      console.error(chalk.red(`${file} already exists. Use --force to replace it.`));
      return EXIT.INVALID_CONFIG;
    }
    console.error(chalk.red("init failed:"), err instanceof Error ? err.message : String(err));
    return EXIT.EXECUTION_FAILURE;
  }
}

export function registerInitCommand(program: Command): void {
  program
    .command("init")
    .description(`Draft ${CONFIG_FILE} for a repository`)
    .option("--repo <path>", "Path to the repository", ".")
    .option("--force", "Replace an existing config")
    .action(async (opts: { repo: string; force?: boolean }) => {
      process.exit(await initCommand(opts));
    });
}
