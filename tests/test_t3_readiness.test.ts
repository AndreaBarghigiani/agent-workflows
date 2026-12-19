/**
 * `node:test` counterpart of `tests/test_t3_readiness.py` (issue #117).
 * Test names keep the Python method names so the mapping in
 * docs/node-port.md stays one-to-one. The pinned library fixture carries
 * the TypeScript modules (`*.ts`, `scripts/lib`, the `.mjs` template)
 * plus `t3_bootstrap.py` as the flag-unset generated template — the same
 * mixed pin this repository carries during the transition.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { constants as osConstants, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ValueError } from '../scripts/lib/pyerrors.ts';
import { jsonDumpsDefault } from '../scripts/lib/pyjson.ts';
import { MEMORY_SKILLS } from '../scripts/install.ts';
import * as readiness from '../scripts/t3_readiness.ts';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const READINESS_TS = join(REPO, 'scripts/t3_readiness.ts');
const BOOTSTRAP_MJS = join(REPO, 'scripts/t3_bootstrap.mjs');
const BOOTSTRAP_PY = '.agent-workflows-t3.py';
const BOOTSTRAP_MJS_NAME = '.agent-workflows-t3.mjs';
const CONFIG_NAME = '.agent-workflows-t3.json';

type Dict = Record<string, unknown> | Map<string, unknown>;

function dictGet(m: Dict, k: string): unknown {
  return m instanceof Map ? m.get(k) : m[k];
}
function dictSet(m: Dict, k: string, v: unknown): void {
  if (m instanceof Map) m.set(k, v); else m[k] = v;
}
function dictSpread(m: Dict, k: string, v: unknown): Map<string, unknown> {
  const copy = new Map<string, unknown>(m as Map<string, unknown>);
  copy.set(k, v);
  return copy;
}
function eqPy(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((x, i) => eqPy(x, (b as unknown[])[i]))
    );
  }
  const isD = (v: unknown): v is Dict =>
    v instanceof Map ||
    (typeof v === 'object' && v !== null && !Array.isArray(v));
  if (isD(a) || isD(b)) {
    if (!isD(a) || !isD(b)) return false;
    const ka = a instanceof Map ? [...a.keys()] : Object.keys(a);
    const kb = b instanceof Map ? [...b.keys()] : Object.keys(b);
    return (
      ka.length === kb.length &&
      ka.every((k) => dictGet(b, k) !== undefined || kb.includes(k)) &&
      ka.every((k) => eqPy(dictGet(a, k), dictGet(b, k)))
    );
  }
  return false;
}

function statusOf(result: ReturnType<typeof spawnSync>): number {
  if (result.status !== null) return result.status;
  const signals = osConstants.signals as Record<string, number>;
  return -(signals[result.signal ?? ''] ?? 0);
}

function runGit(root: string, args: string[]): string {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
  });
  if (statusOf(result) !== 0) {
    throw new Error(`git -C ${root} ${args.join(' ')}: ${result.stderr}`);
  }
  return (result.stdout ?? '').trim();
}

function commit(root: string, message: string): void {
  runGit(root, [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '-qm', message,
  ]);
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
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

function throwsRegex(fn: () => unknown, pattern: RegExp): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assertValueError(thrown);
  assert.match((thrown as Error).message, pattern);
}

/**
 * `assertRaises(ValueError)` — the pinned library's helpers throw their own
 * module instance of `ValueError`, so match the Python class name, not the
 * repo's `instanceof`.
 */
function assertValueError(thrown: unknown): void {
  assert.ok(
    thrown instanceof Error &&
      (thrown instanceof ValueError || thrown.name === 'ValueError'),
    `expected ValueError, got ${String(thrown)}`,
  );
}

async function rejectsRegex(
  fn: () => Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  let thrown: unknown;
  try {
    await fn();
  } catch (error) {
    thrown = error;
  }
  assertValueError(thrown);
  assert.match((thrown as Error).message, pattern);
}

type HelperModule = Record<string, unknown>;

interface Fixture {
  tmp: string;
  root: string;
  library: string;
  config: Map<string, unknown>;
  install: HelperModule;
}

/**
 * Mirrors `T3ReadinessTests.setUp`: pinned library with the TypeScript
 * modules, demo installed skill, `setup-demo` reference-only skill and the
 * memory skill set; a consumer with the submodule, baseline install and
 * the recorded choice, then `configure()` producing the generated assets.
 */
async function makeFixture(
  options: {
    pinMode?: 'mixed' | 'python-only';
    omitPin?: string[];
    dispatcher?: boolean;
    /** Stub `.py` files written into the pin before it is committed. */
    stubPin?: string[];
  } = {},
): Promise<Fixture> {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 't3-readiness-')));
  const root = join(tmp, 'consumer');
  const source = join(tmp, 'library-source');
  mkdirSync(root);
  mkdirSync(source);
  runGit(root, ['init', '-q']);
  runGit(source, ['init', '-q']);
  if (options.pinMode === 'python-only') {
    // Python-era pin: the `.py` names are enough — migration detection keys
    // on their presence and the suite never executes them.
    for (const name of [
      'install.py',
      'setup_memory.py',
      't3_readiness.py',
      't3_bootstrap.py',
    ]) {
      writeText(join(source, 'scripts', name), '# python-era stub\n');
    }
  } else {
    cpSync(join(REPO, 'scripts'), join(source, 'scripts'), {
      recursive: true,
    });
  }
  if (options.dispatcher) {
    cpSync(join(REPO, 'bin'), join(source, 'bin'), { recursive: true });
  }
  for (const name of options.omitPin ?? []) {
    rmSync(join(source, 'scripts', name), { force: true });
  }
  for (const name of options.stubPin ?? []) {
    writeText(join(source, 'scripts', name), '# python-era stub\n');
  }
  for (const [name, frontmatter] of [
    ['demo', ''],
    ['setup-demo', 'distribution: reference-only\n'],
    ...MEMORY_SKILLS.map((n) => [n, ''] as [string, string]),
  ] as [string, string][]) {
    writeText(
      join(source, '.agents/skills', name, 'SKILL.md'),
      `---\nname: ${name}\n${frontmatter}---\nFixture.\n`,
    );
  }
  writeText(join(source, '.codex/agents/demo.toml'), "name='demo'\n");
  runGit(source, ['add', '.']);
  commit(source, 'library pin');
  runGit(root, [
    '-c', 'protocol.file.allow=always',
    'submodule', 'add', '-q', source, '.agent-workflows',
  ]);
  const library = join(root, '.agent-workflows');
  writeText(join(root, 'AGENTS.md'), '# Consumer\n');
  let install: HelperModule = {};
  if (options.pinMode === 'python-only') {
    // A Python-only pin cannot host the TypeScript helpers; write the
    // recorded capability directly instead of running a baseline install.
    writeText(
      join(root, '.agent-workflows-capabilities.json'),
      '{\n  "schema_version": 1,\n  "memory": "declined"\n}\n',
    );
  } else {
    install = (await import(
      pathToFileURL(join(library, 'scripts/install.ts')).href
    )) as HelperModule;
    captureStdout(() =>
      (install.install as CallableFunction)(library, root, {
        codex_agents: true,
        memory: 'declined',
      }),
    );
  }
  runGit(root, ['add', '.gitmodules', '.agent-workflows', 'AGENTS.md']);
  commit(root, 'consumer pin and instructions');
  const config = new Map<string, unknown>([
    ['choice', 'enabled'],
    ['library', '.agent-workflows'],
    ['base', runGit(root, ['rev-parse', 'HEAD'])],
    ['profiles', ['demo.toml']],
    ['memory', new Map<string, unknown>()],
  ]);
  writeText(join(root, CONFIG_NAME), jsonDumpsDefault(config));
  if (options.pinMode !== 'python-only') {
    await readiness.configure(root);
  }
  return { tmp, root, library, config, install };
}

function save(f: Fixture): void {
  writeText(join(f.root, CONFIG_NAME), jsonDumpsDefault(f.config));
}

function selected(f: Fixture): string {
  return join(f.root, '.agents/skills/demo');
}

/** Record the memory choice; the enabled toolkit then expects the memory skill link. */
function enableMemory(f: Fixture): void {
  (f.install.write_capabilities as CallableFunction)(f.root, 'enabled');
}

function runCli(
  args: string[],
  env: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [READINESS_TS, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return {
    status: statusOf(result),
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function configData(root: string): Map<string, unknown> {
  return JSON.parse(readFileSync(join(root, CONFIG_NAME), 'utf8')) as never;
}

test('test_issue_only_reference_only_and_local_profiles', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const profile = join(f.root, '.codex/agents/demo.toml');
  unlinkSync(profile);
  writeText(profile, 'local override\n');
  await readiness.assess(f.root);
  await readiness.check_action(f.root);
  await readiness.restore_missing(f.root);
  assert.equal(readFileSync(profile, 'utf8'), 'local override\n');
  assert.equal(existsSync(join(f.root, '.agents/skills/setup-demo')), false);
  assert.equal(existsSync(join(f.root, '.agents/memory')), false);
});

test('test_wrong_source_and_local_skill_override_are_preserved', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  unlinkSync(selected(f));
  const outside = join(f.tmp, 'other-skill');
  mkdirSync(outside);
  symlinkSync(outside, selected(f));
  await rejectsRegex(() => readiness.restore_missing(f.root), /wrong source/);
  assert.equal(lstatSync(selected(f)).isSymbolicLink(), true);
  assert.equal(realpathSync(selected(f)), realpathSync(outside));
  unlinkSync(selected(f));
  mkdirSync(selected(f));
  await rejectsRegex(() => readiness.assess(f.root), /Local skill override/);
});

test('test_reference_pointer_requires_exact_source', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const agents = join(f.root, 'AGENTS.md');
  writeText(
    agents,
    readFileSync(agents, 'utf8').replace(
      '.agent-workflows/.agents/skills/setup-demo',
      'somewhere/setup-demo',
    ),
  );
  await rejectsRegex(() => readiness.assess(f.root), /pointer differs/);
});

test('test_library_must_be_own_tracked_clean_pin', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  writeText(join(f.root, 'stub/scripts/t3_readiness.py'), '# stub\n');
  dictSet(f.config, 'library', 'stub');
  save(f);
  await rejectsRegex(() => readiness.assess(f.root), /gitlink/);
  dictSet(f.config, 'library', '.agent-workflows');
  save(f);
  const helper = join(f.library, 'scripts/t3_readiness.ts');
  writeText(helper, readFileSync(helper, 'utf8') + '# dirty\n');
  await rejectsRegex(() => readiness.assess(f.root), /dirty/);
});

test('test_mismatched_pin_and_uninitialized_submodule_are_not_repaired', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const original = runGit(f.library, ['rev-parse', 'HEAD']);
  runGit(f.library, [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-qm', 'off pin',
  ]);
  const changed = runGit(f.library, ['rev-parse', 'HEAD']);
  await rejectsRegex(() => readiness.assess(f.root), /HEAD differs/);
  assert.equal(runGit(f.library, ['rev-parse', 'HEAD']), changed);
  runGit(f.library, ['checkout', '-q', original]);
  runGit(f.root, ['submodule', 'deinit', '--force', '.agent-workflows']);
  await rejectsRegex(() => readiness.assess(f.root), /uninitialized/);
});

test('test_wrong_base_prevents_preparation', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  unlinkSync(selected(f));
  dictSet(f.config, 'base', 'missing-base');
  save(f);
  await rejectsRegex(() => readiness.restore_missing(f.root), /Expected base/);
  assert.equal(existsSync(selected(f)), false);
});

test('test_prepare_restores_missing_selection_and_copies_no_routing_then_repeats', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  enableMemory(f);
  const memorySkill = join(f.root, '.agents/skills', MEMORY_SKILLS[0]);
  unlinkSync(selected(f));
  await rejectsRegex(() => readiness.assess(f.root), /prerequisite missing/);
  await readiness.restore_missing(f.root);
  await readiness.assess(f.root);
  assert.equal(lstatSync(selected(f)).isSymbolicLink(), true);
  assert.equal(lstatSync(memorySkill).isSymbolicLink(), true);
  // The routing travels in the tracked AGENTS.md: nothing is generated.
  assert.equal(existsSync(join(f.root, '.agents/memory')), false);
  assert.equal(existsSync(join(f.root, '.agents/memory-routing.md')), false);
  const before = lstatSync(memorySkill).mtimeMs;
  await readiness.restore_missing(f.root);
  assert.equal(lstatSync(memorySkill).mtimeMs, before);
});

test('test_custom_library_path_works_without_shell_interpolation', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const name = "vendor/$odd`' path";
  mkdirSync(join(f.root, 'vendor'));
  runGit(f.root, ['mv', '.agent-workflows', name]);
  commit(f.root, 'relocate fixture pin');
  f.library = join(f.root, name);
  dictSet(f.config, 'library', name);
  dictSet(f.config, 'base', runGit(f.root, ['rev-parse', 'HEAD']));
  save(f);
  // A path change requires a reviewed normal selected installation refresh.
  unlinkSync(selected(f));
  unlinkSync(join(f.root, '.codex/agents/demo.toml'));
  const agents = join(f.root, 'AGENTS.md');
  writeText(
    agents,
    readFileSync(agents, 'utf8').replace(
      '.agent-workflows/.agents',
      `${name}/.agents`,
    ),
  );
  await readiness.restore_missing(f.root);
  await readiness.configure(f.root);
  await readiness.check_action(f.root);
  assert.equal(
    dictGet(readiness.action(), 'command'),
    'node .agent-workflows-t3.mjs',
  );
  assert.equal(
    realpathSync(selected(f)),
    join(f.library, '.agents/skills/demo'),
  );
});

test('test_generate_preserves_fields_actions_and_unchanged_bytes', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const path = join(f.root, 't3.json');
  writeText(
    path,
    jsonDumpsDefault(
      new Map<string, unknown>([
        ['unrelated', new Map<string, unknown>([['keep', true]])],
        [
          'scripts',
          [
            new Map<string, unknown>([
              ['id', 'manual'],
              ['name', 'Manual'],
              ['command', 'true'],
            ]),
          ],
        ],
      ]),
    ),
  );
  await readiness.configure(f.root);
  const data = JSON.parse(readFileSync(path, 'utf8')) as {
    unrelated: { keep: boolean };
    scripts: Record<string, unknown>[];
  };
  assert.equal(data.unrelated.keep, true);
  assert.equal(data.scripts.length, 2);
  assert.equal(data.scripts[1]['async'], false);
  assert.equal(data.scripts[1]['runOnSettle'], false);
  const before = new Map(
    ['t3.json', BOOTSTRAP_MJS_NAME].map((name) => [
      name,
      readFileSync(join(f.root, name)),
    ]),
  );
  await readiness.configure(f.root);
  for (const [name, bytes] of before) {
    assert.deepEqual(readFileSync(join(f.root, name)), bytes);
  }
});

test('test_composed_followup_action_is_preserved_and_ready', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  await readiness.configure(f.root);
  const path = join(f.root, 't3.json');
  const data = JSON.parse(readFileSync(path, 'utf8')) as {
    scripts: { command: string }[];
  };
  data.scripts[0].command +=
    ' && node .agent-workflows/bin/agent-workflows.ts' +
    ' install --project . --check';
  writeText(path, JSON.stringify(data, null, 4) + '\n');
  const before = readFileSync(path);
  await readiness.configure(f.root);
  await readiness.check_action(f.root);
  assert.deepEqual(readFileSync(path), before);
});

test('test_invalid_composition_is_refused', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const base = readiness.action();
  for (const suffix of [' &&', ' || true', ' ; true']) {
    const item = dictSpread(
      base,
      'command',
      `${dictGet(base, 'command')}${suffix}`,
    );
    writeText(
      join(f.root, 't3.json'),
      jsonDumpsDefault(new Map<string, unknown>([['scripts', [item]]])),
    );
    await rejectsRegex(() => readiness.configure(f.root), /conflicts/);
  }
});

test('test_customized_actions_and_competing_roles_are_refused', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const path = join(f.root, 't3.json');
  const base = readiness.action();
  const variants: Map<string, unknown>[] = [
    dictSpread(base, 'runOnWorktreeCreate', false) as Map<string, unknown>,
    dictSpread(base, 'id', 'other') as Map<string, unknown>,
    new Map<string, unknown>([
      ['name', ' Agent workflows checkout readiness '],
      ['command', 'true'],
    ]),
    new Map<string, unknown>([
      ['name', 'Other'],
      ['command', ' node .agent-workflows-t3.mjs '],
    ]),
    new Map<string, unknown>([
      ['id', 'existing'],
      ['name', 'Existing setup'],
      ['command', 'existing'],
      ['runOnWorktreeCreate', true],
    ]),
  ];
  for (const item of variants) {
    writeText(path, jsonDumpsDefault(new Map<string, unknown>([['scripts', [item]]])));
    const before = readFileSync(path);
    await rejectsRegex(() => readiness.configure(f.root), /conflicts/);
    assert.deepEqual(readFileSync(path), before);
  }
});

test('test_malformed_config_and_generated_assets_are_non_mutating', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const path = join(f.root, 't3.json');
  writeText(path, '{"scripts":');
  const launcher = join(f.root, BOOTSTRAP_MJS_NAME);
  unlinkSync(launcher);
  const before = readFileSync(path);
  await assert.rejects(() => readiness.configure(f.root));
  assert.equal(existsSync(launcher), false);
  assert.deepEqual(readFileSync(path), before);
  unlinkSync(path);
  await rejectsRegex(() => readiness.check_action(f.root), /missing/);
});

test('test_customized_launcher_is_preserved', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const path = join(f.root, BOOTSTRAP_MJS_NAME);
  writeText(path, '# customized launcher\n');
  await rejectsRegex(() => readiness.configure(f.root), /customized or stale/);
  assert.equal(readFileSync(path, 'utf8'), '# customized launcher\n');
});

test('test_decline_requires_no_library_or_memory_and_cannot_generate', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  dictSet(f.config, 'choice', 'declined');
  save(f);
  runGit(f.root, ['submodule', 'deinit', '--force', '.agent-workflows']);
  assert.match((await readiness.assess(f.root))[0], /declined/);
  await readiness.check_action(f.root);
  const before = readFileSync(join(f.root, 't3.json'));
  await rejectsRegex(() => readiness.configure(f.root), /requires enabled/);
  assert.deepEqual(readFileSync(join(f.root, 't3.json')), before);
});

test('test_legacy_skills_array_is_ignored_and_toolkit_is_derived', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  dictSet(f.config, 'skills', [
    { name: 'demo', mode: 'installed' },
    { name: 'setup-demo', mode: 'reference-only' },
  ]);
  save(f);
  await readiness.assess(f.root);
  await readiness.check_action(f.root);
  dictSet(f.config, 'skills', []);
  save(f);
  await readiness.assess(f.root);
  assert.equal(lstatSync(selected(f)).isSymbolicLink(), true);
});

test('test_memory_choice_lives_only_in_capabilities_file', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  unlinkSync(join(f.root, '.agent-workflows-capabilities.json'));
  await rejectsRegex(
    () => readiness.assess(f.root),
    /Memory choice not recorded/,
  );
  (f.install.write_capabilities as CallableFunction)(f.root, 'declined');
  await readiness.assess(f.root);
  dictSet(
    f.config,
    'memory',
    new Map<string, unknown>([
      ['enabled', true],
      ['routing_source', null],
    ]),
  );
  save(f);
  const before = readFileSync(join(f.root, CONFIG_NAME));
  await rejectsRegex(() => readiness.assess(f.root), /conflicts with the/);
  assert.deepEqual(readFileSync(join(f.root, CONFIG_NAME)), before);
  (f.install.write_capabilities as CallableFunction)(f.root, 'enabled');
  await rejectsRegex(() => readiness.assess(f.root), /prerequisite missing/);
  await readiness.restore_missing(f.root);
  await readiness.assess(f.root);
});

const LEFTOVER = /Leftover memory\.routing_source in \.agent-workflows-t3\.json is ignored by this version; remove it \(see docs\/memory\/migration\.md\)\./;

test('test_legacy_memory_keys_are_accepted_ignored_and_reported', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  enableMemory(f);
  await readiness.restore_missing(f.root);
  for (const [memory, reported] of [
    [{}, false],
    [{ routing_source: null }, true],
    [{ routing_source: '.agents/memory-routing.md' }, true],
    [{ enabled: true }, false],
    [{ enabled: true, routing_source: null }, true],
  ] as [Record<string, unknown>, boolean][]) {
    dictSet(f.config, 'memory', new Map(Object.entries(memory)));
    save(f);
    readiness.validate_config(readiness.load(f.root));
    const result = runCli(['--project', f.root, '--check']);
    assert.equal(result.status, 0, `${JSON.stringify(memory)}: ${result.stderr}`);
    assert.equal(LEFTOVER.test(result.stdout), reported, JSON.stringify(memory));
    // The legacy value is never read: even an unsafe path is just ignored.
    assert.deepEqual(await readiness.assess(f.root), [
      'Checkout prerequisites ready; action registration, execution, ' +
        'discovery and MCP are separate observations',
      ...(reported ? [result.stdout.split('\n').find((l) => LEFTOVER.test(l)) as string] : []),
    ]);
  }
});

test('test_unknown_memory_key_and_non_object_memory_are_refused', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  for (const memory of [{ other: 1 }, { enabled: true, mcp_server: 'x' }, 'enabled', null, []]) {
    const data = new Map(f.config);
    data.set('memory', memory instanceof Object && !Array.isArray(memory) ? new Map(Object.entries(memory)) : memory);
    throwsRegex(
      () => readiness.validate_config(data),
      /\.agent-workflows-t3\.json memory must be an empty object \(legacy enabled and routing_source keys are ignored\)/,
    );
  }
  throwsRegex(
    () => readiness.validate_config(dictSpread(f.config, 'memory', new Map([['enabled', 'yes']]))),
    /memory enabled must be a boolean/,
  );
});

test('test_routing_source_flags_are_rejected_by_the_parser', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  for (const flag of ['--check-routing-source', '--reconcile-routing-source']) {
    const alone = runCli(['--project', f.root, flag]);
    assert.equal(alone.status, 2, flag);
    assert.match(alone.stderr, /one of the arguments --check --prepare --configure-action --record-choice is required/);
    const withMode = runCli(['--project', f.root, '--check', flag]);
    assert.equal(withMode.status, 2, flag);
    assert.match(withMode.stderr, new RegExp(`unrecognized arguments: ${flag}`));
  }
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.doesNotMatch(help.stdout, /routing-source/);
  const usage = runCli(['--project', f.root]);
  assert.doesNotMatch(usage.stderr, /routing-source/);
  assert.equal(typeof (readiness as Record<string, unknown>).routing_source_status, 'undefined');
  assert.equal(typeof (readiness as Record<string, unknown>).reconcile_routing_source, 'undefined');
  assert.equal(typeof (readiness as Record<string, unknown>).source_must_move, 'undefined');
});

test('test_declined_choice_records_an_empty_memory_object', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  unlinkSync(join(f.root, CONFIG_NAME));
  await readiness.record_choice(f.root, 'declined');
  const data = JSON.parse(readFileSync(join(f.root, CONFIG_NAME), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(data.memory, {});
  assert.equal(data.choice, 'declined');
  assert.deepEqual(readiness.load(f.root) instanceof Map, true);
});

test('test_fresh_worktree_of_a_memory_consumer_gets_only_skill_links', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  enableMemory(f);
  await readiness.restore_missing(f.root);
  // The tracked AGENTS.md carries the routing; the links are untracked.
  const agents = join(f.root, 'AGENTS.md');
  writeText(
    agents,
    readFileSync(agents, 'utf8') +
      '\n<!-- agent-workflows:memory:start -->\n## Development memory\n\n' +
      '- `write_project`: `demo`\n<!-- agent-workflows:memory:end -->\n',
  );
  await readiness.configure(f.root);
  runGit(f.root, ['add', '.gitmodules', '.agent-workflows', 'AGENTS.md', CONFIG_NAME, BOOTSTRAP_MJS_NAME, 't3.json', '.agent-workflows-capabilities.json']);
  commit(f.root, 'memory consumer');
  const env = { ...process.env, GIT_ALLOW_PROTOCOL: 'file' };
  const worktree = join(f.tmp, 'fresh-worktree');
  const add = spawnSync(
    'git',
    ['-C', f.root, 'worktree', 'add', '-b', 'fresh', worktree, 'HEAD'],
    { encoding: 'utf8', env },
  );
  assert.equal(statusOf(add), 0, add.stderr);
  const committed = readFileSync(join(worktree, 'AGENTS.md'));
  const boot = spawnSync(process.execPath, [join(worktree, BOOTSTRAP_MJS_NAME)], {
    cwd: worktree, encoding: 'utf8', env,
  });
  assert.equal(statusOf(boot), 0, boot.stderr);
  const library = join(worktree, '.agent-workflows');
  for (const mode of ['--check', '--prepare']) {
    const result = spawnSync(
      process.execPath,
      [join(library, 'scripts/t3_readiness.ts'), '--project', worktree, mode],
      { encoding: 'utf8', env },
    );
    assert.equal(statusOf(result), 0, `${mode}: ${result.stderr}`);
  }
  assert.deepEqual(readFileSync(join(worktree, 'AGENTS.md')), committed);
  assert.equal(existsSync(join(worktree, '.agents/memory')), false);
  assert.equal(existsSync(join(worktree, '.agents/memory-routing.md')), false);
  const created = runGit(worktree, ['status', '--porcelain', '--untracked-files=all'])
    .split('\n')
    .filter(Boolean);
  assert.ok(created.length > 0);
  for (const line of created) {
    assert.match(line, /^\?\? (\.agents\/skills|\.codex\/agents)\//, line);
    assert.ok(lstatSync(join(worktree, line.slice(3))).isSymbolicLink(), line);
  }
});

test('test_invalid_enablement_never_persists_partial_choice', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const path = join(f.root, CONFIG_NAME);
  unlinkSync(path);
  const reviewed = join(f.root, 'reviewed.json');
  for (const changes of [
    { base: 'absent' },
    { profiles: ['unknown.toml'] },
    { memory: { enabled: 'false', routing_source: null } },
  ]) {
    const merged = new Map(f.config);
    for (const [k, v] of Object.entries(changes)) merged.set(k, v);
    writeText(reviewed, jsonDumpsDefault(merged));
    await assert.rejects(() =>
      readiness.record_choice(f.root, 'enabled', reviewed),
    );
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(`${path}.preflight`), false);
  }
});

test('test_unchanged_choice_reruns_and_explicit_later_enablement', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const path = join(f.root, CONFIG_NAME);
  unlinkSync(path);
  await readiness.record_choice(f.root, 'declined');
  const before = readFileSync(path);
  await readiness.record_choice(f.root, 'declined');
  assert.deepEqual(readFileSync(path), before);
  const reviewed = join(f.root, 'reviewed.json');
  writeText(reviewed, jsonDumpsDefault(f.config));
  await rejectsRegex(
    () => readiness.record_choice(f.root, 'enabled', reviewed),
    /already recorded/,
  );
  assert.deepEqual(readFileSync(path), before);
  await readiness.record_choice(f.root, 'enabled', reviewed, true);
  assert.ok(eqPy(readiness.load(f.root), f.config));
});

test('test_cli_check_does_not_create_or_repair_missing_assets', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  unlinkSync(selected(f));
  let result = runCli(['--project', f.root, '--check']);
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(selected(f)), false);
  result = runCli(['--project', f.root, '--check', '--prepare']);
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(selected(f)), false);
});

test('test_cli_missing_manifest_names_the_documented_setup_commands', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const path = join(f.root, CONFIG_NAME);
  unlinkSync(path);
  for (const mode of ['--check', '--prepare', '--configure-action']) {
    const result = runCli(['--project', f.root, mode]);
    assert.equal(result.status, 1, mode);
    assert.doesNotMatch(result.stderr, /^Missing path:/, mode);
    for (const expected of [
      path,
      't3_readiness --project . --record-choice enabled' +
        ' --config-file reviewed-t3-inputs.json\n',
      't3_readiness --project . --configure-action\n',
      "owner's explicitly reviewed decision",
      '--record-choice declined',
      'docs/t3-checkout-readiness.md',
    ]) {
      assert.ok(result.stderr.includes(expected), `${mode}: ${expected}`);
    }
    assert.equal(existsSync(path), false, mode);
  }
  const recorded = runCli(['--project', f.root, '--record-choice', 'declined']);
  assert.equal(recorded.status, 0, recorded.stderr);
});

test('test_other_missing_and_unsafe_paths_keep_their_diagnostics', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  dictSet(f.config, 'library', 'absent-library');
  save(f);
  await rejectsRegex(
    () => readiness.assess(f.root),
    /^Missing path: .*absent-library$/,
  );
  const path = join(f.root, CONFIG_NAME);
  unlinkSync(path);
  symlinkSync(join(f.tmp, 'absent-manifest'), path);
  await rejectsRegex(
    () => readiness.assess(f.root),
    /^Symlink path is not allowed: /,
  );
  unlinkSync(path);
  mkdirSync(path);
  await rejectsRegex(
    () => readiness.assess(f.root),
    /^Missing or unsafe \.agent-workflows-t3\.json; /,
  );
});

test('test_supported_t3_contract_rejects_invalid_preserved_fields', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const path = join(f.root, 't3.json');
  const expected = readiness.action();
  const spread = (extra: [string, unknown]) =>
    new Map<string, unknown>([...expected as Map<string, unknown>, extra]);
  const cases: Map<string, unknown>[] = [
    new Map<string, unknown>([['scripts', [expected, new Map<string, unknown>([['command', 'true']])]]]),
    new Map<string, unknown>([['scripts', [expected, new Map<string, unknown>([['name', 'Manual']])]]]),
    new Map<string, unknown>([['scripts', [spread(['async', 'false'])]]]),
    new Map<string, unknown>([['scripts', [spread(['runOnWorktreeCreate', 'true'])]]]),
    new Map<string, unknown>([['scripts', [spread(['runOnSettle', 0])]]]),
    new Map<string, unknown>([['scripts', [spread(['icon', 'invalid'])]]]),
    new Map<string, unknown>([['scripts', [spread(['previewUrl', '   '])]]]),
    new Map<string, unknown>([
      ['scripts', [expected]],
      ['defaultThreadEnvMode', 'invalid'],
    ]),
    new Map<string, unknown>([['scripts', [expected]], ['worktreeSubmodules', null]]),
    new Map<string, unknown>([['scripts', [expected]], ['iconPath', 'x'.repeat(513)]]),
    new Map<string, unknown>([['scripts', [expected]], ['$schema', 1]]),
  ];
  for (const data of cases) {
    writeText(path, jsonDumpsDefault(data));
    const before = readFileSync(path);
    await rejectsRegex(() => readiness.check_action(f.root), /./);
    await assert.rejects(() => readiness.configure(f.root));
    assert.deepEqual(readFileSync(path), before);
  }
});

test('test_action_limit_and_invalid_file_prevent_partial_generation_or_choice', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const launcher = join(f.root, BOOTSTRAP_MJS_NAME);
  unlinkSync(launcher);
  const path = join(f.root, 't3.json');
  writeText(
    path,
    jsonDumpsDefault(
      new Map<string, unknown>([
        [
          'scripts',
          Array.from({ length: 50 }, (_, n) =>
            new Map<string, unknown>([
              ['name', `Manual ${n}`],
              ['command', `echo ${n}`],
            ]),
          ),
        ],
      ]),
    ),
  );
  const before = readFileSync(path);
  await rejectsRegex(() => readiness.configure(f.root), /at most 50/);
  assert.equal(existsSync(launcher), false);
  assert.deepEqual(readFileSync(path), before);
  unlinkSync(join(f.root, CONFIG_NAME));
  const reviewed = join(f.root, 'reviewed.json');
  writeText(reviewed, jsonDumpsDefault(f.config));
  await assert.rejects(() =>
    readiness.record_choice(f.root, 'enabled', reviewed),
  );
  assert.equal(existsSync(join(f.root, CONFIG_NAME)), false);
});

// --- Offline T3 action registration evidence (issue #52) ---------------------

function writeEvidence(f: Fixture, content: unknown): string {
  const path = join(f.tmp, 'captured-t3-actions.json');
  writeText(
    path,
    typeof content === 'string'
      ? content
      : `${JSON.stringify(content, null, 2)}\n`,
  );
  return path;
}

test('test_declined_check_prints_only_declined_even_with_evidence', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  dictSet(f.config, 'choice', 'declined');
  save(f);
  const evidence = writeEvidence(f, 'not json');
  const result = runCli([
    '--project',
    f.root,
    '--check',
    '--registration-evidence',
    evidence,
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    'T3 readiness declined; no T3 configuration or connectivity required\n',
  );
  assert.equal(result.stderr, '');
});

test('test_check_without_registration_evidence_warns_unverified_and_passes', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const result = runCli(['--project', f.root, '--check']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /Local readiness: ready/);
  assert.match(
    result.stdout,
    /WARNING: T3 action registration: unverified/,
  );
  assert.match(result.stdout, /--registration-evidence <file>/);
  assert.ok(
    result.stdout.indexOf('Local readiness: ready') <
      result.stdout.indexOf('WARNING: T3 action registration: unverified'),
    result.stdout,
  );
});

test('test_registration_evidence_registered_ignores_captured_id', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const expected = readiness.action();
  const evidence = writeEvidence(f, [
    {
      id: 't3-derived-import-id',
      name: dictGet(expected, 'name'),
      command: dictGet(expected, 'command'),
      runOnWorktreeCreate: true,
      capturedValue: 'captured-value-must-not-be-printed',
    },
  ]);
  const result = runCli([
    '--project',
    f.root,
    '--check',
    '--registration-evidence',
    evidence,
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /T3 action registration: registered \(matched by name and command/,
  );
  assert.match(result.stdout, /IDs are not compared/);
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /captured-value-must-not-be-printed/,
  );
});

test('test_registration_evidence_matches_current_or_composed_command', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const expected = readiness.action();
  const evidence = writeEvidence(f, [
    {
      id: 'unrelated-id',
      name: 'Renamed effective action',
      command: dictGet(expected, 'command'),
    },
  ]);
  assert.match(
    readiness.registration_report(f.root, evidence),
    /registered \(matched by command/,
  );

  // Name matching follows T3's case-insensitive import-candidate rule.
  writeEvidence(f, [
    {
      name: String(dictGet(expected, 'name')).toLowerCase(),
      command: dictGet(expected, 'command'),
    },
  ]);
  assert.match(
    readiness.registration_report(f.root, evidence),
    /registered \(matched by name and command/,
  );

  writeEvidence(f, [
    {
      name: 'Renamed effective action',
      command: 'node ./.agent-workflows-t3.mjs',
    },
  ]);
  assert.match(
    readiness.registration_report(f.root, evidence),
    /registered \(matched by command/,
  );
  writeEvidence(f, [
    {
      name: 'Renamed effective action',
      command: 'node ./.agent-workflows-t3.mjs && node ./extra-setup.mjs',
    },
  ]);
  assert.match(
    readiness.registration_report(f.root, evidence),
    /registered \(matched by command/,
  );

  // A reviewed composed command is the current local command; evidence must
  // match that composition rather than only the generated launcher prefix.
  const path = join(f.root, 't3.json');
  const data = JSON.parse(readFileSync(path, 'utf8')) as {
    scripts: { command: string }[];
  };
  data.scripts[0].command +=
    ' && node .agent-workflows/bin/agent-workflows.ts' +
    ' install --project . --check';
  writeText(path, JSON.stringify(data, null, 4) + '\n');
  writeEvidence(f, [
    {
      name: 'Renamed effective action',
      command: data.scripts[0].command,
    },
  ]);
  const result = runCli([
    '--project',
    f.root,
    '--check',
    '--registration-evidence',
    evidence,
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /registered \(matched by command/);
});

test('test_registration_evidence_missing_or_stale_names_import_step', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const expected = readiness.action();
  const secretCommand = 'captured-command-must-not-be-printed';
  const cases: [Record<string, unknown>[], RegExp][] = [
    [[], /no captured action matches/],
    [
      [
        {
          id: readiness.ACTION_ID,
          name: 'Unrelated action',
          command: secretCommand,
        },
      ],
      /no captured action matches/,
    ],
    [
      [
        {
          name: 'Unrelated retired action',
          command: `python3 ${BOOTSTRAP_PY}`,
        },
      ],
      /retired launcher command/,
    ],
    [
      [
        {
          name: dictGet(expected, 'name'),
          command: `python3 ${BOOTSTRAP_PY}`,
        },
      ],
      /retired launcher command/,
    ],
  ];
  for (const [actions, detail] of cases) {
    const evidence = writeEvidence(f, actions);
    const result = runCli([
      '--project',
      f.root,
      '--check',
      '--registration-evidence',
      evidence,
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /T3 action registration: missing/);
    assert.match(result.stderr, detail);
    if (actions[0]?.name === dictGet(expected, 'name')) {
      assert.match(result.stderr, /Remedy: edit the existing action's command/);
      assert.doesNotMatch(result.stderr, /Import step:/);
    } else {
      assert.match(result.stderr, /Import step:/);
      assert.match(
        result.stderr,
        /Actions -> Import scripts -> Import from t3\.json/,
      );
    }
    assert.match(result.stdout, /Local readiness: ready/);
    assert.doesNotMatch(result.stderr, /captured-command-must-not-be-printed/);
    assert.doesNotMatch(result.stderr, /\.agent-workflows-t3\.py/);
  }
});

test('test_registration_evidence_name_match_unknown_command_warns_and_passes', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const expected = readiness.action();
  const secretCommand = 'captured-unrecognized-command-must-not-be-printed';
  const evidence = writeEvidence(f, [
    {
      name: dictGet(expected, 'name'),
      command: secretCommand,
    },
  ]);
  const result = runCli([
    '--project',
    f.root,
    '--check',
    '--registration-evidence',
    evidence,
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /T3 action registration: registered \(matched by name; IDs are not compared\)/,
  );
  assert.match(
    result.stdout,
    /WARNING: the captured command is not recognized as running the readiness launcher/,
  );
  assert.match(result.stdout, /review the effective action command/);
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /captured-unrecognized-command-must-not-be-printed/,
  );
});

test('test_registration_evidence_stale_same_name_remedy_is_edit_or_remove', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const expected = readiness.action();
  const evidence = writeEvidence(f, [
    {
      name: dictGet(expected, 'name'),
      command: `python3 ${BOOTSTRAP_PY}`,
    },
  ]);
  const result = runCli([
    '--project',
    f.root,
    '--check',
    '--registration-evidence',
    evidence,
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /T3 action registration: missing/);
  assert.match(result.stderr, /retired launcher command/);
  assert.match(result.stderr, /edit the existing action's command/);
  assert.match(result.stderr, /remove that action and then import/);
  assert.match(result.stderr, /hides an import candidate whose name already exists/);
  assert.doesNotMatch(result.stderr, /Import step:/);
  assert.doesNotMatch(result.stderr, /\.agent-workflows-t3\.py/);
});

test('test_registration_evidence_lookalike_commands_are_not_the_launcher', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  for (const command of [
    'echo node .agent-workflows-t3.mjs',
    'true # node .agent-workflows-t3.mjs',
    'node .agent-workflows-t3.mjs --check',
    'node .agent-workflows-t3.mjs || true',
    'node .agent-workflows-t3.mjs ; true',
    'node ./sub/.agent-workflows-t3.mjs',
    'node ../other/.agent-workflows-t3.mjs',
    'node old.agent-workflows-t3.mjs',
  ]) {
    const evidence = writeEvidence(f, [{ name: 'Another action', command }]);
    assert.throws(
      () => readiness.registration_report(f.root, evidence),
      /T3 action registration: missing — no captured action matches/,
      command,
    );
  }
});

test('test_registration_evidence_retired_launcher_spellings_are_stale', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  for (const name of [
    dictGet(readiness.action(), 'name'),
    'Another action',
  ]) {
    for (const command of [
      `python3 ${BOOTSTRAP_PY}`,
      `python3 ./${BOOTSTRAP_PY}`,
      `python3 ${BOOTSTRAP_PY} && npm ci`,
    ]) {
      const evidence = writeEvidence(f, [{ name, command }]);
      assert.throws(
        () => readiness.registration_report(f.root, evidence),
        /T3 action registration: missing — .*retired launcher command/,
        `${String(name)}: ${command}`,
      );
    }
  }
});

test('test_registration_evidence_rejects_retired_memory_setup', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const managed = {
    name: dictGet(readiness.action(), 'name'),
    command: `node ${BOOTSTRAP_MJS_NAME}`,
  };
  const retired = 'node .agent-workflows/bin/agent-workflows.ts setup_memory_connections --project .';
  const removed = 'node .agent-workflows/bin/agent-workflows.ts setup_memory --project . --check';
  const antigravity = 'node .agent-workflows/bin/agent-workflows.ts setup_antigravity_mcp --project .';
  for (const entries of [
    [{ ...managed, command: `${managed.command} && ${antigravity}` }],
    [{ ...managed, command: `${managed.command} && NODE_ENV=test ${antigravity}` }],
    [{ ...managed, command: `${managed.command} && env ${antigravity}` }],
    [{ name: 'Worktree setup', command: antigravity, runOnWorktreeCreate: true }, managed],
    [{ ...managed, command: `${managed.command} && ${removed}` }],
    [{ ...managed, command: `${managed.command} && NODE_ENV=test ${removed}` }],
    [{ ...managed, command: `${managed.command} && env ${removed}` }],
    [{ ...managed, command: `${managed.command} && /usr/bin/env NODE_ENV=test ${retired}` }],
    [{ name: 'Worktree setup', command: removed, runOnWorktreeCreate: true }, managed],
    [{ ...managed, command: `${managed.command} && ${retired}` }],
    [{ ...managed, command: [`${managed.command} && \\`, `  ${retired}`].join('\n') }],
    [{ ...managed, command: `${managed.command} && npm ci; ${retired}` }],
    [{ ...managed, command: `${managed.command}\n${retired}` }],
    [{ name: 'Worktree setup', command: retired, runOnWorktreeCreate: true }, managed],
  ]) {
    const evidence = writeEvidence(f, entries);
    assert.throws(
      () => readiness.registration_report(f.root, evidence),
      /T3 action registration: stale;.*retired command \(setup_(?:memory_connections|memory|antigravity_mcp)\).*T3 project settings.*docs\/memory\/migration\.md/,
    );
  }
  for (const [command, name] of [
    [antigravity, 'setup_antigravity_mcp'],
    [removed, 'setup_memory'],
    [retired, 'setup_memory_connections'],
  ]) {
    const evidence = writeEvidence(f, [{ ...managed, command: `${managed.command} && ${command}` }]);
    assert.throws(
      () => readiness.registration_report(f.root, evidence),
      new RegExp(`retired command \\(${name}\\)`),
    );
  }
  const corrected = writeEvidence(f, [
    { ...managed, command: `${managed.command} && npm ci` },
    { name: 'Unrelated action', command: retired },
    { name: 'Other action', command: antigravity },
  ]);
  assert.match(readiness.registration_report(f.root, corrected), /registered/);
  for (const command of [
    `${managed.command} && echo ';' ${retired}`,
    `${managed.command} && npm ci # example; ${retired}`,
    `${managed.command} && echo ';' ${antigravity}`,
    `${managed.command} && npm ci # example; ${antigravity}`,
  ]) {
    const evidence = writeEvidence(f, [{ ...managed, command }]);
    assert.match(readiness.registration_report(f.root, evidence), /registered/);
  }
});

function composeTracked(f: Fixture, suffix: string): void {
  const path = join(f.root, 't3.json');
  const data = JSON.parse(readFileSync(path, 'utf8')) as {
    scripts: { command: string }[];
  };
  data.scripts[0].command += suffix;
  writeText(path, JSON.stringify(data, null, 4) + '\n');
}

test('test_tracked_retired_setup_command_fails_check_with_and_without_evidence', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const managed = {
    name: dictGet(readiness.action(), 'name'),
    command: `node ${BOOTSTRAP_MJS_NAME}`,
  };
  const evidence = writeEvidence(f, [managed]);
  const launcher = ' && node .agent-workflows/bin/agent-workflows.ts ';
  for (const name of [
    'setup_antigravity_mcp',
    'setup_memory',
    'setup_memory_connections',
  ]) {
    composeTracked(f, `${launcher}${name} --project .`);
    for (const args of [[], ['--registration-evidence', evidence]]) {
      const result = runCli(['--project', f.root, '--check', ...args]);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(
        result.stderr,
        new RegExp(
          `T3 worktree action: stale;.*tracked t3\\.json action still runs a retired command \\(${name}\\).*T3 project settings.*docs/memory/migration\\.md`,
        ),
      );
      assert.doesNotMatch(result.stdout, /registered/);
    }
    // Restore the clean tracked action for the next command.
    const data = JSON.parse(readFileSync(join(f.root, 't3.json'), 'utf8')) as {
      scripts: { command: string }[];
    };
    data.scripts[0].command = `node ${BOOTSTRAP_MJS_NAME}`;
    writeText(join(f.root, 't3.json'), JSON.stringify(data, null, 4) + '\n');
  }
  // A clean tracked action with clean registration still passes.
  composeTracked(f, ' && npm ci');
  const clean = runCli(['--project', f.root, '--check', '--registration-evidence', evidence]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /T3 action registration: registered/);
});

test('test_registration_evidence_creation_order_warns_only_when_captured', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const expected = readiness.action();
  const managed = {
    name: dictGet(expected, 'name'),
    command: dictGet(expected, 'command'),
    runOnWorktreeCreate: true,
  };
  const earlier = {
    name: 'Earlier creation action',
    command: 'captured-earlier-command-must-not-be-printed',
    runOnWorktreeCreate: true,
  };
  let evidence = writeEvidence(f, [earlier, managed]);
  let report = readiness.registration_report(f.root, evidence);
  assert.match(report, /registered \(matched by name and command/);
  assert.match(
    report,
    /WARNING: the matched action is not the first captured action with runOnWorktreeCreate set to true/,
  );
  assert.doesNotMatch(report, /captured-earlier-command-must-not-be-printed/);

  evidence = writeEvidence(f, [managed, earlier]);
  report = readiness.registration_report(f.root, evidence);
  assert.doesNotMatch(report, /new worktrees will not run it/);

  evidence = writeEvidence(f, [
    {
      name: dictGet(expected, 'name'),
      command: dictGet(expected, 'command'),
    },
  ]);
  report = readiness.registration_report(f.root, evidence);
  assert.doesNotMatch(report, /new worktrees will not run it/);

  // Another action that runs the launcher first still prepares worktrees.
  evidence = writeEvidence(f, [
    { ...managed, name: 'Renamed readiness action' },
    { ...managed, runOnWorktreeCreate: false },
  ]);
  report = readiness.registration_report(f.root, evidence);
  assert.match(report, /registered \(matched by command;/);
  assert.doesNotMatch(report, /new worktrees will not run it/);

  evidence = writeEvidence(f, [
    { ...managed, runOnWorktreeCreate: false },
  ]);
  report = readiness.registration_report(f.root, evidence);
  assert.match(report, /new worktrees will not run it/);
});

test('test_registration_evidence_shape_errors_are_input_errors', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const secretCommand = 'captured-shape-value-must-not-be-printed';
  const path = join(f.tmp, 'captured-t3-actions.json');
  const cases: (string | null)[] = [
    null,
    '{"actions":',
    '{}',
    '[null]',
    '[{"name":"Only name"}]',
    JSON.stringify([{ name: '', command: secretCommand }]),
    JSON.stringify([{ name: 'Name', command: 42 }]),
  ];
  for (const content of cases) {
    if (content === null) {
      try {
        unlinkSync(path);
      } catch {
        // missing_ok=True
      }
    } else {
      writeText(path, content);
    }
    const result = runCli([
      '--project',
      f.root,
      '--check',
      '--registration-evidence',
      path,
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Invalid registration evidence:/);
    assert.doesNotMatch(
      result.stderr,
      /T3 action registration: (missing|registered)/,
    );
    assert.doesNotMatch(result.stderr, /captured-shape-value-must-not-be-printed/);
  }
});

test('test_registration_evidence_rejects_nonregular_oversize_and_deep_files', (t) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 't3-evidence-')));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const fifo = join(tmp, 'evidence-fifo');
  const fifoResult = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
  assert.equal(statusOf(fifoResult), 0, fifoResult.stderr);
  throwsRegex(
    () => readiness.read_registration_evidence(fifo),
    /Invalid registration evidence: expected a regular file/,
  );

  const oversize = join(tmp, 'oversize.json');
  writeFileSync(oversize, Buffer.alloc(readiness.REGISTRATION_EVIDENCE_MAX_BYTES + 1, 32));
  throwsRegex(
    () => readiness.read_registration_evidence(oversize),
    /Invalid registration evidence: file exceeds the 1 MiB size limit/,
  );

  const deep = join(tmp, 'deep.json');
  writeText(deep, '['.repeat(10000) + '0' + ']'.repeat(10000));
  throwsRegex(
    () => readiness.read_registration_evidence(deep),
    /Invalid registration evidence: malformed JSON: too deeply nested/,
  );

  const target = join(tmp, 'target.json');
  const link = join(tmp, 'evidence-link.json');
  writeText(target, '[]\n');
  symlinkSync(target, link);
  assert.deepEqual(readiness.read_registration_evidence(link), []);
});

test('test_registration_evidence_requires_check_mode', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const evidence = writeEvidence(f, []);
  const result = runCli([
    '--project',
    f.root,
    '--prepare',
    '--registration-evidence',
    evidence,
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--registration-evidence requires --check/);
});

// --- Cross-port migration coverage (issue #117; no Python counterpart) ----

/**
 * TypeScript readiness against a pin that carries only the `.py` helpers:
 * the helper check reports the needed migration — exit 1, no traceback.
 */
test('test_readiness_reports_python_only_helper_pin', async (t) => {
  const f = await makeFixture({ pinMode: 'python-only' });
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const result = runCli(['--project', f.root, '--check']);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /Pinned install\.py needs migration to install\.ts/,
  );
  assert.doesNotMatch(result.stderr, /at |Error:/);
});

/**
 * A `.ts`-carrying pin with a Python-era `.agent-workflows-t3.py` on
 * disk: the old file is reported as needing migration, never as broken,
 * customized or corrupt — and `--check` does not write it away.
 */
test('test_old_bootstrap_reports_migration', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  unlinkSync(join(f.root, BOOTSTRAP_MJS_NAME));
  writeText(
    join(f.root, BOOTSTRAP_PY),
    '# python-era bootstrap stub\n',
  );
  const result = runCli(['--project', f.root, '--check']);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /Generated bootstrap \.agent-workflows-t3\.py needs migration to \.agent-workflows-t3\.mjs/,
  );
  assert.equal(existsSync(join(f.root, BOOTSTRAP_PY)), true);
  assert.equal(existsSync(join(f.root, BOOTSTRAP_MJS_NAME)), false);
});

/**
 * `--configure-action` writes the `.mjs` and the `node` action command
 * while leaving the `.py` in place; the check then passes.
 */
test('test_configure_writes_mjs_and_migrates_action', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  // Restore the Python-era state: `.py` launcher and `python3` command.
  unlinkSync(join(f.root, BOOTSTRAP_MJS_NAME));
  writeText(
    join(f.root, BOOTSTRAP_PY),
    '# python-era bootstrap stub\n',
  );
  const t3path = join(f.root, 't3.json');
  const t3data = JSON.parse(readFileSync(t3path, 'utf8')) as {
    scripts: { command: string }[];
  };
  t3data.scripts[0].command = 'python3 .agent-workflows-t3.py';
  writeText(t3path, JSON.stringify(t3data, null, 2) + '\n');
  await readiness.configure(f.root);
  assert.equal(existsSync(join(f.root, BOOTSTRAP_PY)), true);
  assert.deepEqual(
    readFileSync(join(f.root, BOOTSTRAP_MJS_NAME)),
    readFileSync(join(f.library, 'scripts/t3_bootstrap.mjs')),
  );
  const t3 = JSON.parse(readFileSync(join(f.root, 't3.json'), 'utf8')) as {
    scripts: { command: string }[];
  };
  assert.equal(t3.scripts[0].command, 'node .agent-workflows-t3.mjs');
  const result = runCli(['--project', f.root, '--check']);
  assert.equal(result.status, 0, result.stderr);
});

test('test_upgrade_preserves_stale_node_launcher_until_reviewed_refresh', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const launcher = join(f.root, BOOTSTRAP_MJS_NAME);
  const template = join(f.library, 'scripts/t3_bootstrap.mjs');
  // Model the previous template's rule with the trimmed manifest used by this pin.
  const legacyLauncher = `import { readFileSync } from 'node:fs';
const { memory } = JSON.parse(readFileSync('.agent-workflows-t3.json', 'utf8'));
if (!Object.hasOwn(memory, 'routing_source')) {
  throw new Error('memory must declare routing_source');
}
`;
  writeText(launcher, legacyLauncher);
  const old = spawnSync(process.execPath, [launcher], { cwd: f.root, encoding: 'utf8' });
  assert.equal(old.status, 1);
  assert.match(old.stderr, /memory must declare routing_source/);
  const stale = runCli(['--project', f.root, '--check']);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /Generated root launcher is customized or stale/);
  await rejectsRegex(() => readiness.configure(f.root), /review an explicit refresh/);
  assert.equal(readFileSync(launcher, 'utf8'), legacyLauncher);

  cpSync(template, launcher);
  const check = runCli(['--project', f.root, '--check']);
  assert.equal(check.status, 0, check.stderr);
  const prepare = spawnSync(process.execPath, [launcher], { cwd: f.root, encoding: 'utf8' });
  assert.equal(prepare.status, 0, prepare.stderr);
});

/**
 * The generated `.mjs` runs on Node: delegated bootstrap checks report
 * through `main`, like `node .agent-workflows-t3.mjs --check`.
 */
test('test_generated_mjs_runs_under_node', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  await readiness.configure(f.root);
  const result = spawnSync(
    process.execPath,
    [join(f.root, BOOTSTRAP_MJS_NAME), '--check'],
    {
      cwd: f.root,
      encoding: 'utf8',
      env: { ...process.env },
    },
  );
  assert.equal(statusOf(result), 0, result.stderr);
  assert.match(
    result.stdout ?? '',
    /Pinned library bootstrap prerequisites are ready/,
  );
});

/**
 * The recorded action `node .agent-workflows-t3.mjs` runs with no
 * transition flag in the environment: the generated launcher is the
 * Node bootstrap by default and delegates to the pin's TypeScript
 * helper.
 */
test('test_generated_mjs_runs_without_flag', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  await readiness.configure(f.root);
  const env = { ...process.env };
  delete env.AW_T3_BOOTSTRAP;
  const result = spawnSync(
    process.execPath,
    [join(f.root, BOOTSTRAP_MJS_NAME)],
    { cwd: f.root, encoding: 'utf8', env },
  );
  assert.equal(statusOf(result), 0, result.stderr);
  assert.match(
    result.stdout ?? '',
    /Pinned library prepared the T3 checkout/,
  );
  const t3 = JSON.parse(readFileSync(join(f.root, 't3.json'), 'utf8')) as {
    scripts: { command: string }[];
  };
  assert.equal(t3.scripts[0].command, 'node .agent-workflows-t3.mjs');
});

// --- Retired action identifier migration (issue #1; no Python counterpart) ---

const RETIRED_ID = 'agent-workflows-checkout-readiness';

/**
 * The generated action's identifier is the exported constant and
 * satisfies T3's 24-character script-ID rule.
 */
test('test_action_id_satisfies_t3_script_id_rule', () => {
  const generated = readiness.action();
  assert.equal(dictGet(generated, 'id'), readiness.ACTION_ID);
  assert.equal(readiness.valid_action_id(dictGet(generated, 'id')), true);
});

/** Boundary outcomes of T3's script-ID rule, pinned character for character. */
test('test_valid_action_id_boundaries', () => {
  for (const value of ['a', '0', 'a-b', 'a--b', 'ab-', 'a'.repeat(24)]) {
    assert.equal(
      readiness.valid_action_id(value),
      true,
      `expected valid: ${value}`,
    );
  }
  for (const value of [
    '',
    'a'.repeat(25),
    'A',
    'a_b',
    '-a',
    'a b',
    'a.b',
    null,
    7,
  ]) {
    assert.equal(
      readiness.valid_action_id(value),
      false,
      `expected invalid: ${String(value)}`,
    );
  }
});

/** The generation-time assertion names the offending value. */
test('test_assert_valid_action_id', () => {
  readiness.assert_valid_action_id(readiness.ACTION_ID);
  let thrown: unknown;
  try {
    readiness.assert_valid_action_id(RETIRED_ID);
  } catch (error) {
    thrown = error;
  }
  assertValueError(thrown);
  assert.match(
    (thrown as Error).message,
    /Script IDs must be 1-24 lowercase letters/,
  );
  assert.match((thrown as Error).message, /agent-workflows-checkout-readiness/);
  assert.match((thrown as Error).message, /34 characters/);
  thrown = undefined;
  try {
    readiness.assert_valid_action_id(null);
  } catch (error) {
    thrown = error;
  }
  assertValueError(thrown);
});

/**
 * A t3.json carrying the retired identifier: `--check` reports the
 * generated-asset diagnostic, `--configure-action` rewrites only the
 * `id` in place, a rerun leaves the bytes unchanged and `--check`
 * then passes.
 */
test('test_retired_id_plain_action_is_migrated_in_place', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const path = join(f.root, 't3.json');
  const data = JSON.parse(readFileSync(path, 'utf8')) as {
    scripts: Record<string, unknown>[];
  } & Record<string, unknown>;
  data.scripts[0].id = RETIRED_ID;
  const original = { ...data.scripts[0] };
  data.unrelated = { keep: true };
  data.scripts.push({ id: 'manual', name: 'Manual', command: 'true' });
  writeText(path, JSON.stringify(data, null, 2) + '\n');
  await rejectsRegex(
    () => readiness.check_action(f.root),
    /Generated asset missing: t3\.json; run --configure-action/,
  );
  await readiness.configure(f.root);
  const migrated = JSON.parse(readFileSync(path, 'utf8')) as {
    scripts: Record<string, unknown>[];
    unrelated: { keep: boolean };
  };
  assert.equal(migrated.scripts[0].id, readiness.ACTION_ID);
  assert.equal(
    migrated.scripts[0].command,
    'node .agent-workflows-t3.mjs',
  );
  assert.equal(migrated.unrelated.keep, true);
  assert.equal(migrated.scripts.length, 2);
  assert.equal(migrated.scripts[1].id, 'manual');
  // Only the id changed: every other field survives the rewrite.
  assert.deepEqual(migrated.scripts[0], {
    ...original,
    id: readiness.ACTION_ID,
  });
  const before = readFileSync(path);
  await readiness.configure(f.root);
  assert.deepEqual(readFileSync(path), before);
  await readiness.check_action(f.root);
});

/**
 * A retired identifier on the valid composed form: the command's bytes
 * are preserved exactly and only the `id` is rewritten.
 */
test('test_retired_id_composed_action_rewrites_only_the_id', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const path = join(f.root, 't3.json');
  const data = JSON.parse(readFileSync(path, 'utf8')) as {
    scripts: { id: string; command: string }[];
  };
  data.scripts[0].id = RETIRED_ID;
  data.scripts[0].command +=
    ' && node .agent-workflows/bin/agent-workflows.ts' +
    ' install --project . --check';
  const original = { ...data.scripts[0] };
  writeText(path, JSON.stringify(data, null, 2) + '\n');
  await readiness.configure(f.root);
  const migrated = JSON.parse(readFileSync(path, 'utf8')) as {
    scripts: { id: string; command: string }[];
  };
  assert.equal(migrated.scripts[0].id, readiness.ACTION_ID);
  assert.equal(migrated.scripts[0].command, original.command);
  // Only the id changed: the composed command and every other field
  // survive byte-for-byte.
  assert.deepEqual(migrated.scripts[0], {
    ...original,
    id: readiness.ACTION_ID,
  });
  await readiness.check_action(f.root);
});

/**
 * A retired identifier on a Python-era action: one `--configure-action`
 * pass rewrites both the launcher command and the `id`.
 */
test('test_retired_id_python_era_action_migrates_command_and_id', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const path = join(f.root, 't3.json');
  const data = JSON.parse(readFileSync(path, 'utf8')) as {
    scripts: { id: string; command: string }[];
  };
  data.scripts[0].id = RETIRED_ID;
  data.scripts[0].command = `python3 ${BOOTSTRAP_PY}`;
  writeText(path, JSON.stringify(data, null, 2) + '\n');
  await readiness.configure(f.root);
  const migrated = JSON.parse(readFileSync(path, 'utf8')) as {
    scripts: { id: string; command: string }[];
  };
  assert.equal(migrated.scripts[0].id, readiness.ACTION_ID);
  assert.equal(
    migrated.scripts[0].command,
    'node .agent-workflows-t3.mjs',
  );
  await readiness.check_action(f.root);
});

/** A retired identifier does not unlock customized managed entries. */
test('test_retired_id_customized_action_is_refused', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const path = join(f.root, 't3.json');
  const customized = dictSpread(
    dictSpread(readiness.action(), 'id', RETIRED_ID),
    'runOnWorktreeCreate',
    false,
  );
  writeText(
    path,
    jsonDumpsDefault(new Map<string, unknown>([['scripts', [customized]]])),
  );
  const before = readFileSync(path);
  await rejectsRegex(() => readiness.configure(f.root), /conflicts/);
  assert.deepEqual(readFileSync(path), before);
});

/** Retired and current identifiers on two entries stay a conflict. */
test('test_retired_and_current_id_entries_conflict', async (t) => {
  const f = await makeFixture();
  t.after(() => rmSync(f.tmp, { recursive: true, force: true }));
  const path = join(f.root, 't3.json');
  const retired = dictSpread(readiness.action(), 'id', RETIRED_ID);
  writeText(
    path,
    jsonDumpsDefault(
      new Map<string, unknown>([
        ['scripts', [retired, readiness.action()]],
      ]),
    ),
  );
  const before = readFileSync(path);
  await rejectsRegex(() => readiness.configure(f.root), /conflicts/);
  assert.deepEqual(readFileSync(path), before);
});

/** `python_era_action`/`legacy_id_action` classification outcomes. */
test('test_managed_action_classification', () => {
  const expected = readiness.action();
  const retired = dictSpread(expected, 'id', RETIRED_ID);
  const pythonEra = dictSpread(retired, 'command', `python3 ${BOOTSTRAP_PY}`);
  const composed = dictSpread(
    retired,
    'command',
    'node .agent-workflows-t3.mjs &&' +
      ' node .agent-workflows/bin/agent-workflows.ts' +
      ' install --project . --check',
  );
  const unrelated = new Map<string, unknown>([
    ['id', 'custom-readiness'],
    ['name', 'Custom readiness'],
    ['command', `python3 ${BOOTSTRAP_PY}`],
  ]);
  assert.equal(readiness.python_era_action(pythonEra), true);
  assert.equal(readiness.legacy_id_action(pythonEra), false);
  assert.equal(readiness.python_era_action(retired), false);
  assert.equal(readiness.legacy_id_action(retired), true);
  assert.equal(readiness.legacy_id_action(composed), true);
  assert.equal(readiness.python_era_action(expected), false);
  assert.equal(readiness.legacy_id_action(expected), false);
  assert.equal(readiness.python_era_action(unrelated), false);
  assert.equal(readiness.legacy_id_action(unrelated), false);
});

