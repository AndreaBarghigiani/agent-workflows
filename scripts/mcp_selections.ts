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
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWrite } from './lib/atomic.ts';
import { ValueError } from './lib/pyerrors.ts';
import { readText } from './lib/pyio.ts';
import { pyJson } from './lib/pyjson.ts';

export const SELECTIONS_VERSION = 1;
export const SELECTIONS_BASENAME = 'mcp-selections.json';
export const SELECTION_CLIENTS = [
  'claude',
  'codex',
  'opencode',
  'antigravity',
] as const;

export type SelectionClient = (typeof SELECTION_CLIENTS)[number];
export type DeclinedDisposition = 'ignore' | 'personal';

export interface DeclinedSelection {
  client: SelectionClient;
  name: string;
  disposition: DeclinedDisposition;
}

export interface PersonalClientSelection {
  args: string[];
}

export interface PersonalServiceSelection {
  type: 'stdio';
  command: string[];
  clients: Partial<Record<SelectionClient, PersonalClientSelection>>;
}

export interface McpSelections {
  version: typeof SELECTIONS_VERSION;
  declined: Record<string, DeclinedSelection>;
  personal: Record<string, PersonalServiceSelection>;
}

const SERVICE_ID = /^[a-z][a-z0-9-]*$/;
const NO_CONTROLS = /^[^\x00-\x1f]+$/;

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
    throw new ValueError(`${where}: unexpected field(s) ${extra.join(', ')}`);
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
      `declined key ${JSON.stringify(key)} must be '<client>/<url-encoded-registration-name>'`,
    );
  }
  try {
    return [key.slice(0, slash), decodeURIComponent(key.slice(slash + 1))];
  } catch {
    throw new ValueError(
      `declined key ${JSON.stringify(key)} contains malformed percent encoding`,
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
  for (const [key, entry] of Object.entries(value)) {
    const entryWhere = `${where}.${key}`;
    if (!isRecord(entry)) throw new ValueError(`${entryWhere}: must be an object`);
    exactKeys(entry, ['client', 'name', 'disposition'], entryWhere);
    const [keyClient, keyName] = splitSelectionKey(key);
    const client = clientOf(entry.client, entryWhere);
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

function validatePersonal(
  value: unknown,
  where: string,
): Record<string, PersonalServiceSelection> {
  if (!isRecord(value)) throw new ValueError(`${where}: must be an object`);
  const out: Record<string, PersonalServiceSelection> = {};
  for (const [id, entry] of Object.entries(value)) {
    const entryWhere = `${where}.${id}`;
    if (!SERVICE_ID.test(id)) {
      throw new ValueError(
        `${entryWhere}: personal service ids must match ^[a-z][a-z0-9-]*$`,
      );
    }
    if (!isRecord(entry)) throw new ValueError(`${entryWhere}: must be an object`);
    exactKeys(entry, ['type', 'command', 'clients'], entryWhere);
    if (entry.type !== 'stdio') {
      throw new ValueError(`${entryWhere}: type must be 'stdio' in schema v1`);
    }
    const command = stringArrayOf(entry.command, `${entryWhere}.command`);
    if (command.length === 0 || command.some((part) => part.length === 0)) {
      throw new ValueError(`${entryWhere}.command: must be a non-empty command array`);
    }
    if (!isRecord(entry.clients) || Object.keys(entry.clients).length === 0) {
      throw new ValueError(`${entryWhere}.clients: must name at least one client`);
    }
    const clients: Partial<Record<SelectionClient, PersonalClientSelection>> = {};
    for (const [clientName, clientEntry] of Object.entries(entry.clients)) {
      const clientWhere = `${entryWhere}.clients.${clientName}`;
      const client = clientOf(clientName, clientWhere);
      if (!isRecord(clientEntry)) {
        throw new ValueError(`${clientWhere}: must be an object`);
      }
      exactKeys(clientEntry, ['args'], clientWhere);
      clients[client] = { args: stringArrayOf(clientEntry.args, `${clientWhere}.args`) };
    }
    out[id] = { type: 'stdio', command, clients };
  }
  return out;
}

/** Validate and normalize a versioned selections document. */
export function validateSelections(value: unknown): McpSelections {
  if (!isRecord(value)) {
    throw new ValueError('MCP selections: root must be an object');
  }
  exactKeys(value, ['version', 'declined', 'personal'], 'MCP selections');
  if (value.version !== SELECTIONS_VERSION) {
    throw new ValueError(
      `MCP selections: unsupported version ${JSON.stringify(value.version)}; supported version is ${SELECTIONS_VERSION}`,
    );
  }
  return {
    version: SELECTIONS_VERSION,
    declined: validateDeclined(value.declined, 'MCP selections.declined'),
    personal: validatePersonal(value.personal, 'MCP selections.personal'),
  };
}

/** Read the selections file; absence is an empty document, never a write. */
export function readSelections(path: string): McpSelections {
  if (!existsSync(path)) return emptySelections();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readText(path));
  } catch (error) {
    throw new ValueError(
      `Unreadable MCP selections file ${path}: ${(error as Error).message}; preserve and review`,
    );
  }
  try {
    return validateSelections(parsed);
  } catch (error) {
    if (error instanceof ValueError) {
      throw new ValueError(
        `Invalid MCP selections file ${path}: ${error.message}; preserve and review`,
      );
    }
    throw error;
  }
}

/** Write a validated selections document atomically. */
export function writeSelections(path: string, selections: McpSelections): void {
  const validated = validateSelections(selections);
  atomicWrite(path, `${pyJson(validated, 2)}\n`);
}

/** Whether this exact client registration already has a declined choice. */
export function declinedSelection(
  selections: McpSelections,
  client: string,
  name: string,
): DeclinedSelection | null {
  return selections.declined[selectionKey(client, name)] ?? null;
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

/** Refuse a machine-local output path inside the checkout. */
export function assertOutsideCheckout(root: string, path: string): void {
  const resolvedRoot = canonicalPath(root);
  const resolvedPath = canonicalPath(path);
  const inside = relative(resolvedRoot, resolvedPath);
  if (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)) {
    throw new ValueError(
      `MCP selections file ${path} is inside the checkout; it must stay machine-local outside every checkout`,
    );
  }
}
