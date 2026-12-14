/** Regular-file probes that never open the probed path. */
import { lstatSync, statSync, type Stats } from 'node:fs';

export type RegularFileProbe =
  | { state: 'absent' }
  | { state: 'file' }
  | { state: 'unusual'; description: string }
  | { state: 'error'; error: unknown };

function typeLabel(stats: Stats): string {
  if (stats.isDirectory()) return 'a directory';
  if (stats.isFIFO()) return 'a named pipe';
  if (stats.isSocket()) return 'a socket';
  if (stats.isBlockDevice()) return 'a block device';
  if (stats.isCharacterDevice()) return 'a character device';
  return 'an unusual file';
}

/**
 * Classify a path without following content into it. A symlink to a regular
 * file is a file; a dangling or non-file target is unusual rather than absent.
 */
export function probeRegularFile(path: string): RegularFileProbe {
  let lexical: Stats;
  try {
    lexical = lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'absent' };
    return { state: 'error', error };
  }

  let resolved: Stats;
  try {
    resolved = statSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (lexical.isSymbolicLink() && code === 'ENOENT') {
      return { state: 'unusual', description: 'a broken symbolic link' };
    }
    if (lexical.isSymbolicLink() && code === 'ELOOP') {
      return { state: 'unusual', description: 'a symbolic link loop' };
    }
    return { state: 'error', error };
  }
  if (resolved.isFile()) return { state: 'file' };
  const description = typeLabel(resolved);
  return {
    state: 'unusual',
    description: lexical.isSymbolicLink()
      ? `a symbolic link to ${description}`
      : description,
  };
}
