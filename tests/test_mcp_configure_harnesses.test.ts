import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as mc from '../scripts/mcp_configure.ts';

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(TESTS_DIR);
const SCRIPT = join(REPO, 'scripts', 'mcp_configure.ts');

const PRIVATE_HOST_SENTINEL = 'secret-private-host-99.internal.test';
const CREDENTIAL_SENTINEL = 'SUPER_SECRET_CREDENTIAL_VALUE_99';
const T3_INSTANCE_HASH = 'deadbeef99112233445566778899aabb';

interface IsolatedEnv {
  temp: string;
  root: string;
  home: string;
  xdg: string;
  bin: string;
  cleanup: () => void;
  installBin: (name: string) => void;
  runCli: (args: string[]) => { status: number | null; stdout: string; stderr: string };
}

function makeIsolatedEnv(): IsolatedEnv {
  const temp = mkdtempSync(join(tmpdir(), 'mcp-harnesses-'));
  const root = join(temp, 'project');
  const home = join(temp, 'home');
  const xdg = join(temp, 'xdg');
  const bin = join(temp, 'bin');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'guide.md'), '# MCP guidance\n');
  mkdirSync(home, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  mkdirSync(bin, { recursive: true });

  return {
    temp,
    root,
    home,
    xdg,
    bin,
    cleanup: () => rmSync(temp, { recursive: true, force: true }),
    installBin: (name: string) => {
      const target = join(bin, name);
      writeFileSync(target, '#!/bin/sh\nexit 0\n');
      chmodSync(target, 0o755);
    },
    runCli: (args: string[]) => {
      const res = spawnSync(process.execPath, [SCRIPT, ...args], {
        encoding: 'utf8',
        env: {
          HOME: home,
          XDG_CONFIG_HOME: xdg,
          PATH: bin,
          PRIVATE_NOTES_TOKEN: CREDENTIAL_SENTINEL,
          HELPER_TOKEN: CREDENTIAL_SENTINEL,
        },
      });
      return { status: res.status, stdout: res.stdout, stderr: res.stderr };
    },
  };
}

function writeJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
}

function docService() {
  return {
    id: 'docs',
    purpose: 'Public docs MCP',
    required: true,
    workflows: ['*'],
    guidance: ['docs/guide.md'],
    connection: {
      type: 'remote',
      url: 'https://docs.example.test/mcp',
    },
    verification: {
      description: 'Run one read-only search against docs.',
      read_only: true,
    },
  };
}

function oauthService() {
  return {
    id: 'oauth-api',
    purpose: 'OAuth API MCP',
    required: true,
    workflows: ['*'],
    guidance: ['docs/guide.md'],
    connection: {
      type: 'remote',
      url: 'https://oauth.example.test/mcp',
      auth: { mechanism: 'oauth' },
    },
    verification: {
      description: 'Run one read-only query against oauth-api.',
      read_only: true,
    },
  };
}

function stdioService() {
  return {
    id: 'local-helper',
    purpose: 'Stdio helper MCP',
    required: true,
    workflows: ['*'],
    guidance: ['docs/guide.md'],
    connection: {
      type: 'stdio',
      command_ref: 'HELPER_MCP_COMMAND',
    },
    credential_refs: ['HELPER_TOKEN'],
    verification: {
      description: 'List helper tools read-only.',
      read_only: true,
    },
  };
}

function harnessById(
  harnesses: Array<Record<string, unknown>>,
  id: string,
): Record<string, unknown> {
  const found = harnesses.find((h) => h['id'] === id);
  assert.ok(found, `expected harness ${id} in report`);
  return found;
}

function serviceById(
  harness: Record<string, unknown>,
  service: string,
): Record<string, unknown> {
  const services = harness['services'] as Array<Record<string, unknown>>;
  const found = services.find((s) => s['service'] === service);
  assert.ok(found, `expected service ${service} on harness ${String(harness['id'])}`);
  return found;
}

function assertAllUnverifiedAuthAndLive(harnesses: Array<Record<string, unknown>>): void {
  for (const h of harnesses) {
    assert.equal(h['signed_in'], 'unverified', `harness ${String(h['id'])} signed_in`);
    assert.equal(h['verified'], 'unverified', `harness ${String(h['id'])} verified`);
    const services = h['services'] as Array<Record<string, unknown>>;
    for (const s of services) {
      assert.equal(
        s['signed_in'],
        'unverified',
        `service ${String(s['service'])} on ${String(h['id'])} signed_in`,
      );
      assert.equal(
        s['verified'],
        'unverified',
        `service ${String(s['service'])} on ${String(h['id'])} verified`,
      );
    }
  }
}

function assertNoT3Noise(text: string): void {
  assert.equal(/\bt3\b/i.test(text), false, `unexpected T3 mention in output:\n${text}`);
  assert.equal(text.includes('t3_personal'), false, 'unexpected t3_personal key');
  assert.equal(text.includes('.t3'), false, 'unexpected .t3 path');
}

function assertRedacted(
  text: string,
  env: IsolatedEnv,
  options: { allowRoot?: boolean } = {},
): void {
  assert.equal(text.includes(PRIVATE_HOST_SENTINEL), false, 'leaked private host');
  assert.equal(text.includes(CREDENTIAL_SENTINEL), false, 'leaked credential');
  assert.equal(text.includes(env.home), false, 'leaked HOME path');
  assert.equal(text.includes(env.xdg), false, 'leaked XDG path');
  assert.equal(text.includes(env.bin), false, 'leaked PATH bin dir');
  if (!options.allowRoot) {
    assert.equal(text.includes(env.root), false, 'leaked root path');
  }
}

test('all 4 supported harnesses + unsupported (devin, cursor) without T3: check separates states and redacts', () => {
  const env = makeIsolatedEnv();
  try {
    for (const cmd of ['claude', 'codex', 'opencode', 'agy', 'devin', 'cursor', 'helper-mcp']) {
      env.installBin(cmd);
    }
    writeJson(join(env.root, '.agents', 'mcp-requirements.json'), {
      version: 1,
      services: [docService(), oauthService(), stdioService()],
    });

    // Claude: all 3 registered and confirmed (satisfied + auth-unverified -> rollup 'yes')
    writeJson(join(env.root, '.mcp.json'), {
      mcpServers: {
        docs: { type: 'http', url: 'https://docs.example.test/mcp' },
        'oauth-api': { type: 'http', url: 'https://oauth.example.test/mcp' },
        'local-helper': {
          command: 'helper-mcp',
          args: ['--stdio'],
          env: { HELPER_TOKEN: '${HELPER_TOKEN}' },
        },
      },
    });
    // Codex: unconfirmed candidate for docs ('unverified'), missing others ('no') -> rollup 'unverified'
    mkdirSync(join(env.root, '.codex'), { recursive: true });
    writeFileSync(
      join(env.root, '.codex', 'config.toml'),
      [
        '[mcp_servers.docs_alias]',
        'url = "https://docs.example.test/mcp"',
        '',
        '[mcp_servers.private_unmapped]',
        `url = "https://${PRIVATE_HOST_SENTINEL}/mcp?token=${CREDENTIAL_SENTINEL}"`,
        '',
      ].join('\n'),
    );
    // OpenCode: empty config -> all 3 missing ('no') -> rollup 'no'
    writeJson(join(env.root, 'opencode.json'), { mcp: { servers: {} } });
    // Antigravity: docs disabled (conflict -> 'unverified'), local-helper confirmed (auth-unverified -> 'yes'), oauth missing ('no')
    writeJson(join(env.root, '.agents', 'mcp_config.json'), {
      mcpServers: {
        docs: { serverUrl: 'https://docs.example.test/mcp', disabled: true },
        'local-helper': { command: 'helper-mcp', args: ['--stdio'] },
      },
    });

    const mappingFile = join(env.temp, 'mapping.json');
    const machineFile = join(env.temp, 'machine.json');
    writeJson(mappingFile, {
      docs: { claude: 'docs', antigravity: 'docs' },
      'oauth-api': { claude: 'oauth-api' },
      'local-helper': { claude: 'local-helper', antigravity: 'local-helper' },
    });
    writeJson(machineFile, {
      name: 'dev-box',
      env: ['HELPER_TOKEN'],
      executables: ['helper-mcp'],
      local_config_refs: {
        HELPER_MCP_COMMAND: { command: ['helper-mcp', '--stdio'] },
      },
    });

    for (const extraArgs of [[], ['--clients', 'auto']]) {
      const res = env.runCli([
        'check',
        '--root',
        env.root,
        '--mapping',
        mappingFile,
        '--machine',
        machineFile,
        ...extraArgs,
      ]);
      assert.equal(res.status, 0, res.stderr);
      assertNoT3Noise(res.stdout);
      assertNoT3Noise(res.stderr);
      assertRedacted(res.stdout, env);

      const report = JSON.parse(res.stdout) as Record<string, unknown>;
      assert.equal((report['manifest'] as Record<string, unknown>)['present'], true);
      assert.equal('t3_personal' in report, false);
      assert.deepEqual(Object.keys(report['clients'] as Record<string, unknown>), [
        'claude',
        'codex',
        'opencode',
        'antigravity',
      ]);

      const harnesses = report['harnesses'] as Array<Record<string, unknown>>;
      assertAllUnverifiedAuthAndLive(harnesses);

      const claude = harnessById(harnesses, 'claude');
      assert.equal(claude['status'], 'included');
      assert.equal(claude['reason'], null);
      assert.equal(claude['registered'], 'yes');
      assert.equal(serviceById(claude, 'docs')['registered'], 'yes');
      assert.equal(serviceById(claude, 'oauth-api')['registered'], 'yes');
      assert.equal(serviceById(claude, 'local-helper')['registered'], 'yes');

      const codex = harnessById(harnesses, 'codex');
      assert.equal(codex['status'], 'included');
      assert.equal(codex['registered'], 'unverified');
      assert.equal(serviceById(codex, 'docs')['registered'], 'unverified');
      assert.equal(serviceById(codex, 'oauth-api')['registered'], 'no');
      assert.equal(serviceById(codex, 'local-helper')['registered'], 'no');

      const opencode = harnessById(harnesses, 'opencode');
      assert.equal(opencode['status'], 'included');
      assert.equal(opencode['registered'], 'no');
      assert.equal(serviceById(opencode, 'docs')['registered'], 'no');
      assert.equal(serviceById(opencode, 'oauth-api')['registered'], 'no');
      assert.equal(serviceById(opencode, 'local-helper')['registered'], 'no');

      const antigravity = harnessById(harnesses, 'antigravity');
      assert.equal(antigravity['status'], 'included');
      assert.equal(antigravity['registered'], 'unverified');
      assert.equal(serviceById(antigravity, 'docs')['registered'], 'unverified');
      assert.equal(serviceById(antigravity, 'oauth-api')['registered'], 'no');
      assert.equal(serviceById(antigravity, 'local-helper')['registered'], 'yes');

      const devin = harnessById(harnesses, 'devin');
      assert.equal(devin['status'], 'unsupported');
      assert.match(String(devin['reason']), /Devin.*slice 2/i);
      assert.equal(devin['registered'], 'unverified');
      assert.deepEqual(devin['services'], []);

      const cursor = harnessById(harnesses, 'cursor');
      assert.equal(cursor['status'], 'unsupported');
      assert.match(String(cursor['reason']), /no supported MCP translator/);
      assert.equal(cursor['registered'], 'unverified');
    }
  } finally {
    env.cleanup();
  }
});

test('all 4 supported harnesses + unsupported without T3: plan and confirmed apply round-trip cleanly', () => {
  const env = makeIsolatedEnv();
  try {
    for (const cmd of ['claude', 'codex', 'opencode', 'agy', 'devin', 'cursor', 'helper-mcp']) {
      env.installBin(cmd);
    }
    writeJson(join(env.root, '.agents', 'mcp-requirements.json'), {
      version: 1,
      services: [docService(), stdioService()],
    });
    const mappingFile = join(env.temp, 'mapping.json');
    const machineFile = join(env.temp, 'machine.json');
    writeJson(mappingFile, {});
    writeJson(machineFile, {
      name: 'dev-box',
      env: ['HELPER_TOKEN'],
      executables: ['helper-mcp'],
      local_config_refs: {
        HELPER_MCP_COMMAND: { command: ['helper-mcp', '--stdio'] },
      },
    });

    for (const extraArgs of [[], ['--clients', 'auto']]) {
      const planRes = env.runCli([
        'plan',
        '--root',
        env.root,
        '--mapping',
        mappingFile,
        '--machine',
        machineFile,
        ...extraArgs,
      ]);
      assert.equal(planRes.status, 0, planRes.stderr);
      assertNoT3Noise(planRes.stdout);
      assertNoT3Noise(planRes.stderr);
      const plan = JSON.parse(planRes.stdout) as Record<string, unknown>;
      assert.equal((plan['manifest'] as Record<string, unknown>)['present'], true);
      assert.equal('t3_personal' in plan, false);
      assert.deepEqual(plan['clients'], ['claude', 'codex', 'opencode', 'antigravity']);

      const redactedView = { ...plan };
      delete redactedView['root'];
      assertRedacted(JSON.stringify(redactedView), env);

      const harnesses = plan['harnesses'] as Array<Record<string, unknown>>;
      assertAllUnverifiedAuthAndLive(harnesses);
      for (const id of ['claude', 'codex', 'opencode', 'antigravity']) {
        const h = harnessById(harnesses, id);
        assert.equal(h['status'], 'included');
        assert.equal(h['reason'], null);
        assert.equal(h['registered'], 'no');
      }
      assert.equal(harnessById(harnesses, 'devin')['status'], 'unsupported');
      assert.equal(harnessById(harnesses, 'cursor')['status'], 'unsupported');
    }

    // Confirm and apply via CLI, writing all 4 project files cleanly
    const planFile = join(env.temp, 'plan.json');
    const planOutRes = env.runCli([
      'plan',
      '--root',
      env.root,
      '--mapping',
      mappingFile,
      '--machine',
      machineFile,
      '--out',
      planFile,
    ]);
    assert.equal(planOutRes.status, 0, planOutRes.stderr);
    const planObj = JSON.parse(readFileSync(planFile, 'utf8')) as Record<string, unknown>;
    planObj['confirmed'] = true;
    writeJson(planFile, planObj);

    const apply1 = env.runCli(['apply', '--plan', planFile, '--confirm', '--machine', machineFile]);
    assert.equal(apply1.status, 0, apply1.stderr);
    const outcome1 = JSON.parse(apply1.stdout) as Record<string, unknown>;
    assert.equal(outcome1['refused'], false);
    assert.ok(existsSync(join(env.root, '.mcp.json')));
    assert.ok(existsSync(join(env.root, '.codex', 'config.toml')));
    assert.ok(existsSync(join(env.root, 'opencode.json')));
    assert.ok(existsSync(join(env.root, '.agents', 'mcp_config.json')));

    // Re-apply is a verified no-op
    const apply2 = env.runCli(['apply', '--plan', planFile, '--confirm', '--machine', machineFile]);
    assert.equal(apply2.status, 0, apply2.stderr);
    const outcome2 = JSON.parse(apply2.stdout) as Record<string, unknown>;
    assert.deepEqual(outcome2['files_written'], []);
  } finally {
    env.cleanup();
  }
});

test('partial harness subset (claude + antigravity installed; codex + opencode absent) without T3', () => {
  const env = makeIsolatedEnv();
  try {
    env.installBin('claude');
    env.installBin('agy');
    writeJson(join(env.root, '.agents', 'mcp-requirements.json'), {
      version: 1,
      services: [docService()],
    });
    const mappingFile = join(env.temp, 'mapping.json');
    writeJson(mappingFile, {});

    const checkRes = env.runCli(['check', '--root', env.root]);
    assert.equal(checkRes.status, 0, checkRes.stderr);
    assertNoT3Noise(checkRes.stdout);
    const check = JSON.parse(checkRes.stdout) as Record<string, unknown>;
    assert.deepEqual(Object.keys(check['clients'] as Record<string, unknown>), [
      'claude',
      'antigravity',
    ]);
    const checkHarnesses = check['harnesses'] as Array<Record<string, unknown>>;
    assert.equal(harnessById(checkHarnesses, 'claude')['status'], 'included');
    assert.equal(harnessById(checkHarnesses, 'antigravity')['status'], 'included');
    for (const absent of ['codex', 'opencode']) {
      const h = harnessById(checkHarnesses, absent);
      assert.equal(h['status'], 'excluded');
      assert.match(String(h['reason']), /not installed/);
      assert.equal(h['registered'], 'unverified');
      assert.deepEqual(h['services'], []);
    }

    const planRes = env.runCli(['plan', '--root', env.root, '--mapping', mappingFile]);
    assert.equal(planRes.status, 0, planRes.stderr);
    assertNoT3Noise(planRes.stdout);
    const plan = JSON.parse(planRes.stdout) as Record<string, unknown>;
    assert.deepEqual(plan['clients'], ['claude', 'antigravity']);
    const planHarnesses = plan['harnesses'] as Array<Record<string, unknown>>;
    assert.equal(harnessById(planHarnesses, 'claude')['status'], 'included');
    assert.equal(harnessById(planHarnesses, 'antigravity')['status'], 'included');
    assert.equal(harnessById(planHarnesses, 'codex')['status'], 'excluded');
    assert.equal(harnessById(planHarnesses, 'opencode')['status'], 'excluded');
  } finally {
    env.cleanup();
  }
});

test('zero supported harnesses installed (only zed detected, and none detected) exits 0 with zero T3 noise', () => {
  const env = makeIsolatedEnv();
  try {
    writeJson(join(env.root, '.agents', 'mcp-requirements.json'), {
      version: 1,
      services: [docService()],
    });
    const mappingFile = join(env.temp, 'mapping.json');
    writeJson(mappingFile, {});

    for (const withZed of [false, true]) {
      if (withZed) env.installBin('zed');

      const checkRes = env.runCli(['check', '--root', env.root]);
      assert.equal(checkRes.status, 0, checkRes.stderr);
      assertNoT3Noise(checkRes.stdout);
      const check = JSON.parse(checkRes.stdout) as Record<string, unknown>;
      assert.deepEqual(Object.keys(check['clients'] as Record<string, unknown>), []);
      assert.deepEqual(check['results'], []);
      const checkHarnesses = check['harnesses'] as Array<Record<string, unknown>>;
      for (const id of ['claude', 'codex', 'opencode', 'antigravity']) {
        const h = harnessById(checkHarnesses, id);
        assert.equal(h['status'], 'excluded');
        assert.match(String(h['reason']), /not installed/);
      }
      if (withZed) {
        const zed = harnessById(checkHarnesses, 'zed');
        assert.equal(zed['status'], 'unsupported');
      } else {
        assert.equal(checkHarnesses.length, 4);
      }

      const planRes = env.runCli(['plan', '--root', env.root, '--mapping', mappingFile]);
      assert.equal(planRes.status, 0, planRes.stderr);
      assertNoT3Noise(planRes.stdout);
      const plan = JSON.parse(planRes.stdout) as Record<string, unknown>;
      assert.deepEqual(plan['clients'], []);
      assert.deepEqual(plan['actions'], []);
      const planHarnesses = plan['harnesses'] as Array<Record<string, unknown>>;
      for (const id of ['claude', 'codex', 'opencode', 'antigravity']) {
        assert.equal(harnessById(planHarnesses, id)['status'], 'excluded');
      }
      if (withZed) {
        assert.equal(harnessById(planHarnesses, 'zed')['status'], 'unsupported');
      }
    }
  } finally {
    env.cleanup();
  }
});

test('machine with T3 Antigravity userdata (no agy binary) includes antigravity without leaking hash or ~/.t3', () => {
  const env = makeIsolatedEnv();
  try {
    writeJson(join(env.root, '.agents', 'mcp-requirements.json'), {
      version: 1,
      services: [docService()],
    });
    writeJson(
      join(
        env.home,
        '.t3',
        'userdata',
        'providers',
        'antigravity',
        T3_INSTANCE_HASH,
        'config',
        'mcp_config.json',
      ),
      {
        mcpServers: {
          private_user_server: {
            serverUrl: `https://${PRIVATE_HOST_SENTINEL}/mcp`,
            headers: { Authorization: `Bearer ${CREDENTIAL_SENTINEL}` },
          },
        },
      },
    );
    const mappingFile = join(env.temp, 'mapping.json');
    writeJson(mappingFile, {});

    const checkRes = env.runCli(['check', '--root', env.root]);
    assert.equal(checkRes.status, 0, checkRes.stderr);
    assert.equal(checkRes.stdout.includes(T3_INSTANCE_HASH), false);
    assertNoT3Noise(checkRes.stdout);
    assertRedacted(checkRes.stdout, env);
    const check = JSON.parse(checkRes.stdout) as Record<string, unknown>;
    assert.deepEqual(Object.keys(check['clients'] as Record<string, unknown>), ['antigravity']);
    assert.equal(
      harnessById(check['harnesses'] as Array<Record<string, unknown>>, 'antigravity')['status'],
      'included',
    );

    const planRes = env.runCli(['plan', '--root', env.root, '--mapping', mappingFile]);
    assert.equal(planRes.status, 0, planRes.stderr);
    assert.equal(planRes.stdout.includes(T3_INSTANCE_HASH), false);
    assertNoT3Noise(planRes.stdout);
    const plan = JSON.parse(planRes.stdout) as Record<string, unknown>;
    assert.deepEqual(plan['clients'], ['antigravity']);
    assert.equal(
      harnessById(plan['harnesses'] as Array<Record<string, unknown>>, 'antigravity')['status'],
      'included',
    );
  } finally {
    env.cleanup();
  }
});

test('explicit --clients preservation and CLI usage errors', () => {
  const env = makeIsolatedEnv();
  try {
    env.installBin('claude');
    env.installBin('codex');
    env.installBin('agy');
    writeJson(join(env.root, '.agents', 'mcp-requirements.json'), {
      version: 1,
      services: [docService()],
    });
    const mappingFile = join(env.temp, 'mapping.json');
    writeJson(mappingFile, {});

    // Explicit --clients claude with discovery distinguishes detected-but-excluded vs not installed
    const checkRes = env.runCli(['check', '--root', env.root, '--clients', 'claude']);
    assert.equal(checkRes.status, 0, checkRes.stderr);
    const check = JSON.parse(checkRes.stdout) as Record<string, unknown>;
    assert.deepEqual(Object.keys(check['clients'] as Record<string, unknown>), ['claude']);
    const harnesses = check['harnesses'] as Array<Record<string, unknown>>;
    assert.equal(harnessById(harnesses, 'claude')['status'], 'included');
    assert.equal(harnessById(harnesses, 'codex')['status'], 'excluded');
    assert.match(
      String(harnessById(harnesses, 'codex')['reason']),
      /detected on this machine, but excluded by explicit --clients selection/,
    );
    assert.equal(harnessById(harnesses, 'antigravity')['status'], 'excluded');
    assert.match(
      String(harnessById(harnesses, 'antigravity')['reason']),
      /detected on this machine, but excluded by explicit --clients selection/,
    );
    assert.equal(harnessById(harnesses, 'opencode')['status'], 'excluded');
    assert.match(String(harnessById(harnesses, 'opencode')['reason']), /not installed/);

    // Explicit --clients claude on plan (no detection probe)
    const planRes = env.runCli([
      'plan',
      '--root',
      env.root,
      '--clients',
      'claude',
      '--mapping',
      mappingFile,
    ]);
    assert.equal(planRes.status, 0, planRes.stderr);
    const plan = JSON.parse(planRes.stdout) as Record<string, unknown>;
    assert.deepEqual(plan['clients'], ['claude']);
    const planHarnesses = plan['harnesses'] as Array<Record<string, unknown>>;
    assert.equal(harnessById(planHarnesses, 'codex')['status'], 'excluded');
    assert.match(
      String(harnessById(planHarnesses, 'codex')['reason']),
      /excluded by explicit --clients selection/,
    );

    // Usage errors (exit 2)
    assert.equal(env.runCli(['check', '--root', env.root, '--clients', 'auto,claude']).status, 2);
    assert.equal(
      env.runCli([
        'plan',
        '--root',
        env.root,
        '--clients',
        'claude,auto',
        '--mapping',
        mappingFile,
      ]).status,
      2,
    );
    assert.equal(env.runCli(['check', '--root', env.root, '--clients', '']).status, 2);
    assert.equal(
      env.runCli(['check', '--root', env.root, '--clients', 'auto', '--t3-state', 'foo.json'])
        .status,
      2,
    );
    assert.equal(
      env.runCli([
        'plan',
        '--root',
        env.root,
        '--clients',
        'auto',
        '--t3-state',
        'foo.json',
        '--mapping',
        mappingFile,
      ]).status,
      2,
    );
  } finally {
    env.cleanup();
  }
});

test('unknown platform (win32) via assess and buildPlan with clients: auto succeeds with platform-inspection reasons', () => {
  const env = makeIsolatedEnv();
  try {
    writeJson(join(env.root, '.agents', 'mcp-requirements.json'), {
      version: 1,
      services: [docService()],
    });
    const detectOptions = {
      platform: 'win32',
      home: env.home,
      env: { PATH: env.bin },
    };

    const report = mc.assess(env.root, { clients: 'auto', detectOptions }) as Map<string, unknown>;
    assert.equal((report.get('clients') as Map<string, unknown>).size, 0);
    assert.deepEqual(report.get('results'), []);
    const assessHarnesses = report.get('harnesses') as Array<Map<string, unknown>>;
    assert.equal(assessHarnesses.length, 4);
    for (const h of assessHarnesses) {
      assert.equal(h.get('status'), 'excluded');
      assert.match(String(h.get('reason')), /platform outside supported harness inspection table/);
      assert.equal(h.get('registered'), 'unverified');
      assert.equal(h.get('signed_in'), 'unverified');
      assert.equal(h.get('verified'), 'unverified');
    }

    const plan = mc.buildPlan(env.root, {}, ['docs'], {
      clients: 'auto',
      detectOptions,
    }) as Map<string, unknown>;
    assert.deepEqual(plan.get('clients'), []);
    assert.deepEqual(plan.get('actions'), []);
    const planHarnesses = plan.get('harnesses') as Array<Map<string, unknown>>;
    assert.equal(planHarnesses.length, 4);
    for (const h of planHarnesses) {
      assert.equal(h.get('status'), 'excluded');
      assert.match(String(h.get('reason')), /platform outside supported harness inspection table/);
      assert.equal(h.get('registered'), 'unverified');
      assert.equal(h.get('signed_in'), 'unverified');
      assert.equal(h.get('verified'), 'unverified');
    }

    // No-manifest buildPlan still emits harnesses
    const bareRoot = join(env.temp, 'no-manifest');
    mkdirSync(bareRoot, { recursive: true });
    const barePlan = mc.buildPlan(bareRoot, {}, [], {
      clients: 'auto',
      detectOptions,
    }) as Map<string, unknown>;
    assert.equal((barePlan.get('harnesses') as Array<Map<string, unknown>>).length, 4);
  } finally {
    env.cleanup();
  }
});
