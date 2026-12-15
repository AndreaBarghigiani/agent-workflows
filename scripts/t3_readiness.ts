/**
 * TypeScript port of `scripts/t3_readiness.py` (issue #117): configure
 * optional T3 readiness and verify a consumer's declared checkout inputs.
 *
 * Runtime helpers (`install`, `memory_connections`, `setup_memory`) load
 * from the consumer's pinned library, the TypeScript module first: a pin
 * carrying only `*.py` helpers is reported as needing migration instead of
 * crashing. The generated bootstrap is the Node `.mjs` launcher and the
 * readiness action runs `node .agent-workflows-t3.mjs`; a Python-era
 * `.agent-workflows-t3.py` bootstrap or action is reported as needing
 * migration, never regenerated.
 */
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  closeSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runGit } from './lib/git.ts';
import {
  detectLegacyV2Artifacts,
  inspect_agents_memory_block,
} from './lib/memory_routing.ts';
import type { AgentsMemoryBlock } from './lib/memory_routing.ts';
import { pyDecodeUtf8 } from './lib/pyio.ts';
import {
  pyJsonLoads,
  jsonLoadsError,
  jsonLoadsErrorMessage,
  PyFloat,
} from './lib/pyloads.ts';
import {
  UnicodeDecodeError,
  ValueError,
  osErrorName,
} from './lib/pyerrors.ts';
import { pyRepr, pyStrRepr } from './lib/pyrepr.ts';
import { pyResolve } from './install.ts';

export const CONFIG = '.agent-workflows-t3.json';
export const BOOTSTRAP = '.agent-workflows-t3.py';
export const BOOTSTRAP_MJS = '.agent-workflows-t3.mjs';
// The managed action's identifier must fit T3's 24-character script-ID
// limit (issue #1); the retired 34-character id is still recognized as
// the same managed action and rewritten in place.
export const ACTION_ID = 'agent-workflows-ready';
export const LEGACY_ACTION_IDS: readonly string[] = [
  'agent-workflows-checkout-readiness',
];

/**
 * T3's script-ID rule for managed-action identifiers: 1-24 lowercase
 * letters, digits or hyphens, starting with a letter or digit.
 *
 * The rule is server-side: `planProjectCommand` applies it to every new
 * script id forwarded through a project update, while the `t3.json`
 * file contract carries no `id` field and the GUI import derives the
 * action ID from the name instead — so only the managed id is checked
 * here, never unrelated entries'. Sources:
 * packages/contracts/src/keybindings.ts (MAX_SCRIPT_ID_LENGTH,
 * SCRIPT_RUN_COMMAND_PATTERN) and
 * apps/server/src/orchestration-v2/ProjectCommands.ts at tag v0.1.12.
 */
export const ACTION_ID_MAX_LENGTH = 24;
const ACTION_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export function valid_action_id(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= ACTION_ID_MAX_LENGTH &&
    ACTION_ID_PATTERN.test(value)
  );
}

export function assert_valid_action_id(value: unknown): void {
  if (valid_action_id(value)) return;
  throw new ValueError(
    'Script IDs must be 1-24 lowercase letters, digits or hyphens, ' +
      `starting with a letter or digit: ${pyRepr(value)}` +
      (typeof value === 'string'
        ? ` (got ${value.length} characters)`
        : ''),
  );
}

const REQUIRED = ['base', 'choice', 'library', 'memory', 'profiles'];
const REQUIRED_SET = new Set(REQUIRED);
// Older configurations carried an explicit consumer skill selection and/or a
// memory enabled flag; the versioned toolkit model replaces both, so legacy
// "skills" arrays and legacy memory "enabled" booleans are accepted and
// ignored. The Basic Memory capability choice lives only in the installer's
// capabilities file; this configuration keeps preparation mechanics only.
const LEGACY_SET = new Set([...REQUIRED, 'skills']);
// Deterministic relocation target for a recorded routing source that cannot
// hold the tracked copy. Matches the established consumer convention: a
// Markdown copy of the generated routing outside the generated directory.
export const RELOCATED_ROUTING_SOURCE = '.agents/memory-routing.md';
const GENERATED_ROUTING = '.agents/memory/config.md';
const RESERVED_ROUTING_PATHS = new Set([
  '.agents/memory/config.md',     // the generated routing destination itself
  '.agents/memory/config.toml',   // the reviewed routing input
  '.agents/memory.toml',          // retired v1 routing artifacts
  '.agents/memory.local.toml',
]);

// --- Python value semantics ----------------------------------------------------

type Dict = Record<string, unknown> | Map<string, unknown>;

function isDict(value: unknown): value is Dict {
  if (value instanceof Map) return true;
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof PyFloat)
  );
}

/** `key in mapping` over either dict shape. */
function dictHas(mapping: Dict, key: string): boolean {
  return mapping instanceof Map
    ? mapping.has(key)
    : Object.hasOwn(mapping, key);
}

/** `mapping[key]` without the KeyError — callers check `dictHas` first. */
function dictGet(mapping: Dict, key: string): unknown {
  return mapping instanceof Map ? mapping.get(key) : mapping[key];
}

/** `mapping.get(key, default)`. */
function dictGetOr(mapping: Dict, key: string, fallback: unknown): unknown {
  return dictHas(mapping, key) ? dictGet(mapping, key) : fallback;
}

/** `mapping[key] = value` — insert or keep position, like Python dicts. */
function dictSet(mapping: Dict, key: string, value: unknown): void {
  if (mapping instanceof Map) mapping.set(key, value);
  else mapping[key] = value;
}

/** `for key in mapping` — insertion order like Python dicts. */
function dictKeys(mapping: Dict): string[] {
  return mapping instanceof Map ? [...mapping.keys()] : Object.keys(mapping);
}

/** `for key, value in mapping.items()` — insertion order. */
function dictItems(mapping: Dict): [string, unknown][] {
  return mapping instanceof Map
    ? [...mapping.entries()]
    : Object.keys(mapping).map((key) => [key, mapping[key]]);
}

/**
 * `{**mapping, key: value}` — a copy of `mapping` with `key` set; an
 * existing key keeps its position like Python's dict spread.
 */
function dictSpread(mapping: Dict, key: string, value: unknown): Dict {
  const copy = new Map<string, unknown>();
  for (const [k, member] of dictItems(mapping)) {
    copy.set(k, k === key ? value : member);
  }
  if (!copy.has(key)) copy.set(key, value);
  return copy;
}

// Python `str.strip()` whitespace: CPython's set includes \x1c-\x1f and
// \x85 (which JavaScript `\s` lacks) plus the Unicode separators — minus
// U+FEFF, which Python does not count as whitespace.
const PY_WS =
  '\t\n\v\f\r \x1c\x1d\x1e\x1f\x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004' +
  '\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000';
const PY_WS_CLASS =
  '\\t\\n\\v\\f\\r \\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029' +
  '\\u202f\\u205f\\u3000';
const PY_WS_RE = new RegExp(`[${PY_WS_CLASS}]+`, 'u');

/** Python `str.strip()` over the CPython whitespace set. */
function pyStrip(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && PY_WS.includes(text[start])) start += 1;
  while (end > start && PY_WS.includes(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

/** `text.split()` with no separator — runs of whitespace, ends stripped. */
function pySplit(text: string): string[] {
  const stripped = pyStrip(text);
  return stripped === '' ? [] : stripped.split(PY_WS_RE);
}

/** `text.splitlines()` — universal newlines, no keepends. */
function pySplitlines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split(/\r\n|\r|\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Python `sorted()` over strings — code-point order. */
function pySortedStrings(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => {
    const pa = [...a].map((c) => c.codePointAt(0)!);
    const pb = [...b].map((c) => c.codePointAt(0)!);
    const len = Math.min(pa.length, pb.length);
    for (let i = 0; i < len; i += 1) {
      if (pa[i] !== pb[i]) return pa[i] - pb[i];
    }
    return pa.length - pb.length;
  });
}

/**
 * The numeric tower Python's `==` shares across `bool`, `int` and `float`.
 */
function pyNumeric(value: unknown): bigint | number | undefined {
  if (typeof value === 'boolean') return value ? 1n : 0n;
  if (typeof value === 'bigint') return value;
  if (value instanceof PyFloat) value = value.value;
  if (typeof value === 'number') {
    return Number.isInteger(value) ? BigInt(value) : value;
  }
  return undefined;
}

/** `mapping == mapping` — key sets equal and each value `==`. */
function pyDictEq(a: Dict, b: Dict): boolean {
  const aKeys = dictKeys(a);
  if (aKeys.length !== dictKeys(b).length) return false;
  return aKeys.every(
    (key) => dictHas(b, key) && pyEq(dictGet(a, key), dictGet(b, key)),
  );
}

/** Python `==` over the JSON-shaped values this module compares. */
function pyEq(a: unknown, b: unknown): boolean {
  const na = pyNumeric(a);
  const nb = pyNumeric(b);
  if (na !== undefined && nb !== undefined) return na === nb;
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((member, index) => pyEq(member, b[index]))
    );
  }
  if (isDict(a) || isDict(b)) {
    return isDict(a) && isDict(b) && pyDictEq(a, b);
  }
  if (a === null || a === undefined || b === null || b === undefined) {
    return (
      (a === null || a === undefined) &&
      (b === null || b === undefined)
    );
  }
  return false;
}

// `shlex.split` — CPython 3.12 state machine with posix=True,
// punctuation_chars off, whitespace_split=True and commenters=''.
const SHLEX_WHITESPACE = ' \t\r\n';
const SHLEX_QUOTES = '\'"';

function shlexSplit(text: string): string[] {
  const words: string[] = [];
  let token = '';
  let state = ' '; // ' ' | 'a' | "'" | '"' | '\\'
  let escapedstate = ' ';
  let quoted = false;
  for (const nextchar of text) {
    if (state === ' ') {
      if (SHLEX_WHITESPACE.includes(nextchar)) {
        if (token !== '' || quoted) {
          words.push(token);
          token = '';
          quoted = false;
        }
        continue;
      }
      if (nextchar === '\\') {
        escapedstate = 'a';
        state = '\\';
      } else if (SHLEX_QUOTES.includes(nextchar)) {
        state = nextchar;
      } else {
        token += nextchar;
        state = 'a';
      }
      continue;
    }
    if (state === "'" || state === '"') {
      quoted = true;
      if (nextchar === state) {
        state = 'a';
      } else if (nextchar === '\\' && state === '"') {
        escapedstate = state;
        state = '\\';
      } else {
        token += nextchar;
      }
      continue;
    }
    if (state === '\\') {
      if (escapedstate !== 'a' && nextchar !== '\\' &&
          nextchar !== escapedstate) {
        token += '\\';
      }
      token += nextchar;
      state = escapedstate;
      continue;
    }
    // state 'a'
    if (SHLEX_WHITESPACE.includes(nextchar)) {
      state = ' ';
      if (token !== '' || quoted) {
        words.push(token);
        token = '';
        quoted = false;
      }
    } else if (SHLEX_QUOTES.includes(nextchar)) {
      state = nextchar;
    } else if (nextchar === '\\') {
      escapedstate = 'a';
      state = '\\';
    } else {
      token += nextchar;
    }
  }
  if (state === "'" || state === '"') {
    throw new ValueError('No closing quotation');
  }
  if (state === '\\') {
    throw new ValueError('No escaped character');
  }
  if (token !== '' || quoted) words.push(token);
  return words;
}

/** `str.casefold()` — full case folding for the fold-to-single mappings. */
const CASEFOLD_MULTI: Record<string, string> = {
  ß: 'ss', ẞ: 'ss', ﬀ: 'ff', ﬁ: 'fi', ﬂ: 'fl', ﬃ: 'ffi', ﬄ: 'ffl',
  ﬅ: 'st', ﬆ: 'st', և: 'եւ', ŉ: 'ʼn', ǰ: 'ǰ', ΐ: 'ΐ', ΰ: 'ΰ',
  բ: 'բ',
};

function pyCasefold(text: string): string {
  let out = '';
  for (const char of text) {
    const folded = CASEFOLD_MULTI[char];
    out += folded !== undefined ? folded : char.toLowerCase();
  }
  // Long s, Greek sigma final form and friends fold to another single char
  // that toLowerCase leaves alone.
  return out
    .replace(/ſ/g, 's')
    .replace(/ς/g, 'σ')
    .replace(/ẛ/g, 'ṡ')
    .replace(/ι/g, 'ι')
    .replace(/İ/g, 'i̇');
}

// --- Decoding -------------------------------------------------------------------

/** `json.loads` raising `ValueError` carrying the CPython error text. */
function jsonLoads(text: string): unknown {
  const error = jsonLoadsError(text);
  if (error !== null) {
    throw new ValueError(jsonLoadsErrorMessage(text, error));
  }
  return pyJsonLoads(text);
}

/** `json.detect_encoding` — BOMs, then the null-byte sniffing CPython uses. */
function detectJsonEncoding(data: Uint8Array): string {
  const starts = (bom: number[]) =>
    bom.length <= data.length && bom.every((b, i) => data[i] === b);
  if (starts([0, 0, 0xfe, 0xff]) || starts([0xff, 0xfe, 0, 0])) return 'utf-32';
  if (starts([0xfe, 0xff]) || starts([0xff, 0xfe])) return 'utf-16';
  if (starts([0xef, 0xbb, 0xbf])) return 'utf-8-sig';
  if (data.length >= 4) {
    if (data[0] === 0) {
      return data[1] === 0 ? 'utf-32-be' : 'utf-16-be';
    }
    if (data[1] === 0) {
      return data[0] === 0 ? 'utf-32-le' : 'utf-16-le';
    }
  } else if (data.length === 2) {
    if (data[0] === 0) return 'utf-16-be';
    if (data[1] === 0) return 'utf-16-le';
  }
  return 'utf-8';
}

function decodeBytes(data: Uint8Array, encoding: string): string {
  try {
    switch (encoding) {
      case 'utf-32':
      case 'utf-32-be':
      case 'utf-32-le': {
        const little =
          encoding === 'utf-32-le' ||
          (encoding === 'utf-32' && data[0] === 0xff);
        const start = encoding === 'utf-32' ? 4 : 0;
        let out = '';
        for (let i = start; i + 4 <= data.length; i += 4) {
          const code = little
            ? data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) |
              (data[i + 3] << 24)
            : (data[i] << 24) | (data[i + 1] << 16) | (data[i + 2] << 8) |
              data[i + 3];
          out += String.fromCodePoint(code >>> 0);
        }
        return out;
      }
      case 'utf-16':
      case 'utf-16-le':
      case 'utf-16-be': {
        const label =
          encoding === 'utf-16-be'
            ? 'utf-16be'
            : encoding === 'utf-16-le'
              ? 'utf-16le'
              : data[0] === 0xfe
                ? 'utf-16be'
                : 'utf-16le';
        return new TextDecoder(label, { fatal: true }).decode(
          data.subarray(encoding === 'utf-16' ? 2 : 0),
        );
      }
      case 'utf-8-sig':
        return pyDecodeUtf8(data.subarray(3));
      default:
        return pyDecodeUtf8(data);
    }
  } catch (error) {
    if (error instanceof UnicodeDecodeError) throw error;
    const renamed = new UnicodeDecodeError(
      `'${encoding}' codec can't decode bytes: ${String(error)}`,
    );
    throw renamed;
  }
}

/** `json.loads(bytes)` — encoding-detected like CPython's decoder. */
function jsonLoadsBytes(data: Uint8Array): unknown {
  const text = decodeBytes(data, detectJsonEncoding(data));
  return jsonLoads(text);
}

// --- Filesystem helpers ---------------------------------------------------------

const OS_ERRNO: Record<string, [number, string]> = {
  ENOENT: [2, 'No such file or directory'],
  ENOTDIR: [20, 'Not a directory'],
  EISDIR: [21, 'Is a directory'],
  EEXIST: [17, 'File exists'],
  EACCES: [13, 'Permission denied'],
  EPERM: [1, 'Operation not permitted'],
  ELOOP: [40, 'Too many levels of symbolic links'],
  ENAMETOOLONG: [36, 'File name too long'],
};

/** `str(OSError)` for a Node errno error. */
function pyOsError(error: unknown): Error {
  const errno = error as NodeJS.ErrnoException;
  const pair = errno?.code !== undefined ? OS_ERRNO[errno.code] : undefined;
  if (pair === undefined) return error as Error;
  const [number, strerror] = pair;
  const suffix = errno?.path !== undefined ? `: '${errno.path}'` : '';
  const renamed = new Error(`[Errno ${number}] ${strerror}${suffix}`);
  renamed.name = osErrorName(error);
  return renamed;
}

/** Wrap a Node errno error in the CPython `OSError` text. */
function tryFs<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw pyOsError(error);
  }
}

/**
 * `Path(path).read_text()` where Python lets the `OSError` propagate —
 * like `readText`, but the raw `readFileSync` errno error reaches
 * `pyOsError` with its code/path, so `str(error)` keeps CPython's
 * `[Errno N]` wording. `readText`'s rename drops both fields.
 */
function readTextErrno(path: string): string {
  let text: string;
  try {
    text = pyDecodeUtf8(readFileSync(path));
  } catch (error) {
    if (error instanceof UnicodeDecodeError) throw error;
    throw pyOsError(error);
  }
  return text.replace(/\r\n?/g, '\n');
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isSym(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Whether `error` lands in Python's `except (ValueError, OSError)`. */
function isValueOrOSError(error: unknown): boolean {
  const named = error as Error | undefined;
  return (
    error instanceof ValueError ||
    named?.name === 'UnicodeDecodeError' ||
    named?.name === 'OSError' ||
    named?.name === 'FileNotFoundError' ||
    named?.name === 'NotADirectoryError' ||
    named?.name === 'IsADirectoryError' ||
    named?.name === 'FileExistsError' ||
    named?.name === 'PermissionError'
  );
}

/** `str(error)` for embedding in diagnostic messages. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// --- PurePosixPath subset --------------------------------------------------------

function purePath(value: string): {
  absolute: boolean;
  parts: string[];
  asPosix: string;
} {
  const absolute = value.startsWith('/');
  const parts = value.split('/').filter((part) => part !== '' && part !== '.');
  let asPosix = (absolute ? '/' : '') + parts.join('/');
  if (asPosix === '') asPosix = absolute ? '/' : '.';
  return { absolute, parts, asPosix };
}

// --- Port ------------------------------------------------------------------------

function git(root: string, args: string[]): string {
  const result = runGit(root, args);
  if (result.status) {
    throw new ValueError(
      pyStrip(result.stderr) || `git ${args.join(' ')} failed`,
    );
  }
  return pyStrip(result.stdout);
}

export function relative_path(relative_: unknown): string[] {
  if (
    typeof relative_ !== 'string' ||
    relative_ === '' ||
    [...relative_].some((c) => c.codePointAt(0)! < 32)
  ) {
    throw new ValueError(`Invalid relative path: ${pyRepr(relative_)}`);
  }
  const path = purePath(relative_);
  if (
    path.absolute ||
    path.parts.length === 0 ||
    path.parts.includes('..') ||
    path.asPosix !== relative_
  ) {
    throw new ValueError(`Unsafe or non-normalized path: ${relative_}`);
  }
  return path.parts;
}

export function safe_path(
  root: string,
  relative_: unknown,
  options: { allowMissing?: boolean; allowLeafSymlink?: boolean } = {},
): string {
  const { allowMissing = false, allowLeafSymlink = false } = options;
  const parts = relative_path(relative_);
  let cursor = root;
  for (let index = 0; index < parts.length; index += 1) {
    cursor = join(cursor, parts[index]);
    if (
      isSym(cursor) &&
      !(allowLeafSymlink && index === parts.length - 1)
    ) {
      throw new ValueError(`Symlink path is not allowed: ${cursor}`);
    }
    if (index < parts.length - 1 && existsSync(cursor) && !isDir(cursor)) {
      throw new ValueError(`Parent path is not a directory: ${cursor}`);
    }
  }
  if (!allowMissing && !existsSync(cursor)) {
    throw new ValueError(`Missing path: ${cursor}`);
  }
  return cursor;
}

export function validate_config(data: unknown): Dict {
  const keys = isDict(data) ? new Set(dictKeys(data)) : new Set<string>();
  const exact = (wanted: Set<string>) =>
    keys.size === wanted.size && [...wanted].every((k) => keys.has(k));
  const choice = isDict(data) ? dictGetOr(data, 'choice', null) : null;
  if (
    !isDict(data) ||
    (!exact(REQUIRED_SET) && !exact(LEGACY_SET)) ||
    (choice !== 'enabled' && choice !== 'declined')
  ) {
    throw new ValueError(
      `${CONFIG} must declare exactly ` +
        `['base', 'choice', 'library', 'memory', 'profiles'] ` +
        `(a legacy skills array is ignored) and an enabled/declined choice`,
    );
  }
  if (choice === 'declined') return data;
  // Validate every selected input before recording a choice or preparing
  // assets.
  relative_path(dictGet(data, 'library'));
  const base = dictGet(data, 'base');
  if (
    typeof base !== 'string' ||
    base === '' ||
    base.startsWith('-')
  ) {
    throw new ValueError(
      'Enabled configuration needs an explicit base ref or commit',
    );
  }
  const profiles = dictGet(data, 'profiles');
  if (!Array.isArray(profiles)) {
    throw new ValueError('profiles must be an explicit array');
  }
  for (const name of profiles) {
    const last = typeof name === 'string' ? basename(name) : name;
    if (
      typeof name !== 'string' ||
      name === '' ||
      last !== name ||
      !name.endsWith('.toml')
    ) {
      throw new ValueError(`Invalid selected profile: ${pyRepr(name)}`);
    }
  }
  if (profiles.length !== new Set(profiles).size) {
    throw new ValueError('Duplicate selected profile');
  }
  const memory = dictGet(data, 'memory');
  const memoryKeys = isDict(memory) ? new Set(dictKeys(memory)) : new Set();
  const memoryOk =
    (memoryKeys.size === 1 && memoryKeys.has('routing_source')) ||
    (memoryKeys.size === 2 &&
      memoryKeys.has('enabled') &&
      memoryKeys.has('routing_source'));
  if (!isDict(memory) || !memoryOk) {
    throw new ValueError(
      'memory must declare routing_source (a legacy enabled boolean is tolerated)',
    );
  }
  if (
    dictHas(memory, 'enabled') &&
    typeof dictGet(memory, 'enabled') !== 'boolean'
  ) {
    throw new ValueError('memory enabled must be a boolean');
  }
  if (dictGet(memory, 'routing_source') !== null) {
    relative_path(dictGet(memory, 'routing_source'));
  }
  if (
    dictGetOr(memory, 'enabled', undefined) === false &&
    dictGet(memory, 'routing_source') !== null
  ) {
    throw new ValueError(
      'Memory-disabled configuration must set routing_source to null',
    );
  }
  return data;
}

export function load(root: string): Dict {
  const path = safe_path(root, CONFIG);
  if (!isFile(path)) {
    throw new ValueError(
      `Missing or unsafe ${CONFIG}; make an explicit T3 choice first`,
    );
  }
  return validate_config(jsonLoads(readTextErrno(path)));
}

function check_base(root: string, data: Dict): void {
  if (pyResolve(git(root, ['rev-parse', '--show-toplevel'])) !== root) {
    throw new ValueError('Use the active consumer worktree root');
  }
  const base = dictGet(data, 'base') as string;
  try {
    const resolved = git(root, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${base}^{commit}`,
    ]);
    git(root, ['merge-base', '--is-ancestor', resolved, 'HEAD']);
  } catch (error) {
    if (error instanceof ValueError) {
      throw new ValueError(
        `Expected base ${pyStrRepr(base)} is unavailable or not an ancestor; ` +
          'review local/remote or stack base',
      );
    }
    throw error;
  }
}

export function pinned_library(root: string, data: Dict): string {
  const library = safe_path(root, dictGet(data, 'library'));
  const modules = safe_path(root, '.gitmodules');
  if (!isFile(modules)) {
    throw new ValueError('Missing consumer .gitmodules');
  }
  for (const args of [
    ['diff', '--quiet', '--', '.gitmodules'],
    ['diff', '--cached', '--quiet', 'HEAD', '--', '.gitmodules'],
  ]) {
    git(root, args);
  }
  const rel = dictGet(data, 'library') as string;
  const entries = git(root, ['ls-files', '-s', '-z', '--', rel])
    .split('\0')
    .filter((line) => line !== '');
  const headEntries = git(root, ['ls-tree', '-z', 'HEAD', '--', rel])
    .split('\0')
    .filter((line) => line !== '');
  if (entries.length !== 1 || headEntries.length !== 1) {
    throw new ValueError(
      "Declared library must be the checkout's tracked gitlink",
    );
  }
  const tab1 = entries[0].indexOf('\t');
  const tab2 = headEntries[0].indexOf('\t');
  if (tab1 < 0 || tab2 < 0) {
    throw new ValueError('not enough values to unpack (expected 2, got 1)');
  }
  const indexInfo = entries[0].slice(0, tab1);
  const indexPath = entries[0].slice(tab1 + 1);
  const headInfo = headEntries[0].slice(0, tab2);
  const headPath = headEntries[0].slice(tab2 + 1);
  if (
    pySplit(indexInfo)[0] !== '160000' ||
    pySplit(headInfo)[0] !== '160000' ||
    pySplit(indexInfo)[2] !== '0' ||
    indexPath !== rel ||
    headPath !== rel
  ) {
    throw new ValueError(
      'Declared library must be a committed, unconflicted gitlink',
    );
  }
  const pin = pySplit(headInfo)[2];
  if (pySplit(indexInfo)[1] !== pin) {
    throw new ValueError(
      'Library index pin differs from committed HEAD; review the pin',
    );
  }
  if (
    !existsSync(join(library, '.git')) ||
    pyResolve(git(library, ['rev-parse', '--show-toplevel'])) !== library
  ) {
    throw new ValueError(
      'Declared library is uninitialized; run the generated root bootstrap',
    );
  }
  if (git(library, ['rev-parse', 'HEAD']) !== pin) {
    throw new ValueError(
      'Library HEAD differs from the committed gitlink; preserve and review',
    );
  }
  if (git(library, ['status', '--porcelain', '--untracked-files=all'])) {
    throw new ValueError(
      'Pinned library is dirty; preserve and review local changes',
    );
  }
  // Also reject unresolved pins elsewhere; never repair another submodule
  // implicitly.
  const status = runGit(root, ['submodule', 'status', '--recursive']);
  if (
    status.status ||
    pySplitlines(status.stdout).some((line) =>
      ['-', '+', 'U'].includes(line.slice(0, 1)),
    )
  ) {
    throw new ValueError(
      'A pinned submodule is uninitialized, mismatched or conflicted; ' +
        'review the declared pins',
    );
  }
  return library;
}

type HelperModule = Record<string, unknown>;

/**
 * `load_helper(library, name)` — the pinned `scripts/<stem>.ts` module.
 * `name` stays the Python filename so call sites match the Python port; a
 * pin carrying only `scripts/<name>` is a caught `ValueError` naming the
 * needed migration, never an uncaught exception or a traceback.
 */
async function load_helper(
  library: string,
  name: string,
): Promise<HelperModule> {
  const stem = name.replace(/\.py$/, '');
  const tsCandidate = safe_path(library, `scripts/${stem}.ts`, {
    allowMissing: true,
  });
  if (!existsSync(tsCandidate)) {
    // Raises `Missing path:` for a missing helper or the same safe_path
    // diagnostics for an unsafe `.py` file.
    safe_path(library, `scripts/${name}`);
    throw new ValueError(
      `Pinned ${name} needs migration to ${stem}.ts`,
    );
  }
  if (!isFile(tsCandidate)) {
    const renamed = new Error(
      `[Errno 21] Is a directory: '${tsCandidate}'`,
    );
    renamed.name = 'IsADirectoryError';
    throw renamed;
  }
  return (await import(pathToFileURL(tsCandidate).href)) as HelperModule;
}

function installer(library: string): Promise<HelperModule> {
  return load_helper(library, 'install.py');
}

/**
 * `json.dumps(value, indent=2)` — the sibling `memory_connections.ts`
 * resolved lazily through the `load_helper` checks. A serializing path on
 * a pin missing the helper reports `Missing path:` or the needed migration
 * instead of `ERR_MODULE_NOT_FOUND`; a `--check` that never serializes
 * never evaluates the import.
 */
async function jsonDumps(value: unknown): Promise<string> {
  const pin = dirname(dirname(fileURLToPath(import.meta.url)));
  const module = await load_helper(pin, 'memory_connections.py');
  if (typeof module.jsonDumps !== 'function') {
    throw new ValueError(
      'Pinned memory_connections.ts lacks jsonDumps; review the library pin',
    );
  }
  return (module.jsonDumps as (member: unknown) => string)(value);
}

/**
 * Load the pinned `setup_memory.ts` for shared generated-routing checks.
 * The pinned `setup_memory.ts` resolves `memory_connections.ts` itself at
 * import time; loading that helper first reports a `.py`-only pin as a
 * needed migration and a pin missing both files as the `safe_path`
 * missing-path error, never a module resolution crash.
 */
async function legacyConnectionClients(
  library: string,
  project: string,
): Promise<string[]> {
  try {
    const conn = await load_helper(library, 'memory_connections.py');
    const mem = await load_helper(library, 'setup_memory.py');
    const select = mem.connection_selection as
      | ((root: string) => [string[], string, string] | null)
      | undefined;
    if (typeof select === 'function') {
      try {
        const selected = select(project);
        if (selected) return selected[0];
      } catch {
        // Stale or customized generated config.md: inspect config.toml
        // directly when present so the opt-in keeps blocking migration advice.
      }
    }
    const toml = safe_path(project, '.agents/memory/config.toml', {
      allowMissing: true,
    });
    const parse = mem.parse_routing as
      | ((content: string, origin: string) => Dict)
      | undefined;
    const configData = mem.config_data as ((parsed: Dict) => Dict) | undefined;
    const clients = conn.connectionClients as
      | ((data: Dict) => unknown)
      | undefined;
    if (
      isFile(toml) &&
      typeof parse === 'function' &&
      typeof configData === 'function' &&
      typeof clients === 'function'
    ) {
      const parsed = configData(
        parse(readTextErrno(toml), '.agents/memory/config.toml'),
      );
      const listed = clients(parsed);
      return Array.isArray(listed) ? (listed as string[]) : [];
    }
  } catch {
    // Older pins or malformed TOML/marker fall back to default guidance.
  }
  return [];
}

function legacyMigrationNote(
  connClients: string[],
  migrateCommand: string,
): string {
  if (connClients.length) {
    return (
      'NOTE: this checkout opts into generated [connection] client files' +
      ` (${connClients.join(', ')}), which propagate to fresh worktrees` +
      ' through the legacy v2 .agents/memory/config.md marker chain while' +
      ' config.toml stays git-ignored — keep the legacy v2 layout until' +
      ' Basic Memory connections move off [connection], or remove' +
      ' [connection] and reconcile its generated files and ignore entries' +
      ' before migrating (see docs/memory/migration.md)'
    );
  }
  return (
    'NOTE: Basic Memory vault routing can move into a tracked' +
    ` AGENTS.md block; run \`${migrateCommand}\` and record` +
    ` memory.routing_source: null in ${CONFIG}; see docs/memory/migration.md`
  );
}

async function memory_helper(
  library: string,
  install: HelperModule,
): Promise<HelperModule> {
  void install;
  // The pinned `setup_memory.ts` resolves `memory_connections.ts` at
  // import time; loading it through the helper path first reports a
  // missing or Python-only pin as a caught `ValueError`, never a module
  // resolution crash.
  await load_helper(library, 'memory_connections.py');
  const module = await load_helper(library, 'setup_memory.py');
  if (typeof module.expected_instructions !== 'function') {
    throw new ValueError(
      'Pinned setup_memory.py cannot classify generated routing; ' +
        'review the library pin',
    );
  }
  return module;
}

type WriteEntry = [string, 'link' | 'file', string | Buffer];

/**
 * The partial-migration diagnostic every readiness mode reports when the
 * tracked AGENTS.md memory block already carries the vault routing while
 * `memory.routing_source` in `.agent-workflows-t3.json` still names a
 * legacy source — regardless of whether that file still exists or was
 * removed. The owner re-records the enabled choice with
 * `memory.routing_source: null`; `record_choice` validates the new data,
 * so `--replace-choice` transitions cleanly.
 */
export function partialMigrationDiagnostic(sourceName: string): string {
  return (
    'The tracked AGENTS.md memory block already carries the vault' +
    ` routing, but memory.routing_source in ${CONFIG} still names` +
    ` ${sourceName}; record the enabled choice again with` +
    ' `t3_readiness --project . --record-choice enabled' +
    ' --replace-choice --config-file <reviewed-t3-inputs.json>`' +
    ' carrying memory.routing_source: null (see' +
    ' docs/memory/migration.md)'
  );
}

/**
 * Preflight the complete derived toolkit; return only missing asset writes.
 */
async function prerequisites(
  root: string,
  data: Dict,
  allowMissing = false,
  checkNullRouting = true,
): Promise<[string, WriteEntry[]]> {
  check_base(root, data);
  const library = pinned_library(root, data);
  const install = await installer(library);
  const instructions = safe_path(root, 'AGENTS.md');
  if (!isFile(instructions)) {
    throw new ValueError('Missing consumer AGENTS.md');
  }
  // The installer's capabilities file is the only record of the Basic Memory
  // choice; the T3 configuration carries preparation mechanics only. An
  // unknown choice cannot derive the expected toolkit, so refuse it.
  const recorded = (
    install.read_capabilities as (project: string) => string | null
  )(root);
  if (recorded === null) {
    throw new ValueError(
      `Memory choice not recorded in ${install.CAPABILITIES_FILE};` +
        ' record it with node .agent-workflows/bin/agent-workflows.ts' +
        ' install --memory enabled or --memory declined' +
        ' before T3 preparation',
    );
  }
  const enabled = recorded === 'enabled';
  const legacyEnabled = dictGetOr(
    dictGet(data, 'memory') as Dict,
    'enabled',
    null,
  );
  if (legacyEnabled !== null && legacyEnabled !== enabled) {
    throw new ValueError(
      `Legacy memory enabled flag in ${CONFIG} conflicts with the` +
        ` recorded choice in ${install.CAPABILITIES_FILE}; review the choice`,
    );
  }
  const [installedNames, referenceNames] = (
    install.toolkit as (source: string, memory?: boolean) => [string[], string[]]
  )(library, enabled);
  const writes: WriteEntry[] = [];
  for (const name of installedNames) {
    const src = safe_path(library, `.agents/skills/${name}`);
    if (!isFile(join(src, 'SKILL.md'))) {
      throw new ValueError(`Pinned skill metadata missing: ${name}`);
    }
    const dest = safe_path(root, `.agents/skills/${name}`, {
      allowMissing: true,
      allowLeafSymlink: true,
    });
    if (isSym(dest)) {
      if (!existsSync(dest) || pyResolve(dest) !== src) {
        throw new ValueError(
          `Selected skill link points to the wrong source: ${dest}`,
        );
      }
    } else if (existsSync(dest)) {
      throw new ValueError(
        `Local skill override: ${dest}; exclude it from the managed selection`,
      );
    } else {
      writes.push([dest, 'link', src]);
    }
  }
  if (referenceNames.length) {
    // The installer owns this format; do not duplicate its managed template.
    const block = (
      install.reference_block as (
        source: string,
        project: string,
        names: string[],
      ) => string
    )(library, root, pySortedStrings(referenceNames));
    if (!readTextErrno(instructions).includes(block)) {
      throw new ValueError(
        'Reference-only pointer differs; review AGENTS.md using the normal installer',
      );
    }
  }
  for (const name of dictGet(data, 'profiles') as string[]) {
    const src = safe_path(library, `.codex/agents/${name}`);
    if (!isFile(src)) {
      throw new ValueError(`Pinned profile missing: ${name}`);
    }
    const dest = safe_path(root, `.codex/agents/${name}`, {
      allowMissing: true,
      allowLeafSymlink: true,
    });
    if (isSym(dest)) {
      if (!existsSync(dest) || pyResolve(dest) !== src) {
        throw new ValueError(
          `Selected profile link points to the wrong source: ${dest}`,
        );
      }
    } else if (existsSync(dest)) {
      if (!isFile(dest)) {
        throw new ValueError(
          `Selected profile conflicts with a non-file: ${dest}`,
        );
      }
      // Regular local profile overrides are explicitly preserved.
    } else {
      writes.push([dest, 'link', src]);
    }
  }
  if (enabled) {
    const sourceName = dictGet(
      dictGet(data, 'memory') as Dict,
      'routing_source',
    ) as string | null;
    // Tracked AGENTS.md vault routing (issue #93): when the managed
    // memory block carries the vault scopes, the checkout needs no
    // generated config.md read, write or routing-source copy at all.
    const agentsBlock = inspect_agents_memory_block(
      readTextErrno(instructions),
      'AGENTS.md',
    );
    const trackedRouting = agentsBlock.state === 'vault_routing';
    if (trackedRouting && sourceName === null) {
      if (checkNullRouting) {
        const problem = agentsTrackedRoutingProblem(
          root,
          agentsBlock.current,
        );
        if (problem !== null) throw new ValueError(problem);
      }
    } else if (trackedRouting) {
      // A partially migrated consumer: the block already carries the
      // routing while the manifest still names a legacy source —
      // whether that file still exists or was removed. The owner
      // re-records the enabled choice with memory.routing_source: null
      // rather than copying a legacy file back into place.
      throw new ValueError(
        partialMigrationDiagnostic(sourceName as string),
      );
    } else {
      // Every other combination keeps the legacy v2 mechanics: no
      // tracked block — a missing block or the generated-pointer
      // states — so the routing source mechanics still apply.
      const target = safe_path(root, '.agents/memory/config.md', {
        allowMissing: true,
      });
      if (sourceName === null && checkNullRouting) {
        const problem = nullGeneratedRoutingProblem(root);
        if (problem !== null) throw new ValueError(problem);
      }
      let content: Buffer | null = null;
      if (sourceName !== null) {
        const source = safe_path(root, sourceName, { allowMissing: true });
        const reconcile = (
          install.repair_command as (
            source: string,
            project: string,
            script?: string,
            options?: string[],
          ) => string
        )(library, root, 't3_readiness.py', ['--reconcile-routing-source']);
        if (!existsSync(source)) {
          let remedy: string;
          if (existsSync(target)) {
            remedy =
              'repair from the consumer root: ' +
              `\`${reconcile}\`; it` +
              ' writes the tracked source with the current' +
              ' generated routing bytes';
          } else {
            const memoryRepair = (
              install.repair_command as (
                source: string,
                project: string,
                script?: string,
                options?: string[],
              ) => string
            )(library, root, 'setup_memory.py');
            remedy =
              'restore the generated routing first with' +
              ` \`${memoryRepair}\` (reviewed --portable input` +
              ' when routing is unconfigured), then reconcile';
          }
          throw new ValueError(
            `Routing source ${sourceName} recorded in ${CONFIG}` +
              ' memory.routing_source is missing;' +
              ` ${remedy}`,
          );
        }
        if (source === target) {
          throw new ValueError(
            `Routing source ${sourceName} recorded in ${CONFIG}` +
              ' memory.routing_source conflicts with the generated destination;' +
              ` repair from the consumer root: \`${reconcile}\``,
          );
        }
        if (!isFile(source)) {
          throw new ValueError(
            `Routing source ${sourceName} recorded in ${CONFIG}` +
              ' memory.routing_source must be a separate, reviewed' +
              ' non-secret file',
          );
        }
        content = tryFs(() => readFileSync(source));
      }
      if (existsSync(target)) {
        if (!isFile(target)) {
          throw new ValueError('Memory routing conflicts with a non-file');
        }
        if (
          content !== null &&
          !tryFs(() => readFileSync(target)).equals(content)
        ) {
          const reconcile = (
            install.repair_command as (
              source: string,
              project: string,
              script?: string,
              options?: string[],
            ) => string
          )(library, root, 't3_readiness.py', ['--reconcile-routing-source']);
          throw new ValueError(
            'Generated routing .agents/memory/config.md differs from' +
              ` source ${sourceName} recorded in ${CONFIG}` +
              ' memory.routing_source; repair from the consumer root:' +
              ` \`${reconcile}\`; it rewrites the tracked source with the` +
              ' generated bytes and refuses customized generated' +
              ' routing, which stays reviewed setup_memory territory',
          );
        }
      } else if (content === null) {
        throw new ValueError(
          'Memory routing missing and memory.routing_source is null in' +
            ` ${CONFIG}; declare an explicit reviewed non-secret` +
            ' routing_source (see docs/t3-checkout-readiness.md)',
        );
      } else {
        writes.push([target, 'file', content]);
      }
    }
  }
  if (writes.length && !allowMissing) {
    throw new ValueError(
      `Declared prerequisite missing: ${relative(root, writes[0][0])}; ` +
        'run the generated launcher or --prepare',
    );
  }
  return [library, writes];
}

export function action(): Dict {
  // The generated identifier must satisfy T3's script-ID rule; a
  // generation-time assertion keeps a future rename from emitting an
  // action every consumer import refuses.
  assert_valid_action_id(ACTION_ID);
  const command = `node ${BOOTSTRAP_MJS}`;
  return new Map<string, unknown>([
    ['id', ACTION_ID],
    ['name', 'Agent workflows checkout readiness'],
    ['command', command],
    ['icon', 'configure'],
    ['runOnWorktreeCreate', true],
    ['runOnSettle', false],
    ['async', false],
  ]);
}

/**
 * The managed action under any of its identifiers: an entry whose `id`
 * is `ACTION_ID` or a retired `LEGACY_ACTION_IDS` member is compared
 * with the current `id`; every other entry is returned unchanged.
 */
function with_managed_id(item: Dict): Dict {
  const id = dictGetOr(item, 'id', null);
  return id === ACTION_ID || LEGACY_ACTION_IDS.includes(id as string)
    ? dictSpread(item, 'id', ACTION_ID)
    : item;
}

/** Shell tokens of a command, or null when it is not valid shell syntax. */
function command_tokens(command: unknown): string[] | null {
  try {
    return shlexSplit(String(command ?? ''));
  } catch (error) {
    if (error instanceof ValueError) return null;
    throw error;
  }
}

/**
 * Whether `command` keeps the generated launcher invocation and
 * composes additional work after it — the consumer-owned composition
 * ``action_plan`` preserves byte-for-byte.
 */
function composed_command(command: unknown): boolean {
  const tokens = command_tokens(command);
  return (
    tokens !== null &&
    tokens.length > 3 &&
    tokens[0] === 'node' &&
    tokens[1] === BOOTSTRAP_MJS &&
    tokens[2] === '&&'
  );
}

/**
 * Whether a captured T3 command runs the given root launcher: alone or
 * followed by `&&` work, with or without a leading `./`. A command that only
 * mentions the launcher, or could hide its failure, does not qualify.
 */
function runs_launcher(
  command: unknown,
  runtime: string,
  launcher: string,
): boolean {
  const tokens = command_tokens(command);
  if (tokens === null || tokens[0] !== runtime) return false;
  if (tokens[1] !== launcher && tokens[1] !== `./${launcher}`) return false;
  return tokens.length === 2 || (tokens.length > 3 && tokens[2] === '&&');
}

/**
 * Whether a t3.json script entry is the managed readiness action still
 * carrying the Python-era launcher command — the exact entry
 * ``--configure-action`` rewrites in place. An unrelated script that
 * happens to use the same command does not qualify.
 */
export function python_era_action(item: unknown): boolean {
  if (!isDict(item)) return false;
  const expected = action();
  return (
    dictGetOr(item as Dict, 'command', null) === `python3 ${BOOTSTRAP}` &&
    pyEq(
      dictSpread(
        with_managed_id(item as Dict),
        'command',
        dictGet(expected, 'command'),
      ),
      expected,
    )
  );
}

/**
 * Whether a t3.json script entry is the managed readiness action still
 * carrying a retired identifier — a non-Python entry ``--configure-action``
 * migrates by rewriting only the `id` in place, composed command and
 * every other field preserved.
 */
export function legacy_id_action(item: unknown): boolean {
  if (!isDict(item)) return false;
  const id = dictGetOr(item as Dict, 'id', null);
  if (!LEGACY_ACTION_IDS.includes(id as string)) return false;
  const expected = action();
  const normalized = with_managed_id(item as Dict);
  return (
    pyEq(normalized, expected) ||
    (composed_command(dictGetOr(item as Dict, 'command', '')) &&
      pyEq(
        dictSpread(normalized, 'command', dictGet(expected, 'command')),
        expected,
      ))
  );
}

function validate_t3(data: unknown): void {
  /** Validate known fields of the T3 0.1.2 t3ProjectFile contract.

    Unknown fields are retained, like T3's forward-compatible object
    decoding. Source: packages/contracts/src/t3ProjectFile.ts at tag
    v0.1.2. */
  if (!isDict(data)) {
    throw new ValueError('t3.json must be an object');
  }
  if (dictHas(data, '$schema') && typeof dictGet(data, '$schema') !== 'string') {
    throw new ValueError('t3.json $schema must be a string');
  }
  if (dictHas(data, 'iconPath')) {
    const value = dictGet(data, 'iconPath');
    if (
      typeof value !== 'string' ||
      pyStrip(value) === '' ||
      value.length > 512
    ) {
      throw new ValueError(
        't3.json iconPath must be a nonempty string of at most 512 characters',
      );
    }
  }
  for (const [field, choices] of [
    ['defaultThreadEnvMode', ['local', 'worktree']],
    ['worktreeSubmodules', ['recursive', 'top-level', 'none']],
  ] as [string, string[]][]) {
    if (dictHas(data, field) && !choices.includes(dictGet(data, field) as string)) {
      throw new ValueError(
        `t3.json ${field} must be one of ('${choices.join("', '")}')`,
      );
    }
  }
  const scripts = dictGetOr(data, 'scripts', []);
  if (!Array.isArray(scripts) || scripts.length > 50) {
    throw new ValueError(
      't3.json scripts must be an array of at most 50 scripts',
    );
  }
  for (const item of scripts) {
    if (!isDict(item)) {
      throw new ValueError('t3.json scripts must contain objects');
    }
    for (const field of ['name', 'command']) {
      const value = dictGetOr(item, field, null);
      if (typeof value !== 'string' || pyStrip(value) === '') {
        throw new ValueError(
          `Every t3.json script requires a nonempty ${field}`,
        );
      }
    }
    if (
      dictHas(item, 'icon') &&
      !['play', 'test', 'lint', 'configure', 'build', 'debug'].includes(
        dictGet(item, 'icon') as string,
      )
    ) {
      throw new ValueError('Invalid t3.json script icon');
    }
    for (const field of [
      'runOnWorktreeCreate',
      'runOnSettle',
      'async',
      'autoOpenPreview',
    ]) {
      if (dictHas(item, field) && typeof dictGet(item, field) !== 'boolean') {
        throw new ValueError(`t3.json script ${field} must be a boolean`);
      }
    }
    if (
      dictHas(item, 'previewUrl') &&
      (typeof dictGet(item, 'previewUrl') !== 'string' ||
        pyStrip(dictGet(item, 'previewUrl') as string) === '')
    ) {
      throw new ValueError(
        't3.json script previewUrl must be a nonempty string',
      );
    }
  }
}

type Plan = [string, Buffer | null, Buffer | null];

async function action_plan(root: string): Promise<Plan> {
  const path = safe_path(root, 't3.json', { allowMissing: true });
  const previous = existsSync(path) ? tryFs(() => readFileSync(path)) : null;
  const current = previous !== null ? jsonLoadsBytes(previous) : new Map();
  validate_t3(current);
  const scripts = dictGetOr(current as Dict, 'scripts', []);
  if (
    Array.isArray(scripts) &&
    scripts.some((item) => !isDict(item))
  ) {
    throw new ValueError('t3.json scripts must contain objects');
  }
  const expected = action();
  const matches: Dict[] = [];
  for (const item of Array.isArray(scripts) ? scripts : []) {
    for (const key of ['id', 'name', 'command']) {
      if (dictHas(item as Dict, key) && typeof dictGet(item as Dict, key) !== 'string') {
        throw new ValueError(`Invalid t3.json script ${key}`);
      }
    }
    if (
      dictGetOr(item as Dict, 'id', null) === ACTION_ID ||
      LEGACY_ACTION_IDS.includes(
        dictGetOr(item as Dict, 'id', null) as string,
      ) ||
      pyCasefold(pyStrip(String(dictGetOr(item as Dict, 'name', '')))) ===
        pyCasefold(dictGet(expected, 'name') as string) ||
      pyStrip(String(dictGetOr(item as Dict, 'command', ''))) ===
        dictGet(expected, 'command') ||
      dictGetOr(item as Dict, 'runOnWorktreeCreate', null) === true
    ) {
      matches.push(item as Dict);
    }
  }
  // A consumer may explicitly compose additional setup after the bootstrap.
  // Preserve its bytes; do not execute or claim to validate the appended work.
  if (matches.length === 1) {
    const candidate = matches[0];
    const normalized = with_managed_id(candidate);
    // The exact expected action — nothing to write.
    if (pyEq(candidate, expected)) {
      return [path, previous, previous];
    }
    // The valid composed form: bytes stay when the id is current; a
    // retired identifier is rewritten to ACTION_ID in place, composed
    // command and every other field and entry preserved.
    if (
      composed_command(dictGetOr(candidate, 'command', '')) &&
      pyEq(
        dictSpread(normalized, 'command', dictGet(expected, 'command')),
        expected,
      )
    ) {
      if (dictGetOr(candidate, 'id', null) === ACTION_ID) {
        return [path, previous, previous];
      }
      const next = dictSpread(
        current as Dict,
        'scripts',
        (scripts as unknown[]).map((entry) =>
          entry === candidate
            ? dictSpread(candidate, 'id', ACTION_ID)
            : entry,
        ),
      );
      validate_t3(next);
      return [
        path,
        previous,
        Buffer.from(`${await jsonDumps(next)}\n`, 'utf8'),
      ];
    }
    // An exact Python-era action is updated in place — the generated
    // `.mjs` command replaces `python3 .agent-workflows-t3.py` and a
    // retired identifier becomes ACTION_ID.
    if (
      dictGetOr(candidate, 'command', null) === `python3 ${BOOTSTRAP}` &&
      pyEq(
        dictSpread(normalized, 'command', dictGet(expected, 'command')),
        expected,
      )
    ) {
      const updated = dictSpread(
        dictSpread(candidate, 'command', dictGet(expected, 'command')),
        'id',
        ACTION_ID,
      );
      const next = dictSpread(
        current as Dict,
        'scripts',
        (scripts as unknown[]).map((entry) =>
          entry === candidate ? updated : entry,
        ),
      );
      validate_t3(next);
      return [
        path,
        previous,
        Buffer.from(`${await jsonDumps(next)}\n`, 'utf8'),
      ];
    }
    // The plain action carrying a retired identifier: rewrite the id
    // in place, every other field and entry preserved.
    if (pyEq(normalized, expected)) {
      const next = dictSpread(
        current as Dict,
        'scripts',
        (scripts as unknown[]).map((entry) =>
          entry === candidate ? normalized : entry,
        ),
      );
      validate_t3(next);
      return [
        path,
        previous,
        Buffer.from(`${await jsonDumps(next)}\n`, 'utf8'),
      ];
    }
  }
  if (matches.length) {
    throw new ValueError(
      'Existing action identity, command or creation role conflicts; ' +
        'review and compose explicitly',
    );
  }
  dictSet(current as Dict, 'scripts', [
    ...(scripts as unknown[]),
    expected,
  ]);
  validate_t3(current);
  return [
    path,
    previous,
    Buffer.from(`${await jsonDumps(current)}\n`, 'utf8'),
  ];
}

async function generated_plan(
  root: string,
  library: string,
): Promise<Plan[]> {
  const templateName = 'scripts/t3_bootstrap.mjs';
  const templateCandidate = safe_path(library, templateName, {
    allowMissing: true,
  });
  let template: Buffer;
  if (isFile(templateCandidate)) {
    template = tryFs(() => readFileSync(templateCandidate));
  } else if (isFile(join(library, 'scripts/t3_bootstrap.py'))) {
    throw new ValueError(
      'Pinned t3_bootstrap.py needs migration to t3_bootstrap.mjs',
    );
  } else {
    template = tryFs(() => readFileSync(safe_path(library, templateName)));
  }
  const target = safe_path(root, BOOTSTRAP_MJS, { allowMissing: true });
  const previous = existsSync(target)
    ? tryFs(() => readFileSync(target))
    : null;
  if (previous !== null && !previous.equals(template)) {
    throw new ValueError(
      'Generated root launcher is customized or stale; preserve and ' +
        'review an explicit refresh',
    );
  }
  return [[target, previous, template], await action_plan(root)];
}

export async function check_action(
  root: string,
  library?: string,
): Promise<void> {
  const data = load(root);
  if (dictGet(data, 'choice') === 'declined') return;
  const resolved = library || pinned_library(root, data);
  for (const [path, previous, expected] of await generated_plan(
    root,
    resolved,
  )) {
    if (
      previous === null ||
      expected === null ||
      !previous.equals(expected)
    ) {
      // The Python-era bootstrap is recognized, not broken: report the
      // explicit migration, never a missing/corrupt file or a traceback.
      if (
        basename(path) === BOOTSTRAP_MJS &&
        existsSync(join(root, BOOTSTRAP))
      ) {
        throw new ValueError(
          `Generated bootstrap ${BOOTSTRAP} needs migration to ${BOOTSTRAP_MJS}`,
        );
      }
      throw new ValueError(
        `Generated asset missing: ${basename(path)}; run --configure-action`,
      );
    }
  }
}

// --- Offline registration evidence ------------------------------------------------

/**
 * Read the captured effective T3 action list. The evidence contract is a
 * JSON array of action objects; each object must carry nonempty string
 * `name` and `command` fields. A captured `runOnWorktreeCreate` field is
 * used only for the creation-order warning; other captured fields, notably
 * `id`, are ignored. Shape and parse failures are input errors: they never count as
 * evidence that the action is present or absent.
 */
export const REGISTRATION_EVIDENCE_MAX_BYTES = 1024 * 1024;

export function read_registration_evidence(path: string): Dict[] {
  let info;
  try {
    info = tryFs(() => statSync(path));
  } catch (error) {
    if (isValueOrOSError(error)) {
      throw new ValueError(
        `Invalid registration evidence: cannot read the file: ` +
          errorText(error),
      );
    }
    throw error;
  }
  if (!info.isFile()) {
    throw new ValueError(
      'Invalid registration evidence: expected a regular file',
    );
  }
  if (info.size > REGISTRATION_EVIDENCE_MAX_BYTES) {
    throw new ValueError(
      'Invalid registration evidence: file exceeds the 1 MiB size limit',
    );
  }
  let text: string;
  try {
    text = readTextErrno(path);
  } catch (error) {
    if (isValueOrOSError(error)) {
      throw new ValueError(
        `Invalid registration evidence: cannot read the file: ` +
          errorText(error),
      );
    }
    throw error;
  }
  let decode: ReturnType<typeof jsonLoadsError>;
  try {
    decode = jsonLoadsError(text);
  } catch (error) {
    if (error instanceof RangeError) {
      throw new ValueError(
        'Invalid registration evidence: malformed JSON: too deeply nested',
      );
    }
    throw error;
  }
  if (decode !== null) {
    throw new ValueError(
      `Invalid registration evidence: malformed JSON: ` +
        jsonLoadsErrorMessage(text, decode),
    );
  }
  const parsed = pyJsonLoads(text);
  const shape =
    'a JSON array of action objects with nonempty string name and' +
    ' command fields';
  if (!Array.isArray(parsed)) {
    throw new ValueError(`Invalid registration evidence: expected ${shape}`);
  }
  const entries: Dict[] = [];
  for (const [index, item] of parsed.entries()) {
    if (!isDict(item)) {
      throw new ValueError(
        `Invalid registration evidence: entry at index ${index} must be` +
          ' an object',
      );
    }
    for (const field of ['name', 'command']) {
      const value = dictGet(item, field);
      if (typeof value !== 'string' || pyStrip(value) === '') {
        throw new ValueError(
          `Invalid registration evidence: entry at index ${index} needs` +
            ` a nonempty string ${field} field`,
        );
      }
    }
    entries.push(item);
  }
  return entries;
}

/** The command the locally generated managed action currently carries. */
function expectedRegistrationCommand(root: string): string {
  const expected = action();
  let command = dictGet(expected, 'command') as string;
  const path = safe_path(root, 't3.json', { allowMissing: true });
  if (!isFile(path)) return command;
  try {
    const data = jsonLoadsBytes(tryFs(() => readFileSync(path)));
    if (!isDict(data)) return command;
    const scripts = dictGetOr(data, 'scripts', []);
    if (!Array.isArray(scripts)) return command;
    for (const item of scripts) {
      if (!isDict(item)) continue;
      if (dictGetOr(item, 'id', null) !== ACTION_ID) continue;
      const candidate = dictGet(item, 'command');
      if (typeof candidate === 'string' && pyStrip(candidate) !== '') {
        command = candidate;
      }
    }
  } catch {
    // `check_action` is responsible for reporting an unreadable or invalid
    // managed file; registration matching falls back to the generated
    // command rather than inventing another input error.
  }
  return command;
}

/**
 * Offline registration verdict for `--check`. T3 import derives its own
 * ID, so IDs are never compared. A command that runs the current launcher
 * proves the effective behavior even when the captured name differs; a
 * matching name with any other non-retired command is registered with a
 * review warning, while a retired launcher is stale evidence.
 */
export function registration_report(
  root: string,
  evidencePath?: string,
): string {
  if (evidencePath === undefined) {
    return (
      'WARNING: T3 action registration: unverified; no registration' +
      ' evidence supplied. Next step: capture the project\'s effective' +
      ' action list with T3 tools as a JSON array file outside the checkout,' +
      ' then rerun this check with --registration-evidence <file>; if it' +
      ' reports missing, import the action in T3 project settings (Actions' +
      ' -> Import scripts -> Import from t3.json). Delete the evidence file' +
      ' afterwards'
    );
  }
  const entries = read_registration_evidence(evidencePath);
  const expected = action();
  const expectedName = dictGet(expected, 'name') as string;
  const expectedCommand = expectedRegistrationCommand(root);
  const sameName = (item: Dict): boolean =>
    pyCasefold(pyStrip(dictGet(item, 'name') as string)) ===
    pyCasefold(pyStrip(expectedName));
  const retiredCommand = (item: Dict): boolean =>
    runs_launcher(dictGet(item, 'command'), 'python3', BOOTSTRAP);
  const runsReadinessLauncher = (item: Dict): boolean => {
    const command = dictGet(item, 'command') as string;
    return (
      pyStrip(command) === pyStrip(expectedCommand) ||
      runs_launcher(command, 'node', BOOTSTRAP_MJS)
    );
  };
  // T3 runs only the first action with this flag when it creates a worktree.
  const firstCreationAction = entries.find(
    (item) => dictGet(item, 'runOnWorktreeCreate') === true,
  );
  const worktreeWarning = (matched: Dict): string[] => {
    if (!entries.some((item) => dictHas(item, 'runOnWorktreeCreate'))) {
      return [];
    }
    if (firstCreationAction === matched) return [];
    return [
      'WARNING: the matched action is not the first captured action with' +
        ' runOnWorktreeCreate set to true; new worktrees will not run it',
    ];
  };
  const commandMatches = entries.filter(runsReadinessLauncher);
  if (commandMatches.length) {
    const matched =
      commandMatches.find((item) => item === firstCreationAction) ??
      commandMatches.find(sameName) ??
      commandMatches[0];
    const basis = sameName(matched) ? 'name and command' : 'command';
    return [
      `T3 action registration: registered (matched by ${basis};` +
        ' IDs are not compared)',
      ...worktreeWarning(matched),
    ].join('\n');
  }
  const nameMatches = entries.filter(sameName);
  if (nameMatches.length && !nameMatches.some(retiredCommand)) {
    const matched = nameMatches[0];
    return [
      'T3 action registration: registered (matched by name; IDs are not compared)',
      'WARNING: the captured command is not recognized as running the' +
        ' readiness launcher; review the effective action command before' +
        ' relying on it',
      ...worktreeWarning(matched),
    ].join('\n');
  }
  const importStep =
    'Import step: open T3 project settings -> Actions -> Import scripts ->' +
    ' Import from t3.json and select Agent workflows checkout readiness;' +
    ' then capture the effective action list and rerun --check with' +
    ' --registration-evidence';
  const staleSameNameRemedy =
    'Remedy: edit the existing action\'s command in T3 project settings so' +
    ' it runs the readiness launcher, or remove that action and then import' +
    ' Agent workflows checkout readiness from t3.json; T3 hides an import' +
    ' candidate whose name already exists';
  let detail: string;
  let remedy = importStep;
  if (nameMatches.length) {
    detail = 'the captured list contains the managed action name on the' +
      ' retired launcher command, so that registration is stale';
    remedy = staleSameNameRemedy;
  } else if (entries.some(retiredCommand)) {
    detail =
      'the captured list contains a retired launcher command and no' +
      ' current matching action, so that registration is stale';
  } else {
    detail =
      'no captured action matches the managed action name or current' +
      ' command';
  }
  throw new ValueError(
    `T3 action registration: missing — ${detail}. ${remedy}`,
  );
}

function create_missing(root: string, writes: WriteEntry[]): void {
  for (const [dest, kind, content] of writes) {
    const rel = relative(root, dest);
    safe_path(root, rel, { allowMissing: true });
    mkdirSync(dirname(dest), { recursive: true });
    safe_path(root, rel, { allowMissing: true });
    if (kind === 'link') {
      tryFs(() =>
        symlinkSync(relative(dirname(dest), content as string), dest),
      );
    } else {
      // Exclusive creation refuses a late-arriving file or dangling symlink.
      tryFs(() => writeFileSync(dest, content as Buffer, { flag: 'wx' }));
    }
  }
}

/**
 * Atomically replace a file with an optimistic unchanged-content check.
 */
function replace_bytes(
  root: string,
  path: string,
  previous: Buffer | null,
  expected: Buffer,
): void {
  const current = tryFs(() => readFileSync(path));
  if (previous === null || !current.equals(previous)) {
    throw new ValueError(`${basename(path)} changed before writing; review and retry`);
  }
  const temporary = join(
    root,
    `.t3-readiness-${randomBytes(8).toString('hex')}`,
  );
  try {
    const handle = tryFs(() => openSync(temporary, 'wx', 0o600));
    try {
      writeSync(handle, expected);
    } finally {
      closeSync(handle);
    }
    tryFs(() => renameSync(temporary, path));
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      // missing_ok=True
    }
  }
}

export async function assess(root: string): Promise<string[]> {
  const resolved = pyResolve(root);
  const data = load(resolved);
  if (dictGet(data, 'choice') === 'declined') {
    return [
      'T3 readiness declined; no T3 configuration or connectivity required',
    ];
  }
  const [library] = await prerequisites(resolved, data);
  const lines = [
    'Checkout prerequisites ready; action registration, execution, ' +
      'discovery and MCP are separate observations',
  ];
  const install = await installer(library);
  const recorded = (
    install.read_capabilities as (project: string) => string | null
  )(resolved);
  if (recorded === 'enabled') {
    const agentsPath = join(resolved, 'AGENTS.md');
    const block = inspect_agents_memory_block(
      existsSync(agentsPath) ? readTextErrno(agentsPath) : '',
      'AGENTS.md',
    );
    if (block.state !== 'vault_routing') {
      const connClients = await legacyConnectionClients(library, resolved);
      lines.push(
        legacyMigrationNote(
          connClients,
          'setup_memory --project . --migrate-to-agents-md',
        ),
      );
    } else {
      const leftover = detectLegacyV2Artifacts(resolved);
      if (leftover.length) {
        lines.push(
          'NOTE: preserved legacy v2 routing files remain for owner' +
            ` review: ${leftover.join(', ')}; remove them when reviewed`,
        );
      }
    }
  }
  return lines;
}

export async function configure(root: string): Promise<void> {
  const resolved = pyResolve(root);
  const data = load(resolved);
  if (dictGet(data, 'choice') !== 'enabled') {
    throw new ValueError('Action configuration requires enabled T3 readiness');
  }
  const [library] = await prerequisites(resolved, data, true, false);
  const plans = await generated_plan(resolved, library);
  // Capture every baseline and preflight every conflict before writing
  // either asset.
  for (const [path, previous] of plans) {
    safe_path(resolved, relative(resolved, path), { allowMissing: true });
    const now = existsSync(path) ? tryFs(() => readFileSync(path)) : null;
    if (
      (now === null) !== (previous === null) ||
      (now !== null && previous !== null && !now.equals(previous))
    ) {
      throw new ValueError(
        `${basename(path)} changed during preflight; review and retry`,
      );
    }
  }
  for (const [path, previous, expected] of plans) {
    if (
      previous !== null &&
      expected !== null &&
      previous.equals(expected)
    ) {
      continue;
    }
    if (previous === null) {
      create_missing(resolved, [[path, 'file', expected as Buffer]]);
    } else {
      // Preserve unrelated t3.json data, with a final optimistic change
      // check.
      replace_bytes(resolved, path, previous, expected as Buffer);
    }
  }
}

export async function restore_missing(root: string): Promise<void> {
  const resolved = pyResolve(root);
  const data = load(resolved);
  if (dictGet(data, 'choice') !== 'enabled') {
    throw new ValueError('Preparation requires enabled T3 readiness');
  }
  const [library, writes] = await prerequisites(resolved, data, true);
  await check_action(resolved, library);
  create_missing(resolved, writes);
  await assess(resolved);
}

export function source_must_move(root: string, source: string[]): boolean {
  /** Whether the recorded source path cannot hold the tracked routing copy. */
  const name = source.join('/');
  if (RESERVED_ROUTING_PATHS.has(name)) return true;
  const result = runGit(root, ['check-ignore', '-q', '--', name]);
  return result.status !== 1;
}

function gitDiffClean(root: string, args: string[]): boolean {
  const result = runGit(root, args);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new ValueError(
    pyStrip(result.stderr) || `git ${args.join(' ')} failed`,
  );
}

/**
 * Index flags that make `git diff` unable to see working-tree drift.
 * This duplicates the small predicate in memory_connections because this
 * module must load that pinned helper lazily and this check is synchronous
 * prerequisite state. `git ls-files -v` lowercases the marker for
 * assume-unchanged and uses `S` for skip-worktree (`s` when both are set).
 */
function hiddenDriftFlag(root: string, relativeName: string): string | null {
  const result = runGit(root, ['ls-files', '-v', '-z', '--', relativeName]);
  if (result.status !== 0) {
    throw new ValueError(
      pyStrip(result.stderr) || `git ls-files failed for ${relativeName}`,
    );
  }
  const entry = result.stdout.split('\0')[0];
  if (!entry) return null;
  const marker = entry[0];
  if (marker === 'h') return 'assume-unchanged';
  if (marker === 'S') return 'skip-worktree';
  if (marker === 's') return 'assume-unchanged and skip-worktree';
  return null;
}

/**
 * Whether a null routing source can propagate the generated routing to a
 * fresh worktree. The generated file itself is the tracked copy in that
 * configuration, so it must be unignored, committed in HEAD, and clean in
 * both the index and the working tree. Content equivalence with the
 * reviewed routing input is checked separately by routing_source_status:
 * prepare/check cannot require `.agents/memory/config.toml`, which is
 * intentionally absent from fresh worktrees.
 */
function nullGeneratedRoutingProblem(root: string): string | null {
  const target = safe_path(root, GENERATED_ROUTING, { allowMissing: true });
  const remedy =
    'make it unignored, tracked in HEAD and clean in the index and' +
    ' working tree, or declare a reviewed non-secret memory.routing_source';
  if (!existsSync(target)) {
    return (
      `Generated routing ${GENERATED_ROUTING} is missing and` +
      ' memory.routing_source is null; restore it in the main checkout' +
      ` with setup_memory, then ${remedy}`
    );
  }
  if (!isFile(target)) {
    return (
      `Generated routing ${GENERATED_ROUTING} is not a file; preserve` +
      ` and review it, then ${remedy}`
    );
  }
  const ignored = runGit(root, [
    'check-ignore',
    '-q',
    '--no-index',
    '--',
    GENERATED_ROUTING,
  ]);
  if (ignored.status === 0) {
    return (
      `Generated routing ${GENERATED_ROUTING} is ignored while` +
      ` memory.routing_source is null; ${remedy}`
    );
  }
  if (ignored.status !== 1) {
    throw new ValueError(
      pyStrip(ignored.stderr) || 'git check-ignore failed',
    );
  }
  const inHead = runGit(root, [
    'cat-file',
    '-e',
    `HEAD:${GENERATED_ROUTING}`,
  ]).status === 0;
  if (!inHead) {
    const inIndex = runGit(root, [
      'ls-files',
      '--error-unmatch',
      '--',
      GENERATED_ROUTING,
    ]).status === 0;
    return (
      `Generated routing ${GENERATED_ROUTING} is ` +
      (inIndex
        ? 'staged but not committed in HEAD'
        : 'untracked') +
      ` while memory.routing_source is null; ${remedy}`
    );
  }
  const hidden = hiddenDriftFlag(root, GENERATED_ROUTING);
  if (hidden !== null) {
    return (
      `Generated routing ${GENERATED_ROUTING} is marked ${hidden}; these ` +
      'index flags can hide working-tree drift from git diff — clear or ' +
      'review the flag before relying on a null memory.routing_source'
    );
  }
  const worktreeClean = gitDiffClean(root, [
    'diff',
    '--quiet',
    '--',
    GENERATED_ROUTING,
  ]);
  const indexClean = gitDiffClean(root, [
    'diff',
    '--cached',
    '--quiet',
    'HEAD',
    '--',
    GENERATED_ROUTING,
  ]);
  if (!worktreeClean || !indexClean) {
    return (
      `Generated routing ${GENERATED_ROUTING} differs from HEAD in the` +
      ' index or working tree; commit the current generated routing or' +
      ' restore the committed bytes before relying on a null' +
      ' memory.routing_source'
    );
  }
  return null;
}

/**
 * Whether the tracked AGENTS.md memory block can propagate its vault
 * routing to a fresh worktree. The file itself is the tracked copy in
 * that configuration, so it must be unignored and committed in HEAD,
 * and HEAD's copy must already contain the exact block the working
 * tree carries — unrelated edits elsewhere in AGENTS.md are allowed,
 * but a fresh worktree must receive the same routing bytes.
 */
function agentsTrackedRoutingProblem(
  root: string,
  workingBlock: string,
): string | null {
  const remedy =
    'commit the current AGENTS.md memory block or restore the' +
    ' committed routing bytes before relying on tracked AGENTS.md' +
    ' vault routing';
  const agents = safe_path(root, 'AGENTS.md', { allowMissing: true });
  if (!existsSync(agents)) {
    return `AGENTS.md is missing while its memory block carries the` +
      ` vault routing; ${remedy}`;
  }
  const ignored = runGit(root, [
    'check-ignore',
    '-q',
    '--no-index',
    '--',
    'AGENTS.md',
  ]);
  if (ignored.status === 0) {
    return (
      'AGENTS.md is ignored while its memory block carries the vault' +
      ` routing; make it unignored and tracked in HEAD, or ${remedy}`
    );
  }
  if (ignored.status !== 1) {
    throw new ValueError(
      pyStrip(ignored.stderr) || 'git check-ignore failed',
    );
  }
  const inHead = runGit(root, [
    'cat-file',
    '-e',
    'HEAD:AGENTS.md',
  ]).status === 0;
  if (!inHead) {
    const inIndex = runGit(root, [
      'ls-files',
      '--error-unmatch',
      '--',
      'AGENTS.md',
    ]).status === 0;
    return (
      'AGENTS.md is ' +
      (inIndex
        ? 'staged but not committed in HEAD'
        : 'untracked') +
      ` while its memory block carries the vault routing; ${remedy}`
    );
  }
  const hidden = hiddenDriftFlag(root, 'AGENTS.md');
  if (hidden !== null) {
    return (
      `AGENTS.md is marked ${hidden}; these index flags can hide` +
      ' working-tree drift from git diff — clear or review the flag' +
      ' before relying on tracked AGENTS.md vault routing'
    );
  }
  const headResult = runGit(root, ['show', 'HEAD:AGENTS.md']);
  if (headResult.status !== 0) {
    throw new ValueError(
      pyStrip(headResult.stderr) || 'git show HEAD:AGENTS.md failed',
    );
  }
  // The committed copy must parse as the same well-formed block — a
  // substring match alone would pass a HEAD whose markers are
  // duplicated or whose block carries different routing bytes.
  let headBlock: AgentsMemoryBlock;
  try {
    headBlock = inspect_agents_memory_block(
      headResult.stdout,
      'HEAD:AGENTS.md',
    );
  } catch {
    return (
      'HEAD:AGENTS.md carries a malformed memory policy block while' +
      ' the working tree carries the vault routing; review the' +
      ' committed bytes before relying on tracked AGENTS.md vault' +
      ' routing'
    );
  }
  if (
    headBlock.state !== 'vault_routing' ||
    headBlock.current !== workingBlock
  ) {
    return (
      'The AGENTS.md memory block in HEAD differs from the working' +
      ' tree while it carries the vault routing; commit the current' +
      ' block or restore the committed routing bytes before relying' +
      ' on tracked AGENTS.md vault routing'
    );
  }
  return null;
}

export async function routing_source_status(
  root: string,
): Promise<string[]> {
  /** Read-only drift check of the recorded routing source; never writes. */
  const resolved = pyResolve(root);
  if (!isFile(join(resolved, CONFIG))) {
    return [`No ${CONFIG}; routing-source check not applicable`];
  }
  const data = load(resolved);
  if (dictGet(data, 'choice') !== 'enabled') {
    return ['T3 readiness declined; routing-source check not applicable'];
  }
  let library: string;
  try {
    library = pinned_library(resolved, data);
  } catch (error) {
    if (error instanceof ValueError) {
      throw new ValueError(
        `Declared library ${dictGet(data, 'library')} is unavailable for the` +
          ` routing-source check: ${error.message}`,
      );
    }
    throw error;
  }
  const install = await installer(library);
  const recorded = (
    install.read_capabilities as (project: string) => string | null
  )(resolved);
  if (recorded !== 'enabled') {
    return [
      'Basic Memory is not enabled in the recorded choice;' +
        ' routing-source check not applicable',
    ];
  }
  const sourceName = dictGet(
    dictGet(data, 'memory') as Dict,
    'routing_source',
  ) as string | null;
  // Tracked AGENTS.md vault routing (issue #93): the managed memory
  // block already carries the routing, so copying and reconciliation
  // mechanics do not apply.
  const agentsStatusPath = join(resolved, 'AGENTS.md');
  const agentsBlock = inspect_agents_memory_block(
    existsSync(agentsStatusPath)
      ? readTextErrno(agentsStatusPath)
      : '',
    'AGENTS.md',
  );
  const trackedRouting = agentsBlock.state === 'vault_routing';
  if (trackedRouting && sourceName !== null) {
    throw new ValueError(partialMigrationDiagnostic(sourceName));
  }
  if (sourceName === null && trackedRouting) {
    const problem = agentsTrackedRoutingProblem(
      resolved,
      agentsBlock.current,
    );
    if (problem !== null) throw new ValueError(problem);
    const tracked = [
      'Basic Memory vault routing is tracked in AGENTS.md;' +
        ' memory.routing_source copying and' +
        ' --reconcile-routing-source are not needed',
    ];
    const leftover = detectLegacyV2Artifacts(resolved);
    if (leftover.length) {
      tracked.push(
        'NOTE: preserved legacy v2 routing files remain for owner' +
          ` review: ${leftover.join(', ')}; remove them when reviewed`,
      );
    }
    return tracked;
  }
  if (sourceName === null) {
    const problem = nullGeneratedRoutingProblem(resolved);
    if (problem !== null) throw new ValueError(problem);
  }
  const reconcile = (
    install.repair_command as (
      source: string,
      project: string,
      script?: string,
      options?: string[],
    ) => string
  )(library, resolved, 't3_readiness.py', ['--reconcile-routing-source']);
  const memoryRepair = (
    install.repair_command as (
      source: string,
      project: string,
      script?: string,
      options?: string[],
    ) => string
  )(library, resolved, 'setup_memory.py');
  const [, state] = await (
    (await memory_helper(library, install)).expected_instructions as (
      project: string,
    ) => [string, string]
  )(resolved);
  if (state === 'missing') {
    throw new ValueError(
      'Generated routing .agents/memory/config.md is absent; restore it' +
        ` first with \`${memoryRepair}\` (reviewed --portable input when` +
        ' routing is unconfigured) before reconciling the recorded source',
    );
  }
  if (state === 'stale') {
    throw new ValueError(
      'Generated routing .agents/memory/config.md is stale; refresh it' +
        ` first with \`${memoryRepair}\``,
    );
  }
  if (state === 'customized') {
    throw new ValueError(
      'Generated routing .agents/memory/config.md is customized;' +
        ' preserve and review an explicit edit ' +
        (sourceName === null
          ? 'before relying on a null memory.routing_source'
          : 'before reconciling the recorded source'),
    );
  }
  const generated = tryFs(() =>
    readFileSync(safe_path(resolved, '.agents/memory/config.md')),
  );
  let status: string[];
  if (sourceName === null) {
    status = [
      `Generated routing ${GENERATED_ROUTING} is tracked in HEAD, clean` +
        ' and current; null memory.routing_source needs no separate' +
        ' routing source',
    ];
  } else {
    const source = safe_path(resolved, sourceName, { allowMissing: true });
    if (existsSync(source) && !isFile(source)) {
      throw new ValueError(
        `Routing source ${sourceName} recorded in ${CONFIG}` +
          ' memory.routing_source is not a file; preserve and review',
      );
    }
    const drift: string[] = [];
    if (source_must_move(resolved, relative_path(sourceName))) {
      drift.push(
        'the recorded path cannot hold the tracked routing copy',
      );
    }
    if (!existsSync(source)) {
      drift.push('the named file is missing');
    } else if (!tryFs(() => readFileSync(source)).equals(generated)) {
      drift.push('the named file differs from .agents/memory/config.md');
    }
    if (drift.length) {
      throw new ValueError(
        `Routing source ${sourceName} recorded in ${CONFIG}` +
          ` memory.routing_source drifted: ${drift.join('; ')}; repair` +
          ` from the consumer root: \`${reconcile}\`; it writes the` +
          ' exact generated routing bytes and repoints the manifest' +
          ' only when the path must move',
      );
    }
    status = [
      `Routing source ${sourceName} matches .agents/memory/config.md;` +
        ' no reconciliation needed',
    ];
  }
  // A consumer still carrying legacy v2 routing gets a non-destructive
  // pointer — or the keep-legacy advice while [connection] opts into
  // generated client files.
  const connClients = await legacyConnectionClients(library, resolved);
  status.push(
    legacyMigrationNote(
      connClients,
      `${memoryRepair} --migrate-to-agents-md`,
    ),
  );
  return status;
}

export async function reconcile_routing_source(
  root: string,
): Promise<string[]> {
  /** Reconcile manifest, tracked source and generated routing explicitly. */
  const resolved = pyResolve(root);
  const data = load(resolved);
  if (dictGet(data, 'choice') !== 'enabled') {
    throw new ValueError(
      'Routing-source reconciliation requires enabled T3 readiness',
    );
  }
  const library = pinned_library(resolved, data);
  const install = await installer(library);
  const recorded = (
    install.read_capabilities as (project: string) => string | null
  )(resolved);
  if (recorded === null) {
    throw new ValueError(
      `Memory choice not recorded in ${install.CAPABILITIES_FILE};` +
        ' record it before reconciling a routing source',
    );
  }
  if (recorded !== 'enabled') {
    throw new ValueError(
      'Basic Memory is declined in the recorded choice; there is no' +
        ' routing source to reconcile',
    );
  }
  const sourceName = dictGet(
    dictGet(data, 'memory') as Dict,
    'routing_source',
  ) as string | null;
  const agentsReconcilePath = join(resolved, 'AGENTS.md');
  const agentsBlock = inspect_agents_memory_block(
    existsSync(agentsReconcilePath)
      ? readTextErrno(agentsReconcilePath)
      : '',
    'AGENTS.md',
  );
  if (agentsBlock.state === 'vault_routing') {
    if (sourceName === null) {
      // Tracked AGENTS.md vault routing (issue #93): nothing to
      // reconcile, but the working-tree block must still be the one a
      // fresh worktree receives.
      const problem = agentsTrackedRoutingProblem(
        resolved,
        agentsBlock.current,
      );
      if (problem !== null) throw new ValueError(problem);
      return [
        'Basic Memory vault routing is tracked in AGENTS.md; no' +
          ' routing-source reconciliation needed',
      ];
    }
    // A partially migrated consumer still names a legacy source:
    // re-record the choice rather than reconciling a file the tracked
    // block made irrelevant.
    throw new ValueError(partialMigrationDiagnostic(sourceName));
  }
  if (sourceName === null) {
    throw new ValueError(
      `memory.routing_source is null in ${CONFIG}; declaring a reviewed` +
        ' non-secret routing source is an explicit setup choice (see' +
        ' docs/t3-checkout-readiness.md), never implicit reconciliation',
    );
  }
  const memoryRepair = (
    install.repair_command as (
      source: string,
      project: string,
      script?: string,
      options?: string[],
    ) => string
  )(library, resolved, 'setup_memory.py');
  const [, state] = await (
    (await memory_helper(library, install)).expected_instructions as (
      project: string,
    ) => [string, string]
  )(resolved);
  if (state === 'missing') {
    throw new ValueError(
      'Generated routing .agents/memory/config.md is absent; restore it' +
        ` first with \`${memoryRepair}\` (reviewed --portable input when` +
        ' routing is unconfigured); reconciliation never invents routing',
    );
  }
  if (state === 'stale') {
    throw new ValueError(
      'Generated routing .agents/memory/config.md is stale; refresh it' +
        ` first with \`${memoryRepair}\``,
    );
  }
  if (state === 'customized') {
    throw new ValueError(
      'Generated routing .agents/memory/config.md is customized;' +
        ' preserve and review an explicit edit; reconciliation never' +
        ' overwrites reviewed routing',
    );
  }
  const generated = tryFs(() =>
    readFileSync(safe_path(resolved, '.agents/memory/config.md')),
  );
  const recordedParts = relative_path(sourceName);
  let destParts: string[];
  let repoint: boolean;
  if (source_must_move(resolved, recordedParts)) {
    destParts = purePath(RELOCATED_ROUTING_SOURCE).parts;
    repoint =
      destParts.length !== recordedParts.length ||
      destParts.some((part, i) => part !== recordedParts[i]);
  } else {
    destParts = recordedParts;
    repoint = false;
  }
  if (source_must_move(resolved, destParts)) {
    throw new ValueError(
      `Routing source destination ${destParts.join('/')} cannot hold the` +
        ' tracked copy; preserve and review .gitignore or the recorded' +
        ' routing_source before reconciliation',
    );
  }
  const dest = safe_path(resolved, destParts.join('/'), {
    allowMissing: true,
  });
  if (existsSync(dest) && !isFile(dest)) {
    throw new ValueError(
      `Routing source destination ${destParts.join('/')} is not a file; ` +
        'preserve and review',
    );
  }
  const previous = existsSync(dest) ? tryFs(() => readFileSync(dest)) : null;
  if (
    repoint &&
    previous !== null &&
    !previous.equals(generated)
  ) {
    throw new ValueError(
      `Relocation target ${destParts.join('/')} exists with different ` +
        'content; preserve and review',
    );
  }
  const reports: string[] = [];
  if (previous === null || !previous.equals(generated)) {
    if (previous === null) {
      create_missing(resolved, [[dest, 'file', generated]]);
      reports.push(
        `Wrote tracked routing source ${destParts.join('/')}` +
          ' with the generated routing',
      );
    } else {
      replace_bytes(resolved, dest, previous, generated);
      reports.push(
        `Rewrote tracked routing source ${destParts.join('/')}` +
          ' with the generated routing',
      );
    }
  }
  if (repoint) {
    const updated = dictSpread(
      data,
      'memory',
      dictSpread(
        dictGet(data, 'memory') as Dict,
        'routing_source',
        destParts.join('/'),
      ),
    );
    validate_config(updated);
    const configPath = safe_path(resolved, CONFIG);
    const prior = tryFs(() => readFileSync(configPath));
    const expectedConfig = Buffer.from(
      `${await jsonDumps(updated)}\n`,
      'utf8',
    );
    if (!prior.equals(expectedConfig)) {
      try {
        replace_bytes(resolved, configPath, prior, expectedConfig);
      } catch (error) {
        if (isValueOrOSError(error)) {
          throw new ValueError(
            `Routing source writes completed (${reports.join('; ')});` +
              ` manifest update failed: ${errorText(error)}; review and rerun`,
          );
        }
        throw error;
      }
    }
    reports.push(
      `Repointed memory.routing_source in ${CONFIG}:` +
        ` ${sourceName} -> ${destParts.join('/')}`,
    );
    if (existsSync(join(resolved, ...recordedParts))) {
      reports.push(
        `Left ${sourceName} untouched; retire it through` +
          ' the normal reviewed migration',
      );
    }
  }
  if (!reports.length) {
    reports.push(
      `Routing source ${destParts.join('/')} already matches` +
        ' the generated routing',
    );
  }
  const touched = [destParts.join('/'), CONFIG];
  if (repoint) touched.push(recordedParts.join('/'));
  const status = runGit(resolved, [
    'status',
    '--porcelain',
    '--',
    ...touched,
  ]);
  if (status.status === 0) {
    reports.push(
      ...pySplitlines(status.stdout).map((line) => `git status: ${line}`),
    );
  }
  try {
    reports.push(...(await assess(resolved)));
    await check_action(resolved);
  } catch (error) {
    if (isValueOrOSError(error)) {
      throw new ValueError(
        `Routing source reconciled (${reports.join('; ')}); readiness` +
          ` still reports: ${errorText(error)}`,
      );
    }
    throw error;
  }
  return reports;
}

export async function record_choice(
  root: string,
  choice: string,
  configFile?: string,
  replace = false,
): Promise<void> {
  const resolved = pyResolve(root);
  const path = safe_path(resolved, CONFIG, { allowMissing: true });
  let data: Dict;
  if (choice === 'declined') {
    data = new Map<string, unknown>([
      ['choice', 'declined'],
      ['library', '.agent-workflows'],
      ['base', ''],
      ['profiles', []],
      ['memory', new Map([['routing_source', null]])],
    ]);
  } else {
    if (configFile === undefined) {
      throw new ValueError(
        'Enabling requires --config-file with reviewed consumer inputs',
      );
    }
    const parsed = jsonLoads(readTextErrno(configFile));
    if (!isDict(parsed)) {
      throw new ValueError('Reviewed configuration must be an object');
    }
    data = parsed;
    dictSet(data, 'choice', choice);
  }
  validate_config(data);
  const previous = existsSync(path) ? tryFs(() => readFileSync(path)) : null;
  if (previous !== null) {
    const old = load(resolved);
    if (pyEq(old, data)) return;
    if (!replace) {
      throw new ValueError(
        'Choice already recorded; review an explicit --replace-choice transition',
      );
    }
  }
  if (choice === 'enabled') {
    const [library] = await prerequisites(resolved, data, true, false);
    await generated_plan(resolved, library);
  }
  const content = Buffer.from(`${await jsonDumps(data)}\n`, 'utf8');
  if (previous === null) {
    create_missing(resolved, [[path, 'file', content]]);
  } else {
    if (!tryFs(() => readFileSync(path)).equals(previous)) {
      throw new ValueError('Choice changed during preflight; review and retry');
    }
    // Only an explicitly requested reviewed choice transition replaces this
    // file.
    tryFs(() => writeFileSync(path, content));
  }
}

// --- argparse-compatible command line. -------------------------------------------

const PROG = 'agent-workflows.ts t3_readiness';
const USAGE =
  `usage: ${PROG} [-h] --project PROJECT\n` +
  '                       (--check | --prepare | --configure-action | --record-choice {enabled,declined} | --check-routing-source | --reconcile-routing-source)\n' +
  '                       [--config-file CONFIG_FILE] [--replace-choice]\n' +
  '                       [--registration-evidence REGISTRATION_EVIDENCE]';

const HELP_TEXT =
  `${USAGE}\n` +
  '\n' +
  'Configure optional T3 readiness and verify a consumer\'s declared checkout\n' +
  'inputs.\n' +
  '\n' +
  'options:\n' +
  '  -h, --help            show this help message and exit\n' +
  '  --project PROJECT\n' +
  '  --check\n' +
  '  --prepare\n' +
  '  --configure-action\n' +
  '  --record-choice {enabled,declined}\n' +
  '  --check-routing-source\n' +
  '  --reconcile-routing-source\n' +
  '  --config-file CONFIG_FILE\n' +
  '  --replace-choice\n' +
  '  --registration-evidence REGISTRATION_EVIDENCE\n';

/** Raised to unwind `parser.error`/`--help` through `main`. */
class ExitError extends Error {
  code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

function parserError(message: string): never {
  process.stderr.write(`${USAGE}\n${PROG}: error: ${message}\n`);
  throw new ExitError(2);
}

interface OptionSpec {
  names: string[];
  dest:
    | 'help'
    | 'project'
    | 'check'
    | 'prepare'
    | 'configure_action'
    | 'record_choice'
    | 'check_routing_source'
    | 'reconcile_routing_source'
    | 'config_file'
    | 'replace_choice'
    | 'registration_evidence';
  takesValue: boolean;
  mutex: boolean;
}

const OPTIONS: OptionSpec[] = [
  { names: ['-h', '--help'], dest: 'help', takesValue: false, mutex: false },
  { names: ['--project'], dest: 'project', takesValue: true, mutex: false },
  { names: ['--check'], dest: 'check', takesValue: false, mutex: true },
  { names: ['--prepare'], dest: 'prepare', takesValue: false, mutex: true },
  {
    names: ['--configure-action'],
    dest: 'configure_action',
    takesValue: false,
    mutex: true,
  },
  {
    names: ['--record-choice'],
    dest: 'record_choice',
    takesValue: true,
    mutex: true,
  },
  {
    names: ['--check-routing-source'],
    dest: 'check_routing_source',
    takesValue: false,
    mutex: true,
  },
  {
    names: ['--reconcile-routing-source'],
    dest: 'reconcile_routing_source',
    takesValue: false,
    mutex: true,
  },
  { names: ['--config-file'], dest: 'config_file', takesValue: true, mutex: false },
  {
    names: ['--replace-choice'],
    dest: 'replace_choice',
    takesValue: false,
    mutex: false,
  },
  {
    names: ['--registration-evidence'],
    dest: 'registration_evidence',
    takesValue: true,
    mutex: false,
  },
];

const MODES = [
  '--check',
  '--prepare',
  '--configure-action',
  '--record-choice',
  '--check-routing-source',
  '--reconcile-routing-source',
];

function isOptionLike(token: string): boolean {
  if (!token.startsWith('-') || token === '-') return false;
  if (/^-\d+$|^-\d*\.\d+$/.test(token)) return false;
  if (token.includes(' ')) return false;
  return true;
}

function optionLabel(option: OptionSpec): string {
  return option.names.join('/');
}

function parseArgs(argv: string[]): {
  values: Record<string, string | boolean | undefined>;
  extras: string[];
} {
  const values: Record<string, string | boolean | undefined> = {};
  const extras: string[] = [];
  let index = 0;
  let pastSeparator = false;
  let seenMutex: OptionSpec | undefined;
  while (index < argv.length) {
    const arg = argv[index];
    index += 1;
    if (pastSeparator) {
      extras.push(arg);
      continue;
    }
    if (arg === '--') {
      // Python 3.12 reports the separator itself among the extras.
      extras.push(arg);
      pastSeparator = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const optName = eq < 0 ? arg : arg.slice(0, eq);
      const explicit = eq < 0 ? undefined : arg.slice(eq + 1);
      let option = OPTIONS.find((o) => o.names.includes(optName));
      if (option === undefined) {
        // allow_abbrev: an unambiguous prefix resolves; more than one
        // candidate is an ambiguous-option error, zero is an extra.
        const matched = OPTIONS.flatMap((o) =>
          o.names.filter((name) => name.startsWith(optName)),
        );
        const candidates = OPTIONS.filter((o) =>
          o.names.some((name) => matched.includes(name)),
        );
        if (candidates.length === 1) {
          option = candidates[0];
        } else if (candidates.length > 1) {
          parserError(
            `ambiguous option: ${arg} could match ${matched.join(', ')}`,
          );
        } else {
          extras.push(arg);
          continue;
        }
      }
      const label = optionLabel(option);
      if (option.dest === 'help') {
        if (explicit !== undefined) {
          parserError(
            `argument ${label}: ignored explicit argument` +
              ` ${pyStrRepr(explicit)}`,
          );
        }
        process.stdout.write(HELP_TEXT);
        throw new ExitError(0);
      }
      if (!option.takesValue && explicit !== undefined) {
        parserError(
          `argument ${label}: ignored explicit argument` +
            ` ${pyStrRepr(explicit)}`,
        );
      }
      let value: string | undefined = explicit;
      if (option.takesValue && value === undefined) {
        const next = argv[index];
        if (next === undefined || next === '--' || isOptionLike(next)) {
          parserError(`argument ${label}: expected one argument`);
        }
        value = next;
        index += 1;
      }
      if (option.dest === 'record_choice') {
        // `_check_value` runs inside `take_action`, before the mutually
        // exclusive conflict check.
        if (!['enabled', 'declined'].includes(value as string)) {
          parserError(
            `argument ${label}: invalid choice: ${pyRepr(value)} ` +
              '(choose from enabled, declined)',
          );
        }
      }
      if (
        option.mutex &&
        seenMutex !== undefined &&
        seenMutex !== option
      ) {
        parserError(
          `argument ${label}: not allowed with argument ` +
            `${optionLabel(seenMutex)}`,
        );
      }
      if (option.mutex) seenMutex = option;
      values[option.dest] = option.takesValue ? value : true;
      continue;
    }
    if (arg === '-h') {
      process.stdout.write(HELP_TEXT);
      throw new ExitError(0);
    }
    if (arg.startsWith('-h')) {
      // `consume_optional`: a no-argument single-dash option re-reads the
      // tail as more short options.
      let explicit = arg.slice(2);
      let separated = explicit.startsWith('=');
      if (separated) explicit = explicit.slice(1);
      for (;;) {
        if (separated || explicit.startsWith('-')) {
          parserError(
            `argument ${optionLabel(OPTIONS[0])}: ignored explicit argument` +
              ` ${pyStrRepr(explicit)}`,
          );
        }
        if (explicit === '' || explicit[0] !== 'h') {
          process.stdout.write(HELP_TEXT);
          throw new ExitError(0);
        }
        explicit = explicit.slice(1);
        separated = explicit.startsWith('=');
        if (separated) explicit = explicit.slice(1);
      }
    }
    extras.push(arg);
  }
  if (values.project === undefined) {
    parserError('the following arguments are required: --project');
  }
  if (seenMutex === undefined) {
    parserError(
      `one of the arguments ${MODES.join(' ')} is required`,
    );
  }
  return { values, extras };
}

async function runMain(argv: string[]): Promise<number> {
  const { values, extras } = parseArgs(argv);
  if (extras.length) {
    parserError(`unrecognized arguments: ${extras.join(' ')}`);
  }
  try {
    const root = pyResolve(values.project as string);
    if (values.replace_choice === true && values.record_choice === undefined) {
      throw new ValueError('--replace-choice requires --record-choice');
    }
    if (
      values.registration_evidence !== undefined &&
      values.check !== true
    ) {
      throw new ValueError('--registration-evidence requires --check');
    }
    if (values.record_choice !== undefined) {
      await record_choice(
        root,
        values.record_choice as string,
        values.config_file as string | undefined,
        values.replace_choice === true,
      );
      console.log(
        `Recorded T3 choice: ${values.record_choice}; ` +
          'readiness has not been inferred',
      );
    } else if (values.configure_action === true) {
      await configure(root);
      console.log(
        'Generated launcher and t3.json candidate; action registered: ' +
          'unverified; setup executed: unverified',
      );
    } else if (values.prepare === true) {
      await restore_missing(root);
      console.log(
        'Checkout prerequisites prepared; fresh-session discovery and ' +
          'MCP connectivity: unverified',
      );
    } else if (values.check_routing_source === true) {
      for (const message of await routing_source_status(root)) {
        console.log(message);
      }
    } else if (values.reconcile_routing_source === true) {
      for (const message of await reconcile_routing_source(root)) {
        console.log(message);
      }
    } else {
      const messages = await assess(root);
      const declined = messages.some((message) =>
        message.startsWith('T3 readiness declined'),
      );
      if (!declined) await check_action(root);
      for (const message of messages) {
        console.log(message);
      }
      if (!declined) {
        console.log('Local readiness: ready');
        console.log(
          registration_report(
            root,
            values.registration_evidence as string | undefined,
          ),
        );
      }
    }
    return 0;
  } catch (error) {
    if (isValueOrOSError(error)) {
      console.error(errorText(error));
      return 1;
    }
    throw error;
  }
}

export async function main(
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  try {
    return await runMain(argv);
  } catch (error) {
    if (error instanceof ExitError) return error.code;
    throw error;
  }
}

// `if __name__ == "__main__"`: Node resolves the invoked entry to its real
// path for import.meta.url while argv[1] keeps the typed spelling.
if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(pyResolve(process.argv[1])).href
) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      throw error;
    },
  );
}
