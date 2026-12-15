/**
 * Advisory MCP findings of `update plan`: conservative states, counts and
 * redaction, from a throwaway home and checkout.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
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
import { after, afterEach, beforeEach, describe, test } from 'node:test';
import {
  buildMcpAdvisory,
  renderMcpAdvisoryLines,
  type McpAdvisory,
} from '../scripts/lib/mcp_advisory.ts';
import { agents_routing_block } from '../scripts/lib/memory_routing.ts';
import * as connections from '../scripts/memory_connections.ts';
import { fileTree } from './testlib/tree.ts';

const ENDPOINT = 'https://memory.example.test/mcp';
const SECRET = 'fixture-secret-value';
const SERVER = { type: 'http', url: ENDPOINT };
const CODEX_ENTRY = `[mcp_servers.basic_memory]\nurl = "${ENDPOINT}"\n`;

let temp = '';
let root = '';
let home = '';

function put(base: string, path: string, value: unknown): void {
  const target = join(base, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(
    target,
    typeof value === 'string' ? value : JSON.stringify(value),
  );
}

const project = (path: string, value: unknown) => put(root, path, value);
const user = (path: string, value: unknown) => put(home, path, value);

/** `.mcp.json` with the given servers. */
const claudeProject = (servers: Record<string, unknown>) =>
  project('.mcp.json', { mcpServers: servers });

/** `~/.claude.json` with this checkout's record and optional user servers. */
const claudeUser = (record: object, mcpServers: object = {}) =>
  user('.claude.json', { mcpServers, projects: { [root]: record } });

function memory(choice: 'enabled' | 'declined', server = 'basic_memory'): void {
  project('.agent-workflows-capabilities.json', {
    schema_version: 1,
    memory: choice,
  });
  project('.agents/memory/config.toml', `[memory]\nmcp_server = "${server}"\n`);
}

function build(env: Record<string, string> = {}): McpAdvisory {
  return buildMcpAdvisory({
    root,
    home,
    env: { HOME: home, PATH: join(temp, 'empty-path'), ...env },
    platform: 'linux',
  });
}

function row(advisory: McpAdvisory, id: string) {
  const found = advisory.memory.harnesses.find((entry) => entry.id === id);
  assert.ok(found, `no row for ${id}`);
  return found;
}

const text = (advisory: McpAdvisory) =>
  renderMcpAdvisoryLines(advisory).join('\n');

describe('McpAdvisoryTests', () => {
  const managedSettings = connections.CLAUDE_MANAGED_SETTINGS;

  beforeEach(() => {
    temp = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-advisory-')));
    root = join(temp, 'consumer');
    home = join(temp, 'private-home');
    mkdirSync(root);
    mkdirSync(home);
    assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
    connections.setClaudeManagedSettingsForTesting(join(temp, 'no-managed'));
  });

  afterEach(() => rmSync(temp, { recursive: true, force: true }));
  after(() => connections.setClaudeManagedSettingsForTesting(managedSettings));

  test('a checkout without registrations has nothing to report', () => {
    user('.claude.json', { mcpServers: { personal: SERVER } });
    const advisory = build();
    assert.equal(advisory.state, 'checked');
    assert.equal(advisory.finding_count, 0);
    assert.equal(advisory.unknown_count, 0);
    assert.equal(advisory.manifest.notice, null);
    assert.deepEqual(renderMcpAdvisoryLines(advisory), [
      'MCP findings (this machine only):',
      '  nothing to report',
    ]);
  });

  test('registrations without a manifest give one redacted notice', () => {
    claudeProject({
      shared_docs: { ...SERVER, headers: { Authorization: SECRET } },
      private_tool: { command: join(home, 'tool'), args: [SECRET] },
    });
    claudeUser({ mcpServers: { shared_docs: SERVER } });
    const before = fileTree(temp);
    const advisory = build();
    assert.equal(advisory.manifest.state, 'missing');
    assert.equal(advisory.manifest.checkout_registrations, 2);
    assert.equal(advisory.finding_count, 1);
    assert.match(
      text(advisory),
      /manifest: 2 MCP servers are registered for this checkout, .*configure-mcp/,
    );
    const exposed = text(advisory) + JSON.stringify(advisory);
    for (const value of ['example.test', SECRET, home, 'shared_docs']) {
      assert.ok(!exposed.includes(value), `exposed ${value}`);
    }
    assert.deepEqual(fileTree(temp), before);
  });

  test('checkout entries in the Claude user file are named as such', () => {
    claudeUser({ mcpServers: { shared_docs: SERVER } });
    assert.match(
      build().manifest.notice ?? '',
      /1 MCP server is registered in this machine's Claude user file/,
    );
  });

  test('an invalid or unusable manifest is a finding', () => {
    project('.agents/mcp-requirements.json', '{broken');
    let advisory = build();
    assert.equal(advisory.manifest.state, 'invalid');
    assert.equal(advisory.finding_count, 1);
    rmSync(join(root, '.agents/mcp-requirements.json'));
    mkdirSync(join(root, '.agents/mcp-requirements.json'));
    advisory = build();
    assert.equal(advisory.manifest.state, 'could-not-be-checked');
    assert.equal(advisory.state, 'incomplete');
    assert.equal(advisory.finding_count, 1);
  });

  const unreadable: Record<string, (path: string) => void> = {
    'malformed file': (path) => writeFileSync(path, '{broken'),
    directory: (path) => mkdirSync(path),
    'dangling link': (path) => symlinkSync(join(temp, 'gone'), path),
    'named pipe': (path) =>
      assert.equal(spawnSync('mkfifo', [path]).status, 0),
    'file without permission': (path) => {
      writeFileSync(path, '{}');
      chmodSync(path, 0o000);
    },
  };
  for (const [kind, create] of Object.entries(unreadable)) {
    test(`a ${kind} is named as unreadable, not treated as absent`, () => {
      memory('declined');
      claudeUser({ mcpServers: { shared_docs: SERVER } });
      create(join(root, '.mcp.json'));
      const advisory = build();
      assert.equal(advisory.state, 'incomplete');
      assert.equal(advisory.manifest.checkout_registrations, null);
      assert.match(advisory.manifest.notice ?? '', /^at least 1 MCP server/);
      assert.equal(advisory.finding_count, 2);
      assert.match(text(advisory), /could not read: .*\.mcp\.json/);
    });
  }

  test('memory rows need a recorded, readable, enabled choice', () => {
    memory('declined');
    claudeProject({});
    user('.codex/config.toml', '[broken');
    let advisory = build();
    assert.equal(advisory.memory.applicable, false);
    assert.deepEqual(advisory.memory.harnesses, []);
    assert.equal(advisory.finding_count, 0);

    const choice = join(root, '.agent-workflows-capabilities.json');
    for (const create of [unreadable['malformed file'], unreadable.directory]) {
      rmSync(choice);
      create(choice);
      advisory = build();
      assert.equal(advisory.memory.applicable, null);
      assert.equal(advisory.state, 'incomplete');
      assert.equal(advisory.finding_count, 1);
      assert.match(text(advisory), /memory choice could not be read/);
    }
  });

  test('an unusable memory server name is reported without echoing it', () => {
    memory('enabled', 'https://private.example.test');
    claudeProject({});
    let advisory = build();
    assert.equal(advisory.memory.server, null);
    assert.equal(advisory.finding_count, 1);
    assert.match(text(advisory), /is not a plain name/);
    assert.ok(!JSON.stringify(advisory).includes('private.example'));

    project('.agents/memory/config.toml', '[broken');
    advisory = build();
    assert.equal(advisory.finding_count, 1);
    assert.match(text(advisory), /server name could not be read/);
  });

  test('memory enabled with no detected harness says so', () => {
    memory('enabled');
    const advisory = build();
    assert.equal(advisory.finding_count, 0);
    assert.match(text(advisory), /No harness was detected/);
  });

  test('tracked AGENTS.md routing reports the server name unknown', () => {
    // Issue #93: a tracked-routing consumer carries no config.toml and
    // the managed AGENTS.md block records no registration name, so the
    // name stays unknown rather than guessed — custom names are valid.
    project('.agent-workflows-capabilities.json', {
      schema_version: 1,
      memory: 'enabled',
    });
    project(
      'AGENTS.md',
      '# Consumer\n\n' +
        agents_routing_block({
          write_project: 'consumer',
          search_projects: ['consumer'],
          related_projects: [],
        }) +
        '\n',
    );
    // A detected harness with no registrations keeps the manifest
    // notice out of the count.
    trusted();
    project('.codex/config.toml', '');
    const advisory = build();
    assert.equal(advisory.memory.server, null);
    assert.equal(advisory.state, 'checked');
    assert.equal(advisory.finding_count, 0);
    assert.equal(advisory.unknown_count, 1);
    const found = row(advisory, 'codex');
    assert.equal(found.status, 'unknown');
    assert.match(
      found.reason,
      /registration name is not recorded in tracked AGENTS\.md routing/,
    );
    assert.match(
      text(advisory),
      /Basic Memory \(server name unknown\) per harness:/,
    );
    assert.match(text(advisory), /Custom registration names remain valid/);
  });

  test('tracked AGENTS.md routing keeps a preserved custom server name', () => {
    // A migrated consumer's preserved config.toml still records the
    // reviewed registration name — here a custom one — and per-harness
    // matching uses it.
    project('.agent-workflows-capabilities.json', {
      schema_version: 1,
      memory: 'enabled',
    });
    project(
      'AGENTS.md',
      '# Consumer\n\n' +
        agents_routing_block({
          write_project: 'consumer',
          search_projects: ['consumer'],
          related_projects: [],
        }) +
        '\n',
    );
    project(
      '.agents/memory/config.toml',
      '[memory]\nmcp_server = "basic_memory_nas"\n',
    );
    trusted();
    project(
      '.codex/config.toml',
      `[mcp_servers.basic_memory_nas]\nurl = "${ENDPOINT}"\n`,
    );
    const advisory = build();
    assert.equal(advisory.memory.server, 'basic_memory_nas');
    const found = row(advisory, 'codex');
    assert.equal(found.status, 'registered', found.reason);
  });

  test('an enabled consumer without any routing keeps the old report', () => {
    project('.agent-workflows-capabilities.json', {
      schema_version: 1,
      memory: 'enabled',
    });
    project('AGENTS.md', '# Consumer\n');
    const advisory = build();
    assert.equal(advisory.memory.server, null);
    assert.match(text(advisory), /server name could not be read/);
  });

  test('a missing entry is unknown and names what may supply it', () => {
    memory('enabled');
    claudeProject({});
    user('.codex/config.toml', '');
    project('opencode.json', {});
    project('.agents/mcp_config.json', { mcpServers: {} });
    project('.devin/config.json', {});
    let advisory = build();
    assert.equal(advisory.finding_count, 0);
    assert.equal(advisory.unknown_count, 5);
    for (const id of ['claude', 'codex', 'opencode', 'antigravity', 'devin']) {
      assert.equal(row(advisory, id).status, 'unknown');
      assert.match(row(advisory, id).reason, /^no entry .* may supply it$/);
      assert.doesNotMatch(row(advisory, id).reason, /T3/);
    }
    mkdirSync(join(home, '.t3'));
    advisory = build();
    assert.match(row(advisory, 'codex').reason, /or T3 \(present on this/);
  });

  test('an unreadable file makes its harness unknown', () => {
    memory('enabled');
    user('.codex', 'not a directory');
    project('.codex/config.toml', CODEX_ENTRY);
    const advisory = build();
    assert.equal(row(advisory, 'codex').status, 'unknown');
    assert.match(row(advisory, 'codex').reason, /could not be read/);
    assert.equal(advisory.state, 'incomplete');
  });

  test('a Claude entry leaves Devin unknown', () => {
    memory('enabled');
    claudeProject({ basic_memory: SERVER });
    project('.devin/config.json', {});
    const devin = row(build(), 'devin');
    assert.equal(devin.status, 'unknown');
    assert.match(devin.reason, /import was not verified/);
  });

  const trusted = () =>
    user(
      '.codex/config.toml',
      `[projects."${root}"]\ntrust_level = "trusted"\n`,
    );
  const approve = (file: string) =>
    put(file.startsWith('~') ? home : root, file.replace('~/', ''), {
      enabledMcpjsonServers: ['basic_memory'],
    });
  const claudeEntry = () => claudeProject({ basic_memory: SERVER });

  const registered: [string, string, RegExp, () => void][] = [
    ['an OpenCode entry', 'opencode', /project scope/, () =>
      project('opencode.json', {
        mcp: { servers: { basic_memory: { type: 'remote', url: ENDPOINT } } },
      })],
    ['an Antigravity entry', 'antigravity', /project scope/, () =>
      project('.agents/mcp_config.json', {
        mcpServers: { basic_memory: { serverUrl: ENDPOINT } },
      })],
    ['a trusted Codex project entry', 'codex', /project scope/, () => {
      trusted();
      project('.codex/config.toml', CODEX_ENTRY);
    }],
    ['a Claude entry approved in user settings', 'claude', /project/, () => {
      claudeEntry();
      approve('~/.claude/settings.json');
    }],
    ['a Claude entry approved locally and trusted', 'claude', /project/, () => {
      claudeEntry();
      approve('.claude/settings.local.json');
      claudeUser({ hasTrustDialogAccepted: true });
    }],
    ['a Claude entry approved by a commit and trusted', 'claude', /project/, () => {
      claudeEntry();
      approve('.claude/settings.json');
      claudeUser({ hasTrustDialogAccepted: true });
    }],
    ['the strongest Claude scope', 'claude', /`basic_memory` in checkout-local/, () => {
      claudeProject({ 'basic-memory': SERVER });
      claudeUser({ mcpServers: { basic_memory: SERVER } });
    }],
    ['the other spelling', 'claude', /`basic-memory` in user scope/, () =>
      claudeUser({}, { 'basic-memory': SERVER })],
  ];
  for (const [name, id, reason, arrange] of registered) {
    test(`${name} is registered`, () => {
      memory('enabled');
      arrange();
      const found = row(build(), id);
      assert.equal(found.status, 'registered', found.reason);
      assert.match(found.reason, reason);
    });
  }

  // [case, harness, reason, whether it counts as a finding, fixture]
  const ignored: [string, string, RegExp, boolean, () => void][] = [
    ['a disabled Codex entry', 'codex', /is disabled/, true, () =>
      user('.codex/config.toml', `${CODEX_ENTRY}enabled = false\n`)],
    ['an untrusted Codex project entry', 'codex', /trusts this/, true, () =>
      project('.codex/config.toml', CODEX_ENTRY)],
    ['a Codex entry in two files', 'codex', /which applies/, false, () => {
      user('.codex/config.toml', CODEX_ENTRY);
      project('.codex/config.toml', CODEX_ENTRY);
    }],
    ['an unapproved Claude entry', 'claude', /no recorded approval/, true,
      claudeEntry],
    ['a rejected Claude entry', 'claude', /disabledMcpjsonServers/, true, () => {
      claudeEntry();
      project('.claude/settings.local.json', {
        disabledMcpjsonServers: ['basic_memory'],
      });
    }],
    ['a local approval without trust', 'claude', /trusts this/, true, () => {
      claudeEntry();
      approve('.claude/settings.local.json');
    }],
    ['a committed approval without trust', 'claude', /trusts this/, true, () => {
      claudeEntry();
      approve('.claude/settings.json');
    }],
    ['an unreadable approval', 'claude', /could not be read/, true, () => {
      claudeEntry();
      project('.claude/settings.json', '{broken');
    }],
    ['a user entry switched off with /mcp', 'claude', /switched off/, true, () =>
      claudeUser(
        { disabledMcpServers: ['basic_memory'] },
        { basic_memory: SERVER },
      )],
    ['an approved entry switched off with /mcp', 'claude', /switched off/, true,
      () => {
        claudeEntry();
        approve('~/.claude/settings.json');
        claudeUser({ disabledMcpServers: ['basic_memory'] });
      }],
    ['a malformed Claude entry', 'claude', /unexpected shape/, true, () =>
      claudeProject({ basic_memory: { type: 'http' } })],
    ['an approved entry behind a malformed one', 'claude', /unexpected/, true,
      () => {
        claudeEntry();
        approve('~/.claude/settings.json');
        claudeUser({ mcpServers: { basic_memory: { type: 'other' } } });
      }],
  ];
  for (const [name, id, reason, counts, arrange] of ignored) {
    test(`${name} is unknown`, () => {
      memory('enabled');
      arrange();
      project('.agents/mcp-requirements.json', { version: 1, services: [] });
      const advisory = build();
      assert.equal(row(advisory, id).status, 'unknown');
      assert.match(row(advisory, id).reason, reason);
      assert.equal(advisory.finding_count, counts ? 1 : 0, text(advisory));
      assert.equal(advisory.unknown_count, 1);
    });
  }

  test('CLAUDE_CONFIG_DIR leaves a Claude entry unknown', () => {
    memory('enabled');
    claudeUser({}, { basic_memory: SERVER });
    const claude = row(
      build({ CLAUDE_CONFIG_DIR: join(temp, 'other') }),
      'claude',
    );
    assert.equal(claude.status, 'unknown');
    assert.match(claude.reason, /CLAUDE_CONFIG_DIR/);
  });

  test('an unusable ~/.claude.json affects only the Claude row', () => {
    memory('enabled');
    claudeEntry();
    user('.claude.json', '');
    project('.agents/mcp_config.json', {
      mcpServers: { basic_memory: { serverUrl: ENDPOINT } },
    });
    const advisory = build();
    assert.match(row(advisory, 'claude').reason, /could not be read/);
    assert.equal(row(advisory, 'antigravity').status, 'registered');
    assert.match(advisory.manifest.notice ?? '', /configure-mcp/);
  });

  test('a linked worktree reads the main checkout record', () => {
    const git = (...args: string[]) =>
      assert.equal(spawnSync('git', ['-C', root, ...args]).status, 0);
    git('-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit',
      '--allow-empty', '-qm', 'base');
    git('worktree', 'add', '-q', join(temp, 'linked'));
    claudeUser(
      { disabledMcpServers: ['basic_memory'] },
      { basic_memory: SERVER },
    );
    root = join(temp, 'linked');
    memory('enabled');
    const claude = row(build(), 'claude');
    assert.equal(claude.status, 'unknown');
    assert.match(claude.reason, /switched off/);
  });

  test('an entry in one T3 instance does not register Antigravity', () => {
    memory('enabled');
    project('.agents/mcp_config.json', { mcpServers: {} });
    user('.t3/userdata/providers/antigravity/private-one/config/mcp_config.json', {
      mcpServers: { basic_memory: { serverUrl: ENDPOINT } },
    });
    const advisory = build();
    assert.equal(row(advisory, 'antigravity').status, 'unknown');
    assert.match(row(advisory, 'antigravity').reason, /only a T3 instance/);
    assert.ok(!JSON.stringify(advisory).includes('private-one'));
  });

  test('an unsupported platform is reported inside the section', () => {
    const advisory = buildMcpAdvisory({ root, home, env: {}, platform: 'win32' });
    assert.equal(advisory.state, 'incomplete');
    assert.equal(advisory.finding_count, 1);
    assert.match(text(advisory), /platform is not supported/);
  });

  test('the update procedure presents the findings, even when there are none', () => {
    const skill = '../.agents/skills/update-agent-workflows';
    const read = (path: string) =>
      readFileSync(new URL(`${skill}/${path}`, import.meta.url), 'utf8');
    assert.match(read('SKILL.md'), /MCP findings\][^]*even when there are none/);
    assert.match(
      read('references/update-procedure.md'),
      /Present the MCP findings to the owner/,
    );
  });
});
