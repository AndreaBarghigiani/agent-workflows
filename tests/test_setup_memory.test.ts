/**
 * `node:test` counterpart of `tests/test_setup_memory.py` (issue #114),
 * plus the three `tests/test_memory_connections.py` methods that assert
 * `setup_memory` behaviour and were deferred to this issue:
 *
 * - `test_optin_upgrade_of_existing_routing_is_stale_not_customized`
 * - `test_stale_or_customized_instructions_block_worktree_render`
 * - `test_unknown_and_duplicate_clients_are_rejected`
 *
 * Test names keep the Python method names so the mapping in
 * docs/node-port.md stays one-to-one.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ValueError } from '../scripts/lib/pyerrors.ts';
import * as installer from '../scripts/install.ts';
import * as setup from '../scripts/setup_memory.ts';
import * as connections from '../scripts/memory_connections.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SETUP_SCRIPT = join(ROOT, 'scripts/setup_memory.ts');
const CONNECTIONS_SCRIPT = join(
  ROOT,
  'scripts/setup_memory_connections.ts',
);

// The checked-in v2 fixtures pin the older recommended name, so CONFIG keeps
// it; `basic_memory` and custom names are covered explicitly in the tests.
const CONFIG = `schema_version = 2
[project]
id = "pilot"
[memory]
write_project = "pilot"
search_projects = ["pilot", "shared-engineering"]
related_projects = ["other-project"]
mcp_server = "basic_memory_nas"
`;

// The connections suite config (`tests/test_memory_connections.py`) names the
// plain `basic_memory` server; the deferred tests use it verbatim.
const CONN_CONFIG = `schema_version = 2
[project]
id = "pilot"
[memory]
write_project = "pilot"
search_projects = ["pilot", "shared-engineering"]
related_projects = ["other-project"]
mcp_server = "basic_memory"
`;
const CONNECTIONS =
  '[connection]\nclients = ["claude", "codex", "opencode"]\n';
const SERVER_RECORD =
  '[server]\nrelease = "1.0.0"\nconfirmed_on = 2026-11-16\n';
const PREVIOUS_MEMORY_BLOCK =
  '<!-- agent-workflows:memory:start -->\n' +
  '## Development memory\n\n' +
  'Read `.agents/memory/config.md` before using Basic Memory in this checkout.\n' +
  '<!-- agent-workflows:memory:end -->';
const EXPECTED_MEMORY_BLOCK =
  '<!-- agent-workflows:memory:start -->\n' +
  '## Development memory\n\n' +
  'Save project decisions, findings, and handoffs to Basic Memory. Read `.agents/memory/config.md` before saving. If Basic Memory is unavailable, report the note as unsaved in the handoff and do not fall back to client-native memory.\n' +
  '<!-- agent-workflows:memory:end -->';
const ENDPOINT = 'https://memory.tailnet.example/mcp';
const ENV_NAME = 'BASIC_MEMORY_API_TOKEN';
const PROFILE = `schema_version = 1
endpoint = "${ENDPOINT}"
bearer_token_env = "${ENV_NAME}"
`;

// -- Python-builtin mirrors used by the fixtures -----------------------------

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
}

function readText(path: string): string {
  return readFileSync(path, 'utf8');
}

function isSym(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function unlinkMissing(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // missing_ok=True
  }
}

function git(root: string, args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
}

function localConfigValues(root: string, key: string): string[] | null {
  const result = spawnSync('git', [
    '-C', root, 'config', '--local', '--get-all', '-z', key,
  ], { encoding: 'utf8' });
  if (result.status === 1) return null;
  assert.equal(result.status, 0, result.stderr);
  const values = (result.stdout as string).split('\0');
  if (values.length && values[values.length - 1] === '') values.pop();
  return values;
}

function setLocalConfig(root: string, key: string, value: string | null): void {
  if (value === null) {
    const result = spawnSync('git', [
      '-C', root, 'config', '--local', '--unset-all', key,
    ], { encoding: 'utf8' });
    assert.ok(result.status === 0 || result.status === 5, result.stderr);
  } else {
    git(root, ['config', '--local', key, value]);
  }
}

/** `contextlib.redirect_stdout` for the helpers that print progress. */
function captureStdout<T>(fn: () => T): T {
  const original = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = original;
  }
}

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

/**
 * `Path.rglob('*')` filtered to `p.is_file()` — real files and links that
 * resolve to files (their bytes, like `read_bytes()`), never directories
 * or dangling links. `.git` parts and the capabilities file are skipped,
 * mirroring the Python suite's snapshot().
 */
function snapshot(root: string): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const rel = relative(root, path).split('/').join('/');
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) {
        try {
          if (statSync(path).isFile()) entries.set(rel, readFileSync(path));
        } catch {
          // Dangling links are not files; rglob yields them but
          // `p.is_file()` is false.
        }
        continue;
      }
      if (stat.isDirectory()) {
        if (name === '.git') continue;
        walk(path);
        continue;
      }
      if (name === installer.CAPABILITIES_FILE) continue;
      entries.set(rel, readFileSync(path));
    }
  };
  walk(root);
  return entries;
}

function treeEqual(a: Map<string, Buffer>, b: Map<string, Buffer>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, bytes] of a) {
    if (!b.get(key)?.equals(bytes)) return false;
  }
  return true;
}

function assertTreeEqual(
  a: Map<string, Buffer>,
  b: Map<string, Buffer>,
): void {
  assert.ok(
    treeEqual(a, b),
    `trees differ: ${[...a.keys()].sort().join(',')} vs` +
      ` ${[...b.keys()].sort().join(',')}`,
  );
}

class EnvPatch {
  private saved = new Map<string, string | undefined>();
  set(vars: Record<string, string | undefined>): void {
    for (const [name, value] of Object.entries(vars)) {
      if (!this.saved.has(name)) this.saved.set(name, process.env[name]);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  restore(): void {
    for (const [name, value] of this.saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    this.saved.clear();
  }
}

/**
 * A disposable consumer checkout mirroring the Python `setUp`: a real git
 * repository, `.agent-workflows` holding a copy of the library skills tree
 * plus `docs/worktrees.md`, and the fake HOME machinery the connection
 * tests use (`XDG_CONFIG_HOME`, `CODEX_HOME`, `OPENCODE_ETC`).
 */
class Consumer {
  temp: string;
  root: string;
  source: string;
  home: string;
  xdg: string;
  codexHome: string;
  profile: string;
  managedSettings: string;
  private env = new EnvPatch();

  constructor(cleanup: (fn: () => void) => void) {
    this.temp = realpathSync(mkdtempSync(join(tmpdir(), 'setup-memory-')));
    this.root = join(this.temp, 'consumer');
    mkdirSync(this.root, { recursive: true });
    execFileSync('git', ['init', '-q', this.root]);
    writeText(join(this.root, 'AGENTS.md'), '# Consumer\nKeep project rules.\n');
    writeText(join(this.root, '.gitignore'), 'existing-ignore\n');
    this.source = join(this.root, '.agent-workflows');
    cpSync(join(ROOT, '.agents/skills'), join(this.source, '.agents/skills'), {
      recursive: true,
    });
    mkdirSync(join(this.source, 'docs'), { recursive: true });
    cpSync(
      join(ROOT, 'docs/worktrees.md'),
      join(this.source, 'docs/worktrees.md'),
    );
    installer.write_capabilities(this.root, 'enabled');
    // The machine profile and home-folder client configuration live in a
    // fake HOME so tests never touch real client configuration.
    this.home = join(this.temp, 'home');
    this.xdg = join(this.home, '.config');
    this.codexHome = join(this.home, '.codex');
    this.profile = join(this.xdg, 'agent-workflows/memory-connection.toml');
    this.env.set({
      XDG_CONFIG_HOME: this.xdg,
      CODEX_HOME: this.codexHome,
      CLAUDE_CONFIG_DIR: join(this.home, '.claude'),
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: undefined,
    });
    connections.setOpencodeEtcForTesting(join(this.temp, 'etc-opencode'));
    this.managedSettings = join(this.temp, 'etc-claude/managed-settings.json');
    connections.setClaudeManagedSettingsForTesting(this.managedSettings);
    cleanup(() => {
      connections.setOpencodeEtcForTesting('/etc/opencode');
      connections.setClaudeManagedSettingsForTesting(
        '/etc/claude-code/managed-settings.json',
      );
      this.env.restore();
      rmSync(this.temp, { recursive: true, force: true });
    });
  }

  setEnv(vars: Record<string, string | undefined>): void {
    this.env.set(vars);
  }

  writeManaged(content: string): string {
    writeText(this.managedSettings, content);
    return this.managedSettings;
  }

  writeProfile(content = PROFILE): string {
    writeText(this.profile, content);
    return this.profile;
  }

  trust(): void {
    writeText(
      join(this.codexHome, 'config.toml'),
      `[projects."${this.root}"]\ntrust_level = "trusted"\n`,
    );
  }
}

function withConsumer(
  fn: (consumer: Consumer) => void | Promise<void>,
): () => Promise<void> {
  return async () => {
    const cleanups: (() => void)[] = [];
    const consumer = new Consumer((fn) => cleanups.push(fn));
    try {
      await fn(consumer);
    } finally {
      for (const cleanup of cleanups.reverse()) cleanup();
    }
  };
}

interface ApplyOptions extends setup.SetupOptions {
  choice?: 'enabled' | 'declined' | 'keep' | null;
}

function apply(
  consumer: Consumer,
  options: ApplyOptions = {},
): Record<string, unknown> {
  const { choice = 'enabled', ...setupOptions } = options;
  if (choice === 'keep') {
    // Leave the recorded choice alone.
  } else if (choice) {
    installer.write_capabilities(consumer.root, choice);
  } else {
    unlinkMissing(join(consumer.root, installer.CAPABILITIES_FILE));
  }
  return captureStdout(() =>
    setup.setup(consumer.source, consumer.root, {
      home: consumer.home,
      ...setupOptions,
    }),
  ) as Record<string, unknown>;
}

function runConn(
  consumer: Consumer,
  check = false,
): Record<string, unknown> {
  return captureStdout(() =>
    setup.run_connections(consumer.root, {
      check,
      profile: consumer.profile,
      home: consumer.home,
    }),
  );
}

function enable(
  consumer: Consumer,
  clients: string[] = ['claude', 'codex', 'opencode'],
): void {
  const selected =
    '[connection]\nclients = [' +
    clients.map((client) => `"${client}"`).join(', ') +
    ']\n';
  consumer.writeProfile();
  if (clients.includes('codex')) consumer.trust();
  apply(consumer, { portable: CONN_CONFIG + selected });
}

test('test_declined_t3_choice_does_not_trigger_null_source_memory_drift', withConsumer((c) => {
  enable(c, ['claude']);
  writeText(
    join(c.root, '.agent-workflows-t3.json'),
    JSON.stringify({ choice: 'declined', memory: { routing_source: null } }),
  );
  cpSync(join(ROOT, 'scripts'), join(c.source, 'scripts'), {
    recursive: true,
  });
  cpSync(join(ROOT, 'bin'), join(c.source, 'bin'), { recursive: true });
  const commands = [
    [join(c.source, 'scripts/setup_memory.ts'), '--project', c.root, '--check'],
    [
      join(c.source, 'scripts/setup_memory_connections.ts'),
      '--project',
      c.root,
      '--check',
      '--profile',
      c.profile,
    ],
  ];
  for (const command of commands) {
    const result = spawnSync(process.execPath, command, {
      encoding: 'utf8',
      env: {
        ...process.env,
        XDG_CONFIG_HOME: c.xdg,
        CODEX_HOME: c.codexHome,
      },
    });
    assert.equal(
      result.status,
      0,
      `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
}));

// --- SetupTests -------------------------------------------------------------

test('test_claude_memory_setup_upgrade_and_check', withConsumer((c) => {
  apply(c, { portable: CONFIG });
  assert.ok(!existsSync(join(c.root, '.claude')));
  const claude = join(c.root, 'CLAUDE.md');
  writeText(claude, '# Consumer Claude notes\n');
  apply(c, { claude_skills: true });
  assert.equal(readText(claude), '# Consumer Claude notes\n@AGENTS.md\n');
  let link = '';
  for (const name of setup.DEFAULT_SKILLS) {
    link = join(c.root, '.claude/skills', name);
    assert.ok(isSym(link));
    assert.equal(
      realpathSync(link),
      realpathSync(join(c.source, '.agents/skills', name)),
    );
    assert.ok(!isAbsolute(readlinkSync(link)));
  }
  const original = snapshot(c.root);
  apply(c, { claude_skills: true });
  apply(c, { claude_skills: true, check: true });
  assertTreeEqual(snapshot(c.root), original);
  unlinkSync(link);
  throwsRegex(() => apply(c, { claude_skills: true, check: true }));
}));

test('test_claude_memory_conflict_preflights_routing_writes', withConsumer((c) => {
  const claude = join(c.root, 'CLAUDE.md');
  const external = join(c.temp, 'shared-claude.md');
  writeText(external, '# Shared instructions\n');
  symlinkSync(external, claude);
  const conflict = join(c.root, '.claude/skills/setup-basic-memory');
  mkdirSync(conflict, { recursive: true });
  writeText(join(conflict, 'SKILL.md'), 'local memory instructions');
  throwsRegex(() => apply(c, { portable: CONFIG, claude_skills: true }));
  assert.ok(!existsSync(join(c.root, '.agents/memory/config.toml')));
  assert.ok(!existsSync(join(c.root, '.agents/skills/setup-basic-memory')));
  assert.equal(
    readText(join(conflict, 'SKILL.md')),
    'local memory instructions',
  );
  assert.ok(isSym(claude));
}));

test('test_invalid_routing_names_artifact_and_requires_reviewed_input', withConsumer((c) => {
  const target = join(c.root, '.agents/memory/config.toml');
  const legacy =
    'schema_version = 1\n[project]\nname = "pilot"\n' +
    '[memory]\nwrite_project = "pilot"\n';
  writeText(target, legacy);
  const before = snapshot(c.root);
  let caught = throwsRegex(() => apply(c));
  assert.match(caught.message, /Invalid routing in \.agents\/memory\/config\.toml/);
  assert.match(caught.message, /schema_version=2/);
  assert.match(caught.message, /reviewed migration input/);
  assert.match(caught.message, /MCP connectivity/);
  assertTreeEqual(snapshot(c.root), before);
  caught = throwsRegex(() => apply(c, { portable: legacy }));
  assert.match(caught.message, /Invalid routing in \.agents\/memory\/config\.toml/);
}));

test('test_malformed_routing_comparison_names_origin', withConsumer((c) => {
  const target = join(c.root, '.agents/memory/config.toml');
  writeText(join(c.root, 'reviewed.toml'), CONFIG);
  writeText(target, 'schema_version = [\n');
  let caught = throwsRegex(() => apply(c, { portable: CONFIG }));
  assert.match(caught.message, /Invalid routing in \.agents\/memory\/config\.toml/);
  assert.match(caught.message, /reviewed migration input/);
  assert.match(caught.message, /MCP connectivity/);
  assert.equal(readText(target), 'schema_version = [\n');
  writeText(target, CONFIG);
  caught = throwsRegex(() => apply(c, { portable: 'schema_version = [\n' }));
  assert.match(caught.message, /Invalid routing in the supplied --portable input/);
  assert.match(caught.message, /reviewed migration input/);
  assert.equal(readText(target), CONFIG);
}));

test('test_native_setup_is_local_idempotent_and_does_not_stage', withConsumer((c) => {
  apply(c, { portable: CONFIG });
  const original = snapshot(c.root);
  apply(c);
  apply(c, { check: true });
  assertTreeEqual(snapshot(c.root), original);
  assert.equal(
    readText(join(c.root, '.agents/memory/config.toml')),
    CONFIG,
  );
  const generated = readText(join(c.root, '.agents/memory/config.md'));
  assert.match(generated, /inspect the deployed tool schemas/);
  for (const retired of installer.RETIRED_MEMORY_SKILLS) {
    assert.ok(!generated.includes(retired));
    assert.ok(!existsSync(join(c.root, '.agents/skills', retired)));
  }
  const agents = readText(join(c.root, 'AGENTS.md'));
  assert.equal(agents.split(setup.START).length - 1, 1);
  assert.equal(setup.BLOCK, EXPECTED_MEMORY_BLOCK);
  assert.ok(agents.includes(EXPECTED_MEMORY_BLOCK));
  assert.ok(!agents.includes('agent-workflows:worktrees'));
  for (const name of setup.DEFAULT_SKILLS) {
    assert.ok(isSym(join(c.root, '.agents/skills', name)));
  }
  const ignored = spawnSync(
    'git',
    ['-C', c.root, 'check-ignore', '.agents/memory/config.toml'],
    { encoding: 'utf8' },
  );
  assert.equal(ignored.status, 0);
  assert.ok(!existsSync(join(c.root, '.codex/hooks.json')));
  assert.ok(!existsSync(join(c.root, '.agents/memory-pending')));
  assert.ok(!existsSync(join(c.root, '.agents/skills/workflow-memory')));
  const staged = git(c.root, ['diff', '--cached', '--name-only']);
  assert.equal(staged, '');
}));

test('test_setup_memory_sets_and_checks_local_submodule_recurse', withConsumer((c) => {
  apply(c, { portable: CONFIG });
  assert.deepEqual(localConfigValues(c.root, 'submodule.recurse'), ['true']);
  apply(c, { check: true });
  for (const value of [null, 'false', 'yes']) {
    setLocalConfig(c.root, 'submodule.recurse', value);
    const before = readFileSync(join(c.root, '.git/config'));
    const error = throwsRegex(
      () => apply(c, { check: true }),
      /submodule\.recurse.*git config --local submodule\.recurse true/,
    );
    assert.ok(
      error.message.includes(
        value === null ? 'unset' : `set to '${value}'`,
      ),
      error.message,
    );
    assert.deepEqual(readFileSync(join(c.root, '.git/config')), before);
    assert.deepEqual(
      localConfigValues(c.root, 'submodule.recurse'),
      value === null ? null : [value],
    );
  }
  setLocalConfig(c.root, 'submodule.recurse', 'true');
  apply(c, { check: true });
}));

test('test_user_can_choose_shareable_config_without_staging', withConsumer((c) => {
  apply(c, { portable: CONFIG, share_config: true });
  apply(c, { check: true, share_config: true });
  assert.equal(readText(join(c.root, '.gitignore')), 'existing-ignore\n');
  apply(c); // Explicitly select local mode later.
  const ignore = readText(join(c.root, '.gitignore'));
  apply(c, { share_config: true });
  assert.equal(readText(join(c.root, '.gitignore')), ignore);
}));

test('test_conflicts_and_legacy_hooks_fail_before_mutation', withConsumer((c) => {
  for (const mode of ['skill', 'hook', 'policy', 'config', 'worktrees']) {
    let target = '';
    if (mode === 'skill') {
      target = join(c.root, '.agents/skills/setup-basic-memory');
      mkdirSync(target, { recursive: true });
      writeText(join(target, 'SKILL.md'), 'local override');
    } else if (mode === 'hook') {
      target = join(c.root, '.codex/hooks.json');
      writeText(target, '{"command":"memory_lifecycle.py capture"}');
    } else if (mode === 'policy') {
      target = join(c.root, 'AGENTS.md');
      writeText(target, setup.START + '\ncustom policy\n' + setup.END);
    } else if (mode === 'config') {
      target = join(c.root, '.agents/memory/config.toml');
      writeText(target, CONFIG.replaceAll('pilot', 'different'));
    } else {
      target = join(c.root, 'AGENTS.md');
      writeText(
        target,
        '<!-- agent-workflows:worktrees:start -->\ncustom\n' +
          '<!-- agent-workflows:worktrees:end -->',
      );
    }
    const before = snapshot(c.root);
    throwsRegex(() => apply(c, { portable: CONFIG }));
    assertTreeEqual(snapshot(c.root), before);
    if (mode === 'skill') rmSync(target, { recursive: true });
    else unlinkSync(target);
    if (mode === 'policy' || mode === 'worktrees') {
      writeText(target, '# Consumer\n');
    }
  }
}));

test('test_memory_setup_migrates_exact_legacy_worktree_policy', withConsumer((c) => {
  const agents = join(c.root, 'AGENTS.md');
  const legacy =
    '<!-- agent-workflows:worktrees:start -->\n## Worktrees\n\n' +
    'Create a worktree only when requested by the user or selected through the harness.\n' +
    'Keep linked worktrees under `<main-checkout-parent>/worktrees/<project>/<task>/`.\n' +
    'Read `.agent-workflows/docs/worktrees.md` before creating, moving or removing a worktree.\n' +
    'After a verified PR merge, remove its task worktree once preservation checks pass;\n' +
    'submodules alone do not prevent cleanup. Preserve existing work and authorization.\n' +
    '<!-- agent-workflows:worktrees:end -->';
  const oldInstall =
    '# Consumer\nKeep this.\n\n' + legacy + '\n\n' + installer.COLLAB_BLOCK + '\n';
  writeText(agents, oldInstall);
  const before = snapshot(c.root);
  unlinkSync(join(c.root, installer.CAPABILITIES_FILE));
  throwsRegex(
    () => apply(c, { choice: null, portable: CONFIG, check: true }),
    /No Basic Memory choice recorded/,
  );
  assertTreeEqual(snapshot(c.root), before);
  installer.write_capabilities(c.root, 'enabled');
  // Missing routing is identified before any legacy migration concern.
  throwsRegex(
    () => apply(c, { choice: 'keep', portable: CONFIG, check: true }),
    /Missing memory routing/,
  );
  assertTreeEqual(snapshot(c.root), before);
  apply(c, { portable: CONFIG });
  const text = readText(agents);
  assert.match(text, /Keep this\./);
  assert.ok(text.includes(installer.COLLAB_BLOCK));
  assert.ok(!text.includes('agent-workflows:worktrees'));
  const after = snapshot(c.root);
  apply(c, { check: true });
  assertTreeEqual(snapshot(c.root), after);
  // A legacy block left behind by a later pin adoption is identified with
  // its markers and the deterministic repair.
  writeText(agents, text + '\n\n' + legacy + '\n');
  const preserved = snapshot(c.root);
  throwsRegex(
    () => apply(c, { choice: 'keep', check: true }),
    /Stale managed block in .*AGENTS\.md.*requires migration.*install --project \./,
  );
  assertTreeEqual(snapshot(c.root), preserved);
}));

test('test_check_identifies_each_missing_memory_artifact', withConsumer((c) => {
  // Missing routing requires reviewed input, never an invented one;
  // the tracked AGENTS.md flags lead the repair text and the legacy
  // --portable input stays documented.
  let before = snapshot(c.root);
  throwsRegex(
    () => apply(c, { check: true }),
    /Missing reviewed routing.*--write-project <vault>.*--portable <reviewed-config\.toml>.*do not invent routing/,
  );
  assertTreeEqual(snapshot(c.root), before);
  apply(c, { portable: CONFIG });

  // Missing generated instructions get the deterministic repair.
  unlinkSync(join(c.root, '.agents/memory/config.md'));
  before = snapshot(c.root);
  throwsRegex(
    () => apply(c, { check: true }),
    /Missing generated instructions: \.agents\/memory\/config\.md.*setup_memory --project \./,
  );
  assertTreeEqual(snapshot(c.root), before);
  apply(c); // the suggested repair restores the artifact

  // A missing managed policy block names its markers and the repair.
  const agents = join(c.root, 'AGENTS.md');
  const text = readText(agents);
  const start = text.indexOf(setup.START);
  const end = text.indexOf(setup.END) + setup.END.length;
  writeText(agents, text.slice(0, start) + text.slice(end));
  before = snapshot(c.root);
  throwsRegex(
    () => apply(c, { check: true }),
    /Missing memory policy block in AGENTS\.md \(markers `<!-- agent-workflows:memory:start -->`\/`<!-- agent-workflows:memory:end -->`\).*setup_memory --project \./,
  );
  assertTreeEqual(snapshot(c.root), before);
}));

test('test_previous_memory_policy_block_is_outdated_and_replaced', withConsumer((c) => {
  apply(c, { portable: CONFIG });
  cpSync(join(ROOT, 'scripts'), join(c.source, 'scripts'), {
    recursive: true,
  });
  cpSync(join(ROOT, 'bin'), join(c.source, 'bin'), { recursive: true });
  const agents = join(c.root, 'AGENTS.md');
  const currentAgents = readText(agents);
  assert.ok(currentAgents.includes(EXPECTED_MEMORY_BLOCK));
  writeText(
    agents,
    currentAgents.replace(EXPECTED_MEMORY_BLOCK, PREVIOUS_MEMORY_BLOCK),
  );
  const before = snapshot(c.root);
  const result = spawnSync(
    process.execPath,
    [join(c.source, 'scripts/setup_memory.ts'), '--project', c.root, '--check'],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.stderr, '');
  assert.match(
    result.stdout,
    /The memory policy block is outdated in AGENTS\.md/,
  );
  assert.ok(
    result.stdout.includes(
      `(markers \`${setup.START}\`/\`${setup.END}\`)`,
    ),
    result.stdout,
  );
  assert.ok(
    result.stdout.includes(
      'Repair from the consumer root: `node ' +
        '.agent-workflows/bin/agent-workflows.ts setup_memory --project .`',
    ),
    result.stdout,
  );
  assert.ok(!result.stdout.includes('Missing memory policy block'));
  assert.ok(!result.stdout.includes('needs reviewed migration'));
  assertTreeEqual(snapshot(c.root), before);
  assert.equal(
    readText(agents),
    currentAgents.replace(EXPECTED_MEMORY_BLOCK, PREVIOUS_MEMORY_BLOCK),
  );
  apply(c);
  assert.equal(readText(agents), currentAgents);
  const after = snapshot(c.root);
  apply(c, { check: true });
  assertTreeEqual(snapshot(c.root), after);
}));

test('test_previous_collaboration_block_is_outdated_through_memory_setup', withConsumer((c) => {
  apply(c, { portable: CONFIG });
  const agents = join(c.root, 'AGENTS.md');
  const installed = readText(agents);
  assert.ok(installed.includes(installer.COLLAB_BLOCK));
  writeText(
    agents,
    installed.replace(
      installer.COLLAB_BLOCK,
      installer.PREVIOUS_COLLAB_BLOCK,
    ),
  );
  const before = snapshot(c.root);
  throwsRegex(
    () => apply(c, { check: true }),
    /Outdated managed block\(s\) in .*AGENTS\.md: collaboration policy .*Repair from the consumer root: `node \.agent-workflows\/bin\/agent-workflows\.ts install --project \.`/,
  );
  assertTreeEqual(snapshot(c.root), before);

  apply(c);
  const repaired = readText(agents);
  assert.ok(repaired.includes(installer.COLLAB_BLOCK));
  assert.ok(!repaired.includes(installer.PREVIOUS_COLLAB_BLOCK));
  assert.ok(repaired.includes('Keep project rules.'));
  apply(c, { check: true });
  const after = snapshot(c.root);
  apply(c, { check: true });
  assertTreeEqual(snapshot(c.root), after);
}));

test('test_customized_and_malformed_memory_policy_blocks_refuse_without_rewrite', withConsumer((c) => {
  apply(c, { portable: CONFIG });
  const agents = join(c.root, 'AGENTS.md');
  const customized = setup.START + '\ncustom policy\n' + setup.END;
  const duplicated =
    setup.START + '\none\n' + setup.END + '\n' +
    setup.START + '\ntwo\n' + setup.END;
  const misordered = setup.END + '\nwrong order\n' + setup.START;
  for (const text of [customized, duplicated, misordered]) {
    writeText(agents, text);
    const before = snapshot(c.root);
    const expected = text === customized
      ? `Existing memory policy block in AGENTS.md` +
        ` (markers \`${setup.START}\`/\`${setup.END}\`)` +
        ' needs reviewed migration; see docs/memory/migration.md'
      : `Malformed memory policy block in AGENTS.md` +
        ` (markers \`${setup.START}\`/\`${setup.END}\`); preserve and review`;
    for (const check of [false, true]) {
      const error = throwsRegex(() => apply(c, { check }));
      assert.equal(error.message, expected);
      assertTreeEqual(snapshot(c.root), before);
      assert.equal(readText(agents), text);
    }
  }
}));

test('test_check_identifies_missing_ignore_entry_and_memory_links', withConsumer((c) => {
  apply(c, { portable: CONFIG, share_config: true });
  let before = snapshot(c.root);
  throwsRegex(
    () => apply(c, { check: true }),
    /Missing ignore entry `\/\.agents\/memory\/` in \.gitignore.*setup_memory --project \..*--share-config/,
  );
  assertTreeEqual(snapshot(c.root), before);
  // A missing skill link names its path and suggests the memory setup
  // command preserving the caller's flags.
  const link = join(c.root, '.agents/skills/setup-basic-memory');
  unlinkSync(link);
  before = snapshot(c.root);
  throwsRegex(
    () => apply(c, { check: true, claude_skills: true, share_config: true }),
    /Missing installation: .*setup-basic-memory.*Repair from the consumer root: `node \.agent-workflows\/bin\/agent-workflows\.ts setup_memory --project \. --claude-skills --share-config`/,
  );
  assertTreeEqual(snapshot(c.root), before);
  assert.ok(!existsSync(link));
}));

test('test_conflicting_memory_link_reports_actual_and_expected', withConsumer((c) => {
  apply(c, { portable: CONFIG });
  const link = join(c.root, '.agents/skills/setup-basic-memory');
  unlinkSync(link);
  symlinkSync(join(c.source, '.agents/skills/shape-issue'), link);
  const before = snapshot(c.root);
  throwsRegex(
    () => apply(c, { check: true }),
    /Conflicting memory skill link: .*setup-basic-memory resolves to .*shape-issue, expected .*setup-basic-memory; retarget it only after a reviewed decision/,
  );
  assertTreeEqual(snapshot(c.root), before);
  assert.equal(
    realpathSync(link),
    realpathSync(join(c.source, '.agents/skills/shape-issue')),
  );
}));

test('test_check_never_installs_and_local_overrides_are_refused', withConsumer((c) => {
  throwsRegex(() => apply(c, { portable: CONFIG, check: true }));
  assert.ok(!existsSync(join(c.root, '.agents/memory')));
  const local = join(c.root, '.agents/skills/setup-basic-memory');
  mkdirSync(local, { recursive: true });
  writeText(join(local, 'SKILL.md'), 'custom');
  const before = snapshot(c.root);
  throwsRegex(() => apply(c, { portable: CONFIG }), /Local skill override/);
  assertTreeEqual(snapshot(c.root), before);
  assert.equal(readText(join(local, 'SKILL.md')), 'custom');
}));

test('test_memory_default_selects_dedicated_skill_and_preserves_old_selections', withConsumer((c) => {
  assert.deepEqual(setup.DEFAULT_SKILLS, installer.MEMORY_SKILLS);
  // A prior workflow selection is outside this helper's write set and
  // remains installed.
  const oldSetup = join(c.root, '.agents/skills/setup-agent-workflows');
  mkdirSync(dirname(oldSetup), { recursive: true });
  symlinkSync(join(c.source, '.agents/skills/setup-agent-workflows'), oldSetup);
  apply(c, { portable: CONFIG });
  assert.ok(isSym(oldSetup));
  assert.ok(isSym(join(c.root, '.agents/skills/setup-basic-memory')));
  apply(c, { check: true });
  assert.ok(isSym(oldSetup));
}));

test('test_unknown_choice_never_enables_memory', withConsumer((c) => {
  const before = snapshot(c.root);
  throwsRegex(
    () => apply(c, { choice: null, portable: CONFIG }),
    /No Basic Memory choice recorded/,
  );
  assertTreeEqual(snapshot(c.root), before);
  assert.ok(!existsSync(join(c.root, '.agents/skills/setup-basic-memory')));
  assert.ok(!existsSync(join(c.root, '.agents/memory')));
  assert.ok(
    !readText(join(c.root, 'AGENTS.md')).includes(setup.START),
  );
}));

test('test_declined_choice_is_never_silently_overridden', withConsumer((c) => {
  installer.write_capabilities(c.root, 'declined');
  const before = snapshot(c.root);
  throwsRegex(() => apply(c, { choice: 'declined', portable: CONFIG }), /declined/);
  throwsRegex(() => apply(c, { choice: 'declined', check: true }), /declined/);
  assertTreeEqual(snapshot(c.root), before);
  assert.ok(!existsSync(join(c.root, '.agents/memory')));
  assert.ok(!existsSync(join(c.root, '.agents/skills/setup-basic-memory')));
  assert.ok(!readText(join(c.root, 'AGENTS.md')).includes(setup.START));
  assert.ok(
    !readText(join(c.root, '.gitignore')).includes('/.agents/memory/'),
  );
}));

test('test_malformed_capabilities_file_is_reported', withConsumer((c) => {
  writeText(
    join(c.root, installer.CAPABILITIES_FILE),
    '{"schema_version": 1, "memory": "maybe"}',
  );
  const before = snapshot(c.root);
  throwsRegex(
    () => apply(c, { choice: 'keep', portable: CONFIG }),
    /preserve and review/,
  );
  assertTreeEqual(snapshot(c.root), before);
}));

test('test_invalid_routing_and_escaping_paths_are_rejected', withConsumer((c) => {
  for (const content of [
    CONFIG.replace('schema_version = 2', 'schema_version = 1'),
    CONFIG.replace('write_project = "pilot"', 'write_project = "other"'),
    CONFIG.replace('other-project', 'shared-engineering'),
    CONFIG + 'file_root = "/example/storage"\n',
    CONFIG.replace('"other-project"', '1'),
  ]) {
    const before = snapshot(c.root);
    throwsRegex(() => apply(c, { portable: content }));
    assertTreeEqual(snapshot(c.root), before);
  }
  const outside = join(c.temp, 'outside');
  mkdirSync(outside, { recursive: true });
  mkdirSync(join(c.root, '.agents'), { recursive: true });
  symlinkSync(outside, join(c.root, '.agents/memory'));
  throwsRegex(() => apply(c, { portable: CONFIG }));
  assert.equal(readdirSync(outside).length, 0);
}));

test('test_workspace_qualified_scopes_are_accepted_and_kept_verbatim', withConsumer((c) => {
  const qualified = CONFIG
    .replace('write_project = "pilot"', 'write_project = "team/pilot"')
    .replace('["pilot", "shared-engineering"]', '["team/pilot", "shared-engineering"]')
    .replace('"other-project"', '"personal/other-project"');
  const result = apply(c, { portable: qualified });
  assert.equal(
    (result['memory'] as Record<string, unknown>)['write_project'],
    'team/pilot',
  );
  assert.equal(
    readText(join(c.root, '.agents/memory/config.toml')),
    qualified,
  );
  const generated = readText(join(c.root, '.agents/memory/config.md'));
  assert.ok(generated.includes('Write project: `team/pilot`.'));
  assert.ok(generated.includes('"personal/other-project"'));
  apply(c, { check: true });
}));

test('test_malformed_qualified_scopes_and_qualified_identity_are_rejected', withConsumer((c) => {
  for (const content of [
    CONFIG.replace('"other-project"', '"a/b/c"'),
    CONFIG.replace('"other-project"', '"/other-project"'),
    CONFIG.replace('"other-project"', '"team/"'),
    CONFIG.replace('"other-project"', '"Team/other-project"'),
    CONFIG.replace('id = "pilot"', 'id = "team/pilot"'),
  ]) {
    throwsRegex(() => apply(c, { portable: content }));
    assert.ok(!existsSync(join(c.root, '.agents/memory/config.toml')));
  }
}));

test('test_consumer_moves_off_vendored_skills_in_one_setup_run', withConsumer((c) => {
  apply(c, { portable: CONFIG, claude_skills: true });
  const instructions = join(c.root, '.agents/memory/config.md');
  const current = readText(instructions);
  // Pinned output of the 0.2.1 generator, not derived from current code.
  const vendored = readText(
    join(ROOT, 'tests/fixtures/native-memory-v2-vendored-config.md'),
  );
  assert.ok(vendored.includes('`memory-capture`'));
  assert.deepEqual(setup.previous_generated(current), [
    vendored,
    readText(join(ROOT, 'tests/fixtures/native-memory-v2-config.md')),
  ]);
  writeText(instructions, vendored);
  const links: string[] = [];
  for (const directory of ['.agents/skills', '.claude/skills']) {
    for (const name of installer.RETIRED_MEMORY_SKILLS) {
      const link = join(c.root, directory, name);
      symlinkSync(join('../../.agent-workflows/.agents/skills', name), link);
      links.push(link);
    }
  }
  const before = snapshot(c.root);
  throwsRegex(
    () => apply(c, { check: true, claude_skills: true }),
    /Stale generated instructions/,
  );
  writeText(instructions, current);
  throwsRegex(
    () => apply(c, { check: true, claude_skills: true }),
    /Retired memory skill link/,
  );
  assert.ok(links.every((link) => isSym(link)));
  writeText(instructions, vendored);
  assertTreeEqual(snapshot(c.root), before);
  apply(c, { claude_skills: true });
  assert.ok(!links.some((link) => isSym(link)));
  assert.equal(readText(instructions), current);
  assert.equal(
    readText(join(c.root, '.agents/memory/config.toml')),
    CONFIG,
  );
  apply(c, { check: true, claude_skills: true });
}));

test('test_upstream_installed_skills_are_not_conflicts', withConsumer((c) => {
  const skills = join(c.root, '.agents/skills');
  const claude = join(c.root, '.claude/skills');
  mkdirSync(claude, { recursive: true });
  for (const name of installer.RETIRED_MEMORY_SKILLS) {
    mkdirSync(join(skills, name), { recursive: true });
    writeText(join(skills, name, 'SKILL.md'), `# upstream ${name}\n`);
    symlinkSync(join('../../.agents/skills', name), join(claude, name));
  }
  apply(c, { portable: CONFIG, claude_skills: true });
  apply(c, { check: true, claude_skills: true });
  for (const name of installer.RETIRED_MEMORY_SKILLS) {
    assert.equal(
      readText(join(skills, name, 'SKILL.md')),
      `# upstream ${name}\n`,
    );
    assert.equal(
      realpathSync(join(claude, name)),
      realpathSync(join(skills, name)),
    );
  }
}));

test('test_subdirectory_root_is_rejected', withConsumer((c) => {
  const child = join(c.root, 'src');
  mkdirSync(child);
  throwsRegex(() => setup.setup(c.source, child, { portable: CONFIG }));
}));

test('test_retired_shared_link_requires_migration_without_mutation', withConsumer((c) => {
  const retired = join(c.root, '.agents/skills/workflow-memory');
  mkdirSync(dirname(retired), { recursive: true });
  symlinkSync(join(c.source, '.agents/skills/workflow-memory'), retired);
  const before = snapshot(c.root);
  throwsRegex(() => apply(c, { portable: CONFIG }), /retired shared/);
  assertTreeEqual(snapshot(c.root), before);
  assert.ok(isSym(retired));
  unlinkSync(retired);
  apply(c, { portable: CONFIG });
  assert.ok(!isSym(retired));
}));

test('test_retired_skill_selection_is_rejected_at_cli_too', withConsumer((c) => {
  const result = spawnSync(
    process.execPath,
    [SETUP_SCRIPT, '--project', c.root, '--skills', 'workflow-memory'],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /--skills was removed/);
  assert.ok(!existsSync(join(c.root, '.agents/memory')));
}));

test('test_connections_cli_requires_worktree_root', withConsumer((c) => {
  // The standalone CLI's git gate is stricter than setup()'s: a
  // subdirectory of a worktree and a directory outside Git both refuse
  // before any connection handling.
  const child = join(c.root, 'src');
  mkdirSync(child);
  const plain = join(c.temp, 'plain');
  mkdirSync(plain);
  for (const project of [child, plain]) {
    const result = spawnSync(
      process.execPath,
      [CONNECTIONS_SCRIPT, '--project', project],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 1, project);
    assert.equal(
      result.stderr,
      'Project must be the active worktree root\n',
    );
    assert.equal(result.stdout, '');
  }
}));

test('test_cli_short_help_tails_print_help', () => {
  for (const script of [SETUP_SCRIPT, CONNECTIONS_SCRIPT]) {
    for (const arg of ['-h', '--help', '-hfoo', '-hh', '-hx']) {
      const result = spawnSync(process.execPath, [script, arg], {
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, `${script} ${arg}`);
      assert.match(result.stdout, /^usage: /);
    }
    // `=`-separated and `-`-leading remainders stay argparse errors.
    for (const arg of ['-h=foo', '-h-x']) {
      const result = spawnSync(process.execPath, [script, arg], {
        encoding: 'utf8',
      });
      assert.equal(result.status, 2, `${script} ${arg}`);
      assert.match(result.stderr, /ignored explicit argument/);
    }
  }
});

test('test_unrelated_edits_and_staging_are_preserved', withConsumer((c) => {
  const unrelated = join(c.root, 'product.txt');
  writeText(unrelated, 'staged product work');
  git(c.root, ['add', 'product.txt']);
  apply(c, { portable: CONFIG });
  const result = git(c.root, ['diff', '--cached', '--name-only']);
  assert.equal(result.trim(), 'product.txt');
  assert.equal(readText(unrelated), 'staged product work');
}));

test('test_previous_v2_instructions_upgrade_without_changing_scopes', withConsumer((c) => {
  apply(c, { portable: CONFIG });
  const instructions = join(c.root, '.agents/memory/config.md');
  const previous = readText(
    join(ROOT, 'tests/fixtures/native-memory-v2-config.md'),
  );
  writeText(instructions, previous);
  const agents = join(c.root, 'AGENTS.md');
  writeText(agents, readText(agents) + '\nKeep local routing prose.\n');
  const before = snapshot(c.root);
  throwsRegex(
    () => apply(c, { check: true }),
    /Stale generated instructions: \.agents\/memory\/config\.md.*setup_memory --project \./,
  );
  assertTreeEqual(snapshot(c.root), before);
  apply(c);
  const after = snapshot(c.root);
  const changed = new Set(
    [...before.keys()].filter((name) => !before.get(name)!.equals(after.get(name)!)),
  );
  for (const name of after.keys()) {
    if (!before.has(name)) changed.add(name);
  }
  assert.deepEqual(changed, new Set(['.agents/memory/config.md']));
  assert.equal(
    readText(join(c.root, '.agents/memory/config.toml')),
    CONFIG,
  );
  assert.notEqual(readText(instructions), previous);
  apply(c);
  apply(c, { check: true });
  assertTreeEqual(snapshot(c.root), after);
}));

test('test_customized_previous_instructions_are_not_upgraded', withConsumer((c) => {
  apply(c, { portable: CONFIG });
  const instructions = join(c.root, '.agents/memory/config.md');
  const previous = readText(
    join(ROOT, 'tests/fixtures/native-memory-v2-config.md'),
  );
  writeText(instructions, previous + '\nConsumer-specific instructions.\n');
  const before = snapshot(c.root);
  for (const check of [false, true]) {
    throwsRegex(
      () => apply(c, { check }),
      /Customized memory instructions/,
    );
    assertTreeEqual(snapshot(c.root), before);
  }
}));

test('test_setup_and_check_accept_any_recorded_server_name', withConsumer((c) => {
  for (const server of ['basic_memory', 'basic_memory_nas', 'team-memory']) {
    const config = CONFIG.replace('basic_memory_nas', server);
    apply(c, { portable: config });
    assert.equal(
      readText(join(c.root, '.agents/memory/config.toml')),
      config,
    );
    const generated = readText(join(c.root, '.agents/memory/config.md'));
    assert.ok(generated.includes(`MCP server \`${server}\``));
    apply(c, { check: true });
    for (const artifact of ['config.toml', 'config.md']) {
      unlinkSync(join(c.root, '.agents/memory', artifact));
    }
  }
}));

test('test_renamed_mcp_server_regenerates_only_the_server_name', withConsumer((c) => {
  apply(c, { portable: CONFIG });
  const instructions = join(c.root, '.agents/memory/config.md');
  const previous = readText(instructions);
  const target = join(c.root, '.agents/memory/config.toml');
  const renamed = CONFIG.replace('basic_memory_nas', 'basic_memory');
  writeText(target, renamed);
  const before = snapshot(c.root);
  // Untouched generated text under the old name is stale, not customized.
  throwsRegex(() => apply(c, { check: true }), /Stale generated instructions/);
  assertTreeEqual(snapshot(c.root), before);
  assert.equal(setup.expected_instructions(c.root)[1], 'stale');
  apply(c);
  const after = snapshot(c.root);
  const changed = new Set(
    [...before.keys()].filter((name) => !before.get(name)!.equals(after.get(name)!)),
  );
  for (const name of after.keys()) {
    if (!before.has(name)) changed.add(name);
  }
  assert.deepEqual(changed, new Set(['.agents/memory/config.md']));
  assert.equal(
    readText(instructions),
    previous.replace('`basic_memory_nas`', '`basic_memory`'),
  );
  assert.equal(readText(target), renamed);
  apply(c, { check: true });
}));

test('test_renamed_mcp_server_preserves_customized_instructions', withConsumer((c) => {
  apply(c, { portable: CONFIG });
  const instructions = join(c.root, '.agents/memory/config.md');
  writeText(instructions, readText(instructions) + 'Local note.\n');
  writeText(
    join(c.root, '.agents/memory/config.toml'),
    CONFIG.replace('basic_memory_nas', 'basic_memory'),
  );
  const before = snapshot(c.root);
  assert.equal(setup.expected_instructions(c.root)[1], 'customized');
  for (const check of [false, true]) {
    throwsRegex(
      () => apply(c, { check }),
      /Customized memory instructions/,
    );
    assertTreeEqual(snapshot(c.root), before);
  }
}));

test('test_instruction_upgrade_waits_for_full_install_preflight', withConsumer((c) => {
  apply(c, { portable: CONFIG });
  const instructions = join(c.root, '.agents/memory/config.md');
  writeText(
    instructions,
    readText(join(ROOT, 'tests/fixtures/native-memory-v2-config.md')),
  );
  const conflict = join(c.root, '.agents/skills/setup-basic-memory');
  unlinkSync(conflict);
  mkdirSync(conflict);
  writeText(join(conflict, 'SKILL.md'), 'Local override');
  const before = snapshot(c.root);
  throwsRegex(() => apply(c), /Local skill override/);
  assertTreeEqual(snapshot(c.root), before);
}));

test('test_no_server_record_keeps_generated_instructions_byte_identical', withConsumer((c) => {
  apply(c, { portable: CONN_CONFIG });
  assert.equal(
    readText(join(c.root, '.agents/memory/config.md')),
    readText(join(ROOT, 'tests/fixtures/native-memory-v2-current-config.md')),
  );
}));

test('test_server_record_is_generated_into_instructions_and_checked', withConsumer((c) => {
  apply(c, { portable: CONFIG + SERVER_RECORD });
  assert.equal(
    readText(join(c.root, '.agents/memory/config.toml')),
    CONFIG + SERVER_RECORD,
  );
  const generated = readText(join(c.root, '.agents/memory/config.md'));
  assert.match(generated, /Recorded Basic Memory server release: `1\.0\.0`/);
  assert.match(generated, /confirmed on\s+2026-11-16/);
  assert.match(
    generated,
    /The version in the MCP handshake is not the Basic Memory release\./,
  );
  assert.match(
    generated,
    /agent-workflows:memory-server-release: \{"release":"1\.0\.0","confirmed_on":"2026-11-16"\}/,
  );
  for (const result of [apply(c), apply(c, { check: true })]) {
    assert.deepEqual(result['server'], {
      release: '1.0.0',
      confirmed_on: '2026-11-16',
    });
  }
  assert.equal(readText(join(c.root, '.agents/memory/config.md')), generated);
}));

test('test_combined_routing_changes_are_stale_and_edits_stay_customized', withConsumer((c) => {
  const target = join(c.root, '.agents/memory/config.toml');
  const instructions = join(c.root, '.agents/memory/config.md');
  const servers = ['', SERVER_RECORD, SERVER_RECORD.replace('1.0.0', '1.0.1')];
  const connections = [
    '',
    '[connection]\nclients = ["claude"]\n',
    '[connection]\nclients = ["claude", "codex"]\n',
  ];
  const variants = servers.flatMap((server) =>
    connections.flatMap((connection) =>
      ['basic_memory', 'other_memory'].map(
        (name) =>
          CONFIG.replace(
            /^mcp_server = .*$/m,
            `mcp_server = "${name}"`,
          ) + connection + server,
      ),
    ),
  );
  mkdirSync(dirname(target), { recursive: true });
  for (const before of variants) {
    writeText(target, before);
    const [generated] = setup.expected_instructions(c.root);
    for (const after of variants) {
      writeText(target, after);
      writeText(instructions, generated);
      assert.equal(
        setup.expected_instructions(c.root)[1],
        before === after ? 'current' : 'stale',
        `${before}\n=>\n${after}`,
      );
      writeText(
        instructions,
        generated.replace('"confirmed_on":"2026', '"confirmed_on":"x'),
      );
      if (before.includes('[server]')) {
        assert.equal(setup.expected_instructions(c.root)[1], 'customized');
      }
      writeText(instructions, generated + 'Owner note.\n');
      assert.equal(setup.expected_instructions(c.root)[1], 'customized');
    }
  }
}));

test('test_server_record_add_change_and_remove_are_stale_not_customized', withConsumer((c) => {
  apply(c, { portable: CONN_CONFIG });
  const target = join(c.root, '.agents/memory/config.toml');
  const instructions = join(c.root, '.agents/memory/config.md');
  writeText(target, CONN_CONFIG + SERVER_RECORD);
  assert.equal(setup.expected_instructions(c.root)[1], 'stale');
  throwsRegex(() => apply(c, { check: true }), /Stale generated instructions/);
  apply(c);
  assert.match(readText(instructions), /server release: `1\.0\.0`/);

  writeText(target, CONN_CONFIG + SERVER_RECORD.replace('1.0.0', '1.0.1'));
  assert.equal(setup.expected_instructions(c.root)[1], 'stale');
  apply(c);
  assert.match(readText(instructions), /server release: `1\.0\.1`/);

  writeText(target, CONN_CONFIG);
  assert.equal(setup.expected_instructions(c.root)[1], 'stale');
  apply(c);
  assert.equal(
    readText(instructions),
    readText(join(ROOT, 'tests/fixtures/native-memory-v2-current-config.md')),
  );
  apply(c, { check: true });
}));

test('test_invalid_server_record_is_rejected_before_setup_writes', withConsumer((c) => {
  apply(c, { portable: CONFIG });
  writeText(
    join(c.root, '.agents/memory/config.toml'),
    CONFIG + '[server]\nrelease = "1.0.0"\n',
  );
  const before = snapshot(c.root);
  throwsRegex(() => apply(c), /server\.confirmed_on/);
  assertTreeEqual(snapshot(c.root), before);
  writeText(
    join(c.root, '.agents/memory/config.toml'),
    CONFIG + '[server]\nrelease = "1.0.0"\nconfirmed_on = 2026-02-30\n',
  );
  const invalidDate = snapshot(c.root);
  throwsRegex(() => apply(c), /config\.toml: .*invalid date/);
  assertTreeEqual(snapshot(c.root), invalidDate);
}));

test('test_portable_input_preserves_release_recorded_in_generated_routing', withConsumer((c) => {
  apply(c, { portable: CONFIG + SERVER_RECORD });
  const generated = readText(join(c.root, '.agents/memory/config.md'));
  unlinkSync(join(c.root, '.agents/memory/config.toml'));
  const restored = apply(c, { portable: CONFIG });
  assert.match(
    (restored['warnings'] as string[]).join(' '),
    /restored release 1\.0\.0 \(confirmed on 2026-11-16\)/,
  );
  assert.equal(
    readText(join(c.root, '.agents/memory/config.toml')),
    CONFIG + '\n' + SERVER_RECORD,
  );
  assert.equal(readText(join(c.root, '.agents/memory/config.md')), generated);
  assert.deepEqual(
    readdirSync(join(c.root, '.agents/memory')).sort(),
    ['config.md', 'config.toml'],
  );
  apply(c, { check: true });
}));

// --- ConnectionTests methods deferred from #113 --------------------------------
// `tests/test_memory_connections.py` keeps these names; their assertions are
// `setup_memory`/`run_connections` behaviour.

test('test_optin_upgrade_of_existing_routing_is_stale_not_customized', withConsumer((c) => {
  c.writeProfile();
  c.trust();
  apply(c, { portable: CONN_CONFIG });
  writeText(join(c.root, '.agents/memory/config.toml'), CONN_CONFIG + CONNECTIONS);
  throwsRegex(() => apply(c, { check: true }), /Stale generated instructions/);
  apply(c);
  assert.ok(existsSync(join(c.root, '.mcp.json')));
  apply(c, { check: true });
}));

test('test_v050_connection_routing_is_stale_not_customized', withConsumer((c) => {
  enable(c);
  const instructions = join(c.root, '.agents/memory/config.md');
  const current = readText(instructions);
  // The exact text that releases v0.4.0 through v0.5.0 of the earlier
  // private repository generated: the same paragraph
  // naming the Python helper (#139).
  const python = current.replace(
    '`setup_memory_connections`',
    '`setup_memory_connections.py`',
  );
  assert.notEqual(python, current);
  writeText(instructions, python);
  assert.equal(setup.expected_instructions(c.root)[1], 'stale');
  const before = snapshot(c.root);
  throwsRegex(
    () => apply(c, { check: true }),
    /Stale generated instructions/,
  );
  assertTreeEqual(snapshot(c.root), before);
  apply(c);
  assert.equal(readText(instructions), current);
  const after = snapshot(c.root);
  const changed = new Set(
    [...before.keys()].filter(
      (name) => !before.get(name)!.equals(after.get(name)!),
    ),
  );
  for (const name of after.keys()) {
    if (!before.has(name)) changed.add(name);
  }
  assert.deepEqual(changed, new Set(['.agents/memory/config.md']));
  apply(c, { check: true });
}));

test('test_v050_connection_routing_with_edits_stays_customized', withConsumer((c) => {
  enable(c);
  const instructions = join(c.root, '.agents/memory/config.md');
  const python = readText(instructions).replace(
    '`setup_memory_connections`',
    '`setup_memory_connections.py`',
  );
  writeText(instructions, python + '\nConsumer-specific instructions.\n');
  const before = snapshot(c.root);
  assert.equal(setup.expected_instructions(c.root)[1], 'customized');
  for (const check of [false, true]) {
    throwsRegex(
      () => apply(c, { check }),
      /Customized memory instructions/,
    );
    assertTreeEqual(snapshot(c.root), before);
  }
}));

test('test_stale_or_customized_instructions_block_worktree_render', withConsumer((c) => {
  enable(c);
  const instructions = join(c.root, '.agents/memory/config.md');
  writeText(instructions, readText(instructions) + 'Local note.\n');
  throwsRegex(() => runConn(c), /customized/);
}));

test('test_unknown_and_duplicate_clients_are_rejected', withConsumer((c) => {
  c.writeProfile();
  for (const selection of [
    '[connection]\nclients = ["devin"]\n',
    '[connection]\nclients = ["grok"]\n',
    '[connection]\nclients = ["claude", "claude"]\n',
    '[connection]\nclients = "claude"\n',
    '[connection]\nother = ["claude"]\n',
  ]) {
    throwsRegex(() => apply(c, { portable: CONN_CONFIG + selection }));
    assert.ok(!existsSync(join(c.root, '.mcp.json')));
  }
}));

// --- Claude auto-memory opt-in (issue #15) ------------------------------------

const LOCAL_SETTINGS = '.claude/settings.local.json';

function localSettings(c: Consumer): string {
  return join(c.root, LOCAL_SETTINGS);
}

test(
  'test_claude_auto_memory_optin_merges_and_is_idempotent',
  withConsumer((c) => {
    apply(c, {
      portable: CONFIG,
      claude_skills: true,
      claude_auto_memory: 'off',
    });
    const local = localSettings(c);
    assert.equal(readText(local), '{\n  "autoMemoryEnabled": false\n}\n');
    assert.match(
      readText(join(c.root, '.agents/memory/config.toml')),
      /\[claude\]\nauto_memory = "off"\n?$/,
    );
    // The generated instructions do not change: the record lives in
    // the reviewed routing input alone.
    assert.ok(
      !readText(join(c.root, '.agents/memory/config.md')).includes('claude'),
    );
    // The merge preserves existing formatting as well as unrelated keys.
    writeFileSync(local, '{\r\n\t"other": true,\r\n\t"nested": {"a": 1}\r\n}\r\n');
    apply(c, { claude_skills: true });
    assert.equal(
      readFileSync(local, 'utf8'),
      '{\r\n\t"other": true,\r\n\t"nested": {"a": 1},\r\n' +
        '\t"autoMemoryEnabled": false\r\n}\r\n',
    );
    writeFileSync(local, '{"autoMemoryEnabled" : {"old":[true]}, "other":3}');
    apply(c, { claude_skills: true });
    assert.equal(
      readFileSync(local, 'utf8'),
      '{"autoMemoryEnabled" : false, "other":3}',
    );
    const original = snapshot(c.root);
    apply(c, { claude_skills: true });
    apply(c, { claude_skills: true, claude_auto_memory: 'off' });
    apply(c, { claude_skills: true, check: true });
    assertTreeEqual(snapshot(c.root), original);
  }),
);

test(
  'test_claude_auto_memory_refuses_owner_choices_without_writes',
  withConsumer((c) => {
    const local = localSettings(c);
    const scenarios: [string, () => void, RegExp][] = [
      [
        'tracked',
        () => {
          writeText(local, '{}\n');
          git(c.root, ['add', LOCAL_SETTINGS]);
        },
        /tracked by Git.*git rm --cached/s,
      ],
      [
        'invalid',
        () => writeText(local, '{not json\n'),
        /Unparseable settings\.local\.json/,
      ],
      [
        'explicit-true',
        () => writeText(local, '{\n  "autoMemoryEnabled": true\n}\n'),
        /autoMemoryEnabled: true.*explicit/s,
      ],
      [
        'non-dict',
        () => writeText(local, '[1, 2]\n'),
        /Unexpected settings\.local\.json shape/,
      ],
    ];
    for (const [name, arrange, pattern] of scenarios) {
      arrange();
      const before = snapshot(c.root);
      const caught = throwsRegex(
        () =>
          apply(c, {
            portable: CONFIG,
            claude_skills: true,
            claude_auto_memory: 'off',
          }),
        pattern,
      );
      assert.ok(caught.message.length > 0, name);
      assertTreeEqual(snapshot(c.root), before);
      // The refusal also fires in --check mode without writing.
      throwsRegex(
        () =>
          apply(c, {
            portable: CONFIG,
            claude_skills: true,
            claude_auto_memory: 'off',
            check: true,
          }),
        pattern,
      );
      assertTreeEqual(snapshot(c.root), before);
      if (name === 'tracked') {
        git(c.root, ['rm', '--cached', '-q', LOCAL_SETTINGS]);
      }
      unlinkSync(local);
    }
    assert.ok(!existsSync(local));
  }),
);

test(
  'test_claude_auto_memory_rerun_replays_recorded_optin',
  withConsumer((c) => {
    apply(c, {
      portable: CONFIG,
      claude_skills: true,
      claude_auto_memory: 'off',
    });
    const local = localSettings(c);
    // An update-style rerun (no flag) re-applies the key after removal.
    writeText(local, '{}\n');
    apply(c, { claude_skills: true });
    assert.equal(readText(local), '{"autoMemoryEnabled": false}\n');
    unlinkSync(local);
    apply(c, { claude_skills: true });
    assert.equal(readText(local), '{\n  "autoMemoryEnabled": false\n}\n');
  }),
);

test(
  'test_claude_auto_memory_check_warns_and_fails_as_documented',
  withConsumer((c) => {
    const local = localSettings(c);
    apply(c, { portable: CONFIG, claude_skills: true });
    // Not opted in: --check warns that auto memory is on and names the
    // flag, exits 0, and writes nothing.
    const before = snapshot(c.root);
    let result = apply(c, { claude_skills: true, check: true }) as {
      warnings?: string[];
    };
    const offWarnings = result.warnings ?? [];
    assert.ok(
      offWarnings.some(
        (warning) =>
          warning.includes('auto memory is on') &&
          warning.includes('--claude-auto-memory off'),
      ),
      offWarnings.join('\n'),
    );
    assert.ok(
      offWarnings.some((warning) => warning.includes('--settings')),
      offWarnings.join('\n'),
    );
    assertTreeEqual(snapshot(c.root), before);
    assert.ok(!existsSync(local));
    // Opt in; a missing or non-false file fails the check with a repair.
    apply(c, { claude_skills: true, claude_auto_memory: 'off' });
    const afterOptIn = snapshot(c.root);
    unlinkSync(local);
    throwsRegex(
      () => apply(c, { claude_skills: true, check: true }),
      /auto memory is not disabled.*settings\.local\.json is missing.*setup_memory/s,
    );
    assert.ok(!existsSync(local));
    writeText(local, '{}\n');
    throwsRegex(
      () => apply(c, { claude_skills: true, check: true }),
      /auto memory is not disabled.*does not set `autoMemoryEnabled: false`/s,
    );
    assert.equal(readText(local), '{}\n');
    // Current file: the check passes and reports the managed win.
    writeText(local, '{\n  "autoMemoryEnabled": false\n}\n');
    c.writeManaged('{\n  "autoMemoryEnabled": true\n}\n');
    result = apply(c, { claude_skills: true, check: true }) as {
      warnings?: string[];
    };
    assert.ok(
      (result.warnings ?? []).some(
        (warning) =>
          warning.includes('managed settings') &&
          warning.includes('auto memory stays enabled'),
      ),
      (result.warnings ?? []).join('\n'),
    );
    // A managed file that cannot be inspected is a warning.
    writeText(c.managedSettings, '{not json\n');
    result = apply(c, { claude_skills: true, check: true }) as {
      warnings?: string[];
    };
    assert.ok(
      (result.warnings ?? []).some((warning) =>
        warning.includes('cannot be inspected'),
      ),
      (result.warnings ?? []).join('\n'),
    );
    unlinkSync(c.managedSettings);
    // The session env var overrides the local file in either direction.
    c.setEnv({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0' });
    result = apply(c, { claude_skills: true, check: true }) as {
      warnings?: string[];
    };
    assert.ok(
      (result.warnings ?? []).some(
        (warning) =>
          warning.includes('CLAUDE_CODE_DISABLE_AUTO_MEMORY') &&
          warning.includes('enabled'),
      ),
      (result.warnings ?? []).join('\n'),
    );
    c.setEnv({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
    result = apply(c, { claude_skills: true, check: true }) as {
      warnings?: string[];
    };
    assert.ok(
      (result.warnings ?? []).some(
        (warning) =>
          warning.includes('CLAUDE_CODE_DISABLE_AUTO_MEMORY') &&
          warning.includes('disables auto memory'),
      ),
      (result.warnings ?? []).join('\n'),
    );
    c.setEnv({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: 'banana' });
    result = apply(c, { claude_skills: true, check: true }) as {
      warnings?: string[];
    };
    assert.ok(
      (result.warnings ?? []).some((warning) =>
        warning.includes('not a documented value'),
      ),
      (result.warnings ?? []).join('\n'),
    );
    c.setEnv({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: undefined });
    assertTreeEqual(snapshot(c.root), afterOptIn);
  }),
);

test(
  'test_claude_auto_memory_not_on_when_already_disabled',
  withConsumer((c) => {
    // A user-level `autoMemoryEnabled: false` already disables auto
    // memory; the not-opted-in warning does not claim it is on.
    writeText(
      join(c.home, '.claude/settings.json'),
      '{\n  "autoMemoryEnabled": false\n}\n',
    );
    apply(c, { portable: CONFIG, claude_skills: true });
    const result = apply(c, { claude_skills: true, check: true }) as {
      warnings?: string[];
    };
    assert.ok(
      !(result.warnings ?? []).some((warning) =>
        warning.includes('auto memory is on'),
      ),
      (result.warnings ?? []).join('\n'),
    );
  }),
);

test(
  'test_claude_auto_memory_inert_for_declined_and_non_claude',
  withConsumer((c) => {
    const local = localSettings(c);
    // The flag requires the Claude adapter.
    throwsRegex(
      () => apply(c, { portable: CONFIG, claude_auto_memory: 'off' }),
      /--claude-auto-memory requires --claude-skills/,
    );
    assert.ok(!existsSync(local));
    assert.ok(!existsSync(join(c.root, '.agents/memory/config.toml')));
    // Memory declined: the helper refuses before any memory write.
    installer.write_capabilities(c.root, 'declined');
    throwsRegex(() =>
      apply(c, {
        choice: 'keep',
        portable: CONFIG,
        claude_skills: true,
        claude_auto_memory: 'off',
      }),
    );
    installer.write_capabilities(c.root, 'enabled');
    assert.ok(!existsSync(local));
    // A recorded opt-in without --claude-skills never writes the file.
    apply(c, {
      portable: CONFIG,
      claude_skills: true,
      claude_auto_memory: 'off',
    });
    unlinkSync(local);
    apply(c);
    apply(c, { check: true });
    assert.ok(!existsSync(local));
  }),
);

test('test_claude_auto_memory_flag_errors_at_cli', withConsumer((c) => {
  for (const [args, pattern, status] of [
    [
      ['--project', c.root, '--claude-auto-memory', 'on'],
      /invalid choice: 'on'/,
      2,
    ],
    [
      ['--project', c.root, '--claude-auto-memory', 'off'],
      /requires --claude-skills/,
      2,
    ],
    [
      ['--project', c.root, '--claude-auto-memory'],
      /expected one argument/,
      2,
    ],
  ] as [string[], RegExp, number][]) {
    const result = spawnSync(process.execPath, [SETUP_SCRIPT, ...args], {
      encoding: 'utf8',
    });
    assert.equal(result.status, status, args.join(' '));
    assert.match(result.stderr, pattern);
  }
  assert.ok(!existsSync(join(c.root, '.agents/memory')));
}));

// ---------------------------------------------------------------------------
// Tracked AGENTS.md vault routing (issue #93): fresh --write-project setup,
// idempotent rerun/--check, non-destructive --migrate-to-agents-md, and the
// refusal matrix shared by the CLI parser and setup_preflight.
// ---------------------------------------------------------------------------

test(
  'test_tracked_agents_md_setup_writes_only_agents_md',
  withConsumer((c) => {
    const before = snapshot(c.root);
    const result = apply(c, { write_project: 'pilot' });
    assert.equal(result['routing_mode'], 'agents-md');
    assert.deepEqual(result['memory'], {
      write_project: 'pilot',
      search_projects: ['pilot'],
      related_projects: [],
    });
    const agents = join(c.root, 'AGENTS.md');
    const text = readText(agents);
    assert.ok(text.includes(setup.START));
    assert.ok(text.includes('- `write_project`: `pilot`'));
    assert.ok(text.includes('- `search_projects`: `pilot`'));
    assert.ok(text.includes('- `related_projects`: (none)'));
    // No legacy v2 artifacts and no .gitignore entry are ever created.
    assert.ok(!existsSync(join(c.root, '.agents/memory')));
    assert.equal(
      readText(join(c.root, '.gitignore')),
      'existing-ignore\n',
    );
    // The skill links do land.
    assert.ok(
      existsSync(
        join(c.root, '.agents/skills', setup.DEFAULT_SKILLS[0], 'SKILL.md'),
      ),
    );
    // The reruns are idempotent: the stored block classifies as
    // vault routing and the check reports the tracked mode.
    const mid = snapshot(c.root);
    assert.deepEqual(
      (mid.get('AGENTS.md') as Buffer).toString('utf8'),
      readText(agents),
    );
    const rerun = apply(c);
    assert.equal(rerun['routing_mode'], 'agents-md');
    assertTreeEqual(snapshot(c.root), mid);
    const checked = apply(c, { check: true });
    assert.equal(checked['routing_mode'], 'agents-md');
    assert.deepEqual(checked['memory'], {
      write_project: 'pilot',
      search_projects: ['pilot'],
      related_projects: [],
    });
    assert.ok(before.size <= mid.size);
  }),
);

test(
  'test_tracked_agents_md_setup_with_default_and_related_scopes',
  withConsumer((c) => {
    const result = apply(c, {
      write_project: 'pilot',
      search_projects: ['pilot', 'shared-engineering'],
      related_projects: ['other-project', 'lab'],
    });
    assert.deepEqual(result['memory'], {
      write_project: 'pilot',
      search_projects: ['pilot', 'shared-engineering'],
      related_projects: ['other-project', 'lab'],
    });
    const text = readText(join(c.root, 'AGENTS.md'));
    assert.ok(
      text.includes(
        '- `search_projects`: `pilot`, `shared-engineering`',
      ),
    );
    assert.ok(
      text.includes('- `related_projects`: `other-project`, `lab`'),
    );
    apply(c, { check: true });
  }),
);

test(
  'test_tracked_agents_md_none_vault_stays_unambiguous',
  withConsumer((c) => {
    // A vault literally named `none` renders backticked, so the
    // generated `(none)` empty-list spelling can never alias it.
    apply(c, { write_project: 'none' });
    const text = readText(join(c.root, 'AGENTS.md'));
    assert.ok(text.includes('- `write_project`: `none`'));
    assert.ok(text.includes('- `related_projects`: (none)'));
    assert.ok(!text.includes('`related_projects`: `none`'));
    const inspected = setup.inspect_agents_memory_block(text);
    assert.equal(inspected.state, 'vault_routing');
    if (inspected.state === 'vault_routing') {
      assert.equal(inspected.routing.write_project, 'none');
      assert.deepEqual(inspected.routing.related_projects, []);
    }
    apply(c, { check: true });
    // The generated empty-list spelling is `(none)`, never `none`.
    const bare = text.replace('`related_projects`: (none)', '`related_projects`: none');
    assert.notEqual(bare, text);
    const handEdited = setup.inspect_agents_memory_block(bare);
    assert.equal(handEdited.state, 'customized');
  }),
);

test(
  'test_tracked_agents_md_refuses_conflicting_and_invalid_input',
  withConsumer((c) => {
    let before = snapshot(c.root);
    // Invalid scopes refuse before any write.
    for (const options of [
      { write_project: 'Bad_Name' },
      { write_project: 'pilot', search_projects: [] as string[] },
      {
        write_project: 'pilot',
        search_projects: ['shared'],
      },
      {
        write_project: 'pilot',
        search_projects: ['pilot'],
        related_projects: ['pilot'],
      },
      {
        write_project: 'pilot',
        search_projects: ['pilot', 'pilot'],
      },
    ] as setup.SetupOptions[]) {
      throwsRegex(() => apply(c, options));
      assertTreeEqual(snapshot(c.root), before);
    }
    // Option-combination refusals.
    throwsRegex(
      () => apply(c, { write_project: 'pilot', portable: CONFIG }),
      /cannot be combined/,
    );
    throwsRegex(
      () =>
        apply(c, {
          write_project: 'pilot',
          migrate_to_agents_md: true,
        }),
      /cannot be combined/,
    );
    throwsRegex(
      () =>
        apply(c, { search_projects: ['pilot'] }),
    );
    assertTreeEqual(snapshot(c.root), before);

    // An existing block with different vaults refuses to be overwritten.
    apply(c, { write_project: 'pilot' });
    before = snapshot(c.root);
    throwsRegex(
      () => apply(c, { write_project: 'other' }),
      /Existing vault routing in AGENTS\.md differs/,
    );
    assertTreeEqual(snapshot(c.root), before);

    // A hand-edited managed block is never rewritten.
    const agents = join(c.root, 'AGENTS.md');
    writeText(
      agents,
      readText(agents).replace(
        '`write_project`: `pilot`',
        '`write_project`: `pilot` — do not touch',
      ),
    );
    throwsRegex(
      () => apply(c, { write_project: 'pilot' }),
      /needs reviewed migration/,
    );
    assert.equal(readText(agents), snapshot(c.root).get('AGENTS.md')!.toString('utf8'));
  }),
);

test(
  'test_tracked_agents_md_migrates_existing_v2_consumer',
  withConsumer((c) => {
    apply(c, { portable: CONFIG });
    const legacyRouting = readText(
      join(c.root, '.agents/memory/config.toml'),
    );
    const result = apply(c, { migrate_to_agents_md: true });
    assert.equal(result['routing_mode'], 'agents-md');
    assert.deepEqual(result['memory'], {
      write_project: 'pilot',
      search_projects: ['pilot', 'shared-engineering'],
      related_projects: ['other-project'],
    });
    const text = readText(join(c.root, 'AGENTS.md'));
    assert.ok(text.includes('- `write_project`: `pilot`'));
    assert.ok(
      text.includes(
        '- `search_projects`: `pilot`, `shared-engineering`',
      ),
    );
    assert.ok(text.includes('- `related_projects`: `other-project`'));
    // Non-destructive: the legacy artifacts stay for owner review.
    assert.equal(
      readText(join(c.root, '.agents/memory/config.toml')),
      legacyRouting,
    );
    assert.ok(
      existsSync(join(c.root, '.agents/memory/config.md')),
    );
    const notices = (result['warnings'] ?? []) as string[];
    assert.ok(
      notices.some((line) => line.includes('config.toml')),
      notices.join('\n'),
    );
    // With the block in place the plain rerun keeps working and still
    // does not read or write the preserved legacy files.
    const mid = snapshot(c.root);
    apply(c);
    assertTreeEqual(snapshot(c.root), mid);
    const checked = apply(c, { check: true });
    assert.equal(checked['routing_mode'], 'agents-md');
  }),
);

test(
  'test_tracked_agents_md_contradictory_config_toml_refuses',
  withConsumer((c) => {
    apply(c, { write_project: 'pilot' });
    // A leftover config.toml naming different vaults contradicts the
    // tracked block and is a refusal, never silent migration.
    writeText(
      join(c.root, '.agents/memory/config.toml'),
      CONFIG.replace('write_project = "pilot"', 'write_project = "other"')
        .replace('search_projects = ["pilot", "shared-engineering"]', 'search_projects = ["other"]')
        .replace('related_projects = ["other-project"]', 'related_projects = []'),
    );
    const before = snapshot(c.root);
    throwsRegex(
      () => apply(c),
      /Contradictory routing between AGENTS\.md and legacy/,
    );
    assertTreeEqual(snapshot(c.root), before);
    // A matching leftover proceeds and keeps the file untouched.
    const matching =
      'schema_version = 2\n[project]\nid = "pilot"\n[memory]\n' +
      'write_project = "pilot"\nsearch_projects = ["pilot"]\n' +
      'related_projects = []\nmcp_server = "basic_memory"\n';
    writeText(join(c.root, '.agents/memory/config.toml'), matching);
    const result = apply(c);
    assert.equal(result['routing_mode'], 'agents-md');
    assert.ok(
      ((result['warnings'] ?? []) as string[]).some((line) =>
        line.includes('config.toml'),
      ),
    );
    assert.equal(
      readText(join(c.root, '.agents/memory/config.toml')),
      matching,
    );
  }),
);

test(
  'test_tracked_agents_md_lost_block_needs_reviewed_input_again',
  withConsumer((c) => {
    apply(c, { write_project: 'pilot' });
    // Removing the block loses the routing entirely: the plain rerun
    // refuses rather than inventing scopes, and --check names the
    // missing block with a reviewed-input repair.
    const agents = join(c.root, 'AGENTS.md');
    const text = readText(agents);
    const start = text.indexOf(setup.START);
    const end = text.indexOf(setup.END) + setup.END.length;
    writeText(agents, text.slice(0, start) + text.slice(end));
    let before = snapshot(c.root);
    throwsRegex(
      () => apply(c),
      /Missing reviewed routing.*--write-project <vault>.*do not invent routing/,
    );
    assertTreeEqual(snapshot(c.root), before);
    // An outdated generated-pointer spelling is refused the same way:
    // it cannot name the vaults to carry forward.
    writeText(agents, text.replace(
      text.slice(start, end),
      PREVIOUS_MEMORY_BLOCK,
    ));
    before = snapshot(c.root);
    throwsRegex(
      () => apply(c),
      /Missing reviewed routing/,
    );
    assertTreeEqual(snapshot(c.root), before);
    // Restoring with the same reviewed input is accepted and the
    // check passes again.
    apply(c, { write_project: 'pilot' });
    apply(c, { check: true });
  }),
);

test(
  'test_tracked_agents_md_check_reports_drift_without_writes',
  withConsumer((c) => {
    apply(c, { write_project: 'pilot' });
    // A deliberately older pointer block is reported as the outdated
    // block, and --check names the repair with the routing flags the
    // block itself recorded.
    const agents = join(c.root, 'AGENTS.md');
    const text = readText(agents);
    writeText(
      agents,
      text.replace(
        text.slice(
          text.indexOf(setup.START),
          text.indexOf(setup.END) + setup.END.length,
        ),
        PREVIOUS_MEMORY_BLOCK,
      ),
    );
    const before = snapshot(c.root);
    throwsRegex(
      () => apply(c, { write_project: 'pilot', check: true }),
      /memory policy block is outdated in AGENTS\.md/,
    );
    assertTreeEqual(snapshot(c.root), before);
  }),
);

test(
  'test_tracked_agents_md_claude_auto_memory_avoids_config_toml',
  withConsumer((c) => {
    const local = localSettings(c);
    apply(c, {
      write_project: 'pilot',
      claude_skills: true,
      claude_auto_memory: 'off',
    });
    assert.ok(!existsSync(join(c.root, '.agents/memory')));
    assert.equal(
      JSON.parse(readText(local))['autoMemoryEnabled'],
      false,
    );
    // --check warns through the direct settings.json advice; it never
    // names the retired [claude] config.toml table.
    const checked = apply(c, { claude_skills: true, check: true });
    const warnings = (checked['warnings'] ?? []) as string[];
    for (const warning of warnings) {
      assert.ok(!warning.includes('config.toml'), warning);
    }
  }),
);

test(
  'test_tracked_agents_md_connection_reads_preserved_config_toml',
  withConsumer((c) => {
    apply(c, {
      write_project: 'pilot',
      search_projects: ['pilot', 'shared-engineering'],
      related_projects: ['other-project'],
    });
    c.writeProfile();
    c.trust();
    mkdirSync(join(c.root, '.agents/memory'), { recursive: true });
    writeText(
      join(c.root, '.agents/memory/config.toml'),
      CONN_CONFIG + CONNECTIONS,
    );
    writeText(
      join(c.root, '.gitignore'),
      readText(join(c.root, '.gitignore')) +
        '/.mcp.json\n/.codex/config.toml\n/opencode.json\n' +
        '/.agents/memory/connections.json\n',
    );
    // No generated config.md exists — and its absence does not gate the
    // selection the way the legacy-v2 marker path required.
    const result = runConn(c);
    assert.deepEqual(result['clients'], ['claude', 'codex', 'opencode']);
    assert.equal(result['mcp_server'], 'basic_memory');
    assert.equal(
      result['origin'],
      'reviewed routing (.agents/memory/config.toml)',
    );
    assert.deepEqual(result['rendered'], ['claude', 'codex', 'opencode']);
    const check = runConn(c, true);
    assert.equal(check['mcp_server'], 'basic_memory');
  }),
);

test(
  'test_tracked_agents_md_connection_ignores_stale_config_md',
  withConsumer((c) => {
    apply(c, { write_project: 'pilot' });
    c.writeProfile();
    mkdirSync(join(c.root, '.agents/memory'), { recursive: true });
    writeText(
      join(c.root, '.agents/memory/config.toml'),
      CONN_CONFIG + '[connection]\nclients = ["claude"]\n',
    );
    writeText(
      join(c.root, '.gitignore'),
      readText(join(c.root, '.gitignore')) +
        '/.mcp.json\n/.agents/memory/connections.json\n',
    );
    // A preserved generated file whose text no longer matches the current
    // template does not gate the selection on a tracked consumer.
    writeText(
      join(c.root, '.agents/memory/config.md'),
      '# preserved v2 routing that predates this library\n',
    );
    const result = runConn(c);
    assert.deepEqual(result['rendered'], ['claude']);
  }),
);

test(
  'test_tracked_agents_md_connection_unselected_without_config_toml',
  withConsumer((c) => {
    apply(c, { write_project: 'pilot' });
    const result = runConn(c);
    assert.equal(result['connections'], 'not configured');
  }),
);

test(
  'test_tracked_agents_md_connection_leftover_ignores_get_tracked_remedy',
  withConsumer((c) => {
    apply(c, { write_project: 'pilot' });
    // A worktree-side view: the ignored config.toml is absent but the
    // committed .gitignore still carries the generated connection lines.
    writeText(
      join(c.root, '.gitignore'),
      readText(join(c.root, '.gitignore')) +
        '/.mcp.json\n/.agents/memory/connections.json\n',
    );
    throwsRegex(
      () => runConn(c),
      /unignore and commit \.agents\/memory\/config\.toml/,
    );
  }),
);

test(
  'test_tracked_agents_md_connection_missing_ignore_gets_tracked_remedy',
  withConsumer((c) => {
    apply(c, { write_project: 'pilot' });
    c.writeProfile();
    mkdirSync(join(c.root, '.agents/memory'), { recursive: true });
    writeText(
      join(c.root, '.agents/memory/config.toml'),
      CONN_CONFIG + '[connection]\nclients = ["claude"]\n',
    );
    throwsRegex(
      () => runConn(c, true),
      /setup_memory` does not\s*manage \.gitignore/,
    );
  }),
);

test(
  'test_migrate_to_agents_md_refuses_connection_opt_in',
  withConsumer((c) => {
    c.writeProfile();
    c.trust();
    apply(c, { portable: CONN_CONFIG + CONNECTIONS });
    const before = snapshot(c.root);
    const error = throwsRegex(
      () => apply(c, { migrate_to_agents_md: true }),
      /still opts into generated \[connection\] client files/,
    );
    assert.match(error.message, /claude, codex, opencode/);
    assert.match(error.message, /keep the legacy v2 layout/);
    // The refusal precedes any write: the whole tree is untouched.
    assertTreeEqual(snapshot(c.root), before);
    // Once the opt-in is removed and its generated files and ignore
    // entries are reconciled, the same migration succeeds.
    writeText(join(c.root, '.agents/memory/config.toml'), CONN_CONFIG);
    for (const path of [
      '.mcp.json',
      '.codex/config.toml',
      'opencode.json',
      '.agents/memory/connections.json',
    ]) {
      unlinkSync(join(c.root, path));
    }
    writeText(
      join(c.root, '.gitignore'),
      readText(join(c.root, '.gitignore'))
        .split('\n')
        .filter(
          (line) =>
            ![
              '/.mcp.json',
              '/.codex/config.toml',
              '/opencode.json',
              '/.agents/memory/connections.json',
            ].includes(line),
        )
        .join('\n'),
    );
    apply(c);
    const migrated = apply(c, { migrate_to_agents_md: true });
    assert.equal(migrated['routing_mode'], 'agents-md');
    assert.ok(
      readText(join(c.root, 'AGENTS.md')).includes(
        '`write_project`: `pilot`',
      ),
    );
  }),
);

test(
  'test_write_project_refuses_connection_opt_in',
  withConsumer((c) => {
    c.writeProfile();
    c.trust();
    apply(c, { portable: CONN_CONFIG + CONNECTIONS });
    const before = snapshot(c.root);
    const error = throwsRegex(
      () => apply(c, { write_project: 'pilot' }),
      /still opts into generated \[connection\] client files/,
    );
    assert.match(error.message, /keep the legacy v2 layout/);
    assertTreeEqual(snapshot(c.root), before);
  }),
);

test(
  'test_tracked_agents_md_connection_selection_reads_restored_config_md',
  withConsumer((c) => {
    apply(c, { write_project: 'pilot' });
    // A worktree-side view: config.toml is git-ignored and absent, but
    // a restored generated config.md still carries the marker.
    mkdirSync(join(c.root, '.agents/memory'), { recursive: true });
    writeText(
      join(c.root, '.agents/memory/config.md'),
      '# Development memory\n\n' +
        'Use the native tools of MCP server `basic_memory`. All machines' +
        ' and clients\n\n' +
        connections.connectionGuidance(['claude', 'codex']),
    );
    const selection = setup.connection_selection(c.root);
    assert.deepEqual(selection, [
      ['claude', 'codex'],
      'basic_memory',
      'restored routing (.agents/memory/config.md in this checkout)',
    ]);
    // Without either file there is still no selection in the checkout.
    unlinkSync(join(c.root, '.agents/memory/config.md'));
    assert.equal(setup.connection_selection(c.root), null);
  }),
);

test(
  'test_tracked_agents_md_connection_selection_ignores_marker_with_config_toml',
  withConsumer((c) => {
    apply(c, { write_project: 'pilot' });
    // A preserved config.toml without [connection] wins: a stale
    // restored marker stays ignored rather than resurrecting clients.
    mkdirSync(join(c.root, '.agents/memory'), { recursive: true });
    writeText(join(c.root, '.agents/memory/config.toml'), CONN_CONFIG);
    writeText(
      join(c.root, '.agents/memory/config.md'),
      '# Development memory\n\n' +
        'Use the native tools of MCP server `basic_memory`. All machines' +
        ' and clients\n\n' +
        connections.connectionGuidance(['claude']),
    );
    assert.equal(setup.connection_selection(c.root), null);
  }),
);
