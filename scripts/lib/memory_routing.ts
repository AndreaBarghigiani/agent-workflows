/**
 * Shared Basic Memory routing helpers (issue #93).
 *
 * The managed `<!-- agent-workflows:memory:start/end -->` block in a
 * consumer's tracked `AGENTS.md` carries the reviewed vault routing —
 * `write_project`, `search_projects`, `related_projects` — and the short
 * memory policy, so every checkout and fresh worktree has the routing on
 * turn 1 with no generated `.agents/memory/config.md`, tracked
 * `.agents/memory-routing.md` or routing-source copying. The legacy v2
 * layout (`.agents/memory/config.toml` + generated `config.md`) stays
 * readable for non-destructive migration.
 *
 * Pure module: Node stdlib and `./pyerrors.ts` only, so `setup_memory`,
 * `t3_readiness`, `update_plan`, `memory_preflight` and `mcp_advisory`
 * share one classification without import cycles.
 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { ValueError } from './pyerrors.ts';

// --- Managed AGENTS.md block markers and legacy generated texts ---------------

export const START = '<!-- agent-workflows:memory:start -->';
export const END = '<!-- agent-workflows:memory:end -->';
export const PREVIOUS_BLOCK =
  START +
  '\n## Development memory\n\nRead `.agents/memory/config.md` before using' +
  ' Basic Memory in this checkout.\n' +
  END;
export const BLOCK =
  START +
  '\n## Development memory\n\nSave project decisions, findings, and handoffs' +
  ' to Basic Memory. Read `.agents/memory/config.md` before saving. If Basic' +
  ' Memory is unavailable, report the note as unsaved in the handoff and do' +
  ' not fall back to client-native memory.\n' +
  END;

// --- Project-scope validation ----------------------------------------------------

export const SLUG_NAME = '[a-z0-9][a-z0-9-]{0,62}';
export const SLUG_RE = new RegExp(`^${SLUG_NAME}$`);
export const SCOPE_RE = new RegExp(`^(?:${SLUG_NAME}/)?${SLUG_NAME}$`);

/**
 * The reviewed Basic Memory vault routing: the project every scoped write
 * targets, the default read scopes (write project first) and the related
 * scopes that need a task-specific reason.
 */
export interface VaultRouting {
  write_project: string;
  search_projects: string[];
  related_projects: string[];
}

/**
 * The same scope rules `config_data` applies to the reviewed routing TOML,
 * over the plain JSON-shaped routing the `AGENTS.md` block carries.
 */
export function validate_vault_routing(routing: VaultRouting): VaultRouting {
  const scope = (value: unknown): void => {
    // Basic Memory 1.0 also accepts a workspace-qualified project name.
    if (typeof value !== 'string' || !SCOPE_RE.test(value)) {
      throw new ValueError(
        'Expected a lowercase project slug or workspace/project name',
      );
    }
  };
  scope(routing.write_project);
  for (const key of ['search_projects', 'related_projects'] as const) {
    const values = routing[key];
    if (!Array.isArray(values)) {
      throw new ValueError('Project scopes must be arrays');
    }
    for (const value of values) scope(value);
    if (new Set(values).size !== values.length) {
      throw new ValueError('Duplicate project scope');
    }
  }
  if (
    routing.search_projects.length === 0 ||
    routing.search_projects[0] !== routing.write_project
  ) {
    throw new ValueError('Write project must be first in search_projects');
  }
  const related = new Set(routing.related_projects);
  if (routing.search_projects.some((value) => related.has(value))) {
    throw new ValueError('Default and related scopes must be disjoint');
  }
  return routing;
}

/** Python-list `==` over the three routing fields. */
export function vaultRoutingEqual(
  a: VaultRouting,
  b: VaultRouting,
): boolean {
  const listEq = (left: string[], right: string[]) =>
    left.length === right.length &&
    left.every((value, index) => value === right[index]);
  return (
    a.write_project === b.write_project &&
    listEq(a.search_projects, b.search_projects) &&
    listEq(a.related_projects, b.related_projects)
  );
}

// --- The generated tracked-AGENTS.md routing block -------------------------------

const ROUTING_PROSE =
  'Save project decisions, findings, and handoffs to Basic Memory rather' +
  ' than client-native memory. Pass `project` explicitly on every scoped' +
  " Basic Memory MCP call; do not rely on or change the service's default" +
  ' project. Use `search_projects` for default reads and' +
  ' `related_projects` only for a task-specific reason; routing identifies' +
  ' the destination and does not authorize writes. If Basic Memory is' +
  ' unavailable, report the note as unsaved in the handoff and do not fall' +
  ' back to client-native memory.';

/**
 * The deterministic tracked `AGENTS.md` memory block for `routing` — the
 * short policy plus the three scopes as plain Markdown bullets, with no
 * hidden JSON markers. An empty `related_projects` renders as the
 * unbackticked `(none)` so a vault literally named `none` written as
 * `` `none` `` still parses unambiguously.
 */
export function agents_routing_block(routing: VaultRouting): string {
  const checked = validate_vault_routing(routing);
  const list = (values: string[]): string =>
    values.map((value) => `\`${value}\``).join(', ');
  const related =
    checked.related_projects.length === 0
      ? '(none)'
      : list(checked.related_projects);
  return (
    `${START}\n## Development memory\n\n${ROUTING_PROSE}\n\n` +
    `- \`write_project\`: \`${checked.write_project}\`\n` +
    `- \`search_projects\`: ${list(checked.search_projects)}\n` +
    `- \`related_projects\`: ${related}\n` +
    END
  );
}

// --- CLI comma-separated scope-list parsing ---------------------------------------

/**
 * `raw.split(',')` for the `--search-projects`/`--related-projects` list
 * options: whitespace around entries is stripped, empty entries such as
 * `"a,"` or `"a,,b"` are rejected, and `""` yields `[]` only for the
 * optional related list (`allowEmpty`).
 */
export function parseScopeList(raw: string, allowEmpty: boolean): string[] {
  const trimmed = raw.trim();
  if (trimmed === '') {
    if (allowEmpty) return [];
    throw new ValueError(
      'Expected a comma-separated project scope list, not an empty value',
    );
  }
  const items = trimmed.split(',').map((item) => item.trim());
  if (items.some((item) => item === '')) {
    throw new ValueError(
      `Invalid scope list ${JSON.stringify(raw)}:` +
        ' empty entries are not allowed',
    );
  }
  return items;
}

// --- Managed-block classification ----------------------------------------------------

export type AgentsMemoryBlock =
  | { state: 'absent' }
  | { state: 'legacy_pointer'; current: string; outdated: boolean }
  | { state: 'vault_routing'; current: string; routing: VaultRouting }
  | { state: 'customized'; current: string };

/** `text.count(fragment)` — non-overlapping occurrences. */
function countOccurrences(text: string, fragment: string): number {
  let count = 0;
  let index = 0;
  for (;;) {
    index = text.indexOf(fragment, index);
    if (index < 0) return count;
    count += 1;
    index += fragment.length;
  }
}

/**
 * The scopes one generated bullet line carries: `` `a` ``, `` `a`, `b` ``
 * or the unbackticked `(none)` for an empty list. Null when the line's
 * value is not in generated form — a bare `none` is not a scope.
 */
function parseScopeLine(line: string, name: string): string[] | null {
  const match = new RegExp(`^- \`${name}\`: (.*)$`, 'm').exec(line);
  if (match === null) return null;
  const value = match[1].trim();
  if (value === '(none)') return [];
  if (value === '') return null;
  const items: string[] = [];
  for (const part of value.split(',')) {
    const item = /^`([^`]*)`$/.exec(part.trim());
    if (item === null) return null;
    items.push(item[1]);
  }
  return items;
}

/**
 * The `VaultRouting` a block's bullet lines spell out, or null when any
 * field is missing or not in generated form. `write_project` takes a
 * single backticked scope; `(none)` is never a valid value for it.
 */
function parseVaultBlock(current: string): VaultRouting | null {
  const write = parseScopeLine(current, 'write_project');
  const search = parseScopeLine(current, 'search_projects');
  const related = parseScopeLine(current, 'related_projects');
  if (write === null || search === null || related === null) return null;
  if (write.length !== 1 || search.length === 0) return null;
  return {
    write_project: write[0],
    search_projects: search,
    related_projects: related,
  };
}

/**
 * Classify the managed memory block in `existing` `AGENTS.md` text.
 *
 * - `absent`: neither marker appears.
 * - `legacy_pointer`: the block is exactly the generated v2 pointer text
 *   (`BLOCK`, `outdated: false`) or its previous generated spelling
 *   (`PREVIOUS_BLOCK`, `outdated: true`).
 * - `vault_routing`: the block parses as a valid `agents_routing_block`
 *   rendering — the scopes validate and the whole block round-trips, so
 *   a valid vault change stays classified while any hand-edit to the
 *   prose or markers becomes `customized`.
 * - `customized`: markers are well-formed but the block is none of the
 *   recognized generated texts.
 *
 * Malformed markers (duplicate or misordered) throw `ValueError` naming
 * `path` for owner review.
 */
export function inspect_agents_memory_block(
  existing: string,
  path = 'AGENTS.md',
): AgentsMemoryBlock {
  if (!existing.includes(START) && !existing.includes(END)) {
    return { state: 'absent' };
  }
  if (
    countOccurrences(existing, START) !== 1 ||
    countOccurrences(existing, END) !== 1 ||
    existing.indexOf(START) > existing.indexOf(END)
  ) {
    throw new ValueError(
      `Malformed memory policy block in ${path}` +
        ` (markers \`${START}\`/\`${END}\`); preserve and review`,
    );
  }
  const start = existing.indexOf(START);
  const end = existing.indexOf(END) + END.length;
  const current = existing.slice(start, end);
  if (current === BLOCK) {
    return { state: 'legacy_pointer', current, outdated: false };
  }
  if (current === PREVIOUS_BLOCK) {
    return { state: 'legacy_pointer', current, outdated: true };
  }
  const routing = parseVaultBlock(current);
  if (routing !== null) {
    let generated: string | null = null;
    try {
      generated = agents_routing_block(routing);
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
    }
    if (generated !== null && generated === current) {
      return { state: 'vault_routing', current, routing };
    }
  }
  return { state: 'customized', current };
}

// --- Legacy v2 artifact detection ------------------------------------------------------

/**
 * The relative paths of the legacy v2 routing artifacts present under
 * `root`, for non-destructive migration notices. `lstat` only: a missing
 * path is simply not listed and nothing is thrown or removed.
 */
export function detectLegacyV2Artifacts(root: string): string[] {
  const found: string[] = [];
  for (const name of [
    '.agents/memory/config.toml',
    '.agents/memory/config.md',
    '.agents/memory-routing.md',
  ]) {
    try {
      lstatSync(join(root, name));
      found.push(name);
    } catch {
      // Absent (or unreadable-as-missing) artifacts are not listed.
    }
  }
  return found;
}
