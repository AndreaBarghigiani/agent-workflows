/**
 * Claude linked-worktree approval handling in mcp_configure, using real Git
 * worktrees and throwaway HOME/XDG directories. No test starts Claude or
 * touches real client configuration.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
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

function ordinaryFixture(
  t: TestContext,
  registered: boolean,
  label: string,
): { temp: string; root: string } {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-claude-ordinary-')));
  const home = join(temp, 'home');
  const xdg = join(temp, 'xdg');
  mkdirSync(home, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  useThrowawayHome(t, home, xdg);
  const root = join(temp, label);
  initMcpRepo(root, registered);
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  return { temp, root };
}

function machine(): Dict {
  return { name: 'test-machine' };
}

function mapping(): unknown {
  return { [SERVICE]: { [CLIENT]: SERVICE } };
}

function assessRoot(root: string): Dict {
  return mc.assess(root, {
    machine: machine(),
    mapping: mapping(),
    clients: [CLIENT],
  });
}

function assess(fixture: LinkedFixture): Dict {
  return assessRoot(fixture.linked);
}

function buildPlanRoot(root: string): Dict {
  return mc.buildPlan(
    root,
    mapping(),
    { [SERVICE]: { clients: [CLIENT] } },
    { machine: machine(), clients: [CLIENT] },
  );
}

function buildPlan(fixture: LinkedFixture): Dict {
  return buildPlanRoot(fixture.linked);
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
      'recorded approval: enabledMcpjsonServers; broad' +
        ' enableAllProjectMcpServers grant (flagged; never introduced by' +
        ` this tooling) (including ${MAIN_SETTINGS}); it counts once the` +
        ' workspace is trusted',
    ),
    limitations,
  );
  assert.ok(
    limitations.includes(
      'permission rule for tool calls: permissions.allow server grant' +
        ` (including ${MAIN_SETTINGS}); it doesn't approve the server`,
    ),
    limitations,
  );

  const inspected = claudeApprovals(fixture.linked);
  assert.deepEqual(toPlain(get(inspected, 'allow')), {
    [SERVICE]: ['*'],
    other: ['*'],
  });
  assert.deepEqual(get(inspected, 'enabled'), ['other', SERVICE]);

  const action = onlyAction(buildPlan(fixture));
  assert.equal(get(action, 'action'), 'reuse');
  assert.deepEqual(get(action, 'approvals'), []);
  const outcome = mc.apply(confirm(buildPlan(fixture)));
  assert.deepEqual(get(outcome, 'files_written'), []);
  assert.equal(readFileSync(mainSettingsPath(fixture)).equals(before), true);
  assert.equal(readFileSync(worktreeSettings).equals(worktreeBefore), true);
});

test('a main checkout permission rule is not approval beside an add', (t) => {
  const fixture = linkedFixture(t, { registered: false });
  writeJson(mainSettingsPath(fixture), {
    permissions: { allow: [`mcp__${SERVICE}`] },
  });
  const before = readFileSync(mainSettingsPath(fixture));

  const action = onlyAction(buildPlan(fixture));
  assert.equal(get(action, 'action'), 'add');
  assert.deepEqual(get(action, 'approvals'), [SERVICE]);
  assert.ok(
    (get(action, 'diagnostics') as string[]).some((message) =>
      message.includes('counts once the workspace is trusted')),
  );

  const outcome = mc.apply(confirm(buildPlan(fixture)));
  assert.deepEqual(get(outcome, 'files_written'), [
    LOCAL_SETTINGS,
    '.mcp.json',
  ]);
  assert.equal(readFileSync(mainSettingsPath(fixture)).equals(before), true);
  const written = pyJsonLoads(
    readFileSync(join(fixture.linked, LOCAL_SETTINGS), 'utf8'),
  ) as Dict;
  assert.deepEqual(get(written, 'enabledMcpjsonServers'), [SERVICE]);
  assert.equal(get(written, 'permissions'), undefined);
});

test('each server approval in the main checkout is enough on its own', (t) => {
  for (const approval of [
    { enabledMcpjsonServers: [SERVICE] },
    { enableAllProjectMcpServers: true },
  ]) {
    for (const registered of [true, false]) {
      const fixture = linkedFixture(t, { registered });
      writeJson(mainSettingsPath(fixture), approval);

      const action = onlyAction(buildPlan(fixture));
      assert.equal(get(action, 'action'), registered ? 'reuse' : 'add');
      assert.deepEqual(get(action, 'approvals'), []);
      assert.ok(
        (get(action, 'diagnostics') as string[]).includes(
          'recorded server approval counts once the workspace is trusted',
        ),
      );
      const outcome = mc.apply(confirm(buildPlan(fixture)));
      assert.deepEqual(
        get(outcome, 'files_written'),
        registered ? [] : ['.mcp.json'],
      );
    }
  }

  const fixture = linkedFixture(t);
  writeJson(mainSettingsPath(fixture), { enableAllProjectMcpServers: true });
  const project = get(mc.inspectProject(fixture.linked, [CLIENT]), CLIENT);
  assert.ok(
    (get(project, 'diagnostics') as string[]).some((message) =>
      message.startsWith(`${MAIN_SETTINGS} sets enableAllProjectMcpServers`)),
  );
});

test("each server approval in a linked worktree's own settings is enough on its own", (t) => {
  for (const approval of [
    { enabledMcpjsonServers: [SERVICE] },
    { enableAllProjectMcpServers: true },
  ]) {
    for (const registered of [true, false]) {
      const fixture = linkedFixture(t, { registered });
      const settingsPath = join(fixture.linked, LOCAL_SETTINGS);
      writeJson(settingsPath, approval);

      const action = onlyAction(buildPlan(fixture));
      assert.equal(get(action, 'action'), registered ? 'reuse' : 'add');
      assert.deepEqual(get(action, 'approvals'), []);
      assert.ok(
        (get(action, 'diagnostics') as string[]).includes(
          'recorded server approval counts once the workspace is trusted',
        ),
      );
      const outcome = mc.apply(confirm(buildPlan(fixture)));
      assert.deepEqual(
        get(outcome, 'files_written'),
        registered ? [] : ['.mcp.json'],
      );
    }
  }
});

test('apply reads the main checkout again before it writes', (t) => {
  const reject = JSON.stringify({ disabledMcpjsonServers: [SERVICE] });
  for (const [content, message] of [
    [reject, /main checkout's .* records 'docs'.* no files written/],
    ['{', /main checkout's .* could not be read.* no files written/],
  ] as const) {
    for (const kind of ['add', 'approval-grant', 'reenable']) {
      const fixture = linkedFixture(t, { registered: kind !== 'add' });
      const own = join(fixture.linked, LOCAL_SETTINGS);
      if (kind === 'reenable') writeText(own, reject);
      const plan = confirm(
        buildPlan(fixture),
        kind === 'reenable' ? 'reenable' : undefined,
      );
      assert.equal(
        get(onlyAction(plan), 'action'),
        kind === 'reenable' ? 'conflict-needs-resolution' : kind,
      );
      writeText(mainSettingsPath(fixture), content);

      assert.throws(() => mc.apply(plan), message, kind);
      assert.equal(existsSync(join(fixture.linked, '.mcp.json')), kind !== 'add');
      assert.equal(existsSync(own), kind === 'reenable');
      if (kind === 'reenable') assert.equal(readFileSync(own, 'utf8'), reject);
    }
  }
});

test('two services sharing a rejected name cannot be applied', (t) => {
  const fixture = linkedFixture(t);
  const path = join(fixture.linked, '.agents/mcp-requirements.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  // The third service makes the plan hold the digests that a write needs.
  manifest.services.push(
    { ...manifest.services[0], id: 'extra' },
    {
      ...manifest.services[0],
      id: 'third',
      connection: { type: 'remote', url: 'https://third.example.test/mcp' },
    },
  );
  writeJson(path, manifest);
  writeJson(mainSettingsPath(fixture), { disabledMcpjsonServers: [SERVICE] });
  const plan = mc.buildPlan(
    fixture.linked,
    {
      docs: { claude: SERVICE },
      extra: { claude: SERVICE },
      third: { claude: 'third' },
    },
    {
      docs: { clients: [CLIENT] },
      extra: { clients: [CLIENT] },
      third: { clients: [CLIENT] },
    },
    { machine: machine(), clients: [CLIENT] },
  );
  set(plan, 'confirmed', true);
  const actions = get(plan, 'actions') as Dict[];
  assert.deepEqual(
    actions.map((action) => get(action, 'action')),
    ['conflict-needs-resolution', 'conflict-needs-resolution', 'add'],
  );
  for (const action of actions.slice(0, 2)) {
    set(action, 'resolution', { kind: 'reenable' });
  }
  assert.throws(() => mc.apply(plan), /records 'docs'.* no files written/);
});

test('a main checkout rejection is reported and apply leaves it alone', (t) => {
  for (const registered of [true, false]) {
    const fixture = linkedFixture(t, { registered });
    writeJson(mainSettingsPath(fixture), { disabledMcpjsonServers: [SERVICE] });
    const before = readFileSync(mainSettingsPath(fixture));
    const rejection =
      `${MAIN_SETTINGS} records 'docs' in disabledMcpjsonServers; remove it` +
      ' there, because `apply` never writes that file';

    const result = onlyResult(assess(fixture));
    assert.equal(get(result, 'state'), 'conflict');
    assert.deepEqual(get(result, 'diagnostics'), [rejection]);

    const action = onlyAction(buildPlan(fixture));
    assert.equal(get(action, 'action'), 'unsupported');
    assert.deepEqual(get(action, 'diagnostics'), [rejection]);

    // A hand-added resolution must not turn it into a write.
    for (const kind of [undefined, 'replace', 'reenable', 'add'] as const) {
      const plan = pyJsonLoads(
        jsonDumps(confirm(buildPlan(fixture), kind)),
      ) as Dict;
      try {
        assert.deepEqual(get(mc.apply(plan), 'files_written'), []);
      } catch (error) {
        assert.match((error as Error).message, /no files written/);
      }
    }
    assert.equal(readFileSync(mainSettingsPath(fixture)).equals(before), true);
    assert.equal(existsSync(join(fixture.linked, LOCAL_SETTINGS)), false);
    assert.equal(existsSync(join(fixture.linked, '.mcp.json')), registered);
  }
});

test('a worktree rejection can still be resolved there', (t) => {
  const fixture = linkedFixture(t);
  writeJson(join(fixture.linked, LOCAL_SETTINGS), {
    disabledMcpjsonServers: [SERVICE],
  });
  const rejection = `${LOCAL_SETTINGS} records 'docs' in disabledMcpjsonServers`;

  const result = onlyResult(assess(fixture));
  assert.equal(get(result, 'state'), 'conflict');
  assert.deepEqual(get(result, 'diagnostics'), [
    `${rejection}; explicit resolution required`,
  ]);

  const action = onlyAction(buildPlan(fixture));
  assert.equal(get(action, 'action'), 'conflict-needs-resolution');
  assert.deepEqual(get(action, 'approvals'), [SERVICE]);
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
  assert.deepEqual(get(written, 'enabledMcpjsonServers'), [SERVICE]);
  assert.equal(get(written, 'permissions'), undefined);
});

test('each server approval in an ordinary checkout is enough on its own', (t) => {
  for (const approval of [
    { enabledMcpjsonServers: [SERVICE] },
    { enableAllProjectMcpServers: true },
  ]) {
    for (const registered of [true, false]) {
      const fixture = ordinaryFixture(
        t,
        registered,
        `ordinary-${registered}-${Object.keys(approval)[0]}`,
      );
      const settingsPath = join(fixture.root, LOCAL_SETTINGS);
      writeJson(settingsPath, approval);
      const before = readFileSync(settingsPath);

      const action = onlyAction(buildPlanRoot(fixture.root));
      assert.equal(get(action, 'action'), registered ? 'reuse' : 'add');
      assert.deepEqual(get(action, 'approvals'), []);
      assert.ok(
        (get(action, 'diagnostics') as string[]).includes(
          'recorded server approval counts once the workspace is trusted',
        ),
      );
      const outcome = mc.apply(confirm(buildPlanRoot(fixture.root)));
      assert.deepEqual(
        get(outcome, 'files_written'),
        registered ? [] : ['.mcp.json'],
      );
      assert.equal(readFileSync(settingsPath).equals(before), true);
    }
  }
});

test('a permission rule alone is not approval in an ordinary checkout', (t) => {
  for (const registered of [true, false]) {
    const fixture = ordinaryFixture(t, registered, `permission-${registered}`);
    const settingsPath = join(fixture.root, LOCAL_SETTINGS);
    writeJson(settingsPath, {
      permissions: { allow: [`mcp__${SERVICE}`, 'Bash(git status)'] },
      statusLine: { type: 'command', command: 'fixture-status' },
    });

    if (registered) {
      const limitations = (
        get(onlyResult(assessRoot(fixture.root)), 'limitations') as string[]
      ).join('\n');
      assert.ok(
        limitations.includes('no recorded approval for this registration'),
        limitations,
      );
      assert.ok(
        limitations.includes(
          'permission rule for tool calls: permissions.allow server grant;' +
            " it doesn't approve the server",
        ),
        limitations,
      );
    }

    const action = onlyAction(buildPlanRoot(fixture.root));
    assert.equal(get(action, 'action'), registered ? 'approval-grant' : 'add');
    assert.deepEqual(get(action, 'approvals'), [SERVICE]);
    const plan = confirm(buildPlanRoot(fixture.root));
    const outcome = mc.apply(plan);
    assert.deepEqual(
      get(outcome, 'files_written'),
      registered ? [LOCAL_SETTINGS] : [LOCAL_SETTINGS, '.mcp.json'],
    );
    const written = pyJsonLoads(readFileSync(settingsPath, 'utf8')) as Dict;
    assert.deepEqual(get(written, 'enabledMcpjsonServers'), [SERVICE]);
    assert.deepEqual(toPlain(get(get(written, 'permissions'), 'allow')), [
      `mcp__${SERVICE}`,
      'Bash(git status)',
    ]);
    assert.deepEqual(toPlain(get(written, 'statusLine')), {
      type: 'command',
      command: 'fixture-status',
    });

    const after = readFileSync(settingsPath);
    const second = mc.apply(plan);
    assert.deepEqual(get(second, 'files_written'), []);
    assert.equal(readFileSync(settingsPath).equals(after), true);

    const renewed = onlyAction(buildPlanRoot(fixture.root));
    assert.equal(get(renewed, 'action'), 'reuse');
    assert.deepEqual(get(renewed, 'approvals'), []);
    assert.ok(
      (get(renewed, 'diagnostics') as string[]).includes(
        'recorded server approval counts once the workspace is trusted',
      ),
    );
    assert.deepEqual(
      get(mc.apply(confirm(buildPlanRoot(fixture.root))), 'files_written'),
      [],
    );
  }
});

test('a non-list enabledMcpjsonServers value refuses the write', (t) => {
  const fixture = ordinaryFixture(t, false, 'wrong-type');
  const settingsPath = join(fixture.root, LOCAL_SETTINGS);
  writeJson(settingsPath, { enabledMcpjsonServers: SERVICE });
  const before = readFileSync(settingsPath);
  const action = onlyAction(buildPlanRoot(fixture.root));
  assert.equal(get(action, 'action'), 'add');
  assert.deepEqual(get(action, 'approvals'), [SERVICE]);

  assert.throws(
    () => mc.apply(confirm(buildPlanRoot(fixture.root))),
    /enabledMcpjsonServers' is not a list.*no files written/,
  );
  assert.equal(readFileSync(settingsPath).equals(before), true);
  assert.equal(existsSync(join(fixture.root, '.mcp.json')), false);
});

test('a non-list disabledMcpjsonServers value refuses an approval', (t) => {
  const fixture = ordinaryFixture(t, true, 'wrong-disabled-type');
  const settingsPath = join(fixture.root, LOCAL_SETTINGS);
  writeJson(settingsPath, { disabledMcpjsonServers: SERVICE });
  const before = readFileSync(settingsPath);
  assert.throws(
    () => mc.apply(confirm(buildPlanRoot(fixture.root))),
    /disabledMcpjsonServers' is not a list.*no files written/,
  );
  assert.equal(readFileSync(settingsPath).equals(before), true);
});

test('a rejected or unsupported server gets no trust note', (t) => {
  const fixture = linkedFixture(t);
  const own = join(fixture.linked, LOCAL_SETTINGS);
  const both = {
    enabledMcpjsonServers: [SERVICE],
    disabledMcpjsonServers: [SERVICE],
  };
  for (const [path, kind] of [
    [own, 'conflict-needs-resolution'],
    [mainSettingsPath(fixture), 'unsupported'],
  ] as const) {
    writeJson(path, both);
    const action = onlyAction(buildPlan(fixture));
    assert.equal(get(action, 'action'), kind);
    assert.doesNotMatch(
      (get(action, 'diagnostics') as string[]).join('\n'),
      /once the workspace is trusted/,
    );
    rmSync(path);
  }
});

test('a main checkout settings file that cannot be read is named without its path', (t) => {
  if (process.platform === 'win32') return;
  const cases: Record<string, (path: string) => void> = {
    malformed: (path) => writeFileSync(path, '{'),
    'not permitted': (path) => writeFileSync(path, '{}', { mode: 0 }),
    directory: (path) => mkdirSync(path),
    'broken link': (path) => symlinkSync('missing-target', path),
    'named pipe': (path) => assert.equal(spawnSync('mkfifo', [path]).status, 0),
  };
  for (const [name, prepare] of Object.entries(cases)) {
    const fixture = linkedFixture(t);
    mkdirSync(dirname(mainSettingsPath(fixture)));
    prepare(mainSettingsPath(fixture));
    const expected = [`${MAIN_SETTINGS} could not be read; repair it there`];

    const result = onlyResult(assess(fixture));
    assert.equal(get(result, 'state'), 'unknown-inspection', name);
    assert.deepEqual(get(result, 'diagnostics'), expected, name);

    const action = onlyAction(buildPlan(fixture));
    assert.equal(get(action, 'action'), 'unsupported', name);
    assert.deepEqual(get(action, 'diagnostics'), expected, name);
  }
});

test('a main checkout settings file linked outside that checkout is not read', (t) => {
  const fixture = linkedFixture(t);
  const outside = join(fixture.temp, 'outside.json');
  writeJson(outside, { enabledMcpjsonServers: [SERVICE] });
  mkdirSync(dirname(mainSettingsPath(fixture)));
  symlinkSync(outside, mainSettingsPath(fixture));

  const action = onlyAction(buildPlan(fixture));
  assert.equal(get(action, 'action'), 'unsupported');
  assert.deepEqual(get(action, 'diagnostics'), [
    `${MAIN_SETTINGS} links outside that checkout; it was not read`,
  ]);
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
