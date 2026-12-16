// Machine-local MCP selections schema and reader/writer tests (issue #10).
import assert from 'node:assert/strict';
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

test('emptySelections defaults to schema v2 without catalog', () => {
  const empty = emptySelections();
  assert.deepEqual(empty, { version: 2, declined: {}, personal: {} });
  assert.equal(validator(empty), true, JSON.stringify(validator.errors, null, 2));
});

test('legacy schema v3 carrying catalog validates, reads, and round-trips cleanly', () => {
  const document = {
    version: 3 as const,
    declined: {},
    personal: {},
    catalog: {
      polypane: { disposition: 'declined' as const },
      paper: { disposition: 'declined' as const },
    },
  };
  assert.equal(validator(document), true, JSON.stringify(validator.errors, null, 2));
  assert.deepEqual(validateSelections(document), document);

  const path = join(temp(), 'mcp-selections.json');
  writeSelections(path, document);
  assert.deepEqual(readSelections(path), document);
  assert.equal(validator(JSON.parse(readFileSync(path, 'utf8'))), true);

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
