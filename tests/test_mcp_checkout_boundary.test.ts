import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as mc from '../scripts/mcp_configure.ts';
import { jsonDumps } from '../scripts/memory_connections.ts';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = join(REPO, 'scripts', 'mcp_configure.ts');
const PRIVATE_ENDPOINT = 'https://private-mem.internal.test/mcp';
const MACHINE_B_ENDPOINT = 'https://machine-b.private-mem.internal.test/mcp';
const SENTINEL = 'SYNTHETIC_SECRET_SENTINEL_NEVER_READ';
const LOCAL_REF = 'synthetic-private-memory';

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
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, member]) => [
        key,
        toPlain(member),
      ]),
    );
  }
  return value;
}

function makeTemp(): string {
  return mkdtempSync(join(tmpdir(), 'mcp-checkout-boundary-'));
}

const temps: string[] = [];
function tempdir(): string {
  const dir = makeTemp();
  temps.push(dir);
  return dir;
}

const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const key of [
    'HOME',
    'XDG_CONFIG_HOME',
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_NOSYSTEM',
  ]) {
    savedEnv[key] = process.env[key];
  }
  const isolatedHome = tempdir();
  mkdirSync(join(isolatedHome, '.config'), { recursive: true });
  process.env.HOME = isolatedHome;
  process.env.XDG_CONFIG_HOME = join(isolatedHome, '.config');
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  while (temps.length) {
    rmSync(temps.pop() as string, { recursive: true, force: true });
  }
});

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function manifest(connection: unknown): unknown {
  return {
    version: 1,
    services: [
      {
        id: 'memory',
        purpose: 'Synthetic private memory service.',
        required: true,
        workflows: ['*'],
        guidance: ['docs/guide.md'],
        connection,
        verification: {
          description: 'No live probe is performed in these tests.',
          read_only: true,
        },
      },
    ],
  };
}

function createCheckout(
  root: string,
  options: { privateService?: boolean; unrelated?: boolean } = {},
): void {
  mkdirSync(join(root, '.claude'), { recursive: true });
  const connection = options.privateService
    ? { type: 'remote', local_config_ref: LOCAL_REF }
    : { type: 'remote', url: 'https://tracker.example.test/mcp' };
  writeJson(join(root, '.agents/mcp-requirements.json'), manifest(connection));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs/guide.md'), '# Synthetic guidance\n');
  writeJson(join(root, '.mcp.json'), {
    mcpServers: options.unrelated
      ? {
          unrelated: {
            type: 'http',
            url: 'https://unrelated.example.test/mcp',
          },
        }
      : {},
  });
  writeJson(join(root, '.claude/settings.local.json'), {
    permissions: { allow: ['mcp__unrelated'] },
    statusLine: { type: 'command', command: 'synthetic-status' },
  });
}

function machine(endpoint = PRIVATE_ENDPOINT): Dict {
  return {
    local_config_refs: {
      [LOCAL_REF]: { endpoint },
    },
  } as Dict;
}

function privatePlan(root: string): Dict {
  return mc.buildPlan(root, { memory: { claude: 'memory' } }, ['memory'], {
    clients: ['claude'],
    machine: machine(),
  });
}

function publicPlan(root: string): Dict {
  return mc.buildPlan(root, { memory: { claude: 'memory' } }, ['memory'], {
    clients: ['claude'],
    machine: {} as Dict,
  });
}

function confirm(plan: Dict): Dict {
  set(plan, 'confirmed', true);
  return plan;
}

function git(root: string, args: string[]): string {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? '/dev/null',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function initRepo(root: string, gitignore = ''): void {
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-q']);
  if (gitignore !== '') writeFileSync(join(root, '.gitignore'), gitignore);
}

function commitAll(root: string): void {
  git(root, ['add', '-A']);
  git(root, [
    '-c',
    'user.email=test@example.test',
    '-c',
    'user.name=test',
    'commit',
    '-qm',
    'fixture',
  ]);
}

function cliEnv(fakeHome: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: fakeHome,
    XDG_CONFIG_HOME: join(fakeHome, '.config'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    ...extra,
  };
}

function runCliPlan(
  root: string,
  fakeHome: string,
  mappingPath: string,
  outPath: string,
  args: string[] = [],
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(
    process.execPath,
    [
      SCRIPT,
      'plan',
      '--root',
      root,
      '--clients',
      'claude',
      '--mapping',
      mappingPath,
      '--out',
      outPath,
      ...args,
    ],
    { encoding: 'utf8', env: cliEnv(fakeHome) },
  );
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function runCliApply(
  planPath: string,
  fakeHome: string,
  args: string[] = [],
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(
    process.execPath,
    [SCRIPT, 'apply', '--plan', planPath, '--confirm', ...args],
    { encoding: 'utf8', env: cliEnv(fakeHome) },
  );
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function handcraftedPlan(root: string, file: string, scope?: string): unknown {
  const action: Record<string, unknown> = {
    service: 'memory',
    client: 'claude',
    registration: 'memory',
    action: 'add',
    file,
    entry: { type: 'http', url: 'https://public.example.test/mcp' },
    approvals: [],
    untranslated: [],
    diagnostics: [],
    prerequisites: [],
    resolution: null,
    applied: false,
  };
  if (scope !== undefined) action.scope = scope;
  return {
    kind: 'mcp-configure-plan',
    version: 1,
    root,
    confirmed: true,
    files: {
      [file]: { digest: null, present: false },
      '.claude/settings.local.json': { digest: null, present: false },
    },
    actions: [action],
    diagnostics: [],
    prerequisites: [],
  };
}

test('claude local and home destinations are refused before reads or writes', () => {
  const temp = tempdir();
  const root = join(temp, 'checkout');
  const fakeHome = join(temp, 'fake-home');
  mkdirSync(root, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  const homeFile = join(fakeHome, '.claude.json');
  writeFileSync(homeFile, `{"secret":"${SENTINEL}"}\n`);
  const beforeHome = readFileSync(homeFile, 'utf8');

  const inspected = mc.inspectDestination(root, '~/.claude.json', {
    home: fakeHome,
    client: 'claude',
    scopeLabel: 'local',
  });
  assert.equal(get(inspected, 'inside_checkout'), false);
  assert.equal(get(inspected, 'allowed'), false);
  assert.equal(get(inspected, 'resolved'), null);
  assert.match(String(get(inspected, 'reason')), /\.mcp\.json/);
  assert.ok(!jsonDumps(inspected).includes(fakeHome));
  assert.ok(!jsonDumps(inspected).includes(SENTINEL));

  for (const [label, file, scope] of [
    ['tilde', '~/.claude.json', undefined],
    ['abs', homeFile, undefined],
    ['local', '.mcp.json', 'local'],
    ['user', '.mcp.json', 'user'],
  ] as const) {
    const plan = handcraftedPlan(root, file, scope);
    assert.throws(
      () => mc.apply(plan, undefined, { home: fakeHome }),
      /outside the checkout|~\/\.claude\.json/,
    );
    assert.equal(readFileSync(homeFile, 'utf8'), beforeHome);

    const planPath = join(temp, `plan-${label}.json`);
    writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
    const outcome = runCliApply(planPath, fakeHome);
    assert.equal(outcome.status, 1);
    assert.match(outcome.stderr, /outside the checkout|~\/\.claude\.json/);
    assert.equal(readFileSync(homeFile, 'utf8'), beforeHome);
  }
});

test('existing, dangling, parent-directory, and loop symlinks cannot escape the checkout', () => {
  const cases = [
    'existing-file-symlink',
    'dangling-file-symlink',
    'existing-parent-symlink',
    'dangling-parent-symlink',
    'symlink-loop',
  ] as const;
  for (const kind of cases) {
    const temp = tempdir();
    const root = join(temp, 'checkout');
    const fakeHome = join(temp, 'fake-home');
    createCheckout(root);
    mkdirSync(fakeHome, { recursive: true });
    const mcpPath = join(root, '.mcp.json');
    const claudeDir = join(root, '.claude');
    const homeFile = join(fakeHome, '.claude.json');
    const beforeSettings = readFileSync(
      join(root, '.claude/settings.local.json'),
      'utf8',
    );

    if (kind === 'existing-file-symlink') {
      writeFileSync(homeFile, `{"secret":"${SENTINEL}"}\n`);
      rmSync(mcpPath);
      symlinkSync(homeFile, mcpPath);
    } else if (kind === 'dangling-file-symlink') {
      rmSync(mcpPath);
      symlinkSync(join(fakeHome, 'missing-claude.json'), mcpPath);
    } else if (kind === 'existing-parent-symlink') {
      mkdirSync(join(fakeHome, 'claude-target'), { recursive: true });
      writeFileSync(
        join(fakeHome, 'claude-target/settings.local.json'),
        `{"secret":"${SENTINEL}"}\n`,
      );
      rmSync(claudeDir, { recursive: true, force: true });
      symlinkSync(join(fakeHome, 'claude-target'), claudeDir);
    } else if (kind === 'dangling-parent-symlink') {
      rmSync(claudeDir, { recursive: true, force: true });
      symlinkSync(join(fakeHome, 'missing-claude-dir'), claudeDir);
    } else {
      rmSync(mcpPath);
      symlinkSync('.mcp-loop-b', mcpPath);
      symlinkSync('.mcp.json', join(root, '.mcp-loop-b'));
    }

    const beforeHomeEntries = existsSync(homeFile)
      ? readFileSync(homeFile, 'utf8')
      : null;
    const report = mc.assess(root, {
      clients: ['claude'],
      mapping: { memory: { claude: 'memory' } },
    });
    assert.ok(!jsonDumps(report).includes(SENTINEL));
    if (
      kind === 'existing-file-symlink' ||
      kind === 'dangling-file-symlink' ||
      kind === 'symlink-loop'
    ) {
      const results = get(report, 'results') as Dict[];
      assert.equal(get(results[0], 'state'), 'unsupported');
    }
    const plan = confirm(publicPlan(root));
    assert.ok(!jsonDumps(plan).includes(SENTINEL));
    assert.throws(
      () => mc.apply(plan, undefined, { home: fakeHome }),
      /outside the project root|symlink loop/,
    );

    if (beforeHomeEntries !== null) {
      assert.equal(readFileSync(homeFile, 'utf8'), beforeHomeEntries);
    }
    assert.equal(existsSync(join(fakeHome, 'missing-claude.json')), false);
    assert.equal(existsSync(join(fakeHome, 'missing-claude-dir')), false);
    if (kind === 'existing-file-symlink' || kind === 'dangling-file-symlink') {
      assert.equal(lstatSync(mcpPath).isSymbolicLink(), true);
      assert.equal(
        readlinkSync(mcpPath),
        kind === 'existing-file-symlink'
          ? homeFile
          : join(fakeHome, 'missing-claude.json'),
      );
      assert.equal(
        readFileSync(join(root, '.claude/settings.local.json'), 'utf8'),
        beforeSettings,
      );
    }
    if (kind === 'symlink-loop') {
      assert.equal(lstatSync(mcpPath).isSymbolicLink(), true);
    }
  }
});

test('checkout apply redacts private endpoints, resolves them only with --machine, and stays idempotent', () => {
  const temp = tempdir();
  const root = join(temp, 'checkout');
  const fakeHome = join(temp, 'fake-home');
  mkdirSync(fakeHome, { recursive: true });
  initRepo(root, '.mcp.json\n.claude/settings.local.json\n');
  createCheckout(root, { privateService: true, unrelated: true });
  commitAll(root);

  const plan = privatePlan(root);
  const action = (get(plan, 'actions') as Dict[])[0];
  assert.equal(get(action, 'machine_local'), true);
  assert.equal(get(action, 'local_config_ref'), LOCAL_REF);
  assert.equal(
    get(get(action, 'entry'), 'url'),
    `<local_config_ref:${LOCAL_REF}>`,
  );
  const states = get(action, 'states');
  assert.equal(get(states, 'registration'), 'add');
  assert.equal(get(states, 'trust_or_approval'), 'planned');
  assert.equal(get(states, 'live_project_access'), 'unverified');
  const destination = get(action, 'destination');
  assert.equal(get(destination, 'git_status'), 'ignored');
  assert.equal(get(destination, 'ignore_source'), '.gitignore');
  assert.ok(!jsonDumps(plan).includes(PRIVATE_ENDPOINT));

  confirm(plan);
  const planPath = join(temp, 'reviewed-plan.json');
  writeFileSync(planPath, `${jsonDumps(plan)}\n`);
  const machinePath = join(temp, 'machine.json');
  writeJson(machinePath, machine());

  const refused = runCliApply(planPath, fakeHome);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /requires --machine/);
  assert.ok(!readFileSync(join(root, '.mcp.json'), 'utf8').includes(PRIVATE_ENDPOINT));

  const applied = runCliApply(planPath, fakeHome, ['--machine', machinePath]);
  assert.equal(applied.status, 0, applied.stderr);
  const written = readFileSync(join(root, '.mcp.json'), 'utf8');
  assert.ok(written.includes(PRIVATE_ENDPOINT));
  assert.ok(written.includes('https://unrelated.example.test/mcp'));
  const settings = readFileSync(join(root, '.claude/settings.local.json'), 'utf8');
  assert.ok(settings.includes('mcp__unrelated'));
  assert.ok(settings.includes('synthetic-status'));
  assert.deepEqual(
    (JSON.parse(settings) as { enabledMcpjsonServers?: unknown })
      .enabledMcpjsonServers,
    ['memory'],
  );
  assert.ok(!settings.includes('mcp__memory'));

  const refreshed = readFileSync(planPath, 'utf8');
  assert.ok(refreshed.includes(`<local_config_ref:${LOCAL_REF}>`));
  assert.ok(!refreshed.includes(PRIVATE_ENDPOINT));

  const second = runCliApply(planPath, fakeHome, ['--machine', machinePath]);
  assert.equal(second.status, 0, second.stderr);
  const outcome = JSON.parse(second.stdout) as Record<string, unknown>;
  assert.deepEqual(outcome.files_written, []);
  assert.equal(readFileSync(join(root, '.mcp.json'), 'utf8'), written);
  assert.equal(git(root, ['status', '--porcelain']), '');
  assert.equal(existsSync(join(fakeHome, '.claude.json')), false);
});

function privateGitCase(
  kind: 'tracked' | 'untracked' | 'info-exclude' | 'global-exclude',
): void {
  const temp = tempdir();
  const root = join(temp, 'checkout');
  const fakeHome = join(temp, 'fake-home');
  mkdirSync(fakeHome, { recursive: true });
  const prevGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  initRepo(root, kind === 'tracked' ? '' : '.claude/settings.local.json\n');
  createCheckout(root, { privateService: true });
  try {
    if (kind === 'info-exclude') {
      writeFileSync(join(root, '.git', 'info', 'exclude'), '.mcp.json\n');
    } else if (kind === 'global-exclude') {
      const globalIgnore = join(temp, 'global-ignore');
      writeFileSync(globalIgnore, '.mcp.json\n');
      const globalConfig = join(temp, 'global-config');
      writeFileSync(
        globalConfig,
        `[core]\n\texcludesFile = ${globalIgnore}\n`,
      );
      process.env.GIT_CONFIG_GLOBAL = globalConfig;
    }
    commitAll(root);
    if (kind === 'untracked') {
      // The committed fixture records only the manifest and settings rule; the
      // destination itself is present but neither tracked nor ignored.
      git(root, ['rm', '-q', '--cached', '.mcp.json']);
      git(root, [
        '-c',
        'user.email=test@example.test',
        '-c',
        'user.name=test',
        'commit',
        '-qm',
        'untrack destination',
      ]);
    }

    const before = readFileSync(join(root, '.mcp.json'), 'utf8');
    const plan = confirm(privatePlan(root));
    const destination = get((get(plan, 'actions') as Dict[])[0], 'destination');
    if (kind === 'tracked') assert.equal(get(destination, 'git_status'), 'tracked');
    if (kind === 'untracked') assert.equal(get(destination, 'git_status'), 'untracked');
    if (kind === 'info-exclude') {
      assert.equal(get(destination, 'git_status'), 'ignored');
      assert.equal(get(destination, 'ignore_source'), '.git/info/exclude');
      assert.equal(get(destination, 'ignore_source_tracked'), null);
      assert.equal(get(destination, 'allowed'), false);
    }
    if (kind === 'global-exclude') {
      assert.equal(get(destination, 'git_status'), 'ignored');
      assert.equal(get(destination, 'ignore_source'), 'global-exclude');
      assert.equal(get(destination, 'ignore_source_tracked'), null);
      assert.ok(!jsonDumps(plan).includes('global-ignore'));
    }
    assert.throws(
      () => mc.apply(plan, undefined, { machine: machine(), home: fakeHome }),
      kind === 'tracked'
        ? /tracked by Git/
        : kind === 'untracked'
          ? /not git-ignored/
          : kind === 'info-exclude'
            ? /\.git\/info\/exclude/
            : /global Git excludes/,
    );
    assert.equal(readFileSync(join(root, '.mcp.json'), 'utf8'), before);
    assert.equal(existsSync(join(fakeHome, '.claude.json')), false);
  } finally {
    if (prevGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobalConfig;
  }
}

test('machine-local writes refuse tracked, unignored, info-exclude, and global-only excluded destinations', () => {
  privateGitCase('tracked');
  privateGitCase('untracked');
  privateGitCase('info-exclude');
  privateGitCase('global-exclude');
});

test('untracked .gitignore emits advisory locally and fresh clone without it refuses', () => {
  const temp = tempdir();
  const root = join(temp, 'checkout');
  const fakeHome = join(temp, 'fake-home');
  mkdirSync(fakeHome, { recursive: true });
  initRepo(root, '');
  createCheckout(root, { privateService: true });
  commitAll(root);
  git(root, ['rm', '-q', '--cached', '.mcp.json', '.claude/settings.local.json']);
  git(root, [
    '-c',
    'user.email=test@example.test',
    '-c',
    'user.name=test',
    'commit',
    '-qm',
    'untrack client destinations',
  ]);
  writeFileSync(
    join(root, '.gitignore'),
    '.mcp.json\n.claude/settings.local.json\n',
  );

  const plan = confirm(privatePlan(root));
  const action = (get(plan, 'actions') as Dict[])[0];
  const dest = get(action, 'destination');
  assert.equal(get(dest, 'git_status'), 'ignored');
  assert.equal(get(dest, 'ignore_source'), '.gitignore');
  assert.equal(get(dest, 'ignore_source_tracked'), false);
  assert.equal(get(dest, 'allowed'), true);
  assert.ok(
    (get(action, 'diagnostics') as string[]).some((d) =>
      d.includes('untracked .gitignore'),
    ),
  );
  mc.apply(plan, undefined, { machine: machine(), home: fakeHome });
  assert.ok(readFileSync(join(root, '.mcp.json'), 'utf8').includes(PRIVATE_ENDPOINT));

  const clone = join(temp, 'clone');
  git(temp, ['clone', '-q', root, clone]);
  const clonePlan = confirm(privatePlan(clone));
  assert.throws(
    () =>
      mc.apply(clonePlan, undefined, {
        machine: machine(MACHINE_B_ENDPOINT),
        home: fakeHome,
      }),
    /not git-ignored/,
  );
  assert.equal(existsSync(join(clone, '.mcp.json')), false);
  assert.equal(existsSync(join(fakeHome, '.claude.json')), false);
});

test('stdio command_ref enforces machine-local git boundary and redacts private command paths', () => {
  const privateTool = '/home/synthetic-user/.local/bin/private-tool';
  const stdioManifest = {
    version: 1,
    services: [
      {
        id: 'tool',
        purpose: 'Synthetic machine-local stdio tool.',
        required: false,
        workflows: ['*'],
        guidance: ['docs/guide.md'],
        connection: { type: 'stdio', command_ref: 'TOOL_CMD' },
        verification: { description: 'No live probe.', read_only: true },
      },
    ],
  };

  // Tracked destination refuses both path-bearing and bare command_ref commands.
  for (const cmd of [
    [privateTool, '--serve'],
    ['private-tool', '--stdio'],
  ]) {
    const temp = tempdir();
    const root = join(temp, 'checkout');
    const fakeHome = join(temp, 'fake-home');
    mkdirSync(fakeHome, { recursive: true });
    initRepo(root, '');
    createCheckout(root, { unrelated: true });
    writeJson(join(root, '.agents/mcp-requirements.json'), stdioManifest);
    commitAll(root);
    const before = readFileSync(join(root, '.mcp.json'), 'utf8');

    const cmdMachine = {
      executables: [cmd[0]],
      local_config_refs: { TOOL_CMD: { command: cmd } },
    } as unknown as Dict;
    const plan = confirm(
      mc.buildPlan(root, { tool: { claude: 'tool' } }, ['tool'], {
        clients: ['claude'],
        machine: cmdMachine,
      }),
    );
    const action = (get(plan, 'actions') as Dict[])[0];
    assert.equal(get(action, 'machine_local'), true);
    if (cmd[0] === privateTool) {
      assert.equal(get(action, 'command_ref'), 'TOOL_CMD');
      assert.equal(get(get(action, 'entry'), 'command'), '<command_ref:TOOL_CMD>');
      assert.equal(get(get(action, 'entry'), 'args'), undefined);
      assert.ok(!jsonDumps(plan).includes(privateTool));
    } else {
      assert.equal(get(action, 'command_ref'), null);
      assert.equal(get(get(action, 'entry'), 'command'), 'private-tool');
    }
    assert.throws(
      () => mc.apply(plan, undefined, { machine: cmdMachine, home: fakeHome }),
      /tracked by Git/,
    );
    assert.equal(readFileSync(join(root, '.mcp.json'), 'utf8'), before);
    assert.equal(existsSync(join(fakeHome, '.claude.json')), false);
  }

  // Ignored destination with path-bearing command_ref resolves via CLI --machine
  // while keeping the plan redacted and double-apply idempotent.
  const temp = tempdir();
  const root = join(temp, 'checkout');
  const fakeHome = join(temp, 'fake-home');
  mkdirSync(fakeHome, { recursive: true });
  initRepo(root, '.mcp.json\n.claude/settings.local.json\n');
  createCheckout(root, { unrelated: true });
  writeJson(join(root, '.agents/mcp-requirements.json'), stdioManifest);
  commitAll(root);

  const mappingPath = join(temp, 'mapping.json');
  const machinePath = join(temp, 'machine.json');
  const planPath = join(temp, 'plan.json');
  writeJson(mappingPath, { tool: { claude: 'tool' } });
  writeJson(machinePath, {
    executables: [],
    local_config_refs: { TOOL_CMD: { command: [privateTool, '--serve'] } },
  });
  const missing = runCliPlan(root, fakeHome, mappingPath, planPath, [
    '--machine',
    machinePath,
  ]);
  assert.equal(missing.status, 0, missing.stderr);
  const missingPlan = readFileSync(planPath, 'utf8');
  assert.match(missingPlan, /the configured executable does not resolve/);
  assert.ok(!missingPlan.includes(privateTool));

  writeJson(machinePath, {
    executables: [privateTool],
    local_config_refs: { TOOL_CMD: { command: [privateTool, '--serve'] } },
  });

  const planned = runCliPlan(root, fakeHome, mappingPath, planPath, [
    '--machine',
    machinePath,
  ]);
  assert.equal(planned.status, 0, planned.stderr);
  const planText = readFileSync(planPath, 'utf8');
  assert.ok(planText.includes('<command_ref:TOOL_CMD>'));
  assert.ok(!planText.includes(privateTool));
  const parsedPlan = JSON.parse(planText) as Record<string, unknown>;
  parsedPlan.confirmed = true;
  writeJson(planPath, parsedPlan);

  const withoutMachine = runCliApply(planPath, fakeHome);
  assert.equal(withoutMachine.status, 1);
  assert.match(withoutMachine.stderr, /requires --machine/);
  assert.ok(!readFileSync(join(root, '.mcp.json'), 'utf8').includes(privateTool));

  const applied = runCliApply(planPath, fakeHome, ['--machine', machinePath]);
  assert.equal(applied.status, 0, applied.stderr);
  const written = JSON.parse(
    readFileSync(join(root, '.mcp.json'), 'utf8'),
  ) as Record<string, unknown>;
  const toolEntry = (written.mcpServers as Record<string, unknown>).tool as Record<
    string,
    unknown
  >;
  assert.equal(toolEntry.command, privateTool);
  assert.deepEqual(toolEntry.args, ['--serve']);
  assert.ok(
    Boolean(
      (written.mcpServers as Record<string, unknown>).unrelated,
    ),
  );
  const refreshedPlan = readFileSync(planPath, 'utf8');
  assert.ok(refreshedPlan.includes('<command_ref:TOOL_CMD>'));
  assert.ok(!refreshedPlan.includes(privateTool));

  const second = runCliApply(planPath, fakeHome, ['--machine', machinePath]);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual((JSON.parse(second.stdout) as Record<string, unknown>).files_written, []);
  assert.equal(git(root, ['status', '--porcelain']), '');
  assert.equal(existsSync(join(fakeHome, '.claude.json')), false);
});

test('fresh checkout reruns stay clean with tracked ignore rules and refuse without them', () => {
  const temp = tempdir();
  const fakeHome = join(temp, 'fake-home');
  mkdirSync(fakeHome, { recursive: true });
  const source = join(temp, 'source');
  initRepo(source, '.mcp.json\n.claude/settings.local.json\n');
  createCheckout(source, { privateService: true });
  commitAll(source);
  const clone = join(temp, 'clone');
  git(temp, ['clone', '-q', source, clone]);

  const plan = confirm(privatePlan(clone));
  assert.ok(!jsonDumps(plan).includes(MACHINE_B_ENDPOINT));
  mc.apply(plan, undefined, { machine: machine(MACHINE_B_ENDPOINT), home: fakeHome });
  assert.ok(readFileSync(join(clone, '.mcp.json'), 'utf8').includes(MACHINE_B_ENDPOINT));
  assert.equal(git(clone, ['status', '--porcelain']), '');
  assert.equal(existsSync(join(fakeHome, '.claude.json')), false);
  const trackedText = git(clone, ['ls-files']);
  assert.ok(!trackedText.includes('.mcp.json'));
  for (const file of trackedText.split('\n').filter(Boolean)) {
    assert.ok(!readFileSync(join(clone, file), 'utf8').includes(MACHINE_B_ENDPOINT));
  }

  const badSource = join(temp, 'bad-source');
  initRepo(badSource, '');
  createCheckout(badSource, { privateService: true });
  commitAll(badSource);
  git(badSource, ['rm', '-q', '--cached', '.mcp.json']);
  git(badSource, [
    '-c',
    'user.email=test@example.test',
    '-c',
    'user.name=test',
    'commit',
    '-qm',
    'untrack destination',
  ]);
  const badClone = join(temp, 'bad-clone');
  git(temp, ['clone', '-q', badSource, badClone]);
  const badPlan = confirm(privatePlan(badClone));
  assert.throws(
    () =>
      mc.apply(badPlan, undefined, {
        machine: machine(MACHINE_B_ENDPOINT),
        home: fakeHome,
      }),
    /not git-ignored/,
  );
  assert.equal(existsSync(join(badClone, '.mcp.json')), false);
  assert.equal(git(badClone, ['status', '--porcelain']), '');
  assert.equal(existsSync(join(fakeHome, '.claude.json')), false);
});

test('symlinked and relative checkout roots resolve cleanly without escaping', () => {
  const temp = tempdir();
  const realRoot = join(temp, 'real-checkout');
  initRepo(realRoot, '.mcp.json\n.claude/settings.local.json\n');
  createCheckout(realRoot, { privateService: true });
  commitAll(realRoot);

  const linkRoot = join(temp, 'link-checkout');
  symlinkSync(realRoot, linkRoot);
  const inspected = mc.inspectDestination(linkRoot, '.mcp.json', {
    machineLocal: true,
  });
  assert.equal(get(inspected, 'inside_checkout'), true);
  assert.equal(get(inspected, 'resolved'), '.mcp.json');
  assert.equal(get(inspected, 'git_status'), 'ignored');
  assert.equal(get(inspected, 'allowed'), true);

  const relRoot = join(linkRoot, '..', 'link-checkout');
  const plan = mc.buildPlan(relRoot, { memory: { claude: 'memory' } }, ['memory'], {
    clients: ['claude'],
    machine: machine(),
  });
  const action = (get(plan, 'actions') as Dict[])[0];
  const dest = get(action, 'destination');
  assert.equal(get(dest, 'inside_checkout'), true);
  assert.equal(get(dest, 'resolved'), '.mcp.json');
  assert.equal(get(dest, 'allowed'), true);
});

test('outside-helper proposals are proposed, unverified, rejected, or redirected explicitly', () => {
  const temp = tempdir();
  const root = join(temp, 'checkout');
  const fakeHome = join(temp, 'fake-home');
  mkdirSync(fakeHome, { recursive: true });
  initRepo(root, '.cursor/mcp.json\n');
  writeFileSync(join(root, '.gitignore'), '.cursor/mcp.json\n');
  commitAll(root);

  const proposed = mc.evaluateExternalProposal(
    root,
    {
      client: 'cursor',
      service: 'memory',
      destination: '.cursor/mcp.json',
      verified_evidence: 'Synthetic checkout-scoped JSON shape verified in repository documentation.',
      machine_local: true,
      redacted_summary: 'add memory remote entry; endpoint redacted',
    },
    { home: fakeHome },
  );
  assert.equal(get(proposed, 'status'), 'proposed');
  assert.equal(get(proposed, 'allowed'), true);
  assert.equal(get(get(proposed, 'states'), 'registration'), 'planned-external');
  assert.equal(get(get(proposed, 'states'), 'trust_or_approval'), 'unverified');
  assert.equal(get(get(proposed, 'states'), 'live_project_access'), 'unverified');

  const unverified = mc.evaluateExternalProposal(
    root,
    { client: 'cursor', service: 'memory', destination: '.cursor/mcp.json' },
    { home: fakeHome },
  );
  assert.equal(get(unverified, 'status'), 'unverified');
  assert.equal(get(unverified, 'allowed'), false);

  const outside = mc.evaluateExternalProposal(
    root,
    {
      client: 'cursor',
      service: 'memory',
      destination: '~/.cursor/mcp.json',
      verified_evidence: 'synthetic evidence',
    },
    { home: fakeHome },
  );
  assert.equal(get(outside, 'status'), 'rejected-outside-checkout');
  assert.equal(get(outside, 'allowed'), false);

  mkdirSync(join(fakeHome, 'cursor-target'), { recursive: true });
  symlinkSync(join(fakeHome, 'cursor-target'), join(root, '.cursor'));
  const escaping = mc.evaluateExternalProposal(
    root,
    {
      client: 'cursor',
      service: 'memory',
      destination: '.cursor/mcp.json',
      verified_evidence: 'synthetic evidence',
    },
    { home: fakeHome },
  );
  assert.equal(get(escaping, 'status'), 'rejected-outside-checkout');

  const helper = mc.evaluateExternalProposal(
    root,
    {
      client: 'claude',
      service: 'memory',
      destination: '~/.claude.json',
      scope_label: 'local',
      verified_evidence: 'synthetic evidence',
    },
    { home: fakeHome },
  );
  assert.equal(get(helper, 'status'), 'use-helper');
  assert.equal(get(helper, 'allowed'), false);
});

test('cli plan --external includes verified external proposals and refuses unverified or outside ones on apply', () => {
  const temp = tempdir();
  const root = join(temp, 'checkout');
  const fakeHome = join(temp, 'fake-home');
  mkdirSync(fakeHome, { recursive: true });
  initRepo(root, '.mcp.json\n.claude/settings.local.json\n.cursor/mcp.json\n');
  createCheckout(root, { privateService: true, unrelated: true });
  commitAll(root);

  const mappingPath = join(temp, 'mapping.json');
  const machinePath = join(temp, 'machine.json');
  const externalGoodPath = join(temp, 'external-good.json');
  const externalBadPath = join(temp, 'external-bad.json');
  const goodPlanPath = join(temp, 'plan-good.json');
  const badPlanPath = join(temp, 'plan-bad.json');

  writeJson(mappingPath, { memory: { claude: 'memory' } });
  writeJson(machinePath, machine());
  writeJson(externalGoodPath, [
    {
      client: 'cursor',
      service: 'memory',
      destination: '.cursor/mcp.json',
      verified_evidence: 'Synthetic checkout-scoped JSON format verified.',
      machine_local: true,
      redacted_summary: 'add memory remote entry; endpoint redacted',
    },
  ]);
  writeJson(externalBadPath, [
    {
      client: 'cursor',
      service: 'memory',
      destination: '~/.cursor/mcp.json',
      verified_evidence: 'synthetic evidence',
    },
  ]);

  const goodPlanned = runCliPlan(root, fakeHome, mappingPath, goodPlanPath, [
    '--machine',
    machinePath,
    '--external',
    externalGoodPath,
  ]);
  assert.equal(goodPlanned.status, 0, goodPlanned.stderr);
  const goodPlan = JSON.parse(readFileSync(goodPlanPath, 'utf8')) as Record<string, unknown>;
  const goodProposals = goodPlan.external_proposals as Array<Record<string, unknown>>;
  assert.equal(goodProposals.length, 1);
  assert.equal(goodProposals[0].status, 'proposed');
  assert.equal(goodProposals[0].allowed, true);
  assert.ok(
    Object.hasOwn(goodPlan.destinations as Record<string, unknown>, '.cursor/mcp.json'),
  );

  // An outside-checkout external proposal fails at apply even when confirmed.
  const badPlanned = runCliPlan(root, fakeHome, mappingPath, badPlanPath, [
    '--machine',
    machinePath,
    '--external',
    externalBadPath,
  ]);
  assert.equal(badPlanned.status, 0, badPlanned.stderr);
  const badPlan = JSON.parse(readFileSync(badPlanPath, 'utf8')) as Record<string, unknown>;
  const badProposals = badPlan.external_proposals as Array<Record<string, unknown>>;
  assert.equal(badProposals[0].status, 'rejected-outside-checkout');
  assert.equal(badProposals[0].allowed, false);
  badPlan.confirmed = true;
  writeJson(badPlanPath, badPlan);

  const beforeMcp = readFileSync(join(root, '.mcp.json'), 'utf8');
  const refused = runCliApply(badPlanPath, fakeHome, ['--machine', machinePath]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /outside-helper proposal/);
  assert.equal(readFileSync(join(root, '.mcp.json'), 'utf8'), beforeMcp);

  goodPlan.confirmed = true;
  writeJson(goodPlanPath, goodPlan);
  const applied = runCliApply(goodPlanPath, fakeHome, ['--machine', machinePath]);
  assert.equal(applied.status, 0, applied.stderr);
  const outcome = JSON.parse(applied.stdout) as Record<string, unknown>;
  const deferred = outcome.external_deferred as Array<Record<string, unknown>>;
  assert.equal(deferred.length, 1);
  assert.equal(deferred[0].client, 'cursor');
  assert.equal(deferred[0].destination, '.cursor/mcp.json');
  assert.equal(existsSync(join(root, '.cursor/mcp.json')), false);
  assert.ok(readFileSync(join(root, '.mcp.json'), 'utf8').includes(PRIVATE_ENDPOINT));
  assert.equal(existsSync(join(fakeHome, '.claude.json')), false);
});
