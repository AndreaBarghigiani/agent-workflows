// Machine-local MCP selections schema and reader/writer tests (issue #10).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import {
  assertOutsideCheckout,
  defaultSelectionsPath,
  emptySelections,
  readSelections,
  selectionKey,
  validateSelections,
  withDeclinedSelection,
  withPersonalSelection,
  writeSelections,
} from '../scripts/mcp_selections.ts';
import { ValueError } from '../scripts/lib/pyerrors.ts';

const TESTS = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(TESTS);
const SCHEMA = join(REPO, 'docs', 'mcp-selections.schema.json');
const validator = new Ajv2020().compile(
  JSON.parse(readFileSync(SCHEMA, 'utf8')),
);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-selections-'));
  tempDirs.push(dir);
  return dir;
}

function validDocument() {
  return {
    version: 1,
    declined: {
      'claude/private%20tools': {
        client: 'claude',
        name: 'private tools',
        disposition: 'ignore',
      },
    },
    personal: {
      polypane: {
        type: 'stdio',
        command: ['/fake/home/bin/polypane', '--mcp'],
        clients: {
          claude: { args: ['--client=claude-code'] },
          codex: { args: [] },
        },
      },
    },
  };
}

test('default path is the machine config area, with XDG override for fixture homes', () => {
  const base = temp();
  const home = join(base, 'home');
  const xdg = join(base, 'xdg');
  assert.equal(
    defaultSelectionsPath(home, {}),
    join(home, '.config', 'agent-workflows', 'mcp-selections.json'),
  );
  assert.equal(
    defaultSelectionsPath(home, { XDG_CONFIG_HOME: xdg }),
    join(xdg, 'agent-workflows', 'mcp-selections.json'),
  );
});

test('schema accepts the versioned declined and personal sections', () => {
  const document = validDocument();
  assert.equal(validator(document), true, JSON.stringify(validator.errors, null, 2));
  assert.deepEqual(validateSelections(document), document);
});

test('schema v2 accepts remote personal services and t3 as a deferred target', () => {
  const document = {
    version: 2,
    declined: {},
    personal: {
      'paper-remote': {
        type: 'remote',
        url: 'https://paper.example.test/mcp',
        auth: { mechanism: 'oauth' },
        clients: {
          claude: { args: [] },
          t3: { args: ['--t3-only'] },
        },
      },
    },
  };
  assert.equal(validator(document), true, JSON.stringify(validator.errors, null, 2));
  assert.deepEqual(validateSelections(document), document);
});

test('new selections files are schema v2 without a catalog section', () => {
  const empty = emptySelections();
  assert.equal(empty.version, 2);
  assert.equal(Object.hasOwn(empty, 'catalog'), false);
  assert.equal(
    validator(JSON.parse(JSON.stringify(empty))),
    true,
    JSON.stringify(validator.errors, null, 2),
  );
});

test('withPersonalSelection upgrades schema v1 to v2 only when needed', () => {
  const v1 = validateSelections({ version: 1, declined: {}, personal: {} });
  const remote = withPersonalSelection(v1, 'paper-remote', {
    type: 'remote',
    url: 'https://paper.example.test/mcp',
    clients: { claude: { args: [] } },
  });
  assert.equal(remote.version, 2);
  assert.deepEqual(remote.personal['paper-remote'].type, 'remote');

  const t3Stdio = withPersonalSelection(v1, 'polypane', {
    type: 'stdio',
    command: ['polypane', '--mcp'],
    clients: { t3: { args: [] } },
  });
  assert.equal(t3Stdio.version, 2);

  const checkoutStdio = withPersonalSelection(v1, 'polypane', {
    type: 'stdio',
    command: ['polypane', '--mcp'],
    clients: { claude: { args: [] } },
  });
  assert.equal(checkoutStdio.version, 1);
});

test('legacy schema v3 files with catalog load, round-trip and keep catalog on personal add', () => {
  const document = {
    version: 3,
    declined: {},
    personal: {},
    catalog: {
      polypane: { disposition: 'declined' },
      paper: { disposition: 'declined' },
    },
  };
  assert.equal(validator(document), true, JSON.stringify(validator.errors, null, 2));
  assert.deepEqual(validateSelections(document), document);

  const base = temp();
  const path = join(base, 'agent-workflows', 'mcp-selections.json');
  writeSelections(path, validateSelections(document));
  const reread = readSelections(path);
  assert.equal(reread.version, 3);
  assert.deepEqual(reread.catalog, document.catalog);

  const added = withPersonalSelection(reread, 'paper-remote', {
    type: 'remote',
    url: 'https://paper.example.test/mcp',
    clients: { t3: { args: [] } },
  });
  assert.equal(added.version, 3);
  assert.deepEqual(added.catalog, document.catalog);
  assert.equal(
    validator(JSON.parse(JSON.stringify(added))),
    true,
    JSON.stringify(validator.errors, null, 2),
  );
  writeSelections(path, added);
  assert.equal(readSelections(path).version, 3);

  for (const invalid of [
    { version: 3, declined: {}, personal: {}, catalog: { polypane: { disposition: 'ignore' } } },
    { version: 3, declined: {}, personal: {}, catalog: { Polypane: { disposition: 'declined' } } },
  ]) {
    assert.equal(validator(invalid), false, JSON.stringify(invalid));
    assert.throws(() => validateSelections(invalid), ValueError);
  }
});

test('schema v1 keeps personal services stdio-only and checkout-client-only', () => {
  for (const document of [
    {
      version: 1,
      declined: {},
      personal: {
        remote: {
          type: 'remote',
          url: 'https://paper.example.test/mcp',
          clients: { claude: { args: [] } },
        },
      },
    },
    {
      version: 2,
      declined: {
        't3/tool': { client: 't3', name: 'tool', disposition: 'ignore' },
      },
      personal: {},
    },
    {
      version: 1,
      declined: {},
      personal: {
        polypane: {
          type: 'stdio',
          command: ['polypane'],
          clients: { t3: { args: [] } },
        },
      },
    },
  ]) {
    assert.equal(validator(document), false, JSON.stringify(document));
    assert.throws(() => validateSelections(document), ValueError);
  }
});

test('schema and reader reject extra fields, unsupported versions and malformed entries', () => {
  for (const document of [
    { version: 3, declined: {}, personal: {} },
    { version: 1, declined: {}, personal: {}, extra: true },
    {
      version: 1,
      declined: {
        'claude/tool': { client: 'claude', name: 'tool', disposition: 'sometimes' },
      },
      personal: {},
    },
    {
      version: 1,
      declined: {},
      personal: {
        polypane: {
          type: 'stdio',
          command: [],
          clients: { claude: { args: [] } },
        },
      },
    },
  ]) {
    assert.equal(validator(document), false, JSON.stringify(document));
    assert.throws(() => validateSelections(document), ValueError);
  }
});

test('read is absent-empty without creating the file; write round-trips atomically', () => {
  const base = temp();
  const path = join(base, 'xdg', 'agent-workflows', 'mcp-selections.json');
  assert.deepEqual(readSelections(path), emptySelections());
  assert.equal(existsSync(path), false);

  let selections = emptySelections();
  selections = withDeclinedSelection(selections, 'claude', 'private tools', 'personal');
  writeSelections(path, selections);
  const reread = readSelections(path);
  assert.equal(
    reread.declined[selectionKey('claude', 'private tools')].disposition,
    'personal',
  );
  assert.deepEqual(reread.personal, {});
  assert.equal(validator(JSON.parse(readFileSync(path, 'utf8'))), true);
});

test('keyed entries must agree with their encoded client and name', () => {
  const document = validDocument();
  document.declined['claude/private%20tools'].name = 'other';
  assert.equal(validator(document), true);
  assert.throws(() => validateSelections(document), /key does not match/);

  const malformed = validDocument();
  malformed.declined = {
    'claude/bad%': { client: 'claude', name: 'bad%', disposition: 'ignore' },
  } as unknown as typeof malformed.declined;
  assert.throws(() => validateSelections(malformed), /malformed percent encoding/);
});

test('invalid JSON is preserved as a reviewable diagnostic', () => {
  const base = temp();
  const path = join(base, 'mcp-selections.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '{broken');
  assert.throws(() => readSelections(path), /Unreadable MCP selections file/);
  assert.equal(readFileSync(path, 'utf8'), '{broken');
});

test('selections output path inside a checkout is refused', () => {
  const root = join(temp(), 'project');
  mkdirSync(root, { recursive: true });
  assert.throws(
    () => assertOutsideCheckout(root, join(root, '.agents', 'mcp-selections.json')),
    /outside every checkout/,
  );
  assertOutsideCheckout(root, join(root, '..', 'mcp-selections.json'));

  const outside = join(dirname(root), 'outside');
  mkdirSync(outside, { recursive: true });
  symlinkSync(root, join(outside, 'checkout-link'), 'dir');
  assert.throws(
    () => assertOutsideCheckout(root, join(outside, 'checkout-link', 'mcp-selections.json')),
    /outside every checkout/,
  );
});

test('symlinks and non-regular selections paths are refused on read and write', () => {
  const base = temp();
  const target = join(base, 'real.json');
  writeFileSync(target, JSON.stringify(emptySelections()));
  const link = join(base, 'link.json');
  symlinkSync(target, link);
  assert.throws(() => readSelections(link), /symbolic link/);
  assert.throws(() => writeSelections(link, emptySelections()), /symbolic link/);
  assert.equal(readFileSync(target, 'utf8'), JSON.stringify(emptySelections()));

  const dangling = join(base, 'dangling.json');
  symlinkSync(join(base, 'missing.json'), dangling);
  assert.throws(() => readSelections(dangling), /symbolic link/);
  assert.throws(() => writeSelections(dangling, emptySelections()), /symbolic link/);

  const dir = join(base, 'dir.json');
  mkdirSync(dir);
  assert.throws(() => readSelections(dir), /regular file/);
  assert.throws(() => writeSelections(dir, emptySelections()), /regular file/);
});

test('a selections symlink inside the checkout pointing outside is refused at the boundary', () => {
  const root = join(temp(), 'project');
  mkdirSync(root, { recursive: true });
  const outside = join(temp(), 'outside.json');
  const link = join(root, 'linked.json');
  symlinkSync(outside, link);
  assert.throws(() => assertOutsideCheckout(root, link), /outside every checkout|symbolic link/);
  assertOutsideCheckout(root, join(temp(), 'plain-outside.json'));
});

test('selections boundary errors never echo the raw path', () => {
  const root = join(temp(), 'project');
  mkdirSync(root, { recursive: true });
  const inside = join(root, 'inside-selections.json');
  try {
    assertOutsideCheckout(root, inside);
    assert.fail('expected refusal');
  } catch (error) {
    const message = (error as Error).message;
    assert.match(message, /outside every checkout/);
    assert.ok(!message.includes(inside));
    assert.ok(!message.includes(root));
  }
});

test('a directory symlink cannot smuggle .. back inside the checkout', () => {
  const root = join(temp(), 'project');
  mkdirSync(join(root, 'subdir'), { recursive: true });
  const outside = join(temp(), 'outside');
  mkdirSync(outside, { recursive: true });
  symlinkSync(join(root, 'subdir'), join(outside, 'dir'), 'dir');
  // Lexically the path sits outside; physically dir resolves to
  // project/subdir before .. collapses, landing back inside the checkout.
  // (path.join would collapse the .. lexically — keep the raw spelling.)
  const smuggled = `${outside}/dir/../evil.json`;
  assert.throws(() => assertOutsideCheckout(root, smuggled), /outside every checkout/);
  assert.throws(
    () => readSelections(assertOutsideCheckout(root, smuggled)),
    /outside every checkout/,
  );
  assert.throws(
    () => writeSelections(assertOutsideCheckout(root, smuggled), emptySelections()),
    /outside every checkout/,
  );
  assert.equal(existsSync(join(root, 'evil.json')), false);
  assert.equal(existsSync(join(outside, 'evil.json')), false);
});

test('reads and writes follow the physical path, not the lexical .. spelling', () => {
  const base = temp();
  const nested = join(base, 'real', 'nested');
  mkdirSync(nested, { recursive: true });
  symlinkSync(nested, join(base, 'link'), 'dir');
  // link -> real/nested, so link/../ lands in real/, not in base/.
  // (path.join would collapse the .. lexically — keep the raw spelling.)
  const smuggled = `${base}/link/../mcp-selections.json`;
  writeSelections(smuggled, emptySelections());
  assert.equal(existsSync(join(base, 'real', 'mcp-selections.json')), true);
  assert.equal(existsSync(join(base, 'mcp-selections.json')), false);
  assert.deepEqual(readSelections(smuggled), emptySelections());
});

test('a selections destination inside another Git checkout or worktree is refused', () => {
  const root = join(temp(), 'project-a');
  mkdirSync(root, { recursive: true });
  const other = join(temp(), 'project-b');
  mkdirSync(other, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: other }).status, 0);
  assert.throws(
    () => assertOutsideCheckout(root, join(other, '.agents', 'mcp-selections.json')),
    /Git checkout or worktree/,
  );

  // Linked worktrees have a `.git` regular file rather than a directory.
  const linked = join(temp(), 'linked-wt');
  mkdirSync(linked, { recursive: true });
  writeFileSync(join(linked, '.git'), 'gitdir: /somewhere/else\n');
  assert.throws(
    () => assertOutsideCheckout(root, join(linked, 'mcp-selections.json')),
    /Git checkout or worktree/,
  );
});

test('POSIX filenames containing a literal backslash stay flat rather than splitting into subdirs', () => {
  if (process.platform === 'win32') return;
  const root = join(temp(), 'project');
  mkdirSync(root, { recursive: true });
  const outside = join(temp(), 'outside');
  mkdirSync(outside, { recursive: true });
  const literalBackslashPath = join(outside, 'a\\b.json');

  const safePath = assertOutsideCheckout(root, literalBackslashPath);
  assert.equal(safePath.endsWith('/a\\b.json'), true);
  assert.equal(existsSync(join(outside, 'a')), false);

  writeSelections(safePath, emptySelections());
  assert.equal(existsSync(literalBackslashPath), true);
  assert.equal(existsSync(join(outside, 'a')), false);
  assert.deepEqual(readSelections(safePath), emptySelections());
});

test('selection validation refusals never echo synthetic keys or version values', () => {
  const outside = join(temp(), 'outside');
  mkdirSync(outside, { recursive: true });
  const sentinelRoot = 'SEEKRET_ROOT_KEY';
  const sentinelEntry = 'SEEKRET_ENTRY_KEY';
  const sentinelClient = 'SEEKRET_CLIENT_KEY';
  const sentinelService = 'SEEKRET_SERVICE_ID';
  const sentinelDeclined = 'SEEKRET_DECLINED_KEY';
  const sentinelVersion = 'SEEKRET_VERSION_VALUE';

  const badDocs: Array<[unknown, string[]]> = [
    [{ version: 2, declined: {}, personal: {}, [sentinelRoot]: true }, [sentinelRoot]],
    [
      { version: sentinelVersion, declined: {}, personal: {} },
      [sentinelVersion],
    ],
    [
      {
        version: 2,
        declined: { [sentinelDeclined]: { client: 'claude', name: 'x', disposition: 'ignore' } },
        personal: {},
      },
      [sentinelDeclined],
    ],
    [
      {
        version: 2,
        declined: { 'claude/x': { client: 'claude', name: 'x', disposition: 'ignore', [sentinelEntry]: 1 } },
        personal: {},
      },
      [sentinelEntry],
    ],
    [
      {
        version: 2,
        declined: {},
        personal: { [sentinelService]: { type: 'stdio', command: ['tool'], clients: { claude: { args: [] } } } },
      },
      [sentinelService],
    ],
    [
      {
        version: 2,
        declined: {},
        personal: { docs: { type: 'stdio', command: ['tool'], clients: { [sentinelClient]: { args: [] } } } },
      },
      [sentinelClient],
    ],
  ];

  for (const [index, [doc, sentinels]] of badDocs.entries()) {
    assert.throws(
      () => validateSelections(doc),
      (err: Error) =>
        err instanceof ValueError && sentinels.every((s) => !err.message.includes(s)),
    );
    const file = join(outside, `bad-${index}.json`);
    writeFileSync(file, `${JSON.stringify(doc)}\n`);
    assert.throws(
      () => readSelections(file),
      (err: Error) =>
        err instanceof ValueError && sentinels.every((s) => !err.message.includes(s)),
    );
  }
});
