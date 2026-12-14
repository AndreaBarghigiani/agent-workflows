/**
 * Claude Code's project-record root for a checkout.
 *
 * In a linked worktree Claude keeps local MCP entries, switch-offs and
 * recorded approvals under the main checkout's record. Git tells the two
 * apart by giving the worktree a private git dir inside the common one.
 */
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { runGit } from './git.ts';

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The `projects` key Claude Code uses for this checkout. Ordinary
 * checkouts and submodules use their own root. A linked worktree uses the
 * parent of the common `.git` directory; when the common directory has
 * another name (for example a bare `project.git`) it is itself the key.
 * If Git cannot answer, treat the checkout as ordinary.
 */
export function claudeProjectRecordRoot(root: string): string {
  let answer: ReturnType<typeof runGit>;
  try {
    answer = runGit(root, [
      'rev-parse',
      '--path-format=absolute',
      '--git-dir',
      '--git-common-dir',
    ]);
  } catch {
    return real(root);
  }
  const [gitDir, commonDir] = answer.stdout.trim().split('\n');
  // Git before 2.31 doesn't know --path-format and prints it back.
  if (answer.status !== 0 || !isAbsolute(gitDir ?? '') || !isAbsolute(commonDir ?? '')) {
    return real(root);
  }
  const common = real(commonDir);
  if (real(gitDir) === common) return real(root);
  return basename(common) === '.git' ? dirname(common) : common;
}
