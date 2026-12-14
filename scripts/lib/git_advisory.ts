/**
 * Advisory Git findings for `update plan` (issue #56): whether the consumer
 * branch is behind its upstream, and whether the old and new pins share any
 * history. It reads local refs and objects only, so the caller's runner must
 * not fetch.
 */
import type { GitResult } from './git.ts';

export interface GitAdvisoryInput {
  consumerRoot: string;
  libraryRoot: string;
  oldPin: string | null;
  newPin: string | null;
  run: (root: string, args: string[]) => GitResult;
}

export interface GitAdvisory {
  /** `incomplete` when something below could not be checked. */
  state: 'checked' | 'incomplete';
  /** Things to review, including what could not be checked. */
  finding_count: number;
  branch: {
    state: 'behind' | 'up-to-date' | 'not-applicable' | 'unknown';
    upstream: string | null;
    /** Commits behind, according to local refs. */
    behind: number | null;
  };
  pins: {
    state: 'related' | 'separate-histories' | 'not-applicable' | 'unknown';
    /** Whether a local remote-tracking ref or tag still has the old pin. */
    old_pin_referenced: boolean | null;
  };
  notes: string[];
}

export function unavailableGitAdvisory(reason: string): GitAdvisory {
  return {
    state: 'incomplete',
    finding_count: 1,
    branch: { state: 'unknown', upstream: null, behind: null },
    pins: { state: 'unknown', old_pin_referenced: null },
    notes: [`Git state could not be checked: ${reason}.`],
  };
}

/** Build the advisory from local refs and objects only. */
export function buildGitAdvisory(input: GitAdvisoryInput): GitAdvisory {
  const { consumerRoot, libraryRoot, oldPin, newPin, run } = input;
  const notes: string[] = [];
  const isShallow = (root: string) =>
    run(root, ['rev-parse', '--is-shallow-repository']).stdout.trim() !==
      'false';

  const branch: GitAdvisory['branch'] = {
    state: 'not-applicable',
    upstream: null,
    behind: null,
  };
  // Fails for a detached HEAD and for a branch without an upstream.
  const upstream = run(consumerRoot, [
    'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}',
  ]);
  if (upstream.status === 0) {
    branch.upstream = upstream.stdout.trim();
    const count = run(consumerRoot, [
      'rev-list', '--count', 'HEAD..@{upstream}',
    ]);
    if (count.status !== 0 || isShallow(consumerRoot)) {
      branch.state = 'unknown';
      notes.push(
        'The branch could not be compared with its upstream, for example' +
          ' because this is a shallow clone.',
      );
    } else {
      branch.behind = Number(count.stdout.trim());
      branch.state = branch.behind > 0 ? 'behind' : 'up-to-date';
    }
  }

  const pins: GitAdvisory['pins'] = {
    state: 'not-applicable',
    old_pin_referenced: null,
  };
  if (oldPin !== null && newPin !== null && oldPin !== newPin) {
    // Exit 1 without output means no common commit at all.
    const base = run(libraryRoot, ['merge-base', oldPin, newPin]);
    if (base.status === 0) {
      pins.state = 'related';
    } else if (base.status === 1 && !isShallow(libraryRoot)) {
      pins.state = 'separate-histories';
      const refs = run(libraryRoot, [
        'for-each-ref', '--count=1', `--contains=${oldPin}`,
        'refs/remotes', 'refs/tags',
      ]);
      if (refs.status === 0) {
        pins.old_pin_referenced = refs.stdout.trim() !== '';
      }
    } else {
      pins.state = 'unknown';
      notes.push(
        'The old and new pins could not be compared, because this library' +
          ' clone lacks part of their history.',
      );
    }
  }

  return {
    state: notes.length > 0 ? 'incomplete' : 'checked',
    finding_count:
      Number(branch.state === 'behind') +
      Number(pins.state === 'separate-histories') +
      notes.length,
    branch,
    pins,
    notes,
  };
}

/** Human-readable lines for the titled advisory section. */
export function renderGitAdvisoryLines(git: GitAdvisory): string[] {
  const lines = ['Git findings:'];
  const { behind, upstream } = git.branch;
  if (git.branch.state === 'behind') {
    lines.push(
      `  branch: ${behind} commit${behind === 1 ? '' : 's'} behind` +
        ` ${upstream}, according to local refs that may be old; update the` +
        ' branch first, or this plan may describe work already done there',
    );
  }
  if (git.pins.state === 'separate-histories') {
    lines.push(
      '  pins: the old and new pins have separate histories, so a lower' +
        " version number isn't a downgrade; the library's CHANGELOG.md" +
        ' explains the new numbering' +
        (git.pins.old_pin_referenced === false
          ? '. No remote-tracking branch or tag in this clone contains the' +
            ' old pin, so the remote may no longer have it'
          : ''),
    );
  }
  if (lines.length === 1 && git.notes.length === 0) {
    lines.push('  nothing to report');
  }
  lines.push(...git.notes.map((note) => `  note: ${note}`));
  return lines;
}
