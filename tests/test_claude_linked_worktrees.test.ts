/**
 * Claude linked-worktree behavior with real Git fixtures and a throwaway
 * home. No test starts Claude or touches real client configuration.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  claudeAutoMemoryEffective,
  claudeAutoMemoryWarnings,
  claudeEntryState,
  claudeSettingsLayers,
  inspectClaudeAutoMemory,
  shadowReport,
} from '../scripts/memory_connections.ts';
import { claudeProjectRecordRoot } from '../scripts/lib/claude_worktree.ts';
import { discoverMcpRegistrations } from '../scripts/mcp_discover.ts';

const ENDPOINT = 'https://memory.example.test/mcp';
const SERVER = 'basic_memory';
const LOCAL_SETTINGS = '.claude/settings.local.json';

interface WorktreeFixture {
  temp: string;
  main: string;
  linked: string;
  home: string;
  xdg: string;
  bin: string;
  env: Record<string, string>;
}

function writeText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function writeJson(path: string, value: unknown): void {
  writeText(path, JSON.stringify(value));
}

function git(root: string, args: string[]): void {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

function commit(root: string, message = 'base'): void {
  git(root, [
    '-c', 'user.name=test', '-c', 'user.email=test@example.test',
    'commit', '--allow-empty', '-qm', message,
  ]);
}

function initRepo(root: string): void {
  mkdirSync(root, { recursive: true });
  const result = spawnSync('git', ['init', '-q', root], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  commit(root);
}

const clearedEnvTests = new WeakSet<TestContext>();

function clearClaudeEnv(t: TestContext): void {
  if (clearedEnvTests.has(t)) return;
  clearedEnvTests.add(t);
  const names = ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY'];
  const saved = new Map(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  t.after(() => {
    for (const name of names) {
      const value = saved.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

function baseFixture(t: TestContext, name: string) {
  clearClaudeEnv(t);
  const temp = realpathSync(mkdtempSync(join(tmpdir(), name)));
  const home = join(temp, 'home');
  const xdg = join(temp, 'xdg');
  const bin = join(temp, 'bin');
  for (const directory of [home, xdg, bin]) {
    mkdirSync(directory, { recursive: true });
  }
  writeText(join(bin, 'claude'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(bin, 'claude'), 0o755);
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  return {
    temp,
    home,
    xdg,
    bin,
    env: { HOME: home, XDG_CONFIG_HOME: xdg, PATH: bin },
  };
}

function worktreeFixture(t: TestContext): WorktreeFixture {
  const base = baseFixture(t, 'claude-worktree-');
  const main = join(base.temp, 'main');
  const linked = join(base.temp, 'linked');
  initRepo(main);
  git(main, ['worktree', 'add', '-q', linked]);
  return { ...base, main, linked };
}

function writeClaudeJson(home: string, projects: Record<string, unknown>): void {
  writeJson(join(home, '.claude.json'), { projects });
}

function localEntry(url = ENDPOINT): Record<string, unknown> {
  return { type: 'http', url };
}

function discover(
  root: string,
  fixture: { home: string; env: Record<string, string> },
) {
  return discoverMcpRegistrations({
    root,
    home: fixture.home,
    env: fixture.env,
  });
}

function hasCheckoutLocal(
  report: ReturnType<typeof discover>,
  name = SERVER,
): boolean {
  return report.registrations.some(
    (entry) =>
      entry.client === 'claude' &&
      entry.scope === 'checkout-local' &&
      entry.name === name,
  );
}

test('Claude reads the main checkout record in a linked worktree', (t) => {
  const f = worktreeFixture(t);
  writeClaudeJson(f.home, {
    [f.main]: {
      hasTrustDialogAccepted: true,
      disabledMcpServers: ['switched_off'],
      disabledMcpjsonServers: ['rejected'],
      enabledMcpjsonServers: ['approved'],
    },
  });

  assert.equal(claudeEntryState(f.linked, 'switched_off', f.home, false), 'off');
  assert.equal(claudeEntryState(f.linked, 'rejected', f.home, true), 'disabled');
  assert.equal(claudeEntryState(f.linked, 'approved', f.home, true), 'approved');
});

test('a Claude record stored only under the worktree path is ignored', (t) => {
  const f = worktreeFixture(t);
  writeClaudeJson(f.home, {
    [f.linked]: {
      hasTrustDialogAccepted: true,
      mcpServers: { [SERVER]: localEntry() },
      disabledMcpServers: [SERVER],
      enabledMcpjsonServers: [SERVER],
    },
  });

  assert.equal(claudeEntryState(f.linked, SERVER, f.home, false), 'approved');
  assert.equal(claudeEntryState(f.linked, SERVER, f.home, true), 'pending');
  assert.equal(hasCheckoutLocal(discover(f.linked, f)), false);
});

test('Claude local entries under the main checkout are discovered and checked', (t) => {
  const f = worktreeFixture(t);
  writeClaudeJson(f.home, {
    [f.main]: {
      mcpServers: {
        [SERVER]: localEntry('https://other.example.test/mcp'),
      },
    },
  });

  const report = discover(f.linked, f);
  assert.equal(hasCheckoutLocal(report), true);
  assert.ok(!JSON.stringify(report).includes(f.main), 'main path leaked');
  assert.ok(!JSON.stringify(report).includes(f.linked), 'worktree path leaked');
  const [failures] = shadowReport(
    f.linked,
    ['claude'],
    SERVER,
    { endpoint: ENDPOINT, bearer_token_env: 'BASIC_MEMORY_API_TOKEN' },
    [{
      client: 'claude',
      path: '',
      state: 'missing',
      content: null,
      entry: {},
      registration: SERVER,
    }],
    f.home,
  );
  assert.ok(
    failures.some((failure) =>
      failure.includes('local-scope entry `basic_memory`'),
    ),
    failures.join('\n'),
  );
});

test('workspace trust under either checkout record counts', (t) => {
  for (const trusted of ['main', 'linked'] as const) {
    const f = worktreeFixture(t);
    writeJson(join(f.linked, LOCAL_SETTINGS), {
      enabledMcpjsonServers: [SERVER],
    });
    writeClaudeJson(f.home, {
      [trusted === 'main' ? f.main : f.linked]: {
        hasTrustDialogAccepted: true,
      },
    });
    assert.equal(claudeEntryState(f.linked, SERVER, f.home, true), 'approved');
  }
});

test('an approval in either local settings file counts after trust', (t) => {
  for (const approved of ['main', 'linked'] as const) {
    const f = worktreeFixture(t);
    writeJson(join(approved === 'main' ? f.main : f.linked, LOCAL_SETTINGS), {
      enabledMcpjsonServers: [SERVER],
    });
    writeClaudeJson(f.home, {
      [f.linked]: { hasTrustDialogAccepted: true },
    });
    assert.equal(claudeEntryState(f.linked, SERVER, f.home, true), 'approved');
  }
});

test('a rejection in either local settings file wins over the other approval', (t) => {
  for (const rejected of ['main', 'linked'] as const) {
    const f = worktreeFixture(t);
    writeJson(join(rejected === 'main' ? f.main : f.linked, LOCAL_SETTINGS), {
      disabledMcpjsonServers: [SERVER],
    });
    writeJson(join(rejected === 'main' ? f.linked : f.main, LOCAL_SETTINGS), {
      enabledMcpjsonServers: [SERVER],
    });
    writeClaudeJson(f.home, {
      [f.linked]: { hasTrustDialogAccepted: true },
    });
    assert.equal(claudeEntryState(f.linked, SERVER, f.home, true), 'disabled');
  }
});

test('a rejection in a tracked local file counts with and without trust', (t) => {
  for (const checkout of ['main', 'linked'] as const) {
    const f = worktreeFixture(t);
    const settingsRoot = checkout === 'main' ? f.main : f.linked;
    writeJson(join(settingsRoot, LOCAL_SETTINGS), {
      disabledMcpjsonServers: [SERVER],
    });
    git(settingsRoot, ['add', LOCAL_SETTINGS]);

    writeClaudeJson(f.home, {});
    assert.equal(
      claudeEntryState(f.linked, SERVER, f.home, true),
      'disabled',
      `${checkout} file without trust`,
    );
    writeClaudeJson(f.home, {
      [f.main]: { hasTrustDialogAccepted: true },
    });
    assert.equal(
      claudeEntryState(f.linked, SERVER, f.home, true),
      'disabled',
      `${checkout} file with trust`,
    );
  }

  const f = worktreeFixture(t);
  const layers = claudeSettingsLayers(f.linked, f.home);
  assert.ok(layers.every((layer) => layer.length === 2));
});

test('the main checkout local settings value outranks the worktree value', (t) => {
  for (const [mainValue, worktreeValue, expected] of [
    [true, false, true],
    [false, true, false],
  ] as const) {
    const f = worktreeFixture(t);
    writeJson(join(f.main, LOCAL_SETTINGS), { autoMemoryEnabled: mainValue });
    writeJson(join(f.linked, LOCAL_SETTINGS), {
      autoMemoryEnabled: worktreeValue,
    });

    const report = inspectClaudeAutoMemory(f.linked, f.home);
    assert.equal(claudeAutoMemoryEffective(report), expected);
    const scopes = report.layers.map((layer) => layer.scope);
    const mainScope = "the main checkout's .claude/settings.local.json";
    const worktreeScope = "the worktree's .claude/settings.local.json";
    assert.ok(
      scopes.indexOf(mainScope) < scopes.indexOf(worktreeScope),
      scopes.join(','),
    );
    assert.ok(!JSON.stringify(report).includes(f.main), 'absolute path leaked');
    const warnings = claudeAutoMemoryWarnings(report, true);
    assert.ok(
      warnings.some((warning) =>
        warning.includes(mainScope) && warning.includes(worktreeScope),
      ),
      warnings.join('\n'),
    );
  }
});

test('Claude record keys cover ordinary, linked, submodule and bare layouts', (t) => {
  const ordinaryFixture = baseFixture(t, 'claude-ordinary-');
  const ordinary = join(ordinaryFixture.temp, 'ordinary');
  initRepo(ordinary);
  writeClaudeJson(ordinaryFixture.home, {
    [ordinary]: { mcpServers: { [SERVER]: localEntry() } },
  });
  assert.equal(hasCheckoutLocal(discover(ordinary, ordinaryFixture)), true);

  const linkedFixture = worktreeFixture(t);
  writeClaudeJson(linkedFixture.home, {
    [linkedFixture.main]: { mcpServers: { [SERVER]: localEntry() } },
  });
  assert.equal(
    hasCheckoutLocal(discover(linkedFixture.linked, linkedFixture)),
    true,
  );

  const submoduleFixture = baseFixture(t, 'claude-submodule-');
  const child = join(submoduleFixture.temp, 'child');
  const parent = join(submoduleFixture.temp, 'parent');
  initRepo(child);
  initRepo(parent);
  git(parent, [
    '-c', 'protocol.file.allow=always',
    'submodule', 'add', '-q', child, 'modules/child',
  ]);
  commit(parent, 'submodule');
  const submodule = join(parent, 'modules/child');
  writeClaudeJson(submoduleFixture.home, {
    [submodule]: { mcpServers: { [SERVER]: localEntry() } },
  });
  assert.equal(hasCheckoutLocal(discover(submodule, submoduleFixture)), true);

  const linkedParent = join(submoduleFixture.temp, 'linked-parent');
  git(parent, ['worktree', 'add', '-q', linkedParent]);
  git(linkedParent, [
    '-c', 'protocol.file.allow=always',
    'submodule', 'update', '--init', '-q', 'modules/child',
  ]);
  const linkedSubmodule = join(linkedParent, 'modules/child');
  writeClaudeJson(submoduleFixture.home, {
    [linkedSubmodule]: { mcpServers: { [SERVER]: localEntry() } },
  });
  assert.equal(
    hasCheckoutLocal(discover(linkedSubmodule, submoduleFixture)),
    true,
  );

  const bareFixture = baseFixture(t, 'claude-bare-');
  const bare = join(bareFixture.temp, 'project.git');
  const seed = join(bareFixture.temp, 'seed');
  assert.equal(spawnSync('git', ['init', '-q', '--bare', bare]).status, 0);
  assert.equal(spawnSync('git', ['clone', '-q', bare, seed]).status, 0);
  commit(seed);
  git(seed, ['push', '-q', 'origin', 'HEAD']);
  const bareLinked = join(bareFixture.temp, 'bare-linked');
  git(bare, ['worktree', 'add', '-q', bareLinked]);
  writeClaudeJson(bareFixture.home, {
    [bare]: { mcpServers: { [SERVER]: localEntry() } },
  });
  assert.equal(hasCheckoutLocal(discover(bareLinked, bareFixture)), true);

  // Claude ignores a settings file inside the bare repository.
  writeJson(join(bare, LOCAL_SETTINGS), { disabledMcpjsonServers: [SERVER] });
  assert.equal(
    claudeEntryState(bareLinked, SERVER, bareFixture.home, true),
    'pending',
  );
});

test('a main checkout that keeps auto memory on is reported before the worktree file exists', (t) => {
  const f = worktreeFixture(t);
  const main = join(f.main, LOCAL_SETTINGS);
  const warnings = (optedIn: boolean) =>
    claudeAutoMemoryWarnings(inspectClaudeAutoMemory(f.linked, f.home), optedIn)
      .join('\n');

  writeJson(main, { autoMemoryEnabled: true });
  assert.match(warnings(true), /main checkout's .* sets `autoMemoryEnabled` to True/);
  assert.match(warnings(false), /To turn it off, change the main checkout's/);
  assert.doesNotMatch(warnings(false), /--claude-auto-memory off/);

  writeText(main, '{');
  assert.match(warnings(true), /the main checkout's .* cannot be read/);

  writeJson(main, { autoMemoryEnabled: false });
  assert.doesNotMatch(warnings(true), /main checkout/);
});

test('a Git that does not know --path-format leaves the checkout ordinary', (t) => {
  const f = worktreeFixture(t);
  const oldGit = join(f.temp, 'old-git');
  writeText(join(oldGit, 'git'), '#!/bin/sh\necho --path-format=absolute\necho .git\necho .git\n');
  chmodSync(join(oldGit, 'git'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${oldGit}:${path}`;
  t.after(() => { process.env.PATH = path; });
  assert.equal(claudeProjectRecordRoot(f.main), f.main);
});
