// Bidirectional manifest/inventory comparison and confirmed missing-manifest
// adoption tests (issue #10). All configuration and machine-local writes use
// synthetic fixture roots and temporary fake home/config locations.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import * as mc from '../scripts/mcp_configure.ts';
import { jsonDumps } from '../scripts/memory_connections.ts';
import {
  applyManifestAdoption,
  buildManifestAdoption,
  undeclaredRegistrations,
} from '../scripts/mcp_manifest_adoption.ts';
import {
  emptySelections,
  readSelections,
  selectionKey,
  type McpSelections,
} from '../scripts/mcp_selections.ts';
import * as requirements from '../scripts/mcp_requirements.ts';
import { ValueError } from '../scripts/lib/pyerrors.ts';

const TESTS = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(TESTS);
const SCRIPT = join(REPO, 'scripts', 'mcp_configure.ts');
const REQUIREMENTS_SCHEMA = join(REPO, 'docs', 'mcp-requirements.schema.json');
const NO_MANIFEST_PROJECT = join(REPO, 'tests', 'fixtures', 'mcp-configure', 'no-manifest');
const requirementsValidator = new Ajv2020().compile(
  JSON.parse(readFileSync(REQUIREMENTS_SCHEMA, 'utf8')),
);
const SECRET = 'SECRET_VALUE_NEVER_EMIT';
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

interface RegistrationOptions {
  client?: string;
  name?: string;
  scope?: string;
  source?: string;
  transport?: string | null;
  inspection?: string;
  disabled?: boolean | null;
  shadowed?: boolean | null;
  shadowState?: string;
  credentials?: string[];
}

let sourceCounter = 0;
function registration(options: RegistrationOptions = {}) {
  sourceCounter += 1;
  const transport = options.transport === undefined ? 'remote' : options.transport;
  return {
    name: options.name ?? 'tool',
    client: options.client ?? 'claude',
    scope: options.scope ?? 'project',
    source: options.source ?? `source-${sourceCounter}`,
    transport,
    disabled: options.disabled ?? null,
    inspection: options.inspection ?? 'ok',
    endpoint: transport === 'remote'
      ? {
          scheme: 'https',
          host: null,
          host_class: 'private',
          port: null,
          host_redacted: true,
          userinfo_redacted: false,
          path_redacted: true,
          query_redacted: false,
          fragment_redacted: false,
        }
      : null,
    command: transport === 'stdio'
      ? { name: 'fake-tool', args: 2, resolution: 'resolved', path: '<PATH>/fake-tool' }
      : null,
    env_names: [],
    env_refs: [],
    credential_names: (options.credentials ?? []).map((name) => ({ name, present: true })),
    header_names: [],
    literal_values: 0,
    shadowed: options.shadowed ?? false,
    shadowing: {
      state: options.shadowState ?? 'none',
      group: [options.scope ?? 'project'],
    },
    notes: [],
  };
}

function inventory(registrations: unknown[], machineRefs: Record<string, unknown> = {}) {
  return {
    kind: 'mcp-discovery',
    version: 1,
    clients: ['claude', 'codex', 'opencode', 'antigravity'],
    harness_detection: {},
    sources: [],
    registrations,
    machine: {
      name: 'synthetic-machine',
      env: [],
      executables: ['fake-tool'],
      local_config_refs: machineRefs,
      registrations: {},
    },
    notes: [],
  };
}

function tempRoot(withGuidance = true): string {
  const base = mkdtempSync(join(tmpdir(), 'mcp-adoption-'));
  tempDirs.push(base);
  const root = join(base, 'project');
  mkdirSync(root, { recursive: true });
  if (withGuidance) {
    const guidance = join(root, '.agent-workflows', 'docs');
    mkdirSync(guidance, { recursive: true });
    for (const client of ['claude', 'codex', 'opencode', 'antigravity']) {
      writeFileSync(join(guidance, `${client}.md`), `# synthetic ${client} setup\n`);
    }
  }
  return root;
}

function tree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out.set(relative(root, path), readFileSync(path, 'utf8'));
    }
  };
  walk(root);
  return out;
}

function decisions(adopt: unknown[] = [], declined: unknown[] = []) {
  return { version: 1, adopt, declined };
}

function adoptionFixture() {
  const remote = registration({
    client: 'claude',
    name: 'private_service',
    scope: 'project',
    source: 'source-remote',
    credentials: ['PRIVATE_API_TOKEN'],
  });
  const stdio = registration({
    client: 'codex',
    name: 'local-tool',
    scope: 'project',
    source: 'source-stdio',
    transport: 'stdio',
  });
  const inv = inventory([remote, stdio], {
    'discovered-endpoint-1': {
      client: 'claude',
      registration: 'private_service',
      source: 'source-remote',
    },
  });
  return { remote, stdio, inv };
}

test('undeclared reports unmapped checkout entries and never user-scope entries', () => {
  const inv = inventory([
    registration({ client: 'claude', name: 'mapped', scope: 'project' }),
    registration({ client: 'claude', name: 'unmapped', scope: 'project' }),
    registration({ client: 'claude', name: 'personal', scope: 'user' }),
    registration({ client: 'claude', name: 'local', scope: 'checkout-local' }),
    registration({ client: 'codex', name: 'personal-codex', scope: 'user' }),
  ]);
  const undeclared = undeclaredRegistrations(
    inv,
    { 'basic-memory': { claude: 'mapped' } },
    ['basic-memory'],
    ['claude', 'codex'],
  );
  const names = undeclared.map((entry) => `${entry.client}/${entry.name}/${entry.scope}`);
  assert.deepEqual(names, ['claude/local/checkout-local', 'claude/unmapped/project']);
  assert.ok(undeclared.every((entry) => entry.state === 'undeclared'));
  assert.ok(!names.some((name) => name.includes('personal')));
});

test('assess uses the supplied redacted inventory for bidirectional reporting', () => {
  const inv = inventory([
    registration({ client: 'claude', name: 'extra-tool', scope: 'project' }),
    registration({ client: 'claude', name: 'personal-tool', scope: 'user' }),
  ]);
  const report = mc.assess(NO_MANIFEST_PROJECT, {
    machine: {},
    inventory: inv,
    clients: ['claude'],
  });
  const undeclared = (report as Map<string, unknown>).get('undeclared') as Array<Record<string, unknown>>;
  assert.deepEqual(
    undeclared.map((entry) => entry.name),
    ['extra-tool'],
  );
  const inventoryInfo = (report as Map<string, unknown>).get('inventory') as Map<string, unknown>;
  assert.equal(inventoryInfo.get('present'), true);
});

test('preview writes nothing and contains exact JSON diffs for confirmed outcomes', () => {
  const root = tempRoot();
  const { remote, stdio, inv } = adoptionFixture();
  const before = tree(root);
  const remoteKey = selectionKey('claude', 'private_service');
  const stdioKey = selectionKey('codex', 'local-tool');
  const preview = buildManifestAdoption({
    root,
    inventory: inv,
    decisions: decisions(
      [{ key: remoteKey, machine_local: true, purpose: 'Synthetic private service used by project tests.' }],
      [{ key: stdioKey, disposition: 'ignore' }],
    ),
    selections: emptySelections(),
  }) as Record<string, unknown>;
  assert.deepEqual(tree(root), before);

  const manifest = preview.manifest as Record<string, unknown>;
  assert.equal(manifest.create, true);
  const manifestDiff = manifest.json_diff as Array<Record<string, unknown>>;
  assert.equal(manifestDiff.length, 1);
  assert.equal(manifestDiff[0].op, 'add');
  assert.equal(manifestDiff[0].path, '');
  const document = manifestDiff[0].value as { services: Array<Record<string, unknown>> };
  assert.equal(document.services.length, 1);
  assert.equal(
    (preview.candidates as Array<Record<string, unknown>>).find((candidate) => candidate.key === remoteKey)?.service_id,
    'private-service',
  );
  assert.equal(document.services[0].id, 'private-service');
  assert.equal(
    (document.services[0].connection as Record<string, unknown>).local_config_ref,
    'private-service-endpoint',
  );
  assert.deepEqual(document.services[0].credential_refs, ['PRIVATE_API_TOKEN']);
  assert.equal((document.services[0].guidance as string[])[0], '.agent-workflows/docs/claude.md');

  const selectionsDiff = (preview.selections as Record<string, unknown>).json_diff as Array<Record<string, unknown>>;
  assert.deepEqual(selectionsDiff, [
    {
      op: 'add',
      path: `/declined/${stdioKey.replace(/\//g, '~1')}`,
      value: { client: 'codex', name: 'local-tool', disposition: 'ignore' },
    },
  ]);
  assert.equal(JSON.stringify(preview).includes(SECRET), false);
});

test('confirmed apply writes only confirmed manifest entries and validated machine selections', () => {
  const root = tempRoot();
  const selectionsPath = join(dirname(root), 'fake-home', '.config', 'agent-workflows', 'mcp-selections.json');
  const { inv } = adoptionFixture();
  const remoteKey = selectionKey('claude', 'private_service');
  const stdioKey = selectionKey('codex', 'local-tool');
  const preview = buildManifestAdoption({
    root,
    inventory: inv,
    decisions: decisions(
      [{ key: remoteKey, url: 'https://shared.example.test/mcp', auth: { mechanism: 'oauth' } }],
      [{ key: stdioKey, disposition: 'personal' }],
    ),
    selections: emptySelections(),
  });
  const outcome = applyManifestAdoption(preview, { root, selectionsPath }) as Record<string, unknown>;
  assert.deepEqual(outcome.written, [requirements.MANIFEST, selectionsPath]);

  const manifestText = readFileSync(join(root, requirements.MANIFEST), 'utf8');
  const manifest = JSON.parse(manifestText) as { services: Array<Record<string, unknown>> };
  assert.equal(requirementsValidator(manifest), true, JSON.stringify(requirementsValidator.errors, null, 2));
  assert.deepEqual(requirements.diagnostics(manifest, root), []);
  assert.equal(manifest.services.length, 1);
  assert.equal(manifest.services[0].id, 'private-service');
  assert.deepEqual(manifest.services[0].connection, {
    type: 'remote',
    url: 'https://shared.example.test/mcp',
    auth: { mechanism: 'oauth' },
  });
  assert.ok(!manifest.services.some((service) => (service.id as string).includes('local-tool')));
  assert.ok(!manifestText.includes(SECRET));

  const fresh = tempRoot();
  mkdirSync(join(fresh, '.agents'), { recursive: true });
  writeFileSync(join(fresh, requirements.MANIFEST), manifestText);
  const plan = mc.buildPlan(fresh, {}, ['private-service'], { clients: ['codex'] });
  const actions = (plan as Map<string, unknown>).get('actions');
  assert.match(jsonDumps(actions), /https:\/\/shared\.example\.test\/mcp/);


  const selections = readSelections(selectionsPath);
  assert.equal(selections.declined[stdioKey].disposition, 'personal');
  assert.deepEqual(selections.personal, {});
  assert.ok(!readFileSync(selectionsPath, 'utf8').includes(SECRET));
});

test('adoption adds missing services and reports URL conflicts without replacing entries', () => {
  const root = tempRoot();
  const selectionsPath = join(dirname(root), 'machine-selections.json');
  const { inv } = adoptionFixture();
  const remoteKey = selectionKey('claude', 'private_service');
  const stdioKey = selectionKey('codex', 'local-tool');
  const options = { root, inventory: inv, selections: emptySelections() };
  const shared = { key: remoteKey, url: 'https://shared.example.test/mcp' };
  const pending = buildManifestAdoption({ ...options, decisions: decisions([{ key: remoteKey }]) });
  assert.equal(pending.candidates.find(({ key }) => key === remoteKey)?.adoption, 'pending');
  assert.deepEqual(pending.manifest.json_diff, []);
  const first = buildManifestAdoption({ ...options, decisions: decisions([shared]) });
  applyManifestAdoption(first, { root, selectionsPath });
  const path = join(root, requirements.MANIFEST);
  const original = JSON.parse(readFileSync(path, 'utf8'));

  const preview = buildManifestAdoption({
    ...options,
    decisions: decisions([{ ...shared, url: 'https://different.example.test/mcp' }, { key: stdioKey }]),
  });
  assert.equal(preview.candidates.find(({ key }) => key === remoteKey)?.state, 'conflict');
  assert.equal(preview.manifest.create, false);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), original);
  writeFileSync(path, JSON.stringify(original));
  assert.throws(() => applyManifestAdoption(preview, { root, selectionsPath }), /changed since preview/);

  const refreshed = buildManifestAdoption({
    ...options,
    decisions: decisions([{ ...shared, url: 'https://different.example.test/mcp' }, { key: stdioKey }]),
  });
  applyManifestAdoption(refreshed, { root, selectionsPath });
  const appended = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(appended.services[0], original.services[0]);
  assert.equal(appended.services.length, 2);
});

test('declined or personal entries are suppressed rather than proposed on the next run', () => {
  const root = tempRoot();
  const { inv } = adoptionFixture();
  const stdioKey = selectionKey('codex', 'local-tool');
  let selections: McpSelections = emptySelections();
  const first = buildManifestAdoption({
    root,
    inventory: inv,
    decisions: decisions([], [{ key: stdioKey, disposition: 'personal' }]),
    selections,
  });
  const selectionsPath = join(dirname(root), 'xdg', 'agent-workflows', 'mcp-selections.json');
  applyManifestAdoption(first, { root, selectionsPath });
  selections = readSelections(selectionsPath);

  const second = buildManifestAdoption({
    root,
    inventory: inv,
    decisions: decisions(),
    selections,
  }) as Record<string, unknown>;
  const candidates = second.candidates as Array<Record<string, unknown>>;
  assert.ok(!candidates.some((candidate) => candidate.key === stdioKey));
  const suppressed = second.suppressed as Array<Record<string, unknown>>;
  assert.equal(suppressed.length, 1);
  assert.equal(suppressed[0].key, stdioKey);
  assert.equal(suppressed[0].disposition, 'personal');
  assert.deepEqual((second.selections as Record<string, unknown>).json_diff, []);
});

test('unknown inventory shapes and missing shipped guidance stay pending instead of becoming matches', () => {
  const root = tempRoot(false);
  const unknown = registration({
    client: 'claude',
    name: 'mystery',
    inspection: 'unknown-inspection',
    transport: null,
  });
  const inv = inventory([unknown]);
  const key = selectionKey('claude', 'mystery');
  const preview = buildManifestAdoption({
    root,
    inventory: inv,
    decisions: decisions([{ key }]),
    selections: emptySelections(),
  }) as Record<string, unknown>;
  const candidate = (preview.candidates as Array<Record<string, unknown>>)[0];
  assert.equal(candidate.adoption, 'pending');
  assert.equal(candidate.service, null);
  const reasons = (candidate.pending_reasons as string[]).join('\n');
  assert.ok(reasons.includes('unknown-inspection'));
  assert.ok(reasons.includes('agent-workflows/issues'));
  assert.equal((preview.manifest as Record<string, unknown>).create, false);
  assert.equal(existsSync(join(root, requirements.MANIFEST)), false);
});

test('CLI without --confirm writes neither manifest nor machine selections', () => {
  const root = tempRoot();
  const base = dirname(root);
  const { inv } = adoptionFixture();
  const inventoryPath = join(base, 'inventory.json');
  const decisionsPath = join(base, 'decisions.json');
  const selectionsPath = join(base, 'fake-home', '.config', 'agent-workflows', 'mcp-selections.json');
  const key = selectionKey('claude', 'private_service');
  writeFileSync(inventoryPath, JSON.stringify(inv));
  writeFileSync(decisionsPath, JSON.stringify(decisions([{ key, machine_local: true }], [])));
  const before = tree(root);
  const result = spawnSync(process.execPath, [
    SCRIPT,
    'adopt-manifest',
    '--root',
    root,
    '--inventory',
    inventoryPath,
    '--decisions',
    decisionsPath,
    '--selections-file',
    selectionsPath,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const preview = JSON.parse(result.stdout) as Record<string, unknown>;
  assert.equal(preview.confirmed, false);
  assert.deepEqual(tree(root), before);
  assert.equal(existsSync(join(root, requirements.MANIFEST)), false);
  assert.equal(existsSync(selectionsPath), false);
});

test('CLI --confirm writes the reviewed preview and a selections path inside checkout refuses', () => {
  const root = tempRoot();
  const base = dirname(root);
  const { inv } = adoptionFixture();
  const inventoryPath = join(base, 'inventory.json');
  const decisionsPath = join(base, 'decisions.json');
  const selectionsPath = join(base, 'fake-home', '.config', 'agent-workflows', 'mcp-selections.json');
  const key = selectionKey('claude', 'private_service');
  writeFileSync(inventoryPath, JSON.stringify(inv));
  writeFileSync(decisionsPath, JSON.stringify(decisions([{ key, machine_local: true }], [])));
  const args = [
    SCRIPT,
    'adopt-manifest',
    '--root',
    root,
    '--inventory',
    inventoryPath,
    '--decisions',
    decisionsPath,
    '--selections-file',
    selectionsPath,
  ];
  const run = (...extra: string[]) => spawnSync(process.execPath, [...args, ...extra], { encoding: 'utf8' });
  const preview = run();
  assert.equal(preview.status, 0, preview.stderr);
  const digest = JSON.parse(preview.stdout).preview_digest;
  assert.equal(run('--confirm').status, 1);
  writeFileSync(decisionsPath, JSON.stringify(decisions([], [])));
  assert.equal(run('--confirm', '--preview-digest', digest).status, 1);
  assert.equal(existsSync(join(root, requirements.MANIFEST)), false);
  assert.equal(existsSync(selectionsPath), false);
  writeFileSync(decisionsPath, JSON.stringify(decisions([{ key, machine_local: true }], [])));
  const confirmed = run('--confirm', '--preview-digest', digest);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(existsSync(join(root, requirements.MANIFEST)), true);
  const outcome = JSON.parse(confirmed.stdout) as Record<string, unknown>;
  assert.equal(outcome.applied, true);

  const insideRoot = tempRoot();
  const insideBase = dirname(insideRoot);
  const insideInventory = join(insideBase, 'inventory.json');
  const insideDecisions = join(insideBase, 'decisions.json');
  writeFileSync(insideInventory, JSON.stringify(inv));
  writeFileSync(insideDecisions, JSON.stringify(decisions([], [])));
  const refused = spawnSync(process.execPath, [
    SCRIPT,
    'adopt-manifest',
    '--root',
    insideRoot,
    '--inventory',
    insideInventory,
    '--decisions',
    insideDecisions,
    '--selections-file',
    join(insideRoot, '..hidden', 'mcp-selections.json'),
    '--confirm',
  ], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /outside every checkout/);
  assert.equal(existsSync(join(insideRoot, '..hidden', 'mcp-selections.json')), false);
});

test('check discovers inventory itself in a synthetic fake home and excludes user scope', () => {
  const base = mkdtempSync(join(tmpdir(), 'mcp-check-inventory-'));
  tempDirs.push(base);
  const root = join(base, 'project');
  const home = join(base, 'home');
  const xdg = join(base, 'xdg');
  const pathDir = join(base, 'bin');
  for (const dir of [root, home, xdg, pathDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, '.mcp.json'), JSON.stringify({
    mcpServers: {
      project_tool: { type: 'http', url: 'https://project.example.test/mcp' },
    },
  }));
  writeFileSync(join(home, '.claude.json'), JSON.stringify({
    mcpServers: {
      user_tool: { type: 'http', url: 'https://user.example.test/mcp' },
    },
  }));
  const result = spawnSync(process.execPath, [
    SCRIPT,
    'check',
    '--root',
    root,
    '--clients',
    'claude',
  ], {
    encoding: 'utf8',
    env: { HOME: home, XDG_CONFIG_HOME: xdg, PATH: pathDir },
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout) as Record<string, unknown>;
  const undeclared = report.undeclared as Array<Record<string, unknown>>;
  assert.deepEqual(
    undeclared.map((entry) => entry.name),
    ['project_tool'],
  );
  assert.equal((report.inventory as Record<string, unknown>).present, true);
  assert.ok(!result.stdout.includes(SECRET));
});

const ALL_CLIENTS = ['claude', 'codex', 'opencode', 'antigravity'];

test('same registration name across all supported clients derives one portable identity', () => {
  const root = tempRoot();
  const inv = inventory(ALL_CLIENTS.map((client) => registration({
    client,
    name: 'shared-tool',
    transport: 'stdio',
  })));
  for (const client of ALL_CLIENTS) {
    const key = selectionKey(client, 'shared-tool');
    const preview = buildManifestAdoption({
      root,
      inventory: inv,
      decisions: decisions([{ key }]),
      selections: emptySelections(),
    }) as Record<string, unknown>;
    const candidates = preview.candidates as Array<Record<string, unknown>>;
    assert.equal(candidates.length, ALL_CLIENTS.length);
    assert.ok(candidates.every((candidate) => candidate.service_id === 'shared-tool'));
    const adopted = candidates.find((candidate) => candidate.key === key);
    assert.equal(adopted?.adoption, 'confirmed');
    const service = adopted?.service as Record<string, unknown>;
    assert.equal(service.id, 'shared-tool');
    assert.equal(service.purpose, 'MCP service registered as shared-tool in this project.');
    assert.equal((service.purpose as string).includes(client), false);
    assert.equal(
      (service.connection as Record<string, unknown>).command_ref,
      'MCP_COMMAND_SHARED_TOOL',
    );
  }
});

test('machine-local references derive from the service id rather than inventory position', () => {
  const root = tempRoot();
  const target = registration({
    client: 'claude',
    name: 'private_service',
    source: 'target-source',
  });
  const key = selectionKey('claude', 'private_service');
  const shapes = [
    [target],
    [registration({ client: 'claude', name: 'first-other' }), target],
    [target, registration({ client: 'codex', name: 'second-other' }), registration({ client: 'opencode', name: 'third-other' })],
  ];
  for (const registrations of shapes) {
    const inv = inventory(registrations, {
      'discovered-endpoint-1': {
        client: 'claude',
        registration: 'first-other',
        source: 'unrelated-source',
      },
      'discovered-endpoint-2': {
        client: 'claude',
        registration: 'private_service',
        source: 'target-source',
      },
    });
    const preview = buildManifestAdoption({
      root,
      inventory: inv,
      decisions: decisions([{ key, machine_local: true }]),
      selections: emptySelections(),
    }) as Record<string, unknown>;
    const candidate = (preview.candidates as Array<Record<string, unknown>>).find((entry) => entry.key === key);
    assert.equal(candidate?.service_id, 'private-service');
    const service = candidate?.service as Record<string, unknown>;
    assert.equal(
      (service.connection as Record<string, unknown>).local_config_ref,
      'private-service-endpoint',
    );
    assert.doesNotMatch(
      (service.connection as Record<string, unknown>).local_config_ref as string,
      /^discovered-endpoint-\d+$/,
    );
  }

  const overridden = buildManifestAdoption({
    root,
    inventory: inventory([target]),
    decisions: decisions([{ key, machine_local: true, id: 'memory-service' }]),
    selections: emptySelections(),
  }) as Record<string, unknown>;
  const service = (overridden.candidates as Array<Record<string, unknown>>)[0].service as Record<string, unknown>;
  assert.equal(
    (service.connection as Record<string, unknown>).local_config_ref,
    'memory-service-endpoint',
  );
  assert.doesNotMatch(
    (service.connection as Record<string, unknown>).local_config_ref as string,
    /^discovered-endpoint-\d+$/,
  );
});

test('id override is validated and drives service id and machine references', () => {
  const root = tempRoot();
  const remote = registration({ client: 'claude', name: 'private_service' });
  const stdio = registration({ client: 'codex', name: 'local-tool', transport: 'stdio' });
  const remoteKey = selectionKey('claude', 'private_service');
  const stdioKey = selectionKey('codex', 'local-tool');

  const remotePreview = buildManifestAdoption({
    root,
    inventory: inventory([remote]),
    decisions: decisions([{ key: remoteKey, machine_local: true, id: 'project-memory' }]),
    selections: emptySelections(),
  }) as Record<string, unknown>;
  const remoteCandidate = (remotePreview.candidates as Array<Record<string, unknown>>)[0];
  assert.equal(remoteCandidate.service_id, 'project-memory');
  const remoteService = remoteCandidate.service as Record<string, unknown>;
  assert.equal(remoteService.id, 'project-memory');
  assert.equal(
    (remoteService.connection as Record<string, unknown>).local_config_ref,
    'project-memory-endpoint',
  );

  const stdioPreview = buildManifestAdoption({
    root,
    inventory: inventory([stdio]),
    decisions: decisions([{ key: stdioKey, id: 'project-memory' }]),
    selections: emptySelections(),
  }) as Record<string, unknown>;
  const stdioCandidate = (stdioPreview.candidates as Array<Record<string, unknown>>)[0];
  assert.equal(stdioCandidate.service_id, 'project-memory');
  const stdioService = stdioCandidate.service as Record<string, unknown>;
  assert.equal(stdioService.id, 'project-memory');
  assert.equal(
    (stdioService.connection as Record<string, unknown>).command_ref,
    'MCP_COMMAND_PROJECT_MEMORY',
  );

  for (const id of ['', 'Bad-Id', '1bad', 'a_b', 'a/b', 17]) {
    assert.throws(
      () => buildManifestAdoption({
        root,
        inventory: inventory([remote]),
        decisions: decisions([{ key: remoteKey, machine_local: true, id }]),
        selections: emptySelections(),
      }),
      (error) => error instanceof ValueError && /id must match \^\[a-z\]\[a-z0-9-\]\*\$/.test((error as Error).message),
    );
  }
});

test('CLI refuses an invalid id before preview generation or confirmation writes', () => {
  const root = tempRoot();
  const base = dirname(root);
  const { inv } = adoptionFixture();
  const inventoryPath = join(base, 'inventory.json');
  const decisionsPath = join(base, 'decisions.json');
  const selectionsPath = join(base, 'fake-home', '.config', 'agent-workflows', 'mcp-selections.json');
  const key = selectionKey('claude', 'private_service');
  writeFileSync(inventoryPath, JSON.stringify(inv));
  writeFileSync(
    decisionsPath,
    JSON.stringify(decisions([{ key, machine_local: true, id: 'Bad-Id' }], [])),
  );
  const result = spawnSync(process.execPath, [
    SCRIPT,
    'adopt-manifest',
    '--root',
    root,
    '--inventory',
    inventoryPath,
    '--decisions',
    decisionsPath,
    '--selections-file',
    selectionsPath,
    '--confirm',
    '--preview-digest',
    'sha256:not-generated',
  ], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /id must match \^\[a-z\]\[a-z0-9-\]\*\$/);
  assert.equal(existsSync(join(root, requirements.MANIFEST)), false);
  assert.equal(existsSync(selectionsPath), false);
});

test('colliding adopted service ids stay pending and name mapping or distinct id choices', () => {
  const root = tempRoot();
  const claudeKey = selectionKey('claude', 'shared-tool');
  const codexKey = selectionKey('codex', 'shared-tool');
  const unaffectedKey = selectionKey('opencode', 'unaffected-tool');
  const inv = inventory([
    registration({ client: 'claude', name: 'shared-tool', transport: 'stdio' }),
    registration({ client: 'codex', name: 'shared-tool', transport: 'stdio' }),
    registration({ client: 'opencode', name: 'unaffected-tool', transport: 'stdio' }),
  ]);
  const preview = buildManifestAdoption({
    root,
    inventory: inv,
    decisions: decisions([{ key: claudeKey }, { key: codexKey }]),
    selections: emptySelections(),
  }) as Record<string, unknown>;
  const candidates = preview.candidates as Array<Record<string, unknown>>;
  for (const key of [claudeKey, codexKey]) {
    const candidate = candidates.find((entry) => entry.key === key);
    assert.equal(candidate?.adoption, 'pending');
    assert.equal(candidate?.service, null);
    const reasons = (candidate?.pending_reasons as string[]).join('\n');
    assert.match(reasons, /multiple adopted registrations resolve to service id shared-tool/);
    assert.match(reasons, /--mapping/);
    assert.match(reasons, /distinct id values/);
  }
  assert.equal(candidates.find((entry) => entry.key === unaffectedKey)?.adoption, 'proposed');
  assert.deepEqual((preview.manifest as Record<string, unknown>).json_diff, []);

  const alphaKey = selectionKey('claude', 'alpha-tool');
  const betaKey = selectionKey('codex', 'beta-tool');
  const distinctNames = inventory([
    registration({ client: 'claude', name: 'alpha-tool', transport: 'stdio' }),
    registration({ client: 'codex', name: 'beta-tool', transport: 'stdio' }),
  ]);
  const explicitCollision = buildManifestAdoption({
    root,
    inventory: distinctNames,
    decisions: decisions([
      { key: alphaKey, id: 'shared-id' },
      { key: betaKey, id: 'shared-id' },
    ]),
    selections: emptySelections(),
  }) as Record<string, unknown>;
  for (const candidate of explicitCollision.candidates as Array<Record<string, unknown>>) {
    assert.equal(candidate.adoption, 'pending');
    assert.equal(candidate.service, null);
    assert.match((candidate.pending_reasons as string[]).join('\n'), /distinct id values/);
  }
  assert.deepEqual((explicitCollision.manifest as Record<string, unknown>).json_diff, []);

  const pendingShape = inventory([
    registration({ client: 'claude', name: 'shared-tool', transport: 'stdio' }),
    registration({ client: 'codex', name: 'shared-tool', transport: 'stdio', inspection: 'unknown-inspection' }),
  ]);
  const alreadyPending = buildManifestAdoption({
    root,
    inventory: pendingShape,
    decisions: decisions([{ key: claudeKey }, { key: codexKey }]),
    selections: emptySelections(),
  }) as Record<string, unknown>;
  for (const candidate of alreadyPending.candidates as Array<Record<string, unknown>>) {
    assert.equal(candidate.adoption, 'pending');
    assert.match((candidate.pending_reasons as string[]).join('\n'), /multiple adopted registrations/);
  }
  const broken = (alreadyPending.candidates as Array<Record<string, unknown>>).find((entry) => entry.key === codexKey);
  assert.match((broken?.pending_reasons as string[]).join('\n'), /unknown-inspection/);

  const distinctIds = buildManifestAdoption({
    root,
    inventory: distinctNames,
    decisions: decisions([
      { key: alphaKey, id: 'alpha-service' },
      { key: betaKey, id: 'beta-service' },
    ]),
    selections: emptySelections(),
  }) as Record<string, unknown>;
  const confirmed = distinctIds.candidates as Array<Record<string, unknown>>;
  assert.deepEqual(confirmed.map((entry) => entry.adoption), ['confirmed', 'confirmed']);
  assert.deepEqual(confirmed.map((entry) => entry.service_id), ['alpha-service', 'beta-service']);
  assert.ok(((distinctIds.manifest as Record<string, unknown>).json_diff as unknown[]).length > 0);
});

test('v0.4.0 client-prefixed entries are recognized without rewriting preserved bytes', () => {
  const root = tempRoot();
  mkdirSync(join(root, '.agents'), { recursive: true });
  const rawManifest = `{
    "version": 1,
        "services": [
          {
            "id": "claude-private-service",
            "purpose": "Existing private service.",
            "required": false,
            "workflows": ["*"],
            "guidance": [".agent-workflows/docs/claude.md"],
            "connection": {
              "type": "remote",
              "url": "https://approved.example.test/mcp"
            },
            "verification": {
              "description": "Read-only inspection.",
              "read_only": true
            }
          }
        ]
  }
`;
  const manifestPath = join(root, requirements.MANIFEST);
  writeFileSync(manifestPath, rawManifest);
  const selectionsPath = join(dirname(root), 'machine-selections.json');

  for (const client of ['claude', 'codex']) {
    const key = selectionKey(client, 'private_service');
    const inv = inventory([registration({ client, name: 'private_service' })]);
    const preview = buildManifestAdoption({
      root,
      inventory: inv,
      decisions: decisions([{ key, machine_local: true }]),
      selections: emptySelections(),
    }) as Record<string, unknown>;
    const candidate = (preview.candidates as Array<Record<string, unknown>>)[0];
    assert.equal(candidate.service_id, 'private-service');
    assert.equal(candidate.adoption, 'pending');
    assert.equal(candidate.service, null);
    assert.match((candidate.pending_reasons as string[]).join('\n'), /existing entry preserved/);
    assert.deepEqual((preview.manifest as Record<string, unknown>).json_diff, []);
    const outcome = applyManifestAdoption(preview, { root, selectionsPath }) as Record<string, unknown>;
    assert.deepEqual(outcome.written, []);
    assert.equal(readFileSync(manifestPath, 'utf8'), rawManifest);
  }

  const claudeKey = selectionKey('claude', 'private_service');
  const inv = inventory([registration({ client: 'claude', name: 'private_service' })]);
  const conflict = buildManifestAdoption({
    root,
    inventory: inv,
    decisions: decisions([{ key: claudeKey, url: 'https://different.example.test/mcp' }]),
    selections: emptySelections(),
  }) as Record<string, unknown>;
  const conflictCandidate = (conflict.candidates as Array<Record<string, unknown>>)[0];
  assert.equal(conflictCandidate.state, 'conflict');
  assert.equal(conflictCandidate.adoption, 'pending');
  assert.equal(readFileSync(manifestPath, 'utf8'), rawManifest);

  const explicitMatch = buildManifestAdoption({
    root,
    inventory: inv,
    decisions: decisions([{ key: claudeKey, machine_local: true, id: 'claude-private-service' }]),
    selections: emptySelections(),
  }) as Record<string, unknown>;
  assert.equal(((explicitMatch.candidates as Array<Record<string, unknown>>)[0]).adoption, 'pending');

  const explicitDifferent = buildManifestAdoption({
    root,
    inventory: inv,
    decisions: decisions([{ key: claudeKey, machine_local: true, id: 'other-service' }]),
    selections: emptySelections(),
  }) as Record<string, unknown>;
  const different = (explicitDifferent.candidates as Array<Record<string, unknown>>)[0];
  assert.equal(different.service_id, 'other-service');
  assert.equal(different.adoption, 'confirmed');
  assert.equal(((different.service as Record<string, unknown>).id), 'other-service');
});

test('end-to-end CLI adoption is portable from discovery through confirmed manifest', () => {
  const root = tempRoot();
  const base = dirname(root);
  const home = join(base, 'home');
  const xdg = join(base, 'xdg');
  const pathDir = join(base, 'bin');
  for (const dir of [home, xdg, pathDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, '.mcp.json'), JSON.stringify({
    mcpServers: {
      'basic-memory': { type: 'http', url: 'https://memory.example.test/mcp' },
    },
  }));
  const env = { HOME: home, XDG_CONFIG_HOME: xdg, PATH: pathDir };
  const run = (args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env,
  });

  const discovered = run(['discover', '--root', root, '--format', 'json']);
  assert.equal(discovered.status, 0, discovered.stderr);
  const report = JSON.parse(discovered.stdout) as Record<string, unknown>;
  const machine = report.machine as Record<string, unknown>;
  assert.ok(Object.hasOwn(machine.local_config_refs as Record<string, unknown>, 'discovered-endpoint-1'));
  assert.equal(discovered.stdout.includes('memory.example.test'), false);
  const inventoryPath = join(base, 'inventory.json');
  writeFileSync(inventoryPath, discovered.stdout);

  const key = selectionKey('claude', 'basic-memory');
  const decisionsPath = join(base, 'decisions.json');
  writeFileSync(decisionsPath, JSON.stringify(decisions([{ key, machine_local: true }], [])));
  const selectionsPath = join(xdg, 'agent-workflows', 'mcp-selections.json');
  const adoptionArgs = [
    'adopt-manifest',
    '--root',
    root,
    '--inventory',
    inventoryPath,
    '--decisions',
    decisionsPath,
    '--selections-file',
    selectionsPath,
  ];
  const previewRun = run(adoptionArgs);
  assert.equal(previewRun.status, 0, previewRun.stderr);
  const preview = JSON.parse(previewRun.stdout) as Record<string, unknown>;
  const previewCandidate = (preview.candidates as Array<Record<string, unknown>>)[0];
  assert.equal(previewCandidate.service_id, 'basic-memory');
  assert.equal(preview.confirmed, false);
  assert.equal(existsSync(join(root, requirements.MANIFEST)), false);
  assert.equal(existsSync(selectionsPath), false);

  const confirmed = run([
    ...adoptionArgs,
    '--confirm',
    '--preview-digest',
    preview.preview_digest as string,
  ]);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  const manifestPath = join(root, requirements.MANIFEST);
  assert.equal(existsSync(manifestPath), true);
  const manifestText = readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestText) as { services: Array<Record<string, unknown>> };
  assert.equal(requirementsValidator(manifest), true, JSON.stringify(requirementsValidator.errors, null, 2));
  assert.equal(manifest.services.length, 1);
  assert.equal(manifest.services[0].id, 'basic-memory');
  assert.deepEqual(manifest.services[0].connection, {
    type: 'remote',
    local_config_ref: 'basic-memory-endpoint',
  });
  assert.equal(manifest.services[0].purpose, 'MCP service registered as basic-memory in this project.');
  assert.equal(manifestText.includes('memory.example.test'), false);
  assert.equal(manifestText.includes('discovered-endpoint-'), false);

  const rerun = run(adoptionArgs);
  assert.equal(rerun.status, 0, rerun.stderr);
  const secondPreview = JSON.parse(rerun.stdout) as Record<string, unknown>;
  const secondCandidate = (secondPreview.candidates as Array<Record<string, unknown>>)[0];
  assert.equal(secondCandidate.service_id, 'basic-memory');
  assert.equal(secondCandidate.adoption, 'pending');
  assert.deepEqual((secondPreview.manifest as Record<string, unknown>).json_diff, []);
  const unchanged = JSON.parse(readFileSync(manifestPath, 'utf8')) as { services: unknown[] };
  assert.equal(unchanged.services.length, 1);
});
