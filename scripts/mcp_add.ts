/**
 * Lean generic `mcp_configure add` flow (issue #91).
 *
 * Previews and applies one reviewed MCP service addition to either the project
 * manifest (`.agents/mcp-requirements.json`) or machine-local personal
 * selections (`mcp-selections.json` outside the checkout).
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import * as mcpRequirements from './mcp_requirements.ts';
import { jsonDiff } from './mcp_manifest_adoption.ts';
import {
  assertOutsideCheckout, emptySelections, readSelections, SELECTION_CLIENTS,
  validateSelections, writeSelections,
  type McpSelections, type PersonalClientSelection, type PersonalServiceSelection, type SelectionClient,
} from './mcp_selections.ts';
import { atomicWrite } from './lib/atomic.ts';
import { ValueError } from './lib/pyerrors.ts';
import { pyJson } from './lib/pyjson.ts';
import { PyFloat } from './lib/pyloads.ts';
import { probeRegularFile } from './lib/regular_file.ts';

export const ADD_KIND = 'mcp-add';
export const ADD_VERSION = 1;

const SERVICE_ID = /^[a-z][a-z0-9-]*$/;
const VISIBLE_TEXT = /[^\t-\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;
const ASCII_CONTROL = /[\x00-\x1f\x7f]/;
const PROJECT_KEYS = [
  'version', 'layer', 'id', 'purpose', 'connection', 'required',
  'workflows', 'guidance', 'credential_refs', 'verification', 'clients',
];
const PERSONAL_KEYS = ['version', 'layer', 'id', 'purpose', 'connection', 'clients'];
const CLIENT_DOC: Record<SelectionClient, string> = {
  claude: 'claude.md', codex: 'codex.md', opencode: 'opencode.md',
  antigravity: 'antigravity.md', t3: 't3-code-setup-actions.md',
};
const DEFAULT_DOCS = ['mcp-requirements.md', 'claude.md'];

type JsonObject = Record<string, unknown>;

export interface ProjectAddInput {
  version: typeof ADD_VERSION; layer: 'project'; id: string; purpose: string;
  connection: JsonObject; required: boolean; workflows: string[];
  guidance?: string[]; credential_refs?: string[]; verification?: unknown; clients?: SelectionClient[];
}
export interface PersonalAddInput {
  version: typeof ADD_VERSION; layer: 'personal'; id: string; purpose?: string;
  connection: { type: 'remote'; url: string; auth?: JsonObject } | { type: 'stdio'; command: string[] };
  clients: Partial<Record<SelectionClient, PersonalClientSelection>>;
}
export type AddInput = ProjectAddInput | PersonalAddInput;
export interface SelectionsSnapshot { present: boolean; selections: McpSelections; beforeDigest: string | null; }

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof PyFloat);
const sha256 = (data: string | Buffer): string =>
  `sha256:${createHash('sha256').update(data).digest('hex')}`;

function toPlain(value: unknown): unknown {
  if (value instanceof Map) return Object.fromEntries([...value.entries()].map(([k, v]) => [k, toPlain(v)]));
  if (Array.isArray(value)) return value.map(toPlain);
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toPlain(v)]));
  return typeof value === 'bigint' ? Number(value) : value;
}

function asObject(value: unknown, where: string): JsonObject {
  if (!isObject(value)) throw new ValueError(`${where} must be an object`);
  return value;
}
function checkKeys(value: JsonObject, allowed: readonly string[], where: string): void {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length) throw new ValueError(`${where}: unexpected field(s) ${extra.join(', ')}`);
}
function asVisibleText(value: unknown, where: string): string {
  if (typeof value !== 'string' || !VISIBLE_TEXT.test(value)) throw new ValueError(`${where} must be a non-empty visible string`);
  return value;
}
function asClient(value: unknown, where: string): SelectionClient {
  if (typeof value !== 'string' || !(SELECTION_CLIENTS as readonly string[]).includes(value)) {
    throw new ValueError(`${where} must be one of ${SELECTION_CLIENTS.join(', ')}`);
  }
  return value as SelectionClient;
}
function asClientList(value: unknown, where: string): SelectionClient[] {
  if (!Array.isArray(value) || !value.length) throw new ValueError(`${where} must be a non-empty array of client names`);
  const seen = new Set<SelectionClient>();
  return value.map((entry, index) => {
    const client = asClient(entry, `${where}[${index}]`);
    if (seen.has(client)) throw new ValueError(`${where} contains duplicate client '${client}'`);
    seen.add(client);
    return client;
  });
}

function safeStrings(value: unknown, where: string, nonEmpty = false): string[] {
  if (!Array.isArray(value)) throw new ValueError(`${where} must be an array of strings`);
  if (nonEmpty && value.length === 0) throw new ValueError(`${where} must be a non-empty array`);
  return value.map((entry, index) => {
    if (typeof entry !== 'string') throw new ValueError(`${where}[${index}] must be a string`);
    if (nonEmpty && entry.length === 0) throw new ValueError(`${where}[${index}] must not be empty`);
    if (ASCII_CONTROL.test(entry)) throw new ValueError(`${where}[${index}] must not contain ASCII control characters`);
    return entry;
  });
}

function parsePersonalClients(value: unknown, where: string): Partial<Record<SelectionClient, PersonalClientSelection>> {
  const clients: Partial<Record<SelectionClient, PersonalClientSelection>> = {};
  if (Array.isArray(value)) {
    for (const client of asClientList(value, where)) clients[client] = { args: [] };
    return clients;
  }
  const mapping = asObject(value, where);
  const keys = Object.keys(mapping);
  if (!keys.length) throw new ValueError(`${where} must name at least one client`);
  for (const key of keys.sort()) {
    const client = asClient(key, `${where}.${key}`);
    const entry = asObject(mapping[key], `${where}.${key}`);
    checkKeys(entry, ['args'], `${where}.${key}`);
    if (!Object.hasOwn(entry, 'args')) throw new ValueError(`${where}.${key}: missing required field 'args'`);
    clients[client] = { args: safeStrings(entry.args, `${where}.${key}.args`) };
  }
  return clients;
}

function parsePersonalConnection(connection: JsonObject, where: string): PersonalAddInput['connection'] {
  if (connection.type === 'remote') {
    checkKeys(connection, ['type', 'url', 'auth'], where);
    const url = connection.url;
    if (typeof url !== 'string' || !url || url.trim() !== url || ASCII_CONTROL.test(url)) {
      throw new ValueError(`${where}.url must be an http or https URL without control characters`);
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new ValueError(`${where}.url is not a valid URL`);
    }
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
        (!url.startsWith('https://') && !url.startsWith('http://')) || !parsed.hostname) {
      throw new ValueError(`${where}.url must be an http or https URL with a non-empty host`);
    }
    if (parsed.username !== '' || parsed.password !== '' || /^https?:\/\/[^/?#]*@/.test(url)) {
      throw new ValueError(`${where}.url must not embed credentials; use auth.credential_ref instead`);
    }
    const out: { type: 'remote'; url: string; auth?: JsonObject } = { type: 'remote', url };
    if (Object.hasOwn(connection, 'auth')) out.auth = asObject(connection.auth, `${where}.auth`);
    return out;
  }
  if (connection.type === 'stdio') {
    checkKeys(connection, ['type', 'command'], where);
    return { type: 'stdio', command: safeStrings(connection.command, `${where}.command`, true) };
  }
  throw new ValueError(`${where}.type must be 'remote' or 'stdio'`);
}

/** Validate and normalize structured input for `mcp_configure add`. */
export function parseAddInput(value: unknown): AddInput {
  const root = asObject(toPlain(value), 'add input');
  if (root.version !== ADD_VERSION) {
    throw new ValueError(`add input: unsupported version ${JSON.stringify(root.version)}`);
  }
  if (root.layer !== 'project' && root.layer !== 'personal') {
    throw new ValueError("add input.layer must be 'project' or 'personal'");
  }
  if (typeof root.id !== 'string' || !SERVICE_ID.test(root.id)) {
    throw new ValueError('add input.id must match ^[a-z][a-z0-9-]*$');
  }
  const connection = asObject(root.connection, 'add input.connection');
  if (root.layer === 'project') {
    checkKeys(root, PROJECT_KEYS, 'add input');
    const out: ProjectAddInput = {
      version: ADD_VERSION, layer: 'project', id: root.id,
      purpose: asVisibleText(root.purpose, 'add input.purpose'),
      connection, required: false, workflows: ['*'],
    };
    if (Object.hasOwn(root, 'required')) {
      if (typeof root.required !== 'boolean') throw new ValueError('add input.required must be a boolean');
      out.required = root.required;
    }
    if (Object.hasOwn(root, 'workflows')) {
      if (!Array.isArray(root.workflows) || !root.workflows.length || root.workflows.some((w) => typeof w !== 'string')) {
        throw new ValueError('add input.workflows must be a non-empty array of strings');
      }
      out.workflows = [...root.workflows];
    }
    if (Object.hasOwn(root, 'guidance')) {
      if (!Array.isArray(root.guidance)) throw new ValueError('add input.guidance must be an array of repo-relative paths');
      out.guidance = [...root.guidance] as string[];
    }
    if (Object.hasOwn(root, 'credential_refs')) {
      if (!Array.isArray(root.credential_refs)) throw new ValueError('add input.credential_refs must be an array of env-var names');
      out.credential_refs = [...root.credential_refs] as string[];
    }
    if (Object.hasOwn(root, 'verification')) {
      if (typeof root.verification !== 'string' && !isObject(root.verification)) {
        throw new ValueError('add input.verification must be a string or object');
      }
      out.verification = root.verification;
    }
    if (Object.hasOwn(root, 'clients')) out.clients = asClientList(root.clients, 'add input.clients');
    return out;
  }
  checkKeys(root, PERSONAL_KEYS, 'add input');
  if (!Object.hasOwn(root, 'clients')) throw new ValueError("add input: missing required field 'clients'");
  const out: PersonalAddInput = {
    version: ADD_VERSION, layer: 'personal', id: root.id,
    connection: parsePersonalConnection(connection, 'add input.connection'),
    clients: parsePersonalClients(root.clients, 'add input.clients'),
  };
  if (Object.hasOwn(root, 'purpose')) out.purpose = asVisibleText(root.purpose, 'add input.purpose');
  return out;
}

const sortRecord = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));

function sortSelections(selections: McpSelections): McpSelections {
  const sorted: McpSelections = {
    version: selections.version,
    declined: sortRecord(selections.declined),
    personal: sortRecord(selections.personal),
  };
  if (selections.catalog !== undefined) sorted.catalog = sortRecord(selections.catalog);
  return sorted;
}

/** Probe and read a machine-local selections file without creating it. */
export function readSelectionsSnapshot(path: string): SelectionsSnapshot {
  const probe = probeRegularFile(path);
  if (probe.state === 'absent') return { present: false, selections: emptySelections(), beforeDigest: null };
  if (probe.state !== 'file') {
    const problem = probe.state === 'unusual' ? `is ${probe.description}` : 'cannot be inspected';
    throw new ValueError(`MCP selections file ${path} ${problem}; it was not read`);
  }
  const selections = readSelections(path);
  return { present: true, selections, beforeDigest: sha256(pyJson(sortSelections(selections))) };
}

function manifestSnapshot(root: string) {
  const path = join(root, mcpRequirements.MANIFEST);
  const dirStat = lstatSync(dirname(path), { throwIfNoEntry: false });
  if (dirStat && !dirStat.isDirectory()) {
    throw new ValueError(`${mcpRequirements.MANIFEST} parent directory is not a directory`);
  }
  const lexical = lstatSync(path, { throwIfNoEntry: false });
  if (lexical && !lexical.isFile()) {
    const probe = probeRegularFile(path);
    const problem = probe.state === 'unusual' ? `is ${probe.description}` : 'is not a regular file';
    throw new ValueError(`${mcpRequirements.MANIFEST} ${problem}; it was not read`);
  }
  if (!lexical) return { path, document: null as JsonObject | null, digest: null as string | null };
  return {
    path,
    document: toPlain(mcpRequirements.loadManifest(root)) as JsonObject,
    digest: sha256(readFileSync(path)),
  };
}

function resolveGuidance(root: string, clients?: readonly SelectionClient[]): string[] {
  const findDoc = (docName: string) =>
    [`.agent-workflows/docs/${docName}`, `docs/${docName}`].find((p) => existsSync(join(root, ...p.split('/')))) ?? null;
  const resolved: string[] = [];
  for (const client of clients ?? []) {
    const doc = findDoc(CLIENT_DOC[client]);
    if (doc !== null && !resolved.includes(doc)) resolved.push(doc);
  }
  if (resolved.length) return resolved;
  for (const docName of DEFAULT_DOCS) {
    const doc = findDoc(docName);
    if (doc !== null) return [doc];
  }
  throw new ValueError(
    'no shipped toolkit guidance document exists in this repository; pass explicit repo-relative guidance paths in the add input',
  );
}

function buildNextSteps(input: AddInput): string[] {
  const targets = input.layer === 'personal' ? Object.keys(input.clients) : (input.clients ?? []);
  const checkout = targets.filter((client) => client !== 't3');
  const steps: string[] = [];
  if (checkout.length > 0 || targets.length === 0) {
    const clientsArg = checkout.length > 0 ? checkout.join(',') : 'claude,codex,opencode';
    steps.push(
      `node .agent-workflows/bin/agent-workflows.ts mcp_configure check --root . --clients ${clientsArg}`,
      `node .agent-workflows/bin/agent-workflows.ts mcp_configure plan --root . --clients ${clientsArg} --mapping MAPPING_JSON --out PLAN_JSON`,
      'node .agent-workflows/bin/agent-workflows.ts mcp_configure apply --plan PLAN_JSON --confirm',
    );
  }
  if (targets.includes('t3')) {
    steps.push(
      'node .agent-workflows/bin/agent-workflows.ts mcp_configure check --root . --clients t3 --mapping MAPPING_JSON --machine MACHINE_JSON --t3-state T3_STATE_JSON --inventory INVENTORY_JSON',
    );
  }
  const machineLocalProject = input.layer === 'project' &&
    (Object.hasOwn(input.connection, 'local_config_ref') || Object.hasOwn(input.connection, 'command_ref'));
  if (input.layer === 'personal' || machineLocalProject) {
    steps.push('Ensure generated client files stay ignored in .gitignore before applying machine-local or personal registrations.');
  }
  return steps;
}

/** Build an add preview without writing any files. */
export function buildMcpAdd(options: {
  root: string;
  input: unknown;
  selections: unknown;
  selectionsPresent?: boolean;
}) {
  const root = resolve(options.root);
  const input = parseAddInput(options.input);
  const selections = validateSelections(toPlain(options.selections));
  const selectionsPresent = options.selectionsPresent ?? true;
  const currentSelections = sortSelections(selections);
  const currentSelectionsDigest = selectionsPresent ? sha256(pyJson(currentSelections)) : null;
  const currentManifest = manifestSnapshot(root);
  const existingServices = (currentManifest.document?.services ?? []) as JsonObject[];

  if (existingServices.some((service) => service.id === input.id)) {
    throw new ValueError(`service id '${input.id}' already exists in ${mcpRequirements.MANIFEST}; refusing to overwrite existing declaration`);
  }
  if (Object.hasOwn(selections.personal, input.id)) {
    throw new ValueError(`service id '${input.id}' already exists in machine-local personal selections; refusing duplicate or cross-layer entry`);
  }

  let manifest = {
    path: mcpRequirements.MANIFEST, present: currentManifest.document !== null, create: false,
    before_digest: currentManifest.digest, document: null as JsonObject | null, json_diff: [] as JsonObject[],
  };
  let selectionsOut = {
    present: selectionsPresent, create: false, before_digest: currentSelectionsDigest,
    document: currentSelections, json_diff: [] as JsonObject[],
  };

  if (input.layer === 'project') {
    const verification = input.verification === undefined
      ? { description: `Perform a bounded read-only inspection of the ${input.id} MCP service through its configured client; do not mutate service or project state.`, read_only: true }
      : typeof input.verification === 'string'
        ? { description: input.verification, read_only: true }
        : input.verification;
    const service: JsonObject = {
      id: input.id, purpose: input.purpose, required: input.required, workflows: input.workflows,
      guidance: input.guidance ?? resolveGuidance(root, input.clients), connection: input.connection,
      ...(input.credential_refs !== undefined ? { credential_refs: input.credential_refs } : {}),
      verification,
    };
    const nextManifest = { version: mcpRequirements.SUPPORTED_VERSION, services: [...existingServices, service] };
    const problems = mcpRequirements.diagnostics(nextManifest, root);
    if (problems.length) {
      throw new ValueError(`Invalid project MCP service '${input.id}':\n${problems.map((p) => `- ${p}`).join('\n')}`);
    }
    manifest = { ...manifest, create: currentManifest.document === null, document: nextManifest, json_diff: jsonDiff(currentManifest.document, nextManifest) };
  } else {
    const entry: PersonalServiceSelection = input.connection.type === 'remote'
      ? { type: 'remote', url: input.connection.url, ...(input.connection.auth !== undefined ? { auth: input.connection.auth as never } : {}), clients: input.clients }
      : { type: 'stdio', command: input.connection.command, clients: input.clients };
    const next = structuredClone(selections) as McpSelections;
    next.personal[input.id] = entry;
    if (!selectionsPresent) {
      next.version = 2;
      delete next.catalog;
    } else if (next.version === 1 && (entry.type === 'remote' || entry.clients.t3 !== undefined)) {
      next.version = 2;
    }
    const nextSelections = sortSelections(validateSelections(next));
    selectionsOut = { ...selectionsOut, create: !selectionsPresent, document: nextSelections, json_diff: jsonDiff(selectionsPresent ? currentSelections : null, nextSelections) };
  }

  return {
    kind: ADD_KIND, version: ADD_VERSION, confirmed: false, layer: input.layer, service_id: input.id,
    ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
    manifest, selections: selectionsOut, next_steps: buildNextSteps(input),
    notes: [
      'preview only: neither the project manifest nor the machine-local selections file is written without --confirm and --preview-digest',
      'add records the service declaration or personal selection only; native client configuration still uses check, plan, and confirmed apply',
    ],
  };
}

/** Apply a reviewed `mcp-add` preview after re-verifying file digests. */
export function applyMcpAdd(previewInput: unknown, options: { root: string; selectionsPath: string }): JsonObject {
  const preview = asObject(toPlain(previewInput), 'add preview');
  if (preview.kind !== ADD_KIND || preview.version !== ADD_VERSION) {
    throw new ValueError('add preview is not a version 1 mcp-add document');
  }
  const root = resolve(options.root);
  assertOutsideCheckout(root, options.selectionsPath);
  const manifestInfo = asObject(preview.manifest, 'add preview.manifest');
  const selectionsInfo = asObject(preview.selections, 'add preview.selections');

  const currentManifest = manifestSnapshot(root);
  if (currentManifest.digest !== manifestInfo.before_digest) {
    throw new ValueError('project manifest changed since preview; review a fresh diff before applying — no files written');
  }
  const currentSelections = readSelectionsSnapshot(options.selectionsPath);
  if (currentSelections.present !== selectionsInfo.present || currentSelections.beforeDigest !== selectionsInfo.before_digest) {
    throw new ValueError('machine selections changed since preview; review a fresh diff before applying — no files written');
  }

  const written: string[] = [];
  if (Array.isArray(manifestInfo.json_diff) && manifestInfo.json_diff.length) {
    const document = asObject(manifestInfo.document, 'add preview.manifest.document');
    const before = (currentManifest.document?.services ?? []) as JsonObject[];
    if (!Array.isArray(document.services) || document.services.length !== before.length + 1 ||
        pyJson(document.services.slice(0, before.length)) !== pyJson(before) ||
        mcpRequirements.diagnostics(document, root).length > 0) {
      throw new ValueError('add may only append one valid service to the project manifest');
    }
    atomicWrite(currentManifest.path, `${pyJson(document, 2)}\n`, { createOnly: currentManifest.document === null });
    written.push(mcpRequirements.MANIFEST);
  }
  if (Array.isArray(selectionsInfo.json_diff) && selectionsInfo.json_diff.length) {
    writeSelections(options.selectionsPath, validateSelections(selectionsInfo.document));
    written.push(options.selectionsPath);
  }
  return {
    kind: ADD_KIND, version: ADD_VERSION, applied: true, layer: preview.layer,
    service_id: preview.service_id, written, preview, next_steps: preview.next_steps,
  };
}
