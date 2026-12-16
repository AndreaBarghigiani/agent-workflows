// Node counterpart of tests/test_mcp_configure.py for the
// scripts/mcp_configure.ts port (issue #116). Test names keep the
// Python method names; the class-to-test mapping lives in
// docs/node-port.md.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as mc from '../scripts/mcp_configure.ts';
import { jsonDumps, parseJsonc, tomlLoads } from '../scripts/memory_connections.ts';
import { pyJsonLoads } from '../scripts/lib/pyloads.ts';
import { OPENCODE_PROJECT_PATHS } from '../scripts/lib/opencode_config.ts';
import type { McpSelections } from '../scripts/mcp_selections.ts';
import { ValueError } from '../scripts/lib/pyerrors.ts';
import {
  discoverMcpRegistrations,
  endpointReport,
} from '../scripts/mcp_discover.ts';

const ROOT = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(ROOT);
const FIXTURES = join(ROOT, 'fixtures', 'mcp-configure');
const PROJECT = join(FIXTURES, 'project');
const APPLY_PROJECT = join(FIXTURES, 'apply', 'project');
const APPLY_BARE = join(FIXTURES, 'apply', 'bare');
const SENTINEL = 'SECRET_SENTINEL-do-not-emit';
const REVIEW_SENTINEL = 'SECRET_SENTINEL_REVIEW';
const SCRIPT = join(REPO, 'scripts', 'mcp_configure.ts');

const MACHINE = {
  name: 'workstation',
  env: new Set(['TRACKER_API_TOKEN', 'LINT_MCP_COMMAND',
    'LINT_BACKEND_TOKEN']),
  executables: new Set(['npx']),
  local_config_refs: {
    'machine-local memory profile': {
      endpoint: 'https://memory.example.test/mcp',
    },
    LINT_MCP_COMMAND: { command: ['lint-mcp', '--stdio'] },
  },
};

const MAPPING = {
  'basic-memory': {
    claude: 'basic_memory_nas', codex: 'memory', opencode: 'memory',
  },
  'issue-tracker': {
    claude: 'tracker', codex: 'tracker', opencode: 'tracker',
  },
  'local-lint': { claude: 'lint', codex: 'lint', opencode: 'lint' },
  'docs-api': { claude: 'weird', codex: 'experimental', opencode: 'mystery' },
};

const APPLY_MACHINE = {
  name: 'apply-machine',
  env: new Set(['TRACKER_API_TOKEN', 'LINT_MCP_COMMAND',
    'LINT_BACKEND_TOKEN', 'PARTNER_TOKEN']),
  executables: new Set(['lint-mcp', 'npx', 'secret-runner']),
  local_config_refs: {
    'machine-local memory profile': {
      endpoint: 'https://memory.example.test/mcp',
    },
    LINT_MCP_COMMAND: { command: ['lint-mcp', '--stdio'] },
  },
};

const APPLY_MAPPING = {
  memory: { claude: 'mem', codex: 'mem', opencode: 'mem' },
  tracker: { claude: 'tracker', codex: 'tracker', opencode: 'tracker' },
  lint: { claude: 'lint', codex: 'lint', opencode: 'lint' },
  blocked: { claude: 'blocked', codex: 'blocked', opencode: 'blocked' },
  moved: { claude: 'moved', codex: 'moved', opencode: 'moved' },
  'partner-api': { claude: 'partner', codex: 'partner', opencode: 'partner' },
  shadowed: { opencode: 'shadowed' },
  'oauth-docs': {
    claude: 'oauth-docs', codex: 'oauth-docs', opencode: 'oauth-docs',
  },
};

const DESTINATIONS = [
  '.mcp.json', '.codex/config.toml', 'opencode.json',
  '.claude/settings.local.json',
];

type Dict = Record<string, unknown> | Map<string, unknown>;

/** `mapping[key]` over the Map/object dicts the module returns. */
function get(mapping: unknown, key: string): unknown {
  if (mapping instanceof Map) return mapping.get(key);
  return (mapping as Record<string, unknown>)[key];
}

function has(mapping: unknown, key: string): boolean {
  return mapping instanceof Map
    ? mapping.has(key)
    : Object.hasOwn(mapping as Record<string, unknown>, key);
}

function keysOf(mapping: unknown): string[] {
  return mapping instanceof Map
    ? [...mapping.keys()]
    : Object.keys(mapping as Record<string, unknown>);
}

function set(mapping: unknown, key: string, value: unknown): void {
  if (mapping instanceof Map) mapping.set(key, value);
  else (mapping as Record<string, unknown>)[key] = value;
}

/** Recursively convert Map-based parse results into plain objects. */
function toPlain(value: unknown): unknown {
  if (value instanceof Map) {
    return Object.fromEntries(
      [...value.entries()].map(([key, member]) => [key, toPlain(member)]),
    );
  }
  if (Array.isArray(value)) return value.map(toPlain);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, member]) => [key, toPlain(member)]),
    );
  }
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Set) return [...value];
  return value;
}

/** Every string anywhere inside `structure` (the Python `strings` helper). */
function strings(node: unknown): string[] {
  if (node instanceof Map) {
    return [...node.values()].flatMap(strings);
  }
  if (Array.isArray(node)) return node.flatMap(strings);
  if (node !== null && typeof node === 'object' && !(node instanceof Set)) {
    return Object.values(node).flatMap(strings);
  }
  if (node instanceof Set) return [...node].flatMap(strings);
  return typeof node === 'string' ? [node] : [];
}

function assess(
  overrides: {
    machine?: unknown;
    mapping?: unknown;
    clients?: string[];
    root?: string;
  } = {},
): Dict {
  const options: {
    machine?: Dict;
    mapping?: unknown;
    clients?: string[];
  } = {
    machine:
      overrides.machine === undefined
        ? (structuredClone({
            ...MACHINE,
            env: [...MACHINE.env],
            executables: [...MACHINE.executables],
          }) as unknown as Dict)
        : (overrides.machine as Dict),
    mapping: overrides.mapping ?? MAPPING,
  };
  if (overrides.clients) options.clients = overrides.clients;
  return mc.assess(overrides.root ?? PROJECT, options);
}

function result(report: Dict, service: string, client: string): Dict {
  for (const entry of get(report, 'results') as Dict[]) {
    if (get(entry, 'service') === service && get(entry, 'client') === client) {
      return entry;
    }
  }
  assert.fail(`no result for ${service}/${client}`);
}

function action(plan: Dict, service: string, client: string): Dict {
  for (const entry of get(plan, 'actions') as Dict[]) {
    if (get(entry, 'service') === service && get(entry, 'client') === client) {
      return entry;
    }
  }
  assert.fail(`no action for ${service}/${client}`);
}

function confirm(
  plan: Dict,
  resolutions?: Record<string, Dict>,
): Dict {
  set(plan, 'confirmed', true);
  for (const [pair, resolution] of Object.entries(resolutions ?? {})) {
    const [service, client] = pair.split(' ');
    set(action(plan, service, client), 'resolution', resolution);
  }
  return plan;
}

/** `assertRaisesRegex(ValueError, pattern)`; returns the exception. */
function throwsRegex(fn: () => void, pattern?: RegExp): Error {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(
    thrown instanceof ValueError,
    `expected ValueError, got ${String(thrown)}`,
  );
  if (pattern !== undefined) assert.match(thrown.message, pattern);
  return thrown;
}

/** `contextlib.redirect_stdout`/`redirect_stderr` over `main`. */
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
    const code = mc.main(argv);
    return [code, out.join(''), err.join('')];
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.stdout.write = originalWrite;
    process.stderr.write = originalErrWrite;
  }
}

function makeTemp(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'mcp-configure-')));
}

function readJson(path: string): unknown {
  return pyJsonLoads(readFileSync(path, 'utf8'));
}

function writeTextFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function copyBareProject(temp: string): string {
  const root = join(temp, 'project');
  cpSync(APPLY_BARE, root, { recursive: true });
  return root;
}

type UnusualTargetKind =
  | 'fifo'
  | 'broken-link'
  | 'directory'
  | 'symlink-regular';

const UNUSUAL_TARGET_DESCRIPTIONS: Record<string, string> = {
  fifo: 'a named pipe',
  'broken-link': 'a broken symbolic link',
  directory: 'a directory',
};

function createUnusualTarget(file: string, kind: UnusualTargetKind): void {
  mkdirSync(dirname(file), { recursive: true });
  if (kind === 'fifo') {
    const fifo = spawnSync('mkfifo', [file], { encoding: 'utf8' });
    assert.equal(fifo.status, 0, fifo.stderr);
  } else if (kind === 'broken-link') {
    symlinkSync('missing-target', file);
  } else if (kind === 'directory') {
    mkdirSync(file);
  } else {
    const leaf = file.split('/').pop() as string;
    writeTextFile(`${file}.target`, '');
    symlinkSync(`${leaf}.target`, file);
  }
}

function unusualTargetRemains(file: string, kind: UnusualTargetKind): boolean {
  const stats = lstatSync(file);
  if (kind === 'fifo') return stats.isFIFO();
  if (kind === 'directory') return stats.isDirectory();
  return stats.isSymbolicLink();
}

// --- InspectionTests ----------------------------------------------------

test('test_parses_each_client_kind', () => {
  const snapshot = mc.inspectProject(PROJECT);
  const claude = get(get(snapshot, 'claude'), 'entries');
  assert.equal(get(get(claude, 'basic_memory_nas'), 'transport'), 'remote');
  assert.equal(get(get(claude, 'lint'), 'transport'), 'stdio');
  const codex = get(get(snapshot, 'codex'), 'entries');
  assert.equal(get(get(codex, 'tracker'), 'transport'), 'remote');
  assert.equal(get(get(codex, 'lint'), 'transport'), 'stdio');
  const opencode = get(get(snapshot, 'opencode'), 'entries');
  assert.equal(get(get(opencode, 'memory'), 'transport'), 'remote');
  assert.equal(get(get(opencode, 'lint'), 'transport'), 'stdio');
});

test('test_entries_emit_allowlisted_data_only', () => {
  const snapshot = mc.inspectProject(PROJECT);
  const lint = get(get(get(snapshot, 'claude'), 'entries'), 'lint');
  assert.equal(get(lint, 'command'), 'lint-mcp');
  assert.equal(get(lint, 'args'), 1);
  assert.deepEqual(get(lint, 'env_names'), ['LINT_BACKEND_TOKEN']);
  const tracker = get(get(get(snapshot, 'claude'), 'entries'), 'tracker');
  assert.deepEqual(get(tracker, 'header_names'), ['Authorization']);
  assert.deepEqual(get(tracker, 'env_refs'), ['TRACKER_API_TOKEN']);
  assert.equal(get(tracker, 'url'), 'https://tracker.example.test');
  assert.equal(get(get(tracker, 'endpoint'), 'host'), 'tracker.example.test');
  assert.equal(get(get(tracker, 'endpoint'), 'host_redacted'), false);
  const codex = get(get(get(snapshot, 'codex'), 'entries'), 'tracker');
  assert.deepEqual(get(codex, 'credential_names'), ['TRACKER_API_TOKEN']);
});

test('test_url_like_stdio_command_token_is_redacted', () => {
  const temp = makeTemp();
  try {
    writeJsonFile(join(temp, '.mcp.json'), {
      mcpServers: {
        remote_launcher: {
          command: 'https://launcher-private.local/bin/run',
          args: ['--stdio'],
        },
        ftp_remote: {
          type: 'http',
          url: 'ftp://ftp-private.local/mcp',
        },
        websocket_remote: {
          type: 'http',
          url: 'wss://socket-private.local:9444/mcp',
        },
      },
    });
    const snapshot = mc.inspectProject(temp, ['claude']);
    const text = jsonDumps(snapshot);
    for (const host of [
      'launcher-private.local',
      'ftp-private.local',
      'socket-private.local',
    ]) {
      assert.ok(!text.includes(host));
    }
    const entries = get(get(snapshot, 'claude'), 'entries');
    const entry = get(entries, 'remote_launcher');
    assert.equal(get(entry, 'command'), '<redacted-command>');
    assert.equal(get(entry, 'args'), 1);
    assert.equal(get(get(entries, 'ftp_remote'), 'url'), '<redacted-url>');
    assert.equal(
      get(get(entries, 'websocket_remote'), 'url'),
      'wss://<redacted-host>:9444',
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_unknown_and_unsupported_shapes_are_named', () => {
  const snapshot = mc.inspectProject(PROJECT);
  const claude = get(get(get(snapshot, 'claude'), 'entries'), 'weird');
  assert.equal(get(claude, 'inspection'), 'unknown');
  assert.ok((get(claude, 'notes') as string[]).length);
  const codex = get(get(get(snapshot, 'codex'), 'entries'), 'experimental');
  assert.equal(get(codex, 'inspection'), 'unsupported');
  assert.ok(
    (get(codex, 'notes') as string[]).some((note) =>
      note.includes('websocket_url'),
    ),
  );
  const opencode = get(get(get(snapshot, 'opencode'), 'entries'), 'mystery');
  assert.equal(get(opencode, 'inspection'), 'unsupported');
  assert.ok(
    (get(opencode, 'notes') as string[]).some((note) =>
      note.includes('<redacted>') && note.includes('not supported'),
    ),
  );
  assert.ok(
    !(get(opencode, 'notes') as string[]).some((note) =>
      note.includes('warp-drive'),
    ),
  );
});

test('test_opencode_shadowed_duplicate_is_diagnosed', () => {
  const snapshot = mc.inspectProject(PROJECT);
  const shadow = get(get(get(snapshot, 'opencode'), 'entries'), 'shadow');
  assert.deepEqual(get(shadow, 'layers'), ['mcp', 'mcp.servers']);
  const diagnostics = (get(get(snapshot, 'opencode'), 'diagnostics') as string[]).join('\n');
  assert.ok(diagnostics.includes('shadow'));
  assert.ok(diagnostics.includes('explicit resolution'));
});

function copyApplyProjectWithOpenCodeFile(relativePath: string): {
  temp: string;
  root: string;
  file: string;
} {
  const temp = makeTemp();
  const root = join(temp, 'project');
  cpSync(APPLY_PROJECT, root, { recursive: true });
  const file = join(root, ...relativePath.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  cpSync(join(root, 'opencode.json'), file);
  rmSync(join(root, 'opencode.json'));
  return { temp, root, file };
}

function markJsoncOwnerComment(file: string): void {
  const text = readFileSync(file, 'utf8');
  writeFileSync(
    file,
    text.replace('{', '{\n  // Owner note: keep this comment.\n'),
  );
}

for (const relativePath of [
  'opencode.jsonc',
  '.opencode/opencode.json',
  '.opencode/opencode.jsonc',
]) {
  test(`test_opencode_check_names_registration_in_${relativePath}`, () => {
    const fixture = copyApplyProjectWithOpenCodeFile(relativePath);
    try {
      const snapshot = mc.inspectProject(fixture.root, ['opencode']);
      const entry = get(get(get(snapshot, 'opencode'), 'entries'), 'mem');
      assert.equal(get(entry, 'file'), relativePath);

      const report = mc.assess(fixture.root, {
        machine: APPLY_MACHINE as unknown as Dict,
        mapping: { memory: { opencode: 'mem' } },
        clients: ['opencode'],
      });
      const outcome = result(report, 'memory', 'opencode');
      assert.equal(get(outcome, 'state'), 'satisfied');
      assert.equal(get(outcome, 'registration'), 'mem');
      assert.equal(get(outcome, 'registration_file'), relativePath);

      const unconfirmed = mc.assess(fixture.root, {
        machine: APPLY_MACHINE as unknown as Dict,
        mapping: {},
        clients: ['opencode'],
      });
      const proposed = result(unconfirmed, 'memory', 'opencode');
      assert.equal(get(proposed, 'state'), 'proposed');
      assert.deepEqual(get(proposed, 'candidates'), ['mem']);
      assert.deepEqual(get(get(proposed, 'candidate_files'), 'mem'), [
        relativePath,
      ]);

      const plan = planFor(
        { memory: { clients: ['opencode'] } },
        {
          root: fixture.root,
          mapping: { memory: { opencode: 'mem' } },
        },
      );
      const planned = action(plan, 'memory', 'opencode');
      assert.equal(get(planned, 'action'), 'reuse');
      assert.equal(get(planned, 'file'), relativePath);
    } finally {
      rmSync(fixture.temp, { recursive: true, force: true });
    }
  });

  test(`test_opencode_manual_paste_when_service_missing_from_${relativePath}`, () => {
    const fixture = copyApplyProjectWithOpenCodeFile(relativePath);
    try {
      if (relativePath.endsWith('.jsonc')) markJsoncOwnerComment(fixture.file);
      const before = readFileSync(fixture.file, 'utf8');
      const plan = planFor(
        { tracker: { clients: ['opencode'] } },
        { root: fixture.root },
      );
      const planned = action(plan, 'tracker', 'opencode');
      assert.equal(get(planned, 'action'), 'unsupported');
      assert.equal(get(planned, 'file'), relativePath);
      assert.equal(get(get(planned, 'manual'), 'file'), relativePath);
      assert.deepEqual(toPlain(get(planned, 'entry')), {
        type: 'remote',
        url: 'https://tracker.example.test/mcp',
        headers: { Authorization: 'Bearer {env:TRACKER_API_TOKEN}' },
        oauth: false,
      });
      assert.deepEqual(keysOf(get(plan, 'files')), []);

      const outcome = mc.apply(confirm(plan));
      assert.deepEqual(get(outcome, 'files_written'), []);
      assert.equal(existsSync(join(fixture.root, 'opencode.json')), false);
      assert.equal(readFileSync(fixture.file, 'utf8'), before);
      if (relativePath.endsWith('.jsonc')) {
        assert.ok(readFileSync(fixture.file, 'utf8').includes('Owner note'));
      }
      const written = relativePath.endsWith('.jsonc')
        ? parseJsonc(readFileSync(fixture.file, 'utf8'))
        : readJson(fixture.file);
      assert.equal(get(written, 'theme'), 'fixture');
    } finally {
      rmSync(fixture.temp, { recursive: true, force: true });
    }
  });
}

test('test_opencode_manual_paste_targets_highest_precedence_existing_file', () => {
  const temp = makeTemp();
  try {
    const root = join(temp, 'project');
    cpSync(APPLY_PROJECT, root, { recursive: true });
    writeFileSync(join(root, 'opencode.jsonc'), '{"mcp":{"servers":{}}}\n');
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(
      join(root, '.opencode', 'opencode.jsonc'),
      '{"mcp":{"servers":{}}}\n',
    );
    rmSync(join(root, 'opencode.json'));

    const plan = planFor(
      { tracker: { clients: ['opencode'] } },
      { root },
    );
    const planned = action(plan, 'tracker', 'opencode');
    assert.equal(get(planned, 'action'), 'unsupported');
    assert.equal(get(planned, 'file'), '.opencode/opencode.jsonc');
    assert.equal(
      get(get(planned, 'manual'), 'file'),
      '.opencode/opencode.jsonc',
    );
    const outcome = mc.apply(confirm(plan));
    assert.deepEqual(get(outcome, 'files_written'), []);
    assert.equal(existsSync(join(root, 'opencode.json')), false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_opencode_inspect_client_stays_canonical_for_memory_alignment', () => {
  const fixture = copyApplyProjectWithOpenCodeFile('opencode.jsonc');
  try {
    const project = mc.inspectProject(fixture.root, ['opencode']);
    assert.equal(get(get(project, 'opencode'), 'present'), true);
    assert.equal(
      get(get(get(get(project, 'opencode'), 'entries'), 'mem'), 'file'),
      'opencode.jsonc',
    );

    const [block, entries] = mc.inspectClient(fixture.root, 'opencode');
    assert.equal(get(block, 'present'), false);
    assert.equal(entries.size, 0);
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

test('test_opencode_existing_canonical_remains_write_target_when_alternate_exists', () => {
  const temp = makeTemp();
  try {
    const root = join(temp, 'project');
    cpSync(APPLY_PROJECT, root, { recursive: true });
    cpSync(join(root, 'opencode.json'), join(root, 'opencode.jsonc'));
    const alternateBefore = readFileSync(join(root, 'opencode.jsonc'), 'utf8');

    const plan = planFor(
      { tracker: { clients: ['opencode'] } },
      { root },
    );
    const planned = action(plan, 'tracker', 'opencode');
    assert.equal(get(planned, 'action'), 'add');
    assert.equal(get(planned, 'file'), 'opencode.json');
    for (const rel of [
      'opencode.json',
      'opencode.jsonc',
      '.opencode/opencode.json',
      '.opencode/opencode.jsonc',
    ]) {
      assert.ok(has(get(plan, 'files'), rel), `missing digest for ${rel}`);
    }

    const outcome = mc.apply(confirm(plan));
    assert.deepEqual(get(outcome, 'files_written'), ['opencode.json']);
    const written = readJson(join(root, 'opencode.json'));
    assert.equal(
      get(get(get(get(written, 'mcp'), 'servers'), 'tracker'), 'url'),
      'https://tracker.example.test/mcp',
    );
    assert.equal(
      readFileSync(join(root, 'opencode.jsonc'), 'utf8'),
      alternateBefore,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_opencode_manual_paste_preserves_machine_local_placeholders', () => {
  const fixture = copyApplyProjectWithOpenCodeFile('opencode.jsonc');
  try {
    const doc = JSON.parse(readFileSync(fixture.file, 'utf8')) as {
      mcp: Record<string, unknown>;
    };
    delete doc.mcp.mem;
    writeFileSync(fixture.file, JSON.stringify(doc, null, 2));
    const machine = {
      ...APPLY_MACHINE,
      env: [...APPLY_MACHINE.env],
      executables: [...APPLY_MACHINE.executables],
      local_config_refs: {
        'machine-local memory profile': {
          endpoint: 'https://memory.example.test/mcp',
        },
        LINT_MCP_COMMAND: {
          command: [
            '/private-tools/lint-mcp',
            '--config=/private-path/lint.json',
          ],
        },
      },
    };
    const plan = planFor(
      {
        memory: { clients: ['opencode'] },
        lint: { clients: ['opencode'] },
      },
      { root: fixture.root, machine },
    );

    const memory = action(plan, 'memory', 'opencode');
    assert.equal(get(memory, 'action'), 'unsupported');
    assert.equal(get(get(memory, 'manual'), 'file'), 'opencode.jsonc');
    assert.equal(
      get(get(memory, 'entry'), 'url'),
      '<local_config_ref:machine-local memory profile>',
    );
    assert.equal(get(memory, 'machine_local'), true);

    const lint = action(plan, 'lint', 'opencode');
    assert.equal(get(lint, 'action'), 'unsupported');
    assert.equal(get(get(lint, 'manual'), 'file'), 'opencode.jsonc');
    assert.deepEqual(toPlain(get(get(lint, 'entry'), 'command')), [
      '<command_ref:LINT_MCP_COMMAND>',
    ]);
    assert.equal(get(lint, 'machine_local'), true);
    const serialized = jsonDumps(plan);
    assert.ok(!serialized.includes('/private-tools'));
    assert.ok(!serialized.includes('/private-path'));
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

test('test_opencode_manual_paste_keeps_source_ref_placeholder', () => {
  const fixture = createSourceRefFixture();
  try {
    cpSync(
      join(fixture.root, 'opencode.json'),
      join(fixture.root, 'opencode.jsonc'),
    );
    rmSync(join(fixture.root, 'opencode.json'));
    const plan = mc.buildPlan(
      fixture.root,
      { 'declared-docs': { opencode: 'declared-target' } },
      {
        'declared-docs': {
          clients: ['opencode'],
          source: { client: 'claude', registration: 'declared-src' },
        },
      },
      {
        clients: ['claude', 'opencode'],
        machine: fixture.machine as unknown as Dict,
      },
    );
    const planned = action(plan, 'declared-docs', 'opencode');
    assert.equal(get(planned, 'action'), 'unsupported');
    assert.equal(get(get(planned, 'manual'), 'file'), 'opencode.jsonc');
    assert.equal(
      get(get(planned, 'entry'), 'url'),
      '<source_ref:claude/declared-src>',
    );
    assert.deepEqual(toPlain(get(planned, 'source_ref')), {
      client: 'claude',
      registration: 'declared-src',
    });
    assertNoSourceFixtureLeaks(jsonDumps(plan));
    assert.deepEqual(keysOf(get(plan, 'files')), ['.mcp.json']);
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

for (const relativePath of [
  'opencode.jsonc',
  '.opencode/opencode.json',
  '.opencode/opencode.jsonc',
]) {
  test(`test_opencode_alternate_source_ref_reads_and_digests_${relativePath}`, () => {
    const fixture = copyApplyProjectWithOpenCodeFile(relativePath);
    try {
      const plan = planFor(
        {
          'partner-api': {
            clients: ['codex'],
            source: { client: 'opencode', registration: 'partner' },
          },
        },
        { root: fixture.root },
      );
      const planned = action(plan, 'partner-api', 'codex');
      assert.equal(get(planned, 'action'), 'add');
      assert.deepEqual(toPlain(get(planned, 'source_ref')), {
        client: 'opencode',
        registration: 'partner',
        file: relativePath,
      });
      assert.ok(has(get(plan, 'files'), relativePath));
      assert.ok(!has(get(plan, 'files'), 'opencode.json'));

      const tampered = confirm(pyJsonLoads(jsonDumps(plan)) as Dict);
      const wrongFile = relativePath === '.opencode/opencode.json'
        ? 'opencode.jsonc'
        : '.opencode/opencode.json';
      set(
        get(action(tampered, 'partner-api', 'codex'), 'source_ref'),
        'file',
        wrongFile,
      );
      set(get(tampered, 'files'), wrongFile, {
        digest: null,
        present: false,
      });
      throwsRegex(
        () => mc.apply(tampered),
        new RegExp(
          `usable registration in ${
            wrongFile.replaceAll('.', '\\.').replaceAll('/', '\\/')
          }`,
        ),
      );

      const outcome = mc.apply(confirm(plan));
      assert.deepEqual(get(outcome, 'files_written'), ['.codex/config.toml']);
      const codex = tomlLoads(
        readFileSync(join(fixture.root, '.codex/config.toml'), 'utf8'),
      );
      assert.equal(
        get(get(get(codex, 'mcp_servers'), 'partner'), 'url'),
        'https://partner.example.test/mcp',
      );
      assert.ok(!jsonDumps(plan).includes(SENTINEL));
    } finally {
      rmSync(fixture.temp, { recursive: true, force: true });
    }
  });
}

test('test_opencode_problem_files_never_count_as_absent', () => {
  for (const kind of [
    'malformed',
    'unreadable',
    'symlink',
    'outside',
    'symlink-loop',
  ]) {
    const temp = makeTemp();
    try {
      const root = join(temp, 'project');
      cpSync(APPLY_BARE, root, { recursive: true });
      if (kind === 'malformed') {
        writeFileSync(join(root, 'opencode.jsonc'), '{not json');
      } else if (kind === 'unreadable') {
        writeFileSync(join(root, 'opencode.jsonc'), '{"mcp":{}}\n');
        chmodSync(join(root, 'opencode.jsonc'), 0o000);
      } else if (kind === 'symlink') {
        const outside = join(temp, 'outside.json');
        writeFileSync(outside, '{"mcp":{}}\n');
        symlinkSync(outside, join(root, 'opencode.jsonc'));
      } else if (kind === 'outside') {
        const outsideDir = join(temp, 'outside-opencode');
        mkdirSync(outsideDir);
        writeFileSync(join(outsideDir, 'opencode.json'), '{"mcp":{}}\n');
        symlinkSync(outsideDir, join(root, '.opencode'));
      } else {
        symlinkSync('.opencode', join(root, '.opencode'));
      }

      const block = get(mc.inspectProject(root, ['opencode']) as Dict, 'opencode');
      const rel = kind === 'outside' || kind === 'symlink-loop'
        ? '.opencode/opencode.json'
        : 'opencode.jsonc';
      const state = openCodeFileState(block, rel);
      assert.equal(get(state, 'present'), true, kind);
      assert.equal(get(state, 'readable'), false, kind);

      const plan = planFor(
        { tracker: { clients: ['opencode'] } },
        { root },
      );
      const planned = action(plan, 'tracker', 'opencode');
      assert.notEqual(get(planned, 'action'), 'add', kind);
      assert.equal(get(planned, 'action'), 'unsupported', kind);
      const outcome = mc.apply(confirm(plan));
      assert.deepEqual(get(outcome, 'files_written'), [], kind);
      assert.equal(existsSync(join(root, 'opencode.json')), false, kind);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
});

test('test_opencode_same_name_in_two_project_files_is_a_named_conflict', () => {
  const temp = makeTemp();
  try {
    const root = join(temp, 'project');
    cpSync(APPLY_PROJECT, root, { recursive: true });
    cpSync(join(root, 'opencode.json'), join(root, 'opencode.jsonc'));

    const snapshot = mc.inspectProject(root, ['opencode']);
    const entry = get(get(get(snapshot, 'opencode'), 'entries'), 'mem');
    assert.deepEqual(get(entry, 'files'), ['opencode.json', 'opencode.jsonc']);
    const inspectionDiagnostics = (
      get(get(snapshot, 'opencode'), 'diagnostics') as string[]
    ).join('\n');
    assert.ok(inspectionDiagnostics.includes('opencode.json'));
    assert.ok(inspectionDiagnostics.includes('opencode.jsonc'));
    assert.ok(inspectionDiagnostics.includes('conflict'));

    const report = mc.assess(root, {
      machine: APPLY_MACHINE as unknown as Dict,
      mapping: { memory: { opencode: 'mem' } },
      clients: ['opencode'],
    });
    const outcome = result(report, 'memory', 'opencode');
    assert.equal(get(outcome, 'state'), 'conflict');
    const checkDiagnostics = (get(outcome, 'diagnostics') as string[]).join('\n');
    assert.ok(checkDiagnostics.includes('opencode.json'));
    assert.ok(checkDiagnostics.includes('opencode.jsonc'));

    const plan = planFor(
      { memory: { clients: ['opencode'] } },
      { root, mapping: { memory: { opencode: 'mem' } } },
    );
    const planned = action(plan, 'memory', 'opencode');
    assert.equal(get(planned, 'action'), 'conflict-needs-resolution');
    assert.equal(get(planned, 'file'), 'opencode.jsonc');
    assert.equal(get(planned, 'manual'), null);
    const planDiagnostics = (get(planned, 'diagnostics') as string[]).join('\n');
    assert.ok(!planDiagnostics.includes('paste the entry'));
    assert.ok(planDiagnostics.includes("only working plan resolution is 'keep'"));
    assert.ok(planDiagnostics.includes('manual edit and a new plan'));
    assert.ok(planDiagnostics.includes('opencode.json'));
    assert.ok(planDiagnostics.includes('opencode.jsonc'));

    const before = texts(root);
    const alternateBefore = readFileSync(join(root, 'opencode.jsonc'), 'utf8');
    confirm(plan, { 'memory opencode': { kind: 'replace' } });
    const caught = throwsRegex(() => mc.apply(plan));
    assert.ok(caught.message.includes('alternate OpenCode files'));
    assert.deepEqual(texts(root), before);
    assert.equal(
      readFileSync(join(root, 'opencode.jsonc'), 'utf8'),
      alternateBefore,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});


function openCodeFileState(block: unknown, relativePath: string): Dict {
  const states = get(block, 'files') as Dict[];
  const state = states.find((entry) => get(entry, 'path') === relativePath);
  assert.ok(state, `missing OpenCode file state for ${relativePath}`);
  return state;
}

test('test_opencode_non_regular_and_invalid_utf8_files_are_unreadable', () => {
  if (process.platform === 'win32') return;
  for (const relativePath of OPENCODE_PROJECT_PATHS) {
    const temp = realpathSync(makeTemp());
    try {
      const root = join(temp, 'project');
      mkdirSync(root, { recursive: true });
      const file = join(root, ...relativePath.split('/'));
      mkdirSync(dirname(file), { recursive: true });
      const fifo = spawnSync('mkfifo', [file], { encoding: 'utf8' });
      assert.equal(fifo.status, 0, fifo.stderr);
      const script =
        `import * as mc from './scripts/mcp_configure.ts';\n` +
        `import { jsonDumps } from './scripts/memory_connections.ts';\n` +
        `const root = ${JSON.stringify(root)};\n` +
        `mc.assess(root, { clients: ['opencode'] });\n` +
        `mc.buildPlan(root, {}, [], { clients: ['opencode'] });\n` +
        `process.stdout.write(jsonDumps(mc.inspectProject(root, ['opencode']).get('opencode')));\n`;
      const child = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', script],
        { cwd: REPO, encoding: 'utf8', timeout: 5000 },
      );
      assert.equal(child.error, undefined, `${relativePath} inspection timed out`);
      assert.equal(child.status, 0, child.stderr);
      const block = JSON.parse(child.stdout) as Record<string, unknown>;
      const state = openCodeFileState(block, relativePath);
      assert.equal(get(state, 'present'), true, relativePath);
      assert.equal(get(state, 'readable'), false, relativePath);
      assert.equal(get(state, 'symlink'), false, relativePath);
      assert.match(
        String(get(state, 'diagnostic')),
        /not a regular file inside the checkout/,
      );
      assert.equal(get(block, 'present'), true, relativePath);
      assert.equal(get(block, 'readable'), false, relativePath);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  const temp = realpathSync(makeTemp());
  try {
    const root = join(temp, 'project');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'opencode.json'), new Uint8Array([0xff, 0xfe]));
    const block = get(mc.inspectProject(root, ['opencode']), 'opencode');
    const state = openCodeFileState(block, 'opencode.json');
    assert.equal(get(state, 'present'), true);
    assert.equal(get(state, 'readable'), false);
    assert.match(String(get(state, 'diagnostic')), /undecodable|not valid UTF-8/);
    assert.equal(get(block, 'present'), true);
    assert.equal(get(block, 'readable'), false);
    assert.ok((get(block, 'diagnostics') as string[]).length > 0);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_opencode_canonical_inspect_client_treats_invalid_utf8_as_unreadable', () => {
  const temp = realpathSync(makeTemp());
  try {
    const root = join(temp, 'project');
    cpSync(APPLY_PROJECT, root, { recursive: true });
    writeFileSync(join(root, 'opencode.json'), Buffer.from([0xff, 0xfe]));
    const [block] = mc.inspectClient(root, 'opencode');
    assert.equal(get(block, 'present'), true);
    assert.equal(get(block, 'readable'), false);
    assert.match(
      (get(block, 'diagnostics') as string[]).join('\n'),
      /not valid UTF-8/,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_opencode_pipe_does_not_hang_apply_with_opencode_source_ref', () => {
  if (process.platform === 'win32') return;
  const temp = realpathSync(makeTemp());
  try {
    const root = join(temp, 'project');
    cpSync(APPLY_PROJECT, root, { recursive: true });
    // Build the source_ref plan before the competing pipe appears.
    const plan = planFor(
      {
        'partner-api': {
          clients: ['codex'],
          source: { client: 'opencode', registration: 'partner' },
        },
      },
      { root: root },
    );
    const confirmed = confirm(pyJsonLoads(jsonDumps(plan)) as Dict);
    const planFile = join(temp, 'plan.json');
    writeFileSync(planFile, jsonDumps(confirmed));
    const before = readFileSync(join(root, '.codex/config.toml'), 'utf8');
    const fifoPath = join(root, 'opencode.jsonc');
    const fifo = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8' });
    assert.equal(fifo.status, 0, fifo.stderr);

    const script =
      `import * as mc from './scripts/mcp_configure.ts';\n` +
      `import { pyJsonLoads } from './scripts/lib/pyloads.ts';\n` +
      `import { readFileSync } from 'node:fs';\n` +
      `const plan = pyJsonLoads(readFileSync(${JSON.stringify(planFile)}, 'utf8'));\n` +
      `const machine = {\n` +
      `  name: 'apply-machine',\n` +
      `  env: ['TRACKER_API_TOKEN', 'LINT_MCP_COMMAND', 'LINT_BACKEND_TOKEN', 'PARTNER_TOKEN'],\n` +
      `  executables: ['lint-mcp', 'npx', 'secret-runner'],\n` +
      `  local_config_refs: {},\n` +
      `};\n` +
      `try {\n` +
      `  mc.apply(plan, undefined, { machine });\n` +
      `  process.stdout.write('applied\\n');\n` +
      `} catch (error) {\n` +
      `  process.stdout.write(String(error && error.message ? error.message : error) + '\\n');\n` +
      `}\n`;
    const child = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', script],
      { cwd: REPO, encoding: 'utf8', timeout: 5000 },
    );
    assert.equal(child.error, undefined, 'apply timed out behind the pipe');
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /rebuild the plan|no files written/);
    assert.equal(readFileSync(join(root, '.codex/config.toml'), 'utf8'), before);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_opencode_outside_symlink_counts_only_real_config_files', () => {
  const temp = realpathSync(makeTemp());
  try {
    const root = join(temp, 'project');
    cpSync(PROJECT, root, { recursive: true });
    rmSync(join(root, 'opencode.json'));
    const outside = join(temp, 'outside-opencode');
    mkdirSync(outside);
    symlinkSync(outside, join(root, '.opencode'), 'dir');

    let report = assess({ root, clients: ['opencode'] });
    let outcome = result(report, 'docs-search', 'opencode');
    assert.equal(get(outcome, 'state'), 'proposed');
    let block = get(get(report, 'clients'), 'opencode');
    assert.equal(get(block, 'outside_checkout'), false);
    assert.equal(get(openCodeFileState(block, '.opencode/opencode.json'), 'present'), false);
    assert.equal(get(openCodeFileState(block, '.opencode/opencode.jsonc'), 'present'), false);

    writeJsonFile(join(outside, 'opencode.jsonc'), { mcp: { servers: {} } });
    report = assess({ root, clients: ['opencode'] });
    outcome = result(report, 'docs-search', 'opencode');
    assert.equal(get(outcome, 'state'), 'unsupported');
    block = get(get(report, 'clients'), 'opencode');
    assert.equal(get(block, 'outside_checkout'), true);
    const state = openCodeFileState(block, '.opencode/opencode.jsonc');
    assert.equal(get(state, 'present'), true);
    assert.equal(get(state, 'readable'), false);
    assert.equal(get(state, 'outside_checkout'), true);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_opencode_directory_path_as_regular_file_hides_inner_files', () => {
  const temp = realpathSync(makeTemp());
  try {
    const root = join(temp, 'project');
    cpSync(PROJECT, root, { recursive: true });
    rmSync(join(root, 'opencode.json'));
    writeFileSync(join(root, '.opencode'), 'not a directory\n');
    const report = assess({ root, clients: ['opencode'] });
    const outcome = result(report, 'docs-search', 'opencode');
    assert.equal(get(outcome, 'state'), 'proposed');
    const block = get(get(report, 'clients'), 'opencode');
    assert.equal(get(block, 'outside_checkout'), false);
    for (const rel of ['.opencode/opencode.json', '.opencode/opencode.jsonc']) {
      assert.equal(get(openCodeFileState(block, rel), 'present'), false, rel);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

function opencodeCheckWithoutFileTypeState(root: string): string {
  const report = toPlain(mc.assess(root, {
    machine: APPLY_MACHINE as unknown as Dict,
  })) as Record<string, unknown>;
  const clients = report.clients as Record<string, Record<string, unknown>>;
  delete clients.opencode.files;
  return JSON.stringify(report);
}

function planWithoutDestinationBoundaryState(plan: Dict): string {
  const copy = toPlain(plan) as Record<string, unknown>;
  delete copy.destinations;
  for (const entry of copy.actions as Record<string, unknown>[]) {
    delete entry.destination;
  }
  return JSON.stringify(copy);
}

test('test_opencode_internal_symlink_matches_regular_file_for_check_plan_apply', () => {
  const temp = realpathSync(makeTemp());
  try {
    const root = join(temp, 'project');
    cpSync(APPLY_PROJECT, root, { recursive: true });
    const canonical = join(root, 'opencode.json');
    const original = readFileSync(canonical, 'utf8');
    const checkBefore = opencodeCheckWithoutFileTypeState(root);
    const planBefore = rootPlan(['tracker'], { root });
    const planBeforeText = planWithoutDestinationBoundaryState(planBefore);
    const directPlan = confirm(pyJsonLoads(jsonDumps(planBefore)) as Dict);
    mc.apply(directPlan);
    const directWritten = readFileSync(canonical, 'utf8');

    cpSync(APPLY_PROJECT, root, { recursive: true });
    rmSync(canonical);
    writeFileSync(join(root, 'opencode-target.json'), original);
    symlinkSync('opencode-target.json', canonical);

    const checkAfter = opencodeCheckWithoutFileTypeState(root);
    assert.equal(checkAfter, checkBefore);
    const planAfterText = planWithoutDestinationBoundaryState(rootPlan(['tracker'], { root }));
    assert.equal(planAfterText, planBeforeText);
    const linkedPlan = confirm(pyJsonLoads(jsonDumps(rootPlan(['tracker'], { root }))) as Dict);
    mc.apply(linkedPlan);
    assert.equal(readFileSync(canonical, 'utf8'), directWritten);
    assert.equal(readFileSync(join(root, 'opencode-target.json'), 'utf8'), original);
    assert.equal(lstatSync(canonical).isSymbolicLink(), false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_opencode_overlap_in_two_files_conflicts_instead_of_adding', () => {
  const temp = realpathSync(makeTemp());
  try {
    const root = join(temp, 'project');
    cpSync(APPLY_PROJECT, root, { recursive: true });
    writeJsonFile(join(root, 'opencode.json'), {
      mcp: {
        servers: {
          foo: { type: 'remote', url: 'https://memory.example.test/mcp' },
        },
      },
    });
    writeJsonFile(join(root, 'opencode.jsonc'), {
      mcp: {
        servers: {
          foo: { type: 'remote', url: 'https://elsewhere.example.test/mcp' },
        },
      },
    });
    const plan = planFor(
      { memory: { clients: ['opencode'] } },
      { root, mapping: { memory: { opencode: 'foo' } } },
    );
    const planned = action(plan, 'memory', 'opencode');
    assert.equal(get(planned, 'action'), 'conflict-needs-resolution');
    assert.notEqual(get(planned, 'action'), 'add');
    const diagnostics = (get(planned, 'diagnostics') as string[]).join('\n');
    assert.ok(diagnostics.includes('opencode.json'));
    assert.ok(diagnostics.includes('opencode.jsonc'));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_opencode_disabled_overlap_is_a_check_conflict_naming_both_files', () => {
  const temp = realpathSync(makeTemp());
  try {
    const root = join(temp, 'project');
    cpSync(PROJECT, root, { recursive: true });
    writeJsonFile(join(root, 'opencode.json'), {
      mcp: {
        servers: {
          svc: { type: 'remote', url: 'https://search.example.test/mcp' },
        },
      },
    });
    writeJsonFile(join(root, 'opencode.jsonc'), {
      mcp: { svc: { enabled: false } },
    });
    const report = assess({
      root,
      clients: ['opencode'],
      mapping: { 'docs-search': { opencode: 'svc' } },
    });
    const outcome = result(report, 'docs-search', 'opencode');
    assert.equal(get(outcome, 'state'), 'conflict');
    const diagnostics = (get(outcome, 'diagnostics') as string[]).join('\n');
    assert.ok(diagnostics.includes('opencode.json'));
    assert.ok(diagnostics.includes('opencode.jsonc'));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_opencode_manual_action_includes_key_path_snippet_and_placeholders', () => {
  const fixture = copyApplyProjectWithOpenCodeFile('opencode.jsonc');
  try {
    const doc = JSON.parse(readFileSync(fixture.file, 'utf8')) as {
      mcp: Record<string, unknown>;
    };
    delete doc.mcp.mem;
    writeFileSync(fixture.file, JSON.stringify(doc, null, 2));
    const machine = {
      ...APPLY_MACHINE,
      env: [...APPLY_MACHINE.env],
      executables: [...APPLY_MACHINE.executables],
      local_config_refs: {
        'machine-local memory profile': {
          endpoint: 'https://memory.example.test/mcp',
        },
        LINT_MCP_COMMAND: {
          command: ['/fixture-tools/lint-mcp', '--stdio'],
        },
      },
    };
    const plan = planFor(
      {
        memory: { clients: ['opencode'] },
        lint: { clients: ['opencode'] },
      },
      { root: fixture.root, machine },
    );

    const memory = action(plan, 'memory', 'opencode');
    const manual = get(memory, 'manual');
    assert.equal(get(manual, 'file'), 'opencode.jsonc');
    assert.equal(get(manual, 'key_path'), 'mcp.servers.mem');
    assert.match(String(get(manual, 'snippet')), /"mem"/);
    assert.match(
      String(get(manual, 'snippet')),
      /<local_config_ref:machine-local memory profile>/,
    );
    const memoryPlaceholders = get(manual, 'placeholders') as Dict[];
    const local = memoryPlaceholders.find((placeholder) =>
      get(placeholder, 'placeholder') === '<local_config_ref:machine-local memory profile>'
    );
    assert.ok(local, 'missing local_config_ref placeholder detail');
    assert.match(String(get(local, 'meaning')), /machine-local remote endpoint/);
    assert.match(String(get(local, 'source')), /local_config_refs/);
    assert.match(String(get(local, 'source')), /machine-local memory profile/);

    const lint = action(plan, 'lint', 'opencode');
    const lintManual = get(lint, 'manual');
    assert.equal(get(lintManual, 'key_path'), 'mcp.servers.lint');
    const lintPlaceholders = get(lintManual, 'placeholders') as Dict[];
    const command = lintPlaceholders.find((placeholder) =>
      get(placeholder, 'placeholder') === '<command_ref:LINT_MCP_COMMAND>'
    );
    assert.ok(command, 'missing command_ref placeholder detail');
    assert.match(String(get(command, 'meaning')), /stdio command/);
    assert.match(String(get(command, 'source')), /command reference/);
    assert.match(String(get(command, 'source')), /LINT_MCP_COMMAND/);
    const serialized = jsonDumps(plan);
    assert.ok(!serialized.includes('https://memory.example.test/mcp'));
    assert.ok(!serialized.includes('lint-mcp', serialized.indexOf('<command_ref:LINT_MCP_COMMAND>')));
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

test('test_opencode_manual_key_path_follows_target_file_form', () => {
  const forms: Array<[string, Record<string, unknown>, string, RegExp | null]> = [
    [
      'v1',
      { mcp: { other: { type: 'remote', url: 'https://other.example.test/mcp' } } },
      'mcp.mem',
      null,
    ],
    [
      'v2',
      { mcp: { servers: { other: { type: 'remote', url: 'https://other.example.test/mcp' } } } },
      'mcp.servers.mem',
      null,
    ],
    [
      'mixed',
      {
        mcp: {
          other: { type: 'remote', url: 'https://other.example.test/mcp' },
          servers: { second: { type: 'remote', url: 'https://second.example.test/mcp' } },
        },
      },
      'mcp.servers.mem',
      /mixes.*using v2/,
    ],
    [
      'unknown',
      { mcp: {} },
      'mcp.servers.mem',
      /cannot be told.*using v2/,
    ],
  ];
  for (const [kind, document, expectedPath, notePattern] of forms) {
    const fixture = copyApplyProjectWithOpenCodeFile('opencode.jsonc');
    try {
      writeJsonFile(fixture.file, document);
      const plan = planFor(
        { memory: { clients: ['opencode'] } },
        { root: fixture.root },
      );
      const manual = get(action(plan, 'memory', 'opencode'), 'manual');
      assert.equal(get(manual, 'key_path'), expectedPath, kind);
      if (notePattern === null) {
        assert.equal(get(manual, 'form_note'), null, kind);
      } else {
        assert.match(String(get(manual, 'form_note')), notePattern, kind);
      }
    } finally {
      rmSync(fixture.temp, { recursive: true, force: true });
    }
  }
});

test('test_opencode_manual_source_and_personal_placeholder_details', () => {
  const sourceFixture = createSourceRefFixture();
  try {
    cpSync(
      join(sourceFixture.root, 'opencode.json'),
      join(sourceFixture.root, 'opencode.jsonc'),
    );
    rmSync(join(sourceFixture.root, 'opencode.json'));
    const plan = mc.buildPlan(
      sourceFixture.root,
      { 'declared-docs': { opencode: 'declared-target' } },
      {
        'declared-docs': {
          clients: ['opencode'],
          source: { client: 'claude', registration: 'declared-src' },
        },
      },
      {
        clients: ['claude', 'opencode'],
        machine: sourceFixture.machine as unknown as Dict,
      },
    );
    const manual = get(action(plan, 'declared-docs', 'opencode'), 'manual');
    const placeholders = get(manual, 'placeholders') as Dict[];
    const source = placeholders.find((placeholder) =>
      get(placeholder, 'placeholder') === '<source_ref:claude/declared-src>'
    );
    assert.ok(source, 'missing source_ref placeholder detail');
    assert.match(String(get(source, 'meaning')), /owner-selected source/);
    assert.match(String(get(source, 'source')), /claude/);
    assert.match(String(get(source, 'source')), /declared-src/);
    assertNoSourceFixtureLeaks(jsonDumps(plan));
  } finally {
    rmSync(sourceFixture.temp, { recursive: true, force: true });
  }

  const personalFixture = createEndpointRedactionFixture();
  try {
    rmSync(join(personalFixture.root, 'opencode.json'));
    initGitFixture(
      personalFixture.root,
      'opencode.jsonc\n.agents/mcp-personal.json\n',
    );
    commitGitFixture(personalFixture.root);
    writeJsonFile(join(personalFixture.root, 'opencode.jsonc'), {
      mcp: { servers: {} },
    });
    const plan = mc.buildPlan(
      personalFixture.root,
      { 'personal-remote': { opencode: 'personal_remote' } },
      { 'personal-remote': { clients: ['opencode'] } },
      {
        clients: ['opencode'],
        machine: personalFixture.machine as unknown as Dict,
        machineSelections: personalFixture.machineSelections as unknown as McpSelections,
      },
    );
    const manual = get(action(plan, 'personal-remote', 'opencode'), 'manual');
    const placeholders = get(manual, 'placeholders') as Dict[];
    assert.ok(placeholders.length > 0, 'missing personal placeholder details');
    assert.ok(placeholders.every((placeholder) =>
      String(get(placeholder, 'placeholder')).startsWith('<personal:personal-remote:')
    ));
    assert.ok(placeholders.some((placeholder) =>
      String(get(placeholder, 'source')).includes('machine-local personal selection')
    ));
    assert.ok(!jsonDumps(plan).includes('personal-private.local'));
  } finally {
    rmSync(personalFixture.temp, { recursive: true, force: true });
  }
});

test('test_opencode_manual_private_values_require_repository_ignore_first', () => {
  const fixture = copyApplyProjectWithOpenCodeFile('opencode.jsonc');
  try {
    initGitFixture(fixture.root);
    commitGitFixture(fixture.root);
    const doc = JSON.parse(readFileSync(fixture.file, 'utf8')) as {
      mcp: Record<string, unknown>;
    };
    delete doc.mcp.mem;
    writeFileSync(fixture.file, JSON.stringify(doc, null, 2));
    const plan = planFor(
      { memory: { clients: ['opencode'] } },
      { root: fixture.root },
    );
    const planned = action(plan, 'memory', 'opencode');
    const manual = get(planned, 'manual');
    assert.match(
      String(get(manual, 'private_value_boundary')),
      /do not paste/,
    );
    assert.match(
      String(get(manual, 'private_value_boundary')),
      /repository \.gitignore/,
    );
    assert.match(String(get(manual, 'reason')), /do not paste/);
    const diagnostics = (get(planned, 'diagnostics') as string[]).join('\n');
    assert.ok(!diagnostics.includes('paste the entry shown'));
    assert.ok(diagnostics.includes('do not paste'));
    assert.ok(!jsonDumps(plan).includes('https://memory.example.test/mcp'));
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

test('test_opencode_conflicts_and_duplicates_do_not_offer_manual_paste', () => {
  const fixture = copyApplyProjectWithOpenCodeFile('opencode.jsonc');
  try {
    const doc = JSON.parse(readFileSync(fixture.file, 'utf8')) as {
      mcp: { servers: Record<string, unknown> };
    };
    doc.mcp.servers.other = {
      type: 'remote',
      url: 'https://memory.example.test/mcp',
    };
    delete doc.mcp.servers.mem;
    delete (doc.mcp as Record<string, unknown>).mem;
    writeFileSync(fixture.file, JSON.stringify(doc, null, 2));
    const plan = planFor(
      { memory: { clients: ['opencode'] } },
      { root: fixture.root },
    );
    const planned = action(plan, 'memory', 'opencode');
    assert.equal(get(planned, 'action'), 'conflict-needs-resolution');
    assert.equal(get(planned, 'manual'), null);
    assert.ok(
      !(get(planned, 'diagnostics') as string[]).some((diagnostic) =>
        diagnostic.includes('paste the entry')
      ),
    );
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

test('test_opencode_alternate_entry_plan_names_only_working_resolutions', () => {
  const fixture = copyApplyProjectWithOpenCodeFile('opencode.jsonc');
  try {
    const plan = planFor(
      { moved: { clients: ['opencode'] } },
      { root: fixture.root },
    );
    const planned = action(plan, 'moved', 'opencode');
    assert.equal(get(planned, 'action'), 'conflict-needs-resolution');
    const diagnostics = (get(planned, 'diagnostics') as string[]).join('\n');
    assert.ok(diagnostics.includes("only working plan resolution is 'keep'"));
    assert.ok(diagnostics.includes('manual edit and a new plan'));
    assert.ok(diagnostics.includes("'add', 'replace' and 'reenable'"));

    for (const kind of ['add', 'replace', 'reenable']) {
      const refused = confirm(pyJsonLoads(jsonDumps(plan)) as Dict, {
        'moved opencode': { kind },
      });
      const before = readFileSync(fixture.file, 'utf8');
      const caught = throwsRegex(() => mc.apply(refused));
      assert.ok(caught.message.includes('alternate OpenCode files'), kind);
      assert.equal(readFileSync(fixture.file, 'utf8'), before, kind);
    }

    const kept = confirm(pyJsonLoads(jsonDumps(plan)) as Dict, {
      'moved opencode': { kind: 'keep' },
    });
    const outcome = mc.apply(kept);
    assert.deepEqual(get(outcome, 'files_written'), []);
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

test('test_pre_change_opencode_add_plan_is_refused_as_stale_not_malformed', () => {
  const temp = realpathSync(makeTemp());
  try {
    const root = join(temp, 'project');
    cpSync(APPLY_PROJECT, root, { recursive: true });
    const plan = confirm(pyJsonLoads(jsonDumps(rootPlan(['tracker'], { root }))) as Dict);
    const files = get(plan, 'files');
    for (const rel of OPENCODE_PROJECT_PATHS) {
      if (rel !== 'opencode.json' && has(files, rel)) {
        if (files instanceof Map) files.delete(rel);
        else delete (files as Record<string, unknown>)[rel];
      }
    }
    const caught = throwsRegex(() => mc.apply(plan), /rebuild the plan/);
    assert.ok(!caught.message.includes('malformed plan'));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});


test('test_opencode_apply_matches_plan_when_directory_slot_is_not_a_config_dir', () => {
  if (process.platform === 'win32') return;
  for (const kind of [
    'empty-outside',
    'missing-outside',
    'regular-file',
    'pipe',
  ]) {
    for (const canonical of [true, false]) {
      const temp = realpathSync(makeTemp());
      try {
        const root = join(temp, 'project');
        cpSync(APPLY_PROJECT, root, { recursive: true });
        if (!canonical) rmSync(join(root, 'opencode.json'));
        const slot = join(root, '.opencode');
        rmSync(slot, { recursive: true, force: true });
        if (kind === 'empty-outside' || kind === 'missing-outside') {
          const outside = join(temp, `${kind}-dir`);
          if (kind === 'empty-outside') mkdirSync(outside);
          symlinkSync(outside, slot, 'dir');
        } else if (kind === 'regular-file') {
          writeFileSync(slot, 'not a directory\n');
        } else {
          const fifo = spawnSync('mkfifo', [slot], { encoding: 'utf8' });
          assert.equal(fifo.status, 0, fifo.stderr);
        }

        const plan = planFor(
          { tracker: { clients: ['claude', 'opencode'] } },
          { root },
        );
        const planned = action(plan, 'tracker', 'opencode');
        assert.equal(get(planned, 'action'), 'add', `${kind}/${canonical}`);
        assert.equal(get(planned, 'file'), 'opencode.json', `${kind}/${canonical}`);
        const outcome = mc.apply(confirm(plan));
        const written = get(outcome, 'files_written') as string[];
        assert.ok(written.includes('opencode.json'), `${kind}/${canonical}`);
        assert.ok(written.includes('.mcp.json'), `${kind}/${canonical}`);
        assert.equal(
          get(get(get(get(readJson(join(root, 'opencode.json')), 'mcp'), 'servers'), 'tracker'), 'url'),
          'https://tracker.example.test/mcp',
          `${kind}/${canonical}`,
        );
        assert.equal(
          get(get(get(readJson(join(root, '.mcp.json')), 'mcpServers'), 'tracker'), 'url'),
          'https://tracker.example.test/mcp',
          `${kind}/${canonical}`,
        );
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    }
  }
});

test('test_opencode_dangling_link_and_unreadable_folder_are_not_raw_crashes', () => {
  if (process.platform === 'win32') return;
  for (const kind of ['dangling-link', 'unreadable-folder']) {
    const temp = realpathSync(makeTemp());
    try {
      const root = join(temp, 'project');
      cpSync(APPLY_PROJECT, root, { recursive: true });
      if (kind === 'dangling-link') {
        symlinkSync('nope.json', join(root, 'opencode.jsonc'));
      } else {
        const locked = join(root, 'locked-opencode');
        mkdirSync(locked);
        chmodSync(locked, 0o000);
        symlinkSync('locked-opencode', join(root, '.opencode'), 'dir');
      }

      const report = assess({ root, clients: ['opencode'] });
      const outcome = result(report, 'tracker', 'opencode');
      assert.equal(get(outcome, 'state'), 'unknown-inspection', kind);
      const block = get(get(report, 'clients'), 'opencode');
      const rel = kind === 'dangling-link'
        ? 'opencode.jsonc'
        : '.opencode/opencode.json';
      const state = openCodeFileState(block, rel);
      assert.equal(get(state, 'present'), true, kind);
      assert.equal(get(state, 'readable'), false, kind);
      assert.ok(!String(get(state, 'diagnostic')).includes(root), kind);

      const plan = planFor({ tracker: { clients: ['opencode'] } }, { root });
      assert.equal(get(action(plan, 'tracker', 'opencode'), 'action'), 'unsupported', kind);
    } finally {
      const locked = join(temp, 'project', 'locked-opencode');
      if (existsSync(locked)) chmodSync(locked, 0o700);
      rmSync(temp, { recursive: true, force: true });
    }
  }
});

test('test_opencode_aliased_project_file_is_not_a_conflict_with_itself', () => {
  if (process.platform === 'win32') return;
  for (const kind of [
    'canonical-to-nested',
    'nested-to-canonical',
    'jsonc-to-canonical',
    'directory-to-root',
  ]) {
    const temp = realpathSync(makeTemp());
    try {
      const root = join(temp, 'project');
      cpSync(APPLY_PROJECT, root, { recursive: true });
      const canonical = join(root, 'opencode.json');
      if (kind === 'canonical-to-nested') {
        mkdirSync(join(root, '.opencode'), { recursive: true });
        cpSync(canonical, join(root, '.opencode', 'opencode.json'));
        rmSync(canonical);
        symlinkSync('.opencode/opencode.json', canonical);
      } else if (kind === 'nested-to-canonical') {
        mkdirSync(join(root, '.opencode'), { recursive: true });
        symlinkSync('../opencode.json', join(root, '.opencode', 'opencode.json'));
      } else if (kind === 'jsonc-to-canonical') {
        symlinkSync('opencode.json', join(root, 'opencode.jsonc'));
      } else {
        symlinkSync('.', join(root, '.opencode'), 'dir');
      }

      const report = assess({
        root,
        clients: ['opencode'],
        mapping: { memory: { opencode: 'mem' } },
      });
      const outcome = result(report, 'memory', 'opencode');
      assert.equal(get(outcome, 'state'), 'satisfied', kind);
      assert.ok(
        !(get(outcome, 'diagnostics') as string[]).join('\n').includes('conflict'),
        kind,
      );
      const entry = get(get(get(get(report, 'clients'), 'opencode'), 'entries'), 'mem');
      assert.equal(get(entry, 'file'), 'opencode.json', kind);
      const aliases = get(entry, 'files') as string[];
      assert.ok(aliases.length > 1, kind);
      assert.equal(new Set(aliases).size, aliases.length, kind);

      const plan = planFor(
        { memory: { clients: ['opencode'] } },
        { root, mapping: { memory: { opencode: 'mem' } } },
      );
      assert.equal(get(action(plan, 'memory', 'opencode'), 'action'), 'reuse', kind);
      const outcomeApply = mc.apply(confirm(plan));
      assert.deepEqual(get(outcomeApply, 'files_written'), [], kind);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
});

test('test_opencode_overlap_conflicts_are_found_with_an_empty_mapping', () => {
  const temp = realpathSync(makeTemp());
  try {
    const root = join(temp, 'project');
    cpSync(APPLY_PROJECT, root, { recursive: true });
    writeJsonFile(join(root, 'opencode.json'), {
      mcp: {
        servers: {
          foo: { type: 'remote', url: 'https://memory.example.test/mcp' },
        },
      },
    });
    writeJsonFile(join(root, 'opencode.jsonc'), {
      mcp: {
        servers: {
          foo: { type: 'remote', url: 'https://elsewhere.example.test/mcp' },
        },
      },
    });
    const report = assess({ root, clients: ['opencode'], mapping: {} });
    const outcome = result(report, 'memory', 'opencode');
    assert.equal(get(outcome, 'state'), 'conflict');
    const diagnostics = (get(outcome, 'diagnostics') as string[]).join('\n');
    assert.ok(diagnostics.includes('opencode.json'));
    assert.ok(diagnostics.includes('opencode.jsonc'));
    const planned = action(
      planFor({ memory: { clients: ['opencode'] } }, { root, mapping: {} }),
      'memory',
      'opencode',
    );
    assert.equal(get(planned, 'action'), 'conflict-needs-resolution');
    const planText = (get(planned, 'diagnostics') as string[]).join('\n');
    assert.ok(planText.includes('opencode.json, opencode.jsonc'));
    assert.ok(planText.includes('writes a second registration to opencode.json'));
    assert.ok(!planText.includes("only working plan resolution is 'keep'"));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }

  const disabledTemp = realpathSync(makeTemp());
  try {
    const root = join(disabledTemp, 'project');
    cpSync(PROJECT, root, { recursive: true });
    writeJsonFile(join(root, 'opencode.json'), {
      mcp: {
        servers: {
          svc: { type: 'remote', url: 'https://search.example.test/mcp' },
        },
      },
    });
    writeJsonFile(join(root, 'opencode.jsonc'), {
      mcp: { svc: { enabled: false } },
    });
    const report = assess({ root, clients: ['opencode'], mapping: {} });
    const outcome = result(report, 'docs-search', 'opencode');
    assert.equal(get(outcome, 'state'), 'conflict');
    const diagnostics = (get(outcome, 'diagnostics') as string[]).join('\n');
    assert.ok(diagnostics.includes('opencode.json'));
    assert.ok(diagnostics.includes('opencode.jsonc'));
  } finally {
    rmSync(disabledTemp, { recursive: true, force: true });
  }
});

test('test_opencode_manual_key_form_follows_an_aliased_target', () => {
  const temp = realpathSync(makeTemp());
  try {
    const root = join(temp, 'project');
    cpSync(APPLY_PROJECT, root, { recursive: true });
    rmSync(join(root, 'opencode.json'), { force: true });
    writeJsonFile(join(root, '.opencode/opencode.json'), {
      mcp: { other: { type: 'remote', url: 'https://other.example.test/mcp' } },
    });
    symlinkSync('.opencode/opencode.json', join(root, 'opencode.jsonc'));
    const planned = action(
      planFor({ memory: { clients: ['opencode'] } }, { root }),
      'memory',
      'opencode',
    );
    const manual = get(planned, 'manual') as Dict;
    assert.equal(get(manual, 'file'), '.opencode/opencode.json');
    assert.equal(get(manual, 'key_form'), 'v1');
    const outcome = result(
      assess({
        root,
        clients: ['opencode'],
        mapping: { memory: { opencode: 'mem' } },
      }),
      'memory',
      'opencode',
    );
    assert.ok(
      (get(outcome, 'limitations') as string[]).some((text) =>
        text.includes('a manual edit to .opencode/opencode.json creates it'),
      ),
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_opencode_duplicate_registration_claim_clears_manual_paste', () => {
  const fixture = copyApplyProjectWithOpenCodeFile('opencode.jsonc');
  try {
    const doc = JSON.parse(readFileSync(fixture.file, 'utf8')) as {
      mcp: Record<string, unknown>;
    };
    delete doc.mcp.mem;
    delete (doc.mcp as Record<string, unknown>).servers;
    writeFileSync(fixture.file, JSON.stringify(doc, null, 2));
    const mapping = JSON.parse(JSON.stringify(APPLY_MAPPING)) as Record<
      string,
      Record<string, string>
    >;
    mapping.memory.opencode = 'shared-name';
    mapping.tracker.opencode = 'shared-name';
    const plan = planFor(
      { memory: { clients: ['opencode'] }, tracker: { clients: ['opencode'] } },
      { root: fixture.root, mapping },
    );
    for (const service of ['memory', 'tracker']) {
      const planned = action(plan, service, 'opencode');
      assert.equal(get(planned, 'action'), 'conflict-needs-resolution', service);
      assert.equal(get(planned, 'manual'), null, service);
      assert.ok(
        (get(planned, 'diagnostics') as string[]).some((diagnostic) =>
          diagnostic.includes('claimed by both selected services')
        ),
        service,
      );
    }
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

test('test_opencode_differently_named_alternate_match_names_only_keep_resolution', () => {
  const fixture = copyApplyProjectWithOpenCodeFile('opencode.jsonc');
  try {
    const doc = JSON.parse(readFileSync(fixture.file, 'utf8')) as {
      mcp: { servers: Record<string, unknown> };
    };
    doc.mcp.servers.other = {
      type: 'remote',
      url: 'https://memory.example.test/mcp',
    };
    delete doc.mcp.servers.mem;
    delete (doc.mcp as Record<string, unknown>).mem;
    writeFileSync(fixture.file, JSON.stringify(doc, null, 2));
    const plan = planFor(
      { memory: { clients: ['opencode'] } },
      { root: fixture.root },
    );
    const planned = action(plan, 'memory', 'opencode');
    assert.equal(get(planned, 'action'), 'conflict-needs-resolution');
    const diagnostics = (get(planned, 'diagnostics') as string[]).join('\n');
    assert.ok(diagnostics.includes("only working plan resolution is 'keep'"));
    assert.ok(diagnostics.includes('manual edit and a new plan'));
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

test('test_candidate_files_is_opencode_only', () => {
  const report = mc.assess(APPLY_PROJECT, {
    machine: APPLY_MACHINE as unknown as Dict,
    mapping: {},
    clients: ['claude', 'codex', 'antigravity'],
  });
  for (const client of ['claude', 'codex', 'antigravity']) {
    const outcome = result(report, 'memory', client);
    assert.deepEqual(get(outcome, 'candidates'), ['mem'], client);
    assert.equal(get(outcome, 'candidate_files'), undefined, client);
  }
});

test('test_pre_change_opencode_conflict_plan_is_refused_as_stale_not_malformed', () => {
  const fixture = copyApplyProjectWithOpenCodeFile('opencode.jsonc');
  try {
    const plan = confirm(pyJsonLoads(jsonDumps(planFor(
      { moved: { clients: ['opencode'] } },
      { root: fixture.root },
    ))) as Dict, {
      'moved opencode': { kind: 'keep' },
    });
    const files = get(plan, 'files');
    for (const rel of OPENCODE_PROJECT_PATHS) {
      if (rel !== 'opencode.json' && has(files, rel)) {
        if (files instanceof Map) files.delete(rel);
        else delete (files as Record<string, unknown>)[rel];
      }
    }
    const caught = throwsRegex(() => mc.apply(plan), /rebuild the plan/);
    assert.ok(!caught.message.includes('malformed plan'));
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});


function prepareOpenCodeManualTarget(root: string, form: 'v1' | 'v2'): string {
  rmSync(join(root, 'opencode.json'), { force: true });
  const file = join(root, 'opencode.jsonc');
  const other = {
    type: 'remote',
    url: 'https://other.example.test/mcp',
  };
  writeJsonFile(file, {
    mcp: form === 'v1' ? { other } : { servers: { other } },
  });
  return file;
}

/** Merge a whole-document manual snippet at its advertised key path. */
function mergeManualSnippet(
  file: string,
  manual: Dict,
  replacements: Record<string, string>,
): void {
  let snippet = String(get(manual, 'snippet'));
  for (const [placeholder, replacement] of Object.entries(replacements)) {
    snippet = snippet.split(JSON.stringify(placeholder)).join(replacement);
  }
  assert.ok(!snippet.includes('<'), `unfilled placeholder in ${snippet}`);
  const snippetDoc = JSON.parse(snippet) as Record<string, unknown>;
  const keyPath = String(get(manual, 'key_path'));
  const segments = keyPath.split('.');
  const leafName = segments[segments.length - 1];
  const snippetMcp = snippetDoc.mcp as Record<string, unknown>;
  const leaf = keyPath.startsWith('mcp.servers.')
    ? (snippetMcp.servers as Record<string, unknown>)[leafName]
    : snippetMcp[leafName];
  assert.ok(leaf !== undefined, `missing ${keyPath} in manual snippet`);

  const target = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  let container = target;
  for (const segment of segments.slice(0, -1)) {
    if (
      container[segment] === undefined ||
      typeof container[segment] !== 'object' ||
      Array.isArray(container[segment])
    ) {
      container[segment] = {};
    }
    container = container[segment] as Record<string, unknown>;
  }
  container[leafName] = leaf;
  writeFileSync(file, `${JSON.stringify(target, null, 2)}\n`);
}

function assertManualMergeAccepts(
  root: string,
  file: string,
  manual: Dict,
  replacements: Record<string, string>,
  check: () => Dict,
): void {
  assert.match(
    String(get(manual, 'instructions')),
    /merge the snippet at mcp(?:\.servers)?\.[^ ]+ in opencode\.jsonc/,
  );
  assert.match(
    String(get(manual, 'instructions')),
    /do not paste it as a second top-level "mcp" key/,
  );
  mergeManualSnippet(file, manual, replacements);
  assert.ok(
    ['satisfied', 'auth-unverified'].includes(String(get(check(), 'state'))),
    `manual merge was not accepted: ${get(check(), 'state')}`,
  );
}

test('test_opencode_manual_snippets_are_followable_in_v1_and_v2', () => {
  for (const form of ['v1', 'v2'] as const) {
    {
      const temp = realpathSync(makeTemp());
      try {
        const root = join(temp, 'project');
        cpSync(APPLY_PROJECT, root, { recursive: true });
        const file = prepareOpenCodeManualTarget(root, form);
        const plan = planFor(
          { memory: { clients: ['opencode'] } },
          { root },
        );
        const manual = get(action(plan, 'memory', 'opencode'), 'manual') as Dict;
        assertManualMergeAccepts(
          root,
          file,
          manual,
          {
            '<local_config_ref:machine-local memory profile>':
              JSON.stringify('https://memory.example.test/mcp'),
          },
          () => result(
            assess({
              root,
              clients: ['opencode'],
              mapping: { memory: { opencode: 'mem' } },
            }),
            'memory',
            'opencode',
          ),
        );
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    }

    {
      const temp = realpathSync(makeTemp());
      try {
        const root = join(temp, 'project');
        cpSync(APPLY_PROJECT, root, { recursive: true });
        const file = prepareOpenCodeManualTarget(root, form);
        const machine = {
          ...APPLY_MACHINE,
          env: [...APPLY_MACHINE.env],
          executables: [...APPLY_MACHINE.executables],
          local_config_refs: {
            ...APPLY_MACHINE.local_config_refs,
            LINT_MCP_COMMAND: {
              command: ['/fixture-tools/lint-mcp', '--stdio'],
            },
          },
        };
        const plan = planFor(
          { lint: { clients: ['opencode'] } },
          { root, machine },
        );
        const manual = get(action(plan, 'lint', 'opencode'), 'manual') as Dict;
        assert.match(
          String(get(manual, 'instructions')),
          /separate array items/,
        );
        assertManualMergeAccepts(
          root,
          file,
          manual,
          {
            '<command_ref:LINT_MCP_COMMAND>':
              '"/fixture-tools/lint-mcp", "--stdio"',
          },
          () => result(
            mc.assess(root, {
              machine: machine as unknown as Dict,
              mapping: { lint: { opencode: 'lint' } },
              clients: ['opencode'],
            }),
            'lint',
            'opencode',
          ),
        );
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    }

    {
      const fixture = createSourceRefFixture();
      try {
        const file = prepareOpenCodeManualTarget(fixture.root, form);
        const plan = mc.buildPlan(
          fixture.root,
          { sourceless: { opencode: 'source-target' } },
          {
            sourceless: {
              clients: ['opencode'],
              source: { client: 'claude', registration: 'apply-src' },
            },
          },
          {
            clients: ['claude', 'opencode'],
            machine: fixture.machine as unknown as Dict,
          },
        );
        const manual = get(action(plan, 'sourceless', 'opencode'), 'manual') as Dict;
        assertManualMergeAccepts(
          fixture.root,
          file,
          manual,
          {
            '<source_ref:claude/apply-src>':
              JSON.stringify('https://apply-private.example.test/mcp'),
          },
          () => result(
            mc.assess(fixture.root, {
              machine: fixture.machine as unknown as Dict,
              mapping: { sourceless: { opencode: 'source-target' } },
              clients: ['opencode'],
            }),
            'sourceless',
            'opencode',
          ),
        );
      } finally {
        rmSync(fixture.temp, { recursive: true, force: true });
      }
    }

    {
      const fixture = createSourceRefFixture();
      try {
        const file = prepareOpenCodeManualTarget(fixture.root, form);
        const plan = mc.buildPlan(
          fixture.root,
          { 'harmless-stdio': { opencode: 'harmless-target' } },
          {
            'harmless-stdio': {
              clients: ['opencode'],
              source: { client: 'claude', registration: 'harmless-src' },
            },
          },
          {
            clients: ['claude', 'opencode'],
            machine: fixture.machine as unknown as Dict,
          },
        );
        const manual = get(action(plan, 'harmless-stdio', 'opencode'), 'manual') as Dict;
        assert.match(
          String(get(manual, 'instructions')),
          /separate array items/,
        );
        assertManualMergeAccepts(
          fixture.root,
          file,
          manual,
          {
            '<source_ref:claude/harmless-src>':
              '"npx", "-y", "@scope/pkg"',
          },
          () => result(
            mc.assess(fixture.root, {
              machine: fixture.machine as unknown as Dict,
              mapping: { 'harmless-stdio': { opencode: 'harmless-target' } },
              clients: ['opencode'],
            }),
            'harmless-stdio',
            'opencode',
          ),
        );
      } finally {
        rmSync(fixture.temp, { recursive: true, force: true });
      }
    }

    {
      const temp = realpathSync(makeTemp());
      try {
        const root = join(temp, 'project');
        cpSync(APPLY_PROJECT, root, { recursive: true });
        const file = prepareOpenCodeManualTarget(root, form);
        initGitFixture(root, 'opencode.jsonc\n.agents/mcp-personal.json\n');
        commitGitFixture(root);
        const machineSelections = {
          version: 3,
          declined: {},
          personal: {
            'personal-remote': {
              type: 'remote',
              url: 'https://personal-private.example.test/mcp',
              auth: {
                mechanism: 'api-key',
                credential_ref: 'PERSONAL_TOKEN',
              },
              clients: { opencode: { args: [] } },
            },
          },
          catalog: {},
        };
        const plan = mc.buildPlan(
          root,
          { 'personal-remote': { opencode: 'personal_remote' } },
          { 'personal-remote': { clients: ['opencode'] } },
          {
            clients: ['opencode'],
            machine: APPLY_MACHINE as unknown as Dict,
            machineSelections: machineSelections as unknown as McpSelections,
          },
        );
        const manual = get(action(plan, 'personal-remote', 'opencode'), 'manual') as Dict;
        const snippet = String(get(manual, 'snippet'));
        assert.match(snippet, /"type": "remote"/);
        assert.match(snippet, /"Authorization": "Bearer \{env:PERSONAL_TOKEN\}"/);
        assert.ok(!snippet.includes('https://personal-private.example.test/mcp'));
        assertManualMergeAccepts(
          root,
          file,
          manual,
          {
            '<personal:personal-remote:redacted>':
              JSON.stringify('https://personal-private.example.test/mcp'),
          },
          () => result(
            mc.assess(root, {
              machine: APPLY_MACHINE as unknown as Dict,
              mapping: { 'personal-remote': { opencode: 'personal_remote' } },
              clients: ['opencode'],
              machineSelections: machineSelections as unknown as McpSelections,
            }),
            'personal-remote',
            'opencode',
          ),
        );
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    }
  }
});

test('test_opencode_manual_personal_stdio_missing_executable_is_not_pasteable', () => {
  const temp = realpathSync(makeTemp());
  try {
    const root = join(temp, 'project');
    cpSync(APPLY_PROJECT, root, { recursive: true });
    prepareOpenCodeManualTarget(root, 'v2');
    initGitFixture(root, 'opencode.jsonc\n.agents/mcp-personal.json\n');
    commitGitFixture(root);
    const machineSelections = {
      version: 3,
      declined: {},
      personal: {
        'personal-stdio': {
          type: 'stdio',
          command: ['missing-fixture-tool', '--stdio'],
          clients: { opencode: { args: [] } },
        },
      },
      catalog: {},
    };
    const plan = mc.buildPlan(
      root,
      { 'personal-stdio': { opencode: 'personal_stdio' } },
      { 'personal-stdio': { clients: ['opencode'] } },
      {
        clients: ['opencode'],
        machine: APPLY_MACHINE as unknown as Dict,
        machineSelections: machineSelections as unknown as McpSelections,
      },
    );
    const planned = action(plan, 'personal-stdio', 'opencode');
    assert.equal(get(planned, 'action'), 'unsupported');
    assert.equal(get(planned, 'manual'), null);
    assert.equal(get(planned, 'entry'), null);
    const diagnostics = (get(planned, 'diagnostics') as string[]).join('\n');
    assert.ok(diagnostics.includes('missing-executable'));
    assert.ok(!diagnostics.includes('merge the snippet'));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_claude_approvals_and_broad_grant_flag', () => {
  const snapshot = mc.inspectProject(PROJECT);
  const approvals = get(get(snapshot, 'claude'), 'approvals');
  assert.deepEqual(get(get(approvals, 'allow'), 'basic_memory_nas'), ['*']);
  assert.deepEqual(
    [...(get(get(approvals, 'allow'), 'tracker') as string[])].sort(),
    ['list_issues', 'read_issue'],
  );
  assert.deepEqual(get(approvals, 'disabled'), ['lint']);
  assert.equal(get(approvals, 'enable_all'), false);
  const broad = get(mc.inspectProject(join(FIXTURES, 'broad-grant')), 'claude');
  assert.equal(get(get(broad, 'approvals'), 'enable_all'), true);
  const diagnostics = (get(broad, 'diagnostics') as string[]).join('\n');
  assert.ok(diagnostics.includes('enableAllProjectMcpServers'));
  assert.ok(diagnostics.includes('never introduces'));
});

test('test_absent_client_files_are_not_errors', () => {
  const snapshot = mc.inspectProject(join(FIXTURES, 'broad-grant'));
  assert.equal(get(get(snapshot, 'codex'), 'present'), false);
  assert.deepEqual(toPlain(get(get(snapshot, 'codex'), 'entries')), {});
});

test('test_unreadable_client_file_is_explicit', () => {
  const temp = makeTemp();
  try {
    writeFileSync(join(temp, '.mcp.json'), '{not json');
    const block = get(mc.inspectProject(temp), 'claude');
    assert.equal(get(block, 'readable'), false);
    assert.ok((get(block, 'diagnostics') as string[]).length);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_discover_and_check_agree_over_empty_and_malformed_files', () => {
  type Format = 'json' | 'toml';
  const emptyDiagnostic =
    'configuration file is empty; treating it as zero registrations';
  const clientCases: { client: string; rel: string; format: Format }[] = [
    { client: 'claude', rel: '.mcp.json', format: 'json' },
    { client: 'codex', rel: '.codex/config.toml', format: 'toml' },
    { client: 'opencode', rel: 'opencode.json', format: 'json' },
    { client: 'opencode', rel: 'opencode.jsonc', format: 'json' },
    { client: 'opencode', rel: '.opencode/opencode.json', format: 'json' },
    { client: 'opencode', rel: '.opencode/opencode.jsonc', format: 'json' },
    { client: 'antigravity', rel: '.agents/mcp_config.json', format: 'json' },
  ];
  const contentCases: {
    name: string;
    content: Record<Format, string>;
    bytes?: Record<Format, Uint8Array>;
    readable: Record<Format, boolean>;
  }[] = [
    {
      name: 'empty',
      content: { json: '', toml: '' },
      readable: { json: true, toml: true },
    },
    {
      name: 'whitespace-only',
      content: { json: ' \t\r\n', toml: ' \t\r\n' },
      readable: { json: true, toml: true },
    },
    {
      name: 'comments-only',
      content: {
        json: '// only a comment\n/* and a block comment */\n',
        toml: '# only a comment\n',
      },
      readable: { json: false, toml: true },
    },
    {
      name: 'byte-order-mark-only',
      content: { json: '\ufeff', toml: '\ufeff' },
      readable: { json: false, toml: true },
    },
    {
      name: 'truncated',
      content: { json: '{"mcpServers":', toml: '[mcp_servers' },
      readable: { json: false, toml: false },
    },
    {
      name: 'undecodable',
      content: { json: '', toml: '' },
      bytes: {
        json: new Uint8Array([0xff]),
        toml: new Uint8Array([0xff]),
      },
      readable: { json: false, toml: false },
    },
  ];
  for (const clientCase of clientCases) {
    for (const contentCase of contentCases) {
      const temp = makeTemp();
      try {
        const root = join(temp, 'project');
        const home = join(temp, 'home');
        const xdg = join(temp, 'xdg');
        const pathDir = join(temp, 'bin');
        for (const directory of [root, home, xdg, pathDir]) {
          mkdirSync(directory, { recursive: true });
        }
        const target = join(root, ...clientCase.rel.split('/'));
        mkdirSync(dirname(target), { recursive: true });
        const bytes = contentCase.bytes?.[clientCase.format];
        if (bytes === undefined) {
          writeFileSync(target, contentCase.content[clientCase.format], 'utf8');
        } else {
          writeFileSync(target, bytes);
        }
        const report = discoverMcpRegistrations({
          root,
          home,
          env: { HOME: home, XDG_CONFIG_HOME: xdg, PATH: pathDir },
        });
        const source = report.sources.find(
          (candidate) =>
            candidate.client === clientCase.client &&
            candidate.scope === 'project' &&
            candidate.path === clientCase.rel,
        );
        assert.ok(
          source,
          `missing discovery source for ${clientCase.client}/${clientCase.rel}`,
        );
        const block = get(
          mc.inspectProject(root, [clientCase.client]),
          clientCase.client,
        );
        const label = `${clientCase.client}/${clientCase.rel}/${contentCase.name}`;
        const discoverReadable = source.inspection === 'ok';
        const checkReadable = get(block, 'readable') === true;
        assert.equal(checkReadable, discoverReadable, label);
        assert.equal(
          discoverReadable,
          contentCase.readable[clientCase.format],
          label,
        );
        if (
          clientCase.format === 'json' &&
          (contentCase.name === 'empty' || contentCase.name === 'whitespace-only')
        ) {
          assert.ok(source.diagnostics.includes(emptyDiagnostic), label);
          assert.ok(
            (get(block, 'diagnostics') as string[]).includes(
              `${clientCase.rel}: ${emptyDiagnostic}`,
            ),
            label,
          );
        }
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    }
  }
});

// smol-toml hands TOML calendar values back as `TomlDate` objects while
// `tomllib` produces `datetime` values — neither is a dict, so these
// fields degrade to unknown-inspection exactly like any other non-table.
test('test_codex_toml_date_env_is_not_a_table', () => {
  const temp = makeTemp();
  try {
    mkdirSync(join(temp, '.codex'));
    writeFileSync(
      join(temp, '.codex', 'config.toml'),
      '[mcp_servers.demo]\ncommand = "tool"\nenv = 1979-05-27\n',
    );
    const entries = get(get(mc.inspectProject(temp), 'codex'), 'entries');
    const demo = get(entries, 'demo');
    assert.equal(get(demo, 'inspection'), 'unknown');
    assert.equal(get(demo, 'transport'), 'stdio');
    assert.deepEqual(get(demo, 'env_names'), []);
    assert.deepEqual(get(demo, 'notes'), ["'env' must be a table"]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_codex_toml_date_entry_is_not_a_table', () => {
  const temp = makeTemp();
  try {
    mkdirSync(join(temp, '.codex'));
    writeFileSync(
      join(temp, '.codex', 'config.toml'),
      '[mcp_servers]\ndemo = 07:32:00\n',
    );
    const entries = get(get(mc.inspectProject(temp), 'codex'), 'entries');
    const demo = get(entries, 'demo');
    assert.equal(get(demo, 'inspection'), 'unknown');
    assert.equal(get(demo, 'transport'), null);
    assert.deepEqual(get(demo, 'notes'), ['entry is not a table']);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_codex_toml_date_http_headers_is_not_a_table', () => {
  const temp = makeTemp();
  try {
    mkdirSync(join(temp, '.codex'));
    writeFileSync(
      join(temp, '.codex', 'config.toml'),
      '[mcp_servers.demo]\nurl = "https://demo.example.test/mcp"\n' +
        'http_headers = 1979-05-27T07:32:00\n',
    );
    const entries = get(get(mc.inspectProject(temp), 'codex'), 'entries');
    const demo = get(entries, 'demo');
    assert.equal(get(demo, 'inspection'), 'unknown');
    assert.equal(get(demo, 'transport'), 'remote');
    assert.deepEqual(get(demo, 'header_names'), []);
    assert.deepEqual(get(demo, 'notes'), ["'http_headers' must be a table"]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

// --- ClassificationTests ----------------------------------------------------

test('test_satisfied_registration_under_a_different_name', () => {
  const report = assess();
  for (const client of mc.CLIENTS) {
    const outcome = result(report, 'basic-memory', client);
    assert.equal(get(outcome, 'state'), 'satisfied');
    assert.equal(
      get(outcome, 'registration'),
      (MAPPING['basic-memory'] as Record<string, string>)[client],
    );
    // The registration name stays data; no rename is implied.
    assert.notEqual(get(outcome, 'registration'), 'basic-memory');
  }
});

test('test_auth_unverified_is_distinct_from_missing', () => {
  const report = assess();
  for (const client of mc.CLIENTS) {
    const outcome = result(report, 'issue-tracker', client);
    assert.equal(get(outcome, 'state'), 'auth-unverified');
    assert.ok(
      (get(outcome, 'limitations') as string[]).some((limit) =>
        limit.includes('cannot verify login'),
      ),
    );
  }
});

test('test_conflicts_and_missing_executables', () => {
  const report = assess();
  const lint = result(report, 'local-lint', 'claude');
  assert.equal(get(lint, 'state'), 'conflict');
  assert.ok(
    (get(lint, 'diagnostics') as string[]).some((d) =>
      d.includes('disabledMcpjsonServers'),
    ),
  );
  for (const client of ['codex', 'opencode']) {
    const outcome = result(report, 'local-lint', client);
    assert.equal(get(outcome, 'state'), 'missing-executable');
    assert.ok(
      (get(outcome, 'diagnostics') as string[]).some((d) =>
        d.includes('lint-mcp'),
      ),
    );
  }
});

test('test_unknown_unsupported_and_proposed_states', () => {
  const report = assess();
  const docsApi: Record<string, string> = {
    claude: 'unknown-inspection',
    codex: 'unsupported',
    opencode: 'unsupported',
  };
  for (const [client, state] of Object.entries(docsApi)) {
    assert.equal(get(result(report, 'docs-api', client), 'state'), state);
  }
  for (const client of mc.CLIENTS) {
    const outcome = result(report, 'docs-search', client);
    assert.equal(get(outcome, 'state'), 'proposed');
  }
  for (const client of mc.CLIENTS) {
    const outcome = result(report, 'declared-only', client);
    assert.equal(get(outcome, 'state'), 'unknown-inspection');
    assert.ok(
      (get(outcome, 'limitations') as string[]).some((limit) =>
        limit.includes('unknown'),
      ),
    );
  }
});

test('test_results_name_client_environment_service_state', () => {
  const report = assess();
  assert.equal(get(report, 'environment'), 'workstation');
  const declared = new Set(get(get(report, 'manifest'), 'services') as string[]);
  const seen = new Set<string>();
  for (const entry of get(report, 'results') as Dict[]) {
    seen.add(`${get(entry, 'service')} ${get(entry, 'client')}`);
    assert.ok((mc.CLIENTS as readonly string[]).includes(get(entry, 'client') as string));
    assert.equal(get(entry, 'environment'), 'workstation');
    assert.ok((mc.STATES as readonly string[]).includes(get(entry, 'state') as string));
    assert.ok(Array.isArray(get(entry, 'limitations')));
    assert.ok(Array.isArray(get(entry, 'diagnostics')));
  }
  assert.equal(seen.size, declared.size * mc.CLIENTS.length);
  for (const service of declared) {
    for (const client of mc.CLIENTS) {
      assert.ok(seen.has(`${service} ${client}`));
    }
  }
});

test('test_optional_failures_leave_unrelated_services_usable', () => {
  const report = assess();
  const states = new Map<string, string>();
  for (const entry of get(report, 'results') as Dict[]) {
    if (get(entry, 'client') === 'codex') {
      states.set(get(entry, 'service') as string, get(entry, 'state') as string);
    }
  }
  assert.equal(states.get('local-lint'), 'missing-executable');
  assert.equal(states.get('issue-tracker'), 'auth-unverified');
  assert.equal(states.get('basic-memory'), 'satisfied');
});

// --- MappingTests --------------------------------------------------------

test('test_unconfirmed_equivalence_is_proposed_not_satisfied', () => {
  const report = assess({ mapping: {} });
  let outcome = result(report, 'basic-memory', 'claude');
  assert.equal(get(outcome, 'state'), 'proposed');
  assert.deepEqual(get(outcome, 'candidates'), ['basic_memory_nas']);
  assert.ok(
    (get(outcome, 'limitations') as string[]).some((limit) =>
      limit.includes('owner selection'),
    ),
  );
  // Codex registration carries a trailing slash; the URL heuristic
  // still proposes it after single-slash normalization.
  outcome = result(report, 'basic-memory', 'codex');
  assert.equal(get(outcome, 'state'), 'proposed');
  assert.deepEqual(get(outcome, 'candidates'), ['memory']);
  // The stdio heuristic matches the resolved command, args included.
  outcome = result(report, 'local-lint', 'opencode');
  assert.equal(get(outcome, 'state'), 'proposed');
  assert.deepEqual(get(outcome, 'candidates'), ['lint']);
});

test('test_explicit_selection_overrides_proposals', () => {
  // A confirmed name pointing elsewhere is a conflict, not a silent
  // accept; the heuristic candidate for the same service stays data.
  const report = assess({ mapping: { 'issue-tracker': { opencode: 'memory' } } });
  const outcome = result(report, 'issue-tracker', 'opencode');
  assert.equal(get(outcome, 'state'), 'conflict');
  assert.equal(get(outcome, 'registration'), 'memory');
  assert.ok(
    (get(outcome, 'diagnostics') as string[]).some((d) =>
      d.includes('different'),
    ),
  );
});

test('test_confirmed_absent_registration_is_proposed', () => {
  const report = assess({ mapping: { 'basic-memory': { claude: 'not-there' } } });
  const outcome = result(report, 'basic-memory', 'claude');
  assert.equal(get(outcome, 'state'), 'proposed');
  assert.equal(get(outcome, 'registration'), 'not-there');
});

test('test_confirmed_shadowed_registration_is_conflict', () => {
  const report = assess({ mapping: { 'docs-api': { opencode: 'shadow' } } });
  const outcome = result(report, 'docs-api', 'opencode');
  assert.equal(get(outcome, 'state'), 'conflict');
  assert.ok(
    (get(outcome, 'diagnostics') as string[]).some((d) =>
      d.includes('shadow'),
    ),
  );
});

// --- ManifestTests --------------------------------------------------------

test('test_absent_manifest_reports_no_requirements', () => {
  const report = mc.assess(join(FIXTURES, 'no-manifest'), {
    machine: MACHINE as unknown as Dict,
  });
  assert.equal(get(get(report, 'manifest'), 'present'), false);
  assert.ok(
    (get(get(report, 'manifest'), 'note') as string).includes(
      'no MCP requirements',
    ),
  );
  assert.deepEqual(get(report, 'results'), []);
  const entries = get(get(get(report, 'clients'), 'claude'), 'entries');
  assert.ok(has(entries, 'solo'));
});

test('test_invalid_manifest_is_a_diagnostic_not_a_crash', () => {
  const temp = makeTemp();
  try {
    mkdirSync(join(temp, '.agents'));
    writeFileSync(
      join(temp, '.agents', 'mcp-requirements.json'),
      '{"version": 9, "services": {}}',
    );
    const report = mc.assess(temp, { machine: {} as Dict });
    assert.equal(get(get(report, 'manifest'), 'present'), true);
    assert.ok((get(get(report, 'manifest'), 'error') as string).includes('version'));
    assert.deepEqual(get(report, 'results'), []);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

// --- RedactionTests --------------------------------------------------------

test('test_sentinel_never_appears_in_any_emitted_structure', () => {
  const emitted = [
    mc.inspectProject(PROJECT),
    assess(),
    assess({ mapping: {} }),
    mc.assess(join(FIXTURES, 'broad-grant'), {
      machine: MACHINE as unknown as Dict,
    }),
  ];
  for (const structure of emitted) {
    const text = jsonDumps(structure);
    assert.ok(!text.includes(SENTINEL));
    for (const value of strings(structure)) {
      assert.ok(!value.includes(SENTINEL));
    }
  }
});

test('test_literal_secret_values_are_counted_never_echoed', () => {
  const unrelated = get(
    get(get(mc.inspectProject(PROJECT), 'claude'), 'entries'),
    'unrelated',
  );
  assert.deepEqual(get(unrelated, 'env_names'), ['API_KEY']);
  assert.ok(
    (get(unrelated, 'notes') as string[]).some((note) =>
      note.includes('redacted'),
    ),
  );
  const headers = get(
    get(get(mc.inspectProject(PROJECT), 'codex'), 'entries'),
    'unrelated',
  );
  assert.deepEqual(get(headers, 'header_names'), ['X-Api-Key']);
});

// --- PlanTests ------------------------------------------------------------

function planFor(
  selections: unknown,
  options: {
    mapping?: unknown;
    root?: string;
    machine?: unknown;
  } = {},
): Dict {
  return mc.buildPlan(
    options.root ?? APPLY_PROJECT,
    options.mapping ?? APPLY_MAPPING,
    selections,
    { machine: (options.machine ?? APPLY_MACHINE) as Dict },
  );
}

test('test_empty_project_files_match_absent_check_and_plan_states', () => {
  const cases = [
    { client: 'claude', rel: '.mcp.json' },
    { client: 'opencode', rel: 'opencode.json' },
    { client: 'antigravity', rel: '.agents/mcp_config.json' },
  ];
  for (const testCase of cases) {
    for (const content of ['', ' \t\n']) {
      const contentLabel = content === '' ? 'empty' : 'whitespace-only';
      const absentTemp = makeTemp();
      const emptyTemp = makeTemp();
      try {
        const absentRoot = copyBareProject(absentTemp);
        const emptyRoot = copyBareProject(emptyTemp);
        writeTextFile(
          join(emptyRoot, ...testCase.rel.split('/')),
          content,
        );
        const options = {
          machine: APPLY_MACHINE as unknown as Dict,
          clients: [testCase.client],
        };
        const absentReport = mc.assess(absentRoot, {
          ...options,
          mapping: APPLY_MAPPING,
        });
        const emptyReport = mc.assess(emptyRoot, {
          ...options,
          mapping: APPLY_MAPPING,
        });
        for (const service of ['tracker', 'lint']) {
          assert.equal(
            get(result(emptyReport, service, testCase.client), 'state'),
            get(result(absentReport, service, testCase.client), 'state'),
            `${testCase.client}/${service}/${contentLabel} check state`,
          );
        }
        const block = get(
          mc.inspectProject(emptyRoot, [testCase.client]),
          testCase.client,
        );
        assert.equal(get(block, 'present'), true, testCase.client);
        assert.equal(get(block, 'readable'), true, testCase.client);
        assert.ok(
          (get(block, 'diagnostics') as string[]).includes(
            `${testCase.rel}: configuration file is empty; treating it as zero registrations`,
          ),
          `${testCase.client}/${contentLabel}`,
        );

        const selections = {
          tracker: { clients: [testCase.client] },
          lint: { clients: [testCase.client] },
        };
        const absentPlan = mc.buildPlan(
          absentRoot,
          APPLY_MAPPING,
          selections,
          options,
        );
        const emptyPlan = mc.buildPlan(
          emptyRoot,
          APPLY_MAPPING,
          selections,
          options,
        );
        assert.deepEqual(
          get(emptyPlan, 'diagnostics'),
          [
            ...(get(absentPlan, 'diagnostics') as string[]),
            `${testCase.rel}: configuration file is empty; treating it as zero registrations`,
          ],
          `${testCase.client}/${contentLabel} plan diagnostics`,
        );
        for (const service of ['tracker', 'lint']) {
          const absentAction = action(absentPlan, service, testCase.client);
          const emptyAction = action(emptyPlan, service, testCase.client);
          assert.equal(
            get(emptyAction, 'action'),
            get(absentAction, 'action'),
            `${testCase.client}/${service}/${contentLabel} plan action`,
          );
          assert.equal(
            get(emptyAction, 'file'),
            get(absentAction, 'file'),
            `${testCase.client}/${service}/${contentLabel} plan file`,
          );
        }
      } finally {
        rmSync(absentTemp, { recursive: true, force: true });
        rmSync(emptyTemp, { recursive: true, force: true });
      }
    }
  }
});

test('test_empty_alternate_opencode_file_gets_v2_manual_entry_only', () => {
  for (const rel of [
    'opencode.jsonc',
    '.opencode/opencode.json',
    '.opencode/opencode.jsonc',
  ]) {
    const temp = makeTemp();
    try {
      const root = copyBareProject(temp);
      writeTextFile(join(root, ...rel.split('/')), '');
      const plan = mc.buildPlan(
        root,
        APPLY_MAPPING,
        { tracker: { clients: ['opencode'] } },
        {
          machine: APPLY_MACHINE as unknown as Dict,
          clients: ['opencode'],
        },
      );
      const planned = action(plan, 'tracker', 'opencode');
      assert.equal(get(planned, 'action'), 'unsupported', rel);
      assert.equal(get(planned, 'file'), rel, rel);
      const manual = get(planned, 'manual');
      assert.equal(get(manual, 'file'), rel, rel);
      assert.equal(get(manual, 'key_path'), 'mcp.servers.tracker', rel);
      assert.equal(get(manual, 'key_form'), 'v2', rel);
      assert.ok(
        String(get(manual, 'form_note')).includes('target form cannot be told'),
        rel,
      );
      assert.ok(
        String(get(manual, 'snippet')).includes('"servers"'),
        `${rel} snippet uses mcp.servers`,
      );

      const outcome = mc.apply(confirm(plan));
      assert.deepEqual(get(outcome, 'files_written'), [], rel);
      assert.equal(existsSync(join(root, 'opencode.json')), false, rel);
      assert.equal(readFileSync(join(root, ...rel.split('/')), 'utf8'), '', rel);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
});

test('test_plan_classifies_every_selected_pair', () => {
  const plan = planFor(['memory', 'tracker', 'lint', 'blocked', 'moved']);
  assert.equal(get(action(plan, 'memory', 'claude'), 'action'), 'reuse');
  assert.deepEqual(get(action(plan, 'memory', 'claude'), 'approvals'), []);
  for (const client of ['codex', 'opencode']) {
    assert.equal(get(action(plan, 'memory', client), 'action'), 'reuse');
  }
  for (const client of mc.CLIENTS) {
    assert.equal(get(action(plan, 'tracker', client), 'action'), 'add');
    assert.equal(get(action(plan, 'lint', client), 'action'), 'add');
    assert.equal(
      get(action(plan, 'blocked', client), 'action'),
      'conflict-needs-resolution',
    );
    assert.equal(
      get(action(plan, 'moved', client), 'action'),
      'conflict-needs-resolution',
    );
  }
});

test('test_plan_entries_follow_documented_client_shapes', () => {
  const plan = planFor(['tracker', 'lint']);
  assert.deepEqual(toPlain(get(action(plan, 'tracker', 'claude'), 'entry')), {
    type: 'http',
    url: 'https://tracker.example.test/mcp',
    headers: { Authorization: 'Bearer ${TRACKER_API_TOKEN}' },
  });
  assert.deepEqual(toPlain(get(action(plan, 'lint', 'claude'), 'entry')), {
    command: 'lint-mcp',
    args: ['--stdio'],
    env: { LINT_BACKEND_TOKEN: '${LINT_BACKEND_TOKEN}' },
  });
  assert.deepEqual(toPlain(get(action(plan, 'tracker', 'codex'), 'entry')), {
    url: 'https://tracker.example.test/mcp',
    bearer_token_env_var: 'TRACKER_API_TOKEN',
  });
  assert.deepEqual(toPlain(get(action(plan, 'lint', 'codex'), 'entry')), {
    command: 'lint-mcp',
    args: ['--stdio'],
    env_vars: ['LINT_BACKEND_TOKEN'],
  });
  assert.deepEqual(
    toPlain(get(action(plan, 'tracker', 'opencode'), 'entry')),
    {
      type: 'remote',
      url: 'https://tracker.example.test/mcp',
      headers: { Authorization: 'Bearer {env:TRACKER_API_TOKEN}' },
      oauth: false,
    },
  );
  assert.deepEqual(toPlain(get(action(plan, 'lint', 'opencode'), 'entry')), {
    type: 'local',
    command: ['lint-mcp', '--stdio'],
    environment: { LINT_BACKEND_TOKEN: '{env:LINT_BACKEND_TOKEN}' },
  });
});

test('test_plan_is_redacted', () => {
  const plan = planFor({
    memory: true,
    tracker: true,
    lint: true,
    blocked: true,
    moved: true,
    'oauth-docs': true,
    'partner-api': {
      source: { client: 'opencode', registration: 'partner' },
    },
  });
  const text = jsonDumps(plan);
  assert.ok(!text.includes(SENTINEL));
  for (const value of strings(plan)) {
    assert.ok(!value.includes(SENTINEL));
  }
});

test('test_untranslatable_source_fields_are_reported_not_copied', () => {
  const plan = planFor({
    'partner-api': {
      source: { client: 'opencode', registration: 'partner' },
    },
  });
  const entry = action(plan, 'partner-api', 'codex');
  assert.equal(get(entry, 'action'), 'add');
  assert.deepEqual(toPlain(get(entry, 'entry')), {
    url: '<source_ref:opencode/partner>',
    bearer_token_env_var: 'PARTNER_TOKEN',
  });
  assert.deepEqual(toPlain(get(entry, 'source_ref')), {
    client: 'opencode',
    registration: 'partner',
    file: 'opencode.json',
  });
  const reported = (get(entry, 'untranslated') as string[]).join('\n');
  assert.ok(reported.includes('X-Partner-Key'));
  assert.ok(reported.includes('timeout'));
  // The selected source stays a reuse on its own client and gains
  // only the missing approval on Claude.
  assert.equal(get(action(plan, 'partner-api', 'opencode'), 'action'), 'reuse');
  assert.equal(
    get(action(plan, 'partner-api', 'claude'), 'action'),
    'approval-grant',
  );
  assert.deepEqual(
    get(action(plan, 'partner-api', 'claude'), 'approvals'),
    ['partner'],
  );
});

test('test_oauth_is_an_interactive_prerequisite', () => {
  const plan = planFor(['oauth-docs']);
  for (const client of mc.CLIENTS) {
    const entry = action(plan, 'oauth-docs', client);
    assert.equal(get(entry, 'action'), 'add');
    const entryKeys = new Set(
      keysOf(get(entry, 'entry')).map((key) => key.toLowerCase()),
    );
    assert.ok(!entryKeys.has('oauth'));
    assert.ok(!has(get(entry, 'entry'), 'headers'));
    assert.ok(
      (get(entry, 'prerequisites') as string[]).some((note) =>
        note.includes('interactive'),
      ),
    );
  }
});

test('test_absent_manifest_leaves_selections_unplanned', () => {
  const plan = planFor(['tracker'], { root: join(FIXTURES, 'no-manifest') });
  assert.deepEqual(get(plan, 'actions'), []);
  assert.ok((get(plan, 'diagnostics') as string[]).length);
  assert.equal(get(get(plan, 'manifest'), 'present'), false);
});

test('test_duplicate_registration_claims_are_conflicts', () => {
  const mapping = JSON.parse(JSON.stringify(APPLY_MAPPING));
  mapping['tracker'] = { ...mapping['tracker'], claude: 'mem' };
  const plan = planFor(['memory', 'tracker'], { mapping });
  assert.equal(
    get(action(plan, 'memory', 'claude'), 'action'),
    'conflict-needs-resolution',
  );
  assert.equal(
    get(action(plan, 'tracker', 'claude'), 'action'),
    'conflict-needs-resolution',
  );
});

test('test_digest_records_cover_write_destinations', () => {
  const plan = planFor(['tracker']);
  assert.deepEqual(
    new Set(keysOf(get(plan, 'files'))),
    new Set([
      '.mcp.json',
      '.claude/settings.local.json',
      '.codex/config.toml',
      'opencode.json',
      'opencode.jsonc',
      '.opencode/opencode.json',
      '.opencode/opencode.jsonc',
    ]),
  );
  for (const rel of keysOf(get(plan, 'files'))) {
    const meta = get(get(plan, 'files'), rel);
    if (
      ['opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc']
        .includes(rel)
    ) {
      assert.equal(get(meta, 'present'), false);
      assert.equal(get(meta, 'digest'), null);
    } else {
      assert.equal(get(meta, 'present'), true);
      assert.ok((get(meta, 'digest') as string).startsWith('sha256:'));
    }
  }
  const reuse = planFor(['memory']);
  assert.ok(!has(get(reuse, 'files'), '.mcp.json'));
  assert.ok(!has(get(reuse, 'files'), '.codex/config.toml'));
  assert.ok(!has(get(reuse, 'files'), '.claude/settings.local.json'));
});

test('test_shadowed_registration_is_a_conflict', () => {
  const plan = planFor({ shadowed: { clients: ['opencode'] } });
  const entry = action(plan, 'shadowed', 'opencode');
  assert.equal(get(entry, 'action'), 'conflict-needs-resolution');
  assert.ok(
    (get(entry, 'diagnostics') as string[]).some((note) =>
      note.includes('shadow'),
    ),
  );
});

// --- ApplyTests ------------------------------------------------------------

let applyTemp: string | null = null;
let applyRoot: string | null = null;

function applySetup(): void {
  applyTemp = makeTemp();
  applyRoot = join(applyTemp, 'project');
  cpSync(APPLY_PROJECT, applyRoot, { recursive: true });
}

/** The ApplyTests scratch copy, created on first use. */
function ensureApplyRoot(): string {
  if (applyRoot === null) applySetup();
  return applyRoot as string;
}

afterEach(() => {
  if (applyTemp) rmSync(applyTemp, { recursive: true, force: true });
  applyTemp = applyRoot = null;
})

function rootPlan(
  selections: unknown,
  options: { mapping?: unknown; root?: string | null; machine?: unknown } = {},
): Dict {
  return mc.buildPlan(
    options.root ?? ensureApplyRoot(),
    options.mapping ?? APPLY_MAPPING,
    selections,
    { machine: (options.machine ?? APPLY_MACHINE) as Dict },
  );
}

function texts(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of DESTINATIONS) {
    const path = join(root, rel);
    if (existsSync(path)) out[rel] = readFileSync(path, 'utf8');
  }
  return out;
}

test('test_unconfirmed_plan_refuses_and_writes_nothing', () => {
  const plan = rootPlan(['tracker', 'lint']);
  const before = texts(ensureApplyRoot());
  throwsRegex(() => mc.apply(plan));
  assert.deepEqual(texts(ensureApplyRoot()), before);
});

test('test_malformed_plan_and_root_mismatch_refuse', () => {
  throwsRegex(() => mc.apply({}));
  const bad = rootPlan(['tracker']);
  set(bad, 'confirmed', true);
  set(bad, 'actions', [new Map([['action', 'bogus']])]);
  throwsRegex(() => mc.apply(bad));
  const plan = rootPlan(['tracker']);
  set(plan, 'confirmed', true);
  const other = makeTemp();
  try {
    throwsRegex(() => mc.apply(plan, other));
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test('test_round_trip_per_client_and_unrelated_preserved', () => {
  const root = ensureApplyRoot();
  const plan = confirm(rootPlan(['tracker', 'lint']));
  const outcome = mc.apply(plan);
  assert.deepEqual(
    new Set(get(outcome, 'files_written') as string[]),
    new Set(DESTINATIONS),
  );
  const claude = readJson(join(root, '.mcp.json'));
  assert.deepEqual(toPlain(get(get(claude, 'mcpServers'), 'tracker')), {
    type: 'http',
    url: 'https://tracker.example.test/mcp',
    headers: { Authorization: 'Bearer ${TRACKER_API_TOKEN}' },
  });
  assert.deepEqual(toPlain(get(get(claude, 'mcpServers'), 'lint')), {
    command: 'lint-mcp',
    args: ['--stdio'],
    env: { LINT_BACKEND_TOKEN: '${LINT_BACKEND_TOKEN}' },
  });
  assert.deepEqual(toPlain(get(get(claude, 'mcpServers'), 'unrelated')), {
    command: 'secret-runner',
    args: ['--api-key', SENTINEL],
    env: { API_KEY: SENTINEL },
  });
  const codexText = readFileSync(join(root, '.codex/config.toml'), 'utf8');
  const codex = tomlLoads(codexText);
  assert.deepEqual(toPlain(get(get(codex, 'mcp_servers'), 'tracker')), {
    url: 'https://tracker.example.test/mcp',
    bearer_token_env_var: 'TRACKER_API_TOKEN',
  });
  assert.deepEqual(toPlain(get(get(codex, 'mcp_servers'), 'lint')), {
    command: 'lint-mcp',
    args: ['--stdio'],
    env_vars: ['LINT_BACKEND_TOKEN'],
  });
  // Comments and unrelated tables survive the targeted TOML edit.
  assert.ok(codexText.includes('# Codex project configuration fixture.'));
  assert.ok(codexText.includes('model = "gpt-5"'));
  assert.deepEqual(toPlain(get(get(codex, 'mcp_servers'), 'unrelated')), {
    command: 'secret-runner',
    env: { API_KEY: SENTINEL },
  });
  const opencode = readJson(join(root, 'opencode.json'));
  assert.deepEqual(
    toPlain(get(get(get(opencode, 'mcp'), 'servers'), 'tracker')),
    {
      type: 'remote',
      url: 'https://tracker.example.test/mcp',
      headers: { Authorization: 'Bearer {env:TRACKER_API_TOKEN}' },
      oauth: false,
    },
  );
  assert.deepEqual(
    toPlain(get(get(get(opencode, 'mcp'), 'servers'), 'lint')),
    {
      type: 'local',
      command: ['lint-mcp', '--stdio'],
      environment: { LINT_BACKEND_TOKEN: '{env:LINT_BACKEND_TOKEN}' },
    },
  );
  assert.deepEqual(
    toPlain(
      get(
        get(get(get(opencode, 'mcp'), 'servers'), 'unrelated'),
        'environment',
      ),
    ),
    { API_KEY: SENTINEL },
  );
  assert.equal(get(opencode, 'theme'), 'fixture');
  // The secret-bearing unrelated values remain byte-identical:
  // every sentinel occurrence survives the edit verbatim.
  for (const rel of DESTINATIONS) {
    if (rel === '.claude/settings.local.json') continue;
    const countOccurrences = (text: string): number =>
      text.split(SENTINEL).length - 1;
    assert.equal(
      countOccurrences(readFileSync(join(root, rel), 'utf8')),
      countOccurrences(readFileSync(join(APPLY_PROJECT, rel), 'utf8')),
    );
  }
});

test('test_apply_writes_valid_files_for_empty_destinations', () => {
  const cases = [
    { client: 'claude', rel: '.mcp.json', service: 'tracker' },
    { client: 'opencode', rel: 'opencode.json', service: 'tracker' },
    { client: 'antigravity', rel: '.agents/mcp_config.json', service: 'lint' },
  ];
  for (const testCase of cases) {
    const temp = makeTemp();
    try {
      const root = copyBareProject(temp);
      writeTextFile(join(root, ...testCase.rel.split('/')), '');
      if (testCase.client === 'claude') {
        writeTextFile(join(root, '.claude', 'settings.local.json'), '');
      }
      const selections: Record<string, unknown> = {};
      selections[testCase.service] = { clients: [testCase.client] };
      const plan = mc.buildPlan(
        root,
        APPLY_MAPPING,
        selections,
        {
          machine: APPLY_MACHINE as unknown as Dict,
          clients: [testCase.client],
        },
      );
      assert.equal(
        get(action(plan, testCase.service, testCase.client), 'action'),
        'add',
        testCase.client,
      );
      const outcome = mc.apply(confirm(plan), undefined, {
        machine: APPLY_MACHINE as unknown as Dict,
      });
      assert.ok(
        (get(outcome, 'files_written') as string[]).includes(testCase.rel),
        testCase.client,
      );
      const text = readFileSync(join(root, ...testCase.rel.split('/')), 'utf8');
      assert.ok(text.startsWith('{\n  "'), `${testCase.client} formatting`);
      assert.ok(text.endsWith('\n'), `${testCase.client} trailing newline`);
      const written = readJson(join(root, ...testCase.rel.split('/')));
      if (testCase.client === 'claude') {
        assert.equal(
          get(get(get(written, 'mcpServers'), 'tracker'), 'url'),
          'https://tracker.example.test/mcp',
        );
        const settings = readJson(join(root, '.claude', 'settings.local.json'));
        assert.deepEqual(toPlain(get(settings, 'enabledMcpjsonServers')), [
          'tracker',
        ]);
        assert.equal(get(settings, 'permissions'), undefined);
      } else if (testCase.client === 'opencode') {
        assert.equal(
          get(get(get(get(written, 'mcp'), 'servers'), 'tracker'), 'type'),
          'remote',
        );
      } else {
        assert.equal(
          get(get(get(written, 'mcpServers'), 'lint'), 'command'),
          'lint-mcp',
        );
      }
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
});

test('test_unusual_client_files_are_reported_not_missing', () => {
  if (process.platform === 'win32') return;
  const targets = [
    { client: 'claude', rel: '.mcp.json' },
    { client: 'codex', rel: '.codex/config.toml' },
    { client: 'antigravity', rel: '.agents/mcp_config.json' },
  ];
  const kinds: UnusualTargetKind[] = [
    'fifo',
    'broken-link',
    'directory',
    'symlink-regular',
  ];
  for (const target of targets) {
    for (const kind of kinds) {
      const temp = makeTemp();
      try {
        const root = copyBareProject(temp);
        const file = join(root, ...target.rel.split('/'));
        createUnusualTarget(file, kind);
        const script =
          `import * as mc from './scripts/mcp_configure.ts';\n` +
          `const root = ${JSON.stringify(root)};\n` +
          `const client = ${JSON.stringify(target.client)};\n` +
          'const machine = {\n' +
          "  name: 'machine',\n" +
          "  env: ['LINT_MCP_COMMAND', 'LINT_BACKEND_TOKEN'],\n" +
          "  executables: ['lint-mcp'],\n" +
          '  local_config_refs: {\n' +
          "    LINT_MCP_COMMAND: { command: ['lint-mcp', '--stdio'] },\n" +
          '  },\n' +
          '};\n' +
          'const mapping = { lint: { [client]: \'lint\' } };\n' +
          'function pick(mapping, key) {\n' +
          '  return mapping instanceof Map ? mapping.get(key) : mapping?.[key];\n' +
          '}\n' +
          'const report = mc.assess(root, { machine, mapping, clients: [client] });\n' +
          'const block = pick(pick(report, \'clients\'), client);\n' +
          'const outcome = pick(report, \'results\').find((entry) =>\n' +
          '  pick(entry, \'service\') === \'lint\' && pick(entry, \'client\') === client\n' +
          ');\n' +
          'const plan = mc.buildPlan(\n' +
          '  root,\n' +
          '  mapping,\n' +
          '  { lint: { clients: [client] } },\n' +
          '  { machine, clients: [client] },\n' +
          ');\n' +
          'const planned = pick(plan, \'actions\').find((entry) =>\n' +
          '  pick(entry, \'service\') === \'lint\' && pick(entry, \'client\') === client\n' +
          ');\n' +
          'process.stdout.write(JSON.stringify({\n' +
          '  present: pick(block, \'present\'),\n' +
          '  readable: pick(block, \'readable\'),\n' +
          '  blockDiagnostics: pick(block, \'diagnostics\'),\n' +
          '  state: pick(outcome, \'state\'),\n' +
          '  resultDiagnostics: pick(outcome, \'diagnostics\'),\n' +
          '  action: pick(planned, \'action\'),\n' +
          '  actionDiagnostics: pick(planned, \'diagnostics\'),\n' +
          '}));\n';
        const child = spawnSync(
          process.execPath,
          ['--input-type=module', '-e', script],
          { cwd: REPO, encoding: 'utf8', timeout: 5000 },
        );
        assert.equal(child.error, undefined, `${target.rel}/${kind} timed out`);
        assert.equal(child.status, 0, child.stderr);
        const summary = JSON.parse(child.stdout) as Record<string, unknown>;
        const diagnostics = [
          ...(summary.blockDiagnostics as string[]),
          ...(summary.resultDiagnostics as string[]),
          ...(summary.actionDiagnostics as string[]),
        ].join('\n');
        assert.equal(summary.present, true, `${target.rel}/${kind}`);
        if (kind === 'symlink-regular') {
          assert.equal(summary.readable, true, `${target.rel}/${kind}`);
          assert.equal(summary.state, 'proposed', `${target.rel}/${kind}`);
          assert.equal(summary.action, 'add', `${target.rel}/${kind}`);
        } else {
          const description = UNUSUAL_TARGET_DESCRIPTIONS[kind];
          assert.equal(summary.readable, false, `${target.rel}/${kind}`);
          assert.equal(summary.state, 'unknown-inspection', `${target.rel}/${kind}`);
          assert.equal(summary.action, 'unsupported', `${target.rel}/${kind}`);
          assert.ok(
            diagnostics.includes(`${target.rel} is ${description}`),
            `${target.rel}/${kind}: ${diagnostics}`,
          );
          assert.ok(
            !diagnostics.includes('is absent; the edit would also create'),
            `${target.rel}/${kind}: ${diagnostics}`,
          );
        }
        assert.ok(unusualTargetRemains(file, kind), `${target.rel}/${kind}`);
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    }
  }
});

test('test_unusual_claude_settings_is_reported_in_check_and_plan', () => {
  if (process.platform === 'win32') return;
  const temp = makeTemp();
  try {
    const root = copyBareProject(temp);
    const settings = join(root, '.claude', 'settings.local.json');
    createUnusualTarget(settings, 'fifo');
    const report = mc.assess(root, {
      machine: APPLY_MACHINE as unknown as Dict,
      mapping: APPLY_MAPPING,
      clients: ['claude'],
    });
    const outcome = result(report, 'tracker', 'claude');
    assert.equal(get(outcome, 'state'), 'unknown-inspection');
    assert.ok(
      (get(outcome, 'diagnostics') as string[]).some((diagnostic) =>
        diagnostic.includes('.claude/settings.local.json is a named pipe')
      ),
    );
    const plan = mc.buildPlan(
      root,
      APPLY_MAPPING,
      { tracker: { clients: ['claude'] } },
      {
        machine: APPLY_MACHINE as unknown as Dict,
        clients: ['claude'],
      },
    );
    const planned = action(plan, 'tracker', 'claude');
    assert.equal(get(planned, 'action'), 'unsupported');
    assert.ok(
      (get(planned, 'diagnostics') as string[]).some((diagnostic) =>
        diagnostic.includes('.claude/settings.local.json is a named pipe')
      ),
    );
    assert.ok(unusualTargetRemains(settings, 'fifo'));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_unusual_file_in_plan_is_not_replaced_beside_another_client', () => {
  if (process.platform === 'win32') return;
  const targets = [
    { client: 'claude', rel: '.mcp.json', witness: 'codex' },
    {
      client: 'claude',
      rel: '.claude/settings.local.json',
      witness: 'codex',
      alsoAbsent: ['.mcp.json'],
    },
    { client: 'codex', rel: '.codex/config.toml', witness: 'claude' },
    {
      client: 'antigravity',
      rel: '.agents/mcp_config.json',
      witness: 'claude',
    },
  ];
  const kinds: UnusualTargetKind[] = ['fifo', 'broken-link', 'directory'];
  for (const target of targets) {
    for (const kind of kinds) {
      const temp = makeTemp();
      try {
        const root = copyBareProject(temp);
        const file = join(root, ...target.rel.split('/'));
        createUnusualTarget(file, kind);
        const plan = mc.buildPlan(
          root,
          APPLY_MAPPING,
          {
            lint: { clients: [target.client] },
            tracker: { clients: [target.witness] },
          },
          {
            machine: APPLY_MACHINE as unknown as Dict,
            clients: [target.client, target.witness],
          },
        );
        assert.equal(
          get(action(plan, 'lint', target.client), 'action'),
          'unsupported',
          `${target.rel}/${kind}`,
        );
        const outcome = mc.apply(confirm(plan), undefined, {
          machine: APPLY_MACHINE as unknown as Dict,
        });
        const written = get(outcome, 'files_written') as string[];
        assert.ok(
          !written.includes(target.rel),
          `${target.rel}/${kind}`,
        );
        for (const rel of target.alsoAbsent ?? []) {
          assert.ok(
            !written.includes(rel),
            `${target.rel}/${kind} wrote ${rel}`,
          );
        }
        const witnessWrites = target.witness === 'claude'
          ? ['.mcp.json', '.claude/settings.local.json']
          : ['.codex/config.toml'];
        assert.ok(
          written.some((rel) => witnessWrites.includes(rel)),
          `${target.rel}/${kind} blocked the other client`,
        );
        assert.ok(unusualTargetRemains(file, kind), `${target.rel}/${kind}`);
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    }
  }
});

test('test_apply_refuses_unusual_destination_that_appears_after_plan', () => {
  if (process.platform === 'win32') return;
  const targets = [
    { client: 'claude', rel: '.mcp.json', witness: 'codex' },
    {
      client: 'claude',
      rel: '.claude/settings.local.json',
      witness: 'codex',
      alsoAbsent: ['.mcp.json'],
    },
    { client: 'codex', rel: '.codex/config.toml', witness: 'claude' },
    {
      client: 'antigravity',
      rel: '.agents/mcp_config.json',
      witness: 'claude',
    },
  ];
  const kinds: UnusualTargetKind[] = ['fifo', 'broken-link', 'directory'];
  for (const target of targets) {
    for (const kind of kinds) {
      const temp = makeTemp();
      try {
        const root = copyBareProject(temp);
        const clients = [target.client, target.witness];
        const plan = mc.buildPlan(
          root,
          APPLY_MAPPING,
          {
            lint: { clients: [target.client] },
            tracker: { clients: [target.witness] },
          },
          {
            machine: APPLY_MACHINE as unknown as Dict,
            clients,
          },
        );
        const confirmed = confirm(plan);
        const planFile = join(temp, 'plan.json');
        writeFileSync(planFile, jsonDumps(confirmed));
        const file = join(root, ...target.rel.split('/'));
        createUnusualTarget(file, kind);
        const script =
          `import * as mc from './scripts/mcp_configure.ts';\n` +
          `import { pyJsonLoads } from './scripts/lib/pyloads.ts';\n` +
          `import { readFileSync } from 'node:fs';\n` +
          `const plan = pyJsonLoads(readFileSync(${JSON.stringify(planFile)}, 'utf8'));\n` +
          'const machine = {\n' +
          "  name: 'apply-machine',\n" +
          '  env: [\n' +
          "    'TRACKER_API_TOKEN', 'LINT_MCP_COMMAND', 'LINT_BACKEND_TOKEN',\n" +
          "    'PARTNER_TOKEN',\n" +
          '  ],\n' +
          "  executables: ['lint-mcp', 'npx', 'secret-runner'],\n" +
          '  local_config_refs: {\n' +
          "    LINT_MCP_COMMAND: { command: ['lint-mcp', '--stdio'] },\n" +
          '  },\n' +
          '};\n' +
          'try {\n' +
          '  mc.apply(plan, undefined, { machine });\n' +
          '  process.stdout.write(JSON.stringify({ error: null }));\n' +
          '} catch (error) {\n' +
          '  process.stdout.write(JSON.stringify({\n' +
          '    error: String(error && error.message ? error.message : error),\n' +
          '  }));\n' +
          '}\n';
        const child = spawnSync(
          process.execPath,
          ['--input-type=module', '-e', script],
          { cwd: REPO, encoding: 'utf8', timeout: 5000 },
        );
        assert.equal(child.error, undefined, `${target.rel}/${kind} timed out`);
        assert.equal(child.status, 0, child.stderr);
        const outcome = JSON.parse(child.stdout) as { error: string | null };
        const description = UNUSUAL_TARGET_DESCRIPTIONS[kind];
        assert.ok(
          outcome.error?.includes(`${target.rel} is ${description}; refusing`),
          `${target.rel}/${kind}: ${outcome.error}`,
        );
        assert.ok(
          outcome.error?.includes('no files written'),
          `${target.rel}/${kind}: ${outcome.error}`,
        );
        const witnessWrites = target.witness === 'claude'
          ? ['.mcp.json', '.claude/settings.local.json']
          : ['.codex/config.toml'];
        for (const rel of [
          ...witnessWrites,
          ...(target.alsoAbsent ?? []),
        ]) {
          assert.equal(
            existsSync(join(root, ...rel.split('/'))),
            false,
            `${target.rel}/${kind} wrote ${rel}`,
          );
        }
        assert.ok(unusualTargetRemains(file, kind), `${target.rel}/${kind}`);
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    }
  }
});

test('test_parent_that_is_not_a_directory_is_reported_and_never_partly_applied', () => {
  const targets = [
    { client: 'claude', parent: '.claude', rel: '.claude/settings.local.json' },
    { client: 'codex', parent: '.codex', rel: '.codex/config.toml' },
  ];
  const selections = { lint: { clients: ['codex'] }, tracker: { clients: ['claude'] } };
  const options = {
    machine: APPLY_MACHINE as unknown as Dict,
    clients: ['codex', 'claude'],
  };
  for (const target of targets) {
    for (const kind of ['file', 'broken-link']) {
      const temp = makeTemp();
      try {
        const root = copyBareProject(temp);
        const before = mc.buildPlan(root, APPLY_MAPPING, selections, options);
        const parent = join(root, target.parent);
        if (kind === 'file') writeTextFile(parent, 'owner file\n');
        else symlinkSync('missing-target', parent);
        const message = `${target.rel} is under ${target.parent}, which is not a directory`;

        const after = mc.buildPlan(root, APPLY_MAPPING, selections, options);
        const planned = action(after, target.client === 'claude' ? 'tracker' : 'lint', target.client);
        assert.equal(get(planned, 'action'), 'unsupported', `${target.rel}/${kind}`);
        assert.ok(
          (get(planned, 'diagnostics') as string[]).some((text) => text.includes(message)),
        );
        assert.throws(
          () => mc.apply(confirm(before), undefined, { machine: options.machine }),
          new RegExp(`${target.parent}.*no files written`),
        );
        assert.equal(existsSync(join(root, '.mcp.json')), false);
        assert.equal(existsSync(join(root, '.codex', 'config.toml')), false);
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    }
  }
});

test('test_unusual_requirements_manifest_is_reported_not_missing', () => {
  if (process.platform === 'win32') return;
  for (const kind of ['fifo', 'broken-link', 'directory'] as UnusualTargetKind[]) {
    const temp = makeTemp();
    try {
      const root = join(temp, 'project');
      createUnusualTarget(join(root, '.agents', 'mcp-requirements.json'), kind);
      const manifest = get(mc.assess(root, { clients: ['claude'] }), 'manifest');
      assert.equal(get(manifest, 'present'), true);
      assert.equal(
        get(manifest, 'error'),
        `.agents/mcp-requirements.json is ${UNUSUAL_TARGET_DESCRIPTIONS[kind]}; it was not read`,
      );
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
});

test('test_empty_claude_settings_record_no_approvals_and_undecodable_settings_block', () => {
  const temp = makeTemp();
  try {
    const root = copyBareProject(temp);
    const settings = join(root, '.claude', 'settings.local.json');
    const options = {
      machine: APPLY_MACHINE as unknown as Dict,
      clients: ['claude'],
    };
    const approvalsError = (): unknown =>
      get(
        get(get(mc.inspectProject(root, ['claude']), 'claude'), 'approvals'),
        'error',
      );
    for (const content of ['', ' \t\r\n']) {
      writeTextFile(settings, content);
      assert.equal(approvalsError(), null);
    }
    const bytes = new Uint8Array([0xff]);
    writeFileSync(settings, bytes);
    assert.match(
      approvalsError() as string,
      /^unreadable \.claude\/settings\.local\.json: /,
    );
    const plan = mc.buildPlan(
      root,
      APPLY_MAPPING,
      { tracker: { clients: ['claude'] } },
      options,
    );
    assert.throws(() => mc.apply(confirm(plan)));
    assert.deepEqual(Array.from(readFileSync(settings)), Array.from(bytes));
    assert.equal(existsSync(join(root, '.mcp.json')), false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_empty_canonical_opencode_file_stays_the_destination_beside_an_alternate', () => {
  const temp = makeTemp();
  try {
    const root = copyBareProject(temp);
    const alternate = '{\n  // owner notes\n  "theme": "system"\n}\n';
    writeTextFile(join(root, 'opencode.json'), '');
    writeTextFile(join(root, 'opencode.jsonc'), alternate);
    const plan = mc.buildPlan(
      root,
      APPLY_MAPPING,
      { tracker: { clients: ['opencode'] } },
      {
        machine: APPLY_MACHINE as unknown as Dict,
        clients: ['opencode'],
      },
    );
    const planned = action(plan, 'tracker', 'opencode');
    assert.equal(get(planned, 'action'), 'add');
    assert.equal(get(planned, 'file'), 'opencode.json');
    assert.deepEqual(get(mc.apply(confirm(plan)), 'files_written'), [
      'opencode.json',
    ]);
    assert.equal(readFileSync(join(root, 'opencode.jsonc'), 'utf8'), alternate);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_empty_alternate_opencode_does_not_redirect_canonical_write', () => {
  const temp = makeTemp();
  try {
    const root = copyBareProject(temp);
    writeTextFile(join(root, 'opencode.json'), '');
    writeTextFile(join(root, 'opencode.jsonc'), '');
    const plan = mc.buildPlan(
      root,
      APPLY_MAPPING,
      { tracker: { clients: ['opencode'] } },
      {
        machine: APPLY_MACHINE as unknown as Dict,
        clients: ['opencode'],
      },
    );
    const planned = action(plan, 'tracker', 'opencode');
    assert.equal(get(planned, 'action'), 'add');
    assert.equal(get(planned, 'file'), 'opencode.json');
    const outcome = mc.apply(confirm(plan));
    assert.deepEqual(get(outcome, 'files_written'), ['opencode.json']);
    const written = readJson(join(root, 'opencode.json'));
    assert.equal(
      get(get(get(get(written, 'mcp'), 'servers'), 'tracker'), 'url'),
      'https://tracker.example.test/mcp',
    );
    assert.equal(readFileSync(join(root, 'opencode.jsonc'), 'utf8'), '');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_stale_plan_refusal_names_the_file_and_writes_nothing', () => {
  const root = ensureApplyRoot();
  const plan = confirm(rootPlan(['tracker']));
  const path = join(root, '.mcp.json');
  const mutated = readFileSync(path, 'utf8').replace('"unrelated"', '"owner-edit"');
  writeFileSync(path, mutated);
  const caught = throwsRegex(() => mc.apply(plan));
  assert.ok(caught.message.includes('.mcp.json'));
  assert.equal(readFileSync(path, 'utf8'), mutated);
});

test('test_empty_destination_digest_still_refuses_a_post_plan_change', () => {
  const cases = [
    { client: 'claude', rel: '.mcp.json', service: 'tracker' },
    { client: 'opencode', rel: 'opencode.json', service: 'tracker' },
    { client: 'antigravity', rel: '.agents/mcp_config.json', service: 'lint' },
  ];
  for (const testCase of cases) {
    const temp = makeTemp();
    try {
      const root = copyBareProject(temp);
      const target = join(root, ...testCase.rel.split('/'));
      writeTextFile(target, '');
      const selections: Record<string, unknown> = {};
      selections[testCase.service] = { clients: [testCase.client] };
      const plan = mc.buildPlan(
        root,
        APPLY_MAPPING,
        selections,
        {
          machine: APPLY_MACHINE as unknown as Dict,
          clients: [testCase.client],
        },
      );
      assert.equal(
        get(action(plan, testCase.service, testCase.client), 'action'),
        'add',
        testCase.client,
      );
      writeTextFile(target, ' \n');
      const caught = throwsRegex(() => mc.apply(confirm(plan)));
      assert.ok(caught.message.includes('changed since the plan was built'));
      assert.ok(caught.message.includes(testCase.rel));
      assert.equal(readFileSync(target, 'utf8'), ' \n', testCase.client);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
});

test('test_malformed_client_files_block_and_are_never_overwritten', () => {
  const cases: {
    client: string;
    rel: string;
    service: string;
    content: string;
    bytes?: Uint8Array;
  }[] = [
    {
      client: 'claude',
      rel: '.mcp.json',
      service: 'tracker',
      content: '{"mcpServers":',
    },
    {
      client: 'opencode',
      rel: 'opencode.json',
      service: 'tracker',
      content: '{"mcp":',
    },
    {
      client: 'antigravity',
      rel: '.agents/mcp_config.json',
      service: 'lint',
      content: '{"mcpServers":',
    },
    {
      client: 'claude',
      rel: '.mcp.json',
      service: 'tracker',
      content: '',
      bytes: new Uint8Array([0xff]),
    },
    {
      client: 'opencode',
      rel: 'opencode.json',
      service: 'tracker',
      content: '',
      bytes: new Uint8Array([0xff]),
    },
    {
      client: 'antigravity',
      rel: '.agents/mcp_config.json',
      service: 'lint',
      content: '',
      bytes: new Uint8Array([0xff]),
    },
    ...['\ufeff', '// only a comment\n'].flatMap((content) => [
      { client: 'claude', rel: '.mcp.json', service: 'tracker', content },
      { client: 'opencode', rel: 'opencode.json', service: 'tracker', content },
      {
        client: 'antigravity',
        rel: '.agents/mcp_config.json',
        service: 'lint',
        content,
      },
    ]),
  ];
  for (const testCase of cases) {
    const temp = makeTemp();
    try {
      const root = copyBareProject(temp);
      const target = join(root, ...testCase.rel.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, testCase.bytes ?? testCase.content);
      const report = mc.assess(root, {
        machine: APPLY_MACHINE as unknown as Dict,
        mapping: APPLY_MAPPING,
        clients: [testCase.client],
      });
      assert.equal(
        get(result(report, testCase.service, testCase.client), 'state'),
        'unknown-inspection',
        testCase.client,
      );
      const selections: Record<string, unknown> = {};
      selections[testCase.service] = { clients: [testCase.client] };
      const plan = mc.buildPlan(
        root,
        APPLY_MAPPING,
        selections,
        {
          machine: APPLY_MACHINE as unknown as Dict,
          clients: [testCase.client],
        },
      );
      assert.equal(
        get(action(plan, testCase.service, testCase.client), 'action'),
        'unsupported',
        testCase.client,
      );
      const outcome = mc.apply(confirm(plan));
      assert.deepEqual(get(outcome, 'files_written'), [], testCase.client);
      if (testCase.bytes === undefined) {
        assert.equal(readFileSync(target, 'utf8'), testCase.content, testCase.client);
      } else {
        assert.deepEqual(
          Array.from(readFileSync(target)),
          Array.from(testCase.bytes),
          testCase.client,
        );
      }
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
});

test('test_absent_destination_appearing_is_stale', () => {
  const temp = makeTemp();
  try {
    const bare = join(temp, 'bare');
    cpSync(APPLY_BARE, bare, { recursive: true });
    const plan = confirm(rootPlan(['tracker'], { root: bare }));
    writeFileSync(join(bare, 'opencode.json'), '{"mcp": {}}');
    const caught = throwsRegex(() => mc.apply(plan));
    assert.ok(caught.message.includes('opencode.json'));
    assert.equal(
      readFileSync(join(bare, 'opencode.json'), 'utf8'),
      '{"mcp": {}}',
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_opencode_alternate_file_appearing_after_planning_is_refused', () => {
  const temp = makeTemp();
  try {
    const root = join(temp, 'bare');
    cpSync(APPLY_BARE, root, { recursive: true });
    const plan = confirm(rootPlan(
      { tracker: { clients: ['opencode'] } },
      { root },
    ));
    writeFileSync(join(root, 'opencode.jsonc'), '{"mcp":{}}\n');
    const caught = throwsRegex(() => mc.apply(plan));
    assert.ok(caught.message.includes('opencode.jsonc'));
    assert.equal(existsSync(join(root, 'opencode.json')), false);
    assert.equal(
      readFileSync(join(root, 'opencode.jsonc'), 'utf8'),
      '{"mcp":{}}\n',
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_opencode_alternate_becoming_unreadable_is_refused', () => {
  const temp = makeTemp();
  try {
    const root = join(temp, 'project');
    cpSync(APPLY_PROJECT, root, { recursive: true });
    const alternate = join(root, 'opencode.jsonc');
    writeFileSync(alternate, '{"mcp":{}}\n');
    const plan = confirm(rootPlan(
      { tracker: { clients: ['opencode'] } },
      { root },
    ));
    const before = readFileSync(join(root, 'opencode.json'), 'utf8');
    chmodSync(alternate, 0o000);
    const caught = throwsRegex(() => mc.apply(plan));
    assert.ok(caught.message.includes('opencode.jsonc'));
    assert.ok(caught.message.includes('cannot be re-read'));
    assert.equal(readFileSync(join(root, 'opencode.json'), 'utf8'), before);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_opencode_dangling_alternate_symlink_appearing_is_refused', () => {
  const temp = makeTemp();
  try {
    const root = join(temp, 'bare');
    cpSync(APPLY_BARE, root, { recursive: true });
    const plan = confirm(rootPlan(
      { tracker: { clients: ['opencode'] } },
      { root },
    ));
    symlinkSync(
      join(root, 'missing-target.json'),
      join(root, 'opencode.jsonc'),
    );
    const caught = throwsRegex(() => mc.apply(plan));
    assert.ok(caught.message.includes('opencode.jsonc'));
    assert.equal(existsSync(join(root, 'opencode.json')), false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_opencode_dangling_alternate_symlink_beside_canonical_is_refused', () => {
  const temp = makeTemp();
  try {
    const root = join(temp, 'project');
    cpSync(APPLY_PROJECT, root, { recursive: true });
    const plan = confirm(rootPlan(
      { tracker: { clients: ['opencode'] } },
      { root },
    ));
    const before = readFileSync(join(root, 'opencode.json'), 'utf8');
    symlinkSync(
      join(root, 'missing-target.json'),
      join(root, 'opencode.jsonc'),
    );
    const caught = throwsRegex(() => mc.apply(plan));
    assert.ok(caught.message.includes('opencode.jsonc'));
    assert.ok(caught.message.includes('appeared after planning'));
    assert.equal(readFileSync(join(root, 'opencode.json'), 'utf8'), before);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_double_apply_is_a_no_op', () => {
  const root = ensureApplyRoot();
  const plan = confirm(rootPlan(['tracker', 'lint']));
  mc.apply(plan);
  const after = texts(root);
  const outcome = mc.apply(plan);
  assert.deepEqual(get(outcome, 'files_written'), []);
  assert.deepEqual(texts(root), after);
  const settings = readJson(join(root, '.claude/settings.local.json'));
  const enabled = get(settings, 'enabledMcpjsonServers') as string[];
  assert.equal(enabled.length, new Set(enabled).size);
  assert.deepEqual(toPlain(get(get(settings, 'permissions'), 'allow')), [
    'mcp__unrelated',
    'Bash(git status)',
  ]);
});

test('test_conflict_without_resolution_refuses_all_writes', () => {
  const root = ensureApplyRoot();
  const plan = confirm(rootPlan(['blocked', 'tracker']));
  const before = texts(root);
  const caught = throwsRegex(() => mc.apply(plan));
  assert.ok(caught.message.includes('blocked'));
  assert.deepEqual(texts(root), before);
});

test('test_keep_resolution_writes_nothing', () => {
  const root = ensureApplyRoot();
  const resolutions: Record<string, Dict> = {};
  for (const client of mc.CLIENTS) {
    resolutions[`moved ${client}`] = { kind: 'keep' };
  }
  const plan = confirm(rootPlan(['moved']), resolutions);
  const before = texts(root);
  const outcome = mc.apply(plan);
  assert.deepEqual(get(outcome, 'files_written'), []);
  assert.deepEqual(texts(root), before);
});

test('test_reenable_resolution_clears_only_the_named_disable', () => {
  const root = ensureApplyRoot();
  const resolutions: Record<string, Dict> = {};
  for (const client of mc.CLIENTS) {
    resolutions[`blocked ${client}`] = { kind: 'reenable' };
  }
  const plan = confirm(rootPlan(['blocked']), resolutions);
  const outcome = mc.apply(plan);
  assert.deepEqual(
    new Set(get(outcome, 'files_written') as string[]),
    new Set([
      '.claude/settings.local.json',
      '.codex/config.toml',
      'opencode.json',
    ]),
  );
  const settings = readJson(join(root, '.claude/settings.local.json'));
  assert.ok(
    !(get(settings, 'disabledMcpjsonServers') as string[]).includes('blocked'),
  );
  assert.ok(
    (get(settings, 'enabledMcpjsonServers') as string[]).includes('blocked'),
  );
  assert.ok(
    !(get(get(settings, 'permissions'), 'allow') as string[]).includes(
      'mcp__blocked',
    ),
  );
  const codex = tomlLoads(
    readFileSync(join(root, '.codex/config.toml'), 'utf8'),
  );
  assert.equal(get(get(get(codex, 'mcp_servers'), 'blocked'), 'enabled'), true);
  assert.equal(
    get(get(get(codex, 'mcp_servers'), 'blocked'), 'url'),
    'https://blocked.example.test/mcp',
  );
  const opencode = readJson(join(root, 'opencode.json'));
  assert.equal(
    get(get(get(opencode, 'mcp'), 'blocked'), 'enabled'),
    true,
  );
});

test('test_replace_resolution_overwrites_only_the_named_entry', () => {
  const root = ensureApplyRoot();
  const resolutions: Record<string, Dict> = {};
  for (const client of mc.CLIENTS) {
    resolutions[`moved ${client}`] = { kind: 'replace' };
  }
  const plan = confirm(rootPlan(['moved']), resolutions);
  mc.apply(plan);
  const claude = readJson(join(root, '.mcp.json'));
  assert.equal(
    get(get(get(claude, 'mcpServers'), 'moved'), 'url'),
    'https://moved.example.test/mcp',
  );
  const codex = tomlLoads(
    readFileSync(join(root, '.codex/config.toml'), 'utf8'),
  );
  assert.deepEqual(toPlain(get(get(codex, 'mcp_servers'), 'moved')), {
    url: 'https://moved.example.test/mcp',
  });
  assert.deepEqual(toPlain(get(get(codex, 'mcp_servers'), 'unrelated')), {
    command: 'secret-runner',
    env: { API_KEY: SENTINEL },
  });
  const opencode = readJson(join(root, 'opencode.json'));
  assert.equal(
    get(get(get(get(opencode, 'mcp'), 'servers'), 'moved'), 'url'),
    'https://moved.example.test/mcp',
  );
});

test('test_shadowed_replace_consolidates_layers', () => {
  const root = ensureApplyRoot();
  const plan = confirm(rootPlan({ shadowed: { clients: ['opencode'] } }), {
    'shadowed opencode': { kind: 'replace' },
  });
  mc.apply(plan);
  const opencode = readJson(join(root, 'opencode.json'));
  const mcpKeys = keysOf(get(opencode, 'mcp')).filter((key) => key !== 'servers');
  assert.ok(!mcpKeys.includes('shadowed'));
  assert.deepEqual(
    toPlain(get(get(get(opencode, 'mcp'), 'servers'), 'shadowed')),
    { type: 'remote', url: 'https://shadow.example.test/mcp' },
  );
});

test('test_reuse_and_approval_grant_write_nothing_else', () => {
  const root = ensureApplyRoot();
  const plan = confirm(rootPlan({
    'partner-api': {
      clients: ['claude'],
      source: { client: 'opencode', registration: 'partner' },
    },
  }));
  const before = texts(root);
  const outcome = mc.apply(plan);
  assert.deepEqual(get(outcome, 'files_written'), ['.claude/settings.local.json']);
  const after = texts(root);
  assert.equal(after['.mcp.json'], before['.mcp.json']);
  assert.equal(after['.codex/config.toml'], before['.codex/config.toml']);
  assert.equal(after['opencode.json'], before['opencode.json']);
  const settings = readJson(join(root, '.claude/settings.local.json'));
  assert.ok(
    (get(settings, 'enabledMcpjsonServers') as string[]).includes('partner'),
  );
  assert.ok(
    !(get(get(settings, 'permissions'), 'allow') as string[]).includes(
      'mcp__partner',
    ),
  );
});

test('test_approvals_stay_scoped_and_preserve_unrelated_entries', () => {
  const root = ensureApplyRoot();
  const resolutions: Record<string, Dict> = {};
  for (const client of mc.CLIENTS) {
    resolutions[`blocked ${client}`] = { kind: 'reenable' };
  }
  const plan = confirm(
    rootPlan(['memory', 'tracker', 'lint', 'blocked']),
    resolutions,
  );
  mc.apply(plan);
  const settings = readJson(join(root, '.claude/settings.local.json'));
  const allow = get(get(settings, 'permissions'), 'allow') as string[];
  assert.deepEqual(allow, ['mcp__unrelated', 'Bash(git status)']);
  assert.deepEqual(
    new Set(get(settings, 'enabledMcpjsonServers') as string[]),
    new Set(['mem', 'tracker', 'lint', 'blocked']),
  );
  assert.deepEqual(
    toPlain(get(get(settings, 'permissions'), 'deny')),
    ['WebFetch(domain:example.test)'],
  );
  assert.ok(!has(settings, 'enableAllProjectMcpServers'));
  assert.deepEqual(toPlain(get(settings, 'statusLine')), {
    type: 'command',
    command: 'fixture-status',
  });
  assert.ok(
    (get(settings, 'enabledMcpjsonServers') as string[]).includes('mem'),
  );
});

test('test_bare_project_creates_destination_files', () => {
  const temp = makeTemp();
  try {
    const bare = join(temp, 'bare');
    cpSync(APPLY_BARE, bare, { recursive: true });
    const plan = confirm(rootPlan(['tracker', 'lint'], { root: bare }));
    const outcome = mc.apply(plan);
    assert.deepEqual(
      new Set(get(outcome, 'files_written') as string[]),
      new Set(DESTINATIONS),
    );
    const claude = readJson(join(bare, '.mcp.json'));
    assert.equal(
      get(get(get(claude, 'mcpServers'), 'tracker'), 'url'),
      'https://tracker.example.test/mcp',
    );
    const codex = tomlLoads(
      readFileSync(join(bare, '.codex/config.toml'), 'utf8'),
    );
    assert.equal(
      get(get(get(codex, 'mcp_servers'), 'lint'), 'command'),
      'lint-mcp',
    );
    const opencode = readJson(join(bare, 'opencode.json'));
    assert.equal(
      get(get(get(get(opencode, 'mcp'), 'servers'), 'tracker'), 'type'),
      'remote',
    );
    const settings = readJson(join(bare, '.claude/settings.local.json'));
    assert.deepEqual(toPlain(settings), {
      enabledMcpjsonServers: ['lint', 'tracker'],
    });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_tracked_files_are_edited_without_git_consultation', () => {
  const root = ensureApplyRoot();
  const git = (args: string[]): void => {
    const result = spawnSync('git', args, { cwd: root });
    assert.equal(result.status, 0, String(result.stderr));
  };
  git(['init', '-q']);
  git(['add', '-A']);
  git(['-c', 'user.email=test@example.test', '-c', 'user.name=test',
    'commit', '-qm', 'fixture']);
  const plan = confirm(rootPlan(['tracker']));
  const outcome = mc.apply(plan);
  assert.ok((get(outcome, 'files_written') as string[]).includes('.mcp.json'));
  const diff = spawnSync('git', ['status', '--porcelain'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.ok((diff.stdout as string).includes('.mcp.json'));
});

test('test_jsonc_destination_refuses_without_changing_files', () => {
  const root = ensureApplyRoot();
  const path = join(root, 'opencode.json');
  writeFileSync(path, '{"mcp": /* pinned */ {}}\n');
  const plan = confirm(rootPlan(['tracker']));
  const caught = throwsRegex(() => mc.apply(plan));
  assert.ok(caught.message.includes('opencode.json'));
  assert.equal(
    readFileSync(path, 'utf8'),
    '{"mcp": /* pinned */ {}}\n',
  );
});

test('test_apply_preserves_unrelated_toml_dates', () => {
  // Re-parsing an untouched [unrelated] table must not read as a
  // change: a pyEq that cannot compare TomlDates refuses the edit.
  const temp = makeTemp();
  try {
    const bare = join(temp, 'bare');
    cpSync(APPLY_BARE, bare, { recursive: true });
    const toml =
      '[unrelated]\n' +
      'day = 1979-05-27\n' +
      'at = 07:32:00\n' +
      'stamp = 1979-05-27T07:32:00Z\n';
    const codex = join(bare, '.codex', 'config.toml');
    mkdirSync(dirname(codex), { recursive: true });
    writeFileSync(codex, toml);
    const outcome = mc.apply(
      confirm(rootPlan(['tracker'], { root: bare })),
    );
    assert.ok(
      (get(outcome, 'files_written') as string[]).includes(
        '.codex/config.toml',
      ),
    );
    assert.ok(readFileSync(codex, 'utf8').startsWith(toml));
    const parsed = tomlLoads(readFileSync(codex, 'utf8'));
    assert.ok(has(parsed, 'unrelated'));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_toml_dates_compare_by_kind_and_value', () => {
  const load = (text: string): unknown => get(tomlLoads(text), 'd');
  const date = load('d = 1979-05-27');
  const time = load('d = 07:32:00');
  const stamp = load('d = 1979-05-27T07:32:00Z');
  const local = load('d = 1979-05-27T07:32:00');
  // Two parses of the same calendar token compare equal.
  assert.ok(mc.pyEq(date, load('d = 1979-05-27')));
  assert.ok(mc.pyEq(time, load('d = 07:32:00')));
  assert.ok(mc.pyEq(stamp, load('d = 1979-05-27T07:32:00Z')));
  assert.ok(mc.pyEq(local, load('d = 1979-05-27T07:32:00')));
  // Python keeps the kinds distinct: a date is not a time or
  // datetime, and a naive datetime never equals an aware one.
  assert.ok(!mc.pyEq(date, time));
  assert.ok(!mc.pyEq(date, stamp));
  assert.ok(!mc.pyEq(time, stamp));
  assert.ok(!mc.pyEq(local, stamp));
  // A TomlDate is never equal to a string or number.
  assert.ok(!mc.pyEq(date, '1979-05-27'));
  assert.ok(!mc.pyEq('1979-05-27', date));
  assert.ok(!mc.pyEq(stamp, '1979-05-27T07:32:00Z'));
  assert.ok(!mc.pyEq(time, 732));
});

// --- CliTests ---------------------------------------------------------------

let cliTemp: string | null = null;
let cliRoot: string | null = null;
let cliMachineFile: string | null = null;
let cliMappingFile: string | null = null;

function cliSetup(): void {
  cliTemp = makeTemp();
  cliRoot = join(cliTemp, 'project');
  cpSync(APPLY_PROJECT, cliRoot, { recursive: true });
  cliMachineFile = join(cliTemp, 'machine.json');
  writeFileSync(
    cliMachineFile,
    JSON.stringify({
      ...APPLY_MACHINE,
      env: [...APPLY_MACHINE.env].sort(),
      executables: [...APPLY_MACHINE.executables].sort(),
    }),
  );
  cliMappingFile = join(cliTemp, 'mapping.json');
  writeFileSync(cliMappingFile, JSON.stringify(APPLY_MAPPING));
}

function cliTeardown(): void {
  if (cliTemp) rmSync(cliTemp, { recursive: true, force: true });
  cliTemp = cliRoot = cliMachineFile = cliMappingFile = null;
}

function buildPlanFile(
  selections: string[] = ['tracker', 'lint'],
): string {
  const selectionsFile = join(cliTemp as string, 'selections.json');
  writeFileSync(selectionsFile, JSON.stringify(selections));
  const planFile = join(cliTemp as string, 'plan.json');
  const [code, out, err] = runCli([
    'plan',
    '--root',
    cliRoot as string,
    '--clients',
    'claude,codex,opencode',
    '--mapping',
    cliMappingFile as string,
    '--machine',
    cliMachineFile as string,
    '--selections',
    selectionsFile,
    '--out',
    planFile,
  ]);
  assert.equal(code, 0, err);
  assert.equal(out, '');
  return planFile;
}

test('test_check_emits_a_redacted_report_and_writes_nothing', () => {
  cliSetup();
  try {
    const machine = join(cliTemp as string, 'inspect-machine.json');
    writeFileSync(
      machine,
      JSON.stringify({
        ...MACHINE,
        env: [...MACHINE.env].sort(),
        executables: [...MACHINE.executables].sort(),
      }),
    );
    const mapping = join(cliTemp as string, 'inspect-mapping.json');
    writeFileSync(mapping, JSON.stringify(MAPPING));
    const listFiles = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return listFiles(path);
        return [path];
      });
    const files = listFiles(PROJECT).filter((p) => lstatSync(p).isFile());
    const before = new Map(files.map((p) => [p, readFileSync(p)]));
    const [code, out] = runCli([
      'check',
      '--root',
      PROJECT,
      '--clients',
      'claude,codex,opencode',
      '--mapping',
      mapping,
      '--machine',
      machine,
      '--no-inventory',
    ]);
    assert.equal(code, 0);
    assert.ok(!out.includes(SENTINEL));
    const report = readJsonText(out);
    const states = new Map<string, string>();
    for (const entry of report['results'] as Record<string, unknown>[]) {
      states.set(
        `${entry['service']} ${entry['client']}`,
        entry['state'] as string,
      );
    }
    assert.equal(states.get('basic-memory claude'), 'satisfied');
    assert.equal(states.get('issue-tracker codex'), 'auth-unverified');
    for (const p of files) {
      assert.ok(readFileSync(p).equals(before.get(p) as Buffer));
    }
  } finally {
    cliTeardown();
  }
});

function readJsonText(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

test('test_check_without_manifest_reports_no_requirements', () => {
  const [code, out] = runCli(['check', '--root', join(FIXTURES, 'no-manifest'), '--no-inventory']);
  assert.equal(code, 0);
  const report = readJsonText(out);
  assert.equal(
    (report['manifest'] as Record<string, unknown>)['present'],
    false,
  );
  assert.ok(
    ((report['manifest'] as Record<string, unknown>)['note'] as string).includes(
      'no MCP requirements',
    ),
  );
  assert.deepEqual(report['results'], []);
});

test('test_plan_then_apply_via_files_is_idempotent', () => {
  cliSetup();
  try {
    const planFile = buildPlanFile();
    const plan = readJsonText(readFileSync(planFile, 'utf8'));
    assert.equal(plan['confirmed'], false);
    // An unconfirmed plan refuses even with --confirm.
    let [code, , err] = runCli(['apply', '--plan', planFile, '--confirm']);
    assert.equal(code, 1);
    assert.ok(err.includes('confirm'));
    // The owner acknowledges the reviewed plan; apply then succeeds.
    plan['confirmed'] = true;
    writeFileSync(planFile, `${JSON.stringify(plan, null, 2)}\n`);
    let out: string;
    [code, out, err] = runCli(['apply', '--plan', planFile, '--confirm']);
    assert.equal(code, 0, err);
    let outcome = readJsonText(out);
    assert.deepEqual(
      new Set(outcome['files_written'] as string[]),
      new Set(DESTINATIONS),
    );
    const claude = readJsonText(
      readFileSync(join(cliRoot as string, '.mcp.json'), 'utf8'),
    );
    assert.equal(
      (
        (claude['mcpServers'] as Record<string, unknown>)['tracker'] as
          Record<string, unknown>
      )['url'],
      'https://tracker.example.test/mcp',
    );
    // The refreshed plan file re-applies as a verified no-op.
    [code, out, err] = runCli(['apply', '--plan', planFile, '--confirm']);
    assert.equal(code, 0, err);
    outcome = readJsonText(out);
    assert.deepEqual(outcome['files_written'], []);
  } finally {
    cliTeardown();
  }
});

test('test_apply_without_confirm_flag_refuses', () => {
  cliSetup();
  try {
    const planFile = buildPlanFile();
    const before = Object.fromEntries(
      DESTINATIONS.map((rel) => [
        rel,
        readFileSync(join(cliRoot as string, rel)),
      ]),
    );
    const [code, , err] = runCli(['apply', '--plan', planFile]);
    assert.equal(code, 1);
    assert.ok(err.includes('--confirm'));
    for (const rel of DESTINATIONS) {
      assert.ok(
        readFileSync(join(cliRoot as string, rel)).equals(
          before[rel] as Buffer,
        ),
      );
    }
  } finally {
    cliTeardown();
  }
});

test('test_apply_refuses_a_stale_plan_naming_the_file', () => {
  cliSetup();
  try {
    const planFile = buildPlanFile(['tracker']);
    const plan = readJsonText(readFileSync(planFile, 'utf8'));
    plan['confirmed'] = true;
    writeFileSync(planFile, `${JSON.stringify(plan, null, 2)}\n`);
    const target = join(cliRoot as string, '.mcp.json');
    const mutated = readFileSync(target, 'utf8').replace(
      '"unrelated"',
      '"owner-edit"',
    );
    writeFileSync(target, mutated);
    const [code, , err] = runCli(['apply', '--plan', planFile, '--confirm']);
    assert.equal(code, 1);
    assert.ok(err.includes('.mcp.json'));
    assert.equal(readFileSync(target, 'utf8'), mutated);
  } finally {
    cliTeardown();
  }
});

test('test_unknown_client_is_a_usage_error', () => {
  const [code] = runCli(['check', '--clients', 'vim', '--no-inventory']);
  assert.equal(code, 2);
});

test('test_cli_runs_as_a_script', () => {
  const proc = spawnSync(
    process.execPath,
    [SCRIPT, 'check', '--root', PROJECT, '--clients', 'claude', '--no-inventory'],
    { encoding: 'utf8' },
  );
  assert.equal(proc.status, 0, proc.stderr);
  assert.ok(!(proc.stdout as string).includes(SENTINEL));
  const report = JSON.parse(proc.stdout as string);
  assert.deepEqual(
    new Set(
      (report['results'] as Record<string, unknown>[]).map(
        (entry) => entry['client'],
      ),
    ),
    new Set(['claude']),
  );
});

// --- ReviewFindingTests -----------------------------------------------------

function reviewSetup(): void {
  cliSetup();
}

function writeMalformedDestinations(root: string): void {
  writeFileSync(
    join(root, '.codex', 'config.toml'),
    '[mcp_servers.good]\nurl = "https://good.example.test/mcp"\n' +
      '\n[mcp_servers.bad]\nurl = "https://x.example.test/mcp"\n' +
      'env_vars = true\n' +
      '\n[mcp_servers.leaky]\n' +
      `url = "https://h:${REVIEW_SENTINEL}/mcp"\n`,
  );
  writeFileSync(
    join(root, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        'claude-good': {
          type: 'http',
          url: 'https://good.example.test/mcp',
        },
        'claude-bad': {
          type: 'http',
          url: `https://h:${REVIEW_SENTINEL}/mcp`,
        },
      },
    }),
  );
  writeFileSync(
    join(root, 'opencode.json'),
    JSON.stringify({
      mcp: {
        servers: {
          'oc-good': {
            type: 'remote',
            url: 'https://good.example.test/mcp',
          },
          'oc-bad': {
            type: 'remote',
            url: `https://h:${REVIEW_SENTINEL}/mcp`,
          },
        },
      },
    }),
  );
}

test('test_secret_value_argument_is_refused_not_copied', () => {
  cliSetup();
  try {
    const machine = {
      ...APPLY_MACHINE,
      secret_values: new Set([REVIEW_SENTINEL]),
      local_config_refs: {
        ...APPLY_MACHINE.local_config_refs,
        LINT_MCP_COMMAND: {
          command: ['lint-mcp', '--stdio', REVIEW_SENTINEL],
        },
      },
    };
    const plan = rootPlan(['lint'], { root: cliRoot, machine });
    for (const client of mc.CLIENTS) {
      const entry = action(plan, 'lint', client);
      assert.equal(get(entry, 'action'), 'unsupported');
      assert.equal(get(entry, 'entry'), null);
    }
    assert.ok(!jsonDumps(plan).includes(REVIEW_SENTINEL));
    const outcome = mc.apply(confirm(plan));
    assert.deepEqual(get(outcome, 'files_written'), []);
    const codexText = readFileSync(
      join(cliRoot as string, '.codex', 'config.toml'),
      'utf8',
    );
    assert.ok(!codexText.includes(REVIEW_SENTINEL));
    assert.ok(!has(tomlLoads(codexText)['mcp_servers'], 'lint'));
  } finally {
    cliTeardown();
  }
});

test('test_credential_flag_followed_by_value_is_refused', () => {
  cliSetup();
  try {
    const machine = {
      ...APPLY_MACHINE,
      local_config_refs: {
        ...APPLY_MACHINE.local_config_refs,
        LINT_MCP_COMMAND: {
          command: ['lint-mcp', '--stdio', '--backend-token', 'OPAQUE'],
        },
      },
    };
    const plan = rootPlan(['lint'], { root: cliRoot, machine });
    for (const client of mc.CLIENTS) {
      const entry = action(plan, 'lint', client);
      assert.equal(get(entry, 'action'), 'unsupported');
      const diagnostics = (get(entry, 'diagnostics') as string[]).join('\n');
      assert.ok(diagnostics.includes('--backend-token'));
      assert.ok(diagnostics.includes('credential'));
    }
    // The flag is named; the argument value never appears anywhere.
    assert.ok(!jsonDumps(plan).includes('OPAQUE'));
  } finally {
    cliTeardown();
  }
});

test('test_source_secret_args_refuse_translation', () => {
  cliSetup();
  try {
    const mapping = Object.fromEntries(
      mc.CLIENTS.map((client) => [client, 'newreg']),
    );
    const plan = rootPlan(
      { 'partner-api': {
        source: { client: 'claude', registration: 'unrelated' },
      } },
      {
        root: cliRoot,
        mapping: { 'partner-api': mapping },
        machine: { ...APPLY_MACHINE, secret_values: new Set([SENTINEL]) },
      },
    );
    // On the source's own client the same registration would be a
    // duplicate — a conflict; elsewhere the secret-bearing command
    // refuses translation outright. Both refuse to copy the args.
    const expected: Record<string, string> = {
      claude: 'conflict-needs-resolution',
      codex: 'unsupported',
      opencode: 'unsupported',
    };
    for (const client of mc.CLIENTS) {
      const entry = action(plan, 'partner-api', client);
      assert.equal(get(entry, 'action'), expected[client]);
      assert.ok(
        (get(entry, 'diagnostics') as string[]).some((d) =>
          d.includes('--api-key'),
        ),
      );
    }
    assert.ok(!jsonDumps(plan).includes(SENTINEL));
  } finally {
    cliTeardown();
  }
});

test('test_symlinked_destination_directory_is_refused', () => {
  cliSetup();
  try {
    const root = cliRoot as string;
    const external = join(cliTemp as string, 'external');
    mkdirSync(external);
    rmSync(join(root, '.codex'), { recursive: true, force: true });
    symlinkSync(external, join(root, '.codex'));
    const plan = confirm(rootPlan(['tracker', 'lint'], { root }));
    const before = texts(root);
    const caught = throwsRegex(() => mc.apply(plan));
    assert.ok(caught.message.includes('.codex/config.toml'));
    assert.ok(caught.message.includes('outside the project root'));
    assert.deepEqual(readdirSync(external), []);
    assert.deepEqual(texts(root), before);
  } finally {
    cliTeardown();
  }
});

test('test_sse_source_is_unsupported_not_silenced', () => {
  cliSetup();
  try {
    const root = cliRoot as string;
    const mcp = readJson(join(root, '.mcp.json'));
    set(get(mcp, 'mcpServers'), 'sse-src', {
      type: 'sse',
      url: 'https://sse.example.test/mcp',
      headers: { Authorization: 'Bearer ${SSE_TOKEN}' },
    });
    writeFileSync(join(root, '.mcp.json'), JSON.stringify(toPlain(mcp), null, 2));
    const mapping = Object.fromEntries(
      mc.CLIENTS.map((client) => [client, 'newreg']),
    );
    const plan = rootPlan(
      { 'partner-api': {
        source: { client: 'claude', registration: 'sse-src' },
      } },
      { root, mapping: { 'partner-api': mapping } },
    );
    // On the source's own client the same registration would be a
    // duplicate — a conflict; elsewhere 'unsupported'. Never a silent
    // sse→http translation either way.
    const expected: Record<string, string> = {
      claude: 'conflict-needs-resolution',
      codex: 'unsupported',
      opencode: 'unsupported',
    };
    for (const client of mc.CLIENTS) {
      const entry = action(plan, 'partner-api', client);
      assert.equal(get(entry, 'action'), expected[client]);
      assert.equal(get(entry, 'entry'), null);
      assert.ok(
        (get(entry, 'diagnostics') as string[]).some(
          (d) => d.includes('sse') && d.includes('cannot be expressed'),
        ),
      );
    }
  } finally {
    cliTeardown();
  }
});

test('test_non_bearer_authorization_is_untranslated_not_carried', () => {
  cliSetup();
  try {
    const root = cliRoot as string;
    const opencode = readJson(join(root, 'opencode.json'));
    set(get(get(opencode, 'mcp'), 'servers'), 'basic-src', {
      type: 'remote',
      url: 'https://basic.example.test/mcp',
      headers: { Authorization: 'Basic {env:TRACKER_API_TOKEN}' },
    });
    writeFileSync(
      join(root, 'opencode.json'),
      JSON.stringify(toPlain(opencode), null, 2),
    );
    const mapping = Object.fromEntries(
      mc.CLIENTS.map((client) => [client, 'newreg']),
    );
    const plan = rootPlan(
      { 'partner-api': {
        source: { client: 'opencode', registration: 'basic-src' },
      } },
      { root, mapping: { 'partner-api': mapping } },
    );
    // On the source's own client the same registration would be a
    // duplicate — a conflict; the others stay 'add'. Either way the
    // untranslated Authorization is listed, not dropped, and the
    // translated entry carries no auth at all.
    const expected: Record<string, string> = {
      claude: 'add',
      codex: 'add',
      opencode: 'conflict-needs-resolution',
    };
    for (const client of mc.CLIENTS) {
      const entry = action(plan, 'partner-api', client);
      assert.equal(get(entry, 'action'), expected[client]);
      assert.ok(
        (get(entry, 'untranslated') as string[]).some((item) =>
          item.includes('Authorization'),
        ),
      );
      assert.ok(
        (get(entry, 'diagnostics') as string[]).some((d) =>
          d.includes('Authorization'),
        ),
      );
      assert.ok(!has(get(entry, 'entry'), 'headers'));
      assert.ok(!has(get(entry, 'entry'), 'bearer_token_env_var'));
      assert.ok(!jsonDumps(get(entry, 'entry')).includes('TRACKER_API_TOKEN'));
    }
  } finally {
    cliTeardown();
  }
});

test('test_mismatched_bearer_env_is_untranslated_not_swapped', () => {
  cliSetup();
  try {
    const root = cliRoot as string;
    // The manifest declares TRACKER_API_TOKEN; a source Bearer ref to a
    // different env name is reported, not silently adopted.
    const opencode = readJson(join(root, 'opencode.json'));
    set(get(get(opencode, 'mcp'), 'servers'), 'tracker-src', {
      type: 'remote',
      url: 'https://tracker.example.test/mcp',
      headers: { Authorization: 'Bearer {env:PARTNER_TOKEN}' },
    });
    writeFileSync(
      join(root, 'opencode.json'),
      JSON.stringify(toPlain(opencode), null, 2),
    );
    const mapping = Object.fromEntries(
      mc.CLIENTS.map((client) => [client, 'newreg']),
    );
    const plan = rootPlan(
      { tracker: {
        source: { client: 'opencode', registration: 'tracker-src' },
      } },
      { root, mapping: { tracker: mapping } },
    );
    const expected: Record<string, string> = {
      claude: 'add',
      codex: 'add',
      opencode: 'conflict-needs-resolution',
    };
    for (const client of mc.CLIENTS) {
      const entry = action(plan, 'tracker', client);
      assert.equal(get(entry, 'action'), expected[client]);
      assert.ok(
        (get(entry, 'untranslated') as string[]).some((item) =>
          item.includes('Authorization'),
        ),
      );
      assert.ok(!jsonDumps(get(entry, 'entry')).includes('PARTNER_TOKEN'));
    }
    assert.deepEqual(
      toPlain(get(get(action(plan, 'tracker', 'claude'), 'entry'), 'headers')),
      { Authorization: 'Bearer ${TRACKER_API_TOKEN}' },
    );
    assert.equal(
      get(
        get(action(plan, 'tracker', 'codex'), 'entry'),
        'bearer_token_env_var',
      ),
      'TRACKER_API_TOKEN',
    );
    assert.deepEqual(
      toPlain(
        get(get(action(plan, 'tracker', 'opencode'), 'entry'), 'headers'),
      ),
      { Authorization: 'Bearer {env:TRACKER_API_TOKEN}' },
    );
  } finally {
    cliTeardown();
  }
});

test('test_wildcard_mapping_name_is_refused_at_input', () => {
  cliSetup();
  try {
    const mapping = JSON.parse(JSON.stringify(APPLY_MAPPING));
    mapping['tracker'] = { ...mapping['tracker'], codex: '*' };
    const caught = throwsRegex(() =>
      rootPlan(['tracker'], { root: cliRoot, mapping }),
    );
    assert.ok(caught.message.includes('*'));
    throwsRegex(() =>
      mc.assess(PROJECT, {
        machine: MACHINE as unknown as Dict,
        mapping: { 'basic-memory': { claude: '*' } },
      }),
    );
  } finally {
    cliTeardown();
  }
});

test('test_plan_validation_rejects_bad_names_and_approvals', () => {
  cliSetup();
  try {
    const base = confirm(rootPlan(['memory'], { root: cliRoot }));
    const before = texts(cliRoot as string);
    for (const tampered of ['*', 'other', 'mem__read']) {
      const plan = pyJsonLoads(jsonDumps(base)) as Dict;
      set(action(plan, 'memory', 'claude'), 'approvals', [tampered]);
      throwsRegex(() => mc.apply(plan));
      assert.deepEqual(texts(cliRoot as string), before);
    }
    const plan = pyJsonLoads(jsonDumps(base)) as Dict;
    set(action(plan, 'memory', 'claude'), 'registration', '*');
    throwsRegex(() => mc.apply(plan));
    assert.deepEqual(texts(cliRoot as string), before);
  } finally {
    cliTeardown();
  }
});

test('test_old_mcp_permission_approval_plan_is_refused_as_stale', () => {
  cliSetup();
  try {
    const plan = confirm(rootPlan(['tracker'], { root: cliRoot }));
    set(action(plan, 'tracker', 'claude'), 'approvals', ['mcp__tracker']);
    const before = texts(cliRoot as string);
    const caught = throwsRegex(
      () => mc.apply(plan),
      /stale plan: .*permissions\.allow.*rebuild the plan.*no files written/,
    );
    assert.ok(caught.message.includes('mcp__tracker'));
    assert.deepEqual(texts(cliRoot as string), before);
  } finally {
    cliTeardown();
  }
});

test('test_malformed_entries_do_not_abort_unrelated_inspection', () => {
  cliSetup();
  try {
    writeMalformedDestinations(cliRoot as string);
    const snapshot = mc.inspectProject(cliRoot as string);
    const codexEntries = get(get(snapshot, 'codex'), 'entries');
    assert.ok(has(codexEntries, 'good'));
    assert.equal(get(get(codexEntries, 'bad'), 'inspection'), 'unknown');
    assert.equal(get(get(codexEntries, 'leaky'), 'inspection'), 'unknown');
    const claudeEntries = get(get(snapshot, 'claude'), 'entries');
    assert.ok(has(claudeEntries, 'claude-good'));
    assert.equal(
      get(get(claudeEntries, 'claude-bad'), 'inspection'),
      'unknown',
    );
    const opencodeEntries = get(get(snapshot, 'opencode'), 'entries');
    assert.ok(has(opencodeEntries, 'oc-good'));
    assert.equal(get(get(opencodeEntries, 'oc-bad'), 'inspection'), 'unknown');
    assert.ok(!jsonDumps(snapshot).includes(REVIEW_SENTINEL));
  } finally {
    cliTeardown();
  }
});

test('test_check_cli_completes_and_never_echoes_values', () => {
  cliSetup();
  try {
    writeMalformedDestinations(cliRoot as string);
    const [code, out, err] = runCli(['check', '--root', cliRoot as string, '--no-inventory']);
    assert.equal(code, 0, err);
    assert.ok(!out.includes(REVIEW_SENTINEL));
    assert.ok(!err.includes(REVIEW_SENTINEL));
    const report = JSON.parse(out) as Record<string, unknown>;
    const entries = (
      (report['clients'] as Record<string, unknown>)['codex'] as
        Record<string, unknown>
    )['entries'] as Record<string, Record<string, unknown>>;
    assert.ok('good' in entries);
    assert.equal(entries['bad']['inspection'], 'unknown');
    assert.equal(entries['leaky']['inspection'], 'unknown');
    assert.ok(
      (entries['leaky']['notes'] as string[]).some((note) =>
        note.includes('invalid port'),
      ),
    );
  } finally {
    cliTeardown();
  }
});

test('test_codex_trust_is_a_standing_prerequisite', () => {
  cliSetup();
  try {
    const report = mc.assess(cliRoot as string, {
      machine: APPLY_MACHINE as unknown as Dict,
      mapping: APPLY_MAPPING,
    });
    assert.ok(
      (get(report, 'prerequisites') as string[]).includes(mc.CODEX_TRUST_NOTE),
    );
    const narrowed = mc.assess(cliRoot as string, {
      machine: APPLY_MACHINE as unknown as Dict,
      mapping: APPLY_MAPPING,
      clients: ['claude'],
    });
    assert.ok(
      !(get(narrowed, 'prerequisites') as string[]).includes(
        mc.CODEX_TRUST_NOTE,
      ),
    );
    const plan = rootPlan(['tracker'], { root: cliRoot });
    assert.ok(
      (get(plan, 'prerequisites') as string[]).includes(mc.CODEX_TRUST_NOTE),
    );
    assert.ok(
      (get(action(plan, 'tracker', 'codex'), 'prerequisites') as string[]).includes(
        mc.CODEX_TRUST_NOTE,
      ),
    );
    const [code, out] = runCli(['check', '--root', cliRoot as string, '--no-inventory']);
    assert.equal(code, 0);
    assert.ok(out.includes('Codex project trust'));
  } finally {
    cliTeardown();
  }
});

test('test_double_underscore_mapping_name_is_refused_at_input', () => {
  // Claude reads mcp__victim__read as a tool grant on victim, so '__'
  // in a registration name must refuse before anything is planned.
  throwsRegex(
    () => mc.checkMapping({ tracker: { claude: 'victim__read' } }),
    /must not contain '__'/,
  );
});

test('test_double_underscore_name_is_refused_at_plan_build', () => {
  cliSetup();
  try {
    throwsRegex(
      () =>
        rootPlan(['tracker'], {
          root: cliRoot,
          mapping: { tracker: { claude: 'victim__read' } },
        }),
      /must not contain '__'/,
    );
  } finally {
    cliTeardown();
  }
});

test('test_double_underscore_persisted_plan_is_refused_at_apply', () => {
  cliSetup();
  try {
    const plan = rootPlan(['tracker'], {
      root: cliRoot,
      mapping: { tracker: { claude: 'ok' } },
    });
    confirm(plan);
    const entry = action(plan, 'tracker', 'claude');
    set(entry, 'registration', 'victim__read');
    set(entry, 'approvals', ['victim__read']);
    const before = texts(cliRoot as string);
    throwsRegex(
      () => mc.apply(plan, cliRoot as string),
      /must not contain '__'/,
    );
    assert.deepEqual(texts(cliRoot as string), before);
  } finally {
    cliTeardown();
  }
});

test('test_single_underscore_names_remain_valid', () => {
  assert.equal(mc.registrationNameProblem('basic_memory_nas'), null);
  assert.equal(mc.registrationNameProblem('x_y'), null);
  assert.ok(mc.registrationNameProblem('victim__read') !== null);
});


// --- Endpoint-host redaction regression fixtures ----------------------------

const CHECKOUT_CLIENTS = ['claude', 'codex', 'opencode', 'antigravity'];

interface EndpointFixture {
  temp: string;
  root: string;
  machine: Record<string, unknown>;
  mapping: Record<string, unknown>;
  machineSelections: Record<string, unknown>;
  inventory: Record<string, unknown>;
  t3State: Record<string, unknown>;
  manifestIds: string[];
  forbiddenHosts: string[];
  machineFile: string;
  mappingFile: string;
  selectionsFile: string;
  inventoryFile: string;
  t3StateFile: string;
}

function endpointFixtureService(
  id: string,
  connection: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id,
    purpose: 'Endpoint redaction fixture service.',
    required: true,
    workflows: ['*'],
    guidance: ['docs/guide.md'],
    connection,
    verification: {
      description: 'One read-only fixture check.',
      read_only: true,
    },
  };
}

function redactedEndpointFixture(url: string): Record<string, unknown> {
  const endpoint = endpointReport(url);
  assert.notEqual(endpoint, null);
  return endpoint as unknown as Record<string, unknown>;
}

function writeJsonFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function gitFixture(root: string, args: string[]): void {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  });
  assert.equal(result.status, 0, result.stderr);
}

function initGitFixture(root: string, gitignore = ''): void {
  gitFixture(root, ['init', '-q']);
  if (gitignore !== '') writeFileSync(join(root, '.gitignore'), gitignore);
}

function commitGitFixture(root: string): void {
  gitFixture(root, ['add', '-A']);
  gitFixture(root, [
    '-c',
    'user.email=test@example.test',
    '-c',
    'user.name=test',
    'commit',
    '-qm',
    'fixture',
  ]);
}

function createEndpointRedactionFixture(): EndpointFixture {
  const temp = realpathSync(
    mkdtempSync(join(tmpdir(), 'aw-mcp-endpoint-redaction-')),
  );
  const root = join(temp, 'project');
  const home = join(temp, 'home');
  const xdg = join(temp, 'xdg');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(root, '.codex'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(xdg, 'agent-workflows'), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(root, 'docs', 'guide.md'), '# fixture guidance\n');

  const localServices = [
    {
      id: 'memory-private',
      ref: 'memory private profile',
      endpoint: 'https://memory-private.local:8443/mcp',
      registration: 'memory_private',
    },
    {
      id: 'memory-loopback',
      ref: 'memory loopback profile',
      endpoint: 'http://127.0.0.1:8765/mcp',
      registration: 'memory_loopback',
    },
    {
      id: 'memory-public',
      ref: 'memory public profile',
      endpoint: 'https://memory.example.test/mcp',
      registration: 'memory_public',
    },
    {
      id: 'memory-mismatch',
      ref: 'memory mismatch profile',
      endpoint: 'https://memory-expected.local/mcp',
      registration: 'memory_mismatch',
      registered: 'https://memory-actual.local/mcp',
    },
  ];
  const declaredServices = [
    {
      id: 'declared-docs',
      url: 'https://docs.example.test/mcp',
      registration: 'declared_docs',
    },
    {
      id: 'declared-mismatch',
      url: 'https://declared-expected.example.test/mcp',
      registration: 'declared_mismatch',
      registered: 'https://declared-actual.local/mcp',
    },
  ];
  const undeclaredUrl = 'https://undeclared-private.local:9443/mcp';
  const personalUrl = 'https://personal-private.local/mcp';

  const services = [
    ...localServices.map((service) =>
      endpointFixtureService(service.id, {
        type: 'remote',
        local_config_ref: service.ref,
      }),
    ),
    ...declaredServices.map((service) =>
      endpointFixtureService(service.id, {
        type: 'remote',
        url: service.url,
      }),
    ),
  ];
  writeJsonFile(join(root, '.agents', 'mcp-requirements.json'), {
    version: 1,
    services,
  });

  const registrations: Record<string, string> = {};
  for (const service of localServices) {
    registrations[service.registration] = service.registered ?? service.endpoint;
  }
  for (const service of declaredServices) {
    registrations[service.registration] = service.registered ?? service.url;
  }
  registrations.undeclared_private = undeclaredUrl;
  registrations.personal_remote = personalUrl;

  writeJsonFile(join(root, '.mcp.json'), {
    mcpServers: Object.fromEntries(
      Object.entries(registrations).map(([name, url]) => [
        name,
        { type: 'http', url },
      ]),
    ),
  });
  writeFileSync(
    join(root, '.codex', 'config.toml'),
    Object.entries(registrations)
      .map(
        ([name, url]) =>
          `[mcp_servers.${name}]\nurl = ${JSON.stringify(url)}\n`,
      )
      .join('\n'),
  );
  writeJsonFile(join(root, 'opencode.json'), {
    mcp: Object.fromEntries(
      Object.entries(registrations).map(([name, url]) => [
        name,
        { type: 'remote', url, enabled: true },
      ]),
    ),
  });
  writeJsonFile(join(root, '.agents', 'mcp_config.json'), {
    mcpServers: Object.fromEntries(
      Object.entries(registrations).map(([name, url]) => [
        name,
        { serverUrl: url },
      ]),
    ),
  });

  const machine = {
    name: 'fixture-machine',
    env: [],
    executables: [],
    local_config_refs: Object.fromEntries(
      localServices.map((service) => [
        service.ref,
        { endpoint: service.endpoint },
      ]),
    ),
  };
  const mapping = Object.fromEntries(
    [...localServices, ...declaredServices].map((service) => [
      service.id,
      Object.fromEntries(
        [...CHECKOUT_CLIENTS, 't3'].map((client) => [client, service.registration]),
      ),
    ]),
  ) as Record<string, unknown>;
  mapping['personal-remote'] = Object.fromEntries(
    CHECKOUT_CLIENTS.map((client) => [client, 'personal_remote']),
  );
  const machineSelections = {
    version: 3,
    declined: {},
    personal: {
      'personal-remote': {
        type: 'remote',
        url: personalUrl,
        clients: Object.fromEntries(
          CHECKOUT_CLIENTS.map((client) => [client, { args: [] }]),
        ),
      },
    },
    catalog: {},
  };
  writeJsonFile(
    join(xdg, 'agent-workflows', 'mcp-selections.json'),
    machineSelections,
  );

  const inventory = {
    kind: 'mcp-discovery',
    version: 1,
    registrations: CHECKOUT_CLIENTS.map((client) => ({
      name: 'undeclared_private',
      client,
      scope: 'project',
      source: 'fixture',
      transport: 'remote',
      disabled: false,
      inspection: 'ok',
      endpoint: redactedEndpointFixture(undeclaredUrl),
      command: null,
      env_refs: [],
      credential_names: [],
      shadowed: false,
      shadowing: {},
      notes: [],
    })),
    machine,
  };
  const t3Servers = Object.fromEntries(
    Object.entries(registrations).map(([name, url]) => [
      name,
      { enabled: true, url },
    ]),
  );
  const t3State = {
    kind: 't3-mcp-state',
    version: 1,
    identity: {
      environment_id: 'fixture-environment',
      environment_name: 'fixture-machine',
      project_id: 'fixture-project',
      checkout: root,
      environment_verified: true,
      project_registered: true,
    },
    access: {
      link: 'full-access',
      expires: '2099-01-01T00:00:00Z',
      caller: 'eligible',
    },
    scopes: {
      project: { servers: t3Servers },
      environment: { servers: {} },
    },
  };

  const files = {
    machineFile: join(temp, 'machine.json'),
    mappingFile: join(temp, 'mapping.json'),
    selectionsFile: join(temp, 'selections.json'),
    inventoryFile: join(temp, 'inventory.json'),
    t3StateFile: join(temp, 't3-state.json'),
  };
  const manifestIds = services.map((service) => service.id as string);
  writeJsonFile(files.machineFile, machine);
  writeJsonFile(files.mappingFile, mapping);
  writeJsonFile(files.selectionsFile, manifestIds);
  writeJsonFile(files.inventoryFile, inventory);
  writeJsonFile(files.t3StateFile, t3State);

  return {
    temp,
    root,
    machine,
    mapping,
    machineSelections,
    inventory,
    t3State,
    manifestIds,
    forbiddenHosts: [
      'memory-private.local',
      'memory-expected.local',
      'memory-actual.local',
      'memory.example.test',
      '127.0.0.1',
      'undeclared-private.local',
      'personal-private.local',
      'declared-actual.local',
    ],
    ...files,
  };
}

function assertNoFixtureHosts(value: unknown, fixture: EndpointFixture): string {
  const text = jsonDumps(value);
  for (const host of fixture.forbiddenHosts) {
    assert.ok(
      !text.includes(host),
      `fixture host ${host} leaked in output`,
    );
  }
  return text;
}

function runCliProcess(
  fixture: EndpointFixture,
  argv: string[],
): [number, string, string] {
  const proc = spawnSync(process.execPath, [SCRIPT, ...argv], {
    cwd: REPO,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: join(fixture.temp, 'home'),
      XDG_CONFIG_HOME: join(fixture.temp, 'xdg'),
    },
  });
  return [proc.status ?? 1, proc.stdout, proc.stderr];
}

function endpointOf(entry: unknown): unknown {
  return get(entry, 'endpoint');
}

test('test_endpoint_hosts_are_redacted_for_every_checkout_client_in_check_and_plan', () => {
  const fixture = createEndpointRedactionFixture();
  try {
    for (const client of CHECKOUT_CLIENTS) {
      for (const withInventory of [false, true]) {
        const report = mc.assess(fixture.root, {
          machine: structuredClone(fixture.machine) as Dict,
          mapping: fixture.mapping,
          clients: [client],
          machineSelections: structuredClone(fixture.machineSelections) as never,
          inventory: withInventory ? fixture.inventory : undefined,
        });
        assertNoFixtureHosts(report, fixture);
        const entries = get(get(get(report, 'clients'), client), 'entries');

        const privateEntry = get(entries, 'memory_private');
        assert.equal(get(privateEntry, 'url'), 'https://<redacted-host>:8443');
        assert.equal(get(endpointOf(privateEntry), 'scheme'), 'https');
        assert.equal(get(endpointOf(privateEntry), 'host'), null);
        assert.equal(get(endpointOf(privateEntry), 'host_class'), 'private');
        assert.equal(get(endpointOf(privateEntry), 'port'), 8443);
        assert.equal(get(endpointOf(privateEntry), 'host_redacted'), true);

        const loopbackEntry = get(entries, 'memory_loopback');
        assert.equal(get(loopbackEntry, 'url'), 'http://<redacted-host>:8765');
        assert.equal(get(endpointOf(loopbackEntry), 'scheme'), 'http');
        assert.equal(get(endpointOf(loopbackEntry), 'host_class'), 'loopback');
        assert.equal(get(endpointOf(loopbackEntry), 'port'), 8765);

        const publicEntry = get(entries, 'memory_public');
        assert.equal(get(publicEntry, 'url'), 'https://<redacted-host>');
        assert.equal(get(endpointOf(publicEntry), 'host_class'), 'public');
        assert.equal(get(endpointOf(publicEntry), 'host'), null);

        const declaredEntry = get(entries, 'declared_docs');
        assert.equal(get(declaredEntry, 'url'), 'https://docs.example.test');
        assert.equal(get(endpointOf(declaredEntry), 'host'), 'docs.example.test');
        assert.equal(get(endpointOf(declaredEntry), 'host_redacted'), false);

        const undeclaredEntry = get(entries, 'undeclared_private');
        assert.equal(
          get(undeclaredEntry, 'url'),
          'https://<redacted-host>:9443',
        );
        assert.equal(get(endpointOf(undeclaredEntry), 'host'), null);

        const personalEntry = get(entries, 'personal_remote');
        assert.equal(get(personalEntry, 'url'), 'https://<redacted-host>');
        assert.equal(get(endpointOf(personalEntry), 'host'), null);

        const localMismatch = result(report, 'memory-mismatch', client);
        assert.equal(get(localMismatch, 'state'), 'conflict');
        assert.ok(
          (get(localMismatch, 'diagnostics') as string[]).some((diagnostic) =>
            diagnostic.includes('different endpoint or command'),
          ),
        );
        const declaredMismatch = result(report, 'declared-mismatch', client);
        assert.equal(get(declaredMismatch, 'state'), 'conflict');
        assert.ok(
          (get(declaredMismatch, 'diagnostics') as string[]).some((diagnostic) =>
            diagnostic.includes('different endpoint or command'),
          ),
        );
        const personalResult = result(report, 'personal-remote', client);
        assert.equal(get(personalResult, 'state'), 'satisfied');

        const undeclared = get(report, 'undeclared') as unknown[];
        if (withInventory) {
          assert.equal(undeclared.length, 1);
          assert.equal(get(undeclared[0], 'name'), 'undeclared_private');
          assert.ok(!has(undeclared[0], 'url'));
          assert.ok(!has(undeclared[0], 'endpoint'));
        } else {
          assert.deepEqual(undeclared, []);
        }
      }

      const plan = mc.buildPlan(
        fixture.root,
        fixture.mapping,
        [...fixture.manifestIds, 'personal-remote'],
        {
          machine: structuredClone(fixture.machine) as Dict,
          clients: [client],
          machineSelections: structuredClone(fixture.machineSelections) as never,
        },
      );
      assertNoFixtureHosts(plan, fixture);
      const mismatchAction = action(plan, 'memory-mismatch', client);
      const endpointField = client === 'antigravity' ? 'serverUrl' : 'url';
      assert.equal(
        get(get(mismatchAction, 'entry'), endpointField),
        '<local_config_ref:memory mismatch profile>',
      );
    }
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

test('test_endpoint_hosts_are_redacted_for_t3_check_and_plan', () => {
  const fixture = createEndpointRedactionFixture();
  try {
    const report = mc.assess(fixture.root, {
      machine: structuredClone(fixture.machine) as Dict,
      mapping: fixture.mapping,
      clients: ['t3'],
      t3State: fixture.t3State,
      t3Inventory: fixture.inventory,
    });
    assertNoFixtureHosts(report, fixture);
    const localMismatch = result(report, 'memory-mismatch', 't3');
    assert.equal(get(localMismatch, 'state'), 'conflict');
    assert.ok(
      (get(localMismatch, 'diagnostics') as string[]).some((diagnostic) =>
        diagnostic.includes('cannot be proven exactly equal'),
      ),
    );
    const existing = get(localMismatch, 'existing');
    assert.equal(get(existing, 'url'), 'https://<redacted-host>');
    assert.equal(get(endpointOf(existing), 'host'), null);
    assert.equal(get(endpointOf(existing), 'host_class'), 'private');

    const plan = mc.buildPlan(fixture.root, fixture.mapping, fixture.manifestIds, {
      machine: structuredClone(fixture.machine) as Dict,
      clients: ['t3'],
      t3State: fixture.t3State,
      t3Inventory: fixture.inventory,
    });
    assertNoFixtureHosts(plan, fixture);
    const mismatchAction = action(plan, 'memory-mismatch', 't3');
    assert.equal(
      get(get(mismatchAction, 'entry'), 'url'),
      '<local_config_ref:memory mismatch profile>',
    );
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

test('test_cli_check_and_plan_stdout_stderr_never_echo_fixture_hosts', () => {
  const fixture = createEndpointRedactionFixture();
  try {
    for (const client of CHECKOUT_CLIENTS) {
      const shared = [
        '--root',
        fixture.root,
        '--clients',
        client,
        '--mapping',
        fixture.mappingFile,
        '--machine',
        fixture.machineFile,
      ];
      for (const inventoryArgs of [
        ['--inventory', fixture.inventoryFile],
        ['--no-inventory'],
      ]) {
        const [code, out, err] = runCliProcess(fixture, [
          'check',
          ...shared,
          ...inventoryArgs,
        ]);
        assert.equal(code, 0, err);
        assertNoFixtureHosts({ out, err }, fixture);
        JSON.parse(out) as Record<string, unknown>;
      }
      const [planCode, planOut, planErr] = runCliProcess(fixture, [
        'plan',
        ...shared,
        '--selections',
        fixture.selectionsFile,
      ]);
      assert.equal(planCode, 0, planErr);
      assertNoFixtureHosts({ out: planOut, err: planErr }, fixture);
      JSON.parse(planOut) as Record<string, unknown>;
    }

    const t3Shared = [
      '--root',
      fixture.root,
      '--clients',
      't3',
      '--mapping',
      fixture.mappingFile,
      '--machine',
      fixture.machineFile,
      '--t3-state',
      fixture.t3StateFile,
      '--inventory',
      fixture.inventoryFile,
    ];
    const [checkCode, checkOut, checkErr] = runCliProcess(fixture, [
      'check',
      ...t3Shared,
    ]);
    assert.equal(checkCode, 0, checkErr);
    assertNoFixtureHosts({ out: checkOut, err: checkErr }, fixture);
    JSON.parse(checkOut) as Record<string, unknown>;
    const [planCode, planOut, planErr] = runCliProcess(fixture, [
      'plan',
      ...t3Shared,
      '--selections',
      fixture.selectionsFile,
    ]);
    assert.equal(planCode, 0, planErr);
    assertNoFixtureHosts({ out: planOut, err: planErr }, fixture);
    JSON.parse(planOut) as Record<string, unknown>;
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});


// --- Source reference and command-token redaction regression tests ----------

function sourceFixtureService(
  id: string,
  connection?: Record<string, unknown>,
): Record<string, unknown> {
  const service: Record<string, unknown> = {
    id,
    purpose: `Synthetic ${id} fixture.`,
    required: false,
    workflows: ['*'],
    guidance: ['docs/guide.md'],
    verification: { description: 'Offline fixture.', read_only: true },
  };
  if (connection !== undefined) service.connection = connection;
  return service;
}

interface SourceRefFixture {
  temp: string;
  root: string;
  machine: Record<string, unknown>;
  mapping: Record<string, Record<string, string>>;
}

function createSourceRefFixture(): SourceRefFixture {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'aw-mcp-source-ref-')));
  const root = join(temp, 'project');
  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(root, '.codex'), { recursive: true });
  writeFileSync(join(root, 'docs', 'guide.md'), '# fixture guidance\n');
  writeJsonFile(join(root, '.agents', 'mcp-requirements.json'), {
    version: 1,
    services: [
      sourceFixtureService('sourceless'),
      sourceFixtureService('declared-docs', {
        type: 'remote',
        url: 'https://docs.example.test/mcp',
      }),
      sourceFixtureService('bridged-memory', {
        type: 'remote',
        local_config_ref: 'bridge profile',
      }),
      sourceFixtureService('harmless-stdio'),
    ],
  });
  writeJsonFile(join(root, '.mcp.json'), {
    mcpServers: {
      'userinfo-src': {
        type: 'http',
        url: 'https://user:pw@priv-host.example.test/mcp?x=1',
      },
      'declared-src': {
        type: 'http',
        url: 'https://source-private.example.test/mcp',
      },
      'bridge-src': {
        command: 'npx',
        args: ['mcp-remote', 'https://bridge-private.example.test/mcp'],
      },
      'apply-src': {
        type: 'http',
        url: 'https://apply-private.example.test/mcp',
      },
      'harmless-src': {
        command: 'npx',
        args: ['-y', '@scope/pkg'],
      },
    },
  });
  writeFileSync(join(root, '.codex', 'config.toml'), '');
  writeJsonFile(join(root, 'opencode.json'), { mcp: { servers: {} } });
  writeJsonFile(join(root, '.agents', 'mcp_config.json'), { mcpServers: {} });
  const machine = {
    env: [],
    executables: ['npx'],
    local_config_refs: {
      'bridge profile': { endpoint: 'https://memory.example.test/mcp' },
    },
  };
  const mapping = {
    sourceless: {
      claude: 'userinfo-target',
      codex: 'userinfo-target',
      opencode: 'userinfo-target',
      antigravity: 'userinfo-target',
    },
    'declared-docs': {
      claude: 'declared-target',
      codex: 'declared-target',
      opencode: 'declared-target',
      antigravity: 'declared-target',
    },
    'bridged-memory': {
      claude: 'bridge-target',
      codex: 'bridge-target',
      opencode: 'bridge-target',
      antigravity: 'bridge-target',
    },
    'harmless-stdio': {
      claude: 'harmless-target',
      codex: 'harmless-target',
      opencode: 'harmless-target',
      antigravity: 'harmless-target',
    },
  };
  return { temp, root, machine, mapping };
}

function sourceRefSelections(): Record<string, unknown> {
  return {
    sourceless: {
      clients: CHECKOUT_CLIENTS,
      source: { client: 'claude', registration: 'userinfo-src' },
    },
    'declared-docs': {
      clients: CHECKOUT_CLIENTS,
      source: { client: 'claude', registration: 'declared-src' },
    },
    'bridged-memory': {
      clients: CHECKOUT_CLIENTS,
      source: { client: 'claude', registration: 'bridge-src' },
    },
  };
}

function endpointFieldFor(client: string): string {
  return client === 'antigravity' ? 'serverUrl' : 'url';
}

function assertNoSourceFixtureLeaks(serialized: string): void {
  for (const leak of [
    'priv-host.example.test',
    'user:pw',
    'x=1',
    'source-private.example.test',
    'bridge-private.example.test',
    'apply-private.example.test',
    '@scope/pkg',
  ]) {
    assert.ok(!serialized.includes(leak), `plan leaked ${leak}`);
  }
}

test('test_source_selected_private_connections_are_source_ref_redacted_in_plan', () => {
  const fixture = createSourceRefFixture();
  try {
    const plan = mc.buildPlan(
      fixture.root,
      fixture.mapping,
      sourceRefSelections(),
      {
        clients: CHECKOUT_CLIENTS,
        machine: fixture.machine as unknown as Dict,
      },
    );
    assertNoSourceFixtureLeaks(jsonDumps(plan));
    assert.ok(has(get(plan, 'files'), '.mcp.json'));

    for (const client of CHECKOUT_CLIENTS) {
      const declared = action(plan, 'declared-docs', client);
      assert.deepEqual(toPlain(get(declared, 'source_ref')), {
        client: 'claude',
        registration: 'declared-src',
      });
      assert.equal(
        get(get(declared, 'entry'), endpointFieldFor(client)),
        '<source_ref:claude/declared-src>',
      );

      const bridged = action(plan, 'bridged-memory', client);
      assert.deepEqual(toPlain(get(bridged, 'source_ref')), {
        client: 'claude',
        registration: 'bridge-src',
      });
      if (client === 'opencode') {
        assert.deepEqual(toPlain(get(get(bridged, 'entry'), 'command')), [
          '<source_ref:claude/bridge-src>',
        ]);
      } else {
        assert.equal(
          get(get(bridged, 'entry'), 'command'),
          '<source_ref:claude/bridge-src>',
        );
        assert.equal(get(get(bridged, 'entry'), 'args'), undefined);
      }
      assert.equal(get(bridged, 'machine_local'), true);

      const userinfo = action(plan, 'sourceless', client);
      if (client === 'antigravity') {
        assert.equal(get(userinfo, 'entry'), null);
        assert.equal(get(userinfo, 'source_ref'), null);
        assert.equal(get(userinfo, 'action'), 'unsupported');
      } else {
        assert.deepEqual(toPlain(get(userinfo, 'source_ref')), {
          client: 'claude',
          registration: 'userinfo-src',
        });
        assert.equal(
          get(get(userinfo, 'entry'), endpointFieldFor(client)),
          '<source_ref:claude/userinfo-src>',
        );
      }
    }
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

test('test_remote_source_ref_apply_roundtrip_stays_redacted_and_detects_staleness', () => {
  const fixture = createSourceRefFixture();
  try {
    const plan = mc.buildPlan(
      fixture.root,
      {
        sourceless: {
          codex: 'apply-target',
          opencode: 'apply-target',
          antigravity: 'apply-target',
        },
      },
      {
        sourceless: {
          clients: ['codex', 'opencode', 'antigravity'],
          source: { client: 'claude', registration: 'apply-src' },
        },
      },
      {
        clients: CHECKOUT_CLIENTS,
        machine: fixture.machine as unknown as Dict,
      },
    );
    const act = action(plan, 'sourceless', 'codex');
    assert.equal(get(act, 'action'), 'add');
    assert.equal(
      get(get(act, 'entry'), 'url'),
      '<source_ref:claude/apply-src>',
    );
    assertNoSourceFixtureLeaks(jsonDumps(plan));
    const persisted = pyJsonLoads(jsonDumps(plan)) as Dict;
    confirm(persisted);
    const persistedAct = action(persisted, 'sourceless', 'codex');
    const outcome = mc.apply(persisted, undefined, {
      machine: fixture.machine as unknown as Dict,
    });
    assert.deepEqual(
      [...(get(outcome, 'files_written') as string[])].sort(),
      ['.agents/mcp_config.json', '.codex/config.toml', 'opencode.json'],
    );
    assert.ok(
      readFileSync(join(fixture.root, '.codex', 'config.toml'), 'utf8').includes(
        'https://apply-private.example.test/mcp',
      ),
    );
    const opencodeRemote = get(
      get(get(readJson(join(fixture.root, 'opencode.json')), 'mcp'), 'servers'),
      'apply-target',
    );
    assert.equal(
      get(opencodeRemote, 'url'),
      'https://apply-private.example.test/mcp',
    );
    const antigravityRemote = get(
      get(readJson(join(fixture.root, '.agents', 'mcp_config.json')), 'mcpServers'),
      'apply-target',
    );
    assert.equal(
      get(antigravityRemote, 'serverUrl'),
      'https://apply-private.example.test/mcp',
    );
    assert.equal(
      get(get(persistedAct, 'entry'), 'url'),
      '<source_ref:claude/apply-src>',
    );
    assertNoSourceFixtureLeaks(jsonDumps(persisted));

    const second = mc.apply(persisted, undefined, {
      machine: fixture.machine as unknown as Dict,
    });
    assert.deepEqual(get(second, 'files_written'), []);

    writeFileSync(join(fixture.root, '.mcp.json'), '{not json');
    throwsRegex(
      () => mc.apply(persisted, undefined, {
        machine: fixture.machine as unknown as Dict,
      }),
      /stale plan: \.mcp\.json changed/,
    );
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

test('test_source_ref_plan_validation_rejects_tampering', () => {
  const fixture = createSourceRefFixture();
  try {
    const built = mc.buildPlan(
      fixture.root,
      { sourceless: { codex: 'apply-target' } },
      {
        sourceless: {
          clients: ['codex'],
          source: { client: 'claude', registration: 'apply-src' },
        },
      },
      {
        clients: CHECKOUT_CLIENTS,
        machine: fixture.machine as unknown as Dict,
      },
    );
    const roundtrip = (): Dict => pyJsonLoads(jsonDumps(built)) as Dict;

    const missingRef = roundtrip();
    set(action(missingRef, 'sourceless', 'codex'), 'source_ref', null);
    throwsRegex(
      () => mc.apply(missingRef, undefined, {
        machine: fixture.machine as unknown as Dict,
      }),
      /without a matching action source_ref/,
    );

    const missingDigest = roundtrip();
    const files = get(missingDigest, 'files');
    if (files instanceof Map) files.delete('.mcp.json');
    else delete (files as Record<string, unknown>)['.mcp.json'];
    throwsRegex(
      () => mc.apply(missingDigest, undefined, {
        machine: fixture.machine as unknown as Dict,
      }),
      /no source digest recorded/,
    );

    const mismatch = roundtrip();
    set(
      get(action(mismatch, 'sourceless', 'codex'), 'entry'),
      'url',
      'https://apply-private.example.test/mcp',
    );
    throwsRegex(
      () => mc.apply(mismatch, undefined, {
        machine: fixture.machine as unknown as Dict,
      }),
      /must carry its redacted placeholder/,
    );

    const stray = roundtrip();
    set(
      get(action(stray, 'sourceless', 'codex'), 'entry'),
      'note',
      '<source_ref:claude/apply-src>',
    );
    throwsRegex(
      () => mc.apply(stray, undefined, {
        machine: fixture.machine as unknown as Dict,
      }),
      /stray source_ref placeholder/,
    );
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

test('test_stdio_source_ref_apply_restores_argv_without_unredacting_plan', () => {
  const fixture = createSourceRefFixture();
  try {
    const plan = mc.buildPlan(
      fixture.root,
      {
        'bridged-memory': {
          codex: 'bridge-apply-target',
          opencode: 'bridge-apply-target',
          antigravity: 'bridge-apply-target',
        },
      },
      {
        'bridged-memory': {
          clients: ['codex', 'opencode', 'antigravity'],
          source: { client: 'claude', registration: 'bridge-src' },
        },
      },
      {
        clients: CHECKOUT_CLIENTS,
        machine: fixture.machine as unknown as Dict,
      },
    );
    const act = action(plan, 'bridged-memory', 'codex');
    assert.equal(get(act, 'action'), 'add');
    assert.equal(
      get(get(act, 'entry'), 'command'),
      '<source_ref:claude/bridge-src>',
    );
    confirm(plan);
    const outcome = mc.apply(plan, undefined, {
      machine: fixture.machine as unknown as Dict,
    });
    assert.deepEqual(
      [...(get(outcome, 'files_written') as string[])].sort(),
      ['.agents/mcp_config.json', '.codex/config.toml', 'opencode.json'],
    );
    const written = readFileSync(
      join(fixture.root, '.codex', 'config.toml'),
      'utf8',
    );
    assert.ok(written.includes('command = "npx"'));
    assert.ok(written.includes('https://bridge-private.example.test/mcp'));
    const opencodeEntry = get(
      get(get(readJson(join(fixture.root, 'opencode.json')), 'mcp'), 'servers'),
      'bridge-apply-target',
    );
    assert.deepEqual(toPlain(get(opencodeEntry, 'command')), [
      'npx',
      'mcp-remote',
      'https://bridge-private.example.test/mcp',
    ]);
    const antigravityEntry = get(
      get(readJson(join(fixture.root, '.agents', 'mcp_config.json')), 'mcpServers'),
      'bridge-apply-target',
    );
    assert.equal(get(antigravityEntry, 'command'), 'npx');
    assert.deepEqual(toPlain(get(antigravityEntry, 'args')), [
      'mcp-remote',
      'https://bridge-private.example.test/mcp',
    ]);
    for (const client of ['codex', 'antigravity']) {
      assert.equal(
        get(get(action(plan, 'bridged-memory', client), 'entry'), 'command'),
        '<source_ref:claude/bridge-src>',
      );
    }
    assert.deepEqual(
      toPlain(get(get(action(plan, 'bridged-memory', 'opencode'), 'entry'), 'command')),
      ['<source_ref:claude/bridge-src>'],
    );
    assertNoSourceFixtureLeaks(jsonDumps(plan));
    const second = mc.apply(plan, undefined, {
      machine: fixture.machine as unknown as Dict,
    });
    assert.deepEqual(get(second, 'files_written'), []);
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

test('test_schemeless_local_config_ref_and_source_schemes_are_redacted', () => {
  const createFixture = (includeSource: boolean): {
    temp: string;
    root: string;
    machine: Record<string, unknown>;
    mapping: Record<string, Record<string, string>>;
  } => {
    const temp = realpathSync(mkdtempSync(join(tmpdir(), 'aw-mcp-schemeless-')));
    const root = join(temp, 'project');
    mkdirSync(join(root, 'docs'), { recursive: true });
    mkdirSync(join(root, '.codex'), { recursive: true });
    writeFileSync(join(root, 'docs', 'guide.md'), '# fixture guidance\n');
    writeJsonFile(join(root, '.agents', 'mcp-requirements.json'), {
      version: 1,
      services: [
        sourceFixtureService('schemeless-local', {
          type: 'remote',
          local_config_ref: 'schemeless profile',
        }),
        sourceFixtureService('schemeless-source'),
      ],
    });
    writeJsonFile(join(root, '.mcp.json'), {
      mcpServers: includeSource
        ? {
            'schemeless-src': {
              type: 'http',
              url: 'ref-host.example.test:8443/mcp',
            },
          }
        : {},
    });
    writeFileSync(join(root, '.codex', 'config.toml'), '');
    writeJsonFile(join(root, 'opencode.json'), { mcp: { servers: {} } });
    writeJsonFile(join(root, '.agents', 'mcp_config.json'), { mcpServers: {} });
    const machine = {
      env: [],
      executables: [],
      local_config_refs: {
        'schemeless profile': { endpoint: 'ref-host.example.test:8443/mcp' },
      },
    };
    const mapping = Object.fromEntries(
      ['schemeless-local', 'schemeless-source'].map((id) => [
        id,
        Object.fromEntries(
          CHECKOUT_CLIENTS.map((client) => [client, `${id}-target`]),
        ),
      ]),
    ) as Record<string, Record<string, string>>;
    return { temp, root, machine, mapping };
  };

  const checkFixture = createFixture(false);
  try {
    const report = mc.assess(checkFixture.root, {
      machine: checkFixture.machine as unknown as Dict,
      mapping: {},
      clients: CHECKOUT_CLIENTS,
    });
    const serialized = jsonDumps(report);
    assert.ok(!serialized.includes('ref-host.example.test'));
    for (const client of CHECKOUT_CLIENTS) {
      const res = result(report, 'schemeless-local', client);
      assert.equal(get(res, 'state'), 'unsupported');
      assert.ok(
        (get(res, 'diagnostics') as string[]).some((diagnostic) =>
          diagnostic.includes('scheme <redacted>'),
        ),
        `expected redacted scheme diagnostic for ${client}`,
      );
    }
  } finally {
    rmSync(checkFixture.temp, { recursive: true, force: true });
  }

  const planFixture = createFixture(true);
  try {
    const plan = mc.buildPlan(
      planFixture.root,
      planFixture.mapping,
      {
        'schemeless-local': { clients: CHECKOUT_CLIENTS },
        'schemeless-source': {
          clients: CHECKOUT_CLIENTS,
          source: { client: 'claude', registration: 'schemeless-src' },
        },
      },
      {
        clients: CHECKOUT_CLIENTS,
        machine: planFixture.machine as unknown as Dict,
      },
    );
    const serialized = jsonDumps(plan);
    assert.ok(!serialized.includes('ref-host.example.test'));
    for (const client of CHECKOUT_CLIENTS) {
      for (const service of ['schemeless-local', 'schemeless-source']) {
        const act = action(plan, service, client);
        if (service === 'schemeless-local' && client !== 'claude') {
          assert.equal(get(act, 'action'), 'unsupported');
        }
        assert.ok(
          (get(act, 'diagnostics') as string[]).some((diagnostic) =>
            diagnostic.includes('scheme <redacted>'),
          ),
          `expected redacted scheme diagnostic for ${service}/${client}`,
        );
      }
    }
  } finally {
    rmSync(planFixture.temp, { recursive: true, force: true });
  }
});

function buildRemoteSourcePlan(
  fixture: SourceRefFixture,
  registration = 'apply-src',
): Dict {
  return mc.buildPlan(
    fixture.root,
    { sourceless: { codex: 'apply-target' } },
    {
      sourceless: {
        clients: ['codex'],
        source: { client: 'claude', registration },
      },
    },
    {
      clients: CHECKOUT_CLIENTS,
      machine: fixture.machine as unknown as Dict,
    },
  );
}

test('test_remote_source_ref_gitignore_boundary_and_tamperproof_apply', () => {
  const trackedFixture = createSourceRefFixture();
  try {
    initGitFixture(trackedFixture.root);
    commitGitFixture(trackedFixture.root);
    const before = readFileSync(
      join(trackedFixture.root, '.codex', 'config.toml'),
      'utf8',
    );
    const plan = buildRemoteSourcePlan(trackedFixture);
    const act = action(plan, 'sourceless', 'codex');
    assert.equal(get(act, 'machine_local'), true);
    assert.equal(get(get(act, 'destination'), 'git_status'), 'tracked');
    assert.equal(get(get(act, 'destination'), 'allowed'), false);
    assert.ok(
      (get(act, 'diagnostics') as string[]).some((diagnostic) =>
        diagnostic.includes('tracked by Git'),
      ),
    );

    const persisted = pyJsonLoads(jsonDumps(plan)) as Dict;
    confirm(persisted);
    set(action(persisted, 'sourceless', 'codex'), 'machine_local', false);
    throwsRegex(
      () => mc.apply(persisted, undefined, {
        machine: trackedFixture.machine as unknown as Dict,
      }),
      /tracked by Git/,
    );
    assert.equal(
      readFileSync(join(trackedFixture.root, '.codex', 'config.toml'), 'utf8'),
      before,
    );
  } finally {
    rmSync(trackedFixture.temp, { recursive: true, force: true });
  }

  const ignoredFixture = createSourceRefFixture();
  try {
    initGitFixture(ignoredFixture.root, '.codex/config.toml\n');
    commitGitFixture(ignoredFixture.root);
    const plan = pyJsonLoads(jsonDumps(buildRemoteSourcePlan(ignoredFixture))) as Dict;
    const act = action(plan, 'sourceless', 'codex');
    assert.equal(get(act, 'machine_local'), true);
    assert.equal(get(get(act, 'destination'), 'git_status'), 'ignored');
    assert.equal(get(get(act, 'destination'), 'allowed'), true);
    confirm(plan);
    const outcome = mc.apply(plan, undefined, {
      machine: ignoredFixture.machine as unknown as Dict,
    });
    assert.deepEqual(get(outcome, 'files_written'), ['.codex/config.toml']);
    assert.ok(
      readFileSync(join(ignoredFixture.root, '.codex', 'config.toml'), 'utf8').includes(
        'https://apply-private.example.test/mcp',
      ),
    );
    assertNoSourceFixtureLeaks(jsonDumps(plan));
  } finally {
    rmSync(ignoredFixture.temp, { recursive: true, force: true });
  }
});

test('test_remote_source_ref_credential_url_components_emit_redacted_review_diagnostic', () => {
  const fixture = createSourceRefFixture();
  try {
    const plan = buildRemoteSourcePlan(fixture, 'userinfo-src');
    const act = action(plan, 'sourceless', 'codex');
    assert.equal(get(act, 'machine_local'), true);
    assert.ok(
      (get(act, 'diagnostics') as string[]).some((diagnostic) =>
        diagnostic.includes(
          "selected source registration 'claude/userinfo-src' carries URL userinfo/query string material",
        ),
      ),
    );
    const serialized = jsonDumps(plan);
    assertNoSourceFixtureLeaks(serialized);
    assert.ok(!serialized.includes('priv-host.example.test'));
    assert.ok(!serialized.includes('user:pw'));
    assert.ok(!serialized.includes('x=1'));
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

test('test_stdio_source_ref_warns_on_tracked_destination_without_blanket_refusal', () => {
  const fixture = createSourceRefFixture();
  try {
    initGitFixture(fixture.root);
    commitGitFixture(fixture.root);
    const harmlessPlan = mc.buildPlan(
      fixture.root,
      { 'harmless-stdio': { codex: 'harmless-target' } },
      {
        'harmless-stdio': {
          clients: ['codex'],
          source: { client: 'claude', registration: 'harmless-src' },
        },
      },
      {
        clients: CHECKOUT_CLIENTS,
        machine: fixture.machine as unknown as Dict,
      },
    );
    const harmless = action(harmlessPlan, 'harmless-stdio', 'codex');
    assert.equal(get(harmless, 'action'), 'add');
    assert.equal(get(harmless, 'machine_local'), false);
    assert.equal(get(get(harmless, 'destination'), 'git_status'), 'tracked');
    assert.equal(get(get(harmless, 'destination'), 'allowed'), true);
    assert.ok(
      (get(harmless, 'diagnostics') as string[]).some((diagnostic) =>
        diagnostic.includes(
          'review the hidden source registration before applying so private arguments are not committed',
        ),
      ),
    );
    assertNoSourceFixtureLeaks(jsonDumps(harmlessPlan));

    const bridgedPlan = mc.buildPlan(
      fixture.root,
      { 'bridged-memory': { codex: 'bridge-target' } },
      {
        'bridged-memory': {
          clients: ['codex'],
          source: { client: 'claude', registration: 'bridge-src' },
        },
      },
      {
        clients: CHECKOUT_CLIENTS,
        machine: fixture.machine as unknown as Dict,
      },
    );
    const bridged = action(bridgedPlan, 'bridged-memory', 'codex');
    assert.equal(get(bridged, 'machine_local'), true);
    assert.equal(get(get(bridged, 'destination'), 'allowed'), false);
    assert.ok(
      (get(bridged, 'diagnostics') as string[]).some((diagnostic) =>
        diagnostic.includes('tracked by Git'),
      ),
    );
    const persisted = pyJsonLoads(jsonDumps(bridgedPlan)) as Dict;
    confirm(persisted);
    throwsRegex(
      () => mc.apply(persisted, undefined, {
        machine: fixture.machine as unknown as Dict,
      }),
      /tracked by Git/,
    );
  } finally {
    rmSync(fixture.temp, { recursive: true, force: true });
  }
});

test('test_credential_like_nonflag_uses_position_without_echoing_endpoint', () => {
  const root = ensureApplyRoot();
  const machine = {
    ...APPLY_MACHINE,
    local_config_refs: {
      ...APPLY_MACHINE.local_config_refs,
      LINT_MCP_COMMAND: {
        command: [
          'lint-mcp',
          '--auth-server:https://ref-host.example.test/x',
          '--stdio',
        ],
      },
    },
  } as unknown as Dict;
  const plan = mc.buildPlan(
    root,
    { lint: { claude: 'lint' } },
    ['lint'],
    { clients: ['claude'], machine },
  );
  const act = action(plan, 'lint', 'claude');
  assert.equal(get(act, 'action'), 'unsupported');
  assert.ok(
    (get(act, 'diagnostics') as string[]).some((diagnostic) =>
      diagnostic.includes('argument at position 1 looks credential-bearing'),
    ),
  );
  const serialized = jsonDumps(plan);
  assert.ok(!serialized.includes('ref-host.example.test'));
  assert.ok(!serialized.includes('--auth-server:https://'));
});

test('test_url_valued_unsupported_type_is_redacted_in_check_and_plan', () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'aw-mcp-type-redact-')));
  const root = join(temp, 'project');
  try {
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs', 'guide.md'), '# fixture guidance\n');
    writeJsonFile(join(root, '.agents', 'mcp-requirements.json'), {
      version: 1,
      services: [
        sourceFixtureService('declared-docs', {
          type: 'remote',
          url: 'https://docs.example.test/mcp',
        }),
      ],
    });
    writeJsonFile(join(root, '.mcp.json'), {
      mcpServers: {
        badtype: {
          type: 'https://type-leak.local/mcp',
          url: 'https://type-leak.local/mcp',
        },
      },
    });
    writeJsonFile(join(root, 'opencode.json'), {
      mcp: {
        servers: {
          badtype: {
            type: 'https://type-leak.local/mcp',
            url: 'https://type-leak.local/mcp',
          },
        },
      },
    });
    const mapping = {
      'declared-docs': { claude: 'badtype', opencode: 'badtype' },
    };
    const machine = { env: [], executables: [], local_config_refs: {} };
    const report = mc.assess(root, {
      clients: ['claude', 'opencode'],
      machine: machine as unknown as Dict,
      mapping,
    });
    assert.ok(!jsonDumps(report).includes('type-leak.local'));
    for (const client of ['claude', 'opencode']) {
      const entry = get(get(get(get(report, 'clients'), client), 'entries'), 'badtype');
      assert.ok(
        (get(entry, 'notes') as string[]).some(
          (note) => note.includes('<redacted>') && note.includes('not supported'),
        ),
      );
    }

    const plan = mc.buildPlan(
      root,
      mapping,
      { 'declared-docs': ['claude', 'opencode'] },
      { clients: ['claude', 'opencode'], machine: machine as unknown as Dict },
    );
    assert.ok(!jsonDumps(plan).includes('type-leak.local'));
    for (const client of ['claude', 'opencode']) {
      assert.ok(
        (get(action(plan, 'declared-docs', client), 'diagnostics') as string[])
          .join('\n')
          .includes('<redacted>'),
      );
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_whitespace_and_bare_host_commands_are_redacted_in_check_and_plan', () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'aw-mcp-command-redact-')));
  const root = join(temp, 'project');
  try {
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs', 'guide.md'), '# fixture guidance\n');
    writeJsonFile(join(root, '.agents', 'mcp-requirements.json'), {
      version: 1,
      services: [
        sourceFixtureService('tool', {
          type: 'stdio',
          command_ref: 'TOOL_CMD',
        }),
      ],
    });
    writeJsonFile(join(root, '.mcp.json'), {
      mcpServers: {
        whitespace: { command: 'mcp-proxy --host cmd-leak.local' },
        bare: { command: 'cmd-host.local' },
        ip: { command: '127.0.0.1' },
      },
    });
    mkdirSync(join(root, '.codex'), { recursive: true });
    writeFileSync(
      join(root, '.codex', 'config.toml'),
      '[mcp_servers.whitespace]\n' +
        'command = "mcp-proxy --host cmd-leak.local"\n\n' +
        '[mcp_servers.bare]\n' +
        'command = "cmd-host.local"\n\n' +
        '[mcp_servers.ip]\n' +
        'command = "127.0.0.1"\n',
    );
    writeJsonFile(join(root, 'opencode.json'), {
      mcp: {
        servers: {
          whitespace: {
            type: 'local',
            command: ['mcp-proxy --host cmd-leak.local'],
          },
          bare: { type: 'local', command: ['cmd-host.local'] },
          ip: { type: 'local', command: ['127.0.0.1'] },
        },
      },
    });
    writeJsonFile(join(root, '.agents', 'mcp_config.json'), {
      mcpServers: {
        whitespace: { command: 'mcp-proxy --host cmd-leak.local' },
        bare: { command: 'cmd-host.local' },
        ip: { command: '127.0.0.1' },
      },
    });
    const machine = {
      env: [],
      executables: [],
      local_config_refs: { TOOL_CMD: { command: ['missing-host.local'] } },
    };
    const mapping = { tool: { claude: 'newtool' } };
    const report = mc.assess(root, {
      clients: CHECKOUT_CLIENTS,
      machine: machine as unknown as Dict,
      mapping,
    });
    const reportText = jsonDumps(report);
    for (const leak of ['cmd-leak.local', 'cmd-host.local', '127.0.0.1', 'missing-host.local']) {
      assert.ok(!reportText.includes(leak), `check leaked ${leak}`);
    }
    for (const client of CHECKOUT_CLIENTS) {
      const entries = get(get(get(report, 'clients'), client), 'entries');
      for (const name of ['whitespace', 'bare', 'ip']) {
        assert.equal(
          get(get(entries, name), 'command'),
          '<redacted-command>',
          `${client}/${name} was not redacted`,
        );
      }
    }

    const plan = mc.buildPlan(
      root,
      mapping,
      { tool: ['claude'] },
      { clients: ['claude'], machine: machine as unknown as Dict },
    );
    const planText = jsonDumps(plan);
    for (const leak of ['cmd-leak.local', 'cmd-host.local', '127.0.0.1', 'missing-host.local']) {
      assert.ok(!planText.includes(leak), `plan leaked ${leak}`);
    }
    const act = action(plan, 'tool', 'claude');
    assert.equal(get(get(act, 'entry'), 'command'), '<command_ref:TOOL_CMD>');
    assert.ok(
      (get(act, 'prerequisites') as string[]).some((note) =>
        note.includes('the configured executable does not resolve'),
      ),
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_command_ref_bare_host_arguments_are_redacted_and_apply_resolves', () => {
  const root = ensureApplyRoot();
  const cases: Array<[string, string[]]> = [
    ['arg-host.local', ['mcp-proxy', '--host', 'arg-host.local']],
    ['arg-flag.local', ['mcp-proxy', '--host=arg-flag.local']],
  ];
  cases.forEach(([host, command], index) => {
    const machine = structuredClone(APPLY_MACHINE) as Record<string, unknown>;
    machine.executables = new Set([...(machine.executables as Set<string>), 'mcp-proxy']);
    (machine.local_config_refs as Record<string, unknown>).LINT_MCP_COMMAND = {
      command,
    };
    const mapping = structuredClone(APPLY_MAPPING) as Record<string, Record<string, string>>;
    mapping.lint.claude = `lint-host-${index}`;
    const plan = rootPlan({ lint: { clients: ['claude'] } }, {
      mapping,
      machine: machine as unknown as Dict,
    });
    const act = action(plan, 'lint', 'claude');
    assert.equal(get(act, 'action'), 'add');
    assert.equal(get(act, 'command_ref'), 'LINT_MCP_COMMAND');
    assert.equal(get(get(act, 'entry'), 'command'), '<command_ref:LINT_MCP_COMMAND>');
    assert.equal(get(get(act, 'entry'), 'args'), undefined);
    assert.ok(!jsonDumps(plan).includes(host));
    confirm(plan);
    mc.apply(plan, undefined, { machine: machine as unknown as Dict });
    const written = readJson(join(root, '.mcp.json'));
    const servers = get(written, 'mcpServers');
    const writtenEntry = get(servers, `lint-host-${index}`);
    assert.equal(get(writtenEntry, 'command'), 'mcp-proxy');
    assert.deepEqual(toPlain(get(writtenEntry, 'args')), command.slice(1));
    assert.equal(get(get(act, 'entry'), 'command'), '<command_ref:LINT_MCP_COMMAND>');
    assert.ok(!jsonDumps(plan).includes(host));
  });

  const simple = rootPlan(['lint']);
  const simpleAct = action(simple, 'lint', 'claude');
  assert.equal(get(simpleAct, 'command_ref'), null);
  assert.equal(get(get(simpleAct, 'entry'), 'command'), 'lint-mcp');
  assert.deepEqual(toPlain(get(get(simpleAct, 'entry'), 'args')), ['--stdio']);
});

// --- AntigravityTests -------------------------------------------------------

test('test_antigravity_inspection_covers_shapes_redaction_and_notes', () => {
  const snapshot = mc.inspectProject(PROJECT, ['antigravity']);
  const ag = get(snapshot, 'antigravity');
  assert.equal(get(ag, 'path'), '.agents/mcp_config.json');
  assert.equal(get(ag, 'present'), true);
  assert.equal(get(ag, 'readable'), true);
  assert.ok(!has(ag, 'approvals'));
  const entries = get(ag, 'entries');

  // Remote serverUrl
  const memory = get(entries, 'memory');
  assert.equal(get(memory, 'transport'), 'remote');
  assert.equal(get(memory, 'inspection'), 'ok');
  assert.equal(get(memory, 'url'), 'https://<redacted-host>');
  assert.equal(get(get(memory, 'endpoint'), 'host'), null);
  assert.equal(get(get(memory, 'endpoint'), 'host_redacted'), true);
  assert.equal(get(get(memory, 'endpoint'), 'scheme'), 'https');
  assert.equal(get(get(memory, 'endpoint'), 'host_class'), 'public');
  assert.equal(get(get(memory, 'endpoint'), 'port'), null);
  assert.deepEqual(get(memory, 'notes'), []);

  // Remote url alias
  const alias = get(entries, 'docs_alias');
  assert.equal(get(alias, 'transport'), 'remote');
  assert.equal(get(alias, 'inspection'), 'ok');
  assert.equal(get(alias, 'url'), 'https://docs.example.test');
  assert.equal(get(get(alias, 'endpoint'), 'host'), 'docs.example.test');
  assert.equal(get(get(alias, 'endpoint'), 'host_redacted'), false);

  // Both serverUrl and url: serverUrl wins with a note
  const both = get(entries, 'both_urls');
  assert.equal(get(both, 'transport'), 'remote');
  assert.equal(get(both, 'inspection'), 'ok');
  assert.equal(get(both, 'url'), 'https://<redacted-host>');
  assert.equal(get(get(both, 'endpoint'), 'host'), null);
  assert.equal(get(get(both, 'endpoint'), 'host_redacted'), true);
  assert.ok(
    (get(both, 'notes') as string[]).some(
      (n) => n.includes('serverUrl') && n.includes('url'),
    ),
  );

  // httpUrl is unsupported
  const httpUrl = get(entries, 'legacy_http');
  assert.equal(get(httpUrl, 'inspection'), 'unsupported');
  assert.ok(
    (get(httpUrl, 'notes') as string[]).some((n) => n.includes('httpUrl')),
  );

  // Literal Authorization header: name only, no env_refs, literal note, redacted
  const tracker = get(entries, 'tracker');
  assert.equal(get(tracker, 'transport'), 'remote');
  assert.equal(get(tracker, 'inspection'), 'ok');
  assert.deepEqual(get(tracker, 'header_names'), ['Authorization']);
  assert.deepEqual(get(tracker, 'env_refs'), []);
  assert.ok(
    (get(tracker, 'notes') as string[]).some(
      (n) =>
        n.includes('literal header value(s) present: Authorization') &&
        n.includes('does not interpolate'),
    ),
  );

  // Reference-like header syntax is passed literally (not expanded) + oauth note
  const refLiteral = get(entries, 'ref_literal');
  assert.deepEqual(get(refLiteral, 'header_names'), ['Authorization']);
  assert.deepEqual(get(refLiteral, 'env_refs'), []);
  assert.ok(
    (get(refLiteral, 'notes') as string[]).some((n) =>
      n.includes('passes literally (not expanded)'),
    ),
  );
  assert.ok(
    (get(refLiteral, 'notes') as string[]).some(
      (n) => n.includes('oauth') && n.includes('owner decision'),
    ),
  );

  // Stdio entry with known extra keys, literal env values, and $VAR note
  const lint = get(entries, 'lint');
  assert.equal(get(lint, 'transport'), 'stdio');
  assert.equal(get(lint, 'inspection'), 'ok');
  assert.equal(get(lint, 'command'), 'lint-mcp');
  assert.equal(get(lint, 'args'), 1);
  assert.deepEqual(get(lint, 'env_names'), ['EXPAND_TEST', 'LINT_BACKEND_TOKEN']);
  assert.deepEqual(get(lint, 'env_refs'), []);
  assert.ok(
    !(get(lint, 'notes') as string[]).some((n) =>
      n.includes('unrecognized fields'),
    ),
  );
  assert.ok(
    (get(lint, 'notes') as string[]).some(
      (n) =>
        n.includes('EXPAND_TEST') &&
        n.includes('passes literally (not expanded)'),
    ),
  );

  // disabled: true sets enabled = false
  const disabled = get(entries, 'disabled_srv');
  assert.equal(get(disabled, 'enabled'), false);

  // Unrecognized fields are noted
  const extra = get(entries, 'extra_fields');
  assert.equal(get(extra, 'inspection'), 'ok');
  assert.ok(
    (get(extra, 'notes') as string[]).some((n) =>
      n.includes('unrecognized fields: mysteryField'),
    ),
  );

  // Secret sentinel never appears anywhere in emitted snapshot
  const json = jsonDumps(snapshot);
  assert.ok(!json.includes(SENTINEL));
  for (const value of strings(snapshot)) {
    assert.ok(!value.includes(SENTINEL));
  }
});

test('test_antigravity_assess_classifies_remote_auth_stdio_and_disabled', () => {
  const report = mc.assess(PROJECT, {
    clients: ['antigravity'],
    machine: {
      ...MACHINE,
      executables: new Set(['lint-mcp']),
    } as unknown as Dict,
    mapping: {
      'basic-memory': { antigravity: 'memory' },
      'docs-api': { antigravity: 'docs_alias' },
      'issue-tracker': { antigravity: 'tracker' },
      'local-lint': { antigravity: 'lint' },
      'docs-search': { antigravity: 'disabled_srv' },
    },
  });
  assert.equal(get(result(report, 'basic-memory', 'antigravity'), 'state'), 'satisfied');
  assert.equal(get(result(report, 'docs-api', 'antigravity'), 'state'), 'satisfied');
  assert.equal(
    get(result(report, 'issue-tracker', 'antigravity'), 'state'),
    'unsupported',
  );
  assert.ok(
    (
      get(result(report, 'issue-tracker', 'antigravity'), 'diagnostics') as string[]
    ).some((d) => d.includes('does not expand environment references')),
  );
  // PROJECT's lint entry carries EXPAND_TEST: "$MY_VAR" — policy (c) refuses
  // reuse when env values contain unexpanded reference syntax.
  assert.equal(
    get(result(report, 'local-lint', 'antigravity'), 'state'),
    'unsupported',
  );
  assert.ok(
    (
      get(result(report, 'local-lint', 'antigravity'), 'diagnostics') as string[]
    ).some(
      (d) =>
        d.includes('EXPAND_TEST') &&
        d.includes('MY_VAR') &&
        d.includes('does not expand environment references'),
    ),
  );
  assert.equal(
    get(result(report, 'docs-search', 'antigravity'), 'state'),
    'conflict',
  );
  assert.deepEqual(get(report, 'prerequisites'), []);
  const reportJson = jsonDumps(report);
  assert.ok(!reportJson.includes(SENTINEL));
  assert.ok(!reportJson.includes('$MY_VAR'));
});

test('test_antigravity_plan_and_apply_stdio_oauth_unsupported_reenable_and_preserve', () => {
  const root = ensureApplyRoot();
  const mapping = {
    memory: { antigravity: 'mem' },
    tracker: { antigravity: 'tracker' },
    lint: { antigravity: 'lint' },
    blocked: { antigravity: 'blocked' },
    moved: { antigravity: 'moved' },
    'oauth-docs': { antigravity: 'oauth-docs' },
  };
  const plan = mc.buildPlan(
    root,
    mapping,
    ['memory', 'tracker', 'lint', 'blocked', 'moved', 'oauth-docs'],
    {
      clients: ['antigravity'],
      machine: APPLY_MACHINE as unknown as Dict,
    },
  );
  assert.deepEqual(get(plan, 'prerequisites'), []);
  assert.deepEqual(
    keysOf(get(plan, 'files')),
    ['.agents/mcp_config.json'],
  );

  // Existing no-auth remote reuses cleanly
  assert.equal(get(action(plan, 'memory', 'antigravity'), 'action'), 'reuse');

  // Remote api-key is unsupported: no entry, no headers
  const trackerAct = action(plan, 'tracker', 'antigravity');
  assert.equal(get(trackerAct, 'action'), 'unsupported');
  assert.equal(get(trackerAct, 'entry'), null);
  assert.ok(
    (get(trackerAct, 'diagnostics') as string[]).some(
      (d) =>
        d.includes('does not expand environment references') &&
        d.includes('1.5.18'),
    ),
  );

  // Stdio service: command + args only, NO env written, credential is a prerequisite
  const lintAct = action(plan, 'lint', 'antigravity');
  assert.equal(get(lintAct, 'action'), 'add');
  assert.deepEqual(toPlain(get(lintAct, 'entry')), {
    command: 'lint-mcp',
    args: ['--stdio'],
  });
  assert.ok(!has(get(lintAct, 'entry'), 'env'));
  assert.ok(
    (get(lintAct, 'prerequisites') as string[]).some(
      (p) =>
        p.includes('LINT_BACKEND_TOKEN') &&
        p.includes('environment Antigravity launches with'),
    ),
  );

  // Remote OAuth: serverUrl only, interactive prerequisite
  const oauthAct = action(plan, 'oauth-docs', 'antigravity');
  assert.equal(get(oauthAct, 'action'), 'add');
  assert.deepEqual(toPlain(get(oauthAct, 'entry')), {
    serverUrl: 'https://oauth.example.test/mcp',
  });
  assert.ok(
    (get(oauthAct, 'prerequisites') as string[]).some((p) =>
      p.includes('interactive'),
    ),
  );

  // Disabled & moved entries are conflicts
  assert.equal(
    get(action(plan, 'blocked', 'antigravity'), 'action'),
    'conflict-needs-resolution',
  );
  assert.equal(
    get(action(plan, 'moved', 'antigravity'), 'action'),
    'conflict-needs-resolution',
  );

  // Plan is redacted
  assert.ok(!jsonDumps(plan).includes(SENTINEL));

  // Confirm with reenable + replace and apply
  confirm(plan, {
    'blocked antigravity': { kind: 'reenable' },
    'moved antigravity': { kind: 'replace' },
  });
  const outcome = mc.apply(plan);
  assert.deepEqual(get(outcome, 'files_written'), ['.agents/mcp_config.json']);

  const configPath = join(root, '.agents', 'mcp_config.json');
  const written = readJson(configPath);
  const servers = get(written, 'mcpServers');

  // Top-level keys and unrelated mcpServers entry are preserved
  assert.equal(get(written, 'ownerNote'), 'preserve-me');
  assert.deepEqual(toPlain(get(servers, 'unrelated')), {
    command: 'secret-runner',
    args: ['--api-key', SENTINEL],
    env: { API_KEY: SENTINEL },
  });
  assert.deepEqual(toPlain(get(servers, 'mem')), {
    serverUrl: 'https://memory.example.test/mcp',
  });
  // Reenabled: disabled key removed, serverUrl preserved
  assert.deepEqual(toPlain(get(servers, 'blocked')), {
    serverUrl: 'https://blocked.example.test/mcp',
  });
  // Replaced: moved endpoint updated
  assert.deepEqual(toPlain(get(servers, 'moved')), {
    serverUrl: 'https://moved.example.test/mcp',
  });
  // Added stdio & oauth; unsupported tracker NOT written
  assert.deepEqual(toPlain(get(servers, 'lint')), {
    command: 'lint-mcp',
    args: ['--stdio'],
  });
  assert.deepEqual(toPlain(get(servers, 'oauth-docs')), {
    serverUrl: 'https://oauth.example.test/mcp',
  });
  assert.ok(!has(servers, 'tracker'));

  // Double-apply is a verified no-op
  const afterFirst = readFileSync(configPath, 'utf8');
  const second = mc.apply(plan);
  assert.deepEqual(get(second, 'files_written'), []);
  assert.equal(readFileSync(configPath, 'utf8'), afterFirst);

  // Post-apply assess: oauth-docs and lint (no env) are auth-unverified, not conflict
  const postReport = mc.assess(root, {
    clients: ['antigravity'],
    machine: APPLY_MACHINE as unknown as Dict,
    mapping,
  });
  assert.equal(
    get(result(postReport, 'oauth-docs', 'antigravity'), 'state'),
    'auth-unverified',
  );
  assert.equal(
    get(result(postReport, 'lint', 'antigravity'), 'state'),
    'auth-unverified',
  );
  assert.equal(
    get(result(postReport, 'blocked', 'antigravity'), 'state'),
    'satisfied',
  );
  assert.equal(
    get(result(postReport, 'tracker', 'antigravity'), 'state'),
    'unsupported',
  );

  // Re-planning lint after apply reuses it with inherited-env prerequisite
  const replan = mc.buildPlan(root, mapping, ['lint'], {
    clients: ['antigravity'],
    machine: APPLY_MACHINE as unknown as Dict,
  });
  const reusedLint = action(replan, 'lint', 'antigravity');
  assert.equal(get(reusedLint, 'action'), 'reuse');
  assert.ok(
    (get(reusedLint, 'prerequisites') as string[]).some((p) =>
      p.includes('LINT_BACKEND_TOKEN'),
    ),
  );
});

test('test_antigravity_bare_project_adds_remote_no_auth_and_creates_agents_dir', () => {
  const temp = makeTemp();
  try {
    const bare = join(temp, 'bare');
    cpSync(APPLY_BARE, bare, { recursive: true });
    // Add a remote no-auth service to the bare copy's manifest
    const manifestPath = join(bare, '.agents', 'mcp-requirements.json');
    const manifest = readJsonText(readFileSync(manifestPath, 'utf8'));
    (manifest['services'] as Record<string, unknown>[]).push({
      id: 'public-docs',
      purpose: 'Public remote documentation server without auth.',
      required: false,
      workflows: ['*'],
      guidance: ['docs/guide.md'],
      connection: {
        type: 'remote',
        url: 'https://docs.example.test/mcp',
      },
      verification: {
        description: 'Read-only docs search.',
        read_only: true,
      },
    });
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const plan = confirm(
      mc.buildPlan(
        bare,
        {
          'public-docs': { antigravity: 'docs' },
          tracker: { antigravity: 'tracker' },
        },
        ['public-docs', 'tracker'],
        {
          clients: ['antigravity'],
          machine: APPLY_MACHINE as unknown as Dict,
        },
      ),
    );
    assert.equal(
      get(action(plan, 'public-docs', 'antigravity'), 'action'),
      'add',
    );
    assert.deepEqual(
      toPlain(get(action(plan, 'public-docs', 'antigravity'), 'entry')),
      { serverUrl: 'https://docs.example.test/mcp' },
    );
    assert.equal(
      get(action(plan, 'tracker', 'antigravity'), 'action'),
      'unsupported',
    );
    // Remove .agents before apply to verify apply creates .agents/ if missing
    rmSync(join(bare, '.agents'), { recursive: true, force: true });
    const outcome = mc.apply(plan);
    assert.deepEqual(get(outcome, 'files_written'), ['.agents/mcp_config.json']);
    const written = readJson(join(bare, '.agents', 'mcp_config.json'));
    assert.deepEqual(toPlain(get(get(written, 'mcpServers'), 'docs')), {
      serverUrl: 'https://docs.example.test/mcp',
    });
    assert.ok(!has(get(written, 'mcpServers'), 'tracker'));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_antigravity_source_literal_header_never_yields_bearer_ref', () => {
  const plan = mc.buildPlan(
    PROJECT,
    { 'docs-api': { claude: 'from-ag', antigravity: 'ref_literal' } },
    {
      'docs-api': {
        clients: ['claude', 'antigravity'],
        source: { client: 'antigravity', registration: 'ref_literal' },
      },
    },
    {
      clients: ['claude', 'antigravity'],
      machine: MACHINE as unknown as Dict,
    },
  );
  const claudeAct = action(plan, 'docs-api', 'claude');
  assert.equal(get(claudeAct, 'action'), 'add');
  assert.deepEqual(toPlain(get(claudeAct, 'entry')), {
    type: 'http',
    url: '<source_ref:antigravity/ref_literal>',
  });
  assert.deepEqual(toPlain(get(claudeAct, 'source_ref')), {
    client: 'antigravity',
    registration: 'ref_literal',
  });
  assert.ok(
    (get(claudeAct, 'untranslated') as string[]).some((item) =>
      item.includes('Authorization'),
    ),
  );
  assert.ok(!jsonDumps(get(claudeAct, 'entry')).includes('TRACKER_API_TOKEN'));
});

test('test_antigravity_cli_check_and_opt_in_default', () => {
  const [code, out, err] = runCli([
    'check',
    '--root',
    PROJECT,
    '--clients',
    'antigravity',
    '--no-inventory',
  ]);
  assert.equal(code, 0, err);
  assert.ok(!out.includes(SENTINEL));
  const report = readJsonText(out);
  assert.deepEqual(Object.keys(report['clients'] as Record<string, unknown>), [
    'antigravity',
  ]);

  // Isolated project copy + HOME/XDG/PATH so default installed-harness resolution is deterministic
  const temp = makeTemp();
  try {
    const projectCopy = join(temp, 'project');
    cpSync(PROJECT, projectCopy, { recursive: true });
    rmSync(join(projectCopy, '.agents', 'mcp_config.json'), { force: true });
    const home = join(temp, 'home');
    const xdg = join(temp, 'xdg');
    const bin = join(temp, 'bin');
    mkdirSync(home, { recursive: true });
    mkdirSync(xdg, { recursive: true });
    mkdirSync(bin, { recursive: true });
    const runIsolated = (extraArgs: string[] = []) =>
      spawnSync(
        process.execPath,
        [SCRIPT, 'check', '--root', projectCopy, '--no-inventory', ...extraArgs],
        {
          encoding: 'utf8',
          env: { HOME: home, XDG_CONFIG_HOME: xdg, PATH: bin },
        },
      );

    // Without Antigravity installed, default excludes it with a clear reason
    const absent = runIsolated();
    assert.equal(absent.status, 0, absent.stderr);
    const absentReport = readJsonText(absent.stdout);
    assert.deepEqual(
      Object.keys(absentReport['clients'] as Record<string, unknown>),
      ['claude', 'codex', 'opencode'],
    );
    const absentHarnesses = absentReport['harnesses'] as Array<Record<string, unknown>>;
    const absentAgy = absentHarnesses.find((h) => h['id'] === 'antigravity');
    assert.equal(absentAgy?.['status'], 'excluded');
    assert.match(String(absentAgy?.['reason']), /not installed/);

    // Once Antigravity is installed, default includes it alongside claude/codex/opencode
    const agyBin = join(bin, 'agy');
    writeFileSync(agyBin, '#!/bin/sh\nexit 0\n');
    chmodSync(agyBin, 0o755);
    const present = runIsolated();
    assert.equal(present.status, 0, present.stderr);
    const presentReport = readJsonText(present.stdout);
    assert.deepEqual(
      Object.keys(presentReport['clients'] as Record<string, unknown>),
      ['claude', 'codex', 'opencode', 'antigravity'],
    );
    const presentHarnesses = presentReport['harnesses'] as Array<Record<string, unknown>>;
    const presentAgy = presentHarnesses.find((h) => h['id'] === 'antigravity');
    assert.equal(presentAgy?.['status'], 'included');
    assert.equal(presentAgy?.['reason'], null);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_antigravity_stdio_unexpanded_refs_refused_redacted', () => {
  const cases: Array<{
    label: string;
    command: string[];
    position: string;
    varName: string;
    forbidden: string[];
  }> = [
    {
      label: 'braced ${NAME} in arg',
      command: ['lint-mcp', '--endpoint', '${LINT_BACKEND_TOKEN}'],
      position: '2',
      varName: 'LINT_BACKEND_TOKEN',
      forbidden: ['${LINT_BACKEND_TOKEN}'],
    },
    {
      label: 'bare $NAME embedded with secret in arg',
      command: ['lint-mcp', `--endpoint=https://${SENTINEL}/$LINT_BACKEND_TOKEN`],
      position: '1',
      varName: 'LINT_BACKEND_TOKEN',
      forbidden: [SENTINEL, '$LINT_BACKEND_TOKEN', '--endpoint='],
    },
    {
      label: 'opencode {env:NAME} in arg',
      command: ['lint-mcp', '--header', 'X-Auth: {env:LINT_BACKEND_TOKEN}'],
      position: '2',
      varName: 'LINT_BACKEND_TOKEN',
      forbidden: ['{env:LINT_BACKEND_TOKEN}', 'X-Auth:'],
    },
    {
      label: 'reference in command itself (position 0)',
      command: ['${BIN_DIR}/lint-mcp', '--stdio'],
      position: '0',
      varName: 'BIN_DIR',
      forbidden: ['${BIN_DIR}/lint-mcp'],
    },
  ];

  const root = ensureApplyRoot();
  for (const tc of cases) {
    const machine = {
      ...APPLY_MACHINE,
      local_config_refs: {
        ...APPLY_MACHINE.local_config_refs,
        LINT_MCP_COMMAND: { command: tc.command },
      },
    } as unknown as Dict;
    const plan = mc.buildPlan(
      root,
      { lint: { antigravity: 'lint' } },
      ['lint'],
      { clients: ['antigravity'], machine },
    );
    const act = action(plan, 'lint', 'antigravity');
    assert.equal(get(act, 'action'), 'unsupported', tc.label);
    assert.equal(get(act, 'entry'), null, tc.label);
    const diags = get(act, 'diagnostics') as string[];
    assert.ok(
      diags.some(
        (d) =>
          d.includes(`position ${tc.position}`) &&
          d.includes(tc.varName) &&
          d.includes('does not expand environment references') &&
          d.includes('passed literally'),
      ),
      `${tc.label}: unexpected diagnostics ${JSON.stringify(diags)}`,
    );
    const serialized = jsonDumps(plan);
    for (const bad of tc.forbidden) {
      assert.ok(
        !serialized.includes(bad),
        `${tc.label}: leaked ${bad} in plan`,
      );
    }
    const outcome = mc.apply(confirm(plan));
    assert.deepEqual(get(outcome, 'files_written'), [], tc.label);
  }

  // Non-antigravity clients keep existing behavior for the same command
  const claudePlan = mc.buildPlan(
    root,
    { lint: { claude: 'lint' } },
    ['lint'],
    {
      clients: ['claude'],
      machine: {
        ...APPLY_MACHINE,
        local_config_refs: {
          ...APPLY_MACHINE.local_config_refs,
          LINT_MCP_COMMAND: {
            command: ['lint-mcp', '--endpoint', '${LINT_BACKEND_TOKEN}'],
          },
        },
      } as unknown as Dict,
    },
  );
  assert.equal(get(action(claudePlan, 'lint', 'claude'), 'action'), 'add');
});

test('test_antigravity_existing_remote_auth_matching_and_disabled_unsupported', () => {
  const temp = makeTemp();
  try {
    // 1. Existing matching registration (PROJECT fixture: issue-tracker -> tracker)
    const matchingRoot = join(temp, 'matching');
    cpSync(PROJECT, matchingRoot, { recursive: true });
    const matchingConfigPath = join(matchingRoot, '.agents', 'mcp_config.json');
    const matchingBefore = readFileSync(matchingConfigPath, 'utf8');

    const matchingReport = mc.assess(matchingRoot, {
      clients: ['antigravity'],
      machine: MACHINE as unknown as Dict,
      mapping: { 'issue-tracker': { antigravity: 'tracker' } },
    });
    assert.equal(
      get(result(matchingReport, 'issue-tracker', 'antigravity'), 'state'),
      'unsupported',
    );

    const matchingPlan = mc.buildPlan(
      matchingRoot,
      { 'issue-tracker': { antigravity: 'tracker' } },
      ['issue-tracker'],
      { clients: ['antigravity'], machine: MACHINE as unknown as Dict },
    );
    const matchingAct = action(matchingPlan, 'issue-tracker', 'antigravity');
    assert.equal(get(matchingAct, 'action'), 'unsupported');
    assert.equal(get(matchingAct, 'entry'), null);
    assert.equal(get(matchingAct, 'resolution'), null);
    assert.ok(
      (get(matchingAct, 'diagnostics') as string[]).some((d) =>
        d.includes('does not expand environment references'),
      ),
    );
    assert.deepEqual(keysOf(get(matchingPlan, 'files')), []);
    assert.ok(!jsonDumps(matchingPlan).includes(SENTINEL));

    // Confirm without recording any resolution; apply must succeed as a no-op
    const matchingOutcome = mc.apply(confirm(matchingPlan));
    assert.deepEqual(get(matchingOutcome, 'files_written'), []);
    assert.equal(readFileSync(matchingConfigPath, 'utf8'), matchingBefore);

    // 2. Existing disabled registration of an authenticated remote service
    const disabledRoot = join(temp, 'disabled');
    cpSync(PROJECT, disabledRoot, { recursive: true });
    const disabledConfigPath = join(disabledRoot, '.agents', 'mcp_config.json');
    const disabledDoc = readJsonText(readFileSync(disabledConfigPath, 'utf8'));
    (
      (disabledDoc['mcpServers'] as Record<string, Record<string, unknown>>)[
        'tracker'
      ]
    )['disabled'] = true;
    writeFileSync(
      disabledConfigPath,
      `${JSON.stringify(disabledDoc, null, 2)}\n`,
    );
    const disabledBefore = readFileSync(disabledConfigPath, 'utf8');

    const disabledMappedReport = mc.assess(disabledRoot, {
      clients: ['antigravity'],
      machine: MACHINE as unknown as Dict,
      mapping: { 'issue-tracker': { antigravity: 'tracker' } },
    });
    assert.equal(
      get(
        result(disabledMappedReport, 'issue-tracker', 'antigravity'),
        'state',
      ),
      'unsupported',
    );

    const disabledUnmappedReport = mc.assess(disabledRoot, {
      clients: ['antigravity'],
      machine: MACHINE as unknown as Dict,
    });
    assert.equal(
      get(
        result(disabledUnmappedReport, 'issue-tracker', 'antigravity'),
        'state',
      ),
      'unsupported',
    );

    const disabledPlan = mc.buildPlan(
      disabledRoot,
      { 'issue-tracker': { antigravity: 'tracker' } },
      ['issue-tracker'],
      { clients: ['antigravity'], machine: MACHINE as unknown as Dict },
    );
    const disabledAct = action(disabledPlan, 'issue-tracker', 'antigravity');
    assert.equal(get(disabledAct, 'action'), 'unsupported');
    assert.equal(get(disabledAct, 'entry'), null);
    assert.equal(get(disabledAct, 'resolution'), null);
    assert.ok(
      (get(disabledAct, 'diagnostics') as string[]).some((d) =>
        d.includes('does not expand environment references'),
      ),
    );
    assert.deepEqual(keysOf(get(disabledPlan, 'files')), []);
    assert.ok(!jsonDumps(disabledPlan).includes(SENTINEL));

    // Confirm without recording any resolution; apply must succeed as a no-op
    const disabledOutcome = mc.apply(confirm(disabledPlan));
    assert.deepEqual(get(disabledOutcome, 'files_written'), []);
    assert.equal(readFileSync(disabledConfigPath, 'utf8'), disabledBefore);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_antigravity_credential_flag_with_ref_and_sentinel_fully_redacted', () => {
  const root = ensureApplyRoot();
  const combinedArg = `--api-\${TOKEN}-${SENTINEL}=other`;
  const machine = {
    ...APPLY_MACHINE,
    local_config_refs: {
      ...APPLY_MACHINE.local_config_refs,
      LINT_MCP_COMMAND: {
        command: ['lint-mcp', combinedArg],
      },
    },
  } as unknown as Dict;

  const report = mc.assess(root, {
    clients: ['antigravity'],
    machine,
    mapping: { lint: { antigravity: 'lint' } },
  });
  const res = result(report, 'lint', 'antigravity');
  assert.equal(get(res, 'state'), 'unsupported');
  const checkSerialized = jsonDumps(report);
  assert.ok(!checkSerialized.includes(SENTINEL));
  assert.ok(!checkSerialized.includes('${'));
  assert.ok(!checkSerialized.includes('--api-'));

  const plan = mc.buildPlan(
    root,
    { lint: { antigravity: 'lint' } },
    ['lint'],
    { clients: ['antigravity'], machine },
  );
  const act = action(plan, 'lint', 'antigravity');
  assert.equal(get(act, 'action'), 'unsupported');
  assert.equal(get(act, 'entry'), null);
  const diags = get(act, 'diagnostics') as string[];
  assert.ok(
    diags.some((d) => d.includes('position 1') && d.includes('TOKEN')),
    `expected position/var-name diagnostic, got ${JSON.stringify(diags)}`,
  );
  assert.ok(
    diags.some(
      (d) => d.includes('position 1') && d.includes('looks credential-bearing'),
    ),
    `expected redacted credential-flag diagnostic, got ${JSON.stringify(diags)}`,
  );
  const planSerialized = jsonDumps(plan);
  assert.ok(!planSerialized.includes(SENTINEL));
  assert.ok(!planSerialized.includes('${'));
  assert.ok(!planSerialized.includes('--api-'));
  assert.deepEqual(keysOf(get(plan, 'files')), []);
  const outcome = mc.apply(confirm(plan));
  assert.deepEqual(get(outcome, 'files_written'), []);

  // Credential-looking flag without reference syntax is also redacted on Antigravity
  const flagOnlyMachine = {
    ...APPLY_MACHINE,
    local_config_refs: {
      ...APPLY_MACHINE.local_config_refs,
      LINT_MCP_COMMAND: {
        command: ['lint-mcp', `--api-key=${SENTINEL}`],
      },
    },
  } as unknown as Dict;
  const flagOnlyPlan = mc.buildPlan(
    root,
    { lint: { antigravity: 'lint' } },
    ['lint'],
    { clients: ['antigravity'], machine: flagOnlyMachine },
  );
  const flagOnlyAct = action(flagOnlyPlan, 'lint', 'antigravity');
  assert.equal(get(flagOnlyAct, 'action'), 'unsupported');
  assert.equal(get(flagOnlyAct, 'entry'), null);
  const flagOnlySerialized = jsonDumps(flagOnlyPlan);
  assert.ok(!flagOnlySerialized.includes('--api-key'));
  assert.ok(!flagOnlySerialized.includes(SENTINEL));

  // Non-antigravity client keeps existing credentialArgs diagnostic wording
  const claudeFlagPlan = mc.buildPlan(
    root,
    { lint: { claude: 'lint' } },
    ['lint'],
    { clients: ['claude'], machine: flagOnlyMachine },
  );
  const claudeFlagAct = action(claudeFlagPlan, 'lint', 'claude');
  assert.equal(get(claudeFlagAct, 'action'), 'unsupported');
  assert.ok(
    (get(claudeFlagAct, 'diagnostics') as string[]).some((d) =>
      d.includes('argument --api-key looks credential-bearing'),
    ),
  );
});

test('test_antigravity_unsafe_remote_urls_refused_machine_local_and_source', () => {
  const temp = makeTemp();
  try {
    // 1. Machine-local endpoints carrying secrets or reference syntax
    const bareRoot = join(temp, 'machine-local');
    cpSync(APPLY_PROJECT, bareRoot, { recursive: true });
    const configPath = join(bareRoot, '.agents', 'mcp_config.json');
    const doc = readJsonText(readFileSync(configPath, 'utf8'));
    delete (doc['mcpServers'] as Record<string, unknown>)['mem'];
    writeFileSync(configPath, `${JSON.stringify(doc, null, 2)}\n`);
    const before = readFileSync(configPath, 'utf8');

    const urlCases: Array<{
      label: string;
      url: string;
      expectFrag: string;
      forbidden: string[];
    }> = [
      {
        label: 'query string token',
        url: `https://memory.example.test/mcp?token=${SENTINEL}`,
        expectFrag: 'query string',
        forbidden: [SENTINEL, '?token=', 'https://memory.example.test/mcp?'],
      },
      {
        label: 'braced env ref in path',
        url: 'https://memory.example.test/${TOKEN}',
        expectFrag: 'TOKEN',
        forbidden: ['${TOKEN}', '${', 'https://memory.example.test/'],
      },
      {
        label: 'bare env ref in path',
        url: 'https://memory.example.test/$TOKEN',
        expectFrag: 'TOKEN',
        forbidden: ['$TOKEN', 'https://memory.example.test/'],
      },
      {
        label: 'opencode env ref in path',
        url: 'https://memory.example.test/{env:TOKEN}',
        expectFrag: 'TOKEN',
        forbidden: ['{env:TOKEN}', 'https://memory.example.test/'],
      },
      {
        label: 'userinfo credentials',
        url: `https://user:${SENTINEL}@memory.example.test/mcp`,
        expectFrag: 'userinfo',
        forbidden: [SENTINEL, 'user:', 'memory.example.test/mcp'],
      },
      {
        label: 'fragment token',
        url: `https://memory.example.test/mcp#token=${SENTINEL}`,
        expectFrag: 'fragment',
        forbidden: [SENTINEL, '#token=', 'memory.example.test/mcp#'],
      },
    ];

    for (const tc of urlCases) {
      const machine = {
        ...APPLY_MACHINE,
        local_config_refs: {
          ...APPLY_MACHINE.local_config_refs,
          'machine-local memory profile': { endpoint: tc.url },
        },
      } as unknown as Dict;

      const report = mc.assess(bareRoot, {
        clients: ['antigravity'],
        machine,
        mapping: { memory: { antigravity: 'mem' } },
      });
      assert.equal(
        get(result(report, 'memory', 'antigravity'), 'state'),
        'unsupported',
        `check ${tc.label}`,
      );
      const checkJson = jsonDumps(report);
      for (const bad of tc.forbidden) {
        assert.ok(
          !checkJson.includes(bad),
          `check ${tc.label}: leaked ${bad}`,
        );
      }

      const plan = mc.buildPlan(
        bareRoot,
        { memory: { antigravity: 'mem' } },
        ['memory'],
        { clients: ['antigravity'], machine },
      );
      const act = action(plan, 'memory', 'antigravity');
      assert.equal(get(act, 'action'), 'unsupported', `plan ${tc.label}`);
      assert.equal(get(act, 'entry'), null, `plan ${tc.label}`);
      assert.deepEqual(keysOf(get(plan, 'files')), [], `plan ${tc.label}`);
      assert.ok(
        (get(act, 'diagnostics') as string[]).some((d) =>
          d.includes(tc.expectFrag),
        ),
        `plan ${tc.label}: unexpected diagnostics ${JSON.stringify(get(act, 'diagnostics'))}`,
      );
      const planJson = jsonDumps(plan);
      for (const bad of tc.forbidden) {
        assert.ok(
          !planJson.includes(bad),
          `plan ${tc.label}: leaked ${bad}`,
        );
      }
      const outcome = mc.apply(confirm(plan));
      assert.deepEqual(get(outcome, 'files_written'), [], `apply ${tc.label}`);
      assert.equal(readFileSync(configPath, 'utf8'), before);
    }

    // 2. Selected-source endpoint from another client (claude) carrying a secret or ref
    const sourceCases: Array<{
      label: string;
      claudeUrl: string;
      forbidden: string[];
    }> = [
      {
        label: 'claude source with query-string secret',
        claudeUrl: `https://memory.example.test/mcp?token=${SENTINEL}`,
        forbidden: [SENTINEL, '?token='],
      },
      {
        label: 'claude source with env ref in URL',
        claudeUrl: 'https://memory.example.test/${SOURCE_TOKEN}',
        forbidden: ['${SOURCE_TOKEN}', '${'],
      },
    ];

    for (const sc of sourceCases) {
      const srcRoot = join(temp, sc.label.replaceAll(' ', '_'));
      cpSync(APPLY_PROJECT, srcRoot, { recursive: true });
      const agPath = join(srcRoot, '.agents', 'mcp_config.json');
      const agDoc = readJsonText(readFileSync(agPath, 'utf8'));
      delete (agDoc['mcpServers'] as Record<string, unknown>)['mem'];
      writeFileSync(agPath, `${JSON.stringify(agDoc, null, 2)}\n`);
      const agBefore = readFileSync(agPath, 'utf8');

      const claudePath = join(srcRoot, '.mcp.json');
      const claudeDoc = readJsonText(readFileSync(claudePath, 'utf8'));
      (claudeDoc['mcpServers'] as Record<string, unknown>)['secret_mem'] = {
        type: 'http',
        url: sc.claudeUrl,
      };
      writeFileSync(claudePath, `${JSON.stringify(claudeDoc, null, 2)}\n`);

      const plan = mc.buildPlan(
        srcRoot,
        { memory: { antigravity: 'mem' } },
        {
          memory: {
            clients: ['antigravity'],
            source: { client: 'claude', registration: 'secret_mem' },
          },
        },
        {
          clients: ['claude', 'antigravity'],
          machine: APPLY_MACHINE as unknown as Dict,
        },
      );
      const act = action(plan, 'memory', 'antigravity');
      assert.equal(get(act, 'action'), 'unsupported', sc.label);
      assert.equal(get(act, 'entry'), null, sc.label);
      assert.deepEqual(keysOf(get(plan, 'files')), [], sc.label);
      const serialized = jsonDumps(plan);
      for (const bad of sc.forbidden) {
        assert.ok(!serialized.includes(bad), `${sc.label}: leaked ${bad}`);
      }
      const outcome = mc.apply(confirm(plan));
      assert.deepEqual(get(outcome, 'files_written'), [], sc.label);
      assert.equal(readFileSync(agPath, 'utf8'), agBefore);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_antigravity_existing_unsafe_entries_gated_and_handcrafted_apply_refused', () => {
  const temp = makeTemp();
  try {
    const sha256Of = (filePath: string): string =>
      `sha256:${createHash('sha256').update(readFileSync(filePath)).digest('hex')}`;

    // 1. Existing enabled matching stdio entry with a reference
    const enabledStdioRoot = join(temp, 'enabled-stdio');
    cpSync(APPLY_PROJECT, enabledStdioRoot, { recursive: true });
    const enabledStdioPath = join(
      enabledStdioRoot,
      '.agents',
      'mcp_config.json',
    );
    const enabledStdioDoc = readJsonText(readFileSync(enabledStdioPath, 'utf8'));
    (enabledStdioDoc['mcpServers'] as Record<string, unknown>)['lint'] = {
      command: 'lint-mcp',
      args: ['--endpoint', '${LINT_BACKEND_TOKEN}'],
    };
    writeFileSync(
      enabledStdioPath,
      `${JSON.stringify(enabledStdioDoc, null, 2)}\n`,
    );
    const enabledStdioBefore = readFileSync(enabledStdioPath, 'utf8');
    const matchingStdioMachine = {
      ...APPLY_MACHINE,
      local_config_refs: {
        ...APPLY_MACHINE.local_config_refs,
        LINT_MCP_COMMAND: {
          command: ['lint-mcp', '--endpoint', '${LINT_BACKEND_TOKEN}'],
        },
      },
    } as unknown as Dict;

    const enabledStdioReport = mc.assess(enabledStdioRoot, {
      clients: ['antigravity'],
      machine: matchingStdioMachine,
      mapping: { lint: { antigravity: 'lint' } },
    });
    assert.equal(
      get(result(enabledStdioReport, 'lint', 'antigravity'), 'state'),
      'unsupported',
    );
    assert.ok(!jsonDumps(enabledStdioReport).includes('${'));

    const enabledStdioPlan = mc.buildPlan(
      enabledStdioRoot,
      { lint: { antigravity: 'lint' } },
      ['lint'],
      { clients: ['antigravity'], machine: matchingStdioMachine },
    );
    const enabledStdioAct = action(enabledStdioPlan, 'lint', 'antigravity');
    assert.equal(get(enabledStdioAct, 'action'), 'unsupported');
    assert.equal(get(enabledStdioAct, 'entry'), null);
    assert.equal(get(enabledStdioAct, 'resolution'), null);
    assert.deepEqual(keysOf(get(enabledStdioPlan, 'files')), []);
    assert.ok(!jsonDumps(enabledStdioPlan).includes('${'));
    assert.deepEqual(
      get(mc.apply(confirm(enabledStdioPlan)), 'files_written'),
      [],
    );
    assert.equal(readFileSync(enabledStdioPath, 'utf8'), enabledStdioBefore);

    // 2. Existing disabled stdio entry with a reference (even when machine command is safe!)
    const disabledStdioRoot = join(temp, 'disabled-stdio');
    cpSync(APPLY_PROJECT, disabledStdioRoot, { recursive: true });
    const disabledStdioPath = join(
      disabledStdioRoot,
      '.agents',
      'mcp_config.json',
    );
    const disabledStdioDoc = readJsonText(
      readFileSync(disabledStdioPath, 'utf8'),
    );
    (disabledStdioDoc['mcpServers'] as Record<string, unknown>)['lint'] = {
      command: 'lint-mcp',
      args: ['--endpoint', '${LINT_BACKEND_TOKEN}'],
      disabled: true,
    };
    writeFileSync(
      disabledStdioPath,
      `${JSON.stringify(disabledStdioDoc, null, 2)}\n`,
    );
    const disabledStdioBefore = readFileSync(disabledStdioPath, 'utf8');

    const disabledStdioReport = mc.assess(disabledStdioRoot, {
      clients: ['antigravity'],
      machine: APPLY_MACHINE as unknown as Dict,
      mapping: { lint: { antigravity: 'lint' } },
    });
    assert.equal(
      get(result(disabledStdioReport, 'lint', 'antigravity'), 'state'),
      'unsupported',
    );
    assert.ok(!jsonDumps(disabledStdioReport).includes('${'));

    const disabledStdioPlan = mc.buildPlan(
      disabledStdioRoot,
      { lint: { antigravity: 'lint' } },
      ['lint'],
      { clients: ['antigravity'], machine: APPLY_MACHINE as unknown as Dict },
    );
    const disabledStdioAct = action(disabledStdioPlan, 'lint', 'antigravity');
    assert.equal(get(disabledStdioAct, 'action'), 'unsupported');
    assert.equal(get(disabledStdioAct, 'entry'), null);
    assert.equal(get(disabledStdioAct, 'resolution'), null);
    assert.deepEqual(keysOf(get(disabledStdioPlan, 'files')), []);
    assert.ok(!jsonDumps(disabledStdioPlan).includes('${'));
    assert.deepEqual(
      get(mc.apply(confirm(disabledStdioPlan)), 'files_written'),
      [],
    );
    assert.equal(readFileSync(disabledStdioPath, 'utf8'), disabledStdioBefore);

    // 3. Existing remote entry with a query-string token (enabled and disabled)
    for (const isDisabled of [false, true]) {
      const remoteRoot = join(
        temp,
        isDisabled ? 'remote-query-disabled' : 'remote-query-enabled',
      );
      cpSync(APPLY_PROJECT, remoteRoot, { recursive: true });
      const remotePath = join(remoteRoot, '.agents', 'mcp_config.json');
      const remoteDoc = readJsonText(readFileSync(remotePath, 'utf8'));
      const entryObj: Record<string, unknown> = {
        serverUrl: `https://memory.example.test/mcp?token=${SENTINEL}`,
      };
      if (isDisabled) entryObj['disabled'] = true;
      (remoteDoc['mcpServers'] as Record<string, unknown>)['mem'] = entryObj;
      writeFileSync(remotePath, `${JSON.stringify(remoteDoc, null, 2)}\n`);
      const remoteBefore = readFileSync(remotePath, 'utf8');

      const remoteReport = mc.assess(remoteRoot, {
        clients: ['antigravity'],
        machine: APPLY_MACHINE as unknown as Dict,
        mapping: { memory: { antigravity: 'mem' } },
      });
      assert.equal(
        get(result(remoteReport, 'memory', 'antigravity'), 'state'),
        'unsupported',
      );
      const remoteReportJson = jsonDumps(remoteReport);
      assert.ok(!remoteReportJson.includes(SENTINEL));
      assert.ok(!remoteReportJson.includes('?token='));

      const remotePlan = mc.buildPlan(
        remoteRoot,
        { memory: { antigravity: 'mem' } },
        ['memory'],
        { clients: ['antigravity'], machine: APPLY_MACHINE as unknown as Dict },
      );
      const remoteAct = action(remotePlan, 'memory', 'antigravity');
      assert.equal(get(remoteAct, 'action'), 'unsupported');
      assert.equal(get(remoteAct, 'entry'), null);
      assert.equal(get(remoteAct, 'resolution'), null);
      assert.deepEqual(keysOf(get(remotePlan, 'files')), []);
      const remotePlanJson = jsonDumps(remotePlan);
      assert.ok(!remotePlanJson.includes(SENTINEL));
      assert.ok(!remotePlanJson.includes('?token='));
      assert.deepEqual(
        get(mc.apply(confirm(remotePlan)), 'files_written'),
        [],
      );
      assert.equal(readFileSync(remotePath, 'utf8'), remoteBefore);
    }

    // 4. Hand-crafted plan with 'reenable' resolution on unsafe entries is refused with zero writes
    const handcraftedCases: Array<{
      label: string;
      root: string;
      configPath: string;
      service: string;
      registration: string;
      forbidden: string[];
    }> = [
      {
        label: 'hand-crafted reenable on stdio ref entry',
        root: disabledStdioRoot,
        configPath: disabledStdioPath,
        service: 'lint',
        registration: 'lint',
        forbidden: ['${LINT_BACKEND_TOKEN}', '${'],
      },
      {
        label: 'hand-crafted reenable on remote query-token entry',
        root: join(temp, 'remote-query-disabled'),
        configPath: join(
          temp,
          'remote-query-disabled',
          '.agents',
          'mcp_config.json',
        ),
        service: 'memory',
        registration: 'mem',
        forbidden: [SENTINEL, '?token='],
      },
    ];

    for (const hc of handcraftedCases) {
      const before = readFileSync(hc.configPath, 'utf8');
      const craftedPlan: Dict = new Map<string, unknown>([
        ['kind', mc.PLAN_KIND],
        ['version', mc.PLAN_VERSION],
        ['root', hc.root],
        ['environment', 'apply-machine'],
        ['confirmed', true],
        ['selections', [hc.service]],
        ['clients', ['antigravity']],
        ['manifest', new Map([['present', true]])],
        [
          'files',
          new Map([
            [
              '.agents/mcp_config.json',
              new Map<string, unknown>([
                ['digest', sha256Of(hc.configPath)],
                ['present', true],
              ]),
            ],
          ]),
        ],
        [
          'actions',
          [
            new Map<string, unknown>([
              ['service', hc.service],
              ['client', 'antigravity'],
              ['registration', hc.registration],
              ['action', 'conflict-needs-resolution'],
              ['file', '.agents/mcp_config.json'],
              ['entry', null],
              ['approvals', []],
              ['untranslated', []],
              ['diagnostics', []],
              ['prerequisites', []],
              ['resolution', new Map([['kind', 'reenable']])],
              ['applied', false],
            ]),
          ],
        ],
        ['diagnostics', []],
        ['prerequisites', []],
      ]);

      assert.throws(
        () => mc.apply(craftedPlan),
        (err: unknown) => {
          assert.ok(err instanceof ValueError, hc.label);
          assert.match(err.message, /refusing to re-enable unsafe Antigravity/i);
          for (const bad of hc.forbidden) {
            assert.ok(
              !err.message.includes(bad),
              `${hc.label}: error leaked ${bad}`,
            );
          }
          return true;
        },
      );
      assert.equal(readFileSync(hc.configPath, 'utf8'), before, hc.label);
    }

    // 5. Hand-crafted plan with 'add' carrying an unsafe Antigravity entry is refused with zero writes
    const craftedAddBefore = readFileSync(disabledStdioPath, 'utf8');
    const craftedAddPlan: Dict = new Map<string, unknown>([
      ['kind', mc.PLAN_KIND],
      ['version', mc.PLAN_VERSION],
      ['root', disabledStdioRoot],
      ['environment', 'apply-machine'],
      ['confirmed', true],
      ['selections', ['oauth-docs']],
      ['clients', ['antigravity']],
      ['manifest', new Map([['present', true]])],
      [
        'files',
        new Map([
          [
            '.agents/mcp_config.json',
            new Map<string, unknown>([
              ['digest', sha256Of(disabledStdioPath)],
              ['present', true],
            ]),
          ],
        ]),
      ],
      [
        'actions',
        [
          new Map<string, unknown>([
            ['service', 'oauth-docs'],
            ['client', 'antigravity'],
            ['registration', 'oauth-docs'],
            ['action', 'add'],
            ['file', '.agents/mcp_config.json'],
            [
              'entry',
              new Map([
                [
                  'serverUrl',
                  `https://oauth.example.test/mcp?token=${SENTINEL}`,
                ],
              ]),
            ],
            ['approvals', []],
            ['untranslated', []],
            ['diagnostics', []],
            ['prerequisites', []],
            ['resolution', null],
            ['applied', false],
          ]),
        ],
      ],
      ['diagnostics', []],
      ['prerequisites', []],
    ]);
    assert.throws(
      () => mc.apply(craftedAddPlan),
      (err: unknown) => {
        assert.ok(err instanceof ValueError);
        assert.match(err.message, /refusing to write unsafe Antigravity/i);
        assert.ok(!err.message.includes(SENTINEL));
        assert.ok(!err.message.includes('?token='));
        return true;
      },
    );
    assert.equal(readFileSync(disabledStdioPath, 'utf8'), craftedAddBefore);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('test_antigravity_safety_policy_matrix', () => {
  const MATRIX_SENTINEL = 'MATRIX_SECRET_SENTINEL_DO_NOT_EMIT';
  const FIELDS = ['command', 'arg', 'env', 'url', 'header'] as const;
  const KINDS = ['braced', 'bare', 'opencode', 'secret', 'literal'] as const;
  const PATHS = [
    'new-add',
    'enabled-reuse',
    'disabled-reenable',
    'apply-add',
    'apply-replace',
    'apply-reenable',
  ] as const;

  type Field = (typeof FIELDS)[number];
  type Kind = (typeof KINDS)[number];
  type Path = (typeof PATHS)[number];

  interface Payload {
    value: string;
    forbidden: string[];
    expectedName?: string;
  }

  const payloadFor = (field: Field, kind: Kind): Payload => {
    if (field === 'command') {
      if (kind === 'braced') {
        return {
          value: '${BIN_DIR}/lint-mcp',
          forbidden: ['${BIN_DIR}', '${BIN_DIR}/lint-mcp'],
          expectedName: 'BIN_DIR',
        };
      }
      if (kind === 'bare') {
        return {
          value: '$BIN_DIR/lint-mcp',
          forbidden: ['$BIN_DIR', '$BIN_DIR/lint-mcp'],
          expectedName: 'BIN_DIR',
        };
      }
      if (kind === 'opencode') {
        return {
          value: '{env:BIN_DIR}/lint-mcp',
          forbidden: ['{env:BIN_DIR}', '{env:BIN_DIR}/lint-mcp'],
          expectedName: 'BIN_DIR',
        };
      }
      return {
        value: MATRIX_SENTINEL,
        forbidden: [MATRIX_SENTINEL],
      };
    }
    if (field === 'arg') {
      if (kind === 'braced') {
        return {
          value: '${LINT_BACKEND_TOKEN}',
          forbidden: ['${LINT_BACKEND_TOKEN}'],
          expectedName: 'LINT_BACKEND_TOKEN',
        };
      }
      if (kind === 'bare') {
        return {
          value: '$LINT_BACKEND_TOKEN',
          forbidden: ['$LINT_BACKEND_TOKEN'],
          expectedName: 'LINT_BACKEND_TOKEN',
        };
      }
      if (kind === 'opencode') {
        return {
          value: '{env:LINT_BACKEND_TOKEN}',
          forbidden: ['{env:LINT_BACKEND_TOKEN}'],
          expectedName: 'LINT_BACKEND_TOKEN',
        };
      }
      return {
        value: MATRIX_SENTINEL,
        forbidden: [MATRIX_SENTINEL],
      };
    }
    if (field === 'env') {
      if (kind === 'braced') {
        return {
          value: '${LINT_BACKEND_TOKEN}',
          forbidden: ['${LINT_BACKEND_TOKEN}'],
          expectedName: 'LINT_BACKEND_TOKEN',
        };
      }
      if (kind === 'bare') {
        return {
          value: '$LINT_BACKEND_TOKEN',
          forbidden: ['$LINT_BACKEND_TOKEN'],
          expectedName: 'LINT_BACKEND_TOKEN',
        };
      }
      if (kind === 'opencode') {
        return {
          value: '{env:LINT_BACKEND_TOKEN}',
          forbidden: ['{env:LINT_BACKEND_TOKEN}'],
          expectedName: 'LINT_BACKEND_TOKEN',
        };
      }
      if (kind === 'secret') {
        return {
          value: MATRIX_SENTINEL,
          forbidden: [MATRIX_SENTINEL],
          expectedName: 'LINT_BACKEND_TOKEN',
        };
      }
      return {
        value: 'literal-env-val-do-not-emit',
        forbidden: ['literal-env-val-do-not-emit'],
        expectedName: 'LINT_BACKEND_TOKEN',
      };
    }
    if (field === 'url') {
      if (kind === 'braced') {
        return {
          value: 'https://memory.example.test/${MEM_TOKEN}',
          forbidden: ['${MEM_TOKEN}', '${'],
          expectedName: 'MEM_TOKEN',
        };
      }
      if (kind === 'bare') {
        return {
          value: 'https://memory.example.test/$MEM_TOKEN',
          forbidden: ['$MEM_TOKEN'],
          expectedName: 'MEM_TOKEN',
        };
      }
      if (kind === 'opencode') {
        return {
          value: 'https://memory.example.test/{env:MEM_TOKEN}',
          forbidden: ['{env:MEM_TOKEN}'],
          expectedName: 'MEM_TOKEN',
        };
      }
      return {
        value: `https://${MATRIX_SENTINEL}.example.test/mcp`,
        forbidden: [MATRIX_SENTINEL, MATRIX_SENTINEL.toLowerCase()],
      };
    }
    // field === 'header'
    if (kind === 'braced') {
      return {
        value: 'Bearer ${CUSTOM_TOKEN}',
        forbidden: ['${CUSTOM_TOKEN}', '${'],
        expectedName: 'CUSTOM_TOKEN',
      };
    }
    if (kind === 'bare') {
      return {
        value: 'Bearer $CUSTOM_TOKEN',
        forbidden: ['$CUSTOM_TOKEN'],
        expectedName: 'CUSTOM_TOKEN',
      };
    }
    if (kind === 'opencode') {
      return {
        value: 'Bearer {env:CUSTOM_TOKEN}',
        forbidden: ['{env:CUSTOM_TOKEN}'],
        expectedName: 'CUSTOM_TOKEN',
      };
    }
    if (kind === 'secret') {
      return {
        value: MATRIX_SENTINEL,
        forbidden: [MATRIX_SENTINEL],
        expectedName: 'X-Custom-Header',
      };
    }
    return {
      value: 'literal-hdr-val-do-not-emit',
      forbidden: ['literal-hdr-val-do-not-emit'],
      expectedName: 'X-Custom-Header',
    };
  };

  const entryObjectFor = (
    field: Field,
    value: string,
    disabled = false,
  ): Record<string, unknown> => {
    const obj: Record<string, unknown> =
      field === 'command'
        ? { command: value, args: ['--stdio'] }
        : field === 'arg'
          ? { command: 'lint-mcp', args: [value] }
          : field === 'env'
            ? {
                command: 'lint-mcp',
                args: ['--stdio'],
                env: { LINT_BACKEND_TOKEN: value },
              }
            : field === 'url'
              ? { serverUrl: value }
              : {
                  serverUrl: 'https://memory.example.test/mcp',
                  headers: { 'X-Custom-Header': value },
                };
    if (disabled) obj['disabled'] = true;
    return obj;
  };

  const entryMapFor = (obj: Record<string, unknown>): Dict => {
    const out = new Map<string, unknown>();
    for (const [k, v] of Object.entries(obj)) {
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        out.set(k, new Map(Object.entries(v as Record<string, unknown>)));
      } else {
        out.set(k, v);
      }
    }
    return out;
  };

  const assertRedacted = (
    text: string,
    forbidden: string[],
    label: string,
  ): void => {
    for (const bad of [...forbidden, SENTINEL]) {
      assert.ok(!text.includes(bad), `${label}: leaked ${JSON.stringify(bad)}`);
    }
  };

  const sha256Of = (filePath: string): string =>
    `sha256:${createHash('sha256').update(readFileSync(filePath)).digest('hex')}`;

  const temp = makeTemp();
  let executedCount = 0;
  let skippedCount = 0;
  try {
    for (const field of FIELDS) {
      for (const kind of KINDS) {
        for (const path of PATHS) {
          const cellLabel = `${field} x ${kind} x ${path}`;

          // Skip: literal non-reference values are only applicable to env and
          // header fields (a plain non-reference command/arg/url is ordinary
          // valid config, not a literal credential/env/header case).
          if (
            kind === 'literal' &&
            (field === 'command' || field === 'arg' || field === 'url')
          ) {
            skippedCount += 1;
            continue;
          }

          // Skip: new-add with env value is impossible via buildPlan because
          // manifests/machine descriptors never supply env values and
          // Antigravity translation never writes an env block (covered by
          // apply-add and apply-replace).
          if (field === 'env' && path === 'new-add') {
            skippedCount += 1;
            continue;
          }

          executedCount += 1;
          const isStdio =
            field === 'command' || field === 'arg' || field === 'env';
          const serviceId = isStdio ? 'lint' : 'memory';
          const regName = isStdio ? 'lint' : 'mem';
          const payload = payloadFor(field, kind);

          const cellRoot = join(temp, `${field}_${kind}_${path}`);
          cpSync(APPLY_PROJECT, cellRoot, { recursive: true });
          const agPath = join(cellRoot, '.agents', 'mcp_config.json');
          const agDoc = readJsonText(readFileSync(agPath, 'utf8'));
          const servers = agDoc['mcpServers'] as Record<string, unknown>;
          delete servers[regName];

          const baseMachine = {
            ...APPLY_MACHINE,
            secret_values: new Set([MATRIX_SENTINEL, SENTINEL]),
            local_config_refs: {
              ...APPLY_MACHINE.local_config_refs,
            },
          };

          if (path === 'new-add') {
            writeFileSync(agPath, `${JSON.stringify(agDoc, null, 2)}\n`);
            const before = readFileSync(agPath, 'utf8');

            if (field === 'header') {
              // Exercise header on new-add via a selected Claude source entry
              // carrying the header value.
              const claudePath = join(cellRoot, '.mcp.json');
              const claudeDoc = readJsonText(readFileSync(claudePath, 'utf8'));
              (claudeDoc['mcpServers'] as Record<string, unknown>)['src_mem'] =
                {
                  type: 'http',
                  url: 'https://memory.example.test/mcp',
                  headers: { 'X-Custom-Header': payload.value },
                };
              writeFileSync(
                claudePath,
                `${JSON.stringify(claudeDoc, null, 2)}\n`,
              );

              const plan = mc.buildPlan(
                cellRoot,
                { [serviceId]: { antigravity: regName } },
                {
                  [serviceId]: {
                    clients: ['antigravity'],
                    source: { client: 'claude', registration: 'src_mem' },
                  },
                },
                {
                  clients: ['claude', 'antigravity'],
                  machine: baseMachine as unknown as Dict,
                },
              );
              const act = action(plan, serviceId, 'antigravity');
              assert.equal(get(act, 'action'), 'unsupported', cellLabel);
              assert.equal(get(act, 'entry'), null, cellLabel);
              assert.deepEqual(keysOf(get(plan, 'files')), [], cellLabel);
              assertRedacted(
                jsonDumps(plan),
                payload.forbidden,
                `${cellLabel} plan`,
              );
              const outcome = mc.apply(confirm(plan));
              assert.deepEqual(get(outcome, 'files_written'), [], cellLabel);
              assertRedacted(
                jsonDumps(outcome),
                payload.forbidden,
                `${cellLabel} apply`,
              );
              assert.equal(readFileSync(agPath, 'utf8'), before, cellLabel);
              continue;
            }

            const machine = {
              ...baseMachine,
              local_config_refs: {
                ...baseMachine.local_config_refs,
                ...(field === 'command'
                  ? { LINT_MCP_COMMAND: { command: [payload.value, '--stdio'] } }
                  : field === 'arg'
                    ? { LINT_MCP_COMMAND: { command: ['lint-mcp', payload.value] } }
                    : {
                        'machine-local memory profile': {
                          endpoint: payload.value,
                        },
                      }),
              },
            } as unknown as Dict;

            const report = mc.assess(cellRoot, {
              clients: ['antigravity'],
              machine,
              mapping: { [serviceId]: { antigravity: regName } },
            });
            assert.equal(
              get(result(report, serviceId, 'antigravity'), 'state'),
              'unsupported',
              `${cellLabel} assess`,
            );
            assertRedacted(
              jsonDumps(report),
              payload.forbidden,
              `${cellLabel} assess`,
            );

            const plan = mc.buildPlan(
              cellRoot,
              { [serviceId]: { antigravity: regName } },
              [serviceId],
              { clients: ['antigravity'], machine },
            );
            const act = action(plan, serviceId, 'antigravity');
            assert.equal(get(act, 'action'), 'unsupported', `${cellLabel} plan`);
            assert.equal(get(act, 'entry'), null, cellLabel);
            assert.deepEqual(keysOf(get(plan, 'files')), [], cellLabel);
            assertRedacted(
              jsonDumps(plan),
              payload.forbidden,
              `${cellLabel} plan`,
            );

            const outcome = mc.apply(confirm(plan));
            assert.deepEqual(get(outcome, 'files_written'), [], cellLabel);
            assertRedacted(
              jsonDumps(outcome),
              payload.forbidden,
              `${cellLabel} apply`,
            );
            assert.equal(readFileSync(agPath, 'utf8'), before, cellLabel);
            continue;
          }

          if (path === 'enabled-reuse') {
            servers[regName] = entryObjectFor(field, payload.value, false);
            writeFileSync(agPath, `${JSON.stringify(agDoc, null, 2)}\n`);
            const before = readFileSync(agPath, 'utf8');

            // Make machine match command/arg/url so the existing enabled entry
            // would be a matching reuse if not blocked by the safety gate.
            const machine = {
              ...baseMachine,
              local_config_refs: {
                ...baseMachine.local_config_refs,
                ...(field === 'command'
                  ? { LINT_MCP_COMMAND: { command: [payload.value, '--stdio'] } }
                  : field === 'arg'
                    ? { LINT_MCP_COMMAND: { command: ['lint-mcp', payload.value] } }
                    : field === 'url'
                      ? {
                          'machine-local memory profile': {
                            endpoint: payload.value,
                          },
                        }
                      : {}),
              },
            } as unknown as Dict;

            const allowReuse =
              (field === 'env' || field === 'header') &&
              (kind === 'secret' || kind === 'literal');

            const report = mc.assess(cellRoot, {
              clients: ['antigravity'],
              machine,
              mapping: { [serviceId]: { antigravity: regName } },
            });
            const res = result(report, serviceId, 'antigravity');
            assert.equal(
              get(res, 'state'),
              allowReuse ? 'auth-unverified' : 'unsupported',
              `${cellLabel} assess`,
            );
            if (allowReuse) {
              const lims = get(res, 'limitations') as string[];
              assert.ok(
                lims.some((line) =>
                  line.includes(payload.expectedName as string),
                ),
                `${cellLabel} assess: expected redacted name note in ${JSON.stringify(lims)}`,
              );
            }
            if (field === 'command') {
              const snapEntry = get(
                get(get(get(report, 'clients'), 'antigravity'), 'entries'),
                regName,
              );
              assert.equal(
                get(snapEntry, 'command'),
                null,
                `${cellLabel}: snapshot command must be redacted`,
              );
            }
            if (field === 'url') {
              const snapEntry = get(
                get(get(get(report, 'clients'), 'antigravity'), 'entries'),
                regName,
              );
              assert.equal(
                get(snapEntry, 'url'),
                null,
                `${cellLabel}: snapshot url must be redacted`,
              );
            }
            assertRedacted(
              jsonDumps(report),
              payload.forbidden,
              `${cellLabel} assess`,
            );

            const plan = mc.buildPlan(
              cellRoot,
              { [serviceId]: { antigravity: regName } },
              [serviceId],
              { clients: ['antigravity'], machine },
            );
            const act = action(plan, serviceId, 'antigravity');
            assert.equal(
              get(act, 'action'),
              allowReuse ? 'reuse' : 'unsupported',
              `${cellLabel} plan`,
            );
            assert.equal(get(act, 'entry'), null, cellLabel);
            assert.deepEqual(keysOf(get(plan, 'files')), [], cellLabel);
            if (allowReuse) {
              const prereqs = get(act, 'prerequisites') as string[];
              assert.ok(
                prereqs.some(
                  (line) =>
                    line.includes('auth-unverified') &&
                    line.includes(payload.expectedName as string),
                ),
                `${cellLabel} plan: expected auth-unverified name note in ${JSON.stringify(prereqs)}`,
              );
            }
            assertRedacted(
              jsonDumps(plan),
              payload.forbidden,
              `${cellLabel} plan`,
            );

            const outcome = mc.apply(confirm(plan));
            assert.deepEqual(get(outcome, 'files_written'), [], cellLabel);
            assertRedacted(
              jsonDumps(outcome),
              payload.forbidden,
              `${cellLabel} apply`,
            );
            assert.equal(readFileSync(agPath, 'utf8'), before, cellLabel);
            continue;
          }

          if (path === 'disabled-reenable') {
            servers[regName] = entryObjectFor(field, payload.value, true);
            writeFileSync(agPath, `${JSON.stringify(agDoc, null, 2)}\n`);
            const before = readFileSync(agPath, 'utf8');
            const machine = baseMachine as unknown as Dict;

            const report = mc.assess(cellRoot, {
              clients: ['antigravity'],
              machine,
              mapping: { [serviceId]: { antigravity: regName } },
            });
            assert.equal(
              get(result(report, serviceId, 'antigravity'), 'state'),
              'unsupported',
              `${cellLabel} assess`,
            );
            assertRedacted(
              jsonDumps(report),
              payload.forbidden,
              `${cellLabel} assess`,
            );

            const plan = mc.buildPlan(
              cellRoot,
              { [serviceId]: { antigravity: regName } },
              [serviceId],
              { clients: ['antigravity'], machine },
            );
            const act = action(plan, serviceId, 'antigravity');
            assert.equal(get(act, 'action'), 'unsupported', `${cellLabel} plan`);
            assert.equal(get(act, 'entry'), null, cellLabel);
            assert.deepEqual(keysOf(get(plan, 'files')), [], cellLabel);
            assertRedacted(
              jsonDumps(plan),
              payload.forbidden,
              `${cellLabel} plan`,
            );

            const outcome = mc.apply(confirm(plan));
            assert.deepEqual(get(outcome, 'files_written'), [], cellLabel);
            assertRedacted(
              jsonDumps(outcome),
              payload.forbidden,
              `${cellLabel} apply`,
            );
            assert.equal(readFileSync(agPath, 'utf8'), before, cellLabel);
            continue;
          }

          // Hand-crafted confirmed apply paths: apply-add, apply-replace, apply-reenable
          if (path === 'apply-replace') {
            servers[regName] = isStdio
              ? { command: 'lint-mcp', args: ['--old'] }
              : { serverUrl: 'https://elsewhere.example.test/mcp' };
          } else if (path === 'apply-reenable') {
            servers[regName] = entryObjectFor(field, payload.value, true);
          }
          writeFileSync(agPath, `${JSON.stringify(agDoc, null, 2)}\n`);
          const before = readFileSync(agPath, 'utf8');

          const craftedAction = new Map<string, unknown>([
            ['service', serviceId],
            ['client', 'antigravity'],
            ['registration', regName],
            [
              'action',
              path === 'apply-add' ? 'add' : 'conflict-needs-resolution',
            ],
            ['file', '.agents/mcp_config.json'],
            [
              'entry',
              path === 'apply-reenable'
                ? null
                : entryMapFor(entryObjectFor(field, payload.value, false)),
            ],
            ['approvals', []],
            ['untranslated', []],
            ['diagnostics', []],
            ['prerequisites', []],
            [
              'resolution',
              path === 'apply-add'
                ? null
                : new Map([
                    ['kind', path === 'apply-replace' ? 'replace' : 'reenable'],
                  ]),
            ],
            ['applied', false],
          ]);

          const craftedPlan: Dict = new Map<string, unknown>([
            ['kind', mc.PLAN_KIND],
            ['version', mc.PLAN_VERSION],
            ['root', cellRoot],
            ['environment', 'apply-machine'],
            ['confirmed', true],
            ['selections', [serviceId]],
            ['clients', ['antigravity']],
            ['manifest', new Map([['present', true]])],
            [
              'files',
              new Map([
                [
                  '.agents/mcp_config.json',
                  new Map<string, unknown>([
                    ['digest', sha256Of(agPath)],
                    ['present', true],
                  ]),
                ],
              ]),
            ],
            ['actions', [craftedAction]],
            ['diagnostics', []],
            ['prerequisites', []],
          ]);

          const applyOpts =
            kind === 'secret'
              ? { machine: baseMachine as unknown as Dict }
              : undefined;
          assert.throws(
            () => mc.apply(craftedPlan, undefined, applyOpts),
            (err: unknown) => {
              assert.ok(err instanceof ValueError, cellLabel);
              assert.match(
                err.message,
                path === 'apply-reenable'
                  ? /refusing to re-enable unsafe Antigravity/i
                  : /refusing to write unsafe Antigravity/i,
                cellLabel,
              );
              assertRedacted(
                err.message,
                payload.forbidden,
                `${cellLabel} error`,
              );
              return true;
            },
          );
          assert.equal(readFileSync(agPath, 'utf8'), before, cellLabel);
        }
      }
    }

    assert.equal(executedCount, 127);
    assert.equal(skippedCount, 23);
    assert.equal(
      executedCount + skippedCount,
      FIELDS.length * KINDS.length * PATHS.length,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
