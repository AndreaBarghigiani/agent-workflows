/**
 * Advisory MCP findings for `update plan` (issue #53).
 *
 * Read-only: it reuses the redacted registration inventory, starts no client
 * or server and contacts nothing. A harness is `unknown` whenever T3 or a
 * source the toolkit doesn't read may supply the connection.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  discoverMcpRegistrations,
  mcpPathState,
  uninspectedMcpSources,
  type DiscoverOptions,
  type McpDiscoveryReport,
  type RegistrationReport,
} from '../mcp_discover.ts';
import { loadManifest, MANIFEST } from '../mcp_requirements.ts';
import {
  claudeProjectApproval,
  codexTrusted,
  tomlLoads,
} from '../memory_connections.ts';
import { readText } from './pyio.ts';

type Dict = Record<string, unknown> | Map<string, unknown>;

export interface McpHarnessFinding {
  id: string;
  name: string;
  status: 'registered' | 'not registered' | 'unknown';
  /** What the inspected files hold under the memory server's name. */
  inspected_match: 'found' | 'disabled' | 'none';
  registration: string | null;
  scope: string | null;
  reason: string;
}

export interface McpAdvisory {
  state: 'checked' | 'could-not-be-checked';
  /** Other machines may differ; nothing here speaks for them. */
  scope: 'this machine only';
  /** Findings the owner should look at. */
  finding_count: number;
  /** Harnesses that stay unknown without anything to look at. */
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
    applicable: boolean;
    /** The configured server name, when it is a plain name. */
    server: string | null;
    harnesses: McpHarnessFinding[];
  };
  notes: string[];
}

export interface McpAdvisoryInput extends DiscoverOptions {
  root: string;
  memoryChoice: string | null;
  t3Choice: 'enabled' | 'declined' | null;
  /** Test seam for the Codex system and managed configuration directory. */
  codexSystemDir?: string;
}

const MATCH_NOTE =
  'Harness entries are matched by server name only; the address was not' +
  ' compared and the connection was not tested.';
const NO_ENTRY = 'no entry in the files this toolkit reads';

/** Where each harness can get a connection that the toolkit doesn't read. */
const UNREAD_SOURCES: Record<string, string> = {
  claude: 'a plugin, an account connector or managed settings',
  codex: 'a system, managed or profile configuration',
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
  advisory.state = 'could-not-be-checked';
  advisory.finding_count = 1;
  advisory.manifest.state = 'could-not-be-checked';
  advisory.manifest.checkout_registrations = null;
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
): McpAdvisory['manifest'] {
  const names = new Set(registrations.map((entry) => entry.name));
  const report = (
    state: McpAdvisory['manifest']['state'],
    notice: string | null = null,
  ) => ({ state, checkout_registrations: names.size, notice });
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
  if (names.size === 0) return report('missing');
  const where = registrations.every((entry) => entry.scope === 'checkout-local')
    ? "in this machine's Claude user file for this checkout"
    : 'for this checkout';
  return report(
    'missing',
    `${names.size} MCP server${names.size === 1 ? ' is' : 's are'} registered` +
      ` ${where}, but ${MANIFEST} doesn't exist; after the install refresh,` +
      ' use the configure-mcp skill to declare what the project needs',
  );
}

/** The configured memory server name, or why it can't be used. */
function memoryServer(root: string): { server: string } | { problem: string } {
  const routing = readToml(join(root, '.agents/memory/config.toml'));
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
  t3: boolean;
  discovery: McpDiscoveryReport;
  unreadableClients: Set<string>;
  /** Claude's settings live outside the home layers this toolkit reads. */
  claudeConfigDir: boolean;
  /** Parsed user configuration of Codex; null when absent or unreadable. */
  codexUser: Record<string, unknown> | null;
  /** A Codex layer exists that the inventory doesn't read. */
  codexUnreadLayer: boolean;
}

/** Why a usable-looking project entry may still not load, or null. */
function projectEntryProblem(
  entry: RegistrationReport,
  context: HarnessContext,
): string | null {
  if (entry.scope !== 'project') return null;
  if (entry.client === 'codex') {
    const projects = dictGet(context.codexUser, 'projects') ?? {};
    return codexTrusted(context.root, projects as Dict)
      ? null
      : 'the project entry loads only once Codex trusts this checkout';
  }
  if (entry.client !== 'claude') return null;
  const approval = context.claudeConfigDir
    ? 'unverified'
    : claudeProjectApproval(context.root, entry.name, context.home);
  switch (approval) {
    case 'approved':
      return null;
    case 'disabled':
      return 'the project entry is rejected in disabledMcpjsonServers';
    case 'committed':
      return 'the project entry is approved only once this checkout is trusted';
    case 'pending':
      return 'the project entry has no recorded approval';
    default:
      return 'the approval of the project entry could not be checked';
  }
}

function classifyHarness(
  harness: { id: string; name: string },
  names: readonly string[],
  context: HarnessContext,
): McpHarnessFinding & { review: boolean } {
  // Devin documents Claude's files as an import, so a match there is a hint.
  const client = harness.id === 'devin' ? 'claude' : harness.id;
  const matches = context.discovery.registrations.filter(
    (entry) => entry.client === client && names.includes(entry.name),
  );
  const row = (
    status: McpHarnessFinding['status'],
    reason: string,
    review = false,
    entry: RegistrationReport | null = null,
  ) => ({
    id: harness.id,
    name: harness.name,
    status,
    inspected_match:
      matches.length === 0
        ? 'none' as const
        : matches.every((match) => match.disabled === true)
          ? 'disabled' as const
          : 'found' as const,
    registration: entry?.name ?? null,
    scope: entry?.scope ?? null,
    reason,
    review,
  });
  // Codex is the only harness whose unread layers can be ruled out.
  const unread = harness.id === 'codex' && !context.codexUnreadLayer
    ? []
    : [UNREAD_SOURCES[harness.id] ?? 'configuration this toolkit does not read'];
  if (context.t3) unread.push('T3 (present on this machine)');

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
  const scopes = ['checkout-local', 'project', 'user'];
  const usable = matches
    .filter(
      (entry) =>
        entry.inspection === 'ok' &&
        entry.disabled !== true &&
        entry.shadowed === false,
    )
    .sort((a, b) => scopes.indexOf(a.scope) - scopes.indexOf(b.scope));
  const problems: string[] = [];
  for (const entry of usable) {
    const problem = projectEntryProblem(entry, context);
    if (problem === null) {
      return row(
        'registered',
        `enabled entry \`${entry.name}\` in ${entry.scope} scope`,
        false,
        entry,
      );
    }
    problems.push(problem);
  }
  if (problems.length > 0) return row('unknown', problems[0], true);
  if (matches.some((entry) => entry.inspection !== 'ok')) {
    return row('unknown', 'a matching entry has an unexpected shape', true);
  }
  if (matches.some((entry) => entry.shadowed === null)) {
    return row('unknown', 'several files have an entry; which applies is unclear');
  }
  const found = matches.length > 0 ? 'the entry is disabled' : NO_ENTRY;
  return unread.length === 0
    ? row('not registered', found, true)
    : row(
        'unknown',
        `${found}; ${unread.join(' or ')} may supply it`,
        matches.length > 0,
      );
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
  const { manifest, memory, notes } = advisory;
  memory.applicable = input.memoryChoice === 'enabled';
  const unreadable = [
    ...discovery.sources.filter((source) => source.inspection !== 'ok'),
    ...uninspectedMcpSources(options),
  ].filter((source) => memory.applicable || source.scope !== 'user');
  advisory.unreadable_sources = [
    ...new Set(unreadable.map((source) => source.path)),
  ];
  Object.assign(
    manifest,
    inspectManifest(
      root,
      discovery.registrations.filter((entry) => entry.scope !== 'user'),
    ),
  );
  if (unreadable.some((source) => source.scope !== 'user')) {
    manifest.checkout_registrations = null;
  }
  advisory.finding_count =
    advisory.unreadable_sources.length + (manifest.notice === null ? 0 : 1);
  if (
    advisory.unreadable_sources.length > 0 ||
    manifest.state === 'could-not-be-checked'
  ) {
    advisory.state = 'could-not-be-checked';
  }
  if (!memory.applicable) return advisory;

  const configured = memoryServer(root);
  if ('problem' in configured) {
    advisory.state = 'could-not-be-checked';
    advisory.finding_count += 1;
    notes.push(`No harness was checked for Basic Memory: ${configured.problem}.`);
    return advisory;
  }
  memory.server = configured.server;
  const names = [
    configured.server,
    configured.server.replaceAll('_', '-'),
    configured.server.replaceAll('-', '_'),
  ];
  const codexHome = env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(home, '.codex');
  const codexUser = readToml(join(codexHome, 'config.toml'));
  const codexProject = readToml(join(root, '.codex/config.toml'));
  const context: HarnessContext = {
    root,
    home,
    t3:
      input.t3Choice === 'enabled' ||
      mcpPathState(join(home, '.t3')) !== 'absent',
    discovery,
    unreadableClients: new Set(unreadable.map((source) => source.client)),
    claudeConfigDir: Boolean(env.CLAUDE_CONFIG_DIR),
    codexUser,
    codexUnreadLayer:
      dictGet(codexUser, 'profile') !== undefined ||
      dictGet(codexProject, 'profile') !== undefined ||
      mcpPathState(join(codexHome, 'managed_config.toml')) !== 'absent' ||
      mcpPathState(input.codexSystemDir ?? '/etc/codex') !== 'absent',
  };
  for (const harness of discovery.harness_detection.harnesses) {
    if (harness.presence !== 'detected') continue;
    const { review, ...finding } = classifyHarness(harness, names, context);
    memory.harnesses.push(finding);
    if (review) advisory.finding_count += 1;
    else if (finding.status === 'unknown') advisory.unknown_count += 1;
  }
  notes.push(
    memory.harnesses.length > 0
      ? MATCH_NOTE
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
    lines.push(`  Basic Memory (\`${mcp.memory.server}\`) per harness:`);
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
