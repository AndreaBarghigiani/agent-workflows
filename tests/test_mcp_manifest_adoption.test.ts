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
  assert.equal(document.services[0].id, 'claude-private-service');
  assert.equal(
    (document.services[0].connection as Record<string, unknown>).local_config_ref,
    'discovered-endpoint-1',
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
  assert.equal(manifest.services[0].id, 'claude-private-service');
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
  const plan = mc.buildPlan(fresh, {}, ['claude-private-service'], { clients: ['codex'] });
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
