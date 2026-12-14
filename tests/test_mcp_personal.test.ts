// Machine-local personal MCP registration tests (issue #11).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import * as mc from '../scripts/mcp_configure.ts';
import { validateSelections } from '../scripts/mcp_selections.ts';

const CLIENTS = ['claude', 'codex', 'opencode', 'antigravity'];
const tempDirs: string[] = [];
const originalPath = process.env.PATH;

beforeEach(() => {
  const bin = temp();
  writeFileSync(join(bin, 'personal-cmd'), '', { mode: 0o700 });
  process.env.PATH = [bin, originalPath].filter(Boolean).join(delimiter);
});

afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  while (tempDirs.length) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-personal-'));
  tempDirs.push(dir);
  return dir;
}

function git(root: string, args: string[]): string {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function rootWithIgnores(base: string, name = 'root'): string {
  const root = join(base, name);
  mkdirSync(join(root, '.agents'), { recursive: true });
  git(root, ['init', '-q']);
  writeFileSync(join(root, '.gitignore'), [
    '/.mcp.json',
    '/.codex/config.toml',
    '/opencode.json',
    '/.agents/mcp_config.json',
    '/.claude/settings.local.json',
    '/.agents/mcp-personal.json',
    '',
  ].join('\n'));
  return root;
}

function selections(document: unknown) {
  return validateSelections(document);
}

function personalDocument(clients: Record<string, string[]>): unknown {
  const selected: Record<string, { args: string[] }> = {};
  for (const [client, args] of Object.entries(clients)) selected[client] = { args };
  return {
    version: 2,
    declined: {},
    personal: {
      personal: {
        type: 'stdio',
        command: ['personal-cmd', '--shared'],
        clients: selected,
      },
    },
  };
}

function build(root: string, docs: unknown, ids = ['personal'], clients = CLIENTS): Map<string, unknown> {
  const machineSelections = selections(docs);
  return mc.buildPlan(root, new Map(), ids, { clients, machineSelections }) as Map<string, unknown>;
}

function confirmedApply(plan: unknown, docs: unknown) {
  (plan as Map<string, unknown>).set('confirmed', true);
  return mc.apply(plan, undefined, {
    machineSelections: selections(docs),
  });
}

test('an unusual ownership file stops apply before any write', () => {
  if (process.platform === 'win32') return;
  for (const kind of ['fifo', 'broken-link', 'directory']) {
    const root = rootWithIgnores(temp());
    const docs = personalDocument({ claude: ['--claude'] });
    const ownership = join(root, '.agents/mcp-personal.json');
    if (kind === 'fifo') assert.equal(spawnSync('mkfifo', [ownership]).status, 0);
    else if (kind === 'broken-link') symlinkSync('missing-target', ownership);
    else mkdirSync(ownership);
    const before = lstatSync(ownership).ino;
    const plan = build(root, docs, ['personal'], ['claude']);
    assert.throws(
      () => confirmedApply(plan, docs),
      /\.agents\/mcp-personal\.json is a .*no files written/,
    );
    assert.equal(lstatSync(ownership).ino, before);
    assert.equal(existsSync(join(root, '.mcp.json')), false);
  }
});

test('personal stdio entries reach every checkout client native syntax, stay redacted, and reapply cleanly', () => {
  const base = temp();
  const root = rootWithIgnores(base);
  const docs = personalDocument({
    claude: ['--claude'],
    codex: ['--codex'],
    opencode: ['--opencode'],
    antigravity: ['--antigravity'],
    t3: ['--t3'],
  });
  const plan = build(root, docs);
  const planText = JSON.stringify(plan, (_, value) => value instanceof Map ? Object.fromEntries(value) : value);
  assert.equal(planText.includes('personal-cmd'), false);
  assert.equal(planText.includes('--claude'), false);
  assert.deepEqual((plan.get('t3_personal') as Map<string, unknown>).get('note'),
    'T3 personal MCP selections are machine-local; this command writes no T3 project settings');

  const outcome = confirmedApply(plan, docs) as Map<string, unknown>;
  assert.equal(outcome.get('refused'), false);
  const claude = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8'));
  assert.deepEqual(claude.mcpServers.personal, {
    command: 'personal-cmd',
    args: ['--shared', '--claude'],
  });
  const codex = readFileSync(join(root, '.codex/config.toml'), 'utf8');
  assert.match(codex, /\[mcp_servers\."personal"\]/);
  assert.match(codex, /args = \["--shared", "--codex"\]/);
  const opencode = JSON.parse(readFileSync(join(root, 'opencode.json'), 'utf8'));
  assert.deepEqual(opencode.mcp.servers.personal.command, ['personal-cmd', '--shared', '--opencode']);
  const antigravity = JSON.parse(readFileSync(join(root, '.agents/mcp_config.json'), 'utf8'));
  assert.deepEqual(antigravity.mcpServers.personal.args, ['--shared', '--antigravity']);
  assert.equal(existsSync(join(root, '.agents/mcp-requirements.json')), false);
  assert.equal(git(root, ['ls-files', '--', '.mcp.json', '.codex/config.toml', 'opencode.json', '.agents/mcp_config.json', '.agents/mcp-personal.json']), '');

  const second = mc.apply(plan, undefined, {
    machineSelections: selections(docs),
  }) as Map<string, unknown>;
  assert.deepEqual(second.get('files_written'), []);
});

test('a fresh checkout regenerates personal registrations solely from the machine file', () => {
  const base = temp();
  const fresh = rootWithIgnores(base, 'fresh');
  const docs = personalDocument({ claude: ['--fresh'], t3: [] });
  const outcome = confirmedApply(build(fresh, docs, ['personal'], ['claude']), docs) as Map<string, unknown>;
  assert.equal(outcome.get('refused'), false);
  const claude = JSON.parse(readFileSync(join(fresh, '.mcp.json'), 'utf8'));
  assert.deepEqual(claude.mcpServers.personal.args, ['--shared', '--fresh']);
});

test('missing executable is isolated to that personal service', () => {
  const base = temp();
  const root = rootWithIgnores(base);
  const docs = {
    version: 2,
    declined: {},
    personal: {
      missing: { type: 'stdio', command: ['gone'], clients: { claude: { args: [] } } },
      present: { type: 'stdio', command: ['personal-cmd'], clients: { claude: { args: [] } } },
    },
  };
  const plan = build(root, docs, ['missing', 'present'], ['claude']);
  const actions = plan.get('actions') as Map<string, unknown>[];
  const missing = actions.find((action) => action.get('service') === 'missing') as Map<string, unknown>;
  const present = actions.find((action) => action.get('service') === 'present') as Map<string, unknown>;
  assert.equal(missing.get('action'), 'unsupported');
  assert.match((missing.get('diagnostics') as string[]).join('\n'), /missing-executable/);
  assert.equal(present.get('action'), 'add');
  confirmedApply(plan, docs);
  const claude = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8'));
  assert.equal(claude.mcpServers.missing, undefined);
  assert.equal(claude.mcpServers.present.command, 'personal-cmd');
});

test('hand-edited same-name entries are preserved rather than overwritten', () => {
  const base = temp();
  const root = rootWithIgnores(base);
  const docs = personalDocument({ claude: ['--generated'] });
  confirmedApply(build(root, docs, ['personal'], ['claude']), docs);
  const path = join(root, '.mcp.json');
  const hand = JSON.stringify({ mcpServers: { personal: { command: 'hand-edited' } } }, null, 2) + '\n';
  writeFileSync(path, hand);
  const plan = build(root, docs, ['personal'], ['claude']);
  const action = (plan.get('actions') as Map<string, unknown>[])[0];
  assert.equal(action.get('action'), 'unsupported');
  assert.match((action.get('diagnostics') as string[]).join('\n'), /preserving the hand-edited entry/);
  const outcome = confirmedApply(plan, docs) as Map<string, unknown>;
  assert.deepEqual(outcome.get('files_written'), []);
  assert.equal(readFileSync(path, 'utf8'), hand);
});

test('recorded generated entries are regenerated when machine-local arguments change', () => {
  const base = temp();
  const root = rootWithIgnores(base);
  const before = personalDocument({ claude: ['--before'] });
  confirmedApply(build(root, before, ['personal'], ['claude']), before);
  const after = personalDocument({ claude: ['--after'] });
  const plan = build(root, after, ['personal'], ['claude']);
  const action = (plan.get('actions') as Map<string, unknown>[])[0];
  assert.equal(action.get('action'), 'add');
  assert.equal(action.get('personal_regenerate'), true);
  confirmedApply(plan, after);
  const claude = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8'));
  assert.deepEqual(claude.mcpServers.personal.args, ['--shared', '--after']);
});

test('tracked or unignored checkout files make personal registration unsupported without writes', () => {
  const base = temp();
  const root = join(base, 'root');
  mkdirSync(join(root, '.agents'), { recursive: true });
  git(root, ['init', '-q']);
  writeFileSync(join(root, '.mcp.json'), '{"mcpServers":{}}\n');
  git(root, ['add', '.mcp.json']);
  const docs = personalDocument({ claude: [] });
  const plan = build(root, docs, ['personal'], ['claude']);
  const action = (plan.get('actions') as Map<string, unknown>[])[0];
  assert.equal(action.get('action'), 'unsupported');
  assert.match((action.get('diagnostics') as string[]).join('\n'), /tracked|not ignored/);
  const outcome = confirmedApply(plan, docs) as Map<string, unknown>;
  assert.deepEqual(outcome.get('files_written'), []);
  assert.equal(readFileSync(join(root, '.mcp.json'), 'utf8'), '{"mcpServers":{}}\n');
  assert.equal(existsSync(join(root, '.agents/mcp-personal.json')), false);
});

test('Paper-style remote OAuth entries are planned without tokens while T3 stays agent-led', () => {
  const base = temp();
  const root = rootWithIgnores(base);
  const docs = {
    version: 2,
    declined: {},
    personal: {
      'paper-remote': {
        type: 'remote',
        url: 'https://paper.example.test/mcp',
        auth: { mechanism: 'oauth' },
        clients: {
          claude: { args: [] },
          codex: { args: [] },
          opencode: { args: [] },
          t3: { args: [] },
        },
      },
    },
  };
  const plan = build(root, docs, ['paper-remote'], ['claude', 'codex', 'opencode']);
  const text = JSON.stringify(plan, (_, value) => value instanceof Map ? Object.fromEntries(value) : value);
  assert.equal(text.includes('paper.example.test'), false);
  assert.match(text, /select t3 alone for the offline project-scoped T3 plan/);
  confirmedApply(plan, docs);
  const claude = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8'));
  assert.deepEqual(claude.mcpServers['paper-remote'], {
    type: 'http',
    url: 'https://paper.example.test/mcp',
  });
});

test('CLI probes unregistered personal executables and reports T3-only selections in the default plan', () => {
  const base = temp();
  const root = rootWithIgnores(base);
  const home = join(base, 'home');
  const config = join(base, 'config');
  mkdirSync(home);
  mkdirSync(config);
  const selectionsPath = join(base, 'selections.json');
  const machinePath = join(base, 'machine.json');
  const mappingPath = join(base, 'mapping.json');
  writeFileSync(mappingPath, '{}');
  const missingPath = join(base, 'missing-private-bin');
  writeFileSync(selectionsPath, JSON.stringify({
    version: 2,
    declined: {},
    personal: {
      installed: { type: 'stdio', command: ['personal-cmd'], clients: { claude: { args: [] } } },
      missing: { type: 'stdio', command: [missingPath], clients: { claude: { args: [] } } },
      paper: {
        type: 'remote',
        url: 'https://paper.example.test/mcp',
        clients: { t3: { args: [] } },
      },
    },
  }));
  function cli(script: string, args: string[]): string {
    const result = spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: config },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }

  const descriptor = cli('scripts/mcp_discover.ts', ['--root', root, '--format', 'machine']);
  assert.ok(!JSON.parse(descriptor).executables.includes('personal-cmd'));
  writeFileSync(machinePath, descriptor);
  const configArgs = ['--root', root, '--clients', 'claude', '--machine-selections', selectionsPath];
  const checkText = cli('scripts/mcp_configure.ts', ['check', ...configArgs]);
  assert.ok(!checkText.includes(missingPath));
  const check = JSON.parse(checkText);
  assert.deepEqual(check.results.map(({ state }: { state: string }) => state), ['proposed', 'missing-executable']);

  for (const machineArgs of [[], ['--machine', machinePath]]) {
    const plan = JSON.parse(cli('scripts/mcp_configure.ts', ['plan', ...configArgs, '--mapping', mappingPath, ...machineArgs]));
    assert.deepEqual(plan.actions.map(({ action }: { action: string }) => action), ['add', 'unsupported']);
    assert.match(plan.actions[1].diagnostics.join(' '), /missing-executable/);
    assert.deepEqual(plan.t3_personal.entries.map(({ service }: { service: string }) => service), ['paper']);
  }
  assert.equal(existsSync(join(root, '.mcp.json')), false);
});
