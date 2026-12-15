// Offline coverage for the generic `mcp_configure add` flow (issue #91):
// project and personal specs, preview/confirm digest binding, redaction,
// refusals, legacy v3 selections compat and the check/plan/apply handoff.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import * as mc from '../scripts/mcp_configure.ts';
import {
  applyMcpAdd,
  buildMcpAdd,
  manifestLockPath,
  previewDigestForAdd,
  redactSelections,
  resolveDefaultGuidance,
  withAddLocks,
} from '../scripts/mcp_add.ts';
import {
  assertOutsideCheckout,
  emptySelections,
  readSelections,
  selectionKey,
  writeSelections,
} from '../scripts/mcp_selections.ts';
import { ValueError } from '../scripts/lib/pyerrors.ts';
import { pyJsonLoads } from '../scripts/lib/pyloads.ts';

const TESTS = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(TESTS);
const validator = new Ajv2020().compile(
  JSON.parse(readFileSync(join(REPO, 'docs', 'mcp-selections.schema.json'), 'utf8')),
);

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-add-'));
  tempDirs.push(dir);
  return dir;
}

function get(node: unknown, key: string): unknown {
  return node instanceof Map
    ? node.get(key)
    : (node as Record<string, unknown> | null)?.[key];
}

function set(node: unknown, key: string, value: unknown): void {
  if (node instanceof Map) node.set(key, value);
  else (node as Record<string, unknown>)[key] = value;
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

/** Assert no collected string contains any sentinel. */
function noLeak(node: unknown, sentinels: string[], label: string): void {
  const haystack = strings(node).join('\n');
  for (const sentinel of sentinels) {
    assert.ok(!haystack.includes(sentinel), `${label} leaked ${sentinel}`);
  }
}

function throwsRefusal(fn: () => unknown, pattern?: RegExp): Error {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ValueError, `expected ValueError, got ${error}`);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return error;
  }
  assert.fail('expected a ValueError refusal');
}

/** `redirect_stdout`/`redirect_stderr` around `mc.main`. */
function runCli(argv: string[]): [number, string, string] {
  const out: string[] = [];
  const err: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalWrite = process.stdout.write;
  const originalErrWrite = process.stderr.write;
  console.log = (...args: unknown[]) => out.push(`${args.join(' ')}\n`);
  console.error = (...args: unknown[]) => err.push(`${args.join(' ')}\n`);
  process.stdout.write = ((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    return [mc.main(argv), out.join(''), err.join('')];
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.stdout.write = originalWrite;
    process.stderr.write = originalErrWrite;
  }
}

/** A temp checkout with the listed repo files (defaults to AGENTS.md). */
function makeRoot(files: Record<string, string> = { 'AGENTS.md': '# rules\n' }): string {
  const base = temp();
  const root = join(base, 'project');
  mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const path = join(root, ...rel.split('/'));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return realpathSync(root);
}

function selectionsPathFor(root: string): string {
  return join(dirname(root), 'mcp-selections.json');
}

function specFile(root: string, spec: unknown): string {
  const path = join(dirname(root), `spec-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(path, `${JSON.stringify(spec, null, 2)}\n`);
  return path;
}

function projectRemoteSpec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    id: 'docs-api',
    layer: 'project',
    purpose: 'Internal documentation search.',
    connection: { type: 'remote', url: 'https://docs.example.test/mcp' },
    ...overrides,
  };
}

function personalRemoteSpec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    id: 'paper-remote',
    layer: 'personal',
    connection: { type: 'remote', url: 'https://mcp.paper.design' },
    clients: ['claude'],
    ...overrides,
  };
}

function makeExecutable(dir: string, name = 'tool-mcp'): string {
  const path = join(dir, name);
  writeFileSync(path, '#!/bin/sh\nexit 0\n');
  chmodSync(path, 0o755);
  return path;
}

// --- Project layer: remote ------------------------------------------------

test('project remote spec previews a new manifest with zero writes', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const built = buildMcpAdd({ root, spec: projectRemoteSpec(), selections });
  assert.equal(get(built.preview, 'kind'), 'mcp-service-add');
  assert.equal(get(built.preview, 'confirmed'), false);
  assert.equal(get(get(built.preview, 'manifest'), 'present'), false);
  assert.equal(get(get(built.preview, 'manifest'), 'create'), true);
  assert.equal(get(get(built.preview, 'manifest'), 'before_digest'), null);
  const service = get(built.preview, 'service') as Record<string, unknown>;
  assert.equal(service.id, 'docs-api');
  assert.equal(service.layer, 'project');
  assert.equal(service.guidance_source, 'default');
  assert.deepEqual(service.guidance, ['AGENTS.md']);
  assert.deepEqual(service.clients, ['claude', 'codex', 'opencode']);
  assert.equal(
    get(get(built.preview, 'selections'), 'redacted'),
    true,
  );
  assert.equal(built.writesManifest, true);
  assert.equal(built.writesSelections, false);
  const steps = get(built.preview, 'next_steps') as string[];
  assert.ok(steps.some((step) => step.includes('check --root . --clients claude,codex,opencode')));
  assert.ok(steps.some((step) => step.includes('plan --root . --clients claude,codex,opencode')));
  assert.ok(steps.some((step) => step.includes('apply --plan PLAN_JSON --confirm')));
  assert.equal(existsSync(join(root, '.agents', 'mcp-requirements.json')), false);

  const document = built.writeManifestDocument as Record<string, unknown>;
  assert.equal(document.version, 1);
  const services = document.services as Record<string, unknown>[];
  assert.equal(services.length, 1);
  assert.equal(services[0].id, 'docs-api');
  assert.equal(services[0].required, false);
  assert.deepEqual(services[0].workflows, ['*']);
  assert.deepEqual(services[0].guidance, ['AGENTS.md']);
  assert.deepEqual(services[0].connection, {
    type: 'remote',
    url: 'https://docs.example.test/mcp',
  });
  assert.equal(get(services[0], 'credential_refs'), undefined);
  assert.deepEqual(services[0].verification, {
    description:
      'Perform a bounded read-only inspection of the docs-api MCP service through its configured client; do not mutate service or project state.',
    read_only: true,
  });
});

test('project remote applies oauth, api-key, credential_refs and top-level auth', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const oauth = buildMcpAdd({
    root,
    spec: projectRemoteSpec({
      id: 'oauth-docs',
      connection: {
        type: 'remote',
        url: 'https://oauth.example.test/mcp',
        auth: { mechanism: 'oauth' },
      },
    }),
    selections,
  });
  const oauthServices = get(oauth.writeManifestDocument, 'services') as Record<string, unknown>[];
  assert.deepEqual(get(oauthServices[0], 'connection'), {
    type: 'remote',
    url: 'https://oauth.example.test/mcp',
    auth: { mechanism: 'oauth' },
  });

  const keyed = buildMcpAdd({
    root,
    spec: projectRemoteSpec({
      id: 'partner-api',
      auth: { mechanism: 'api-key', credential_ref: 'PARTNER_TOKEN' },
      credential_refs: ['PARTNER_TOKEN'],
      connection: { type: 'remote', url: 'https://partner.example.test/mcp' },
      verification: { description: 'Read one ticket.', read_only: true },
    }),
    selections,
  });
  const keyedServices = get(keyed.writeManifestDocument, 'services') as Record<string, unknown>[];
  assert.deepEqual(get(keyedServices[0], 'connection'), {
    type: 'remote',
    url: 'https://partner.example.test/mcp',
    auth: { mechanism: 'api-key', credential_ref: 'PARTNER_TOKEN' },
  });
  assert.deepEqual(get(keyedServices[0], 'credential_refs'), ['PARTNER_TOKEN']);
  assert.deepEqual(get(keyedServices[0], 'verification'), {
    description: 'Read one ticket.',
    read_only: true,
  });
  assert.ok(
    JSON.stringify((get(keyed.preview, 'manifest') as Record<string, unknown>).json_diff)
      .includes('PARTNER_TOKEN'),
  );

  // `local_config_ref` is the portable machine-local pointer form.
  const ref = buildMcpAdd({
    root,
    spec: projectRemoteSpec({
      id: 'local-memory',
      connection: {
        type: 'remote',
        local_config_ref: 'machine-local memory profile',
      },
    }),
    selections,
  });
  const refServices = get(ref.writeManifestDocument, 'services') as Record<string, unknown>[];
  assert.deepEqual(get(refServices[0], 'connection'), {
    type: 'remote',
    local_config_ref: 'machine-local memory profile',
  });
});

test('project remote appends to an existing manifest and reports a shared endpoint', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const first = buildMcpAdd({ root, spec: projectRemoteSpec(), selections: emptySelections() });
  applyMcpAdd(first, { root, selectionsPath });
  const manifest = pyJsonLoads(readFileSync(join(root, '.agents', 'mcp-requirements.json'), 'utf8'));
  assert.equal((get(manifest, 'services') as unknown[]).length, 1);

  const second = buildMcpAdd({
    root,
    spec: projectRemoteSpec({ id: 'docs-api-eu' }),
    selections: readSelections(selectionsPath),
  });
  const services = get(second.writeManifestDocument, 'services') as Record<string, unknown>[];
  assert.equal(services.length, 2);
  assert.equal(services[0].id, 'docs-api');
  assert.equal(services[1].id, 'docs-api-eu');
  const notes = (get(second.preview, 'notes') as string[]).join('\n');
  assert.ok(notes.includes('already declared by another manifest service'));
  applyMcpAdd(second, { root, selectionsPath });
  const written = pyJsonLoads(readFileSync(join(root, '.agents', 'mcp-requirements.json'), 'utf8'));
  assert.equal((get(written, 'services') as unknown[]).length, 2);
});

// --- Project layer: stdio --------------------------------------------------

test('project stdio uses command_ref, defaulting to MCP_COMMAND_<ID>', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const implicit = buildMcpAdd({
    root,
    spec: {
      version: 1,
      id: 'local-lint',
      layer: 'project',
      purpose: 'Local lint checks.',
      connection: { type: 'stdio' },
    },
    selections,
  });
  const services = get(implicit.writeManifestDocument, 'services') as Record<string, unknown>[];
  assert.deepEqual(get(services[0], 'connection'), {
    type: 'stdio',
    command_ref: 'MCP_COMMAND_LOCAL_LINT',
  });

  const explicit = buildMcpAdd({
    root,
    spec: {
      version: 1,
      id: 'local-lint',
      layer: 'project',
      purpose: 'Local lint checks.',
      connection: {
        type: 'stdio',
        command_ref: 'LINT_MCP_COMMAND',
        local_config_ref: 'machine-local lint endpoint',
      },
    },
    selections,
  });
  const explicitServices = get(explicit.writeManifestDocument, 'services') as Record<string, unknown>[];
  assert.deepEqual(get(explicitServices[0], 'connection'), {
    type: 'stdio',
    command_ref: 'LINT_MCP_COMMAND',
    local_config_ref: 'machine-local lint endpoint',
  });
});

// --- Guidance resolution ---------------------------------------------------

test('guidance resolves explicit paths, defaults in priority order and refuses gaps', () => {
  const selections = emptySelections();
  const specFor = (id = 'docs-api', guidance?: string[]) => {
    const base = projectRemoteSpec({ id });
    if (guidance !== undefined) base.guidance = guidance;
    return base;
  };

  const explicit = makeRoot({ 'docs/guide.md': 'guide\n', 'AGENTS.md': 'x' });
  const explicitBuilt = buildMcpAdd({
    root: explicit,
    spec: specFor('docs-api', ['docs/guide.md']),
    selections,
  });
  assert.equal(get(get(explicitBuilt.preview, 'service'), 'guidance_source'), 'explicit');
  assert.deepEqual(get(get(explicitBuilt.preview, 'service'), 'guidance'), ['docs/guide.md']);
  const missingGuidanceError = throwsRefusal(
    () => buildMcpAdd({ root: explicit, spec: specFor('docs-api', ['docs/missing.md']), selections }),
    /guidance\[0\].*does not resolve to an existing file/,
  );
  assert.ok(!missingGuidanceError.message.includes('docs/missing.md'));

  const integration = makeRoot({ 'docs/integrations/docs-api.md': 'doc\n' });
  const integrationBuilt = buildMcpAdd({ root: integration, spec: specFor(), selections });
  assert.deepEqual(get(get(integrationBuilt.preview, 'service'), 'guidance'), ['docs/integrations/docs-api.md']);
  assert.equal(get(get(integrationBuilt.preview, 'service'), 'guidance_source'), 'default');

  const agents = makeRoot({ 'AGENTS.md': 'rules\n', 'docs/integrations.md': 'index\n' });
  const agentsBuilt = buildMcpAdd({ root: agents, spec: specFor(), selections });
  assert.deepEqual(get(get(agentsBuilt.preview, 'service'), 'guidance'), ['docs/integrations.md']);

  const toolkit = makeRoot({ '.agent-workflows/docs/mcp-requirements.md': 'toolkit\n' });
  const toolkitBuilt = buildMcpAdd({ root: toolkit, spec: specFor(), selections });
  assert.deepEqual(
    get(get(toolkitBuilt.preview, 'service'), 'guidance'),
    ['.agent-workflows/docs/mcp-requirements.md'],
  );

  const clientDoc = makeRoot({ '.agent-workflows/docs/codex.md': 'codex\n' });
  const clientBuilt = buildMcpAdd({
    root: clientDoc,
    spec: specFor('docs-api'),
    selections,
  });
  assert.deepEqual(
    get(get(clientBuilt.preview, 'service'), 'guidance'),
    ['.agent-workflows/docs/codex.md'],
  );

  // Selected checkout clients steer the client-guide fallback first.
  const selected = makeRoot({
    '.agent-workflows/docs/codex.md': 'codex\n',
    '.agent-workflows/docs/claude.md': 'claude\n',
  });
  const selectedBuilt = buildMcpAdd({
    root: selected,
    spec: specFor('docs-api'),
    selections,
  });
  assert.deepEqual(
    get(get(selectedBuilt.preview, 'service'), 'guidance'),
    ['.agent-workflows/docs/claude.md'],
  );
  const selectedCodex = buildMcpAdd({
    root: selected,
    spec: { ...specFor('docs-api'), clients: ['codex'] },
    selections,
  });
  assert.deepEqual(
    get(get(selectedCodex.preview, 'service'), 'guidance'),
    ['.agent-workflows/docs/codex.md'],
  );

  const readme = makeRoot({ 'README.md': 'readme\n' });
  const readmeBuilt = buildMcpAdd({ root: readme, spec: specFor(), selections });
  assert.deepEqual(get(get(readmeBuilt.preview, 'service'), 'guidance'), ['README.md']);

  const empty = makeRoot({});
  throwsRefusal(
    () => buildMcpAdd({ root: empty, spec: specFor(), selections }),
    /no default project documentation resolves.*pass an explicit repo-relative guidance path/,
  );
});

// --- Personal layer: remote ------------------------------------------------

test('personal remote accepts public, private and loopback endpoints with redacted preview', () => {
  const root = makeRoot();
  const selections = emptySelections();
  for (const [id, url] of [
    ['paper-remote', 'https://mcp.paper.design'],
    ['private-nas', 'https://nas.tailnet-abc.ts.net:8443/mcp'],
    ['loop-tool', 'http://127.0.0.1:8765/mcp'],
  ] as const) {
    const built = buildMcpAdd({
      root,
      spec: personalRemoteSpec({
        id,
        connection: { type: 'remote', url },
        clients: ['claude', 't3'],
      }),
      selections,
    });
    assert.equal(get(get(built.preview, 'service'), 'id'), id);
    noLeak(built.preview, ['tailnet-abc', 'nas.tailnet', '127.0.0.1', 'mcp.paper.design'], `${id} preview`);
    const redacted = get(get(get(built.preview, 'service'), 'selection'), 'url') as string;
    assert.match(redacted, /^https?:\/\/<redacted-host>/);
    assert.deepEqual(built.writeSelectionsDocument?.personal[id]?.clients.t3, { args: [] });
  }
});

test('personal remote carries optional auth and records query or fragment notes', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const keyed = buildMcpAdd({
    root,
    spec: personalRemoteSpec({
      connection: {
        type: 'remote',
        url: 'https://private.example.test/mcp?mode=readonly#panel',
        auth: { mechanism: 'api-key', credential_ref: 'PRIVATE_TOKEN' },
      },
    }),
    selections,
  });
  const notes = (get(keyed.preview, 'notes') as string[]).join('\n');
  assert.ok(notes.includes('query string'));
  assert.ok(notes.includes('fragment'));
  noLeak(keyed.preview, ['private.example.test', 'readonly', 'panel'], 'notes');
  const entry = keyed.writeSelectionsDocument?.personal['paper-remote'];
  assert.deepEqual(get(entry, 'auth'), {
    mechanism: 'api-key',
    credential_ref: 'PRIVATE_TOKEN',
  });
});

// --- Personal layer: stdio -------------------------------------------------

test('personal stdio resolves executables and redacts every private token', () => {
  const dir = temp();
  const exe = makeExecutable(dir, 'polypane');
  const secretArg = '--profile=personal-work';
  const root = makeRoot();
  const selections = emptySelections();
  const built = buildMcpAdd({
    root,
    spec: {
      version: 1,
      id: 'polypane',
      layer: 'personal',
      connection: {
        type: 'stdio',
        command: [exe, '--mcp', secretArg, `${dir}/private/config.toml`],
      },
      clients: ['claude', 'codex'],
      client_args: { codex: ['--client=codex-pro'] },
    },
    selections,
  });
  const service = get(built.preview, 'service') as Record<string, unknown>;
  const resolution = get(service, 'resolution') as Record<string, unknown>;
  assert.equal(resolution.state, 'resolved');
  // The resolution token is the redacted command name, never a resolved path.
  assert.ok(!JSON.stringify(resolution).includes(dir));
  const command = get(get(service, 'selection'), 'command') as string[];
  assert.deepEqual(command, [
    '<redacted-command>',
    '--mcp',
    '<redacted-arg>',
    '<redacted-arg>',
  ]);
  const clients = get(get(service, 'selection'), 'clients') as Record<string, unknown>;
  assert.deepEqual(get(clients, 'claude'), { args: [] });
  assert.deepEqual(get(clients, 'codex'), { args: ['<redacted-arg>'] });
  noLeak(built.preview, [dir, 'personal-work', 'config.toml'], 'preview');

  // The object `clients` form validates the same shape.
  const objectForm = buildMcpAdd({
    root,
    spec: {
      version: 1,
      id: 'polypane',
      layer: 'personal',
      connection: { type: 'stdio', command: [exe, '--mcp'] },
      clients: { claude: { args: [] }, codex: { args: ['--client=codex-pro'] } },
    },
    selections,
  });
  const entry = objectForm.writeSelectionsDocument?.personal['polypane'];
  assert.deepEqual(get(entry, 'command'), [exe, '--mcp']);
  assert.deepEqual(get(get(entry, 'clients'), 'codex'), { args: ['--client=codex-pro'] });

  const missing = buildMcpAdd({
    root,
    spec: {
      version: 1,
      id: 'polypane',
      layer: 'personal',
      connection: { type: 'stdio', command: ['definitely-not-installed-mcp-xyz'] },
      clients: ['claude'],
    },
    selections,
  });
  const missingResolution = get(get(missing.preview, 'service'), 'resolution') as Record<string, unknown>;
  assert.equal(missingResolution.state, 'missing');
  assert.equal(missingResolution.command, 'definitely-not-installed-mcp-xyz');
  const notes = (get(missing.preview, 'notes') as string[]).join('\n');
  assert.ok(notes.includes('missing-executable'));
  assert.ok(notes.includes('configure-mcp never installs applications'));
});

// --- Preview / confirm boundary --------------------------------------------

test('preview writes zero files; confirm binds the exact digest', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const specPath = specFile(root, personalRemoteSpec());
  const before = existsSync(join(root, '.agents', 'mcp-requirements.json'));

  const [previewCode, previewOut] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', selectionsPath,
  ]);
  assert.equal(previewCode, 0);
  const preview = pyJsonLoads(previewOut);
  const digest = get(preview, 'preview_digest') as string;
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(existsSync(selectionsPath), false);
  assert.equal(existsSync(join(root, '.agents', 'mcp-requirements.json')), before);

  const [missingCode, , missingErr] = runCli([
    'add', '--root', root, '--spec', specPath,
    '--selections-file', selectionsPath, '--confirm',
  ]);
  assert.equal(missingCode, 1);
  assert.match(missingErr, /digest of the reviewed preview/);
  assert.equal(existsSync(selectionsPath), false);

  const [wrongCode, , wrongErr] = runCli([
    'add', '--root', root, '--spec', specPath,
    '--selections-file', selectionsPath,
    '--confirm', '--preview-digest', `sha256:${'0'.repeat(64)}`,
  ]);
  assert.equal(wrongCode, 1);
  assert.match(wrongErr, /digest of the reviewed preview/);
  assert.equal(existsSync(selectionsPath), false);

  // Mutating any redacted spec value between preview and confirm invalidates.
  const mutatedPath = specFile(root, personalRemoteSpec({
    connection: { type: 'remote', url: 'https://other.example.test/mcp' },
  }));
  const [mutatedCode, , mutatedErr] = runCli([
    'add', '--root', root, '--spec', mutatedPath,
    '--selections-file', selectionsPath,
    '--confirm', '--preview-digest', digest,
  ]);
  assert.equal(mutatedCode, 1);
  assert.match(mutatedErr, /digest of the reviewed preview/);

  const [okCode, okOut] = runCli([
    'add', '--root', root, '--spec', specPath,
    '--selections-file', selectionsPath,
    '--confirm', '--preview-digest', digest,
  ]);
  assert.equal(okCode, 0, okOut);
  const outcome = pyJsonLoads(okOut);
  assert.equal(get(outcome, 'applied'), true);
  assert.deepEqual(get(outcome, 'written'), ['<machine-selections>']);
  assert.ok(!okOut.includes(selectionsPath));
  const written = readSelections(selectionsPath);
  assert.equal(get(written.personal['paper-remote'], 'type'), 'remote');
});

test('concurrent manifest or selections changes refuse the confirm', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);

  const project = buildMcpAdd({ root, spec: projectRemoteSpec(), selections: emptySelections() });
  applyMcpAdd(project, { root, selectionsPath });
  const manifestPath = join(root, '.agents', 'mcp-requirements.json');
  const first = buildMcpAdd({
    root,
    spec: projectRemoteSpec({ id: 'docs-api-two' }),
    selections: readSelections(selectionsPath),
  });
  const digest = previewDigestForAdd(root, selectionsPath, first);
  void digest;
  const mutated = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  (mutated.services as unknown[]).push({
    id: 'injected',
    purpose: 'x',
    required: false,
    workflows: ['*'],
    guidance: ['AGENTS.md'],
    connection: { type: 'remote', url: 'https://other.example.test/mcp' },
    verification: { description: 'x', read_only: true },
  });
  writeFileSync(manifestPath, `${JSON.stringify(mutated)}\n`);
  throwsRefusal(
    () => applyMcpAdd(first, { root, selectionsPath }),
    /manifest changed since preview/,
  );

  const selections = readSelections(selectionsPath);
  const personal = buildMcpAdd({ root, spec: personalRemoteSpec(), selections });
  writeSelections(selectionsPath, {
    ...selections,
    personal: { other: { type: 'stdio', command: ['tool'], clients: { claude: { args: [] } } } },
  });
  throwsRefusal(
    () => applyMcpAdd(personal, { root, selectionsPath }),
    /machine selections changed since preview/,
  );
});

test('a selections file inside the checkout is refused before any write', () => {
  const root = makeRoot();
  const inside = join(root, '.agents', 'mcp-selections.json');
  const specPath = specFile(root, personalRemoteSpec());
  const [code, , err] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', inside,
  ]);
  assert.equal(code, 1);
  assert.match(err, /outside every checkout/);
  assert.equal(existsSync(inside), false);
});

// --- Duplicate and cross-layer refusals ------------------------------------

test('duplicate ids and cross-layer conflicts refuse with zero writes', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const project = buildMcpAdd({ root, spec: projectRemoteSpec(), selections: emptySelections() });
  applyMcpAdd(project, { root, selectionsPath });

  const manifestBefore = readFileSync(join(root, '.agents', 'mcp-requirements.json'), 'utf8');
  throwsRefusal(
    () => buildMcpAdd({ root, spec: projectRemoteSpec(), selections: emptySelections() }),
    /already declared in the project manifest/,
  );
  throwsRefusal(
    () =>
      buildMcpAdd({
        root,
        spec: personalRemoteSpec({ id: 'docs-api' }),
        selections: emptySelections(),
      }),
    /already declared in the project manifest/,
  );

  const personal = buildMcpAdd({ root, spec: personalRemoteSpec(), selections: emptySelections() });
  applyMcpAdd(personal, { root, selectionsPath });
  const selectionsBefore = readFileSync(selectionsPath, 'utf8');
  const existing = readSelections(selectionsPath);
  throwsRefusal(
    () => buildMcpAdd({ root, spec: personalRemoteSpec(), selections: existing }),
    /already present in the machine-local personal selections/,
  );
  throwsRefusal(
    () =>
      buildMcpAdd({
        root,
        spec: projectRemoteSpec({ id: 'paper-remote' }),
        selections: existing,
      }),
    /already present in the machine-local personal selections/,
  );
  assert.equal(readFileSync(join(root, '.agents', 'mcp-requirements.json'), 'utf8'), manifestBefore);
  assert.equal(readFileSync(selectionsPath, 'utf8'), selectionsBefore);
});

// --- Security and schema refusals ------------------------------------------

test('project remote refuses private, loopback, link-local and non-https endpoints without echoing', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const cases: Array<[string, RegExp, string[], boolean]> = [
    [
      'http://docs.example.test/mcp',
      /scheme https is required/,
      ['http://docs.example.test'],
      false,
    ],
    [
      'https://nas.tailnet-abc.ts.net:8443/secret/path',
      /does not resolve to a public endpoint.*local_config_ref.*layer 'personal'/s,
      ['tailnet-abc', 'nas.tailnet', '/secret/path'],
      true,
    ],
    [
      'https://127.0.0.1:9000/mcp',
      /does not resolve to a public endpoint/,
      ['127.0.0.1'],
      true,
    ],
    [
      'https://169.254.10.20/mcp',
      /does not resolve to a public endpoint/,
      ['169.254.10.20'],
      true,
    ],
    [
      'https://user:SEEKRET@docs.example.test/mcp',
      /must not embed credentials/,
      ['SEEKRET', 'user:'],
      true,
    ],
    [
      'https://docs.example.test/mcp?key=SEEKRET',
      /query string or fragment/,
      ['SEEKRET', 'key='],
      true,
    ],
    [
      'https://docs.example.test/mcp#section',
      /query string or fragment/,
      ['#section'],
      true,
    ],
  ];
  for (const [url, pattern, sentinels, expectRedacted] of cases) {
    const error = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: projectRemoteSpec({ connection: { type: 'remote', url } }),
          selections,
        }),
      pattern,
    );
    noLeak(error.message, sentinels, `refusal for ${url}`);
    if (expectRedacted) assert.match(error.message, /<redacted-(host|url)>/);
  }
});

test('project stdio refuses a literal command without echoing it', () => {
  const root = makeRoot();
  const error = throwsRefusal(
    () =>
      buildMcpAdd({
        root,
        spec: {
          version: 1,
          id: 'local-lint',
          layer: 'project',
          purpose: 'x',
          connection: { type: 'stdio', command: ['/very/private/path/tool', '--flag'] },
        },
        selections: emptySelections(),
      }),
    /never carries the literal executable command or path/,
  );
  noLeak(error.message, ['/very/private/path', '--flag'], 'stdio refusal');
});

test('personal remote refuses embedded credentials without echoing them', () => {
  const root = makeRoot();
  const error = throwsRefusal(
    () =>
      buildMcpAdd({
        root,
        spec: personalRemoteSpec({
          connection: { type: 'remote', url: 'https://owner:SEEKRET@mcp.paper.design' },
        }),
        selections: emptySelections(),
      }),
    /must not embed credentials/,
  );
  noLeak(error.message, ['SEEKRET', 'owner:'], 'userinfo refusal');
});

test('spec schema, layer and field refusals', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const cases: Array<[unknown, RegExp]> = [
    [{ ...projectRemoteSpec(), version: 2 }, /unsupported version/],
    [{ ...projectRemoteSpec(), id: 'Docs-API' }, /id must match/],
    [{ ...projectRemoteSpec(), layer: 'both' }, /layer must be 'project' or 'personal'/],
    [{ ...projectRemoteSpec(), extra: true }, /unexpected field\(s\) present/],
    [{ ...projectRemoteSpec(), purpose: '   ' }, /purpose must be non-empty visible text/],
    [{ ...personalRemoteSpec(), purpose: '  ' }, /purpose must be non-empty visible text/],
    [{ ...personalRemoteSpec(), required: true }, /valid only for a project-layer spec/],
    [{ ...personalRemoteSpec(), guidance: ['docs/x.md'] }, /valid only for a project-layer spec/],
    [
      {
        ...personalRemoteSpec(),
        clients: { claude: { args: [] } },
        client_args: { claude: [] },
      },
      /must not be provided when clients is an object mapping/,
    ],
    // client_args on the project layer is refused even when clients is absent.
    [{ ...projectRemoteSpec(), client_args: { claude: [] } }, /valid only for a personal-layer spec/],
    [{ ...personalRemoteSpec(), clients: [] }, /clients must name at least one client/],
    [{ ...personalRemoteSpec(), clients: ['claude', 'claude'] }, /duplicate client/],
    [{ ...personalRemoteSpec(), clients: ['unknown'] }, /client must be one of/],
    [
      {
        ...personalRemoteSpec(),
        clients: ['claude'],
        client_args: { codex: ['--x'] },
      },
      /not a selected client/,
    ],
    [
      {
        ...personalRemoteSpec(),
        clients: ['claude'],
        client_args: { claude: ['\u0007bell'] },
      },
      /without control characters/,
    ],
    [
      {
        ...personalRemoteSpec(),
        clients: { claude: { args: [] }, 'x-args': { args: [] } },
      },
      /client must be one of/,
    ],
    [
      {
        ...personalRemoteSpec(),
        clients: { claude: { args: [], extra: 1 } },
      },
      /unexpected field\(s\) present/,
    ],
    [{ ...projectRemoteSpec(), verification: { description: 'x', read_only: false } }, /read_only must be literally true/],
    [{ ...projectRemoteSpec(), credential_refs: ['lowercase'] }, /credential names only/],
    [{ ...projectRemoteSpec(), workflows: [] }, /workflows must be a non-empty array/],
    [
      {
        ...projectRemoteSpec(),
        connection: {
          type: 'remote',
          url: 'https://docs.example.test/mcp',
          auth: { mechanism: 'oauth' },
        },
        auth: { mechanism: 'oauth' },
      },
      /not both/,
    ],
    [
      {
        ...projectRemoteSpec(),
        connection: { type: 'remote', auth: { mechanism: 'oauth' } },
      },
      /exactly one of 'url' or 'local_config_ref'/,
    ],
    [
      {
        ...projectRemoteSpec(),
        connection: {
          type: 'remote',
          url: 'https://docs.example.test/mcp',
          local_config_ref: 'x',
        },
      },
      /exactly one of 'url' or 'local_config_ref'/,
    ],
    [
      {
        ...projectRemoteSpec(),
        connection: { type: 'remote', local_config_ref: '/abs/path' },
      },
      /must be a non-empty machine-independent pointer/,
    ],
    [
      {
        ...projectRemoteSpec(),
        connection: { type: 'stdio', command_ref: '1bad' },
      },
      /command_ref must match/,
    ],
    [
      {
        ...personalRemoteSpec(),
        connection: { type: 'remote', url: 'ftp://mcp.paper.design' },
      },
      /must be an http or https URL/,
    ],
    [
      {
        ...personalRemoteSpec(),
        connection: { type: 'stdio', command: [] },
        clients: ['claude'],
      },
      /non-empty array/,
    ],
    [
      {
        ...personalRemoteSpec(),
        connection: { type: 'stdio', command: ['tool'], url: 'https://x.example.test' },
        clients: ['claude'],
      },
      /valid only for a project-layer spec/,
    ],
    [
      {
        ...personalRemoteSpec(),
        connection: { type: 'stdio', command: ['tool'], auth: { mechanism: 'oauth' } },
        clients: ['claude'],
      },
      /auth applies only to a remote connection/,
    ],
  ];
  for (const [spec, pattern] of cases) {
    throwsRefusal(() => buildMcpAdd({ root, spec, selections }), pattern);
  }
});

// --- Legacy schema v3 compatibility ----------------------------------------

test('legacy schema v3 selections keep version and catalog through an add', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const legacy = {
    version: 3,
    declined: {},
    personal: {},
    catalog: { polypane: { disposition: 'declined' } },
  };
  writeSelections(selectionsPath, legacy as never);
  const built = buildMcpAdd({
    root,
    spec: personalRemoteSpec(),
    selections: readSelections(selectionsPath),
  });
  const written = built.writeSelectionsDocument;
  assert.equal(written?.version, 3);
  assert.deepEqual(written?.catalog, { polypane: { disposition: 'declined' } });
  assert.equal(
    validator(JSON.parse(JSON.stringify(written))),
    true,
    JSON.stringify(validator.errors, null, 2),
  );
  applyMcpAdd(built, { root, selectionsPath });
  const applied = JSON.parse(readFileSync(selectionsPath, 'utf8')) as Record<string, unknown>;
  assert.equal(get(applied, 'version'), 3);
  assert.deepEqual(get(applied, 'catalog'), { polypane: { disposition: 'declined' } });
  assert.equal(validator(applied), true);
  // The diff only covers the added personal entry; the applied file above
  // proves the untouched legacy catalog section is preserved verbatim.
  const diff = JSON.stringify(get(get(built.preview, 'selections'), 'json_diff'));
  assert.ok(diff.includes('paper'));
  noLeak(get(built.preview, 'selections'), ['mcp.paper.design'], 'legacy preview');
});

// --- End-to-end handoff ----------------------------------------------------

test('end-to-end: project add flows into check, plan and apply for checkout clients', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const specPath = specFile(root, projectRemoteSpec({
    clients: ['claude', 'codex', 'opencode'],
  }));
  const [previewCode, previewOut] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', selectionsPath,
  ]);
  assert.equal(previewCode, 0);
  const digest = get(pyJsonLoads(previewOut), 'preview_digest') as string;
  const [code] = runCli([
    'add', '--root', root, '--spec', specPath,
    '--selections-file', selectionsPath,
    '--confirm', '--preview-digest', digest,
  ]);
  assert.equal(code, 0);
  assert.equal(existsSync(join(root, '.agents', 'mcp-requirements.json')), true);

  const report = mc.assess(root, { clients: ['claude', 'codex', 'opencode'] });
  const results = (get(report, 'results') as Iterable<Record<string, unknown>>);
  const docsResults = [...results].filter((entry) => get(entry, 'service') === 'docs-api');
  assert.equal(docsResults.length, 3);
  assert.ok(docsResults.every((entry) => get(entry, 'state') === 'proposed'));

  const plan = mc.buildPlan(
    root,
    { 'docs-api': { claude: 'docs-api', codex: 'docs-api', opencode: 'docs-api' } },
    { 'docs-api': { clients: ['claude', 'codex', 'opencode'] } },
    {},
  );
  const actions = [...(get(plan, 'actions') as Iterable<Record<string, unknown>>)]
    .filter((entry) => get(entry, 'service') === 'docs-api');
  assert.equal(actions.length, 3);
  assert.ok(actions.every((entry) => get(entry, 'action') === 'add'));

  set(plan, 'confirmed', true);
  const outcome = mc.apply(plan);
  const written = get(outcome, 'files_written') as string[];
  assert.ok(written.length > 0);
  const mcp = pyJsonLoads(readFileSync(join(root, '.mcp.json'), 'utf8'));
  assert.equal(
    get(get(get(mcp, 'mcpServers'), 'docs-api'), 'url'),
    'https://docs.example.test/mcp',
  );
});

test('end-to-end: personal add flows into check, plan and apply for checkout clients', () => {
  const dir = temp();
  const exe = makeExecutable(dir, 'polypane');
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const specPath = specFile(root, {
    version: 1,
    id: 'polypane',
    layer: 'personal',
    connection: { type: 'stdio', command: [exe, '--mcp'] },
    clients: ['claude'],
  });
  const [previewCode, previewOut] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', selectionsPath,
  ]);
  assert.equal(previewCode, 0);
  const digest = get(pyJsonLoads(previewOut), 'preview_digest') as string;
  const [code] = runCli([
    'add', '--root', root, '--spec', specPath,
    '--selections-file', selectionsPath,
    '--confirm', '--preview-digest', digest,
  ]);
  assert.equal(code, 0);

  // Personal generated files need the git-ignore boundary.
  spawnSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(
    join(root, '.gitignore'),
    '/.mcp.json\n/.claude/settings.local.json\n/.agents/mcp-personal.json\n',
  );

  const machineSelections = readSelections(selectionsPath);
  const report = mc.assess(root, {
    clients: ['claude'],
    machineSelections,
  });
  const results = [...(get(report, 'results') as Iterable<Record<string, unknown>>)]
    .filter((entry) => get(entry, 'service') === 'polypane');
  assert.equal(results.length, 1);
  assert.equal(get(results[0], 'state'), 'proposed');

  const plan = mc.buildPlan(
    root,
    { polypane: { claude: 'polypane' } },
    { polypane: { clients: ['claude'] } },
    { machineSelections },
  );
  const actions = [...(get(plan, 'actions') as Iterable<Record<string, unknown>>)]
    .filter((entry) => get(entry, 'service') === 'polypane');
  assert.equal(actions.length, 1);
  assert.equal(get(actions[0], 'action'), 'add');
  noLeak(actions, [exe], 'personal plan actions');

  set(plan, 'confirmed', true);
  const outcome = mc.apply(plan, undefined, { machineSelections });
  const written = get(outcome, 'files_written') as string[];
  assert.ok(written.includes('.mcp.json'));
  const mcp = pyJsonLoads(readFileSync(join(root, '.mcp.json'), 'utf8'));
  const entry = get(get(mcp, 'mcpServers'), 'polypane');
  assert.deepEqual(get(entry, 'command'), exe);
  assert.deepEqual(get(entry, 'args'), ['--mcp']);
});

test('end-to-end: personal t3 add flows into check and plan', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const built = buildMcpAdd({
    root,
    spec: personalRemoteSpec({
      id: 'paper-remote',
      clients: ['t3'],
    }),
    selections: emptySelections(),
  });
  applyMcpAdd(built, { root, selectionsPath });
  const steps = get(built.preview, 'next_steps') as string[];
  assert.ok(steps.some((step) => step.includes('--clients t3')));
  assert.ok(!steps.some((step) => step.includes('--clients claude')));

  const machineSelections = readSelections(selectionsPath);
  const t3State = {
    kind: 't3-mcp-state',
    version: 1,
    identity: {
      environment_id: 'env-1',
      environment_name: 'workstation',
      project_id: 'proj-1',
      checkout: root,
      environment_verified: true,
      project_registered: true,
    },
    access: { link: 'full-access', expires: '2099-01-01T00:00:00Z', caller: 'eligible' },
    scopes: {
      project: { servers: {} },
      environment: { servers: {} },
    },
  };
  const machine = { name: 'workstation', env: [], executables: [], local_config_refs: {} };
  const report = mc.assess(root, {
    clients: ['t3'],
    mapping: { 'paper-remote': { t3: 'paper' } },
    machine: machine as never,
    machineSelections,
    t3State,
    t3Inventory: { registrations: [] },
  });
  const results = [...(get(report, 'results') as Iterable<Record<string, unknown>>)]
    .filter((entry) => get(entry, 'service') === 'paper-remote');
  assert.equal(results.length, 1);

  const plan = mc.buildPlan(
    root,
    { 'paper-remote': { t3: 'paper' } },
    ['paper-remote'],
    {
      clients: ['t3'],
      machine: machine as never,
      machineSelections,
      t3State,
      t3Inventory: { registrations: [] },
    },
  );
  const actions = [...(get(plan, 'actions') as Iterable<Record<string, unknown>>)]
    .filter((entry) => get(entry, 'service') === 'paper-remote');
  assert.ok(actions.length > 0);
  noLeak(actions, ['mcp.paper.design'], 't3 plan actions');
});

// --- Retired subcommands ----------------------------------------------------

test('retired catalog and activate-catalog subcommands exit 2 invalid choice', () => {
  for (const command of ['catalog', 'activate-catalog']) {
    const [code, , err] = runCli([command, '--root', '.']);
    assert.equal(code, 2, command);
    assert.match(err, new RegExp(`invalid choice: '${command}'`));
    assert.match(err, /choose from check, plan, apply, harnesses, discover, adopt-manifest, add, t3-verify/);
  }
});

// --- Redaction helpers ------------------------------------------------------

test('redactSelections keeps declined and catalog entries verbatim', () => {
  const selections = {
    version: 3,
    declined: {
      'claude/private%20tools': { client: 'claude', name: 'private tools', disposition: 'ignore' },
    },
    personal: {
      tool: {
        type: 'stdio',
        command: ['/private/path/tool', '--token=SEEKRET'],
        clients: { claude: { args: ['--safe-flag', '/private/arg'] } },
      },
    },
    catalog: { polypane: { disposition: 'declined' } },
  } as never;
  const redacted = JSON.parse(JSON.stringify(redactSelections(selections)));
  assert.deepEqual(get(redacted, 'declined'), {
    'claude/private%20tools': { client: 'claude', name: 'private tools', disposition: 'ignore' },
  });
  assert.deepEqual(get(redacted, 'catalog'), { polypane: { disposition: 'declined' } });
  const personal = get(redacted, 'personal') as Record<string, unknown>;
  assert.deepEqual(get(get(personal, 'tool'), 'command'), ['<redacted-command>', '<redacted-arg>']);
  assert.deepEqual(get(get(get(personal, 'tool'), 'clients'), 'claude'), {
    args: ['--safe-flag', '<redacted-arg>'],
  });
});

// --- Review findings regressions -------------------------------------------

test('a selections symlink inside the checkout pointing outside is refused with zero writes', () => {
  const root = makeRoot();
  const realFile = join(temp(), 'real-selections.json');
  writeFileSync(realFile, JSON.stringify(emptySelections()));
  const link = join(root, 'linked-selections.json');
  symlinkSync(realFile, link);
  const specPath = specFile(root, personalRemoteSpec());
  const [code, , err] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', link,
  ]);
  assert.equal(code, 1);
  assert.match(err, /symbolic link|outside every checkout/);
  assert.ok(!err.includes(link) && !err.includes(realFile));
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(readFileSync(realFile, 'utf8'), JSON.stringify(emptySelections()));
});

test('a dangling selections symlink is refused on boundary, read and write', () => {
  const root = makeRoot();
  const link = join(dirname(root), 'dangling.json');
  symlinkSync(join(dirname(root), 'missing-target.json'), link);
  throwsRefusal(() => assertOutsideCheckout(root, link), /symbolic link/);
  throwsRefusal(() => readSelections(link), /symbolic link/);
  throwsRefusal(() => writeSelections(link, emptySelections()), /symbolic link/);
  assert.ok(lstatSync(link).isSymbolicLink());
});

test('local_config_ref refuses machine-specific values without echoing them', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const refSpec = (ref: unknown) =>
    projectRemoteSpec({
      connection: { type: 'remote', local_config_ref: ref },
    });
  const bad: Array<[string, string[]]> = [
    ['server.home.lan:8443 endpoint', ['server.home.lan', '8443']],
    ['endpoint at 10.0.0.8 in the lab', ['10.0.0.8']],
    ['see https://internal.example/mcp for details', ['https://internal.example']],
    ['profile on nas.ts.net profile', ['nas.ts.net']],
    ['details under /opt/secrets/conn.toml', ['/opt/secrets']],
    ['details under ~/Library/agent.toml', ['~/Library']],
    ['[fe80::1]:443 endpoint', ['fe80::1']],
    ['C:\\secrets\\conn.toml', ['C:\\secrets']],
    ['/abs/path', ['/abs/path']],
    ['~/path', ['~/path']],
  ];
  for (const [ref, sentinels] of bad) {
    const error = throwsRefusal(() =>
      buildMcpAdd({ root, spec: refSpec(ref), selections }),
    );
    for (const sentinel of sentinels) {
      assert.ok(!error.message.includes(sentinel), `echoed ${sentinel}`);
    }
  }
  // Descriptive machine-independent pointers stay valid.
  const ok = buildMcpAdd({
    root,
    spec: refSpec(
      'machine-local profile $XDG_CONFIG_HOME/agent-workflows/memory-connection.toml (endpoint and bearer-token env-var name)',
    ),
    selections,
  });
  assert.equal(ok.writesManifest, true);
});

test('an existing manifest entry with private values never leaks into previews, diffs or apply output', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const secretUrl = 'https://nas.tailnet-abc.ts.net:8443/secret/path';
  const secretRef = 'details under /opt/secrets/conn.toml';
  const sentinels = ['tailnet-abc', 'nas.tailnet', '/secret/path', '/opt/secrets'];
  const manifestPath = join(root, '.agents', 'mcp-requirements.json');
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, JSON.stringify({
    version: 1,
    services: [
      {
        id: 'legacy-private',
        purpose: 'legacy',
        required: false,
        workflows: ['*'],
        guidance: ['AGENTS.md'],
        connection: { type: 'remote', url: secretUrl },
        verification: { description: 'x', read_only: true },
      },
      {
        id: 'legacy-ref',
        purpose: 'legacy ref',
        required: false,
        workflows: ['*'],
        guidance: ['AGENTS.md'],
        connection: { type: 'remote', local_config_ref: secretRef },
        verification: { description: 'x', read_only: true },
      },
    ],
  }, null, 2));

  // Project preview: redacted document, diff carries only the new entry.
  const specPath = specFile(root, projectRemoteSpec({ id: 'docs-api-two' }));
  const [prevCode, prevOut, prevErr] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', selectionsPath,
  ]);
  assert.equal(prevCode, 0, prevErr);
  const preview = pyJsonLoads(prevOut);
  noLeak(preview, sentinels, 'project preview');
  const manifestView = get(preview, 'manifest');
  const diff = get(manifestView, 'json_diff') as Record<string, unknown>[];
  assert.deepEqual(diff.map((op) => get(op, 'path')), ['/services/2']);

  // Personal preview: existing manifest is never echoed at all.
  const personalSpecPath = specFile(root, personalRemoteSpec());
  const [pCode, pOut, pErr] = runCli([
    'add', '--root', root, '--spec', personalSpecPath, '--selections-file', selectionsPath,
  ]);
  assert.equal(pCode, 0, pErr);
  const pPreview = pyJsonLoads(pOut);
  assert.equal(get(get(pPreview, 'manifest'), 'document'), null);
  assert.deepEqual(get(get(pPreview, 'manifest'), 'json_diff'), []);
  noLeak(pPreview, sentinels, 'personal preview');

  // Apply output stays clean and the on-disk entry is preserved verbatim.
  const digest = get(preview, 'preview_digest') as string;
  const [okCode, okOut] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', selectionsPath,
    '--confirm', '--preview-digest', digest,
  ]);
  assert.equal(okCode, 0, okOut);
  noLeak(pyJsonLoads(okOut), sentinels, 'apply outcome');
  const doc = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  const services = doc.services as Record<string, unknown>[];
  assert.equal(services.length, 3);
  assert.equal((services[0].connection as Record<string, unknown>).url, secretUrl);
  assert.equal((services[1].connection as Record<string, unknown>).local_config_ref, secretRef);
});

test('a held add or manifest lock refuses the confirm cleanly and keeps the lock', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  writeSelections(selectionsPath, emptySelections());

  // Selections lock held by "another" run: refused, preserved.
  const selectionsLock = `${resolve(selectionsPath)}.lock`;
  mkdirSync(selectionsLock);
  throwsRefusal(
    () => withAddLocks(root, selectionsPath, () => 'never'),
    /another mcp_configure add or adoption confirmation is in progress/,
  );
  assert.ok(existsSync(selectionsLock));
  rmdirSync(selectionsLock);

  // Manifest lock held: refused, preserved — even across different --selections-file paths.
  const manifestLock = manifestLockPath(root);
  mkdirSync(dirname(manifestLock), { recursive: true });
  mkdirSync(manifestLock);
  const otherSelectionsPath = join(temp(), 'other-selections.json');
  throwsRefusal(
    () => withAddLocks(root, otherSelectionsPath, () => 'never'),
    /in progress/,
  );
  assert.ok(existsSync(manifestLock));
  rmdirSync(manifestLock);
});

test('a racing confirm holds the selections lock and refuses with zero writes', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const specPath = specFile(root, personalRemoteSpec());
  const [prevCode, prevOut] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', selectionsPath,
  ]);
  assert.equal(prevCode, 0);
  const digest = get(pyJsonLoads(prevOut), 'preview_digest') as string;
  const lock = `${resolve(selectionsPath)}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  mkdirSync(lock);
  const [code, , err] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', selectionsPath,
    '--confirm', '--preview-digest', digest,
  ]);
  assert.equal(code, 1);
  assert.match(err, /in progress/);
  assert.ok(existsSync(lock));
  assert.equal(existsSync(selectionsPath), false);
  assert.equal(existsSync(join(root, '.agents', 'mcp-requirements.json')), false);
  rmdirSync(lock);
});

test('a second add of the same service id after preview refuses with zero writes', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const selections = emptySelections();
  const project = buildMcpAdd({
    root,
    spec: projectRemoteSpec({ id: 'racy' }),
    selections,
  });
  const personal = buildMcpAdd({
    root,
    spec: { ...personalRemoteSpec(), id: 'racy' },
    selections,
  });
  applyMcpAdd(project, { root, selectionsPath });
  throwsRefusal(
    () => applyMcpAdd(personal, { root, selectionsPath }),
    /manifest changed since preview|already declared/,
  );
  assert.equal(existsSync(selectionsPath), false);
});

test('unexpected field keys and invalid version values refuse without echoing sentinels', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const keyError = throwsRefusal(
    () =>
      buildMcpAdd({
        root,
        spec: projectRemoteSpec({ 'api_key=SECRET-XYZ': 'value' }),
        selections,
      }),
    /unexpected field\(s\) present/,
  );
  assert.ok(!keyError.message.includes('SECRET-XYZ'));
  const versionError = throwsRefusal(
    () =>
      buildMcpAdd({
        root,
        spec: { ...projectRemoteSpec(), version: 'SECRET-VERSION-9' },
        selections,
      }),
    /unsupported version/,
  );
  assert.ok(!versionError.message.includes('SECRET-VERSION-9'));
});

test('a custom selections file carries the redacted --machine-selections flag into next_steps', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const specPath = specFile(root, personalRemoteSpec({ clients: ['claude', 't3'] }));
  const [code, out, err] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', selectionsPath,
  ]);
  assert.equal(code, 0, err);
  const steps = get(pyJsonLoads(out), 'next_steps') as string[];
  const flagged = steps.filter((step) =>
    step.includes('--machine-selections SELECTIONS_JSON'),
  );
  assert.ok(flagged.length >= 5, JSON.stringify(steps));
  assert.ok(steps.every((step) => !step.includes(selectionsPath)));

  const built = buildMcpAdd({
    root,
    spec: personalRemoteSpec(),
    selections: emptySelections(),
    customSelectionsFile: false,
  });
  const plainSteps = get(built.preview, 'next_steps') as string[];
  assert.ok(plainSteps.every((step) => !step.includes('--machine-selections')));
});

test('a project service using command_ref or local_config_ref marks check, plan and apply with --machine', () => {
  const root = makeRoot();
  const selections = emptySelections();
  for (const spec of [
    {
      ...projectRemoteSpec({ id: 'lint-local' }),
      connection: { type: 'stdio' },
    },
    projectRemoteSpec({
      id: 'local-endpoint',
      connection: { type: 'remote', local_config_ref: 'local-mcp-endpoint' },
    }),
  ]) {
    const built = buildMcpAdd({ root, spec, selections });
    const steps = get(built.preview, 'next_steps') as string[];
    const check = steps.find((step) => step.includes(' check ')) as string;
    const plan = steps.find((step) => step.includes(' plan ')) as string;
    const apply = steps.find((step) => step.includes(' apply ')) as string;
    assert.ok(check.includes('[--machine MACHINE_JSON]'));
    assert.ok(plan.includes('[--machine MACHINE_JSON]'));
    assert.ok(apply.includes('[--machine MACHINE_JSON]'));
  }

  const remote = buildMcpAdd({ root, spec: projectRemoteSpec(), selections });
  const remoteSteps = get(remote.preview, 'next_steps') as string[];
  assert.ok(remoteSteps.every((step) => !step.includes('MACHINE_JSON')));
});

test('service id constructor adds cleanly and refuses as a duplicate', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const spec = personalRemoteSpec({ id: 'constructor' });
  const first = buildMcpAdd({ root, spec, selections: emptySelections() });
  applyMcpAdd(first, { root, selectionsPath });
  const written = readSelections(selectionsPath);
  assert.equal(get(written.personal['constructor'], 'type'), 'remote');
  throwsRefusal(
    () =>
      buildMcpAdd({
        root,
        spec,
        selections: readSelections(selectionsPath),
      }),
    /already present in the machine-local personal selections/,
  );
});

test('guidance symlinks: intra-repo links resolve, checkout-escaping links are skipped or refused', () => {
  const outsideDoc = join(temp(), 'outside-doc.md');
  writeFileSync(outsideDoc, '# outside\n');
  const root = makeRoot({ 'README.md': '# readme\n' });
  mkdirSync(join(root, '.agent-workflows', 'docs'), { recursive: true });
  writeFileSync(join(root, '.agent-workflows', 'docs', 'internal.md'), '# internal\n');
  symlinkSync(outsideDoc, join(root, 'AGENTS.md'));
  symlinkSync(
    join('.agent-workflows', 'docs', 'internal.md'),
    join(root, 'docs-internal.md'),
  );

  const resolved = resolveDefaultGuidance(root, 'docs-api', []);
  assert.deepEqual(resolved.guidance, ['README.md']);

  const built = buildMcpAdd({
    root,
    spec: projectRemoteSpec({ guidance: ['docs-internal.md'] }),
    selections: emptySelections(),
  });
  const service = get(built.preview, 'service') as Record<string, unknown>;
  assert.deepEqual(service.guidance, ['docs-internal.md']);
  assert.equal(service.guidance_source, 'explicit');

  throwsRefusal(
    () =>
      buildMcpAdd({
        root,
        spec: projectRemoteSpec({ guidance: ['AGENTS.md'] }),
        selections: emptySelections(),
      }),
    /inside the checkout/,
  );
});

// --- Re-review 2 security regressions ------------------------------------

test('a directory symlink cannot smuggle .. back inside the checkout', () => {
  const root = makeRoot();
  mkdirSync(join(root, 'subdir'), { recursive: true });
  const outside = join(temp(), 'outside');
  mkdirSync(outside, { recursive: true });
  symlinkSync(join(root, 'subdir'), join(outside, 'dir'), 'dir');
  // Lexically /outside/dir/../evil.json sits outside the checkout; physically
  // dir resolves to /repo/subdir first, so .. lands back inside /repo.
  // (path.join would collapse the .. lexically — keep the raw spelling.)
  const smuggled = `${outside}/dir/../evil.json`;
  throwsRefusal(
    () => assertOutsideCheckout(root, smuggled),
    /outside every checkout/,
  );
  // Reads and writes must pass through the boundary before touching disk.
  throwsRefusal(
    () => readSelections(assertOutsideCheckout(root, smuggled)),
    /outside every checkout/,
  );
  throwsRefusal(
    () => writeSelections(assertOutsideCheckout(root, smuggled), emptySelections()),
    /outside every checkout/,
  );
  const specPath = specFile(root, personalRemoteSpec());
  const [code, , err] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', smuggled,
  ]);
  assert.equal(code, 1);
  assert.match(err, /outside every checkout/);
  assert.equal(existsSync(join(root, 'evil.json')), false);
  assert.equal(existsSync(join(outside, 'evil.json')), false);
  assert.equal(existsSync(join(root, '.agents', 'mcp-requirements.json')), false);
});

test('local_config_ref refuses punctuation-delimited paths and host:port endpoints', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const refSpec = (ref: string) =>
    projectRemoteSpec({ connection: { type: 'remote', local_config_ref: ref } });
  const bad: Array<[string, string[]]> = [
    ['`/Users/alice/secret.toml`', ['/Users/alice', 'secret.toml']],
    ['[/etc/secret]', ['/etc/secret']],
    ['(~/secret)', ['~/secret']],
    ['`~/secret`', ['~/secret']],
    ['`nas:8443`', ['nas:8443']],
    ['(host:8443)', ['host:8443']],
    ['[host:8443]', ['host:8443']],
    ['host:8443/mcp', ['host:8443']],
  ];
  for (const [ref, sentinels] of bad) {
    const error = throwsRefusal(() =>
      buildMcpAdd({ root, spec: refSpec(ref), selections }),
    );
    noLeak(error.message, sentinels, `local_config_ref ${ref}`);
  }
  for (const ref of [
    '$XDG_CONFIG_HOME/agent-workflows/memory-connection.toml',
    '${XDG_CONFIG_HOME}/cfg.toml',
    'read/write',
  ]) {
    assert.equal(
      buildMcpAdd({ root, spec: refSpec(ref), selections }).writesManifest,
      true,
      ref,
    );
  }
});

test('personal remote URLs refuse literal credentials in query and fragment without echoing', () => {
  const root = makeRoot();
  const selections = emptySelections();
  for (const url of [
    'https://mcp.example.test/mcp?api_key=SEEKRET',
    'https://mcp.example.test/mcp?token=SEEKRET',
    'https://mcp.example.test/mcp#access_token=SEEKRET',
    'https://mcp.example.test/mcp?mode=readonly&key=sk-abc123xyz9',
  ]) {
    const error = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: personalRemoteSpec({
            connection: { type: 'remote', url },
          }),
          selections,
        }),
      /literal credentials/,
    );
    noLeak(error.message, ['SEEKRET', 'sk-abc123xyz9'], url);
  }
  // Ordinary parameters keep the redacted note rather than a refusal.
  const ok = buildMcpAdd({
    root,
    spec: personalRemoteSpec({
      connection: {
        type: 'remote',
        url: 'https://mcp.example.test/mcp?mode=readonly#panel',
      },
    }),
    selections,
  });
  const notes = (get(ok.preview, 'notes') as string[]).join('\n');
  assert.ok(notes.includes('query string'));
  assert.ok(notes.includes('fragment'));
});

test('personal stdio commands and client args refuse literal credentials without echoing', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const specFor = (
    command: string[],
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    version: 1,
    id: 'tool-mcp',
    layer: 'personal',
    connection: { type: 'stdio', command },
    clients: ['claude'],
    ...extra,
  });
  for (const command of [
    ['tool', '--token=SEEKRET'],
    ['tool', '--api-key', 'SEEKRET'],
    ['tool', '--header', 'Authorization: Bearer SEEKRET'],
    ['tool', '-H', 'x-api-key: SEEKRET'],
    ['tool', '--header=Authorization: Bearer SEEKRET'],
    ['tool', 'Authorization: Bearer SEEKRET'],
    ['tool', 'MY_TOOL_TOKEN=SEEKRET'],
    ['tool', 'ghp_abcdefghij123'],
  ]) {
    const error = throwsRefusal(
      () => buildMcpAdd({ root, spec: specFor(command), selections }),
      /literal credentials/,
    );
    noLeak(error.message, ['SEEKRET', 'ghp_abcdefghij123'], command.join(' '));
  }
  for (const spec of [
    specFor(['tool'], { client_args: { claude: ['--secret=SEEKRET'] } }),
    specFor(['tool'], { clients: { claude: { args: ['--secret=SEEKRET'] } } }),
    specFor(['tool'], { client_args: { claude: ['--token', 'SEEKRET'] } }),
    specFor(['tool'], {
      client_args: { claude: ['--header', 'Authorization: Bearer SEEKRET'] },
    }),
  ]) {
    const error = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections }),
      /literal credentials/,
    );
    assert.ok(!error.message.includes('SEEKRET'));
  }
  // Legitimate flags and values keep working.
  const ok = buildMcpAdd({
    root,
    spec: specFor(['npx', '-y', '@playwright/mcp', '--mcp', '--port=3000'], {
      client_args: { claude: ['--client=claude-code', '--profile=personal-work'] },
    }),
    selections,
  });
  assert.equal(ok.writesSelections, true);
});

test('a held manifest lock refuses both add and adopt-manifest confirms with zero writes', () => {
  const root = makeRoot({ '.agent-workflows/docs/claude.md': '# claude\n' });
  const base = dirname(root);
  const selectionsPath = join(base, 'mcp-selections.json');
  writeSelections(selectionsPath, emptySelections());
  const specPath = specFile(root, personalRemoteSpec());
  const [previewCode, previewOut, previewErr] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', selectionsPath,
  ]);
  assert.equal(previewCode, 0, previewErr);
  const addDigest = get(pyJsonLoads(previewOut), 'preview_digest') as string;

  const inventoryPath = join(base, 'inventory.json');
  const decisionsPath = join(base, 'decisions.json');
  writeFileSync(inventoryPath, JSON.stringify({
    kind: 'mcp-discovery',
    version: 1,
    clients: ['claude', 'codex', 'opencode', 'antigravity'],
    harness_detection: {},
    sources: [],
    registrations: [{
      name: 'private_service',
      client: 'claude',
      scope: 'project',
      source: 'source-remote',
      transport: 'remote',
      disabled: null,
      inspection: 'ok',
      endpoint: {
        scheme: 'https', host: null, host_class: 'private', port: null,
        host_redacted: true, userinfo_redacted: false, path_redacted: true,
        query_redacted: false, fragment_redacted: false,
      },
      command: null,
      env_names: [],
      env_refs: [],
      credential_names: [],
      header_names: [],
      literal_values: 0,
      shadowed: false,
      shadowing: { state: 'none', group: ['project'] },
      notes: [],
    }],
    machine: {
      name: 'synthetic-machine',
      env: [],
      executables: [],
      local_config_refs: {},
      registrations: {},
    },
    notes: [],
  }));
  writeFileSync(decisionsPath, JSON.stringify({
    version: 1,
    adopt: [{ key: selectionKey('claude', 'private_service'), machine_local: true }],
    declined: [],
  }));
  const adoptArgv = [
    'adopt-manifest', '--root', root,
    '--inventory', inventoryPath, '--decisions', decisionsPath,
    '--selections-file', selectionsPath,
  ];
  const [adoptPreviewCode, adoptPreviewOut, adoptPreviewErr] = runCli(adoptArgv);
  assert.equal(adoptPreviewCode, 0, adoptPreviewErr);
  const adoptPreview = pyJsonLoads(adoptPreviewOut);
  const adoptDigest = get(adoptPreview, 'preview_digest') as string;
  // Manifest-only adoption: manifest diff present, selections diff empty.
  assert.notDeepEqual(get(get(adoptPreview, 'manifest'), 'json_diff'), []);
  assert.deepEqual(get(get(adoptPreview, 'selections'), 'json_diff'), []);

  const lock = manifestLockPath(root);
  mkdirSync(dirname(lock), { recursive: true });
  mkdirSync(lock);
  try {
    const [addCode, , addErr] = runCli([
      'add', '--root', root, '--spec', specPath,
      '--selections-file', selectionsPath,
      '--confirm', '--preview-digest', addDigest,
    ]);
    assert.equal(addCode, 1);
    assert.match(addErr, /in progress/);
    const [adoptCode, , adoptErr] = runCli([
      ...adoptArgv,
      '--confirm', '--preview-digest', adoptDigest,
    ]);
    assert.equal(adoptCode, 1);
    assert.match(adoptErr, /in progress/);
    // The held lock survives both refusals.
    assert.equal(existsSync(lock), true);
  } finally {
    rmdirSync(lock);
  }
  assert.equal(existsSync(join(root, '.agents', 'mcp-requirements.json')), false);
  assert.deepEqual(readSelections(selectionsPath), emptySelections());
});

test('add spec read and parse errors never echo the spec path or contents', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const privateDir = join(temp(), 'secret', 'path');
  const missing = join(privateDir, 'missing.json');
  const [missingCode, , missingErr] = runCli([
    'add', '--root', root, '--spec', missing, '--selections-file', selectionsPath,
  ]);
  assert.equal(missingCode, 1);
  assert.match(missingErr, /cannot read the add spec file/);
  assert.ok(!missingErr.includes(privateDir));
  assert.ok(!missingErr.includes(missing));

  mkdirSync(privateDir, { recursive: true });
  const bad = join(privateDir, 'bad.json');
  writeFileSync(bad, '{ not json\n');
  const [badCode, , badErr] = runCli([
    'add', '--root', root, '--spec', bad, '--selections-file', selectionsPath,
  ]);
  assert.equal(badCode, 1);
  assert.match(badErr, /not valid JSON/);
  assert.ok(!badErr.includes(privateDir));
  assert.ok(!badErr.includes(bad));
});

test('a malformed existing manifest carrying a credential URL refuses without echoing it', () => {
  const root = makeRoot();
  mkdirSync(join(root, '.agents'), { recursive: true });
  writeFileSync(
    join(root, '.agents', 'mcp-requirements.json'),
    '{"url": "https://private.example/mcp?token=SEEKRET-999", oops\n',
  );
  const specPath = specFile(root, projectRemoteSpec());
  const selectionsPath = selectionsPathFor(root);
  const [code, out, err] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', selectionsPath,
  ]);
  assert.equal(code, 1);
  assert.match(err, /invalid or unreadable/);
  assert.ok(!`${out}${err}`.includes('SEEKRET-999'));
  assert.ok(!`${out}${err}`.includes('private.example'));
});

test('project remote URL paths and local_config_ref refuse literal credentials without echo', () => {
  const root = makeRoot();
  const selections = emptySelections();

  for (const [url, sentinels] of [
    ['https://api.example.test/mcp/token/SEEKRET-999', ['SEEKRET-999']],
    ['https://api.example.test/mcp/sk-test1234567890', ['sk-test1234567890']],
    ['https://api.example.test/mcp/token=SEEKRET-999', ['SEEKRET-999']],
    ['https://api.example.test/mcp/api-key:SEEKRET-999', ['SEEKRET-999']],
  ] as Array<[string, string[]]>) {
    const error = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: projectRemoteSpec({ connection: { type: 'remote', url } }),
          selections,
        }),
      /embed credentials in its path/,
    );
    for (const s of sentinels) assert.ok(!error.message.includes(s));
  }

  for (const [ref, sentinels] of [
    ['profile token=SEEKRET-999', ['SEEKRET-999']],
    ['profile api_key: SEEKRET-999', ['SEEKRET-999']],
    ['Authorization: Bearer SEEKRET-999', ['SEEKRET-999']],
    ['profile Bearer SEEKRET-999', ['SEEKRET-999']],
    ['profile sk-test1234567890', ['sk-test1234567890']],
  ] as Array<[string, string[]]>) {
    const error = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: projectRemoteSpec({
            connection: { type: 'remote', local_config_ref: ref },
          }),
          selections,
        }),
      /literal credential/,
    );
    for (const s of sentinels) assert.ok(!error.message.includes(s));
  }

  // Valid descriptive local_config_ref remains accepted.
  const ok = buildMcpAdd({
    root,
    spec: projectRemoteSpec({
      id: 'basic-memory',
      connection: {
        type: 'remote',
        local_config_ref:
          'machine-local profile $XDG_CONFIG_HOME/agent-workflows/memory-connection.toml (endpoint and bearer-token env-var name)',
      },
    }),
    selections,
  });
  assert.equal(get(get(ok.preview, 'service'), 'id'), 'basic-memory');
});

test('personal URL paths, bare TOKEN=val and --auth val refuse without echo', () => {
  const dir = temp();
  const exe = makeExecutable(dir, 'tool');
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const selections = emptySelections();

  for (const url of [
    'https://private.example.test/mcp/token/SEEKRET-999',
    'https://private.example.test/mcp/sk-test1234567890',
    'https://private.example.test/mcp/token=SEEKRET-999',
  ]) {
    const error = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: personalRemoteSpec({ connection: { type: 'remote', url } }),
          selections,
        }),
      /embed credentials in its path/,
    );
    assert.ok(!error.message.includes('SEEKRET-999'));
    assert.ok(!error.message.includes('sk-test1234567890'));
  }

  // Harmless non-credential query values such as ?topic=auth remain allowed.
  const harmless = buildMcpAdd({
    root,
    spec: personalRemoteSpec({
      connection: { type: 'remote', url: 'https://private.example.test/mcp?topic=auth' },
    }),
    selections,
  });
  assert.equal(get(get(harmless.preview, 'service'), 'id'), 'paper-remote');

  for (const spec of [
    {
      version: 1,
      id: 'tool-env',
      layer: 'personal',
      connection: { type: 'stdio', command: [exe, 'TOKEN=SEEKRET-999'] },
      clients: ['claude'],
    },
    {
      version: 1,
      id: 'tool-auth-a',
      layer: 'personal',
      connection: { type: 'stdio', command: [exe, '--mcp'] },
      clients: ['claude'],
      client_args: { claude: ['--auth', 'SEEKRET-999'] },
    },
    {
      version: 1,
      id: 'tool-auth-b',
      layer: 'personal',
      connection: { type: 'stdio', command: [exe, '--mcp'] },
      clients: { claude: { args: ['--auth', 'SEEKRET-999'] } },
    },
  ]) {
    const error = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections }),
      /literal credentials/,
    );
    assert.ok(!error.message.includes('SEEKRET-999'));
  }
  assert.equal(existsSync(selectionsPath), false);
});

test('selections file inside a sibling Git worktree is refused with zero writes', () => {
  const root = makeRoot();
  const base = temp();
  const mainRepo = join(base, 'main-repo');
  mkdirSync(mainRepo, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: mainRepo }).status, 0);
  writeFileSync(join(mainRepo, 'README.md'), 'hi\n');
  assert.equal(spawnSync('git', ['add', 'README.md'], { cwd: mainRepo }).status, 0);
  assert.equal(
    spawnSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init'],
      { cwd: mainRepo },
    ).status,
    0,
  );
  const siblingWorktree = join(base, 'sibling-wt');
  assert.equal(
    spawnSync('git', ['worktree', 'add', '-q', siblingWorktree], { cwd: mainRepo }).status,
    0,
  );

  const inSibling = join(siblingWorktree, '.agents', 'mcp-selections.json');
  const specPath = specFile(root, personalRemoteSpec());
  const [code, out, err] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', inSibling,
  ]);
  assert.equal(code, 1);
  assert.match(err, /Git checkout or worktree/);
  assert.ok(!`${out}${err}`.includes(siblingWorktree));
  assert.equal(existsSync(inSibling), false);
});

test('an unreadable existing manifest refuses without echoing its absolute path', () => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return;
  const root = makeRoot();
  const manifestPath = join(root, '.agents', 'mcp-requirements.json');
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, '{"version": 1, "services": []}\n');
  chmodSync(manifestPath, 0o000);
  try {
    const specPath = specFile(root, projectRemoteSpec());
    const selectionsPath = selectionsPathFor(root);
    const [code, out, err] = runCli([
      'add', '--root', root, '--spec', specPath, '--selections-file', selectionsPath,
    ]);
    assert.equal(code, 1);
    assert.match(err, /invalid or unreadable/);
    assert.ok(!`${out}${err}`.includes(root));
    assert.ok(!`${out}${err}`.includes(manifestPath));
  } finally {
    chmodSync(manifestPath, 0o644);
  }
});

test('project prose, quoted credentials, paths and token-shaped command_ref refuse without echo', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const sentinels = [
    'SEEKRET-999',
    'sk-secret123456',
    'ghp_1234567890abcdef',
    'glpat-1234567890abcdef',
    'AKIAIOSFODNN7EXAMPLE',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
    '/usr/local/bin/tool-mcp',
    '/opt/bin/check-mcp',
    '~/private/token.txt',
  ];

  const badSpecs: Array<[Record<string, unknown>, RegExp]> = [
    [
      projectRemoteSpec({
        connection: { type: 'remote', local_config_ref: 'profile with `sk-secret123456`' },
      }),
      /local_config_ref/,
    ],
    [
      projectRemoteSpec({
        connection: { type: 'remote', local_config_ref: 'profile with "ghp_1234567890abcdef"' },
      }),
      /local_config_ref/,
    ],
    [
      projectRemoteSpec({
        connection: { type: 'remote', local_config_ref: 'profile with `Bearer SEEKRET-999`' },
      }),
      /local_config_ref/,
    ],
    [
      projectRemoteSpec({
        connection: {
          type: 'remote',
          local_config_ref: "profile with 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig'",
        },
      }),
      /local_config_ref/,
    ],
    [
      projectRemoteSpec({
        connection: { type: 'remote', local_config_ref: 'profile with `token`: `SEEKRET-999`' },
      }),
      /local_config_ref/,
    ],
    [
      projectRemoteSpec({ purpose: 'Query internal API with Bearer SEEKRET-999' }),
      /purpose must not contain/,
    ],
    [
      projectRemoteSpec({ purpose: 'Search via `sk-secret123456`' }),
      /purpose must not contain/,
    ],
    [
      projectRemoteSpec({ purpose: 'Run /usr/local/bin/tool-mcp locally' }),
      /purpose must not contain/,
    ],
    [
      projectRemoteSpec({ purpose: 'Read ~/private/token.txt on login' }),
      /purpose must not contain/,
    ],
    [
      projectRemoteSpec({ verification: '/usr/local/bin/tool-mcp --version' }),
      /verification must not contain/,
    ],
    [
      projectRemoteSpec({
        verification: { description: 'Run `/opt/bin/check-mcp` read-only', read_only: true },
      }),
      /verification\.description must not contain/,
    ],
    [
      projectRemoteSpec({
        verification: { description: 'Probe using Bearer SEEKRET-999', read_only: true },
      }),
      /verification\.description must not contain/,
    ],
  ];

  for (const ref of [
    'sk-secret123456',
    'ghp_1234567890abcdef',
    'glpat-1234567890abcdef',
    'AKIAIOSFODNN7EXAMPLE',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
  ]) {
    badSpecs.push([
      projectRemoteSpec({
        id: 'local-tool',
        connection: { type: 'stdio', command_ref: ref },
      }),
      /command_ref/,
    ]);
  }

  for (const [spec, pattern] of badSpecs) {
    const error = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections }),
      pattern,
    );
    for (const s of sentinels) assert.ok(!error.message.includes(s));
  }

  // Legitimate project prose with "bearer authentication" and valid refs remains accepted.
  const ok = buildMcpAdd({
    root,
    spec: projectRemoteSpec({
      id: 'local-tool',
      purpose: 'Team docs search using bearer authentication.',
      verification: {
        description: 'Inspect status read/write free through client.',
        read_only: true,
      },
      connection: { type: 'stdio', command_ref: 'MCP_COMMAND_LINT' },
    }),
    selections,
  });
  assert.equal(get(get(ok.preview, 'service'), 'id'), 'local-tool');

  // Existing hand-authored manifest with unsafe prose/command_ref stays redacted in preview.
  mkdirSync(join(root, '.agents'), { recursive: true });
  writeFileSync(
    join(root, '.agents', 'mcp-requirements.json'),
    `${JSON.stringify(
      {
        version: 1,
        services: [
          {
            id: 'legacy-bad',
            purpose: 'Bearer SEEKRET-999',
            required: false,
            workflows: ['*'],
            guidance: ['AGENTS.md'],
            connection: { type: 'stdio', command_ref: 'sk-secret123456' },
            verification: { description: 'Run /opt/bin/check-mcp', read_only: true },
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
  const appended = buildMcpAdd({
    root,
    spec: projectRemoteSpec({ id: 'fresh-docs' }),
    selections,
  });
  noLeak(appended.preview, ['SEEKRET-999', 'sk-secret123456', '/opt/bin/check-mcp'], 'preview');
  const writeServices = get(appended.writeManifestDocument, 'services') as Array<Record<string, unknown>>;
  assert.equal(writeServices[0].purpose, 'Bearer SEEKRET-999');
});

test('URL dot segments and credential paths refuse while ordinary HTTPS routes pass', () => {
  const root = makeRoot();
  const selections = emptySelections();

  for (const [url, pattern] of [
    ['https://api.example.test/token/SEEKRET-999/../../mcp', /embed credentials in its path/],
    ['https://api.example.test/v1/sk-secret123456/../../mcp', /embed credentials in its path/],
    ['https://api.example.test/v1/../mcp', /canonical path without/],
    ['https://api.example.test/%2e%2e/mcp', /canonical path without/],
    ['https://mcp.example.com/auth/SEEKRET-999', /embed credentials in its path/],
    ['https://mcp.example.com/auth/secret123', /embed credentials in its path/],
  ] as const) {
    const error = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: projectRemoteSpec({ connection: { type: 'remote', url } }),
          selections,
        }),
      pattern,
    );
    assert.ok(!error.message.includes('SEEKRET-999'));
    assert.ok(!error.message.includes('sk-secret123456'));
  }

  for (const url of [
    'https://private.example.test/token/SEEKRET-999/../../mcp',
    'http://127.0.0.1:8080/mcp/../admin',
  ]) {
    const error = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: personalRemoteSpec({ connection: { type: 'remote', url } }),
          selections,
        }),
    );
    assert.ok(!error.message.includes('SEEKRET-999'));
  }

  for (const url of [
    'https://mcp.example.com/auth/mcp',
    'https://mcp.example.com/auth/v1/mcp',
    'https://mcp.example.com/auth/sse',
    'https://mcp.example.com/session/mcp',
    'https://mcp.example.com/token/refresh',
  ]) {
    const proj = buildMcpAdd({
      root,
      spec: projectRemoteSpec({ connection: { type: 'remote', url } }),
      selections,
    });
    assert.equal(get(get(get(proj.preview, 'service'), 'connection'), 'url'), url);
    const pers = buildMcpAdd({
      root,
      spec: personalRemoteSpec({ connection: { type: 'remote', url } }),
      selections,
    });
    assert.equal(get(get(pers.preview, 'service'), 'id'), 'paper-remote');
  }
});

test('personal stdio effective argv and URL-valued args refuse split and query credentials', () => {
  const dir = temp();
  const exe = makeExecutable(dir, 'tool');
  const root = makeRoot();
  const selections = emptySelections();
  const sentinels = ['opaque-secret', 'SEEKRET-999'];

  const badSpecs: Record<string, unknown>[] = [
    {
      version: 1,
      id: 'split-auth-a',
      layer: 'personal',
      connection: { type: 'stdio', command: [exe, '--auth'] },
      clients: ['claude'],
      client_args: { claude: ['opaque-secret'] },
    },
    {
      version: 1,
      id: 'split-auth-b',
      layer: 'personal',
      connection: { type: 'stdio', command: [exe, '--auth'] },
      clients: { claude: { args: ['opaque-secret'] } },
    },
    {
      version: 1,
      id: 'split-header',
      layer: 'personal',
      connection: { type: 'stdio', command: [exe, '-H'] },
      clients: ['claude'],
      client_args: { claude: ['Authorization: Bearer SEEKRET-999'] },
    },
    {
      version: 1,
      id: 'dangling-token',
      layer: 'personal',
      connection: { type: 'stdio', command: [exe, '--token'] },
      clients: ['claude'],
    },
    {
      version: 1,
      id: 'url-arg-cmd',
      layer: 'personal',
      connection: {
        type: 'stdio',
        command: [exe, 'https://api.example.test/mcp?token=SEEKRET-999'],
      },
      clients: ['claude'],
    },
    {
      version: 1,
      id: 'url-arg-flag-a',
      layer: 'personal',
      connection: { type: 'stdio', command: [exe, '--mcp'] },
      clients: ['claude'],
      client_args: {
        claude: ['--endpoint=https://api.example.test/mcp?api_key=SEEKRET-999'],
      },
    },
    {
      version: 1,
      id: 'url-arg-userinfo-b',
      layer: 'personal',
      connection: { type: 'stdio', command: [exe, '--mcp'] },
      clients: {
        claude: { args: ['--url', 'https://user:SEEKRET-999@api.example.test/mcp'] },
      },
    },
    {
      version: 1,
      id: 'url-arg-dotpath',
      layer: 'personal',
      connection: {
        type: 'stdio',
        command: [exe, 'https://api.example.test/token/SEEKRET-999/../../mcp'],
      },
      clients: ['claude'],
    },
  ];

  for (const spec of badSpecs) {
    const error = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections }),
      /literal credentials/,
    );
    for (const s of sentinels) assert.ok(!error.message.includes(s));
  }

  // Non-credential boolean `--oauth` and ordinary URL args stay valid.
  const ok = buildMcpAdd({
    root,
    spec: {
      version: 1,
      id: 'proxy-oauth',
      layer: 'personal',
      connection: {
        type: 'stdio',
        command: [exe, '--oauth', 'https://mcp.example.com/auth/mcp'],
      },
      clients: ['claude'],
      client_args: {
        claude: [
          '--auth-server:https://ref-host.example.test/x',
          'http://127.0.0.1:8080/mcp?workspace=main',
        ],
      },
    },
    selections,
  });
  assert.equal(get(get(ok.preview, 'service'), 'id'), 'proxy-oauth');
});

test('inaccessible manifest parent and selections parent refuse without echoing paths', () => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return;

  const root = makeRoot();
  const agentsDir = join(root, '.agents');
  mkdirSync(agentsDir, { recursive: true });
  chmodSync(agentsDir, 0o000);
  try {
    const specPath = specFile(root, projectRemoteSpec());
    const selectionsPath = selectionsPathFor(root);
    const [code, out, err] = runCli([
      'add', '--root', root, '--spec', specPath, '--selections-file', selectionsPath,
    ]);
    assert.equal(code, 1);
    assert.match(err, /invalid or unreadable/);
    assert.ok(!`${out}${err}`.includes(root));
    assert.ok(!`${out}${err}`.includes(agentsDir));
  } finally {
    chmodSync(agentsDir, 0o755);
  }

  const root2 = makeRoot();
  const lockedBase = temp();
  const lockedDir = join(lockedBase, 'locked');
  mkdirSync(lockedDir, { recursive: true });
  chmodSync(lockedDir, 0o000);
  try {
    const blockedSelections = join(lockedDir, 'nested', 'mcp-selections.json');
    const specPath = specFile(root2, personalRemoteSpec());
    const [code, out, err] = runCli([
      'add', '--root', root2, '--spec', specPath, '--selections-file', blockedSelections,
    ]);
    assert.equal(code, 1);
    assert.match(err, /Unreadable MCP selections path/);
    assert.ok(!`${out}${err}`.includes(lockedDir));
    assert.ok(!`${out}${err}`.includes(blockedSelections));
  } finally {
    chmodSync(lockedDir, 0o755);
  }
});

test('sentence-ending tokens, bracketed assignments and private host command_ref refuse', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const sentinels = [
    'ghp_1234567890abcdef',
    'github_pat_1234567890abcdef',
    'sk-secret123456',
    'SEEKRET-999',
    'service.internal',
    'nas.ts.net',
  ];

  const badSpecs: Array<[Record<string, unknown>, RegExp]> = [
    [
      projectRemoteSpec({
        connection: { type: 'remote', local_config_ref: 'Use ghp_1234567890abcdef.' },
      }),
      /local_config_ref/,
    ],
    [
      projectRemoteSpec({
        purpose: 'Query internal endpoint using sk-secret123456.',
      }),
      /purpose must not contain/,
    ],
    [
      projectRemoteSpec({
        verification: 'Inspect read status with github_pat_1234567890abcdef.',
      }),
      /verification must not contain/,
    ],
    [
      projectRemoteSpec({
        connection: { type: 'remote', local_config_ref: 'Set [token] = SEEKRET-999 in env.' },
      }),
      /local_config_ref/,
    ],
    [
      projectRemoteSpec({
        purpose: 'Configure (api_key): SEEKRET-999 locally.',
      }),
      /purpose must not contain/,
    ],
    [
      projectRemoteSpec({
        id: 'local-cmd',
        connection: { type: 'stdio', command_ref: 'service.internal' },
      }),
      /command_ref/,
    ],
    [
      projectRemoteSpec({
        id: 'local-cmd-ts',
        connection: { type: 'stdio', command_ref: 'nas.ts.net' },
      }),
      /command_ref/,
    ],
  ];

  for (const [spec, pattern] of badSpecs) {
    const error = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections }),
      pattern,
    );
    for (const sentinel of sentinels) assert.ok(!error.message.includes(sentinel));
  }
});

test('personal purpose and legacy manifest credential refs are redacted in preview only', () => {
  const root = makeRoot();
  const selections = emptySelections();

  // Personal purpose carrying a private endpoint + local path never leaks into preview.
  const privatePurpose = 'Connect to http://127.0.0.1:8443/mcp via /private/tmp/app';
  const builtPersonal = buildMcpAdd({
    root,
    spec: personalRemoteSpec({ purpose: privatePurpose }),
    selections,
  });
  noLeak(builtPersonal.preview, ['127.0.0.1', '8443', '/private/tmp/app'], 'personal preview');
  assert.equal(get(get(builtPersonal.preview, 'service'), 'purpose'), '<redacted-purpose>');

  // Existing manifest entry carrying an AWS-key-shaped credential_ref(s) is redacted in
  // preview.manifest.document while leaving the existing manifest entry on disk untouched.
  mkdirSync(join(root, '.agents'), { recursive: true });
  writeFileSync(
    join(root, '.agents', 'mcp-requirements.json'),
    `${JSON.stringify(
      {
        version: 1,
        services: [
          {
            id: 'legacy-key',
            purpose: 'Legacy remote service.',
            required: false,
            workflows: ['*'],
            guidance: ['AGENTS.md'],
            credential_refs: ['AKIAIOSFODNN7EXAMPLE'],
            connection: {
              type: 'remote',
              url: 'https://legacy.example.test/mcp',
              auth: { mechanism: 'api-key', credential_ref: 'AKIAIOSFODNN7EXAMPLE' },
            },
            verification: { description: 'Read one item.', read_only: true },
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
  const appended = buildMcpAdd({
    root,
    spec: projectRemoteSpec({ id: 'fresh-service' }),
    selections,
  });
  noLeak(appended.preview, ['AKIAIOSFODNN7EXAMPLE'], 'project preview');
  const writeServices = get(appended.writeManifestDocument, 'services') as Array<Record<string, unknown>>;
  assert.deepEqual(writeServices[0].credential_refs, ['AKIAIOSFODNN7EXAMPLE']);
  assert.equal(
    ((writeServices[0].connection as Record<string, unknown>).auth as Record<string, unknown>).credential_ref,
    'AKIAIOSFODNN7EXAMPLE',
  );
});

test('camelCase credential flags and encoded quoted query tokens refuse without echo', () => {
  const dir = temp();
  const exe = makeExecutable(dir, 'tool');
  const root = makeRoot();
  const selections = emptySelections();
  const sentinels = ['SEEKRET-999', 'sk-secret123456', 'ghp_1234567890abcdef'];

  for (const spec of [
    {
      version: 1,
      id: 'camel-flag',
      layer: 'personal',
      connection: { type: 'stdio', command: [exe, '--accessToken', 'SEEKRET-999'] },
      clients: ['claude'],
    },
    {
      version: 1,
      id: 'camel-inline',
      layer: 'personal',
      connection: { type: 'stdio', command: [exe, '--clientSecret=SEEKRET-999'] },
      clients: ['claude'],
    },
    {
      version: 1,
      id: 'camel-split',
      layer: 'personal',
      connection: { type: 'stdio', command: [exe, '--mcp'] },
      clients: ['claude'],
      client_args: { claude: ['--apiKey', 'SEEKRET-999'] },
    },
    {
      version: 1,
      id: 'url-arg-encoded',
      layer: 'personal',
      connection: {
        type: 'stdio',
        command: [exe, 'https://private.example.test/mcp?note=%22sk-secret123456%22'],
      },
      clients: ['claude'],
    },
  ]) {
    const error = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections }),
      /literal credentials/,
    );
    for (const sentinel of sentinels) assert.ok(!error.message.includes(sentinel));
  }

  for (const url of [
    'https://private.example.test/mcp?note=%22sk-secret123456%22',
    'https://private.example.test/mcp?q=%60ghp_1234567890abcdef%60',
    'https://private.example.test/mcp#frag=%22Bearer%20SEEKRET-999%22',
    'https://private.example.test/mcp?accessToken=SEEKRET-999',
  ]) {
    const error = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: personalRemoteSpec({ connection: { type: 'remote', url } }),
          selections,
        }),
      /literal credentials/,
    );
    for (const sentinel of sentinels) assert.ok(!error.message.includes(sentinel));
  }
});

test('ordinary nested auth routes pass while DEL control chars and %5c segments refuse', () => {
  const root = makeRoot();
  const selections = emptySelections();

  for (const url of [
    'https://mcp.example.com/auth/product/mcp',
    'https://mcp.example.com/auth/billing-service/mcp',
    'https://mcp.example.com/auth/token',
    'https://mcp.example.com/session/workspace/mcp',
  ]) {
    const proj = buildMcpAdd({
      root,
      spec: projectRemoteSpec({ connection: { type: 'remote', url } }),
      selections,
    });
    assert.equal(get(get(get(proj.preview, 'service'), 'connection'), 'url'), url);
    const pers = buildMcpAdd({
      root,
      spec: personalRemoteSpec({ connection: { type: 'remote', url } }),
      selections,
    });
    assert.equal(get(get(pers.preview, 'service'), 'id'), 'paper-remote');
  }

  // Credential segments directly under /auth/token/... continue to refuse.
  const authTokenLeak = throwsRefusal(
    () =>
      buildMcpAdd({
        root,
        spec: projectRemoteSpec({
          connection: { type: 'remote', url: 'https://mcp.example.com/auth/token/SEEKRET-999' },
        }),
        selections,
      }),
    /embed credentials in its path/,
  );
  assert.ok(!authTokenLeak.message.includes('SEEKRET-999'));

  for (const [url, pattern] of [
    ['https://mcp.example.com/mcp\x7f', /whitespace or control characters/],
    ['https://mcp.example.com/v1/%5c/mcp', /canonical path without/],
    ['https://mcp.example.com/v1/%5C/mcp', /canonical path without/],
  ] as const) {
    throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: projectRemoteSpec({ connection: { type: 'remote', url } }),
          selections,
        }),
      pattern,
    );
    throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: personalRemoteSpec({ connection: { type: 'remote', url } }),
          selections,
        }),
      pattern,
    );
  }
});

test('read-only selections directory refuses --confirm lock and writes without echoing paths', () => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return;

  const root = makeRoot();
  const base = temp();
  const roDir = join(base, 'readonly-sel');
  mkdirSync(roDir, { recursive: true });
  const selectionsPath = join(roDir, 'mcp-selections.json');
  const specPath = specFile(root, personalRemoteSpec());

  const [prevCode, prevOut, prevErr] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', selectionsPath,
  ]);
  assert.equal(prevCode, 0, prevErr);
  const digest = get(pyJsonLoads(prevOut), 'preview_digest') as string;
  assert.equal(typeof digest, 'string');

  chmodSync(roDir, 0o555);
  try {
    const [confirmCode, confirmOut, confirmErr] = runCli([
      'add',
      '--root',
      root,
      '--spec',
      specPath,
      '--selections-file',
      selectionsPath,
      '--confirm',
      '--preview-digest',
      digest,
    ]);
    assert.equal(confirmCode, 1);
    assert.match(confirmErr, /unable to acquire confirmation lock/);
    assert.ok(!`${confirmOut}${confirmErr}`.includes(roDir));
    assert.ok(!`${confirmOut}${confirmErr}`.includes(selectionsPath));

    assert.throws(
      () => writeSelections(selectionsPath, emptySelections()),
      (error: Error) =>
        error instanceof ValueError &&
        /Unable to write MCP selections file/.test(error.message) &&
        !error.message.includes(roDir) &&
        !error.message.includes(selectionsPath),
    );
  } finally {
    chmodSync(roDir, 0o755);
  }
});

test('MCP_PASS and MCPAUTH env assignments refuse while NODE_ENV and COMPAT stay allowed', () => {
  const dir = temp();
  const exe = makeExecutable(dir, 'tool');
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const selections = emptySelections();
  const sentinels = ['SEEKRET-PASS', 'SEEKRET-AUTH'];

  for (const spec of [
    {
      version: 1,
      id: 'tool-mcp-pass',
      layer: 'personal',
      connection: { type: 'stdio', command: [exe, 'MCP_PASS=SEEKRET-PASS'] },
      clients: ['claude'],
    },
    {
      version: 1,
      id: 'tool-mcpauth',
      layer: 'personal',
      connection: { type: 'stdio', command: [exe, '--mcp'] },
      clients: ['claude'],
      client_args: { claude: ['MCPAUTH=SEEKRET-AUTH'] },
    },
  ]) {
    const error = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections }),
      /literal credentials/,
    );
    for (const s of sentinels) assert.ok(!error.message.includes(s));
  }
  assert.equal(existsSync(selectionsPath), false);

  const ok = buildMcpAdd({
    root,
    spec: {
      version: 1,
      id: 'tool-safe-env',
      layer: 'personal',
      connection: { type: 'stdio', command: [exe, 'NODE_ENV=production'] },
      clients: ['claude'],
      client_args: { claude: ['COMPAT=1'] },
    },
    selections,
  });
  assert.equal(get(get(ok.preview, 'service'), 'id'), 'tool-safe-env');
});

test('credential ids, workflows, host labels, private path URLs and private command_refs refuse', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const sentinels = ['sk-secret123456', 'fixture.internal'];

  const badSpecs: Array<[Record<string, unknown>, RegExp]> = [
    [projectRemoteSpec({ id: 'sk-secret123456' }), /id must match/],
    [personalRemoteSpec({ id: 'sk-secret123456' }), /id must match/],
    [projectRemoteSpec({ workflows: ['sk-secret123456'] }), /workflows\[0\]/],
    [
      projectRemoteSpec({
        connection: { type: 'remote', url: 'https://sk-secret123456.example.test/mcp' },
      }),
      /hostname/,
    ],
    [
      personalRemoteSpec({
        connection: { type: 'remote', url: 'https://sk-secret123456.example.test/mcp' },
      }),
      /hostname/,
    ],
    [
      projectRemoteSpec({
        connection: { type: 'remote', url: 'https://proxy.example.test/http://fixture.internal/mcp' },
      }),
      /private endpoints or URLs in its path/,
    ],
    [
      projectRemoteSpec({
        connection: { type: 'remote', url: 'https://proxy.example.test/fixture.internal/mcp' },
      }),
      /private endpoints or URLs in its path/,
    ],
    [
      projectRemoteSpec({
        id: 'local-cmd',
        connection: { type: 'stdio', command_ref: 'MCP_HOST_fixture.internal' },
      }),
      /command_ref/,
    ],
  ];

  for (const [spec, pattern] of badSpecs) {
    const error = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections }),
      pattern,
    );
    for (const s of sentinels) assert.ok(!error.message.includes(s));
  }
});

test('mixed malformed percent-encoding and post-decode traversal segments refuse', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const dir = temp();
  const exe = makeExecutable(dir, 'tool');

  for (const url of [
    'https://api.example.test/mcp/%FF/%5C/x',
    'https://api.example.test/mcp/%2e%2e%2fx',
  ]) {
    throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: projectRemoteSpec({ connection: { type: 'remote', url } }),
          selections,
        }),
      /canonical path without/,
    );
    throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: personalRemoteSpec({ connection: { type: 'remote', url } }),
          selections,
        }),
      /canonical path without/,
    );
    throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: {
            version: 1,
            id: 'stdio-bad-url',
            layer: 'personal',
            connection: { type: 'stdio', command: [exe, url] },
            clients: ['claude'],
          },
          selections,
        }),
      /literal credentials/,
    );
  }
});

test('manifest lock ignores TMPDIR across processes and stays outside checkout when TMPDIR points inside', () => {
  const root = makeRoot();
  const specPath = specFile(root, projectRemoteSpec());
  const selA = join(temp(), 'sel-a.json');
  const selB = join(temp(), 'sel-b.json');
  const customTmpB = temp();
  const insideTmp = join(root, '.tmp-lock-probe');
  mkdirSync(insideTmp, { recursive: true });

  const [prevCode, prevOut, prevErr] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', selB,
  ]);
  assert.equal(prevCode, 0, prevErr);
  const digestB = get(pyJsonLoads(prevOut), 'preview_digest') as string;

  const lock = manifestLockPath(root);
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  mkdirSync(lock);
  try {
    const cliScript = join(REPO, 'scripts', 'mcp_configure.ts');
    const heldResult = spawnSync(
      process.execPath,
      [
        cliScript,
        'add',
        '--root',
        root,
        '--spec',
        specPath,
        '--selections-file',
        selB,
        '--confirm',
        '--preview-digest',
        digestB,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, TMPDIR: customTmpB },
      },
    );
    assert.equal(heldResult.status, 1);
    assert.match(heldResult.stderr, /in progress/);
    assert.equal(existsSync(lock), true);
  } finally {
    rmdirSync(lock);
  }

  // Pointing TMPDIR inside checkout must not place any lock file inside root, and
  // the preview using selA still confirms cleanly.
  const [prevACode, prevAOut, prevAErr] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', selA,
  ]);
  assert.equal(prevACode, 0, prevAErr);
  const digestA = get(pyJsonLoads(prevAOut), 'preview_digest') as string;
  const cliScript = join(REPO, 'scripts', 'mcp_configure.ts');
  const insideResult = spawnSync(
    process.execPath,
    [
      cliScript,
      'add',
      '--root',
      root,
      '--spec',
      specPath,
      '--selections-file',
      selA,
      '--confirm',
      '--preview-digest',
      digestA,
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: insideTmp },
    },
  );
  assert.equal(insideResult.status, 0, insideResult.stderr);
  assert.deepEqual(
    existsSync(join(insideTmp, 'agent-workflows-mcp-locks')),
    false,
  );
  assert.equal(
    lstatSync(join(root, '.agents', 'mcp-requirements.json')).isFile(),
    true,
  );
});

test('full-hostname JWTs and semicolon path matrix parameters refuse without echo', () => {
  const dir = temp();
  const exe = makeExecutable(dir, 'tool');
  const root = makeRoot();
  const selections = emptySelections();
  const jwtHost = 'https://eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig.example.test/mcp';
  const sentinels = ['eyJhbGciOiJIUzI1NiJ9', 'SEEKRET-999'];

  for (const url of [
    jwtHost,
    'https://api.example.test/mcp;token=SEEKRET-999',
    'https://api.example.test/mcp;v=1;apiKey=SEEKRET-999',
  ]) {
    const projErr = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: projectRemoteSpec({ connection: { type: 'remote', url } }),
          selections,
        }),
    );
    const persErr = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: personalRemoteSpec({ connection: { type: 'remote', url } }),
          selections,
        }),
    );
    const stdioErr = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: {
            version: 1,
            id: 'stdio-matrix',
            layer: 'personal',
            connection: { type: 'stdio', command: [exe, url] },
            clients: ['claude'],
          },
          selections,
        }),
      /literal credentials/,
    );
    for (const s of sentinels) {
      assert.ok(!projErr.message.includes(s));
      assert.ok(!persErr.message.includes(s));
      assert.ok(!stdioErr.message.includes(s));
    }
  }

  // Benign matrix parameters stay allowed.
  const okUrl = 'https://api.example.test/mcp;v=1;format=json';
  const okProj = buildMcpAdd({
    root,
    spec: projectRemoteSpec({ connection: { type: 'remote', url: okUrl } }),
    selections,
  });
  assert.equal(get(get(get(okProj.preview, 'service'), 'connection'), 'url'), okUrl);
});

test('MCP_PASS in prose, token-shaped guidance, missing guidance path echo, and manifest guidance redaction', () => {
  const root = makeRoot({
    'docs/sk-secret123456.md': 'secret doc\n',
    'AGENTS.md': 'rules\n',
  });
  const selections = emptySelections();

  const purposeErr = throwsRefusal(
    () =>
      buildMcpAdd({
        root,
        spec: projectRemoteSpec({ purpose: 'Uses MCP_PASS=SEEKRET-999 locally' }),
        selections,
      }),
    /purpose must not contain/,
  );
  assert.ok(!purposeErr.message.includes('SEEKRET-999'));

  const persPurposeErr = throwsRefusal(
    () =>
      buildMcpAdd({
        root,
        spec: personalRemoteSpec({ purpose: 'Uses MCP_PASS=SEEKRET-999 locally' }),
        selections,
      }),
    /purpose must not contain/,
  );
  assert.ok(!persPurposeErr.message.includes('SEEKRET-999'));

  const tokenGuidanceErr = throwsRefusal(
    () =>
      buildMcpAdd({
        root,
        spec: projectRemoteSpec({ guidance: ['docs/sk-secret123456.md'] }),
        selections,
      }),
    /guidance\[0\] must be a normalized repo-relative path/,
  );
  assert.ok(!tokenGuidanceErr.message.includes('sk-secret123456'));

  const missingGuidanceErr = throwsRefusal(
    () =>
      buildMcpAdd({
        root,
        spec: projectRemoteSpec({ guidance: ['docs/private-note-xyz.md'] }),
        selections,
      }),
    /guidance\[0\] does not resolve to an existing file/,
  );
  assert.ok(!missingGuidanceErr.message.includes('docs/private-note-xyz.md'));

  // Legacy manifest with token-shaped guidance redacts in preview without changing disk write.
  mkdirSync(join(root, '.agents'), { recursive: true });
  writeFileSync(
    join(root, '.agents', 'mcp-requirements.json'),
    `${JSON.stringify(
      {
        version: 1,
        services: [
          {
            id: 'legacy-guidance',
            purpose: 'Legacy docs service.',
            required: false,
            workflows: ['*'],
            guidance: ['docs/sk-secret123456.md'],
            connection: { type: 'remote', url: 'https://legacy.example.test/mcp' },
            verification: { description: 'Read one doc.', read_only: true },
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
  const built = buildMcpAdd({
    root,
    spec: projectRemoteSpec({ id: 'new-service' }),
    selections,
  });
  noLeak(built.preview, ['sk-secret123456'], 'project preview');
  const writeServices = get(built.writeManifestDocument, 'services') as Array<Record<string, unknown>>;
  assert.deepEqual(writeServices[0].guidance, ['docs/sk-secret123456.md']);
});

test('literal %25 paths pass while 4x/5x nested encoded separators refuse', () => {
  const dir = temp();
  const exe = makeExecutable(dir, 'tool');
  const root = makeRoot();
  const selections = emptySelections();

  for (const okUrl of [
    'https://docs.example.test/100%25/mcp',
    'https://docs.example.test/50%25-off/mcp',
  ]) {
    const proj = buildMcpAdd({
      root,
      spec: projectRemoteSpec({ connection: { type: 'remote', url: okUrl } }),
      selections,
    });
    assert.equal(get(get(get(proj.preview, 'service'), 'connection'), 'url'), okUrl);
    const pers = buildMcpAdd({
      root,
      spec: personalRemoteSpec({ connection: { type: 'remote', url: okUrl } }),
      selections,
    });
    assert.equal(get(get(pers.preview, 'service'), 'id'), 'paper-remote');
    const stdio = buildMcpAdd({
      root,
      spec: {
        version: 1,
        id: 'stdio-pct',
        layer: 'personal',
        connection: { type: 'stdio', command: [exe, okUrl] },
        clients: ['claude'],
      },
      selections,
    });
    assert.equal(get(get(stdio.preview, 'service'), 'id'), 'stdio-pct');
  }

  for (const badUrl of [
    'https://api.example.test/mcp/%2525252f/x',
    'https://api.example.test/mcp/%252525252f/x',
    'https://api.example.test/mcp/%2525255c/x',
  ]) {
    throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: projectRemoteSpec({ connection: { type: 'remote', url: badUrl } }),
          selections,
        }),
      /canonical path without/,
    );
    throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: personalRemoteSpec({ connection: { type: 'remote', url: badUrl } }),
          selections,
        }),
      /canonical path without/,
    );
    throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: {
            version: 1,
            id: 'stdio-nested',
            layer: 'personal',
            connection: { type: 'stdio', command: [exe, badUrl] },
            clients: ['claude'],
          },
          selections,
        }),
      /literal credentials/,
    );
  }
});

test('space-separated credential labels refuse while benign "First pass:" prose passes', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const sentinel = 'SEEKRET-999';

  for (const [spec, pattern] of [
    [
      projectRemoteSpec({ purpose: `Uses API key: ${sentinel}` }),
      /purpose must not contain/,
    ],
    [
      personalRemoteSpec({ purpose: `Uses Private key: ${sentinel}` }),
      /purpose must not contain/,
    ],
    [
      projectRemoteSpec({ verification: `Test with API key: ${sentinel}` }),
      /verification must not contain/,
    ],
    [
      projectRemoteSpec({
        connection: { type: 'remote', local_config_ref: `Uses API key: ${sentinel}` },
      }),
      /local_config_ref/,
    ],
    [
      projectRemoteSpec({ purpose: `Uses MCP_PASS: ${sentinel} locally` }),
      /purpose must not contain/,
    ],
  ] as const) {
    const err = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections }),
      pattern,
    );
    assert.ok(!err.message.includes(sentinel));
  }

  // Ordinary English verification/purpose prose with "First pass:" stays valid.
  const ok = buildMcpAdd({
    root,
    spec: projectRemoteSpec({
      purpose: 'First pass: summarize repository docs.',
      verification: 'First pass: list the MCP tools.',
    }),
    selections,
  });
  assert.equal(get(get(ok.preview, 'service'), 'id'), 'docs-api');
});

test('guidance with private IP endpoint refuses on add and redacts in legacy manifest preview', () => {
  const ipGuide = 'docs/10.0.0.5:8080/guide.md';
  const ipOnlyGuide = 'docs/192.168.1.10/guide.md';
  const root = makeRoot({
    [ipGuide]: 'private ip guide\n',
    [ipOnlyGuide]: 'private ip only guide\n',
    'AGENTS.md': 'rules\n',
  });
  const selections = emptySelections();

  for (const badGuide of [ipGuide, ipOnlyGuide]) {
    const err = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: projectRemoteSpec({ guidance: [badGuide] }),
          selections,
        }),
      /guidance\[0\] must be a normalized repo-relative path/,
    );
    assert.ok(!err.message.includes('10.0.0.5'));
    assert.ok(!err.message.includes('192.168.1.10'));
  }

  mkdirSync(join(root, '.agents'), { recursive: true });
  writeFileSync(
    join(root, '.agents', 'mcp-requirements.json'),
    `${JSON.stringify(
      {
        version: 1,
        services: [
          {
            id: 'legacy-ip-guide',
            purpose: 'Legacy service with private IP guidance.',
            required: false,
            workflows: ['*'],
            guidance: [ipGuide],
            connection: { type: 'remote', url: 'https://legacy.example.test/mcp' },
            verification: { description: 'Read one item.', read_only: true },
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
  const built = buildMcpAdd({
    root,
    spec: projectRemoteSpec({ id: 'fresh-service' }),
    selections,
  });
  noLeak(built.preview, ['10.0.0.5', '8080'], 'preview');
  const writeServices = get(built.writeManifestDocument, 'services') as Array<Record<string, unknown>>;
  assert.deepEqual(writeServices[0].guidance, [ipGuide]);
});

test('nested percent-encoded parameter names refuse while literal %25 query values stay valid', () => {
  const dir = temp();
  const exe = makeExecutable(dir, 'tool');
  const root = makeRoot();
  const selections = emptySelections();
  const sentinel = 'SEEKRET-999';

  for (const url of [
    `https://private.example.test/mcp?%2525252574oken=${sentinel}`,
    `https://private.example.test/mcp?%252525252574oken=${sentinel}`,
  ]) {
    const persErr = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: personalRemoteSpec({ connection: { type: 'remote', url } }),
          selections,
        }),
      /literal credentials/,
    );
    assert.ok(!persErr.message.includes(sentinel));

    const stdioErr = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: {
            version: 1,
            id: 'stdio-nested-key',
            layer: 'personal',
            connection: { type: 'stdio', command: [exe, url] },
            clients: ['claude'],
          },
          selections,
        }),
      /literal credentials/,
    );
    assert.ok(!stdioErr.message.includes(sentinel));
  }

  const ok = buildMcpAdd({
    root,
    spec: personalRemoteSpec({
      connection: { type: 'remote', url: 'https://private.example.test/mcp?discount=100%25' },
    }),
    selections,
  });
  assert.equal(get(get(ok.preview, 'service'), 'id'), 'paper-remote');
});

test('prefixed and uppercase pass: labels refuse while benign pass prose stays valid', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const sentinel = 'SEEKRET-999';

  for (const [spec, pattern] of [
    [
      projectRemoteSpec({ purpose: `mcp_pass: ${sentinel}` }),
      /purpose must not contain/,
    ],
    [
      projectRemoteSpec({ verification: `MCPPASS: ${sentinel}` }),
      /verification must not contain/,
    ],
    [
      projectRemoteSpec({
        connection: { type: 'remote', local_config_ref: `PASS: ${sentinel}` },
      }),
      /local_config_ref/,
    ],
    [
      personalRemoteSpec({ purpose: `mcp_pass: ${sentinel}` }),
      /purpose must not contain/,
    ],
  ] as const) {
    const err = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections }),
      pattern,
    );
    assert.ok(!err.message.includes(sentinel));
  }

  const ok = buildMcpAdd({
    root,
    spec: projectRemoteSpec({
      purpose: 'First pass: summarize workspace docs without bypass: false issues.',
      verification: 'First pass: list the MCP tools.',
    }),
    selections,
  });
  assert.equal(get(get(ok.preview, 'service'), 'id'), 'docs-api');
});

test('unbracketed IPv6 in guidance, prose, and remote path refuses and redacts in preview', () => {
  const ipv6Guide = 'docs/::1/guide.md';
  const linkLocalGuide = 'docs/fe80::1/guide.md';
  const root = makeRoot({
    [ipv6Guide]: 'ipv6 guide\n',
    [linkLocalGuide]: 'link-local ipv6 guide\n',
    'AGENTS.md': 'rules\n',
  });
  const selections = emptySelections();

  for (const guide of [ipv6Guide, linkLocalGuide]) {
    const err = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: projectRemoteSpec({ guidance: [guide] }),
          selections,
        }),
      /guidance\[0\] must be a normalized repo-relative path/,
    );
    assert.ok(!err.message.includes('::1'));
    assert.ok(!err.message.includes('fe80::1'));
  }

  throwsRefusal(
    () => buildMcpAdd({ root, spec: projectRemoteSpec({ purpose: 'Connect to ::1.' }), selections }),
    /purpose must not contain/,
  );
  throwsRefusal(
    () =>
      buildMcpAdd({
        root,
        spec: projectRemoteSpec({ connection: { type: 'remote', url: 'https://proxy.example.test/::1/mcp' } }),
        selections,
      }),
    /private endpoints or URLs in its path/,
  );

  mkdirSync(join(root, '.agents'), { recursive: true });
  writeFileSync(
    join(root, '.agents', 'mcp-requirements.json'),
    `${JSON.stringify(
      {
        version: 1,
        services: [
          {
            id: 'legacy-ipv6-guide',
            purpose: 'Legacy service with IPv6 guidance.',
            required: false,
            workflows: ['*'],
            guidance: [ipv6Guide],
            connection: { type: 'remote', url: 'https://legacy.example.test/mcp' },
            verification: { description: 'Read one item.', read_only: true },
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
  const built = buildMcpAdd({
    root,
    spec: projectRemoteSpec({ id: 'fresh-ipv6-check' }),
    selections,
  });
  noLeak(built.preview, ['::1'], 'preview');
  const writeServices = get(built.writeManifestDocument, 'services') as Array<Record<string, unknown>>;
  assert.deepEqual(writeServices[0].guidance, [ipv6Guide]);
});

test('relative personal stdio executable resolves from --root instead of process.cwd()', () => {
  const root = makeRoot();
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  makeExecutable(binDir, 'root-only-tool');
  const selections = emptySelections();
  const built = buildMcpAdd({
    root,
    spec: {
      version: 1,
      id: 'rel-tool',
      layer: 'personal',
      connection: { type: 'stdio', command: ['./bin/root-only-tool'] },
      clients: ['claude'],
    },
    selections,
  });
  const service = get(built.preview, 'service') as Record<string, unknown>;
  const resolution = get(service, 'resolution') as Record<string, unknown>;
  assert.equal(resolution.state, 'resolved');
  const notes = get(built.preview, 'notes') as string[];
  assert.ok(!notes.some((note) => note.startsWith('missing-executable:')));
});

test('standalone Pass:/pass: labels refuse while --bypass=false and ordinal pass prose stay valid', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const sentinel = 'SEEKRET-999';

  for (const [spec, pattern] of [
    [projectRemoteSpec({ purpose: `Pass: ${sentinel}` }), /purpose must not contain/],
    [projectRemoteSpec({ verification: `pass: ${sentinel}` }), /verification must not contain/],
    [
      projectRemoteSpec({
        connection: { type: 'remote', local_config_ref: `Use pass: ${sentinel}` },
      }),
      /local_config_ref/,
    ],
    [personalRemoteSpec({ purpose: `Pass: ${sentinel}` }), /purpose must not contain/],
    [personalRemoteSpec({ purpose: `pass: ${sentinel}` }), /purpose must not contain/],
  ] as const) {
    const err = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections }),
      pattern,
    );
    assert.ok(!err.message.includes(sentinel));
  }

  for (const benign of [
    projectRemoteSpec({
      purpose: 'Allow --bypass=false, bypass=false, and cache_bypass=true flags.',
      verification: 'First pass: list the MCP tools; Read-only pass: inspect status.',
    }),
    personalRemoteSpec({
      purpose: 'Second pass: review with --bypass=false and bypass: false.',
    }),
  ]) {
    const built = buildMcpAdd({ root, spec: benign, selections });
    assert.equal(get(get(built.preview, 'service'), 'id'), benign.id);
  }
});

test('endpoint=::1 refuses in project specs and redacts personal purpose previews', () => {
  const root = makeRoot();
  const selections = emptySelections();

  for (const [spec, pattern] of [
    [projectRemoteSpec({ purpose: 'Route via endpoint=::1.' }), /purpose must not contain/],
    [projectRemoteSpec({ purpose: 'host=fe80::1&x=1' }), /purpose must not contain/],
    [projectRemoteSpec({ purpose: 'endpoint:::1' }), /purpose must not contain/],
    [projectRemoteSpec({ verification: 'Probe endpoint=::1' }), /verification must not contain/],
    [
      projectRemoteSpec({
        connection: { type: 'remote', local_config_ref: 'endpoint=::1' },
      }),
      /local_config_ref/,
    ],
  ] as const) {
    const err = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections }),
      pattern,
    );
    assert.ok(!err.message.includes('::1'));
    assert.ok(!err.message.includes('fe80::1'));
  }

  const personal = buildMcpAdd({
    root,
    spec: personalRemoteSpec({ purpose: 'Use endpoint=::1 in dev.' }),
    selections,
  });
  const service = get(personal.preview, 'service') as Record<string, unknown>;
  assert.equal(service.purpose, '<redacted-purpose>');
  noLeak(personal.preview, ['::1'], 'personal preview');

  const ok = buildMcpAdd({
    root,
    spec: projectRemoteSpec({ purpose: 'Inspect std::vector and foo::bar types.' }),
    selections,
  });
  assert.equal(get(get(ok.preview, 'service'), 'id'), 'docs-api');
});

test('resolveDefaultGuidance skips unsafe service-id filenames and keeps defaults consistent', () => {
  const root = makeRoot({
    'docs/integrations/localhost.md': 'private note\n',
    'AGENTS.md': 'repo rules\n',
  });
  const selections = emptySelections();

  const resolved = resolveDefaultGuidance(root, 'localhost', ['claude']);
  assert.deepEqual(resolved, { guidance: ['AGENTS.md'], guidance_source: 'default' });

  const remoteBuilt = buildMcpAdd({
    root,
    spec: {
      version: 1,
      id: 'localhost',
      layer: 'project',
      purpose: 'Public documentation endpoint.',
      connection: { type: 'remote', url: 'https://public.example.test/mcp' },
    },
    selections,
  });
  const remoteService = get(remoteBuilt.preview, 'service') as Record<string, unknown>;
  assert.deepEqual(remoteService.guidance, ['AGENTS.md']);
  assert.equal(remoteService.guidance_source, 'default');
  noLeak(remoteBuilt.preview, ['docs/integrations/localhost.md', '<redacted-'], 'preview');

  const manifestDoc = get(remoteBuilt.preview, 'manifest') as Record<string, unknown>;
  const docServices = get(manifestDoc, 'document') as Record<string, unknown>;
  const previewServices = get(docServices, 'services') as Array<Record<string, unknown>>;
  const diskServices = get(remoteBuilt.writeManifestDocument, 'services') as Array<
    Record<string, unknown>
  >;
  assert.deepEqual(previewServices[0], diskServices[0]);
  assert.deepEqual(diskServices[0].guidance, ['AGENTS.md']);

  for (const unsafeId of ['localhost', 'dev-localhost']) {
    const err = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: {
            version: 1,
            id: unsafeId,
            layer: 'project',
            purpose: 'Local helper service.',
            connection: { type: 'stdio' },
          },
          selections,
        }),
      /command_ref: the default command_ref derived from this service id is not a safe shareable reference/,
    );
    assert.ok(!err.message.includes('MCP_COMMAND_'));
  }

  for (const [id, commandRef] of [
    ['localhost', 'LOCAL_MCP_CMD'],
    ['dev-localhost', 'DEV_LOCAL_MCP_CMD'],
  ] as const) {
    const stdioBuilt = buildMcpAdd({
      root,
      spec: {
        version: 1,
        id,
        layer: 'project',
        purpose: 'Public stdio documentation runner.',
        connection: { type: 'stdio', command_ref: commandRef },
      },
      selections,
    });
    const stdioDisk = get(stdioBuilt.writeManifestDocument, 'services') as Array<
      Record<string, unknown>
    >;
    assert.deepEqual(stdioDisk[0].guidance, ['AGENTS.md']);
    assert.equal(get(stdioDisk[0].connection, 'command_ref'), commandRef);
    noLeak(stdioBuilt.preview, ['docs/integrations/localhost.md', '<redacted-'], 'stdio preview');
  }
});

test('add and check agree across leading empty PATH, empty PATH, non-matching PATH, and unset PATH', () => {
  if (process.platform === 'win32') return;
  const root = makeRoot();
  makeExecutable(root, 'root-cwd-mcp');
  const selectionsPath = selectionsPathFor(root);
  const specPath = specFile(root, {
    version: 1,
    id: 'root-cwd-mcp',
    layer: 'personal',
    connection: { type: 'stdio', command: ['root-cwd-mcp'] },
    clients: ['claude'],
  });
  const emptyDir = temp();
  const originalPath = process.env.PATH;

  try {
    // 1. Leading empty PATH entry (`:/dir`) resolves root-cwd-mcp in both add and check.
    process.env.PATH = `:${emptyDir}`;
    const [previewCode, previewOut] = runCli([
      'add', '--root', root, '--spec', specPath, '--selections-file', selectionsPath,
    ]);
    assert.equal(previewCode, 0);
    const preview = pyJsonLoads(previewOut);
    assert.equal(
      get(get(get(preview, 'service'), 'resolution'), 'state'),
      'resolved',
    );
    const notes = [...(get(preview, 'notes') as Iterable<string>)];
    assert.ok(!notes.some((note) => note.startsWith('missing-executable:')));

    const digest = get(preview, 'preview_digest') as string;
    const [confirmCode] = runCli([
      'add', '--root', root, '--spec', specPath,
      '--selections-file', selectionsPath,
      '--confirm', '--preview-digest', digest,
    ]);
    assert.equal(confirmCode, 0);

    const machineSelections = readSelections(selectionsPath);
    const resolvedReport = mc.assess(root, { clients: ['claude'], machineSelections });
    const resolvedRow = [...(get(resolvedReport, 'results') as Iterable<Record<string, unknown>>)]
      .find((entry) => get(entry, 'service') === 'root-cwd-mcp');
    assert.equal(get(resolvedRow, 'state'), 'proposed');

    // 2. Empty PATH (`""`) searches root on POSIX just like Node spawnSync(cmd, [], { cwd: root, env: { PATH: "" } }).
    const emptyBuilt = buildMcpAdd({
      root,
      spec: {
        version: 1,
        id: 'empty-path-mcp',
        layer: 'personal',
        connection: { type: 'stdio', command: ['root-cwd-mcp'] },
        clients: ['claude'],
      },
      selections: emptySelections(),
      env: { PATH: '' },
      platform: 'linux',
    });
    assert.equal(
      get(get(get(emptyBuilt.preview, 'service'), 'resolution'), 'state'),
      'resolved',
    );

    process.env.PATH = '';
    const emptyPathReport = mc.assess(root, { clients: ['claude'], machineSelections });
    const emptyPathRow = [...(get(emptyPathReport, 'results') as Iterable<Record<string, unknown>>)]
      .find((entry) => get(entry, 'service') === 'root-cwd-mcp');
    assert.equal(get(emptyPathRow, 'state'), 'proposed');

    // 3. Non-matching PATH (`/empty`) and unset PATH both report missing in add and check for root-cwd-mcp.
    for (const envCase of [{ PATH: emptyDir }, {}] as const) {
      const missingBuilt = buildMcpAdd({
        root,
        spec: {
          version: 1,
          id: 'missing-path-mcp',
          layer: 'personal',
          connection: { type: 'stdio', command: ['root-cwd-mcp'] },
          clients: ['claude'],
        },
        selections: emptySelections(),
        env: envCase,
        platform: 'linux',
      });
      assert.equal(
        get(get(get(missingBuilt.preview, 'service'), 'resolution'), 'state'),
        'missing',
      );
    }

    process.env.PATH = emptyDir;
    const nonMatchingReport = mc.assess(root, { clients: ['claude'], machineSelections });
    const nonMatchingRow = [...(get(nonMatchingReport, 'results') as Iterable<Record<string, unknown>>)]
      .find((entry) => get(entry, 'service') === 'root-cwd-mcp');
    assert.equal(get(nonMatchingRow, 'state'), 'missing-executable');

    delete process.env.PATH;
    const unsetReport = mc.assess(root, { clients: ['claude'], machineSelections });
    const unsetRow = [...(get(unsetReport, 'results') as Iterable<Record<string, unknown>>)]
      .find((entry) => get(entry, 'service') === 'root-cwd-mcp');
    assert.equal(get(unsetRow, 'state'), 'missing-executable');

    if (existsSync('/bin/echo')) {
      const echoBuilt = buildMcpAdd({
        root,
        spec: {
          version: 1,
          id: 'unset-echo-mcp',
          layer: 'personal',
          connection: { type: 'stdio', command: ['echo'] },
          clients: ['claude'],
        },
        selections: emptySelections(),
        env: {},
        platform: 'linux',
      });
      assert.equal(
        get(get(get(echoBuilt.preview, 'service'), 'resolution'), 'state'),
        'resolved',
      );
    }
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test('personal stdio shell wrappers refuse literal credentials without echo', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const selectionsPath = selectionsPathFor(root);
  const sentinel = 'SEEKRET-999';

  for (const command of [
    ['sh', '-c', `mcp-server --password ${sentinel}`],
    ['sh', '-c', `mcp-server --password="${sentinel} secret"`],
    ['bash', '-lc', `API_TOKEN=${sentinel} exec mcp`],
    ['sh', '-c', `export MCP_PASS=${sentinel}; exec mcp`],
    ['sh', '-c', `sh -c "mcp --passphrase ${sentinel}"`],
    ['mcp-server', `--env=API_KEY=${sentinel}`],
  ]) {
    const err = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: {
            version: 1,
            id: 'shell-secret-mcp',
            layer: 'personal',
            connection: { type: 'stdio', command },
            clients: ['claude'],
          },
          selections,
        }),
      /literal credentials must not be persisted/,
    );
    assert.ok(!err.message.includes(sentinel));
    assert.equal(existsSync(selectionsPath), false);
  }

  const ok = buildMcpAdd({
    root,
    spec: {
      version: 1,
      id: 'shell-ok-mcp',
      layer: 'personal',
      connection: {
        type: 'stdio',
        command: ['sh', '-c', 'exec mcp-server --mcp --oauth --profile dev'],
      },
      clients: ['claude'],
    },
    selections,
  });
  assert.equal(get(get(ok.preview, 'service'), 'id'), 'shell-ok-mcp');
});

test('unicode punctuation and chained dot suffixes around IPv6 refuse or redact', () => {
  const root = makeRoot();
  const selections = emptySelections();

  for (const text of [
    'Reach \u201cfe80::1\u201d',
    'Loopback \u2018::1\u2019',
    'Host \u00ab2001:db8::1\u00bb',
    'endpoint=::1.guide.md',
    'Archive fe80::1.tar.gz',
    'Address ::1: local',
  ]) {
    const projErr = throwsRefusal(
      () => buildMcpAdd({ root, spec: projectRemoteSpec({ purpose: text }), selections }),
      /purpose must not contain/,
    );
    assert.ok(!projErr.message.includes('::1'));
    assert.ok(!projErr.message.includes('fe80::1'));

    const personal = buildMcpAdd({
      root,
      spec: personalRemoteSpec({ purpose: text }),
      selections,
    });
    assert.equal(get(get(personal.preview, 'service'), 'purpose'), '<redacted-purpose>');
    noLeak(personal.preview, ['::1', 'fe80::1', '2001:db8::1'], 'personal preview');
  }

  for (const benign of ['See foo::bar.baz.md docs.', 'Inspect std::vector.v2.hpp docs.']) {
    const ok = buildMcpAdd({
      root,
      spec: projectRemoteSpec({ purpose: benign }),
      selections,
    });
    assert.equal(get(get(ok.preview, 'service'), 'id'), 'docs-api');
  }
});

test('structural standalone pass: detection allows general prose prefixes while refusing credential labels', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const sentinel = 'SEEKRET-999';

  for (const label of [
    `First pass: ${sentinel}`,
    'First "pass": list tools.',
    'Login pass: list tools.',
    `First pass: list tools; Pass: ${sentinel}`,
  ]) {
    const err = throwsRefusal(
      () => buildMcpAdd({ root, spec: projectRemoteSpec({ purpose: label }), selections }),
      /purpose must not contain/,
    );
    assert.ok(!err.message.includes(sentinel));
  }

  for (const prose of [
    'Fourth pass: list tools.',
    'Preflight pass: list tools.',
    '4th pass: check status.',
    'First pass: read 1 item.',
  ]) {
    const ok = buildMcpAdd({
      root,
      spec: projectRemoteSpec({ verification: prose }),
      selections,
    });
    assert.equal(get(get(ok.preview, 'service'), 'id'), 'docs-api');
  }
});

test('literal cookie and session headers refuse without echo while benign headers and env-var headers pass', () => {
  const root = makeRoot();
  const selections = emptySelections();
  const selectionsPath = selectionsPathFor(root);
  const sentinel = 'SEEKRET-999';

  for (const command of [
    ['mcp-server', '-H', `Cookie: session=${sentinel}`],
    ['mcp-server', `--header=Cookie: sid=${sentinel}`],
    ['mcp-server', '--header=Cookie: session=$MY_SESSION'],
    ['sh', '-c', `mcp-server --header="Authorization: Bearer ${sentinel}"`],
    ['sh', '-c', `mcp-server -H "Cookie: session=${sentinel}"`],
    ['mcp-server', '--header', `X-Session-Token: ${sentinel}`],
    ['mcp-server', '--cookie', `sid=${sentinel}`],
    ['mcp-server', `COOKIE=${sentinel}`],
  ]) {
    const err = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: {
            version: 1,
            id: 'cookie-secret-mcp',
            layer: 'personal',
            connection: { type: 'stdio', command },
            clients: ['claude'],
          },
          selections,
        }),
      /literal credentials/,
    );
    assert.ok(!err.message.includes(sentinel));
    assert.ok(!err.message.includes('auth.credential_ref'));
    assert.equal(existsSync(selectionsPath), false);
  }

  for (const command of [
    ['mcp-server', '-H', 'Content-Type: application/json', '-H', 'Accept: text/event-stream', '-H', 'X-Request-Id: req-1'],
    ['sh', '-c', 'exec mcp-server --header="Cookie: session=$MY_SESSION"'],
    ['sh', '-c', 'exec mcp-server --header="Authorization: Bearer $MY_TOKEN"'],
    ['sh', '-c', 'exec mcp-server -H "Cookie: session=$MY_SESSION"'],
    ['sh', '-c', 'exec mcp-server -H "Authorization: Bearer $MY_TOKEN"'],
  ]) {
    const ok = buildMcpAdd({
      root,
      spec: {
        version: 1,
        id: 'cookie-ok-mcp',
        layer: 'personal',
        connection: { type: 'stdio', command },
        clients: ['claude'],
      },
      selections,
    });
    assert.equal(get(get(ok.preview, 'service'), 'id'), 'cookie-ok-mcp');
  }
});

test('shell-wrapped stdio accepts env-var references through check and plan while refusing unsafe substitutions', () => {
  if (process.platform === 'win32') return;
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const sentinel = 'SEEKRET-999';

  for (const command of [
    ['sh', '-c', `mcp-server --password "\${MCP_PASSWORD:-${sentinel}}"`],
    ['sh', '-c', `mcp-server --password "$(echo ${sentinel})"`],
    ['sh', '-c', `mcp-server --password "prefix-\${MCP_PASSWORD}-${sentinel}"`],
    ['sh', '-c', `mcp-server --password ${sentinel}`],
  ]) {
    const err = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: {
            version: 1,
            id: 'bad-env-ref-mcp',
            layer: 'personal',
            connection: { type: 'stdio', command },
            clients: ['claude'],
          },
          selections: emptySelections(),
        }),
      /literal credentials must not be persisted/,
    );
    assert.ok(!err.message.includes(sentinel));
    assert.ok(!err.message.includes('auth.credential_ref'));
  }

  for (const [id, command] of [
    ['sh-pass-space', ['sh', '-c', 'exec mcp-server --password "$MCP_PASSWORD"']],
    ['sh-pass-eq', ['sh', '-c', 'exec mcp-server --password="$MCP_PASSWORD"']],
    ['sh-pass-braces', ['sh', '-c', 'exec mcp-server --password "${MCP_PASSWORD}"']],
    ['sh-env-assign', ['sh', '-c', 'MCP_PASS="$MY_SECRET" exec mcp-server']],
  ] as const) {
    const built = buildMcpAdd({
      root,
      spec: {
        version: 1,
        id,
        layer: 'personal',
        connection: { type: 'stdio', command },
        clients: ['claude'],
      },
      selections: emptySelections(),
    });
    assert.equal(get(get(built.preview, 'service'), 'id'), id);
  }

  // Confirm one shell-wrapped env-ref stdio service and verify it flows into check + plan.
  spawnSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(
    join(root, '.gitignore'),
    '/.mcp.json\n/.claude/settings.local.json\n/.agents/mcp-personal.json\n',
  );
  const specPath = specFile(root, {
    version: 1,
    id: 'sh-pass-handoff',
    layer: 'personal',
    connection: {
      type: 'stdio',
      command: ['sh', '-c', 'exec mcp-server --password "$MCP_PASSWORD"'],
    },
    clients: ['claude'],
  });
  const [prevCode, prevOut] = runCli([
    'add', '--root', root, '--spec', specPath, '--selections-file', selectionsPath,
  ]);
  assert.equal(prevCode, 0);
  const digest = get(pyJsonLoads(prevOut), 'preview_digest') as string;
  const [confirmCode] = runCli([
    'add', '--root', root, '--spec', specPath,
    '--selections-file', selectionsPath,
    '--confirm', '--preview-digest', digest,
  ]);
  assert.equal(confirmCode, 0);

  const machineSelections = readSelections(selectionsPath);
  const report = mc.assess(root, { clients: ['claude'], machineSelections });
  const row = [...(get(report, 'results') as Iterable<Record<string, unknown>>)]
    .find((entry) => get(entry, 'service') === 'sh-pass-handoff');
  assert.equal(get(row, 'state'), 'proposed');

  const plan = mc.buildPlan(
    root,
    { 'sh-pass-handoff': { claude: 'sh-pass-handoff' } },
    { 'sh-pass-handoff': { clients: ['claude'] } },
    { machineSelections },
  );
  const actions = [...(get(plan, 'actions') as Iterable<Record<string, unknown>>)]
    .filter((entry) => get(entry, 'service') === 'sh-pass-handoff');
  assert.equal(actions.length, 1);
  assert.equal(get(actions[0], 'action'), 'add');
});

test('retargeting a symlinked --root between preview and confirm refuses CLI digest and applyMcpAdd', () => {
  if (process.platform === 'win32') return;
  const repoA = makeRoot();
  const repoB = makeRoot();
  const linkDir = temp();
  const linkRoot = join(linkDir, 'checkout-link');
  symlinkSync(repoA, linkRoot);
  const selectionsPath = join(temp(), 'mcp-selections.json');
  const spec = projectRemoteSpec({ id: 'symlink-target-check' });
  const specPath = specFile(repoA, spec);

  const built = buildMcpAdd({
    root: linkRoot,
    spec,
    selections: emptySelections(),
  });
  const [prevCode, prevOut] = runCli([
    'add', '--root', linkRoot, '--spec', specPath, '--selections-file', selectionsPath,
  ]);
  assert.equal(prevCode, 0);
  const digest = get(pyJsonLoads(prevOut), 'preview_digest') as string;

  // Repoint the symlink to another identical checkout between preview and confirm.
  rmSync(linkRoot);
  symlinkSync(repoB, linkRoot);

  const [confirmCode, , confirmErr] = runCli([
    'add', '--root', linkRoot, '--spec', specPath, '--selections-file', selectionsPath,
    '--confirm', '--preview-digest', digest,
  ]);
  assert.equal(confirmCode, 1);
  assert.match(confirmErr, /digest of the reviewed preview/);
  assert.equal(existsSync(join(repoA, '.agents', 'mcp-requirements.json')), false);
  assert.equal(existsSync(join(repoB, '.agents', 'mcp-requirements.json')), false);

  throwsRefusal(
    () => applyMcpAdd(built, { root: linkRoot, selectionsPath }),
    /checkout root changed since preview/,
  );
  assert.equal(existsSync(join(repoA, '.agents', 'mcp-requirements.json')), false);
  assert.equal(existsSync(join(repoB, '.agents', 'mcp-requirements.json')), false);
});

test('direct argv boundaries and intact quoted shell tokens block smuggled credentials', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const sentinel = 'SEEKRET-999';

  for (const command of [
    ['mcp-server', `--password=$MCP_PASSWORD ${sentinel}`],
    ['mcp-server', `--cookie=session=$MY_SESSION; raw=${sentinel}`],
    ['sh', '-c', `exec mcp-server --password="$MCP_PASSWORD ${sentinel}"`],
    ['sh', '-c', `exec mcp-server --password "$MCP_PASSWORD ${sentinel}"`],
    ['sh', '-c', `exec mcp-server --cookie="session=$MY_SESSION; raw=${sentinel}"`],
    ['sh', '-c', `exec mcp-server -H "Cookie: session=$MY_SESSION; raw=${sentinel}"`],
    ['sh', '-c', `MCP_PASS="$MY_SECRET extra-${sentinel}" exec mcp-server`],
    ['sh', '-c', "exec mcp-server --password '$MCP_PASSWORD'"],
    ['sh', '-c', 'exec mcp-server --password "\\$MCP_PASSWORD"'],
    ['env', 'sh', '-c', `mcp-server --password ${sentinel}`],
  ]) {
    const err = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: {
            version: 1,
            id: 'smuggled-stdio-mcp',
            layer: 'personal',
            connection: { type: 'stdio', command },
            clients: ['claude'],
          },
          selections: emptySelections(),
        }),
      /literal credentials/,
    );
    assert.ok(!err.message.includes(sentinel));
    assert.equal(existsSync(selectionsPath), false);
  }
});

test('home.arpa endpoints are classified local and redacted or refused consistently', () => {
  const root = makeRoot({
    'AGENTS.md': 'repo rules\n',
    'docs/home.arpa/guide.md': 'local\n',
  });
  const selections = emptySelections();

  for (const url of ['https://mcp.home.arpa/mcp', 'https://home.arpa/mcp']) {
    const err = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: projectRemoteSpec({ connection: { type: 'remote', url } }),
          selections,
        }),
      /private, loopback and link-local endpoints stay machine-local/,
    );
    assert.ok(!err.message.includes('home.arpa'));

    const personal = buildMcpAdd({
      root,
      spec: personalRemoteSpec({ connection: { type: 'remote', url } }),
      selections,
    });
    const service = get(personal.preview, 'service') as Record<string, unknown>;
    assert.equal(get(get(service, 'selection'), 'url'), 'https://<redacted-host>');
    noLeak(personal.preview, ['home.arpa'], 'personal home.arpa preview');
  }

  for (const [field, spec] of [
    ['purpose', projectRemoteSpec({ purpose: 'Connect to mcp.home.arpa server.' })],
    [
      'local_config_ref',
      projectRemoteSpec({
        connection: { type: 'remote', local_config_ref: 'home.arpa endpoint config' },
      }),
    ],
    ['guidance', projectRemoteSpec({ guidance: ['docs/home.arpa/guide.md'] })],
    [
      'url path',
      projectRemoteSpec({
        connection: { type: 'remote', url: 'https://public.example.test/mcp.home.arpa/mcp' },
      }),
    ],
  ] as const) {
    const err = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections }),
      /.+/,
    );
    assert.ok(!err.message.includes('home.arpa'), `${field} echoed home.arpa`);
  }

  const personalPurpose = buildMcpAdd({
    root,
    spec: personalRemoteSpec({ purpose: 'Connect to mcp.home.arpa in LAN.' }),
    selections,
  });
  assert.equal(get(get(personalPurpose.preview, 'service'), 'purpose'), '<redacted-purpose>');
  noLeak(personalPurpose.preview, ['home.arpa'], 'personal purpose preview');
});

test('direct stdio env refs align with plan and Antigravity rejects env refs at add time', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);

  for (const command of [
    ['mcp-server', '--password', '$MCP_PASSWORD'],
    ['mcp-server', '--password=$MCP_PASSWORD'],
  ]) {
    throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: {
            version: 1,
            id: 'direct-env-ref-mcp',
            layer: 'personal',
            connection: { type: 'stdio', command },
            clients: ['claude'],
          },
          selections: emptySelections(),
        }),
      /direct credential flags/,
    );
  }

  // Antigravity refuses shell-expanded env refs at add time instead of failing at plan time.
  throwsRefusal(
    () =>
      buildMcpAdd({
        root,
        spec: {
          version: 1,
          id: 'ag-env-ref-mcp',
          layer: 'personal',
          connection: {
            type: 'stdio',
            command: ['sh', '-c', 'exec mcp-server --password "$MCP_PASSWORD"'],
          },
          clients: ['antigravity'],
        },
        selections: emptySelections(),
      }),
    /Antigravity does not expand environment references/,
  );

  // Targets that run the shell wrapper pass both check and plan without unsupported actions.
  spawnSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(
    join(root, '.gitignore'),
    '/.mcp.json\n/.claude/settings.local.json\n/.codex/config.toml\n/opencode.json\n/.agents/mcp-personal.json\n',
  );
  const built = buildMcpAdd({
    root,
    spec: {
      version: 1,
      id: 'shell-clients-mcp',
      layer: 'personal',
      connection: {
        type: 'stdio',
        command: ['sh', '-c', 'exec mcp-server --password "$MCP_PASSWORD"'],
      },
      clients: ['claude', 'codex', 'opencode'],
    },
    selections: emptySelections(),
  });
  applyMcpAdd(built, { root, selectionsPath });
  const machineSelections = readSelections(selectionsPath);
  const report = mc.assess(root, {
    clients: ['claude', 'codex', 'opencode'],
    machineSelections,
  });
  const rows = [...(get(report, 'results') as Iterable<Record<string, unknown>>)]
    .filter((entry) => get(entry, 'service') === 'shell-clients-mcp');
  assert.equal(rows.length, 3);
  assert.ok(rows.every((row) => get(row, 'state') === 'proposed'));

  const plan = mc.buildPlan(
    root,
    {
      'shell-clients-mcp': {
        claude: 'shell-clients-mcp',
        codex: 'shell-clients-mcp',
        opencode: 'shell-clients-mcp',
      },
    },
    { 'shell-clients-mcp': { clients: ['claude', 'codex', 'opencode'] } },
    { clients: ['claude', 'codex', 'opencode'], machineSelections },
  );
  const actions = [...(get(plan, 'actions') as Iterable<Record<string, unknown>>)]
    .filter((entry) => get(entry, 'service') === 'shell-clients-mcp');
  assert.equal(actions.length, 3);
  assert.ok(actions.every((entry) => get(entry, 'action') === 'add'));
});

test('next_steps include --selections in native and T3 plan commands and scope planning cleanly', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);

  const trackerBuilt = buildMcpAdd({
    root,
    spec: projectRemoteSpec({ id: 'tracker', connection: { type: 'remote', url: 'https://tracker.example.test/mcp' } }),
    selections: emptySelections(),
  });
  applyMcpAdd(trackerBuilt, { root, selectionsPath });

  const lintBuilt = buildMcpAdd({
    root,
    spec: projectRemoteSpec({
      id: 'lint',
      connection: { type: 'remote', url: 'https://lint.example.test/mcp' },
      clients: ['claude'],
    }),
    selections: emptySelections(),
  });
  applyMcpAdd(lintBuilt, { root, selectionsPath });
  const lintSteps = get(lintBuilt.preview, 'next_steps') as string[];
  const nativePlanStep = lintSteps.find((step) => step.includes(' plan ')) as string;
  assert.ok(nativePlanStep.includes('--selections REVIEWED_SELECTIONS_JSON'));

  const t3Built = buildMcpAdd({
    root,
    spec: personalRemoteSpec({ id: 't3-remote', clients: ['t3'] }),
    selections: emptySelections(),
  });
  const t3Steps = get(t3Built.preview, 'next_steps') as string[];
  const t3PlanStep = t3Steps.find((step) => step.includes(' plan ')) as string;
  assert.ok(t3PlanStep.includes('--selections REVIEWED_SELECTIONS_JSON'));

  // Passing --selections ["lint"] scopes plan strictly to lint (never pulling in tracker).
  const mappingFile = join(temp(), 'mapping.json');
  const selectionsFile = join(temp(), 'selections.json');
  const outPlan = join(temp(), 'plan.json');
  writeFileSync(mappingFile, `${JSON.stringify({ lint: { claude: 'lint' } }, null, 2)}\n`);
  writeFileSync(selectionsFile, `${JSON.stringify(['lint'], null, 2)}\n`);
  const [planCode, , planErr] = runCli([
    'plan', '--root', root, '--clients', 'claude',
    '--mapping', mappingFile,
    '--selections', selectionsFile,
    '--out', outPlan,
  ]);
  assert.equal(planCode, 0, planErr);
  const plan = pyJsonLoads(readFileSync(outPlan, 'utf8'));
  const actions = [...(get(plan, 'actions') as Iterable<Record<string, unknown>>)];
  assert.deepEqual(
    actions.map((entry) => get(entry, 'service')),
    ['lint'],
  );
});

test('unrecognized launchers and eval refuse literal credentials without echo', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const sentinel = 'SEEKRET999';

  for (const command of [
    ['uv', 'run', 'sh', '-c', `mcp-server --token ${sentinel}`],
    ['npx', '-y', '-c', `mcp-server --token ${sentinel}`],
    ['docker', 'run', '--rm', 'img', 'sh', '-c', `mcp-server --token ${sentinel}`],
    ['sh', '-c', `eval "mcp-server --token ${sentinel}"`],
    ['sh', '-c', `eval mcp-server --token ${sentinel}`],
    ['xargs', '-I{}', 'sh', '-c', `mcp-server --token ${sentinel}`],
    ['ssh', 'host', `mcp-server --token ${sentinel}`],
    ['mcp-server', '--args', `--token ${sentinel}`],
  ]) {
    const err = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: {
            version: 1,
            id: 'wrapper-secret-mcp',
            layer: 'personal',
            connection: { type: 'stdio', command },
            clients: ['claude'],
          },
          selections: emptySelections(),
        }),
      /literal credentials/,
    );
    assert.ok(!err.message.includes(sentinel));
    assert.equal(existsSync(selectionsPath), false);
  }
});

test('ANSI-C quotes, locale quotes, and concatenated env-ref literals refuse while unconcatenated env refs pass', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const sentinel = 'SEEKRET999';

  for (const command of [
    ['sh', '-c', `exec mcp-server --password $'${sentinel}'`],
    ['bash', '-c', `exec mcp-server --password $"${sentinel}"`],
    ['sh', '-c', `exec mcp-server --token "$MCP_PASSWORD"${sentinel}`],
    ['sh', '-c', `exec mcp-server --token $MCP_PASSWORD'${sentinel}'`],
    ['sh', '-c', `exec mcp-server --token="$MCP_PASSWORD"${sentinel}`],
    ['sh', '-c', `MCP_PASS="$MY_SECRET"${sentinel} exec mcp-server`],
    ['sh', '-c', `exec mcp-server -H "Cookie: session=$MY_SESSION"${sentinel}`],
  ]) {
    const err = throwsRefusal(
      () =>
        buildMcpAdd({
          root,
          spec: {
            version: 1,
            id: 'concat-secret-mcp',
            layer: 'personal',
            connection: { type: 'stdio', command },
            clients: ['claude'],
          },
          selections: emptySelections(),
        }),
      /literal credentials/,
    );
    assert.ok(!err.message.includes(sentinel));
    assert.equal(existsSync(selectionsPath), false);
  }

  for (const [id, command] of [
    ['ok-pw', ['sh', '-c', 'exec mcp-server --password "$MCP_PASSWORD"']],
    ['ok-pw-braces', ['sh', '-c', 'exec mcp-server --password "${MCP_PASSWORD}"']],
    ['ok-pw-eq', ['sh', '-c', 'exec mcp-server --password="$MCP_PASSWORD"']],
    ['ok-env', ['sh', '-c', 'MCP_PASS="$MY_SECRET" exec mcp-server']],
    ['ok-cookie', ['sh', '-c', 'exec mcp-server -H "Cookie: session=$MY_SESSION"']],
  ] as const) {
    const built = buildMcpAdd({
      root,
      spec: {
        version: 1,
        id,
        layer: 'personal',
        connection: { type: 'stdio', command },
        clients: ['claude'],
      },
      selections: emptySelections(),
    });
    assert.equal(get(get(built.preview, 'service'), 'id'), id);
  }
});

test('trailing =/: values, non-env-ref shell assignments, and nested scripts refuse literal credentials without echo', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const specDir = temp();
  const sentinel = 'SEEKRET999';

  const smugglingCommands: string[][] = [
    ['mcp-server', `--args=--token ${sentinel}`],
    ['env', `SERVER_OPTS=--api-key ${sentinel}`, 'mcp-server'],
    ['sh', '-c', `SERVER_OPTS="--token ${sentinel}" exec mcp-server`],
    ['sh', '-c', `X="--token ${sentinel}"; exec mcp-server $X`],
    ['sh', '-c', `exec mcp-server --args="--token ${sentinel}"`],
    ['sh', '-c', `CMD="sh -c 'mcp-server --token ${sentinel}'"; exec mcp-server`],
    ['mcp-server', `--args=--token=${sentinel}`],
    ['env', `SERVER_OPTS=--api-key=${sentinel}`, 'mcp-server'],
    ['env', `WRAPPER=API_KEY=${sentinel}`, 'mcp-server'],
    ['mcp-server', `--extra=X-Api-Key:${sentinel}`],
    ['sh', '-c', `exec mcp-server "foo --token ${sentinel} X=$MY_VAR"`],
    ['sh', '-c', `exec mcp-server "--token ${sentinel} myToken=$MY_TOKEN"`],
    ['sh', '-c', `exec mcp-server --header="Cookie: --token ${sentinel} x=$MY_VAR"`],
    ['mcp-server', `-eAPI_KEY=${sentinel}`],
  ];

  smugglingCommands.forEach((command, idx) => {
    const spec = {
      version: 1,
      id: `eq-smuggle-${idx}`,
      layer: 'personal',
      connection: { type: 'stdio', command },
      clients: ['claude'],
    };
    const err = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections: emptySelections() }),
      /literal credentials/,
    );
    assert.ok(!err.message.includes(sentinel));

    const specPath = join(specDir, `spec-${idx}.json`);
    writeFileSync(specPath, `${JSON.stringify(spec, null, 2)}\n`);
    const [cliCode, cliOut, cliErr] = runCli([
      'add',
      '--root',
      root,
      '--spec',
      specPath,
      '--selections-file',
      selectionsPath,
    ]);
    assert.notEqual(cliCode, 0);
    assert.match(cliErr, /literal credentials/);
    assert.ok(!cliOut.includes(sentinel));
    assert.ok(!cliErr.includes(sentinel));
    assert.equal(existsSync(selectionsPath), false);
    assert.deepEqual(readdirSync(root), ['AGENTS.md']);
  });

  for (const [id, command] of [
    [
      'benign-shell-path-and-flags',
      ['sh', '-c', 'export PATH="$HOME/bin:$PATH"; exec mcp-server --profile=dev-local --flag=--oauth'],
    ],
    [
      'benign-multi-eq-and-url',
      [
        'mcp-server',
        '--filter=type=issue,state=open,org=foo,repo=bar,sort=updated',
        '--url=https://api.example.com/v1?mode=read&limit=10',
      ],
    ],
    ['benign-docker-env-flag', ['sh', '-c', 'exec docker run --env=API_KEY=$MY_KEY img']],
  ] as const) {
    const built = buildMcpAdd({
      root,
      spec: {
        version: 1,
        id,
        layer: 'personal',
        connection: { type: 'stdio', command },
        clients: ['claude'],
      },
      selections: emptySelections(),
    });
    assert.equal(get(get(built.preview, 'service'), 'id'), id);
  }
});

test('glued short env flags, depth limit, comma/colon lists, aligned flag names, and --cookie env-ref lists validate cleanly', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const specDir = temp();
  const sentinel = 'SEEKRET999';

  const smugglingCommands: string[][] = [
    ['mcp-server', `-eSECRET_KEY=${sentinel}`],
    ['mcp-server', `-eAWS_SECRET_ACCESS_KEY=${sentinel}`],
    ['mcp-server', `-eACCESS_KEY=${sentinel}`],
    ['mcp-server', `-ePRIVATE_KEY=${sentinel}`],
    ['mcp-server', `-eSESSION_ID=${sentinel}`],
    ['mcp-server', `-eCOOKIE=${sentinel}`],
    ['mcp-server', `-eAUTH=${sentinel}`],
    ['sh', '-c', `exec docker run -eSECRET_KEY=${sentinel} img`],
    ['mcp-server', `--a=--b=--c=--d=--e=--token=${sentinel}`],
    ['env', `A=B=C=D=E=API_KEY=${sentinel}`, 'mcp-server'],
    ['mcp-server', `--args=--verbose,--token=${sentinel}`],
    ['mcp-server', `--verbose,--token=${sentinel}`],
    ['mcp-server', `opts:--token ${sentinel}`],
    ['mcp-server', `opts:API_KEY=${sentinel}`],
    ['mcp-server', `a:b:X-Api-Key:${sentinel}`],
    ['mcp-server', '--aws-secret-access-key', sentinel],
    ['mcp-server', `--access-key=${sentinel}`],
    ['mcp-server', `--signing-key=${sentinel}`],
    ['mcp-server', `--session-id=${sentinel}`],
    ['sh', '-c', `exec mcp-server --cookie="session=$SESSION; csrf=${sentinel}"`],
    ['sh', '-c', `exec mcp-server --cookie "session=$SESSION; csrf=${sentinel}"`],
  ];

  smugglingCommands.forEach((command, idx) => {
    const spec = {
      version: 1,
      id: `r16-smuggle-${idx}`,
      layer: 'personal',
      connection: { type: 'stdio', command },
      clients: ['claude'],
    };
    const err = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections: emptySelections() }),
      /literal credentials/,
    );
    assert.ok(!err.message.includes(sentinel));

    const specPath = join(specDir, `r16-spec-${idx}.json`);
    writeFileSync(specPath, `${JSON.stringify(spec, null, 2)}\n`);
    const [cliCode, cliOut, cliErr] = runCli([
      'add',
      '--root',
      root,
      '--spec',
      specPath,
      '--selections-file',
      selectionsPath,
    ]);
    assert.notEqual(cliCode, 0);
    assert.match(cliErr, /literal credentials/);
    assert.ok(!cliOut.includes(sentinel));
    assert.ok(!cliErr.includes(sentinel));
    assert.equal(existsSync(selectionsPath), false);
    assert.deepEqual(readdirSync(root), ['AGENTS.md']);
  });

  for (const [id, command] of [
    ['benign-glued-short-env-ref', ['sh', '-c', 'exec docker run -eSECRET_KEY=$MY_KEY img']],
    ['benign-cookie-eq-list', ['sh', '-c', 'exec mcp-server --cookie="session=$SESSION; csrf=$CSRF"']],
    ['benign-cookie-space-list', ['sh', '-c', 'exec mcp-server --cookie "session=$SESSION; csrf=$CSRF"']],
    [
      'benign-tls-key-and-lists',
      [
        'mcp-server',
        '--key=/etc/tls/server.key',
        '--tls-key=/etc/tls/client.key',
        '--scopes=repo:read,issues:write',
        '--mount=type=secret,id=mysecret',
        '-v/a:/b:ro',
        '-Dconfig=a=b',
      ],
    ],
    [
      'benign-long-path-url-tok-auth',
      [
        'sh',
        '-c',
        'export PATH="/opt/a:/opt/b:/opt/c:/opt/d:/opt/e:/opt/f:$PATH"; exec mcp-server --url="https://api.example.com:8443/v1?mode=read&limit=10" --token-file=/etc/tok --auth-mode=oauth',
      ],
    ],
  ] as const) {
    const built = buildMcpAdd({
      root,
      spec: {
        version: 1,
        id,
        layer: 'personal',
        connection: { type: 'stdio', command },
        clients: ['claude'],
      },
      selections: emptySelections(),
    });
    assert.equal(get(get(built.preview, 'service'), 'id'), id);
  }
});

test('scheme-agnostic URL/DSN credentials and dotted credential keys refuse while shell env refs and benign URLs pass', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const specDir = temp();
  const sentinel = 'SEEKRET999';

  const smugglingCommands: string[][] = [
    ['npx', '-y', '@modelcontextprotocol/server-postgres', `postgresql://user:${sentinel}@localhost/mydb`],
    ['mcp-server', `redis://:${sentinel}@localhost:6379/0`],
    ['mcp-server', `mongodb+srv://u:${sentinel}@cluster0.example.net/db`],
    ['mcp-server', '--dsn', `mysql://root:${sentinel}@127.0.0.1/db`],
    ['mcp-server', `--dsn=mysql://root:${sentinel}@127.0.0.1/db`],
    ['mcp-server', `jdbc:postgresql://user:${sentinel}@localhost:5432/mydb`],
    ['mcp-server', `postgresql://user%3A${sentinel}@localhost/mydb`],
    ['mcp-server', `postgresql://localhost/mydb?password=${sentinel}`],
    ['mcp-server', `postgresql://ghp_${sentinel}@localhost/mydb`],
    ['mcp-server', 'postgresql://0123456789abcdef0123456789abcdef@localhost/mydb'],
    ['npx', '-y', '@modelcontextprotocol/server-postgres', 'postgresql://u:$PGPASSWORD@localhost/mydb'],
    ['sh', '-c', "exec mcp-server 'postgresql://u:$PGPASSWORD@localhost/mydb'"],
    ['sh', '-c', 'exec mcp-server "postgresql://u:\\$PGPASSWORD@localhost/mydb"'],
    ['sh', '-c', `exec mcp-server "postgresql://u:\${PGPASSWORD:-${sentinel}}@localhost/mydb"`],
    ['sh', '-c', `exec mcp-server "postgresql://u:$PGPASSWORD@localhost/mydb;API_KEY=${sentinel}"`],
    ['sh', '-c', `exec mcp-server "postgresql://u:$PGPASSWORD@localhost/mydb?password=${sentinel}"`],
    ['java', '-jar', 'mcp.jar', `--spring.datasource.password=${sentinel}`],
    ['java', '-jar', 'mcp.jar', '--spring.datasource.password', sentinel],
    ['java', '-jar', 'mcp.jar', `-Dspring.datasource.password=${sentinel}`],
    ['mcp-server', `db.password=${sentinel}`],
    ['mcp-server', `--github.token=${sentinel}`],
    ['mcp-server', `--config.api_key=${sentinel}`],
    ['mcp-server', `--app.secret=${sentinel}`],
    ['mcp-server', `--auth.bearer=${sentinel}`],
    ['mcp-server', `--app.api.key=${sentinel}`],
    ['mcp-server', `config.session.id=${sentinel}`],
  ];

  smugglingCommands.forEach((command, idx) => {
    const spec = {
      version: 1,
      id: `r17-smuggle-${idx}`,
      layer: 'personal',
      connection: { type: 'stdio', command },
      clients: ['claude'],
    };
    const err = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections: emptySelections() }),
      /literal credentials/,
    );
    assert.ok(!err.message.includes(sentinel));

    const specPath = join(specDir, `r17-spec-${idx}.json`);
    writeFileSync(specPath, `${JSON.stringify(spec, null, 2)}\n`);
    const [cliCode, cliOut, cliErr] = runCli([
      'add',
      '--root',
      root,
      '--spec',
      specPath,
      '--selections-file',
      selectionsPath,
    ]);
    assert.notEqual(cliCode, 0);
    assert.match(cliErr, /literal credentials/);
    assert.ok(!cliOut.includes(sentinel));
    assert.ok(!cliErr.includes(sentinel));
    assert.equal(existsSync(selectionsPath), false);
    assert.deepEqual(readdirSync(root), ['AGENTS.md']);
  });

  for (const [id, command] of [
    [
      'benign-pg-env-ref',
      ['sh', '-c', 'exec npx -y @modelcontextprotocol/server-postgres "postgresql://u:$PGPASSWORD@localhost/mydb"'],
    ],
    [
      'benign-pg-braced-query',
      ['sh', '-c', 'exec npx -y @modelcontextprotocol/server-postgres "postgresql://u:${PGPASSWORD}@localhost:5432/mydb?sslmode=require&application_name=mcp"'],
    ],
    [
      'benign-redis-env-ref',
      ['sh', '-c', 'exec mcp-server --dsn="redis://:$REDIS_PASSWORD@localhost:6379/0"'],
    ],
    [
      'benign-jdbc-env-ref',
      ['sh', '-c', 'exec java -jar mcp.jar --jdbc-url="jdbc:postgresql://u:$PGPASSWORD@localhost/mydb"'],
    ],
    [
      'benign-pg-no-pass',
      ['npx', '-y', '@modelcontextprotocol/server-postgres', 'postgresql://postgres@localhost:5432/mydb?sslmode=require'],
    ],
    [
      'benign-pg-dsn-no-pass',
      ['sh', '-c', 'exec mcp-server --dsn="postgresql://postgres@localhost:5432/mydb?sslmode=require&application_name=mcp"'],
    ],
    [
      'benign-ssh-file-sqlite',
      ['mcp-server', 'ssh://git@github.com/owner/repo.git', 'file:///Users/dev/project/config.json', 'sqlite:///tmp/app.db'],
    ],
    [
      'benign-dotted-env-refs',
      ['sh', '-c', 'exec java -jar mcp.jar --spring.datasource.password="$DB_PASS" -Dspring.datasource.password="$DB_PASS" db.password="$DB_PASS"'],
    ],
    [
      'benign-dotted-non-secret',
      [
        'java',
        '-jar',
        'mcp.jar',
        '--server.ssl.key=/etc/tls.key',
        '-Dserver.ssl.key=/etc/tls.key',
        '-Dspring.profiles.active=dev',
        '--spring.security.oauth2=enabled',
        '--app.token-file=/etc/tok',
        '--app.auth-mode=oauth',
      ],
    ],
  ] as const) {
    const built = buildMcpAdd({
      root,
      spec: {
        version: 1,
        id,
        layer: 'personal',
        connection: { type: 'stdio', command },
        clients: ['claude'],
      },
      selections: emptySelections(),
    });
    assert.equal(get(get(built.preview, 'service'), 'id'), id);
  }
});

test('nested URLs, trailing comma/path smuggling, sslpassword, spaced/subst userinfo, indexed dotted keys, and logging levels validate cleanly', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const specDir = temp();
  const sentinel = 'SEEKRET999';

  const smugglingCommands: string[][] = [
    ['sh', '-c', `exec mcp "postgresql://u:$PGPASSWORD@h/db,https://u:${sentinel}@x.example.com/"`],
    ['sh', '-c', `exec mcp "postgresql://u:$PGPASSWORD@h/db,API_KEY=${sentinel}"`],
    ['sh', '-c', `exec mcp "postgresql://u:$PGPASSWORD@h/db,--token=${sentinel}"`],
    ['sh', '-c', 'exec mcp "postgresql://u:$PGPASSWORD@h/db,--token"'],
    ['sh', '-c', `exec mcp "postgresql://u:$PGPASSWORD@h/db,redis://:${sentinel}@h/0"`],
    ['sh', '-c', `exec mcp --dsn="postgresql://u:$PGPASSWORD@h/db,mysql://root:${sentinel}@h/db"`],
    ['sh', '-c', `exec mcp "postgresql://u:$PGPASSWORD@h/redis://:${sentinel}@h/0"`],
    ['sh', '-c', `exec mcp "postgresql://u:$PGPASSWORD@h/db?fb=redis://:${sentinel}@h/0"`],
    ['sh', '-c', `exec mcp "postgresql://u:$PGPASSWORD@h/db/API_KEY=${sentinel}"`],
    ['mcp', `s3://bucket/redis://:${sentinel}@h/0`],
    ['mcp', `https://example.com/redis://:${sentinel}@h/0`],
    ['mcp', `https://example.com,https://u:${sentinel}@b.example.com/`],
    ['mcp', `postgresql://u@h/db/API_KEY=${sentinel}`],
    ['mcp', `postgresql://u@h/db?sslpassword=${sentinel}`],
    ['mcp', `https://example.com/mcp?sslpassword=${sentinel}`],
    ['sh', '-c', `exec mcp "postgresql://u:\`echo ${sentinel}\`@h/db"`],
    ['sh', '-c', `exec mcp "https://u:\`echo ${sentinel}\`@h/db"`],
    ['sh', '-c', `exec mcp "postgresql://u:$(echo ${sentinel})@h/db"`],
    ['sh', '-c', `exec mcp "postgresql://u:my ${sentinel}@h/db"`],
    ['java', '-jar', 'mcp.jar', `--app.clients[0].client-secret=${sentinel}`],
    ['java', '-jar', 'mcp.jar', `-Dapp.clients[0].password=${sentinel}`],
    ['mcp', `--.password=${sentinel}`],
    ['java', '-jar', 'mcp.jar', `-Dlogging.level.org.apache.http.auth=${sentinel}`],
  ];

  smugglingCommands.forEach((command, idx) => {
    const spec = {
      version: 1,
      id: `r18-smuggle-${idx}`,
      layer: 'personal',
      connection: { type: 'stdio', command },
      clients: ['claude'],
    };
    const err = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections: emptySelections() }),
      /literal credentials/,
    );
    assert.ok(!err.message.includes(sentinel));

    const specPath = join(specDir, `r18-spec-${idx}.json`);
    writeFileSync(specPath, `${JSON.stringify(spec, null, 2)}\n`);
    const [cliCode, cliOut, cliErr] = runCli([
      'add',
      '--root',
      root,
      '--spec',
      specPath,
      '--selections-file',
      selectionsPath,
    ]);
    assert.notEqual(cliCode, 0);
    assert.match(cliErr, /literal credentials/);
    assert.ok(!cliOut.includes(sentinel));
    assert.ok(!cliErr.includes(sentinel));
    assert.equal(existsSync(selectionsPath), false);
    assert.deepEqual(readdirSync(root), ['AGENTS.md']);
  });

  for (const [id, command] of [
    [
      'benign-mongodb-multihost-env-ref',
      ['sh', '-c', 'exec mcp "mongodb://u:$MONGO_PASS@host1:27017,host2:27017/mydb"'],
    ],
    [
      'benign-nested-query-url',
      ['mcp', 'https://example.com/v1?next=https://other.example/ok&fields=id,name'],
    ],
    [
      'benign-logging-level-and-indexed-client',
      [
        'java',
        '-jar',
        'mcp.jar',
        '-Dlogging.level.org.apache.http.auth=DEBUG',
        '--logging.level.org.apache.http.auth=INFO',
        '--app.clients[0].name=primary',
      ],
    ],
    [
      'benign-indexed-client-secret-env-ref',
      ['sh', '-c', 'exec java -jar mcp.jar --app.clients[0].client-secret="$CLIENT_SECRET"'],
    ],
  ] as const) {
    const built = buildMcpAdd({
      root,
      spec: {
        version: 1,
        id,
        layer: 'personal',
        connection: { type: 'stdio', command },
        clients: ['claude'],
      },
      selections: emptySelections(),
    });
    assert.equal(get(get(built.preview, 'service'), 'id'), id);
  }
});

test('Spring bracket map keys and whitespace in URL usernames validate cleanly', () => {
  const root = makeRoot();
  const selectionsPath = selectionsPathFor(root);
  const specDir = temp();
  const sentinel = 'SEEKRET999';

  const smugglingCommands: string[][] = [
    ['java', '-jar', 'mcp.jar', `--app.clients[a.b].password=${sentinel}`],
    ['java', '-jar', 'mcp.jar', `--app.clients[/key1].password=${sentinel}`],
    ['java', '-jar', 'mcp.jar', `-Dapp.clients[a.b].client-secret=${sentinel}`],
    ['java', '-jar', 'mcp.jar', `--spring.datasource.hikari.data-source-properties[ssl.password]=${sentinel}`],
    ['env', `app.clients[a.b].password=${sentinel}`, 'mcp'],
    ['sh', '-c', `exec java -jar mcp.jar --app.clients[a.b].password=${sentinel}`],
    ['java', '-jar', 'mcp.jar', `--app.clients[*].password=${sentinel}`],
    ['mcp', `props[password]=${sentinel}`],
    ['mcp', `postgresql://u x:${sentinel}@h/db`],
    ['mcp', `https://u x:${sentinel}@h/db`],
    ['mcp', `postgresql:// :${sentinel}@h/db`],
    ['sh', '-c', `exec mcp "postgresql://u x:${sentinel}@h/db"`],
    ['mcp', `https://api.example.com:8443 u:${sentinel}@h/db`],
  ];

  smugglingCommands.forEach((command, idx) => {
    const spec = {
      version: 1,
      id: `r19-smuggle-${idx}`,
      layer: 'personal',
      connection: { type: 'stdio', command },
      clients: ['claude'],
    };
    const err = throwsRefusal(
      () => buildMcpAdd({ root, spec, selections: emptySelections() }),
      /literal credentials/,
    );
    assert.ok(!err.message.includes(sentinel));

    const specPath = join(specDir, `r19-spec-${idx}.json`);
    writeFileSync(specPath, `${JSON.stringify(spec, null, 2)}\n`);
    const [cliCode, cliOut, cliErr] = runCli([
      'add',
      '--root',
      root,
      '--spec',
      specPath,
      '--selections-file',
      selectionsPath,
    ]);
    assert.notEqual(cliCode, 0);
    assert.match(cliErr, /literal credentials/);
    assert.ok(!cliOut.includes(sentinel));
    assert.ok(!cliErr.includes(sentinel));
    assert.equal(existsSync(selectionsPath), false);
    assert.deepEqual(readdirSync(root), ['AGENTS.md']);
  });

  for (const [id, command] of [
    [
      'benign-spring-bracket-env-refs',
      ['sh', '-c', 'exec java -jar mcp.jar --app.clients[a.b].password="$DB_PASS" --spring.datasource.hikari.data-source-properties[ssl.password]="$SSL_PASS"'],
    ],
    [
      'benign-spring-bracket-non-secret',
      ['java', '-jar', 'mcp.jar', '--app.clients[a.b].name=primary', '--app.clients[/key1].host=localhost', 'props[host]=localhost'],
    ],
    [
      'benign-host-port-plus-email',
      ['mcp', 'https://api.example.com:8443 user@example.com'],
    ],
    [
      'benign-ipv6-pg-env-ref',
      ['sh', '-c', 'exec mcp "postgresql://u:$PGPASSWORD@[::1]:5432/mydb"'],
    ],
  ] as const) {
    const built = buildMcpAdd({
      root,
      spec: {
        version: 1,
        id,
        layer: 'personal',
        connection: { type: 'stdio', command },
        clients: ['claude'],
      },
      selections: emptySelections(),
    });
    assert.equal(get(get(built.preview, 'service'), 'id'), id);
  }
});
