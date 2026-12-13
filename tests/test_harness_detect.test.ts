/**
 * Harness detection contract tests (issue #8): schema-pinned redacted JSON,
 * read-only behavior, supported/unsupported fixture matrices, per-OS path
 * tables, unknown-platform reporting and the three CLI entry points.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv';
import {
  detectHarnesses,
  formatHarnessSummary,
  HARNESS_REPORT_KIND,
  HARNESS_REPORT_VERSION,
  SUPPORTED_HARNESS_IDS,
  UNSUPPORTED_HARNESS_IDS,
} from '../scripts/harness_detect.ts';
import type {
  HarnessDetectionReport,
  HarnessReport,
} from '../scripts/harness_detect.ts';

const TESTS = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(TESTS);
const SCHEMA = join(REPO, 'docs', 'harness-detection.schema.json');
const BIN = join(REPO, 'bin', 'agent-workflows.ts');
const MCP_CONFIGURE = join(REPO, 'scripts', 'mcp_configure.ts');
const HARNESS_DETECT = join(REPO, 'scripts', 'harness_detect.ts');

const validator: ValidateFunction = new Ajv2020().compile(
  JSON.parse(readFileSync(SCHEMA, 'utf8')),
);

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

interface Fixture {
  base: string;
  root: string;
  home: string;
  xdg: string;
  pathDir: string;
  env: Record<string, string>;
}

function makeFixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), 'harness-detect-'));
  tempDirs.push(base);
  const root = join(base, 'project');
  const home = join(base, 'home');
  const xdg = join(base, 'xdg');
  const pathDir = join(base, 'bin');
  for (const dir of [root, home, xdg, pathDir]) mkdirSync(dir, { recursive: true });
  return {
    base,
    root,
    home,
    xdg,
    pathDir,
    env: { HOME: home, XDG_CONFIG_HOME: xdg, PATH: pathDir },
  };
}

function writeText(path: string, content = '{}'): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function writeExecutable(path: string): void {
  writeText(path, '#!/bin/sh\nexit 0\n');
  chmodSync(path, 0o755);
}

function probe(
  fixture: Fixture,
  platform = 'linux',
  env: Record<string, string | undefined> = fixture.env,
): HarnessDetectionReport {
  return detectHarnesses({
    root: fixture.root,
    platform,
    env,
    home: fixture.home,
  });
}

function harness(report: HarnessDetectionReport, id: string): HarnessReport {
  const entry = report.harnesses.find((candidate) => candidate.id === id);
  assert.ok(entry, `missing harness ${id}`);
  return entry;
}

function maybeHarness(
  report: HarnessDetectionReport,
  id: string,
): HarnessReport | undefined {
  return report.harnesses.find((candidate) => candidate.id === id);
}

function configExists(entry: HarnessReport): boolean {
  return (
    entry.config_locations.project.some((location) => location.exists) ||
    entry.config_locations.user.some((location) => location.exists)
  );
}

function validateReport(report: HarnessDetectionReport): void {
  assert.equal(
    validator(report),
    true,
    JSON.stringify(validator.errors, null, 2),
  );
}

const SUPPORTED = {
  claude: {
    executable: 'claude',
    project: '.mcp.json',
    user: (fixture: Fixture) => join(fixture.home, '.claude.json'),
  },
  codex: {
    executable: 'codex',
    project: join('.codex', 'config.toml'),
    user: (fixture: Fixture) => join(fixture.home, '.codex', 'config.toml'),
  },
  opencode: {
    executable: 'opencode',
    project: 'opencode.json',
    user: (fixture: Fixture) =>
      join(fixture.xdg, 'opencode', 'opencode.json'),
  },
  antigravity: {
    executable: 'agy',
    project: join('.agents', 'mcp_config.json'),
    user: (fixture: Fixture) =>
      join(fixture.home, '.gemini', 'antigravity', 'mcp_config.json'),
  },
} as const;

type SupportedId = keyof typeof SUPPORTED;

function createExecutable(fixture: Fixture, name: string): void {
  writeExecutable(join(fixture.pathDir, name));
}

function createProjectConfig(fixture: Fixture, id: SupportedId): void {
  writeText(join(fixture.root, SUPPORTED[id].project));
}

function createUserConfig(fixture: Fixture, id: SupportedId): void {
  writeText(SUPPORTED[id].user(fixture));
}

function createSupportedEvidence(fixture: Fixture, id: SupportedId): void {
  createExecutable(fixture, SUPPORTED[id].executable);
  createProjectConfig(fixture, id);
  createUserConfig(fixture, id);
}

function assertValidShape(report: HarnessDetectionReport): void {
  validateReport(report);
  assert.deepEqual(Object.keys(report).sort(), [
    'harnesses',
    'kind',
    'notes',
    'platform',
    'probed_unsupported',
    'version',
  ]);
  assert.equal(report.kind, HARNESS_REPORT_KIND);
  assert.equal(report.version, HARNESS_REPORT_VERSION);
  for (const entry of report.harnesses) {
    assert.deepEqual(Object.keys(entry).sort(), [
      'checkout_config_verified',
      'config_locations',
      'executable',
      'id',
      'mcp_translator',
      'name',
      'notes',
      'presence',
      'support',
    ]);
    assert.deepEqual(Object.keys(entry.executable).sort(), [
      'candidates',
      'command',
      'found',
      'path',
    ]);
    assert.deepEqual(Object.keys(entry.config_locations).sort(), [
      'project',
      'user',
    ]);
    for (const location of [
      ...entry.config_locations.project,
      ...entry.config_locations.user,
    ]) {
      assert.deepEqual(Object.keys(location).sort(), ['exists', 'kind', 'path']);
    }
  }
}

test('schema pins all-absent, all-present, unsupported-detected and unknown-platform reports', () => {
  const absentFixture = makeFixture();
  assertValidShape(probe(absentFixture));

  const presentFixture = makeFixture();
  for (const id of Object.keys(SUPPORTED) as SupportedId[]) {
    createSupportedEvidence(presentFixture, id);
  }
  const allPresent = probe(presentFixture);
  assertValidShape(allPresent);
  for (const id of SUPPORTED_HARNESS_IDS) {
    assert.equal(harness(allPresent, id).presence, 'detected');
  }

  const unsupportedFixture = makeFixture();
  mkdirSync(join(unsupportedFixture.home, '.grok'), { recursive: true });
  const unsupported = probe(unsupportedFixture);
  assertValidShape(unsupported);
  assert.equal(harness(unsupported, 'grok').support, 'unsupported');

  const unknown = probe(makeFixture(), 'win32');
  assertValidShape(unknown);
  assert.equal(unknown.platform.status, 'unknown-inspection');
});

interface SnapshotEntry {
  type: 'directory' | 'file' | 'symlink' | 'other';
  mode: number;
  content?: string;
  link?: string;
}

function snapshotTree(root: string): Record<string, SnapshotEntry> {
  const snapshot: Record<string, SnapshotEntry> = {};
  function walk(relative: string): void {
    const path = relative === '' ? root : join(root, relative);
    const stat = lstatSync(path);
    const mode = stat.mode & 0o777;
    if (stat.isDirectory()) {
      snapshot[relative || '.'] = { type: 'directory', mode };
      for (const name of readdirSync(path).sort()) {
        walk(relative === '' ? name : `${relative}/${name}`);
      }
    } else if (stat.isSymbolicLink()) {
      snapshot[relative] = { type: 'symlink', mode, link: readlinkSync(path) };
    } else if (stat.isFile()) {
      snapshot[relative] = {
        type: 'file',
        mode,
        content: readFileSync(path).toString('base64'),
      };
    } else {
      snapshot[relative] = { type: 'other', mode };
    }
  }
  walk('');
  return snapshot;
}

function runNode(
  args: string[],
  env: Record<string, string>,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, args, {
    cwd: REPO,
    env,
    encoding: 'utf8',
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function runHarnessCommand(
  fixture: Fixture,
  args: string[],
): { status: number | null; stdout: string; stderr: string } {
  return runNode(args, fixture.env);
}

test('detection and mcp_configure harnesses CLI mutate no fixture filesystem state', () => {
  const fixture = makeFixture();
  createSupportedEvidence(fixture, 'claude');
  mkdirSync(join(fixture.home, '.grok'), { recursive: true });
  const before = snapshotTree(fixture.base);

  probe(fixture);
  let result = runHarnessCommand(fixture, [
    MCP_CONFIGURE,
    'harnesses',
    '--root',
    fixture.root,
    '--format',
    'json',
  ]);
  assert.equal(result.status, 0, result.stderr);
  validateReport(JSON.parse(result.stdout));
  result = runHarnessCommand(fixture, [
    MCP_CONFIGURE,
    'harnesses',
    '--root',
    fixture.root,
    '--format',
    'summary',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('Harness detection report v1'));

  assert.deepEqual(snapshotTree(fixture.base), before);
  assert.deepEqual(fixture.env, {
    HOME: fixture.home,
    XDG_CONFIG_HOME: fixture.xdg,
    PATH: fixture.pathDir,
  });
});

for (const id of Object.keys(SUPPORTED) as SupportedId[]) {
  const definition = SUPPORTED[id];

  test(`${id} absent fixture reports supported but absent`, () => {
    const report = probe(makeFixture());
    const entry = harness(report, id);
    assert.equal(entry.support, 'supported');
    assert.equal(entry.mcp_translator, 'supported');
    assert.equal(entry.checkout_config_verified, true);
    assert.equal(entry.presence, 'absent');
    assert.equal(entry.executable.found, false);
    assert.equal(configExists(entry), false);
  });

  test(`${id} executable-only fixture is detected`, () => {
    const fixture = makeFixture();
    createExecutable(fixture, definition.executable);
    const entry = harness(probe(fixture), id);
    assert.equal(entry.presence, 'detected');
    assert.equal(entry.executable.found, true);
    assert.equal(entry.executable.command, definition.executable);
    assert.equal(entry.executable.path, `<PATH>/${definition.executable}`);
    assert.equal(configExists(entry), false);
  });

  test(`${id} project-config-only fixture is detected`, () => {
    const fixture = makeFixture();
    createProjectConfig(fixture, id);
    const entry = harness(probe(fixture), id);
    assert.equal(entry.presence, 'detected');
    assert.equal(entry.executable.found, false);
    assert.equal(
      entry.config_locations.project.some((location) => location.exists),
      true,
    );
    assert.equal(
      entry.config_locations.user.some((location) => location.exists),
      false,
    );
  });

  test(`${id} user-config-only fixture is detected`, () => {
    const fixture = makeFixture();
    createUserConfig(fixture, id);
    const entry = harness(probe(fixture), id);
    assert.equal(entry.presence, 'detected');
    assert.equal(entry.executable.found, false);
    assert.equal(
      entry.config_locations.user.some((location) => location.exists),
      true,
    );
  });

  test(`${id} executable and config fixture is detected`, () => {
    const fixture = makeFixture();
    createExecutable(fixture, definition.executable);
    createUserConfig(fixture, id);
    const entry = harness(probe(fixture), id);
    assert.equal(entry.presence, 'detected');
    assert.equal(entry.executable.found, true);
    assert.equal(configExists(entry), true);
  });

  test(`${id} non-executable PATH file is ignored`, () => {
    const fixture = makeFixture();
    writeText(join(fixture.pathDir, definition.executable), 'not executable');
    const entry = harness(probe(fixture), id);
    assert.equal(entry.executable.found, false);
    assert.equal(entry.presence, 'absent');
  });
}

test('claude honors CLAUDE_CONFIG_DIR with variable-redacted paths', () => {
  const fixture = makeFixture();
  const configured = join(fixture.base, 'claude-config');
  writeText(join(configured, '.claude.json'));
  writeText(join(configured, 'settings.json'));
  const env = { ...fixture.env, CLAUDE_CONFIG_DIR: configured };
  const entry = harness(probe(fixture, 'linux', env), 'claude');
  const paths = entry.config_locations.user.map((location) => location.path);
  assert.deepEqual(paths, [
    '~/.claude.json',
    '$CLAUDE_CONFIG_DIR/.claude.json',
    '$CLAUDE_CONFIG_DIR/settings.json',
  ]);
  assert.equal(entry.config_locations.user[1].exists, true);
  assert.equal(entry.config_locations.user[2].exists, true);
  assert.equal(entry.presence, 'detected');
});

test('codex honors CODEX_HOME with variable-redacted path', () => {
  const fixture = makeFixture();
  const configured = join(fixture.base, 'codex-home');
  writeText(join(configured, 'config.toml'));
  const env = { ...fixture.env, CODEX_HOME: configured };
  const entry = harness(probe(fixture, 'linux', env), 'codex');
  assert.deepEqual(
    entry.config_locations.user.map((location) => location.path),
    ['$CODEX_HOME/config.toml'],
  );
  assert.equal(entry.config_locations.user[0].exists, true);
  assert.equal(entry.presence, 'detected');
});

test('opencode honors XDG_CONFIG_HOME and OPENCODE_CONFIG', () => {
  const fixture = makeFixture();
  writeText(join(fixture.xdg, 'opencode', 'opencode.jsonc'));
  const explicit = join(fixture.base, 'explicit-opencode.json');
  writeText(explicit);
  const env = { ...fixture.env, OPENCODE_CONFIG: explicit };
  const entry = harness(probe(fixture, 'linux', env), 'opencode');
  assert.deepEqual(
    entry.config_locations.user.map((location) => [
      location.path,
      location.exists,
    ]),
    [
      ['$XDG_CONFIG_HOME/opencode/opencode.json', false],
      ['$XDG_CONFIG_HOME/opencode/opencode.jsonc', true],
      ['$OPENCODE_CONFIG', true],
    ],
  );
  assert.equal(entry.presence, 'detected');
});

test('opencode falls back to ~/.config when XDG_CONFIG_HOME is empty', () => {
  const fixture = makeFixture();
  writeText(join(fixture.home, '.config', 'opencode', 'opencode.json'));
  const env = { ...fixture.env, XDG_CONFIG_HOME: '' };
  const entry = harness(probe(fixture, 'linux', env), 'opencode');
  assert.equal(
    entry.config_locations.user[0].path,
    '~/.config/opencode/opencode.json',
  );
  assert.equal(entry.config_locations.user[0].exists, true);
});

test('antigravity redacts one T3 provider instance as <instance>', () => {
  const fixture = makeFixture();
  const instance = join(
    fixture.home,
    '.t3',
    'userdata',
    'providers',
    'antigravity',
    'hash-one',
  );
  writeText(join(instance, 'config', 'mcp_config.json'));
  mkdirSync(join(instance, 'antigravity-acp'), { recursive: true });
  const entry = harness(probe(fixture), 'antigravity');
  const first = entry.config_locations.user[0];
  const second = entry.config_locations.user[1];
  assert.equal(
    first.path,
    '~/.t3/userdata/providers/antigravity/<instance>/config/mcp_config.json',
  );
  assert.equal(first.exists, true);
  assert.equal(
    second.path,
    '~/.t3/userdata/providers/antigravity/<instance>/antigravity-acp',
  );
  assert.equal(second.exists, true);
  assert.equal(entry.presence, 'detected');
});

test('antigravity redacts multiple T3 provider instances deterministically', () => {
  const fixture = makeFixture();
  const base = join(
    fixture.home,
    '.t3',
    'userdata',
    'providers',
    'antigravity',
  );
  for (const name of ['z-hash', 'a-hash']) {
    writeText(join(base, name, 'config', 'mcp_config.json'));
    mkdirSync(join(base, name, 'antigravity-acp'), { recursive: true });
  }
  const entry = harness(probe(fixture), 'antigravity');
  const paths = entry.config_locations.user.map((location) => location.path);
  assert.deepEqual(paths.slice(0, 4), [
    '~/.t3/userdata/providers/antigravity/<instance-1>/config/mcp_config.json',
    '~/.t3/userdata/providers/antigravity/<instance-1>/antigravity-acp',
    '~/.t3/userdata/providers/antigravity/<instance-2>/config/mcp_config.json',
    '~/.t3/userdata/providers/antigravity/<instance-2>/antigravity-acp',
  ]);
  assert.ok(!paths.some((path) => path.includes('a-hash') || path.includes('z-hash')));
});

test('antigravity provider directory without instances records an absent redacted directory', () => {
  const fixture = makeFixture();
  mkdirSync(join(fixture.home, '.t3', 'userdata', 'providers', 'antigravity'), {
    recursive: true,
  });
  const entry = harness(probe(fixture), 'antigravity');
  assert.deepEqual(entry.config_locations.user[0], {
    path: '~/.t3/userdata/providers/antigravity',
    kind: 'directory',
    exists: false,
  });
});

for (const id of ['grok', 'devin'] as const) {
  test(`${id} absent is probed but omitted from harnesses`, () => {
    const report = probe(makeFixture());
    assert.equal(maybeHarness(report, id), undefined);
    assert.ok(report.probed_unsupported.includes(id));
  });

  test(`${id} executable-only is detected as unsupported`, () => {
    const fixture = makeFixture();
    createExecutable(fixture, id);
    const entry = harness(probe(fixture), id);
    assert.equal(entry.presence, 'detected');
    assert.equal(entry.support, 'unsupported');
    assert.equal(entry.mcp_translator, 'unsupported');
    assert.equal(entry.checkout_config_verified, false);
    assert.ok(entry.notes.length > 0);
  });

  test(`${id} user-config-only is detected as unsupported`, () => {
    const fixture = makeFixture();
    mkdirSync(join(fixture.home, `.${id}`), { recursive: true });
    const entry = harness(probe(fixture), id);
    assert.equal(entry.presence, 'detected');
    assert.equal(entry.support, 'unsupported');
    assert.equal(entry.mcp_translator, 'unsupported');
    assert.equal(entry.checkout_config_verified, false);
  });

  test(`${id} T3-provider-only is detected as unsupported`, () => {
    const fixture = makeFixture();
    const provider = id === 'devin' ? 'acpRegistry_devin' : 'grok';
    mkdirSync(join(fixture.home, '.t3', 'userdata', 'providers', provider), {
      recursive: true,
    });
    const entry = harness(probe(fixture), id);
    assert.equal(entry.presence, 'detected');
    assert.equal(entry.support, 'unsupported');
    assert.equal(entry.mcp_translator, 'unsupported');
    assert.equal(entry.checkout_config_verified, false);
  });
}

for (const relativePath of [
  '.mcp.json',
  join('.cursor', 'mcp.json'),
  join('.claude', 'settings.json'),
  join('.claude', 'settings.local.json'),
  'opencode.json',
  join('.zed', 'settings.json'),
]) {
  test(`devin shared project source ${relativePath} alone is not installation evidence`, () => {
    const fixture = makeFixture();
    writeText(join(fixture.root, relativePath));
    const report = probe(fixture);
    assert.equal(maybeHarness(report, 'devin'), undefined);
    assert.ok(report.probed_unsupported.includes('devin'));
  });
}

for (const sharedUserSource of [
  {
    label: '.claude.json',
    path: (fixture: Fixture) => join(fixture.home, '.claude.json'),
  },
  {
    label: '.claude/settings.json',
    path: (fixture: Fixture) => join(fixture.home, '.claude', 'settings.json'),
  },
  {
    label: '.claude/settings.local.json',
    path: (fixture: Fixture) => join(fixture.home, '.claude', 'settings.local.json'),
  },
  {
    label: '.claude/mcp_servers.json',
    path: (fixture: Fixture) => join(fixture.home, '.claude', 'mcp_servers.json'),
  },
  {
    label: '.codeium/windsurf/mcp_config.json',
    path: (fixture: Fixture) => join(fixture.home, '.codeium', 'windsurf', 'mcp_config.json'),
  },
  {
    label: '.codeium/windsurf-next/mcp_config.json',
    path: (fixture: Fixture) => join(fixture.home, '.codeium', 'windsurf-next', 'mcp_config.json'),
  },
  {
    label: '.codeium/windsurf-insiders/mcp_config.json',
    path: (fixture: Fixture) => join(fixture.home, '.codeium', 'windsurf-insiders', 'mcp_config.json'),
  },
  {
    label: '.config/opencode/opencode.json',
    path: (fixture: Fixture) => join(fixture.home, '.config', 'opencode', 'opencode.json'),
  },
  {
    label: '.config/zed/settings.json',
    path: (fixture: Fixture) => join(fixture.home, '.config', 'zed', 'settings.json'),
  },
]) {
  test(`devin shared user source ${sharedUserSource.label} alone is not installation evidence`, () => {
    const fixture = makeFixture();
    writeText(sharedUserSource.path(fixture));
    const report = probe(fixture);
    assert.equal(maybeHarness(report, 'devin'), undefined);
    assert.ok(report.probed_unsupported.includes('devin'));
  });
}

for (const [relativePath, displayPath] of [
  [join('.devin', 'mcp_config.json'), '.devin/mcp_config.json'],
  [join('.devin', 'mcp_config.local.json'), '.devin/mcp_config.local.json'],
  [join('.devin', 'config.json'), '.devin/config.json'],
  [join('.devin', 'config.local.json'), '.devin/config.local.json'],
] as const) {
  test(`devin-owned project source ${displayPath} alone is detected as unsupported`, () => {
    const fixture = makeFixture();
    writeText(join(fixture.root, relativePath));
    const report = probe(fixture);
    const entry = harness(report, 'devin');
    validateReport(report);
    assert.equal(entry.presence, 'detected');
    assert.equal(entry.support, 'unsupported');
    assert.equal(entry.mcp_translator, 'unsupported');
    assert.equal(entry.checkout_config_verified, false);
    const project = new Map(entry.config_locations.project.map((location) => [
      location.path,
      location.exists,
    ]));
    assert.equal(project.get(displayPath), true);
  });
}

for (const evidence of [
  {
    label: '$XDG_CONFIG_HOME/devin directory',
    create: (fixture: Fixture) => mkdirSync(
      join(fixture.xdg, 'devin'),
      { recursive: true },
    ),
  },
  {
    label: '$XDG_CONFIG_HOME/devin/config.json file',
    create: (fixture: Fixture) => writeText(
      join(fixture.xdg, 'devin', 'config.json'),
    ),
  },
  {
    label: '$XDG_CONFIG_HOME/devin/mcp_config.json file',
    create: (fixture: Fixture) => writeText(
      join(fixture.xdg, 'devin', 'mcp_config.json'),
    ),
  },
]) {
  test(`devin-owned user source ${evidence.label} alone is detected as unsupported`, () => {
    const fixture = makeFixture();
    evidence.create(fixture);
    const report = probe(fixture);
    const entry = harness(report, 'devin');
    validateReport(report);
    assert.equal(entry.presence, 'detected');
    assert.equal(entry.support, 'unsupported');
    assert.equal(entry.mcp_translator, 'unsupported');
    assert.equal(entry.checkout_config_verified, false);
  });
}

test('devin ~/.config fallback directory alone is detected when XDG is empty', () => {
  const fixture = makeFixture();
  mkdirSync(join(fixture.home, '.config', 'devin'), { recursive: true });
  const env = { ...fixture.env, XDG_CONFIG_HOME: '' };
  const report = probe(fixture, 'linux', env);
  const entry = harness(report, 'devin');
  validateReport(report);
  assert.equal(entry.presence, 'detected');
  assert.equal(entry.support, 'unsupported');
});

test('detected devin reports project and user MCP sources with accurate exists flags', () => {
  const fixture = makeFixture();
  createExecutable(fixture, 'devin');
  writeText(join(fixture.root, '.devin', 'mcp_config.json'));
  writeText(join(fixture.root, '.mcp.json'));
  writeText(join(fixture.root, '.zed', 'settings.json'));
  writeText(join(fixture.home, '.claude.json'));
  writeText(join(fixture.xdg, 'devin', 'mcp_config.json'));
  writeText(join(fixture.home, '.config', 'zed', 'settings.json'));

  const report = probe(fixture);
  validateReport(report);
  const entry = harness(report, 'devin');
  assert.equal(entry.presence, 'detected');
  assert.equal(entry.support, 'unsupported');
  assert.equal(entry.mcp_translator, 'unsupported');
  assert.equal(entry.checkout_config_verified, false);

  const project = new Map(entry.config_locations.project.map((location) => [
    location.path,
    location.exists,
  ]));
  assert.deepEqual([...project.keys()], [
    '.devin/mcp_config.json',
    '.devin/mcp_config.local.json',
    '.devin/config.json',
    '.devin/config.local.json',
    '.mcp.json',
    '.cursor/mcp.json',
    '.claude/settings.json',
    '.claude/settings.local.json',
    'opencode.json',
    '.zed/settings.json',
  ]);
  assert.equal(project.get('.devin/mcp_config.json'), true);
  assert.equal(project.get('.devin/mcp_config.local.json'), false);
  assert.equal(project.get('.devin/config.json'), false);
  assert.equal(project.get('.devin/config.local.json'), false);
  assert.equal(project.get('.mcp.json'), true);
  assert.equal(project.get('.cursor/mcp.json'), false);
  assert.equal(project.get('.zed/settings.json'), true);

  const user = new Map(entry.config_locations.user.map((location) => [
    location.path,
    location.exists,
  ]));
  assert.equal(user.get('~/.claude.json'), true);
  assert.equal(user.get('~/.claude/settings.json'), false);
  assert.equal(user.get('$XDG_CONFIG_HOME/devin/config.json'), false);
  assert.equal(user.get('$XDG_CONFIG_HOME/devin/mcp_config.json'), true);
  assert.equal(user.get('~/.config/opencode/opencode.json'), false);
  assert.equal(user.get('~/.config/zed/settings.json'), true);
  assert.ok(entry.notes.some((note) => note.includes('documented, not tested')));
});

test('cursor project config is detected as unsupported', () => {
  const fixture = makeFixture();
  writeText(join(fixture.root, '.cursor', 'mcp.json'));
  const entry = harness(probe(fixture), 'cursor');
  assert.equal(entry.presence, 'detected');
  assert.equal(entry.support, 'unsupported');
  assert.equal(entry.mcp_translator, 'unsupported');
  assert.equal(entry.checkout_config_verified, false);
});

for (const executable of ['zed', 'zeditor']) {
  test(`${executable} executable detects zed as unsupported`, () => {
    const fixture = makeFixture();
    createExecutable(fixture, executable);
    const entry = harness(probe(fixture), 'zed');
    assert.equal(entry.presence, 'detected');
    assert.equal(entry.executable.command, executable);
    assert.equal(entry.support, 'unsupported');
  });
}

test('zed user config is detected on Linux through XDG', () => {
  const fixture = makeFixture();
  writeText(join(fixture.xdg, 'zed', 'settings.json'));
  const entry = harness(probe(fixture), 'zed');
  assert.equal(entry.presence, 'detected');
  assert.equal(
    entry.config_locations.user[0].path,
    '$XDG_CONFIG_HOME/zed/settings.json',
  );
});

test('jetbrains executable and config directory are detected as unsupported', () => {
  const fixture = makeFixture();
  createExecutable(fixture, 'webstorm');
  mkdirSync(join(fixture.xdg, 'JetBrains'), { recursive: true });
  const entry = harness(probe(fixture), 'jetbrains');
  assert.equal(entry.presence, 'detected');
  assert.equal(entry.executable.command, 'webstorm');
  assert.equal(entry.support, 'unsupported');
  assert.equal(entry.mcp_translator, 'unsupported');
});

test('.idea alone is not JetBrains installation evidence', () => {
  const fixture = makeFixture();
  mkdirSync(join(fixture.root, '.idea'), { recursive: true });
  const report = probe(fixture);
  assert.equal(maybeHarness(report, 'jetbrains'), undefined);
});

test('macOS-only user config paths are probed on darwin but not linux', () => {
  const cases: [string, string[], string][] = [
    ['devin', ['Library', 'Application Support', 'Devin'], '~/Library/Application Support/Devin'],
    ['grok', ['Library', 'Application Support', 'Grok'], '~/Library/Application Support/Grok'],
    ['jetbrains', ['Library', 'Application Support', 'JetBrains'], '~/Library/Application Support/JetBrains'],
  ];
  for (const [id, parts, display] of cases) {
    const darwinFixture = makeFixture();
    mkdirSync(join(darwinFixture.home, ...parts), { recursive: true });
    const darwinEntry = harness(probe(darwinFixture, 'darwin'), id);
    assert.equal(darwinEntry.presence, 'detected', `${id} darwin`);
    assert.ok(
      darwinEntry.config_locations.user.some(
        (location) => location.path === display && location.exists,
      ),
    );

    const linuxFixture = makeFixture();
    mkdirSync(join(linuxFixture.home, ...parts), { recursive: true });
    assert.equal(
      maybeHarness(probe(linuxFixture, 'linux'), id),
      undefined,
      `${id} linux must ignore the macOS path`,
    );
  }
});

test('cursor uses macOS Application Support on darwin and XDG on linux', () => {
  const darwinFixture = makeFixture();
  writeText(join(
    darwinFixture.home,
    'Library',
    'Application Support',
    'Cursor',
    'User',
    'settings.json',
  ));
  const darwinEntry = harness(probe(darwinFixture, 'darwin'), 'cursor');
  assert.equal(darwinEntry.presence, 'detected');
  assert.ok(darwinEntry.config_locations.user.some((location) =>
    location.path === '~/Library/Application Support/Cursor/User/settings.json' &&
    location.exists
  ));

  const linuxFixture = makeFixture();
  writeText(join(linuxFixture.xdg, 'Cursor', 'User', 'settings.json'));
  const linuxEntry = harness(probe(linuxFixture, 'linux'), 'cursor');
  assert.equal(linuxEntry.presence, 'detected');
  assert.ok(linuxEntry.config_locations.user.some((location) =>
    location.path === '$XDG_CONFIG_HOME/Cursor/User/settings.json' &&
    location.exists
  ));
});

for (const platform of ['win32', 'freebsd']) {
  test(`${platform} reports unknown-inspection rather than absent`, () => {
    const fixture = makeFixture();
    createSupportedEvidence(fixture, 'claude');
    mkdirSync(join(fixture.home, '.grok'), { recursive: true });
    const report = probe(fixture, platform);
    assert.equal(report.platform.id, platform);
    assert.equal(report.platform.status, 'unknown-inspection');
    assert.deepEqual(report.probed_unsupported, []);
    assert.equal(report.harnesses.length, SUPPORTED_HARNESS_IDS.length);
    assert.ok(report.notes.some((note) => note.includes('unknown-inspection')));
    for (const entry of report.harnesses) {
      assert.equal(entry.support, 'unknown-inspection');
      assert.equal(entry.presence, 'unknown-inspection');
      assert.notEqual(entry.presence, 'absent');
      assert.equal(entry.executable.found, null);
      assert.equal(entry.executable.command, null);
      assert.equal(entry.executable.path, null);
      assert.deepEqual(entry.config_locations, { project: [], user: [] });
    }
  });
}

test('strict redaction leaks no sentinel paths or Antigravity instance hash', () => {
  const base = mkdtempSync(join(tmpdir(), 'harness-redaction-'));
  tempDirs.push(base);
  const homeSentinel = 'HOME_SENTINEL_9f3a';
  const xdgSentinel = 'XDG_SENTINEL_81bc';
  const claudeSentinel = 'CLAUDE_SENTINEL_ac24';
  const codexSentinel = 'CODEX_SENTINEL_63de';
  const opencodeSentinel = 'OPENCODE_SENTINEL_e521';
  const pathSentinel = 'CUSTOM_PATH_SENTINEL_77aa';
  const rootSentinel = 'PROJECT_ROOT_SENTINEL_c410';
  const instanceSentinel = 'INSTANCE_HASH_SENTINEL_b702';
  const home = join(base, homeSentinel);
  const root = join(base, rootSentinel);
  const xdg = join(base, xdgSentinel);
  const claudeConfig = join(base, claudeSentinel);
  const codexHome = join(base, codexSentinel);
  const opencodeConfig = join(base, `${opencodeSentinel}.json`);
  const pathDir = join(base, pathSentinel);
  for (const dir of [home, root, xdg, claudeConfig, codexHome, pathDir]) {
    mkdirSync(dir, { recursive: true });
  }
  for (const command of ['claude', 'codex', 'opencode', 'agy', 'grok']) {
    writeExecutable(join(pathDir, command));
  }
  writeText(join(root, '.mcp.json'));
  writeText(join(root, '.codex', 'config.toml'));
  writeText(join(root, 'opencode.json'));
  writeText(join(root, '.agents', 'mcp_config.json'));
  writeText(join(home, '.claude.json'));
  writeText(join(claudeConfig, 'settings.json'));
  writeText(join(codexHome, 'config.toml'));
  writeText(join(xdg, 'opencode', 'opencode.json'));
  writeText(opencodeConfig);
  writeText(join(
    home,
    '.t3',
    'userdata',
    'providers',
    'antigravity',
    instanceSentinel,
    'config',
    'mcp_config.json',
  ));
  mkdirSync(join(home, '.grok'), { recursive: true });
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    CLAUDE_CONFIG_DIR: claudeConfig,
    CODEX_HOME: codexHome,
    OPENCODE_CONFIG: opencodeConfig,
    PATH: pathDir,
  };
  const report = detectHarnesses({ root, platform: 'linux', env, home });
  const emitted = `${JSON.stringify(report)}\n${formatHarnessSummary(report)}`;
  for (const sentinel of [
    homeSentinel,
    xdgSentinel,
    claudeSentinel,
    codexSentinel,
    opencodeSentinel,
    pathSentinel,
    rootSentinel,
    instanceSentinel,
  ]) {
    assert.equal(
      emitted.includes(sentinel),
      false,
      `leaked sentinel ${sentinel}`,
    );
  }
  assert.ok(emitted.includes('<PATH>/claude'));
  assert.ok(emitted.includes('$XDG_CONFIG_HOME/opencode/opencode.json'));
  assert.ok(emitted.includes('$CLAUDE_CONFIG_DIR/settings.json'));
  assert.ok(emitted.includes('$CODEX_HOME/config.toml'));
  assert.ok(emitted.includes('$OPENCODE_CONFIG'));
  assert.ok(emitted.includes('<instance>'));
});

test('executable redaction prefers nested project root over home and hides arbitrary home subdirs', () => {
  const base = mkdtempSync(join(tmpdir(), 'harness-nested-redaction-'));
  tempDirs.push(base);
  const home = join(base, 'home');
  const root = join(home, 'Projects', 'SECRET_PROJECT_NESTED');
  const projectBin = join(root, 'node_modules', '.bin');
  const arbitraryHomeBin = join(home, 'SECRET_ORG_DIR', 'mise', 'bin');
  const standardBin = join(home, 'bin');
  const localBin = join(home, '.local', 'bin');
  for (const dir of [projectBin, arbitraryHomeBin, standardBin, localBin]) {
    mkdirSync(dir, { recursive: true });
  }
  writeExecutable(join(projectBin, 'claude'));
  writeExecutable(join(arbitraryHomeBin, 'codex'));
  writeExecutable(join(standardBin, 'opencode'));
  writeExecutable(join(localBin, 'agy'));

  const env = {
    HOME: home,
    PATH: [projectBin, arbitraryHomeBin, standardBin, localBin].join(':'),
  };
  const report = detectHarnesses({ root, platform: 'linux', env, home });
  assertValidShape(report);
  assert.equal(
    harness(report, 'claude').executable.path,
    '<project>/node_modules/.bin/claude',
  );
  assert.equal(harness(report, 'codex').executable.path, '~/.../codex');
  assert.equal(harness(report, 'opencode').executable.path, '~/bin/opencode');
  assert.equal(harness(report, 'antigravity').executable.path, '~/.local/bin/agy');

  const emitted = `${JSON.stringify(report)}\n${formatHarnessSummary(report)}`;
  assert.equal(emitted.includes('SECRET_PROJECT_NESTED'), false);
  assert.equal(emitted.includes('SECRET_ORG_DIR'), false);
});

test('executable redaction picks home over an enclosing project root', () => {
  const base = mkdtempSync(join(tmpdir(), 'harness-reverse-nested-'));
  tempDirs.push(base);
  const root = join(base, 'workspace');
  const home = join(root, 'nested-home');
  const localBin = join(home, '.local', 'bin');
  mkdirSync(localBin, { recursive: true });
  writeExecutable(join(localBin, 'opencode'));

  const report = detectHarnesses({
    root,
    platform: 'linux',
    env: { HOME: home, PATH: localBin },
    home,
  });
  assert.equal(harness(report, 'opencode').executable.path, '~/.local/bin/opencode');
});

test('executable redaction applies home rules when project root equals $HOME', () => {
  const base = mkdtempSync(join(tmpdir(), 'harness-root-eq-home-'));
  tempDirs.push(base);
  const home = join(base, 'home');
  const miseBin = join(home, '.local', 'share', 'mise', 'installs', 'LEAKVER', 'bin');
  const subBin = join(home, 'bin', 'LEAKSUB');
  const stdBin = join(home, 'bin');
  const localBin = join(home, '.local', 'bin');
  for (const dir of [miseBin, subBin, stdBin, localBin]) {
    mkdirSync(dir, { recursive: true });
  }
  writeExecutable(join(miseBin, 'codex'));
  writeExecutable(join(subBin, 'opencode'));
  writeExecutable(join(stdBin, 'claude'));
  writeExecutable(join(localBin, 'agy'));

  const report = detectHarnesses({
    root: home,
    platform: 'linux',
    env: {
      HOME: home,
      PATH: [miseBin, subBin, stdBin, localBin].join(':'),
    },
    home,
  });
  assertValidShape(report);
  assert.equal(harness(report, 'codex').executable.path, '~/.../codex');
  assert.equal(harness(report, 'opencode').executable.path, '~/.../opencode');
  assert.equal(harness(report, 'claude').executable.path, '~/bin/claude');
  assert.equal(harness(report, 'antigravity').executable.path, '~/.local/bin/agy');

  const emitted = `${JSON.stringify(report)}\n${formatHarnessSummary(report)}`;
  assert.equal(emitted.includes('LEAKVER'), false);
  assert.equal(emitted.includes('LEAKSUB'), false);
});

test('executable redaction hides sibling directories when root encloses $HOME or is /', () => {
  const base = mkdtempSync(join(tmpdir(), 'harness-root-encloses-home-'));
  tempDirs.push(base);
  const root = join(base, 'workspace');
  const home = join(root, 'nested-home');
  const siblingBin = join(root, 'SECRET_OTHER', 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(siblingBin, { recursive: true });
  writeExecutable(join(siblingBin, 'claude'));

  const enclosedReport = detectHarnesses({
    root,
    platform: 'linux',
    env: { HOME: home, PATH: siblingBin },
    home,
  });
  assert.equal(harness(enclosedReport, 'claude').executable.path, '<PATH>/claude');
  const emitted = `${JSON.stringify(enclosedReport)}\n${formatHarnessSummary(enclosedReport)}`;
  assert.equal(emitted.includes('SECRET_OTHER'), false);

  const fsRootReport = detectHarnesses({
    root: '/',
    platform: 'linux',
    env: { HOME: home, PATH: siblingBin },
    home,
  });
  assert.equal(harness(fsRootReport, 'claude').executable.path, '<PATH>/claude');
});

const CLI_COMMANDS: [string, (args: string[]) => string[]][] = [
  ['bin', (args) => [BIN, 'mcp_configure', 'harnesses', ...args]],
  ['mcp_configure', (args) => [MCP_CONFIGURE, 'harnesses', ...args]],
  ['harness_detect', (args) => [HARNESS_DETECT, ...args]],
];

for (const [name, command] of CLI_COMMANDS) {
  test(`${name} CLI prints default JSON for --root`, () => {
    const fixture = makeFixture();
    writeText(join(fixture.root, '.mcp.json'));
    const result = runHarnessCommand(fixture, command(['--root', fixture.root]));
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout) as HarnessDetectionReport;
    validateReport(report);
    assert.equal(
      harness(report, 'claude').config_locations.project[0].exists,
      true,
    );
  });

  test(`${name} CLI prints summary output`, () => {
    const fixture = makeFixture();
    const result = runHarnessCommand(
      fixture,
      command(['--root', fixture.root, '--format', 'summary']),
    );
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.startsWith('Harness detection report v1\n'));
    assert.ok(result.stdout.includes('claude (Claude Code): absent'));
  });

  test(`${name} CLI help exits 0`, () => {
    const fixture = makeFixture();
    const result = runHarnessCommand(fixture, command(['--help']));
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('--format'));
    assert.ok(result.stdout.includes('--root'));
  });

  test(`${name} CLI rejects invalid --format with exit 2`, () => {
    const fixture = makeFixture();
    const result = runHarnessCommand(fixture, command(['--format', 'yaml']));
    assert.equal(result.status, 2);
    assert.ok(result.stderr.includes('invalid choice'));
  });
}

test('unsupported harness constants and probed ordering are pinned', () => {
  assert.deepEqual(UNSUPPORTED_HARNESS_IDS, [
    'cursor',
    'devin',
    'grok',
    'jetbrains',
    'zed',
  ]);
  const report = probe(makeFixture());
  assert.deepEqual(report.probed_unsupported, [...UNSUPPORTED_HARNESS_IDS]);
  assert.equal(existsSync(SCHEMA), true);
});
