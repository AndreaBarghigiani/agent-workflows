/**
 * Claude linked-worktree approval handling in mcp_configure, using real Git
 * worktrees and throwaway HOME/XDG directories. No test starts Claude or
 * touches real client configuration.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import * as mc from '../scripts/mcp_configure.ts';
import { jsonDumps } from '../scripts/memory_connections.ts';
import { pyJsonLoads } from '../scripts/lib/pyloads.ts';

const ENDPOINT = 'https://memory.example.test/mcp';
const SERVICE = 'docs';
const CLIENT = 'claude';
const MAIN_SETTINGS = "the main checkout's .claude/settings.local.json";
const LOCAL_SETTINGS = '.claude/settings.local.json';

type Dict = Record<string, unknown> | Map<string, unknown>;

function get(mapping: unknown, key: string): unknown {
  if (mapping instanceof Map) return mapping.get(key);
  return (mapping as Record<string, unknown>)[key];
}

function set(mapping: unknown, key: string, value: unknown): void {
  if (mapping instanceof Map) mapping.set(key, value);
  else (mapping as Record<string, unknown>)[key] = value;
}

function toPlain(value: unknown): unknown {
  if (value instanceof Map) {
    return Object.fromEntries(
      [...value.entries()].map(([key, member]) => [key, toPlain(member)]),
    );
  }
  if (Array.isArray(value)) return value.map(toPlain);
  if (value instanceof Set) return [...value];
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, member]) => [key, toPlain(member)]),
    );
  }
  return value;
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

function commit(root: string): void {
  git(root, ['add', '-A']);
  git(root, [
    '-c', 'user.name=test', '-c', 'user.email=test@example.test',
    'commit', '-qm', 'base',
  ]);
}

function writeManifest(root: string): void {
  writeText(join(root, 'docs/guide.md'), '# Guide\n');
  writeJson(join(root, '.agents/mcp-requirements.json'), {
    version: 1,
    services: [
      {
        id: SERVICE,
        purpose: 'Documentation lookup for a consumer project.',
        required: true,
        workflows: ['*'],
        guidance: ['docs/guide.md'],
        connection: { type: 'remote', url: ENDPOINT },
        verification: {
          description: 'One read-only probe against the endpoint.',
          read_only: true,
        },
      },
    ],
  });
}

function initMcpRepo(root: string, registered: boolean): void {
  mkdirSync(root, { recursive: true });
  writeManifest(root);
  if (registered) {
    writeJson(join(root, '.mcp.json'), {
      mcpServers: { [SERVICE]: { type: 'http', url: ENDPOINT } },
    });
  }
  git(root, ['init', '-q']);
  commit(root);
}

function initPlainRepo(root: string): void {
  mkdirSync(root, { recursive: true });
  writeText(join(root, 'README.md'), 'fixture\n');
  git(root, ['init', '-q']);
  commit(root);
}

const throwawayHomeEnv = new WeakMap<TestContext, Map<string, string | undefined>>();

function useThrowawayHome(t: TestContext, home: string, xdg: string): void {
  let saved = throwawayHomeEnv.get(t);
  if (saved === undefined) {
    saved = new Map(
      ['HOME', 'XDG_CONFIG_HOME'].map((name) => [name, process.env[name]]),
    );
    throwawayHomeEnv.set(t, saved);
    const savedValues = saved;
    t.after(() => {
      for (const [name, value] of savedValues) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
  }
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = xdg;
}

interface LinkedFixture {
  temp: string;
  main: string;
  linked: string;
  home: string;
  xdg: string;
}

function linkedFixture(
  t: TestContext,
  options: { registered?: boolean } = {},
): LinkedFixture {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-claude-worktree-')));
  const home = join(temp, 'home');
  const xdg = join(temp, 'xdg');
  mkdirSync(home, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  useThrowawayHome(t, home, xdg);
  const main = join(temp, 'main');
  const linked = join(temp, 'linked');
  initMcpRepo(main, options.registered ?? true);
  git(main, ['worktree', 'add', '-q', linked]);
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  return { temp, main, linked, home, xdg };
}

function mainSettingsPath(fixture: LinkedFixture): string {
  return join(fixture.main, LOCAL_SETTINGS);
}

function machine(): Dict {
  return { name: 'test-machine' };
}

function mapping(): unknown {
  return { [SERVICE]: { [CLIENT]: SERVICE } };
}

function assess(fixture: LinkedFixture): Dict {
  return mc.assess(fixture.linked, {
    machine: machine(),
    mapping: mapping(),
    clients: [CLIENT],
  });
}

function buildPlan(fixture: LinkedFixture): Dict {
  return mc.buildPlan(
    fixture.linked,
    mapping(),
    { [SERVICE]: { clients: [CLIENT] } },
    { machine: machine(), clients: [CLIENT] },
  );
}

function onlyResult(report: Dict): Dict {
  const results = get(report, 'results') as Dict[];
  assert.equal(results.length, 1);
  return results[0];
}

function onlyAction(plan: Dict): Dict {
  const actions = get(plan, 'actions') as Dict[];
  assert.equal(actions.length, 1);
  return actions[0];
}

function confirm(plan: Dict, kind?: 'keep' | 'add' | 'replace' | 'reenable'): Dict {
  set(plan, 'confirmed', true);
  if (kind !== undefined) {
    set(onlyAction(plan), 'resolution', { kind });
  }
  return plan;
}

function claudeApprovals(root: string): Dict {
  const project = mc.inspectProject(root, [CLIENT]);
  return get(get(project, CLIENT), 'approvals') as Dict;
}

test('check and plan use approval evidence from the main checkout', (t) => {
  const fixture = linkedFixture(t);
  writeJson(mainSettingsPath(fixture), {
    permissions: { allow: [`mcp__${SERVICE}`] },
    enabledMcpjsonServers: [SERVICE],
    enableAllProjectMcpServers: true,
  });
  const worktreeSettings = join(fixture.linked, LOCAL_SETTINGS);
  writeJson(worktreeSettings, {
    permissions: { allow: ['mcp__other'] },
    enabledMcpjsonServers: ['other'],
  });
  const before = readFileSync(mainSettingsPath(fixture));
  const worktreeBefore = readFileSync(worktreeSettings);

  const result = onlyResult(assess(fixture));
  assert.equal(get(result, 'state'), 'satisfied');
  const limitations = (get(result, 'limitations') as string[]).join('\n');
  assert.ok(
    limitations.includes(
      `permissions.allow grant(s) in ${MAIN_SETTINGS}: *`,
    ),
    limitations,
  );
  assert.ok(
    limitations.includes(`enabledMcpjsonServers in ${MAIN_SETTINGS}`),
    limitations,
  );
  assert.ok(
    limitations.includes(
      `broad enableAllProjectMcpServers grant in ${MAIN_SETTINGS}`,
    ),
    limitations,
  );

  const inspected = claudeApprovals(fixture.linked);
  assert.deepEqual(toPlain(get(inspected, 'allow')), {
    [SERVICE]: ['*'],
    other: ['*'],
  });
  assert.deepEqual(get(inspected, 'enabled'), [SERVICE, 'other']);
  assert.equal(get(inspected, 'enable_all'), true);
  assert.deepEqual(toPlain(get(get(inspected, 'approval_sources'), 'allow')), {
    [SERVICE]: [MAIN_SETTINGS],
    other: ["the worktree's .claude/settings.local.json"],
  });
  assert.deepEqual(
    get(get(inspected, 'approval_sources'), 'enable_all'),
    [MAIN_SETTINGS],
  );
  assert.equal(get(inspected, 'main_present'), true);
  assert.equal(get(inspected, 'main_error'), null);

  const action = onlyAction(buildPlan(fixture));
  assert.equal(get(action, 'action'), 'reuse');
  assert.deepEqual(get(action, 'approvals'), []);
  const outcome = mc.apply(confirm(buildPlan(fixture)));
  assert.deepEqual(get(outcome, 'files_written'), []);
  assert.equal(readFileSync(mainSettingsPath(fixture)).equals(before), true);
  assert.equal(readFileSync(worktreeSettings).equals(worktreeBefore), true);
});

test('a main checkout permission rule suppresses the approval beside an add', (t) => {
  const fixture = linkedFixture(t, { registered: false });
  writeJson(mainSettingsPath(fixture), {
    permissions: { allow: [`mcp__${SERVICE}`] },
  });
  const before = readFileSync(mainSettingsPath(fixture));

  const action = onlyAction(buildPlan(fixture));
  assert.equal(get(action, 'action'), 'add');
  assert.deepEqual(get(action, 'approvals'), []);

  const outcome = mc.apply(confirm(buildPlan(fixture)));
  assert.deepEqual(get(outcome, 'files_written'), ['.mcp.json']);
  assert.equal(readFileSync(mainSettingsPath(fixture)).equals(before), true);
  assert.equal(existsSync(join(fixture.linked, LOCAL_SETTINGS)), false);
});

test('a main checkout rejection conflicts and apply cannot lift it', (t) => {
  const fixture = linkedFixture(t);
  writeJson(mainSettingsPath(fixture), {
    disabledMcpjsonServers: [SERVICE],
  });
  const before = readFileSync(mainSettingsPath(fixture));
  const registrationBefore = readFileSync(join(fixture.linked, '.mcp.json'));
  const rejection =
    `${MAIN_SETTINGS} records 'docs' in disabledMcpjsonServers; ` +
    'change it there';

  const result = onlyResult(assess(fixture));
  assert.equal(get(result, 'state'), 'conflict');
  assert.deepEqual(get(result, 'diagnostics'), [
    `${rejection}; explicit resolution required`,
  ]);

  const plan = buildPlan(fixture);
  const action = onlyAction(plan);
  assert.equal(get(action, 'action'), 'conflict-needs-resolution');
  assert.deepEqual(get(action, 'approvals'), []);
  assert.equal(get(action, 'apply_refusal'), rejection);
  assert.ok(
    (get(action, 'diagnostics') as string[]).includes(
      `${MAIN_SETTINGS} cannot be changed by apply; the only working plan ` +
        `resolution is 'keep' — 'add', 'replace' and 'reenable' make apply ` +
        'refuse everything',
    ),
  );

  // The refusal must survive the JSON plan file round trip used by the CLI.
  const roundTripped = pyJsonLoads(jsonDumps(plan)) as Dict;
  let thrown: unknown;
  try {
    mc.apply(confirm(roundTripped, 'replace'));
  } catch (error) {
    thrown = error;
  }
  assert.equal(
    (thrown as Error | undefined)?.message,
    `${rejection}; resolution 'replace' cannot lift it — refusing — no files written`,
  );
  assert.equal(readFileSync(mainSettingsPath(fixture)).equals(before), true);
  assert.equal(
    readFileSync(join(fixture.linked, '.mcp.json')).equals(registrationBefore),
    true,
  );
  assert.equal(existsSync(join(fixture.linked, LOCAL_SETTINGS)), false);

  const outcome = mc.apply(confirm(buildPlan(fixture), 'keep'));
  assert.deepEqual(get(outcome, 'files_written'), []);
  assert.equal(readFileSync(mainSettingsPath(fixture)).equals(before), true);
});

test('a main checkout rejection is a conflict before the entry exists', (t) => {
  const fixture = linkedFixture(t, { registered: false });
  writeJson(mainSettingsPath(fixture), {
    disabledMcpjsonServers: [SERVICE],
  });
  const rejection =
    `${MAIN_SETTINGS} records 'docs' in disabledMcpjsonServers; ` +
    'change it there';

  const result = onlyResult(assess(fixture));
  assert.equal(get(result, 'state'), 'conflict');
  assert.deepEqual(get(result, 'diagnostics'), [
    `${rejection}; explicit resolution required`,
  ]);

  const plan = buildPlan(fixture);
  const action = onlyAction(plan);
  assert.equal(get(action, 'action'), 'conflict-needs-resolution');
  assert.equal(get(action, 'apply_refusal'), rejection);
  assert.deepEqual(get(action, 'approvals'), []);
  let thrown: unknown;
  try {
    mc.apply(confirm(plan, 'add'));
  } catch (error) {
    thrown = error;
  }
  assert.equal(
    (thrown as Error | undefined)?.message,
    `${rejection}; resolution 'add' cannot lift it — refusing — no files written`,
  );
  assert.equal(existsSync(join(fixture.linked, '.mcp.json')), false);
});

test('a worktree rejection names the worktree file and can be resolved there', (t) => {
  const fixture = linkedFixture(t);
  writeJson(join(fixture.linked, LOCAL_SETTINGS), {
    disabledMcpjsonServers: [SERVICE],
  });
  const rejection =
    "the worktree's .claude/settings.local.json records 'docs' in " +
    'disabledMcpjsonServers';

  const result = onlyResult(assess(fixture));
  assert.equal(get(result, 'state'), 'conflict');
  assert.deepEqual(get(result, 'diagnostics'), [
    `${rejection}; explicit resolution required`,
  ]);

  const action = onlyAction(buildPlan(fixture));
  assert.equal(get(action, 'action'), 'conflict-needs-resolution');
  assert.equal(get(action, 'apply_refusal'), undefined);
  assert.deepEqual(get(action, 'approvals'), [`mcp__${SERVICE}`]);
  assert.ok(
    (get(action, 'diagnostics') as string[]).includes(rejection),
    (get(action, 'diagnostics') as string[]).join('\n'),
  );

  const outcome = mc.apply(confirm(buildPlan(fixture), 'replace'));
  assert.deepEqual(get(outcome, 'files_written'), [LOCAL_SETTINGS]);
  const written = pyJsonLoads(
    readFileSync(join(fixture.linked, LOCAL_SETTINGS), 'utf8'),
  ) as Dict;
  assert.deepEqual(get(written, 'disabledMcpjsonServers'), []);
  assert.ok(
    (get(get(written, 'permissions'), 'allow') as string[]).includes(
      `mcp__${SERVICE}`,
    ),
  );
});

test('a malformed main checkout settings file is diagnosed without crashing', (t) => {
  const fixture = linkedFixture(t);
  writeText(mainSettingsPath(fixture), '{');

  const result = onlyResult(assess(fixture));
  assert.equal(get(result, 'state'), 'unknown-inspection');
  assert.match(
    (get(result, 'diagnostics') as string[]).join('\n'),
    new RegExp(`^unreadable ${MAIN_SETTINGS.replaceAll('.', '\\.')}:`, 'm'),
  );

  const action = onlyAction(buildPlan(fixture));
  assert.equal(get(action, 'action'), 'unsupported');
  assert.match(
    (get(action, 'diagnostics') as string[]).join('\n'),
    new RegExp(`unreadable ${MAIN_SETTINGS.replaceAll('.', '\\.')}:`),
  );
});

test('an unreadable main checkout settings file is diagnosed without a path', (t) => {
  if (process.platform === 'win32') return;
  const fixture = linkedFixture(t);
  const path = mainSettingsPath(fixture);
  writeText(path, '{}\n');
  chmodSync(path, 0);
  try {
    const result = onlyResult(assess(fixture));
    assert.equal(get(result, 'state'), 'unknown-inspection');
    const diagnostic = (get(result, 'diagnostics') as string[]).join('\n');
    assert.match(
      diagnostic,
      new RegExp(`unreadable ${MAIN_SETTINGS.replaceAll('.', '\\.')}:`),
    );
    assert.equal(diagnostic.includes(fixture.temp), false, diagnostic);
  } finally {
    chmodSync(path, 0o600);
  }
});

test('unusual main checkout settings files are diagnosed without being read', (t) => {
  const cases: [string, string, (path: string) => void][] = [
    [
      'directory',
      'a directory',
      (path) => mkdirSync(path, { recursive: true }),
    ],
  ];
  if (process.platform !== 'win32') {
    cases.push(
      [
        'broken link',
        'a broken symbolic link',
        (path) => {
          mkdirSync(dirname(path), { recursive: true });
          symlinkSync('missing-target', path);
        },
      ],
      [
        'named pipe',
        'a named pipe',
        (path) => {
          mkdirSync(dirname(path), { recursive: true });
          const result = spawnSync('mkfifo', [path], { encoding: 'utf8' });
          assert.equal(result.status, 0, result.stderr);
        },
      ],
    );
  }

  for (const [name, description, prepare] of cases) {
    const fixture = linkedFixture(t);
    const path = mainSettingsPath(fixture);
    prepare(path);
    const expected = `${MAIN_SETTINGS} is ${description}; it was not read`;

    const result = onlyResult(assess(fixture));
    assert.equal(get(result, 'state'), 'unknown-inspection', name);
    assert.ok(
      (get(result, 'diagnostics') as string[]).includes(expected),
      `${name}: ${(get(result, 'diagnostics') as string[]).join('\n')}`,
    );

    const action = onlyAction(buildPlan(fixture));
    assert.equal(get(action, 'action'), 'unsupported', name);
    assert.ok(
      (get(action, 'diagnostics') as string[]).includes(expected),
      `${name}: ${(get(action, 'diagnostics') as string[]).join('\n')}`,
    );
  }
});

test('ordinary checkouts and submodules keep the original approval output', (t) => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-claude-layouts-')));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const home = join(temp, 'home');
  const xdg = join(temp, 'xdg');
  mkdirSync(home, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  useThrowawayHome(t, home, xdg);

  const ordinary = join(temp, 'ordinary');
  initPlainRepo(ordinary);
  const child = join(temp, 'child-source');
  initPlainRepo(child);
  const parent = join(temp, 'parent');
  initPlainRepo(parent);
  git(parent, [
    '-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'child',
  ]);
  const submodule = join(parent, 'child');

  const expected = {
    path: LOCAL_SETTINGS,
    present: false,
    allow: {},
    enabled: [],
    disabled: [],
    enable_all: false,
    outside_checkout: false,
    error: null,
  };
  for (const root of [ordinary, submodule]) {
    assert.deepEqual(toPlain(claudeApprovals(root)), expected);
  }

  writeJson(join(ordinary, LOCAL_SETTINGS), {
    permissions: { allow: [`mcp__${SERVICE}`, `mcp__${SERVICE}`] },
    enabledMcpjsonServers: [SERVICE, SERVICE],
    disabledMcpjsonServers: ['other', 'other'],
  });
  const duplicateSettings = claudeApprovals(ordinary);
  assert.deepEqual(toPlain(get(duplicateSettings, 'allow')), {
    [SERVICE]: ['*', '*'],
  });
  assert.deepEqual(get(duplicateSettings, 'enabled'), [SERVICE, SERVICE]);
  assert.deepEqual(get(duplicateSettings, 'disabled'), ['other', 'other']);
});
