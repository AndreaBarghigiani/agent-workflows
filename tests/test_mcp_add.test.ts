// Generic `mcp_configure add` flow tests (issue #91).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import {
  ADD_KIND,
  ADD_VERSION,
  applyMcpAdd,
  buildMcpAdd,
  parseAddInput,
  readSelectionsSnapshot,
} from '../scripts/mcp_add.ts';
import { emptySelections, readSelections, writeSelections, type McpSelections } from '../scripts/mcp_selections.ts';
import { ValueError } from '../scripts/lib/pyerrors.ts';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(REPO, 'scripts', 'mcp_configure.ts');
const ajv = new Ajv2020();
const validateManifestSchema = ajv.compile(
  JSON.parse(readFileSync(join(REPO, 'docs', 'mcp-requirements.schema.json'), 'utf8')),
);
const validateSelectionsSchema = ajv.compile(
  JSON.parse(readFileSync(join(REPO, 'docs', 'mcp-selections.schema.json'), 'utf8')),
);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-add-'));
  tempDirs.push(dir);
  return dir;
}

function makeConsumerRoot(base: string, docsPrefix: '.agent-workflows/docs' | 'docs' | null = '.agent-workflows/docs'): string {
  const root = join(base, 'repo');
  mkdirSync(root, { recursive: true });
  if (docsPrefix !== null) {
    const docsDir = join(root, ...docsPrefix.split('/'));
    mkdirSync(docsDir, { recursive: true });
    for (const file of ['claude.md', 'codex.md', 'opencode.md', 'antigravity.md', 'mcp-requirements.md', 't3-code-setup-actions.md']) {
      writeFileSync(join(docsDir, file), `# ${file}\n`);
    }
  }
  return root;
}

function writeJson(path: string, data: unknown): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
  return path;
}

function runCli(args: string[], envOverrides: Record<string, string> = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...envOverrides } });
}

function git(root: string, args: string[]): void {
  const res = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
}

test('project remote variants validate against manifest schema and resolve guidance ergonomics', () => {
  const base = temp();
  const root = makeConsumerRoot(base, '.agent-workflows/docs');
  const selectionsPath = join(base, 'xdg', 'mcp-selections.json');

  const pubPreview = buildMcpAdd({
    root,
    selections: emptySelections(),
    selectionsPresent: false,
    input: {
      version: 1, layer: 'project', id: 'docs-mcp', purpose: 'Read-only docs.',
      connection: { type: 'remote', url: 'https://mcp.example.test/docs' },
    },
  });
  assert.equal(pubPreview.kind, ADD_KIND);
  assert.equal(pubPreview.version, ADD_VERSION);
  assert.equal(pubPreview.manifest.create, true);
  assert.equal(pubPreview.selections.json_diff.length, 0);
  const pubService = (pubPreview.manifest.document?.services as Record<string, unknown>[])[0];
  assert.equal(pubService.required, false);
  assert.deepEqual(pubService.workflows, ['*']);
  assert.deepEqual(pubService.guidance, ['.agent-workflows/docs/mcp-requirements.md']);
  assert.equal('clients' in pubService, false);
  assert.equal((pubService.verification as Record<string, unknown>).read_only, true);
  assert.equal(validateManifestSchema(pubPreview.manifest.document), true);
  applyMcpAdd(pubPreview, { root, selectionsPath });

  assert.throws(
    () => buildMcpAdd({
      root,
      selections: emptySelections(),
      selectionsPresent: false,
      input: {
        version: 1, layer: 'project', id: 'with-clients', purpose: 'Should reject clients.',
        connection: { type: 'remote', url: 'https://mcp.example.test/clients' },
        clients: ['claude', 'codex'],
      },
    }),
    /unexpected field\(s\) clients/,
  );

  const oauthPreview = buildMcpAdd({
    root,
    selections: emptySelections(),
    selectionsPresent: false,
    input: {
      version: 1, layer: 'project', id: 'linear', purpose: 'Issue tracking.',
      connection: { type: 'remote', url: 'https://mcp.linear.app/mcp', auth: { mechanism: 'oauth' } },
      required: true, workflows: ['deliver-issue'], verification: 'List one read-only issue.',
    },
  });
  const oauthService = (oauthPreview.manifest.document?.services as Record<string, unknown>[])[1];
  assert.deepEqual(oauthService.guidance, ['.agent-workflows/docs/mcp-requirements.md']);
  assert.deepEqual(oauthService.verification, { description: 'List one read-only issue.', read_only: true });
  assert.equal(validateManifestSchema(oauthPreview.manifest.document), true);
  applyMcpAdd(oauthPreview, { root, selectionsPath });

  writeFileSync(join(root, 'RUNBOOK.md'), '# Runbook\n');
  const apiPreview = buildMcpAdd({
    root,
    selections: emptySelections(),
    selectionsPresent: false,
    input: {
      version: 1, layer: 'project', id: 'private-api', purpose: 'Internal API.',
      connection: { type: 'remote', local_config_ref: 'private-api-endpoint', auth: { mechanism: 'api-key', credential_ref: 'PRIVATE_API_TOKEN' } },
      credential_refs: ['EXTRA_REGION_KEY'], guidance: ['RUNBOOK.md'],
      verification: { description: 'Check health read-only.', read_only: true },
    },
  });
  assert.equal(validateManifestSchema(apiPreview.manifest.document), true);
  assert.ok(apiPreview.next_steps.some((step) => step.includes('.gitignore')));

  const libRoot = makeConsumerRoot(temp(), 'docs');
  const libPreview = buildMcpAdd({
    root: libRoot, selections: emptySelections(), selectionsPresent: false,
    input: {
      version: 1, layer: 'project', id: 'lib-remote', purpose: 'Library test.',
      connection: { type: 'remote', url: 'https://mcp.example.test/lib' },
    },
  });
  assert.deepEqual(((libPreview.manifest.document?.services as Record<string, unknown>[])[0]).guidance, ['docs/mcp-requirements.md']);
  assert.ok(libPreview.next_steps.some((step) => step.includes('configure-mcp')));

  const bareRoot = makeConsumerRoot(temp(), null);
  assert.throws(
    () => buildMcpAdd({
      root: bareRoot, selections: emptySelections(), selectionsPresent: false,
      input: { version: 1, layer: 'project', id: 'no-docs', purpose: 'Needs docs.', connection: { type: 'remote', url: 'https://mcp.example.test/bare' } },
    }),
    /pass explicit repo-relative guidance paths/,
  );
});

test('project stdio supports command_ref and optional local_config_ref', () => {
  const root = makeConsumerRoot(temp());
  const preview = buildMcpAdd({
    root, selections: emptySelections(), selectionsPresent: false,
    input: {
      version: 1, layer: 'project', id: 'local-db', purpose: 'Read-only SQLite MCP.',
      connection: { type: 'stdio', command_ref: 'MCP_COMMAND_LOCAL_DB', local_config_ref: 'local-db-settings' },
    },
  });
  assert.equal(validateManifestSchema(preview.manifest.document), true);
  assert.ok(preview.next_steps.some((step) => step.includes('.gitignore')));
});

test('project schema refusals delegate to mcp_requirements diagnostics and strict key checks', () => {
  const root = makeConsumerRoot(temp());
  const invalidCases: unknown[] = [
    { version: 1, layer: 'project', id: 'Bad_ID', purpose: 'x', connection: { type: 'remote', url: 'https://a.test' } },
    { version: 1, layer: 'project', id: 'q', purpose: 'x', connection: { type: 'remote', url: 'https://a.test/mcp?k=1' } },
    { version: 1, layer: 'project', id: 'f', purpose: 'x', connection: { type: 'remote', url: 'https://a.test/mcp#frag' } },
    { version: 1, layer: 'project', id: 'u', purpose: 'x', connection: { type: 'remote', url: 'https://user:pass@a.test/mcp' } },
    { version: 1, layer: 'project', id: 'h', purpose: 'x', connection: { type: 'remote', url: 'http://a.test/mcp' } },
    { version: 1, layer: 'project', id: 'abs', purpose: 'x', connection: { type: 'remote', local_config_ref: '/etc/secret.json' } },
    { version: 1, layer: 'project', id: 'cmd', purpose: 'x', connection: { type: 'stdio', command_ref: '/usr/bin/mcp --serve' } },
    { version: 1, layer: 'project', id: 'ro', purpose: 'x', connection: { type: 'remote', url: 'https://a.test' }, verification: { description: 'Check', read_only: false } },
    { version: 1, layer: 'project', id: 'missing-doc', purpose: 'x', connection: { type: 'remote', url: 'https://a.test' }, guidance: ['DOES_NOT_EXIST.md'] },
    { version: 1, layer: 'project', id: 'extra', purpose: 'x', connection: { type: 'remote', url: 'https://a.test' }, unexpected: true },
  ];
  for (const input of invalidCases) {
    assert.throws(
      () => buildMcpAdd({ root, input, selections: emptySelections(), selectionsPresent: false }),
      ValueError,
      JSON.stringify(input),
    );
  }
});

test('personal remote and stdio support shorthand/map clients, validate URLs, and reject project-only fields', () => {
  const base = temp();
  const root = makeConsumerRoot(base);
  const selectionsPath = join(base, 'xdg', 'mcp-selections.json');

  const remotePreview = buildMcpAdd({
    root, selections: emptySelections(), selectionsPresent: false,
    input: {
      version: 1, layer: 'personal', id: 'local-api', purpose: 'Local dev MCP.',
      connection: { type: 'remote', url: 'http://127.0.0.1:4123/mcp', auth: { mechanism: 'api-key', credential_ref: 'LOCAL_API_KEY' } },
      clients: ['claude', 't3'],
    },
  });
  assert.equal(remotePreview.purpose, 'Local dev MCP.');
  assert.equal(remotePreview.selections.create, true);
  assert.equal(remotePreview.selections.document.version, 2);
  assert.equal('purpose' in remotePreview.selections.document.personal['local-api'], false);
  assert.equal(validateSelectionsSchema(remotePreview.selections.document), true);
  applyMcpAdd(remotePreview, { root, selectionsPath });

  const snap1 = readSelectionsSnapshot(selectionsPath);
  const stdioPreview = buildMcpAdd({
    root, selections: snap1.selections, selectionsPresent: snap1.present,
    input: {
      version: 1, layer: 'personal', id: 'browser-tool',
      connection: { type: 'stdio', command: ['/opt/browser/mcp', '--stdio'] },
      clients: { claude: { args: ['--client=claude'] }, codex: { args: [] }, t3: { args: ['--client=t3'] } },
    },
  });
  assert.equal(validateSelectionsSchema(stdioPreview.selections.document), true);
  applyMcpAdd(stdioPreview, { root, selectionsPath });
  assert.equal(readSelections(selectionsPath).personal['browser-tool'].type, 'stdio');

  for (const bad of [
    { version: 1, layer: 'personal', id: 'u', connection: { type: 'remote', url: 'https://tok@example.test/mcp' }, clients: ['claude'] },
    { version: 1, layer: 'personal', id: 'a', connection: { type: 'remote', url: 'https://@example.test/mcp' }, clients: ['claude'] },
    { version: 1, layer: 'personal', id: 'f', connection: { type: 'remote', url: 'file:///tmp/mcp' }, clients: ['claude'] },
    { version: 1, layer: 'personal', id: 'c', connection: { type: 'remote', url: 'https://example.test/\n' }, clients: ['claude'] },
    { version: 1, layer: 'personal', id: 's', connection: { type: 'stdio', command: ['cmd', 'bad\x00arg'] }, clients: ['claude'] },
    { version: 1, layer: 'personal', id: 'p', connection: { type: 'remote', url: 'https://example.test/mcp' }, clients: ['claude'], required: true },
    { version: 1, layer: 'personal', id: 'w', connection: { type: 'remote', url: 'https://example.test/mcp' }, clients: ['claude'], workflows: ['*'] },
    { version: 1, layer: 'personal', id: 'g', connection: { type: 'remote', url: 'https://example.test/mcp' }, clients: ['claude'], guidance: ['docs/claude.md'] },
    { version: 1, layer: 'personal', id: 'd', connection: { type: 'remote', url: 'https://example.test/mcp' }, clients: ['claude', 'claude'] },
  ]) {
    assert.throws(() => parseAddInput(bad), ValueError, JSON.stringify(bad));
  }
});

test('duplicate and cross-layer service ids refuse with zero writes', () => {
  const base = temp();
  const root = makeConsumerRoot(base);
  const selectionsPath = join(base, 'xdg', 'mcp-selections.json');

  applyMcpAdd(buildMcpAdd({
    root, selections: emptySelections(), selectionsPresent: false,
    input: { version: 1, layer: 'project', id: 'shared-svc', purpose: 'Project.', connection: { type: 'remote', url: 'https://shared.example.test/mcp' } },
  }), { root, selectionsPath });
  applyMcpAdd(buildMcpAdd({
    root, selections: emptySelections(), selectionsPresent: false,
    input: { version: 1, layer: 'personal', id: 'mine-svc', connection: { type: 'remote', url: 'https://mine.example.test/mcp', auth: { mechanism: 'oauth' } }, clients: ['claude'] },
  }), { root, selectionsPath });

  const currentSelections = readSelections(selectionsPath);
  const manifestBefore = readFileSync(join(root, '.agents', 'mcp-requirements.json'), 'utf8');
  const selectionsBefore = readFileSync(selectionsPath, 'utf8');

  for (const input of [
    { version: 1, layer: 'project', id: 'shared-svc', purpose: 'dup', connection: { type: 'remote', url: 'https://other.test/mcp' } },
    { version: 1, layer: 'personal', id: 'shared-svc', connection: { type: 'remote', url: 'https://other.test/mcp' }, clients: ['claude'] },
    { version: 1, layer: 'project', id: 'mine-svc', purpose: 'cross', connection: { type: 'remote', url: 'https://other.test/mcp' } },
    { version: 1, layer: 'personal', id: 'mine-svc', connection: { type: 'remote', url: 'https://other.test/mcp' }, clients: ['claude'] },
  ]) {
    assert.throws(() => buildMcpAdd({ root, selections: currentSelections, input }), /already exists/);
  }
  assert.equal(readFileSync(join(root, '.agents', 'mcp-requirements.json'), 'utf8'), manifestBefore);
  assert.equal(readFileSync(selectionsPath, 'utf8'), selectionsBefore);
});

test('version handling: legacy v3 catalog preserved, v1 upgrades only for remote/t3, new files are v2', () => {
  const base = temp();
  const root = makeConsumerRoot(base);

  const v3Path = join(base, 'v3.json');
  const v3Doc: McpSelections = { version: 3, declined: {}, personal: {}, catalog: { polypane: { disposition: 'declined' } } };
  writeSelections(v3Path, v3Doc);
  const v3Snap = readSelectionsSnapshot(v3Path);
  applyMcpAdd(buildMcpAdd({
    root, selections: v3Snap.selections, selectionsPresent: v3Snap.present,
    input: { version: 1, layer: 'personal', id: 'figma', connection: { type: 'remote', url: 'https://mcp.figma.example.test/mcp', auth: { mechanism: 'oauth' } }, clients: ['claude'] },
  }), { root, selectionsPath: v3Path });
  const v3After = readSelections(v3Path);
  assert.equal(v3After.version, 3);
  assert.deepEqual(v3After.catalog, { polypane: { disposition: 'declined' } });
  assert.equal(validateSelectionsSchema(v3After), true);

  const v1Path = join(base, 'v1.json');
  writeSelections(v1Path, { version: 1, declined: {}, personal: {} });
  applyMcpAdd(buildMcpAdd({
    root, selections: readSelectionsSnapshot(v1Path).selections, selectionsPresent: true,
    input: { version: 1, layer: 'personal', id: 'stdio-v1', connection: { type: 'stdio', command: ['/bin/tool'] }, clients: ['claude'] },
  }), { root, selectionsPath: v1Path });
  assert.equal(readSelections(v1Path).version, 1);

  applyMcpAdd(buildMcpAdd({
    root, selections: readSelectionsSnapshot(v1Path).selections, selectionsPresent: true,
    input: { version: 1, layer: 'personal', id: 't3-stdio', connection: { type: 'stdio', command: ['/bin/tool2'] }, clients: ['t3'] },
  }), { root, selectionsPath: v1Path });
  assert.equal(readSelections(v1Path).version, 2);

  const freshPath = join(base, 'fresh.json');
  const freshSnap = readSelectionsSnapshot(freshPath);
  assert.equal(freshSnap.present, false);
  applyMcpAdd(buildMcpAdd({
    root, selections: freshSnap.selections, selectionsPresent: freshSnap.present,
    input: { version: 1, layer: 'personal', id: 'fresh-stdio', connection: { type: 'stdio', command: ['/bin/fresh'] }, clients: ['claude'] },
  }), { root, selectionsPath: freshPath });
  assert.equal(readSelections(freshPath).version, 2);
});

test('preview-only default, digest binding, stale detection, checkout boundary, lock contention, and unusual files', () => {
  const base = temp();
  const root = makeConsumerRoot(base);
  const selectionsPath = join(base, 'xdg', 'mcp-selections.json');
  const inputPath = writeJson(join(base, 'input.json'), {
    version: 1, layer: 'personal', id: 'ctx7',
    connection: { type: 'remote', url: 'https://mcp.context7.example.test/mcp' }, clients: ['claude'],
  });

  const previewRun = runCli(['add', '--root', root, '--input', inputPath, '--selections-file', selectionsPath]);
  assert.equal(previewRun.status, 0, previewRun.stderr);
  const preview = JSON.parse(previewRun.stdout);
  assert.ok(typeof preview.preview_digest === 'string' && preview.preview_digest.startsWith('sha256:'));
  assert.equal(existsSync(selectionsPath), false);

  assert.equal(runCli(['add', '--root', root, '--input', inputPath, '--selections-file', selectionsPath, '--confirm']).status, 1);
  assert.equal(runCli(['add', '--root', root, '--input', inputPath, '--selections-file', selectionsPath, '--confirm', '--preview-digest', 'sha256:deadbeef']).status, 1);
  assert.equal(existsSync(selectionsPath), false);

  const lockDir = `${selectionsPath}.lock`;
  mkdirSync(lockDir, { recursive: true });
  const locked = runCli(['add', '--root', root, '--input', inputPath, '--selections-file', selectionsPath, '--confirm', '--preview-digest', preview.preview_digest]);
  assert.equal(locked.status, 1);
  assert.match(locked.stderr, /lock.*already held/);
  rmSync(lockDir, { recursive: true, force: true });

  const inside = runCli(['add', '--root', root, '--input', inputPath, '--selections-file', join(root, '.agents', 'mcp-selections.json')]);
  assert.equal(inside.status, 1);
  assert.match(inside.stderr, /outside every checkout/);

  const dirSel = join(base, 'sel-dir');
  mkdirSync(dirSel, { recursive: true });
  assert.throws(() => readSelectionsSnapshot(dirSel), /is a directory/);
  const brokenLink = join(base, 'sel-broken');
  symlinkSync(join(base, 'does-not-exist'), brokenLink);
  assert.throws(() => readSelectionsSnapshot(brokenLink), /broken symbolic link/);

  const staleProjPreview = buildMcpAdd({
    root, selections: emptySelections(), selectionsPresent: false,
    input: { version: 1, layer: 'project', id: 's1', purpose: 'First.', connection: { type: 'remote', url: 'https://s1.test/mcp' } },
  });
  writeJson(join(root, '.agents', 'mcp-requirements.json'), { version: 1, services: [] });
  assert.throws(() => applyMcpAdd(staleProjPreview, { root, selectionsPath }), /manifest changed since preview/);

  const staleSelPreview = buildMcpAdd({
    root, selections: emptySelections(), selectionsPresent: false,
    input: { version: 1, layer: 'personal', id: 'p1', connection: { type: 'remote', url: 'https://p1.test/mcp' }, clients: ['claude'] },
  });
  writeSelections(selectionsPath, emptySelections());
  assert.throws(() => applyMcpAdd(staleSelPreview, { root, selectionsPath }), /selections changed since preview/);
});

test('retired catalog subcommands and missing --input exit with code 2', () => {
  for (const args of [['catalog'], ['activate-catalog'], ['add']]) {
    const res = runCli(args);
    assert.equal(res.status, 2, `${args.join(' ')} -> ${res.status}: ${res.stderr}`);
  }
});

test('end-to-end CLI handoff: add --confirm -> check -> plan -> apply --confirm for project and personal services', () => {
  const base = temp();
  const root = makeConsumerRoot(base);
  git(root, ['init', '-q']);
  writeFileSync(join(root, '.gitignore'), ['/.mcp.json', '/.claude/settings.local.json', '/.agents/mcp-personal.json', ''].join('\n'));
  const binDir = join(base, 'bin');
  mkdirSync(binDir, { recursive: true });
  const fakeCmd = join(binDir, 'my-mcp');
  writeFileSync(fakeCmd, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const env = { PATH: [binDir, process.env.PATH].filter(Boolean).join(delimiter) };
  const selectionsPath = join(base, 'xdg', 'mcp-selections.json');

  const projInput = writeJson(join(base, 'proj.json'), {
    version: 1, layer: 'project', id: 'linear', purpose: 'Project issue tracking.',
    connection: { type: 'remote', url: 'https://mcp.linear.app/mcp', auth: { mechanism: 'oauth' } },
  });
  const projPrev = runCli(['add', '--root', root, '--input', projInput, '--selections-file', selectionsPath], env);
  assert.equal(projPrev.status, 0, projPrev.stderr);
  assert.equal(runCli(['add', '--root', root, '--input', projInput, '--selections-file', selectionsPath, '--confirm', '--preview-digest', JSON.parse(projPrev.stdout).preview_digest], env).status, 0);

  const persInput = writeJson(join(base, 'pers.json'), {
    version: 1, layer: 'personal', id: 'local-tool',
    connection: { type: 'stdio', command: [fakeCmd, '--stdio'] }, clients: { claude: { args: ['--claude'] } },
  });
  const persPrev = runCli(['add', '--root', root, '--input', persInput, '--selections-file', selectionsPath], env);
  assert.equal(persPrev.status, 0, persPrev.stderr);
  assert.equal(runCli(['add', '--root', root, '--input', persInput, '--selections-file', selectionsPath, '--confirm', '--preview-digest', JSON.parse(persPrev.stdout).preview_digest], env).status, 0);

  assert.equal(validateManifestSchema(JSON.parse(readFileSync(join(root, '.agents', 'mcp-requirements.json'), 'utf8'))), true);
  assert.equal(validateSelectionsSchema(JSON.parse(readFileSync(selectionsPath, 'utf8'))), true);

  assert.equal(runCli(['check', '--root', root, '--clients', 'claude', '--no-inventory', '--machine-selections', selectionsPath], env).status, 0);

  const mappingPath = writeJson(join(base, 'mapping.json'), {});
  const planPath = join(base, 'plan.json');
  assert.equal(runCli(['plan', '--root', root, '--clients', 'claude', '--mapping', mappingPath, '--machine-selections', selectionsPath, '--out', planPath], env).status, 0);

  const plan = JSON.parse(readFileSync(planPath, 'utf8'));
  plan.confirmed = true;
  writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  assert.equal(runCli(['apply', '--plan', planPath, '--confirm', '--machine-selections', selectionsPath], env).status, 0);

  const claudeMcp = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8'));
  assert.equal(claudeMcp.mcpServers.linear.url, 'https://mcp.linear.app/mcp');
  assert.equal(claudeMcp.mcpServers['local-tool'].command, fakeCmd);
  assert.deepEqual(claudeMcp.mcpServers['local-tool'].args, ['--stdio', '--claude']);
});
