/**
 * Read-only inventory of MCP registrations on this machine (issue #9).
 *
 * The module uses harness detection to decide which supported clients are
 * installed, then parses the project and user configuration locations those
 * clients already document. It never writes, launches a client or MCP server,
 * opens a socket, mutates `process.env`, or emits secret-bearing values.
 * Environment inputs are used only for existence checks by variable name;
 * executable checks are filesystem metadata checks over `PATH`.
 *
 * Emitted endpoint data carries classifications and omits hostnames, userinfo,
 * paths, queries and fragments. Command arguments and env/header values
 * are never emitted.
 */
import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  detectHarnesses,
  type HarnessDetectionReport,
} from './harness_detect.ts';
import {
  inspectRegistrationDocument,
  type InspectEntry,
} from './mcp_configure.ts';
import { parseJsonc, tomlLoads } from './memory_connections.ts';
import {
  EMPTY_CLIENT_CONFIG_DIAGNOSTIC,
  isEmptyClientConfigText,
} from './lib/empty_config.ts';
import { OPENCODE_PROJECT_PATHS } from './lib/opencode_config.ts';
import { pyJson } from './lib/pyjson.ts';
import { pyJsonLoads } from './lib/pyloads.ts';
import { readText } from './lib/pyio.ts';
import { pyUrlsplit } from './lib/pyurl.ts';
import { claudeProjectRecordRoot } from './lib/claude_worktree.ts';

export const DISCOVERY_REPORT_KIND = 'mcp-discovery';
export const DISCOVERY_REPORT_VERSION = 1;

/** Simple CLI flags safe to name in redacted diagnostics. */
export const SIMPLE_CLI_FLAG = /^--?[A-Za-z][A-Za-z0-9-]*$/;

const CLIENT_ORDER = ['claude', 'codex', 'opencode', 'antigravity'] as const;
const STANDARD_BIN_DIRS = new Set([
  '/bin',
  '/sbin',
  '/usr/bin',
  '/usr/sbin',
  '/usr/local/bin',
  '/usr/local/sbin',
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
]);
const STANDARD_HOME_BIN_DIRS = new Set(['bin', '.local/bin']);
type Dict = Record<string, unknown> | Map<string, unknown>;
type Scope = 'project' | 'user' | 'checkout-local';
type Inspection = 'ok' | 'unsupported' | 'unknown-inspection';
type ShadowState = 'none' | 'effective' | 'shadowed' | 'overlap-unverified';

export interface DiscoverySource {
  id: string;
  client: string;
  scope: Scope;
  path: string;
  storage: 'checkout' | 'user';
  checkout_specific: boolean;
  section: string | null;
  inspection: 'ok' | 'unknown-inspection';
  diagnostics: string[];
}

export interface EndpointReport {
  scheme: string | null;
  host: string | null;
  host_class: 'public' | 'private' | 'loopback' | 'link-local' | 'unknown';
  port: number | null;
  host_redacted: boolean;
  userinfo_redacted: boolean;
  path_redacted: boolean;
  query_redacted: boolean;
  fragment_redacted: boolean;
}

export interface CommandReport {
  name: string;
  args: number;
  resolution: 'resolved' | 'missing' | 'unknown-inspection';
  path: string | null;
}

export interface EnvPresence {
  name: string;
  present: boolean;
}

export interface RegistrationReport {
  name: string;
  client: string;
  scope: Scope;
  source: string;
  transport: string | null;
  disabled: boolean | null;
  inspection: Inspection;
  endpoint: EndpointReport | null;
  command: CommandReport | null;
  env_names: string[];
  env_refs: EnvPresence[];
  credential_names: EnvPresence[];
  header_names: string[];
  literal_values: number;
  shadowed: boolean | null;
  shadowing: {
    state: ShadowState;
    group: string[];
  };
  notes: string[];
}

export interface MachineDescriptor {
  name: string;
  env: string[];
  executables: string[];
  local_config_refs: Record<string, unknown>;
  registrations: Record<string, unknown>;
}

export interface McpDiscoveryReport {
  kind: typeof DISCOVERY_REPORT_KIND;
  version: typeof DISCOVERY_REPORT_VERSION;
  clients: string[];
  harness_detection: HarnessDetectionReport;
  sources: DiscoverySource[];
  registrations: RegistrationReport[];
  machine: MachineDescriptor;
  notes: string[];
}

export interface DiscoverOptions {
  root?: string;
  platform?: string;
  env?: Record<string, string | undefined>;
  home?: string;
}

interface Context {
  root: string;
  env: Record<string, string | undefined>;
  home: string;
}

interface SourceSpec {
  client: string;
  scope: Scope;
  displayPath: string;
  actualPath: string;
  storage: 'checkout' | 'user';
  checkoutSpecific: boolean;
  section: string | null;
  projectKey?: string;
}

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

function dictItems(mapping: Dict): [string, unknown][] {
  return mapping instanceof Map
    ? [...mapping.entries()]
    : Object.keys(mapping).map((key) => [
        key,
        (mapping as Record<string, unknown>)[key],
      ]);
}

function nonEmpty(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

function insidePath(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

function slashPath(path: string): string {
  return path.split(sep).join('/');
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Whether a path is cleanly absent, a file, or there but not usable as one
 * (a directory, a pipe, a broken link, a path that can't be checked).
 */
export function mcpPathState(path: string): 'absent' | 'file' | 'unreadable' {
  try {
    lstatSync(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? 'absent'
      : 'unreadable';
  }
  return isFile(path) ? 'file' : 'unreadable';
}

function xdgBase(context: Context): { display: string; actual: string } {
  const configured = context.env.XDG_CONFIG_HOME;
  if (nonEmpty(configured)) {
    return { display: '$XDG_CONFIG_HOME', actual: resolve(configured) };
  }
  return { display: '~/.config', actual: join(context.home, '.config') };
}

function projectSpec(
  context: Context,
  client: string,
  path: string,
): SourceSpec {
  const actual = join(context.root, ...path.split('/'));
  return {
    client,
    scope: 'project',
    displayPath: path,
    actualPath: actual,
    storage: 'checkout',
    checkoutSpecific: true,
    section: null,
  };
}

function addSpec(
  specs: SourceSpec[],
  seen: Set<string>,
  spec: SourceSpec,
): void {
  const key = [
    spec.client,
    spec.scope,
    spec.section ?? '',
    spec.projectKey ?? '',
    canonical(spec.actualPath),
  ].join('\0');
  if (seen.has(key)) return;
  seen.add(key);
  specs.push(spec);
}

function fileSpec(
  client: string,
  scope: Scope,
  displayPath: string,
  actualPath: string,
  section: string | null,
  projectKey?: string,
): SourceSpec {
  return {
    client,
    scope,
    displayPath,
    actualPath,
    storage: 'user',
    checkoutSpecific: scope !== 'user',
    section,
    projectKey,
  };
}

function claudeSpecs(context: Context): SourceSpec[] {
  const specs: SourceSpec[] = [];
  const seen = new Set<string>();
  const primary = projectSpec(context, 'claude', '.mcp.json');
  addSpec(specs, seen, primary);

  const userFiles: [string, string][] = [
    ['~/.claude.json', join(context.home, '.claude.json')],
  ];
  const configured = context.env.CLAUDE_CONFIG_DIR;
  if (nonEmpty(configured)) {
    userFiles.push([
      '$CLAUDE_CONFIG_DIR/.claude.json',
      join(resolve(configured), '.claude.json'),
    ]);
  }
  const rootKeys = rootKeysFor(context.root);
  for (const [display, actual] of userFiles) {
    const user = fileSpec('claude', 'user', display, actual, null);
    addSpec(specs, seen, user);
    for (const projectKey of rootKeys) {
      const local = fileSpec(
        'claude',
        'checkout-local',
        display,
        actual,
        'projects[<checkout>]',
        projectKey,
      );
      addSpec(specs, seen, local);
    }
  }
  return specs;
}

function codexSpecs(context: Context): SourceSpec[] {
  const specs: SourceSpec[] = [];
  const seen = new Set<string>();
  const project = projectSpec(context, 'codex', '.codex/config.toml');
  addSpec(specs, seen, project);
  const configured = context.env.CODEX_HOME;
  const [display, actual] = nonEmpty(configured)
    ? ['$CODEX_HOME/config.toml', join(resolve(configured), 'config.toml')]
    : ['~/.codex/config.toml', join(context.home, '.codex', 'config.toml')];
  const user = fileSpec('codex', 'user', display, actual, null);
  addSpec(specs, seen, user);
  return specs;
}

function opencodeSpecs(context: Context): SourceSpec[] {
  const specs: SourceSpec[] = [];
  const seen = new Set<string>();
  for (const path of OPENCODE_PROJECT_PATHS) {
    const project = projectSpec(context, 'opencode', path);
    addSpec(specs, seen, project);
  }
  const xdg = xdgBase(context);
  for (const suffix of ['opencode/opencode.json', 'opencode/opencode.jsonc']) {
    const user = fileSpec(
      'opencode',
      'user',
      `${xdg.display}/${suffix}`,
      join(xdg.actual, ...suffix.split('/')),
      null,
    );
    addSpec(specs, seen, user);
  }
  const configured = context.env.OPENCODE_CONFIG;
  if (nonEmpty(configured)) {
    const user = fileSpec(
      'opencode',
      'user',
      '$OPENCODE_CONFIG',
      resolve(configured),
      null,
    );
    addSpec(specs, seen, user);
  }
  return specs;
}

function antigravityT3Specs(context: Context): [SourceSpec[], string[]] {
  const specs: SourceSpec[] = [];
  const notes: string[] = [];
  const baseDisplay = '~/.t3/userdata/providers/antigravity';
  const baseActual = join(
    context.home,
    '.t3',
    'userdata',
    'providers',
    'antigravity',
  );
  let names: string[] = [];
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
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      notes.push(
        `Unable to inspect ${baseDisplay}: ${
          code === 'EACCES' || code === 'EPERM'
            ? 'permission denied'
            : 'inspection failed'
        }.`,
      );
    }
  }
  for (const [index, name] of names.entries()) {
    const redacted = names.length === 1 ? '<instance>' : `<instance-${index + 1}>`;
    const actual = join(
      baseActual,
      name,
      'config',
      'mcp_config.json',
    );
    const spec = fileSpec(
      'antigravity',
      'user',
      `${baseDisplay}/${redacted}/config/mcp_config.json`,
      actual,
      null,
    );
    specs.push(spec);
  }
  return [specs, notes];
}

function antigravitySpecs(context: Context): [SourceSpec[], string[]] {
  const specs: SourceSpec[] = [];
  const seen = new Set<string>();
  const project = projectSpec(context, 'antigravity', '.agents/mcp_config.json');
  addSpec(specs, seen, project);
  const [t3, notes] = antigravityT3Specs(context);
  for (const spec of t3) addSpec(specs, seen, spec);
  const user = fileSpec(
    'antigravity',
    'user',
    '~/.gemini/antigravity/mcp_config.json',
    join(context.home, '.gemini', 'antigravity', 'mcp_config.json'),
    null,
  );
  addSpec(specs, seen, user);
  return [specs, notes];
}

function rootKeysFor(root: string): string[] {
  const recordRoot = claudeProjectRecordRoot(root);
  const keys: string[] = [];
  const add = (key: string) => {
    if (!keys.includes(key)) keys.push(key);
  };
  // An ordinary checkout keeps the historical lexical-then-real probing.
  // A linked worktree probes only the main checkout's key and its real path.
  if (recordRoot === canonical(root)) add(resolve(root));
  add(recordRoot);
  add(canonical(recordRoot));
  return keys;
}

/** Every location a client's registrations may be read from, present or not. */
function candidateSpecs(client: string, context: Context): [SourceSpec[], string[]] {
  if (client === 'claude') return [claudeSpecs(context), []];
  if (client === 'codex') return [codexSpecs(context), []];
  if (client === 'opencode') return [opencodeSpecs(context), []];
  if (client === 'antigravity') return antigravitySpecs(context);
  return [[], []];
}

function specsForClient(client: string, context: Context): [SourceSpec[], string[]] {
  const [specs, notes] = candidateSpecs(client, context);
  return [specs.filter((spec) => isFile(spec.actualPath)), notes];
}

/**
 * Locations that exist but that the inventory skips because they are not
 * regular files. `sources` lists files only, so a report that must not call
 * them absent asks here. Paths are redacted like `sources`.
 */
export function uninspectedMcpSources(
  options: DiscoverOptions = {},
): Pick<DiscoverySource, 'client' | 'scope' | 'path'>[] {
  const env = options.env ?? process.env;
  const home = options.home ??
    (nonEmpty(env.HOME) ? env.HOME as string : homedir());
  const context: Context = { root: resolve(options.root ?? '.'), env, home };
  return CLIENT_ORDER.flatMap((client) =>
    candidateSpecs(client, context)[0]
      .filter((spec) => mcpPathState(spec.actualPath) === 'unreadable')
      .map((spec) => ({
        client: spec.client,
        scope: spec.scope,
        path: spec.displayPath,
      })),
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseDocument(
  client: string,
  text: string,
): { doc: unknown; diagnostics: string[] } {
  if (client === 'codex') {
    return { doc: tomlLoads(text), diagnostics: [] };
  }
  if (isEmptyClientConfigText(text)) {
    return {
      doc: {},
      diagnostics: [EMPTY_CLIENT_CONFIG_DIAGNOSTIC],
    };
  }
  let strictError: unknown = null;
  try {
    return { doc: pyJsonLoads(text), diagnostics: [] };
  } catch (error) {
    strictError = error;
  }
  try {
    return {
      doc: parseJsonc(text),
      diagnostics: ['not strict JSON; inspected with JSONC tolerance'],
    };
  } catch (error) {
    void error;
    throw strictError;
  }
}

function serversDocument(client: string, doc: unknown, spec: SourceSpec): {
  document: unknown;
  diagnostics: string[];
  sectionState: 'present' | 'absent' | 'unknown';
} {
  if (client === 'claude') {
    if (spec.scope !== 'project' && !isDict(doc)) {
      return { document: null, diagnostics: ['top-level JSON is not an object'], sectionState: 'unknown' };
    }
    if (spec.scope === 'user') {
      return {
        document: { mcpServers: dictGetOr(doc as Dict, 'mcpServers', {}) },
        diagnostics: [],
        sectionState: 'present',
      };
    }
    if (spec.scope === 'checkout-local') {
      const projects = dictGetOr(doc as Dict, 'projects', {});
      if (!isDict(projects)) {
        return { document: null, diagnostics: ["'projects' is not an object"], sectionState: 'unknown' };
      }
      const key = spec.projectKey as string;
      const record = dictGetOr(projects, key, undefined);
      if (record === undefined) {
        return { document: null, diagnostics: [], sectionState: 'absent' };
      }
      if (!isDict(record)) {
        return { document: null, diagnostics: ['the checkout project record is not an object'], sectionState: 'unknown' };
      }
      return {
        document: { mcpServers: dictGetOr(record, 'mcpServers', {}) },
        diagnostics: [],
        sectionState: 'present',
      };
    }
  }
  return { document: doc, diagnostics: [], sectionState: 'present' };
}

function inspectionOf(entry: InspectEntry): Inspection {
  if (entry.inspection === 'unknown') return 'unknown-inspection';
  if (entry.inspection === 'unsupported') return 'unsupported';
  return 'ok';
}

function ipv4Class(parts: number[]): 'private' | 'loopback' | 'link-local' | 'public' {
  const [a, b] = parts;
  if (a === 127) return 'loopback';
  if (a === 0 || a === 10 || (a === 100 && b >= 64 && b <= 127) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    return 'private';
  }
  if (a === 169 && b === 254) return 'link-local';
  return 'public';
}

function hostClass(hostname: string): EndpointReport['host_class'] {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';
  const ipv4 = host.split('.');
  if (
    ipv4.length === 4 &&
    ipv4.every((part) => /^[0-9]+$/.test(part) && Number(part) <= 255)
  ) {
    return ipv4Class(ipv4.map(Number));
  }
  if (host.includes(':')) {
    if (host === '::1') return 'loopback';
    if (host === '::') return 'private';
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mapped) {
      const high = Number.parseInt(mapped[1], 16);
      const low = Number.parseInt(mapped[2], 16);
      return ipv4Class([high >> 8, high & 255, low >> 8, low & 255]);
    }
    if (/^(fc|fd)[0-9a-f]/.test(host)) return 'private';
    if (/^fe[89ab][0-9a-f]/.test(host)) return 'link-local';
    return 'public';
  }
  if (!host.includes('.')) return 'private';
  if (
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.internal') ||
    host.endsWith('.home') ||
    host.endsWith('.corp') ||
    host.endsWith('.ts.net')
  ) {
    return 'private';
  }
  return 'public';
}

const DIAGNOSTIC_SCHEMES = new Set([
  'http',
  'https',
  'ws',
  'wss',
  'ftp',
  'ftps',
  'sse',
  'grpc',
  'grpcs',
]);

/** Safe scheme token for diagnostics; schemeless host:port and unknown schemes redact. */
export function redactedEndpointScheme(
  endpoint: string,
  scheme: string,
): string {
  const normalized = scheme.toLowerCase();
  if (
    normalized !== '' &&
    DIAGNOSTIC_SCHEMES.has(normalized) &&
    endpoint.toLowerCase().startsWith(`${normalized}://`)
  ) {
    return `'${normalized}'`;
  }
  return '<redacted>';
}

export function endpointReport(url: string | null): EndpointReport | null {
  if (typeof url !== 'string' || url === '') return null;
  try {
    const parts = pyUrlsplit(url);
    const hostname = parts.hostname;
    const port = parts.port;
    if (!parts.scheme || hostname === null || hostname === '') return null;
    const normalized = new URL(url).hostname.replace(/^\[|\]$/g, '');
    const classification = hostClass(normalized);
    return {
      scheme: ['http', 'https', 'ws', 'wss'].includes(parts.scheme) ? parts.scheme : null,
      host: null,
      host_class: classification,
      port,
      host_redacted: true,
      userinfo_redacted: parts.username !== null || parts.password !== null,
      path_redacted: parts.path !== '',
      query_redacted: parts.query !== '' || url.includes('?'),
      fragment_redacted: parts.fragment !== '' || url.includes('#'),
    };
  } catch {
    return null;
  }
}

/** Scheme + redacted or explicitly safe host rendering of an endpoint report. */
export function redactedEndpointUrl(
  endpoint: EndpointReport | null,
): string | null {
  if (endpoint === null) return null;
  if (endpoint.scheme === null) return '<redacted-url>';
  return `${endpoint.scheme}://${endpoint.host ?? '<redacted-host>'}${
    endpoint.port === null ? '' : `:${endpoint.port}`
  }`;
}

function redactExecutablePath(
  fullPath: string,
  command: string,
  context: Context,
): string {
  const normalized = resolve(fullPath);
  const dir = dirname(normalized);
  if (STANDARD_BIN_DIRS.has(dir)) return `${dir}/${command}`;
  const home = resolve(context.home);
  const root = resolve(context.root);
  const isFsRoot = dirname(root) === root;
  const inRoot =
    !isFsRoot && !insidePath(home, root) && insidePath(normalized, root);
  if (inRoot) {
    return `<project>/.../${command}`;
  }
  if (insidePath(normalized, home)) {
    const relDir = slashPath(relative(home, dir));
    if (STANDARD_HOME_BIN_DIRS.has(relDir)) return `~/${relDir}/${command}`;
    return `~/.../${command}`;
  }
  return `<PATH>/${command}`;
}

function executableAt(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const SAFE_EXECUTABLE_NAME =
  /^(?:[A-Za-z_][A-Za-z0-9_+-]*|[0-9]+[A-Za-z_][A-Za-z0-9_+-]*)(?:\.(?:exe|cmd|bat|sh|py|js|mjs|cjs|ts|bin|\d+))?$/i;

/** Redact one command executable token unless it is a simple bare name. */
export function redactCommandToken(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  return SAFE_EXECUTABLE_NAME.test(value) ? value : '<redacted-command>';
}

function commandReport(
  command: string[] | null,
  context: Context,
): CommandReport | null {
  if (command === null || command.length === 0) return null;
  const name = command[0];
  const base: Omit<CommandReport, 'resolution' | 'path'> = {
    name: '<redacted-command>',
    args: command.length - 1,
  };
  if (!/^[A-Za-z0-9_./+-]+$/.test(name) || name.startsWith('-')) {
    return { ...base, resolution: 'unknown-inspection', path: null };
  }
  if (name.includes('/')) {
    if (!isAbsolute(name)) {
      return { ...base, resolution: 'unknown-inspection', path: null };
    }
    base.name = basename(name);
    if (executableAt(name)) {
      return {
        ...base,
        resolution: 'resolved',
        path: redactExecutablePath(name, basename(name), context),
      };
    }
    return { ...base, resolution: 'missing', path: null };
  }
  base.name = name;
  const pathValue = context.env.PATH ?? '';
  const directories = pathValue.split(':').filter((part) => part.length > 0);
  for (const directory of directories) {
    const fullPath = join(resolve(directory), name);
    if (!executableAt(fullPath)) continue;
    return {
      ...base,
      resolution: 'resolved',
      path: redactExecutablePath(fullPath, name, context),
    };
  }
  return { ...base, resolution: 'missing', path: null };
}

function presence(names: Iterable<string>, env: Record<string, string | undefined>): EnvPresence[] {
  return [...names].sort().map((name) => ({
    name,
    present: Object.hasOwn(env, name) && env[name] !== undefined,
  }));
}

function safeNotes(notes: string[]): string[] {
  // Transport values are arbitrary configuration text, not metadata the
  // inventory may echo merely because they appeared in the wrong field.
  return notes.map((note) =>
    note.replace(
      /^transport 'type' .*? is not supported by (Claude project \.mcp\.json|OpenCode)/,
      "transport 'type' <redacted> is not supported by $1",
    ),
  );
}

function registrationBase(
  entry: InspectEntry,
  source: DiscoverySource,
  context: Context,
): Omit<RegistrationReport, 'shadowed' | 'shadowing'> {
  return {
    name: entry.name,
    client: source.client,
    scope: source.scope,
    source: source.id,
    transport: entry.transport,
    disabled:
      entry.enabled === null ? null : entry.enabled === false,
    inspection: inspectionOf(entry),
    endpoint: endpointReport(entry.url),
    command: commandReport(entry.command, context),
    env_names: [...entry.env_names].sort(),
    env_refs: presence(entry.env_refs, context.env),
    credential_names: presence(entry.credential_names, context.env),
    header_names: [...entry.header_names].sort(),
    literal_values: entry.inline_secrets,
    notes: safeNotes(entry.notes),
  };
}

function applyShadowing(registrations: RegistrationReport[]): void {
  const groups = new Map<string, RegistrationReport[]>();
  for (const registration of registrations) {
    const key = `${registration.client}\0${registration.name}`;
    const group = groups.get(key) ?? [];
    group.push(registration);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const scopes = group.map((entry) => entry.scope).sort();
    if (group.length === 1) {
      const entry = group[0];
      entry.shadowed = false;
      entry.shadowing = { state: 'none', group: scopes };
      continue;
    }
    const scopeCounts = new Map<string, number>();
    for (const entry of group) {
      scopeCounts.set(entry.scope, (scopeCounts.get(entry.scope) ?? 0) + 1);
    }
    const uniqueScopes = [...scopeCounts.keys()];
    let ordered: string[] | null = null;
    const client = group[0].client;
    if (client === 'claude') ordered = ['checkout-local', 'project', 'user'];
    if (ordered !== null && uniqueScopes.every((scope) => scopeCounts.get(scope) === 1)) {
      const best = ordered.find((scope) => scopeCounts.has(scope)) as string;
      for (const entry of group) {
        const effective = entry.scope === best;
        entry.shadowed = !effective;
        entry.shadowing = {
          state: effective ? 'effective' : 'shadowed',
          group: scopes,
        };
      }
    } else {
      for (const entry of group) {
        entry.shadowed = null;
        entry.shadowing = { state: 'overlap-unverified', group: scopes };
      }
    }
  }
}

function structuralUnknown(diagnostics: string[]): boolean {
  return diagnostics.some(
    (diagnostic) =>
      diagnostic.startsWith('top-level') ||
      diagnostic.includes('is not an object') ||
      diagnostic.includes('is not a table'),
  );
}

function inspectSource(
  spec: SourceSpec,
  id: string,
  context: Context,
): {
  source: DiscoverySource | null;
  entries: [InspectEntry, DiscoverySource][];
  notes: string[];
} {
  const base: DiscoverySource = {
    id,
    client: spec.client,
    scope: spec.scope,
    path: spec.displayPath,
    storage: spec.storage,
    checkout_specific: spec.checkoutSpecific,
    section: spec.section,
    inspection: 'ok',
    diagnostics: [],
  };
  let text: string;
  try {
    text = readText(spec.actualPath);
  } catch {
    base.inspection = 'unknown-inspection';
    // OS error strings embed the raw path; the redacted source path above is
    // the only location information safe to emit.
    base.diagnostics.push('configuration could not be read');
    return { source: base, entries: [], notes: [] };
  }
  let doc: unknown;
  try {
    const parsed = parseDocument(spec.client, text);
    doc = parsed.doc;
    base.diagnostics.push(...parsed.diagnostics);
  } catch (error) {
    base.inspection = 'unknown-inspection';
    base.diagnostics.push(`configuration could not be parsed: ${errorText(error)}`);
    return { source: base, entries: [], notes: [] };
  }
  const selected = serversDocument(spec.client, doc, spec);
  base.diagnostics.push(...selected.diagnostics);
  if (selected.sectionState === 'absent') {
    return { source: null, entries: [], notes: [] };
  }
  if (selected.sectionState === 'unknown') {
    base.inspection = 'unknown-inspection';
    return { source: base, entries: [], notes: [] };
  }
  let entries: Map<string, InspectEntry>;
  let diagnostics: string[] = [];
  try {
    [entries, diagnostics] = inspectRegistrationDocument(
      spec.client,
      selected.document,
    );
  } catch (error) {
    base.inspection = 'unknown-inspection';
    base.diagnostics.push(`registrations could not be inspected: ${errorText(error)}`);
    return { source: base, entries: [], notes: [] };
  }
  base.diagnostics.push(...diagnostics);
  if (structuralUnknown(diagnostics) && entries.size === 0) {
    base.inspection = 'unknown-inspection';
  }
  const pairs: [InspectEntry, DiscoverySource][] = [];
  for (const entry of entries.values()) pairs.push([entry, base]);
  return { source: base, entries: pairs, notes: [] };
}

function machineDescriptor(
  env: Record<string, string | undefined>,
  executables: Iterable<string>,
  registrations: RegistrationReport[],
): MachineDescriptor {
  return {
    name: 'discovered-machine',
    env: Object.keys(env)
      .filter((name) => env[name] !== undefined)
      .sort(),
    executables: [...new Set([...executables].map((name) => basename(name)))].sort(),
    local_config_refs: Object.fromEntries(
      registrations.flatMap((entry, index) =>
        entry.transport === 'remote'
          ? [[`discovered-endpoint-${index + 1}`, {
              client: entry.client,
              registration: entry.name,
              source: entry.source,
            }]]
          : [],
      ),
    ),
    registrations: {},
  };
}

/** Inventory registrations and machine facts without changing anything. */
export function discoverMcpRegistrations(
  options: DiscoverOptions = {},
): McpDiscoveryReport {
  const env = options.env ?? process.env;
  const home = options.home ??
    (nonEmpty(env.HOME) ? env.HOME as string : homedir());
  const root = resolve(options.root ?? '.');
  const context: Context = { root, env, home };
  const harness = detectHarnesses({
    root,
    platform: options.platform,
    env,
    home,
  });
  const clients = CLIENT_ORDER.filter((client) =>
    harness.harnesses.some(
      (entry) =>
        entry.id === client &&
        entry.support === 'supported' &&
        entry.presence === 'detected',
    ),
  );
  const notes = [...harness.notes];
  if (harness.platform.status === 'unknown-inspection') {
    notes.push(
      'Registration inventory is unknown-inspection because harness detection does not inspect this platform.',
    );
  }
  const sourceSpecs: SourceSpec[] = [];
  for (const client of clients) {
    const [specs, clientNotes] = specsForClient(client, context);
    sourceSpecs.push(...specs);
    notes.push(...clientNotes);
  }
  const sources: DiscoverySource[] = [];
  const collected: [InspectEntry, DiscoverySource][] = [];
  for (const [index, spec] of sourceSpecs.entries()) {
    const inspected = inspectSource(spec, `source-${index + 1}`, context);
    if (inspected.source !== null) sources.push(inspected.source);
    collected.push(...inspected.entries);
    notes.push(...inspected.notes);
  }
  const registrations: RegistrationReport[] = collected.map(([entry, source]) => {
    const base = registrationBase(entry, source, context);
    return {
      ...base,
      shadowed: false,
      shadowing: { state: 'none' as const, group: [base.scope] },
    };
  });
  registrations.sort((left, right) =>
    [
      left.client,
      left.name,
      left.scope,
      left.source,
    ].join('\0').localeCompare(
      [right.client, right.name, right.scope, right.source].join('\0'),
    ),
  );
  applyShadowing(registrations);
  const executables = registrations
    .filter((entry) => entry.command?.resolution === 'resolved')
    .map((entry) => (entry.command as CommandReport).name);
  return {
    kind: DISCOVERY_REPORT_KIND,
    version: DISCOVERY_REPORT_VERSION,
    clients: [...clients],
    harness_detection: harness,
    sources,
    registrations,
    machine: machineDescriptor(env, executables, registrations),
    notes,
  };
}

function endpointText(endpoint: EndpointReport | null): string {
  if (endpoint === null) return 'endpoint=none';
  const host = endpoint.host ?? '<redacted-host>';
  const port = endpoint.port === null ? '' : `:${endpoint.port}`;
  return `endpoint=${endpoint.scheme}://${host}${port} (${endpoint.host_class})`;
}

function commandText(command: CommandReport | null): string {
  if (command === null) return 'command=none';
  const path = command.path === null ? '' : ` at ${command.path}`;
  return `command=${command.name} (${command.resolution}${path}, ${command.args} args redacted)`;
}

function envText(values: EnvPresence[]): string {
  if (values.length === 0) return 'env-refs=none';
  return `env-refs=${values.map((entry) => `${entry.name}:${entry.present ? 'set' : 'missing'}`).join(',')}`;
}

/** Deterministic human-readable rendering of the redacted report. */
export function formatDiscoverySummary(report: McpDiscoveryReport): string {
  const lines = [
    `MCP discovery report v${report.version}`,
    `Clients inspected: ${report.clients.length ? report.clients.join(', ') : 'none'}`,
    `Configuration sources: ${report.sources.length} (${report.sources.filter((source) => source.inspection === 'unknown-inspection').length} unknown-inspection)`,
    `Registrations: ${report.registrations.length}`,
  ];
  for (const registration of report.registrations) {
    const shadow = registration.shadowing.state === 'none'
      ? ''
      : ` shadowing=${registration.shadowing.state}`;
    const disabled = registration.disabled === null
      ? 'unspecified'
      : String(registration.disabled);
    lines.push(
      `  ${registration.name} [${registration.client}/${registration.scope}] ` +
        `transport=${registration.transport ?? 'unknown'} disabled=${disabled} ` +
        `inspection=${registration.inspection}${shadow}`,
    );
    lines.push(`    ${endpointText(registration.endpoint)}`);
    lines.push(`    ${commandText(registration.command)}`);
    lines.push(`    ${envText(registration.env_refs)}`);
    if (registration.credential_names.length) {
      lines.push(`    credential-names=${registration.credential_names.map((entry) => `${entry.name}:${entry.present ? 'set' : 'missing'}`).join(',')}`);
    }
    if (registration.literal_values) {
      lines.push(`    literal env/header values: ${registration.literal_values} (redacted)`);
    }
    for (const note of registration.notes) lines.push(`    note: ${note}`);
  }
  const unknownSources = report.sources.filter(
    (source) => source.inspection === 'unknown-inspection',
  );
  if (unknownSources.length) {
    lines.push('', 'Unknown-inspection sources:');
    for (const source of unknownSources) {
      lines.push(`  ${source.client}/${source.scope}: ${source.path}`);
      for (const diagnostic of source.diagnostics) {
        lines.push(`    ${diagnostic}`);
      }
    }
  }
  lines.push(
    '',
    `Machine descriptor: ${report.machine.env.length} environment names, ${report.machine.executables.length} executables`,
  );
  if (report.notes.length) {
    lines.push('', 'Notes:');
    for (const note of report.notes) lines.push(`  ${note}`);
  }
  return `${lines.join('\n')}\n`;
}

const DISCOVER_USAGE =
  'usage: mcp_discover.ts [-h] [--root ROOT] [--format {json,summary,machine}]\n';
const DISCOVER_HELP =
  `${DISCOVER_USAGE}\n` +
  'Inventory MCP registrations read-only and print a redacted report.\n' +
  'The machine format prints only the generated check --machine descriptor.\n\n' +
  'options:\n' +
  '  -h, --help                    show this help message and exit\n' +
  '  --root ROOT                   project checkout root (default: .)\n' +
  '  --format {json,summary,machine}\n' +
  '                                output format (default: json)\n';

function cliError(message: string): number {
  process.stderr.write(
    `${DISCOVER_USAGE}mcp_discover.ts: error: ${message}\n`,
  );
  return 2;
}

/** Standalone read-only CLI; exit 0 on success and 2 on usage errors. */
export function main(argv: string[] = process.argv.slice(2)): number {
  let root = '.';
  let format = 'json';
  let index = 0;
  while (index < argv.length) {
    let arg = argv[index];
    index += 1;
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(DISCOVER_HELP);
      return 0;
    }
    let value: string | undefined;
    if (arg === '--root' || arg === '--format') {
      value = argv[index];
      if (value === undefined) {
        return cliError(`argument ${arg}: expected one argument`);
      }
      index += 1;
    } else if (arg.startsWith('--root=')) {
      value = arg.slice('--root='.length);
      arg = '--root';
    } else if (arg.startsWith('--format=')) {
      value = arg.slice('--format='.length);
      arg = '--format';
    } else {
      return cliError(`unrecognized arguments: ${arg}`);
    }
    if (arg === '--root') root = value;
    else format = value;
  }
  if (format !== 'json' && format !== 'summary' && format !== 'machine') {
    return cliError(
      `argument --format: invalid choice: '${format}' (choose from json, summary, machine)`,
    );
  }
  const report = discoverMcpRegistrations({ root });
  if (format === 'json') process.stdout.write(`${pyJson(report, 2)}\n`);
  else if (format === 'machine') process.stdout.write(`${pyJson(report.machine, 2)}\n`);
  else process.stdout.write(formatDiscoverySummary(report));
  return 0;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  process.exitCode = main();
}
