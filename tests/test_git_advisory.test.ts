/** Local-only Git findings for `update plan` (issue #56). */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { runGit } from '../scripts/lib/git.ts';
import {
  buildGitAdvisory,
  renderGitAdvisoryLines,
  type GitAdvisory,
} from '../scripts/lib/git_advisory.ts';
import { fileTree } from './testlib/tree.ts';

let temp = '';

function gitOk(root: string, ...args: string[]): string {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
  });
  assert.equal(
    result.status,
    0,
    `git -C ${root} ${args.join(' ')}: ${result.stderr}`,
  );
  return (result.stdout as string).trim();
}

function commit(root: string, message: string): string {
  gitOk(
    root,
    '-c', 'user.name=Test',
    '-c', 'user.email=test@example.invalid',
    'commit', '-q', '--allow-empty', '-m', message,
  );
  return gitOk(root, 'rev-parse', 'HEAD');
}

function init(root: string): void {
  mkdirSync(root, { recursive: true });
  gitOk(root, 'init', '-q', '-b', 'main');
}

function consumer(state: 'behind' | 'current' | 'no-upstream' | 'detached'): string {
  const root = join(temp, `consumer-${state}`);
  init(root);
  commit(root, 'base');
  if (state !== 'no-upstream') {
    gitOk(root, 'branch', 'upstream');
    if (state === 'behind') {
      const tree = gitOk(root, 'rev-parse', 'HEAD^{tree}');
      let parent = gitOk(root, 'rev-parse', 'HEAD');
      for (const message of ['one', 'two']) {
        parent = gitOk(
          root,
          '-c', 'user.name=Test',
          '-c', 'user.email=test@example.invalid',
          'commit-tree', tree, '-p', parent, '-m', message,
        );
      }
      gitOk(root, 'update-ref', 'refs/heads/upstream', parent);
    }
    gitOk(root, 'branch', '--set-upstream-to=upstream');
  }
  if (state === 'detached') gitOk(root, 'checkout', '-q', '--detach', 'HEAD');
  return root;
}

function shallowConsumer(): string {
  const source = join(temp, 'shallow-source');
  init(source);
  commit(source, 'base');
  commit(source, 'tip');
  const root = join(temp, 'consumer-shallow');
  gitOk(temp, 'clone', '-q', '--depth', '1', '--no-local', source, root);
  return root;
}

function library(related: boolean, remoteRef = false): {
  root: string;
  oldPin: string;
  newPin: string;
} {
  const root = join(temp, `library-${related ? 'related' : 'unrelated'}`);
  init(root);
  const oldPin = commit(root, 'old pin');
  if (related) {
    const newPin = commit(root, 'new pin');
    return { root, oldPin, newPin };
  }
  gitOk(root, 'checkout', '-q', '--orphan', 'restarted');
  const newPin = commit(root, 'new pin');
  if (remoteRef) gitOk(root, 'update-ref', 'refs/remotes/origin/legacy', oldPin);
  return { root, oldPin, newPin };
}

function shallowLibrary(): { root: string; oldPin: string; newPin: string } {
  const source = join(temp, 'pin-source');
  init(source);
  const oldPin = commit(source, 'old pin');
  const newPin = commit(source, 'new pin');
  const root = join(temp, 'library-shallow');
  gitOk(temp, 'clone', '-q', '--depth', '1', '--no-local', source, root);
  return { root, oldPin, newPin };
}

function advisory(
  consumerRoot: string,
  libraryRoot: string,
  oldPin: string | null = null,
  newPin: string | null = null,
  calls?: string[][],
): GitAdvisory {
  return buildGitAdvisory({
    consumerRoot,
    libraryRoot,
    oldPin,
    newPin,
    run: (root, args) => {
      calls?.push(args);
      return runGit(root, args);
    },
  });
}

describe('GitAdvisoryTests', () => {
  beforeEach(() => {
    temp = realpathSync(mkdtempSync(join(tmpdir(), 'git-advisory-')));
  });

  afterEach(() => rmSync(temp, { recursive: true, force: true }));

  const branchCases: Array<{
    name: string;
    root: () => string;
    state: string;
    count: number | null;
    findings: number;
  }> = [
    {
      name: 'behind its upstream',
      root: () => consumer('behind'),
      state: 'behind',
      count: 2,
      findings: 1,
    },
    {
      name: 'up to date',
      root: () => consumer('current'),
      state: 'up-to-date',
      count: 0,
      findings: 0,
    },
    {
      name: 'without an upstream',
      root: () => consumer('no-upstream'),
      state: 'not-applicable',
      count: null,
      findings: 0,
    },
    {
      name: 'with a detached HEAD',
      root: () => consumer('detached'),
      state: 'not-applicable',
      count: null,
      findings: 0,
    },
  ];

  for (const entry of branchCases) {
    test(`a branch ${entry.name}`, () => {
      const root = entry.root();
      const result = advisory(root, root);
      assert.equal(result.branch.state, entry.state);
      assert.equal(result.branch.count, entry.count);
      assert.equal(result.finding_count, entry.findings);
    });
  }

  test('the behind finding names the local count and stale-ref limit', () => {
    const root = consumer('behind');
    const result = advisory(root, root);
    assert.match(
      renderGitAdvisoryLines(result).join('\n'),
      /branch: the current branch is 2 commits behind its upstream according to local refs; those refs may be old/,
    );
  });

  test('a shallow clone says the branch could not be checked, never behind', () => {
    const root = shallowConsumer();
    const result = advisory(root, root);
    assert.equal(result.branch.state, 'unknown');
    assert.equal(result.finding_count, 0);
    const text = renderGitAdvisoryLines(result).join('\n');
    assert.match(text, /branch: could not be checked/);
    assert.ok(!text.includes('behind its upstream'));
  });

  const pinCases: Array<{
    name: string;
    fixture: () => { root: string; oldPin: string; newPin: string };
    state: string;
    findings: number;
  }> = [
    {
      name: 'related pins',
      fixture: () => library(true),
      state: 'related',
      findings: 0,
    },
    {
      name: 'unrelated pins',
      fixture: () => library(false),
      state: 'separate-histories',
      findings: 1,
    },
    {
      name: 'the old pin is still on a remote-tracking ref',
      fixture: () => library(false, true),
      state: 'referenced',
      findings: 0,
    },
    {
      name: 'the old pin is still on a tag',
      fixture: () => {
        const pins = library(false);
        gitOk(pins.root, 'tag', 'legacy-pin', pins.oldPin);
        return pins;
      },
      state: 'referenced',
      findings: 0,
    },
    {
      name: 'a shallow library',
      fixture: shallowLibrary,
      state: 'unknown',
      findings: 0,
    },
  ];

  for (const entry of pinCases) {
    test(entry.name, () => {
      const pins = entry.fixture();
      const result = advisory(pins.root, pins.root, pins.oldPin, pins.newPin);
      assert.equal(result.pins.state, entry.state);
      assert.equal(result.finding_count, entry.findings);
    });
  }

  test('related pins in the reverse direction produce no finding', () => {
    const pins = library(true);
    const result = advisory(pins.root, pins.root, pins.newPin, pins.oldPin);
    assert.equal(result.pins.state, 'related');
    assert.equal(result.finding_count, 0);
  });

  test('unrelated pins are separate histories, never a downgrade', () => {
    const pins = library(false);
    const result = advisory(pins.root, pins.root, pins.oldPin, pins.newPin);
    const text = renderGitAdvisoryLines(result).join('\n');
    assert.match(text, /separate histories, not a downgrade/);
    assert.match(text, /CHANGELOG\.md explains that version numbering restarts/);
  });

  test('the advisory never fetches and writes nothing', () => {
    const pins = library(false);
    const behind = consumer('behind');
    const before = fileTree(temp);
    const calls: string[][] = [];
    const result = advisory(
      behind,
      pins.root,
      pins.oldPin,
      pins.newPin,
      calls,
    );
    assert.equal(result.finding_count, 2);
    assert.ok(!calls.some((args) => args.includes('fetch')));
    assert.deepEqual(fileTree(temp), before);
  });
});
