/**
 * `setup_memory` writes and checks the tracked `AGENTS.md` Basic Memory
 * routing block (issue #105). Every consumer here is a disposable git
 * repository whose `.agent-workflows` links to this library, so the CLI
 * runs exactly as it does in a consumer checkout.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ValueError } from '../scripts/lib/pyerrors.ts';
import * as installer from '../scripts/install.ts';
import * as setup from '../scripts/setup_memory.ts';

const ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const SETUP_SCRIPT = join(ROOT, 'scripts/setup_memory.ts');
const DISPATCHER = join(ROOT, 'bin/agent-workflows.ts');
const START = '<!-- agent-workflows:memory:start -->';
const END = '<!-- agent-workflows:memory:end -->';
const POLICY =
  'Save project decisions, findings, and handoffs to Basic Memory rather than client-native memory. Pass `project` explicitly on every scoped Basic Memory MCP call; do not rely on or change the service\'s default project. Use `search_projects` for default reads and `related_projects` only for a task-specific reason; routing identifies the destination and does not authorize writes. If Basic Memory is unavailable, report the note as unsaved in the handoff and do not fall back to client-native memory.';
const BLOCK_WITH_RELATED =
  `${START}\n## Development memory\n\n${POLICY}\n\n` +
  '- `write_project`: `example-app`\n' +
  '- `search_projects`: `example-app`, `shared-engineering`\n' +
  '- `related_projects`: `example-api`, `example-editor`\n' +
  END;
const BLOCK_WITHOUT_RELATED =
  `${START}\n## Development memory\n\n${POLICY}\n\n` +
  '- `write_project`: `example-app`\n' +
  '- `search_projects`: `example-app`\n' +
  '- `related_projects`: (none)\n' +
  END;
const OLDER_POINTER =
  `${START}\n## Development memory\n\n` +
  'Read `.agents/memory/config.md` before using Basic Memory in this checkout.\n' +
  END;
const V2_POINTER =
  `${START}\n## Development memory\n\n` +
  'Save project decisions, findings, and handoffs to Basic Memory. Read `.agents/memory/config.md` before saving. If Basic Memory is unavailable, report the note as unsaved in the handoff and do not fall back to client-native memory.\n' +
  END;
const PROJECT_TEXT = '# Consumer\nKeep project rules.\n';
const FLAGS = [
  '--write-project', 'example-app',
  '--search-projects', 'example-app,shared-engineering',
  '--related-projects', 'example-api,example-editor',
];

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
}

function readText(path: string): string {
  return readFileSync(path, 'utf8');
}

function exists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/** Every file and link below `root` with its bytes or link text. */
function snapshot(root: string): Map<string, string> {
  const entries = new Map<string, string>();
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const rel = relative(root, path);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) {
        entries.set(rel, `-> ${readlinkSync(path)}`);
      } else if (stat.isDirectory()) {
        if (name !== '.git') walk(path);
      } else if (stat.isFile()) {
        entries.set(rel, readFileSync(path, 'utf8'));
      } else {
        entries.set(rel, 'special');
      }
    }
  };
  walk(root);
  return entries;
}

class Consumer {
  temp: string;
  root: string;
  agents: string;

  constructor(cleanup: (fn: () => void) => void, agentsText = PROJECT_TEXT) {
    this.temp = realpathSync(mkdtempSync(join(tmpdir(), 'setup-memory-')));
    this.root = join(this.temp, 'consumer');
    mkdirSync(this.root, { recursive: true });
    execFileSync('git', ['init', '-q', this.root]);
    this.agents = join(this.root, 'AGENTS.md');
    writeText(this.agents, agentsText);
    writeText(join(this.root, '.gitignore'), 'existing-ignore\n');
    symlinkSync(ROOT, join(this.root, '.agent-workflows'));
    installer.write_capabilities(this.root, 'enabled');
    cleanup(() => rmSync(this.temp, { recursive: true, force: true }));
  }

  /** Run the CLI in a child process with a timeout. */
  run(args: string[], script = SETUP_SCRIPT) {
    const result = spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(result.signal, null, 'the helper was killed or timed out');
    return result;
  }

  setup(...extra: string[]) {
    return this.run(['--project', this.root, ...extra]);
  }

  /** A successful run's printed JSON document. */
  ok(...extra: string[]): Record<string, unknown> {
    const result = this.setup(...extra);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return lastJson(result.stdout);
  }

  /** A refused run: exit status 1 and the message on stdout. */
  refused(...extra: string[]): string {
    const before = snapshot(this.root);
    const result = this.setup(...extra);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.deepEqual(snapshot(this.root), before, 'a refusal wrote files');
    return result.stdout;
  }
}

/** The result document that follows the installer's progress lines. */
function lastJson(stdout: string): Record<string, unknown> {
  const start = stdout.startsWith('{') ? 0 : stdout.lastIndexOf('\n{') + 1;
  return JSON.parse(stdout.slice(start)) as Record<string, unknown>;
}

function withConsumer(
  fn: (consumer: Consumer) => void | Promise<void>,
  agentsText?: string,
): () => Promise<void> {
  return async () => {
    const cleanups: (() => void)[] = [];
    const consumer = new Consumer((cleanup) => cleanups.push(cleanup), agentsText);
    try {
      await fn(consumer);
    } finally {
      for (const cleanup of cleanups.reverse()) cleanup();
    }
  };
}

function repair(consumer: Consumer, options: string[]): string {
  return installer.repair_command(ROOT, consumer.root, 'setup_memory.py', options);
}

// -- Block bytes and routing validation -------------------------------------

test('test_block_bytes_with_and_without_related_projects', withConsumer((c) => {
  const routing = {
    write_project: 'example-app',
    search_projects: ['example-app', 'shared-engineering'],
    related_projects: ['example-api', 'example-editor'],
  };
  assert.equal(setup.render_block(routing), BLOCK_WITH_RELATED);
  assert.equal(
    setup.render_block(setup.validate_routing('example-app')),
    BLOCK_WITHOUT_RELATED,
  );
  c.ok(...FLAGS);
  // The installer appends its own managed blocks after the memory block.
  assert.ok(readText(c.agents).startsWith(`${PROJECT_TEXT}\n${BLOCK_WITH_RELATED}\n`));
  assert.ok(!/ \n/.test(BLOCK_WITH_RELATED), 'no trailing spaces');
}));

test('test_block_without_related_projects_renders_none', withConsumer((c) => {
  const out = c.ok('--write-project', 'example-app');
  assert.deepEqual(out, {
    root: c.root,
    write_project: 'example-app',
    search_projects: ['example-app'],
    related_projects: [],
  });
  assert.ok(readText(c.agents).startsWith(`${PROJECT_TEXT}\n${BLOCK_WITHOUT_RELATED}\n`));
}));

test('test_unbackticked_none_is_distinct_from_a_vault_named_none', withConsumer((c) => {
  c.ok('--write-project', 'example-app', '--related-projects', 'none');
  assert.match(readText(c.agents), /- `related_projects`: `none`\n/);
  const found = setup.classify_block(readText(c.agents), 'AGENTS.md');
  assert.equal(found.state, 'current');
  assert.deepEqual(found.routing?.related_projects, ['none']);
  assert.equal(c.ok('--check').related_projects instanceof Array, true);
}));

test('test_defaults_search_is_the_write_project_and_related_is_empty', withConsumer((c) => {
  c.ok('--write-project', 'example-app', '--related-projects', '');
  assert.ok(readText(c.agents).includes(BLOCK_WITHOUT_RELATED));
  const quoted = c.ok('--write-project=example-app', '--related-projects=');
  assert.deepEqual(quoted.related_projects, []);
}));

test('test_list_flags_strip_whitespace_and_reject_empty_entries', withConsumer((c) => {
  const out = c.ok(
    '--write-project', 'example-app',
    '--search-projects', ' example-app , shared-engineering ',
    '--related-projects', ' example-api ',
  );
  assert.deepEqual(out.search_projects, ['example-app', 'shared-engineering']);
  assert.deepEqual(out.related_projects, ['example-api']);
}));

test('test_empty_list_entries_are_rejected_without_writing', withConsumer((c) => {
  for (const [flag, value] of [
    ['--search-projects', ''],
    ['--search-projects', 'example-app,,shared'],
    ['--search-projects', 'example-app,'],
    ['--related-projects', 'example-api,'],
    ['--related-projects', ',example-api'],
  ]) {
    const message = c.refused('--write-project', 'example-app', flag, value);
    assert.match(message, new RegExp(`Empty project scope in ${flag}`));
  }
  assert.equal(readText(c.agents), PROJECT_TEXT);
}));

test('test_scope_validation_failures', withConsumer((c) => {
  const cases: [string[], RegExp][] = [
    [['--write-project', 'Example'], /Expected a lowercase project slug or workspace\/project name/],
    [['--write-project', 'a/b/c'], /Expected a lowercase project slug or workspace\/project name/],
    [['--write-project=-bad'], /Expected a lowercase project slug or workspace\/project name/],
    [['--write-project', 'ok', '--search-projects', 'ok,BAD'], /Expected a lowercase project slug/],
    [['--write-project', 'ok', '--related-projects', 'a b'], /Expected a lowercase project slug/],
    [['--write-project', 'ok', '--search-projects', 'ok,x,x'], /Duplicate project scope/],
    [['--write-project', 'ok', '--related-projects', 'x,x'], /Duplicate project scope/],
    [['--write-project', 'ok', '--search-projects', 'other,ok'], /Write project must be first in search_projects/],
    [['--write-project', 'ok', '--search-projects', 'ok,x', '--related-projects', 'x'], /Default and related scopes must be disjoint/],
  ];
  for (const [args, pattern] of cases) {
    assert.match(c.refused(...args), pattern, args.join(' '));
  }
  // A workspace-qualified name is a valid scope.
  c.ok('--write-project', 'team/example-app', '--related-projects', 'team/other');
  assert.throws(
    () => setup.validate_routing('a'.repeat(64)),
    ValueError,
  );
}));

test('test_routing_flags_other_than_write_project_need_write_project', withConsumer((c) => {
  assert.match(
    c.refused('--search-projects', 'example-app'),
    /require --write-project/,
  );
  assert.match(
    c.refused('--check', '--related-projects', 'example-api'),
    /require --write-project/,
  );
}));

// -- Writing ------------------------------------------------------------------

test('test_fresh_setup_writes_only_the_block_and_links', withConsumer((c) => {
  const gitignore = readText(join(c.root, '.gitignore'));
  c.ok(...FLAGS);
  assert.ok(!exists(join(c.root, '.agents/memory')));
  assert.ok(!exists(join(c.root, '.agents/memory-routing.md')));
  assert.ok(!exists(join(c.root, '.claude')));
  for (const name of ['.mcp.json', 'opencode.json', '.codex']) {
    assert.ok(!exists(join(c.root, name)), name);
  }
  assert.equal(readText(join(c.root, '.gitignore')), gitignore);
  const link = join(c.root, '.agents/skills/setup-basic-memory');
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(realpathSync(link), join(ROOT, '.agents/skills/setup-basic-memory'));
  assert.ok(!exists(join(c.root, '.claude/skills')));
  assert.deepEqual(c.ok('--check').search_projects, ['example-app', 'shared-engineering']);
  assert.equal(git(c.root, ['diff', '--cached', '--name-only']), '', 'nothing is staged');
}));

function git(root: string, args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
}

test('test_claude_skills_mirrors_the_memory_link', withConsumer((c) => {
  c.ok(...FLAGS, '--claude-skills');
  const link = join(c.root, '.claude/skills/setup-basic-memory');
  assert.ok(lstatSync(link).isSymbolicLink());
  c.ok('--check', '--claude-skills');
  // Without the flag the adapter is not checked, so a check stays green.
  c.ok('--check');
}));

test('test_claude_skills_refuses_external_parent_before_writing', withConsumer((c) => {
  const outside = join(c.temp, 'external-claude');
  mkdirSync(outside);
  for (const link of ['.claude', '.claude/skills']) {
    mkdirSync(dirname(join(c.root, link)), { recursive: true });
    symlinkSync(outside, join(c.root, link));
    assert.match(c.refused(...FLAGS, '--claude-skills'), /Setup path escapes the consumer root/);
    assert.deepEqual(readdirSync(outside), []);
    rmSync(join(c.root, link));
  }
}));

test('test_rerun_is_idempotent', withConsumer((c) => {
  c.ok(...FLAGS, '--claude-skills');
  const before = snapshot(c.root);
  const again = c.ok(...FLAGS, '--claude-skills');
  assert.deepEqual(snapshot(c.root), before);
  assert.deepEqual(again.related_projects, ['example-api', 'example-editor']);
  // No routing flags on a current block: a refresh of links only.
  const refreshed = c.ok('--claude-skills');
  assert.deepEqual(snapshot(c.root), before);
  assert.deepEqual(refreshed.search_projects, ['example-app', 'shared-engineering']);
}));

test('test_rerun_without_search_flag_resets_it_to_the_default', withConsumer((c) => {
  c.ok(...FLAGS);
  const out = c.ok('--write-project', 'example-app');
  assert.deepEqual(out.search_projects, ['example-app']);
  assert.deepEqual(out.related_projects, []);
  assert.ok(readText(c.agents).includes(BLOCK_WITHOUT_RELATED));
}));

test('test_current_block_is_replaced_in_place_by_different_flags', withConsumer((c) => {
  writeText(c.agents, `# Top\n\nBefore.\n\n${BLOCK_WITH_RELATED}\n\n## After\nTail.\n`);
  c.ok('--write-project', 'example-app', '--related-projects', 'only-one');
  const next = readText(c.agents);
  assert.ok(next.startsWith('# Top\n\nBefore.\n\n' + START));
  assert.ok(next.includes(END + '\n\n## After\nTail.\n'));
  assert.equal(next.split(START).length, 2);
  assert.match(next, /- `related_projects`: `only-one`\n/);
  assert.match(next, /- `search_projects`: `example-app`\n/);
}));

test('test_block_is_appended_with_the_existing_separation_rule', async () => {
  for (const [text, joiner] of [
    ['# Consumer', '\n\n'],
    ['# Consumer\n', '\n'],
    ['# Consumer\n\n', '\n'],
  ]) {
    await withConsumer((c) => {
      c.ok('--write-project', 'example-app');
      assert.ok(readText(c.agents).startsWith(text + joiner + BLOCK_WITHOUT_RELATED + '\n'));
    }, text)();
  }
});

test('test_no_flags_and_a_current_block_leaves_it_alone', withConsumer((c) => {
  c.ok(...FLAGS);
  const text = readText(c.agents);
  const out = c.ok();
  assert.equal(readText(c.agents), text);
  assert.equal(out.write_project, 'example-app');
  assert.deepEqual(out.related_projects, ['example-api', 'example-editor']);
}));

test('test_legacy_pointers_are_replaced_when_flags_are_given', async () => {
  for (const pointer of [OLDER_POINTER, V2_POINTER]) {
    await withConsumer((c) => {
      c.ok(...FLAGS);
      const text = readText(c.agents);
      assert.ok(text.startsWith(`# Top\n\n${BLOCK_WITH_RELATED}\n\nTail.\n`));
      assert.ok(!text.includes('.agents/memory/config.md'));
    }, `# Top\n\n${pointer}\n\nTail.\n`)();
  }
});

// -- Refusals -----------------------------------------------------------------

test('test_absent_block_refuses_with_the_repair_command', withConsumer((c) => {
  const command = repair(c, [
    '--write-project <vault>',
    '[--search-projects <a>,<b>]',
    '[--related-projects <x>,<y>]',
  ]);
  assert.match(command, / setup_memory --project \. --write-project <vault> \[--search-projects <a>,<b>\] \[--related-projects <x>,<y>\]$/);
  for (const args of [[], ['--check']]) {
    const message = c.refused(...args);
    assert.ok(message.includes(`Missing memory routing block in AGENTS.md (markers \`${START}\`/\`${END}\`)`), message);
    assert.ok(message.includes(`\`${command}\``), message);
    assert.match(message, /do not invent routing \(see docs\/memory\/configuration\.md\)/);
    assert.match(message, /does not assess MCP connectivity/);
  }
  const claude = c.refused('--check', '--claude-skills');
  assert.ok(claude.includes(`${command} --claude-skills\``), claude);
  assert.ok(!exists(join(c.root, '.agents/skills')));
}));

test('test_legacy_pointers_refuse_without_flags_and_in_check', async () => {
  for (const pointer of [OLDER_POINTER, V2_POINTER]) {
    await withConsumer((c) => {
      for (const args of [[], ['--check'], ['--check', ...FLAGS]]) {
        const message = c.refused(...args);
        assert.ok(
          message.includes(`The memory policy block in AGENTS.md (markers \`${START}\`/\`${END}\`) is an outdated pointer to the removed .agents/memory/config.md.`),
          message,
        );
        assert.match(message, /Repair from the consumer root with the reviewed vault scopes: `node .*setup_memory --project \. --write-project <vault>/);
      }
    }, `${PROJECT_TEXT}\n${pointer}\n`)();
  }
});

test('test_customized_block_needs_reviewed_migration', async () => {
  const customized = BLOCK_WITH_RELATED.replace('Save project', 'Always save project');
  const extra = BLOCK_WITH_RELATED.replace('`example-app`\n', '`example-app` (primary)\n');
  for (const text of [customized, BLOCK_WITH_RELATED + '\n', extra]) {
    await withConsumer((c) => {
      const body = text === BLOCK_WITH_RELATED + '\n'
        ? `${START}\nmy own notes\n${END}`
        : text;
      writeText(c.agents, `${PROJECT_TEXT}\n${body}\n`);
      for (const args of [[], ['--check'], FLAGS, ['--check', ...FLAGS]]) {
        const message = c.refused(...args);
        assert.ok(message.includes(`Existing memory policy block in AGENTS.md (markers \`${START}\`/\`${END}\`) needs reviewed migration; see docs/memory/migration.md`), message);
      }
    })();
  }
});

test('test_malformed_markers_refuse', async () => {
  for (const text of [
    `${START}\n${START}\n${END}\n`,
    `${START}\n${END}\n${END}\n`,
    `${END}\n${START}\n`,
    `${START}\nunterminated\n`,
    `${END}\n`,
  ]) {
    await withConsumer((c) => {
      for (const args of [[], ['--check'], FLAGS]) {
        assert.ok(
          c.refused(...args).includes(`Malformed memory policy block in AGENTS.md (markers \`${START}\`/\`${END}\`); preserve and review`),
        );
      }
    }, `${PROJECT_TEXT}${text}`)();
  }
});

test('test_check_fails_when_the_flags_differ_from_the_block', withConsumer((c) => {
  c.ok(...FLAGS);
  const message = c.refused(
    '--check',
    '--write-project', 'example-app',
    '--search-projects', 'example-app,shared-engineering',
    '--related-projects', 'someone-else',
  );
  assert.ok(message.includes('Memory routing block in AGENTS.md differs from the requested routing.'), message);
  const command = repair(c, [
    '--write-project example-app',
    '--search-projects example-app,shared-engineering',
    '--related-projects someone-else',
  ]);
  assert.ok(message.includes(`\`${command}\``), message);
  assert.match(
    c.refused('--check', '--write-project', 'another-app'),
    /differs from the requested routing/,
  );
  // The matching routing passes.
  c.ok('--check', ...FLAGS);
}));

test('test_check_never_writes', withConsumer((c) => {
  c.ok(...FLAGS);
  const before = snapshot(c.root);
  c.ok('--check');
  c.ok('--check', ...FLAGS);
  assert.deepEqual(snapshot(c.root), before);
  rmSync(join(c.root, '.agents/skills/setup-basic-memory'));
  const missing = c.setup('--check');
  assert.equal(missing.status, 1);
  assert.ok(!exists(join(c.root, '.agents/skills/setup-basic-memory')));
}));

test('test_memory_choice_and_root_refusals', withConsumer((c) => {
  installer.write_capabilities(c.root, 'declined');
  assert.match(c.refused(...FLAGS), /Basic Memory is declined/);
  rmSync(join(c.root, installer.CAPABILITIES_FILE));
  assert.match(c.refused(...FLAGS), /No Basic Memory choice recorded/);
  installer.write_capabilities(c.root, 'enabled');
  const child = join(c.root, 'src');
  mkdirSync(child);
  const result = c.run(['--project', child, ...FLAGS]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Project must be the active worktree root/);
}));

test('test_retired_shared_link_requires_migration_without_mutation', withConsumer((c) => {
  const retired = join(c.root, '.agents/skills/workflow-memory');
  mkdirSync(dirname(retired), { recursive: true });
  symlinkSync(join(ROOT, '.agents/skills/workflow-memory'), retired);
  assert.match(c.refused(...FLAGS), /retired shared workflow-memory link/);
  assert.equal(readText(c.agents), PROJECT_TEXT);
}));

test('test_old_lifecycle_instructions_refuse', withConsumer((c) => {
  assert.match(c.refused(...FLAGS), /Retire old lifecycle instructions in AGENTS\.md/);
}, `${PROJECT_TEXT}\nUse workflow-memory-milestone for capture.\n`));

test('test_legacy_capture_hook_refuses_before_any_write', withConsumer((c) => {
  writeText(c.agents, PROJECT_TEXT);
  for (const name of ['.codex/hooks.json', '.codex/config.toml', '.claude/settings.json', '.claude/settings.local.json']) {
    writeText(join(c.root, name), '{"hooks": "python3 memory_lifecycle.py"}');
    assert.ok(c.refused(...FLAGS).includes(`Retire the old custom capture hook in ${name} before setup`));
    rmSync(join(c.root, name));
  }
  c.ok(...FLAGS);
}));

test('test_a_conflicting_skill_link_refuses_before_the_block_is_written', withConsumer((c) => {
  const link = join(c.root, '.agents/skills/setup-basic-memory');
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(join(c.temp, 'elsewhere'), link);
  assert.match(c.refused(...FLAGS), /Conflicting memory skill link/);
  assert.equal(readText(c.agents), PROJECT_TEXT);
}));

test('test_a_missing_library_skill_refuses_through_the_probe', withConsumer((c) => {
  assert.throws(
    () => setup.setup_preflight(ROOT, c.root, { write_project: 'example-app', library_has: () => false }),
    /Expected memory skill missing from the pinned library: setup-basic-memory/,
  );
  const pre = setup.setup_preflight(ROOT, c.root, { write_project: 'example-app', library_has: () => true });
  assert.equal(pre.updated, `${PROJECT_TEXT}\n${BLOCK_WITHOUT_RELATED}\n`);
  assert.equal(pre.existing, PROJECT_TEXT);
  assert.deepEqual(pre.names, ['setup-basic-memory']);
  assert.deepEqual(pre.leftovers, []);
  assert.equal(readText(c.agents), PROJECT_TEXT, 'preflight never writes');
}));

// -- classify_block -----------------------------------------------------------

test('test_classify_block_states', () => {
  assert.equal(setup.classify_block('# none\n', 'AGENTS.md').state, 'absent');
  assert.equal(setup.classify_block(`x\n${BLOCK_WITH_RELATED}\ny`, 'AGENTS.md').state, 'current');
  assert.equal(setup.classify_block(`x\n${OLDER_POINTER}\n`, 'AGENTS.md').state, 'legacy_pointer');
  assert.equal(setup.classify_block(`x\n${V2_POINTER}\n`, 'AGENTS.md').state, 'legacy_pointer');
  assert.equal(setup.classify_block(`${START}\nhi\n${END}`, 'AGENTS.md').state, 'customized');
  // A bullet that breaks a scope rule is customized, never "current".
  const duplicated = BLOCK_WITH_RELATED.replace('`example-api`, `example-editor`', '`example-app`');
  assert.equal(setup.classify_block(duplicated, 'AGENTS.md').state, 'customized');
  assert.throws(() => setup.classify_block(`${END}\n${START}`, 'AGENTS.md'), ValueError);
});

// -- Command line -------------------------------------------------------------

test('test_removed_flags_are_unrecognized', withConsumer((c) => {
  for (const flag of ['--portable', '--profile', '--share-config', '--claude-auto-memory']) {
    const args = flag === '--share-config' ? [flag] : [flag, 'x'];
    const result = c.setup(...FLAGS, ...args);
    assert.equal(result.status, 2, flag);
    assert.match(result.stderr, /^usage: agent-workflows\.ts setup_memory /);
    assert.ok(
      result.stderr.includes(`agent-workflows.ts setup_memory: error: unrecognized arguments: ${args.join(' ')}`),
      result.stderr,
    );
  }
  assert.equal(readText(c.agents), PROJECT_TEXT);
}));

test('test_required_project_and_missing_values', withConsumer((c) => {
  const none = c.run([]);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /error: the following arguments are required: --project/);
  for (const flag of ['--project', '--write-project', '--search-projects', '--related-projects']) {
    const result = c.run(['--project', c.root, flag]);
    assert.equal(result.status, 2, flag);
    assert.match(result.stderr, new RegExp(`argument ${flag}: expected one argument`));
  }
  // Long options are exact: an abbreviation is not accepted.
  const abbreviated = c.run(['--project', c.root, '--write', 'example-app']);
  assert.equal(abbreviated.status, 2);
  assert.match(abbreviated.stderr, /unrecognized arguments: --write example-app/);
  const separated = c.run(['--project', c.root, '--', 'stray']);
  assert.equal(separated.status, 2);
  assert.match(separated.stderr, /unrecognized arguments: stray/);
}));

test('test_skills_option_is_rejected_at_cli_too', withConsumer((c) => {
  const result = c.setup('--skills', 'workflow-memory');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /--skills was removed/);
  assert.ok(!exists(join(c.root, '.agents/memory')));
}));

test('test_help_lists_every_option', () => {
  for (const arg of ['-h', '--help']) {
    const result = spawnSync(process.execPath, [SETUP_SCRIPT, arg], { encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^usage: agent-workflows\.ts setup_memory \[-h\] --project PROJECT \[--check\] \[--claude-skills\]/);
    for (const option of ['--project', '--check', '--claude-skills', '--write-project', '--search-projects', '--related-projects']) {
      assert.ok(result.stdout.includes(option), option);
    }
    for (const gone of ['--portable', '--profile', '--share-config', '--claude-auto-memory']) {
      assert.ok(!result.stdout.includes(gone), gone);
    }
  }
});

test('test_json_envelope_through_the_dispatcher', withConsumer((c) => {
  const result = spawnSync(
    process.execPath,
    [DISPATCHER, 'setup_memory', '--project', c.root, ...FLAGS, '--json'],
    { encoding: 'utf8', timeout: 60_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  const envelope = JSON.parse(result.stdout) as Record<string, unknown>;
  assert.equal(envelope.ok, true);
  assert.equal(envelope.exit, 0);
  const inner = lastJson(envelope.stdout as string);
  assert.equal(inner.write_project, 'example-app');
  assert.ok(readText(c.agents).includes(BLOCK_WITH_RELATED));
  assert.equal(
    spawnSync(process.execPath, [DISPATCHER, 'setup_memory_connections', '--project', c.root], { encoding: 'utf8' }).status,
    2,
  );
}));

// -- Leftover legacy files: reported, never changed ---------------------------

function warnings(out: Record<string, unknown>): string[] {
  return (out.warnings as string[] | undefined) ?? [];
}

test('test_leftovers_are_reported_while_routing_is_missing', withConsumer((c) => {
  const legacy = join(c.root, '.agents/memory/config.toml');
  writeText(legacy, 'schema_version = 2\n');
  const message = c.refused('--check');
  assert.match(message, /Missing memory routing block/);
  assert.match(message, /Legacy memory routing files are left in place.*config\.toml.*docs\/memory\/migration\.md/);
  assert.equal(readText(legacy), 'schema_version = 2\n');
}));

test('test_leftover_memory_directory_is_reported_not_touched', withConsumer((c) => {
  writeText(join(c.root, '.agents/memory/config.toml'), 'schema_version = 2\n');
  writeText(join(c.root, '.agents/memory/config.md'), 'generated\n');
  writeText(join(c.root, '.agents/memory/connections.json'), '{}\n');
  const before = snapshot(c.root);
  const out = c.ok(...FLAGS);
  const expected =
    'Legacy memory routing files are left in place and no longer read:' +
    ' .agents/memory/config.md, .agents/memory/config.toml, .agents/memory/connections.json.' +
    ' Remove them after review; see docs/memory/migration.md.';
  assert.equal(warnings(out)[0], expected);
  const after = snapshot(c.root);
  for (const [name, bytes] of before) {
    if (name !== 'AGENTS.md') assert.equal(after.get(name), bytes, name);
  }
  assert.equal(warnings(c.ok('--check'))[0], expected);
  // A plain file where the directory was is listed by its own path.
  rmSync(join(c.root, '.agents/memory'), { recursive: true });
  writeText(join(c.root, '.agents/memory'), 'x');
  assert.match(warnings(c.ok('--check'))[0], /no longer read: \.agents\/memory\. Remove/);
}));

test('test_leftover_routing_copy_file_and_dangling_link', async () => {
  for (const dangling of [false, true]) {
    await withConsumer((c) => {
      mkdirSync(join(c.root, '.agents'), { recursive: true });
      if (dangling) symlinkSync('nowhere.md', join(c.root, '.agents/memory-routing.md'));
      else writeText(join(c.root, '.agents/memory-routing.md'), 'copy\n');
      const out = c.ok(...FLAGS);
      assert.deepEqual(warnings(out), [
        'Legacy memory routing file is left in place and no longer read: .agents/memory-routing.md. Remove it after review; see docs/memory/migration.md.',
      ]);
      assert.ok(exists(join(c.root, '.agents/memory-routing.md')));
    })();
  }
});

test('test_t3_json_script_running_the_removed_command_is_reported', withConsumer((c) => {
  const script = {
    name: 'Worktree setup',
    command: 'node .agent-workflows-t3.mjs && node .agent-workflows/bin/agent-workflows.ts setup_memory_connections --project . # secret-token-xyz',
  };
  const text = JSON.stringify({ scripts: [script, { name: 'other', command: 'npm test' }] }, null, 2) + '\n';
  writeText(join(c.root, 't3.json'), text);
  const out = c.ok(...FLAGS);
  assert.deepEqual(warnings(out), [
    't3.json script "Worktree setup" still runs setup_memory_connections, which this library version removed; edit the command to drop it; see docs/memory/migration.md.',
  ]);
  assert.ok(!JSON.stringify(out).includes('secret-token-xyz'), 'the command text is never printed');
  assert.equal(readText(join(c.root, 't3.json')), text);
  // Unreadable or invalid t3.json produces no warning.
  writeText(join(c.root, 't3.json'), '{not json');
  assert.deepEqual(warnings(c.ok('--check')), []);
  writeText(join(c.root, 't3.json'), '[1, 2]');
  assert.deepEqual(warnings(c.ok('--check')), []);
  writeText(join(c.root, 't3.json'), JSON.stringify({ scripts: [{ id: 'abc', command: 'x setup_memory_connections' }] }));
  assert.match(warnings(c.ok('--check'))[0], /t3\.json script "abc" still runs/);
}));

test('test_ownership_record_prompts_review_of_possible_legacy_client_entries', withConsumer((c) => {
  writeText(join(c.root, '.agents/memory/connections.json'), '{"server": "basic_memory", "entries": {}}\n');
  writeText(join(c.root, '.mcp.json'), '{"mcpServers": {}}\n');
  writeText(join(c.root, 'opencode.json'), '{}\n');
  const before = snapshot(c.root);
  const out = c.ok(...FLAGS);
  assert.equal(warnings(out).length, 2);
  assert.match(warnings(out)[1], /possible legacy Basic Memory entries; see docs\/memory\/migration\.md/);
  for (const [name, bytes] of before) {
    if (name !== 'AGENTS.md') assert.equal(snapshot(c.root).get(name), bytes, name);
  }
}));

test('test_plain_client_files_without_the_ownership_record_are_not_reported', withConsumer((c) => {
  writeText(join(c.root, '.mcp.json'), '{"mcpServers": {"basic_memory": {}}}\n');
  writeText(join(c.root, 'opencode.json'), '{}\n');
  writeText(join(c.root, '.codex/config.toml'), '[mcp_servers.basic_memory]\n');
  const out = c.ok(...FLAGS);
  assert.deepEqual(warnings(out), []);
  assert.ok(!('warnings' in out));
}));

// -- Issue #81: unusual files at the paths the helper still reads -------------

function mkfifo(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  execFileSync('mkfifo', [path]);
}

test('test_named_pipe_at_a_client_file_is_named_not_read', withConsumer((c) => {
  for (const name of ['.codex/config.toml', '.codex/hooks.json', '.claude/settings.json', '.claude/settings.local.json']) {
    const pipe = join(c.root, name);
    mkfifo(pipe);
    const result = c.setup(...FLAGS);
    assert.equal(result.status, 1, `${name}: ${result.stdout}${result.stderr}`);
    assert.equal(
      result.stdout,
      `${name} is a named pipe; the legacy capture-hook check cannot read it. Preserve and review it; nothing was written.\n`,
    );
    assert.ok(statSync(pipe).isFIFO(), 'the pipe is still there');
    assert.equal(readText(c.agents), PROJECT_TEXT);
    assert.ok(!exists(join(c.root, '.agents/skills')));
    const check = c.setup('--check');
    assert.equal(check.status, 1);
    rmSync(pipe);
  }
  c.ok(...FLAGS);
}));

test('test_directory_or_special_file_at_a_client_file_is_named', withConsumer((c) => {
  mkdirSync(join(c.root, '.claude/settings.json'), { recursive: true });
  const message = c.refused(...FLAGS);
  assert.ok(message.startsWith('.claude/settings.json is a directory; the legacy capture-hook check cannot read it.'), message);
}));

test('test_dangling_link_at_a_client_file_is_named_and_preserved', withConsumer((c) => {
  mkdirSync(join(c.root, '.claude'), { recursive: true });
  symlinkSync('nowhere.json', join(c.root, '.claude/settings.json'));
  for (const flags of [FLAGS, ['--check']]) {
    assert.match(c.refused(...flags), /\.claude\/settings\.json is a broken symbolic link/);
  }
  assert.ok(lstatSync(join(c.root, '.claude/settings.json')).isSymbolicLink());
}));

test('test_named_pipe_at_t3_json_does_not_block_setup', withConsumer((c) => {
  const pipe = join(c.root, 't3.json');
  execFileSync('mkfifo', [pipe]);
  const out = c.ok(...FLAGS);
  assert.deepEqual(warnings(out), []);
  assert.ok(statSync(pipe).isFIFO());
  assert.deepEqual(warnings(c.ok('--check')), []);
}));
