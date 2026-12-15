/**
 * End-to-end consumer integration regressions for issue #4.
 *
 * These tests use a real disposable Git consumer with the toolkit pinned as a
 * submodule, then drive the pinned dispatcher exactly as a consumer would.
 * They complement the module-level suites by proving that an ordinary refresh
 * preserves the consumer-owned state the Antigravity verification depends on.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import * as installer from '../scripts/install.ts';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ADOPTED_FIXTURE = join(ROOT, 'tests/fixtures/adopted-consumer');
const MCP_FIXTURES = join(ROOT, 'tests/fixtures/mcp-requirements');
const LIBRARY = '.agent-workflows';
const DISPATCHER = join(LIBRARY, 'bin/agent-workflows.ts');
const CONFIG_T3 = '.agent-workflows-t3.json';
const BOOTSTRAP_T3 = '.agent-workflows-t3.mjs';
const DELIVERY_PROFILES = '.agents/delivery-profiles.json';
const ADOPTED_MANIFEST = '.agents/adopted-skills.json';
const MCP_CONFIG = '.agents/mcp_config.json';
const CAPABILITIES = '.agent-workflows-capabilities.json';

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

function run(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): RunResult {
  // Keep Git and nested dispatcher calls inside the disposable repositories.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: 'utf8',
    env: { ...env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1', ...options.env },
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function assertRun(result: RunResult, label: string): RunResult {
  assert.equal(
    result.status,
    0,
    `${label}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result;
}

function git(
  root: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): RunResult {
  return run('git', ['-C', root, ...args], { env });
}

function gitOk(
  root: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): string {
  return assertRun(git(root, args, env), `git ${args.join(' ')}`).stdout.trim();
}

function commit(root: string, message: string): void {
  gitOk(root, [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '-qm', message,
  ]);
}

function writeText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function readText(path: string): string {
  return readFileSync(path, 'utf8');
}

function copyLibrary(destination: string): void {
  for (const relativePath of [
    'bin',
    'scripts',
    'docs',
    '.agents/skills',
    '.codex/agents',
  ]) {
    const target = join(destination, relativePath);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(ROOT, relativePath), target, { recursive: true });
  }
  writeText(join(destination, 'README.md'), '# Disposable pinned library\n');
}

interface ConsumerFixture {
  tmp: string;
  root: string;
  source: string;
  library: string;
  initialHead: string;
}

function consumerFixture(t: { after: (fn: () => void) => void }): ConsumerFixture {
  const tmp = mkdtempSync(join(tmpdir(), 'consumer-integration-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const source = join(tmp, 'library-source');
  const root = join(tmp, 'consumer');
  mkdirSync(source, { recursive: true });
  mkdirSync(root, { recursive: true });
  copyLibrary(source);
  assertRun(run('git', ['init', '-q', source]), 'git init library');
  gitOk(source, ['add', '.']);
  commit(source, 'library pin v1');
  assertRun(run('git', ['init', '-q', root]), 'git init consumer');
  writeText(join(root, 'AGENTS.md'), '# Consumer\n\nProject instructions.\n');
  writeText(join(root, 'CLAUDE.md'), '# Consumer Claude notes\n');
  writeText(join(root, '.gitignore'), 'owner-ignore\n');
  gitOk(root, [
    '-c', 'protocol.file.allow=always',
    'submodule', 'add', '-q', source, LIBRARY,
  ]);
  gitOk(root, [
    'add', '.gitmodules', LIBRARY, 'AGENTS.md', 'CLAUDE.md', '.gitignore',
  ]);
  commit(root, 'consumer pin');
  return {
    tmp,
    root,
    source,
    library: join(root, LIBRARY),
    initialHead: gitOk(root, ['rev-parse', 'HEAD']),
  };
}

function toolkit(
  fixture: ConsumerFixture,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): RunResult {
  return run(
    process.execPath,
    [join(fixture.root, DISPATCHER), ...args],
    {
      cwd: fixture.root,
      env: { GIT_ALLOW_PROTOCOL: 'file', ...env },
    },
  );
}

function toolkitOk(
  fixture: ConsumerFixture,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): RunResult {
  return assertRun(toolkit(fixture, args, env), `agent-workflows ${args.join(' ')}`);
}

function installArgs(memory?: 'enabled' | 'declined', check = false): string[] {
  const args = [
    'install', '--project', '.',
    '--codex-agents', '--claude-skills', '--delivery-profiles',
  ];
  if (memory !== undefined) args.push('--memory', memory);
  if (check) args.push('--check');
  return args;
}

function advancePin(fixture: ConsumerFixture): string {
  writeText(
    join(fixture.source, 'docs/refresh-marker.md'),
    '# Reviewed pin refresh fixture\n',
  );
  writeText(
    join(fixture.source, '.agents/skills/refresh-probe/SKILL.md'),
    '---\nname: refresh-probe\ndescription: Disposable refresh probe.\n---\n' +
      '# Refresh probe\n',
  );
  writeText(
    join(fixture.source, '.codex/agents/refresh-probe.toml'),
    "name = 'refresh-probe'\n",
  );
  gitOk(fixture.source, [
    'add', 'docs/refresh-marker.md', '.agents/skills/refresh-probe',
    '.codex/agents/refresh-probe.toml',
  ]);
  commit(fixture.source, 'library pin v2');
  const pin = gitOk(fixture.source, ['rev-parse', 'HEAD']);
  gitOk(fixture.library, ['fetch', '--quiet', 'origin'], {
    GIT_ALLOW_PROTOCOL: 'file',
  });
  gitOk(fixture.library, ['checkout', '-q', pin]);
  gitOk(fixture.root, ['add', LIBRARY]);
  commit(fixture.root, 'adopt reviewed library refresh');
  return pin;
}

function snapshotPaths(root: string, paths: string[]): Map<string, Buffer> {
  return new Map(paths.map((path) => [path, readFileSync(join(root, path))]));
}

function assertSnapshot(
  root: string,
  before: Map<string, Buffer>,
): void {
  for (const [path, bytes] of before) {
    assert.ok(
      readFileSync(join(root, path)).equals(bytes),
      `${path} changed across refresh`,
    );
  }
}

function assertManagedLink(link: string, target: string): void {
  assert.ok(lstatSync(link).isSymbolicLink(), `${link} is not a link`);
  assert.equal(realpathSync(link), realpathSync(target));
  assert.ok(!readlinkSync(link).startsWith('/'), `${link} is absolute`);
}

function trackedFiles(root: string): Set<string> {
  const output = gitOk(root, ['ls-files']);
  return new Set(output === '' ? [] : output.split('\n'));
}

/** Paths in the formatter section: to skip, all named, and Biome's. */
function formatterPaths(markdown: string): {
  skip: string[];
  documented: string[];
  biome: string[];
} {
  const section = markdown
    .split('## Files a formatter should skip\n')[1]
    .split('\n## ')[0];
  const [list, examples] = section.split('### Examples');
  const paths = (text: string) =>
    [...text.matchAll(/`([^`\s]+)`/g)].map((match) => match[1]);
  const skip = list
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .flatMap((line) => paths(line.split('|')[1]));
  const biome = JSON.parse(examples.split('```json')[1].split('```')[0]) as {
    files: { includes: string[] };
  };
  return { skip, documented: paths(list), biome: biome.files.includes };
}

function assertRefreshProbe(fixture: ConsumerFixture): void {
  for (const link of [
    join(fixture.root, '.agents/skills/refresh-probe'),
    join(fixture.root, '.claude/skills/refresh-probe'),
  ]) {
    assertManagedLink(
      link,
      join(fixture.library, '.agents/skills/refresh-probe'),
    );
  }
  assertManagedLink(
    join(fixture.root, '.codex/agents/refresh-probe.toml'),
    join(fixture.library, '.codex/agents/refresh-probe.toml'),
  );
}

test('the formatter list covers every tracked file setup creates', (t) => {
  const fixture = consumerFixture(t);

  // Antigravity setup reads owner-reviewed inputs; seed them before the
  // baseline so only setup output is compared with the documented list.
  const publicRemote = JSON.parse(
    readText(join(MCP_FIXTURES, 'public-remote.json')),
  ) as { services: { guidance: string[] }[] };
  publicRemote.services[0].guidance = ['AGENTS.md'];
  writeText(
    join(fixture.root, '.agents/mcp-requirements.json'),
    JSON.stringify(publicRemote, null, 2) + '\n',
  );
  writeText(join(fixture.root, '.agents/antigravity-mcp.json'), JSON.stringify({
    version: 1,
    services: {
      'shared-docs': { registration: 'shared_docs' },
    },
  }, null, 2) + '\n');
  gitOk(fixture.root, [
    'add', '.agents/mcp-requirements.json', '.agents/antigravity-mcp.json',
  ]);
  commit(fixture.root, 'review MCP registration inputs');
  const baseline = trackedFiles(fixture.root);

  toolkitOk(fixture, installArgs('enabled'));

  const home = join(fixture.tmp, 'home');
  const xdg = join(home, '.config');
  const profile = join(xdg, 'agent-workflows/memory-connection.toml');
  writeText(profile, [
    'schema_version = 1',
    'endpoint = "https://memory.example.test/mcp"',
    '',
  ].join('\n'));
  const routingInput = join(fixture.tmp, 'reviewed-memory.toml');
  writeText(routingInput, `schema_version = 2
[project]
id = "pilot"
[memory]
write_project = "pilot"
search_projects = ["pilot"]
related_projects = []
mcp_server = "basic_memory"
[connection]
clients = ["claude", "codex", "opencode"]
`);
  const memoryEnv = {
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
  };
  toolkitOk(fixture, [
    'setup_memory', '--project', '.',
    '--portable', routingInput,
    '--claude-skills', '--share-config',
    '--profile', profile,
  ], memoryEnv);

  // The explicit T3 routing source is the owner-reviewed tracked copy of the
  // generated routing. Seeding it is the documented setup choice; later
  // reconciliation owns its byte-for-byte refreshes.
  cpSync(
    join(fixture.root, '.agents/memory/config.md'),
    join(fixture.root, '.agents/memory-routing.md'),
  );

  toolkitOk(fixture, ['setup_antigravity_mcp', '--project', '.']);
  const reviewedInputs = join(fixture.tmp, 'reviewed-t3-inputs.json');
  writeText(reviewedInputs, JSON.stringify({
    choice: 'enabled',
    library: LIBRARY,
    base: fixture.initialHead,
    profiles: ['issue-implementer.toml', 'issue-reviewer.toml'],
    memory: { routing_source: '.agents/memory-routing.md' },
  }, null, 2) + '\n');
  toolkitOk(fixture, [
    't3_readiness', '--project', '.',
    '--record-choice', 'enabled', '--config-file', reviewedInputs,
  ]);
  toolkitOk(fixture, ['t3_readiness', '--project', '.', '--configure-action']);

  gitOk(fixture.root, ['add', '-A']);
  const tracked = trackedFiles(fixture.root);
  const created = [...tracked]
    .filter((path) => !baseline.has(path))
    .sort();
  assert.ok(created.length > 0, 'setup produced tracked files');

  const { skip, documented, biome } = formatterPaths(
    readText(join(fixture.library, 'docs/consumer-checks.md')),
  );
  assert.deepEqual(
    created.filter(
      (path) =>
        !documented.some((entry) =>
          entry.endsWith('/') ? path.startsWith(entry) : path === entry),
    ),
    [],
    'tracked files created by setup are missing from docs/consumer-checks.md',
  );
  // Setup doesn't create these files, so the check above can't notice them.
  for (const path of ['.agent-workflows/', 'AGENTS.md', 'skills-lock.json']) {
    assert.ok(skip.includes(path), `${path} is missing from the list`);
  }
  assert.deepEqual(
    biome,
    ['**', ...skip.map((path) => `!${path.replace(/\/$/, '')}`)],
    'the Biome example matches the list',
  );

  // Machine-local connection output stays ignored, so it isn't in the list.
  for (const path of ['.mcp.json', '.codex/config.toml', 'opencode.json']) {
    assert.ok(existsSync(join(fixture.root, path)), `${path} was generated`);
    assert.ok(!tracked.has(path), `${path} must remain untracked`);
  }
});

test('previous collaboration block reports outdated and refreshes through the dispatcher', (t) => {
  const fixture = consumerFixture(t);
  toolkitOk(fixture, installArgs('declined'));
  const agentsPath = join(fixture.root, 'AGENTS.md');
  const installed = readText(agentsPath);
  const outdated = installed.replace(
    installer.COLLAB_BLOCK,
    installer.PREVIOUS_COLLAB_BLOCK,
  );
  assert.notEqual(outdated, installed);
  writeText(agentsPath, outdated);

  const check = toolkit(fixture, installArgs(undefined, true));
  assert.equal(check.status, 1, check.stdout + check.stderr);
  assert.match(check.stderr, /Outdated managed block\(s\)/);
  assert.match(check.stderr, /collaboration policy/);
  assert.match(check.stderr, /Repair from the consumer root:/);
  assert.ok(!check.stderr.includes('Customized collaboration policy'));
  assert.equal(readText(agentsPath), outdated);

  const repair = toolkit(fixture, installArgs());
  assert.equal(repair.status, 0, repair.stdout + repair.stderr);
  const refreshed = readText(agentsPath);
  assert.ok(refreshed.includes(installer.COLLAB_BLOCK));
  assert.ok(!refreshed.includes(installer.PREVIOUS_COLLAB_BLOCK));
  assert.ok(refreshed.includes('Project instructions.'));
  const repaired = readFileSync(agentsPath);

  const recheck = toolkit(fixture, installArgs(undefined, true));
  assert.equal(recheck.status, 0, recheck.stdout + recheck.stderr);
  const again = toolkit(fixture, installArgs());
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.deepEqual(readFileSync(agentsPath), repaired);
});

test('linked skill guidance resolves pinned project and adapter references', (t) => {
  const fixture = consumerFixture(t);
  toolkitOk(fixture, installArgs('declined'));
  toolkitOk(fixture, installArgs(undefined, true));

  const agents = readText(join(fixture.root, 'AGENTS.md'));
  const rule = 'first resolve the skill directory to its physical target';
  const collaborationIndex = agents.indexOf('<!-- agent-workflows:collaboration:start -->');
  const referenceIndex = agents.indexOf('<!-- agent-workflows:reference-only:start -->');
  const ruleIndex = agents.indexOf(rule);
  assert.notEqual(collaborationIndex, -1);
  assert.notEqual(referenceIndex, -1);
  assert.ok(ruleIndex > collaborationIndex);
  assert.ok(
    ruleIndex < referenceIndex,
    'resolution rule is discoverable before the first reference traversal',
  );
  assert.match(agents, /Toolkit links keep\s+those references inside the pinned\s+library/);
  assert.match(agents, /applying the same rule to nested\s+reference files/);
  assert.match(agents, /report\s+the\s+broken\s+reference\s+and\s+its\s+resolved\s+path/);
  assert.match(agents, /never\s+substitute\s+a\s+file\s+at\s+the\s+lexical\s+link\s+path\s+or\s+a\s+same-named\s+global\s+copy/);

  const reviewSource = join(fixture.library, '.agents/skills/review-issue');
  const reviewSkill = readText(join(reviewSource, 'SKILL.md'));
  const checksLink = /\[consumer check guidance\]\(([^)]+)\)/.exec(reviewSkill);
  const fallowLink = /\[the Fallow review reference\]\(([^)]+)\)/.exec(reviewSkill);
  assert.ok(checksLink, 'review skill fixture has a cross-directory reference');
  assert.ok(fallowLink, 'review skill fixture has an intra-skill reference');
  const checksReference = checksLink[1];
  const fallowReference = fallowLink[1];
  assert.equal(checksReference, '../../../docs/consumer-checks.md');
  assert.equal(fallowReference, 'references/fallow-review.md');

  const linkedSkills = [
    join(fixture.root, '.agents/skills/review-issue'),
    join(fixture.root, '.claude/skills/review-issue'),
  ];
  const lexicalChecks = resolve(fixture.root, 'docs/consumer-checks.md');
  for (const linkedSkill of linkedSkills) {
    assertManagedLink(linkedSkill, reviewSource);
    assert.equal(resolve(linkedSkill, checksReference), lexicalChecks);
    assert.equal(
      existsSync(resolve(linkedSkill, checksReference)),
      false,
      'lexical resolution misses the pinned document before a decoy exists',
    );
  }

  const decoy = '# Consumer-local consumer checks decoy\n';
  writeText(lexicalChecks, decoy);
  const pinnedChecks = join(fixture.library, 'docs/consumer-checks.md');
  const pinnedText = readText(pinnedChecks);
  assert.notEqual(pinnedText, decoy);

  const pinnedFallow = join(reviewSource, 'references/fallow-review.md');
  const pinnedFallowText = readText(pinnedFallow);
  for (const linkedSkill of linkedSkills) {
    assert.equal(readText(resolve(linkedSkill, checksReference)), decoy);
    const physicalChecks = resolve(realpathSync(linkedSkill), checksReference);
    assert.equal(physicalChecks, realpathSync(pinnedChecks));
    assert.equal(readText(physicalChecks), pinnedText);

    const physicalFallow = resolve(realpathSync(linkedSkill), fallowReference);
    assert.equal(physicalFallow, realpathSync(pinnedFallow));
    assert.equal(readText(physicalFallow), pinnedFallowText);
  }

  assert.ok(lstatSync(reviewSource).isDirectory());
  assert.ok(!lstatSync(reviewSource).isSymbolicLink());
  assert.equal(
    readText(resolve(realpathSync(reviewSource), checksReference)),
    pinnedText,
    'direct library directories still resolve the same pinned document',
  );
  assert.equal(
    readText(resolve(realpathSync(reviewSource), fallowReference)),
    pinnedFallowText,
    'direct library intra-skill references still resolve',
  );

  const backup = join(fixture.library, 'docs/consumer-checks.md.broken-fixture');
  renameSync(pinnedChecks, backup);
  try {
    for (const linkedSkill of linkedSkills) {
      const physicalChecks = resolve(realpathSync(linkedSkill), checksReference);
      assert.equal(
        existsSync(physicalChecks),
        false,
        'the documented pinned route is broken and must be reported',
      );
      assert.equal(
        readText(resolve(linkedSkill, checksReference)),
        decoy,
        'the prohibited lexical fallback is present but is not the pinned route',
      );
    }
  } finally {
    renameSync(backup, pinnedChecks);
  }
});

test('nested linked reference resolves from its physical containing directory', (t) => {
  const fixture = consumerFixture(t);
  toolkitOk(fixture, installArgs('enabled'));
  const routingInput = join(fixture.tmp, 'reviewed-memory.toml');
  writeText(routingInput, `schema_version = 2
[project]
id = "pilot"
[memory]
write_project = "pilot"
search_projects = ["pilot"]
related_projects = []
mcp_server = "basic_memory"
`);
  toolkitOk(fixture, [
    'setup_memory', '--project', '.',
    '--portable', routingInput,
    '--claude-skills',
  ]);
  toolkitOk(fixture, [
    'setup_memory', '--project', '.', '--check', '--claude-skills',
  ]);

  const skillSource = join(
    fixture.library,
    '.agents/skills/setup-basic-memory',
  );
  const skillText = readText(join(skillSource, 'SKILL.md'));
  const connectionReference = 'references/client-connection.md';
  const codexReference = '../../../../docs/codex.md';
  assert.ok(skillText.includes(`(${connectionReference})`));
  const connectionSource = join(skillSource, connectionReference);
  const connectionText = readText(connectionSource);
  assert.ok(connectionText.includes(`[Codex](${codexReference})`));

  const decoy = '# Consumer-local Codex guide decoy\n';
  const lexicalCodex = resolve(fixture.root, 'docs/codex.md');
  writeText(lexicalCodex, decoy);
  const pinnedCodex = join(fixture.library, 'docs/codex.md');
  const pinnedCodexText = readText(pinnedCodex);
  assert.notEqual(pinnedCodexText, decoy);

  for (const linkedSkill of [
    join(fixture.root, '.agents/skills/setup-basic-memory'),
    join(fixture.root, '.claude/skills/setup-basic-memory'),
  ]) {
    assertManagedLink(linkedSkill, skillSource);
    const lexicalConnection = join(linkedSkill, connectionReference);
    assert.equal(readText(lexicalConnection), connectionText);
    const lexicalOutbound = resolve(
      dirname(lexicalConnection),
      codexReference,
    );
    assert.equal(lexicalOutbound, lexicalCodex);
    assert.equal(readText(lexicalOutbound), decoy);

    const physicalConnection = resolve(
      realpathSync(linkedSkill),
      connectionReference,
    );
    assert.equal(physicalConnection, realpathSync(connectionSource));
    const physicalOutbound = resolve(
      dirname(physicalConnection),
      codexReference,
    );
    assert.equal(physicalOutbound, realpathSync(pinnedCodex));
    assert.equal(readText(physicalOutbound), pinnedCodexText);
  }

  assert.equal(
    readText(resolve(dirname(connectionSource), codexReference)),
    pinnedCodexText,
    'direct library directories still resolve the nested reference',
  );
  const distribution = readText(
    join(fixture.library, 'docs/skill-distribution.md'),
  );
  assert.match(
    distribution,
    /including one inside a nested\s+reference file/,
  );
  assert.match(
    distribution,
    /physical directory of the Markdown file that\s+contains it/,
  );
});

test('declined consumer install, T3 readiness, adoption and refresh preserve owner state', (t) => {
  const fixture = consumerFixture(t);
  toolkitOk(fixture, installArgs('declined'));
  toolkitOk(fixture, installArgs(undefined, true));
  assertManagedLink(
    join(fixture.root, '.claude/skills/shape-issue'),
    join(fixture.library, '.agents/skills/shape-issue'),
  );
  assertManagedLink(
    join(fixture.root, '.codex/agents/issue-reviewer.toml'),
    join(fixture.library, '.codex/agents/issue-reviewer.toml'),
  );

  const profilesContent = JSON.stringify({
    default: {
      implement: {
        provider: 'antigravity',
        model: 'gemini-4-neon',
        reasoning: 'high',
      },
      review: {
        provider: 'codex',
        model: 'gpt-6.1-sol',
        reasoning: 'high',
      },
    },
  }, null, 2) + '\n';
  writeText(join(fixture.root, DELIVERY_PROFILES), profilesContent);

  const localProfile = join(fixture.root, '.codex/agents/issue-implementer.toml');
  unlinkSync(localProfile);
  writeText(localProfile, '# owner-reviewed local implementation profile\n');

  for (const folder of ['.claude/skills', '.codex/skills']) {
    cpSync(
      join(ADOPTED_FIXTURE, '.agents/skills/palette'),
      join(fixture.root, folder, 'palette'),
      { recursive: true },
    );
  }
  toolkitOk(fixture, ['adopt_skills', '--project', '.', '--apply']);
  const canonical = join(fixture.root, '.agents/skills/palette');
  assert.ok(lstatSync(canonical).isDirectory());
  const claudePalette = join(fixture.root, '.claude/skills/palette');
  assert.ok(lstatSync(claudePalette).isSymbolicLink());
  assert.equal(realpathSync(claudePalette), realpathSync(canonical));
  assert.ok(!readlinkSync(claudePalette).startsWith('/'));
  // Codex reads .agents/skills natively, so adoption removes that duplicate
  // copy without replacing it with a harness link.
  assert.ok(!existsSync(join(fixture.root, '.codex/skills/palette')));

  const publicRemote = JSON.parse(
    readText(join(MCP_FIXTURES, 'public-remote.json')),
  ) as { services: { guidance: string[] }[] };
  publicRemote.services[0].guidance = ['AGENTS.md'];
  writeText(
    join(fixture.root, '.agents/mcp-requirements.json'),
    JSON.stringify(publicRemote, null, 2) + '\n',
  );
  writeText(join(fixture.root, '.agents/antigravity-mcp.json'), JSON.stringify({
    version: 1,
    services: {
      'shared-docs': { registration: 'shared_docs' },
    },
  }, null, 2) + '\n');
  toolkitOk(fixture, ['setup_antigravity_mcp', '--project', '.']);
  assert.deepEqual(JSON.parse(readText(join(fixture.root, MCP_CONFIG))), {
    mcpServers: {
      shared_docs: { serverUrl: 'https://docs.example.test/mcp' },
    },
  });

  writeText(join(fixture.root, 't3.json'), JSON.stringify({
    unrelated: { keep: true },
    scripts: [{ id: 'manual', name: 'Manual', command: 'true' }],
  }, null, 2) + '\n');
  const reviewedInputs = join(fixture.tmp, 'reviewed-t3-inputs.json');
  writeText(reviewedInputs, JSON.stringify({
    choice: 'enabled',
    library: LIBRARY,
    base: fixture.initialHead,
    profiles: ['issue-implementer.toml', 'issue-reviewer.toml'],
    memory: { routing_source: null },
  }, null, 2) + '\n');
  toolkitOk(fixture, [
    't3_readiness', '--project', '.',
    '--record-choice', 'enabled', '--config-file', reviewedInputs,
  ]);
  toolkitOk(fixture, ['t3_readiness', '--project', '.', '--configure-action']);
  const t3Document = JSON.parse(readText(join(fixture.root, 't3.json'))) as {
    unrelated: { keep: boolean };
    scripts: Record<string, unknown>[];
  };
  assert.equal(t3Document.unrelated.keep, true);
  assert.equal(t3Document.scripts.length, 2);
  assert.equal(t3Document.scripts[1].id, 'agent-workflows-ready');
  const readinessFiles = snapshotPaths(fixture.root, [
    't3.json', CONFIG_T3, BOOTSTRAP_T3,
  ]);
  toolkitOk(fixture, ['t3_readiness', '--project', '.', '--configure-action']);
  assertSnapshot(fixture.root, readinessFiles);
  toolkitOk(fixture, ['t3_readiness', '--project', '.', '--check']);

  const ownerState = snapshotPaths(fixture.root, [
    DELIVERY_PROFILES,
    ADOPTED_MANIFEST,
    MCP_CONFIG,
    CAPABILITIES,
    'CLAUDE.md',
    '.agents/mcp-requirements.json',
    '.agents/antigravity-mcp.json',
    '.agents/skills/palette/SKILL.md',
    '.codex/agents/issue-implementer.toml',
  ]);
  gitOk(fixture.root, ['add', '-A']);
  commit(fixture.root, 'install workflow toolkit');

  const worktree = join(fixture.tmp, 'fresh-worktree');
  gitOk(fixture.root, ['worktree', 'add', '--detach', worktree, 'HEAD'], {
    GIT_ALLOW_PROTOCOL: 'file',
  });
  const bootstrap = run(
    process.execPath,
    [join(worktree, BOOTSTRAP_T3)],
    {
      cwd: worktree,
      env: { GIT_ALLOW_PROTOCOL: 'file' },
    },
  );
  assertRun(bootstrap, 'fresh worktree bootstrap');
  assert.ok(existsSync(join(worktree, '.agents/skills/shape-issue')));
  assert.ok(existsSync(join(worktree, '.codex/agents/issue-reviewer.toml')));
  assert.ok(existsSync(join(worktree, MCP_CONFIG)));

  advancePin(fixture);
  const refresh = toolkitOk(fixture, installArgs());
  assert.match(refresh.stdout, /existing delivery profiles preserved/);
  toolkitOk(fixture, installArgs(undefined, true));
  toolkitOk(fixture, ['t3_readiness', '--project', '.', '--check']);
  assertRefreshProbe(fixture);

  assertSnapshot(fixture.root, ownerState);
  assertSnapshot(fixture.root, readinessFiles);
  assert.ok(lstatSync(localProfile).isFile());
  assert.ok(!lstatSync(localProfile).isSymbolicLink());
  assert.ok(lstatSync(canonical).isDirectory());
  assert.equal(realpathSync(claudePalette), realpathSync(canonical));
  assert.ok(!existsSync(join(fixture.root, '.codex/skills/palette')));
  assertManagedLink(
    join(fixture.root, '.claude/skills/shape-issue'),
    join(fixture.library, '.agents/skills/shape-issue'),
  );
  assertManagedLink(
    join(fixture.root, '.codex/agents/issue-reviewer.toml'),
    join(fixture.library, '.codex/agents/issue-reviewer.toml'),
  );
  assert.deepEqual(JSON.parse(readText(join(fixture.root, CAPABILITIES))), {
    schema_version: 1,
    memory: 'declined',
  });
  for (const path of ['.agents/memory', '.agents/skills/setup-basic-memory', '.claude/skills/setup-basic-memory']) {
    assert.equal(lstatSync(join(fixture.root, path), { throwIfNoEntry: false }), undefined, path);
  }
});

test('enabled consumer refresh preserves memory routing, connections and Antigravity MCP registration', (t) => {
  const fixture = consumerFixture(t);
  toolkitOk(fixture, installArgs('enabled'));

  const home = join(fixture.tmp, 'home');
  const xdg = join(home, '.config');
  const profile = join(xdg, 'agent-workflows/memory-connection.toml');
  writeText(profile, [
    'schema_version = 1',
    'endpoint = "https://memory.example.test/mcp"',
    '',
  ].join('\n'));
  const routingInput = join(fixture.tmp, 'reviewed-memory.toml');
  writeText(routingInput, `schema_version = 2
[project]
id = "pilot"
[memory]
write_project = "pilot"
search_projects = ["pilot"]
related_projects = []
mcp_server = "basic_memory"
[connection]
clients = ["claude"]
`);
  const memoryEnv = {
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
  };
  toolkitOk(fixture, [
    'setup_memory', '--project', '.',
    '--portable', routingInput,
    '--claude-skills',
    '--profile', profile,
  ], memoryEnv);
  toolkitOk(fixture, [
    'setup_memory', '--project', '.', '--check',
    '--claude-skills', '--profile', profile,
  ], memoryEnv);

  const basicMemory = JSON.parse(
    readText(join(MCP_FIXTURES, 'basic-memory.json')),
  ) as { services: { guidance: string[] }[] };
  basicMemory.services[0].guidance = ['AGENTS.md'];
  writeText(
    join(fixture.root, '.agents/mcp-requirements.json'),
    JSON.stringify(basicMemory, null, 2) + '\n',
  );
  writeText(join(fixture.root, '.agents/antigravity-mcp.json'), JSON.stringify({
    version: 1,
    services: {
      'basic-memory': {
        registration: 'basic_memory',
        source: { client: 'claude', registration: 'basic_memory' },
      },
    },
  }, null, 2) + '\n');
  toolkitOk(fixture, ['setup_antigravity_mcp', '--project', '.']);
  assert.deepEqual(JSON.parse(readText(join(fixture.root, MCP_CONFIG))), {
    mcpServers: {
      basic_memory: { serverUrl: 'https://memory.example.test/mcp' },
    },
  });

  const ownerState = snapshotPaths(fixture.root, [
    CAPABILITIES,
    '.agents/memory/config.toml',
    '.agents/memory/config.md',
    '.mcp.json',
    MCP_CONFIG,
    '.agents/mcp-requirements.json',
    '.agents/antigravity-mcp.json',
    'AGENTS.md',
    'CLAUDE.md',
  ]);
  assert.deepEqual(JSON.parse(readText(join(fixture.root, CAPABILITIES))), {
    schema_version: 1,
    memory: 'enabled',
  });
  const memorySkill = join(fixture.root, '.agents/skills/setup-basic-memory');
  assert.ok(lstatSync(memorySkill).isSymbolicLink());
  gitOk(fixture.root, ['add', '-A']);
  commit(fixture.root, 'configure memory and MCP');

  advancePin(fixture);
  toolkitOk(fixture, installArgs());
  toolkitOk(fixture, installArgs(undefined, true));
  toolkitOk(fixture, [
    'setup_memory', '--project', '.', '--check',
    '--claude-skills', '--profile', profile,
  ], memoryEnv);
  assertRefreshProbe(fixture);

  assertSnapshot(fixture.root, ownerState);
  assert.deepEqual(JSON.parse(readText(join(fixture.root, CAPABILITIES))), {
    schema_version: 1,
    memory: 'enabled',
  });
  assert.ok(lstatSync(memorySkill).isSymbolicLink());
  assert.deepEqual(JSON.parse(readText(join(fixture.root, MCP_CONFIG))), {
    mcpServers: {
      basic_memory: { serverUrl: 'https://memory.example.test/mcp' },
    },
  });
});

test('tracked AGENTS.md memory consumer bootstraps worktrees without generated routing', (t) => {
  const fixture = consumerFixture(t);
  toolkitOk(fixture, installArgs('enabled'));

  // Issue #93: the reviewed vault routing goes straight into the
  // tracked AGENTS.md block — no .agents/memory/ artifacts and no
  // /.agents/memory/ ignore entry are produced at all.
  toolkitOk(fixture, [
    'setup_memory', '--project', '.',
    '--write-project', 'pilot',
    '--search-projects', 'pilot,shared-engineering',
    '--claude-skills',
  ]);
  toolkitOk(fixture, [
    'setup_memory', '--project', '.', '--check', '--claude-skills',
  ]);
  assert.ok(!existsSync(join(fixture.root, '.agents/memory')));
  assert.match(
    readText(join(fixture.root, 'AGENTS.md')),
    /`write_project`: `pilot`/,
  );
  assert.ok(
    !readText(join(fixture.root, '.gitignore')).includes('/.agents/memory/'),
  );
  gitOk(fixture.root, ['add', '-A']);
  commit(fixture.root, 'install toolkit and configure tracked memory');

  const reviewedInputs = join(fixture.tmp, 'reviewed-t3-inputs.json');
  writeText(reviewedInputs, JSON.stringify({
    choice: 'enabled',
    library: LIBRARY,
    base: fixture.initialHead,
    profiles: ['issue-implementer.toml', 'issue-reviewer.toml'],
    memory: { routing_source: null },
  }, null, 2) + '\n');
  toolkitOk(fixture, [
    't3_readiness', '--project', '.',
    '--record-choice', 'enabled', '--config-file', reviewedInputs,
  ]);
  toolkitOk(fixture, ['t3_readiness', '--project', '.', '--configure-action']);
  gitOk(fixture.root, ['add', '-A']);
  commit(fixture.root, 'configure T3 readiness');
  toolkitOk(fixture, ['t3_readiness', '--project', '.', '--check']);
  const routingStatus = toolkitOk(fixture, [
    't3_readiness', '--project', '.', '--check-routing-source',
  ]);
  assert.match(routingStatus.stdout, /tracked in AGENTS\.md/);
  const reconcile = toolkitOk(fixture, [
    't3_readiness', '--project', '.', '--reconcile-routing-source',
  ]);
  assert.match(reconcile.stdout, /no routing-source reconciliation needed/);

  // A fresh worktree inherits the exact vault routing from HEAD and
  // the launcher prepares it without any generated routing file.
  const worktree = join(fixture.tmp, 'fresh-worktree');
  gitOk(fixture.root, ['worktree', 'add', '--detach', worktree, 'HEAD'], {
    GIT_ALLOW_PROTOCOL: 'file',
  });
  const bootstrap = run(
    process.execPath,
    [join(worktree, BOOTSTRAP_T3)],
    { cwd: worktree, env: { GIT_ALLOW_PROTOCOL: 'file' } },
  );
  assertRun(bootstrap, 'fresh worktree bootstrap');
  assert.ok(existsSync(join(worktree, '.agents/skills/shape-issue')));
  assert.match(
    readText(join(worktree, 'AGENTS.md')),
    /`write_project`: `pilot`/,
  );
  assert.ok(!existsSync(join(worktree, '.agents/memory')));

  // A reviewed pin refresh keeps the tracked routing untouched.
  advancePin(fixture);
  toolkitOk(fixture, installArgs());
  toolkitOk(fixture, installArgs(undefined, true));
  toolkitOk(fixture, ['t3_readiness', '--project', '.', '--check']);
  toolkitOk(fixture, [
    'setup_memory', '--project', '.', '--check', '--claude-skills',
  ]);
  assertRefreshProbe(fixture);
  assert.match(
    readText(join(fixture.root, 'AGENTS.md')),
    /`write_project`: `pilot`/,
  );
  assert.ok(!existsSync(join(fixture.root, '.agents/memory')));
});

test('legacy v2 consumer migrates routing into tracked AGENTS.md non-destructively', (t) => {
  const fixture = consumerFixture(t);
  toolkitOk(fixture, installArgs('enabled'));

  const routingInput = join(fixture.tmp, 'reviewed-memory.toml');
  writeText(routingInput, `schema_version = 2
[project]
id = "pilot"
[memory]
write_project = "pilot"
search_projects = ["pilot"]
related_projects = []
mcp_server = "basic_memory"
`);
  toolkitOk(fixture, [
    'setup_memory', '--project', '.', '--portable', routingInput,
  ]);
  assert.ok(existsSync(join(fixture.root, '.agents/memory/config.toml')));
  assert.ok(
    readText(join(fixture.root, '.gitignore')).includes('/.agents/memory/'),
  );
  const before = snapshotPaths(fixture.root, [
    '.agents/memory/config.toml',
    '.agents/memory/config.md',
    '.gitignore',
  ]);

  const migrated = toolkitOk(fixture, [
    'setup_memory', '--project', '.', '--migrate-to-agents-md',
  ]);
  assert.match(migrated.stdout, /agents-md/);
  assert.match(
    readText(join(fixture.root, 'AGENTS.md')),
    /`write_project`: `pilot`/,
  );
  // Non-destructive: every legacy v2 artifact and the ignore entry
  // stay byte-for-byte until the owner removes them.
  assertSnapshot(fixture.root, before);
  assert.ok(
    readText(join(fixture.root, '.gitignore')).includes('/.agents/memory/'),
  );

  // The tracked layout checks out cleanly and reruns idempotently.
  toolkitOk(fixture, ['setup_memory', '--project', '.', '--check']);
  toolkitOk(fixture, ['setup_memory', '--project', '.']);
});

test('opted-in connection consumer keeps v2 worktrees and migrates only after removal', (t) => {
  const fixture = consumerFixture(t);
  toolkitOk(fixture, installArgs('enabled'));

  const home = join(fixture.tmp, 'home');
  const xdg = join(home, '.config');
  const profile = join(xdg, 'agent-workflows/memory-connection.toml');
  writeText(profile, [
    'schema_version = 1',
    'endpoint = "https://memory.example.test/mcp"',
    '',
  ].join('\n'));
  const routingInput = join(fixture.tmp, 'reviewed-memory.toml');
  writeText(routingInput, `schema_version = 2
[project]
id = "pilot"
[memory]
write_project = "pilot"
search_projects = ["pilot"]
related_projects = []
mcp_server = "basic_memory"
[connection]
clients = ["claude"]
`);
  const memoryEnv = {
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
  };
  toolkitOk(fixture, [
    'setup_memory', '--project', '.', '--portable', routingInput,
    '--claude-skills', '--profile', profile,
  ], memoryEnv);
  assert.ok(existsSync(join(fixture.root, '.mcp.json')));

  // The explicit T3 routing source is the owner-reviewed tracked copy
  // of the generated routing: worktrees restore config.md from it.
  cpSync(
    join(fixture.root, '.agents/memory/config.md'),
    join(fixture.root, '.agents/memory-routing.md'),
  );
  const reviewedInputs = join(fixture.tmp, 'reviewed-t3-inputs.json');
  writeText(reviewedInputs, JSON.stringify({
    choice: 'enabled',
    library: LIBRARY,
    base: fixture.initialHead,
    profiles: ['issue-implementer.toml', 'issue-reviewer.toml'],
    memory: { routing_source: '.agents/memory-routing.md' },
  }, null, 2) + '\n');
  toolkitOk(fixture, [
    't3_readiness', '--project', '.',
    '--record-choice', 'enabled', '--config-file', reviewedInputs,
  ]);
  toolkitOk(fixture, ['t3_readiness', '--project', '.', '--configure-action']);
  gitOk(fixture.root, ['add', '-A']);
  commit(fixture.root, 'configure memory connections and T3 readiness');

  // The migration gate: [connection] opt-ins keep the legacy v2 layout
  // because generated client files only reach worktrees through the
  // marker chain while config.toml stays git-ignored.
  const agentsBefore = readText(join(fixture.root, 'AGENTS.md'));
  const refused = toolkit(fixture, [
    'setup_memory', '--project', '.', '--migrate-to-agents-md',
  ]);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  const refusal = refused.stdout + refused.stderr;
  assert.match(refusal, /still opts into generated \[connection\]/);
  assert.match(refusal, /claude/);
  assert.match(refusal, /keep the legacy v2 layout/);
  assert.equal(readText(join(fixture.root, 'AGENTS.md')), agentsBefore);
  assert.equal(gitOk(fixture.root, ['status', '--porcelain']), '');

  // The same consumer's fresh worktrees still bootstrap and render the
  // selected connection from the restored marker.
  const worktree = join(fixture.tmp, 'fresh-worktree');
  gitOk(fixture.root, ['worktree', 'add', '--detach', worktree, 'HEAD'], {
    GIT_ALLOW_PROTOCOL: 'file',
  });
  const bootstrap = run(
    process.execPath,
    [join(worktree, BOOTSTRAP_T3)],
    { cwd: worktree, env: { GIT_ALLOW_PROTOCOL: 'file' } },
  );
  assertRun(bootstrap, 'fresh worktree bootstrap');
  assert.ok(existsSync(join(worktree, '.agents/memory/config.md')));
  assert.ok(!existsSync(join(worktree, '.agents/memory/config.toml')));
  const worktreeAgentsBefore = readText(join(worktree, 'AGENTS.md'));
  const worktreeWriteRefused = run(
    process.execPath,
    [
      join(worktree, DISPATCHER), 'setup_memory',
      '--project', '.', '--write-project', 'pilot',
    ],
    { cwd: worktree, env: memoryEnv },
  );
  assert.equal(
    worktreeWriteRefused.status,
    1,
    worktreeWriteRefused.stdout + worktreeWriteRefused.stderr,
  );
  const worktreeRefusal =
    worktreeWriteRefused.stdout + worktreeWriteRefused.stderr;
  assert.match(
    worktreeRefusal,
    /Restored \.agents\/memory\/config\.md still opts into generated \[connection\]/,
  );
  assert.match(worktreeRefusal, /claude/);
  assert.match(worktreeRefusal, /keep the legacy v2 layout/);
  assert.equal(readText(join(worktree, 'AGENTS.md')), worktreeAgentsBefore);
  assertRun(run(
    process.execPath,
    [
      join(worktree, DISPATCHER), 'setup_memory_connections',
      '--project', '.', '--profile', profile,
    ],
    { cwd: worktree, env: memoryEnv },
  ), 'worktree setup_memory_connections');
  assert.ok(existsSync(join(worktree, '.mcp.json')));
  assertRun(run(
    process.execPath,
    [
      join(worktree, DISPATCHER), 'setup_memory_connections',
      '--project', '.', '--check', '--profile', profile,
    ],
    { cwd: worktree, env: memoryEnv },
  ), 'worktree setup_memory_connections --check');

  // Removing the opt-in and reconciling its generated artifacts unblocks
  // the migration.
  const toml = join(fixture.root, '.agents/memory/config.toml');
  writeText(
    toml,
    readText(toml).replace('[connection]\nclients = ["claude"]\n', ''),
  );
  unlinkSync(join(fixture.root, '.mcp.json'));
  rmSync(join(fixture.root, '.agents/memory/connections.json'), {
    force: true,
  });
  writeText(
    join(fixture.root, '.gitignore'),
    readText(join(fixture.root, '.gitignore'))
      .split('\n')
      .filter((line) =>
        !['/.mcp.json', '/.agents/memory/connections.json'].includes(line))
      .join('\n'),
  );
  toolkitOk(fixture, [
    'setup_memory', '--project', '.', '--profile', profile,
  ], memoryEnv);
  const migrated = toolkitOk(fixture, [
    'setup_memory', '--project', '.', '--migrate-to-agents-md',
  ]);
  assert.match(migrated.stdout, /agents-md/);
  assert.match(
    readText(join(fixture.root, 'AGENTS.md')),
    /`write_project`: `pilot`/,
  );
  toolkitOk(fixture, ['setup_memory', '--project', '.', '--check']);
});
