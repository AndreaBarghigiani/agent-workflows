/** Build and apply owner-reviewed, additive manifest changes from discovery. */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import * as mcpRequirements from './mcp_requirements.ts';
import {
  assertOutsideCheckout,
  declinedSelection,
  selectionKey,
  validateSelections,
  withDeclinedSelection,
  writeSelections,
  type DeclinedDisposition,
  type McpSelections,
  type SelectionClient,
} from './mcp_selections.ts';
import { atomicWrite } from './lib/atomic.ts';
import { ValueError } from './lib/pyerrors.ts';
import { pyJson } from './lib/pyjson.ts';

export const ADOPTION_VERSION = 1;
export const ADOPTION_KIND = 'mcp-manifest-adoption';
export const CHECKOUT_REGISTRATION_SCOPES = ['project', 'checkout-local'] as const;

const CLIENT_ORDER = ['claude', 'codex', 'opencode', 'antigravity'] as const;
const CLIENT_GUIDANCE: Record<string, string> = {
  claude: 'claude.md',
  codex: 'codex.md',
  opencode: 'opencode.md',
  antigravity: 'antigravity.md',
};
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const WORKFLOW_NAME = /^(?:\*|[a-z][a-z0-9-]*)$/;
const SERVICE_ID = /^[a-z][a-z0-9-]*$/;
const ISSUE_GUIDANCE =
  'leave adoption pending and report the missing shipped setup guidance at ' +
  'https://github.com/AndreaBarghigiani/agent-workflows/issues';

type JsonObject = Record<string, unknown>;

export interface InventoryRegistration {
  name: string;
  client: string;
  scope: string;
  source: string;
  transport: string | null;
  disabled: boolean | null;
  inspection: string;
  endpoint: JsonObject | null;
  command: JsonObject | null;
  env_refs: Array<Record<string, unknown>>;
  credential_names: Array<Record<string, unknown>>;
  shadowed: boolean | null;
  shadowing: JsonObject;
  notes: string[];
}

export interface DiscoveryInventory {
  kind: string;
  version: number;
  registrations: InventoryRegistration[];
}

export interface AdoptionOverride {
  key: string;
  id?: string;
  url?: string;
  machine_local?: boolean;
  auth?: JsonObject;
  purpose?: string;
  required?: boolean;
  workflows?: string[];
  verification?: string;
}

export interface AdoptionDecisions {
  version: typeof ADOPTION_VERSION;
  adopt: AdoptionOverride[];
  declined: Array<{ key: string; disposition: DeclinedDisposition }>;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

function objectValue(value: unknown, where: string): JsonObject {
  if (!isObject(value)) throw new ValueError(`${where} must be an object`);
  return value;
}

function arrayValue(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) throw new ValueError(`${where} must be an array`);
  return value;
}

function stringValue(value: unknown, where: string): string {
  if (typeof value !== 'string') throw new ValueError(`${where} must be a string`);
  return value;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function objectOrNull(value: unknown): JsonObject | null {
  return isObject(value) ? value : null;
}

function objectArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/** Validate the redacted inventory subset this comparison relies on. */
export function parseInventory(value: unknown): DiscoveryInventory {
  const plain = toPlain(value);
  const root = objectValue(plain, 'inventory');
  if (root.kind !== 'mcp-discovery' || root.version !== 1) {
    throw new ValueError(
      'inventory must be a version 1 mcp-discovery report; run mcp_configure discover --format json',
    );
  }
  const registrations = arrayValue(root.registrations, 'inventory.registrations').map(
    (entry, index) => {
      const where = `inventory.registrations[${index}]`;
      const registration = objectValue(entry, where);
      for (const field of ['name', 'client', 'scope', 'source', 'inspection']) {
        stringValue(registration[field], `${where}.${field}`);
      }
      return {
        name: registration.name as string,
        client: registration.client as string,
        scope: registration.scope as string,
        source: registration.source as string,
        transport: stringOrNull(registration.transport),
        disabled: booleanOrNull(registration.disabled),
        inspection: registration.inspection as string,
        endpoint: objectOrNull(registration.endpoint),
        command: objectOrNull(registration.command),
        env_refs: objectArray(registration.env_refs),
        credential_names: objectArray(registration.credential_names),
        shadowed: booleanOrNull(registration.shadowed),
        shadowing: objectOrNull(registration.shadowing) ?? {},
        notes: stringArray(registration.notes),
      };
    },
  );
  return {
    kind: 'mcp-discovery',
    version: 1,
    registrations,
  };
}

function mappingPairs(mapping: unknown, serviceIds: readonly string[]): Set<string> {
  const plain = toPlain(mapping);
  const pairs = new Set<string>();
  if (!isObject(plain)) return pairs;
  for (const service of serviceIds) {
    const perClient = plain[service];
    if (!isObject(perClient)) continue;
    for (const [client, name] of Object.entries(perClient)) {
      if (typeof name === 'string') pairs.add(`${client}\0${name}`);
    }
  }
  return pairs;
}

function compareRegistrations(
  left: InventoryRegistration,
  right: InventoryRegistration,
): number {
  return [left.client, left.name, left.scope, left.source]
    .join('\0')
    .localeCompare([right.client, right.name, right.scope, right.source].join('\0'));
}

/**
 * Checkout-affecting registrations with no confirmed mapping to a manifest
 * service. `project` and Claude's checkout-specific `checkout-local` entries
 * affect this checkout; broad `user` registrations are personal and are never
 * reported as undeclared.
 */
export function undeclaredRegistrations(
  inventoryInput: unknown,
  mapping: unknown,
  manifestServiceIds: readonly string[],
  clients: readonly string[] = CLIENT_ORDER,
): JsonObject[] {
  const inventory = parseInventory(inventoryInput);
  const mapped = mappingPairs(mapping, manifestServiceIds);
  const selected = new Set(clients);
  return inventory.registrations
    .filter((registration) => selected.has(registration.client))
    .filter((registration) =>
      (CHECKOUT_REGISTRATION_SCOPES as readonly string[]).includes(registration.scope),
    )
    .filter((registration) => !mapped.has(`${registration.client}\0${registration.name}`))
    .sort(compareRegistrations)
    .map((registration) => ({
      state: 'undeclared',
      client: registration.client,
      name: registration.name,
      scope: registration.scope,
      source: registration.source,
      transport: registration.transport,
      disabled: registration.disabled,
      inspection: registration.inspection,
      shadowed: registration.shadowed,
      shadowing: registration.shadowing,
      diagnostics: [
        'checkout-affecting registration has no confirmed mapping to any service declared in the manifest',
      ],
      notes: registration.notes,
    }));
}

function exactFields(value: JsonObject, fields: string[], where: string): void {
  const extra = Object.keys(value).filter((key) => !fields.includes(key));
  if (extra.length) {
    throw new ValueError(`${where}: unexpected field(s) ${extra.join(', ')}`);
  }
}

function nonEmptyText(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValueError(`${where} must be non-empty text`);
  }
  return value;
}

function workflowsOf(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ValueError(`${where} must be a non-empty array of workflow names`);
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'string' || !WORKFLOW_NAME.test(entry)) {
      throw new ValueError(`${where}[${index}] must be '*' or match ^[a-z][a-z0-9-]*$`);
    }
    return entry;
  });
}

/** Validate the harness-recorded per-entry adoption decisions. */
export function parseAdoptionDecisions(value: unknown): AdoptionDecisions {
  const plain = toPlain(value);
  const root = objectValue(plain, 'adoption decisions');
  exactFields(root, ['version', 'adopt', 'declined'], 'adoption decisions');
  if (root.version !== ADOPTION_VERSION) {
    throw new ValueError(
      `adoption decisions: unsupported version ${JSON.stringify(root.version)}`,
    );
  }
  const adopt = arrayValue(root.adopt, 'adoption decisions.adopt').map((entry, index) => {
    const where = `adoption decisions.adopt[${index}]`;
    const decision = objectValue(entry, where);
    exactFields(
      decision,
      ['key', 'id', 'purpose', 'required', 'workflows', 'verification', 'url', 'machine_local', 'auth'],
      where,
    );
    const out: AdoptionOverride = {
      key: stringValue(decision.key, `${where}.key`),
    };
    if (decision.id !== undefined) {
      if (typeof decision.id !== 'string' || !SERVICE_ID.test(decision.id)) {
        throw new ValueError(`${where}.id must match ^[a-z][a-z0-9-]*$`);
      }
      out.id = decision.id;
    }
    if (decision.url !== undefined) {
      out.url = nonEmptyText(decision.url, `${where}.url`);
    }
    if (decision.machine_local !== undefined) {
      if (decision.machine_local !== true || out.url !== undefined) {
        throw new ValueError(`${where}: select either a shared URL or machine_local: true`);
      }
      out.machine_local = true;
    }
    if (decision.auth !== undefined) {
      out.auth = objectValue(decision.auth, `${where}.auth`);
    }
    if (decision.purpose !== undefined) {
      out.purpose = nonEmptyText(decision.purpose, `${where}.purpose`);
    }
    if (decision.required !== undefined) {
      if (typeof decision.required !== 'boolean') {
        throw new ValueError(`${where}.required must be a boolean`);
      }
      out.required = decision.required;
    }
    if (decision.workflows !== undefined) {
      out.workflows = workflowsOf(decision.workflows, `${where}.workflows`);
    }
    if (decision.verification !== undefined) {
      out.verification = nonEmptyText(decision.verification, `${where}.verification`);
    }
    return out;
  });
  const declined = arrayValue(root.declined, 'adoption decisions.declined').map(
    (entry, index) => {
      const where = `adoption decisions.declined[${index}]`;
      const decision = objectValue(entry, where);
      exactFields(decision, ['key', 'disposition'], where);
      const disposition = decision.disposition;
      if (disposition !== 'ignore' && disposition !== 'personal') {
        throw new ValueError(`${where}.disposition must be 'ignore' or 'personal'`);
      }
      return {
        key: stringValue(decision.key, `${where}.key`),
        disposition: disposition as DeclinedDisposition,
      };
    },
  );
  const adoptKeys = new Set<string>();
  for (const decision of adopt) {
    if (adoptKeys.has(decision.key)) {
      throw new ValueError(`adoption decisions duplicate adopt key ${decision.key}`);
    }
    adoptKeys.add(decision.key);
  }
  const declinedKeys = new Set<string>();
  for (const decision of declined) {
    if (adoptKeys.has(decision.key)) {
      throw new ValueError(
        `adoption decisions key ${decision.key} is both adopted and declined`,
      );
    }
    if (declinedKeys.has(decision.key)) {
      throw new ValueError(`adoption decisions duplicate declined key ${decision.key}`);
    }
    declinedKeys.add(decision.key);
  }
  return { version: ADOPTION_VERSION, adopt, declined };
}

function shippedGuidance(root: string, client: string): string | null {
  const basename = CLIENT_GUIDANCE[client];
  if (basename === undefined) return null;
  for (const path of [
    `.agent-workflows/docs/${basename}`,
    `docs/${basename}`,
  ]) {
    if (existsSync(join(root, ...path.split('/')))) return path;
  }
  return null;
}

function serviceIdFor(registration: InventoryRegistration): string {
  let normalized = registration.name
    .toLowerCase()
    .replace(/_/g, '-')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (normalized.length === 0) normalized = 'service';
  if (!/^[a-z]/.test(normalized)) normalized = `mcp-${normalized}`;
  return normalized;
}

function commandReference(serviceId: string): string {
  return `MCP_COMMAND_${serviceId.toUpperCase().replace(/-/g, '_')}`;
}

function matchingExistingService(
  existingServices: JsonObject[],
  derivedId: string,
  rawName: string,
  client: string,
  explicitId: string | undefined,
): JsonObject | undefined {
  if (explicitId !== undefined) {
    return existingServices.find(({ id }) => id === explicitId);
  }
  const forms = [derivedId, rawName, `${client}-${derivedId}`];
  for (const supportedClient of CLIENT_ORDER) {
    forms.push(`${supportedClient}-${derivedId}`);
  }
  for (const form of new Set(forms)) {
    const existing = existingServices.find(({ id }) => id === form);
    if (existing !== undefined) return existing;
  }
  return undefined;
}

function credentialReferences(registration: InventoryRegistration): string[] {
  const names = new Set<string>();
  for (const entry of [...registration.env_refs, ...registration.credential_names]) {
    const name = entry.name;
    if (typeof name === 'string' && ENV_NAME.test(name)) names.add(name);
  }
  return [...names].sort();
}

function evidenceOf(registration: InventoryRegistration): JsonObject {
  const evidence: JsonObject = {
    client: registration.client,
    name: registration.name,
    scope: registration.scope,
    source: registration.source,
    transport: registration.transport,
    disabled: registration.disabled,
    inspection: registration.inspection,
    shadowed: registration.shadowed,
  };
  if (registration.endpoint !== null) {
    evidence.endpoint = {
      scheme: registration.endpoint.scheme ?? null,
      host_class: registration.endpoint.host_class ?? 'unknown',
      port: registration.endpoint.port ?? null,
      host_redacted: registration.endpoint.host_redacted ?? true,
    };
  }
  if (registration.command !== null) {
    evidence.command = {
      name: registration.command.name ?? null,
      args: registration.command.args ?? null,
      resolution: registration.command.resolution ?? 'unknown-inspection',
    };
  }
  const credentials = credentialReferences(registration);
  if (credentials.length) evidence.credential_names = credentials;
  return evidence;
}

function candidateService(
  registration: InventoryRegistration,
  serviceId: string,
  guidance: string,
  override: AdoptionOverride | undefined,
): JsonObject {
  const connection =
    registration.transport === 'remote'
      ? {
          type: 'remote',
          ...(override?.url === undefined
            ? { local_config_ref: `${serviceId}-endpoint` }
            : { url: override.url }),
          ...(override?.auth === undefined ? {} : { auth: override.auth }),
        }
      : {
          type: 'stdio',
          command_ref: commandReference(serviceId),
        };
  const service: JsonObject = {
    id: serviceId,
    purpose:
      override?.purpose ??
      `MCP service registered as ${registration.name} in this project.`,
    required: override?.required ?? false,
    workflows: override?.workflows ?? ['*'],
    guidance: [guidance],
    connection,
  };
  const credentials = credentialReferences(registration);
  if (credentials.length) service.credential_refs = credentials;
  service.verification = {
    description:
      override?.verification ??
      `Perform a bounded read-only inspection of the ${registration.name} MCP service through its configured client; do not mutate service or project state.`,
    read_only: true,
  };
  return service;
}

interface CandidateBase {
  key: string;
  registration: InventoryRegistration;
  serviceId: string;
  guidance: string | null;
  pendingReasons: string[];
}

function candidateBases(
  inventory: DiscoveryInventory,
  selections: McpSelections,
  root: string,
): { proposed: CandidateBase[]; suppressed: JsonObject[] } {
  const groups = new Map<string, InventoryRegistration[]>();
  for (const registration of inventory.registrations) {
    if (!(CLIENT_ORDER as readonly string[]).includes(registration.client)) continue;
    if (!(CHECKOUT_REGISTRATION_SCOPES as readonly string[]).includes(registration.scope)) continue;
    const identity = `${registration.client}\0${registration.name}`;
    const group = groups.get(identity) ?? [];
    group.push(registration);
    groups.set(identity, group);
  }
  const proposed: CandidateBase[] = [];
  const suppressed: JsonObject[] = [];
  for (const group of groups.values()) {
    group.sort(compareRegistrations);
    const effective = group.find((entry) => entry.shadowing.state === 'effective');
    const registration = effective ?? group[0];
    const key = selectionKey(registration.client, registration.name);
    const declined = declinedSelection(selections, registration.client, registration.name);
    if (declined !== null) {
      suppressed.push({
        key,
        client: registration.client,
        name: registration.name,
        scopes: group.map((entry) => entry.scope),
        disposition: declined.disposition,
        note: 'declined choice recorded in the machine-local selections file; not proposed again',
      });
      continue;
    }
    const pendingReasons: string[] = [];
    if (group.length > 1 && effective === undefined) {
      pendingReasons.push(
        'multiple checkout-affecting registrations share this client and name without proven precedence; the effective registration is unknown',
      );
    }
    if (registration.inspection !== 'ok') {
      pendingReasons.push(
        `registration inspection is ${registration.inspection}; unknown or unsupported shapes are not conflated with adoptable services`,
      );
    }
    if (registration.transport !== 'remote' && registration.transport !== 'stdio') {
      pendingReasons.push('registration transport is unknown; no manifest connection can be built');
    }
    const guidance = shippedGuidance(root, registration.client);
    if (guidance === null) {
      pendingReasons.push(
        `no accessible repo-relative shipped setup guidance for ${registration.client}; ${ISSUE_GUIDANCE}`,
      );
    }
    proposed.push({
      key,
      registration,
      serviceId: serviceIdFor(registration),
      guidance,
      pendingReasons,
    });
  }
  proposed.sort((left, right) => left.key.localeCompare(right.key));
  suppressed.sort((left, right) => (left.key as string).localeCompare(right.key as string));
  return { proposed, suppressed };
}

function escapePointer(part: string): string {
  return part.replace(/~/g, '~0').replace(/\//g, '~1');
}

export function jsonDiff(before: unknown, after: unknown, path = ''): JsonObject[] {
  if (pyJson(before) === pyJson(after)) return [];
  if (isObject(before) && isObject(after)) {
    const operations: JsonObject[] = [];
    for (const key of Object.keys(before)) {
      if (!Object.hasOwn(after, key)) {
        operations.push({ op: 'remove', path: `${path}/${escapePointer(key)}` });
      }
    }
    for (const key of Object.keys(after)) {
      const childPath = `${path}/${escapePointer(key)}`;
      if (!Object.hasOwn(before, key)) {
        operations.push({ op: 'add', path: childPath, value: after[key] });
      } else {
        operations.push(...jsonDiff(before[key], after[key], childPath));
      }
    }
    return operations;
  }
  if (path === '' && before === null) {
    return [{ op: 'add', path, value: after }];
  }
  return [{ op: 'replace', path, value: after }];
}

function sortedObject<T>(value: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, value[key]]),
  );
}

function sortSelections(selections: McpSelections): McpSelections {
  const sorted: McpSelections = {
    version: selections.version,
    declined: sortedObject(selections.declined),
    personal: sortedObject(selections.personal),
  };
  if (selections.catalog !== undefined) {
    sorted.catalog = sortedObject(selections.catalog);
  }
  return sorted;
}

function manifestSnapshot(root: string) {
  const path = join(root, mcpRequirements.MANIFEST);
  for (const [target, isDirectory] of [[dirname(path), true], [path, false]] as const) {
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (stat && (isDirectory ? !stat.isDirectory() : !stat.isFile())) {
      throw new ValueError('manifest adoption requires a regular checkout manifest and directory');
    }
  }
  const bytes = lstatSync(path, { throwIfNoEntry: false }) ? readFileSync(path) : null;
  const document = bytes === null ? null : toPlain(mcpRequirements.loadManifest(root)) as JsonObject;
  return { path, document, digest: bytes === null ? null : createHash('sha256').update(bytes).digest('hex') };
}

/** Build the redacted adoption preview. This function writes nothing. */
export function buildManifestAdoption(options: {
  root: string;
  inventory: unknown;
  decisions: unknown;
  selections: unknown;
}) {
  const root = resolve(options.root);
  const inventory = parseInventory(options.inventory);
  const decisions = parseAdoptionDecisions(options.decisions);
  const selections = validateSelections(toPlain(options.selections));
  const current = manifestSnapshot(root);
  const existingServices = (current.document?.services ?? []) as JsonObject[];
  const manifestExists = current.document !== null;
  const { proposed, suppressed } = candidateBases(inventory, selections, root);
  const byKey = new Map(proposed.map((candidate) => [candidate.key, candidate]));
  const knownKeys = new Set(byKey.keys());
  for (const decision of [...decisions.adopt, ...decisions.declined]) {
    if (!knownKeys.has(decision.key)) {
      throw new ValueError(
        `adoption decision ${decision.key} does not name a currently undeclared, unsuppressed checkout registration`,
      );
    }
  }
  const adoptByKey = new Map(decisions.adopt.map((decision) => [decision.key, decision]));
  const adoptedIdCounts = new Map<string, number>();
  for (const candidate of proposed) {
    const override = adoptByKey.get(candidate.key);
    if (override === undefined) continue;
    const effectiveId = override.id ?? candidate.serviceId;
    adoptedIdCounts.set(effectiveId, (adoptedIdCounts.get(effectiveId) ?? 0) + 1);
  }
  const candidates = proposed.map((candidate) => {
    const override = adoptByKey.get(candidate.key);
    const effectiveId = override?.id ?? candidate.serviceId;
    const existing = matchingExistingService(
      existingServices,
      candidate.serviceId,
      candidate.registration.name,
      candidate.registration.client,
      override?.id,
    );
    const pendingReasons = [...candidate.pendingReasons];
    if (override !== undefined && (adoptedIdCounts.get(effectiveId) ?? 0) > 1) {
      pendingReasons.push(
        `multiple adopted registrations resolve to service id ${effectiveId}; adopt one and map the other through --mapping, or give them distinct id values`,
      );
    }
    const remote = candidate.registration.transport === 'remote';
    if (override && remote && override.url === undefined && override.machine_local !== true) {
      pendingReasons.push('provide an approved shared HTTPS URL or explicitly select machine_local');
    }
    if (override && !remote && (override.url !== undefined || override.machine_local || override.auth)) {
      pendingReasons.push('remote endpoint choices require a remote registration');
    }
    const existingUrl = objectOrNull(existing?.connection)?.url;
    const sameEndpoint = override?.url !== undefined &&
      existingServices.some(({ connection }) => objectOrNull(connection)?.url === override.url);
    const conflict = existing !== undefined && override?.url !== undefined &&
      override.url !== existingUrl;
    if (existing || sameEndpoint) {
      pendingReasons.push(conflict
        ? 'the selected URL conflicts with the approved manifest connection; existing entry preserved'
        : 'a manifest service already has this identity or shared endpoint; existing entry preserved');
    }
    const adoptable = pendingReasons.length === 0;
    const service =
      override !== undefined && adoptable && candidate.guidance !== null
        ? candidateService(
            candidate.registration,
            effectiveId,
            candidate.guidance,
            override,
          )
        : null;
    return {
      key: candidate.key,
      service_id: effectiveId,
      state: conflict ? 'conflict' : 'undeclared',
      adoption:
        override !== undefined
          ? adoptable
            ? 'confirmed'
            : 'pending'
          : adoptable
            ? 'proposed'
            : 'pending',
      evidence: evidenceOf(candidate.registration),
      guidance: candidate.guidance,
      pending_reasons: pendingReasons,
      service,
    };
  });

  const adoptedServices = candidates
    .filter((candidate) => candidate.adoption === 'confirmed' && candidate.service !== null)
    .map((candidate) => candidate.service as JsonObject);
  const manifestDocument = adoptedServices.length
    ? { version: mcpRequirements.SUPPORTED_VERSION, services: [...existingServices, ...adoptedServices] }
    : null;
  const manifestDiagnostics = manifestDocument === null
    ? []
    : mcpRequirements.diagnostics(manifestDocument, root);
  if (manifestDiagnostics.length) {
    throw new ValueError(
      `confirmed manifest entries do not satisfy the schema: ${manifestDiagnostics.length} validation error(s); check entry fields and use a bare HTTPS URL with no credentials, query, or fragment`,
    );
  }

  let nextSelections = structuredClone(selections) as McpSelections;
  const declinedRecords: JsonObject[] = [];
  for (const decision of decisions.declined) {
    const candidate = byKey.get(decision.key);
    if (candidate === undefined) continue;
    const registration = candidate.registration;
    if (!(CLIENT_ORDER as readonly string[]).includes(registration.client)) {
      throw new ValueError(`unsupported client ${registration.client} in ${decision.key}`);
    }
    nextSelections = withDeclinedSelection(
      nextSelections,
      registration.client as SelectionClient,
      registration.name,
      decision.disposition,
    );
    declinedRecords.push({
      key: decision.key,
      client: registration.client,
      name: registration.name,
      disposition: decision.disposition,
    });
  }
  nextSelections = sortSelections(nextSelections);

  const currentSelections = sortSelections(selections);
  return {
    kind: ADOPTION_KIND,
    version: ADOPTION_VERSION,
    confirmed: false,
    manifest: {
      path: mcpRequirements.MANIFEST,
      present: manifestExists,
      create: !manifestExists && manifestDocument !== null,
      before_digest: current.digest,
      document: manifestDocument,
      json_diff: manifestDocument === null
        ? []
        : jsonDiff(current.document, manifestDocument),
    },
    selections: {
      document: nextSelections,
      json_diff: jsonDiff(currentSelections, nextSelections),
    },
    candidates,
    suppressed,
    declined: declinedRecords,
    notes: [
      'preview only: neither the manifest nor the machine-local selections file is written without the recorded confirmation flag',
      'discovery remains redacted; shared URLs enter the manifest only from explicit adoption decisions',
    ],
  };
}

/**
 * Write the confirmed manifest and selections outcomes atomically per file.
 * The caller is responsible for having shown the preview's exact JSON diffs
 * and for passing it only after explicit owner confirmation.
 */
export function applyManifestAdoption(previewInput: unknown, options: {
  root: string;
  selectionsPath: string;
}): JsonObject {
  const preview = objectValue(toPlain(previewInput), 'adoption preview');
  if (preview.kind !== ADOPTION_KIND || preview.version !== ADOPTION_VERSION) {
    throw new ValueError('adoption preview is not a version 1 mcp-manifest-adoption document');
  }
  const root = resolve(options.root);
  const safeSelectionsPath = assertOutsideCheckout(root, options.selectionsPath);
  const manifest = objectValue(preview.manifest, 'adoption preview.manifest');
  const selectionsDocument = validateSelections(preview.selections !== undefined && isObject(preview.selections)
    ? (preview.selections as JsonObject).document
    : undefined);
  const written: string[] = [];
  const current = manifestSnapshot(root);
  if (current.digest !== manifest.before_digest) {
    throw new ValueError('manifest changed since preview; review a fresh diff before applying');
  }
  if (Array.isArray(manifest.json_diff) && manifest.json_diff.length) {
    const document = objectValue(manifest.document, 'adoption preview manifest document');
    const before = (current.document?.services ?? []) as JsonObject[];
    const after = arrayValue(document.services, 'adoption preview services');
    if (pyJson(after.slice(0, before.length)) !== pyJson(before) ||
        mcpRequirements.diagnostics(document, root).length) {
      throw new ValueError('adoption may only append valid services to the manifest');
    }
    atomicWrite(current.path, `${pyJson(document, 2)}\n`, { createOnly: current.document === null });
    written.push(mcpRequirements.MANIFEST);
  }
  const selectionDiff = isObject(preview.selections) && Array.isArray(preview.selections.json_diff)
    ? preview.selections.json_diff
    : [];
  if (selectionDiff.length) {
    writeSelections(safeSelectionsPath, selectionsDocument);
    written.push(options.selectionsPath);
  }
  return {
    kind: ADOPTION_KIND,
    version: ADOPTION_VERSION,
    applied: true,
    written,
    preview,
  };
}
