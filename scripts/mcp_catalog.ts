/**
 * Known MCP service catalog and explicitly confirmed activation previews
 * (issue #12).
 *
 * The catalog is library data: identities, vendor links, connection
 * templates, per-client argument state and executable detection hints. It
 * carries no consumer identity, credential value, OAuth state or resolved
 * machine path. Reporting and preview construction write nothing. The only
 * writer is `applyCatalogActivation`, reached after the owner reviews the
 * exact manifest/selections JSON diffs and the CLI receives the matching
 * confirmation digest.
 */
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as mcpRequirements from './mcp_requirements.ts';
import { jsonDiff } from './mcp_manifest_adoption.ts';
import {
  assertOutsideCheckout,
  readSelections,
  SELECTIONS_VERSION,
  validateSelections,
  withCatalogSelection,
  writeSelections,
  type CatalogRecipeSelection,
  type McpSelections,
  type PersonalClientSelection,
  type PersonalServiceSelection,
  type SelectionClient,
} from './mcp_selections.ts';
import { atomicWrite } from './lib/atomic.ts';
import { ValueError } from './lib/pyerrors.ts';
import { pyJson } from './lib/pyjson.ts';
import { readText } from './lib/pyio.ts';

export const CATALOG_VERSION = 1;
export const CATALOG_REPORT_KIND = 'mcp-catalog-report';
export const ACTIVATION_KIND = 'mcp-catalog-activation';
export const ACTIVATION_VERSION = 1;
export const CATALOG_PATH = 'docs/mcp-catalog.json';

const SERVICE_ID = /^[a-z][a-z0-9-]*$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const WORKFLOW = /^(?:\*|[a-z][a-z0-9-]*)$/;
const CLIENTS = ['claude', 'codex', 'opencode', 'antigravity', 't3'] as const;
const VISIBLE_TEXT =
  /[^\t-\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;
const HTTPS_LINK = /^https:\/\/[^\s?#]+$/;
const MANIFEST_URL =
  /^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)*(?::[0-9]*)?(?:\/[^#?]*)?$/;
const LOCAL_CONFIG_REF = /^(?![~/])(?![\s\S]*[\x00-\x1f\\])(?![\s\S]*[A-Za-z]:[/\\])[\s\S]+(?![\s\S])/;
const REPO_PATH = /^(?!\/)(?![\s\S]*[\x00-\x1f\\])(?![\s\S]*[A-Za-z]:[/\\])[\s\S]+(?![\s\S])/;

type JsonObject = Record<string, unknown>;

export type CatalogClientStatus =
  | {
      status: 'ready';
      args: string[];
      evidence?: string;
    }
  | {
      status: 'pending';
      reason: string;
      argument_template?: string;
      evidence?: string;
    };

export type CatalogConnection =
  | {
      type: 'remote';
      url?: string;
      local_config_ref?: string;
      auth?:
        | { mechanism: 'oauth' }
        | { mechanism: 'api-key'; credential_ref: string };
    }
  | { type: 'stdio'; args: string[] };

export interface CatalogDetection {
  required: boolean;
  executables: string[];
  install_paths: Record<'linux' | 'macos' | 'windows', string[]>;
  notes?: string[];
}

export interface CatalogActivationSpec {
  connection: CatalogConnection;
  clients: Partial<Record<SelectionClient, CatalogClientStatus>>;
  detection: CatalogDetection;
}

export interface CatalogRecipe extends CatalogActivationSpec {
  id: string;
  purpose: string;
  default_layer: 'project' | 'personal';
  install_url: string;
  guidance_url: string;
  alternate_activations?: Record<string, CatalogActivationSpec>;
  project?: {
    required: boolean;
    workflows: string[];
    guidance: string[];
    verification: string;
  };
  vendor_evidence?: string[];
}

export interface McpCatalog {
  version: typeof CATALOG_VERSION;
  recipes: CatalogRecipe[];
}

export interface ExecutableDetection {
  state: 'detected' | 'missing' | 'not-required';
  executable: string | null;
  evidence: string[];
  notes: string[];
  install_url: string;
}

interface AcceptDecision {
  id: string;
  clients: string[];
  variant?: string;
  executable?: string;
  client_args?: Record<string, string[]>;
}

interface CatalogDecisions {
  version: typeof ACTIVATION_VERSION;
  accept: AcceptDecision[];
  decline: Array<{ id: string }>;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: JsonObject, keys: string[], where: string): void {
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

function stringOf(value: unknown, where: string, pattern?: RegExp): string {
  if (typeof value !== 'string' || value.length === 0 || (pattern !== undefined && !pattern.test(value))) {
    throw new ValueError(`${where}: must be a non-empty string${pattern === undefined ? '' : ' with the documented shape'}`);
  }
  return value;
}

function stringArray(value: unknown, where: string, options: { min?: number; pattern?: RegExp } = {}): string[] {
  if (
    !Array.isArray(value) ||
    value.length < (options.min ?? 0) ||
    value.some((entry) => typeof entry !== 'string' || entry.length === 0 || (options.pattern !== undefined && !options.pattern.test(entry)))
  ) {
    throw new ValueError(`${where}: must be an array of strings with the documented shape`);
  }
  return [...value] as string[];
}

function booleanOf(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') throw new ValueError(`${where}: must be a boolean`);
  return value;
}

function validateAuth(value: unknown, where: string): NonNullable<Extract<CatalogConnection, { type: 'remote' }>['auth']> {
  if (!isObject(value)) throw new ValueError(`${where}: must be an object`);
  if (value.mechanism === 'oauth') {
    exactKeys(value, ['mechanism'], where);
    return { mechanism: 'oauth' };
  }
  if (value.mechanism === 'api-key') {
    exactKeys(value, ['mechanism', 'credential_ref'], where);
    return {
      mechanism: 'api-key',
      credential_ref: stringOf(value.credential_ref, `${where}.credential_ref`, ENV_NAME),
    };
  }
  throw new ValueError(`${where}.mechanism must be 'oauth' or 'api-key'`);
}

function validateConnection(value: unknown, where: string): CatalogConnection {
  if (!isObject(value)) throw new ValueError(`${where}: must be an object`);
  if (value.type === 'stdio') {
    exactKeys(value, ['type', 'args'], where);
    return { type: 'stdio', args: stringArray(value.args, `${where}.args`) };
  }
  if (value.type === 'remote') {
    const keys = ['type'];
    if (Object.hasOwn(value, 'url')) keys.push('url');
    if (Object.hasOwn(value, 'local_config_ref')) keys.push('local_config_ref');
    if (Object.hasOwn(value, 'auth')) keys.push('auth');
    exactKeys(value, keys, where);
    const hasUrl = Object.hasOwn(value, 'url');
    const hasRef = Object.hasOwn(value, 'local_config_ref');
    if (hasUrl === hasRef) {
      throw new ValueError(`${where}: exactly one of url or local_config_ref is required`);
    }
    const out: Extract<CatalogConnection, { type: 'remote' }> = { type: 'remote' };
    if (hasUrl) out.url = stringOf(value.url, `${where}.url`, MANIFEST_URL);
    if (hasRef) out.local_config_ref = stringOf(value.local_config_ref, `${where}.local_config_ref`, LOCAL_CONFIG_REF);
    if (Object.hasOwn(value, 'auth')) out.auth = validateAuth(value.auth, `${where}.auth`);
    return out;
  }
  throw new ValueError(`${where}.type must be 'remote' or 'stdio'`);
}

function validateClient(value: unknown, where: string): CatalogClientStatus {
  if (!isObject(value)) throw new ValueError(`${where}: must be an object`);
  if (value.status === 'ready') {
    const keys = ['status', 'args'];
    if (Object.hasOwn(value, 'evidence')) keys.push('evidence');
    exactKeys(value, keys, where);
    const out: CatalogClientStatus = {
      status: 'ready',
      args: stringArray(value.args, `${where}.args`),
    };
    if (Object.hasOwn(value, 'evidence')) out.evidence = stringOf(value.evidence, `${where}.evidence`);
    return out;
  }
  if (value.status === 'pending') {
    const keys = ['status', 'reason'];
    if (Object.hasOwn(value, 'argument_template')) keys.push('argument_template');
    if (Object.hasOwn(value, 'evidence')) keys.push('evidence');
    exactKeys(value, keys, where);
    const out: CatalogClientStatus = {
      status: 'pending',
      reason: stringOf(value.reason, `${where}.reason`),
    };
    if (Object.hasOwn(value, 'argument_template')) {
      out.argument_template = stringOf(value.argument_template, `${where}.argument_template`);
    }
    if (Object.hasOwn(value, 'evidence')) out.evidence = stringOf(value.evidence, `${where}.evidence`);
    return out;
  }
  throw new ValueError(`${where}.status must be 'ready' or 'pending'`);
}

function validateDetection(value: unknown, where: string): CatalogDetection {
  if (!isObject(value)) throw new ValueError(`${where}: must be an object`);
  const keys = ['required', 'executables', 'install_paths'];
  if (Object.hasOwn(value, 'notes')) keys.push('notes');
  exactKeys(value, keys, where);
  if (!isObject(value.install_paths)) throw new ValueError(`${where}.install_paths: must be an object`);
  exactKeys(value.install_paths, ['linux', 'macos', 'windows'], `${where}.install_paths`);
  const out: CatalogDetection = {
    required: booleanOf(value.required, `${where}.required`),
    executables: stringArray(value.executables, `${where}.executables`),
    install_paths: {
      linux: stringArray(value.install_paths.linux, `${where}.install_paths.linux`),
      macos: stringArray(value.install_paths.macos, `${where}.install_paths.macos`),
      windows: stringArray(value.install_paths.windows, `${where}.install_paths.windows`),
    },
  };
  if (Object.hasOwn(value, 'notes')) out.notes = stringArray(value.notes, `${where}.notes`);
  return out;
}

function validateClientMap(
  value: unknown,
  where: string,
  projectLayer: boolean,
): Partial<Record<SelectionClient, CatalogClientStatus>> {
  if (!isObject(value) || Object.keys(value).length === 0) {
    throw new ValueError(`${where} must name at least one client`);
  }
  const clients: Partial<Record<SelectionClient, CatalogClientStatus>> = {};
  for (const [clientName, clientValue] of Object.entries(value)) {
    if (!(CLIENTS as readonly string[]).includes(clientName)) {
      throw new ValueError(`${where}.${clientName}: unsupported client`);
    }
    if (projectLayer && clientName === 't3') {
      throw new ValueError(`${where}.t3: project-layer recipes do not use the deferred t3 target`);
    }
    clients[clientName as SelectionClient] = validateClient(clientValue, `${where}.${clientName}`);
  }
  return clients;
}

function validateActivationSpec(
  value: JsonObject,
  where: string,
  projectLayer: boolean,
): CatalogActivationSpec {
  const connection = validateConnection(value.connection, `${where}.connection`);
  if (!projectLayer && connection.type === 'remote' && connection.url === undefined) {
    throw new ValueError(`${where}.connection: personal remote activations require a portable https url`);
  }
  return {
    connection,
    clients: validateClientMap(value.clients, `${where}.clients`, projectLayer),
    detection: validateDetection(value.detection, `${where}.detection`),
  };
}

function validateRecipe(value: unknown, where: string): CatalogRecipe {
  if (!isObject(value)) throw new ValueError(`${where}: must be an object`);
  const keys = [
    'id', 'purpose', 'default_layer', 'connection', 'clients', 'detection',
    'install_url', 'guidance_url',
  ];
  for (const optional of ['alternate_activations', 'project', 'vendor_evidence']) {
    if (Object.hasOwn(value, optional)) keys.push(optional);
  }
  exactKeys(value, keys, where);
  const id = stringOf(value.id, `${where}.id`, SERVICE_ID);
  if (value.default_layer !== 'project' && value.default_layer !== 'personal') {
    throw new ValueError(`${where}.default_layer must be 'project' or 'personal'`);
  }
  if (value.default_layer === 'project' && !Object.hasOwn(value, 'project')) {
    throw new ValueError(`${where}.project is required for a project-layer recipe`);
  }
  if (value.default_layer === 'personal' && Object.hasOwn(value, 'project')) {
    throw new ValueError(`${where}.project is not valid for a personal-layer recipe`);
  }
  const activation = validateActivationSpec(value, where, value.default_layer === 'project');
  const recipe: CatalogRecipe = {
    id,
    purpose: stringOf(value.purpose, `${where}.purpose`, VISIBLE_TEXT),
    default_layer: value.default_layer,
    connection: activation.connection,
    clients: activation.clients,
    detection: activation.detection,
    install_url: stringOf(value.install_url, `${where}.install_url`, HTTPS_LINK),
    guidance_url: stringOf(value.guidance_url, `${where}.guidance_url`, HTTPS_LINK),
  };
  if (Object.hasOwn(value, 'alternate_activations')) {
    if (value.default_layer === 'project') {
      throw new ValueError(`${where}.alternate_activations are not valid for a project-layer recipe`);
    }
    if (!isObject(value.alternate_activations) || Object.keys(value.alternate_activations).length === 0) {
      throw new ValueError(`${where}.alternate_activations must name at least one activation`);
    }
    const alternates: Record<string, CatalogActivationSpec> = {};
    for (const [variant, alternate] of Object.entries(value.alternate_activations)) {
      const alternateWhere = `${where}.alternate_activations.${variant}`;
      if (!SERVICE_ID.test(variant) || variant === 'default') {
        throw new ValueError(`${alternateWhere}: variant ids must match ^[a-z][a-z0-9-]*$ and must not be 'default'`);
      }
      if (!isObject(alternate)) throw new ValueError(`${alternateWhere}: must be an object`);
      exactKeys(alternate, ['connection', 'clients', 'detection'], alternateWhere);
      alternates[variant] = validateActivationSpec(alternate, alternateWhere, false);
    }
    recipe.alternate_activations = alternates;
  }
  if (Object.hasOwn(value, 'project')) {
    if (!isObject(value.project)) throw new ValueError(`${where}.project: must be an object`);
    exactKeys(value.project, ['required', 'workflows', 'guidance', 'verification'], `${where}.project`);
    recipe.project = {
      required: booleanOf(value.project.required, `${where}.project.required`),
      workflows: stringArray(value.project.workflows, `${where}.project.workflows`, { min: 1, pattern: WORKFLOW }),
      guidance: stringArray(value.project.guidance, `${where}.project.guidance`, { min: 1, pattern: REPO_PATH }),
      verification: stringOf(value.project.verification, `${where}.project.verification`, VISIBLE_TEXT),
    };
  }
  if (Object.hasOwn(value, 'vendor_evidence')) {
    recipe.vendor_evidence = stringArray(value.vendor_evidence, `${where}.vendor_evidence`);
  }
  return recipe;
}

/** Validate and normalize the library catalog document. */
export function validateCatalog(value: unknown): McpCatalog {
  if (!isObject(value)) throw new ValueError('MCP catalog: root must be an object');
  exactKeys(value, ['version', 'recipes'], 'MCP catalog');
  if (value.version !== CATALOG_VERSION) {
    throw new ValueError(`MCP catalog: unsupported version ${JSON.stringify(value.version)}`);
  }
  if (!Array.isArray(value.recipes) || value.recipes.length === 0) {
    throw new ValueError('MCP catalog.recipes: must be a non-empty array');
  }
  const recipes = value.recipes.map((entry, index) => validateRecipe(entry, `MCP catalog.recipes[${index}]`));
  const seen = new Set<string>();
  for (const recipe of recipes) {
    if (seen.has(recipe.id)) throw new ValueError(`MCP catalog: duplicate recipe id ${JSON.stringify(recipe.id)}`);
    seen.add(recipe.id);
  }
  return { version: CATALOG_VERSION, recipes };
}

/** Load the catalog shipped beside the library scripts. */
export function loadCatalog(path?: string): McpCatalog {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const catalogPath = path ?? join(dirname(scriptDir), ...CATALOG_PATH.split('/'));
  let parsed: unknown;
  try {
    parsed = JSON.parse(readText(catalogPath));
  } catch (error) {
    throw new ValueError(`cannot read the MCP catalog ${catalogPath}: ${(error as Error).message}`);
  }
  return validateCatalog(parsed);
}

function platformKey(platform: string): 'linux' | 'macos' | 'windows' {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  return 'linux';
}

function expandInstallPath(path: string, env: Record<string, string | undefined>, home: string): string {
  return path
    .replaceAll('$HOME', home)
    .replaceAll('%USERPROFILE%', env.USERPROFILE ?? home)
    .replaceAll('%LOCALAPPDATA%', env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'));
}

function executableFile(path: string, platform: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== 'win32') accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveExecutableToken(
  token: string,
  options: { platform: string; env: Record<string, string | undefined>; home: string },
): string | null {
  const expanded = expandInstallPath(token, options.env, options.home);
  if (isAbsolute(expanded) || expanded.includes('/') || expanded.includes('\\')) {
    return executableFile(expanded, options.platform) ? expanded : null;
  }
  for (const directory of (options.env.PATH ?? '').split(delimiter).filter((part) => part.length > 0)) {
    const candidate = join(directory, token);
    if (executableFile(candidate, options.platform)) return candidate;
    if (options.platform === 'win32' && executableFile(`${candidate}.exe`, options.platform)) {
      return `${candidate}.exe`;
    }
  }
  return null;
}

function activationSpec(recipe: CatalogRecipe, variant: string | undefined): CatalogActivationSpec {
  if (variant === undefined) return recipe;
  const spec = recipe.alternate_activations?.[variant];
  if (spec === undefined) {
    throw new ValueError(`catalog recipe ${JSON.stringify(recipe.id)} has no activation variant ${JSON.stringify(variant)}`);
  }
  return spec;
}

/** Detect a recipe executable through PATH and vendor-documented default paths. */
export function detectRecipeExecutable(
  recipe: CatalogRecipe,
  options: {
    platform?: string;
    env?: Record<string, string | undefined>;
    home?: string;
    variant?: string;
  } = {},
): ExecutableDetection {
  const activation = activationSpec(recipe, options.variant);
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const notes = activation.detection.notes ?? [];
  const evidence: string[] = [];
  const resolution = { platform, env, home };
  for (const token of activation.detection.executables) {
    const resolved = resolveExecutableToken(token, resolution);
    if (resolved !== null) {
      evidence.push(`executable ${JSON.stringify(token)} resolves on this machine`);
      return { state: 'detected', executable: resolved, evidence, notes, install_url: recipe.install_url };
    }
  }
  for (const candidate of activation.detection.install_paths[platformKey(platform)]) {
    const expanded = expandInstallPath(candidate, env, home);
    if (executableFile(expanded, platform)) {
      evidence.push('a vendor-documented default install path is executable');
      return { state: 'detected', executable: expanded, evidence, notes, install_url: recipe.install_url };
    }
  }
  if (!activation.detection.required) {
    return {
      state: 'not-required',
      executable: null,
      evidence: ['host executable detection is not required for this connection'],
      notes,
      install_url: recipe.install_url,
    };
  }
  return {
    state: 'missing',
    executable: null,
    evidence: ['no executable name or vendor-documented default install path resolves'],
    notes,
    install_url: recipe.install_url,
  };
}

function toPlain(value: unknown): unknown {
  if (value instanceof Map) {
    return Object.fromEntries(
      [...value.entries()].map(([key, member]) => [key, toPlain(member)]),
    );
  }
  if (Array.isArray(value)) return value.map(toPlain);
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, member]) => [key, toPlain(member)]),
    );
  }
  if (typeof value === 'bigint') return Number(value);
  return value;
}

function readManifestDocument(root: string): { present: boolean; document: JsonObject } {
  const manifest = mcpRequirements.loadManifest(root);
  if (manifest === null) {
    return { present: false, document: { version: mcpRequirements.SUPPORTED_VERSION, services: [] } };
  }
  return { present: true, document: toPlain(manifest) as JsonObject };
}

function manifestServiceIds(document: JsonObject): Set<string> {
  const services = Array.isArray(document.services) ? document.services : [];
  return new Set(
    services
      .filter((service) => isObject(service) && typeof service.id === 'string')
      .map((service) => (service as JsonObject).id as string),
  );
}

function canonicalDigest(value: unknown): string {
  return `sha256:${createHash('sha256').update(pyJson(value), 'utf8').digest('hex')}`;
}

function sortedRecord<T>(value: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
}

function sortSelections(selections: McpSelections): McpSelections {
  const sorted: McpSelections = {
    version: selections.version,
    declined: sortedRecord(selections.declined),
    personal: sortedRecord(selections.personal),
  };
  if (selections.catalog !== undefined) sorted.catalog = sortedRecord(selections.catalog);
  return sorted;
}

function recipeById(catalog: McpCatalog, id: string): CatalogRecipe | undefined {
  return catalog.recipes.find((recipe) => recipe.id === id);
}

function catalogSuppression(
  recipe: CatalogRecipe,
  manifestIds: Set<string>,
  selections: McpSelections,
): string[] {
  const reasons: string[] = [];
  const catalogChoice: CatalogRecipeSelection | undefined = selections.catalog?.[recipe.id];
  if (catalogChoice?.disposition === 'declined') {
    reasons.push('declined in the machine-local catalog selections');
  }
  if (recipe.default_layer === 'project' && manifestIds.has(recipe.id)) {
    reasons.push('already declared in the project MCP requirements manifest');
  }
  if (recipe.default_layer === 'personal' && selections.personal[recipe.id] !== undefined) {
    reasons.push('already present in the machine-local personal selections');
  }
  if (recipe.default_layer === 'personal' && manifestIds.has(recipe.id)) {
    reasons.push('a project manifest service with the same id already exists');
  }
  if (recipe.default_layer === 'project' && selections.personal[recipe.id] !== undefined) {
    reasons.push('a machine-local personal service with the same id already exists');
  }
  return reasons;
}

function publicDetection(detection: ExecutableDetection): JsonObject {
  return {
    state: detection.state,
    evidence: detection.evidence,
    notes: detection.notes,
    install_url: detection.install_url,
  };
}

/** Read-only catalog offer report used by the configure-mcp question flow. */
export function buildCatalogReport(options: {
  root: string;
  selections: McpSelections;
  catalog?: McpCatalog;
  platform?: string;
  env?: Record<string, string | undefined>;
  home?: string;
}): JsonObject {
  const root = resolve(options.root);
  const catalog = options.catalog ?? loadCatalog();
  const selections = validateSelections(structuredClone(options.selections));
  const manifest = readManifestDocument(root);
  const manifestIds = manifestServiceIds(manifest.document);
  const recipes = catalog.recipes.map((recipe) => {
    const suppression = catalogSuppression(recipe, manifestIds, selections);
    const publicClients = (clients: Partial<Record<SelectionClient, CatalogClientStatus>>) => Object.fromEntries(
      Object.entries(clients).map(([client, spec]) => [
        client,
        spec.status === 'ready'
          ? { status: 'ready', args: spec.args, evidence: spec.evidence }
          : {
              status: 'pending',
              reason: spec.reason,
              ...(spec.argument_template !== undefined ? { argument_template: spec.argument_template } : {}),
              ...(spec.evidence !== undefined ? { evidence: spec.evidence } : {}),
            },
      ]),
    );
    const publicActivation = (activation: CatalogActivationSpec, variant?: string) => ({
      connection: structuredClone(activation.connection),
      detection: publicDetection(detectRecipeExecutable(recipe, {
        platform: options.platform,
        env: options.env,
        home: options.home,
        variant,
      })),
      clients: publicClients(activation.clients),
    });
    const defaultActivation = publicActivation(recipe) as Record<string, unknown>;
    const alternates = Object.fromEntries(
      Object.entries(recipe.alternate_activations ?? {}).map(([variant, activation]) => [
        variant,
        publicActivation(activation, variant),
      ]),
    );
    return {
      id: recipe.id,
      purpose: recipe.purpose,
      default_layer: recipe.default_layer,
      offerable: suppression.length === 0,
      suppression_reasons: suppression,
      install_url: recipe.install_url,
      guidance_url: recipe.guidance_url,
      detection: defaultActivation.detection,
      clients: defaultActivation.clients,
      connection: defaultActivation.connection,
      ...(Object.keys(alternates).length ? { alternate_activations: alternates } : {}),
      vendor_evidence: recipe.vendor_evidence ?? [],
    };
  });
  return {
    kind: CATALOG_REPORT_KIND,
    version: CATALOG_VERSION,
    root,
    recipes,
    notes: [
      'read-only catalog report: no application is launched, installed or configured',
      'recipes already represented in the manifest or machine selections, or declined in catalog selections, are not offerable',
      'missing host applications are reported with vendor install links; installing one is always a separate owner action',
    ],
  };
}

function clientOf(value: unknown, where: string): string {
  if (typeof value !== 'string' || !(CLIENTS as readonly string[]).includes(value)) {
    throw new ValueError(`${where}: client must be one of ${CLIENTS.join(', ')}`);
  }
  return value;
}

function parseDecisions(input: unknown): CatalogDecisions {
  const value = toPlain(input);
  if (!isObject(value)) throw new ValueError('catalog decisions: root must be an object');
  exactKeys(value, ['version', 'accept', 'decline'], 'catalog decisions');
  if (value.version !== ACTIVATION_VERSION) {
    throw new ValueError(`catalog decisions: unsupported version ${JSON.stringify(value.version)}`);
  }
  if (!Array.isArray(value.accept) || !Array.isArray(value.decline)) {
    throw new ValueError('catalog decisions: accept and decline must be arrays');
  }
  const accept = value.accept.map((entry, index) => {
    const where = `catalog decisions.accept[${index}]`;
    if (!isObject(entry)) throw new ValueError(`${where}: must be an object`);
    const keys = ['id', 'clients'];
    if (Object.hasOwn(entry, 'variant')) keys.push('variant');
    if (Object.hasOwn(entry, 'executable')) keys.push('executable');
    if (Object.hasOwn(entry, 'client_args')) keys.push('client_args');
    exactKeys(entry, keys, where);
    if (!Array.isArray(entry.clients) || entry.clients.length === 0) {
      throw new ValueError(`${where}.clients: must name at least one client`);
    }
    const clients = entry.clients.map((client, clientIndex) => clientOf(client, `${where}.clients[${clientIndex}]`));
    if (new Set(clients).size !== clients.length) {
      throw new ValueError(`${where}.clients: duplicate client`);
    }
    const out: AcceptDecision = {
      id: stringOf(entry.id, `${where}.id`, SERVICE_ID),
      clients,
    };
    if (Object.hasOwn(entry, 'variant')) {
      out.variant = stringOf(entry.variant, `${where}.variant`, SERVICE_ID);
    }
    if (Object.hasOwn(entry, 'executable')) {
      out.executable = stringOf(entry.executable, `${where}.executable`);
    }
    if (Object.hasOwn(entry, 'client_args')) {
      if (!isObject(entry.client_args)) throw new ValueError(`${where}.client_args: must be an object`);
      const args: Record<string, string[]> = {};
      for (const [client, clientArgs] of Object.entries(entry.client_args)) {
        clientOf(client, `${where}.client_args.${client}`);
        args[client] = stringArray(clientArgs, `${where}.client_args.${client}`, { min: 1 });
      }
      out.client_args = args;
    }
    return out;
  });
  const decline = value.decline.map((entry, index) => {
    const where = `catalog decisions.decline[${index}]`;
    if (!isObject(entry)) throw new ValueError(`${where}: must be an object`);
    exactKeys(entry, ['id'], where);
    return { id: stringOf(entry.id, `${where}.id`, SERVICE_ID) };
  });
  const accepted = new Set<string>();
  for (const entry of accept) {
    if (accepted.has(entry.id)) throw new ValueError(`catalog decisions: duplicate accepted recipe ${JSON.stringify(entry.id)}`);
    accepted.add(entry.id);
  }
  const declined = new Set<string>();
  for (const entry of decline) {
    if (accepted.has(entry.id)) {
      throw new ValueError(`catalog decisions: recipe ${JSON.stringify(entry.id)} cannot be both accepted and declined`);
    }
    if (declined.has(entry.id)) throw new ValueError(`catalog decisions: duplicate declined recipe ${JSON.stringify(entry.id)}`);
    declined.add(entry.id);
  }
  return { version: ACTIVATION_VERSION, accept, decline };
}

function projectService(recipe: CatalogRecipe): JsonObject {
  const project = recipe.project;
  if (project === undefined) throw new ValueError(`recipe ${recipe.id} has no project activation template`);
  const connection = recipe.connection;
  if (connection.type !== 'remote') {
    throw new ValueError(`project catalog recipe ${recipe.id} must use a portable remote connection`);
  }
  const service: JsonObject = {
    id: recipe.id,
    purpose: recipe.purpose,
    required: project.required,
    workflows: [...project.workflows],
    guidance: [...project.guidance],
    connection: structuredClone(connection),
    verification: {
      description: project.verification,
      read_only: true,
    },
  };
  return service;
}

function validateClientOverride(
  recipe: CatalogRecipe,
  client: string,
  template: string | undefined,
  args: string[] | undefined,
): string[] | null {
  if (template === undefined) return null;
  if (args === undefined) return null;
  const placeholder = template.match(/^(.*?)<[^>]+>(.*?)$/);
  if (placeholder !== null) {
    const [prefix, suffix] = [placeholder[1], placeholder[2]];
    const matches = args.filter((arg) => arg.startsWith(prefix) && arg.endsWith(suffix) && arg.length > prefix.length + suffix.length);
    const unresolved = matches.some((arg) => {
      const supplied = arg.slice(prefix.length, arg.length - suffix.length);
      return supplied.startsWith('<') && supplied.endsWith('>');
    });
    if (matches.length === 0 || unresolved) {
      throw new ValueError(
        `client_args for ${recipe.id}/${client} must replace the owner-supplied vendor argument template ${JSON.stringify(template)}`,
      );
    }
  }
  return [...args];
}

function personalSelection(
  recipe: CatalogRecipe,
  decision: AcceptDecision,
  executable: string | null,
): { selection: PersonalServiceSelection | null; clients: string[]; pending: Record<string, string[]> } {
  const activation = activationSpec(recipe, decision.variant);
  const clients: Partial<Record<SelectionClient, PersonalClientSelection>> = {};
  const activated: string[] = [];
  const pending: Record<string, string[]> = {};
  for (const clientName of decision.clients) {
    const client = clientName as SelectionClient;
    const spec = activation.clients[client];
    if (spec === undefined) {
      throw new ValueError(`catalog recipe ${JSON.stringify(recipe.id)} does not support client ${JSON.stringify(clientName)}`);
    }
    if (spec.status === 'ready') {
      const override = decision.client_args?.[clientName];
      clients[client] = { args: override !== undefined ? [...override] : [...spec.args] };
      activated.push(clientName);
      continue;
    }
    const overridden = validateClientOverride(
      recipe,
      clientName,
      spec.argument_template,
      decision.client_args?.[clientName],
    );
    if (overridden !== null) {
      clients[client] = { args: overridden };
      activated.push(clientName);
    } else {
      pending[clientName] = [spec.reason];
    }
  }
  for (const clientName of Object.keys(decision.client_args ?? {})) {
    if (!decision.clients.includes(clientName)) {
      throw new ValueError(`client_args for ${recipe.id} names ${clientName}, which is not a selected client`);
    }
  }
  if (activated.length === 0) return { selection: null, clients: [], pending };
  if (activation.connection.type === 'stdio') {
    if (executable === null) throw new ValueError(`internal error: stdio recipe ${recipe.id} has no executable`);
    return {
      selection: {
        type: 'stdio',
        command: [executable, ...activation.connection.args],
        clients,
      },
      clients: activated,
      pending,
    };
  }
  const selection: Extract<PersonalServiceSelection, { type: 'remote' }> = {
    type: 'remote',
    url: activation.connection.url as string,
    clients,
  };
  if (activation.connection.auth !== undefined) selection.auth = structuredClone(activation.connection.auth);
  return { selection, clients: activated, pending };
}


function validateDecisionTargets(catalog: McpCatalog, decisions: CatalogDecisions): void {
  const known = new Set(catalog.recipes.map((recipe) => recipe.id));
  for (const decision of [...decisions.accept, ...decisions.decline]) {
    if (!known.has(decision.id)) {
      throw new ValueError(`catalog decisions name unknown recipe ${JSON.stringify(decision.id)}`);
    }
  }
  for (const decision of decisions.accept) {
    const recipe = recipeById(catalog, decision.id) as CatalogRecipe;
    const activation = activationSpec(recipe, decision.variant);
    for (const client of decision.clients) {
      if (activation.clients[client as SelectionClient] === undefined) {
        throw new ValueError(`catalog recipe ${JSON.stringify(recipe.id)} activation ${JSON.stringify(decision.variant ?? 'default')} does not support client ${JSON.stringify(client)}`);
      }
    }
    if (decision.executable !== undefined && activation.connection.type !== 'stdio') {
      throw new ValueError(`executable override for ${recipe.id} is valid only for a stdio activation`);
    }
    if (decision.client_args !== undefined && recipe.default_layer === 'project') {
      throw new ValueError(`client_args for ${recipe.id} are valid only for a personal-layer recipe`);
    }
  }
}

function resolveSuppliedExecutable(
  value: string,
  options: { platform?: string; env?: Record<string, string | undefined>; home?: string },
): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  return resolveExecutableToken(value, { platform, env, home });
}

/** Build the exact activation preview. This function writes nothing. */
export function buildCatalogActivation(options: {
  root: string;
  decisions: unknown;
  selections: McpSelections;
  catalog?: McpCatalog;
  platform?: string;
  env?: Record<string, string | undefined>;
  home?: string;
}): JsonObject {
  const root = resolve(options.root);
  const catalog = options.catalog ?? loadCatalog();
  const decisions = parseDecisions(options.decisions);
  validateDecisionTargets(catalog, decisions);
  const selections = validateSelections(structuredClone(options.selections));
  const manifest = readManifestDocument(root);
  const manifestIds = manifestServiceIds(manifest.document);
  const nextManifest = structuredClone(manifest.document) as JsonObject;
  const nextServices = Array.isArray(nextManifest.services) ? [...nextManifest.services] as JsonObject[] : [];
  let nextSelections = structuredClone(selections) as McpSelections;
  let writesSelections = false;
  const recipeReports: JsonObject[] = [];

  for (const recipe of catalog.recipes) {
    const suppression = catalogSuppression(recipe, manifestIds, selections);
    const accept = decisions.accept.find((entry) => entry.id === recipe.id);
    const decline = decisions.decline.find((entry) => entry.id === recipe.id);
    if ((accept !== undefined || decline !== undefined) && suppression.length) {
      throw new ValueError(
        `catalog decision ${JSON.stringify(recipe.id)} names a recipe suppressed because it is ${suppression.join(' and ')}`,
      );
    }
    if (accept === undefined && decline === undefined) {
      recipeReports.push({ id: recipe.id, layer: recipe.default_layer, activation: 'not-selected' });
      continue;
    }
    if (decline !== undefined) {
      nextSelections = withCatalogSelection(nextSelections, recipe.id, 'declined');
      writesSelections = true;
      recipeReports.push({ id: recipe.id, layer: recipe.default_layer, activation: 'declined' });
      continue;
    }
    if (accept === undefined) continue;

    const blockingReasons: string[] = [];
    const clientPendingReasons: string[] = [];
    const activation = activationSpec(recipe, accept.variant);
    const detection = detectRecipeExecutable(recipe, {
      platform: options.platform,
      env: options.env,
      home: options.home,
      variant: accept.variant,
    });
    if (recipe.default_layer === 'project') {
      const service = projectService(recipe);
      const candidateManifest = structuredClone(nextManifest) as JsonObject;
      candidateManifest.services = [...nextServices, service];
      const diagnostics = mcpRequirements.diagnostics(candidateManifest, root);
      if (diagnostics.length) {
        blockingReasons.push(...diagnostics.map((diagnostic) => `generated manifest entry is not valid: ${diagnostic}`));
      } else {
        nextServices.push(service);
      }
      recipeReports.push({
        id: recipe.id,
        layer: recipe.default_layer,
        activation: blockingReasons.length ? 'pending' : 'selected',
        variant: accept.variant ?? 'default',
        clients: blockingReasons.length ? [] : accept.clients,
        detection: publicDetection(detection),
        pending_reasons: blockingReasons,
      });
      continue;
    }

    let executable: string | null = null;
    if (activation.connection.type === 'stdio') {
      if (accept.executable !== undefined) {
        executable = resolveSuppliedExecutable(accept.executable, {
          platform: options.platform,
          env: options.env,
          home: options.home,
        });
        if (executable === null) {
          blockingReasons.push(`executable supplied for ${recipe.id} does not resolve on this machine`);
        }
      } else if (detection.state === 'detected') {
        executable = detection.executable;
      }
      if (executable === null && detection.state === 'missing') {
        blockingReasons.push(`missing-executable: install the host application or make its CLI available; vendor install link: ${recipe.install_url}`);
      }
    }
    let built: ReturnType<typeof personalSelection> | null = null;
    if (executable !== null || activation.connection.type !== 'stdio') {
      built = personalSelection(recipe, accept, executable);
    } else {
      const speculative = personalSelection(recipe, accept, executable ?? '<missing>');
      built = { selection: null, clients: [], pending: speculative.pending };
    }
    for (const [client, reasons] of Object.entries(built.pending)) {
      clientPendingReasons.push(`${client}: ${reasons.join('; ')}`);
    }
    if (
      built.selection !== null &&
      built.clients.length > 0 &&
      blockingReasons.length === 0 &&
      clientPendingReasons.length === 0
    ) {
      nextSelections.personal[recipe.id] = built.selection;
      writesSelections = true;
    } else if (blockingReasons.length === 0) {
      if (clientPendingReasons.length > 0) {
        blockingReasons.push(
          `one or more selected clients for ${recipe.id} is unverified; no machine-local selection was written, so the recipe can be offered again after the gap is resolved`,
        );
      } else {
        blockingReasons.push(`no ready client can be activated for ${recipe.id}; the recipe remains pending`);
      }
    }
    const activated = nextSelections.personal[recipe.id] !== undefined && selections.personal[recipe.id] === undefined;
    recipeReports.push({
      id: recipe.id,
      layer: recipe.default_layer,
      activation: activated ? 'selected' : 'pending',
      variant: accept.variant ?? 'default',
      clients: activated ? built.clients : [],
      pending_clients: built.pending,
      detection: publicDetection(detection),
      pending_reasons: [...blockingReasons, ...clientPendingReasons],
    });
  }

  nextManifest.services = nextServices;
  if (writesSelections) {
    nextSelections.version = SELECTIONS_VERSION;
    if (nextSelections.catalog === undefined) nextSelections.catalog = {};
  }
  nextSelections = sortSelections(validateSelections(nextSelections));
  const currentSelections = sortSelections(selections);
  const manifestDiff = jsonDiff(manifest.document, nextManifest);
  const selectionsDiff = jsonDiff(currentSelections, nextSelections);
  return {
    kind: ACTIVATION_KIND,
    version: ACTIVATION_VERSION,
    confirmed: false,
    manifest: {
      path: mcpRequirements.MANIFEST,
      present: manifest.present,
      before_digest: canonicalDigest(manifest.document),
      document: nextManifest,
      json_diff: manifestDiff,
    },
    selections: {
      before_digest: canonicalDigest(currentSelections),
      document: nextSelections,
      json_diff: selectionsDiff,
    },
    recipes: recipeReports,
    notes: [
      'preview only: neither the project manifest nor the machine-local selections file is written without the recorded confirmation flag',
      'missing applications are reported with vendor install links and are never installed by configure-mcp',
      'pending per-client arguments or unverified snippets stay pending; values are never guessed',
    ],
  };
}

function objectValue(value: unknown, where: string): JsonObject {
  if (!isObject(value)) throw new ValueError(`${where}: must be an object`);
  return value;
}

/**
 * Write the reviewed activation outcomes. The caller must have shown the
 * exact preview diffs; the CLI additionally binds this call to the reviewed
 * digest. Current documents are re-read and compared before any write.
 */
export function applyCatalogActivation(previewInput: unknown, options: {
  root: string;
  selectionsPath: string;
}): JsonObject {
  const preview = objectValue(previewInput, 'catalog activation preview');
  if (preview.kind !== ACTIVATION_KIND || preview.version !== ACTIVATION_VERSION) {
    throw new ValueError('catalog activation preview is not a version 1 mcp-catalog-activation document');
  }
  const root = resolve(options.root);
  assertOutsideCheckout(root, options.selectionsPath);
  const manifestInfo = objectValue(preview.manifest, 'catalog activation preview.manifest');
  const selectionsInfo = objectValue(preview.selections, 'catalog activation preview.selections');
  const currentManifest = readManifestDocument(root);
  const currentSelections = sortSelections(validateSelections(structuredClone(readSelections(options.selectionsPath))));
  if (canonicalDigest(currentManifest.document) !== manifestInfo.before_digest) {
    throw new ValueError('machine or project manifest changed since the catalog activation preview; review a fresh diff before applying — no files written');
  }
  if (canonicalDigest(currentSelections) !== selectionsInfo.before_digest) {
    throw new ValueError('machine selections changed since the catalog activation preview; review a fresh diff before applying — no files written');
  }
  const written: string[] = [];
  if (Array.isArray(manifestInfo.json_diff) && manifestInfo.json_diff.length) {
    atomicWrite(
      join(root, ...mcpRequirements.MANIFEST.split('/')),
      `${pyJson(manifestInfo.document, 2)}\n`,
      { createOnly: manifestInfo.present === false },
    );
    written.push(mcpRequirements.MANIFEST);
  }
  if (Array.isArray(selectionsInfo.json_diff) && selectionsInfo.json_diff.length) {
    writeSelections(options.selectionsPath, validateSelections(selectionsInfo.document));
    written.push(options.selectionsPath);
  }
  return {
    kind: ACTIVATION_KIND,
    version: ACTIVATION_VERSION,
    applied: true,
    written,
    preview,
  };
}
