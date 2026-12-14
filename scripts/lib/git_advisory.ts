/**
 * Advisory Git findings for `update plan`: local-only facts about the
 * consumer branch and the relationship between the old and new pins.
 */
import type { GitResult } from './git.ts';

type RunGit = (root: string, args: string[]) => GitResult;

export interface GitAdvisoryInput {
  consumerRoot: string;
  libraryRoot: string;
  oldPin: string | null;
  newPin: string | null;
  run: RunGit;
}

export interface GitAdvisory {
  state: 'checked' | 'incomplete';
  finding_count: number;
  branch: {
    state: 'behind' | 'up-to-date' | 'not-applicable' | 'unknown';
    name: string | null;
    upstream: string | null;
    count: number | null;
    reason: string | null;
  };
  pins: {
    state: 'separate-histories' | 'related' | 'referenced' | 'not-applicable' | 'unknown';
    old: string | null;
    new: string | null;
    reason: string | null;
  };
  notes: string[];
}

function emptyBranch(): GitAdvisory['branch'] {
  return {
    state: 'not-applicable',
    name: null,
    upstream: null,
    count: null,
    reason: null,
  };
}

function emptyPins(
  old: string | null = null,
  newPin: string | null = null,
): GitAdvisory['pins'] {
  return { state: 'not-applicable', old, new: newPin, reason: null };
}

function emptyGitAdvisory(): GitAdvisory {
  return {
    state: 'checked',
    finding_count: 0,
    branch: emptyBranch(),
    pins: emptyPins(),
    notes: [],
  };
}

export function unavailableGitAdvisory(reason: string): GitAdvisory {
  const advisory = emptyGitAdvisory();
  advisory.state = 'incomplete';
  advisory.finding_count = 1;
  advisory.notes.push(`Git state could not be checked: ${reason}.`);
  return advisory;
}

const clean = (result: GitResult) => result.stdout.trim();

function branchFinding(run: RunGit, root: string): GitAdvisory['branch'] {
  const branch = emptyBranch();
  const unknown = (reason: string) => {
    branch.state = 'unknown';
    branch.reason = reason;
    return branch;
  };
  const shallow = run(root, ['rev-parse', '--is-shallow-repository']);
  if (shallow.status !== 0) return unknown('the shallow-clone state could not be read');
  if (clean(shallow) === 'true') return unknown('this is a shallow clone');

  const ref = run(root, ['symbolic-ref', '-q', '--short', 'HEAD']);
  if (ref.status === 1) {
    branch.reason = 'HEAD is detached';
    return branch;
  }
  if (ref.status !== 0) return unknown('the current branch could not be read');
  branch.name = clean(ref);

  const upstream = run(root, [
    'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}',
  ]);
  if (upstream.status !== 0) {
    branch.reason = 'the branch has no upstream';
    return branch;
  }
  branch.upstream = clean(upstream);

  const count = run(root, ['rev-list', '--count', 'HEAD..@{upstream}']);
  const behind = Number.parseInt(clean(count), 10);
  if (count.status !== 0 || Number.isNaN(behind)) {
    return unknown('the local upstream comparison could not be read');
  }
  branch.count = behind;
  branch.state = behind > 0 ? 'behind' : 'up-to-date';
  return branch;
}

function pinFinding(
  run: RunGit,
  root: string,
  oldPin: string | null,
  newPin: string | null,
): GitAdvisory['pins'] {
  const pins = emptyPins(oldPin, newPin);
  const unknown = (reason: string) => {
    pins.state = 'unknown';
    pins.reason = reason;
    return pins;
  };
  if (oldPin === null || newPin === null || oldPin === newPin) return pins;

  const shallow = run(root, ['rev-parse', '--is-shallow-repository']);
  if (shallow.status !== 0) return unknown('the library shallow-clone state could not be read');
  if (clean(shallow) === 'true') return unknown('the library is a shallow clone');
  for (const pin of [oldPin, newPin]) {
    if (run(root, ['cat-file', '-e', `${pin}^{commit}`]).status !== 0) {
      return unknown('the pin commits are not all present in local objects');
    }
  }

  for (const [before, after] of [[oldPin, newPin], [newPin, oldPin]]) {
    const ancestor = run(root, ['merge-base', '--is-ancestor', before, after]);
    if (ancestor.status === 0) {
      pins.state = 'related';
      return pins;
    }
    if (ancestor.status !== 1) {
      return unknown('the pin ancestry could not be read from local objects');
    }
  }

  const contained = run(root, [
    'for-each-ref', '--format=%(refname)', '--contains', oldPin,
    'refs/remotes', 'refs/tags',
  ]);
  if (contained.status !== 0) {
    return unknown('local remote-tracking refs and tags could not be read');
  }
  if (clean(contained) !== '') {
    pins.state = 'referenced';
    pins.reason = 'the old pin is contained in a local remote-tracking ref or tag';
    return pins;
  }
  pins.state = 'separate-histories';
  return pins;
}

/** Build the advisory from local refs and objects only. */
export function buildGitAdvisory(input: GitAdvisoryInput): GitAdvisory {
  const advisory = emptyGitAdvisory();
  advisory.branch = branchFinding(input.run, input.consumerRoot);
  advisory.pins = pinFinding(
    input.run, input.libraryRoot, input.oldPin, input.newPin,
  );
  advisory.finding_count =
    (advisory.branch.state === 'behind' ? 1 : 0) +
    (advisory.pins.state === 'separate-histories' ? 1 : 0);
  advisory.state =
    advisory.branch.state === 'unknown' || advisory.pins.state === 'unknown'
      ? 'incomplete'
      : 'checked';
  return advisory;
}

/** Human-readable lines for the titled advisory section. */
export function renderGitAdvisoryLines(git: GitAdvisory): string[] {
  const lines = ['Git findings:'];
  if (git.branch.state === 'behind') {
    lines.push(
      `  branch: the current branch is ${git.branch.count} commit` +
        `${git.branch.count === 1 ? '' : 's'} behind its upstream` +
        ' according to local refs; those refs may be old',
    );
  } else if (git.branch.state === 'unknown') {
    lines.push(`  branch: could not be checked — ${git.branch.reason}`);
  }
  if (git.pins.state === 'separate-histories') {
    lines.push(
      `  pins: old pin ${git.pins.old} and new pin ${git.pins.new}` +
        ' are separate histories, not a downgrade; CHANGELOG.md explains' +
        ' that version numbering restarts in this public home',
    );
  } else if (git.pins.state === 'unknown') {
    lines.push(`  pins: could not be checked — ${git.pins.reason}`);
  }
  if (lines.length === 1 && git.notes.length === 0) {
    lines.push('  nothing to report');
  }
  lines.push(...git.notes.map((note) => `  note: ${note}`));
  return lines;
}
