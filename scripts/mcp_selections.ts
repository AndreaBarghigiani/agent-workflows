/**
 * Machine-local MCP selections (issue #10).
 *
 * The selections file lives outside every checkout at
 * `$XDG_CONFIG_HOME/agent-workflows/mcp-selections.json`, or
 * `~/.config/agent-workflows/mcp-selections.json` when XDG_CONFIG_HOME is
 * unset. It records owner choices made on this machine only: declined
 * undeclared registrations (including whether one should later be treated as
 * personal) and the versioned personal-service shape populated by a later
 * slice. This module validates every read and write; it never creates the
 * file as a side effect of reading.
 */
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from 'node:path';
import { atomicWrite } from './lib/atomic.ts';
import { ValueError } from './lib/pyerrors.ts';
import { readText } from './lib/pyio.ts';
import { pyJson } from './lib/pyjson.ts';

export const SELECTIONS_VERSION = 2;
export const SELECTIONS_VERSIONS = [1, 2, 3] as const;
export const SELECTIONS_BASENAME = 'mcp-selections.json';
export const SELECTION_CLIENTS = [
  'claude',
  'codex',
  'opencode',
  'antigravity',
  't3',
] as const;
export const CHECKOUT_SELECTION_CLIENTS = [
  'claude',
  'codex',
  'opencode',
  'antigravity',
] as const;

export type SelectionClient = (typeof SELECTION_CLIENTS)[number];
export type DeclinedDisposition = 'ignore' | 'personal';
export type CatalogDisposition = 'declined';

export interface CatalogRecipeSelection {
  disposition: CatalogDisposition;
}

export interface DeclinedSelection {
  client: SelectionClient;
  name: string;
  disposition: DeclinedDisposition;
}

export interface PersonalClientSelection {
  args: string[];
}

export interface PersonalStdioServiceSelection {
  type: 'stdio';
  command: string[];
  clients: Partial<Record<SelectionClient, PersonalClientSelection>>;
}

export type PersonalRemoteAuth =
  | { mechanism: 'oauth' }
  | { mechanism: 'api-key'; credential_ref: string };

export interface PersonalRemoteServiceSelection {
  type: 'remote';
  url: string;
  auth?: PersonalRemoteAuth;
  clients: Partial<Record<SelectionClient, PersonalClientSelection>>;
}

export type PersonalServiceSelection =
  | PersonalStdioServiceSelection
  | PersonalRemoteServiceSelection;

export interface McpSelections {
  version: (typeof SELECTIONS_VERSIONS)[number];
  declined: Record<string, DeclinedSelection>;
  personal: Record<string, PersonalServiceSelection>;
  catalog?: Record<string, CatalogRecipeSelection>;
}

const SERVICE_ID = /^[a-z][a-z0-9-]*$/;
const NO_CONTROLS = /^[^\x00-\x1f]+$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(
  value: Record<string, unknown>,
  keys: string[],
  where: string,
): void {
  const extra = Object.keys(value).filter((key) => !keys.includes(key));
  if (extra.length) {
    throw new ValueError(
      `${where}: unexpected field(s) present; allowed fields are ${keys.join(', ')}`,
    );
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) {
      throw new ValueError(`${where}: missing required field '${key}'`);
    }
  }
}

function clientOf(value: unknown, where: string): SelectionClient {
  if (
    typeof value !== 'string' ||
    !(SELECTION_CLIENTS as readonly string[]).includes(value)
  ) {
    throw new ValueError(
      `${where}: client must be one of ${SELECTION_CLIENTS.join(', ')}`,
    );
  }
  return value as SelectionClient;
}

function registrationNameOf(value: unknown, where: string): string {
  if (typeof value !== 'string' || !NO_CONTROLS.test(value)) {
    throw new ValueError(
      `${where}: registration name must be a non-empty string without control characters`,
    );
  }
  return value;
}

function stringArrayOf(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new ValueError(`${where}: must be an array of strings`);
  }
  return [...value] as string[];
}

/** Stable key for one client registration in the machine-local file. */
export function selectionKey(client: string, name: string): string {
  return `${client}/${encodeURIComponent(name)}`;
}

function splitSelectionKey(key: string): [string, string] {
  const slash = key.indexOf('/');
  if (slash <= 0 || slash === key.length - 1) {
    throw new ValueError(
      "declined key must be '<client>/<url-encoded-registration-name>'",
    );
  }
  try {
    return [key.slice(0, slash), decodeURIComponent(key.slice(slash + 1))];
  } catch {
    throw new ValueError(
      'declined key contains malformed percent encoding',
    );
  }
}

/** The machine-local selections path, outside every checkout. */
export function defaultSelectionsPath(
  home: string = homedir(),
  env: Record<string, string | undefined> = process.env,
): string {
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg !== undefined && xdg.length > 0 ? xdg : join(home, '.config');
  return join(base, 'agent-workflows', SELECTIONS_BASENAME);
}

/** An empty versioned selections document. */
export function emptySelections(): McpSelections {
  return { version: SELECTIONS_VERSION, declined: {}, personal: {} };
}

function validateDeclined(
  value: unknown,
  where: string,
): Record<string, DeclinedSelection> {
  if (!isRecord(value)) throw new ValueError(`${where}: must be an object`);
  const out: Record<string, DeclinedSelection> = {};
  for (const [index, [key, entry]] of Object.entries(value).entries()) {
    const entryWhere = `${where}[${index}]`;
    if (!isRecord(entry)) throw new ValueError(`${entryWhere}: must be an object`);
    exactKeys(entry, ['client', 'name', 'disposition'], entryWhere);
    const [keyClient, keyName] = splitSelectionKey(key);
    const client = clientOf(entry.client, entryWhere);
    if (client === 't3') {
      throw new ValueError(`${entryWhere}: declined registrations are checkout-client only`);
    }
    const name = registrationNameOf(entry.name, entryWhere);
    if (keyClient !== client || keyName !== name) {
      throw new ValueError(
        `${entryWhere}: key does not match its client and registration name`,
      );
    }
    if (entry.disposition !== 'ignore' && entry.disposition !== 'personal') {
      throw new ValueError(
        `${entryWhere}: disposition must be 'ignore' or 'personal'`,
      );
    }
    out[key] = { client, name, disposition: entry.disposition };
  }
  return out;
}

function validatePersonalClients(
  value: unknown,
  where: string,
  version: number,
): Partial<Record<SelectionClient, PersonalClientSelection>> {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    throw new ValueError(`${where}: must name at least one client`);
  }
  const clients: Partial<Record<SelectionClient, PersonalClientSelection>> = {};
  for (const [clientName, clientEntry] of Object.entries(value)) {
    const client = clientOf(clientName, where);
    const clientWhere = `${where}.${client}`;
    if (version === 1 && client === 't3') {
      throw new ValueError(`${clientWhere}: client t3 requires selections schema v2`);
    }
    if (!isRecord(clientEntry)) {
      throw new ValueError(`${clientWhere}: must be an object`);
    }
    exactKeys(clientEntry, ['args'], clientWhere);
    clients[client] = { args: stringArrayOf(clientEntry.args, `${clientWhere}.args`) };
  }
  return clients;
}

function validateRemoteAuth(value: unknown, where: string): PersonalRemoteAuth {
  if (!isRecord(value)) throw new ValueError(`${where}: must be an object`);
  const mechanism = value.mechanism;
  if (mechanism === 'oauth') {
    exactKeys(value, ['mechanism'], where);
    return { mechanism: 'oauth' };
  }
  if (mechanism === 'api-key') {
    exactKeys(value, ['mechanism', 'credential_ref'], where);
    if (typeof value.credential_ref !== 'string' || !ENV_NAME.test(value.credential_ref)) {
      throw new ValueError(`${where}.credential_ref must match ^[A-Z][A-Z0-9_]*$`);
    }
    return { mechanism: 'api-key', credential_ref: value.credential_ref };
  }
  throw new ValueError(`${where}.mechanism must be 'oauth' or 'api-key'`);
}

function validatePersonal(
  value: unknown,
  where: string,
  version: number,
): Record<string, PersonalServiceSelection> {
  if (!isRecord(value)) throw new ValueError(`${where}: must be an object`);
  const out: Record<string, PersonalServiceSelection> = {};
  for (const [index, [id, entry]] of Object.entries(value).entries()) {
    const entryWhere = `${where}[${index}]`;
    if (!SERVICE_ID.test(id)) {
      throw new ValueError(
        `${entryWhere}: personal service ids must match ^[a-z][a-z0-9-]*$`,
      );
    }
    if (!isRecord(entry)) throw new ValueError(`${entryWhere}: must be an object`);
    if (entry.type === 'stdio') {
      exactKeys(entry, ['type', 'command', 'clients'], entryWhere);
      const command = stringArrayOf(entry.command, `${entryWhere}.command`);
      if (command.length === 0 || command.some((part) => part.length === 0)) {
        throw new ValueError(`${entryWhere}.command: must be a non-empty command array`);
      }
      out[id] = {
        type: 'stdio',
        command,
        clients: validatePersonalClients(entry.clients, `${entryWhere}.clients`, version),
      };
      continue;
    }
    if (entry.type === 'remote') {
      if (version === 1) {
        throw new ValueError(`${entryWhere}: remote personal services require selections schema v2`);
      }
      const keys = ['type', 'url', 'clients'];
      if (Object.hasOwn(entry, 'auth')) keys.push('auth');
      exactKeys(entry, keys, entryWhere);
      if (
        typeof entry.url !== 'string' ||
        (!entry.url.startsWith('https://') && !entry.url.startsWith('http://'))
      ) {
        throw new ValueError(`${entryWhere}.url must be an http or https URL`);
      }
      const service: PersonalRemoteServiceSelection = {
        type: 'remote',
        url: entry.url,
        clients: validatePersonalClients(entry.clients, `${entryWhere}.clients`, version),
      };
      if (Object.hasOwn(entry, 'auth')) {
        service.auth = validateRemoteAuth(entry.auth, `${entryWhere}.auth`);
      }
      out[id] = service;
      continue;
    }
    throw new ValueError(
      version === 1
        ? `${entryWhere}: type must be 'stdio' in schema v1`
        : `${entryWhere}: type must be 'stdio' or 'remote' in schema v2+`,
    );
  }
  return out;
}

function validateCatalog(
  value: unknown,
  where: string,
): Record<string, CatalogRecipeSelection> {
  if (!isRecord(value)) throw new ValueError(`${where}: must be an object`);
  const out: Record<string, CatalogRecipeSelection> = {};
  for (const [index, [id, entry]] of Object.entries(value).entries()) {
    const entryWhere = `${where}[${index}]`;
    if (!SERVICE_ID.test(id)) {
      throw new ValueError(
        `${entryWhere}: catalog recipe ids must match ^[a-z][a-z0-9-]*$`,
      );
    }
    if (!isRecord(entry)) throw new ValueError(`${entryWhere}: must be an object`);
    exactKeys(entry, ['disposition'], entryWhere);
    if (entry.disposition !== 'declined') {
      throw new ValueError(`${entryWhere}.disposition must be 'declined'`);
    }
    out[id] = { disposition: 'declined' };
  }
  return out;
}

/** Validate and normalize a versioned selections document. */
export function validateSelections(value: unknown): McpSelections {
  if (!isRecord(value)) {
    throw new ValueError('MCP selections: root must be an object');
  }
  if (!SELECTIONS_VERSIONS.includes(value.version as (typeof SELECTIONS_VERSIONS)[number])) {
    throw new ValueError(
      `MCP selections: unsupported version; supported versions are ${SELECTIONS_VERSIONS.join(', ')}`,
    );
  }
  const version = value.version as (typeof SELECTIONS_VERSIONS)[number];
  const rootKeys = version === 3
    ? ['version', 'declined', 'personal', 'catalog']
    : ['version', 'declined', 'personal'];
  exactKeys(value, rootKeys, 'MCP selections');
  const out: McpSelections = {
    version,
    declined: validateDeclined(value.declined, 'MCP selections.declined'),
    personal: validatePersonal(value.personal, 'MCP selections.personal', version),
  };
  if (version === 3) {
    out.catalog = validateCatalog(value.catalog, 'MCP selections.catalog');
  }
  return out;
}

/** Read the selections file; absence is an empty document, never a write. */
export function readSelections(path: string): McpSelections {
  const safePath = resolvePhysicalSelectionsPath(path);
  if (!existsSync(safePath)) return emptySelections();
  let text: string;
  try {
    text = readText(safePath);
  } catch {
    throw new ValueError(
      'Unreadable MCP selections file; preserve and review',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ValueError(
      'Unreadable MCP selections file; preserve and review',
    );
  }
  try {
    return validateSelections(parsed);
  } catch (error) {
    if (error instanceof ValueError) {
      throw new ValueError(
        `Invalid MCP selections file: ${error.message}; preserve and review`,
      );
    }
    throw error;
  }
}

/** Write a validated selections document atomically. */
export function writeSelections(path: string, selections: McpSelections): void {
  const safePath = resolvePhysicalSelectionsPath(path);
  const validated = validateSelections(selections);
  try {
    atomicWrite(safePath, `${pyJson(validated, 2)}\n`);
  } catch (error) {
    if (error instanceof ValueError) throw error;
    throw new ValueError(
      'Unable to write MCP selections file; verify directory and file permissions outside every checkout',
    );
  }
}

/** Whether this exact client registration already has a declined choice. */
export function declinedSelection(
  selections: McpSelections,
  client: string,
  name: string,
): DeclinedSelection | null {
  const key = selectionKey(client, name);
  return Object.hasOwn(selections.declined, key)
    ? selections.declined[key]
    : null;
}

/** Return a copy with one declined registration choice recorded. */
export function withDeclinedSelection(
  selections: McpSelections,
  client: SelectionClient,
  name: string,
  disposition: DeclinedDisposition,
): McpSelections {
  const copy = structuredClone(selections) as McpSelections;
  copy.declined[selectionKey(client, name)] = { client, name, disposition };
  return copy;
}

/**
 * Return a copy with one personal service selection recorded.
 *
 * Schema v1 files upgrade to v2 when the entry needs a v2 capability (a
 * remote service or a `t3` client target); v2 files stay v2 and legacy v3
 * files keep their version and `catalog` section untouched.
 */
export function withPersonalSelection(
  selections: McpSelections,
  id: string,
  entry: PersonalServiceSelection,
): McpSelections {
  const copy = structuredClone(selections) as McpSelections;
  if (
    copy.version === 1 &&
    (entry.type === 'remote' || Object.hasOwn(entry.clients, 't3'))
  ) {
    copy.version = 2;
  }
  copy.personal[id] = structuredClone(entry);
  return copy;
}

function canonicalPath(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    const parent = dirname(current);
    if (parent === current) break;
    missing.unshift(basename(current));
    current = parent;
    if (existsSync(current)) break;
  }
  return join(realpathSync(current), ...missing);
}

/** `candidate` is `base` itself or nested inside it (lexical comparison). */
function isInside(base: string, candidate: string): boolean {
  const rel = relative(base, candidate);
  return (
    rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

/**
 * Resolve `rawPath` segment by segment into a physical, symlink-free
 * absolute path for the machine-local selections file. Intermediate
 * directory symlinks expand BEFORE any `..` segment collapses, so a link
 * can never smuggle the walk somewhere its lexical spelling hid (for
 * example `dir/../evil.json` where `dir` points inside a refused base).
 * A `next` or resolved component contained by a `refusedBases` entry
 * refuses — the selections file must stay machine-local outside every
 * checkout.
 */
function safeLstat(target: string) {
  try {
    return lstatSync(target, { throwIfNoEntry: false });
  } catch {
    throw new ValueError(
      'Unreadable MCP selections path; verify permissions outside every checkout',
    );
  }
}

function safeStat(target: string) {
  try {
    return statSync(target);
  } catch {
    throw new ValueError(
      'Unreadable MCP selections path; verify permissions outside every checkout',
    );
  }
}

function resolvePhysicalSelectionsPath(
  rawPath: string,
  refusedBases: readonly string[] = [],
): string {
  if (rawPath.trim() === '') {
    throw new ValueError(
      'MCP selections path must name a regular file outside every checkout',
    );
  }
  const insideRefused = (candidate: string): boolean =>
    refusedBases.some((base) => isInside(base, candidate));
  const refuseInside = (): never => {
    throw new ValueError(
      'MCP selections file is inside the checkout; it must stay machine-local outside every checkout',
    );
  };
  let current: string;
  let rest: string;
  if (isAbsolute(rawPath)) {
    const root = parse(rawPath).root;
    try {
      current = existsSync(root) ? realpathSync(root) : root;
    } catch {
      throw new ValueError(
        'Unreadable MCP selections path; verify permissions outside every checkout',
      );
    }
    rest = rawPath.slice(root.length);
  } else {
    current = realpathSync(process.cwd());
    rest = rawPath;
  }
  const splitPattern = sep === '\\' ? /[/\\]+/ : /\/+/;
  const trailingSep = sep === '\\' ? /[/\\]$/ : /\/$/;
  const trailingDot = sep === '\\' ? /(?:^|[/\\])\.{1,2}$/ : /(?:^|\/)\.{1,2}$/;
  const parts = rest.split(splitPattern).filter((part) => part !== '');
  for (const [index, part] of parts.entries()) {
    if (part === '.') continue;
    if (part === '..') {
      const stat = safeLstat(current);
      if (stat !== undefined) {
        try {
          current = realpathSync(current);
        } catch {
          throw new ValueError(
            'MCP selections path traverses an unusable symbolic link; use a regular file outside every checkout',
          );
        }
      }
      current = dirname(current);
      if (insideRefused(current)) refuseInside();
      continue;
    }
    const isLast = index === parts.length - 1;
    const next = join(current, part);
    if (insideRefused(next)) refuseInside();
    const stat = safeLstat(next);
    if (stat === undefined) {
      current = next;
    } else if (stat.isSymbolicLink()) {
      if (isLast) {
        throw new ValueError(
          'MCP selections file must not be a symbolic link; use a regular file outside every checkout',
        );
      }
      try {
        current = realpathSync(next);
      } catch {
        throw new ValueError(
          'MCP selections path traverses an unusable symbolic link; use a regular file outside every checkout',
        );
      }
      if (!safeStat(current).isDirectory()) {
        throw new ValueError(
          'MCP selections path parent must be a directory outside every checkout',
        );
      }
      if (insideRefused(current)) refuseInside();
    } else if (isLast && !stat.isFile()) {
      throw new ValueError(
        'MCP selections path must be a regular file outside every checkout',
      );
    } else if (!isLast && !stat.isDirectory()) {
      throw new ValueError(
        'MCP selections path parent must be a directory outside every checkout',
      );
    } else {
      try {
        current = realpathSync(next);
      } catch {
        throw new ValueError(
          'Unreadable MCP selections path; verify permissions outside every checkout',
        );
      }
    }
  }
  if (
    parts.length === 0 ||
    trailingSep.test(rawPath) ||
    trailingDot.test(rawPath) ||
    safeLstat(current)?.isDirectory() === true
  ) {
    throw new ValueError(
      'MCP selections path must name a regular file outside every checkout',
    );
  }
  return current;
}

function hasGitCheckoutAncestor(safePath: string): boolean {
  let dir = dirname(safePath);
  for (;;) {
    if (
      basename(dir) === '.git' ||
      safeLstat(join(dir, '.git')) !== undefined
    ) {
      return true;
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * Refuse a machine-local output path inside the checkout — lexically,
 * through any intermediate symlink, through a `..` that collapses
 * back into it, and inside any Git checkout or sibling worktree — then
 * return the resolved physical selections path that every read, write,
 * lock and digest must share so no caller can operate on a divergent
 * lexical spelling.
 */
export function assertOutsideCheckout(root: string, path: string): string {
  const resolvedRoot = resolve(root);
  const canonRoot = canonicalPath(root);
  const refuse = (): never => {
    throw new ValueError(
      'MCP selections file is inside the checkout; it must stay machine-local outside every checkout',
    );
  };
  const resolvedInput = resolve(path);
  if (isInside(resolvedRoot, resolvedInput) || isInside(canonRoot, resolvedInput)) {
    refuse();
  }
  const safePath = resolvePhysicalSelectionsPath(path, [
    resolvedRoot,
    canonRoot,
  ]);
  if (
    isInside(resolvedRoot, safePath) ||
    isInside(canonRoot, safePath) ||
    isInside(canonRoot, canonicalPath(safePath))
  ) {
    refuse();
  }
  if (hasGitCheckoutAncestor(safePath)) {
    throw new ValueError(
      'MCP selections file is inside a Git checkout or worktree; it must stay machine-local outside every checkout',
    );
  }
  return safePath;
}
