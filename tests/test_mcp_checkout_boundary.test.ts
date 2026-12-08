import { test, afterEach } from 'node:test';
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

afterEach(() => {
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
  assert.ok(settings.includes('mcp__memory'));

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

function privateGitCase(kind: 'tracked' | 'untracked' | 'global-exclude'): void {
  const temp = tempdir();
  const root = join(temp, 'checkout');
  const fakeHome = join(temp, 'fake-home');
  mkdirSync(fakeHome, { recursive: true });
  const prevGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  initRepo(root, kind === 'tracked' ? '' : '.claude/settings.local.json\n');
  createCheckout(root, { privateService: true });
  try {
    if (kind === 'global-exclude') {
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
    if (kind === 'global-exclude') {
      assert.equal(get(destination, 'git_status'), 'ignored');
      assert.equal(get(destination, 'ignore_source'), 'global-exclude');
      assert.ok(!jsonDumps(plan).includes('global-ignore'));
    }
    assert.throws(
      () => mc.apply(plan, undefined, { machine: machine(), home: fakeHome }),
      kind === 'tracked'
        ? /tracked by Git/
        : kind === 'untracked'
          ? /not git-ignored/
          : /global Git excludes/,
    );
    assert.equal(readFileSync(join(root, '.mcp.json'), 'utf8'), before);
    assert.equal(existsSync(join(fakeHome, '.claude.json')), false);
  } finally {
    if (prevGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobalConfig;
  }
}

test('machine-local writes refuse tracked, unignored, and global-only excluded destinations', () => {
  privateGitCase('tracked');
  privateGitCase('untracked');
  privateGitCase('global-exclude');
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
