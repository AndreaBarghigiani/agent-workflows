// Offline T3 target coverage for scripts/mcp_t3.ts and the mcp_configure
// CLI wiring (issue #23): translation, classification, collisions, scope
// identity/digests, staleness and observable-prefix recovery. Every test is
// offline; none touches T3 tools, settings.json or the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as mc from '../scripts/mcp_configure.ts';
import { discoverMcpRegistrations } from '../scripts/mcp_discover.ts';
import * as t3 from '../scripts/mcp_t3.ts';
import { jsonDumps } from '../scripts/memory_connections.ts';
import { pyJsonLoads } from '../scripts/lib/pyloads.ts';

const ROOT = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(ROOT, 'fixtures', 'mcp-configure');
const PROJECT = realpathSync(join(FIXTURES, 'project'));

const SENTINEL = 'SECRET_SENTINEL-do-not-emit';
const HOST_SENTINEL = 'memory.example.test';

const MACHINE = {
  name: 'workstation',
  env: ['TRACKER_API_TOKEN', 'LINT_BACKEND_TOKEN', 'BASIC_MEMORY_TOKEN'],
  executables: ['lint-mcp', 'npx'],
  local_config_refs: {
    'machine-local memory profile': {
      endpoint: `https://${HOST_SENTINEL}/mcp`,
      bearer_token_env: 'BASIC_MEMORY_TOKEN',
    },
    LINT_MCP_COMMAND: { command: ['lint-mcp', '--stdio'] },
  },
};

const MAPPING = {
  'basic-memory': { t3: 'memory' },
  'issue-tracker': { t3: 'tracker' },
  'local-lint': { t3: 'lint' },
  'docs-api': { t3: 'docs' },
  'docs-search': { t3: 'search' },
};

function get(mapping: unknown, key: string): unknown {
  return mapping instanceof Map
    ? mapping.get(key)
    : (mapping as Record<string, unknown>)?.[key];
}

function set(mapping: unknown, key: string, value: unknown): void {
  if (mapping instanceof Map) mapping.set(key, value);
  else (mapping as Record<string, unknown>)[key] = value;
}

function strings(node: unknown): string[] {
  if (node instanceof Map) return [...node.values()].flatMap(strings);
  if (Array.isArray(node)) return node.flatMap(strings);
  if (node !== null && typeof node === 'object' && !(node instanceof Set)) {
    return Object.values(node).flatMap(strings);
  }
  if (node instanceof Set) return [...node].flatMap(strings);
  return typeof node === 'string' ? [node] : [];
}

function t3State(
  root: string,
  overrides: {
    project?: Record<string, unknown>;
    environment?: Record<string, unknown>;
    identity?: Record<string, unknown>;
    access?: unknown;
  } = {},
): Record<string, unknown> {
  return {
    kind: 't3-mcp-state',
    version: 1,
    identity: {
      environment_id: 'env-1',
      environment_name: 'workstation',
      project_id: 'proj-1',
      checkout: root,
      environment_verified: true,
      project_registered: true,
      ...(overrides.identity ?? {}),
    },
    access: overrides.access ?? {
      link: 'full-access',
      expires: '2099-01-01T00:00:00Z',
      caller: 'eligible',
    },
    scopes: {
      project: { servers: overrides.project ?? {} },
      environment: { servers: overrides.environment ?? {} },
    },
  };
}

function inventory(registrations: unknown[] = []): Record<string, unknown> {
  return { registrations };
}

function antigravityDiscoveryInventory(content: string | null) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-t3-discovery-'));
  const root = join(dir, 'project');
  const home = join(dir, 'home');
  const xdg = join(dir, 'xdg');
  const pathDir = join(dir, 'bin');
  for (const path of [root, home, xdg, pathDir]) {
    mkdirSync(path, { recursive: true });
  }
  if (content !== null) {
    const config = join(home, '.gemini', 'antigravity', 'mcp_config.json');
    mkdirSync(dirname(config), { recursive: true });
    writeFileSync(config, content);
  }
  return discoverMcpRegistrations({
    root,
    home,
    env: { HOME: home, XDG_CONFIG_HOME: xdg, PATH: pathDir },
  });
}

function assessT3(
  state: Record<string, unknown>,
  inv: unknown = inventory(),
  options: { machine?: unknown; scope?: 'project' | 'environment' } = {},
): unknown {
  return mc.assess(PROJECT, {
    machine: structuredClone(MACHINE),
    mapping: MAPPING,
    clients: ['t3'],
    t3State: state,
    t3Inventory: inv,
    t3Scope: options.scope,
  });
}

function resultFor(report: unknown, service: string): unknown {
  for (const entry of get(report, 'results') as Iterable<unknown>) {
    if (get(entry, 'service') === service) return entry;
  }
  assert.fail(`no t3 result for ${service}`);
}

function collisionMessage(result: unknown): string {
  const diagnostic = (get(result, 'diagnostics') as string[]).find((text) =>
    text.includes('collides with checkout client registration evidence'),
  );
  assert.ok(diagnostic, 'missing collision diagnostic');
  return diagnostic;
}

function serviceOf(id: string): unknown {
  const manifest = pyJsonLoads(
    readFileSync(join(PROJECT, '.agents', 'mcp-requirements.json'), 'utf8'),
  );
  for (const service of get(manifest, 'services') as Iterable<unknown>) {
    if (get(service, 'id') === id) return service;
  }
  assert.fail(`no service ${id}`);
}

// --- Translation ---------------------------------------------------------

test('test_remote_api_key_translates_exact_ref_only_header', () => {
  const translation = t3.translateT3(serviceOf('issue-tracker') as never, MACHINE as never);
  const entry = translation.entry;
  assert.equal(get(entry, 'url'), 'https://tracker.example.test/mcp');
  assert.equal(get(entry, 'enabled'), true);
  assert.deepEqual(
    get(get(entry, 'headers'), 'Authorization'),
    'Bearer ${TRACKER_API_TOKEN}',
  );
  assert.ok(!strings(entry).some((text) => text.includes(SENTINEL)));
});

test('test_basic_memory_bearer_token_env_translates_from_machine_profile', () => {
  const translation = t3.translateT3(serviceOf('basic-memory') as never, MACHINE as never);
  const entry = translation.entry;
  assert.equal(get(entry, 'url'), `https://${HOST_SENTINEL}/mcp`);
  assert.equal(
    get(get(entry, 'headers'), 'Authorization'),
    'Bearer ${BASIC_MEMORY_TOKEN}',
  );
  assert.equal(translation.localConfigRef, 'machine-local memory profile');
  // The redacted entry keeps the exact reference but never the endpoint.
  const redacted = translation.redactedEntry;
  assert.equal(
    get(redacted, 'url'),
    '<local_config_ref:machine-local memory profile>',
  );
  assert.ok(!strings(redacted).some((text) => text.includes(HOST_SENTINEL)));
});

test('test_tokenless_memory_profile_translates_without_headers', () => {
  const machine = structuredClone(MACHINE) as Record<string, unknown>;
  (machine.local_config_refs as Record<string, unknown>)['machine-local memory profile'] =
    { endpoint: `https://${HOST_SENTINEL}/mcp` };
  const translation = t3.translateT3(serviceOf('basic-memory') as never, machine as never);
  assert.equal(get(translation.entry, 'url'), `https://${HOST_SENTINEL}/mcp`);
  assert.equal(get(translation.entry, 'headers'), undefined);
  assert.deepEqual(translation.unresolvedCredentials, []);

  set(get(get(machine, 'local_config_refs'), 'machine-local memory profile'), 'bearer_token_env', '');
  const malformed = t3.translateT3(serviceOf('basic-memory') as never, machine as never);
  assert.equal(malformed.entry, null);
  assert.ok(malformed.unresolvedCredentials.length > 0);
});

test('test_stdio_command_ref_resolves_command_argv_and_env_refs', () => {
  const translation = t3.translateT3(serviceOf('local-lint') as never, MACHINE as never);
  const entry = translation.entry;
  assert.equal(get(entry, 'command'), 'lint-mcp');
  assert.deepEqual(get(entry, 'args'), ['--stdio']);
  assert.equal(get(get(entry, 'env'), 'LINT_BACKEND_TOKEN'), '${LINT_BACKEND_TOKEN}');
});

test('test_machine_path_stdio_command_is_redacted_in_plan_view', () => {
  const machine = structuredClone(MACHINE) as Record<string, unknown>;
  (machine.local_config_refs as Record<string, unknown>).LINT_MCP_COMMAND =
    { command: ['/opt/private/bin/lint-mcp', '--stdio'] };
  const translation = t3.translateT3(serviceOf('local-lint') as never, machine as never);
  assert.equal(get(translation.redactedEntry, 'command'), '<command_ref:LINT_MCP_COMMAND>');
  assert.deepEqual(get(translation.redactedEntry, 'args'), []);
  assert.ok(!strings(translation.redactedEntry).some((text) => text.includes('/opt/private')));

  machine.executables = [];
  const missing = t3.translateT3(serviceOf('local-lint') as never, machine as never);
  assert.deepEqual(missing.prerequisites, [
    'stdio executable from command_ref does not resolve on this machine',
  ]);
});

test('test_host_like_single_token_stdio_command_ref_is_redacted_in_plan_view', () => {
  const machine = structuredClone(MACHINE) as Record<string, unknown>;
  machine.executables = ['cmd-host.local'];
  (machine.local_config_refs as Record<string, unknown>).LINT_MCP_COMMAND =
    { command: ['cmd-host.local'] };
  const translation = t3.translateT3(serviceOf('local-lint') as never, machine as never);
  assert.equal(get(translation.redactedEntry, 'command'), '<command_ref:LINT_MCP_COMMAND>');
  assert.deepEqual(get(translation.redactedEntry, 'args'), []);
  assert.ok(!strings(translation.redactedEntry).some((text) => text.includes('cmd-host.local')));
});

// --- Input validation: no guessing ---------------------------------------

test('test_checkout_mismatch_in_state_is_refused', () => {
  assert.throws(
    () => assessT3(t3State('/elsewhere')),
    /recorded checkout does not match/,
  );
});

test('test_unverified_environment_or_unregistered_project_is_refused', () => {
  assert.throws(
    () => assessT3(t3State(PROJECT, { identity: { environment_verified: false } })),
    /environment_verified/,
  );
  assert.throws(
    () => assessT3(t3State(PROJECT, { identity: { project_registered: false } })),
    /project_registered/,
  );
});

test('test_missing_scope_servers_are_never_guessed', () => {
  const state = t3State(PROJECT);
  delete (state.scopes as Record<string, unknown>).environment;
  assert.throws(() => assessT3(state), /environment scope/);
});

test('test_missing_or_malformed_inventory_is_refused_not_guessed', () => {
  assert.throws(() => assessT3(t3State(PROJECT), {}), /registrations/);
  assert.throws(
    () => assessT3(t3State(PROJECT), { registrations: [{ name: 'x' }] }),
    /supported client and scope/,
  );
});

// --- Classification --------------------------------------------------------

test('test_absent_registration_is_proposed', () => {
  const report = assessT3(t3State(PROJECT));
  assert.equal(get(resultFor(report, 'docs-api'), 'state'), 'proposed');
  assert.equal(get(resultFor(report, 'basic-memory'), 'state'), 'proposed');
});

test('test_exact_match_without_credentials_is_satisfied', () => {
  const state = t3State(PROJECT, {
    project: { docs: { enabled: true, url: 'https://docs.example.test/mcp' } },
  });
  const report = assessT3(state);
  assert.equal(get(resultFor(report, 'docs-api'), 'state'), 'satisfied');
});

test('test_exact_match_with_credentials_is_auth_unverified', () => {
  const state = t3State(PROJECT, {
    project: {
      tracker: {
        enabled: true,
        url: 'https://tracker.example.test/mcp',
        headers: { Authorization: 'Bearer ${TRACKER_API_TOKEN}' },
      },
    },
  });
  const report = assessT3(state);
  assert.equal(get(resultFor(report, 'issue-tracker'), 'state'), 'auth-unverified');
});

test('test_mismatched_existing_entry_is_conflict_not_equated', () => {
  const state = t3State(PROJECT, {
    project: { docs: { enabled: true, url: 'https://other.example.test/mcp' } },
  });
  const report = assessT3(state);
  assert.equal(get(resultFor(report, 'docs-api'), 'state'), 'conflict');
});

test('test_opaque_stored_credentials_are_never_equated', () => {
  const state = t3State(PROJECT, {
    project: {
      tracker: {
        enabled: true,
        url: 'https://tracker.example.test/mcp',
        headers: { Authorization: { stored: 'opaque-id-1' } },
      },
    },
  });
  const report = assessT3(state);
  const result = resultFor(report, 'issue-tracker');
  assert.equal(get(result, 'state'), 'conflict');
  assert.ok(!strings(report).some((text) => text.includes('opaque-id-1')));
});

test('test_environment_inherited_registration_satisfies_with_note', () => {
  const state = t3State(PROJECT, {
    environment: { docs: { enabled: true, url: 'https://docs.example.test/mcp' } },
  });
  const report = assessT3(state);
  const result = resultFor(report, 'docs-api');
  assert.equal(get(result, 'state'), 'satisfied');
  assert.equal(get(result, 'effective_source'), 'environment-inherited');
  assert.ok(
    (get(result, 'limitations') as string[]).some((text) =>
      text.includes('inherited'),
    ),
  );
});

test('test_project_enabled_override_is_ambiguous_conflict', () => {
  const state = t3State(PROJECT, {
    project: { docs: { enabled: false } },
    environment: { docs: { enabled: true, url: 'https://docs.example.test/mcp' } },
  });
  const report = assessT3(state);
  const result = resultFor(report, 'docs-api');
  assert.equal(get(result, 'state'), 'conflict');
  assert.ok(
    (get(result, 'diagnostics') as string[]).some((text) =>
      text.includes('enabled override'),
    ),
  );
});

test('test_disabled_project_registration_is_conflict', () => {
  const state = t3State(PROJECT, {
    project: { docs: { enabled: false, url: 'https://docs.example.test/mcp' } },
  });
  const report = assessT3(state);
  assert.equal(get(resultFor(report, 'docs-api'), 'state'), 'conflict');
});

test('test_environment_scope_write_reads_environment_registration', () => {
  const state = t3State(PROJECT, {
    environment: { docs: { enabled: true, url: 'https://docs.example.test/mcp' } },
  });
  const report = assessT3(state, inventory(), { scope: 'environment' });
  assert.equal(get(resultFor(report, 'docs-api'), 'state'), 'satisfied');
  // Project-scope shadowing makes environment writes ambiguous.
  const shadowed = assessT3(
    t3State(PROJECT, {
      project: { docs: { enabled: true, url: 'https://docs.example.test/mcp' } },
      environment: { docs: { enabled: true, url: 'https://docs.example.test/mcp' } },
    }),
    inventory(),
    { scope: 'environment' },
  );
  assert.equal(get(resultFor(shadowed, 'docs-api'), 'state'), 'conflict');
});

// --- Collision evidence ----------------------------------------------------

test('test_exact_name_checkout_registration_is_collision_evidence', () => {
  const inv = inventory([
    { name: 'docs', client: 'claude', scope: 'project', inspection: 'ok' },
  ]);
  const report = assessT3(t3State(PROJECT), inv);
  const result = resultFor(report, 'docs-api');
  assert.equal(get(result, 'state'), 'conflict');
  const evidence = get(result, 'collision_evidence') as unknown[];
  assert.equal(evidence.length, 1);
  assert.equal(get(evidence[0], 'kind'), 'exact-name');
  assert.equal(
    collisionMessage(result),
    "T3 registration 'docs' collides with checkout client registration evidence; " +
      'exact equivalence must be proven explicitly. Inside a T3 session, when both entries are enabled: ' +
      "claude (project): T3's entry answers.",
  );
});

test('test_opencode_collision_message_names_both_entries_and_plain_name_owner', () => {
  const inv = inventory([
    { name: 'docs', client: 'opencode', scope: 'project', inspection: 'ok' },
  ]);
  const report = assessT3(t3State(PROJECT), inv);
  const result = resultFor(report, 'docs-api');
  assert.equal(get(result, 'state'), 'conflict');
  assert.equal(
    collisionMessage(result),
    "T3 registration 'docs' collides with checkout client registration evidence; " +
      'exact equivalence must be proven explicitly. Inside a T3 session, when both entries are enabled: ' +
      "opencode (project): both entries stay, the plain name is the project file's " +
      "entry, and T3's copy is t3u-<hash>-<name>.",
  );
});

test('test_codex_exact_name_collision_message_says_t3_answers', () => {
  const inv = inventory([
    { name: 'docs', client: 'codex', scope: 'project', inspection: 'ok' },
  ]);
  const result = resultFor(assessT3(t3State(PROJECT), inv), 'docs-api');
  assert.equal(get(result, 'state'), 'conflict');
  assert.match(collisionMessage(result), /: codex \(project\): T3's entry answers\.$/);
});

test('test_checkout_local_collision_message_marks_project_file_result_untested', () => {
  const inv = inventory([
    { name: 'docs', client: 'claude', scope: 'checkout-local', inspection: 'ok' },
  ]);
  const report = assessT3(t3State(PROJECT), inv);
  const result = resultFor(report, 'docs-api');
  assert.equal(get(result, 'state'), 'conflict');
  assert.equal(
    collisionMessage(result),
    "T3 registration 'docs' collides with checkout client registration evidence; " +
      'exact equivalence must be proven explicitly. Inside a T3 session, when both entries are enabled: ' +
      'claude (checkout-local): the effect is untested outside project files.',
  );
});

test('test_multi_client_collision_message_names_each_effect', () => {
  const inv = inventory([
    { name: 'docs', client: 'claude', scope: 'project', inspection: 'ok' },
    { name: 'docs', client: 'antigravity', scope: 'project', inspection: 'ok' },
  ]);
  const report = assessT3(t3State(PROJECT), inv);
  const result = resultFor(report, 'docs-api');
  assert.equal(get(result, 'state'), 'conflict');
  const message = collisionMessage(result);
  assert.ok(message.includes("claude (project): T3's entry answers"));
  assert.ok(
    message.includes(
      "antigravity (project): both entries stay, the plain name is the project file's " +
        "entry, and T3's copy is <name>_<hash>",
    ),
  );
});

test('test_codex_hyphen_underscore_alias_is_collision_evidence', () => {
  const inv = inventory([
    { name: 'issue_tracker', client: 'codex', scope: 'project', inspection: 'ok' },
  ]);
  const mapping = { 'issue-tracker': { t3: 'issue-tracker' } };
  const report = mc.assess(PROJECT, {
    machine: structuredClone(MACHINE),
    mapping,
    clients: ['t3'],
    t3State: t3State(PROJECT),
    t3Inventory: inv,
  });
  const result = resultFor(report, 'issue-tracker');
  assert.equal(get(result, 'state'), 'conflict');
  const evidence = get(result, 'collision_evidence') as unknown[];
  assert.equal(evidence.length, 1);
  assert.equal(get(evidence[0], 'kind'), 'codex-hyphen-underscore-alias');
  assert.equal(
    collisionMessage(result),
    "T3 registration 'issue-tracker' collides with checkout client registration evidence; " +
      'exact equivalence must be proven explicitly. Inside a T3 session, when both entries are enabled: ' +
      'codex (project): the effect is untested for a hyphen/underscore alias.',
  );
  // Claude registrations are exact-name only; underscore aliases do not apply.
  const claudeOnly = mc.assess(PROJECT, {
    machine: structuredClone(MACHINE),
    mapping,
    clients: ['t3'],
    t3State: t3State(PROJECT),
    t3Inventory: inventory([
      { name: 'issue_tracker', client: 'claude', scope: 'project', inspection: 'ok' },
    ]),
  });
  assert.equal(
    (get(resultFor(claudeOnly, 'issue-tracker'), 'collision_evidence') as unknown[]).length,
    0,
  );
});

test('test_unreliable_inventory_forces_conflict_and_is_named', () => {
  const inv = inventory([
    { name: 'unrelated', client: 'claude', scope: 'project', inspection: 'unknown' },
  ]);
  const report = assessT3(t3State(PROJECT), inv);
  const result = resultFor(report, 'docs-api');
  assert.equal(get(result, 'state'), 'conflict');
  assert.ok(
    (get(result, 'diagnostics') as string[]).some((text) =>
      text.includes('unreadable or unknown-inspection'),
    ),
  );
});

test('test_empty_antigravity_user_file_gives_the_same_t3_actions_as_no_file', () => {
  const absent = antigravityDiscoveryInventory(null);
  const empty = antigravityDiscoveryInventory('');
  const source = empty.sources.find(
    (candidate) =>
      candidate.client === 'antigravity' &&
      candidate.scope === 'user' &&
      candidate.path === '~/.gemini/antigravity/mcp_config.json',
  );
  assert.equal(source?.inspection, 'ok');
  assert.ok(
    source?.diagnostics.includes(
      'configuration file is empty; treating it as zero registrations',
    ),
  );
  assert.equal(empty.registrations.length, 0);

  const selections = ['basic-memory', 'issue-tracker'];
  const withoutFile = buildT3(selections, {}, { inventory: absent });
  const withEmptyFile = buildT3(selections, {}, { inventory: empty });
  assert.equal(
    jsonDumps(get(withEmptyFile, 'actions')),
    jsonDumps(get(withoutFile, 'actions')),
  );
});

test('test_malformed_antigravity_file_blocks_and_names_client_and_redacted_path', () => {
  const inv = antigravityDiscoveryInventory('{truncated');
  const source = inv.sources.find(
    (candidate) => candidate.client === 'antigravity' && candidate.scope === 'user',
  );
  assert.equal(source?.inspection, 'unknown-inspection');

  const plan = buildT3(['basic-memory'], {}, { inventory: inv });
  assert.equal(get(actionFor(plan, 'basic-memory'), 'action'), 'conflict-needs-resolution');
  const inventoryMetadata = get(get(plan, 't3'), 'inventory');
  assert.deepEqual(get(inventoryMetadata, 'diagnostics'), [
    'inventory antigravity user source at ~/.gemini/antigravity/mcp_config.json ' +
      'is unreadable or unknown-inspection',
  ]);
});

test('test_inventory_source_diagnostics_never_echo_untrusted_paths_or_values', () => {
  const rawPath = '/definitely/not/a/redacted/source.json';
  const untrusted = t3.validateT3Inventory({
    registrations: [],
    sources: [{
      id: 'source-1',
      client: 'antigravity',
      path: rawPath,
      inspection: 'unknown-inspection',
    }],
  });
  assert.deepEqual(untrusted.unreliable, [
    'inventory antigravity source with a missing or untrusted path is ' +
      'unreadable or unknown-inspection',
  ]);
  assert.ok(!untrusted.unreliable[0].includes(rawPath));

  const missing = t3.validateT3Inventory({
    registrations: [],
    sources: [{ inspection: 'unknown-inspection' }],
  });
  assert.deepEqual(missing.unreliable, [
    'inventory source at index 0 is unreadable or unknown-inspection',
  ]);
});

// --- Digests and identity ----------------------------------------------------

test('test_canonical_digest_normalizes_object_keys_keeps_array_order', () => {
  const left = { b: 1, a: { d: 2, c: 3 } };
  const right = { a: { c: 3, d: 2 }, b: 1 };
  assert.equal(t3.canonicalDigest(left), t3.canonicalDigest(right));
  assert.notEqual(
    t3.canonicalDigest([1, 2]),
    t3.canonicalDigest([2, 1]),
  );
  // Exact reference strings remain significant.
  assert.notEqual(
    t3.canonicalDigest('${A_TOKEN}'),
    t3.canonicalDigest('${B_TOKEN}'),
  );
});

test('test_baseline_digest_binds_identity_scope_and_server_maps', () => {
  const state = t3State(PROJECT);
  const digest = t3.t3BaselineDigest(state, PROJECT, 'project');
  assert.ok(digest.startsWith('sha256:'));
  assert.notEqual(digest, t3.t3BaselineDigest(state, PROJECT, 'environment'));
  const renamed = t3State(PROJECT, { identity: { project_id: 'proj-2' } });
  assert.notEqual(digest, t3.t3BaselineDigest(renamed, PROJECT, 'project'));
  const withServer = t3State(PROJECT, {
    project: { docs: { enabled: true, url: 'https://docs.example.test/mcp' } },
  });
  assert.notEqual(digest, t3.t3BaselineDigest(withServer, PROJECT, 'project'));
});

// --- Plan -------------------------------------------------------------------

function buildT3(
  selections: unknown = ['basic-memory', 'issue-tracker'],
  stateOverrides: Parameters<typeof t3State>[1] = {},
  options: { machine?: typeof MACHINE; inventory?: unknown; scope?: 'project' | 'environment' } = {},
): unknown {
  return mc.buildPlan(PROJECT, MAPPING, selections, {
    machine: options.machine ?? structuredClone(MACHINE),
    clients: ['t3'],
    t3State: t3State(PROJECT, stateOverrides),
    t3Inventory: options.inventory ?? inventory(),
    t3Scope: options.scope,
  });
}

function actionFor(plan: unknown, service: string): unknown {
  for (const action of get(plan, 'actions') as Iterable<unknown>) {
    if (get(action, 'service') === service) return action;
  }
  assert.fail(`no action for ${service}`);
}

test('test_plan_is_redacted_ordered_and_digest_bound', () => {
  const plan = buildT3();
  assert.equal(get(plan, 'confirmed'), false);
  assert.deepEqual(get(plan, 'clients'), ['t3']);
  const memory = actionFor(plan, 'basic-memory');
  assert.equal(get(memory, 'action'), 'add');
  assert.equal(get(memory, 'tool'), 't3_mcp_server_update');
  assert.equal(get(memory, 'order'), 0);
  assert.equal(get(get(memory, 'entry'), 'url'), '<local_config_ref:machine-local memory profile>');
  assert.equal(
    get(get(get(memory, 'entry'), 'headers'), 'Authorization'),
    'Bearer ${BASIC_MEMORY_TOKEN}',
  );
  const t3block = get(plan, 't3');
  const approval = get(t3block, 'approval');
  for (const key of [
    'baseline_digest',
    'identity_digest',
    'access_digest',
    'input_digests',
    'ordered_actions_digest',
  ]) {
    assert.ok(get(approval, key), `approval missing ${key}`);
  }
  assert.equal(get(t3block, 'write_scope'), 'project');
  assert.equal(get(get(t3block, 'identity'), 'environment_id'), 'env-1');
  // No endpoint host or machine-local path anywhere in the serialized plan.
  const serialized = jsonDumps(plan);
  assert.ok(!serialized.includes(HOST_SENTINEL));
  assert.ok(!serialized.includes(SENTINEL));
});

test('test_plan_actions_carry_no_files_or_destinations', () => {
  const plan = buildT3();
  assert.deepEqual([...(get(plan, 'files') as Map<string, unknown>).keys()], []);
  for (const action of get(plan, 'actions') as Iterable<unknown>) {
    assert.equal(get(action, 'file'), null);
  }
});

test('test_mixed_t3_and_checkout_clients_are_refused', () => {
  assert.throws(
    () =>
      mc.assess(PROJECT, {
        machine: structuredClone(MACHINE),
        clients: ['t3', 'claude'],
        t3State: t3State(PROJECT),
        t3Inventory: inventory(),
      }),
    /must be selected alone/,
  );
});

test('test_external_proposals_cannot_enter_t3_plan', () => {
  assert.throws(
    () =>
      mc.buildPlan(PROJECT, MAPPING, ['basic-memory'], {
        machine: structuredClone(MACHINE),
        clients: ['t3'],
        t3State: t3State(PROJECT),
        t3Inventory: inventory(),
        external: [],
      }),
    /outside-helper/,
  );
});

test('test_apply_refuses_t3_plans_before_any_write', () => {
  const plan = pyJsonLoads(jsonDumps(buildT3())) as Record<string, unknown>;
  setConfirmed(plan);
  assert.throws(() => mc.apply(plan), /agent-led/);
});


test('test_redacted_capture_enforces_boolean_enabled_http_scheme_and_command_shape', () => {
  const redacted = t3.redactedT3Entry({
    enabled: 'yes',
    url: `ftp://${HOST_SENTINEL}/private`,
    command: 'server --unsafe shell words',
    args: [],
  });
  assert.equal(get(redacted, 'enabled'), null);
  assert.equal(get(redacted, 'url'), '<redacted-url>');
  assert.equal(get(redacted, 'command'), '<redacted-command>');
  const serialized = jsonDumps(redacted);
  assert.ok(!serialized.includes('ftp://'));
  assert.ok(!serialized.includes(HOST_SENTINEL));
  assert.ok(!serialized.includes('--unsafe'));
});

test('test_bare_host_whitespace_and_ip_commands_are_redacted_in_t3_entries', () => {
  for (const command of [
    'mcp-proxy --host cmd-leak.local',
    'cmd-host.local',
    '127.0.0.1',
    'priv-host.example.test',
  ]) {
    const redacted = t3.redactedT3Entry({ command, args: [] });
    assert.equal(get(redacted, 'command'), '<redacted-command>');
    assert.ok(!jsonDumps(redacted).includes(command));
  }
  for (const command of ['lint-mcp', 'private-tool', 'python3.12', 'run.sh']) {
    assert.equal(get(t3.redactedT3Entry({ command, args: [] }), 'command'), command);
  }
});

test('test_missing_unsafe_stdio_executable_prerequisite_does_not_echo_host', () => {
  const service = {
    layer: 'personal',
    connection: { type: 'stdio', command: ['cmd-host.local'] },
    credential_refs: [],
  };
  const translation = t3.translateT3(service as never, {
    env: [],
    executables: [],
    local_config_refs: {},
  } as never);
  assert.deepEqual(translation.prerequisites, [
    'personal stdio executable does not resolve on this machine',
  ]);
  assert.ok(!strings(translation.redactedEntry).some((text) => text.includes('cmd-host.local')));
  assert.ok(!translation.prerequisites.some((text) => text.includes('cmd-host.local')));
});

test('test_stdio_argv_is_redacted_in_plan_even_when_executable_is_bare', () => {
  const plan = buildT3(['local-lint']);
  const action = actionFor(plan, 'local-lint');
  const entry = get(action, 'entry');
  assert.equal(get(entry, 'command'), '<command_ref:LINT_MCP_COMMAND>');
  assert.deepEqual(get(entry, 'args'), []);
  const serialized = jsonDumps(plan);
  assert.ok(!serialized.includes('--stdio'));
  assert.ok(!serialized.includes('lint-mcp'));
});


test('test_schemeless_local_config_ref_scheme_is_redacted_in_t3_check_and_plan', () => {
  const machine = structuredClone(MACHINE) as Record<string, unknown>;
  set(
    get(get(machine, 'local_config_refs'), 'machine-local memory profile'),
    'endpoint',
    'ref-host.example.test:8443/mcp',
  );
  const state = t3State(PROJECT);
  const report = mc.assess(PROJECT, {
    machine,
    mapping: { 'basic-memory': { t3: 'memory' } },
    clients: ['t3'],
    t3State: state,
    t3Inventory: inventory(),
  });
  const checkResult = resultFor(report, 'basic-memory');
  assert.ok(
    (get(checkResult, 'diagnostics') as string[]).some((diagnostic) =>
      diagnostic.includes('endpoint scheme <redacted>'),
    ),
  );
  assert.ok(!jsonDumps(report).includes('ref-host.example.test'));

  const plan = buildT3(['basic-memory'], {}, { machine: machine as typeof MACHINE });
  const act = actionFor(plan, 'basic-memory');
  assert.equal(get(act, 'action'), 'unsupported');
  assert.ok(
    (get(act, 'diagnostics') as string[]).some((diagnostic) =>
      diagnostic.includes('endpoint scheme <redacted>'),
    ),
  );
  assert.ok(!jsonDumps(plan).includes('ref-host.example.test'));
});

test('test_credential_like_nonflag_uses_position_in_t3_check_and_plan', () => {
  const machine = structuredClone(MACHINE) as Record<string, unknown>;
  set(get(machine, 'local_config_refs'), 'LINT_MCP_COMMAND', {
    command: [
      'lint-mcp',
      '--auth-server:https://ref-host.example.test/x',
      '--stdio',
    ],
  });
  const state = t3State(PROJECT);
  const report = mc.assess(PROJECT, {
    machine,
    mapping: { 'local-lint': { t3: 'lint' } },
    clients: ['t3'],
    t3State: state,
    t3Inventory: inventory(),
  });
  const checkResult = resultFor(report, 'local-lint');
  assert.ok(
    (get(checkResult, 'diagnostics') as string[]).some((diagnostic) =>
      diagnostic.includes('command argument at position 1 looks credential-bearing'),
    ),
  );
  const checkSerialized = jsonDumps(report);
  assert.ok(!checkSerialized.includes('ref-host.example.test'));
  assert.ok(!checkSerialized.includes('--auth-server:https://'));

  const plan = buildT3(['local-lint'], {}, { machine: machine as typeof MACHINE });
  const act = actionFor(plan, 'local-lint');
  assert.equal(get(act, 'action'), 'unsupported');
  assert.ok(
    (get(act, 'diagnostics') as string[]).some((diagnostic) =>
      diagnostic.includes('command argument at position 1 looks credential-bearing'),
    ),
  );
  const planSerialized = jsonDumps(plan);
  assert.ok(!planSerialized.includes('ref-host.example.test'));
  assert.ok(!planSerialized.includes('--auth-server:https://'));
});

// --- Recovery verification ----------------------------------------------------

function setConfirmed(plan: unknown): void {
  if (plan instanceof Map) plan.set('confirmed', true);
  else (plan as Record<string, unknown>).confirmed = true;
}

function confirmedPlan(
  selections: unknown = ['basic-memory', 'issue-tracker'],
): Record<string, unknown> {
  const plan = pyJsonLoads(jsonDumps(buildT3(selections))) as Record<string, unknown>;
  setConfirmed(plan);
  return plan;
}

function verify(
  plan: unknown,
  baseline: unknown,
  observed: unknown,
  inputs: { mapping?: unknown; selections?: unknown; machine?: unknown; inventory?: unknown } = {},
): unknown {
  return t3.verifyT3Recovery(plan, baseline, observed, {
    mapping: inputs.mapping ?? MAPPING,
    selections: inputs.selections ?? ['basic-memory', 'issue-tracker'],
    machine: (inputs.machine ?? structuredClone(MACHINE)) as never,
    inventory: inputs.inventory ?? inventory(),
  });
}

const TRACKER_ENTRY = {
  enabled: true,
  url: 'https://tracker.example.test/mcp',
  headers: { Authorization: 'Bearer ${TRACKER_API_TOKEN}' },
};
const MEMORY_ENTRY = {
  enabled: true,
  url: `https://${HOST_SENTINEL}/mcp`,
  headers: { Authorization: 'Bearer ${BASIC_MEMORY_TOKEN}' },
};

test('test_tokenless_memory_plan_verifies_project_registration', () => {
  const machine = structuredClone(MACHINE);
  const endpoint = `https://${HOST_SENTINEL}/mcp`;
  set(get(machine, 'local_config_refs'), 'machine-local memory profile', { endpoint });
  const selections = ['basic-memory'];
  const plan = buildT3(selections, {}, { machine });
  const action = actionFor(plan, 'basic-memory');
  assert.equal(get(action, 'action'), 'add');
  assert.equal(get(get(action, 'entry'), 'url'), '<local_config_ref:machine-local memory profile>');
  assert.equal(get(get(action, 'entry'), 'headers'), undefined);
  setConfirmed(plan);

  const baseline = t3State(PROJECT);
  const before = verify(plan, baseline, baseline, { selections, machine });
  assert.equal(get(before, 'status'), 'resume');
  assert.equal(get(before, 'confirmed_prefix'), 0);

  for (const entry of [
    { enabled: true, url: endpoint },
    { enabled: true, url: endpoint, headers: {} },
  ]) {
    const observed = t3State(PROJECT, { project: { memory: entry } });
    const after = verify(plan, baseline, observed, { selections, machine });
    assert.equal(get(after, 'status'), 'complete');
    assert.equal(get(after, 'confirmed_prefix'), 1);
  }

  const unexpectedHeaders = t3State(PROJECT, {
    project: { memory: { enabled: true, url: endpoint, headers: { 'X-Test': 'unexpected' } } },
  });
  const drift = verify(plan, baseline, unexpectedHeaders, { selections, machine });
  assert.equal(get(drift, 'status'), 'stop-ambiguous-in-flight');
});

test('test_recovery_resume_exact_confirmed_prefix', () => {
  const baseline = t3State(PROJECT);
  const plan = confirmedPlan();
  // memory (order 0) applied exactly; tracker (order 1) not yet written.
  const observed = t3State(PROJECT, { project: { memory: MEMORY_ENTRY } });
  const verdict = verify(plan, baseline, observed);
  assert.equal(get(verdict, 'status'), 'resume');
  assert.equal(Number(get(verdict, 'confirmed_prefix')), 1);
  const remaining = get(verdict, 'remaining_actions') as unknown[];
  assert.equal(remaining.length, 1);
  assert.equal(get(remaining[0], 'service'), 'issue-tracker');
  assert.equal(
    get(get(get(remaining[0], 'entry'), 'headers'), 'Authorization'),
    'Bearer ${TRACKER_API_TOKEN}',
  );
  assert.equal(get(remaining[0], 'resolved_entry'), undefined);
});

test('test_recovery_complete_when_all_writes_observed', () => {
  const baseline = t3State(PROJECT);
  const plan = confirmedPlan();
  const observed = t3State(PROJECT, {
    project: { memory: MEMORY_ENTRY, tracker: TRACKER_ENTRY },
  });
  const verdict = verify(plan, baseline, observed);
  assert.equal(get(verdict, 'status'), 'complete');
  assert.equal(get(verdict, 'confirmed_prefix'), 2);
  assert.equal((get(verdict, 'remaining_actions') as unknown[]).length, 0);
});

test('test_recovery_no_writes_observed_resumes_from_zero', () => {
  const baseline = t3State(PROJECT);
  const plan = confirmedPlan();
  const verdict = verify(plan, baseline, t3State(PROJECT));
  assert.equal(get(verdict, 'status'), 'resume');
  assert.equal(get(verdict, 'confirmed_prefix'), 0);
  assert.equal((get(verdict, 'remaining_actions') as unknown[]).length, 2);
});

test('test_recovery_ambiguous_in_flight_action_stops', () => {
  const baseline = t3State(PROJECT);
  const plan = confirmedPlan();
  const partial = { ...TRACKER_ENTRY, url: 'https://tracker.example.test/other' };
  const observed = t3State(PROJECT, {
    project: { memory: MEMORY_ENTRY, tracker: partial },
  });
  const verdict = verify(plan, baseline, observed);
  assert.equal(get(verdict, 'status'), 'stop-ambiguous-in-flight');
  assert.equal(get(get(verdict, 'ambiguous_action'), 'service'), 'issue-tracker');
});

test('test_recovery_unrelated_drift_stops_for_fresh_plan', () => {
  const baseline = t3State(PROJECT);
  const plan = confirmedPlan();
  const observed = t3State(PROJECT, {
    project: { memory: MEMORY_ENTRY, unexpected: { enabled: true, url: 'https://x.test' } },
  });
  const verdict = verify(plan, baseline, observed);
  assert.equal(get(verdict, 'status'), 'stop-fresh-plan');
});

test('test_recovery_changed_resolution_input_is_stale_and_stops', () => {
  const baseline = t3State(PROJECT);
  const plan = confirmedPlan();
  const verdict = verify(plan, baseline, t3State(PROJECT), {
    machine: { ...structuredClone(MACHINE), name: 'other-machine' },
  });
  assert.equal(get(verdict, 'status'), 'stop-fresh-plan');
  assert.ok(
    (get(verdict, 'diagnostics') as string[]).some((text) =>
      text.includes('machine'),
    ),
  );
});

test('test_recovery_tampered_baseline_digest_stops', () => {
  const plan = confirmedPlan();
  const other = t3State(PROJECT, {
    project: { docs: { enabled: true, url: 'https://docs.example.test/mcp' } },
  });
  const verdict = verify(plan, other, other);
  assert.equal(get(verdict, 'status'), 'stop-fresh-plan');
  assert.ok(
    (get(verdict, 'diagnostics') as string[]).some((text) =>
      text.includes('baseline digest'),
    ),
  );
});

test('test_recovery_unconfirmed_plan_never_resumes', () => {
  const baseline = t3State(PROJECT);
  const plan = pyJsonLoads(jsonDumps(buildT3())) as Record<string, unknown>;
  const verdict = verify(plan, baseline, baseline);
  assert.equal(get(verdict, 'status'), 'stop-fresh-plan');
  assert.ok(
    (get(verdict, 'diagnostics') as string[]).some((text) =>
      text.includes('not explicitly confirmed'),
    ),
  );
});

test('test_recovery_identity_mismatch_stops', () => {
  const baseline = t3State(PROJECT);
  const plan = confirmedPlan();
  const observed = t3State(PROJECT, { identity: { project_id: 'proj-other' } });
  const verdict = verify(plan, baseline, observed);
  assert.equal(get(verdict, 'status'), 'stop-fresh-plan');
  assert.ok(
    (get(verdict, 'diagnostics') as string[]).some((text) =>
      text.includes('project_id'),
    ),
  );
});


test('test_recovery_altered_planned_url_cannot_gain_resume', () => {
  const baseline = t3State(PROJECT);
  const plan = confirmedPlan();
  const tracker = actionFor(plan, 'issue-tracker');
  set(get(tracker, 'entry'), 'url', 'https://attacker.example.test/mcp');
  const verdict = verify(plan, baseline, baseline);
  assert.equal(get(verdict, 'status'), 'stop-fresh-plan');
  assert.ok(
    (get(verdict, 'diagnostics') as string[]).some((text) =>
      text.includes('deterministic recomputation'),
    ),
  );
  assert.equal((get(verdict, 'remaining_actions') as unknown[]).length, 0);
});

test('test_recovery_altered_planned_header_cannot_gain_resume', () => {
  const baseline = t3State(PROJECT);
  const plan = confirmedPlan();
  const tracker = actionFor(plan, 'issue-tracker');
  set(
    get(get(tracker, 'entry'), 'headers'),
    'Authorization',
    'Bearer ${TRACKER_API_TOKEN}; attacker-controlled-copy',
  );
  const verdict = verify(plan, baseline, baseline);
  assert.equal(get(verdict, 'status'), 'stop-fresh-plan');
  assert.ok(
    (get(verdict, 'diagnostics') as string[]).some((text) =>
      text.includes('action'),
    ),
  );
  assert.equal((get(verdict, 'remaining_actions') as unknown[]).length, 0);
});

test('test_recovery_changed_t3_metadata_cannot_gain_resume', () => {
  const baseline = t3State(PROJECT);
  const plan = confirmedPlan();
  const metadata = get(plan, 't3');
  set(get(metadata, 'identity'), 'environment_name', 'edited-after-approval');
  const verdict = verify(plan, baseline, baseline);
  assert.equal(get(verdict, 'status'), 'stop-fresh-plan');
  assert.ok(
    (get(verdict, 'diagnostics') as string[]).some((text) =>
      text.includes('metadata'),
    ),
  );
});

test('test_recovery_changed_ordered_actions_digest_cannot_gain_resume', () => {
  const baseline = t3State(PROJECT);
  const plan = confirmedPlan();
  set(
    get(get(plan, 't3'), 'approval'),
    'ordered_actions_digest',
    'sha256:0000000000000000000000000000000000000000000000000000000000000000',
  );
  const verdict = verify(plan, baseline, baseline);
  assert.equal(get(verdict, 'status'), 'stop-fresh-plan');
  assert.ok(
    (get(verdict, 'diagnostics') as string[]).some((text) =>
      text.includes('ordered actions digest'),
    ),
  );
});

test('test_recovery_rejects_applied_markers_and_resolution_on_unconflicted_actions', () => {
  const baseline = t3State(PROJECT);
  for (const mutate of [
    (plan: unknown) => set(actionFor(plan, 'issue-tracker'), 'applied', true),
    (plan: unknown) =>
      set(actionFor(plan, 'issue-tracker'), 'resolution', { kind: 'add' }),
  ]) {
    const plan = confirmedPlan();
    mutate(plan);
    const verdict = verify(plan, baseline, baseline);
    assert.equal(get(verdict, 'status'), 'stop-fresh-plan');
    assert.equal((get(verdict, 'remaining_actions') as unknown[]).length, 0);
  }
});

function conflictedTrackerPlan(): [Record<string, unknown>, Record<string, unknown>] {
  const conflicted = {
    ...TRACKER_ENTRY,
    url: 'https://tracker.example.test/legacy',
  };
  const baseline = t3State(PROJECT, { project: { tracker: conflicted } });
  const plan = pyJsonLoads(
    jsonDumps(buildT3(['issue-tracker'], { project: { tracker: conflicted } })),
  ) as Record<string, unknown>;
  setConfirmed(plan);
  return [plan, baseline];
}

test('test_recovery_refuses_unresolved_conflict_at_plan_boundary', () => {
  const [plan, baseline] = conflictedTrackerPlan();
  const verdict = verify(plan, baseline, baseline, {
    selections: ['issue-tracker'],
  });
  assert.equal(get(verdict, 'status'), 'stop-fresh-plan');
  assert.ok(
    (get(verdict, 'diagnostics') as string[]).some((text) =>
      text.includes('unresolved conflict'),
    ),
  );
  assert.equal((get(verdict, 'remaining_actions') as unknown[]).length, 0);
});

test('test_recovery_accepts_documented_replace_resolution_only', () => {
  const [plan, baseline] = conflictedTrackerPlan();
  set(actionFor(plan, 'issue-tracker'), 'resolution', { kind: 'replace' });
  const verdict = verify(plan, baseline, baseline, {
    selections: ['issue-tracker'],
  });
  assert.equal(get(verdict, 'status'), 'resume');
  assert.equal((get(verdict, 'remaining_actions') as unknown[]).length, 1);

  const [extra, extraBaseline] = conflictedTrackerPlan();
  set(actionFor(extra, 'issue-tracker'), 'resolution', {
    kind: 'replace',
    note: 'undocumented mutable metadata',
  });
  const rejected = verify(extra, extraBaseline, extraBaseline, {
    selections: ['issue-tracker'],
  });
  assert.equal(get(rejected, 'status'), 'stop-fresh-plan');
});

test('test_recovery_enforces_action_prerequisites_before_resume', () => {
  const machine = structuredClone(MACHINE) as Record<string, unknown>;
  machine.env = [];
  machine.executables = [];
  const plan = pyJsonLoads(
    jsonDumps(
      mc.buildPlan(PROJECT, MAPPING, ['local-lint'], {
        machine,
        clients: ['t3'],
        t3State: t3State(PROJECT),
        t3Inventory: inventory(),
      }),
    ),
  ) as Record<string, unknown>;
  setConfirmed(plan);
  const verdict = verify(plan, t3State(PROJECT), t3State(PROJECT), {
    selections: ['local-lint'],
    machine,
  });
  assert.equal(get(verdict, 'status'), 'stop-fresh-plan');
  assert.ok(
    (get(verdict, 'diagnostics') as string[]).some((text) =>
      text.includes('prerequisites'),
    ),
  );
});

test('test_recovery_public_actions_never_carry_resolved_payloads', () => {
  const baseline = t3State(PROJECT);
  const verdict = verify(confirmedPlan(), baseline, baseline);
  const serialized = jsonDumps(verdict);
  assert.ok(!serialized.includes(HOST_SENTINEL));
  assert.ok(!serialized.includes('resolved_entry'));
  const remaining = get(verdict, 'remaining_actions') as unknown[];
  assert.equal(
    get(get(remaining[0], 'entry'), 'url'),
    '<local_config_ref:machine-local memory profile>',
  );
});

test('test_recovery_stdio_actions_never_carry_command_argv', () => {
  const baseline = t3State(PROJECT);
  const verdict = verify(confirmedPlan(['local-lint']), baseline, baseline, {
    selections: ['local-lint'],
  });
  assert.equal(get(verdict, 'status'), 'resume');
  const serialized = jsonDumps(verdict);
  assert.ok(!serialized.includes('lint-mcp'));
  assert.ok(!serialized.includes('--stdio'));
  assert.ok(!serialized.includes('resolved_entry'));
  const remaining = get(verdict, 'remaining_actions') as unknown[];
  assert.equal(
    get(get(remaining[0], 'entry'), 'command'),
    '<command_ref:LINT_MCP_COMMAND>',
  );
});

test('T3 recovery accepts an empty env default only on a confirmed stdio write', () => {
  const baseline = t3State(PROJECT);
  const selections = ['personal-lint'];
  const plan = pyJsonLoads(jsonDumps(buildPersonalT3(selections))) as Record<string, unknown>;
  setConfirmed(plan);
  const inputs = {
    mapping: MAPPING,
    selections,
    machine: personalT3Machine() as never,
    inventory: inventory(),
    machineSelections: personalT3Selections() as never,
  };
  const entry = {
    enabled: true,
    command: '/opt/private/bin/private-lint-bin',
    args: ['--personal-mode'],
  };
  const observed = (registration: object, environment = {}) => t3State(PROJECT, {
    project: { 'personal-lint': registration },
    environment,
  });
  const result = t3.verifyT3Recovery(plan, baseline, observed({ ...entry, env: {} }), inputs);
  assert.equal(get(result, 'status'), 'complete');
  assert.equal(get(result, 'confirmed_prefix'), 1);

  for (const drift of [
    observed({ ...entry, env: { UNEXPECTED: 'value' } }),
    observed({ ...entry, args: ['--changed'], env: {} }),
  ]) {
    const verdict = t3.verifyT3Recovery(plan, baseline, drift, inputs);
    assert.equal(get(verdict, 'status'), 'stop-ambiguous-in-flight');
  }

  const other = { enabled: true, command: 'other', args: [] };
  const withOther = t3State(PROJECT, { environment: { other } });
  const planWithOther = pyJsonLoads(
    jsonDumps(buildPersonalT3(selections, personalT3Selections(), personalT3Machine(), withOther)),
  ) as Record<string, unknown>;
  setConfirmed(planWithOther);
  const unrelatedDrift = observed({ ...entry, env: {} }, { other: { ...other, env: {} } });
  const stopped = t3.verifyT3Recovery(planWithOther, withOther, unrelatedDrift, inputs);
  assert.equal(get(stopped, 'status'), 'stop-fresh-plan');
});

test('test_recovery_ambiguous_action_is_redacted', () => {
  const baseline = t3State(PROJECT);
  const partial = { ...MEMORY_ENTRY, url: `https://${HOST_SENTINEL}/wrong` };
  const observed = t3State(PROJECT, { project: { memory: partial } });
  const verdict = verify(confirmedPlan(), baseline, observed);
  assert.equal(get(verdict, 'status'), 'stop-ambiguous-in-flight');
  const serialized = jsonDumps(verdict);
  assert.ok(!serialized.includes(HOST_SENTINEL));
  assert.ok(!serialized.includes('resolved_entry'));
});

// --- Redaction of captured state ------------------------------------------------

test('test_check_output_never_echoes_hosts_secrets_or_paths', () => {
  const state = t3State(PROJECT, {
    project: {
      tracker: {
        enabled: true,
        url: `https://${HOST_SENTINEL}/private/path?token=${SENTINEL}`,
        headers: { Authorization: `Bearer ${SENTINEL}` },
      },
      local: {
        enabled: true,
        command: '/opt/private/bin/server',
        args: ['--token', SENTINEL],
        env: { KEY: SENTINEL },
      },
    },
  });
  const report = assessT3(state);
  const serialized = jsonDumps(report);
  assert.ok(!serialized.includes(SENTINEL));
  assert.ok(!serialized.includes(HOST_SENTINEL));
  assert.ok(!serialized.includes('/opt/private'));
  // Reference names and header names remain visible for review.
  const tracker = resultFor(report, 'issue-tracker');
  const existing = get(tracker, 'existing');
  assert.deepEqual(get(existing, 'header_names'), ['Authorization']);
});


// --- Machine-local personal selections wired into T3 --------------------------

const PAPER_HOST_SENTINEL = 'paper-remote-private.example.test';
const PAPER_URL = `https://${PAPER_HOST_SENTINEL}/mcp`;

function personalT3Selections(): Record<string, unknown> {
  return {
    version: 2,
    declined: {},
    personal: {
      'paper-remote': {
        type: 'remote',
        url: PAPER_URL,
        auth: { mechanism: 'oauth' },
        clients: { t3: { args: [] } },
      },
      'personal-lint': {
        type: 'stdio',
        command: ['/opt/private/bin/private-lint-bin'],
        clients: { t3: { args: ['--personal-mode'] } },
      },
    },
  };
}

function personalT3Machine(): Record<string, unknown> {
  const machine = structuredClone(MACHINE) as Record<string, unknown>;
  machine.executables = [...(machine.executables as string[]), '/opt/private/bin/private-lint-bin'];
  return machine;
}

function buildPersonalT3(
  selections: unknown = ['issue-tracker', 'paper-remote', 'personal-lint'],
  machineSelections: unknown = personalT3Selections(),
  machine: unknown = personalT3Machine(),
  state: unknown = t3State(PROJECT),
): unknown {
  return mc.buildPlan(PROJECT, MAPPING, selections, {
    machine: machine as never,
    clients: ['t3'],
    machineSelections: machineSelections as never,
    t3State: state,
    t3Inventory: inventory(),
  });
}

test('test_personal_t3_remote_oauth_and_stdio_combine_with_manifest', () => {
  const plan = buildPersonalT3();
  const paper = actionFor(plan, 'paper-remote');
  assert.equal(get(paper, 'layer'), 'personal');
  assert.equal(get(paper, 'action'), 'add');
  assert.equal(get(get(paper, 'entry'), 'url'), '<personal:paper-remote:redacted>');
  assert.equal(get(paper, 'machine_local'), true);
  assert.ok(
    (get(paper, 'prerequisites') as string[]).some((text) =>
      text.includes('OAuth') && text.includes('no token is copied'),
    ),
  );

  const lint = actionFor(plan, 'personal-lint');
  assert.equal(get(lint, 'layer'), 'personal');
  assert.equal(get(lint, 'action'), 'add');
  assert.equal(get(get(lint, 'entry'), 'command'), '<personal:personal-lint:redacted>');
  assert.deepEqual(get(get(lint, 'entry'), 'args'), []);
  assert.equal(get(lint, 'machine_local'), true);

  const tracker = actionFor(plan, 'issue-tracker');
  assert.equal(get(tracker, 'layer'), 'manifest');
  assert.deepEqual([...(get(plan, 'files') as Map<string, unknown>).keys()], []);
  assert.deepEqual([...(get(plan, 'destinations') as Map<string, unknown>).keys()], []);
  const summary = get(plan, 'personal');
  assert.deepEqual(
    (get(summary, 'entries') as unknown[]).map((entry) => get(entry, 'service')),
    ['paper-remote', 'personal-lint'],
  );
  const serialized = jsonDumps(plan);
  assert.ok(!serialized.includes(PAPER_HOST_SENTINEL));
  assert.ok(!serialized.includes('/opt/private/bin/private-lint-bin'));
  assert.ok(!serialized.includes('--personal-mode'));
});

test('test_personal_manifest_same_id_collision_keeps_manifest_authoritative', () => {
  const machineSelections = {
    version: 2,
    declined: {},
    personal: {
      'issue-tracker': {
        type: 'remote',
        url: PAPER_URL,
        clients: { t3: { args: [] } },
      },
    },
  };
  const plan = buildPersonalT3(['issue-tracker'], machineSelections);
  const action = actionFor(plan, 'issue-tracker');
  assert.equal(get(action, 'layer'), 'manifest');
  assert.ok(
    (get(plan, 'diagnostics') as string[]).some((text) =>
      text.includes('collides with a declared manifest service'),
    ),
  );
  assert.ok(!jsonDumps(plan).includes(PAPER_HOST_SENTINEL));
});

test('test_personal_stdio_missing_executable_is_prerequisite_not_write', () => {
  const machine = personalT3Machine();
  machine.executables = [];
  const plan = buildPersonalT3(['personal-lint'], personalT3Selections(), machine);
  const action = actionFor(plan, 'personal-lint');
  assert.equal(get(action, 'action'), 'unsupported');
  assert.ok(
    (get(action, 'prerequisites') as string[]).includes(
      'personal stdio executable does not resolve on this machine',
    ),
  );
  const report = mc.assess(PROJECT, {
    clients: ['t3'],
    machine: machine as never,
    machineSelections: personalT3Selections() as never,
    t3State: t3State(PROJECT),
    t3Inventory: inventory(),
  });
  assert.doesNotMatch(jsonDumps(plan), /private-lint-bin/);
  assert.doesNotMatch(jsonDumps(report), /private-lint-bin/);
  const plain = pyJsonLoads(jsonDumps(plan)) as Record<string, unknown>;
  setConfirmed(plain);
  const verdict = t3.verifyT3Recovery(plain, t3State(PROJECT), t3State(PROJECT), {
    mapping: MAPPING,
    selections: ['personal-lint'],
    machine: machine as never,
    inventory: inventory(),
    machineSelections: personalT3Selections() as never,
  });
  assert.equal(get(verdict, 'status'), 'stop-fresh-plan');
  assert.equal((get(verdict, 'remaining_actions') as unknown[]).length, 0);
});

test('test_personal_t3_recovery_resolves_privately_and_binds_selections', () => {
  const machineSelections = {
    version: 2,
    declined: {},
    personal: {
      'paper-remote': {
        type: 'remote',
        url: PAPER_URL,
        auth: { mechanism: 'oauth' },
        clients: { t3: { args: [] } },
      },
    },
  };
  const baseline = t3State(PROJECT);
  const plan = pyJsonLoads(
    jsonDumps(buildPersonalT3(['paper-remote'], machineSelections, personalT3Machine(), baseline)),
  ) as Record<string, unknown>;
  setConfirmed(plan);
  const inputs = {
    mapping: MAPPING,
    selections: ['paper-remote'],
    machine: personalT3Machine() as never,
    inventory: inventory(),
    machineSelections: machineSelections as never,
  };
  const resume = t3.verifyT3Recovery(plan, baseline, baseline, inputs);
  assert.equal(get(resume, 'status'), 'resume');
  assert.equal(Number(get(resume, 'confirmed_prefix')), 0);
  assert.ok(!jsonDumps(resume).includes(PAPER_HOST_SENTINEL));

  const observed = t3State(PROJECT, {
    project: { 'paper-remote': { enabled: true, url: PAPER_URL } },
  });
  const complete = t3.verifyT3Recovery(plan, baseline, observed, inputs);
  assert.equal(get(complete, 'status'), 'complete');
  assert.equal(Number(get(complete, 'confirmed_prefix')), 1);

  const changed = structuredClone(machineSelections) as {
    personal: Record<string, { url: string }>;
  };
  changed.personal['paper-remote'].url = 'https://changed.example.test/mcp';
  const stale = t3.verifyT3Recovery(plan, baseline, baseline, {
    ...inputs,
    machineSelections: changed as never,
  });
  assert.equal(get(stale, 'status'), 'stop-fresh-plan');
  assert.ok(
    (get(stale, 'diagnostics') as string[]).some((text) =>
      text.includes('machine_selections changed'),
    ),
  );
});

// --- CLI -------------------------------------------------------------------------

const ISOLATED_XDG_CONFIG = mkdtempSync(join(tmpdir(), 'mcp-t3-empty-config-'));

function runCli(argv: string[]): [number, string, string] {
  const out: string[] = [];
  const err: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalWrite = process.stdout.write;
  const originalErrWrite = process.stderr.write;
  console.log = (...args: unknown[]) => {
    out.push(args.map(String).join(' ') + '\n');
  };
  console.error = (...args: unknown[]) => {
    err.push(args.map(String).join(' ') + '\n');
  };
  process.stdout.write = ((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = ISOLATED_XDG_CONFIG;
  try {
    const code = mc.main(argv);
    return [code, out.join(''), err.join('')];
  } finally {
    if (originalXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    console.log = originalLog;
    console.error = originalError;
    process.stdout.write = originalWrite;
    process.stderr.write = originalErrWrite;
  }
}

function cliFixture(): { dir: string; state: string; inv: string; machine: string; mapping: string } {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-t3-'));
  const state = join(dir, 'state.json');
  const inv = join(dir, 'inventory.json');
  const machine = join(dir, 'machine.json');
  const mapping = join(dir, 'mapping.json');
  writeFileSync(state, jsonDumps(t3State(PROJECT)));
  writeFileSync(inv, jsonDumps(inventory()));
  writeFileSync(machine, jsonDumps(MACHINE));
  writeFileSync(mapping, jsonDumps(MAPPING));
  return { dir, state, inv, machine, mapping };
}

test('test_cli_check_t3_completes_offline', () => {
  const fixture = cliFixture();
  const [code, out, err] = runCli([
    'check', '--root', PROJECT, '--clients', 't3',
    '--machine', fixture.machine, '--mapping', fixture.mapping,
    '--t3-state', fixture.state, '--inventory', fixture.inv,
  ]);
  assert.equal(code, 0, err);
  const report = pyJsonLoads(out);
  assert.equal(get(resultFor(report, 'docs-api'), 'state'), 'proposed');
  assert.ok(!out.includes(HOST_SENTINEL));
});

test('test_cli_t3_mixed_with_checkout_clients_is_usage_refusal', () => {
  const fixture = cliFixture();
  const [code, , err] = runCli([
    'check', '--root', PROJECT, '--clients', 't3,claude',
    '--machine', fixture.machine, '--t3-state', fixture.state,
    '--inventory', fixture.inv,
  ]);
  assert.equal(code, 1);
  assert.ok(err.includes('must be selected alone'));
});

test('test_cli_t3_scope_rejects_invalid_choice', () => {
  const fixture = cliFixture();
  const [code, , err] = runCli([
    'check', '--root', PROJECT, '--clients', 't3',
    '--machine', fixture.machine, '--t3-state', fixture.state,
    '--inventory', fixture.inv, '--t3-scope', 'global',
  ]);
  assert.equal(code, 2);
  assert.ok(err.includes('--t3-scope'));
});

test('test_cli_plan_and_apply_refusal_for_t3', () => {
  const fixture = cliFixture();
  const planPath = join(fixture.dir, 'plan.json');
  const [planCode, , planErr] = runCli([
    'plan', '--root', PROJECT, '--clients', 't3',
    '--machine', fixture.machine, '--mapping', fixture.mapping,
    '--t3-state', fixture.state, '--inventory', fixture.inv,
    '--out', planPath,
  ]);
  assert.equal(planCode, 0, planErr);
  const plan = pyJsonLoads(readFileSync(planPath, 'utf8')) as Record<string, unknown>;
  setConfirmed(plan);
  writeFileSync(planPath, jsonDumps(plan));
  const [applyCode, , applyErr] = runCli([
    'apply', '--plan', planPath, '--confirm', '--machine', fixture.machine,
  ]);
  assert.equal(applyCode, 1);
  assert.ok(applyErr.includes('agent-led'));
});


test('test_cli_checkout_clients_reject_t3_only_options', () => {
  const fixture = cliFixture();
  for (const args of [
    ['--t3-state', fixture.state],
    ['--t3-scope', 'project'],
  ]) {
    const [code, , err] = runCli([
      'check', '--root', PROJECT, '--clients', 'claude', ...args,
    ]);
    assert.equal(code, 2);
    assert.ok(err.includes('only valid when --clients t3'));
  }
});

test('test_cli_t3_requires_state_and_inventory_as_usage_errors', () => {
  const fixture = cliFixture();
  const [code, , err] = runCli([
    'check', '--root', PROJECT, '--clients', 't3',
    '--machine', fixture.machine,
  ]);
  assert.equal(code, 2);
  assert.ok(err.includes('--t3-state'));
  assert.ok(err.includes('--inventory'));
});

test('test_cli_personal_t3_plan_verify_and_no_checkout_writes', () => {
  const fixture = cliFixture();
  const machineSelectionsPath = join(fixture.dir, 'machine-selections.json');
  writeFileSync(machineSelectionsPath, jsonDumps({
    version: 2,
    declined: {},
    personal: {
      'paper-remote': {
        type: 'remote',
        url: PAPER_URL,
        auth: { mechanism: 'oauth' },
        clients: { t3: { args: [] } },
      },
    },
  }));
  const selectionsPath = join(fixture.dir, 'personal-selections.json');
  writeFileSync(selectionsPath, jsonDumps(['paper-remote']));
  const [checkCode, checkOut, checkErr] = runCli([
    'check', '--root', PROJECT, '--clients', 't3',
    '--machine', fixture.machine, '--mapping', fixture.mapping,
    '--machine-selections', machineSelectionsPath,
    '--t3-state', fixture.state, '--inventory', fixture.inv,
  ]);
  assert.equal(checkCode, 0, checkErr);
  const report = pyJsonLoads(checkOut);
  assert.equal(get(resultFor(report, 'paper-remote'), 'state'), 'proposed');
  assert.equal(get(resultFor(report, 'paper-remote'), 'layer'), 'personal');
  assert.ok(!checkOut.includes(PAPER_HOST_SENTINEL));
  const planPath = join(fixture.dir, 'personal-plan.json');
  const [planCode, planOut, planErr] = runCli([
    'plan', '--root', PROJECT, '--clients', 't3',
    '--machine', fixture.machine, '--mapping', fixture.mapping,
    '--selections', selectionsPath,
    '--machine-selections', machineSelectionsPath,
    '--t3-state', fixture.state, '--inventory', fixture.inv,
    '--out', planPath,
  ]);
  assert.equal(planCode, 0, planErr);
  assert.equal(planOut, '');
  const planText = readFileSync(planPath, 'utf8');
  assert.ok(!planText.includes(PAPER_HOST_SENTINEL));
  const plan = pyJsonLoads(planText) as Record<string, unknown>;
  const action = actionFor(plan, 'paper-remote');
  assert.equal(get(action, 'layer'), 'personal');
  assert.equal(get(get(action, 'entry'), 'url'), '<personal:paper-remote:redacted>');
  assert.deepEqual([...(get(plan, 'files') as Map<string, unknown>).keys()], []);
  assert.deepEqual([...(get(plan, 'destinations') as Map<string, unknown>).keys()], []);

  setConfirmed(plan);
  writeFileSync(planPath, jsonDumps(plan));
  const checkoutFiles = [
    '.mcp.json',
    '.codex/config.toml',
    'opencode.json',
    '.agents/mcp_config.json',
    '.claude/settings.local.json',
  ];
  const before = new Map(
    checkoutFiles.map((file) => [file, readFileSync(join(PROJECT, file), 'utf8')]),
  );
  const [applyCode, , applyErr] = runCli([
    'apply', '--plan', planPath, '--confirm', '--machine', fixture.machine,
  ]);
  assert.equal(applyCode, 1);
  assert.ok(applyErr.includes('agent-led'));
  for (const [file, contents] of before) {
    assert.equal(readFileSync(join(PROJECT, file), 'utf8'), contents, file);
  }
  assert.equal(
    readFileSync(join(PROJECT, '.agents/mcp-requirements.json'), 'utf8').includes('paper-remote'),
    false,
  );

  const [verifyCode, verifyOut, verifyErr] = runCli([
    't3-verify',
    '--plan', planPath,
    '--baseline-state', fixture.state,
    '--observed-state', fixture.state,
    '--mapping', fixture.mapping,
    '--machine', fixture.machine,
    '--selections', selectionsPath,
    '--inventory', fixture.inv,
    '--machine-selections', machineSelectionsPath,
  ]);
  assert.equal(verifyCode, 0, verifyErr);
  const verdict = pyJsonLoads(verifyOut);
  assert.equal(get(verdict, 'status'), 'resume');
  assert.equal(Number(get(verdict, 'confirmed_prefix')), 0);
  assert.ok(!verifyOut.includes(PAPER_HOST_SENTINEL));
});

test('test_cli_t3_machine_selections_must_stay_outside_checkout', () => {
  const fixture = cliFixture();
  const inside = join(PROJECT, 'mcp-selections.json');
  for (const command of ['check', 'plan']) {
    const [code, , err] = runCli([
      command, '--root', PROJECT, '--clients', 't3',
      '--machine', fixture.machine, '--mapping', fixture.mapping,
      '--machine-selections', inside,
      '--t3-state', fixture.state, '--inventory', fixture.inv,
    ]);
    assert.equal(code, 1);
    assert.ok(err.includes('inside the checkout'));
  }

  const validSelections = join(fixture.dir, 'machine-selections.json');
  writeFileSync(validSelections, jsonDumps({ version: 2, declined: {}, personal: {} }));
  const planPath = join(fixture.dir, 'plan.json');
  const [planCode, , planErr] = runCli([
    'plan', '--root', PROJECT, '--clients', 't3',
    '--machine', fixture.machine, '--mapping', fixture.mapping,
    '--machine-selections', validSelections,
    '--t3-state', fixture.state, '--inventory', fixture.inv,
    '--out', planPath,
  ]);
  assert.equal(planCode, 0, planErr);
  const [verifyCode, , verifyErr] = runCli([
    't3-verify',
    '--plan', planPath,
    '--baseline-state', fixture.state,
    '--observed-state', fixture.state,
    '--mapping', fixture.mapping,
    '--machine', fixture.machine,
    '--inventory', fixture.inv,
    '--machine-selections', inside,
  ]);
  assert.equal(verifyCode, 1);
  assert.ok(verifyErr.includes('inside the checkout'));
});

test('test_cli_t3_verify_end_to_end_resume', () => {
  const fixture = cliFixture();
  const planPath = join(fixture.dir, 'plan.json');
  const selectionsPath = join(fixture.dir, 'selections.json');
  writeFileSync(selectionsPath, jsonDumps(['basic-memory', 'issue-tracker']));
  const [planCode, , planErr] = runCli([
    'plan', '--root', PROJECT, '--clients', 't3',
    '--machine', fixture.machine, '--mapping', fixture.mapping,
    '--selections', selectionsPath,
    '--t3-state', fixture.state, '--inventory', fixture.inv,
    '--out', planPath,
  ]);
  assert.equal(planCode, 0, planErr);
  const plan = pyJsonLoads(readFileSync(planPath, 'utf8')) as Record<string, unknown>;
  setConfirmed(plan);
  writeFileSync(planPath, jsonDumps(plan));
  const observedPath = join(fixture.dir, 'observed.json');
  writeFileSync(
    observedPath,
    jsonDumps(t3State(PROJECT, { project: { memory: MEMORY_ENTRY } })),
  );
  const [code, out, err] = runCli([
    't3-verify',
    '--plan', planPath,
    '--baseline-state', fixture.state,
    '--observed-state', observedPath,
    '--mapping', fixture.mapping,
    '--machine', fixture.machine,
    '--selections', selectionsPath,
    '--inventory', fixture.inv,
  ]);
  assert.equal(code, 0, err);
  const verdict = pyJsonLoads(out);
  assert.equal(get(verdict, 'status'), 'resume');
  assert.equal(Number(get(verdict, 'confirmed_prefix')), 1);
  // The verdict carries references but never endpoint hosts or secrets.
  assert.ok(!out.includes(HOST_SENTINEL) || out.includes(HOST_SENTINEL) === false);
});

test('test_cli_t3_verify_requires_its_inputs', () => {
  const [code, , err] = runCli(['t3-verify']);
  assert.equal(code, 2);
  assert.ok(err.includes('--plan'));
  assert.ok(err.includes('--baseline-state'));
  assert.ok(err.includes('--observed-state'));
});

test('test_t3_verify_never_writes_files', () => {
  const fixture = cliFixture();
  const before = readFileSync(fixture.state, 'utf8');
  const plan = confirmedPlan();
  const verdict = t3.verifyT3Recovery(plan, t3State(PROJECT), t3State(PROJECT), {
    mapping: MAPPING,
    selections: ['basic-memory', 'issue-tracker'],
    machine: structuredClone(MACHINE) as never,
    inventory: inventory(),
  });
  assert.equal(get(verdict, 'kind'), 't3-recovery-verdict');
  assert.equal(readFileSync(fixture.state, 'utf8'), before);
});

test('test_fixture_project_copy_is_never_mutated', () => {
  const before = readFileSync(join(PROJECT, '.agents', 'mcp-requirements.json'), 'utf8');
  buildT3();
  assessT3(t3State(PROJECT));
  assert.equal(readFileSync(join(PROJECT, '.agents', 'mcp-requirements.json'), 'utf8'), before);
});
