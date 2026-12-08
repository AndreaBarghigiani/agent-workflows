// Known MCP service catalog tests (issue #12). All machine state is synthetic:
// fixture roots, fake executables and temporary XDG/selections paths only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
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
import {
  applyCatalogActivation,
  buildCatalogActivation,
  buildCatalogReport,
  detectRecipeExecutable,
  loadCatalog,
  validateCatalog,
  type CatalogRecipe,
} from '../scripts/mcp_catalog.ts';
import {
  emptySelections,
  readSelections,
  validateSelections,
  withCatalogSelection,
  type McpSelections,
} from '../scripts/mcp_selections.ts';
import { ValueError } from '../scripts/lib/pyerrors.ts';

const TESTS = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(TESTS);
const SCRIPT = join(REPO, 'scripts', 'mcp_configure.ts');
const CATALOG_SCHEMA = join(REPO, 'docs', 'mcp-catalog.schema.json');
const validator = new Ajv2020().compile(JSON.parse(readFileSync(CATALOG_SCHEMA, 'utf8')));
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-catalog-'));
  tempDirs.push(dir);
  return dir;
}

function projectRoot(options: { guidance?: boolean; manifest?: unknown } = {}): string {
  const root = join(temp(), 'project');
  mkdirSync(root, { recursive: true });
  if (options.guidance !== false) {
    const guidance = join(root, '.agents', 'skills', 'setup-basic-memory', 'references');
    mkdirSync(guidance, { recursive: true });
    writeFileSync(join(guidance, 'client-connection.md'), '# synthetic Basic Memory connection guidance\n');
  }
  if (options.manifest !== undefined) {
    const agents = join(root, '.agents');
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, 'mcp-requirements.json'), `${JSON.stringify(options.manifest, null, 2)}\n`);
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

function decisions(accept: unknown[] = [], decline: unknown[] = []) {
  return { version: 1, accept, decline };
}

function recipe(id: string): CatalogRecipe {
  const found = loadCatalog().recipes.find((entry) => entry.id === id);
  assert.ok(found, `catalog recipe ${id}`);
  return found;
}

function executable(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '#!/bin/sh\nexit 0\n');
  chmodSync(path, 0o755);
  return path;
}

function reportRecipes(report: unknown): Map<string, Record<string, unknown>> {
  const recipes = (report as Record<string, unknown>).recipes as Array<Record<string, unknown>>;
  return new Map(recipes.map((entry) => [entry.id as string, entry]));
}

test('shipped catalog validates against its schema and carries the bounded vendor evidence contract', () => {
  const raw = JSON.parse(readFileSync(join(REPO, 'docs', 'mcp-catalog.json'), 'utf8'));
  assert.equal(validator(raw), true, JSON.stringify(validator.errors, null, 2));
  const catalog = validateCatalog(raw);
  assert.deepEqual(catalog.recipes.map((entry) => entry.id), [
    'basic-memory',
    'polypane',
    'paper',
  ]);
  for (const entry of catalog.recipes) {
    assert.match(entry.install_url, /^https:\/\//);
    assert.match(entry.guidance_url, /^https:\/\//);
    assert.ok((entry.vendor_evidence ?? []).length > 0, `${entry.id} vendor evidence`);
  }
  assert.equal(recipe('basic-memory').default_layer, 'project');
  assert.equal(recipe('polypane').clients.claude?.status, 'ready');
  assert.equal(recipe('polypane').clients.codex?.status, 'pending');
  assert.equal(recipe('polypane').clients.opencode?.status, 'pending');
  assert.equal(recipe('polypane').clients.antigravity?.status, 'pending');
  assert.equal(recipe('paper').clients.claude?.status, 'pending');
  assert.equal(recipe('paper').alternate_activations?.remote.clients.t3?.status, 'ready');
  assert.equal(recipe('paper').alternate_activations?.remote.clients.claude?.status, 'pending');
});

test('runtime validation rejects a personal remote activation without a portable URL', () => {
  const raw = structuredClone(JSON.parse(readFileSync(join(REPO, 'docs', 'mcp-catalog.json'), 'utf8'))) as {
    recipes: Array<Record<string, unknown>>;
  };
  const paper = raw.recipes.find((entry) => entry.id === 'paper') as Record<string, unknown>;
  const alternates = paper.alternate_activations as Record<string, { connection: Record<string, unknown> }>;
  delete alternates.remote.connection.url;
  alternates.remote.connection.local_config_ref = 'machine-specific Paper profile';
  assert.equal(validator(raw), false, 'schema rejects a machine-local reference in a personal remote activation');
  assert.throws(() => validateCatalog(raw), /personal remote activations require a portable https url/);
});

test('catalog report is read-only and suppresses represented or declined recipes', () => {
  const manifest = {
    version: 1,
    services: [{
      id: 'basic-memory',
      purpose: 'Synthetic project memory requirement.',
      required: false,
      workflows: ['*'],
      guidance: ['.agents/skills/setup-basic-memory/references/client-connection.md'],
      connection: { type: 'remote', local_config_ref: 'machine-local profile $XDG_CONFIG_HOME/agent-workflows/memory-connection.toml (endpoint and bearer-token env-var name)' },
      verification: { description: 'One bounded read-only check.', read_only: true },
    }],
  };
  const root = projectRoot({ manifest });
  const before = tree(root);
  let selections = emptySelections();
  selections = withCatalogSelection(selections, 'polypane', 'declined');
  selections.personal.paper = {
    type: 'stdio',
    command: ['/synthetic/paper', 'mcp'],
    clients: { codex: { args: [] } },
  };
  const report = buildCatalogReport({
    root,
    selections,
    platform: 'linux',
    env: { PATH: '' },
    home: join(temp(), 'home'),
  });
  assert.deepEqual(tree(root), before);
  const recipes = reportRecipes(report);
  assert.equal(recipes.get('basic-memory')?.offerable, false);
  assert.match(
    (recipes.get('basic-memory')?.suppression_reasons as string[]).join('\n'),
    /already declared/,
  );
  assert.equal(recipes.get('polypane')?.offerable, false);
  assert.match(
    (recipes.get('polypane')?.suppression_reasons as string[]).join('\n'),
    /declined/,
  );
  assert.equal(recipes.get('paper')?.offerable, false);
  assert.match(
    (recipes.get('paper')?.suppression_reasons as string[]).join('\n'),
    /personal selections/,
  );
  assert.ok(recipes.get('paper')?.alternate_activations !== undefined);

  const openReport = buildCatalogReport({
    root: projectRoot(),
    selections: emptySelections(),
    platform: 'linux',
    env: { PATH: '' },
    home: join(temp(), 'home'),
  });
  assert.equal(reportRecipes(openReport).get('paper')?.offerable, true);
});

test('missing applications are reported with vendor install links and detection uses only synthetic filesystem metadata', () => {
  const home = join(temp(), 'home');
  mkdirSync(home, { recursive: true });
  const missing = detectRecipeExecutable(recipe('polypane'), {
    platform: 'linux',
    env: { PATH: '' },
    home,
  });
  assert.equal(missing.state, 'missing');
  assert.equal(missing.executable, null);
  assert.equal(missing.install_url, 'https://polypane.app/download/');

  const bin = join(temp(), 'bin');
  const polypane = executable(join(bin, 'polypane'));
  const detected = detectRecipeExecutable(recipe('polypane'), {
    platform: 'linux',
    env: { PATH: bin },
    home,
  });
  assert.equal(detected.state, 'detected');
  assert.equal(detected.executable, polypane);

  const installHome = join(temp(), 'install-home');
  const installPath = executable(join(installHome, 'Polypane.app', 'Contents', 'MacOS', 'Polypane'));
  const synthetic = structuredClone(recipe('polypane'));
  synthetic.detection.executables = [];
  synthetic.detection.install_paths.macos = ['$HOME/Polypane.app/Contents/MacOS/Polypane'];
  const fromInstallPath = detectRecipeExecutable(synthetic, {
    platform: 'darwin',
    env: { PATH: '' },
    home: installHome,
  });
  assert.equal(fromInstallPath.state, 'detected');
  assert.equal(fromInstallPath.executable, installPath);
});

test('project acceptance and decline preview exact diffs while writing nothing', () => {
  const root = projectRoot();
  const before = tree(root);
  const preview = buildCatalogActivation({
    root,
    decisions: decisions(
      [{ id: 'basic-memory', clients: ['claude', 'codex'] }],
      [{ id: 'polypane' }],
    ),
    selections: emptySelections(),
    platform: 'linux',
    env: { PATH: '' },
    home: join(temp(), 'home'),
  }) as Record<string, unknown>;
  assert.deepEqual(tree(root), before);

  const manifest = preview.manifest as Record<string, unknown>;
  const manifestDiff = manifest.json_diff as Array<Record<string, unknown>>;
  assert.equal(manifest.present, false);
  assert.equal(manifestDiff.length, 1);
  const services = (manifest.document as Record<string, unknown>).services as Array<Record<string, unknown>>;
  assert.equal(services[0].id, 'basic-memory');
  assert.deepEqual(services[0].connection, {
    type: 'remote',
    local_config_ref: 'machine-local profile $XDG_CONFIG_HOME/agent-workflows/memory-connection.toml (endpoint and bearer-token env-var name)',
  });

  const selections = preview.selections as Record<string, unknown>;
  const selectionsDiff = selections.json_diff as Array<Record<string, unknown>>;
  assert.equal(selectionsDiff.length, 1);
  assert.equal(selectionsDiff[0].path, '/catalog/polypane');
  const document = selections.document as Record<string, unknown>;
  assert.deepEqual((document.catalog as Record<string, unknown>).polypane, { disposition: 'declined' });

  const recipes = preview.recipes as Array<Record<string, unknown>>;
  assert.equal(recipes.find((entry) => entry.id === 'basic-memory')?.activation, 'selected');
  assert.equal(recipes.find((entry) => entry.id === 'polypane')?.activation, 'declined');
});

test('unknown, unsupported or suppressed catalog decisions refuse rather than being ignored', () => {
  const root = projectRoot();
  assert.throws(
    () => buildCatalogActivation({
      root,
      decisions: decisions([{ id: 'unknown', clients: ['claude'] }]),
      selections: emptySelections(),
    }),
    /unknown recipe/,
  );
  assert.throws(
    () => buildCatalogActivation({
      root,
      decisions: decisions([{ id: 'basic-memory', clients: ['t3'] }]),
      selections: emptySelections(),
    }),
    /does not support client/,
  );
  assert.throws(
    () => buildCatalogActivation({
      root,
      decisions: decisions([{ id: 'paper', variant: 'remote', clients: ['t3'], executable: '/tmp/paper' }]),
      selections: emptySelections(),
    }),
    /only for a stdio activation/,
  );
  assert.throws(
    () => buildCatalogActivation({
      root,
      decisions: decisions([{ id: 'paper', variant: 'unknown-mode', clients: ['t3'] }]),
      selections: emptySelections(),
    }),
    /no activation variant/,
  );

  const declined = withCatalogSelection(emptySelections(), 'paper', 'declined');
  assert.throws(
    () => buildCatalogActivation({
      root,
      decisions: decisions([{ id: 'paper', clients: ['codex'] }]),
      selections: declined,
    }),
    /suppressed/,
  );
});

test('paper remote can persist as the deferred T3-only machine-local choice without checkout duplication', () => {
  const root = projectRoot();
  const before = tree(root);
  const preview = buildCatalogActivation({
    root,
    decisions: decisions([{ id: 'paper', variant: 'remote', clients: ['t3'] }]),
    selections: emptySelections(),
    platform: 'linux',
    env: { PATH: '' },
    home: join(temp(), 'home'),
  }) as Record<string, unknown>;
  assert.deepEqual(tree(root), before);
  const manifest = preview.manifest as Record<string, unknown>;
  assert.deepEqual(manifest.json_diff, []);
  const selectionsDocument = (preview.selections as Record<string, unknown>).document as Record<string, unknown>;
  const personal = selectionsDocument.personal as Record<string, unknown>;
  assert.deepEqual(personal.paper, {
    type: 'remote',
    url: 'https://mcp.paper.design',
    auth: { mechanism: 'oauth' },
    clients: { t3: { args: [] } },
  });
  const recipeReport = (preview.recipes as Array<Record<string, unknown>>).find((entry) => entry.id === 'paper');
  assert.equal(recipeReport?.activation, 'selected');
  assert.equal(recipeReport?.variant, 'remote');
  assert.deepEqual(recipeReport?.clients, ['t3']);
  assert.equal((recipeReport?.detection as Record<string, unknown>).state, 'not-required');
});

test('catalog activation upgrades older selections only when a selections write occurs', () => {
  const root = projectRoot();
  const v1 = validateSelections({ version: 1, declined: {}, personal: {} });
  const remotePreview = buildCatalogActivation({
    root,
    decisions: decisions([{ id: 'paper', variant: 'remote', clients: ['t3'] }]),
    selections: v1,
    platform: 'linux',
    env: { PATH: '' },
    home: join(temp(), 'home'),
  }) as Record<string, unknown>;
  const remoteDocument = (remotePreview.selections as Record<string, unknown>).document as Record<string, unknown>;
  assert.equal(remoteDocument.version, 3);
  assert.deepEqual(remoteDocument.catalog, {});
  assert.ok((remoteDocument.personal as Record<string, unknown>).paper !== undefined);

  const projectPreview = buildCatalogActivation({
    root,
    decisions: decisions([{ id: 'basic-memory', clients: ['claude'] }]),
    selections: v1,
    platform: 'linux',
    env: { PATH: '' },
    home: join(temp(), 'home'),
  }) as Record<string, unknown>;
  assert.deepEqual((projectPreview.selections as Record<string, unknown>).json_diff, []);
  assert.equal(((projectPreview.selections as Record<string, unknown>).document as Record<string, unknown>).version, 1);
});

test('unverified client arguments keep the whole selected activation pending and re-offerable', () => {
  const root = projectRoot();
  const home = join(temp(), 'home');
  const polypane = executable(join(home, 'bin', 'polypane'));
  const preview = buildCatalogActivation({
    root,
    decisions: decisions([{
      id: 'polypane',
      clients: ['claude', 'codex'],
      executable: polypane,
    }]),
    selections: emptySelections(),
    platform: 'linux',
    env: { PATH: '' },
    home,
  }) as Record<string, unknown>;
  assert.deepEqual((preview.selections as Record<string, unknown>).json_diff, []);
  const recipeReport = (preview.recipes as Array<Record<string, unknown>>).find((entry) => entry.id === 'polypane');
  assert.equal(recipeReport?.activation, 'pending');
  assert.deepEqual(recipeReport?.clients, []);
  const pendingClients = recipeReport?.pending_clients as Record<string, unknown>;
  assert.match(String((pendingClients.codex as string[])[0]), /client id/);
  assert.match((recipeReport?.pending_reasons as string[]).join('\n'), /no machine-local selection was written/);

  const verifiedOnly = buildCatalogActivation({
    root,
    decisions: decisions([{
      id: 'polypane',
      clients: ['claude'],
      executable: polypane,
    }]),
    selections: emptySelections(),
    platform: 'linux',
    env: { PATH: '' },
    home,
  }) as Record<string, unknown>;
  const selectionsDocument = (verifiedOnly.selections as Record<string, unknown>).document as Record<string, unknown>;
  const personal = selectionsDocument.personal as Record<string, unknown>;
  assert.deepEqual(personal.polypane, {
    type: 'stdio',
    command: [polypane, '--mcp'],
    clients: { claude: { args: ['--client=claude-code'] } },
  });
  const verifiedReport = (verifiedOnly.recipes as Array<Record<string, unknown>>).find((entry) => entry.id === 'polypane');
  assert.equal(verifiedReport?.activation, 'selected');
  assert.deepEqual(verifiedReport?.clients, ['claude']);
});

test('a vendor-verified pending client argument activates only through the documented template', () => {
  const root = projectRoot();
  const home = join(temp(), 'home');
  const polypane = executable(join(home, 'bin', 'polypane'));
  const preview = buildCatalogActivation({
    root,
    decisions: decisions([{
      id: 'polypane',
      clients: ['codex'],
      executable: polypane,
      client_args: { codex: ['--client=codex-verified'] },
    }]),
    selections: emptySelections(),
    platform: 'linux',
    env: { PATH: '' },
    home,
  }) as Record<string, unknown>;
  const recipeReport = (preview.recipes as Array<Record<string, unknown>>).find((entry) => entry.id === 'polypane');
  assert.equal(recipeReport?.activation, 'selected');
  assert.deepEqual(recipeReport?.clients, ['codex']);
  const selectionsDocument = (preview.selections as Record<string, unknown>).document as Record<string, unknown>;
  assert.deepEqual((selectionsDocument.personal as Record<string, unknown>).polypane, {
    type: 'stdio',
    command: [polypane, '--mcp'],
    clients: { codex: { args: ['--client=codex-verified'] } },
  });
});

test('missing stdio executables keep activation pending and an invalid owner override refuses the template', () => {
  const root = projectRoot();
  const emptyHome = join(temp(), 'home');
  mkdirSync(emptyHome, { recursive: true });
  const missingPreview = buildCatalogActivation({
    root,
    decisions: decisions([{ id: 'paper', clients: ['codex'] }]),
    selections: emptySelections(),
    platform: 'linux',
    env: { PATH: '' },
    home: emptyHome,
  }) as Record<string, unknown>;
  const paperReport = (missingPreview.recipes as Array<Record<string, unknown>>).find((entry) => entry.id === 'paper');
  assert.equal(paperReport?.activation, 'pending');
  assert.match((paperReport?.pending_reasons as string[]).join('\n'), /missing-executable/);
  assert.match((paperReport?.pending_reasons as string[]).join('\n'), /https:\/\/paper\.design\/downloads/);
  assert.deepEqual((missingPreview.selections as Record<string, unknown>).json_diff, []);

  assert.throws(
    () => buildCatalogActivation({
      root,
      decisions: decisions([{
        id: 'polypane',
        clients: ['codex'],
        executable: executable(join(emptyHome, 'bin', 'polypane')),
        client_args: { codex: ['--wrong=codex'] },
      }]),
      selections: emptySelections(),
      platform: 'linux',
      env: { PATH: '' },
      home: emptyHome,
    }),
    /argument template/,
  );
  assert.throws(
    () => buildCatalogActivation({
      root,
      decisions: decisions([{
        id: 'polypane',
        clients: ['codex'],
        executable: executable(join(emptyHome, 'bin', 'polypane')),
        client_args: { codex: ['--client=<id>'] },
      }]),
      selections: emptySelections(),
      platform: 'linux',
      env: { PATH: '' },
      home: emptyHome,
    }),
    /must replace/,
  );
});

test('apply writes the reviewed project and machine-local outcomes, then stale digests refuse', () => {
  const root = projectRoot();
  const base = temp();
  const selectionsPath = join(base, 'xdg', 'agent-workflows', 'mcp-selections.json');
  const preview = buildCatalogActivation({
    root,
    decisions: decisions(
      [{ id: 'basic-memory', clients: ['claude'] }],
      [{ id: 'polypane' }],
    ),
    selections: emptySelections(),
    platform: 'linux',
    env: { PATH: '' },
    home: join(temp(), 'home'),
  });
  const outcome = applyCatalogActivation(preview, { root, selectionsPath }) as Record<string, unknown>;
  assert.equal(outcome.applied, true);
  assert.ok(existsSync(join(root, '.agents', 'mcp-requirements.json')));
  const selections = readSelections(selectionsPath);
  assert.equal(selections.catalog?.polypane.disposition, 'declined');
  assert.deepEqual(selections.personal, {});

  assert.throws(
    () => applyCatalogActivation(preview, { root, selectionsPath }),
    /changed since the catalog activation preview/,
  );
});

function runCli(args: string[], input?: string) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    input,
    env: { ...process.env, XDG_CONFIG_HOME: join(temp(), 'xdg-home') },
  });
}

test('CLI catalog and activate-catalog use the same review-then-confirm boundary', () => {
  const root = projectRoot();
  const base = temp();
  const selectionsPath = join(base, 'selections.json');
  const reportRun = runCli(['catalog', '--root', root, '--machine-selections', selectionsPath]);
  assert.equal(reportRun.status, 0, reportRun.stderr);
  const report = JSON.parse(reportRun.stdout) as Record<string, unknown>;
  assert.equal(report.kind, 'mcp-catalog-report');

  const decisionsPath = join(base, 'decisions.json');
  writeFileSync(decisionsPath, `${JSON.stringify(decisions(
    [{ id: 'basic-memory', clients: ['claude'] }],
    [{ id: 'paper' }],
  ))}\n`);
  const args = [
    'activate-catalog',
    '--root', root,
    '--decisions', decisionsPath,
    '--selections-file', selectionsPath,
  ];
  const previewRun = runCli(args);
  assert.equal(previewRun.status, 0, previewRun.stderr);
  const preview = JSON.parse(previewRun.stdout) as Record<string, unknown>;
  assert.equal(preview.kind, 'mcp-catalog-activation');
  assert.equal(existsSync(join(root, '.agents', 'mcp-requirements.json')), false);
  assert.equal(existsSync(selectionsPath), false);

  const wrong = runCli([...args, '--confirm', '--preview-digest', 'sha256:wrong']);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /reviewed preview/);
  assert.equal(existsSync(join(root, '.agents', 'mcp-requirements.json')), false);

  const confirmed = runCli([...args, '--confirm', '--preview-digest', preview.preview_digest as string]);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(existsSync(join(root, '.agents', 'mcp-requirements.json')), true);
  const selections = readSelections(selectionsPath);
  assert.equal(selections.catalog?.paper.disposition, 'declined');
});
