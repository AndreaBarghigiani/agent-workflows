/**
 * Advisory MCP findings for `update plan` (issue #53).
 *
 * The advisory combines the redacted discovery inventory with conservative
 * checks for layers discovery does not read. It never writes, launches a
 * client or server, probes a socket, or compares endpoint targets.
 */
import {
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  discoverMcpRegistrations,
  type McpDiscoveryReport,
  type RegistrationReport,
} from '../mcp_discover.ts';
import { loadManifest, MANIFEST } from '../mcp_requirements.ts';
import { OPENCODE_PROJECT_PATHS } from './opencode_config.ts';
import { pyJsonLoads } from './pyloads.ts';
import { readText } from './pyio.ts';
import {
  CLAUDE_MANAGED_SETTINGS,
  claudeApprovalFromLayers,
  type ClaudeApprovalLayerData,
  tomlLoads,
} from '../memory_connections.ts';

export interface McpHarnessFinding {
  id: string;
  name: string;
  status: 'registered' | 'not registered' | 'unknown';
  /** What the inspected files contain for the accepted server spellings. */
  inspected_match: 'found' | 'disabled' | 'none';
  registration: string | null;
  scope: string | null;
  reason: string;
}

export interface McpAdvisory {
  state: 'checked' | 'could-not-be-checked';
  /** Findings the owner should review. */
  finding_count: number;
  /** Harness rows that remain unknown without a local owner action. */
  unknown_count: number;
  manifest: {
    state: 'present' | 'missing' | 'invalid' | 'could-not-be-checked';
    services: number | null;
    checkout_registrations: number | null;
    notice: string | null;
  };
  memory: {
    applicable: boolean;
    state: 'checked' | 'not-applicable' | 'could-not-be-checked';
    server: string | null;
    spelling_variants: string[];
    harnesses: McpHarnessFinding[];
  };
  notes: string[];
}

export interface McpAdvisoryInput {
  project: string;
  memoryChoice: string | null;
  /** The planner already failed to read the recorded memory choice. */
  memoryChoiceUnreadable?: boolean;
  t3Choice: 'enabled' | 'declined' | null;
  env?: Record<string, string | undefined>;
  home?: string;
  platform?: string;
  /** Test seam keeping system-layer probes out of the host /etc directory. */
  codexSystemConfigPath?: string;
  /** Test seam for the Unix managed-config probe, also under /etc. */
  codexManagedConfigPath?: string;
  /** Test seam matching memory_connections' managed-settings seam. */
  claudeManagedSettingsPath?: string;
}

type Dict = Record<string, unknown> | Map<string, unknown>;
type DetectedHarness =
  McpDiscoveryReport['harness_detection']['harnesses'][number];
type ProbeState = 'absent' | 'ok' | 'unreadable';
type Attention = 'clean' | 'review' | 'unknown';

interface SourceProbe {
  client: string;
  scope: 'project' | 'user' | 'checkout-local' | 'system';
  displayPath: string;
  actualPath: string;
  checkoutAffecting: boolean;
  state: ProbeState;
}

interface ClassifiedHarness {
  finding: McpHarnessFinding;
  attention: Attention;
}

const MACHINE_NOTE =
  'Only this machine was inspected; other machines are not covered.';
const NAME_ONLY_NOTE =
  'The registration target is not compared; matching uses only the server name.';
const REGISTERED_NOTE =
  'A registered result means a matching configuration entry was found; live access was not probed.';
const PLAIN_SERVER_NAME = /^[A-Za-z0-9._-]+$/;

function isDict(value: unknown): value is Dict {
  return (
    value instanceof Map ||
    (value !== null && typeof value === 'object' && !Array.isArray(value))
  );
}

function dictGet(mapping: Dict, key: string): unknown {
  return mapping instanceof Map
    ? mapping.get(key)
    : (mapping as Record<string, unknown>)[key];
}

function dictGetOr(mapping: Dict, key: string, fallback: unknown): unknown {
  if (mapping instanceof Map) return mapping.has(key) ? mapping.get(key) : fallback;
  return Object.hasOwn(mapping, key)
    ? (mapping as Record<string, unknown>)[key]
    : fallback;
}

function nonEmpty(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function errorCode(error: unknown): string | null {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? null;
}

function emptyMcpAdvisory(): McpAdvisory {
  return {
    state: 'checked',
    finding_count: 0,
    unknown_count: 0,
    manifest: {
      state: 'missing',
      services: null,
      checkout_registrations: null,
      notice: null,
    },
    memory: {
      applicable: false,
      state: 'not-applicable',
      server: null,
      spelling_variants: [],
      harnesses: [],
    },
    notes: [MACHINE_NOTE, NAME_ONLY_NOTE, REGISTERED_NOTE],
  };
}

export function unavailableMcpAdvisory(reason: string): McpAdvisory {
  const advisory = emptyMcpAdvisory();
  advisory.state = 'could-not-be-checked';
  advisory.finding_count = 1;
  advisory.manifest.state = 'could-not-be-checked';
  advisory.memory.state = 'could-not-be-checked';
  advisory.notes = [
    ...advisory.notes,
    `The MCP advisory could not be checked: ${reason}.`,
  ];
  return advisory;
}

function memorySpellingVariants(server: string): string[] {
  const variants = [server];
  for (const spelling of [
    server.replace(/_/g, '-'),
    server.replace(/-/g, '_'),
  ]) {
    if (!variants.includes(spelling)) variants.push(spelling);
  }
  return variants;
}

function variantList(variants: readonly string[]): string {
  return variants.map((variant) => `\`${variant}\``).join(' or ');
}

function matchingMemoryRegistrations(
  discovery: McpDiscoveryReport,
  client: string,
  variants: readonly string[],
): RegistrationReport[] {
  return discovery.registrations.filter(
    (registration) =>
      registration.client === client && variants.includes(registration.name),
  );
}

function cleanRegistration(registration: RegistrationReport): boolean {
  return (
    registration.inspection === 'ok' &&
    registration.disabled !== true &&
    registration.shadowed !== true &&
    registration.shadowing.state !== 'overlap-unverified'
  );
}

function uncertainRegistration(registration: RegistrationReport): boolean {
  return (
    registration.inspection !== 'ok' ||
    registration.shadowed === null ||
    registration.shadowing.state === 'overlap-unverified'
  );
}

function bestRegistration(
  registrations: readonly RegistrationReport[],
): RegistrationReport | null {
  const rank = { 'checkout-local': 0, project: 1, user: 2 };
  const sorted = [...registrations].sort(
    (left, right) =>
      (rank[left.scope as keyof typeof rank] ?? 3) -
      (rank[right.scope as keyof typeof rank] ?? 3),
  );
  return sorted[0] ?? null;
}

function inspectedMatch(
  matches: readonly RegistrationReport[],
): McpHarnessFinding['inspected_match'] {
  if (matches.length === 0) return 'none';
  return matches.every((registration) => registration.disabled === true)
    ? 'disabled'
    : 'found';
}

function addProbe(
  probes: Map<string, SourceProbe>,
  probe: Omit<SourceProbe, 'state'>,
): void {
  const key = `${probe.client}\0${canonical(probe.actualPath)}`;
  if (probes.has(key)) {
    const existing = probes.get(key) as SourceProbe;
    existing.checkoutAffecting =
      existing.checkoutAffecting || probe.checkoutAffecting;
    return;
  }
  probes.set(key, { ...probe, state: 'absent' });
}

function fixedSourceProbes(
  project: string,
  home: string,
  env: Record<string, string | undefined>,
): Map<string, SourceProbe> {
  const probes = new Map<string, SourceProbe>();
  addProbe(probes, {
    client: 'claude',
    scope: 'project',
    displayPath: '.mcp.json',
    actualPath: join(project, '.mcp.json'),
    checkoutAffecting: true,
  });
  const claudeFiles: [string, string][] = [
    ['~/.claude.json', join(home, '.claude.json')],
  ];
  const claudeConfig = env.CLAUDE_CONFIG_DIR;
  if (nonEmpty(claudeConfig)) {
    claudeFiles.push([
      '$CLAUDE_CONFIG_DIR/.claude.json',
      join(resolve(claudeConfig), '.claude.json'),
    ]);
  }
  for (const [display, actual] of claudeFiles) {
    addProbe(probes, {
      client: 'claude',
      scope: 'user',
      displayPath: display,
      actualPath: actual,
      // The same user file also carries checkout-local project sections.
      checkoutAffecting: true,
    });
  }

  addProbe(probes, {
    client: 'codex',
    scope: 'project',
    displayPath: '.codex/config.toml',
    actualPath: join(project, '.codex', 'config.toml'),
    checkoutAffecting: true,
  });
  const codexHome = nonEmpty(env.CODEX_HOME)
    ? resolve(env.CODEX_HOME as string)
    : join(home, '.codex');
  addProbe(probes, {
    client: 'codex',
    scope: 'user',
    displayPath: nonEmpty(env.CODEX_HOME)
      ? '$CODEX_HOME/config.toml'
      : '~/.codex/config.toml',
    actualPath: join(codexHome, 'config.toml'),
    checkoutAffecting: false,
  });

  for (const path of OPENCODE_PROJECT_PATHS) {
    addProbe(probes, {
      client: 'opencode',
      scope: 'project',
      displayPath: path,
      actualPath: join(project, ...path.split('/')),
      checkoutAffecting: true,
    });
  }
  const xdgDisplay = nonEmpty(env.XDG_CONFIG_HOME)
    ? '$XDG_CONFIG_HOME'
    : '~/.config';
  const xdgActual = nonEmpty(env.XDG_CONFIG_HOME)
    ? resolve(env.XDG_CONFIG_HOME as string)
    : join(home, '.config');
  for (const suffix of ['opencode/opencode.json', 'opencode/opencode.jsonc']) {
    addProbe(probes, {
      client: 'opencode',
      scope: 'user',
      displayPath: `${xdgDisplay}/${suffix}`,
      actualPath: join(xdgActual, ...suffix.split('/')),
      checkoutAffecting: false,
    });
  }
  if (nonEmpty(env.OPENCODE_CONFIG)) {
    addProbe(probes, {
      client: 'opencode',
      scope: 'user',
      displayPath: '$OPENCODE_CONFIG',
      actualPath: resolve(env.OPENCODE_CONFIG as string),
      checkoutAffecting: false,
    });
  }

  addProbe(probes, {
    client: 'antigravity',
    scope: 'project',
    displayPath: '.agents/mcp_config.json',
    actualPath: join(project, '.agents', 'mcp_config.json'),
    checkoutAffecting: true,
  });
  addProbe(probes, {
    client: 'antigravity',
    scope: 'user',
    displayPath: '~/.gemini/antigravity/mcp_config.json',
    actualPath: join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    checkoutAffecting: false,
  });
  return probes;
}

function addAntigravityT3Probes(
  probes: Map<string, SourceProbe>,
  home: string,
): void {
  const baseDisplay = '~/.t3/userdata/providers/antigravity';
  const baseActual = join(
    home,
    '.t3',
    'userdata',
    'providers',
    'antigravity',
  );
  let names: string[];
  try {
    names = readdirSync(baseActual)
      .filter((name) => {
        try {
          return statSync(join(baseActual, name)).isDirectory();
        } catch {
          return false;
        }
      })
      .sort();
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    addProbe(probes, {
      client: 'antigravity',
      scope: 'user',
      displayPath: baseDisplay,
      actualPath: baseActual,
      checkoutAffecting: false,
    });
    return;
  }
  for (const [index, name] of names.entries()) {
    const redacted = names.length === 1 ? '<instance>' : `<instance-${index + 1}>`;
    addProbe(probes, {
      client: 'antigravity',
      scope: 'user',
      displayPath: `${baseDisplay}/${redacted}/config/mcp_config.json`,
      actualPath: join(baseActual, name, 'config', 'mcp_config.json'),
      checkoutAffecting: false,
    });
  }
}

function auditSourceProbes(
  project: string,
  home: string,
  env: Record<string, string | undefined>,
  discovery: McpDiscoveryReport,
): SourceProbe[] {
  const probes = fixedSourceProbes(project, home, env);
  addAntigravityT3Probes(probes, home);
  for (const probe of probes.values()) {
    let lstat;
    try {
      lstat = lstatSync(probe.actualPath);
    } catch (error) {
      probe.state = errorCode(error) === 'ENOENT' ? 'absent' : 'unreadable';
      continue;
    }
    void lstat;
    let regular = false;
    try {
      regular = statSync(probe.actualPath).isFile();
    } catch {
      regular = false;
    }
    if (!regular) {
      probe.state = 'unreadable';
      continue;
    }
    const matching = discovery.sources.filter(
      (source) =>
        source.client === probe.client && source.path === probe.displayPath,
    );
    if (matching.some((source) => source.inspection === 'unknown-inspection')) {
      probe.state = 'unreadable';
    } else if (matching.some((source) => source.inspection === 'ok')) {
      probe.state = 'ok';
    } else {
      // A regular file absent from the inventory was not a clean inspection.
      probe.state = 'unreadable';
    }
  }
  return [...probes.values()];
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    // Anything but a clean miss is a sign of a layer the inventory cannot read.
    return errorCode(error) !== 'ENOENT';
  }
}

function hasT3Evidence(
  home: string,
  choice: 'enabled' | 'declined' | null,
): boolean {
  if (choice === 'enabled') return true;
  const path = join(home, '.t3');
  try {
    return statSync(path).isDirectory();
  } catch (error) {
    // An uncertain T3 path is evidence of a possible external layer; only a
    // clean miss is no evidence.
    return errorCode(error) !== 'ENOENT';
  }
}

function inspectManifestAdvisory(project: string): McpAdvisory['manifest'] {
  const path = join(project, MANIFEST);
  try {
    lstatSync(path);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return {
        state: 'missing',
        services: null,
        checkout_registrations: null,
        notice: null,
      };
    }
    return {
      state: 'could-not-be-checked',
      services: null,
      checkout_registrations: null,
      notice: null,
    };
  }
  let regular = false;
  try {
    regular = statSync(path).isFile();
  } catch {
    regular = false;
  }
  if (!regular) {
    return {
      state: 'could-not-be-checked',
      services: null,
      checkout_registrations: null,
      notice: null,
    };
  }
  try {
    const manifest = loadManifest(project);
    if (manifest === null) {
      return {
        state: 'missing',
        services: null,
        checkout_registrations: null,
        notice: null,
      };
    }
    const services = dictGet(manifest, 'services');
    return {
      state: 'present',
      services: Array.isArray(services) ? services.length : null,
      checkout_registrations: null,
      notice: null,
    };
  } catch (error) {
    if ((error as Error)?.name === 'ValueError') {
      return {
        state: 'invalid',
        services: null,
        checkout_registrations: null,
        notice:
          '.agents/mcp-requirements.json is invalid; repair it and rerun' +
          ' the configure-mcp workflow',
      };
    }
    return {
      state: 'could-not-be-checked',
      services: null,
      checkout_registrations: null,
      notice: null,
    };
  }
}

function memoryServerName(project: string): {
  server: string | null;
  usable: boolean;
  error: string | null;
} {
  const failure = {
    server: null,
    usable: false,
    error:
      'memory routing could not be read or does not name an mcp_server;' +
      ' per-harness registration matching is unavailable',
  };
  try {
    const path = join(project, '.agents/memory/config.toml');
    let regular = false;
    try {
      regular = statSync(path).isFile();
    } catch {
      regular = false;
    }
    if (!regular) return failure;
    const routing = tomlLoads(readText(path));
    const memory = dictGet(routing, 'memory');
    if (!isDict(memory)) return failure;
    const server = dictGet(memory, 'mcp_server');
    if (typeof server !== 'string' || server.trim() === '') return failure;
    const trimmed = server.trim();
    if (!PLAIN_SERVER_NAME.test(trimmed)) {
      return {
        server: null,
        usable: false,
        error:
          'the configured memory server name is not usable in the advisory;' +
          ' per-harness registration matching is unavailable',
      };
    }
    return { server: trimmed, usable: true, error: null };
  } catch {
    return failure;
  }
}

function rootKeysFor(root: string): string[] {
  const keys = [resolve(root)];
  try {
    const real = realpathSync(root);
    if (!keys.includes(real)) keys.push(real);
  } catch {
    // The lexical absolute key is still probed.
  }
  return keys;
}

function readJsonObject(path: string): {
  state: 'absent' | 'ok' | 'unreadable';
  data: Dict;
} {
  const empty: Dict = {};
  try {
    lstatSync(path);
  } catch (error) {
    return {
      state: errorCode(error) === 'ENOENT' ? 'absent' : 'unreadable',
      data: empty,
    };
  }
  try {
    if (!statSync(path).isFile()) return { state: 'unreadable', data: empty };
    const data = pyJsonLoads(readText(path));
    if (!isDict(data)) return { state: 'unreadable', data: empty };
    return { state: 'ok', data };
  } catch {
    return { state: 'unreadable', data: empty };
  }
}

function stringArrayUnion(values: unknown[]): string[] {
  const result: string[] = [];
  for (const value of values) {
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      if (typeof entry === 'string' && !result.includes(entry)) {
        result.push(entry);
      }
    }
  }
  return result;
}

interface ClaudeApprovalResult {
  status: 'disabled' | 'approved' | 'committed' | 'pending' | 'unverified';
  detail: string;
}

function claudeApprovalState(
  project: string,
  home: string,
  env: Record<string, string | undefined>,
  name: string,
  managedSettingsPath: string,
): ClaudeApprovalResult {
  const claudeFiles: string[] = [join(home, '.claude.json')];
  if (nonEmpty(env.CLAUDE_CONFIG_DIR)) {
    claudeFiles.push(join(resolve(env.CLAUDE_CONFIG_DIR as string), '.claude.json'));
  }
  const records: Dict[] = [];
  let unreadable = false;
  for (const path of [...new Set(claudeFiles.map(canonical))]) {
    const loaded = readJsonObject(path);
    if (loaded.state === 'unreadable') unreadable = true;
    if (loaded.state !== 'ok') continue;
    const projects = dictGetOr(loaded.data, 'projects', {});
    if (!isDict(projects)) {
      unreadable = true;
      continue;
    }
    for (const key of rootKeysFor(project)) {
      const record = dictGetOr(projects, key, undefined);
      if (isDict(record)) records.push(record);
    }
  }
  const record: Record<string, unknown> = {
    disabledMcpjsonServers: stringArrayUnion(
      records.map((entry) => dictGetOr(entry, 'disabledMcpjsonServers', [])),
    ),
    enabledMcpjsonServers: stringArrayUnion(
      records.map((entry) => dictGetOr(entry, 'enabledMcpjsonServers', [])),
    ),
    hasTrustDialogAccepted: records.some(
      (entry) => dictGet(entry, 'hasTrustDialogAccepted') === true,
    ),
  };

  const settingsPaths: [string, string, boolean][] = [];
  const userSettings = nonEmpty(env.CLAUDE_CONFIG_DIR)
    ? join(resolve(env.CLAUDE_CONFIG_DIR as string), 'settings.json')
    : join(home, '.claude', 'settings.json');
  settingsPaths.push([userSettings, '~/.claude/settings.json', true]);
  settingsPaths.push([managedSettingsPath, managedSettingsPath, true]);
  // Without a Git process the tracked bit is unknowable. The local file is
  // treated as the documented untracked layer; committed project settings
  // remain trust-dependent below. This stays conservative for registration
  // claims because runtime-only sources can still override both.
  settingsPaths.push([
    join(project, '.claude', 'settings.local.json'),
    '.claude/settings.local.json',
    true,
  ]);
  settingsPaths.push([
    join(project, '.claude', 'settings.json'),
    '.claude/settings.json',
    false,
  ]);
  const layers: ClaudeApprovalLayerData[] = [];
  for (const [path, scope, appliesUntrusted] of settingsPaths) {
    const loaded = readJsonObject(path);
    if (loaded.state === 'unreadable') unreadable = true;
    if (loaded.state === 'ok') {
      layers.push({ scope, appliesUntrusted, data: loaded.data });
    }
  }
  if (unreadable) return { status: 'unverified', detail: '' };
  const warnings: string[] = [];
  const [status, detail] = claudeApprovalFromLayers(
    name,
    record,
    layers,
    warnings,
  );
  return { status: status as ClaudeApprovalResult['status'], detail };
}

interface CodexConfigState {
  trusted: boolean;
  profileKey: boolean;
  systemLayer: boolean;
  managedLayer: boolean;
  userUnreadable: boolean;
}

function codexTomlProfileKey(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    const data = tomlLoads(readText(path));
    return Object.hasOwn(data, 'profile');
  } catch {
    // Source readability is audited separately; an unreadable file already
    // prevents every clean negative or positive claim for the harness.
    return false;
  }
}

function codexConfigState(
  project: string,
  home: string,
  env: Record<string, string | undefined>,
  systemPath: string,
  managedSystemPath: string,
): CodexConfigState {
  const base = nonEmpty(env.CODEX_HOME)
    ? resolve(env.CODEX_HOME as string)
    : join(home, '.codex');
  const userPath = join(base, 'config.toml');
  let trusted = false;
  let profileKey = codexTomlProfileKey(
    join(project, '.codex', 'config.toml'),
  );
  let userUnreadable = false;
  try {
    if (!statSync(userPath).isFile()) throw new Error('not a regular file');
    const data = tomlLoads(readText(userPath));
    profileKey = profileKey ||
      Object.hasOwn(data, 'profile');
    const projects = dictGetOr(data, 'projects', {});
    if (isDict(projects)) {
      const record = dictGetOr(projects, resolve(project), undefined);
      trusted = isDict(record) && dictGet(record, 'trust_level') === 'trusted';
    }
  } catch (error) {
    userUnreadable = errorCode(error) !== 'ENOENT';
  }
  return {
    trusted,
    profileKey,
    systemLayer: pathExists(systemPath),
    managedLayer: pathExists(managedSystemPath) ||
      pathExists(join(base, 'managed_config.toml')),
    userUnreadable,
  };
}

function clientSourcesUnreadable(
  probes: readonly SourceProbe[],
  client: string,
): boolean {
  return probes.some(
    (probe) => probe.client === client && probe.state === 'unreadable',
  );
}

function noEntryReason(id: string, t3Evidence: boolean): string {
  let reason = 'registrations for this harness are outside the toolkit inventory';
  if (id === 'claude') {
    reason = 'no entry in the files this toolkit reads; Claude plugins, account connectors, managed and runtime settings are outside this inventory';
  } else if (id === 'codex') {
    reason = 'no entry in the files this toolkit reads';
  } else if (id === 'opencode') {
    reason = 'no entry in the files this toolkit reads; ancestor, system, managed or runtime configuration is outside this inventory';
  } else if (id === 'antigravity') {
    reason = 'no entry in the files this toolkit reads; runtime configuration outside this inventory may supply it';
  }
  if (t3Evidence) {
    reason += '; T3 is present on this machine and may supply it';
  }
  return reason;
}

function incompleteHarnessReason(id: string, t3Evidence: boolean): string {
  let reason = 'registrations for this harness are outside the toolkit inventory';
  if (id === 'opencode') {
    reason = 'ancestor, system, managed or runtime configuration is outside this inventory';
  } else if (id === 'antigravity') {
    reason = 'runtime configuration outside this inventory may supply a connection';
  } else if (id === 'devin') {
    reason = 'Devin-owned files, imports, cloud configuration, plugins and runtime sources outside this inventory may supply a connection';
  }
  if (t3Evidence) {
    reason += '; T3 is present on this machine and may supply a connection';
  }
  return reason;
}

function baseFinding(
  harness: DetectedHarness,
  matches: readonly RegistrationReport[],
): Omit<McpHarnessFinding, 'status' | 'reason'> {
  return {
    id: harness.id,
    name: harness.name,
    inspected_match: inspectedMatch(matches),
    registration: null,
    scope: null,
  };
}

function registeredFinding(
  harness: DetectedHarness,
  matches: readonly RegistrationReport[],
  registration: RegistrationReport,
): ClassifiedHarness {
  return {
    finding: {
      ...baseFinding(harness, matches),
      status: 'registered',
      registration: registration.name,
      scope: registration.scope,
      reason: 'a matching enabled registration was found in inspected files',
    },
    attention: 'clean',
  };
}

function unknownFinding(
  harness: DetectedHarness,
  matches: readonly RegistrationReport[],
  reason: string,
  attention: Attention = 'unknown',
): ClassifiedHarness {
  return {
    finding: {
      ...baseFinding(harness, matches),
      status: 'unknown',
      reason,
    },
    attention,
  };
}

function classifyClaude(
  harness: DetectedHarness,
  discovery: McpDiscoveryReport,
  variants: readonly string[],
  probes: readonly SourceProbe[],
  project: string,
  home: string,
  env: Record<string, string | undefined>,
  managedSettingsPath: string,
  t3Evidence: boolean,
): ClassifiedHarness {
  const matches = matchingMemoryRegistrations(discovery, 'claude', variants);
  const sourceBad = clientSourcesUnreadable(probes, 'claude');
  const baseClean = bestRegistration(matches.filter(cleanRegistration));
  let clean: RegistrationReport | null = null;
  let approval: ClaudeApprovalResult | null = null;
  if (baseClean !== null) {
    if (baseClean.scope !== 'project') {
      clean = baseClean;
    } else {
      approval = claudeApprovalState(
        project,
        home,
        env,
        baseClean.name,
        managedSettingsPath,
      );
      if (approval.status === 'approved') clean = baseClean;
    }
  }
  if (!sourceBad && clean !== null) {
    return registeredFinding(harness, matches, clean);
  }
  if (sourceBad) {
    return unknownFinding(
      harness,
      matches,
      'at least one configuration source could not be inspected',
    );
  }
  if (approval !== null) {
    if (approval.status === 'unverified') {
      return unknownFinding(
        harness,
        matches,
        'the Claude approval state could not be inspected',
      );
    }
    if (approval.status === 'disabled') {
      return unknownFinding(
        harness,
        matches,
        'a matching project entry is recorded in disabledMcpjsonServers',
        'review',
      );
    }
    if (approval.status === 'committed') {
      return unknownFinding(
        harness,
        matches,
        'a matching project entry is approved only in committed settings whose workspace trust is unverified',
        'review',
      );
    }
    if (approval.status === 'pending') {
      return unknownFinding(
        harness,
        matches,
        'a matching project entry has no effective recorded approval',
        'review',
      );
    }
  }
  if (matches.some(uncertainRegistration)) {
    return unknownFinding(
      harness,
      matches,
      'a matching registration or its precedence could not be inspected completely',
    );
  }
  if (matches.length > 0) {
    const disabled = matches.every((entry) => entry.disabled === true);
    return unknownFinding(
      harness,
      matches,
      disabled
        ? 'matching entries are disabled in the inspected files'
        : 'matching registrations exist but none is enabled and effective',
      'review',
    );
  }
  return unknownFinding(
    harness,
    matches,
    noEntryReason('claude', t3Evidence),
  );
}

function classifyCodex(
  harness: DetectedHarness,
  discovery: McpDiscoveryReport,
  variants: readonly string[],
  probes: readonly SourceProbe[],
  codex: CodexConfigState,
  t3Evidence: boolean,
): ClassifiedHarness {
  const matches = matchingMemoryRegistrations(discovery, 'codex', variants);
  const sourceBad =
    clientSourcesUnreadable(probes, 'codex') || codex.userUnreadable;
  const layerSign =
    codex.profileKey || codex.systemLayer || codex.managedLayer;
  const untrustedProject = matches.some(
    (entry) => entry.scope === 'project' && !codex.trusted,
  );
  const cleanBase = bestRegistration(matches.filter(cleanRegistration));
  const clean = cleanBase !== null && cleanBase.scope === 'project' && !codex.trusted
    ? null
    : cleanBase;

  if (!sourceBad && !layerSign && clean !== null) {
    return registeredFinding(harness, matches, clean);
  }

  if (untrustedProject) {
    return unknownFinding(
      harness,
      matches,
      'a matching project entry is in .codex/config.toml, but trust for this checkout is not recorded in the user configuration',
      'review',
    );
  }
  if (sourceBad) {
    return unknownFinding(
      harness,
      matches,
      'at least one configuration source could not be inspected',
    );
  }
  if (layerSign) {
    return unknownFinding(
      harness,
      matches,
      clean !== null
        ? 'a matching entry was found, but a Codex system, managed or profile layer outside this inventory may change it'
        : 'a Codex system, managed or profile layer outside this inventory may supply or change a connection',
    );
  }
  if (matches.some(uncertainRegistration)) {
    return unknownFinding(
      harness,
      matches,
      'a matching registration or its precedence could not be inspected completely',
    );
  }
  const disabledOnly = matches.length > 0 &&
    matches.every((entry) => entry.disabled === true);
  if (!t3Evidence && (matches.length === 0 || disabledOnly)) {
    return {
      finding: {
        ...baseFinding(harness, matches),
        status: 'not registered',
        reason: disabledOnly
          ? 'matching entries are disabled in the inspected files; none is enabled and effective'
          : 'no entry in the files this toolkit reads',
      },
      attention: 'review',
    };
  }
  if (disabledOnly) {
    return unknownFinding(
      harness,
      matches,
      'matching entries are disabled in the inspected files, and ' +
        noEntryReason('codex', t3Evidence),
      'review',
    );
  }
  if (matches.length > 0) {
    return unknownFinding(
      harness,
      matches,
      'matching registrations exist but none is enabled and effective',
      'review',
    );
  }
  return unknownFinding(
    harness,
    matches,
    noEntryReason('codex', t3Evidence),
  );
}

function classifyGenericSupported(
  harness: DetectedHarness,
  discovery: McpDiscoveryReport,
  variants: readonly string[],
  probes: readonly SourceProbe[],
  t3Evidence: boolean,
): ClassifiedHarness {
  const matches = matchingMemoryRegistrations(discovery, harness.id, variants);
  const sourceBad = clientSourcesUnreadable(probes, harness.id);
  const clean = bestRegistration(matches.filter(cleanRegistration));
  if (!sourceBad && clean !== null) {
    return registeredFinding(harness, matches, clean);
  }
  if (sourceBad) {
    return unknownFinding(
      harness,
      matches,
      'at least one configuration source could not be inspected',
    );
  }
  if (matches.some(uncertainRegistration)) {
    return unknownFinding(
      harness,
      matches,
      'a matching registration or its precedence could not be inspected completely',
    );
  }
  if (matches.length > 0) {
    const disabled = matches.every((entry) => entry.disabled === true);
    return unknownFinding(
      harness,
      matches,
      disabled
        ? 'matching entries are disabled in the inspected files'
        : 'matching registrations exist but none is enabled and effective',
      'review',
    );
  }
  return unknownFinding(
    harness,
    matches,
    noEntryReason(harness.id, t3Evidence),
  );
}

function classifyDevin(
  harness: DetectedHarness,
  discovery: McpDiscoveryReport,
  variants: readonly string[],
  t3Evidence: boolean,
): ClassifiedHarness {
  const claudeMatches = matchingMemoryRegistrations(discovery, 'claude', variants);
  const visible = claudeMatches;
  const reasonPrefix = visible.length > 0
    ? 'a matching entry exists in a Claude file Devin may import, but '
    : '';
  return unknownFinding(
    harness,
    visible,
    reasonPrefix + incompleteHarnessReason('devin', t3Evidence) +
      '; the import was not verified',
  );
}

function classifyMemoryHarness(
  harness: DetectedHarness,
  discovery: McpDiscoveryReport,
  variants: readonly string[],
  probes: readonly SourceProbe[],
  project: string,
  home: string,
  env: Record<string, string | undefined>,
  claudeManagedSettingsPath: string,
  codex: CodexConfigState,
  t3Evidence: boolean,
): ClassifiedHarness {
  const emptyMatches: RegistrationReport[] = [];
  if (harness.presence !== 'detected') {
    return unknownFinding(
      harness,
      emptyMatches,
      'the harness itself could not be inspected completely',
    );
  }
  if (harness.support === 'unknown-inspection') {
    return unknownFinding(
      harness,
      emptyMatches,
      'the toolkit could not determine how this harness is configured',
    );
  }
  if (harness.support === 'unsupported') {
    if (harness.id === 'devin') {
      return classifyDevin(harness, discovery, variants, t3Evidence);
    }
    return unknownFinding(
      harness,
      matchingMemoryRegistrations(discovery, harness.id, variants),
      incompleteHarnessReason(harness.id, t3Evidence),
    );
  }
  if (harness.id === 'claude') {
    return classifyClaude(
      harness,
      discovery,
      variants,
      probes,
      project,
      home,
      env,
      claudeManagedSettingsPath,
      t3Evidence,
    );
  }
  if (harness.id === 'codex') {
    return classifyCodex(
      harness,
      discovery,
      variants,
      probes,
      codex,
      t3Evidence,
    );
  }
  return classifyGenericSupported(
    harness,
    discovery,
    variants,
    probes,
    t3Evidence,
  );
}

function manifestNotice(
  registrations: readonly RegistrationReport[],
  count: number,
): string {
  const claudeLocalOnly = registrations.every(
    (entry) => entry.client === 'claude' && entry.scope === 'checkout-local',
  );
  const location = claudeLocalOnly
    ? " in this machine's Claude user file for this checkout"
    : '';
  return (
    `checkout-affecting MCP registrations${location} include ` +
    `${count} service name${count === 1 ? '' : 's'} without` +
    ' .agents/mcp-requirements.json; after the install refresh, run the' +
    ' configure-mcp workflow to declare or review the requirement'
  );
}

/** Build the advisory from read-only local evidence. */
export function buildMcpAdvisory(input: McpAdvisoryInput): McpAdvisory {
  const env = input.env ?? process.env;
  const home = input.home ??
    (nonEmpty(env.HOME) ? env.HOME as string : homedir());
  const project = resolve(input.project);
  let discovery: McpDiscoveryReport;
  try {
    discovery = discoverMcpRegistrations({
      root: project,
      platform: input.platform,
      env,
      home,
    });
  } catch {
    return unavailableMcpAdvisory('the machine inventory could not be built');
  }
  if (discovery.harness_detection.platform.status === 'unknown-inspection') {
    return unavailableMcpAdvisory('this platform is unsupported');
  }

  const advisory = emptyMcpAdvisory();
  const probes = auditSourceProbes(project, home, env, discovery);
  const unreadableSources = probes.filter((probe) => probe.state === 'unreadable');
  const checkoutUnreadable = unreadableSources.some(
    (probe) => probe.checkoutAffecting,
  );
  const t3Evidence = hasT3Evidence(home, input.t3Choice);

  advisory.manifest = inspectManifestAdvisory(project);
  const checkoutRegistrations = discovery.registrations.filter(
    (registration) => registration.scope !== 'user',
  );
  const checkoutNames = new Set(checkoutRegistrations.map((entry) => entry.name));
  advisory.manifest.checkout_registrations = checkoutUnreadable
    ? null
    : checkoutNames.size;
  if (
    advisory.manifest.state === 'missing' &&
    !checkoutUnreadable &&
    checkoutNames.size > 0
  ) {
    advisory.manifest.notice = manifestNotice(
      checkoutRegistrations,
      checkoutNames.size,
    );
  }

  let reviewCount = unreadableSources.length;
  if (
    advisory.manifest.notice !== null ||
    advisory.manifest.state === 'could-not-be-checked'
  ) {
    reviewCount += 1;
  }

  if (input.memoryChoiceUnreadable === true) {
    advisory.memory.state = 'could-not-be-checked';
    advisory.state = 'could-not-be-checked';
    reviewCount += 1;
  } else if (input.memoryChoice === 'enabled') {
    advisory.memory.applicable = true;
    const server = memoryServerName(project);
    advisory.memory.server = server.server;
    const variants = server.server === null
      ? []
      : memorySpellingVariants(server.server);
    advisory.memory.spelling_variants = variants;
    const detected = discovery.harness_detection.harnesses.filter(
      (harness) => harness.presence === 'detected',
    );
    if (server.server === null) {
      advisory.memory.state = 'could-not-be-checked';
      advisory.state = 'could-not-be-checked';
      reviewCount += 1;
      if (server.error !== null && !advisory.notes.includes(server.error)) {
        advisory.notes.push(server.error);
      }
      advisory.memory.harnesses = detected.map((harness) => ({
        id: harness.id,
        name: harness.name,
        status: 'unknown',
        inspected_match: 'none',
        registration: null,
        scope: null,
        reason: server.error ?? 'the memory server name could not be read',
      }));
    } else {
      advisory.memory.state = 'checked';
      const codex = codexConfigState(
        project,
        home,
        env,
        input.codexSystemConfigPath ?? '/etc/codex/config.toml',
        input.codexManagedConfigPath ?? '/etc/codex/managed_config.toml',
      );
      const classified = detected.map((harness) =>
        classifyMemoryHarness(
          harness,
          discovery,
          variants,
          probes,
          project,
          home,
          env,
          input.claudeManagedSettingsPath ?? CLAUDE_MANAGED_SETTINGS,
          codex,
          t3Evidence,
        )
      );
      advisory.memory.harnesses = classified.map((entry) => entry.finding);
      reviewCount += classified.filter(
        (entry) => entry.attention === 'review',
      ).length;
      advisory.unknown_count = classified.filter(
        (entry) => entry.attention === 'unknown',
      ).length;
    }
  }

  if (unreadableSources.length > 0 || checkoutUnreadable) {
    advisory.state = 'could-not-be-checked';
  }
  advisory.finding_count = reviewCount;
  return advisory;
}

/** Human-readable lines for the titled advisory section. */
export function renderMcpAdvisoryLines(mcp: McpAdvisory): string[] {
  const lines = ['MCP findings:'];
  const quiet = mcp.state === 'checked' &&
    mcp.finding_count === 0 &&
    mcp.unknown_count === 0 &&
    mcp.memory.harnesses.length === 0;
  if (quiet) {
    if (mcp.memory.applicable) {
      lines.push('  memory: checked; no harness detected on this machine');
    } else {
      lines.push(
        '  no advisory MCP gaps found in the inspected state (this machine only; live access was not probed)',
      );
    }
    return lines;
  }

  if (mcp.state === 'could-not-be-checked') {
    lines.push('  state: could not be checked completely');
  }
  const checkoutCount = mcp.manifest.checkout_registrations;
  lines.push(
    `  manifest: ${mcp.manifest.state}` +
      (mcp.manifest.services === null
        ? ''
        : `; declared services: ${mcp.manifest.services}`) +
      (checkoutCount === null
        ? '; checkout-affecting registrations: could not be checked'
        : `; checkout-affecting registrations: ${checkoutCount}`),
  );
  if (mcp.manifest.notice !== null) {
    lines.push(`  manifest finding: ${mcp.manifest.notice}`);
  }
  if (!mcp.memory.applicable) {
    lines.push(
      mcp.memory.state === 'could-not-be-checked'
        ? '  memory: could-not-be-checked'
        : '  memory: not applicable (memory is not enabled)',
    );
  } else {
    lines.push(
      `  memory: ${mcp.memory.state}` +
        (mcp.memory.server === null ? '' : `; server \`${mcp.memory.server}\``) +
        (mcp.memory.harnesses.length === 0
          ? '; no harness detected on this machine'
          : '') +
        (mcp.memory.spelling_variants.length === 0
          ? ''
          : `; accepted spellings: ${variantList(mcp.memory.spelling_variants)}`),
    );
    for (const harness of mcp.memory.harnesses) {
      const found = harness.registration === null
        ? ''
        : ` — \`${harness.registration}\` (${harness.scope})`;
      lines.push(
        `  harness ${harness.name} (${harness.id}): ${harness.status};` +
          ` inspected match: ${harness.inspected_match}${found} —` +
          ` ${harness.reason}`,
      );
    }
  }
  if (
    mcp.finding_count === 0 &&
    mcp.unknown_count === 0 &&
    mcp.state === 'checked'
  ) {
    lines.push('  no advisory MCP gaps found in the inspected state');
  }
  lines.push(`  note: ${MACHINE_NOTE}`);
  if (mcp.memory.applicable) lines.push(`  note: ${NAME_ONLY_NOTE}`);
  if (mcp.memory.harnesses.some((harness) => harness.status === 'registered')) {
    lines.push(`  note: ${REGISTERED_NOTE}`);
  }
  for (const note of mcp.notes.slice(3)) {
    lines.push(`  note: ${note}`);
  }
  return lines;
}
