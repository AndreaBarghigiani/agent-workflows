/** Local-only Git findings of `update plan` (issue #56). */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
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
let root = '';

function git(...args: string[]): string {
  const result = runGit(root, [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args,
  ]);
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function commit(message: string): string {
  git('commit', '-q', '--allow-empty', '-m', message);
  return git('rev-parse', 'HEAD');
}

/** Replace the repository with a one-commit clone of itself. */
function makeShallow(): void {
  const clone = join(temp, 'shallow');
  git('clone', '-q', '--depth', '1', '--no-local', root, clone);
  root = clone;
}

/** Check one repository as both consumer and library. */
function build(oldPin: string | null = null, newPin: string | null = null) {
  return buildGitAdvisory({
    consumerRoot: root,
    libraryRoot: root,
    oldPin,
    newPin,
    run: runGit,
  });
}

const text = (advisory: GitAdvisory) =>
  renderGitAdvisoryLines(advisory).join('\n');

describe('GitAdvisoryTests', () => {
  beforeEach(() => {
    temp = realpathSync(mkdtempSync(join(tmpdir(), 'git-advisory-')));
    root = join(temp, 'repo');
    mkdirSync(root);
    git('init', '-q', '-b', 'main');
    commit('base');
  });

  afterEach(() => rmSync(temp, { recursive: true, force: true }));

  /** `main` tracks `upstream`, which is `count` commits ahead. */
  const trackUpstream = (count: number) => {
    git('checkout', '-q', '-b', 'upstream');
    for (let index = 0; index < count; index += 1) commit(`ahead ${index}`);
    git('checkout', '-q', 'main');
    git('branch', '-q', '--set-upstream-to=upstream');
  };

  const branches: [string, GitAdvisory['branch']['state'], () => void][] = [
    ['level with its upstream', 'up-to-date', () => trackUpstream(0)],
    ['without an upstream', 'not-applicable', () => {}],
    ['with a detached HEAD', 'not-applicable', () => {
      trackUpstream(2);
      git('checkout', '-q', '--detach');
    }],
  ];
  for (const [name, state, arrange] of branches) {
    test(`a branch ${name} has nothing to report`, () => {
      arrange();
      const advisory = build();
      assert.equal(advisory.branch.state, state);
      assert.equal(advisory.state, 'checked');
      assert.deepEqual(renderGitAdvisoryLines(advisory), [
        'Git findings:',
        '  nothing to report',
      ]);
    });
  }

  test('a branch behind its upstream is a finding that writes nothing', () => {
    trackUpstream(2);
    const before = fileTree(temp);
    const advisory = build();
    assert.deepEqual(advisory.branch, {
      state: 'behind',
      upstream: 'upstream',
      behind: 2,
    });
    assert.equal(advisory.finding_count, 1);
    assert.match(
      text(advisory),
      /branch: 2 commits behind upstream, according to local refs that may be old/,
    );
    assert.deepEqual(fileTree(temp), before);
  });

  test('a shallow clone makes no claim about the branch or the pins', () => {
    const oldPin = git('rev-parse', 'HEAD');
    const newPin = commit('new pin');
    makeShallow();
    const advisory = build(oldPin, newPin);
    assert.equal(advisory.branch.state, 'unknown');
    assert.equal(advisory.pins.state, 'unknown');
    assert.equal(advisory.state, 'incomplete');
    assert.equal(advisory.finding_count, 2);
    assert.match(text(advisory), /note: The branch could not be compared/);
    assert.match(text(advisory), /note: The old and new pins could not be/);
  });

  test('pins that share history have nothing to report', () => {
    const base = git('rev-parse', 'HEAD');
    const tip = commit('tip');
    git('checkout', '-q', '-b', 'side', base);
    const side = commit('side');
    for (const [oldPin, newPin] of [[base, tip], [tip, base], [tip, side]]) {
      const advisory = build(oldPin, newPin);
      assert.equal(advisory.pins.state, 'related');
      assert.equal(advisory.finding_count, 0);
    }
  });

  test('unrelated pins are separate histories, not a downgrade', () => {
    const oldPin = git('rev-parse', 'HEAD');
    git('checkout', '-q', '--orphan', 'restarted');
    const newPin = commit('restarted');
    let advisory = build(oldPin, newPin);
    assert.equal(advisory.pins.state, 'separate-histories');
    assert.equal(advisory.pins.old_pin_referenced, false);
    assert.equal(advisory.finding_count, 1);
    assert.match(text(advisory), /separate histories.* isn't a downgrade/);
    assert.match(text(advisory), /CHANGELOG\.md explains the new numbering/);
    assert.match(text(advisory), /the remote may no longer have it/);

    // An old tag often survives locally; the histories are still separate.
    git('tag', 'v0.6.0', oldPin);
    advisory = build(oldPin, newPin);
    assert.equal(advisory.finding_count, 1);
    assert.equal(advisory.pins.old_pin_referenced, true);
    assert.doesNotMatch(text(advisory), /may no longer have it/);
  });
});
