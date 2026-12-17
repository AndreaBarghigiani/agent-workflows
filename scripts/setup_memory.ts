/**
 * Write and check the tracked Basic Memory routing block (issue #105).
 *
 * A memory-enabled consumer's root `AGENTS.md` is the single routing
 * source: a managed block names `write_project`, `search_projects` and
 * `related_projects` beside a short policy. Setup writes only that block
 * and links the memory capability skill; nothing is generated under
 * `.agents/memory/` and nothing is copied into a worktree, because the
 * routing travels in the tracked file. Registering Basic Memory's MCP server
 * belongs to T3 Code's `configure-mcp` flow (or the client's own CLI outside
 * T3); this command never writes a client file. No memory I/O, no hooks.
 *
 * Files left behind by the retired routing and connection stack are
 * reported as warnings and never read, edited or deleted.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CAPABILITIES_FILE,
  MEMORY_SKILLS,
  SKILLS_MIGRATION,
  install,
  prepare_install,
  pyResolve,
  read_capabilities,
  repair_command,
} from './install.ts';
import { atomicWrite } from './lib/atomic.ts';
import { runGit } from './lib/git.ts';
import { UnicodeDecodeError, ValueError } from './lib/pyerrors.ts';
import { jsonDumps } from './lib/pyjson.ts';
import { readText } from './lib/pyio.ts';
import { probeRegularFile } from './lib/regular_file.ts';

export const START = '<!-- agent-workflows:memory:start -->';
export const END = '<!-- agent-workflows:memory:end -->';
export const DEFAULT_SKILLS = [...MEMORY_SKILLS];

const HEADING = '\n## Development memory\n\n';
const POLICY =
  'Save project decisions, findings, and handoffs to Basic Memory rather' +
  ' than client-native memory. Pass `project` explicitly on every scoped' +
  " Basic Memory MCP call; do not rely on or change the service's default" +
  ' project. Use `search_projects` for default reads and `related_projects`' +
  ' only for a task-specific reason; routing identifies the destination and' +
  ' does not authorize writes. If Basic Memory is unavailable, report the' +
  ' note as unsaved in the handoff and do not fall back to client-native' +
  ' memory.';
// The two earlier generated texts, recognized only to name an outdated
// pointer to the removed `.agents/memory/config.md`.
const LEGACY_POINTERS = [
  START + HEADING + 'Save project decisions, findings, and handoffs to Basic' +
    ' Memory. Read `.agents/memory/config.md` before saving. If Basic Memory' +
    ' is unavailable, report the note as unsaved in the handoff and do not' +
    ' fall back to client-native memory.\n' + END,
  START + HEADING + 'Read `.agents/memory/config.md` before using Basic' +
    ' Memory in this checkout.\n' + END,
];
const HOOK_FILES = [
  '.codex/hooks.json',
  '.codex/config.toml',
  '.claude/settings.json',
  '.claude/settings.local.json',
];

// --- Routing ------------------------------------------------------------------

export interface Routing {
  write_project: string;
  search_projects: string[];
  related_projects: string[];
}

const SLUG = '[a-z0-9][a-z0-9-]{0,62}';
const SCOPE_RE = new RegExp(`^(?:${SLUG}/)?${SLUG}$`);

export function validate_routing(
  write: string,
  search: string[] | null = null,
  related: string[] | null = null,
): Routing {
  const routing: Routing = {
    write_project: write,
    search_projects: search ?? [write],
    related_projects: related ?? [],
  };
  const { search_projects, related_projects } = routing;
  for (const scope of [write, ...search_projects, ...related_projects]) {
    if (!SCOPE_RE.test(scope)) {
      throw new ValueError(
        'Expected a lowercase project slug or workspace/project name',
      );
    }
  }
  for (const list of [search_projects, related_projects]) {
    if (new Set(list).size !== list.length) {
      throw new ValueError('Duplicate project scope');
    }
  }
  if (search_projects[0] !== write) {
    throw new ValueError('Write project must be first in search_projects');
  }
  if (related_projects.some((scope) => search_projects.includes(scope))) {
    throw new ValueError('Default and related scopes must be disjoint');
  }
  return routing;
}

const spell = (scopes: string[]): string =>
  scopes.length ? scopes.map((scope) => `\`${scope}\``).join(', ') : '(none)';

export function render_block(routing: Routing): string {
  return (
    START + HEADING + POLICY + '\n\n' +
    `- \`write_project\`: ${spell([routing.write_project])}\n` +
    `- \`search_projects\`: ${spell(routing.search_projects)}\n` +
    `- \`related_projects\`: ${spell(routing.related_projects)}\n` +
    END
  );
}

/** The routing a block's own bullets spell out, or null when they do not. */
function bullets(block: string): Routing | null {
  const field = (name: string): string[] | null => {
    const found = new RegExp(`^- \`${name}\`: (.*)$`, 'm').exec(block);
    if (found === null) return null;
    return found[1] === '(none)'
      ? []
      : [...found[1].matchAll(/`([^`]*)`/g)].map((match) => match[1]);
  };
  const write = field('write_project');
  const search = field('search_projects');
  const related = field('related_projects');
  if (write?.length !== 1 || search === null || related === null) return null;
  try {
    return validate_routing(write[0], search, related);
  } catch (error) {
    if (error instanceof ValueError) return null;
    throw error;
  }
}

export type BlockState = 'absent' | 'legacy_pointer' | 'current' | 'customized';

export interface Classified {
  state: BlockState;
  routing: Routing | null;
  /** The block's span in the text, markers included; -1 when absent. */
  start: number;
  end: number;
}

/** Classify the managed block in `text`; malformed markers raise. */
export function classify_block(text: string, path: string): Classified {
  const start = text.indexOf(START);
  const end = text.indexOf(END);
  if (start < 0 && end < 0) {
    return { state: 'absent', routing: null, start: -1, end: -1 };
  }
  if (
    start < 0 ||
    end < 0 ||
    start !== text.lastIndexOf(START) ||
    end !== text.lastIndexOf(END) ||
    start > end
  ) {
    throw new ValueError(
      `Malformed memory policy block in ${path}` +
        ` (markers \`${START}\`/\`${END}\`); preserve and review`,
    );
  }
  const span = { start, end: end + END.length };
  const block = text.slice(span.start, span.end);
  if (LEGACY_POINTERS.includes(block)) {
    return { state: 'legacy_pointer', routing: null, ...span };
  }
  const routing = bullets(block);
  if (routing !== null && render_block(routing) === block) {
    return { state: 'current', routing, ...span };
  }
  return { state: 'customized', routing: null, ...span };
}

// --- Preflight ----------------------------------------------------------------

export interface SetupOptions {
  check?: boolean;
  claude_skills?: boolean;
  write_project?: string | null;
  search_projects?: string[] | null;
  related_projects?: string[] | null;
  /** Memory-skill source probe for the destinations check; the default
   * inspects the pinned library worktree. A caller planning an install from
   * a different revision (the update planner's target) injects its own. */
  library_has?: (name: string) => boolean;
}

export interface SetupPreflight {
  source: string;
  root: string;
  agents: string;
  existing: string;
  /** The AGENTS.md text a write would produce. */
  updated: string;
  names: string[];
  /** The routing the run reports: the requested one, else the block's. */
  routing: Routing;
  /** Warnings about legacy routing files; they never change the outcome. */
  leftovers: string[];
}

const isFile = (path: string): boolean =>
  probeRegularFile(path).state === 'file';
/** `lstat`, or undefined when the path cannot be inspected (a scan error means not found). */
function exists(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function contained(root: string, path: string): string {
  const resolved = pyResolve(path);
  if (resolved === root || !resolved.startsWith(root + sep)) {
    throw new ValueError(`Setup path escapes the consumer root: ${resolved}`);
  }
  return resolved;
}

/** Refusals for the memory skill links, without writing. */
export function memory_skill_destinations(
  source: string,
  root: string,
  library_has: (name: string) => boolean,
  names: string[] = DEFAULT_SKILLS,
): void {
  for (const name of names) {
    if (basename(name) !== name || name === '.' || name === '..' || !library_has(name)) {
      throw new ValueError(
        `Expected memory skill missing from the pinned library: ${name}`,
      );
    }
    const destination = join(root, '.agents/skills', name);
    contained(root, dirname(destination));
    const expected = join(source, '.agents/skills', name);
    if (exists(destination)?.isSymbolicLink()) {
      if (pyResolve(destination) !== expected) {
        throw new ValueError(
          `Conflicting memory skill link: ${destination} resolves to` +
            ` ${pyResolve(destination)}, expected ${expected}; retarget it` +
            ' only after a reviewed decision',
        );
      }
    } else if (existsSync(destination)) {
      throw new ValueError(
        `Local skill override: ${destination}; the pinned memory` +
          ' capability expects a managed link here and cannot exclude a' +
          ' name; remove it only after a reviewed decision',
      );
    }
  }
}

/** Noninteractive helper: proceed only on an explicitly recorded choice. */
export function require_memory_choice(root: string): string {
  const recorded = read_capabilities(root);
  if (recorded === null) {
    throw new ValueError(
      'No Basic Memory choice recorded; record it first with' +
        ' node .agent-workflows/bin/agent-workflows.ts install --project .' +
        ` --memory enabled (writes ${CAPABILITIES_FILE}).` +
        ' The helper never enables memory silently.',
    );
  }
  if (recorded !== 'enabled') {
    throw new ValueError(
      `Basic Memory is declined in ${CAPABILITIES_FILE}; to enable it` +
        ' later, record the reviewed choice with' +
        ' node .agent-workflows/bin/agent-workflows.ts install' +
        ' --memory enabled.',
    );
  }
  return recorded;
}

/** An old capture hook cannot be carried forward silently; read only regular files. */
function scan_capture_hooks(root: string): void {
  for (const name of HOOK_FILES) {
    const path = join(root, name);
    const probe = probeRegularFile(path);
    if (probe.state === 'absent') continue;
    if (probe.state === 'unusual' && probe.description === 'a broken symbolic link') {
      continue;
    }
    if (probe.state !== 'file') {
      const what = probe.state === 'unusual' ? probe.description : 'unreadable';
      throw new ValueError(
        `${name} is ${what}; the legacy capture-hook check cannot read it.` +
          ' Preserve and review it; nothing was written.',
      );
    }
    if (readText(contained(root, path)).includes('memory_lifecycle.py')) {
      throw new ValueError(
        `Retire the old custom capture hook in ${name} before setup;` +
          ' see docs/memory/migration.md',
      );
    }
  }
}

/** Warnings for legacy routing files; never reads their routing, never fails. */
export function scan_leftovers(root: string): string[] {
  const warnings: string[] = [];
  const memory = join(root, '.agents/memory');
  try {
    const stats = exists(memory);
    const names = !stats
      ? []
      : stats.isDirectory()
        ? readdirSync(memory).sort().map((name) => `.agents/memory/${name}`)
        : ['.agents/memory'];
    if (names.length) {
      warnings.push(
        'Legacy memory routing files are left in place and no longer read:' +
          ` ${names.join(', ')}. Remove them after review; see` +
          ' docs/memory/migration.md.',
      );
    }
  } catch {
    // An unreadable path is reported as not found.
  }
  if (exists(join(root, '.agents/memory-routing.md'))) {
    warnings.push(
      'Legacy memory routing file is left in place and no longer read:' +
        ' .agents/memory-routing.md. Remove it after review; see' +
        ' docs/memory/migration.md.',
    );
  }
  try {
    const t3 = join(root, 't3.json');
    if (probeRegularFile(t3).state === 'file') {
      const data = JSON.parse(readFileSync(t3, 'utf8')) as {
        scripts?: { name?: unknown; id?: unknown; command?: unknown }[];
      };
      for (const script of Array.isArray(data?.scripts) ? data.scripts : []) {
        if (
          typeof script?.command === 'string' &&
          script.command.includes('setup_memory_connections')
        ) {
          warnings.push(
            `t3.json script "${script.name ?? script.id ?? 'unnamed'}" still` +
              ' runs setup_memory_connections, which this library version' +
              ' removed; edit the command to drop it; see' +
              ' docs/memory/migration.md.',
          );
        }
      }
    }
  } catch {
    // An unreadable or invalid t3.json produces no warning.
  }
  // Only the retired stack's own ownership record proves it wrote these.
  if (exists(join(root, '.agents/memory/connections.json'))) {
    const found = ['.mcp.json', '.codex/config.toml', 'opencode.json'].filter(
      (name) => exists(join(root, name)),
    );
    if (found.length) {
      warnings.push(
        'The retired connection stack generated Basic Memory entries in' +
          ` ${found.join(', ')}. They are left in place: review and remove` +
          ' them, then register Basic Memory in T3; see' +
          ' docs/memory/migration.md.',
      );
    }
  }
  return warnings;
}

const repairOptions = (claude: boolean, routing: Routing | null): string[] => [
  ...(routing === null
    ? [
        '--write-project <vault>',
        '[--search-projects <a>,<b>]',
        '[--related-projects <x>,<y>]',
      ]
    : [
        `--write-project ${routing.write_project}`,
        ...(routing.search_projects.length === 1
          ? []
          : [`--search-projects ${routing.search_projects.join(',')}`]),
        ...(routing.related_projects.length
          ? [`--related-projects ${routing.related_projects.join(',')}`]
          : []),
      ]),
  ...(claude ? ['--claude-skills'] : []),
];

/**
 * Every refusal before the first write, as one read-only pass shared by
 * write and check mode and by the update planner. Filesystem reads and
 * read-only git queries only.
 */
export function setup_preflight(
  source: string,
  project: string,
  options: SetupOptions = {},
): SetupPreflight {
  const {
    check = false,
    claude_skills = false,
    write_project = null,
    search_projects = null,
    related_projects = null,
    library_has = (name: string) =>
      isFile(join(source, '.agents/skills', name, 'SKILL.md')),
  } = options;
  source = pyResolve(source);
  const root = pyResolve(project);
  const toplevel = runGit(root, ['rev-parse', '--show-toplevel']);
  if (toplevel.status === 0 && pyResolve(toplevel.stdout.trim()) !== root) {
    throw new ValueError('Project must be the active worktree root');
  }
  if (
    !isFile(join(root, 'AGENTS.md')) ||
    pyResolve(join(root, '.agent-workflows')) !== source
  ) {
    throw new ValueError(
      'Use the consumer root with AGENTS.md and its own .agent-workflows',
    );
  }
  require_memory_choice(root);
  const retired = join(root, '.agents/skills/workflow-memory');
  if (
    exists(retired)?.isSymbolicLink() &&
    pyResolve(retired) === join(source, '.agents/skills/workflow-memory')
  ) {
    throw new ValueError(
      'Remove the retired shared workflow-memory link; see docs/memory/migration.md',
    );
  }
  scan_capture_hooks(root);
  if (write_project === null && (search_projects !== null || related_projects !== null)) {
    throw new ValueError(
      '--search-projects and --related-projects require --write-project',
    );
  }
  const requested =
    write_project === null
      ? null
      : validate_routing(write_project, search_projects, related_projects);
  const agents = join(root, 'AGENTS.md');
  const existing = readText(agents);
  const path = relative(root, agents);
  if (
    existing.includes('workflow-memory-milestone') ||
    existing.includes('reviewed Codex/T3 Stop capture hook')
  ) {
    throw new ValueError(
      `Retire old lifecycle instructions in ${path} before setup;` +
        ' see docs/memory/migration.md',
    );
  }
  const found = classify_block(existing, path);
  const marks = `(markers \`${START}\`/\`${END}\`)`;
  const repair = (routing: Routing | null) =>
    `\`${repair_command(source, root, 'setup_memory.py', repairOptions(claude_skills, routing))}\``;
  const needsFlags = check || requested === null;
  if (found.state === 'customized') {
    throw new ValueError(
      `Existing memory policy block in ${path} ${marks} needs reviewed` +
        ' migration; see docs/memory/migration.md',
    );
  }
  if (found.state === 'legacy_pointer' && needsFlags) {
    throw new ValueError(
      `The memory policy block in ${path} ${marks} is an outdated pointer` +
        ' to the removed .agents/memory/config.md. Repair from the consumer' +
        ` root with the reviewed vault scopes: ${repair(null)}.`,
    );
  }
  if (found.state === 'absent' && needsFlags) {
    throw new ValueError(
      `Missing memory routing block in ${path} ${marks}. Repair from the` +
        ` consumer root with the reviewed vault scopes: ${repair(null)}; do` +
        ' not invent routing (see docs/memory/configuration.md). Local' +
        ' artifact state only; this does not assess MCP connectivity.',
    );
  }
  if (check && requested !== null && jsonDumps(requested) !== jsonDumps(found.routing)) {
    throw new ValueError(
      `Memory routing block in ${path} differs from the requested routing.` +
        ` Repair from the consumer root: ${repair(requested)}`,
    );
  }
  let updated = existing;
  if (!check && requested !== null) {
    const block = render_block(requested);
    updated =
      found.state === 'absent'
        ? existing + (existing.endsWith('\n') ? '\n' : '\n\n') + block + '\n'
        : existing.slice(0, found.start) + block + existing.slice(found.end);
  }
  const names = [...DEFAULT_SKILLS];
  const leftovers = scan_leftovers(root);
  memory_skill_destinations(source, root, library_has, names);
  prepare_install(source, root, names, {
    check,
    claude_skills,
    memory_options: claude_skills ? ['--claude-skills'] : [],
    install_options: claude_skills ? ['--claude-skills'] : [],
  });
  return {
    source,
    root,
    agents,
    existing,
    updated,
    names,
    routing: (requested ?? found.routing) as Routing,
    leftovers,
  };
}

export function setup(
  source: string,
  project: string,
  options: SetupOptions = {},
): Record<string, unknown> {
  const { check = false, claude_skills = false } = options;
  const pre = setup_preflight(source, project, options);
  if (!check && pre.updated !== pre.existing) atomicWrite(pre.agents, pre.updated);
  install(pre.source, pre.root, {
    skills: pre.names,
    check,
    claude_skills,
    memory_options: claude_skills ? ['--claude-skills'] : [],
  });
  return {
    root: pre.root,
    ...pre.routing,
    ...(pre.leftovers.length ? { warnings: pre.leftovers } : {}),
  };
}

// --- Command line -------------------------------------------------------------

const PROG = 'agent-workflows.ts setup_memory';
const USAGE =
  `usage: ${PROG} [-h] --project PROJECT [--check] [--claude-skills]\n` +
  '                                       [--write-project WRITE_PROJECT]\n' +
  '                                       [--search-projects SEARCH_PROJECTS]\n' +
  '                                       [--related-projects RELATED_PROJECTS]';
const HELP =
  `${USAGE}\n\n` +
  'Write and check the tracked Basic Memory routing block in AGENTS.md and\n' +
  'link the memory capability; no memory I/O or hooks.\n\n' +
  'options:\n' +
  '  -h, --help            show this help message and exit\n' +
  '  --project PROJECT     consumer root\n' +
  '  --check               verify the block and links without writing\n' +
  '  --claude-skills       also link the memory capability into .claude/skills\n' +
  '  --write-project WRITE_PROJECT\n' +
  '                        write scope; required when the block is absent or an\n' +
  '                        outdated pointer\n' +
  '  --search-projects SEARCH_PROJECTS\n' +
  '                        comma-separated default read scopes (default: the\n' +
  '                        write scope alone)\n' +
  '  --related-projects RELATED_PROJECTS\n' +
  '                        comma-separated task-specific read scopes (default:\n' +
  '                        none)\n';

class ExitError extends Error {
  code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

function parserError(message: string): never {
  process.stderr.write(`${USAGE}\n${PROG}: error: ${message}\n`);
  throw new ExitError(2);
}

const VALUE_OPTIONS = [
  '--project',
  '--write-project',
  '--search-projects',
  '--related-projects',
];
const FLAG_OPTIONS = ['--check', '--claude-skills'];

function parseArgs(argv: string[]): {
  values: Map<string, string | true>;
  extras: string[];
} {
  const values = new Map<string, string | true>();
  const extras: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      extras.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(HELP);
      throw new ExitError(0);
    }
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = eq < 0 ? arg : arg.slice(0, eq);
    if (FLAG_OPTIONS.includes(name) && eq < 0) {
      values.set(name, true);
    } else if (VALUE_OPTIONS.includes(name)) {
      let value = arg.slice(eq + 1);
      if (eq < 0) {
        i += 1;
        value = argv[i];
        if (value === undefined || (value.startsWith('-') && value !== '-')) {
          parserError(`argument ${name}: expected one argument`);
        }
      }
      values.set(name, value);
    } else {
      extras.push(arg);
    }
  }
  if (!values.has('--project')) {
    parserError('the following arguments are required: --project');
  }
  return { values, extras };
}

/** `a,b` → entries; `--related-projects ""` is the empty list. */
function parseList(flag: string, raw: string | true | undefined, allowEmpty: boolean) {
  if (raw === undefined) return null;
  if (allowEmpty && raw === '') return [];
  const entries = (raw as string).split(',').map((entry) => entry.trim());
  if (entries.includes('')) {
    throw new ValueError(`Empty project scope in ${flag}`);
  }
  return entries;
}

export function main(argv: string[] = process.argv.slice(2)): number {
  try {
    const { values, extras } = parseArgs(argv);
    if (extras.some((item) => item.includes('--skills'))) {
      console.log(SKILLS_MIGRATION);
      return 1;
    }
    if (extras.length) parserError(`unrecognized arguments: ${extras.join(' ')}`);
    try {
      const result = setup(
        dirname(dirname(pyResolve(fileURLToPath(import.meta.url)))),
        values.get('--project') as string,
        {
          check: values.has('--check'),
          claude_skills: values.has('--claude-skills'),
          write_project: (values.get('--write-project') as string) ?? null,
          search_projects: parseList('--search-projects', values.get('--search-projects'), false),
          related_projects: parseList('--related-projects', values.get('--related-projects'), true),
        },
      );
      console.log(jsonDumps(result));
      return 0;
    } catch (error) {
      const errno = (error as NodeJS.ErrnoException)?.code;
      if (error instanceof ValueError || error instanceof UnicodeDecodeError || typeof errno === 'string') {
        console.log((error as Error).message);
        return 1;
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof ExitError) return error.code;
    throw error;
  }
}

// `if __name__ == "__main__"`: Node resolves the invoked entry to its real
// path for import.meta.url while argv[1] keeps the typed spelling.
if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(pyResolve(process.argv[1])).href
) {
  process.exitCode = main();
}
