/**
 * Claude Code's project-record root for a checkout.
 *
 * In a linked worktree Claude keeps local MCP entries, switch-offs and
 * recorded approvals under the main checkout's record. Git tells the two
 * apart by giving the worktree a private git dir inside the common one.
 */
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { runGit } from './git.ts';

/**
 * `Path.resolve(strict=False)`: resolve the deepest existing ancestor and
 * append any missing components, matching the path handling nearby.
 */
function resolvePath(path: string): string {
  const absolute = resolve(path);
  let existing = absolute;
  const missing: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    missing.unshift(basename(existing));
    existing = parent;
  }
  const base = realpathSync(existing);
  return missing.length ? join(base, ...missing) : base;
}

/**
 * The `projects` key Claude Code uses for this checkout. Ordinary
 * checkouts and submodules use their own root. A linked worktree uses the
 * parent of the common `.git` directory; when the common directory has
 * another name (for example a bare `project.git`) it is itself the key.
 * If Git cannot answer, treat the checkout as ordinary.
 */
export function claudeProjectRecordRoot(root: string): string {
  const ownRoot = resolvePath(root);
  let gitDir = '';
  let commonDir = '';
  try {
    const result = runGit(root, [
      'rev-parse',
      '--path-format=absolute',
      '--git-dir',
      '--git-common-dir',
    ]);
    const lines = result.stdout.trim().split('\n');
    if (result.status === 0 && lines.length >= 2) {
      [gitDir, commonDir] = lines;
    }
  } catch {
    return ownRoot;
  }
  if (!gitDir || !commonDir) return ownRoot;
  const resolvedGitDir = resolvePath(gitDir);
  const resolvedCommonDir = resolvePath(commonDir);
  if (resolvedGitDir === resolvedCommonDir) return ownRoot;
  return basename(resolvedCommonDir) === '.git'
    ? resolvePath(dirname(resolvedCommonDir))
    : resolvedCommonDir;
}
