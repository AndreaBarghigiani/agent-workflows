/**
 * Deterministic offline T3 Code target support for `mcp_configure`.
 *
 * T3 configuration is agent-led: this module never calls T3 tools, opens a
 * socket, reads `~/.t3/userdata/settings.json`, or writes MCP configuration.
 * It evaluates two explicit review inputs instead:
 *
 * - a T3 state capture recorded by the agent from `t3_mcp_servers_read` for
 *   both environment and project scopes, plus the environment/project/
 *   checkout identity and access evidence the agent established; and
 * - a checkout MCP registration inventory, normally the redacted report
 *   produced by `mcp_configure discover`.
 *
 * Output is redacted. Credential values, opaque stored values, endpoint
 * hosts, URL paths and stdio arguments from captured state are never emitted.
 * Digests are canonical recursive object-key-normalized SHA-256 digests:
 * object member order is normalized while array order and exact reference
 * strings remain significant.
 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import * as mcpRequirements from './mcp_requirements.ts';
import {
  endpointReport,
  redactedEndpointScheme,
  redactedEndpointUrl,
  redactCommandToken,
  SIMPLE_CLI_FLAG,
} from './mcp_discover.ts';
import { jsonDumpsSorted } from './memory_connections.ts';
import { ValueError } from './lib/pyerrors.ts';
import { pyRepr, pyStrRepr } from './lib/pyrepr.ts';
import { pyUrlsplit } from './lib/pyurl.ts';
import {
  emptySelections,
  validateSelections,
  type McpSelections,
  type PersonalServiceSelection,
} from './mcp_selections.ts';

type Dict = Record<string, unknown> | Map<string, unknown>;

type ScopeName = 'project' | 'environment';

interface T3Translation {
  entry: Dict | null;
  redactedEntry: Dict | null;
  diagnostics: string[];
  prerequisites: string[];
  untranslated: string[];
  credentialNames: string[];
  unresolvedCredentials: string[];
  localConfigRef: string | null;
  commandRef: string | null;
  machineLocal: boolean;
  transport: string | null;
  command: string[] | null;
}

interface InventoryAssessment {
  raw: unknown;
  registrations: Dict[];
  unreliable: string[];
}

interface EffectiveRegistration {
  entry: unknown;
  source: 'project' | 'environment-inherited' | 'environment' | null;
  ambiguity: string[];
}

const PLAN_KIND = 'mcp-configure-plan';
const PLAN_VERSION = 1;
const T3_STATE_KIND = 't3-mcp-state';
const T3_STATE_VERSION = 1;
const REGISTRATION_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const ENV_VAR = /^[A-Z][A-Z0-9_]*$/;
const ENV_REFERENCE = /^\$\{([A-Z][A-Z0-9_]*)\}$/;
const INVENTORY_CLIENTS = new Set(['claude', 'codex', 'opencode', 'antigravity']);
const CHECKOUT_SCOPES = new Set(['project', 'checkout-local']);
const INVENTORY_SCOPES = new Set([...CHECKOUT_SCOPES, 'user']);
const WRITE_RESOLUTIONS = new Set(['add', 'replace', 'reenable']);
const ALL_RESOLUTIONS = new Set(['keep', ...WRITE_RESOLUTIONS]);

function isDict(value: unknown): value is Dict {
  return (
    value instanceof Map ||
    (value !== null && typeof value === 'object' && !Array.isArray(value))
  );
}

function dictHas(mapping: Dict, key: string): boolean {
  return mapping instanceof Map
    ? mapping.has(key)
    : Object.hasOwn(mapping, key);
}

function dictGet(mapping: Dict, key: string): unknown {
  return mapping instanceof Map ? mapping.get(key) : mapping[key];
}

function dictGetOr(mapping: Dict, key: string, fallback: unknown): unknown {
  return dictHas(mapping, key) ? dictGet(mapping, key) : fallback;
}

function dictSet(mapping: Dict, key: string, value: unknown): void {
  if (mapping instanceof Map) mapping.set(key, value);
  else mapping[key] = value;
}

function dictDel(mapping: Dict, key: string): void {
  if (mapping instanceof Map) mapping.delete(key);
  else delete mapping[key];
}

function dictKeys(mapping: Dict): string[] {
  return mapping instanceof Map ? [...mapping.keys()] : Object.keys(mapping);
}

function dictItems(mapping: Dict): [string, unknown][] {
  return mapping instanceof Map
    ? [...mapping.entries()]
    : Object.keys(mapping).map((key) => [key, mapping[key]]);
}

function compareCodePoints(a: string, b: string): number {
  const left = a[Symbol.iterator]();
  const right = b[Symbol.iterator]();
  for (;;) {
    const l = left.next();
    const r = right.next();
    if (l.done) return r.done ? 0 : -1;
    if (r.done) return 1;
    if (l.value !== r.value) {
      return (l.value.codePointAt(0) ?? 0) - (r.value.codePointAt(0) ?? 0);
    }
  }
}

function sortedStrings(values: Iterable<string>): string[] {
  return [...values].sort(compareCodePoints);
}

function deepCopy(value: unknown): unknown {
  if (value instanceof Map) {
    return new Map(
      [...value.entries()].map(([key, member]) => [key, deepCopy(member)]),
    );
  }
  if (Array.isArray(value)) return value.map(deepCopy);
  if (isDict(value)) {
    const copy: Record<string, unknown> = {};
    for (const [key, member] of dictItems(value)) copy[key] = deepCopy(member);
    return copy;
  }
  return value;
}


/** Validate the optional machine-local selections input; absence means empty. */
function machineSelectionsOf(raw: unknown): McpSelections {
  if (raw === undefined) return emptySelections();
  return validateSelections(raw);
}

/** Convert a validated T3 personal selection into the internal service shape. */
function personalT3Service(id: string, selection: PersonalServiceSelection): Dict {
  const connection = new Map<string, unknown>();
  if (selection.type === 'stdio') {
    connection.set('type', 'stdio');
    connection.set('command', [
      ...selection.command,
      ...(selection.clients.t3?.args ?? []),
    ]);
  } else {
    connection.set('type', 'remote');
    connection.set('url', selection.url);
    if (selection.auth !== undefined) {
      const auth = new Map<string, unknown>([['mechanism', selection.auth.mechanism]]);
      if (selection.auth.mechanism === 'api-key') {
        auth.set('credential_ref', selection.auth.credential_ref);
      }
      connection.set('auth', auth);
    }
  }
  return new Map<string, unknown>([
    ['id', id],
    ['layer', 'personal'],
    ['connection', connection],
  ]);
}

function personalT3Services(selections: McpSelections): Dict[] {
  const out: Dict[] = [];
  for (const id of Object.keys(selections.personal).sort()) {
    const selection = selections.personal[id];
    if (selection.clients.t3 !== undefined) out.push(personalT3Service(id, selection));
  }
  return out;
}

/** Manifest services win same-id collisions; personal services stay separate evidence. */
function combinedServices(
  manifestServices: Dict[],
  selections: McpSelections,
): [Dict[], string[]] {
  const byId = new Map<string, Dict>();
  for (const service of manifestServices) byId.set(dictGet(service, 'id') as string, service);
  const diagnostics: string[] = [];
  for (const service of personalT3Services(selections)) {
    const id = dictGet(service, 'id') as string;
    if (byId.has(id)) {
      diagnostics.push(
        `machine-local personal service ${pyStrRepr(id)} collides with a declared manifest service; the manifest service is used`,
      );
    } else {
      byId.set(id, service);
    }
  }
  return [[...byId.values()], diagnostics];
}

function personalSummary(
  selections: McpSelections,
  diagnostics: string[] = [],
): Dict {
  const entries: Dict[] = [];
  for (const service of personalT3Services(selections)) {
    const id = dictGet(service, 'id') as string;
    const selection = selections.personal[id];
    entries.push(new Map<string, unknown>([
      ['service', id],
      ['type', selection.type],
      ['args_count', selection.clients.t3?.args.length ?? 0],
      ['layer', 'personal'],
    ]));
  }
  return new Map<string, unknown>([
    ['entries', entries],
    ['diagnostics', diagnostics],
    ['note', 'machine-local personal selections are planned for T3 only as redacted agent-led actions; no checkout client files are written'],
  ]);
}

function redactPersonalEntry(entry: Dict | null, service: Dict): Dict | null {
  if (entry === null || dictGet(service, 'layer') !== 'personal') return entry;
  const redacted = deepCopy(entry) as Dict;
  const id = dictGet(service, 'id') as string;
  const placeholder = `<personal:${id}:redacted>`;
  if (typeof dictGet(redacted, 'url') === 'string') dictSet(redacted, 'url', placeholder);
  if (typeof dictGet(redacted, 'command') === 'string') {
    dictSet(redacted, 'command', placeholder);
    dictSet(redacted, 'args', []);
  }
  return redacted;
}

/** Canonical JSON used by every T3 digest: sorted object keys, stable arrays. */
export function canonicalJson(value: unknown): string {
  return jsonDumpsSorted(value);
}

/** Canonical recursive object-key-normalized SHA-256 digest. */
export function canonicalDigest(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')}`;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

const REDACTED_SOURCE_PATHS = new Map<string, Set<string>>([
  ['claude', new Set([
    '.mcp.json',
    '~/.claude.json',
    '$CLAUDE_CONFIG_DIR/.claude.json',
  ])],
  ['codex', new Set([
    '.codex/config.toml',
    '~/.codex/config.toml',
    '$CODEX_HOME/config.toml',
  ])],
  ['opencode', new Set([
    'opencode.json',
    'opencode.jsonc',
    '.opencode/opencode.json',
    '.opencode/opencode.jsonc',
    '~/.config/opencode/opencode.json',
    '~/.config/opencode/opencode.jsonc',
    '$XDG_CONFIG_HOME/opencode/opencode.json',
    '$XDG_CONFIG_HOME/opencode/opencode.jsonc',
    '$OPENCODE_CONFIG',
  ])],
  ['antigravity', new Set([
    '.agents/mcp_config.json',
    '~/.gemini/antigravity/mcp_config.json',
  ])],
]);
const T3_ANTIGRAVITY_SOURCE =
  /^~\/\.t3\/userdata\/providers\/antigravity\/<instance(?:-[0-9]+)?>\/config\/mcp_config\.json$/;

function inventorySourceLabel(rawSource: Dict, index: number): string {
  const rawClient = dictGet(rawSource, 'client');
  const client =
    nonEmptyString(rawClient) && INVENTORY_CLIENTS.has(rawClient)
      ? rawClient
      : null;
  const rawId = dictGet(rawSource, 'id');
  const fallback =
    nonEmptyString(rawId) && /^source-[0-9]+$/.test(rawId)
      ? rawId
      : `source at index ${index}`;
  if (client === null) return fallback;
  const rawScope = dictGet(rawSource, 'scope');
  const owner =
    nonEmptyString(rawScope) && INVENTORY_SCOPES.has(rawScope)
      ? `${client} ${rawScope}`
      : client;
  const rawPath = dictGet(rawSource, 'path');
  const redacted =
    nonEmptyString(rawPath) &&
    (
      REDACTED_SOURCE_PATHS.get(client)?.has(rawPath) === true ||
      (client === 'antigravity' && T3_ANTIGRAVITY_SOURCE.test(rawPath))
    )
      ? rawPath
      : null;
  return redacted === null
    ? `${owner} source with a missing or untrusted path`
    : `${owner} source at ${redacted}`;
}

function errorPrefix(what: string): string {
  return `invalid ${what}`;
}

function requireDict(value: unknown, what: string): Dict {
  if (!isDict(value)) throw new ValueError(`${errorPrefix(what)}: expected an object`);
  return value;
}

function requireServers(scope: unknown, what: string): Dict {
  const scopeObject = requireDict(scope, what);
  const servers = dictGet(scopeObject, 'servers');
  if (!isDict(servers)) {
    throw new ValueError(
      `${errorPrefix(what)}: missing object 'servers'; unreadable or absent ` +
        'scope state is never guessed',
    );
  }
  return servers;
}

/**
 * Validate and return the explicit T3 state capture. The helper validates
 * attestations as data; only the live agent can establish them. No missing
 * scope, project, environment or checkout binding is inferred.
 */
export function validateT3State(raw: unknown, root?: string): Dict {
  const state = requireDict(raw, 'T3 state input');
  if (
    dictGet(state, 'kind') !== T3_STATE_KIND ||
    dictGet(state, 'version') !== 1 &&
    dictGet(state, 'version') !== 1n
  ) {
    throw new ValueError(
      `${errorPrefix('T3 state input')}: expected kind '${T3_STATE_KIND}' version 1`,
    );
  }
  const identity = requireDict(dictGet(state, 'identity'), 'T3 state identity');
  for (const field of ['environment_id', 'project_id', 'checkout']) {
    if (!nonEmptyString(dictGet(identity, field))) {
      throw new ValueError(
        `${errorPrefix('T3 state identity')}: missing non-empty '${field}'`,
      );
    }
  }
  if (dictGet(identity, 'environment_verified') !== true) {
    throw new ValueError(
      `${errorPrefix('T3 state identity')}: 'environment_verified' must be true; ` +
        'the recording agent must establish the target environment before planning',
    );
  }
  if (dictGet(identity, 'project_registered') !== true) {
    throw new ValueError(
      `${errorPrefix('T3 state identity')}: 'project_registered' must be true; ` +
        'the checkout must resolve to a registered T3 project',
    );
  }
  if (!isDict(dictGet(state, 'access'))) {
    throw new ValueError(
      `${errorPrefix('T3 state input')}: missing object 'access'; access ` +
        'evidence is part of the reviewed baseline',
    );
  }
  if (root !== undefined) {
    const recorded = canonicalPath(dictGet(identity, 'checkout') as string);
    const actual = canonicalPath(root);
    if (recorded !== actual) {
      throw new ValueError(
        `${errorPrefix('T3 state identity')}: recorded checkout does not match ` +
          'the selected root; refusing to guess a project binding',
      );
    }
  }
  const scopes = requireDict(dictGet(state, 'scopes'), 'T3 state scopes');
  requireServers(dictGet(scopes, 'project'), "T3 project scope");
  requireServers(dictGet(scopes, 'environment'), "T3 environment scope");
  return state;
}

export function t3Identity(state: Dict): Dict {
  return requireDict(dictGet(state, 'identity'), 'T3 state identity');
}

export function t3ScopeServers(state: Dict, scope: ScopeName): Dict {
  const scopes = requireDict(dictGet(state, 'scopes'), 'T3 state scopes');
  return requireServers(dictGet(scopes, scope), `T3 ${scope} scope`);
}

/** Validate the explicit checkout inventory input. */
export function validateT3Inventory(raw: unknown): InventoryAssessment {
  const inventory = requireDict(raw, 'T3 inventory input');
  if (
    dictHas(inventory, 'kind') &&
    dictGet(inventory, 'kind') !== 'mcp-discovery'
  ) {
    throw new ValueError(
      `${errorPrefix('T3 inventory input')}: expected an mcp-discovery report ` +
        'or its registrations-only fixture equivalent',
    );
  }
  if (
    dictHas(inventory, 'version') &&
    dictGet(inventory, 'version') !== 1 &&
    dictGet(inventory, 'version') !== 1n
  ) {
    throw new ValueError(
      `${errorPrefix('T3 inventory input')}: expected inventory version 1`,
    );
  }
  const registrationsValue = dictGet(inventory, 'registrations');
  if (!Array.isArray(registrationsValue)) {
    throw new ValueError(
      `${errorPrefix('T3 inventory input')}: missing list 'registrations'; ` +
        'missing inventory evidence is never guessed',
    );
  }
  const unreliable: string[] = [];
  const registrations: Dict[] = [];
  for (const [index, rawRegistration] of registrationsValue.entries()) {
    const where = `inventory registration at index ${index}`;
    const registration = requireDict(rawRegistration, where);
    const name = dictGet(registration, 'name');
    const client = dictGet(registration, 'client');
    const scope = dictGet(registration, 'scope');
    if (
      !nonEmptyString(name) ||
      !nonEmptyString(client) ||
      !INVENTORY_CLIENTS.has(client) ||
      !nonEmptyString(scope)
    ) {
      throw new ValueError(
        `${errorPrefix('T3 inventory input')}: ${where} needs non-empty ` +
          'name, supported client and scope',
      );
    }
    const inspection = dictGetOr(registration, 'inspection', null);
    if (inspection !== 'ok') {
      unreliable.push(
        `${client} registration ${pyStrRepr(name)} in scope ${scope} has ` +
          `inspection ${pyRepr(inspection ?? 'missing')}`,
      );
    }
    registrations.push(registration);
  }
  const sources = dictGetOr(inventory, 'sources', []);
  if (Array.isArray(sources)) {
    for (const [index, rawSource] of sources.entries()) {
      if (!isDict(rawSource)) {
        unreliable.push(`inventory source at index ${index} is not an object`);
        continue;
      }
      if (dictGet(rawSource, 'inspection') !== 'ok') {
        unreliable.push(
          `inventory ${inventorySourceLabel(rawSource, index)} ` +
            'is unreadable or unknown-inspection',
        );
      }
    }
  }
  return { raw, registrations, unreliable };
}

function mappingName(mapping: unknown, serviceId: string): string {
  let name = serviceId;
  if (isDict(mapping)) {
    const perService = dictGetOr(mapping, serviceId, null);
    if (isDict(perService)) {
      const selected = dictGetOr(perService, 't3', null);
      if (selected !== null && selected !== undefined) name = selected as string;
    }
  }
  if (typeof name !== 'string' || !REGISTRATION_NAME.test(name) || name.includes('__')) {
    throw new ValueError(
      `mapping for ${pyRepr(serviceId)} on t3 names unsupported registration ${pyRepr(name)}`,
    );
  }
  return name;
}

function localRefs(machine: Dict): Dict | null {
  const refs = dictGetOr(machine, 'local_config_refs', null);
  return isDict(refs) ? refs : null;
}

function localDetails(machine: Dict, ref: unknown): Dict | null {
  if (!nonEmptyString(ref)) return null;
  const refs = localRefs(machine);
  if (refs === null || !dictHas(refs, ref)) return null;
  const details = dictGet(refs, ref);
  return isDict(details) ? details : null;
}

function serviceLocalConfigRef(service: Dict): string | null {
  const connection = dictGetOr(service, 'connection', null);
  if (!isDict(connection) || dictGet(connection, 'type') !== 'remote') return null;
  if (typeof dictGet(connection, 'url') === 'string') return null;
  const ref = dictGet(connection, 'local_config_ref');
  return typeof ref === 'string' && ref ? ref : null;
}

function serviceCommandRef(service: Dict): string | null {
  const connection = dictGetOr(service, 'connection', null);
  if (!isDict(connection) || dictGet(connection, 'type') !== 'stdio') return null;
  const ref = dictGet(connection, 'command_ref');
  return typeof ref === 'string' && ref ? ref : null;
}

function serviceEndpoint(service: Dict, machine: Dict): unknown {
  const connection = dictGetOr(service, 'connection', null);
  if (!isDict(connection) || dictGet(connection, 'type') !== 'remote') return null;
  if (typeof dictGet(connection, 'url') === 'string') return dictGet(connection, 'url');
  const details = localDetails(machine, dictGet(connection, 'local_config_ref'));
  return details === null ? null : dictGet(details, 'endpoint');
}

function serviceCommand(service: Dict, machine: Dict): string[] | null {
  const connection = dictGetOr(service, 'connection', null);
  if (!isDict(connection) || dictGet(connection, 'type') !== 'stdio') return null;
  const direct = dictGet(connection, 'command');
  if (
    dictGet(service, 'layer') === 'personal' &&
    Array.isArray(direct) &&
    direct.length > 0 &&
    direct.every((part) => typeof part === 'string' && part !== '')
  ) {
    return [...direct] as string[];
  }
  const details = localDetails(machine, dictGet(connection, 'command_ref'));
  if (details === null) return null;
  const command = dictGet(details, 'command');
  if (typeof command === 'string' && command) return [command];
  if (
    Array.isArray(command) &&
    command.length > 0 &&
    command.every((part) => typeof part === 'string')
  ) {
    return [...command] as string[];
  }
  return null;
}

function declaredCredentials(service: Dict): string[] {
  const refs = dictGetOr(service, 'credential_refs', []);
  const names = new Set<string>(
    Array.isArray(refs) ? refs.filter((ref) => typeof ref === 'string') as string[] : [],
  );
  const connection = dictGetOr(service, 'connection', null);
  const auth = isDict(connection) ? dictGetOr(connection, 'auth', null) : null;
  if (
    isDict(auth) &&
    dictGet(auth, 'mechanism') === 'api-key' &&
    typeof dictGet(auth, 'credential_ref') === 'string'
  ) {
    names.add(dictGet(auth, 'credential_ref') as string);
  }
  return sortedStrings(names);
}

function commandHasMachinePath(command: readonly string[]): boolean {
  return command.some(
    (part) =>
      isAbsolute(part) ||
      part.startsWith('~') ||
      part.includes('/') ||
      part.includes('\\') ||
      part.includes('://'),
  );
}

function credentialLikeArgs(command: readonly string[]): string[] {
  const problems: string[] = [];
  for (const [index, token] of command.entries()) {
    if (index === 0) continue;
    const flag = token.split('=', 1)[0];
    if (
      flag.startsWith('-') &&
      /token|key|secret|password|passwd|credential|auth|api/i.test(flag.replace(/^-+/, ''))
    ) {
      const label = SIMPLE_CLI_FLAG.test(flag)
        ? `command argument ${flag}`
        : `command argument at position ${index}`;
      problems.push(
        `${label} looks credential-bearing; use environment-variable ` +
          'references instead of literal credential arguments',
      );
    }
  }
  return problems;
}

function missingExecutable(command: string[] | null, machine: Dict): boolean {
  if (command === null || !dictHas(machine, 'executables')) return false;
  const executables = new Set(
    (dictGetOr(machine, 'executables', []) as Iterable<string>) ?? [],
  );
  const executable = command[0];
  const base = executable.split(/[\\/]/).pop() ?? executable;
  return !executables.has(executable) && !executables.has(base);
}

function redactPlannedEntry(
  entry: Dict | null,
  localConfigRef: string | null,
  commandRef: string | null,
  command: string[] | null,
): Dict | null {
  if (entry === null) return null;
  const redacted = deepCopy(entry) as Dict;
  if (localConfigRef !== null) {
    dictSet(redacted, 'url', `<local_config_ref:${localConfigRef}>`);
  }
  if (
    commandRef !== null &&
    command !== null &&
    (commandHasMachinePath(command) ||
      command.length > 1 ||
      redactCommandToken(command[0]) !== command[0])
  ) {
    dictSet(redacted, 'command', `<command_ref:${commandRef}>`);
    dictSet(redacted, 'args', []);
  }
  return redacted;
}

/** Translate one manifest service into the exact T3 entry shape. */
export function translateT3(service: Dict, machine: Dict): T3Translation {
  const diagnostics: string[] = [];
  const prerequisites: string[] = [];
  const untranslated: string[] = [];
  const unresolvedCredentials: string[] = [];
  const connection = dictGetOr(service, 'connection', null);
  const auth = isDict(connection) ? dictGetOr(connection, 'auth', null) : null;
  const declared = declaredCredentials(service);
  const localConfigRef = serviceLocalConfigRef(service);
  const commandRef = serviceCommandRef(service);
  const machineLocal = localConfigRef !== null || commandRef !== null;
  let credential: string | null = null;
  if (
    isDict(auth) &&
    dictGet(auth, 'mechanism') === 'api-key' &&
    typeof dictGet(auth, 'credential_ref') === 'string'
  ) {
    credential = dictGet(auth, 'credential_ref') as string;
  }
  if (!isDict(connection) || !nonEmptyString(dictGet(connection, 'type'))) {
    return {
      entry: null,
      redactedEntry: null,
      diagnostics: [
        'the service declares no portable or machine-resolved connection; nothing is translated',
      ],
      prerequisites,
      untranslated,
      credentialNames: declared,
      unresolvedCredentials,
      localConfigRef,
      commandRef,
      machineLocal,
      transport: null,
      command: null,
    };
  }

  if (dictGet(connection, 'type') === 'remote') {
    const endpoint = serviceEndpoint(service, machine);
    const details = localDetails(
      machine,
      dictGet(connection, 'local_config_ref'),
    );
    if (credential === null && details !== null && dictHas(details, 'bearer_token_env')) {
      const bearer = dictGet(details, 'bearer_token_env');
      if (typeof bearer === 'string' && ENV_VAR.test(bearer)) {
        credential = bearer;
      } else {
        unresolvedCredentials.push(
          'the machine connection profile has no exact bearer_token_env environment-variable name',
        );
      }
    }
    if (credential !== null && !ENV_VAR.test(credential)) {
      unresolvedCredentials.push(
        'the resolved bearer credential reference is not an exact environment-variable name',
      );
      credential = null;
    }
    if (typeof endpoint !== 'string' || !endpoint) {
      diagnostics.push(
        'the remote endpoint does not resolve from the manifest or machine descriptor; reported as unknown, not missing',
      );
    } else {
      try {
        const scheme = pyUrlsplit(endpoint).scheme;
        if (scheme !== 'http' && scheme !== 'https') {
          diagnostics.push(
            `endpoint scheme ${redactedEndpointScheme(endpoint, scheme)} is not a transport T3 can express`,
          );
        }
      } catch {
        diagnostics.push('the remote endpoint cannot be parsed');
      }
    }
    const extraCredentials = declared.filter((name) => name !== credential);
    if (extraCredentials.length) {
      unresolvedCredentials.push(
        `credential name(s) ${extraCredentials.join(', ')} have no exact T3 remote effect`,
      );
      untranslated.push(
        ...extraCredentials.map(
          (name) => `credential name ${pyStrRepr(name)} has no verified T3 header mapping`,
        ),
      );
    }
    if (isDict(auth) && dictGet(auth, 'mechanism') === 'oauth') {
      prerequisites.push(
        'the service declares OAuth; each agent signs in separately and no token is copied',
      );
    }
    let entry: Dict | null = null;
    if (
      typeof endpoint === 'string' &&
      endpoint &&
      diagnostics.length === 0 &&
      unresolvedCredentials.length === 0
    ) {
      entry = new Map<string, unknown>([
        ['enabled', true],
        ['url', endpoint],
      ]);
      if (credential !== null) {
        dictSet(
          entry,
          'headers',
          new Map([['Authorization', `Bearer \${${credential}}`]]),
        );
      }
    }
    return {
      entry,
      redactedEntry: redactPersonalEntry(
        redactPlannedEntry(entry, localConfigRef, null, null),
        service,
      ),
      diagnostics,
      prerequisites,
      untranslated,
      credentialNames: credential === null ? declared : sortedStrings(new Set([...declared, credential])),
      unresolvedCredentials,
      localConfigRef,
      commandRef,
      machineLocal,
      transport: 'remote',
      command: null,
    };
  }

  if (dictGet(connection, 'type') !== 'stdio') {
    return {
      entry: null,
      redactedEntry: null,
      diagnostics: [
        `connection type ${pyRepr(dictGet(connection, 'type'))} is not a transport T3 can express`,
      ],
      prerequisites,
      untranslated,
      credentialNames: declared,
      unresolvedCredentials,
      localConfigRef,
      commandRef,
      machineLocal,
      transport: null,
      command: null,
    };
  }

  const command = serviceCommand(service, machine);
  if (command === null) {
    diagnostics.push(
      "the stdio command does not resolve from the manifest's command_ref and machine descriptor",
    );
  } else {
    diagnostics.push(...credentialLikeArgs(command));
  }
  if (missingExecutable(command, machine)) {
    prerequisites.push(
      dictGet(service, 'layer') === 'personal'
        ? 'personal stdio executable does not resolve on this machine'
        : commandRef !== null
          ? 'stdio executable from command_ref does not resolve on this machine'
          : redactCommandToken((command as string[])[0]) === (command as string[])[0]
          ? `executable ${pyStrRepr((command as string[])[0])} does not resolve on this machine (machine descriptor)`
          : 'the configured executable does not resolve on this machine (machine descriptor)',
    );
  }
  if (dictHas(machine, 'env')) {
    const env = new Set((dictGetOr(machine, 'env', []) as Iterable<string>) ?? []);
    for (const name of declared.filter((name) => !env.has(name))) {
      prerequisites.push(
        `environment variable ${name} is not present on this machine (machine descriptor)`,
      );
    }
  }
  let entry: Dict | null = null;
  if (command !== null && diagnostics.length === 0) {
    entry = new Map<string, unknown>([
      ['enabled', true],
      ['command', command[0]],
      ['args', command.slice(1)],
    ]);
    if (declared.length) {
      dictSet(
        entry,
        'env',
        new Map(declared.map((name) => [name, `\${${name}}`])),
      );
    }
  }
  return {
    entry,
    redactedEntry: redactPersonalEntry(
      redactPlannedEntry(entry, null, commandRef, command),
      service,
    ),
    diagnostics,
    prerequisites,
    untranslated,
    credentialNames: declared,
    unresolvedCredentials,
    localConfigRef,
    commandRef,
    machineLocal,
    transport: 'stdio',
    command,
  };
}

function isOpaqueValue(value: unknown): boolean {
  return (
    isDict(value) &&
    (dictHas(value, 'stored') || dictHas(value, 'secretRef') || dictHas(value, 'secret_ref'))
  );
}

function provablyEqualValue(left: unknown, right: unknown): boolean {
  if (isOpaqueValue(left) || isOpaqueValue(right)) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((member, index) => provablyEqualValue(member, right[index]))
    );
  }
  if (isDict(left) || isDict(right)) {
    if (!isDict(left) || !isDict(right)) return false;
    const leftKeys = sortedStrings(dictKeys(left));
    const rightKeys = sortedStrings(dictKeys(right));
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every((key, index) => key === rightKeys[index]) &&
      leftKeys.every((key) => provablyEqualValue(dictGet(left, key), dictGet(right, key)))
    );
  }
  return left === right;
}

function normalizedEntry(raw: unknown): Dict | null {
  if (!isDict(raw)) return null;
  const entry = deepCopy(raw) as Dict;
  if (!dictHas(entry, 'enabled')) dictSet(entry, 'enabled', true);
  return entry;
}

function fullEntry(raw: unknown): boolean {
  return (
    isDict(raw) &&
    (nonEmptyString(dictGet(raw, 'url')) || nonEmptyString(dictGet(raw, 'command')))
  );
}

function hasOwn(mapping: Dict, key: string): boolean {
  return dictHas(mapping, key);
}

function effectiveRegistration(
  name: string,
  projectServers: Dict,
  environmentServers: Dict,
  scope: ScopeName,
): EffectiveRegistration {
  const ambiguity: string[] = [];
  const projectHas = hasOwn(projectServers, name);
  const environmentHas = hasOwn(environmentServers, name);
  if (scope === 'environment') {
    if (projectHas) {
      ambiguity.push(
        `a project-scope registration or enabled override named ${pyStrRepr(name)} ` +
          'shadows environment inheritance for this project',
      );
      return { entry: null, source: null, ambiguity };
    }
    return {
      entry: environmentHas ? dictGet(environmentServers, name) : null,
      source: environmentHas ? 'environment' : null,
      ambiguity,
    };
  }
  if (projectHas) {
    const projectEntry = dictGet(projectServers, name);
    if (!fullEntry(projectEntry)) {
      ambiguity.push(
        `project-scope entry ${pyStrRepr(name)} is only an enabled override or partial ` +
          'registration; exact effective inheritance cannot be proven',
      );
      return { entry: null, source: null, ambiguity };
    }
    return { entry: projectEntry, source: 'project', ambiguity };
  }
  if (environmentHas) {
    return {
      entry: dictGet(environmentServers, name),
      source: 'environment-inherited',
      ambiguity,
    };
  }
  return { entry: null, source: null, ambiguity };
}

function entriesProvablyEqual(expected: Dict, actualRaw: unknown): boolean {
  const actual = normalizedEntry(actualRaw);
  if (actual === null) return false;
  return provablyEqualValue(expected, actual);
}

function referenceNames(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  const match = ENV_REFERENCE.exec(value);
  return match === null ? [] : [match[1]];
}

function redactUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  const endpoint = endpointReport(value);
  if (
    endpoint === null ||
    (endpoint.scheme !== 'http' && endpoint.scheme !== 'https')
  ) {
    return '<redacted-url>';
  }
  return redactedEndpointUrl(endpoint);
}

function valueClasses(values: Dict | null): {
  names: string[];
  references: string[];
  opaque: number;
  literals: number;
} {
  const names: string[] = [];
  const references = new Set<string>();
  let opaque = 0;
  let literals = 0;
  if (values !== null) {
    for (const [name, value] of dictItems(values)) {
      names.push(name);
      const refs = referenceNames(value);
      if (refs.length) refs.forEach((ref) => references.add(ref));
      else if (isOpaqueValue(value) || isDict(value)) opaque += 1;
      else literals += 1;
    }
  }
  return {
    names: sortedStrings(names),
    references: sortedStrings(references),
    opaque,
    literals,
  };
}

/** Redacted structural view of one captured T3 registration. */
export function redactedT3Entry(raw: unknown): Dict {
  const entry = normalizedEntry(raw);
  if (entry === null) {
    return new Map<string, unknown>([
      ['shape', 'unknown'],
      ['inspection', 'unknown-inspection'],
    ]);
  }
  const headers = isDict(dictGetOr(entry, 'headers', null))
    ? (dictGet(entry, 'headers') as Dict)
    : null;
  const env = isDict(dictGetOr(entry, 'env', null))
    ? (dictGet(entry, 'env') as Dict)
    : null;
  const headerInfo = valueClasses(headers);
  const envInfo = valueClasses(env);
  const remote = nonEmptyString(dictGet(entry, 'url'));
  const stdio = nonEmptyString(dictGet(entry, 'command'));
  return new Map<string, unknown>([
    ['shape', remote ? 'remote' : stdio ? 'stdio' : 'unknown'],
    ['transport', remote ? 'remote' : stdio ? 'stdio' : null],
    ['inspection', remote || stdio ? 'ok' : 'unknown-inspection'],
    ['enabled', typeof dictGet(entry, 'enabled') === 'boolean' ? dictGet(entry, 'enabled') : null],
    ['url', redactUrl(dictGet(entry, 'url'))],
    [
      'endpoint',
      endpointReport(
        typeof dictGet(entry, 'url') === 'string'
          ? (dictGet(entry, 'url') as string)
          : null,
      ),
    ],
    ['command', redactCommandToken(dictGet(entry, 'command'))],
    ['args', Array.isArray(dictGet(entry, 'args')) ? (dictGet(entry, 'args') as unknown[]).length : 0],
    ['header_names', headerInfo.names],
    ['header_refs', headerInfo.references],
    ['env_names', envInfo.names],
    ['env_refs', envInfo.references],
    ['opaque_values', headerInfo.opaque + envInfo.opaque],
    ['literal_values', headerInfo.literals + envInfo.literals],
  ]);
}

function redactedServerMap(servers: Dict): Dict {
  const out = new Map<string, unknown>();
  for (const name of sortedStrings(dictKeys(servers))) {
    out.set(name, redactedT3Entry(dictGet(servers, name)));
  }
  return out;
}

function codexAlias(name: string): string {
  return name.replaceAll('-', '_');
}

function collisionEvidence(
  name: string,
  inventory: InventoryAssessment,
): Dict[] {
  const evidence = new Map<string, Dict>();
  for (const registration of inventory.registrations) {
    const registrationName = dictGet(registration, 'name') as string;
    const client = dictGet(registration, 'client') as string;
    const scope = dictGet(registration, 'scope') as string;
    if (!CHECKOUT_SCOPES.has(scope) || dictGet(registration, 'disabled') === true) {
      continue;
    }
    let kind: string | null = null;
    if (registrationName === name) kind = 'exact-name';
    else if (client === 'codex' && codexAlias(registrationName) === codexAlias(name)) {
      kind = 'codex-hyphen-underscore-alias';
    }
    if (kind === null) continue;
    evidence.set(`${client}\0${scope}\0${registrationName}\0${kind}`, new Map<string, unknown>([
      ['name', registrationName],
      ['client', client],
      ['scope', scope],
      ['kind', kind],
      ['inspection', dictGetOr(registration, 'inspection', 'missing')],
      ['shadowing', isDict(dictGet(registration, 'shadowing'))
        ? dictGet(dictGet(registration, 'shadowing') as Dict, 'state')
        : null],
    ]));
  }
  return [...evidence.values()].sort((left, right) =>
    canonicalJson(left) < canonicalJson(right) ? -1 : canonicalJson(left) > canonicalJson(right) ? 1 : 0,
  );
}

function collisionEffect(collision: Dict): string {
  const client = dictGet(collision, 'client') as string;
  const scope = dictGet(collision, 'scope') as string;
  const kind = dictGet(collision, 'kind') as string;
  const label = `${client} (${scope})`;
  if (scope !== 'project') {
    return `${label}: the effect is untested outside project files`;
  }
  if (kind === 'codex-hyphen-underscore-alias') {
    return `${label}: the effect is untested for a hyphen/underscore alias`;
  }
  if (kind !== 'exact-name') {
    return `${label}: the effect is untested`;
  }
  if (client === 'claude' || client === 'codex') {
    return `${label}: T3's entry answers`;
  }
  if (client === 'opencode') {
    return `${label}: both entries stay, the plain name is the project file's ` +
      "entry, and T3's copy is t3u-<hash>-<name>";
  }
  if (client === 'antigravity') {
    return `${label}: both entries stay, the plain name is the project file's ` +
      "entry, and T3's copy is <name>_<hash>";
  }
  return `${label}: the effect is untested for this client`;
}

function collisionDiagnostic(name: string, collisions: Dict[]): string {
  const effects: string[] = [];
  const seen = new Set<string>();
  for (const collision of collisions) {
    const effect = collisionEffect(collision);
    if (seen.has(effect)) continue;
    seen.add(effect);
    effects.push(effect);
  }
  return (
    `T3 registration ${pyStrRepr(name)} collides with checkout client registration ` +
    'evidence; exact equivalence must be proven explicitly. Inside a T3 ' +
    `session, when both entries are enabled: ${effects.join('; ')}.`
  );
}

function resultEntry(service: Dict, environment: string): Dict {
  return new Map<string, unknown>([
    ['service', dictGet(service, 'id')],
    ['client', 't3'],
    ['layer', dictGetOr(service, 'layer', 'manifest')],
    ['environment', environment],
    ['required', dictGetOr(service, 'required', false)],
    ['registration', null],
    ['candidates', []],
    ['state', null],
    ['diagnostics', [] as string[]],
    ['limitations', [] as string[]],
    ['states', new Map<string, unknown>([
      ['registration', null],
      ['trust_or_approval', 'unverified'],
      ['live_project_access', 'unverified'],
    ])],
  ]);
}

function classifyT3Service(
  service: Dict,
  machine: Dict,
  mapping: unknown,
  state: Dict,
  inventory: InventoryAssessment,
  scope: ScopeName,
  environment: string,
): Dict {
  const result = resultEntry(service, environment);
  const diagnostics = dictGet(result, 'diagnostics') as string[];
  const limitations = dictGet(result, 'limitations') as string[];
  const serviceId = dictGet(service, 'id') as string;
  const name = mappingName(mapping, serviceId);
  dictSet(result, 'registration', name);
  const translation = translateT3(service, machine);
  diagnostics.push(...translation.diagnostics);
  limitations.push(...translation.prerequisites);
  const projectServers = t3ScopeServers(state, 'project');
  const environmentServers = t3ScopeServers(state, 'environment');
  const effective = effectiveRegistration(name, projectServers, environmentServers, scope);
  diagnostics.push(...effective.ambiguity);
  const collisions = collisionEvidence(name, inventory);
  if (inventory.unreliable.length) {
    diagnostics.push(
      'checkout inventory has unreadable or unknown-inspection evidence; exact ' +
        'duplicate analysis cannot be proven',
    );
  }
  if (collisions.length) {
    diagnostics.push(collisionDiagnostic(name, collisions));
  }
  dictSet(result, 'collision_evidence', collisions);
  const hasAmbiguity = effective.ambiguity.length > 0;
  const exact =
    translation.entry !== null &&
    effective.entry !== null &&
    entriesProvablyEqual(translation.entry, effective.entry);
  const actual = normalizedEntry(effective.entry);
  if (
    inventory.unreliable.length ||
    collisions.length ||
    hasAmbiguity ||
    (effective.entry !== null && !exact)
  ) {
    dictSet(result, 'state', 'conflict');
    if (effective.entry !== null && !exact) {
      diagnostics.push(
        `existing ${effective.source} registration ${pyStrRepr(name)} cannot be proven ` +
          'exactly equal to the resolved T3 entry; opaque or different credentials are never equated',
      );
    }
  } else if (exact) {
    if (translation.credentialNames.length) {
      dictSet(result, 'state', 'auth-unverified');
      limitations.push(
        'static offline inspection cannot verify login, secret resolution or read access',
      );
    } else {
      dictSet(result, 'state', 'satisfied');
      limitations.push('configuration exactly matches the resolved T3 entry; live access was not probed');
    }
    if (effective.source === 'environment-inherited') {
      limitations.push('the satisfying registration is inherited from the T3 environment scope');
    }
  } else if (translation.entry === null) {
    dictSet(
      result,
      'state',
      'unknown-inspection',
    );
    diagnostics.push(...translation.unresolvedCredentials);
    limitations.push('the exact T3 connection or credential effect is unresolved; nothing is guessed');
  } else if (missingExecutable(translation.command, machine)) {
    dictSet(result, 'state', 'missing-executable');
  } else {
    dictSet(result, 'state', 'proposed');
    limitations.push(
      effective.entry === null && effective.source === null
        ? 'no effective T3 registration provides this service in the selected write scope'
        : 'the registration needs an explicit reviewed T3 update',
    );
  }
  if (
    actual !== null &&
    dictGet(actual, 'enabled') === false &&
    dictGet(result, 'state') !== 'conflict'
  ) {
    dictSet(result, 'state', 'conflict');
    diagnostics.push(`registration ${pyStrRepr(name)} is explicitly disabled in T3 state`);
  }
  const states = dictGet(result, 'states') as Dict;
  dictSet(states, 'registration', dictGet(result, 'state'));
  dictSet(result, 't3_scope', scope);
  dictSet(result, 'effective_source', effective.source);
  dictSet(result, 'existing', effective.entry === null ? null : redactedT3Entry(effective.entry));
  return result;
}

function stateDigestParts(state: Dict): Dict {
  return new Map<string, unknown>([
    ['project', t3ScopeServers(state, 'project')],
    ['environment', t3ScopeServers(state, 'environment')],
  ]);
}

export function t3StateDigest(state: Dict): string {
  return canonicalDigest(stateDigestParts(state));
}

export function t3BaselineDigest(state: Dict, root: string, scope: ScopeName): string {
  const identity = t3Identity(state);
  return canonicalDigest(new Map<string, unknown>([
    ['access', dictGet(state, 'access')],
    ['checkout', canonicalPath(root)],
    ['environment_id', dictGet(identity, 'environment_id')],
    ['project_id', dictGet(identity, 'project_id')],
    ['scopes', stateDigestParts(state)],
    ['write_scope', scope],
  ]));
}

function inputDigests(
  mapping: unknown,
  selections: unknown,
  machine: Dict,
  inventory: unknown,
  machineSelections: McpSelections,
): Dict {
  return new Map<string, unknown>([
    ['mapping', canonicalDigest(mapping ?? new Map())],
    ['selections', canonicalDigest(selections ?? [])],
    ['machine', canonicalDigest(machine)],
    ['inventory', canonicalDigest(inventory)],
    ['machine_selections', canonicalDigest(machineSelections)],
  ]);
}

function t3Metadata(
  root: string,
  state: Dict,
  inventory: InventoryAssessment,
  machine: Dict,
  mapping: unknown,
  selections: unknown,
  machineSelections: McpSelections,
  scope: ScopeName,
): Dict {
  const identity = t3Identity(state);
  return new Map<string, unknown>([
    ['write_scope', scope],
    ['identity', new Map<string, unknown>([
      ['environment_id', dictGet(identity, 'environment_id')],
      ['environment_name', dictGetOr(identity, 'environment_name', null)],
      ['project_id', dictGet(identity, 'project_id')],
      ['checkout', canonicalPath(root)],
    ])],
    ['state_digest', t3StateDigest(state)],
    ['baseline_digest', t3BaselineDigest(state, root, scope)],
    ['scopes', new Map<string, unknown>([
      ['project', redactedServerMap(t3ScopeServers(state, 'project'))],
      ['environment', redactedServerMap(t3ScopeServers(state, 'environment'))],
    ])],
    ['inventory', new Map<string, unknown>([
      ['status', inventory.unreliable.length ? 'unknown-inspection' : 'ok'],
      ['diagnostics', inventory.unreliable],
    ])],
    ['approval', new Map<string, unknown>([
      ['baseline_digest', t3BaselineDigest(state, root, scope)],
      ['identity_digest', canonicalDigest(dictGet(state, 'identity'))],
      ['access_digest', canonicalDigest(dictGet(state, 'access'))],
      ['input_digests', inputDigests(mapping, selections, machine, inventory.raw, machineSelections)],
      ['binding', 'confirmed plan, baseline digest, identity, access, resolution inputs and ordered actions'],
    ])],
  ]);
}

function manifestInfo(root: string): [Dict, Dict[]] {
  const info: Dict = new Map<string, unknown>([['path', mcpRequirements.MANIFEST]]);
  let manifest: Map<string, unknown> | null;
  try {
    manifest = mcpRequirements.loadManifest(root);
  } catch (error) {
    if ((error as Error)?.name !== 'ValueError') throw error;
    dictSet(info, 'present', true);
    dictSet(info, 'error', (error as Error).message);
    return [info, []];
  }
  if (manifest === null) {
    dictSet(info, 'present', false);
    dictSet(info, 'note', 'no .agents/mcp-requirements.json; the project declares no MCP requirements to align');
    return [info, []];
  }
  dictSet(info, 'present', true);
  const services = dictGet(manifest, 'services') as Dict[];
  dictSet(info, 'services', services.map((service) => dictGet(service, 'id')));
  return [info, services];
}

/** Read-only offline classification report for the T3 target. */
export function assessT3(
  root: string,
  options: {
    machine?: Dict;
    mapping?: unknown;
    environment?: string;
    state?: unknown;
    inventory?: unknown;
    machineSelections?: unknown;
    scope?: ScopeName;
  } = {},
): Dict {
  const machine = options.machine ?? new Map<string, unknown>();
  const scope = options.scope ?? 'project';
  const state = validateT3State(options.state, root);
  const inventory = validateT3Inventory(options.inventory);
  const [manifest, services] = manifestInfo(root);
  const machineSelections = machineSelectionsOf(options.machineSelections);
  const [combined, personalDiagnostics] = combinedServices(services, machineSelections);
  const environment =
    options.environment ??
    (dictGetOr(machine, 'name', null) as string | null) ??
    'this machine';
  const results: Dict[] = [];
  for (const service of combined) {
    const classified = classifyT3Service(
      service,
      machine,
      options.mapping,
      state,
      inventory,
      scope,
      environment,
    );
    results.push(classified);
  }
  const metadata = t3Metadata(
    canonicalPath(root),
    state,
    inventory,
    machine,
    options.mapping,
    null,
    machineSelections,
    scope,
  );
  const clientBlock: Record<string, unknown> = {
    path: null,
    present: true,
    readable: true,
    outside_checkout: false,
    entries: redactedServerMap(t3ScopeServers(state, scope)),
    diagnostics: [],
  };
  return new Map<string, unknown>([
    ['environment', environment],
    ['manifest', manifest],
    ['clients', new Map([['t3', clientBlock]])],
    ['results', results],
    ['prerequisites', []],
    ['personal', personalSummary(machineSelections, personalDiagnostics)],
    ['t3', metadata],
  ]);
}

function normalizeSelections(selections: unknown): string[] {
  let items: [unknown, unknown][];
  if (Array.isArray(selections) || selections instanceof Set) {
    items = [...(selections as Iterable<unknown>)].map((service) => [service, null]);
  } else if (isDict(selections)) {
    items = dictItems(selections);
  } else {
    throw new ValueError('selections must name service ids for the T3 plan');
  }
  const selected: string[] = [];
  for (const [service, spec] of items) {
    if (!nonEmptyString(service)) {
      throw new ValueError(`invalid selected service ${pyRepr(service)}`);
    }
    if (isDict(spec)) {
      if (dictHas(spec, 'source')) {
        throw new ValueError(
          `selection for ${pyStrRepr(service)} uses a client-native source; T3 translates only ` +
            'manifest mappings and machine references',
        );
      }
      const clients = dictGetOr(spec, 'clients', ['t3']);
      if (!Array.isArray(clients) || clients.some((client) => client !== 't3')) {
        throw new ValueError(
          `selection for ${pyStrRepr(service)} names clients other than t3; ` +
            'run checkout-client plans separately',
        );
      }
    }
    selected.push(service);
  }
  return sortedStrings(new Set(selected));
}

function classificationToAction(
  classified: Dict,
  translation: T3Translation,
  scope: ScopeName,
  order: number,
): Dict {
  const state = dictGet(classified, 'state') as string;
  let kind = 'unsupported';
  if (state === 'satisfied' || state === 'auth-unverified') kind = 'reuse';
  else if (state === 'proposed') kind = 'add';
  else if (state === 'conflict') kind = 'conflict-needs-resolution';
  const action = new Map<string, unknown>([
    ['order', order],
    ['service', dictGet(classified, 'service')],
    ['client', 't3'],
    ['layer', dictGetOr(classified, 'layer', 'manifest')],
    ['registration', dictGet(classified, 'registration')],
    ['action', kind],
    ['scope', scope],
    ['effective_source', dictGet(classified, 'effective_source')],
    ['tool', 't3_mcp_server_update'],
    ['entry', kind === 'reuse' ? null : translation.redactedEntry],
    ['file', null],
    ['approvals', [] as string[]],
    ['untranslated', translation.untranslated],
    ['diagnostics', [...(dictGet(classified, 'diagnostics') as string[])]],
    ['prerequisites', [...(dictGet(classified, 'limitations') as string[])]],
    ['resolution', null],
    ['applied', false],
    ['local_config_ref', translation.localConfigRef],
    ['command_ref', translation.commandRef],
    ['machine_local', translation.machineLocal || dictGet(classified, 'layer') === 'personal'],
    ['collision_evidence', dictGet(classified, 'collision_evidence')],
    ['existing', dictGet(classified, 'existing')],
    ['states', new Map<string, unknown>([
      ['registration', kind],
      ['trust_or_approval', 'agent-led-after-confirmation'],
      ['live_project_access', 'unverified'],
    ])],
  ]);
  return action;
}

/** Redacted unconfirmed offline plan of ordered agent-led T3 actions. */
export function buildT3Plan(
  root: string,
  mapping: unknown,
  selections: unknown,
  options: {
    machine?: Dict;
    state?: unknown;
    inventory?: unknown;
    machineSelections?: unknown;
    scope?: ScopeName;
  } = {},
): Dict {
  const resolvedRoot = canonicalPath(root);
  const machine = options.machine ?? new Map<string, unknown>();
  const scope = options.scope ?? 'project';
  const state = validateT3State(options.state, resolvedRoot);
  const inventory = validateT3Inventory(options.inventory);
  const [manifest, services] = manifestInfo(resolvedRoot);
  const machineSelections = machineSelectionsOf(options.machineSelections);
  const [combined, personalDiagnostics] = combinedServices(services, machineSelections);
  const byId = new Map(combined.map((service) => [dictGet(service, 'id'), service]));
  const selected = normalizeSelections(
    selections ?? combined.map((service) => dictGet(service, 'id')),
  );
  const actions: Dict[] = [];
  const diagnostics: string[] = [...personalDiagnostics];
  for (const [order, serviceId] of selected.entries()) {
    const service = byId.get(serviceId);
    if (service === undefined) {
      diagnostics.push(
        `selected service ${pyStrRepr(serviceId)} is not declared in .agents/mcp-requirements.json or machine-local personal selections; nothing planned for it`,
      );
      continue;
    }
    const classified = classifyT3Service(
      service,
      machine,
      mapping,
      state,
      inventory,
      scope,
      (dictGetOr(machine, 'name', null) as string | null) ?? 'this machine',
    );
    actions.push(classificationToAction(classified, translateT3(service, machine), scope, order));
  }
  const metadata = t3Metadata(
    resolvedRoot,
    state,
    inventory,
    machine,
    mapping,
    selections ?? selected,
    machineSelections,
    scope,
  );
  const actionBinding = actions.map((action) => {
    const copy = deepCopy(action) as Dict;
    dictSet(copy, 'resolution', null);
    dictSet(copy, 'applied', false);
    return copy;
  });
  const approval = dictGet(metadata, 'approval') as Dict;
  dictSet(approval, 'ordered_actions_digest', canonicalDigest(actionBinding));
  return new Map<string, unknown>([
    ['kind', PLAN_KIND],
    ['version', PLAN_VERSION],
    ['root', resolvedRoot],
    ['environment', dictGetOr(machine, 'name', null) ?? 'this machine'],
    ['confirmed', false],
    ['selections', selected],
    ['clients', ['t3']],
    ['manifest', manifest],
    ['files', new Map<string, unknown>()],
    ['destinations', new Map<string, unknown>()],
    ['external_proposals', []],
    ['actions', actions],
    ['diagnostics', diagnostics],
    ['prerequisites', []],
    ['personal', personalSummary(machineSelections, personalDiagnostics)],
    ['t3', metadata],
  ]);
}

function planT3Block(plan: unknown): Dict {
  if (!isDict(plan) || dictGet(plan, 'kind') !== PLAN_KIND) {
    throw new ValueError('recovery verification requires an mcp-configure-plan document');
  }
  const block = dictGet(plan, 't3');
  if (!isDict(block)) {
    throw new ValueError('recovery verification requires a T3 plan');
  }
  return block;
}

function validHttpEndpoint(value: unknown): value is string {
  if (typeof value !== 'string' || value === '') return false;
  try {
    const parts = pyUrlsplit(value);
    if (parts.scheme !== 'http' && parts.scheme !== 'https') return false;
    if (parts.hostname === null || parts.hostname === '') return false;
    if (parts.username !== null || parts.password !== null) return false;
    void parts.port;
    return true;
  } catch {
    return false;
  }
}

function writeActions(
  plan: Dict,
  machine: Dict | null,
  machineSelectionsInput: unknown,
): Dict[] {
  const machineSelections = machineSelectionsOf(machineSelectionsInput);
  const personalById = new Map(
    personalT3Services(machineSelections).map((service) => [dictGet(service, 'id'), service]),
  );
  const actions = dictGetOr(plan, 'actions', []);
  if (!Array.isArray(actions)) throw new ValueError('T3 plan actions are malformed');
  const writes: Dict[] = [];
  for (const raw of actions) {
    if (!isDict(raw) || dictGet(raw, 'client') !== 't3') continue;
    const kind = dictGet(raw, 'action');
    let writesEntry = kind === 'add';
    if (kind === 'conflict-needs-resolution') {
      const resolution = dictGet(raw, 'resolution');
      if (!isDict(resolution) || !ALL_RESOLUTIONS.has(dictGet(resolution, 'kind') as string)) {
        throw new ValueError(
          `confirmed T3 action for ${pyStrRepr(dictGet(raw, 'service') as string)} lacks a valid resolution`,
        );
      }
      writesEntry = WRITE_RESOLUTIONS.has(dictGet(resolution, 'kind') as string);
    }
    if (!writesEntry) continue;
    let entry = deepCopy(dictGet(raw, 'entry')) as Dict | null;
    if (!isDict(entry)) {
      throw new ValueError(
        `confirmed T3 write for ${pyStrRepr(dictGet(raw, 'service') as string)} has no translated entry`,
      );
    }
    if (dictGet(raw, 'layer') === 'personal') {
      const serviceId = dictGet(raw, 'service') as string;
      const service = personalById.get(serviceId);
      if (service === undefined) {
        throw new ValueError(
          `machine-local personal service ${pyStrRepr(serviceId)} is unavailable in the reverified selections input`,
        );
      }
      const translation = translateT3(service, machine ?? new Map<string, unknown>());
      if (translation.entry === null || !sameCanonical(entry, translation.redactedEntry)) {
        throw new ValueError(
          `machine-local personal service ${pyStrRepr(serviceId)} no longer deterministically reconstructs the approved redacted entry`,
        );
      }
      entry = deepCopy(translation.entry) as Dict;
    }
    const localRef = dictGet(raw, 'local_config_ref');
    const commandRef = dictGet(raw, 'command_ref');
    if (typeof localRef === 'string') {
      if (machine === null) {
        throw new ValueError(
          `local_config_ref ${pyStrRepr(localRef)} requires the reverified machine input`,
        );
      }
      const details = localDetails(machine, localRef);
      const endpoint = details === null ? null : dictGet(details, 'endpoint');
      if (!validHttpEndpoint(endpoint)) {
        throw new ValueError(
          `machine input no longer resolves local_config_ref ${pyStrRepr(localRef)} ` +
            'to a valid http(s) endpoint',
        );
      }
      if (dictGet(entry, 'url') !== `<local_config_ref:${localRef}>`) {
        throw new ValueError(
          `local_config_ref ${pyStrRepr(localRef)} write entry does not carry its redacted placeholder`,
        );
      }
      dictSet(entry, 'url', endpoint);
    }
    if (typeof commandRef === 'string') {
      if (machine === null) {
        throw new ValueError(
          `command_ref ${pyStrRepr(commandRef)} requires the reverified machine input`,
        );
      }
      const details = localDetails(machine, commandRef);
      const command = details === null ? null : dictGet(details, 'command');
      const argv = typeof command === 'string' ? [command] : Array.isArray(command) ? command : null;
      if (argv === null || !argv.length || argv.some((part) => typeof part !== 'string' || part === '')) {
        throw new ValueError(
          `machine input no longer resolves command_ref ${pyStrRepr(commandRef)}`,
        );
      }
      const placeholder = `<command_ref:${commandRef}>`;
      if (dictGet(entry, 'command') === placeholder) {
        dictSet(entry, 'command', argv[0]);
        dictSet(entry, 'args', argv.slice(1));
      } else if (
        dictGet(entry, 'command') !== argv[0] ||
        !Array.isArray(dictGet(entry, 'args')) ||
        !sameCanonical(dictGet(entry, 'args'), argv.slice(1))
      ) {
        throw new ValueError(
          `command_ref ${pyStrRepr(commandRef)} write entry does not match the reverified machine input`,
        );
      }
    }
    const copy = deepCopy(raw) as Dict;
    dictSet(copy, 'resolved_entry', entry);
    writes.push(copy);
  }
  return writes;
}

function scopesAfterWrites(
  baseline: Dict,
  writes: Dict[],
  count: number,
  scope: ScopeName,
  observed: Dict,
): Dict {
  const project = deepCopy(t3ScopeServers(baseline, 'project')) as Dict;
  const environment = deepCopy(t3ScopeServers(baseline, 'environment')) as Dict;
  const target = scope === 'project' ? project : environment;
  const observedTarget = dictGet(observed, scope) as Dict;
  for (const action of writes.slice(0, count)) {
    const name = dictGet(action, 'registration') as string;
    const entry = deepCopy(dictGet(action, 'resolved_entry')) as Dict;
    const readback = dictGet(observedTarget, name);
    if (isDict(readback)) {
      // T3 materializes empty env (stdio) or headers (remote) on save.
      // Allow that default only on writes already included in this prefix.
      const field = nonEmptyString(dictGet(entry, 'command')) ? 'env' : 'headers';
      const value = dictGet(readback, field);
      if (!dictHas(entry, field) && isDict(value) && dictKeys(value).length === 0) {
        dictSet(entry, field, value);
      }
    }
    dictSet(target, name, entry);
  }
  return new Map<string, unknown>([
    ['project', project],
    ['environment', environment],
  ]);
}

function observedScopes(state: Dict): Dict {
  return new Map<string, unknown>([
    ['project', t3ScopeServers(state, 'project')],
    ['environment', t3ScopeServers(state, 'environment')],
  ]);
}

function sameCanonical(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function changedServerNames(expected: Dict, observed: Dict): string[] {
  const changed = new Set<string>();
  for (const scope of ['project', 'environment']) {
    const left = dictGet(expected, scope) as Dict;
    const right = dictGet(observed, scope) as Dict;
    for (const name of new Set([...dictKeys(left), ...dictKeys(right)])) {
      const inLeft = dictHas(left, name);
      const inRight = dictHas(right, name);
      if (inLeft !== inRight || !sameCanonical(dictGet(left, name), dictGet(right, name))) {
        changed.add(`${scope}:${name}`);
      }
    }
  }
  return sortedStrings(changed);
}

function publicRecoveryAction(action: Dict): Dict {
  const copy = deepCopy(action) as Dict;
  dictDel(copy, 'resolved_entry');
  return copy;
}

function validateBoundInputDigests(
  approval: Dict,
  inputs: {
    mapping?: unknown;
    selections?: unknown;
    machine?: Dict;
    inventory?: unknown;
    machineSelections?: unknown;
  },
  effectiveSelections: unknown,
  machineSelections: McpSelections,
  diagnostics: string[],
): void {
  const digests = dictGetOr(approval, 'input_digests', null);
  if (!isDict(digests)) {
    diagnostics.push('the approved plan does not bind resolution-input digests');
    return;
  }
  const supplied = new Map<string, unknown>([
    ['mapping', inputs.mapping ?? new Map()],
    ['selections', effectiveSelections],
    ['machine', inputs.machine],
    ['inventory', inputs.inventory],
    ['machine_selections', machineSelections],
  ]);
  for (const name of ['mapping', 'selections', 'machine', 'inventory', 'machine_selections']) {
    const expected = dictGet(digests, name);
    const actual = dictGet(supplied, name);
    if (actual === undefined) {
      diagnostics.push(`resolution input ${name} was not supplied for recovery verification`);
    } else if (canonicalDigest(actual) !== expected) {
      diagnostics.push(`resolution input ${name} changed since approval`);
    }
  }
}

function validateApprovedActions(
  planDict: Dict,
  recomputed: Dict,
  diagnostics: string[],
): Dict[] {
  const actualActions = dictGetOr(planDict, 'actions', undefined);
  const expectedActions = dictGetOr(recomputed, 'actions', []);
  if (!Array.isArray(actualActions) || !Array.isArray(expectedActions)) {
    diagnostics.push('approved T3 plan actions are malformed');
    return [];
  }
  if (actualActions.length !== expectedActions.length) {
    diagnostics.push('approved T3 action count differs from deterministic recomputation');
  }
  const trusted: Dict[] = [];
  for (let index = 0; index < expectedActions.length; index += 1) {
    const expected = expectedActions[index];
    const actual = actualActions[index];
    if (!isDict(expected) || !isDict(actual)) {
      diagnostics.push(`approved T3 action at order ${index} is malformed`);
      continue;
    }
    const service = pyRepr(dictGetOr(expected, 'service', `order ${index}`));
    if (!dictHas(actual, 'applied') || dictGet(actual, 'applied') !== false) {
      diagnostics.push(
        `approved T3 action for ${service} carries an unsupported applied field; ` +
          'agent-led recovery never trusts applied markers',
      );
    }
    const expectedKind = dictGet(expected, 'action');
    const hasResolution = dictHas(actual, 'resolution');
    const resolution = hasResolution ? dictGet(actual, 'resolution') : undefined;
    let usableResolution: Dict | null = null;
    if (expectedKind === 'conflict-needs-resolution') {
      if (!isDict(resolution)) {
        diagnostics.push(
          `approved T3 action for ${service} is an unresolved conflict; ` +
            'recovery cannot continue at the plan boundary',
        );
      } else {
        const keys = sortedStrings(dictKeys(resolution));
        const kind = dictGet(resolution, 'kind');
        if (keys.length !== 1 || keys[0] !== 'kind') {
          diagnostics.push(
            `approved T3 action for ${service} carries unsupported resolution metadata`,
          );
        }
        if (typeof kind !== 'string' || !ALL_RESOLUTIONS.has(kind)) {
          diagnostics.push(
            `approved T3 action for ${service} carries an unsupported resolution kind`,
          );
        } else if (keys.length === 1 && keys[0] === 'kind') {
          usableResolution = resolution;
        }
      }
    } else if (!hasResolution || resolution !== null) {
      diagnostics.push(
        `approved T3 action for ${service} carries a resolution outside a conflicted action`,
      );
    }
    const normalized = deepCopy(actual) as Dict;
    dictSet(normalized, 'resolution', null);
    dictSet(normalized, 'applied', false);
    if (!sameCanonical(normalized, expected)) {
      diagnostics.push(
        `approved T3 action for ${service} differs from deterministic recomputation`,
      );
    }
    const trustedAction = deepCopy(expected) as Dict;
    if (usableResolution !== null) {
      dictSet(trustedAction, 'resolution', deepCopy(usableResolution));
    }
    trusted.push(trustedAction);
  }
  return trusted;
}

function validateApprovedPlanArtifact(
  planDict: Dict,
  recomputed: Dict,
  diagnostics: string[],
): Dict[] {
  const actualKeys = new Set(dictKeys(planDict));
  const expectedKeys = dictKeys(recomputed);
  if (
    actualKeys.size !== expectedKeys.length ||
    expectedKeys.some((key) => !actualKeys.has(key))
  ) {
    diagnostics.push('approved plan object shape differs from deterministic recomputation');
  }
  for (const key of expectedKeys) {
    if (key === 'confirmed' || key === 'actions' || key === 't3') continue;
    if (!dictHas(planDict, key)) continue;
    if (!sameCanonical(dictGet(planDict, key), dictGet(recomputed, key))) {
      diagnostics.push(
        `approved plan field '${key}' differs from deterministic recomputation`,
      );
    }
  }
  const expectedMetadata = dictGet(recomputed, 't3');
  const actualMetadata = dictGet(planDict, 't3');
  if (!sameCanonical(actualMetadata, expectedMetadata)) {
    diagnostics.push('approved T3 metadata differs from deterministic recomputation');
  }
  if (isDict(actualMetadata) && isDict(expectedMetadata)) {
    const actualApproval = dictGet(actualMetadata, 'approval');
    const expectedApproval = dictGet(expectedMetadata, 'approval');
    if (isDict(actualApproval) && isDict(expectedApproval)) {
      if (
        dictGet(actualApproval, 'ordered_actions_digest') !==
        dictGet(expectedApproval, 'ordered_actions_digest')
      ) {
        diagnostics.push(
          'approved ordered actions digest differs from deterministic recomputation',
        );
      }
    }
  }
  return validateApprovedActions(planDict, recomputed, diagnostics);
}

/**
 * Offline observable-prefix recovery verification for an interrupted agent-led
 * T3 apply. The function writes nothing and never calls T3. It recomputes the
 * deterministic reviewed plan from the baseline capture and the exact bound
 * inputs, accepts only the documented owner-editable fields (`confirmed` and a
 * kind-only conflict `resolution`), and compares both scope maps before
 * deciding whether an exact confirmed prefix exists. Public verdict actions
 * stay redacted; resolved local payloads are used only inside the comparison.
 */
export function verifyT3Recovery(
  plan: unknown,
  baselineState: unknown,
  observedState: unknown,
  inputs: {
    mapping?: unknown;
    selections?: unknown;
    machine?: Dict;
    inventory?: unknown;
    machineSelections?: unknown;
  } = {},
): Dict {
  const machineSelections = machineSelectionsOf(inputs.machineSelections);
  const planDict = requireDict(plan, 'T3 recovery plan');
  const metadata = planT3Block(plan);
  const approval = requireDict(dictGet(metadata, 'approval'), 'T3 plan approval');
  const identity = requireDict(dictGet(metadata, 'identity'), 'T3 plan identity');
  const root = dictGet(planDict, 'root');
  const scope = dictGet(metadata, 'write_scope');
  const diagnostics: string[] = [];
  if (dictGet(planDict, 'confirmed') !== true) {
    diagnostics.push('the original plan was not explicitly confirmed');
  }
  if (scope !== 'project' && scope !== 'environment') {
    throw new ValueError('T3 plan write scope is missing or invalid');
  }
  if (!nonEmptyString(root)) throw new ValueError('T3 plan root is missing');
  const baseline = validateT3State(baselineState, root);
  const observed = validateT3State(observedState, root);
  const baselineIdentity = t3Identity(baseline);
  const observedIdentity = t3Identity(observed);
  for (const field of ['environment_id', 'project_id']) {
    if (
      dictGet(observedIdentity, field) !== dictGet(identity, field) ||
      dictGet(baselineIdentity, field) !== dictGet(identity, field)
    ) {
      diagnostics.push(`identity field ${field} differs from the approved plan`);
    }
  }
  if (!sameCanonical(dictGet(observed, 'access'), dictGet(baseline, 'access'))) {
    diagnostics.push('access evidence changed since approval');
  }
  if (t3BaselineDigest(baseline, root, scope) !== dictGet(approval, 'baseline_digest')) {
    diagnostics.push('the supplied baseline input does not match the approved baseline digest');
  }

  for (const [name, value] of [
    ['mapping', inputs.mapping],
    ['machine', inputs.machine],
    ['inventory', inputs.inventory],
  ] as Array<[string, unknown]>) {
    if (value === undefined) {
      diagnostics.push(`resolution input ${name} was not supplied for recovery verification`);
    }
  }

  let recomputed: Dict | null = null;
  if (
    inputs.mapping !== undefined &&
    inputs.machine !== undefined &&
    inputs.inventory !== undefined
  ) {
    try {
      recomputed = buildT3Plan(root, inputs.mapping, inputs.selections, {
        machine: inputs.machine,
        state: baseline,
        inventory: inputs.inventory,
        machineSelections,
        scope,
      });
    } catch (error) {
      if ((error as Error)?.name !== 'ValueError') throw error;
      diagnostics.push('bound inputs cannot deterministically recompute the approved T3 plan');
    }
  }

  let trustedActions: Dict[] = [];
  if (recomputed !== null) {
    trustedActions = validateApprovedPlanArtifact(planDict, recomputed, diagnostics);
    const effectiveSelections =
      inputs.selections === undefined
        ? dictGet(recomputed, 'selections')
        : inputs.selections;
    validateBoundInputDigests(approval, inputs, effectiveSelections, machineSelections, diagnostics);
  }

  let writes: Dict[] = [];
  if (!diagnostics.length && recomputed !== null) {
    const trustedPlan = deepCopy(recomputed) as Dict;
    dictSet(trustedPlan, 'actions', trustedActions);
    try {
      writes = writeActions(trustedPlan, inputs.machine ?? null, machineSelections);
    } catch (error) {
      if ((error as Error)?.name !== 'ValueError') throw error;
      diagnostics.push(
        'confirmed T3 writes cannot be privately resolved from the reverified bound inputs',
      );
    }
    for (const action of trustedActions) {
      const prerequisites = dictGetOr(action, 'prerequisites', []);
      const machinePrerequisites = Array.isArray(prerequisites)
        ? prerequisites.filter(
            (item) => typeof item === 'string' && item.endsWith('(machine descriptor)'),
          )
        : [];
      if (machinePrerequisites.length) {
        diagnostics.push(
          `confirmed T3 action for ${pyStrRepr(dictGet(action, 'service') as string)} ` +
            'has unmet machine prerequisites; recovery cannot resume',
        );
      }
      if (dictGet(action, 'action') === 'unsupported') {
        diagnostics.push(
          `confirmed T3 action for ${pyStrRepr(dictGet(action, 'service') as string)} ` +
            'is unsupported; recovery cannot treat the plan as complete',
        );
      }
    }
  }

  const observedNow = observedScopes(observed);
  let exactPrefix = -1;
  if (!diagnostics.length) {
    for (let count = 0; count <= writes.length; count += 1) {
      const expected = scopesAfterWrites(baseline, writes, count, scope, observedNow);
      if (sameCanonical(expected, observedNow)) {
        exactPrefix = count;
        break;
      }
    }
  }
  let ambiguous: Dict | null = null;
  if (!diagnostics.length && exactPrefix < 0 && writes.length) {
    for (let count = 0; count < writes.length; count += 1) {
      const expected = scopesAfterWrites(baseline, writes, count, scope, observedNow);
      const changed = changedServerNames(expected, observedNow);
      const target = `${scope}:${dictGet(writes[count], 'registration')}`;
      if (changed.length === 1 && changed[0] === target) {
        ambiguous = writes[count];
        break;
      }
    }
  }
  let status = 'stop-fresh-plan';
  if (diagnostics.length) status = 'stop-fresh-plan';
  else if (exactPrefix === writes.length) status = 'complete';
  else if (exactPrefix >= 0) status = 'resume';
  else if (ambiguous !== null) status = 'stop-ambiguous-in-flight';
  const publicWrites = writes.map(publicRecoveryAction);
  const remaining =
    !diagnostics.length && exactPrefix >= 0 ? publicWrites.slice(exactPrefix) : [];
  return new Map<string, unknown>([
    ['kind', 't3-recovery-verdict'],
    ['version', 1],
    ['status', status],
    ['confirmed_prefix', exactPrefix < 0 ? null : exactPrefix],
    ['write_actions', writes.length],
    ['remaining_actions', remaining],
    ['ambiguous_action', ambiguous === null ? null : publicRecoveryAction(ambiguous)],
    ['diagnostics', diagnostics],
    ['scopes_checked', ['project', 'environment']],
    ['notes', [
      'offline verification only; the agent must still perform writes through T3 tools after access preflight',
      'a stopped or ambiguous verdict requires a fresh read and fresh owner-confirmed plan',
    ]],
  ]);
}
