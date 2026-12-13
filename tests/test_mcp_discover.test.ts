/**
 * MCP discovery contract tests (issue #9): read-only project/user inventory,
 * scope ownership and shadowing, redaction, unknown-inspection reporting, the
 * generated machine descriptor and the narrow `mcp_configure` CLI wiring.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv';
import {
  DISCOVERY_REPORT_KIND,
  DISCOVERY_REPORT_VERSION,
  discoverMcpRegistrations,
  endpointReport,
  formatDiscoverySummary,
  redactedEndpointScheme,
  redactedEndpointUrl,
  redactCommandToken,
  type McpDiscoveryReport,
  type RegistrationReport,
} from '../scripts/mcp_discover.ts';
import { validateT3Inventory } from '../scripts/mcp_t3.ts';

const TESTS = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(TESTS);
const SCHEMA = join(REPO, 'docs', 'mcp-discovery.schema.json');
const BIN = join(REPO, 'bin', 'agent-workflows.ts');
const MCP_CONFIGURE = join(REPO, 'scripts', 'mcp_configure.ts');
const MCP_PROJECT = join(REPO, 'tests', 'fixtures', 'mcp-configure', 'project');
const SECRET = 'SECRET_VALUE_DO_NOT_EMIT';
const PRIVATE_HOST = 'secret-nas.local';

const validator: ValidateFunction = new Ajv2020().compile(
  JSON.parse(readFileSync(SCHEMA, 'utf8')),
);

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

interface Fixture {
  base: string;
  root: string;
  home: string;
  xdg: string;
  pathDir: string;
  env: Record<string, string>;
}

function makeFixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), 'mcp-discover-'));
  tempDirs.push(base);
  const root = join(base, 'project');
  const home = join(base, 'home');
  const xdg = join(base, 'xdg');
  const pathDir = join(base, 'bin');
  for (const dir of [root, home, xdg, pathDir]) {
    mkdirSync(dir, { recursive: true });
  }
  return {
    base,
    root,
    home,
    xdg,
    pathDir,
    env: {
      HOME: home,
      XDG_CONFIG_HOME: xdg,
      PATH: pathDir,
      PRESENT_TOKEN: 'present-value-never-emitted',
    },
  };
}

function writeText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function writeExecutable(path: string): void {
  writeText(path, '#!/bin/sh\nexit 0\n');
  chmodSync(path, 0o755);
}

function populateInventoryFixture(fixture: Fixture): void {
  writeExecutable(join(fixture.pathDir, 'fake-tool'));
  writeText(
    join(fixture.root, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        shared: {
          type: 'http',
          url: 'https://claude.example.test/mcp',
          headers: { Authorization: 'Bearer ${PRESENT_TOKEN}' },
        },
        claude_stdio: {
          command: 'fake-tool',
          args: ['--secret', SECRET],
          env: { PASSED_VALUE: '${PRESENT_TOKEN}' },
        },
      },
    }),
  );
  writeText(
    join(fixture.root, '.codex', 'config.toml'),
    '[mcp_servers.shared]\n' +
      'url = "https://codex.example.test/mcp"\n' +
      'bearer_token_env_var = "PRESENT_TOKEN"\n\n' +
      '[mcp_servers.codex_stdio]\n' +
      'command = "fake-tool"\n' +
      'args = ["--stdio"]\n' +
      'env_vars = ["PRESENT_TOKEN", "MISSING_TOKEN"]\n',
  );
  writeText(
    join(fixture.root, 'opencode.json'),
    JSON.stringify({
      mcp: {
        servers: {
          shared: {
            type: 'remote',
            url: 'https://opencode.example.test/mcp',
            headers: { Authorization: 'Bearer {env:PRESENT_TOKEN}' },
          },
          open_stdio: {
            type: 'local',
            command: ['fake-tool'],
            environment: { PASS_THROUGH: '{env:MISSING_TOKEN}' },
          },
        },
      },
    }),
  );
  writeText(
    join(fixture.root, '.agents', 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        shared: { serverUrl: 'https://antigravity.example.test/mcp' },
        agy_stdio: {
          command: 'fake-tool',
          args: ['--literal', SECRET],
          env: { LITERAL_SECRET: SECRET },
        },
      },
    }),
  );
  writeText(
    join(fixture.home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        shared: {
          type: 'http',
          url: 'https://claude-user.example.test/mcp',
        },
      },
      projects: {
        [fixture.root]: {
          mcpServers: {
            shared: {
              type: 'http',
              url:
                `https://user:${SECRET}@${PRIVATE_HOST}/private` +
                `?token=${SECRET}#fragment`,
              headers: { Authorization: `Bearer ${SECRET}` },
            },
            claude_checkout_only: {
              command: 'missing-tool',
              args: ['--stdio'],
            },
          },
        },
      },
    }),
  );
  writeText(
    join(fixture.home, '.codex', 'config.toml'),
    '[mcp_servers.shared]\nurl = "https://codex-user.example.test/mcp"\n',
  );
  writeText(
    join(fixture.xdg, 'opencode', 'opencode.json'),
    JSON.stringify({
      mcp: {
        servers: {
          shared: {
            type: 'remote',
            url: 'https://opencode-user.example.test/mcp',
          },
        },
      },
    }),
  );
  writeText(
    join(fixture.home, '.gemini', 'antigravity', 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        shared: { serverUrl: 'https://antigravity-user.example.test/mcp' },
      },
    }),
  );
  writeText(
    join(
      fixture.home,
      '.t3',
      'userdata',
      'providers',
      'antigravity',
      'instancehash',
      'config',
      'mcp_config.json',
    ),
    JSON.stringify({
      mcpServers: {
        agy_t3: { command: 'fake-tool' },
      },
    }),
  );
}

function discover(fixture: Fixture): McpDiscoveryReport {
  return discoverMcpRegistrations({
    root: fixture.root,
    env: fixture.env,
    home: fixture.home,
  });
}

function registration(
  report: McpDiscoveryReport,
  client: string,
  scope: string,
  name: string,
): RegistrationReport {
  const entry = report.registrations.find(
    (candidate) =>
      candidate.client === client &&
      candidate.scope === scope &&
      candidate.name === name,
  );
  assert.ok(entry, `missing ${client}/${scope}/${name}`);
  return entry;
}

function treeSnapshot(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const path = join(dir, entry.name);
      const rel = relative(root, path);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        out.set(
          rel,
          `${statSync(path).mode.toString(8)}:${readFileSync(path).toString('base64')}`,
        );
      } else if (entry.isSymbolicLink()) {
        out.set(rel, 'symlink');
      }
    }
  };
  walk(root);
  return out;
}

function validateReport(report: McpDiscoveryReport): void {
  assert.equal(
    validator(report),
    true,
    JSON.stringify(validator.errors, null, 2),
  );
}

test('inventory covers every supported client, scopes, ownership and shadowing', () => {
  const fixture = makeFixture();
  populateInventoryFixture(fixture);
  const report = discover(fixture);
  validateReport(report);
  assert.equal(report.kind, DISCOVERY_REPORT_KIND);
  assert.equal(report.version, DISCOVERY_REPORT_VERSION);
  assert.deepEqual(report.clients, [
    'claude',
    'codex',
    'opencode',
    'antigravity',
  ]);

  for (const client of ['claude', 'codex', 'opencode', 'antigravity']) {
    registration(report, client, 'project', 'shared');
    registration(report, client, 'user', 'shared');
  }
  const local = registration(report, 'claude', 'checkout-local', 'shared');
  const project = registration(report, 'claude', 'project', 'shared');
  const user = registration(report, 'claude', 'user', 'shared');
  assert.equal(local.shadowing.state, 'effective');
  assert.equal(local.shadowed, false);
  assert.equal(project.shadowing.state, 'shadowed');
  assert.equal(project.shadowed, true);
  assert.equal(user.shadowing.state, 'shadowed');
  assert.deepEqual(local.shadowing.group, ['checkout-local', 'project', 'user']);

  const localSource = report.sources.find((source) => source.id === local.source);
  assert.ok(localSource);
  assert.equal(localSource.storage, 'user');
  assert.equal(localSource.checkout_specific, true);
  assert.equal(localSource.section, 'projects[<checkout>]');
  const projectSource = report.sources.find((source) => source.id === project.source);
  assert.ok(projectSource);
  assert.equal(projectSource.storage, 'checkout');
  assert.equal(projectSource.checkout_specific, true);

  const stdio = registration(report, 'claude', 'project', 'claude_stdio');
  assert.equal(stdio.command?.name, 'fake-tool');
  assert.equal(stdio.command?.resolution, 'resolved');
  assert.equal(stdio.command?.args, 2);
  assert.deepEqual(stdio.env_refs, [{ name: 'PRESENT_TOKEN', present: true }]);
  const missing = registration(report, 'opencode', 'project', 'open_stdio');
  assert.deepEqual(missing.env_refs, [{ name: 'MISSING_TOKEN', present: false }]);
  const codex = registration(report, 'codex', 'project', 'codex_stdio');
  assert.deepEqual(codex.credential_names, [
    { name: 'MISSING_TOKEN', present: false },
    { name: 'PRESENT_TOKEN', present: true },
  ]);
  const missingTool = registration(
    report,
    'claude',
    'checkout-local',
    'claude_checkout_only',
  );
  assert.equal(missingTool.command?.resolution, 'missing');

  registration(report, 'antigravity', 'user', 'agy_t3');
  const t3Source = report.sources.find((source) =>
    source.path.includes('<instance>'),
  );
  assert.ok(t3Source, 'T3 instance source path is redacted');

  assert.ok(report.machine.env.includes('PRESENT_TOKEN'));
  assert.ok(report.machine.executables.includes('fake-tool'));
  assert.ok(Object.values(report.machine.local_config_refs).some((ref) =>
    (ref as { registration: string }).registration === 'shared',
  ));
  assert.deepEqual(report.machine.registrations, {});
});

test('secret values and private endpoint material never appear in JSON or summary', () => {
  const fixture = makeFixture();
  populateInventoryFixture(fixture);
  const report = discover(fixture);
  validateReport(report);
  const serialized = JSON.stringify(report);
  const summary = formatDiscoverySummary(report);
  for (const text of [serialized, summary]) {
    assert.ok(!text.includes(SECRET), 'secret value leaked');
    assert.ok(!text.includes(PRIVATE_HOST), 'private hostname leaked');
    assert.ok(!text.includes('token='), 'query material leaked');
    assert.ok(!text.includes('user:'), 'userinfo material leaked');
  }
  const local = registration(report, 'claude', 'checkout-local', 'shared');
  assert.equal(local.endpoint?.host, null);
  assert.equal(local.endpoint?.host_class, 'private');
  assert.equal(local.endpoint?.host_redacted, true);
  assert.equal(local.endpoint?.userinfo_redacted, true);
  assert.equal(local.endpoint?.query_redacted, true);
  assert.equal(local.endpoint?.fragment_redacted, true);
  const publicEntry = registration(report, 'claude', 'project', 'shared');
  assert.equal(publicEntry.endpoint?.host, null);
  assert.equal(publicEntry.endpoint?.host_class, 'public');
  assert.ok(summary.includes('<redacted-host>'));
  assert.ok(summary.includes('literal env/header values'));
});

test('endpointReport and redactedEndpointUrl expose the shared rendering contract', () => {
  assert.equal(redactedEndpointUrl(null), null);
  assert.equal(
    redactedEndpointUrl(endpointReport('https://secret-nas.local:8443/mcp')),
    'https://<redacted-host>:8443',
  );
  assert.equal(
    redactedEndpointUrl(endpointReport('ftp://secret-nas.local/mcp')),
    '<redacted-url>',
  );
  const named = endpointReport('https://docs.example.test/mcp');
  if (named === null) assert.fail('expected a valid endpoint report');
  assert.equal(
    redactedEndpointUrl({ ...named, host: 'docs.example.test', host_redacted: false }),
    'https://docs.example.test',
  );
});

test('redactedEndpointScheme names only real allowlisted URL schemes', () => {
  for (const [endpoint, scheme] of [
    ['ref-host.example.test:8443/mcp', 'ref-host.example.test'],
    ['ftp:8443/mcp', 'ftp'],
    ['custom://host/mcp', 'custom'],
    ['custom-private://host/mcp', 'custom-private'],
    ['//host/mcp', ''],
  ] as const) {
    assert.equal(redactedEndpointScheme(endpoint, scheme), '<redacted>');
  }
  assert.equal(redactedEndpointScheme('ws://host.example.test/mcp', 'ws'), "'ws'");
  assert.equal(redactedEndpointScheme('ftp://host.example.test/mcp', 'ftp'), "'ftp'");
});

test('redactCommandToken allows simple executable names and redacts host-like or compound tokens', () => {
  for (const safe of [
    'lint-mcp',
    'npx',
    'node',
    'secret-runner',
    'private-tool',
    'python3.12',
    'node.exe',
    'run.sh',
    '2to3',
  ]) {
    assert.equal(redactCommandToken(safe), safe);
  }
  for (const unsafe of [
    '127.0.0.1',
    'priv-host.example.test',
    'memory.local',
    'host.ts.net',
    'mcp-proxy --host priv-host.example.test',
    'https://priv-host.example.test/mcp',
    '/opt/private/bin/tool',
    'bin/tool',
    '~/tool',
    '-flag',
    '.hidden',
  ]) {
    assert.equal(redactCommandToken(unsafe), '<redacted-command>');
  }
  assert.equal(redactCommandToken(''), null);
  assert.equal(redactCommandToken(null), null);
  assert.equal(redactCommandToken(['lint-mcp']), null);
});

test('launch strings, absolute command directories and special IPs are redacted', () => {
  const fixture = makeFixture();
  const absolute = join(fixture.home, SECRET, 'launcher');
  writeExecutable(absolute);
  const addresses = [
    '100.101.102.103',
    '[::ffff:192.168.1.5]',
    '0.0.0.0',
    '0xc0a80105',
    '[::]',
  ];
  writeText(join(fixture.root, '.mcp.json'), JSON.stringify({ mcpServers: {
    shell: { command: `API_KEY=${SECRET} npx srv` },
    absolute: { command: absolute },
    ...Object.fromEntries(addresses.map((host, index) => [
      `remote${index}`, { type: 'http', url: `http://${host}/mcp` },
    ])),
  } }));
  writeText(join(fixture.home, '.claude.json'), '[]');
  const report = discover(fixture);
  validateReport(report);
  const shell = registration(report, 'claude', 'project', 'shell').command;
  assert.equal(shell?.resolution, 'unknown-inspection');
  assert.equal(shell?.name, '<redacted-command>');
  const command = registration(report, 'claude', 'project', 'absolute').command;
  assert.equal(command?.name, 'launcher');
  assert.equal(command?.path, '~/.../launcher');
  assert.equal(report.sources.find((source) => source.path === '~/.claude.json' &&
    source.scope === 'user')?.inspection, 'unknown-inspection');
  for (const [index] of addresses.entries()) {
    const endpoint = registration(report, 'claude', 'project', `remote${index}`).endpoint;
    assert.equal(endpoint?.host_class, 'private');
    assert.equal(endpoint?.host, null);
  }
  for (const output of [JSON.stringify(report), formatDiscoverySummary(report)]) {
    for (const value of [SECRET, ...addresses]) assert.ok(!output.includes(value));
  }
});

test('unparseable configuration is unknown-inspection, never missing', () => {
  const fixture = makeFixture();
  writeText(join(fixture.root, '.mcp.json'), '{not json');
  writeText(join(fixture.home, '.codex', 'config.toml'), '[broken');
  const report = discover(fixture);
  validateReport(report);
  const badSources = report.sources.filter(
    (source) => source.inspection === 'unknown-inspection',
  );
  assert.ok(
    badSources.some((source) => source.client === 'claude' && source.scope === 'project'),
  );
  assert.ok(
    badSources.some((source) => source.client === 'codex' && source.scope === 'user'),
  );
  assert.equal(
    report.registrations.some(
      (entry) => entry.client === 'claude' || entry.client === 'codex',
    ),
    false,
  );
  assert.ok(formatDiscoverySummary(report).includes('unknown-inspection'));
});

test('empty or whitespace-only JSON client files inspect as zero registrations', () => {
  const cases: {
    client: string;
    scope: string;
    path: (fixture: Fixture) => string;
    display: string;
  }[] = [
    {
      client: 'claude',
      scope: 'project',
      path: (fixture) => join(fixture.root, '.mcp.json'),
      display: '.mcp.json',
    },
    {
      client: 'claude',
      scope: 'user',
      path: (fixture) => join(fixture.home, '.claude.json'),
      display: '~/.claude.json',
    },
    {
      client: 'opencode',
      scope: 'project',
      path: (fixture) => join(fixture.root, 'opencode.json'),
      display: 'opencode.json',
    },
    {
      client: 'opencode',
      scope: 'project',
      path: (fixture) => join(fixture.root, 'opencode.jsonc'),
      display: 'opencode.jsonc',
    },
    {
      client: 'opencode',
      scope: 'project',
      path: (fixture) => join(fixture.root, '.opencode', 'opencode.json'),
      display: '.opencode/opencode.json',
    },
    {
      client: 'opencode',
      scope: 'project',
      path: (fixture) => join(fixture.root, '.opencode', 'opencode.jsonc'),
      display: '.opencode/opencode.jsonc',
    },
    {
      client: 'opencode',
      scope: 'user',
      path: (fixture) => join(fixture.xdg, 'opencode', 'opencode.json'),
      display: '$XDG_CONFIG_HOME/opencode/opencode.json',
    },
    {
      client: 'opencode',
      scope: 'user',
      path: (fixture) => join(fixture.xdg, 'opencode', 'opencode.jsonc'),
      display: '$XDG_CONFIG_HOME/opencode/opencode.jsonc',
    },
    {
      client: 'antigravity',
      scope: 'project',
      path: (fixture) => join(fixture.root, '.agents', 'mcp_config.json'),
      display: '.agents/mcp_config.json',
    },
    {
      client: 'antigravity',
      scope: 'user',
      path: (fixture) => join(
        fixture.home,
        '.gemini',
        'antigravity',
        'mcp_config.json',
      ),
      display: '~/.gemini/antigravity/mcp_config.json',
    },
    {
      client: 'antigravity',
      scope: 'user',
      path: (fixture) => join(
        fixture.home,
        '.t3',
        'userdata',
        'providers',
        'antigravity',
        'instancehash',
        'config',
        'mcp_config.json',
      ),
      display:
        '~/.t3/userdata/providers/antigravity/<instance>/config/mcp_config.json',
    },
  ];
  for (const testCase of cases) {
    const fixture = makeFixture();
    writeText(testCase.path(fixture), ' \t\n');
    const report = discover(fixture);
    validateReport(report);
    const source = report.sources.find(
      (candidate) =>
        candidate.client === testCase.client &&
        candidate.scope === testCase.scope &&
        candidate.path === testCase.display,
    );
    assert.ok(source, `missing ${testCase.client}/${testCase.display}`);
    assert.equal(source.inspection, 'ok');
    assert.ok(
      source.diagnostics.includes(
        'configuration file is empty; treating it as zero registrations',
      ),
    );
    assert.equal(
      report.registrations.some((entry) => entry.client === testCase.client),
      false,
      `${testCase.client}/${testCase.display} produced a registration`,
    );
  }
});

test('empty Codex TOML project and user files keep inspecting as zero registrations', () => {
  for (const testCase of [
    {
      scope: 'project',
      path: (fixture: Fixture) => join(fixture.root, '.codex', 'config.toml'),
      display: '.codex/config.toml',
    },
    {
      scope: 'user',
      path: (fixture: Fixture) => join(fixture.home, '.codex', 'config.toml'),
      display: '~/.codex/config.toml',
    },
  ]) {
    const fixture = makeFixture();
    writeText(testCase.path(fixture), '');
    const report = discover(fixture);
    validateReport(report);
    const source = report.sources.find(
      (candidate) =>
        candidate.client === 'codex' &&
        candidate.scope === testCase.scope &&
        candidate.path === testCase.display,
    );
    assert.ok(source, `missing codex/${testCase.display}`);
    assert.equal(source.inspection, 'ok');
    assert.deepEqual(source.diagnostics, []);
    assert.equal(
      report.registrations.some((entry) => entry.client === 'codex'),
      false,
    );
  }
});

test('a BOM alone or a comments-only JSONC file is not treated as empty', () => {
  const bomFixture = makeFixture();
  writeText(join(bomFixture.root, '.mcp.json'), '\ufeff');
  const bomReport = discover(bomFixture);
  validateReport(bomReport);
  const bomSource = bomReport.sources.find(
    (source) => source.client === 'claude' && source.scope === 'project',
  );
  assert.equal(bomSource?.inspection, 'unknown-inspection');

  const commentsFixture = makeFixture();
  writeText(
    join(commentsFixture.root, 'opencode.jsonc'),
    '// only a comment\n/* and a block comment */\n',
  );
  const commentsReport = discover(commentsFixture);
  validateReport(commentsReport);
  const commentsSource = commentsReport.sources.find(
    (source) => source.client === 'opencode' && source.scope === 'project',
  );
  assert.equal(commentsSource?.inspection, 'unknown-inspection');
});

test('unreadable files and truncated JSON stay unknown-inspection', () => {
  const cases: {
    name: string;
    create: (path: string) => void;
    diagnostic: string;
  }[] = [
    {
      name: 'permission-denied',
      create: (path) => {
        writeText(path, '{}');
        chmodSync(path, 0);
      },
      diagnostic: 'configuration could not be read',
    },
    {
      name: 'undecodable',
      create: (path) => {
        writeFileSync(path, Buffer.from([0xff]));
      },
      diagnostic: 'configuration could not be read',
    },
    {
      name: 'truncated',
      create: (path) => {
        writeText(path, '{"mcpServers":');
      },
      diagnostic: 'configuration could not be parsed',
    },
  ];
  for (const testCase of cases) {
    if (
      testCase.name === 'permission-denied' &&
      typeof process.geteuid === 'function' &&
      process.geteuid() === 0
    ) {
      continue;
    }
    const fixture = makeFixture();
    writeExecutable(join(fixture.pathDir, 'claude'));
    const config = join(fixture.root, '.mcp.json');
    testCase.create(config);
    const report = discover(fixture);
    validateReport(report);
    const source = report.sources.find(
      (candidate) =>
        candidate.client === 'claude' &&
        candidate.scope === 'project' &&
        candidate.path === '.mcp.json',
    );
    assert.ok(source, `missing source for ${testCase.name}`);
    assert.equal(source.inspection, 'unknown-inspection', testCase.name);
    assert.ok(
      source.diagnostics.some((diagnostic) =>
        diagnostic.startsWith(testCase.diagnostic),
      ),
      `${testCase.name}: ${source.diagnostics.join(', ')}`,
    );
    assert.equal(report.registrations.length, 0, testCase.name);
  }
});

test('dangling symlinks and directories at configuration paths are not sources', () => {
  for (const create of [
    (path: string) => symlinkSync(join(dirname(path), 'missing-target'), path),
    (path: string) => mkdirSync(path, { recursive: true }),
  ]) {
    const fixture = makeFixture();
    writeExecutable(join(fixture.pathDir, 'claude'));
    create(join(fixture.root, '.mcp.json'));
    const report = discover(fixture);
    validateReport(report);
    assert.deepEqual(report.sources, []);
    assert.deepEqual(validateT3Inventory(report).unreliable, []);
  }
});

test('T3 inventory diagnostics name every path discovery can emit', () => {
  // A path missing from the T3 allowlist would degrade to "untrusted path".
  const projectFiles = [
    '.mcp.json',
    '.codex/config.toml',
    'opencode.json',
    'opencode.jsonc',
    '.opencode/opencode.json',
    '.opencode/opencode.jsonc',
    '.agents/mcp_config.json',
  ];
  const antigravityInstance = (name: string) =>
    `.t3/userdata/providers/antigravity/${name}/config/mcp_config.json`;
  const homeFiles = [
    '.claude.json',
    '.codex/config.toml',
    '.config/opencode/opencode.json',
    '.config/opencode/opencode.jsonc',
    '.gemini/antigravity/mcp_config.json',
    antigravityInstance('one'),
    antigravityInstance('two'),
  ];
  const overrideFiles = [
    '.claude.json',
    'config.toml',
    'opencode/opencode.json',
    'opencode/opencode.jsonc',
    'custom.json',
  ];
  const seen = new Set<string>();
  for (const overrides of [false, true]) {
    const fixture = makeFixture();
    delete fixture.env.XDG_CONFIG_HOME;
    for (const path of projectFiles) writeText(join(fixture.root, path), '{bad');
    for (const path of homeFiles) writeText(join(fixture.home, path), '{bad');
    if (overrides) {
      const custom = join(fixture.base, 'custom');
      for (const path of overrideFiles) writeText(join(custom, path), '{bad');
      Object.assign(fixture.env, {
        CLAUDE_CONFIG_DIR: custom,
        CODEX_HOME: custom,
        XDG_CONFIG_HOME: custom,
        OPENCODE_CONFIG: join(custom, 'custom.json'),
      });
    }
    const report = discover(fixture);
    validateReport(report);
    assert.deepEqual(
      validateT3Inventory(report).unreliable,
      report.sources.map(
        (source) =>
          `inventory ${source.client} ${source.scope} source at ${source.path} ` +
          'is unreadable or unknown-inspection',
      ),
    );
    for (const source of report.sources) seen.add(source.path);
  }
  for (const path of [
    ...projectFiles,
    '~/.claude.json',
    '$CLAUDE_CONFIG_DIR/.claude.json',
    '~/.codex/config.toml',
    '$CODEX_HOME/config.toml',
    '~/.config/opencode/opencode.json',
    '~/.config/opencode/opencode.jsonc',
    '$XDG_CONFIG_HOME/opencode/opencode.json',
    '$XDG_CONFIG_HOME/opencode/opencode.jsonc',
    '$OPENCODE_CONFIG',
    '~/.gemini/antigravity/mcp_config.json',
    '~/.t3/userdata/providers/antigravity/<instance-1>/config/mcp_config.json',
    '~/.t3/userdata/providers/antigravity/<instance-2>/config/mcp_config.json',
  ]) {
    assert.ok(seen.has(path), `fixture did not cover ${path}`);
  }
});

test('discovery changes no files in fixture project or fake home', () => {
  const fixture = makeFixture();
  populateInventoryFixture(fixture);
  const beforeRoot = treeSnapshot(fixture.root);
  const beforeHome = treeSnapshot(fixture.home);
  const beforeXdg = treeSnapshot(fixture.xdg);
  const beforeBin = treeSnapshot(fixture.pathDir);
  const report = discover(fixture);
  validateReport(report);
  assert.ok(report.registrations.length > 0);
  assert.deepEqual(treeSnapshot(fixture.root), beforeRoot);
  assert.deepEqual(treeSnapshot(fixture.home), beforeHome);
  assert.deepEqual(treeSnapshot(fixture.xdg), beforeXdg);
  assert.deepEqual(treeSnapshot(fixture.pathDir), beforeBin);
});

function spawnJson(
  args: string[],
  fixture: Fixture,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    env: fixture.env,
  });
  return {
    status: result.status,
    stdout: result.stdout as string,
    stderr: result.stderr as string,
  };
}

test('mcp_configure discover CLI emits json, summary and machine formats read-only', () => {
  const fixture = makeFixture();
  populateInventoryFixture(fixture);
  const beforeRoot = treeSnapshot(fixture.root);
  const beforeHome = treeSnapshot(fixture.home);
  const json = spawnJson(
    [BIN, 'mcp_configure', 'discover', '--root', fixture.root, '--format', 'json'],
    fixture,
  );
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout) as McpDiscoveryReport;
  validateReport(report);
  assert.equal(report.kind, DISCOVERY_REPORT_KIND);
  assert.ok(!json.stdout.includes(SECRET));
  assert.ok(!json.stdout.includes(PRIVATE_HOST));

  const summary = spawnJson(
    [MCP_CONFIGURE, 'discover', '--root', fixture.root, '--format', 'summary'],
    fixture,
  );
  assert.equal(summary.status, 0, summary.stderr);
  assert.ok(summary.stdout.includes('MCP discovery report v1'));
  assert.ok(!summary.stdout.includes(SECRET));
  assert.ok(!summary.stdout.includes(PRIVATE_HOST));

  const machine = spawnJson(
    [BIN, 'mcp_configure', 'discover', '--root', fixture.root, '--format', 'machine'],
    fixture,
  );
  assert.equal(machine.status, 0, machine.stderr);
  assert.deepEqual(JSON.parse(machine.stdout), discover(fixture).machine);
  assert.deepEqual(treeSnapshot(fixture.root), beforeRoot);
  assert.deepEqual(treeSnapshot(fixture.home), beforeHome);
});

test('generated machine descriptor is accepted and equivalent to a hand-written one', () => {
  const fixture = makeFixture();
  cpSync(MCP_PROJECT, fixture.root, { recursive: true });
  writeExecutable(join(fixture.pathDir, 'lint-mcp'));
  fixture.env.TRACKER_API_TOKEN = SECRET;
  fixture.env.LINT_BACKEND_TOKEN = SECRET;
  writeText(join(fixture.home, '.claude.json'), JSON.stringify({ mcpServers: {
    privateMemory: { type: 'http', url: `https://${PRIVATE_HOST}/mcp` },
  } }));
  const generated = discover(fixture).machine;
  assert.ok(Object.values(generated.local_config_refs).some((reference) =>
    (reference as { registration: string }).registration === 'privateMemory',
  ));
  assert.ok(!JSON.stringify(generated).includes(PRIVATE_HOST));
  const handWritten = {
    env: ['TRACKER_API_TOKEN', 'LINT_BACKEND_TOKEN'],
    executables: ['lint-mcp'],
    local_config_refs: {
      'private-memory-registration': { client: 'claude', registration: 'privateMemory' },
    },
    name: 'discovered-machine',
  };
  const generatedFile = join(fixture.base, 'generated-machine.json');
  const handFile = join(fixture.base, 'hand-machine.json');
  const mappingFile = join(fixture.base, 'mapping.json');
  writeFileSync(generatedFile, `${JSON.stringify(generated)}\n`);
  writeFileSync(handFile, `${JSON.stringify(handWritten)}\n`);
  writeFileSync(mappingFile, '{}\n');

  const runCheck = (machineFile: string | null) =>
    spawnSync(
      process.execPath,
      [
        MCP_CONFIGURE,
        'check',
        '--root',
        fixture.root,
        '--clients',
        'claude,codex,opencode',
        '--mapping',
        mappingFile,
        ...(machineFile === null ? [] : ['--machine', machineFile]),
      ],
      { encoding: 'utf8', env: fixture.env },
    );
  const fromGenerated = runCheck(generatedFile);
  const fromHandWritten = runCheck(handFile);
  const fromEmbeddedInventory = runCheck(null);
  assert.equal(fromGenerated.status, 0, fromGenerated.stderr);
  assert.equal(fromHandWritten.status, 0, fromHandWritten.stderr);
  assert.equal(fromEmbeddedInventory.status, 0, fromEmbeddedInventory.stderr);
  assert.equal(fromGenerated.stdout, fromHandWritten.stdout);
  assert.equal(fromGenerated.stdout, fromEmbeddedInventory.stdout);
  assert.ok(!(fromGenerated.stdout as string).includes(SECRET));
});
