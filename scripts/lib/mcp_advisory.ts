/**
 * Advisory MCP findings for `update plan` (issue #53).
 *
 * Read-only: it reuses the redacted registration inventory, starts no client
 * or server and contacts nothing. Every harness can get a connection from a
 * place the toolkit doesn't read, so a missing entry is `unknown`, never
 * "not registered".
 */
import { existsSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { CAPABILITIES_FILE, read_capabilities } from '../install.ts';
import { inspect_agents_memory_block } from './memory_routing.ts';
import {
  discoverMcpRegistrations,
  mcpPathState,
  uninspectedMcpSources,
  type DiscoverOptions,
  type RegistrationReport,
} from '../mcp_discover.ts';
import { loadManifest, MANIFEST } from '../mcp_requirements.ts';
import {
  claudeEntryState,
  codexTrusted,
  tomlLoads,
} from '../memory_connections.ts';
import { readText } from './pyio.ts';

type Dict = Record<string, unknown> | Map<string, unknown>;

export interface McpHarnessFinding {
  id: string;
  name: string;
  status: 'registered' | 'unknown';
  reason: string;
}

export interface McpAdvisory {
  /** `incomplete` when something below could not be read. */
  state: 'checked' | 'incomplete';
  /** Other machines may differ; nothing here speaks for them. */
  scope: 'this machine only';
  /** Things the owner can act on. */
  finding_count: number;
  /** Harnesses reported as `unknown`. */
  unknown_count: number;
  /** Redacted paths of client files that exist but could not be read. */
  unreadable_sources: string[];
  manifest: {
    state: 'present' | 'missing' | 'invalid' | 'could-not-be-checked';
    /** Distinct service names registered for this checkout. */
    checkout_registrations: number | null;
    notice: string | null;
  };
  memory: {
    /** Null when the recorded choice could not be read. */
    applicable: boolean | null;
    /** The configured server name, when it is a plain name. */
    server: string | null;
    harnesses: McpHarnessFinding[];
  };
  notes: string[];
}

export interface McpAdvisoryInput extends DiscoverOptions {
  root: string;
}

/** Where each harness can get a connection that the toolkit doesn't read. */
const UNREAD_SOURCES: Record<string, string> = {
  claude: 'a plugin, an account connector or managed settings',
  codex: 'a plugin, an account app or another configuration layer',
  opencode: 'a parent-folder, managed or runtime configuration',
  antigravity: 'its runtime configuration',
  devin: "Devin's own files, plugins or cloud settings",
};

function emptyMcpAdvisory(): McpAdvisory {
  return {
    state: 'checked',
    scope: 'this machine only',
    finding_count: 0,
    unknown_count: 0,
    unreadable_sources: [],
    manifest: { state: 'missing', checkout_registrations: 0, notice: null },
    memory: { applicable: false, server: null, harnesses: [] },
    notes: [],
  };
}

export function unavailableMcpAdvisory(reason: string): McpAdvisory {
  const advisory = emptyMcpAdvisory();
  advisory.state = 'incomplete';
  advisory.finding_count = 1;
  advisory.manifest.state = 'could-not-be-checked';
  advisory.manifest.checkout_registrations = null;
  advisory.memory.applicable = null;
  advisory.notes.push(`MCP could not be checked: ${reason}.`);
  return advisory;
}

function dictGet(value: unknown, key: string): unknown {
  if (value instanceof Map) return value.get(key);
  if (value === null || typeof value !== 'object') return undefined;
  return Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** The parsed TOML file, or null when it is absent or unreadable. */
function readToml(path: string): Record<string, unknown> | null {
  try {
    return mcpPathState(path) === 'file' ? tomlLoads(readText(path)) : null;
  } catch {
    return null;
  }
}

function inspectManifest(
  root: string,
  registrations: readonly RegistrationReport[],
  countIncomplete: boolean,
): McpAdvisory['manifest'] {
  const count = new Set(registrations.map((entry) => entry.name)).size;
  const report = (
    state: McpAdvisory['manifest']['state'],
    notice: string | null = null,
  ) => ({
    state,
    checkout_registrations: countIncomplete ? null : count,
    notice,
  });
  const path = mcpPathState(join(root, MANIFEST));
  if (path === 'unreadable') {
    return report('could-not-be-checked', `${MANIFEST} could not be read`);
  }
  if (path === 'file') {
    try {
      loadManifest(root);
      return report('present');
    } catch (error) {
      return (error as Error)?.name === 'ValueError'
        ? report(
            'invalid',
            `${MANIFEST} is invalid; repair it with the configure-mcp skill`,
          )
        : report('could-not-be-checked', `${MANIFEST} could not be read`);
    }
  }
  if (count === 0) return report('missing');
  const where = registrations.every((entry) => entry.scope === 'checkout-local')
    ? "in this machine's Claude user file for this checkout"
    : 'for this checkout';
  return report(
    'missing',
    `${countIncomplete ? 'at least ' : ''}${count} MCP` +
      ` server${count === 1 ? ' is' : 's are'} registered ${where}, but` +
      ` ${MANIFEST} doesn't exist; after the install refresh, use the` +
      ' configure-mcp skill to declare what the project needs',
  );
}

/** The configured memory server name, or why it can't be used. */
function memoryServer(
  root: string,
): { server: string } | { problem: string } | { unknown: true } {
  const configToml = join(root, '.agents/memory/config.toml');
  let configPresent = false;
  try {
    lstatSync(configToml);
    configPresent = true;
  } catch {
    configPresent = false;
  }
  if (!configPresent) {
    // Tracked AGENTS.md vault routing (issue #93) carries no
    // config.toml and does not record the registration name at all —
    // it stays unknown rather than guessed, because custom names are
    // valid consumer metadata. A malformed or absent block falls
    // through to the config.toml-driven report unchanged.
    const agentsPath = join(root, 'AGENTS.md');
    try {
      if (
        existsSync(agentsPath) &&
        inspect_agents_memory_block(readText(agentsPath), 'AGENTS.md')
          .state === 'vault_routing'
      ) {
        return { unknown: true };
      }
    } catch {
      // Fall through to the config.toml-driven problem report.
    }
  }
  const routing = readToml(configToml);
  const server = dictGet(dictGet(routing, 'memory'), 'mcp_server');
  if (typeof server !== 'string') {
    return { problem: 'the memory server name could not be read' };
  }
  // Anything else could be a URL or a value that must not be printed.
  return /^[A-Za-z0-9._-]+$/.test(server)
    ? { server }
    : { problem: 'the configured memory server name is not a plain name' };
}

interface HarnessContext {
  root: string;
  home: string;
  env: Record<string, string | undefined>;
  registrations: readonly RegistrationReport[];
  unreadableClients: ReadonlySet<string>;
  /** Files that belong to one T3 provider instance. */
  t3Sources: ReadonlySet<string>;
}

/** Why the client may ignore an enabled entry, or null. */
function entryProblem(
  entry: RegistrationReport,
  { root, home, env }: HarnessContext,
): string | null {
  if (entry.client === 'codex' && entry.scope === 'project') {
    const codexHome = env.CODEX_HOME || join(home, '.codex');
    const user = readToml(join(codexHome, 'config.toml'));
    return codexTrusted(root, (dictGet(user, 'projects') ?? {}) as Dict)
      ? null
      : 'the project entry loads only once Codex trusts this checkout';
  }
  if (entry.client !== 'claude') return null;
  switch (claudeEntryState(root, entry.name, home, entry.scope === 'project')) {
    case 'approved':
      return null;
    case 'off':
      return 'the server is switched off for this checkout (`/mcp`)';
    case 'disabled':
      return 'the project entry is rejected in disabledMcpjsonServers';
    case 'committed':
      return 'the approval applies only once Claude trusts this checkout';
    case 'pending':
      return 'the project entry has no recorded approval';
    default:
      return 'a Claude file that decides whether it loads could not be read';
  }
}

/** One harness row; `review` marks one the owner can act on. */
function classifyHarness(
  harness: { id: string; name: string },
  names: readonly string[],
  context: HarnessContext,
): McpHarnessFinding & { review: boolean } {
  const row = (
    status: McpHarnessFinding['status'],
    reason: string,
    review = false,
  ) => ({ id: harness.id, name: harness.name, status, reason, review });
  // Devin documents Claude's files as an import, so a match there is a hint.
  const client = harness.id === 'devin' ? 'claude' : harness.id;
  const matches = context.registrations.filter(
    (entry) => entry.client === client && names.includes(entry.name),
  );
  if (harness.id === 'devin' && matches.length > 0) {
    return row(
      'unknown',
      'a Claude file that Devin may import has an entry; the import was not' +
        ' verified',
    );
  }
  if (context.unreadableClients.has(client)) {
    return row('unknown', 'one of its files could not be read');
  }
  if (matches.length === 0) {
    const t3 = mcpPathState(join(context.home, '.t3')) !== 'absent';
    const source =
      UNREAD_SOURCES[harness.id] ?? 'configuration this toolkit does not read';
    return row(
      'unknown',
      `no entry in the files this toolkit reads; ${source}` +
        `${t3 ? ' or T3 (present on this machine)' : ''} may supply it`,
    );
  }
  if (client === 'claude' && context.env.CLAUDE_CONFIG_DIR) {
    return row(
      'unknown',
      'an entry was found, but CLAUDE_CONFIG_DIR changes which files Claude' +
        ' reads',
    );
  }
  if (matches.every((entry) => context.t3Sources.has(entry.source))) {
    return row('unknown', 'only a T3 instance has an entry');
  }
  const scopes = ['checkout-local', 'project', 'user'];
  const usable = matches
    .filter(
      (entry) =>
        entry.inspection === 'ok' &&
        entry.disabled !== true &&
        entry.shadowed === false,
    )
    .sort((a, b) => scopes.indexOf(a.scope) - scopes.indexOf(b.scope));
  let problem: string | null = null;
  for (const entry of usable) {
    const found = entryProblem(entry, context);
    if (found === null) {
      return row(
        'registered',
        `enabled entry \`${entry.name}\` in ${entry.scope} scope`,
      );
    }
    problem ??= found;
  }
  if (problem !== null) return row('unknown', problem, true);
  if (matches.some((entry) => entry.inspection !== 'ok')) {
    return row('unknown', 'a matching entry has an unexpected shape', true);
  }
  if (matches.some((entry) => entry.shadowed === null)) {
    return row('unknown', 'several files have an entry; which applies is unclear');
  }
  return row('unknown', 'the entry is disabled', true);
}

/** Build the advisory from read-only local evidence. */
export function buildMcpAdvisory(input: McpAdvisoryInput): McpAdvisory {
  const env = input.env ?? process.env;
  const home = input.home ?? (env.HOME || homedir());
  const root = resolve(input.root);
  const options = { root, env, home, platform: input.platform };
  const discovery = discoverMcpRegistrations(options);
  if (discovery.harness_detection.platform.status === 'unknown-inspection') {
    return unavailableMcpAdvisory('this platform is not supported');
  }

  const advisory = emptyMcpAdvisory();
  const { memory } = advisory;
  const incomplete = (note: string): McpAdvisory => {
    advisory.state = 'incomplete';
    advisory.finding_count += 1;
    advisory.notes.push(`No harness was checked for Basic Memory: ${note}.`);
    return advisory;
  };
  try {
    memory.applicable =
      mcpPathState(join(root, CAPABILITIES_FILE)) === 'unreadable'
        ? null
        : read_capabilities(root) === 'enabled';
  } catch {
    memory.applicable = null;
  }

  // Personal user-scope files matter only for the memory rows.
  const unreadable = [
    ...discovery.sources.filter((source) => source.inspection !== 'ok'),
    ...uninspectedMcpSources(options),
  ].filter((source) => memory.applicable || source.scope !== 'user');
  advisory.unreadable_sources = [
    ...new Set(unreadable.map((source) => source.path)),
  ];
  advisory.manifest = inspectManifest(
    root,
    discovery.registrations.filter((entry) => entry.scope !== 'user'),
    unreadable.some((source) => source.scope !== 'user'),
  );
  advisory.finding_count =
    advisory.unreadable_sources.length +
    (advisory.manifest.notice === null ? 0 : 1);
  if (
    advisory.unreadable_sources.length > 0 ||
    advisory.manifest.state === 'could-not-be-checked'
  ) {
    advisory.state = 'incomplete';
  }
  if (memory.applicable === null) {
    return incomplete('the recorded memory choice could not be read');
  }
  if (!memory.applicable) return advisory;

  const configured = memoryServer(root);
  if ('problem' in configured) return incomplete(configured.problem);
  if ('unknown' in configured) {
    // The tracked AGENTS.md routing records vault scopes only; the
    // registration name is not part of it, so every detected harness
    // stays unknown rather than matched against a guessed name.
    for (const harness of discovery.harness_detection.harnesses) {
      if (harness.presence !== 'detected') continue;
      memory.harnesses.push({
        id: harness.id,
        name: harness.name,
        status: 'unknown',
        reason:
          'the Basic Memory MCP server registration name is not' +
          ' recorded in tracked AGENTS.md routing',
      });
      advisory.unknown_count += 1;
    }
    advisory.notes.push(
      memory.harnesses.length > 0
        ? 'Custom registration names remain valid; per-harness matching' +
            ' needs an explicit server mapping because tracked AGENTS.md' +
            ' routing does not record the server name.'
        : 'No harness was detected, so none was checked for Basic Memory.',
    );
    return advisory;
  }
  memory.server = configured.server;
  const names = [
    configured.server,
    configured.server.replaceAll('_', '-'),
    configured.server.replaceAll('-', '_'),
  ];
  const context: HarnessContext = {
    root,
    home,
    env,
    registrations: discovery.registrations,
    unreadableClients: new Set(unreadable.map((source) => source.client)),
    t3Sources: new Set(
      discovery.sources
        .filter((source) => source.path.startsWith('~/.t3/'))
        .map((source) => source.id),
    ),
  };
  for (const harness of discovery.harness_detection.harnesses) {
    if (harness.presence !== 'detected') continue;
    const { review, ...finding } = classifyHarness(harness, names, context);
    memory.harnesses.push(finding);
    if (review) advisory.finding_count += 1;
    if (finding.status === 'unknown') advisory.unknown_count += 1;
  }
  advisory.notes.push(
    memory.harnesses.length > 0
      ? 'Harness entries are matched by server name only; the address was not' +
          ' compared and the connection was not tested.'
      : 'No harness was detected, so none was checked for Basic Memory.',
  );
  return advisory;
}

/** Human-readable lines for the titled advisory section. */
export function renderMcpAdvisoryLines(mcp: McpAdvisory): string[] {
  const lines = [`MCP findings (${mcp.scope}):`];
  if (mcp.unreadable_sources.length > 0) {
    lines.push(`  could not read: ${mcp.unreadable_sources.join(', ')}`);
  }
  if (mcp.manifest.notice !== null) {
    lines.push(`  manifest: ${mcp.manifest.notice}`);
  }
  if (mcp.memory.harnesses.length > 0) {
    lines.push(
      mcp.memory.server === null
        ? '  Basic Memory (server name unknown) per harness:'
        : `  Basic Memory (\`${mcp.memory.server}\`) per harness:`,
    );
  }
  for (const harness of mcp.memory.harnesses) {
    lines.push(`    ${harness.name}: ${harness.status} — ${harness.reason}`);
  }
  if (lines.length === 1 && mcp.notes.length === 0) {
    lines.push('  nothing to report');
  }
  lines.push(...mcp.notes.map((note) => `  note: ${note}`));
  return lines;
}
