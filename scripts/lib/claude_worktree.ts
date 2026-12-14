/**
 * Claude Code's project-record root for a checkout.
 *
 * In a linked worktree Claude keeps local MCP entries, switch-offs and
 * recorded approvals under the main checkout's record. Git tells the two
 * apart by giving the worktree a private git dir inside the common one.
 */
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { runGit } from './git.ts';

export const CLAUDE_MAIN_LOCAL_SETTINGS =
  "the main checkout's .claude/settings.local.json";
export const CLAUDE_WORKTREE_LOCAL_SETTINGS =
  "the worktree's .claude/settings.local.json";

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

/**
 * The main checkout whose local settings Claude also reads, or null.
 *
 * Claude reads no main-checkout file on Windows, and none when the record
 * root has no `.git` entry — the bare-repository case, where the record key
 * is the bare directory itself rather than a checkout beside it.
 */
export function claudeMainLocalSettingsRoot(root: string): string | null {
  const recordRoot = claudeProjectRecordRoot(root);
  if (
    recordRoot === real(root) ||
    process.platform === 'win32' ||
    !existsSync(join(recordRoot, '.git'))
  ) {
    return null;
  }
  return recordRoot;
}
