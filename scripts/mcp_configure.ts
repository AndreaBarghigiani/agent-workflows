/**
 * Inspection, planning and authorized application of project MCP client
 * configuration (issue #107).
 *
 * Given a consumer checkout, this module parses the project-scope MCP
 * configuration of each selected client — Claude `.mcp.json` plus the
 * `.claude/settings.local.json` approval signals, Codex
 * `.codex/config.toml`, and OpenCode `opencode.json` — proposes a mapping
 * between services declared in `.agents/mcp-requirements.json` and client
 * registration entries, and classifies every (service, client) pair.
 *
 * The module is offline like `mcp_requirements`: it parses files from the
 * paths it is given and evaluates caller-supplied machine descriptors. It
 * never opens a socket or probes a live service. The only subprocesses are
 * read-only Git queries used to classify checkout destinations (tracked,
 * ignored or untracked) before machine-local writes; machine probing
 * (executable resolution, environment presence, resolved machine-local
 * details) still arrives as the `machine` descriptor. Live verification
 * stays a separate authorized action. Static inspection can never verify
 * login or read access, which is reported as `auth-unverified` — distinct
 * from missing.
 *
 * A registration counts for a service only after explicit owner
 * confirmation through the `mapping` input. Equivalence heuristics (a
 * remote URL equal after stripping a single trailing slash, or the same
 * resolved command for stdio) only PROPOSE candidates. Inspection and
 * planning write nothing and store no alignment decisions — earlier
 * confirmations are data passed per call, never stored authorization.
 *
 * `buildPlan` returns a redacted, data-only plan (translated entries,
 * approval entries, destination digests, conflicts) that `apply` executes
 * only after the caller sets `plan["confirmed"]` following owner go-ahead
 * and records a `resolution` on every conflicted action. `apply` re-reads
 * every destination and refuses the whole plan — no partial writes — when
 * a recorded digest changed, the root differs, a conflict lacks a
 * resolution or the plan is malformed. Git tracking is consulted only to
 * enforce the checkout/private-endpoint boundary, never as authorization:
 * the confirmed plan alone authorizes the bounded edits it describes.
 *
 * The thin `main` command line interface: `check` prints the redacted
 * classification report, `plan` writes the unconfirmed redacted plan, and
 * `apply` executes a plan file only when it records `"confirmed": true`
 * and the caller passes `--confirm` — the recorded explicit go-ahead
 * after the owner reviewed the plan. Mapping, machine and selections
 * inputs are JSON files holding names and pointers only.
 *
 * Emission contract: reports and snapshots contain allowlisted data only —
 * server names, file scopes, transport, enabled state, endpoint scheme,
 * optional port and host classification, endpoint hosts only when an equivalent
 * URL is declared in the tracked manifest (otherwise `<redacted-host>`;
 * never userinfo, path, query or fragment), the executable token (never its
 * arguments), credential environment-variable NAMES and header NAMES. No
 * environment value, header value, command argument, private endpoint host
 * or other secret-bearing string appears in any emitted structure.
 *
 * States per (service, client): `satisfied`, `proposed` (actionable but
 * unapplied), `conflict` (same-name clash, auth mismatch, duplicate or
 * shadowed registrations, explicit disables — explicit resolution
 * required), `missing-executable`, `auth-unverified`, `unsupported`
 * (transport or syntax the client cannot express) and
 * `unknown-inspection`. When a redacted discovery inventory is supplied,
 * checkout-affecting registrations with no confirmed manifest mapping are
 * reported separately as `undeclared`; broad user-scope registrations are
 * personal machine state and never receive that state.
 *
 * Import cycle, matching Python: `mcp_configure.py` imports `atomic` and
 * `parse_jsonc` from `memory_connections` at module top while
 * `memory_connections.py` imports `mcp_configure` inside
 * `memory_alignment`. This file statically imports `atomic`, `parseJsonc`,
 * `tomlLoads` and `jsonDumps` from `memory_connections.ts`;
 * `memory_connections.ts` reaches `inspectClient`/`equivalentUrl` here
 * through a deferred `import()` so initialization does not deadlock.
 */
import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  statSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as mcpRequirements from './mcp_requirements.ts';
import {
  atomic,
  jsonDumps,
  jsonDumpsSorted,
  parseJsonc,
  tomlLoads,
} from './memory_connections.ts';
import { TomlDate } from './vendor/smol-toml/index.js';
import {
  jsonLoadsError,
  jsonLoadsErrorMessage,
  PyFloat,
  pyJsonLoads,
} from './lib/pyloads.ts';
import { ANTIGRAVITY_DESTINATION, ANTIGRAVITY_SETUP } from './lib/antigravity_setup.ts';
import {
  EMPTY_CLIENT_CONFIG_DIAGNOSTIC,
  isEmptyClientConfigText,
} from './lib/empty_config.ts';
import { OPENCODE_PROJECT_PATHS } from './lib/opencode_config.ts';
import { probeRegularFile } from './lib/regular_file.ts';
import {
  CLAUDE_MAIN_LOCAL_SETTINGS,
  claudeMainLocalSettingsRoot,
} from './lib/claude_worktree.ts';
import {
  detectHarnesses,
  formatHarnessSummary,
  HARNESS_REPORT_KIND,
  type DetectHarnessesOptions,
  type HarnessDetectionReport,
  type HarnessReport,
} from './harness_detect.ts';
import {
  discoverMcpRegistrations,
  endpointReport,
  formatDiscoverySummary,
  redactedEndpointScheme,
  redactedEndpointUrl,
  redactCommandToken,
  SIMPLE_CLI_FLAG,
  type EndpointReport,
} from './mcp_discover.ts';
import {
  applyManifestAdoption,
  buildManifestAdoption,
  undeclaredRegistrations,
} from './mcp_manifest_adoption.ts';
import {
  assertOutsideCheckout,
  defaultSelectionsPath,
  emptySelections,
  readSelections,
  type McpSelections,
  type PersonalClientSelection,
  type PersonalServiceSelection,
} from './mcp_selections.ts';
import {
  assessT3,
  buildT3Plan,
  verifyT3Recovery,
} from './mcp_t3.ts';
import {
  applyMcpAdd,
  buildMcpAdd,
  readSelectionsSnapshot,
} from './mcp_add.ts';
import { pyDecodeUtf8, readText } from './lib/pyio.ts';
import {
  AttributeError,
  KeyError,
  PyTypeError,
  ValueError,
  osErrorName,
} from './lib/pyerrors.ts';
import { pyFloatRepr, pyRepr, pyStrRepr, pyTypeName } from './lib/pyrepr.ts';
import { pyUrlsplit } from './lib/pyurl.ts';
import { runGit } from './lib/git.ts';

// --- Python value semantics ----------------------------------------------------
//
// Parsed JSON objects arrive as `Map`s (plain objects cannot keep Python's
// insertion order for integer-like keys) while parsed TOML and hand-built
// dicts stay plain objects — both shapes are dicts here.

type Dict = Record<string, unknown> | Map<string, unknown>;

function isDict(value: unknown): value is Dict {
  if (value instanceof Map) return true;
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof PyFloat) &&
    !(value instanceof TomlDate)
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

/**
 * `mapping.get(key, default)` — returns the stored value when the key is
 * present (a stored `None` included), the default only when absent.
 */
function dictGetOr(mapping: Dict, key: string, fallback: unknown): unknown {
  return dictHas(mapping, key) ? dictGet(mapping, key) : fallback;
}

/** `mapping[key] = value` — insert or keep position, like Python dicts. */
function dictSet(mapping: Dict, key: string, value: unknown): void {
  if (mapping instanceof Map) mapping.set(key, value);
  else mapping[key] = value;
}

/** `del mapping[key]`. */
function dictDel(mapping: Dict, key: string): void {
  if (mapping instanceof Map) mapping.delete(key);
  else delete mapping[key];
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

/** `dict(value)` — a shallow copy preserving key order. */
function dictCopy(mapping: Dict): Dict {
  return mapping instanceof Map
    ? new Map<string, unknown>(mapping)
    : { ...mapping };
}

/** `mapping.get(key)` raising `AttributeError` on non-dicts, like Python. */
function pyGet(mapping: unknown, key: string, fallback?: unknown): unknown {
  if (!isDict(mapping)) {
    throw new AttributeError(
      `'${pyTypeName(mapping)}' object has no attribute 'get'`,
    );
  }
  return dictGetOr(mapping, key, fallback);
}

/**
 * Python truthiness over parsed values (`x or {}`-style expressions):
 * `None`, `False`, `0`, `0.0`, `''`, `[]` and `{}` are falsy — NaN and
 * non-empty containers are not, unlike their JavaScript counterparts.
 */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (value === true) return true;
  if (typeof value === 'bigint') return value !== 0n;
  if (value instanceof PyFloat) return value.value !== 0;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return value.length !== 0;
  if (Array.isArray(value)) return value.length !== 0;
  if (value instanceof Map) return value.size !== 0;
  return Object.keys(value as Record<string, unknown>).length !== 0;
}

/**
 * The numeric tower Python's `==` and `hash()` share: `bool`, `int` and
 * `float` compare across types, so every integral value reduces to its
 * `bigint` while non-integral and non-finite floats stay doubles.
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

/** Python `==` over the JSON/TOML-shaped values this module compares. */
export function pyEq(a: unknown, b: unknown): boolean {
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
  if (a instanceof TomlDate || b instanceof TomlDate) {
    return (
      a instanceof TomlDate &&
      b instanceof TomlDate &&
      ((a.isDate() && b.isDate()) ||
        (a.isTime() && b.isTime()) ||
        (a.isDateTime() && b.isDateTime())) &&
      a.toISOString() === b.toISOString()
    );
  }
  if (a === null || a === undefined || b === null || b === undefined) {
    return (
      (a === null || a === undefined) &&
      (b === null || b === undefined)
    );
  }
  const numericA = pyNumeric(a);
  const numericB = pyNumeric(b);
  if (numericA === undefined || numericB === undefined) return false;
  return numericA === numericB;
}

/** Python dict `==`: the same key set with pairwise-equal values. */
function pyDictEq(a: Dict, b: Dict): boolean {
  const keys = dictKeys(a);
  if (keys.length !== dictKeys(b).length) return false;
  return keys.every(
    (key) => dictHas(b, key) && pyEq(dictGet(a, key), dictGet(b, key)),
  );
}

/** `item in container` over the containers Python supports. */
function pyContains(container: unknown, item: unknown): boolean {
  if (typeof container === 'string') {
    if (typeof item !== 'string') {
      throw new PyTypeError(
        `'in <string>' requires string as left operand,` +
          ` not ${pyTypeName(item)}`,
      );
    }
    return container.includes(item);
  }
  if (Array.isArray(container)) {
    return container.some((member) => pyEq(member, item));
  }
  if (container instanceof Set) {
    for (const member of container) if (pyEq(member, item)) return true;
    return false;
  }
  if (isDict(container)) {
    return typeof item === 'string' && dictHas(container, item);
  }
  throw new PyTypeError(
    `argument of type '${pyTypeName(container)}' is not iterable`,
  );
}

/**
 * `sorted()` ordering for strings: Python orders `str` by Unicode code
 * point while JavaScript's default sort uses UTF-16 code units. Comparing
 * code point by code point reproduces CPython ordering.
 */
function compareCodePoints(a: string, b: string): number {
  const left = a[Symbol.iterator]();
  const right = b[Symbol.iterator]();
  for (;;) {
    const l = left.next();
    const r = right.next();
    if (l.done) return r.done ? 0 : -1;
    if (r.done) return 1;
    if (l.value !== r.value) {
      return (l.value.codePointAt(0) ?? 0) - (r.value.codePointAt(0) ?? 0);
    }
  }
}

/** `sorted(strings)` — Python `str` ordering by code point. */
function pySortedStrings(values: Iterable<string>): string[] {
  return [...values].sort(compareCodePoints);
}

/** `copy.deepcopy` over the JSON/TOML-shaped values this module mutates. */
function pyDeepCopy(value: unknown): unknown {
  if (value instanceof Map) {
    return new Map<string, unknown>(
      [...value.entries()].map(([key, member]) => [
        key,
        pyDeepCopy(member),
      ]),
    );
  }
  if (Array.isArray(value)) return value.map(pyDeepCopy);
  if (isDict(value)) {
    const copy: Record<string, unknown> = {};
    for (const [key, member] of dictItems(value)) {
      copy[key] = pyDeepCopy(member);
    }
    return copy;
  }
  return value;
}

// --- Decoding and errors ---------------------------------------------------------

/** `json.loads` raising `ValueError` carrying the CPython error text. */
function jsonLoads(text: string): unknown {
  const error = jsonLoadsError(text);
  if (error !== null) {
    throw new ValueError(jsonLoadsErrorMessage(text, error));
  }
  return pyJsonLoads(text);
}

function isOSError(error: unknown): boolean {
  const name = (error as Error | undefined)?.name;
  return (
    name === 'OSError' ||
    name === 'FileNotFoundError' ||
    name === 'NotADirectoryError' ||
    name === 'IsADirectoryError' ||
    name === 'FileExistsError' ||
    name === 'PermissionError' ||
    (
      typeof (error as NodeJS.ErrnoException | undefined)?.code === 'string' &&
      typeof (error as NodeJS.ErrnoException | undefined)?.syscall === 'string'
    )
  );
}

/** Whether `error` lands in Python's `except (ValueError, OSError)`. */
function isValueOrOSError(error: unknown): boolean {
  return (
    (error as Error | undefined)?.name === 'ValueError' || isOSError(error)
  );
}

const OS_ERRNO: Record<string, [number, string]> = {
  EPERM: [1, 'Operation not permitted'],
  ENOENT: [2, 'No such file or directory'],
  EACCES: [13, 'Permission denied'],
  EBUSY: [16, 'Device or resource busy'],
  EEXIST: [17, 'File exists'],
  ENOTDIR: [20, 'Not a directory'],
  EISDIR: [21, 'Is a directory'],
  EROFS: [30, 'Read-only file system'],
  ENAMETOOLONG: [36, 'File name too long'],
  ENOTEMPTY: [39, 'Directory not empty'],
  ELOOP: [40, 'Too many levels of symbolic links'],
};

/**
 * `str(OSError)` for a Node errno error: `[Errno N] {strerror}: '{path}'`,
 * named after the OSError subclass CPython raises for the same code.
 */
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

/** `str(error)` for embedding in diagnostic messages. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// --- Filesystem ---------------------------------------------------------------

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

/**
 * Component-by-component `Path(path).resolve()` with `strict=False`.
 *
 * Unlike an `existsSync` ancestor walk, every component is inspected with
 * `lstatSync`, so a dangling final symlink still resolves to its target.
 * Link targets are resolved against the already-resolved prefix (including
 * `..` components they carry), matching `joinRealpath`/`pyResolve` in
 * `install.ts`. A cycle raises `ValueError` instead of silently returning
 * a partially resolved path.
 */
function joinRealpathResolved(
  path: string,
  rest: string,
  seen: Map<string, string | null>,
): { path: string; ok: boolean } {
  if (isAbsolute(rest)) {
    rest = rest.slice(1);
    path = sep;
  }
  while (rest !== '') {
    const index = rest.indexOf(sep);
    const name = index < 0 ? rest : rest.slice(0, index);
    rest = index < 0 ? '' : rest.slice(index + 1);
    if (name === '' || name === '.') continue;
    if (name === '..') {
      if (path !== '') {
        const tail = basename(path);
        path = dirname(path);
        if (tail === '..') path = join(path, '..', '..');
      } else {
        path = '..';
      }
      continue;
    }
    const newpath = path === '' ? name : join(path, name);
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(newpath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
        throw new ValueError(`symlink loop while resolving ${newpath}`);
      }
    }
    if (st === null || !st.isSymbolicLink()) {
      path = newpath;
      continue;
    }
    if (seen.has(newpath)) {
      const cached = seen.get(newpath);
      if (cached != null) {
        path = cached;
        continue;
      }
      return { path: join(newpath, rest), ok: false };
    }
    seen.set(newpath, null);
    let target: string;
    try {
      target = readlinkSync(newpath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
        throw new ValueError(`symlink loop while resolving ${newpath}`);
      }
      throw error;
    }
    const resolved = joinRealpathResolved(path, target, seen);
    path = resolved.path;
    if (!resolved.ok) return { path: join(path, rest), ok: false };
    seen.set(newpath, path);
  }
  return { path, ok: true };
}

function resolvePath(path: string): string {
  const resolved = joinRealpathResolved('', resolve(path), new Map());
  if (!resolved.ok) {
    throw new ValueError(`symlink loop while resolving ${path}`);
  }
  return isAbsolute(resolved.path)
    ? normalize(resolved.path)
    : resolve(resolved.path);
}

/** `path.is_relative_to(root)` — `path` already resolved by the caller. */
function isRelativeTo(root: string, path: string): boolean {
  if (root === '/') return isAbsolute(path);
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return path === root || path.startsWith(prefix);
}

/** `str.partition(sep)` → [before, sep-or-empty, after]. */
function partition(text: string, sep: string): [string, string, string] {
  const index = text.indexOf(sep);
  if (index < 0) return [text, '', ''];
  return [
    text.slice(0, index),
    sep,
    text.slice(index + sep.length),
  ];
}

/** Python's `str.strip()` whitespace set (differs from `String#trim`). */
const PY_STRIP =
  /^[\s\x1c-\x1f\x85\ufeff]+|[\s\x1c-\x1f\x85\ufeff]+$/g;

function pyStrip(text: string): string {
  return text.replace(PY_STRIP, '');
}

/** `str.splitlines(keepends=True)` — Python's line-boundary set. */
function splitlinesKeepends(text: string): string[] {
  const lines: string[] = [];
  const boundary = /[\n\x0b\f\r\x1c-\x1e\x85\u2028\u2029]/g;
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = boundary.exec(text)) !== null) {
    let end = match.index + 1;
    if (match[0] === '\r' && text[end] === '\n') end += 1;
    lines.push(text.slice(start, end));
    boundary.lastIndex = end;
    start = end;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

// --- Module constants ------------------------------------------------------------

export const CLIENTS = ['claude', 'codex', 'opencode'] as const;
export const SUPPORTED_CLIENTS = [
  'claude',
  'codex',
  'opencode',
  'antigravity',
] as const;
export const CLIENT_PATHS: Record<string, string> = {
  claude: '.mcp.json',
  codex: '.codex/config.toml',
  opencode: 'opencode.json',
  antigravity: ANTIGRAVITY_DESTINATION,
};
export const CLAUDE_SETTINGS = '.claude/settings.local.json';

export const LOCAL_CONFIG_REF_PREFIX = '<local_config_ref:';
export const COMMAND_REF_PREFIX = '<command_ref:';
export const SOURCE_REF_PREFIX = '<source_ref:';

export function localConfigRefPlaceholder(ref: string): string {
  return `${LOCAL_CONFIG_REF_PREFIX}${ref}>`;
}

export function commandRefPlaceholder(ref: string): string {
  return `${COMMAND_REF_PREFIX}${ref}>`;
}

export function sourceRefPlaceholder(client: string, registration: string): string {
  return `${SOURCE_REF_PREFIX}${client}/${registration}>`;
}

/** Whether any lexical component below `root` (or the whole outside path) is a symlink. */
function hasSymlinkComponent(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  const insideLexical =
    rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  const parts = insideLexical
    ? rel.split(sep).filter((part) => part && part !== '.')
    : candidate.split(sep).filter((part) => part && part !== '.');
  let current = insideLexical ? root : sep;
  for (const part of parts) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      // Missing components cannot themselves be symlinks; keep walking so a
      // dangling deeper path remains cheap and side-effect free to inspect.
    }
  }
  return false;
}

function posixRelative(root: string, path: string): string {
  return relative(root, path).split(sep).join('/');
}

function redactedIgnoreSource(source: string, resolvedRoot: string): string {
  if (source === '.git/info/exclude' || source.endsWith('/info/exclude')) {
    return '.git/info/exclude';
  }
  if (!isAbsolute(source)) {
    const clean = normalize(source).split(sep).join('/');
    return clean === '..' || clean.startsWith('../') ? 'global-exclude' : clean;
  }
  const clean = normalize(source);
  if (isRelativeTo(resolvedRoot, clean)) {
    return posixRelative(resolvedRoot, clean);
  }
  return 'global-exclude';
}

function checkoutInspection(
  destination: string,
  insideCheckout: boolean,
  symlink: boolean,
  symlinkLoop: boolean,
  client?: string,
  scopeLabel?: string,
  resolved?: string | null,
): { allowed: boolean; reason: string | null } {
  if (symlinkLoop) {
    return {
      allowed: false,
      reason:
        `destination ${destination} hits a symlink loop; refusing — ` +
        'no files written',
    };
  }
  if (!insideCheckout) {
    if (
      client === 'claude' &&
      (scopeLabel === 'local' ||
        (typeof resolved === 'string' && basename(resolved) === '.claude.json'))
    ) {
      return {
        allowed: false,
        reason:
          `destination ${destination} resolves outside the project root ` +
          "(Claude 'local' scope writes to ~/.claude.json, not the checkout); " +
          "use '.mcp.json' for Claude Code project registration — refusing — " +
          'no files written',
      };
    }
    if (symlink) {
      return {
        allowed: false,
        reason:
          `destination ${destination} resolves outside the project root ` +
          '(a symlinked component escapes the checkout); refusing — no files written',
      };
    }
    return {
      allowed: false,
      reason:
        `destination ${destination} resolves outside the project root` +
        (scopeLabel
          ? ` (scope label '${scopeLabel}' does not guarantee a checkout destination)`
          : '') +
        '; refusing — no files written',
    };
  }
  return { allowed: true, reason: null };
}

/**
 * Inspect one proposed destination without reading outside the checkout.
 *
 * The returned dict is intentionally redacted: `resolved` is a repository
 * relative POSIX path for checkout destinations and `null` for outside
 * destinations, so plan output never copies a user-home path merely because
 * a client scope label or symlink pointed there.
 */
export function inspectDestination(
  root: string,
  destination: string,
  options: {
    home?: string;
    client?: string;
    scopeLabel?: string;
    machineLocal?: boolean;
    inGitRepo?: boolean;
  } = {},
): Dict {
  const resolvedRoot = resolvePath(root);
  const home = options.home ?? homedir();
  let expanded = destination;
  if (destination === '~') expanded = home;
  else if (destination.startsWith('~/')) {
    expanded = join(home, destination.slice(2));
  }
  const candidate = isAbsolute(expanded)
    ? expanded
    : join(resolvedRoot, expanded);
  const symlink = hasSymlinkComponent(resolvedRoot, candidate);
  let resolved: string | null = null;
  let symlinkLoop = false;
  try {
    resolved = resolvePath(candidate);
  } catch (error) {
    if (
      (error as Error)?.name !== 'ValueError' ||
      !errorText(error).includes('symlink loop')
    ) {
      throw error;
    }
    symlinkLoop = true;
  }
  const insideCheckout =
    !symlinkLoop && resolved !== null && isRelativeTo(resolvedRoot, resolved);
  const present = insideCheckout ? isFile(candidate) : false;

  let inGitRepo = options.inGitRepo;
  if (insideCheckout && inGitRepo === undefined) {
    try {
      inGitRepo =
        runGit(resolvedRoot, ['rev-parse', '--is-inside-work-tree']).status === 0;
    } catch {
      inGitRepo = false;
    }
  }

  let gitStatus: string | null = null;
  let tracked: boolean | null = null;
  let ignored: boolean | null = null;
  let ignoreSource: string | null = null;
  let ignoreSourceTracked: boolean | null = null;
  if (insideCheckout && resolved !== null) {
    if (inGitRepo !== true) {
      gitStatus = 'not-git';
    } else {
      const repoRel = posixRelative(resolvedRoot, resolved);
      tracked =
        runGit(resolvedRoot, ['ls-files', '--error-unmatch', '--', repoRel])
          .status === 0;
      if (!tracked) {
        const check = runGit(resolvedRoot, ['check-ignore', '-v', '--', repoRel]);
        ignored = check.status === 0;
        if (ignored) {
          const source = check.stdout.split(':', 1)[0] ?? '';
          ignoreSource = redactedIgnoreSource(source, resolvedRoot);
          if (
            ignoreSource !== 'global-exclude' &&
            ignoreSource !== '.git/info/exclude'
          ) {
            ignoreSourceTracked =
              runGit(resolvedRoot, ['ls-files', '--error-unmatch', '--', ignoreSource])
                .status === 0;
          }
        }
      }
      gitStatus = tracked ? 'tracked' : ignored ? 'ignored' : 'untracked';
    }
  }

  const boundary = checkoutInspection(
    destination,
    insideCheckout,
    symlink,
    symlinkLoop,
    options.client,
    options.scopeLabel,
    resolved,
  );
  let allowed = boundary.allowed;
  let reason = boundary.reason;
  if (allowed && options.machineLocal === true) {
    if (gitStatus === 'tracked') {
      allowed = false;
      reason =
        `destination ${destination} is tracked by Git; private endpoints ` +
        'and machine-local values cannot be written to tracked files — ' +
        'refusing — no files written';
    } else if (gitStatus === 'untracked') {
      allowed = false;
      reason =
        `destination ${destination} is not git-ignored; generated files ` +
        'containing machine-local values must be ignored — refusing — ' +
        'no files written';
    } else if (gitStatus === 'ignored' && ignoreSource === 'global-exclude') {
      allowed = false;
      reason =
        `destination ${destination} is only ignored by a global Git ` +
        "excludes file, not this repository's .gitignore; generated files " +
        'containing machine-local values must be ignored in a repository ' +
        '.gitignore (so fresh checkouts inherit it) — refusing — no files written';
    } else if (gitStatus === 'ignored' && ignoreSource === '.git/info/exclude') {
      allowed = false;
      reason =
        `destination ${destination} is only ignored by .git/info/exclude, ` +
        "not this repository's .gitignore; generated files containing " +
        'machine-local values must be ignored in a repository .gitignore ' +
        '(so fresh checkouts inherit it) — refusing — no files written';
    }
  }

  return new Map<string, unknown>([
    ['destination', destination],
    [
      'resolved',
      insideCheckout && resolved !== null
        ? posixRelative(resolvedRoot, resolved)
        : null,
    ],
    ['inside_checkout', insideCheckout],
    ['symlink', symlink],
    ['symlink_loop', symlinkLoop],
    ['present', present],
    ['git_status', gitStatus],
    ['tracked', tracked],
    ['ignored', ignored],
    ['ignore_source', ignoreSource],
    ['ignore_source_tracked', ignoreSourceTracked],
    ['allowed', allowed],
    ['reason', reason],
  ]);
}

/** Evaluate a proposed edit for a client outside the supported helper. */
export function evaluateExternalProposal(
  root: string,
  proposal: {
    client: string;
    service: string;
    destination: string;
    scope_label?: string;
    verified_evidence?: string;
    machine_local?: boolean;
    redacted_summary?: string;
  },
  options: { home?: string } = {},
): Dict {
  const destination = inspectDestination(root, proposal.destination, {
    home: options.home,
    client: proposal.client,
    scopeLabel: proposal.scope_label,
    machineLocal: proposal.machine_local,
  });
  if ((SUPPORTED_CLIENTS as readonly string[]).includes(proposal.client)) {
    return new Map<string, unknown>([
      ['status', 'use-helper'],
      ['allowed', false],
      [
        'reason',
        `client ${proposal.client} is supported by the configure-mcp helper; ` +
          "use its reviewed check/plan/apply flow ('.mcp.json' for Claude " +
          "Code project registration, never Claude 'local' ~/.claude.json)",
      ],
      ['destination', destination],
    ]);
  }
  if (
    dictGet(destination, 'inside_checkout') !== true ||
    dictGet(destination, 'symlink_loop') === true
  ) {
    return new Map<string, unknown>([
      ['status', 'rejected-outside-checkout'],
      ['allowed', false],
      ['reason', dictGet(destination, 'reason')],
      ['destination', destination],
    ]);
  }
  if (typeof proposal.verified_evidence !== 'string' || !proposal.verified_evidence.trim()) {
    return new Map<string, unknown>([
      ['status', 'unverified'],
      ['allowed', false],
      [
        'reason',
        'a compatible checkout-scoped configuration format and verified ' +
          'checkout destination evidence are required before an external ' +
          'client edit can enter the reviewed plan',
      ],
      ['destination', destination],
    ]);
  }
  if (dictGet(destination, 'allowed') !== true) {
    return new Map<string, unknown>([
      ['status', 'rejected-git-boundary'],
      ['allowed', false],
      ['reason', dictGet(destination, 'reason')],
      ['destination', destination],
    ]);
  }
  return new Map<string, unknown>([
    ['status', 'proposed'],
    ['allowed', true],
    ['service', proposal.service],
    ['client', proposal.client],
    ['destination', destination],
    ['verified_evidence', proposal.verified_evidence],
    ['machine_local', proposal.machine_local === true],
    ['redacted_summary', proposal.redacted_summary ?? null],
    [
      'states',
      new Map<string, unknown>([
        ['registration', 'planned-external'],
        ['trust_or_approval', 'unverified'],
        ['live_project_access', 'unverified'],
      ]),
    ],
  ]);
}

export const STATES = [
  'satisfied',
  'proposed',
  'conflict',
  'missing-executable',
  'auth-unverified',
  'unsupported',
  'unknown-inspection',
  'undeclared',
] as const;

const CLAUDE_ENTRY_KEYS = new Set([
  'type',
  'url',
  'headers',
  'command',
  'args',
  'env',
]);
// Fields current Codex MCP documentation lists for [mcp_servers.<name>];
// anything else is flagged unsupported rather than silently carried.
const CODEX_ENTRY_KEYS = new Set([
  'command',
  'args',
  'env',
  'env_vars',
  'url',
  'bearer_token_env_var',
  'http_headers',
  'env_http_headers',
  'enabled',
  'required',
  'cwd',
  'startup_timeout_sec',
  'startup_timeout_ms',
  'tool_timeout_sec',
  'enabled_tools',
  'disabled_tools',
]);
const OPENCODE_ENTRY_KEYS = new Set([
  'type',
  'command',
  'environment',
  'enabled',
  'url',
  'headers',
  'oauth',
  'disabled',
  'timeout',
]);
const ANTIGRAVITY_ENTRY_KEYS = new Set([
  'command',
  'args',
  'env',
  'cwd',
  'serverUrl',
  'url',
  'headers',
  'disabled',
  'enabledTools',
  'disabledTools',
  'tools',
  'timeoutSeconds',
  'authProviderType',
  'oauth',
]);
const CLAUDE_ENV_TOKEN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const OPENCODE_ENV_TOKEN = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const ANTIGRAVITY_UNEXPANDED_REF =
  /\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\{env:[A-Za-z_][A-Za-z0-9_]*\}/;
const ANTIGRAVITY_UNEXPANDED_REF_CAPTURE =
  /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const ANTIGRAVITY_REMOTE_AUTH_UNSUPPORTED =
  "Antigravity's workspace mcp_config.json does not expand environment" +
  ' references (verified with Antigravity 1.5.18); a bearer credential' +
  ' would have to be written as a literal value, which this tooling' +
  ' never does';
// Registration names become client configuration keys and approval entries in
// enabledMcpjsonServers; anything outside this shape (wildcards, spaces,
// dots, separators) is refused at mapping input, plan build and plan
// validation.
const REGISTRATION_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Return a diagnostic when `name` is unsafe, else `null`. */
export function registrationNameProblem(name: unknown): string | null {
  // Names containing `__` are ambiguous under Claude's permission-rule
  // grammar (`mcp__<server>` vs `mcp__<server>__<tool>`):
  // `mcp__victim__read` grants tool `read` on server `victim`, not
  // server-wide access for `victim__read`.
  if (typeof name !== 'string' || !REGISTRATION_NAME.test(name)) {
    return 'registration names must match ^[A-Za-z0-9][A-Za-z0-9_-]*$';
  }
  if (name.includes('__')) {
    return (
      "registration names must not contain '__' — Claude reads" +
      ' mcp__<name> with a double underscore as a per-tool grant'
    );
  }
  return null;
}

// Static inspection can never verify Codex project trust; the standing
// note is reported whenever Codex is in scope, never checked off.
export const CODEX_TRUST_NOTE =
  'Codex project trust is a separate prerequisite; this helper never' +
  ' edits global or trust settings; verify trust before relying on' +
  ' applied configuration.';

function checkClients(clients: readonly string[]): readonly string[] {
  const supported = [...Object.keys(CLIENT_PATHS), 't3'];
  const unknown = clients.filter(
    (client) => client !== 't3' && !Object.hasOwn(CLIENT_PATHS, client),
  );
  if (unknown.length) {
    throw new ValueError(
      `unknown client(s) ${unknown.join(', ')}; supported:` +
        ` ${supported.join(', ')}`,
    );
  }
  if (clients.includes('t3') && clients.length !== 1) {
    throw new ValueError(
      'client t3 uses agent-led machine state and must be selected alone; ' +
        'run checkout-client checks and plans separately',
    );
  }
  return clients;
}

const HARNESS_DISPLAY_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
};

type TriState = 'yes' | 'no' | 'unverified';

interface HarnessSelection {
  mode: 'auto' | 'explicit';
  selectedClients: string[];
  detection?: HarnessDetectionReport;
}

function extractHarnessDetection(
  inventory: unknown,
): HarnessDetectionReport | null {
  if (!isDict(inventory)) return null;
  const raw = dictGet(inventory, 'harness_detection');
  if (!isDict(raw)) return null;
  if (dictGet(raw, 'kind') !== HARNESS_REPORT_KIND) return null;
  const rawHarnesses = dictGet(raw, 'harnesses');
  if (!Array.isArray(rawHarnesses)) return null;
  const rawPlatform = dictGet(raw, 'platform');
  if (!isDict(rawPlatform)) return null;
  const platformId = dictGet(rawPlatform, 'id');
  const platformStatus = dictGet(rawPlatform, 'status');
  if (
    typeof platformId !== 'string' ||
    (platformStatus !== 'known' && platformStatus !== 'unknown-inspection')
  ) {
    return null;
  }
  const harnesses: HarnessReport[] = [];
  for (const item of rawHarnesses) {
    if (!isDict(item)) return null;
    const id = dictGet(item, 'id');
    const name = dictGet(item, 'name');
    const support = dictGet(item, 'support');
    const presence = dictGet(item, 'presence');
    if (
      typeof id !== 'string' ||
      typeof name !== 'string' ||
      (support !== 'supported' &&
        support !== 'unsupported' &&
        support !== 'unknown-inspection') ||
      (presence !== 'detected' &&
        presence !== 'absent' &&
        presence !== 'unknown-inspection')
    ) {
      return null;
    }
    harnesses.push({
      id,
      name,
      support,
      presence,
      mcp_translator:
        dictGet(item, 'mcp_translator') === 'supported'
          ? 'supported'
          : 'unsupported',
      checkout_config_verified: dictGet(item, 'checkout_config_verified') === true,
      executable: {
        candidates: [],
        found: null,
        command: null,
        path: null,
      },
      config_locations: { project: [], user: [] },
      notes: [],
    });
  }
  const rawProbed = dictGet(raw, 'probed_unsupported');
  const probedUnsupported = Array.isArray(rawProbed)
    ? rawProbed.filter((v): v is string => typeof v === 'string')
    : [];
  return {
    kind: HARNESS_REPORT_KIND,
    version: 1,
    platform: { id: platformId, status: platformStatus },
    harnesses,
    probed_unsupported: probedUnsupported,
    notes: [],
  };
}

function installedSupportedClients(detection: HarnessDetectionReport): string[] {
  return SUPPORTED_CLIENTS.filter((id) =>
    detection.harnesses.some(
      (h) => h.id === id && h.support === 'supported' && h.presence === 'detected',
    ),
  );
}

function resolveHarnessSelection(
  root: string,
  options: {
    clients?: readonly string[] | 'auto';
    harnessDetection?: HarnessDetectionReport;
    detectOptions?: Omit<DetectHarnessesOptions, 'root'>;
    inventory?: unknown;
  },
): HarnessSelection {
  if (
    options.clients === 'auto' ||
    (options.clients === undefined && options.harnessDetection !== undefined)
  ) {
    const detection =
      options.harnessDetection ??
      extractHarnessDetection(options.inventory) ??
      detectHarnesses({ root, ...options.detectOptions });
    return {
      mode: 'auto',
      selectedClients: installedSupportedClients(detection),
      detection,
    };
  }
  if (options.clients !== undefined) {
    return {
      mode: 'explicit',
      selectedClients: [...checkClients(options.clients)],
      detection:
        options.harnessDetection ??
        extractHarnessDetection(options.inventory) ??
        undefined,
    };
  }
  return {
    mode: 'explicit',
    selectedClients: [...CLIENTS],
    detection: extractHarnessDetection(options.inventory) ?? undefined,
  };
}

function harnessServiceEntry(serviceId: string, registered: TriState): Dict {
  return new Map<string, unknown>([
    ['service', serviceId],
    ['registered', registered],
    ['signed_in', 'unverified'],
    ['verified', 'unverified'],
  ]);
}

function rollupRegistered(services: readonly Dict[]): TriState {
  if (services.length === 0) return 'unverified';
  if (services.every((s) => dictGet(s, 'registered') === 'yes')) return 'yes';
  if (services.every((s) => dictGet(s, 'registered') === 'no')) return 'no';
  return 'unverified';
}

function excludedHarnessReason(
  selection: HarnessSelection,
  detected: HarnessReport | undefined,
): string {
  if (
    selection.detection?.platform.status === 'unknown-inspection' ||
    detected?.presence === 'unknown-inspection'
  ) {
    return 'platform outside supported harness inspection table; pass --clients explicitly to include it';
  }
  if (selection.mode === 'explicit' && detected?.presence === 'detected') {
    return 'detected on this machine, but excluded by explicit --clients selection';
  }
  if (selection.mode === 'explicit' && selection.detection === undefined) {
    return 'excluded by explicit --clients selection';
  }
  return 'not installed (not detected on this machine)';
}

function unsupportedHarnessReason(id: string): string {
  if (id === 'devin') {
    return 'Devin project MCP writer is not yet supported (pending #60 slice 2)';
  }
  if (id === 'grok') {
    return 'no supported MCP translator or verified checkout MCP configuration path in this toolkit';
  }
  return 'no supported MCP translator in this toolkit';
}

function buildHarnessesReport(
  selection: HarnessSelection,
  servicesByClient: Map<string, Dict[]>,
): Dict[] {
  const selectedSet = new Set(selection.selectedClients);
  const detectedById = new Map<string, HarnessReport>();
  if (selection.detection !== undefined) {
    for (const h of selection.detection.harnesses) {
      detectedById.set(h.id, h);
    }
  }
  const report: Dict[] = [];
  for (const id of SUPPORTED_CLIENTS) {
    const name = HARNESS_DISPLAY_NAMES[id] ?? id;
    if (selectedSet.has(id)) {
      const services = servicesByClient.get(id) ?? [];
      report.push(
        new Map<string, unknown>([
          ['id', id],
          ['name', name],
          ['status', 'included'],
          ['reason', null],
          ['registered', rollupRegistered(services)],
          ['signed_in', 'unverified'],
          ['verified', 'unverified'],
          ['services', services],
        ]),
      );
    } else {
      report.push(
        new Map<string, unknown>([
          ['id', id],
          ['name', name],
          ['status', 'excluded'],
          ['reason', excludedHarnessReason(selection, detectedById.get(id))],
          ['registered', 'unverified'],
          ['signed_in', 'unverified'],
          ['verified', 'unverified'],
          ['services', [] as Dict[]],
        ]),
      );
    }
  }
  if (selection.detection !== undefined) {
    for (const h of selection.detection.harnesses) {
      if (h.support === 'unsupported' && h.presence === 'detected') {
        report.push(
          new Map<string, unknown>([
            ['id', h.id],
            ['name', h.name],
            ['status', 'unsupported'],
            ['reason', unsupportedHarnessReason(h.id)],
            ['registered', 'unverified'],
            ['signed_in', 'unverified'],
            ['verified', 'unverified'],
            ['services', [] as Dict[]],
          ]),
        );
      }
    }
  }
  return report;
}

function assessServiceRegistered(
  res: Dict,
  block: Dict,
  entries: Map<string, InspectEntry>,
): TriState {
  const state = dictGet(res, 'state');
  if (state === 'satisfied' || state === 'auth-unverified') return 'yes';
  if (state === 'missing-executable') {
    return dictHas(res, 'registration_file') ? 'yes' : 'no';
  }
  if (state === 'proposed') {
    const candidates = dictGet(res, 'candidates');
    return Array.isArray(candidates) && candidates.length > 0
      ? 'unverified'
      : 'no';
  }
  if (state === 'unsupported') {
    if (
      dictGet(block, 'outside_checkout') === true ||
      dictHas(res, 'registration_file')
    ) {
      return 'unverified';
    }
    if (dictGet(block, 'present') === false) return 'no';
    const reg = dictGet(res, 'registration');
    if (typeof reg === 'string' && entries.has(reg)) return 'unverified';
    return 'no';
  }
  return 'unverified';
}

function planServiceRegistered(act: Dict, block: Dict): TriState {
  const action = dictGet(act, 'action');
  if (action === 'reuse' || action === 'approval-grant') return 'yes';
  if (action === 'add') {
    return dictGet(act, 'personal_regenerate') === true ? 'yes' : 'no';
  }
  if (action === 'unsupported') {
    return dictGet(block, 'present') === false ? 'no' : 'unverified';
  }
  return 'unverified';
}

/** Confirmed registration names must be usable destination names. */
export function checkMapping(mapping: unknown): Dict {
  // A mapping entry names what later becomes a client configuration key
  // and an approval entry; wildcard or otherwise malformed names are
  // refused here at mapping input, before any inspection or planning.
  if (!isDict(mapping)) {
    throw new ValueError(
      'mapping must be a service-id -> client -> registration-name' +
        ' mapping',
    );
  }
  for (const [serviceId, perClient] of dictItems(mapping)) {
    if (!isDict(perClient)) {
      throw new ValueError(
        `mapping for ${pyRepr(serviceId)} must be a client ->` +
          ' registration-name mapping',
      );
    }
    for (const [client, name] of dictItems(perClient)) {
      const problem = registrationNameProblem(name);
      if (problem !== null) {
        throw new ValueError(
          `mapping for ${pyRepr(serviceId)} on ${client} names` +
            ` registration ${pyRepr(name)}; ${problem}`,
        );
      }
    }
  }
  return mapping;
}

/** (manifest info, services) — absence and invalidity are graceful. */
function manifestOf(root: string): [Dict, Dict[]] {
  const info: Dict = new Map<string, unknown>([
    ['path', mcpRequirements.MANIFEST],
  ]);
  let manifest: Map<string, unknown> | null;
  try {
    manifest = mcpRequirements.loadManifest(root);
  } catch (error) {
    if ((error as Error)?.name !== 'ValueError') throw error;
    dictSet(info, 'present', true);
    dictSet(info, 'error', errorText(error));
    return [info, []];
  }
  if (manifest === null) {
    dictSet(info, 'present', false);
    dictSet(
      info,
      'note',
      'no .agents/mcp-requirements.json; the project' +
        ' declares no MCP requirements to align',
    );
    return [info, []];
  }
  dictSet(info, 'present', true);
  const services = dictGet(manifest, 'services') as Dict[];
  dictSet(
    info,
    'services',
    services.map((service) => dictGet(service, 'id')),
  );
  return [info, services];
}

/** Remote endpoint URLs the tracked manifest explicitly makes portable. */
function declaredManifestUrls(services: readonly Dict[]): string[] {
  const urls: string[] = [];
  for (const service of services) {
    const connection = dictGetOr(service, 'connection', null);
    if (
      isDict(connection) &&
      dictGet(connection, 'type') === 'remote' &&
      typeof dictGet(connection, 'url') === 'string'
    ) {
      urls.push(dictGet(connection, 'url') as string);
    }
  }
  return urls;
}

// --- Client file parsing -----------------------------------------------------

export interface InspectEntry {
  name: string;
  shape: string;
  transport: string | null;
  inspection: string;
  url: string | null;
  command: string[] | null;
  enabled: boolean | null;
  env_names: Set<string>;
  header_names: Set<string>;
  env_refs: Set<string>;
  credential_names: Set<string>;
  inline_secrets: number;
  notes: string[];
  layers: string[];
  file?: string;
  files?: string[];
  env_values?: Map<string, unknown>;
  header_values?: Map<string, unknown>;
}

export interface OpencodeAux {
  shadowed: Set<string>;
  file_conflicts?: Map<string, string[]>;
  entries_all?: Map<string, InspectEntry[]>;
}

// The public block is a plain object: memory_connections indexes it with
// bracket access, and its keys are fixed non-integer-like names, so
// insertion order survives either shape.
export type ParsedClient = [
  Record<string, unknown>,
  Map<string, InspectEntry>,
  OpencodeAux,
];

function inspectEntry(name: string, shape: string): InspectEntry {
  return {
    name,
    shape,
    transport: null,
    inspection: 'ok',
    url: null,
    command: null,
    enabled: null,
    env_names: new Set(),
    header_names: new Set(),
    env_refs: new Set(),
    credential_names: new Set(),
    inline_secrets: 0,
    notes: [],
    layers: [],
  };
}

/** Allowlisted, redacted view of one registration entry. */
function publicEntry(
  entry: InspectEntry,
  declaredUrls: readonly string[] = [],
): Dict {
  const rawEndpoint = endpointReport(entry.url);
  const isDeclared =
    rawEndpoint !== null &&
    declaredUrls.some((declared) => equivalentUrl(entry.url, declared));
  let endpoint: EndpointReport | null = rawEndpoint;
  if (rawEndpoint !== null && isDeclared) {
    endpoint = {
      ...rawEndpoint,
      host: pyUrlsplit(entry.url as string).hostname,
      host_redacted: false,
    };
  }
  const command =
    entry.command !== null && entry.command.length > 0
      ? redactCommandToken(entry.command[0])
      : null;
  const block = new Map<string, unknown>([
    ['transport', entry.transport],
    ['inspection', entry.inspection],
    ['shape', entry.shape],
    ['url', redactedEndpointUrl(endpoint)],
    ['endpoint', endpoint],
    ['command', command],
    ['args', entry.command ? entry.command.length - 1 : 0],
    ['enabled', entry.enabled],
    ['env_names', pySortedStrings(entry.env_names)],
    ['header_names', pySortedStrings(entry.header_names)],
    ['env_refs', pySortedStrings(entry.env_refs)],
    ['credential_names', pySortedStrings(entry.credential_names)],
    ['notes', [...entry.notes]],
  ]);
  if (entry.layers.length) block.set('layers', entry.layers);
  if (entry.file !== undefined) block.set('file', entry.file);
  if (entry.files !== undefined && entry.files.length > 1) {
    block.set('files', [...entry.files]);
  }
  if (entry.inline_secrets) {
    (block.get('notes') as string[]).push(
      `${entry.inline_secrets} literal value(s) present (redacted)`,
    );
  }
  return block;
}

/**
 * Record a remote entry's url, flagging authorities that cannot parse.
 *
 * The diagnostic names only the field — urlsplit errors embed the
 * offending text, which may be secret-bearing.
 */
function checkUrl(entry: InspectEntry, url: string): void {
  try {
    const parts = pyUrlsplit(url);
    void parts.hostname;
    void parts.port;
  } catch (error) {
    if ((error as Error)?.name !== 'ValueError') throw error;
    inspectMalformed(entry, "'url' has an invalid port or authority");
    return;
  }
  entry.url = url;
}

/** A malformed field degrades the entry to unknown-inspection. */
function inspectMalformed(entry: InspectEntry, what: string): void {
  if (entry.inspection === 'ok') entry.inspection = 'unknown';
  entry.notes.push(what);
}

/** Mark an entry unknown after an unexpected parse error. */
function inspectUninspectable(
  entry: InspectEntry,
  error: unknown,
): InspectEntry {
  entry.inspection = 'unknown';
  entry.notes.push(
    'the registration could not be inspected; reported as unknown' +
      ` (${(error as Error).name ?? 'Error'})`,
  );
  return entry;
}

function headerRefs(
  entry: InspectEntry,
  headers: Dict,
  tokenRef: RegExp,
): void {
  for (const [header, value] of dictItems(headers)) {
    entry.header_names.add(header);
    const refs =
      typeof value === 'string'
        ? [...value.matchAll(tokenRef)].map((match) => match[1])
        : [];
    if (refs.length) refs.forEach((ref) => entry.env_refs.add(ref));
    else entry.inline_secrets += 1;
  }
}

function envRefs(
  entry: InspectEntry,
  values: unknown[],
  tokenRef: RegExp,
): void {
  for (const value of values) {
    const refs =
      typeof value === 'string'
        ? [...value.matchAll(tokenRef)].map((match) => match[1])
        : [];
    if (refs.length) refs.forEach((ref) => entry.env_refs.add(ref));
    else entry.inline_secrets += 1;
  }
}

function argsOf(argv: string[], raw: unknown, entry: InspectEntry): string[] {
  if (!Array.isArray(raw) || raw.some((arg) => typeof arg !== 'string')) {
    entry.inspection = 'unknown';
    entry.notes.push("'args'/'command' must be an array of strings");
    return argv;
  }
  return [...argv, ...(raw as string[])];
}

function claudeEntries(doc: unknown): [Map<string, InspectEntry>, string[]] {
  const entries = new Map<string, InspectEntry>();
  const diagnostics: string[] = [];
  if (!isDict(doc)) return [entries, ['top-level JSON is not an object']];
  const servers = dictGetOr(doc, 'mcpServers', {});
  if (!isDict(servers)) {
    if (dictHas(doc, 'mcpServers')) {
      diagnostics.push("'mcpServers' is not an object");
    }
    return [entries, diagnostics];
  }
  for (const [name, raw] of dictItems(servers)) {
    try {
      entries.set(name, claudeEntryInspect(name, raw));
    } catch (error) {
      entries.set(
        name,
        inspectUninspectable(inspectEntry(name, 'project'), error),
      );
    }
  }
  return [entries, diagnostics];
}

function claudeEntryInspect(name: string, raw: unknown): InspectEntry {
  const entry = inspectEntry(name, 'project');
  if (!isDict(raw)) {
    entry.inspection = 'unknown';
    entry.notes.push('entry is not an object');
    return entry;
  }
  const extra = pySortedStrings(
    dictKeys(raw).filter((key) => !CLAUDE_ENTRY_KEYS.has(key)),
  );
  if (extra.length) {
    entry.notes.push(`unrecognized fields: ${extra.join(', ')}`);
  }
  const kind = dictGet(raw, 'type');
  if (kind === 'http' || kind === 'sse') {
    entry.transport = 'remote';
    const url = dictGet(raw, 'url');
    if (typeof url !== 'string' || !url) {
      entry.inspection = 'unknown';
      entry.notes.push(`${kind} entry without a string 'url'`);
    } else {
      checkUrl(entry, url);
    }
    const headers = dictGetOr(raw, 'headers', {});
    if (isDict(headers)) {
      headerRefs(entry, headers, CLAUDE_ENV_TOKEN);
    } else {
      entry.inspection = 'unknown';
      entry.notes.push("'headers' is not an object");
    }
  } else if (typeof kind === 'string') {
    entry.inspection = 'unsupported';
    entry.notes.push(
      "transport 'type' <redacted> is not supported by Claude" +
        " project .mcp.json (expected 'http', 'sse' or a command" +
        ' entry)',
    );
  } else if (typeof dictGet(raw, 'command') === 'string') {
    entry.transport = 'stdio';
    entry.command = argsOf(
      [dictGet(raw, 'command') as string],
      dictGetOr(raw, 'args', []),
      entry,
    );
    const env = dictGetOr(raw, 'env', {});
    if (isDict(env)) {
      entry.env_names = new Set(dictKeys(env));
      envRefs(
        entry,
        dictItems(env).map(([, value]) => value),
        CLAUDE_ENV_TOKEN,
      );
    } else {
      entry.inspection = 'unknown';
      entry.notes.push("'env' is not an object");
    }
  } else {
    entry.inspection = 'unknown';
    entry.notes.push(
      'entry matches neither {command, args?, env?} nor {type:' +
        ' http|sse, url, headers?}',
    );
  }
  return entry;
}

function codexEntries(doc: unknown): [Map<string, InspectEntry>, string[]] {
  const entries = new Map<string, InspectEntry>();
  const diagnostics: string[] = [];
  if (!isDict(doc)) return [entries, ['top-level TOML is not a table']];
  const servers = dictGetOr(doc, 'mcp_servers', {});
  if (!isDict(servers)) {
    if (dictHas(doc, 'mcp_servers')) {
      diagnostics.push("'mcp_servers' is not a table");
    }
    return [entries, diagnostics];
  }
  for (const [name, raw] of dictItems(servers)) {
    try {
      entries.set(name, codexEntryInspect(name, raw));
    } catch (error) {
      entries.set(
        name,
        inspectUninspectable(inspectEntry(name, 'project'), error),
      );
    }
  }
  return [entries, diagnostics];
}

function codexEntryInspect(name: string, raw: unknown): InspectEntry {
  const entry = inspectEntry(name, 'project');
  if (!isDict(raw)) {
    entry.inspection = 'unknown';
    entry.notes.push('entry is not a table');
    return entry;
  }
  const extra = pySortedStrings(
    dictKeys(raw).filter((key) => !CODEX_ENTRY_KEYS.has(key)),
  );
  if (extra.length) {
    entry.inspection = 'unsupported';
    entry.notes.push(
      'field(s) not supported by current Codex MCP configuration:' +
        ` ${extra.join(', ')}`,
    );
  }
  const url = dictGet(raw, 'url');
  const command = dictGet(raw, 'command');
  if (typeof url === 'string' && url) {
    entry.transport = 'remote';
    checkUrl(entry, url);
    if (command !== undefined && command !== null) {
      entry.notes.push(
        "entry sets both 'url' and 'command'; Codex treats one" +
          ' entry as one transport',
      );
    }
  } else if (typeof command === 'string' && command) {
    entry.transport = 'stdio';
    entry.command = argsOf([command], dictGetOr(raw, 'args', []), entry);
  } else {
    if (entry.inspection === 'ok') entry.inspection = 'unknown';
    entry.notes.push("entry declares neither 'url' nor" + " 'command'");
  }
  const env = dictGetOr(raw, 'env', {});
  if (isDict(env)) {
    entry.env_names = new Set(dictKeys(env));
    // Codex env values are literal; every one is secret-bearing.
    entry.inline_secrets += dictItems(env).filter(
      ([, value]) => typeof value === 'string',
    ).length;
  } else if (dictHas(raw, 'env')) {
    inspectMalformed(entry, "'env' must be a table");
  }
  const envVars = dictGet(raw, 'env_vars');
  if (envVars !== undefined && envVars !== null) {
    if (
      Array.isArray(envVars) &&
      envVars.every((ref) => typeof ref === 'string')
    ) {
      for (const ref of envVars) entry.credential_names.add(ref as string);
    } else {
      inspectMalformed(entry, "'env_vars' must be an array of strings");
    }
  }
  const bearer = dictGet(raw, 'bearer_token_env_var');
  if (typeof bearer === 'string') {
    entry.credential_names.add(bearer);
  } else if (dictHas(raw, 'bearer_token_env_var')) {
    inspectMalformed(entry, "'bearer_token_env_var' must be a string");
  }
  const headers = dictGetOr(raw, 'http_headers', {});
  if (isDict(headers)) {
    headerRefs(entry, headers, CLAUDE_ENV_TOKEN);
  } else if (dictHas(raw, 'http_headers')) {
    inspectMalformed(entry, "'http_headers' must be a table");
  }
  const envHeaders = dictGetOr(raw, 'env_http_headers', {});
  if (isDict(envHeaders)) {
    for (const [header, ref] of dictItems(envHeaders)) {
      entry.header_names.add(header);
      if (typeof ref === 'string') entry.env_refs.add(ref);
    }
  } else if (dictHas(raw, 'env_http_headers')) {
    inspectMalformed(entry, "'env_http_headers' must be a table");
  }
  if (typeof dictGet(raw, 'enabled') === 'boolean') {
    entry.enabled = dictGet(raw, 'enabled') as boolean;
  }
  return entry;
}

function opencodeEntries(
  doc: unknown,
): [Map<string, InspectEntry>, string[], OpencodeAux] {
  const entries = new Map<string, InspectEntry>();
  const diagnostics: string[] = [];
  const aux: OpencodeAux = { shadowed: new Set<string>() };
  if (!isDict(doc)) {
    return [entries, ['top-level JSON is not an object'], aux];
  }
  const mcp = dictGetOr(doc, 'mcp', {});
  if (!isDict(mcp)) {
    if (dictHas(doc, 'mcp')) diagnostics.push("'mcp' is not an object");
    return [entries, diagnostics, aux];
  }
  const layers = new Map<string, [string, unknown][]>();
  const servers = dictGetOr(mcp, 'servers', {});
  if (isDict(servers)) {
    for (const [name, raw] of dictItems(servers)) {
      const defs = layers.get(name) ?? [];
      defs.push(['mcp.servers', raw]);
      layers.set(name, defs);
    }
  }
  for (const [name, raw] of dictItems(mcp)) {
    if (name === 'servers') continue;
    const defs = layers.get(name) ?? [];
    defs.push(['mcp', raw]);
    layers.set(name, defs);
  }
  for (const [name, defs] of layers) {
    // The generated v2 layer wins for the effective view, matching
    // memory_connections' treatment of mcp.<name> as the legacy shape.
    const [shape, raw] = defs.find((d) => d[0] === 'mcp.servers') ?? defs[0];
    let inspected: InspectEntry;
    try {
      inspected = opencodeEntryInspect(name, shape, raw);
    } catch (error) {
      inspected = inspectUninspectable(inspectEntry(name, shape), error);
    }
    inspected.layers = pySortedStrings(defs.map(([layer]) => layer));
    entries.set(name, inspected);
    if (defs.length > 1) {
      aux.shadowed.add(name);
      diagnostics.push(
        `registration ${pyStrRepr(name)} is defined under both 'mcp' and` +
          " 'mcp.servers'; the duplicate needs explicit resolution",
      );
    }
  }
  return [entries, diagnostics, aux];
}

function opencodeEntryInspect(
  name: string,
  shape: string,
  raw: unknown,
): InspectEntry {
  const entry = inspectEntry(name, shape);
  if (!isDict(raw)) {
    entry.inspection = 'unknown';
    entry.notes.push('entry is not an object');
    return entry;
  }
  const extra = pySortedStrings(
    dictKeys(raw).filter((key) => !OPENCODE_ENTRY_KEYS.has(key)),
  );
  if (extra.length) {
    entry.notes.push(`unrecognized fields: ${extra.join(', ')}`);
  }
  const kind = dictGet(raw, 'type');
  if (kind === 'remote') {
    entry.transport = 'remote';
    const url = dictGet(raw, 'url');
    if (typeof url !== 'string' || !url) {
      entry.inspection = 'unknown';
      entry.notes.push("remote entry without a string 'url'");
    } else {
      checkUrl(entry, url);
    }
    const headers = dictGetOr(raw, 'headers', {});
    if (isDict(headers)) {
      headerRefs(entry, headers, OPENCODE_ENV_TOKEN);
    } else {
      entry.inspection = 'unknown';
      entry.notes.push("'headers' is not an object");
    }
    if (dictHas(raw, 'oauth')) {
      entry.notes.push(
        "explicit 'oauth' policy recorded; authentication path is" +
          ' an owner decision',
      );
    }
  } else if (kind === 'local') {
    entry.transport = 'stdio';
    if (Array.isArray(dictGet(raw, 'command'))) {
      entry.command = argsOf([], dictGet(raw, 'command'), entry);
    } else {
      entry.inspection = 'unknown';
      entry.notes.push("local entry without a 'command' array");
    }
    const environment = dictGetOr(raw, 'environment', {});
    if (isDict(environment)) {
      entry.env_names = new Set(dictKeys(environment));
      envRefs(
        entry,
        dictItems(environment).map(([, value]) => value),
        OPENCODE_ENV_TOKEN,
      );
    } else {
      entry.inspection = 'unknown';
      entry.notes.push("'environment' is not an object");
    }
  } else if (typeof kind === 'string') {
    entry.inspection = 'unsupported';
    entry.notes.push(
      "transport 'type' <redacted> is not supported by OpenCode" +
        " (expected 'local' or 'remote')",
    );
  } else {
    entry.inspection = 'unknown';
    entry.notes.push("entry declares no 'type' of 'local' or" + " 'remote'");
  }
  if (typeof dictGet(raw, 'enabled') === 'boolean') {
    entry.enabled = dictGet(raw, 'enabled') as boolean;
  }
  if (dictGet(raw, 'disabled') === true) {
    entry.enabled = false;
  }
  return entry;
}

function antigravityEntries(
  doc: unknown,
): [Map<string, InspectEntry>, string[]] {
  const entries = new Map<string, InspectEntry>();
  const diagnostics: string[] = [];
  if (!isDict(doc)) return [entries, ['top-level JSON is not an object']];
  const servers = dictGetOr(doc, 'mcpServers', {});
  if (!isDict(servers)) {
    if (dictHas(doc, 'mcpServers')) {
      diagnostics.push("'mcpServers' is not an object");
    }
    return [entries, diagnostics];
  }
  for (const [name, raw] of dictItems(servers)) {
    try {
      entries.set(name, antigravityEntryInspect(name, raw));
    } catch (error) {
      entries.set(
        name,
        inspectUninspectable(inspectEntry(name, 'project'), error),
      );
    }
  }
  return [entries, diagnostics];
}

/**
 * Inspect one already-parsed client configuration document.
 *
 * This pure helper exposes the same per-client registration parsers used
 * for project files to read-only inventory code. It performs no file or
 * environment access; callers own locating and reading the document.
 */
export function inspectRegistrationDocument(
  client: string,
  doc: unknown,
): [Map<string, InspectEntry>, string[], OpencodeAux] {
  if (client === 'claude') {
    const [entries, diagnostics] = claudeEntries(doc);
    return [entries, diagnostics, { shadowed: new Set<string>() }];
  }
  if (client === 'codex') {
    const [entries, diagnostics] = codexEntries(doc);
    return [entries, diagnostics, { shadowed: new Set<string>() }];
  }
  if (client === 'opencode') return opencodeEntries(doc);
  if (client === 'antigravity') {
    const [entries, diagnostics] = antigravityEntries(doc);
    return [entries, diagnostics, { shadowed: new Set<string>() }];
  }
  throw new ValueError(
    `unknown client ${pyStrRepr(client)}; supported:` +
      ` ${Object.keys(CLIENT_PATHS).join(', ')}`,
  );
}

function antigravityEntryInspect(name: string, raw: unknown): InspectEntry {
  const entry = inspectEntry(name, 'project');
  if (!isDict(raw)) {
    entry.inspection = 'unknown';
    entry.notes.push('entry is not an object');
    return entry;
  }
  const hasHttpUrl = dictHas(raw, 'httpUrl');
  const extra = pySortedStrings(
    dictKeys(raw).filter(
      (key) => !ANTIGRAVITY_ENTRY_KEYS.has(key) && key !== 'httpUrl',
    ),
  );
  if (extra.length) {
    entry.notes.push(`unrecognized fields: ${extra.join(', ')}`);
  }
  if (hasHttpUrl) {
    entry.inspection = 'unsupported';
    entry.notes.push(
      "'httpUrl' is not supported by Antigravity; only Streamable HTTP via" +
        " 'serverUrl' (or alias 'url') is supported",
    );
  }
  const hasServerUrl = dictHas(raw, 'serverUrl');
  const hasUrl = dictHas(raw, 'url');
  const command = dictGet(raw, 'command');
  if (hasServerUrl || hasUrl) {
    entry.transport = 'remote';
    if (hasServerUrl && hasUrl) {
      entry.notes.push(
        "entry sets both 'serverUrl' and 'url'; 'serverUrl' takes precedence",
      );
    }
    const chosenField = hasServerUrl ? 'serverUrl' : 'url';
    const chosenUrl = dictGet(raw, chosenField);
    if (typeof chosenUrl !== 'string' || !chosenUrl) {
      inspectMalformed(entry, `remote entry without a string '${chosenField}'`);
    } else {
      checkUrl(entry, chosenUrl);
    }
    if (command !== undefined && command !== null) {
      entry.notes.push(
        `entry sets both '${chosenField}' and 'command'; Antigravity treats` +
          ' one entry as one transport',
      );
    }
    const headers = dictGetOr(raw, 'headers', {});
    if (isDict(headers)) {
      const refLikeHeaders: string[] = [];
      const headerValues = new Map<string, unknown>();
      for (const [header, value] of dictItems(headers)) {
        entry.header_names.add(header);
        headerValues.set(header, value);
        entry.inline_secrets += 1;
        if (
          typeof value === 'string' &&
          ANTIGRAVITY_UNEXPANDED_REF.test(value)
        ) {
          refLikeHeaders.push(header);
        }
      }
      if (headerValues.size) entry.header_values = headerValues;
      if (entry.header_names.size) {
        entry.notes.push(
          `literal header value(s) present: ${pySortedStrings(entry.header_names).join(', ')};` +
            ' Antigravity does not interpolate references',
        );
      }
      if (refLikeHeaders.length) {
        entry.notes.push(
          `header(s) ${pySortedStrings(refLikeHeaders).join(', ')} contain` +
            ' reference-like syntax that Antigravity passes literally' +
            ' (not expanded)',
        );
      }
    } else if (dictHas(raw, 'headers')) {
      inspectMalformed(entry, "'headers' is not an object");
    }
    if (dictHas(raw, 'env')) {
      const hybridEnv = dictGet(raw, 'env');
      if (isDict(hybridEnv)) {
        const envValues = new Map<string, unknown>();
        for (const [envKey, value] of dictItems(hybridEnv)) {
          entry.env_names.add(envKey);
          envValues.set(envKey, value);
          entry.inline_secrets += 1;
        }
        if (envValues.size) entry.env_values = envValues;
      } else {
        inspectMalformed(entry, "'env' is not an object");
      }
    }
  } else if (typeof command === 'string' && command) {
    entry.transport = 'stdio';
    entry.command = argsOf([command], dictGetOr(raw, 'args', []), entry);
    const env = dictGetOr(raw, 'env', {});
    if (isDict(env)) {
      entry.env_names = new Set(dictKeys(env));
      const refLikeEnv: string[] = [];
      const envValues = new Map<string, unknown>();
      for (const [envKey, value] of dictItems(env)) {
        envValues.set(envKey, value);
        entry.inline_secrets += 1;
        if (
          typeof value === 'string' &&
          ANTIGRAVITY_UNEXPANDED_REF.test(value)
        ) {
          refLikeEnv.push(envKey);
        }
      }
      if (envValues.size) entry.env_values = envValues;
      if (refLikeEnv.length) {
        entry.notes.push(
          `env variable(s) ${pySortedStrings(refLikeEnv).join(', ')} contain` +
            ' reference-like syntax that Antigravity passes literally' +
            ' (not expanded)',
        );
      }
    } else if (dictHas(raw, 'env')) {
      inspectMalformed(entry, "'env' is not an object");
    }
    if (dictHas(raw, 'headers')) {
      const hybridHeaders = dictGet(raw, 'headers');
      if (isDict(hybridHeaders)) {
        const headerValues = new Map<string, unknown>();
        for (const [header, value] of dictItems(hybridHeaders)) {
          entry.header_names.add(header);
          headerValues.set(header, value);
          entry.inline_secrets += 1;
        }
        if (headerValues.size) entry.header_values = headerValues;
      } else {
        inspectMalformed(entry, "'headers' is not an object");
      }
    }
    if (dictHas(raw, 'cwd') && typeof dictGet(raw, 'cwd') !== 'string') {
      inspectMalformed(entry, "'cwd' must be a string");
    }
  } else if (!hasHttpUrl) {
    if (entry.inspection === 'ok') entry.inspection = 'unknown';
    entry.notes.push(
      'entry matches neither {command, args?, env?, cwd?} nor' +
        ' {serverUrl|url, headers?}',
    );
  }
  const authFields = ['authProviderType', 'oauth'].filter((field) =>
    dictHas(raw, field),
  );
  if (authFields.length) {
    entry.notes.push(
      `explicit ${authFields.map((field) => `'${field}'`).join(' and ')}` +
        ' policy recorded; authentication path is an owner decision',
    );
  }
  const disabled = dictGet(raw, 'disabled');
  if (disabled === true) {
    entry.enabled = false;
  } else if (disabled === false) {
    entry.enabled = true;
  } else if (dictHas(raw, 'disabled')) {
    inspectMalformed(entry, "'disabled' must be a boolean");
  }
  return entry;
}

/**
 * Approval signals that apply in this checkout. In a linked worktree Claude
 * also reads the main checkout's local settings. Its approval and
 * permission-rule signals are added here; its rejections stay under
 * `main_checkout`, because only an edit there can
 * lift them. This tooling never writes that file.
 */
function claudeApprovals(root: string): Dict {
  const own = localClaudeApprovals(root);
  const mainRoot = claudeMainLocalSettingsRoot(root);
  if (mainRoot === null) return own;
  const main = localClaudeApprovals(mainRoot);
  const allow = dictGet(own, 'allow') as Map<string, string[]>;
  for (const [name, grants] of dictGet(main, 'allow') as Map<string, string[]>) {
    allow.set(name, [...new Set([...(allow.get(name) ?? []), ...grants])]);
  }
  const enabled = dictGet(main, 'enabled') as string[];
  dictSet(own, 'enabled', [
    ...new Set([...(dictGet(own, 'enabled') as string[]), ...enabled]),
  ]);
  if (dictGet(main, 'enable_all') === true) dictSet(own, 'enable_all', true);
  let error: string | null = null;
  if (dictGet(main, 'outside_checkout') === true) {
    error = `${CLAUDE_MAIN_LOCAL_SETTINGS} links outside that checkout; it was not read`;
  } else if (dictGet(main, 'error') !== null) {
    error = `${CLAUDE_MAIN_LOCAL_SETTINGS} could not be read; repair it there`;
  }
  dictSet(own, 'main_checkout', new Map<string, unknown>([
    ['allow', [...(dictGet(main, 'allow') as Map<string, string[]>).keys()]],
    ['enabled', enabled],
    ['disabled', dictGet(main, 'disabled')],
    ['enable_all', dictGet(main, 'enable_all')],
    ['error', error],
  ]));
  return own;
}

/** What the main checkout's settings add in a linked worktree, or null. */
function claudeMainCheckout(block: Dict): Dict | null {
  const approvals = dictGetOr(block, 'approvals', null);
  const main = isDict(approvals) ? dictGet(approvals, 'main_checkout') : null;
  return isDict(main) ? main : null;
}

/** Whether one checkout settings summary approves this server. */
function claudeSettingsApprove(settings: Dict, name: string): boolean {
  return pyContains(dictGetOr(settings, 'enabled', []), name) ||
    dictGet(settings, 'enable_all') === true;
}

/** Whether a client inspection block records approval for this server. */
function claudeBlockApproves(block: Dict, name: string): boolean {
  const approvals = dictGetOr(block, 'approvals', null);
  return isDict(approvals) && claudeSettingsApprove(approvals, name);
}

/** Whether the main checkout's settings already approve this server. */
function claudeMainApproves(block: Dict, name: string): boolean {
  const main = claudeMainCheckout(block);
  return main !== null && claudeSettingsApprove(main, name);
}

/** The message for a rejection that only the main checkout can lift, or null. */
function claudeMainRejection(block: Dict, name: string): string | null {
  const main = claudeMainCheckout(block);
  return main !== null && pyContains(dictGet(main, 'disabled'), name)
    ? `${CLAUDE_MAIN_LOCAL_SETTINGS} records ${pyStrRepr(name)} in` +
        ' disabledMcpjsonServers; remove it there, because `apply` never' +
        ' writes that file'
    : null;
}

/** Approval signals from one checkout's .claude/settings.local.json (names only). */
function localClaudeApprovals(root: string): Dict {
  const path = join(root, CLAUDE_SETTINGS);
  const boundary = inspectDestination(root, CLAUDE_SETTINGS, { inGitRepo: false });
  const outsideCheckout =
    dictGet(boundary, 'inside_checkout') !== true ||
    dictGet(boundary, 'symlink_loop') === true;
  const fileState = outsideCheckout
    ? { present: false, regular: false, diagnostic: null }
    : inspectRegularClientPath(root, CLAUDE_SETTINGS);
  const out: Dict = new Map<string, unknown>([
    ['path', CLAUDE_SETTINGS],
    ['present', outsideCheckout ? false : fileState.present],
    ['allow', new Map<string, unknown>()],
    ['enabled', []],
    ['disabled', []],
    ['enable_all', false],
    ['outside_checkout', outsideCheckout],
    ['error', null],
  ]);
  if (!outsideCheckout && fileState.diagnostic !== null) {
    dictSet(out, 'error', fileState.diagnostic);
    dictSet(out, 'unusual_file', true);
  }
  if (
    outsideCheckout ||
    !(dictGet(out, 'present') as boolean) ||
    !fileState.regular
  ) {
    return out;
  }
  let data: unknown;
  try {
    const text = readText(path);
    data = isEmptyClientConfigText(text)
      ? new Map<string, unknown>()
      : jsonLoads(text);
  } catch (error) {
    if (
      !isValueOrOSError(error) &&
      (error as Error)?.name !== 'UnicodeDecodeError'
    ) {
      throw error;
    }
    dictSet(out, 'error', `unreadable ${CLAUDE_SETTINGS}: ${errorText(error)}`);
    return out;
  }
  if (!isDict(data)) {
    dictSet(out, 'error', `${CLAUDE_SETTINGS} is not a JSON object`);
    return out;
  }
  const permissions = dictGetOr(data, 'permissions', {});
  const allow = isDict(permissions)
    ? dictGetOr(permissions, 'allow', [])
    : [];
  if (Array.isArray(allow)) {
    for (const item of allow) {
      if (typeof item !== 'string' || !item.startsWith('mcp__')) continue;
      const rest = item.slice('mcp__'.length);
      const boundary = rest.indexOf('__');
      const server = boundary < 0 ? rest : rest.slice(0, boundary);
      const tool = boundary < 0 ? '' : rest.slice(boundary + 2);
      if (server) {
        const allowMap = dictGet(out, 'allow') as Map<string, string[]>;
        const grants = allowMap.get(server) ?? [];
        grants.push(tool || '*');
        allowMap.set(server, grants);
      }
    }
  }
  for (const [key, dest] of [
    ['enabledMcpjsonServers', 'enabled'],
    ['disabledMcpjsonServers', 'disabled'],
  ] as const) {
    const values = dictGetOr(data, key, []);
    if (Array.isArray(values)) {
      dictSet(
        out,
        dest,
        values.filter((v) => typeof v === 'string'),
      );
    }
  }
  dictSet(out, 'enable_all', dictGet(data, 'enableAllProjectMcpServers') === true);
  return out;
}

function publicEntriesBlock(
  client: string,
  entries: Map<string, InspectEntry>,
  machine: Dict | undefined,
  declaredUrls: readonly string[],
): Map<string, unknown> {
  const antigravitySecrets =
    client === 'antigravity' ? antigravitySecretValues(machine) : [];
  const entriesBlock = new Map<string, unknown>();
  for (const [name, entry] of entries) {
    const pub = publicEntry(entry, declaredUrls);
    if (client === 'antigravity') {
      const pubUrl = dictGet(pub, 'url');
      if (
        (typeof entry.url === 'string' &&
          (ANTIGRAVITY_UNEXPANDED_REF.test(entry.url) ||
            containsAntigravitySecret(entry.url, antigravitySecrets, true))) ||
        (typeof pubUrl === 'string' &&
          (ANTIGRAVITY_UNEXPANDED_REF.test(pubUrl) ||
            containsAntigravitySecret(pubUrl, antigravitySecrets, true)))
      ) {
        dictSet(pub, 'url', null);
        dictSet(pub, 'endpoint', null);
      }
      const rawCommand = entry.command?.[0];
      const pubCommand = dictGet(pub, 'command');
      if (
        (typeof rawCommand === 'string' &&
          (ANTIGRAVITY_UNEXPANDED_REF.test(rawCommand) ||
            containsAntigravitySecret(rawCommand, antigravitySecrets, false))) ||
        (typeof pubCommand === 'string' &&
          (ANTIGRAVITY_UNEXPANDED_REF.test(pubCommand) ||
            containsAntigravitySecret(pubCommand, antigravitySecrets, false)))
      ) {
        dictSet(pub, 'command', null);
      }
    }
    entriesBlock.set(name, pub);
  }
  return entriesBlock;
}

interface OpenCodePathInspection {
  present: boolean;
  readable: boolean;
  outsideCheckout: boolean;
  symlink: boolean;
  diagnostic: string | null;
  resolvedPath: string | null;
  bytes: Uint8Array | null;
  text: string | null;
}

function openCodePathAbsent(): OpenCodePathInspection {
  return {
    present: false,
    readable: false,
    outsideCheckout: false,
    symlink: false,
    diagnostic: null,
    resolvedPath: null,
    bytes: null,
    text: null,
  };
}

function openCodePathUnreadable(
  diagnostic: string,
  options: { outsideCheckout?: boolean; symlink?: boolean } = {},
): OpenCodePathInspection {
  return {
    present: true,
    readable: false,
    outsideCheckout: options.outsideCheckout ?? false,
    symlink: options.symlink ?? false,
    diagnostic,
    resolvedPath: null,
    bytes: null,
    text: null,
  };
}

/** Errno text safe for plan output: the kind of failure, never its path. */
function redactedOsErrorText(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const pair = code !== undefined ? OS_ERRNO[code] : undefined;
  if (pair !== undefined) {
    const [number, strerror] = pair;
    return `[Errno ${number}] ${strerror}`;
  }
  return osErrorName(error);
}

interface RegularClientPathInspection {
  present: boolean;
  regular: boolean;
  diagnostic: string | null;
}

/** One non-OpenCode project-file slot; symlinks to regular files stay readable. */
function inspectRegularClientPath(
  root: string,
  relativePath: string,
): RegularClientPathInspection {
  const probe = probeRegularFile(join(root, relativePath));
  if (probe.state === 'absent') {
    return { present: false, regular: false, diagnostic: null };
  }
  if (probe.state === 'file') {
    return { present: true, regular: true, diagnostic: null };
  }
  if (probe.state === 'unusual') {
    return {
      present: true,
      regular: false,
      diagnostic:
        `${relativePath} is ${probe.description}; it was not read and ` +
        'will not be replaced',
    };
  }
  return {
    present: true,
    regular: false,
    diagnostic:
      `${relativePath} cannot be inspected safely ` +
      `(${redactedOsErrorText(probe.error)}); it will not be replaced`,
  };
}

/** Refuse a non-regular write destination before any planned write starts. */
function refuseUnusualWritePath(root: string, relativePath: string): void {
  const probe = probeRegularFile(join(root, relativePath));
  if (probe.state === 'unusual') {
    throw new ValueError(
      `${relativePath} is ${probe.description}; refusing — no files written`,
    );
  }
  if (probe.state === 'error') {
    throw new ValueError(
      `${relativePath} cannot be inspected safely ` +
        `(${redactedOsErrorText(probe.error)}); refusing — no files written`,
    );
  }
}

/** Unusual Claude approval files, and an unreadable main-checkout one, block writes. */
function claudeApprovalFileDiagnostic(block: Dict): string | null {
  const approvals = dictGetOr(block, 'approvals', null);
  if (isDict(approvals) && dictGet(approvals, 'unusual_file') === true) {
    return dictGet(approvals, 'error') as string;
  }
  const main = claudeMainCheckout(block);
  return main === null ? null : (dictGet(main, 'error') as string | null);
}

/** Whether an existing symlink component below root dangles. */
function danglingSymlinkComponent(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return false;
  let current = root;
  for (const part of rel.split(sep).filter((part) => part && part !== '.')) {
    current = join(current, part);
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(current, { throwIfNoEntry: false });
    } catch {
      return false;
    }
    if (st === undefined || st === null) return false;
    if (!st.isSymbolicLink()) continue;
    try {
      statSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ELOOP') return true;
    }
  }
  return false;
}

/**
 * Classify one OpenCode project-file slot without ever following content
 * outside the checkout. The three outward states are absent, present but
 * unreadable, and a readable regular file whose resolved path stays inside
 * the checkout. Readable slots carry their bytes/text so parsing and digest
 * calculation share exactly the same classification and never probe again.
 */
function inspectOpenCodePath(root: string, relativePath: string): OpenCodePathInspection {
  const resolvedRoot = resolvePath(root);
  const candidate = join(resolvedRoot, ...relativePath.split('/'));
  const symlink = hasSymlinkComponent(resolvedRoot, candidate);
  let resolved: string | null = null;
  let symlinkLoop = false;
  let resolutionProblem: string | null = null;
  try {
    resolved = resolvePath(candidate);
  } catch (error) {
    if (
      (error as Error)?.name === 'ValueError' &&
      errorText(error).includes('symlink loop')
    ) {
      symlinkLoop = true;
    } else {
      resolutionProblem = redactedOsErrorText(error);
    }
  }
  if (symlinkLoop) {
    return openCodePathUnreadable(
      `${relativePath} hits a symlink loop; inspection is refused ` +
        'so the file never counts as absent',
      { symlink: true },
    );
  }
  if (resolutionProblem !== null) {
    return openCodePathUnreadable(
      `${relativePath} cannot be inspected safely ` +
        `(${resolutionProblem}); it never counts as absent`,
      { symlink },
    );
  }

  const insideCheckout =
    resolved !== null && isRelativeTo(resolvedRoot, resolved);
  let lexical: ReturnType<typeof lstatSync> | undefined;
  let accessError: unknown = null;
  try {
    lexical = lstatSync(candidate, { throwIfNoEntry: false });
  } catch (error) {
    accessError = error;
  }

  const missingAsAbsent = (): boolean =>
    !insideCheckout || !danglingSymlinkComponent(resolvedRoot, candidate);
  if (accessError !== null) {
    const code = (accessError as NodeJS.ErrnoException).code;
    if (code === 'ENOTDIR') return openCodePathAbsent();
    if (code === 'ENOENT' && missingAsAbsent()) return openCodePathAbsent();
    if (code === 'ENOENT') {
      return openCodePathUnreadable(
        `${relativePath} cannot be inspected safely ` +
          `(${redactedOsErrorText(accessError)}); it never counts as absent`,
        { symlink: true },
      );
    }
    return openCodePathUnreadable(
      `${relativePath} cannot be inspected safely ` +
        `(${redactedOsErrorText(accessError)}); it never counts as absent`,
      { symlink },
    );
  }
  if (lexical === undefined || lexical === null) {
    if (missingAsAbsent()) return openCodePathAbsent();
    return openCodePathUnreadable(
      `${relativePath} cannot be inspected safely ` +
        '([Errno 2] No such file or directory); it never counts as absent',
      { symlink: true },
    );
  }

  if (!insideCheckout) {
    return openCodePathUnreadable(
      `${relativePath} resolves outside the project root; ` +
        'checkout-only boundary refused inspection — no external target was read',
      { outsideCheckout: true, symlink },
    );
  }

  const contentPath = resolved as string;
  let stats;
  try {
    stats = statSync(contentPath);
  } catch (error) {
    return openCodePathUnreadable(
      `${relativePath} cannot be inspected safely ` +
        `(${redactedOsErrorText(error)}); it never counts as absent`,
      { symlink },
    );
  }
  if (!stats.isFile()) {
    return openCodePathUnreadable(
      `${relativePath} is not a regular file inside the checkout; ` +
        'inspection is refused so the file never counts as absent',
      { symlink },
    );
  }

  let bytes: Uint8Array;
  try {
    bytes = readFileSync(contentPath);
  } catch (error) {
    return openCodePathUnreadable(
      `unreadable ${relativePath}: ${redactedOsErrorText(error)}`,
      { symlink },
    );
  }
  let text: string;
  try {
    text = pyDecodeUtf8(bytes).replace(/\r\n?/g, '\n');
  } catch (error) {
    if ((error as Error)?.name !== 'UnicodeDecodeError') throw error;
    return openCodePathUnreadable(
      `unreadable ${relativePath}: not valid UTF-8 (${errorText(error)})`,
      { symlink },
    );
  }
  return {
    present: true,
    readable: true,
    outsideCheckout: false,
    symlink,
    diagnostic: null,
    resolvedPath: resolved,
    bytes,
    text,
  };
}

interface OpenCodeTextParse {
  readable: boolean;
  diagnostics: string[];
  entries: Map<string, InspectEntry>;
  aux: OpencodeAux;
}

/** Parse one already-decoded OpenCode document with the project's JSONC tolerance. */
function parseOpenCodeText(text: string, relativePath: string): OpenCodeTextParse {
  const diagnostics: string[] = [];
  let doc: unknown = null;
  try {
    if (isEmptyClientConfigText(text)) {
      doc = new Map<string, unknown>();
      diagnostics.push(`${relativePath}: ${EMPTY_CLIENT_CONFIG_DIAGNOSTIC}`);
    } else {
      try {
        doc = jsonLoads(text);
      } catch (inner) {
        if ((inner as Error)?.name !== 'ValueError') throw inner;
        doc = parseJsonc(text);
        diagnostics.push(
          `${relativePath} is not strict JSON; inspected with` +
            ' JSONC tolerance',
        );
      }
    }
  } catch (error) {
    if ((error as Error)?.name !== 'ValueError') throw error;
    return {
      readable: false,
      diagnostics: [`unreadable ${relativePath}: ${errorText(error)}`],
      entries: new Map<string, InspectEntry>(),
      aux: { shadowed: new Set<string>() },
    };
  }
  if (!isDict(doc)) {
    return {
      readable: false,
      diagnostics: [`${relativePath} is not a JSON object`],
      entries: new Map<string, InspectEntry>(),
      aux: { shadowed: new Set<string>() },
    };
  }
  const [entries, problems, aux] = opencodeEntries(doc);
  diagnostics.push(...problems);
  return { readable: true, diagnostics, entries, aux };
}

/** Canonical-only OpenCode inspection used by memory alignment. */
function parseOpenCodeCanonicalClient(
  root: string,
  machine: Dict | undefined,
  declaredUrls: readonly string[],
): ParsedClient {
  const relativePath = CLIENT_PATHS['opencode'];
  const state = inspectOpenCodePath(root, relativePath);
  const block: Record<string, unknown> = {
    path: relativePath,
    present: state.present,
    readable: state.present ? state.readable : true,
    outside_checkout: state.outsideCheckout,
    entries: new Map<string, unknown>(),
    diagnostics: [] as string[],
  };
  if (state.diagnostic !== null) {
    (block.diagnostics as string[]).push(state.diagnostic);
  }
  let entries = new Map<string, InspectEntry>();
  let aux: OpencodeAux = { shadowed: new Set<string>() };
  if (state.readable && state.text !== null) {
    const parsed = parseOpenCodeText(state.text, relativePath);
    entries = parsed.entries;
    aux = parsed.aux;
    (block.diagnostics as string[]).push(...parsed.diagnostics);
    if (!parsed.readable) dictSet(block, 'readable', false);
    for (const entry of entries.values()) {
      entry.file = relativePath;
      entry.files = [relativePath];
    }
  }
  dictSet(
    block,
    'entries',
    publicEntriesBlock('opencode', entries, machine, declaredUrls),
  );
  return [block, entries, aux];
}

function parseOpenCodeClient(
  root: string,
  machine: Dict | undefined,
  declaredUrls: readonly string[],
): ParsedClient {
  const canonicalPath = CLIENT_PATHS['opencode'];
  const block: Record<string, unknown> = {
    path: canonicalPath,
    present: false,
    readable: true,
    outside_checkout: false,
    entries: new Map<string, unknown>(),
    diagnostics: [] as string[],
    files: [] as unknown[],
    canonical_present: false,
    write_file: null,
    paste_file: null,
  };
  const merged = new Map<string, InspectEntry>();
  const mergedFiles = new Map<string, string[]>();
  const mergedLocations = new Map<string, Set<string>>();
  const entriesAll = new Map<string, InspectEntry[]>();
  const shadowed = new Set<string>();
  const fileConflicts = new Map<string, string[]>();
  const presentFiles: string[] = [];
  const states = OPENCODE_PROJECT_PATHS.map((relativePath) => ({
    relativePath,
    inspection: inspectOpenCodePath(root, relativePath),
  }));
  const stateDiagnostics = new Map<string, string[]>();
  const parseReadable = new Map<string, boolean>();
  for (const { relativePath, inspection } of states) {
    stateDiagnostics.set(
      relativePath,
      inspection.diagnostic === null ? [] : [inspection.diagnostic],
    );
    parseReadable.set(relativePath, inspection.readable);
    if (!inspection.present) continue;
    block.present = true;
    presentFiles.push(relativePath);
    if (relativePath === canonicalPath) block.canonical_present = true;
    if (!inspection.readable) block.readable = false;
    if (inspection.outsideCheckout) block.outside_checkout = true;
  }

  interface ReadableGroup {
    key: string;
    primary: (typeof states)[number];
    slots: (typeof states)[number][];
  }
  const groups = new Map<string, ReadableGroup>();
  for (const state of states) {
    if (!state.inspection.readable || state.inspection.resolvedPath === null) {
      continue;
    }
    const key = state.inspection.resolvedPath;
    let group = groups.get(key);
    if (group === undefined) {
      group = { key, primary: state, slots: [] };
      groups.set(key, group);
    }
    group.slots.push(state);
    if (state.relativePath === canonicalPath) group.primary = state;
  }

  for (const group of groups.values()) {
    const primary = group.primary;
    const inspection = primary.inspection;
    if (inspection.text === null) continue;
    const parsed = parseOpenCodeText(inspection.text, primary.relativePath);
    const primaryDiagnostics = stateDiagnostics.get(primary.relativePath) as string[];
    primaryDiagnostics.push(...parsed.diagnostics);
    if (!parsed.readable) {
      block.readable = false;
      for (const slot of group.slots) {
        parseReadable.set(slot.relativePath, false);
        if (slot !== primary) {
          (stateDiagnostics.get(slot.relativePath) as string[]).push(
            `${slot.relativePath} is another path to the unreadable document ` +
              `${primary.relativePath}`,
          );
        }
      }
      continue;
    }
    for (const name of parsed.aux.shadowed) shadowed.add(name);
    const aliases = group.slots.map((slot) => slot.relativePath);
    for (const [name, entry] of parsed.entries) {
      entry.file = primary.relativePath;
      entry.files = [...aliases];
      const files = mergedFiles.get(name) ?? [];
      for (const alias of aliases) {
        if (!files.includes(alias)) files.push(alias);
      }
      mergedFiles.set(name, files);
      const locations = mergedLocations.get(name) ?? new Set<string>();
      locations.add(group.key);
      mergedLocations.set(name, locations);
      const variants = entriesAll.get(name) ?? [];
      variants.push(entry);
      entriesAll.set(name, variants);
      merged.set(name, entry);
    }
  }

  const fileStates: Record<string, unknown>[] = [];
  for (const { relativePath, inspection } of states) {
    const diagnostics = stateDiagnostics.get(relativePath) as string[];
    (block.diagnostics as string[]).push(...diagnostics);
    fileStates.push({
      path: relativePath,
      present: inspection.present,
      readable: inspection.present ? parseReadable.get(relativePath) === true : true,
      outside_checkout: inspection.outsideCheckout,
      symlink: inspection.symlink,
      diagnostic: diagnostics.length ? diagnostics.join('; ') : null,
      diagnostics,
    });
  }

  for (const [name, files] of mergedFiles) {
    const representative = merged.get(name);
    if (representative !== undefined) representative.files = [...files];
    if ((mergedLocations.get(name)?.size ?? 0) > 1) {
      fileConflicts.set(name, files);
    }
  }
  for (const name of pySortedStrings([...fileConflicts.keys()])) {
    const files = fileConflicts.get(name) as string[];
    (block.diagnostics as string[]).push(
      `conflict: registration ${pyStrRepr(name)} is defined in OpenCode ` +
        `project files ${files.join(', ')}; the overlap needs explicit ` +
        'resolution',
    );
  }
  block.files = fileStates;
  block.write_file =
    block.canonical_present === true || block.present === false
      ? canonicalPath
      : null;
  block.paste_file =
    block.write_file === null && presentFiles.length
      ? presentFiles[presentFiles.length - 1]
      : null;
  block.entries = publicEntriesBlock('opencode', merged, machine, declaredUrls);
  return [
    block,
    merged,
    { shadowed, file_conflicts: fileConflicts, entries_all: entriesAll },
  ];
}

/** (public block, private entries, aux) for one client's project file. */
function parseClient(
  root: string,
  client: string,
  machine?: Dict,
  declaredUrls?: readonly string[],
  opencodeProjectFiles: 'all' | 'canonical' = 'all',
): ParsedClient {
  const effectiveDeclaredUrls =
    declaredUrls ?? declaredManifestUrls(manifestOf(root)[1]);
  if (client === 'opencode') {
    return opencodeProjectFiles === 'all'
      ? parseOpenCodeClient(root, machine, effectiveDeclaredUrls)
      : parseOpenCodeCanonicalClient(root, machine, effectiveDeclaredUrls);
  }
  const relativePath = CLIENT_PATHS[client];
  const path = join(root, relativePath);
  const boundary = inspectDestination(root, relativePath, { inGitRepo: false });
  const outsideCheckout =
    dictGet(boundary, 'inside_checkout') !== true ||
    dictGet(boundary, 'symlink_loop') === true;
  const fileState = outsideCheckout
    ? { present: false, regular: false, diagnostic: null }
    : inspectRegularClientPath(root, relativePath);
  const block: Record<string, unknown> = {
    path: relativePath,
    present: outsideCheckout ? false : fileState.present,
    readable: outsideCheckout
      ? false
      : !fileState.present || fileState.regular,
    outside_checkout: outsideCheckout,
    entries: new Map<string, unknown>(),
    diagnostics: [] as string[],
  };
  if (outsideCheckout) {
    (block.diagnostics as string[]).push(
      `${relativePath} resolves outside the project root; checkout-only ` +
        'boundary refused inspection — no external target was read',
    );
  } else if (fileState.diagnostic !== null) {
    (block.diagnostics as string[]).push(fileState.diagnostic);
  }
  let entries = new Map<string, InspectEntry>();
  let aux: OpencodeAux = { shadowed: new Set<string>() };
  if ((dictGet(block, 'present') as boolean) && fileState.regular) {
    let doc: unknown = null;
    let text: string | null = null;
    try {
      text = readText(path);
    } catch (error) {
      if (!isOSError(error) && (error as Error)?.name !== 'UnicodeDecodeError') {
        throw error;
      }
      dictSet(block, 'readable', false);
      (dictGet(block, 'diagnostics') as string[]).push(
        (error as Error)?.name === 'UnicodeDecodeError'
          ? `unreadable ${relativePath}: not valid UTF-8 (${errorText(error)})`
          : `unreadable ${relativePath}: ${errorText(pyOsError(error))}`,
      );
    }
    if (text !== null) {
      try {
        if (client === 'codex') {
          doc = tomlLoads(text);
        } else if (isEmptyClientConfigText(text)) {
          doc = new Map<string, unknown>();
          (dictGet(block, 'diagnostics') as string[]).push(
            `${relativePath}: ${EMPTY_CLIENT_CONFIG_DIAGNOSTIC}`,
          );
        } else {
          try {
            doc = jsonLoads(text);
          } catch (inner) {
            if ((inner as Error)?.name !== 'ValueError') throw inner;
            doc = parseJsonc(text);
            (dictGet(block, 'diagnostics') as string[]).push(
              `${relativePath} is not strict JSON; inspected with` +
                ' JSONC tolerance',
            );
          }
        }
      } catch (error) {
        if ((error as Error)?.name !== 'ValueError') throw error;
        dictSet(block, 'readable', false);
        (dictGet(block, 'diagnostics') as string[]).push(
          `unreadable ${relativePath}: ${errorText(error)}`,
        );
      }
    }
    if (doc !== null && doc !== undefined) {
      let problems: string[] = [];
      if (client === 'claude') {
        [entries, problems] = claudeEntries(doc);
      } else if (client === 'codex') {
        [entries, problems] = codexEntries(doc);
      } else {
        [entries, problems] = antigravityEntries(doc);
      }
      (dictGet(block, 'diagnostics') as string[]).push(...problems);
    }
  }
  dictSet(
    block,
    'entries',
    publicEntriesBlock(client, entries, machine, effectiveDeclaredUrls),
  );
  if (client === 'claude') {
    dictSet(block, 'approvals', claudeApprovals(root));
    if (
      dictGet(dictGet(block, 'approvals') as Dict, 'outside_checkout') === true
    ) {
      (dictGet(block, 'diagnostics') as string[]).push(
        `${CLAUDE_SETTINGS} resolves outside the project root; checkout-only ` +
          'boundary refused inspection — no external target was read',
      );
    }
    if (
      (dictGet(dictGet(block, 'approvals') as Dict, 'enable_all') as boolean)
    ) {
      (dictGet(block, 'diagnostics') as string[]).push(
        `${
          dictGet(claudeMainCheckout(block) ?? {}, 'enable_all') === true
            ? CLAUDE_MAIN_LOCAL_SETTINGS
            : CLAUDE_SETTINGS
        } sets enableAllProjectMcpServers — a broad` +
          ' grant this tooling reports but never introduces',
      );
    }
  }
  return [block, entries, aux];
}

/** Redacted per-client snapshot of project MCP configuration. */
export function inspectProject(
  root: string,
  clients: readonly string[] = CLIENTS,
  machine?: Dict,
): Dict {
  const snapshot = new Map<string, unknown>();
  const declaredUrls = declaredManifestUrls(manifestOf(root)[1]);
  for (const client of checkClients(clients)) {
    snapshot.set(client, parseClient(root, client, machine, declaredUrls)[0]);
  }
  return snapshot;
}

/**
 * (public block, private entries, aux) for one client.
 *
 * In-process reuse for callers that evaluate entries themselves (the
 * Basic Memory consumer-owned alignment check in
 * `memory_connections`). Private entries carry full endpoints and
 * argument lists for in-memory equivalence checks only; only
 * `public` output may ever be emitted.
 */
export function inspectClient(
  root: string,
  client: string,
  machine?: Dict,
): ParsedClient {
  checkClients([client]);
  return parseClient(root, client, machine, undefined, 'canonical');
}

/** The endpoint-equivalence heuristic, shared with alignment checks. */
export function equivalentUrl(a: unknown, b: unknown): boolean {
  const norm = (url: unknown): unknown =>
    typeof url === 'string' && url.endsWith('/') ? url.slice(0, -1) : url;
  return (
    typeof a === 'string' && typeof b === 'string' && norm(a) === norm(b)
  );
}

// --- Equivalence --------------------------------------------------------------

function sameCommand(a: string[] | null, b: string[] | null): boolean {
  if (!a || !b || !a.length || !b.length) return false;
  return (
    basename(a[0]) === basename(b[0]) && pyEq(a.slice(1), b.slice(1))
  );
}

function serviceEndpoint(service: Dict, machine: Dict): unknown {
  const connection = dictGetOr(service, 'connection', null) ?? {};
  if (dictGet(connection as Dict, 'type') !== 'remote') return null;
  if (typeof dictGet(connection as Dict, 'url') === 'string') {
    // Internal personal-service connections carry the machine-local endpoint
    // directly; manifest connections still resolve only through references.
    return dictGet(connection as Dict, 'url');
  }
  const localRefs = dictGetOr(machine, 'local_config_refs', null) ?? {};
  const details = dictGetOr(
    localRefs as Dict,
    dictGet(connection as Dict, 'local_config_ref') as string,
    undefined,
  );
  if (isDict(details) && typeof dictGet(details, 'endpoint') === 'string') {
    return dictGet(details, 'endpoint');
  }
  return null;
}

function serviceCommand(service: Dict, machine: Dict): string[] | null {
  const connection = dictGetOr(service, 'connection', null) ?? {};
  if (dictGet(connection as Dict, 'type') !== 'stdio') return null;
  const direct = dictGet(connection as Dict, 'command');
  if (Array.isArray(direct) && direct.every((part) => typeof part === 'string')) {
    // Internal personal-service connections carry the resolved machine-local
    // command directly. The manifest schema never accepts this field.
    return [...direct] as string[];
  }
  const localRefs = dictGetOr(machine, 'local_config_refs', null) ?? {};
  const details = dictGetOr(
    localRefs as Dict,
    dictGet(connection as Dict, 'command_ref') as string,
    undefined,
  );
  if (isDict(details)) {
    const command = dictGet(details, 'command');
    if (typeof command === 'string') return [command];
    if (Array.isArray(command)) {
      return command.filter((part) => typeof part === 'string') as string[];
    }
  }
  return null;
}

/** Heuristic PROPOSAL only; confirmation arrives through `mapping`. */
function equivalentEntry(
  entry: InspectEntry,
  service: Dict,
  machine: Dict,
): boolean {
  const connection = dictGet(service, 'connection');
  if (
    entry.inspection !== 'ok' ||
    entry.transport === null ||
    !pyTruthy(connection)
  ) {
    return false;
  }
  if (dictGet(connection as Dict, 'type') === 'remote') {
    const endpoint = serviceEndpoint(service, machine);
    return (
      entry.transport === 'remote' &&
      endpoint !== null &&
      endpoint !== undefined &&
      equivalentUrl(entry.url, endpoint)
    );
  }
  const command = serviceCommand(service, machine);
  return (
    entry.transport === 'stdio' &&
    command !== null &&
    sameCommand(entry.command, command)
  );
}

function missingExecutable(command: string[] | null, machine: Dict): boolean {
  if (!command || !dictHas(machine, 'executables')) return false;
  const executables = new Set(
    (dictGetOr(machine, 'executables', []) as Iterable<string>) ?? [],
  );
  return (
    !executables.has(command[0]) && !executables.has(basename(command[0]))
  );
}

function executableDiagnosticLabel(executable: string): string {
  return redactCommandToken(executable) === executable
    ? `executable ${pyStrRepr(executable)}`
    : 'the configured executable';
}

/** Every stored variant for one registration name, highest-precedence last. */
function inspectEntryVariants(
  entries: Map<string, InspectEntry>,
  aux: OpencodeAux,
  name: string,
): InspectEntry[] {
  const variants = aux.entries_all?.get(name);
  if (variants !== undefined && variants.length) return variants;
  const entry = entries.get(name);
  return entry === undefined ? [] : [entry];
}

/** Every stored registration entry, including same-name variants across files. */
function allInspectEntries(
  entries: Map<string, InspectEntry>,
  aux: OpencodeAux,
): InspectEntry[] {
  if (aux.entries_all !== undefined) {
    return [...aux.entries_all.values()].flatMap((variants) => variants);
  }
  return [...entries.values()];
}

/** Credential names the service or entry carries (names only). */
function authMaterial(
  entry: InspectEntry,
  service: Dict,
): [Set<string>, Set<string>] {
  const declared = new Set(
    (dictGetOr(service, 'credential_refs', []) as Iterable<string>) ?? [],
  );
  const auth =
    dictGetOr(
      (dictGetOr(service, 'connection', {}) as Dict) ?? {},
      'auth',
      {},
    ) ?? {};
  if (
    isDict(auth) &&
    dictGet(auth, 'mechanism') === 'api-key' &&
    dictGet(auth, 'credential_ref')
  ) {
    declared.add(dictGet(auth, 'credential_ref') as string);
  }
  const carried = new Set<string>([
    ...entry.env_names,
    ...entry.env_refs,
    ...entry.credential_names,
  ]);
  return [declared, carried];
}

// --- Classification -----------------------------------------------------------

function resultEntry(service: Dict, client: string, environment: string): Dict {
  return new Map<string, unknown>([
    ['service', dictGet(service, 'id')],
    ['client', client],
    ['environment', environment],
    ['required', dictGetOr(service, 'required', false)],
    ['registration', null],
    ['candidates', []],
    ['state', null],
    ['diagnostics', [] as string[]],
    ['limitations', [] as string[]],
    [
      'states',
      new Map<string, unknown>([
        ['registration', null],
        ['trust_or_approval', 'unverified'],
        ['live_project_access', 'unverified'],
      ]),
    ],
  ]);
}

function classify(
  service: Dict,
  client: string,
  block: Dict,
  entries: Map<string, InspectEntry>,
  aux: OpencodeAux,
  machine: Dict,
  mapping: Dict,
  environment: string,
): Dict {
  const result = resultEntry(service, client, environment);
  if (dictGet(block, 'outside_checkout') === true) {
    dictSet(result, 'state', 'unsupported');
    (dictGet(result, 'diagnostics') as string[]).push(
      ...(dictGet(block, 'diagnostics') as string[]),
    );
    (dictGet(result, 'limitations') as string[]).push(
      'destination resolves outside the project root; checkout-only boundary refused it',
    );
    return result;
  }
  const approvalFileDiagnostic = client === 'claude'
    ? claudeApprovalFileDiagnostic(block)
    : null;
  if (approvalFileDiagnostic !== null) {
    dictSet(result, 'state', 'unknown-inspection');
    (dictGet(result, 'diagnostics') as string[]).push(approvalFileDiagnostic);
    (dictGet(result, 'limitations') as string[]).push(
      'Claude approval configuration unreadable; inspection unavailable',
    );
    return result;
  }
  if (dictGet(block, 'present') === true && dictGet(block, 'readable') === false) {
    dictSet(result, 'state', 'unknown-inspection');
    (dictGet(result, 'diagnostics') as string[]).push(
      ...(dictGet(block, 'diagnostics') as string[]),
    );
    (dictGet(result, 'limitations') as string[]).push(
      'client configuration unreadable; inspection unavailable for' +
        ' this client',
    );
    return result;
  }
  const perService = dictGetOr(mapping, dictGet(service, 'id') as string, null);
  const confirmed = isDict(perService)
    ? dictGetOr(perService, client, null)
    : null;
  if (client === 'antigravity' && antigravityRemoteAuthUnsupported(service)) {
    if (confirmed !== null && confirmed !== undefined) {
      dictSet(result, 'registration', confirmed);
    }
    dictSet(result, 'state', 'unsupported');
    (dictGet(result, 'diagnostics') as string[]).push(
      ANTIGRAVITY_REMOTE_AUTH_UNSUPPORTED,
    );
    return result;
  }
  if (client === 'antigravity') {
    const endpoint = serviceEndpoint(service, machine);
    const serviceRefusals = antigravitySafetyGate({
      urls: typeof endpoint === 'string' ? [endpoint] : [],
      command: serviceCommand(service, machine),
      mode: 'write',
      machine,
    });
    if (serviceRefusals.length) {
      if (confirmed !== null && confirmed !== undefined) {
        dictSet(result, 'registration', confirmed);
      }
      dictSet(result, 'state', 'unsupported');
      (dictGet(result, 'diagnostics') as string[]).push(...serviceRefusals);
      return result;
    }
  }
  const shadowed = aux.shadowed ?? new Set<string>();
  if (confirmed !== null && confirmed !== undefined) {
    dictSet(result, 'registration', confirmed);
    const confirmedFileConflict = aux.file_conflicts?.get(confirmed as string);
    if (shadowed.has(confirmed as string)) {
      dictSet(result, 'state', 'conflict');
      (dictGet(result, 'diagnostics') as string[]).push(
        `registration ${pyStrRepr(confirmed as string)} is defined under` +
          " both 'mcp' and 'mcp.servers'; the shadowing needs explicit" +
          ' resolution',
      );
    } else if (confirmedFileConflict !== undefined) {
      dictSet(result, 'state', 'conflict');
      (dictGet(result, 'diagnostics') as string[]).push(
        `registration ${pyStrRepr(confirmed as string)} is defined in ` +
          `OpenCode project files ${confirmedFileConflict.join(', ')}; ` +
          'the conflict needs explicit resolution',
      );
    } else if (
      !entries.has(confirmed as string) &&
      claudeMainRejection(block, confirmed as string) !== null
    ) {
      dictSet(result, 'state', 'conflict');
      (dictGet(result, 'diagnostics') as string[]).push(
        claudeMainRejection(block, confirmed as string) as string,
      );
    } else if (!entries.has(confirmed as string)) {
      dictSet(result, 'state', 'proposed');
      (dictGet(result, 'limitations') as string[]).push(
        `confirmed registration ${pyStrRepr(confirmed as string)} is not` +
          (client === 'opencode' &&
          dictGet(block, 'write_file') === null &&
          typeof dictGet(block, 'paste_file') === 'string'
            ? ` present; a manual edit to ${dictGet(block, 'paste_file')} creates it`
            : ` present in ${dictGet(block, 'path')}; an authorized edit in a` +
              ' later slice creates it'),
      );
    } else {
      applyEntry(
        result,
        entries.get(confirmed as string) as InspectEntry,
        service,
        client,
        block,
        machine,
      );
    }
  } else {
    const matchedNames = new Set<string>();
    for (const candidate of allInspectEntries(entries, aux)) {
      if (equivalentEntry(candidate, service, machine)) {
        matchedNames.add(candidate.name);
      }
    }
    const matches = pySortedStrings([...matchedNames]);
    if (client === 'opencode' && matches.length) {
      const candidateFiles = new Map<string, string[]>();
      for (const name of matches) {
        const files = new Set<string>();
        for (const candidate of inspectEntryVariants(entries, aux, name)) {
          for (const file of candidate.files ??
            (candidate.file === undefined ? [] : [candidate.file])) {
            files.add(file);
          }
        }
        candidateFiles.set(name, [...files]);
      }
      dictSet(result, 'candidate_files', candidateFiles);
    }
    if (matches.some((name) => shadowed.has(name))) {
      dictSet(result, 'state', 'conflict');
      dictSet(result, 'candidates', matches);
      (dictGet(result, 'diagnostics') as string[]).push(
        'matching registration(s) are shadowed by a duplicate' +
          ' definition; explicit resolution required',
      );
    } else if (matches.some((name) => aux.file_conflicts?.has(name))) {
      dictSet(result, 'state', 'conflict');
      dictSet(result, 'candidates', matches);
      const conflicted = matches.find((name) =>
        aux.file_conflicts?.has(name),
      ) as string;
      const files = aux.file_conflicts?.get(conflicted) as string[];
      (dictGet(result, 'diagnostics') as string[]).push(
        `matching registration ${pyStrRepr(conflicted)} is defined in ` +
          `OpenCode project files ${files.join(', ')}; the conflict needs ` +
          'explicit resolution',
      );
    } else if (matches.length > 1) {
      dictSet(result, 'state', 'conflict');
      dictSet(result, 'candidates', matches);
      (dictGet(result, 'diagnostics') as string[]).push(
        'multiple registrations match this service; an explicit' +
          ' owner selection is required',
      );
    } else if (matches.length === 1) {
      dictSet(result, 'candidates', matches);
      const entry = entries.get(matches[0]) as InspectEntry;
      const agRefusals =
        client === 'antigravity'
          ? antigravitySafetyGate({
              urls: [entry.url],
              command: entry.command,
              envValues: entry.env_values,
              headerValues: entry.header_values,
              headerNames: entry.header_names,
              mode: entry.enabled === false ? 'write' : 'reuse',
              machine,
            })
          : [];
      if (agRefusals.length) {
        dictSet(result, 'state', 'unsupported');
        (dictGet(result, 'diagnostics') as string[]).push(...agRefusals);
      } else if (entry.enabled === false) {
        dictSet(result, 'state', 'conflict');
        (dictGet(result, 'diagnostics') as string[]).push(
          `matching registration ${pyStrRepr(matches[0])} is explicitly` +
            ' disabled; requires explicit resolution',
        );
      } else {
        dictSet(result, 'state', 'proposed');
        (dictGet(result, 'limitations') as string[]).push(
          `candidate registration ${pyStrRepr(matches[0])}` +
            (entry.file === undefined ? '' : ` in ${entry.file}`) +
            ' matches by endpoint/command equivalence; it becomes the mapping' +
            ' only through explicit owner selection',
        );
      }
    } else {
      unregistered(result, service, block, machine, client);
    }
  }
  return result;
}

function applyEntry(
  result: Dict,
  entry: InspectEntry,
  service: Dict,
  client: string,
  block: Dict,
  machine: Dict,
): void {
  dictSet(result, 'registration_file', entry.file ?? CLIENT_PATHS[client]);
  if (entry.inspection === 'unknown') {
    dictSet(result, 'state', 'unknown-inspection');
    (dictGet(result, 'diagnostics') as string[]).push(...entry.notes);
    (dictGet(result, 'limitations') as string[]).push(
      'registration shape is unrecognized; reported as unknown, not' +
        ' missing',
    );
    return;
  }
  if (entry.inspection === 'unsupported') {
    dictSet(result, 'state', 'unsupported');
    (dictGet(result, 'diagnostics') as string[]).push(...entry.notes);
    (dictGet(result, 'limitations') as string[]).push(
      'registration uses transport or syntax the client cannot' +
        ' express',
    );
    return;
  }
  if (client === 'antigravity') {
    const refusals = antigravitySafetyGate({
      urls: [entry.url],
      command: entry.command,
      envValues: entry.env_values,
      headerValues: entry.header_values,
      headerNames: entry.header_names,
      mode: entry.enabled === false ? 'write' : 'reuse',
      machine,
    });
    if (refusals.length) {
      dictSet(result, 'state', 'unsupported');
      (dictGet(result, 'diagnostics') as string[]).push(...refusals);
      return;
    }
  }
  if (entry.enabled === false) {
    dictSet(result, 'state', 'conflict');
    (dictGet(result, 'diagnostics') as string[]).push(
      `registration ${pyStrRepr(entry.name)} is explicitly disabled;` +
        ' explicit resolution required',
    );
    return;
  }
  const mainRejection = claudeMainRejection(block, entry.name);
  if (mainRejection !== null) {
    dictSet(result, 'state', 'conflict');
    (dictGet(result, 'diagnostics') as string[]).push(mainRejection);
    return;
  }
  const approvals = dictGetOr(block, 'approvals', null);
  if (
    client === 'claude' &&
    isDict(approvals) &&
    pyContains(dictGetOr(approvals, 'disabled', []), entry.name)
  ) {
    dictSet(result, 'state', 'conflict');
    (dictGet(result, 'diagnostics') as string[]).push(
      `${CLAUDE_SETTINGS} records ${pyStrRepr(entry.name)} in` +
        ' disabledMcpjsonServers; explicit resolution required',
    );
    return;
  }
  const connection = dictGet(service, 'connection');
  if (connection !== null && connection !== undefined) {
    const want =
      dictGet(connection as Dict, 'type') === 'remote' ? 'remote' : 'stdio';
    if (entry.transport !== want) {
      dictSet(result, 'state', 'conflict');
      (dictGet(result, 'diagnostics') as string[]).push(
        `registration ${pyStrRepr(entry.name)} is a ${entry.transport}` +
          ` entry; the service declares a ${want} connection`,
      );
      return;
    }
    const resolved =
      want === 'remote'
        ? serviceEndpoint(service, machine)
        : serviceCommand(service, machine);
    if (resolved === null || resolved === undefined) {
      dictSet(result, 'state', 'unknown-inspection');
      (dictGet(result, 'diagnostics') as string[]).push(
        'the service connection does not resolve in the machine' +
          ' descriptor; the registration cannot be checked against' +
          ' it — reported as unknown, not missing',
      );
      return;
    }
    if (!equivalentEntry(entry, service, machine)) {
      dictSet(result, 'state', 'conflict');
      (dictGet(result, 'diagnostics') as string[]).push(
        `registration ${pyStrRepr(entry.name)} points at a different` +
          ' endpoint or command than the service declares; explicit' +
          ' resolution required',
      );
      return;
    }
  }
  if (entry.transport === 'stdio') {
    if (missingExecutable(entry.command, machine)) {
      dictSet(result, 'state', 'missing-executable');
      (dictGet(result, 'diagnostics') as string[]).push(
        `${executableDiagnosticLabel((entry.command as string[])[0])} does not` +
          ' resolve on this machine (machine descriptor); install it' +
          ' before relying on the registration',
      );
      return;
    }
    if (!dictHas(machine, 'executables')) {
      (dictGet(result, 'limitations') as string[]).push(
        'executable resolution not probed by the machine' +
          ' descriptor',
      );
    }
  }
  const [declared, carried] = authMaterial(entry, service);
  const missing = pySortedStrings(
    [...declared].filter((name) => !carried.has(name)),
  );
  if (missing.length && !(client === 'antigravity' && entry.transport === 'stdio')) {
    dictSet(result, 'state', 'conflict');
    (dictGet(result, 'diagnostics') as string[]).push(
      'auth mismatch: the entry does not reference declared' +
        ` credential name(s) ${missing.join(', ')}`,
    );
    return;
  }
  const withoutRegistrations = new Map<string, unknown>();
  for (const [key, value] of dictItems(machine)) {
    if (key !== 'registrations') withoutRegistrations.set(key, value);
  }
  (dictGet(result, 'diagnostics') as string[]).push(
    ...mcpRequirements.unmet(service, withoutRegistrations),
  );
  if (client === 'antigravity' && entry.transport === 'stdio' && declared.size) {
    (dictGet(result, 'limitations') as string[]).push(
      `Antigravity stdio servers inherit ${pySortedStrings(declared).join(', ')}` +
        ' from the environment Antigravity launches with (no env entry is' +
        ' written)',
    );
  }
  const hasAntigravityLiterals =
    client === 'antigravity' &&
    (entry.header_names.size > 0 || entry.env_names.size > 0);
  if (hasAntigravityLiterals) {
    (dictGet(result, 'limitations') as string[]).push(
      ...antigravityLiteralReuseNotes(entry),
    );
  }
  const connectionAuth =
    dictGetOr((dictGetOr(service, 'connection', {}) as Dict) ?? {}, 'auth', {}) ??
    {};
  const isOauth =
    isDict(connectionAuth) && dictGet(connectionAuth, 'mechanism') === 'oauth';
  if (
    declared.size ||
    carried.size ||
    (client === 'antigravity' && isOauth) ||
    hasAntigravityLiterals
  ) {
    dictSet(result, 'state', 'auth-unverified');
    (dictGet(result, 'limitations') as string[]).push(
      'static inspection cannot verify login or read access;' +
        ' registration is not evidence of an authenticated session —' +
        ' live verification is a separate authorized action',
    );
  } else {
    dictSet(result, 'state', 'satisfied');
    (dictGet(result, 'limitations') as string[]).push(
      'configuration satisfies the declared connection; live access' +
        ' was not probed',
    );
  }
  if (client === 'claude') {
    claudeApprovalNote(result, entry.name, block);
  }
}

function claudeApprovalNote(result: Dict, name: string, block: Dict): void {
  const approvals = dictGetOr(block, 'approvals', null);
  const limitations = dictGet(result, 'limitations') as string[];
  const main = claudeMainCheckout(block);
  const allow = isDict(approvals) ? dictGetOr(approvals, 'allow', {}) : {};
  const grants = isDict(allow) ? (dictGetOr(allow, name, []) as string[]) : [];
  const permissionEvidence: string[] = [];
  if (pyContains(grants, '*')) {
    permissionEvidence.push('permissions.allow server grant');
  }
  const tools = grants.filter((grant) => grant !== '*');
  if (tools.length) {
    permissionEvidence.push(
      `permissions.allow tool grant(s): ${tools.join(', ')}`,
    );
  }
  if (permissionEvidence.length) {
    const fromMain =
      main !== null && pyContains(dictGet(main, 'allow'), name);
    limitations.push(
      `permission rule for tool calls: ${permissionEvidence.join('; ')}` +
        (fromMain ? ` (including ${CLAUDE_MAIN_LOCAL_SETTINGS})` : '') +
        "; it doesn't approve the server",
    );
  }

  const approvalEvidence: string[] = [];
  if (
    isDict(approvals) &&
    pyContains(dictGetOr(approvals, 'enabled', []), name)
  ) {
    approvalEvidence.push('enabledMcpjsonServers');
  }
  if (isDict(approvals) && dictGet(approvals, 'enable_all') === true) {
    approvalEvidence.push(
      'broad enableAllProjectMcpServers grant (flagged;' +
        ' never introduced by this tooling)',
    );
  }
  if (approvalEvidence.length) {
    limitations.push(
      `recorded approval: ${approvalEvidence.join('; ')}` +
        (claudeMainApproves(block, name)
          ? ` (including ${CLAUDE_MAIN_LOCAL_SETTINGS})`
          : '') +
        '; it counts once the workspace is trusted',
    );
  } else {
    limitations.push(
      'no recorded approval for this registration; an interactive' +
        ' prompt or an authorized approval edit is still required',
    );
  }
}

function antigravityRemoteAuthUnsupported(service: Dict): boolean {
  const connection = dictGet(service, 'connection');
  if (!isDict(connection) || dictGet(connection, 'type') !== 'remote') {
    return false;
  }
  const auth = dictGetOr(connection, 'auth', {}) ?? {};
  const isApiKey = isDict(auth) && dictGet(auth, 'mechanism') === 'api-key';
  const credRefs =
    (dictGetOr(service, 'credential_refs', []) as unknown[]) ?? [];
  return isApiKey || credRefs.length > 0;
}

function unregistered(
  result: Dict,
  service: Dict,
  block: Dict,
  machine: Dict,
  client: string,
): void {
  const connection = dictGet(service, 'connection');
  if (connection === null || connection === undefined) {
    dictSet(result, 'state', 'unknown-inspection');
    (dictGet(result, 'diagnostics') as string[]).push(
      ...mcpRequirements.unmet(service, machine),
    );
    (dictGet(result, 'limitations') as string[]).push(
      'the service declares no connection and no registration;' +
        ' cannot determine how this client could provide it —' +
        ' reported as unknown, not missing',
    );
    return;
  }
  const withoutRegistrations = new Map<string, unknown>();
  for (const [key, value] of dictItems(machine)) {
    if (key !== 'registrations') withoutRegistrations.set(key, value);
  }
  if (dictGet(service, 'layer') !== 'personal') {
    (dictGet(result, 'diagnostics') as string[]).push(
      ...mcpRequirements.unmet(service, withoutRegistrations),
    );
  }
  if (dictGet(connection as Dict, 'type') === 'remote') {
    const endpoint = serviceEndpoint(service, machine);
    if (endpoint !== null && endpoint !== undefined) {
      let scheme: string | null;
      try {
        scheme = pyUrlsplit(endpoint).scheme;
      } catch (error) {
        if ((error as Error)?.name !== 'ValueError') throw error;
        scheme = null;
      }
      if (scheme !== 'http' && scheme !== 'https') {
        dictSet(result, 'state', 'unsupported');
        (dictGet(result, 'diagnostics') as string[]).push(
          scheme === null
            ? 'the resolved endpoint cannot be parsed; not a' +
                ' transport this client can express'
            : `resolved endpoint scheme ${redactedEndpointScheme(endpoint as string, scheme)} is not a` +
                ' transport this client can express',
        );
        return;
      }
    }
  } else {
    const command = serviceCommand(service, machine);
    if (missingExecutable(command, machine)) {
      dictSet(result, 'state', 'missing-executable');
      (dictGet(result, 'diagnostics') as string[]).push(
        dictGet(service, 'layer') === 'personal'
          ? 'personal stdio executable does not resolve on this machine'
          : `${executableDiagnosticLabel((command as string[])[0])} does not` +
            ' resolve on this machine (machine descriptor); a' +
            ' prerequisite, not a configuration edit',
      );
      return;
    }
  }
  dictSet(result, 'state', 'proposed');
  (dictGet(result, 'limitations') as string[]).push(
    'no registration provides this service; an authorized edit in a' +
      ' later slice creates one',
  );
  if (dictGet(block, 'present') === false) {
    (dictGet(result, 'limitations') as string[]).push(
      `${dictGet(block, 'path')} is absent; the edit would also create the` +
        ' client file',
    );
  }
}


// --- Machine-local personal services (issue #11) ------------------------------

export const PERSONAL_OWNERSHIP = '.agents/mcp-personal.json';

/** Discovery only probes existing registrations. Probe personal selections directly. */
function personalMachine(root: string, selection: PersonalServiceSelection, machine: Dict): Dict {
  if (selection.type !== 'stdio') return machine;
  const [command] = selection.command;
  const candidates = isAbsolute(command)
    ? [command]
    : command.includes('/')
      ? [resolve(root, command)]
      : (process.env.PATH ?? '').split(delimiter).map((dir) => resolve(root, dir, command));
  const found = candidates.some((path) => {
    try {
      if (!statSync(path).isFile()) return false;
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  const result = dictCopy(machine) as Dict;
  dictSet(result, 'executables', found ? [command] : []);
  return result;
}

/** Convert one validated machine-local selection into the internal service shape. */
function personalServiceDict(id: string, selection: PersonalServiceSelection): Dict {
  const connection = new Map<string, unknown>();
  if (selection.type === 'stdio') {
    connection.set('type', 'stdio');
    connection.set('command', [...selection.command]);
  } else {
    connection.set('type', 'remote');
    connection.set('url', selection.url);
    if (selection.auth !== undefined) {
      const auth = new Map<string, unknown>([['mechanism', selection.auth.mechanism]]);
      if (selection.auth.mechanism === 'api-key') {
        auth.set('credential_ref', selection.auth.credential_ref);
      }
      connection.set('auth', auth);
    }
  }
  return new Map<string, unknown>([
    ['id', id],
    ['layer', 'personal'],
    ['connection', connection],
  ]);
}

function personalEntriesForClients(
  selections: McpSelections | undefined,
  clients: readonly string[],
): Array<[string, Dict, PersonalServiceSelection]> {
  if (selections === undefined) return [];
  const out: Array<[string, Dict, PersonalServiceSelection]> = [];
  for (const id of Object.keys(selections.personal).sort()) {
    const selection = selections.personal[id];
    const intersects = clients.some((client) => (selection.clients as Record<string, PersonalClientSelection | undefined>)[client] !== undefined);
    if (intersects) out.push([id, personalServiceDict(id, selection), selection]);
  }
  return out;
}

function personalT3Report(selections: McpSelections | undefined, only?: Iterable<string>): Dict {
  const entries: Dict[] = [];
  const allowed = only === undefined ? null : new Set(only);
  if (selections !== undefined) {
    for (const id of Object.keys(selections.personal).sort()) {
      if (allowed !== null && !allowed.has(id)) continue;
      const selection = selections.personal[id];
      if (selection.clients.t3 === undefined) continue;
      entries.push(new Map<string, unknown>([
        ['service', id],
        ['type', selection.type],
        ['args_count', selection.clients.t3.args.length],
        [
          'status',
          'machine-local selection persisted; select t3 alone for the offline project-scoped T3 plan and agent-led registration flow',
        ],
      ]));
    }
  }
  return new Map<string, unknown>([
    ['entries', entries],
    ['note', 'T3 personal MCP selections are machine-local; this command writes no T3 project settings'],
  ]);
}

function augmentPersonalCommand(
  service: Dict,
  client: string,
  selection: PersonalServiceSelection,
): Dict {
  if (selection.type !== 'stdio') return service;
  const args = (selection.clients as Record<string, PersonalClientSelection | undefined>)[client]?.args ?? [];
  if (args.length === 0) return service;
  const copy = dictCopy(service) as Dict;
  const connection = dictCopy(dictGet(copy, 'connection') as Dict) as Dict;
  const base = dictGet(connection, 'command') as string[];
  dictSet(connection, 'command', [...base, ...args]);
  dictSet(copy, 'connection', connection);
  return copy;
}

/**
 * Classify every declared service against each selected client.
 *
 * Returns a redacted report dict naming the environment, manifest state,
 * each client's inspected configuration, and one result per
 * (service, client) pair. Reads only; writes nothing.
 */
export function assess(
  root: string,
  options: {
    machine?: Dict;
    mapping?: unknown;
    clients?: readonly string[] | 'auto';
    harnessDetection?: HarnessDetectionReport;
    detectOptions?: Omit<DetectHarnessesOptions, 'root'>;
    environment?: string;
    inventory?: unknown;
    machineSelections?: McpSelections;
    t3State?: unknown;
    t3Inventory?: unknown;
    t3Scope?: 'project' | 'environment';
  } = {},
): Dict {
  const machine = isDict(options.machine)
    ? (dictCopy(options.machine) as Dict)
    : (new Map<string, unknown>() as Dict);
  const mapping = checkMapping(options.mapping ?? new Map<string, unknown>());
  const selection = resolveHarnessSelection(root, {
    clients: options.clients,
    harnessDetection: options.harnessDetection,
    detectOptions: options.detectOptions,
    inventory: options.inventory,
  });
  const selectedClients = selection.selectedClients;
  if (selectedClients.includes('t3')) {
    return assessT3(root, {
      machine,
      mapping,
      environment: options.environment,
      state: options.t3State,
      inventory: options.t3Inventory,
      machineSelections: options.machineSelections,
      scope: options.t3Scope,
    });
  }
  const environment =
    options.environment ??
    (dictGetOr(machine, 'name', null) as string | null) ??
    'this machine';
  const [manifestInfo, services] = manifestOf(root);
  const declaredUrls = declaredManifestUrls(services);
  const parsed = new Map<string, ParsedClient>();
  for (const client of selectedClients) {
    parsed.set(client, parseClient(root, client, machine, declaredUrls));
  }
  const results: Dict[] = [];
  const personal = personalEntriesForClients(options.machineSelections, selectedClients);
  for (const service of [...services, ...personal.map(([, service]) => service)]) {
    const personalSpec = personal.find(([, candidate]) => candidate === service)?.[2];
    const serviceMachine = personalSpec === undefined ? machine : personalMachine(root, personalSpec, machine);
    for (const [client, [block, entries, aux]] of parsed) {
      if (personalSpec !== undefined && (personalSpec.clients as Record<string, PersonalClientSelection | undefined>)[client] === undefined) continue;
      const effective = personalSpec === undefined
        ? service
        : augmentPersonalCommand(service, client, personalSpec);
      const classified = classify(
        effective,
        client,
        block,
        entries,
        aux,
        serviceMachine,
        mapping,
        environment,
      );
      const states = dictGet(classified, 'states');
      if (isDict(states)) {
        dictSet(states, 'registration', dictGet(classified, 'state'));
      }
      results.push(classified);
    }
  }
  const clientsBlock = new Map<string, unknown>();
  for (const [client, [block]] of parsed) clientsBlock.set(client, block);
  const servicesByClient = new Map<string, Dict[]>();
  for (const client of selectedClients) {
    servicesByClient.set(client, []);
  }
  for (const res of results) {
    const client = dictGet(res, 'client') as string;
    const serviceId = dictGet(res, 'service') as string;
    const parsedClient = parsed.get(client);
    if (parsedClient === undefined) continue;
    const [block, entries] = parsedClient;
    servicesByClient
      .get(client)
      ?.push(harnessServiceEntry(serviceId, assessServiceRegistered(res, block, entries)));
  }
  const serviceIds = services.map((service) => dictGet(service, 'id') as string);
  const hasInventory = options.inventory !== undefined;
  const undeclared = hasInventory
    ? undeclaredRegistrations(
        options.inventory,
        mapping,
        serviceIds,
        [...parsed.keys()],
      )
    : [];
  const personalT3 = personalT3Report(options.machineSelections);
  const report = new Map<string, unknown>([
    ['environment', environment],
    ['manifest', manifestInfo],
    [
      'inventory',
      new Map<string, unknown>(
        hasInventory
          ? [['present', true]]
          : [
              ['present', false],
              [
                'note',
                'no redacted discovery inventory supplied; undeclared comparison unavailable',
              ],
            ],
      ),
    ],
    ['clients', clientsBlock],
    ['harnesses', buildHarnessesReport(selection, servicesByClient)],
    ['results', results],
    ['undeclared', undeclared],
  ]);
  if ((dictGet(personalT3, 'entries') as unknown[]).length > 0) {
    report.set('t3_personal', personalT3);
  }
  report.set('prerequisites', parsed.has('codex') ? [CODEX_TRUST_NOTE] : []);
  return report;
}

// --- Plan construction (issue #107, slice 2) ----------------------------------

export const PLAN_KIND = 'mcp-configure-plan';
export const PLAN_VERSION = 1;
export const PLAN_ACTIONS = [
  'add',
  'reuse',
  'approval-grant',
  'conflict-needs-resolution',
  'unsupported',
] as const;
export const RESOLUTION_KINDS = ['keep', 'reenable', 'replace', 'add'] as const;
const DESTINATION_PATHS = new Set([
  ...Object.values(CLIENT_PATHS),
  ...OPENCODE_PROJECT_PATHS,
  CLAUDE_SETTINGS,
  PERSONAL_OWNERSHIP,
]);
const MCP_PERMISSION_PREFIX = 'mcp__';
// Source-entry fields each client consumes during translation; every other
// field on an owner-selected source is reported in `untranslated` (names
// only) rather than silently carried or guessed.
const SOURCE_HANDLED = new Map<string, Set<string>>([
  ['claude\x00remote', new Set(['type', 'url', 'headers'])],
  ['claude\x00stdio', new Set(['type', 'command', 'args', 'env'])],
  ['codex\x00remote', new Set(['url', 'bearer_token_env_var'])],
  ['codex\x00stdio', new Set(['command', 'args', 'env_vars'])],
  ['opencode\x00remote', new Set(['type', 'url', 'headers'])],
  ['opencode\x00stdio', new Set(['type', 'command', 'environment'])],
  ['antigravity\x00remote', new Set(['serverUrl', 'url', 'headers'])],
  ['antigravity\x00stdio', new Set(['command', 'args', 'env'])],
]);

function sourceHandled(client: string, transport: string): Set<string> {
  return SOURCE_HANDLED.get(`${client}\x00${transport}`) ?? new Set();
}

/** Normalize owner selections into service -> {"clients", "source"}. */
function selectionsOf(
  selections: unknown,
  clients: readonly string[],
): Map<string, { clients: string[]; source: Dict | null }> {
  let items: [unknown, unknown][];
  if (isDict(selections)) {
    items = dictItems(selections);
  } else if (
    Array.isArray(selections) ||
    selections instanceof Set
  ) {
    items = [...(selections as Iterable<unknown>)].map((service) => [
      service,
      null,
    ]);
  } else {
    throw new ValueError(
      'selections must be a sequence of service ids or a mapping of' +
        ' service id to selection options',
    );
  }
  const normalized = new Map<
    string,
    { clients: string[]; source: Dict | null }
  >();
  for (const [service, spec] of items) {
    if (typeof service !== 'string' || !service) {
      throw new ValueError(`invalid selected service ${pyRepr(service)}`);
    }
    const options: { clients: string[]; source: Dict | null } = {
      clients: [...clients],
      source: null,
    };
    if (Array.isArray(spec) || spec instanceof Set) {
      options.clients = [...(spec as Iterable<string>)];
    } else if (isDict(spec)) {
      if (dictGet(spec, 'clients') !== undefined && dictGet(spec, 'clients') !== null) {
        options.clients = [...(dictGet(spec, 'clients') as Iterable<string>)];
      }
      const source = dictGet(spec, 'source');
      if (source !== undefined && source !== null) {
        if (
          !isDict(source) ||
          !Object.hasOwn(CLIENT_PATHS, dictGet(source, 'client') as string) ||
          typeof dictGet(source, 'registration') !== 'string'
        ) {
          throw new ValueError(
            `selection for ${pyRepr(service)}: 'source' must be` +
              ' {client: <client>, registration: <name>}' +
              ''
          );
        }
        options.source = new Map<string, unknown>([
          ['client', dictGet(source, 'client')],
          ['registration', dictGet(source, 'registration')],
        ]);
      }
    } else if (!(spec === null || spec === undefined || pyEq(spec, true))) {
      throw new ValueError(
        `invalid selection options for ${pyRepr(service)}`,
      );
    }
    const unknown = options.clients.filter(
      (client) => !clients.includes(client),
    );
    if (unknown.length) {
      throw new ValueError(
        `selection for ${pyRepr(service)} names unselected client(s)` +
          ` ${unknown.join(', ')}`,
      );
    }
    normalized.set(service, options);
  }
  return normalized;
}

/** (private entry, diagnostics) for an owner-selected source. */
function sourceEntry(
  parsed: Map<string, ParsedClient>,
  source: Dict | null,
): [InspectEntry | null, string[]] {
  if (source === null) return [null, []];
  const client = dictGet(source, 'client') as string;
  const name = dictGet(source, 'registration') as string;
  if (!parsed.has(client)) {
    return [
      null,
      [
        `source client ${pyStrRepr(client)} was not selected for` +
          ' inspection',
      ],
    ];
  }
  const [block, entries, aux] = parsed.get(client) as ParsedClient;
  const entry = entries.get(name);
  if (entry === undefined) {
    return [
      null,
      [
        `source registration ${pyStrRepr(name)} was not found in` +
          ` ${dictGet(block, 'path')}`,
      ],
    ];
  }
  const fileConflict = aux.file_conflicts?.get(name);
  if (aux.shadowed.has(name) || fileConflict !== undefined) {
    return [
      null,
      [
        `source registration ${pyStrRepr(name)} is duplicated` +
          (fileConflict === undefined
            ? " under both 'mcp' and 'mcp.servers'"
            : ` across OpenCode project files ${fileConflict.join(', ')}`) +
          ' and is not a usable source',
      ],
    ];
  }
  if (entry.inspection !== 'ok' || entry.transport === null) {
    return [
      null,
      [
        `source registration ${pyStrRepr(name)} is not a usable` +
          ' remote/stdio registration',
      ],
    ];
  }
  return [entry, []];
}

/** Raw dict of the selected source entry for untranslated reporting. */
function rawSourceFields(
  root: string,
  source: Dict | null,
  entry?: InspectEntry | null,
  fileOverride?: string,
): Dict {
  if (source === null) return new Map<string, unknown>();
  const client = dictGet(source, 'client') as string;
  const registration = dictGet(source, 'registration') as string;
  const sourceFile = entry?.file ?? fileOverride ?? CLIENT_PATHS[client];
  const path = join(root, ...sourceFile.split('/'));
  let raw: unknown;
  try {
    const text = readText(path);
    if (client === 'codex') {
      const servers = tomlLoads(text)['mcp_servers'];
      raw = isDict(servers) ? dictGetOr(servers, registration, null) : null;
    } else {
      let doc: unknown;
      try {
        doc = jsonLoads(text);
      } catch (error) {
        if ((error as Error)?.name !== 'ValueError') throw error;
        doc = parseJsonc(text);
      }
      if (client === 'claude' || client === 'antigravity') {
        const servers = isDict(doc) ? dictGetOr(doc, 'mcpServers', null) : null;
        raw = isDict(servers) ? dictGetOr(servers, registration, null) : null;
      } else {
        const mcp = isDict(doc) ? dictGetOr(doc, 'mcp', null) : null;
        const servers = isDict(mcp) ? dictGetOr(mcp, 'servers', null) : null;
        raw = isDict(servers) ? dictGetOr(servers, registration, null) : null;
        if (raw === null || raw === undefined) {
          raw = isDict(mcp) ? dictGetOr(mcp, registration, null) : null;
        }
      }
    }
  } catch (error) {
    if (!isValueOrOSError(error)) throw error;
    return new Map<string, unknown>();
  }
  return isDict(raw) ? raw : new Map<string, unknown>();
}

/**
 * transport/endpoint/command the plan translates from.
 *
 * An owner-selected source entry defines the connection; otherwise the
 * manifest connection resolved through the machine descriptor does.
 */
function resolvedConnection(
  service: Dict,
  machine: Dict,
  entry: InspectEntry | null,
): Dict {
  if (
    entry !== null &&
    (entry.transport === 'remote' || entry.transport === 'stdio')
  ) {
    return new Map<string, unknown>([
      ['transport', entry.transport],
      ['endpoint', entry.url],
      ['command', entry.command],
    ]);
  }
  const connection = dictGetOr(service, 'connection', {}) ?? {};
  if (dictGet(connection as Dict, 'type') === 'remote') {
    return new Map<string, unknown>([
      ['transport', 'remote'],
      ['endpoint', serviceEndpoint(service, machine)],
      ['command', null],
    ]);
  }
  if (dictGet(connection as Dict, 'type') === 'stdio') {
    return new Map<string, unknown>([
      ['transport', 'stdio'],
      ['endpoint', null],
      ['command', serviceCommand(service, machine)],
    ]);
  }
  return new Map<string, unknown>([
    ['transport', null],
    ['endpoint', null],
    ['command', null],
  ]);
}

/** Whether an existing registration serves the resolved connection. */
function matchesConnection(entry: InspectEntry, resolved: Dict): boolean {
  const transport = dictGet(resolved, 'transport');
  if (entry.inspection !== 'ok' || transport === null) return false;
  if (transport === 'remote') {
    const endpoint = dictGet(resolved, 'endpoint');
    return (
      entry.transport === 'remote' &&
      endpoint !== null &&
      endpoint !== undefined &&
      equivalentUrl(entry.url, endpoint)
    );
  }
  const command = dictGet(resolved, 'command');
  return (
    entry.transport === 'stdio' &&
    command !== null &&
    command !== undefined &&
    sameCommand(entry.command, command as string[])
  );
}

// --- Credential-flag scan ------------------------------------------------------

const CREDENTIAL_FLAG =
  /token|key|secret|password|passwd|credential|auth|api/i;

/**
 * Python `re.IGNORECASE` folds four extra equivalences JavaScript's `i`
 * flag lacks — İ (U+0130) and ı (U+0131) for `i`, ſ (U+017F) for `s`,
 * K (U+212A) for `k`. Candidate flags are folded the same way before the
 * search so exotic spellings match identically.
 */
function credentialFlagSearch(flag: string): boolean {
  const folded = flag.replaceAll('İ', 'i').replaceAll('ı', 'i')
    .replaceAll('ſ', 's').replaceAll('K', 'k');
  return CREDENTIAL_FLAG.test(folded);
}

/** Refusal diagnostics for secret-bearing command arguments. */
function credentialArgs(command: string[], machine: Dict): string[] {
  // Diagnostics name the credential-looking flag, never the value that
  // follows it (or is joined by `=`); a bare token equal to a
  // caller-supplied `machine['secret_values']` entry is reported
  // without echoing it.
  const secrets = new Set(
    (dictGetOr(machine, 'secret_values', []) as Iterable<string>) ?? [],
  );
  const diagnostics: string[] = [];
  for (const [index, token] of command.entries()) {
    if (secrets.has(token)) {
      diagnostics.push(
        'a command argument matches a known secret value;' +
          ' reference a credential env-var name instead of a' +
          ' literal value',
      );
      continue;
    }
    if (index === 0) continue;
    const [flag, separator] = partition(token, '=');
    if (
      flag.startsWith('-') &&
      credentialFlagSearch(flag.replace(/^-+/, '')) &&
      (separator !== '' || index < command.length - 1)
    ) {
      const label = SIMPLE_CLI_FLAG.test(flag)
        ? `argument ${flag}`
        : `argument at position ${index}`;
      diagnostics.push(
        `${label} looks credential-bearing; reference a` +
          ' credential env-var name instead of a literal value',
      );
    }
  }
  return diagnostics;
}

function antigravityUnexpandedRefNames(value: string): string[] {
  const names = new Set<string>();
  for (const match of value.matchAll(ANTIGRAVITY_UNEXPANDED_REF_CAPTURE)) {
    const name = match[1] ?? match[2] ?? match[3];
    if (name) names.add(name);
  }
  return pySortedStrings(names);
}

function antigravitySecretValues(machine?: Dict): string[] {
  const secrets: string[] = [];
  if (machine) {
    for (const secret of (dictGetOr(
      machine,
      'secret_values',
      [],
    ) as Iterable<unknown>) ?? []) {
      if (typeof secret === 'string' && secret.length > 0) {
        secrets.push(secret);
      }
    }
  }
  return secrets;
}

function containsAntigravitySecret(
  value: string,
  secrets: readonly string[],
  caseInsensitive = false,
): boolean {
  if (!secrets.length) return false;
  if (!caseInsensitive) {
    return secrets.some((secret) => value === secret || value.includes(secret));
  }
  const lower = value.toLowerCase();
  return secrets.some((secret) => {
    const lowerSecret = secret.toLowerCase();
    return lower === lowerSecret || lower.includes(lowerSecret);
  });
}

function antigravityLiteralReuseNotes(entry: InspectEntry): string[] {
  const notes: string[] = [];
  if (entry.header_names.size > 0) {
    notes.push(
      `auth-unverified: existing owner-written entry carries literal header(s): ${pySortedStrings(entry.header_names).join(', ')}` +
        ' (values redacted; Antigravity does not expand references, left' +
        ' untouched)',
    );
  }
  if (entry.env_names.size > 0) {
    notes.push(
      `auth-unverified: existing owner-written entry carries literal env variable(s): ${pySortedStrings(entry.env_names).join(', ')}` +
        ' (values redacted; Antigravity does not expand references, left' +
        ' untouched)',
    );
  }
  return notes;
}

type AntigravityGateMode = 'write' | 'reuse';

interface AntigravityGateInput {
  urls?: readonly (string | null | undefined)[];
  command?: readonly string[] | null;
  envValues?: ReadonlyMap<string, unknown> | null;
  headerValues?: ReadonlyMap<string, unknown> | null;
  headerNames?: ReadonlySet<string> | null;
  rawEntry?: Dict | null;
  machine?: Dict;
  mode?: AntigravityGateMode;
}

/** Collect resolved and source URL strings for Antigravity gate validation. */
function antigravitySourceUrls(
  resolved: Dict,
  entry: InspectEntry | null,
  sourceRaw: Dict,
): string[] {
  const urls: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value.length > 0) urls.push(value);
  };
  add(dictGet(resolved, 'endpoint'));
  if (entry !== null) add(entry.url);
  add(dictGet(sourceRaw, 'url'));
  add(dictGet(sourceRaw, 'serverUrl'));
  add(dictGet(sourceRaw, 'httpUrl'));
  return urls;
}

/**
 * Single safety gate for Antigravity entries across check, plan, translate,
 * reuse, reenable, and apply.
 *
 * - `mode: 'write'` (default): refuses writing or activating (add, replace,
 *   reenable) any entry carrying unexpanded environment references (${VAR},
 *   $VAR, {env:VAR}), credential-bearing arguments or known secrets, unsafe
 *   URL components (userinfo, query string, fragment, invalid authority/port,
 *   or non-http(s) origin), or literal headers/env entries.
 * - `mode: 'reuse'`: allows no-op reuse of an enabled, matching, owner-written
 *   entry that carries literal headers or literal env values (never writing or
 *   activating anything), while still refusing unexpanded reference syntax
 *   (${VAR}, $VAR, {env:VAR}) in command, args, env values, URL, or headers,
 *   and refusing unsafe URLs or secret/credential-bearing command/args.
 *
 * All diagnostics are redacted: field/header/env/variable names, argument
 * positions, or URL components only — never raw values or reference syntax.
 */
function antigravitySafetyGate(input: AntigravityGateInput): string[] {
  const mode: AntigravityGateMode = input.mode ?? 'write';
  const diagnostics: string[] = [];
  const urlsToCheck = new Set<string>();
  const addUrl = (value: unknown): void => {
    if (typeof value === 'string' && value.length > 0) {
      urlsToCheck.add(value);
    }
  };
  if (input.urls) {
    for (const url of input.urls) addUrl(url);
  }
  let command: readonly string[] | null = input.command ?? null;
  let headersMap: Map<string, unknown> | null = input.headerValues
    ? new Map(input.headerValues)
    : null;
  let envMap: Map<string, unknown> | null = input.envValues
    ? new Map(input.envValues)
    : null;
  let hasHeaderNamesOnly = Boolean(
    !headersMap && input.headerNames && input.headerNames.size > 0,
  );

  if (input.rawEntry !== undefined && input.rawEntry !== null) {
    const raw = input.rawEntry;
    if (dictHas(raw, 'httpUrl')) {
      diagnostics.push(
        "'httpUrl' is not supported by Antigravity; only Streamable HTTP via" +
          " 'serverUrl' (or alias 'url') is supported",
      );
      addUrl(dictGet(raw, 'httpUrl'));
    }
    if (dictHas(raw, 'serverUrl')) {
      const serverUrl = dictGet(raw, 'serverUrl');
      if (typeof serverUrl === 'string' && serverUrl.length > 0) {
        addUrl(serverUrl);
      } else {
        diagnostics.push(
          "remote entry has an invalid or non-string 'serverUrl'; refused for" +
            ' Antigravity',
        );
      }
    }
    if (dictHas(raw, 'url')) {
      const url = dictGet(raw, 'url');
      if (typeof url === 'string' && url.length > 0) {
        addUrl(url);
      } else {
        diagnostics.push(
          "remote entry has an invalid or non-string 'url'; refused for" +
            ' Antigravity',
        );
      }
    }
    if (headersMap === null && dictHas(raw, 'headers')) {
      const rawHeaders = dictGet(raw, 'headers');
      if (!isDict(rawHeaders)) {
        diagnostics.push(
          "remote entry has a non-object 'headers' field; refused for" +
            ' Antigravity',
        );
      } else {
        headersMap = new Map(dictItems(rawHeaders));
        hasHeaderNamesOnly = false;
      }
    }
    if (envMap === null && dictHas(raw, 'env')) {
      const rawEnv = dictGet(raw, 'env');
      if (!isDict(rawEnv)) {
        diagnostics.push(
          "stdio entry has a non-object 'env' field; refused for Antigravity",
        );
      } else {
        envMap = new Map(dictItems(rawEnv));
      }
    }
    if (command === null && (dictHas(raw, 'command') || dictHas(raw, 'args'))) {
      const rawCommand = dictGet(raw, 'command');
      const parts: string[] = [];
      if (typeof rawCommand === 'string' && rawCommand.length > 0) {
        parts.push(rawCommand);
      } else if (dictHas(raw, 'command')) {
        diagnostics.push(
          "stdio entry has an invalid or non-string 'command'; refused for" +
            ' Antigravity',
        );
      }
      if (dictHas(raw, 'args')) {
        const rawArgs = dictGet(raw, 'args');
        if (!Array.isArray(rawArgs)) {
          diagnostics.push(
            "stdio entry has a non-array 'args' field; refused for Antigravity",
          );
        } else {
          let sawNonString = false;
          for (const arg of rawArgs) {
            if (typeof arg === 'string') {
              parts.push(arg);
            } else {
              sawNonString = true;
            }
          }
          if (sawNonString) {
            diagnostics.push(
              "stdio entry has a non-string 'args' item; refused for" +
                ' Antigravity',
            );
          }
        }
      }
      if (parts.length > 0) command = parts;
    }
  }

  const secrets = antigravitySecretValues(input.machine);

  if (headersMap !== null && headersMap.size > 0) {
    const literalHeaders: string[] = [];
    for (const headerName of pySortedStrings(headersMap.keys())) {
      const headerVal = headersMap.get(headerName);
      if (typeof headerVal !== 'string') {
        diagnostics.push(
          `remote header ${headerName} has a non-string value; refused for` +
            ' Antigravity',
        );
        continue;
      }
      let flagged = false;
      const refNames = antigravityUnexpandedRefNames(headerVal);
      if (refNames.length) {
        diagnostics.push(
          `remote header ${headerName} contains environment reference(s)` +
            ` ${refNames.join(', ')}; Antigravity does not expand environment` +
            ' references, so the header value would be passed literally',
        );
        flagged = true;
      }
      if (mode === 'write') {
        if (containsAntigravitySecret(headerVal, secrets)) {
          diagnostics.push(
            `remote header ${headerName} matches a known secret value;` +
              ' Antigravity does not expand environment references and this' +
              ' tooling never writes or activates literal headers',
          );
          flagged = true;
        }
        if (!flagged) {
          literalHeaders.push(headerName);
        }
      }
    }
    if (mode === 'write' && literalHeaders.length > 0) {
      diagnostics.push(
        `remote entry carries literal header(s) ${pySortedStrings(literalHeaders).join(', ')};` +
          ' Antigravity does not expand environment references and this' +
          ' tooling never writes or activates literal headers',
      );
    }
  } else if (mode === 'write' && hasHeaderNamesOnly) {
    diagnostics.push(ANTIGRAVITY_REMOTE_AUTH_UNSUPPORTED);
  }

  if (envMap !== null && envMap.size > 0) {
    const literalEnv: string[] = [];
    for (const envName of pySortedStrings(envMap.keys())) {
      const envVal = envMap.get(envName);
      if (typeof envVal !== 'string') {
        diagnostics.push(
          `stdio env variable ${envName} has a non-string value; refused for` +
            ' Antigravity',
        );
        continue;
      }
      let flagged = false;
      const refNames = antigravityUnexpandedRefNames(envVal);
      if (refNames.length) {
        diagnostics.push(
          `stdio env variable ${envName} contains environment reference(s)` +
            ` ${refNames.join(', ')}; Antigravity does not expand environment` +
            ' references, so the env value would be passed literally',
        );
        flagged = true;
      }
      if (mode === 'write') {
        if (containsAntigravitySecret(envVal, secrets)) {
          diagnostics.push(
            `stdio env variable ${envName} matches a known secret value; pass` +
              ' credentials through the inherited environment instead of' +
              ' writing or activating env entries',
          );
          flagged = true;
        }
        if (!flagged) {
          literalEnv.push(envName);
        }
      }
    }
    if (mode === 'write' && literalEnv.length > 0) {
      diagnostics.push(
        `stdio entry carries literal env variable(s) ${pySortedStrings(literalEnv).join(', ')};` +
          ' Antigravity does not expand environment references and this' +
          ' tooling never writes or activates literal env entries',
      );
    }
  }

  for (const url of urlsToCheck) {
    const refNames = antigravityUnexpandedRefNames(url);
    if (refNames.length) {
      diagnostics.push(
        `remote URL contains environment reference(s) ${refNames.join(', ')};` +
          ' Antigravity does not expand environment references, so the URL' +
          ' would be passed literally',
      );
    }
    if (containsAntigravitySecret(url, secrets, true)) {
      diagnostics.push(
        'remote URL contains a known secret value; refused for Antigravity',
      );
    }
    let parsed: ReturnType<typeof pyUrlsplit> | null = null;
    try {
      const parts = pyUrlsplit(url);
      void parts.hostname;
      void parts.port;
      parsed = parts;
    } catch (error) {
      if ((error as Error)?.name !== 'ValueError') throw error;
      diagnostics.push(
        'remote URL has an invalid authority or port and cannot be validated' +
          ' for Antigravity',
      );
    }
    if (parsed !== null) {
      if (parsed.username !== null || parsed.password !== null) {
        diagnostics.push(
          'remote URL contains userinfo, which may carry credentials and is' +
            ' refused for Antigravity',
        );
      }
      if (parsed.query !== '' || url.includes('?')) {
        diagnostics.push(
          'remote URL contains a query string, which may carry credentials' +
            ' and is refused for Antigravity',
        );
      }
      if (parsed.fragment !== '' || url.includes('#')) {
        diagnostics.push(
          'remote URL contains a fragment, which may carry credentials and is' +
            ' refused for Antigravity',
        );
      }
      if (
        (parsed.scheme !== 'http' && parsed.scheme !== 'https') ||
        !parsed.hostname
      ) {
        diagnostics.push(
          `remote URL scheme ${redactedEndpointScheme(url, parsed.scheme)} must be an http or` +
            ' https origin with a hostname for Antigravity',
        );
      }
    }
  }

  if (command && command.length > 0) {
    for (const [index, token] of command.entries()) {
      const where =
        index === 0
          ? 'command (position 0)'
          : `command argument at position ${index}`;
      const subject = index === 0 ? 'command' : 'argument';
      const names = antigravityUnexpandedRefNames(token);
      if (names.length) {
        diagnostics.push(
          `${where} contains environment reference(s) ${names.join(', ')};` +
            ' Antigravity does not expand environment references, so the' +
            ` ${subject} would be passed literally`,
        );
      }
      if (containsAntigravitySecret(token, secrets)) {
        diagnostics.push(
          `${where} matches a known secret value; pass credentials through` +
            ' the inherited environment instead of command arguments',
        );
        continue;
      }
      if (index === 0) continue;
      const [flag, separator] = partition(token, '=');
      if (
        flag.startsWith('-') &&
        credentialFlagSearch(flag.replace(/^-+/, '')) &&
        (separator !== '' || index < command.length - 1)
      ) {
        diagnostics.push(
          `command argument at position ${index} looks credential-bearing;` +
            ' pass credentials through the inherited environment instead of' +
            ' command arguments',
        );
      }
    }
  }

  return diagnostics;
}

// --- Translation ----------------------------------------------------------------

const PY_WS =
  ' \\t\\n\\r\\f\\v\\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';

/**
 * Env-var name of an exact 'Bearer <env-ref>' auth, else `null`.
 *
 * Only that exact reference translates: a Codex `bearer_token_env_var`
 * or an Authorization header whose whole value is the client-native
 * bearer env-var form. Any other Authorization scheme or form is left
 * for the caller to report rather than guess at.
 */
function bearerRef(source: Dict | null, sourceRaw: Dict): string | null {
  if (source === null) return null;
  const client = dictGet(source, 'client') as string;
  if (client === 'antigravity') return null;
  if (client === 'codex') {
    const name = dictGet(sourceRaw, 'bearer_token_env_var');
    return typeof name === 'string' && name ? name : null;
  }
  const headers = dictGet(sourceRaw, 'headers');
  if (!isDict(headers)) return null;
  const value = dictGet(headers, 'Authorization');
  if (typeof value !== 'string') return null;
  const tokenRef =
    client === 'opencode'
      ? '\\{env:([A-Za-z_][A-Za-z0-9_]*)\\}'
      : '\\$\\{([A-Za-z_][A-Za-z0-9_]*)\\}';
  const match = new RegExp(`^Bearer[${PY_WS}]+${tokenRef}$`).exec(
    value.trim(),
  );
  return match ? match[1] : null;
}

function remoteEntry(
  client: string,
  endpoint: string,
  credential: string | null,
): Dict {
  if (client === 'claude') {
    const entry = new Map<string, unknown>([
      ['type', 'http'],
      ['url', endpoint],
    ]);
    if (credential) {
      entry.set(
        'headers',
        new Map([['Authorization', `Bearer \${${credential}}`]]),
      );
    }
    return entry;
  }
  if (client === 'codex') {
    const entry = new Map<string, unknown>([['url', endpoint]]);
    if (credential) entry.set('bearer_token_env_var', credential);
    return entry;
  }
  if (client === 'antigravity') {
    return new Map<string, unknown>([['serverUrl', endpoint]]);
  }
  const entry = new Map<string, unknown>([
    ['type', 'remote'],
    ['url', endpoint],
  ]);
  if (credential) {
    entry.set(
      'headers',
      new Map([['Authorization', `Bearer {env:${credential}}`]]),
    );
    // oauth: false pins the header-only path, as in memory_connections.
    entry.set('oauth', false);
  }
  return entry;
}

function stdioEntry(
  client: string,
  command: string[],
  credentials: string[],
): Dict {
  if (client === 'opencode') {
    const entry = new Map<string, unknown>([
      ['type', 'local'],
      ['command', [...command]],
    ]);
    if (credentials.length) {
      entry.set(
        'environment',
        new Map(credentials.map((name) => [name, `{env:${name}}`])),
      );
    }
    return entry;
  }
  const entry = new Map<string, unknown>([['command', command[0]]]);
  if (command.length > 1) entry.set('args', command.slice(1));
  if (!credentials.length || client === 'antigravity') return entry;
  if (client === 'claude') {
    entry.set(
      'env',
      new Map(credentials.map((name) => [name, `\${${name}}`])),
    );
  } else {
    entry.set('env_vars', [...credentials]);
  }
  return entry;
}

/**
 * (entry, diagnostics, untranslated, prerequisites); entry may be null.
 *
 * The translated entry carries endpoint/command data plus credential
 * environment-variable NAMES rendered as client reference syntax. Literal
 * values are never copied: source fields that cannot translate are
 * reported by name in `untranslated`.
 */
function translate(
  service: Dict,
  client: string,
  machine: Dict,
  entry: InspectEntry | null,
  resolved: Dict,
  sourceRaw: Dict,
  source: Dict | null,
): [Dict | null, string[], string[], string[]] {
  const diagnostics: string[] = [];
  const untranslated: string[] = [];
  const prerequisites: string[] = [];
  const connection = dictGetOr(service, 'connection', {}) ?? {};
  const auth = dictGetOr(connection as Dict, 'auth', {}) ?? {};
  const declared = new Set(
    (dictGetOr(service, 'credential_refs', []) as Iterable<string>) ?? [],
  );
  let credential: string | null = null;
  if (
    isDict(auth) &&
    dictGet(auth, 'mechanism') === 'api-key' &&
    typeof dictGet(auth, 'credential_ref') === 'string'
  ) {
    credential = dictGet(auth, 'credential_ref') as string;
    declared.add(credential);
  }
  if (entry !== null) {
    for (const name of [
      ...entry.env_names,
      ...entry.env_refs,
      ...entry.credential_names,
    ]) {
      declared.add(name);
    }
    const handled = sourceHandled(
      dictGet(source as Dict, 'client') as string,
      entry.transport as string,
    );
    for (const key of pySortedStrings(
      dictKeys(sourceRaw).filter((key) => !handled.has(key)),
    )) {
      untranslated.push(
        `field ${pyStrRepr(key)} of the selected source registration`,
      );
    }
    for (const header of pySortedStrings(
      [...entry.header_names].filter((header) => header !== 'Authorization'),
    )) {
      untranslated.push(
        `header ${pyStrRepr(header)} of the selected source registration`,
      );
    }
    if (entry.inline_secrets) {
      untranslated.push(
        `${entry.inline_secrets} literal value(s) in the` +
          ' selected source registration (re-declare credential' +
          ' names instead of copying values)',
      );
    }
    const bearer = bearerRef(source, sourceRaw);
    if (bearer !== null && credential === null) credential = bearer;
    if (
      entry.header_names.has('Authorization') &&
      (bearer === null || bearer !== credential)
    ) {
      untranslated.push(
        "header 'Authorization' of the selected source" +
          ' registration',
      );
      diagnostics.push(
        "the selected source's Authorization header is not an" +
          " exact 'Bearer <env-var>' reference matching the" +
          ' translated credential; it was not carried over — wire' +
          ' it manually if needed',
      );
    }
    if (dictGet(sourceRaw, 'oauth') === true) {
      prerequisites.push(
        'the selected source uses OAuth; the flow is interactive —' +
          ' complete it in the client after registration',
      );
    }
    const sourceType = dictGet(sourceRaw, 'type');
    const sourceTypeText = pyTruthy(sourceType)
      ? String(sourceType)
      : '';
    if (sourceTypeText.toLowerCase() === 'sse') {
      diagnostics.push(
        `source transport sse cannot be expressed for ${client};` +
          ' configure it manually or use a supported transport',
      );
      return [null, diagnostics, untranslated, prerequisites];
    }
  }
  if (dictGet(resolved, 'transport') === null) {
    diagnostics.push(
      'the service declares no connection and no usable source' +
        ' registration was selected; nothing to translate',
    );
    return [null, diagnostics, untranslated, prerequisites];
  }
  if (isDict(auth) && dictGet(auth, 'mechanism') === 'oauth') {
    prerequisites.push(
      'the service declares OAuth; the flow is interactive —' +
        ' complete it in the client after registration (no token is' +
        ' handled or copied)',
    );
    credential = null;
  }
  if (dictGet(resolved, 'transport') === 'remote') {
    const endpoint = dictGet(resolved, 'endpoint');
    if (typeof endpoint !== 'string' || !endpoint) {
      diagnostics.push(
        'the connection endpoint does not resolve from the' +
          ' manifest, the machine descriptor or the selected source',
      );
      return [null, diagnostics, untranslated, prerequisites];
    }
    if (client === 'antigravity') {
      if (
        credential !== null ||
        (isDict(auth) && dictGet(auth, 'mechanism') === 'api-key') ||
        declared.size > 0 ||
        (entry !== null && entry.header_names.size > 0)
      ) {
        diagnostics.push(ANTIGRAVITY_REMOTE_AUTH_UNSUPPORTED);
        return [null, diagnostics, untranslated, prerequisites];
      }
      const refusals = antigravitySafetyGate({
        urls: antigravitySourceUrls(resolved, entry, sourceRaw),
        mode: 'write',
        machine,
      });
      if (refusals.length) {
        diagnostics.push(...refusals);
        return [null, diagnostics, untranslated, prerequisites];
      }
    }
    let scheme: string;
    try {
      scheme = pyUrlsplit(endpoint).scheme;
    } catch (error) {
      if ((error as Error)?.name !== 'ValueError') throw error;
      diagnostics.push(
        'the connection endpoint cannot be parsed; not a' +
          ` transport ${client} can express`,
      );
      return [null, diagnostics, untranslated, prerequisites];
    }
    if (scheme !== 'http' && scheme !== 'https') {
      diagnostics.push(
        `endpoint scheme ${redactedEndpointScheme(endpoint, scheme)} is not a transport` +
          ` ${client} can express`,
      );
      return [null, diagnostics, untranslated, prerequisites];
    }
    const translated = remoteEntry(client, endpoint, credential);
    for (const name of pySortedStrings(
      [...declared].filter((name) => name !== credential),
    )) {
      untranslated.push(
        `credential name ${pyStrRepr(name)} has no field in a remote` +
          ` ${client} entry; wire it manually if needed`,
      );
    }
    return [translated, diagnostics, untranslated, prerequisites];
  }
  const command = dictGet(resolved, 'command') as string[] | null;
  if (!command || !command.length) {
    diagnostics.push(
      'the stdio command does not resolve from the manifest\'s' +
        ' command_ref, the machine descriptor or the selected source',
    );
    return [null, diagnostics, untranslated, prerequisites];
  }
  const refusals =
    client === 'antigravity'
      ? antigravitySafetyGate({ command, mode: 'write', machine })
      : credentialArgs(command, machine);
  if (refusals.length) {
    diagnostics.push(...refusals);
    return [null, diagnostics, untranslated, prerequisites];
  }
  const translated = stdioEntry(client, command, pySortedStrings(declared));
  if (client === 'antigravity') {
    for (const name of pySortedStrings(declared)) {
      prerequisites.push(
        `environment variable ${name} must be present in the environment` +
          ' Antigravity launches with (Antigravity stdio servers inherit' +
          ' the parent process environment; no env entry is written)',
      );
    }
  }
  if (missingExecutable(command, machine)) {
    prerequisites.push(
      `${executableDiagnosticLabel(command[0])} does not resolve on this` +
        ' machine (machine descriptor); install it before relying on' +
        ' the registration',
    );
  }
  if (dictHas(machine, 'env')) {
    const env = new Set(
      (dictGetOr(machine, 'env', []) as Iterable<string>) ?? [],
    );
    for (const name of pySortedStrings(
      [...declared].filter((name) => !env.has(name)),
    )) {
      prerequisites.push(
        `environment variable ${name} is not present on this` +
          ' machine (machine descriptor)',
      );
    }
  }
  return [translated, diagnostics, untranslated, prerequisites];
}

function entryPrerequisites(
  service: Dict,
  entry: InspectEntry,
  machine: Dict,
  client?: string,
): string[] {
  const prerequisites: string[] = [];
  if (
    entry.transport === 'stdio' &&
    missingExecutable(entry.command, machine)
  ) {
    prerequisites.push(
      `${executableDiagnosticLabel((entry.command as string[])[0])} does not` +
        ' resolve on this machine (machine descriptor)',
    );
  }
  const [declared] = authMaterial(entry, service);
  const hasAntigravityLiterals =
    client === 'antigravity' &&
    (entry.header_names.size > 0 || entry.env_names.size > 0);
  if (client === 'antigravity' && entry.transport === 'stdio') {
    for (const name of pySortedStrings(declared)) {
      prerequisites.push(
        `environment variable ${name} must be present in the environment` +
          ' Antigravity launches with (Antigravity stdio servers inherit' +
          ' the parent process environment; no env entry is written)',
      );
    }
  }
  if (hasAntigravityLiterals) {
    prerequisites.push(...antigravityLiteralReuseNotes(entry));
  }
  if (dictHas(machine, 'env')) {
    const env = new Set(
      (dictGetOr(machine, 'env', []) as Iterable<string>) ?? [],
    );
    for (const name of pySortedStrings(
      [...declared].filter((name) => !env.has(name)),
    )) {
      prerequisites.push(
        `environment variable ${name} is not present on this` +
          ' machine (machine descriptor)',
      );
    }
  }
  const connection = dictGetOr(service, 'connection', {}) ?? {};
  const auth = dictGetOr(connection as Dict, 'auth', {}) ?? {};
  if (isDict(auth) && dictGet(auth, 'mechanism') === 'oauth') {
    prerequisites.push(
      'the service declares OAuth; the flow is interactive — verify' +
        ' the session in the client (no token is handled or copied)',
    );
  }
  if (declared.size || hasAntigravityLiterals) {
    prerequisites.push(
      'static inspection cannot verify login or read access; live' +
        ' verification is a separate authorized action',
    );
  }
  return prerequisites;
}

/** The machine-local private endpoint reference declared by a service, if any. */
function serviceLocalConfigRef(service: Dict): string | null {
  const connection = dictGetOr(service, 'connection', null);
  if (!isDict(connection)) return null;
  const ref = dictGet(connection, 'local_config_ref');
  return dictGet(connection, 'type') === 'remote' &&
    typeof ref === 'string' &&
    typeof dictGet(connection, 'url') !== 'string'
    ? ref
    : null;
}

function endpointField(client: string): string {
  return client === 'antigravity' ? 'serverUrl' : 'url';
}

/** The machine-local stdio command reference declared by a service, if any. */
function serviceCommandRef(service: Dict): string | null {
  const connection = dictGetOr(service, 'connection', null);
  if (!isDict(connection)) return null;
  const ref = dictGet(connection, 'command_ref');
  return dictGet(connection, 'type') === 'stdio' && typeof ref === 'string'
    ? ref
    : null;
}

/** Whether a command argv is anything other than a safe executable plus simple flags. */
function commandNeedsRedaction(command: unknown): boolean {
  if (!Array.isArray(command) || command.length === 0) return false;
  const [head, ...args] = command;
  if (typeof head !== 'string' || redactCommandToken(head) !== head) {
    return true;
  }
  return args.some(
    (part) => typeof part !== 'string' || !SIMPLE_CLI_FLAG.test(part),
  );
}

/** Redact path-bearing stdio command_ref entries behind a placeholder. */
function redactCommandRefEntry(
  translated: Dict,
  ref: string,
  client: string,
): Dict {
  const redacted = pyDeepCopy(translated) as Dict;
  const placeholder = commandRefPlaceholder(ref);
  if (client === 'opencode') {
    dictSet(redacted, 'command', [placeholder]);
  } else {
    dictSet(redacted, 'command', placeholder);
    if (dictHas(redacted, 'args')) dictDel(redacted, 'args');
  }
  return redacted;
}

/** Replace a private endpoint in a translated entry with its plan placeholder. */
function redactLocalConfigRefEntry(
  translated: Dict | null,
  service: Dict,
  client: string,
): [Dict | null, string | null] {
  const ref = serviceLocalConfigRef(service);
  if (translated === null || ref === null) return [translated, null];
  const field = endpointField(client);
  if (typeof dictGet(translated, field) !== 'string') return [translated, null];
  const redacted = pyDeepCopy(translated) as Dict;
  dictSet(redacted, field, localConfigRefPlaceholder(ref));
  return [redacted, ref];
}

function makeSourceRef(
  client: string,
  registration: string,
  entry: InspectEntry,
): Dict {
  const ref: Dict = new Map<string, unknown>([
    ['client', client],
    ['registration', registration],
  ]);
  if (client === 'opencode') {
    dictSet(ref, 'file', entry.file ?? CLIENT_PATHS[client]);
  }
  return ref;
}

function fillTranslation(
  action: Dict,
  service: Dict,
  client: string,
  machine: Dict,
  entry: InspectEntry | null,
  resolved: Dict,
  sourceRaw: Dict,
  source: Dict | null,
  declaredUrls: readonly string[],
): void {
  const [translated, diagnostics, untranslated, prerequisites] = translate(
    service,
    client,
    machine,
    entry,
    resolved,
    sourceRaw,
    source,
  );
  let [plannedEntry, localConfigRef] = redactLocalConfigRefEntry(
    translated,
    service,
    client,
  );
  let commandRef: string | null = null;
  let machineLocal = localConfigRef !== null;
  const declaredCommandRef = serviceCommandRef(service);
  if (plannedEntry !== null && declaredCommandRef !== null) {
    machineLocal = true;
    if (commandNeedsRedaction(dictGet(resolved, 'command'))) {
      commandRef = declaredCommandRef;
      plannedEntry = redactCommandRefEntry(
        plannedEntry,
        declaredCommandRef,
        client,
      );
    }
  }
  let sourceRef: Dict | null = null;
  if (plannedEntry !== null && source !== null && entry !== null) {
    const srcClient = dictGet(source, 'client') as string;
    const srcRegistration = dictGet(source, 'registration') as string;
    if (
      localConfigRef === null &&
      dictGet(resolved, 'transport') === 'remote'
    ) {
      const endpoint = dictGet(resolved, 'endpoint');
      const declared =
        typeof endpoint === 'string' &&
        declaredUrls.some((url) => equivalentUrl(endpoint, url));
      if (!declared) {
        const placeholder = sourceRefPlaceholder(srcClient, srcRegistration);
        plannedEntry = pyDeepCopy(plannedEntry) as Dict;
        dictSet(plannedEntry, endpointField(client), placeholder);
        sourceRef = makeSourceRef(srcClient, srcRegistration, entry);
        machineLocal = true;
        const ep = endpointReport(endpoint as string);
        if (
          ep !== null &&
          (ep.userinfo_redacted || ep.query_redacted || ep.fragment_redacted)
        ) {
          const parts: string[] = [];
          if (ep.userinfo_redacted) parts.push('userinfo');
          if (ep.query_redacted) parts.push('query string');
          if (ep.fragment_redacted) parts.push('fragment');
          diagnostics.push(
            `selected source registration ${pyStrRepr(`${srcClient}/${srcRegistration}`)} carries URL ${parts.join('/')} material that may include credentials (hidden in plan output); review the source entry before applying`,
          );
        }
      }
    } else if (
      commandRef === null &&
      dictGet(resolved, 'transport') === 'stdio' &&
      commandNeedsRedaction(dictGet(resolved, 'command'))
    ) {
      const placeholder = sourceRefPlaceholder(srcClient, srcRegistration);
      plannedEntry = pyDeepCopy(plannedEntry) as Dict;
      if (client === 'opencode') {
        dictSet(plannedEntry, 'command', [placeholder]);
      } else {
        dictSet(plannedEntry, 'command', placeholder);
        if (dictHas(plannedEntry, 'args')) dictDel(plannedEntry, 'args');
      }
      sourceRef = makeSourceRef(srcClient, srcRegistration, entry);
      if (serviceLocalConfigRef(service) !== null) machineLocal = true;
    }
  }
  dictSet(action, 'entry', plannedEntry);
  if (localConfigRef !== null) {
    dictSet(action, 'local_config_ref', localConfigRef);
  }
  if (commandRef !== null) {
    dictSet(action, 'command_ref', commandRef);
  }
  if (sourceRef !== null) {
    dictSet(action, 'source_ref', sourceRef);
  }
  if (machineLocal) {
    dictSet(action, 'machine_local', true);
  }
  (dictGet(action, 'diagnostics') as string[]).push(...diagnostics);
  if (translated !== null && untranslated.length) {
    (dictGet(action, 'diagnostics') as string[]).push(
      `${untranslated.length} item(s) could not be translated; they` +
        " are listed under 'untranslated', not dropped",
    );
  }
  dictSet(action, 'untranslated', untranslated);
  (dictGet(action, 'prerequisites') as string[]).push(...prerequisites);
}

function antigravityPlanRemoteAuthUnsupported(
  service: Dict,
  resolved: Dict,
  entry: InspectEntry | null,
  sourceRaw: Dict,
  source: Dict | null,
): boolean {
  if (antigravityRemoteAuthUnsupported(service)) return true;
  if (dictGet(resolved, 'transport') !== 'remote') return false;
  const connection = dictGetOr(service, 'connection', {}) ?? {};
  const auth = isDict(connection)
    ? (dictGetOr(connection, 'auth', {}) ?? {})
    : {};
  const credRefs =
    (dictGetOr(service, 'credential_refs', []) as unknown[]) ?? [];
  const isOauth = isDict(auth) && dictGet(auth, 'mechanism') === 'oauth';
  return (
    credRefs.length > 0 ||
    (!isOauth && bearerRef(source, sourceRaw) !== null) ||
    (entry !== null && entry.header_names.size > 0)
  );
}

function opencodeManualPasteTarget(
  client: string,
  block: Dict,
  existing: InspectEntry | undefined,
): string | null {
  if (client !== 'opencode') return null;
  const canonical = CLIENT_PATHS['opencode'];
  if (existing !== undefined) {
    const file = existing.file ?? canonical;
    return file === canonical ? null : file;
  }
  if (dictGet(block, 'write_file') === null) {
    const target = dictGet(block, 'paste_file');
    return typeof target === 'string' ? target : null;
  }
  return null;
}

function manualizeOpenCodeAction(
  action: Dict,
  target: string,
  options: { convert?: boolean } = {},
): void {
  const convert = options.convert ?? true;
  if (convert) dictSet(action, 'action', 'unsupported');
  dictSet(action, 'file', target);
  dictSet(
    action,
    'manual',
    new Map<string, unknown>([
      ['file', target],
      [
        'reason',
        'paste the entry into this existing OpenCode project file; the helper ' +
          'writes nothing because it never rewrites alternate OpenCode files ' +
          'or creates opencode.json beside one',
      ],
    ]),
  );
}

interface PlaceholderOccurrence {
  placeholder: string;
  path: string;
}

function placeholderPath(segments: (string | number)[]): string {
  let out = '';
  for (const segment of segments) {
    if (typeof segment === 'number') out += `[${segment}]`;
    else out += out ? `.${segment}` : segment;
  }
  return out || '<entry>';
}

function scanPlaceholderOccurrences(
  value: unknown,
  segments: (string | number)[],
  out: PlaceholderOccurrence[],
): void {
  if (typeof value === 'string') {
    const pattern = /<(local_config_ref|command_ref|source_ref|personal):[^<>]*>/g;
    for (const match of value.matchAll(pattern)) {
      out.push({ placeholder: match[0], path: placeholderPath(segments) });
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, member] of value.entries()) {
      scanPlaceholderOccurrences(member, [...segments, index], out);
    }
    return;
  }
  if (isDict(value)) {
    for (const [key, member] of dictItems(value)) {
      scanPlaceholderOccurrences(member, [...segments, key], out);
    }
  }
}

function manualPlaceholderOccurrences(entry: unknown): PlaceholderOccurrence[] {
  const found: PlaceholderOccurrence[] = [];
  scanPlaceholderOccurrences(entry, [], found);
  const seen = new Set<string>();
  return found.filter((occurrence) => {
    const key = `${occurrence.placeholder}|${occurrence.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function placeholderDetail(action: Dict, occurrence: PlaceholderOccurrence): Dict {
  const placeholder = occurrence.placeholder;
  let meaning = 'machine-local or owner-selected connection value';
  let source = 'the owner-reviewed source for this plan';
  if (placeholder.startsWith(LOCAL_CONFIG_REF_PREFIX)) {
    const key = placeholder.slice(LOCAL_CONFIG_REF_PREFIX.length, -1);
    meaning = 'machine-local remote endpoint';
    source =
      `machine descriptor key local_config_refs[${pyStrRepr(key)}]; ` +
      'replace the placeholder with that endpoint; the private value is never printed';
  } else if (placeholder.startsWith(COMMAND_REF_PREFIX)) {
    const key = placeholder.slice(COMMAND_REF_PREFIX.length, -1);
    meaning = 'machine-local stdio command and arguments';
    source =
      `machine descriptor command reference ${pyStrRepr(key)} in ` +
      'local_config_refs; replace the single placeholder array item with ' +
      'the executable and each argument as separate array items; the private argv is never printed';
  } else if (placeholder.startsWith(SOURCE_REF_PREFIX)) {
    const sourceRef = dictGet(action, 'source_ref');
    const client = isDict(sourceRef)
      ? dictGet(sourceRef, 'client') as string
      : placeholder.slice(SOURCE_REF_PREFIX.length, -1).split('/', 1)[0];
    const registration = isDict(sourceRef)
      ? dictGet(sourceRef, 'registration') as string
      : placeholder.slice(SOURCE_REF_PREFIX.length, -1).split('/').slice(1).join('/');
    const file = isDict(sourceRef)
      ? (dictGet(sourceRef, 'file') as string | undefined) ?? CLIENT_PATHS[client]
      : CLIENT_PATHS[client];
    meaning = occurrence.path.includes('command')
      ? 'owner-selected source stdio command and arguments'
      : occurrence.path.includes('url')
        ? 'owner-selected source remote endpoint'
        : 'owner-selected source connection value';
    source =
      `source client file ${file}, registration ${pyStrRepr(registration)} ` +
      `for client ${client}; ` +
      (occurrence.path.includes('command')
        ? 'replace the single placeholder array item with the source executable and each argument as separate array items; '
        : 'replace the placeholder with the source value; ') +
      'the private value is never printed';
  } else if (placeholder.startsWith('<personal:')) {
    const service = placeholder.slice('<personal:'.length, -1).split(':', 1)[0];
    meaning = occurrence.path.includes('command')
      ? 'machine-local personal service stdio command or argument'
      : occurrence.path.includes('url')
        ? 'machine-local personal service endpoint'
        : 'machine-local personal service connection value';
    source =
      `machine-local personal selection ${pyStrRepr(service)} in ` +
      'mcp-selections.json; ' +
      (occurrence.path.includes('command')
        ? 'this placeholder is one array item; replace it with the item at the same position of the selected command; '
        : 'replace the placeholder with the selected value; ') +
      'the private value is never printed';
  }
  return new Map<string, unknown>([
    ['placeholder', placeholder],
    ['path', occurrence.path],
    ['meaning', meaning],
    ['source', source],
  ]);
}

function openCodeManualKeyForm(
  entries: Map<string, InspectEntry>,
  aux: OpencodeAux,
  target: string,
): { form: 'v1' | 'v2'; note: string | null } {
  const shapes = new Set<string>();
  for (const entry of allInspectEntries(entries, aux)) {
    if (!(entry.files ?? [entry.file]).includes(target)) continue;
    const layers = entry.layers.length ? entry.layers : [entry.shape];
    for (const layer of layers) shapes.add(layer);
  }
  const hasV1 = shapes.has('mcp');
  const hasV2 = shapes.has('mcp.servers');
  if (hasV1 && !hasV2) return { form: 'v1', note: null };
  if (hasV1 && hasV2) {
    return {
      form: 'v2',
      note:
        'the target mixes v1 mcp.<name> and v2 mcp.servers entries; ' +
        'using v2 mcp.servers.<name>',
    };
  }
  if (!hasV2) {
    return {
      form: 'v2',
      note: 'the target form cannot be told; using v2 mcp.servers.<name>',
    };
  }
  return { form: 'v2', note: null };
}

function openCodeManualSnippet(
  name: string,
  form: 'v1' | 'v2',
  entry: unknown,
): string {
  const leaf = new Map<string, unknown>([[name, entry]]);
  const mcp = form === 'v2'
    ? new Map<string, unknown>([['servers', leaf]])
    : leaf;
  return `${jsonDumps(new Map<string, unknown>([['mcp', mcp]]))}
`;
}

function openCodeManualPrivateBoundary(
  target: string,
  destination: Dict,
  placeholders: Dict[],
): string | null {
  if (!placeholders.length) return null;
  const status = dictGet(destination, 'git_status');
  const prefix =
    `do not paste this entry into ${target} yet: it resolves to ` +
    'machine-local or otherwise private values';
  if (status === 'tracked') {
    return (
      `${prefix}. ${target} is tracked by Git; first stop tracking it ` +
      'or use an OpenCode file ignored by a repository .gitignore, ' +
      'then rebuild the plan'
    );
  }
  if (status === 'untracked') {
    return (
      `${prefix}. First add the file to a repository .gitignore and ` +
      'commit that ignore rule, then rebuild the plan'
    );
  }
  if (status === 'ignored') {
    const source = dictGet(destination, 'ignore_source');
    if (source === 'global-exclude' || source === '.git/info/exclude') {
      return (
        `${prefix}. First move the ignore rule into a repository ` +
        '.gitignore and commit it, then rebuild the plan'
      );
    }
    if (dictGet(destination, 'ignore_source_tracked') === false) {
      return (
        `${prefix}. First commit ${source} so fresh checkouts inherit ` +
        'the repository ignore rule, then rebuild the plan'
      );
    }
  }
  return null;
}

/** Complete a redacted manual OpenCode action after personal redaction and Git inspection. */
function completeOpenCodeManual(
  action: Dict,
  entries: Map<string, InspectEntry>,
  aux: OpencodeAux,
  destination: Dict,
): void {
  const manual = dictGet(action, 'manual');
  if (!isDict(manual)) return;
  const target = dictGet(manual, 'file') as string;
  const name = dictGet(action, 'registration') as string;
  const form = openCodeManualKeyForm(entries, aux, target);
  const keyPath = form.form === 'v2' ? `mcp.servers.${name}` : `mcp.${name}`;
  const entry = dictGet(action, 'entry');
  const occurrences = manualPlaceholderOccurrences(entry);
  const placeholders = occurrences.map((occurrence) =>
    placeholderDetail(action, occurrence)
  );
  const boundary = openCodeManualPrivateBoundary(target, destination, placeholders);
  const expandsCommand = placeholders.some((placeholder) =>
    String(dictGet(placeholder, 'path')).includes('command') &&
    (
      String(dictGet(placeholder, 'placeholder')).startsWith(COMMAND_REF_PREFIX) ||
      String(dictGet(placeholder, 'placeholder')).startsWith(SOURCE_REF_PREFIX)
    )
  );
  let instructions =
    `merge the snippet at ${keyPath} in ${target}; the snippet is a whole ` +
    'document only to show the required nesting, so do not paste it as a ' +
    'second top-level "mcp" key';
  if (expandsCommand) {
    instructions +=
      '; a command_ref or source_ref placeholder in "command" stands for ' +
      'the executable followed by each argument as separate array items';
  }
  dictSet(manual, 'key_path', keyPath);
  dictSet(manual, 'key_form', form.form);
  dictSet(manual, 'form_note', form.note);
  dictSet(manual, 'snippet', openCodeManualSnippet(name, form.form, entry));
  dictSet(manual, 'placeholders', placeholders);
  dictSet(manual, 'private_value_boundary', boundary);
  dictSet(manual, 'instructions', instructions);
  const diagnostics = dictGet(action, 'diagnostics') as string[];
  if (boundary !== null) {
    dictSet(manual, 'reason', boundary);
    diagnostics.push(`manual OpenCode edit required: ${boundary}`);
  } else {
    dictSet(
      manual,
      'reason',
      `${instructions}; the helper writes nothing so comments in the ` +
        'existing file stay safe',
    );
    diagnostics.push(`manual OpenCode edit required: ${dictGet(manual, 'reason')}`);
  }
}

/** One planned action for a selected (service, client) pair. */
function planAction(
  service: Dict,
  client: string,
  block: Dict,
  entries: Map<string, InspectEntry>,
  aux: OpencodeAux,
  machine: Dict,
  mapping: Dict,
  entry: InspectEntry | null,
  resolved: Dict,
  sourceDiags: string[],
  sourceRaw: Dict,
  source: Dict | null,
  declaredUrls: readonly string[],
): Dict {
  const perService = dictGetOr(mapping, dictGet(service, 'id') as string, null);
  const mapped = isDict(perService) ? dictGetOr(perService, client, null) : null;
  const name = (mapped ?? dictGet(service, 'id')) as string;
  const action: Dict = new Map<string, unknown>([
    ['service', dictGet(service, 'id')],
    ['client', client],
    ['registration', name],
    ['action', null],
    ['file', CLIENT_PATHS[client]],
    ['entry', null],
    ['approvals', [] as string[]],
    ['untranslated', [] as string[]],
    ['diagnostics', [] as string[]],
    ['prerequisites', [] as string[]],
    ['resolution', null],
    ['applied', false],
    ['local_config_ref', null],
    ['command_ref', null],
    ['source_ref', null],
    ['manual', null],
    ['machine_local', false],
    [
      'states',
      new Map<string, unknown>([
        ['registration', null],
        ['trust_or_approval', 'unverified'],
        ['live_project_access', 'unverified'],
      ]),
    ],
  ]);
  if (client === 'codex') {
    (dictGet(action, 'prerequisites') as string[]).push(CODEX_TRUST_NOTE);
  }
  const problem = registrationNameProblem(name);
  if (problem !== null) {
    dictSet(action, 'action', 'unsupported');
    (dictGet(action, 'diagnostics') as string[]).push(
      `registration name ${pyStrRepr(name)} is not supported; ${problem}`,
    );
    return action;
  }
  const approvalFileDiagnostic = client === 'claude'
    ? claudeApprovalFileDiagnostic(block)
    : null;
  if (approvalFileDiagnostic !== null) {
    dictSet(action, 'action', 'unsupported');
    (dictGet(action, 'diagnostics') as string[]).push(approvalFileDiagnostic);
    return action;
  }
  if (
    dictGet(block, 'present') === true &&
    dictGet(block, 'readable') === false
  ) {
    dictSet(action, 'action', 'unsupported');
    (dictGet(action, 'diagnostics') as string[]).push(
      ...(dictGet(block, 'diagnostics') as string[]),
    );
    return action;
  }
  (dictGet(action, 'diagnostics') as string[]).push(...sourceDiags);
  const shadowed = aux.shadowed ?? new Set<string>();
  const existing = entries.get(name);
  if (client === 'opencode' && existing?.file !== undefined) {
    dictSet(action, 'file', existing.file);
  }
  if (client === 'antigravity' && antigravityRemoteAuthUnsupported(service)) {
    dictSet(action, 'action', 'unsupported');
    (dictGet(action, 'diagnostics') as string[]).push(
      ANTIGRAVITY_REMOTE_AUTH_UNSUPPORTED,
    );
    return action;
  }
  const isSelfReuseSource =
    client === 'antigravity' &&
    source !== null &&
    dictGet(source, 'client') === 'antigravity' &&
    dictGet(source, 'registration') === name &&
    existing !== undefined &&
    existing.enabled !== false;
  if (
    client === 'antigravity' &&
    !isSelfReuseSource &&
    antigravityPlanRemoteAuthUnsupported(
      service,
      resolved,
      entry,
      sourceRaw,
      source,
    )
  ) {
    dictSet(action, 'action', 'unsupported');
    (dictGet(action, 'diagnostics') as string[]).push(
      ANTIGRAVITY_REMOTE_AUTH_UNSUPPORTED,
    );
    return action;
  }
  if (client === 'antigravity') {
    const plannedRefusals = antigravitySafetyGate({
      urls: antigravitySourceUrls(resolved, entry, sourceRaw),
      command: dictGet(resolved, 'command') as string[] | null,
      mode: 'write',
      machine,
    });
    if (plannedRefusals.length) {
      dictSet(action, 'action', 'unsupported');
      (dictGet(action, 'diagnostics') as string[]).push(...plannedRefusals);
      return action;
    }
  }
  const mainRejection = claudeMainRejection(block, name);
  if (mainRejection !== null) {
    dictSet(action, 'action', 'unsupported');
    (dictGet(action, 'diagnostics') as string[]).push(mainRejection);
    return action;
  }
  let disabled = new Set<string>();
  if (client === 'claude') {
    const approvals = dictGetOr(block, 'approvals', null);
    if (isDict(approvals)) {
      const disabledValue = dictGetOr(approvals, 'disabled', []);
      disabled = new Set(
        (disabledValue as Iterable<string>) ?? [],
      );
    }
  }
  const approved = client === 'claude' && claudeBlockApproves(block, name);
  if (client === 'antigravity' && existing !== undefined) {
    const existingRefusals = antigravitySafetyGate({
      urls: [existing.url],
      command: existing.command,
      envValues: existing.env_values,
      headerValues: existing.header_values,
      headerNames: existing.header_names,
      mode: existing.enabled === false ? 'write' : 'reuse',
      machine,
    });
    if (existingRefusals.length) {
      dictSet(action, 'action', 'unsupported');
      (dictGet(action, 'diagnostics') as string[]).push(...existingRefusals);
      return action;
    }
  }
  if (existing !== undefined || shadowed.has(name)) {
    const conflicts: string[] = [];
    const fileConflict = aux.file_conflicts?.get(name);
    if (shadowed.has(name)) {
      conflicts.push(
        `registration ${pyStrRepr(name)} is defined under both 'mcp'` +
          " and 'mcp.servers'; the shadowing needs explicit resolution",
      );
    }
    if (fileConflict !== undefined) {
      conflicts.push(
        `registration ${pyStrRepr(name)} is defined in OpenCode ` +
          `project files ${fileConflict.join(', ')}; the conflict needs ` +
          'explicit resolution',
      );
    }
    if (!shadowed.has(name) && fileConflict === undefined) {
      if ((existing as InspectEntry).inspection === 'unknown') {
        conflicts.push(
          `registration is unrecognized: ${(existing as InspectEntry).notes.join('; ')}`,
        );
      } else if ((existing as InspectEntry).inspection === 'unsupported') {
        conflicts.push(
          'registration uses transport or syntax the' +
            ` client cannot express: ${(existing as InspectEntry).notes.join('; ')}`,
        );
      } else {
        const inspect = existing as InspectEntry;
        if (inspect.enabled === false) {
          conflicts.push(
            `registration ${pyStrRepr(name)} is explicitly disabled`,
          );
        }
        if (client === 'claude' && disabled.has(name)) {
          conflicts.push(
            `${CLAUDE_SETTINGS} records ${pyStrRepr(name)} in` +
              ' disabledMcpjsonServers',
          );
        }
        if (dictGet(resolved, 'transport') !== null) {
          if (
            dictGet(resolved, 'endpoint') === null &&
            dictGet(resolved, 'command') === null
          ) {
            conflicts.push(
              'the service connection does not resolve in the' +
                ' machine descriptor; the existing registration' +
                ' cannot be verified against it',
            );
          } else if (inspect.transport !== dictGet(resolved, 'transport')) {
            conflicts.push(
              `registration ${pyStrRepr(name)} is a ${inspect.transport}` +
                ` entry; the service declares a` +
                ` ${dictGet(resolved, 'transport')} connection`,
            );
          } else if (!matchesConnection(inspect, resolved)) {
            conflicts.push(
              `registration ${pyStrRepr(name)} points at a different` +
                ' endpoint or command than the service declares',
            );
          }
        }
        const [declared, carried] = authMaterial(inspect, service);
        const missing = [...declared].filter((item) => !carried.has(item));
        if (
          missing.length &&
          !(client === 'antigravity' && inspect.transport === 'stdio')
        ) {
          conflicts.push(
            'auth mismatch: the entry does not reference declared' +
              ` credential name(s) ${pySortedStrings(missing).join(', ')}`,
          );
        }
      }
    }
    if (conflicts.length) {
      dictSet(action, 'action', 'conflict-needs-resolution');
      (dictGet(action, 'diagnostics') as string[]).push(...conflicts);
      const conflictFile = existing?.file ?? CLIENT_PATHS[client];
      if (
        client === 'opencode' &&
        (conflictFile !== CLIENT_PATHS['opencode'] ||
          dictGet(block, 'write_file') === null)
      ) {
        (dictGet(action, 'diagnostics') as string[]).push(
          `for this alternate OpenCode file the only working plan resolution ` +
            `is 'keep'; otherwise make a manual edit and a new plan — ` +
            `'add', 'replace' and 'reenable' make apply refuse everything`,
        );
      }
      fillTranslation(
        action,
        service,
        client,
        machine,
        entry,
        resolved,
        sourceRaw,
        source,
        declaredUrls,
      );
      if (client === 'claude' && !approved) {
        dictSet(action, 'approvals', [name]);
      }
    } else {
      dictSet(action, 'action', 'reuse');
      (dictGet(action, 'diagnostics') as string[]).push(
        `existing registration ${pyStrRepr(name)} satisfies the service;` +
          ' left untouched',
      );
      (dictGet(action, 'prerequisites') as string[]).push(
        ...entryPrerequisites(service, existing as InspectEntry, machine, client),
      );
      if (client === 'claude' && !approved) {
        dictSet(action, 'action', 'approval-grant');
        dictSet(action, 'approvals', [name]);
        (dictGet(action, 'diagnostics') as string[]).push(
          `only the ${CLAUDE_SETTINGS} approval is missing`,
        );
      }
    }
    return action;
  }
  if (client === 'claude' && disabled.has(name)) {
    dictSet(action, 'action', 'conflict-needs-resolution');
    (dictGet(action, 'diagnostics') as string[]).push(
      `${CLAUDE_SETTINGS} records ${pyStrRepr(name)} in` +
        ' disabledMcpjsonServers; adding the entry would leave it' +
        ' rejected — explicit resolution required',
    );
    fillTranslation(
      action,
      service,
      client,
      machine,
      entry,
      resolved,
      sourceRaw,
      source,
      declaredUrls,
    );
  } else {
    const equivalentNames = new Set<string>();
    for (const inspect of allInspectEntries(entries, aux)) {
      if (matchesConnection(inspect, resolved)) equivalentNames.add(inspect.name);
    }
    const equivalents = pySortedStrings([...equivalentNames]);
    if (equivalents.length) {
      dictSet(action, 'action', 'conflict-needs-resolution');
      (dictGet(action, 'diagnostics') as string[]).push(
        `registration(s) ${equivalents.join(', ')} already satisfy` +
          ` this service; adding ${pyStrRepr(name)} would create a` +
          ' duplicate registration — explicit resolution required',
      );
      const matchingFiles = new Set<string>();
      for (const candidate of equivalents) {
        for (const inspect of inspectEntryVariants(entries, aux, candidate)) {
          for (const file of inspect.files ??
            (inspect.file === undefined ? [] : [inspect.file])) {
            matchingFiles.add(file);
          }
        }
        const files = aux.file_conflicts?.get(candidate);
        if (files !== undefined) {
          (dictGet(action, 'diagnostics') as string[]).push(
            `matching registration ${pyStrRepr(candidate)} is defined in ` +
              `OpenCode project files ${files.join(', ')}; the conflict needs ` +
              'explicit resolution',
          );
        }
      }
      if (
        client === 'opencode' &&
        [...matchingFiles].some((file) => file !== CLIENT_PATHS['opencode'])
      ) {
        const files = [...matchingFiles].join(', ');
        (dictGet(action, 'diagnostics') as string[]).push(
          dictGet(block, 'write_file') === null
            ? `the match is in ${files}; for this alternate OpenCode file the ` +
                `only working plan resolution is 'keep'; otherwise make a ` +
                `manual edit and a new plan — 'add', 'replace' and ` +
                `'reenable' make apply refuse everything`
            : `the match is in ${files}; any resolution other than 'keep' ` +
                'writes a second registration to opencode.json',
        );
      }
      fillTranslation(
        action,
        service,
        client,
        machine,
        entry,
        resolved,
        sourceRaw,
        source,
        declaredUrls,
      );
    } else {
      fillTranslation(
        action,
        service,
        client,
        machine,
        entry,
        resolved,
        sourceRaw,
        source,
        declaredUrls,
      );
      const manualTarget = opencodeManualPasteTarget(client, block, existing);
      if (dictGet(action, 'entry') === null) {
        dictSet(action, 'action', 'unsupported');
      } else if (manualTarget !== null) {
        manualizeOpenCodeAction(action, manualTarget);
      } else {
        dictSet(action, 'action', 'add');
      }
    }
  }
  if (
    client === 'claude' &&
    !approved &&
    dictGet(action, 'action') !== 'unsupported'
  ) {
    dictSet(action, 'approvals', [name]);
  }
  return action;
}


function canonicalEntryDigest(entry: unknown): string {
  return `sha256:${createHash('sha256').update(jsonDumpsSorted(entry), 'utf8').digest('hex')}`;
}

function readPersonalOwnership(root: string): Map<string, Dict> {
  const path = join(root, PERSONAL_OWNERSHIP);
  const out = new Map<string, Dict>();
  if (!isFile(path)) return out;
  let parsed: unknown;
  try {
    parsed = jsonLoads(readText(path));
  } catch {
    throw new ValueError(`${PERSONAL_OWNERSHIP} is not valid JSON; refusing personal MCP changes`);
  }
  if (
    !isDict(parsed) ||
    dictGet(parsed, 'version') !== 1n ||
    !isDict(dictGet(parsed, 'entries'))
  ) {
    throw new ValueError(`${PERSONAL_OWNERSHIP} is malformed; refusing personal MCP changes`);
  }
  for (const [key, entry] of dictItems(dictGet(parsed, 'entries') as Dict)) {
    if (
      !isDict(entry) ||
      typeof dictGet(entry, 'registration') !== 'string' ||
      typeof dictGet(entry, 'digest') !== 'string'
    ) {
      throw new ValueError(`${PERSONAL_OWNERSHIP} entry ${key} is malformed; refusing personal MCP changes`);
    }
    out.set(key, entry);
  }
  return out;
}

function personalOwnershipText(entries: Map<string, Dict>): string {
  const ordered = new Map<string, unknown>();
  for (const key of [...entries.keys()].sort()) ordered.set(key, entries.get(key));
  return `${jsonDumps(new Map<string, unknown>([
    ['version', 1],
    ['entries', ordered],
  ]))}
`;
}

function gitFileState(root: string, rel: string): Dict {
  const inGit = runGit(root, ['rev-parse', '--is-inside-work-tree']).status === 0;
  const tracked = inGit && runGit(root, ['ls-files', '--error-unmatch', '--', rel]).status === 0;
  const ignored = inGit && runGit(root, ['check-ignore', '-q', '--', rel]).status === 0;
  return new Map<string, unknown>([
    ['in_git', inGit],
    ['tracked', tracked],
    ['ignored', ignored],
  ]);
}

function personalGitFiles(action: Dict): string[] {
  const files = new Set<string>();
  const kind = dictGet(action, 'action');
  if (kind === 'add' || kind === 'conflict-needs-resolution') {
    files.add(dictGet(action, 'file') as string);
    files.add(PERSONAL_OWNERSHIP);
  }
  const approvals = dictGet(action, 'approvals') as string[];
  if (approvals.length > 0) files.add(CLAUDE_SETTINGS);
  return [...files].sort();
}

function personalGitDiagnostics(root: string, action: Dict): [Map<string, Dict>, string[]] {
  const states = new Map<string, Dict>();
  const diagnostics: string[] = [];
  for (const rel of personalGitFiles(action)) {
    const state = gitFileState(root, rel);
    states.set(rel, state);
    if (dictGet(state, 'in_git') !== true) {
      diagnostics.push(`${rel} is outside a git worktree; cannot verify the required git-ignore boundary for personal MCP entries`);
    } else if (dictGet(state, 'tracked') === true) {
      diagnostics.push(`${rel} is tracked; personal MCP entries are never written to tracked files`);
    } else if (dictGet(state, 'ignored') !== true) {
      diagnostics.push(`${rel} is inside git but not ignored; add it to .gitignore before applying personal MCP entries`);
    }
  }
  return [states, diagnostics];
}

function enforcePersonalGit(root: string, action: Dict): void {
  const [, diagnostics] = personalGitDiagnostics(root, action);
  if (diagnostics.length) {
    throw new ValueError(
      `stale plan: git ignore or tracking state for personal MCP files changed; rebuild the plan — no files written (${diagnostics.join('; ')})`,
    );
  }
}


function redactPersonalValue(
  value: unknown,
  serviceId: string,
  field?: string,
): unknown {
  if (typeof value === 'string') {
    // Structural values and client-native environment-variable references
    // are not private data. Keeping them visible makes the redacted manual
    // entry directly usable while endpoints and argv stay hidden.
    if (
      field === 'type' &&
      ['local', 'remote', 'http', 'stdio'].includes(value)
    ) {
      return value;
    }
    if (
      field === 'Authorization' &&
      /^Bearer\s+(?:\{env:[A-Za-z_][A-Za-z0-9_]*\}|\$\{[A-Za-z_][A-Za-z0-9_]*\})$/.test(value)
    ) {
      return value;
    }
    if (/^(?:\{env:[A-Za-z_][A-Za-z0-9_]*\}|\$\{[A-Za-z_][A-Za-z0-9_]*\})$/.test(value)) {
      return value;
    }
    return `<personal:${serviceId}:redacted>`;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactPersonalValue(item, serviceId));
  }
  if (isDict(value)) {
    const out = new Map<string, unknown>();
    for (const [key, item] of dictItems(value)) {
      out.set(key, redactPersonalValue(item, serviceId, key));
    }
    return out;
  }
  return value;
}

function materializePersonalPlan(
  plan: Dict,
  machineSelections: McpSelections | undefined,
  machine: Dict,
): Dict {
  const execution = structuredClone(plan) as Dict;
  for (const action of dictGet(execution, 'actions') as Dict[]) {
    if (dictGet(action, 'personal') !== true || !isDict(dictGet(action, 'entry'))) continue;
    const serviceId = dictGet(action, 'service') as string;
    const client = dictGet(action, 'client') as string;
    const selection = machineSelections?.personal[serviceId];
    if (selection === undefined) {
      throw new ValueError(
        `stale plan: machine-local personal selection ${pyStrRepr(serviceId)} is unavailable; rebuild the plan — no files written`,
      );
    }
    const service = augmentPersonalCommand(
      personalServiceDict(serviceId, selection),
      client,
      selection,
    );
    const resolved = resolvedConnection(service, machine, null);
    const [entry] = translate(
      service,
      client,
      machine,
      null,
      resolved,
      new Map<string, unknown>(),
      null,
    );
    if (
      !isDict(entry) ||
      canonicalEntryDigest(entry) !== dictGet(action, 'entry_digest')
    ) {
      throw new ValueError(
        `stale plan: machine-local personal selection ${pyStrRepr(serviceId)} changed since the plan was built; rebuild the plan — no files written`,
      );
    }
    dictSet(action, 'entry', entry);
  }
  return execution;
}

function finalizePersonalAction(
  root: string,
  action: Dict,
  service: Dict,
  client: string,
  machine: Dict,
  ownership: Map<string, Dict>,
): Dict {
  const serviceId = dictGet(service, 'id') as string;
  const name = dictGet(action, 'registration') as string;
  dictSet(action, 'layer', 'personal');
  dictSet(action, 'personal', true);
  const entry = dictGet(action, 'entry');
  if (isDict(entry)) dictSet(action, 'entry_digest', canonicalEntryDigest(entry));

  if (dictGet(action, 'action') === 'conflict-needs-resolution') {
    const key = `${client}/${serviceId}`;
    const recorded = ownership.get(key);
    const raw = rawSourceFields(
      root,
      new Map<string, unknown>([
        ['client', client],
        ['registration', name],
      ]),
      undefined,
      dictGet(action, 'file') as string,
    );
    const diagnostics = dictGet(action, 'diagnostics') as string[];
    const onlyMismatch = diagnostics.length === 1 && diagnostics[0].includes('points at a different endpoint or command');
    if (
      recorded !== undefined &&
      dictGet(recorded, 'digest') === canonicalEntryDigest(raw) &&
      onlyMismatch
    ) {
      dictSet(action, 'action', 'add');
      dictSet(action, 'personal_regenerate', true);
      diagnostics.push('recorded generated personal entry is stale and will be regenerated; no hand-edited entry is overwritten');
    } else {
      dictSet(action, 'action', 'unsupported');
      dictSet(action, 'entry', null);
      dictSet(action, 'approvals', []);
      diagnostics.push('same-name registration is not recorded as generated by this tool; preserving the hand-edited entry');
    }
  }

  if (
    dictGet(action, 'action') === 'add' ||
    isDict(dictGet(action, 'manual'))
  ) {
    const connection = dictGet(service, 'connection') as Dict;
    if (dictGet(connection, 'type') === 'stdio') {
      const command = dictGet(connection, 'command') as string[];
      if (command.length > 0 && missingExecutable(command, machine)) {
        dictSet(action, 'action', 'unsupported');
        dictSet(action, 'entry', null);
        dictSet(action, 'approvals', []);
        dictSet(action, 'manual', null);
        (dictGet(action, 'diagnostics') as string[]).push(
          'missing-executable: personal stdio executable does not resolve on this machine',
        );
      }
    }
  }

  const [states, gitDiagnostics] = personalGitDiagnostics(root, action);
  if (gitDiagnostics.length) {
    dictSet(action, 'action', 'unsupported');
    dictSet(action, 'entry', null);
    dictSet(action, 'approvals', []);
    (dictGet(action, 'diagnostics') as string[]).push(...gitDiagnostics);
  }
  const git = new Map<string, unknown>();
  for (const [rel, state] of states) git.set(rel, state);
  dictSet(action, 'git', git);
  const connection = dictGet(service, 'connection') as Dict;
  if (dictGet(connection, 'type') === 'stdio') {
    const command = dictGet(connection, 'command') as string[];
    for (const field of ['diagnostics', 'prerequisites', 'limitations']) {
      const messages = dictGet(action, field) as string[] | undefined;
      if (!Array.isArray(messages)) continue;
      for (const token of command) {
        if (token.length === 0) continue;
        for (const [index, message] of messages.entries()) {
          messages[index] = message.split(token).join(`<personal:${serviceId}:redacted>`);
        }
      }
    }
  }
  if (isDict(dictGet(action, 'entry'))) {
    dictSet(action, 'entry', redactPersonalValue(dictGet(action, 'entry'), serviceId));
  }
  return action;
}

/** Destination files the action may write under any resolution. */
function actionFiles(action: Dict): string[] {
  // Python returns a `set` here, so `plan["files"]` order follows CPython
  // hash order — nondeterministic across hash seeds. Every set this
  // function produces has at most two elements, and always the same
  // pair, so the order is stable under the harness's pinned
  // PYTHONHASHSEED=0: '.claude/settings.local.json' sorts into the
  // lower hash slot than '.mcp.json', so Claude's two-file set yields
  // settings first. Emitting that seeded order keeps plan bytes
  // identical to Python's rather than collapsing to insertion order.
  const files: string[] = [];
  const kind = dictGet(action, 'action');
  const claude =
    dictGet(action, 'client') === 'claude' &&
    (kind === 'add' ||
      kind === 'approval-grant' ||
      kind === 'conflict-needs-resolution');
  if (claude) files.push(CLAUDE_SETTINGS);
  if (kind === 'add' || kind === 'conflict-needs-resolution') {
    files.push(dictGet(action, 'file') as string);
    if (dictGet(action, 'personal') === true) files.push(PERSONAL_OWNERSHIP);
  }
  return files;
}

function fileDigest(root: string, rel: string): Dict {
  if ((OPENCODE_PROJECT_PATHS as readonly string[]).includes(rel)) {
    const state = inspectOpenCodePath(root, rel);
    return new Map<string, unknown>([
      [
        'digest',
        state.bytes === null
          ? null
          : `sha256:${createHash('sha256').update(state.bytes).digest('hex')}`,
      ],
      ['present', state.present],
    ]);
  }
  const boundary = inspectDestination(root, rel, { inGitRepo: false });
  const path = join(root, rel);
  if (
    dictGet(boundary, 'inside_checkout') !== true ||
    dictGet(boundary, 'symlink_loop') === true ||
    !isFile(path)
  ) {
    return new Map<string, unknown>([
      ['digest', null],
      ['present', false],
    ]);
  }
  return new Map<string, unknown>([
    [
      'digest',
      `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`,
    ],
    ['present', true],
  ]);
}

/** Two selected services claiming one (client, name) is a conflict. */
function flagDuplicateRegistrations(plan: Dict): void {
  const seen = new Map<string, Dict>();
  for (const action of dictGet(plan, 'actions') as Dict[]) {
    const key = `${dictGet(action, 'client')}\0${dictGet(action, 'registration')}`;
    const other = seen.get(key);
    if (other === undefined) {
      seen.set(key, action);
      continue;
    }
    for (const candidate of [other, action]) {
      dictSet(candidate, 'action', 'conflict-needs-resolution');
      dictSet(candidate, 'manual', null);
      dictSet(
        candidate,
        'diagnostics',
        (dictGet(candidate, 'diagnostics') as string[]).filter(
          (diagnostic) => !diagnostic.startsWith('manual OpenCode edit required:'),
        ),
      );
      (dictGet(candidate, 'diagnostics') as string[]).push(
        `registration ${pyStrRepr(dictGet(action, 'registration') as string)}` +
          ' is claimed by both selected' +
          ` services ${pyStrRepr(dictGet(other, 'service') as string)} and` +
          ` ${pyStrRepr(dictGet(action, 'service') as string)}; record an` +
          ' explicit resolution',
      );
    }
  }
}

function appendDiagnostic(target: Dict, message: string): void {
  const diagnostics = dictGet(target, 'diagnostics') as string[];
  if (!diagnostics.includes(message)) diagnostics.push(message);
}

function actionTrustState(action: Dict): string {
  return (dictGet(action, 'approvals') as string[]).length
    ? 'planned'
    : 'unverified';
}

function refreshActionStates(action: Dict): void {
  const states = dictGet(action, 'states');
  if (!isDict(states)) return;
  dictSet(states, 'registration', dictGet(action, 'action'));
  dictSet(states, 'trust_or_approval', actionTrustState(action));
  dictSet(states, 'live_project_access', 'unverified');
}

function rememberDestination(plan: Dict, rel: string, destination: Dict): void {
  const destinations = dictGet(plan, 'destinations') as Map<string, unknown>;
  const previous = destinations.get(rel);
  if (
    previous === undefined ||
    (isDict(previous) && dictGet(previous, 'allowed') === true) ||
    dictGet(destination, 'allowed') === false
  ) {
    destinations.set(rel, destination);
  }
}

function evaluatePlanExternalProposals(
  resolvedRoot: string,
  external: unknown,
  home: string | undefined,
  plan: Dict,
): void {
  if (external === undefined) return;
  if (!Array.isArray(external)) {
    throw new ValueError(
      'external proposals input must be a JSON list of proposal objects',
    );
  }
  const evaluated: Dict[] = [];
  for (let idx = 0; idx < external.length; idx += 1) {
    const raw = external[idx];
    if (!isDict(raw)) {
      throw new ValueError(
        `external proposal at index ${idx} must be a JSON object`,
      );
    }
    const client = dictGet(raw, 'client');
    const service = dictGet(raw, 'service');
    const destination = dictGet(raw, 'destination');
    if (
      typeof client !== 'string' ||
      !client ||
      typeof service !== 'string' ||
      !service ||
      typeof destination !== 'string' ||
      !destination
    ) {
      throw new ValueError(
        `external proposal at index ${idx} must include non-empty string 'client', 'service', and 'destination'`,
      );
    }
    const scopeLabel = dictGet(raw, 'scope_label');
    const verifiedEvidence = dictGet(raw, 'verified_evidence');
    const machineLocal = dictGet(raw, 'machine_local');
    const redactedSummary = dictGet(raw, 'redacted_summary');
    if (
      (scopeLabel !== undefined && scopeLabel !== null && typeof scopeLabel !== 'string') ||
      (verifiedEvidence !== undefined &&
        verifiedEvidence !== null &&
        typeof verifiedEvidence !== 'string') ||
      (machineLocal !== undefined &&
        machineLocal !== null &&
        typeof machineLocal !== 'boolean') ||
      (redactedSummary !== undefined &&
        redactedSummary !== null &&
        typeof redactedSummary !== 'string')
    ) {
      throw new ValueError(
        `external proposal at index ${idx} has invalid optional field types`,
      );
    }
    const verdict = evaluateExternalProposal(
      resolvedRoot,
      {
        client,
        service,
        destination,
        scope_label: typeof scopeLabel === 'string' ? scopeLabel : undefined,
        verified_evidence:
          typeof verifiedEvidence === 'string' ? verifiedEvidence : undefined,
        machine_local:
          typeof machineLocal === 'boolean' ? machineLocal : undefined,
        redacted_summary:
          typeof redactedSummary === 'string' ? redactedSummary : undefined,
      },
      { home },
    );
    const destInfo = dictGet(verdict, 'destination');
    if (isDict(destInfo)) {
      const resolvedRel = dictGet(destInfo, 'resolved');
      const key =
        typeof resolvedRel === 'string' && resolvedRel ? resolvedRel : destination;
      rememberDestination(plan, key, destInfo);
    }
    if (dictGet(verdict, 'allowed') !== true) {
      const reason = dictGet(verdict, 'reason');
      if (typeof reason === 'string' && reason) {
        appendDiagnostic(plan, reason);
      }
    }
    evaluated.push(verdict);
  }
  dictSet(plan, 'external_proposals', evaluated);
}

/**
 * Redacted, data-only plan for aligning the selected services.
 *
 * `selections` names the services the owner chose to configure: a
 * sequence of service ids, or a mapping `service_id -> spec` where the
 * spec may list `clients` and one `source`
 * (`{"client": ..., "registration": ...}`) selecting an existing
 * registration as the connection definition. The destination registration
 * name is the confirmed `mapping` name, falling back to the service id.
 *
 * The caller reviews the plan, records a `resolution`
 * (`{"kind": "keep"|"reenable"|"replace"|"add"}`) on every action marked
 * `conflict-needs-resolution`, and sets `plan["confirmed"] = true`
 * after owner go-ahead. Only then will `apply` write. Reads only; writes
 * nothing.
 */
export function buildPlan(
  root: string,
  mapping: unknown,
  selections: unknown,
  options: {
    machine?: Dict;
    clients?: readonly string[] | 'auto';
    harnessDetection?: HarnessDetectionReport;
    detectOptions?: Omit<DetectHarnessesOptions, 'root'>;
    machineSelections?: McpSelections;
    external?: unknown[];
    home?: string;
    t3State?: unknown;
    t3Inventory?: unknown;
    t3Scope?: 'project' | 'environment';
  } = {},
): Dict {
  const resolvedRoot = resolvePath(root);
  const machine = isDict(options.machine)
    ? (dictCopy(options.machine) as Dict)
    : (new Map<string, unknown>() as Dict);
  const checkedMapping = checkMapping(mapping ?? new Map<string, unknown>());
  const selection = resolveHarnessSelection(resolvedRoot, {
    clients: options.clients,
    harnessDetection: options.harnessDetection,
    detectOptions: options.detectOptions,
  });
  const clients = selection.selectedClients;
  if (clients.includes('t3')) {
    if (options.external !== undefined) {
      throw new ValueError(
        'outside-helper checkout proposals cannot enter an agent-led T3 plan',
      );
    }
    return buildT3Plan(resolvedRoot, checkedMapping, selections, {
      machine,
      state: options.t3State,
      inventory: options.t3Inventory,
      machineSelections: options.machineSelections,
      scope: options.t3Scope,
    });
  }
  let inGitRepo = false;
  try {
    inGitRepo =
      runGit(resolvedRoot, ['rev-parse', '--is-inside-work-tree']).status === 0;
  } catch {
    inGitRepo = false;
  }
  const selected = selectionsOf(selections, clients);
  const parsed = new Map<string, ParsedClient>();
  for (const client of clients) {
    parsed.set(client, parseClient(resolvedRoot, client, machine));
  }
  const [manifestInfo, services] = manifestOf(resolvedRoot);
  const declaredUrls = declaredManifestUrls(services);
  const byId = new Map<string, Dict>();
  for (const service of services) {
    byId.set(dictGet(service, 'id') as string, service);
  }
  const plan: Dict = new Map<string, unknown>([
    ['kind', PLAN_KIND],
    ['version', PLAN_VERSION],
    ['root', resolvedRoot],
    ['environment', dictGetOr(machine, 'name', null) ?? 'this machine'],
    ['confirmed', false],
    ['selections', pySortedStrings(selected.keys())],
    ['clients', [...clients]],
    ['manifest', manifestInfo],
    ['files', new Map<string, unknown>()],
    ['destinations', new Map<string, unknown>()],
    ['external_proposals', [] as Dict[]],
    ['actions', [] as Dict[]],
    ['diagnostics', [] as string[]],
    ['prerequisites', clients.includes('codex') ? [CODEX_TRUST_NOTE] : []],
  ]);
  const ownership = readPersonalOwnership(resolvedRoot);
  const personalSelected = new Map(
    Object.entries(options.machineSelections?.personal ?? {}),
  );
  for (const client of clients) {
    const [block] = parsed.get(client) as ParsedClient;
    for (const diagnostic of dictGet(block, 'diagnostics') as string[]) {
      if (diagnostic.endsWith(EMPTY_CLIENT_CONFIG_DIAGNOSTIC)) {
        appendDiagnostic(plan, diagnostic);
      }
    }
    const rels =
      client === 'opencode'
        ? OPENCODE_PROJECT_PATHS
        : [CLIENT_PATHS[client]];
    for (const rel of rels) {
      rememberDestination(
        plan,
        rel,
        inspectDestination(resolvedRoot, rel, { inGitRepo }),
      );
    }
  }
  if (clients.includes('claude')) {
    rememberDestination(
      plan,
      CLAUDE_SETTINGS,
      inspectDestination(resolvedRoot, CLAUDE_SETTINGS, { inGitRepo }),
    );
  }
  evaluatePlanExternalProposals(resolvedRoot, options.external, options.home, plan);
  if (dictGet(manifestInfo, 'present') !== true && personalSelected.size === 0) {
    (dictGet(plan, 'diagnostics') as string[]).push(
      'no readable .agents/mcp-requirements.json; selections cannot be' +
        ' planned without a manifest',
    );
  } else {
    for (const sid of pySortedStrings(selected.keys())) {
      let service = byId.get(sid);
      const personalSpec = personalSelected.get(sid);
      const isPersonal = service === undefined && personalSpec !== undefined;
      if (isPersonal) service = personalServiceDict(sid, personalSpec);
      if (service === undefined) {
        (dictGet(plan, 'diagnostics') as string[]).push(
          `selected service ${pyStrRepr(sid)} is not declared in` +
            ' .agents/mcp-requirements.json or machine-local personal selections; nothing planned for it',
        );
        continue;
      }
      if (!isPersonal && personalSpec !== undefined) {
        (dictGet(plan, 'diagnostics') as string[]).push(
          `machine-local personal service ${pyStrRepr(sid)} collides with a declared manifest service; the manifest service is used`,
        );
      }
      const spec = selected.get(sid) as {
        clients: string[];
        source: Dict | null;
      };
      const specClients = isPersonal
        ? spec.clients.filter((client) => (personalSpec.clients as Record<string, PersonalClientSelection | undefined>)[client] !== undefined)
        : spec.clients;
      const serviceMachine = isPersonal ? personalMachine(resolvedRoot, personalSpec, machine) : machine;
      const [entry, sourceDiags] = sourceEntry(parsed, spec.source);
      const sourceRaw = spec.source !== null && entry === null
        ? new Map<string, unknown>()
        : rawSourceFields(resolvedRoot, spec.source, entry);
      for (const client of specClients) {
        const effectiveService = isPersonal
          ? augmentPersonalCommand(service, client, personalSpec)
          : service;
        const resolved = resolvedConnection(effectiveService, serviceMachine, entry);
        const [block, entries, aux] = parsed.get(client) as ParsedClient;
        let action = planAction(
          effectiveService,
          client,
          block,
          entries,
          aux,
          serviceMachine,
          checkedMapping,
          entry,
          resolved,
          sourceDiags,
          sourceRaw,
          spec.source,
          declaredUrls,
        );
        if (isPersonal) {
          action = finalizePersonalAction(
            resolvedRoot,
            action,
            effectiveService,
            client,
            serviceMachine,
            ownership,
          );
        }
        if (client === 'claude' && dictGet(action, 'action') !== 'unsupported') {
          const name = dictGet(action, 'registration') as string;
          const planned = (dictGet(action, 'approvals') as string[]).length > 0;
          const approvals = dictGetOr(block, 'approvals', null);
          const rejected =
            isDict(approvals) &&
            pyContains(dictGetOr(approvals, 'disabled', []), name);
          if (planned || (!rejected && claudeBlockApproves(block, name))) {
            appendDiagnostic(
              action,
              `${planned ? 'planned' : 'recorded'} server approval counts once` +
                ' the workspace is trusted',
            );
          }
        }
        const machineLocal = dictGet(action, 'machine_local') === true;
        const destination = inspectDestination(
          resolvedRoot,
          dictGet(action, 'file') as string,
          { machineLocal, inGitRepo },
        );
        dictSet(action, 'destination', destination);
        rememberDestination(
          plan,
          dictGet(action, 'file') as string,
          destination,
        );
        if (client === 'opencode' && isDict(dictGet(action, 'manual'))) {
          completeOpenCodeManual(action, entries, aux, destination);
        }
        const outside =
          dictGet(destination, 'inside_checkout') !== true ||
          dictGet(destination, 'symlink_loop') === true;
        if (outside) {
          const message =
            (dictGet(destination, 'reason') as string | null) ??
            `destination ${dictGet(action, 'file')} resolves outside the project root`;
          appendDiagnostic(action, message);
          appendDiagnostic(plan, message);
        } else if (machineLocal && inGitRepo) {
          const gitStatus = dictGet(destination, 'git_status');
          const ignoreSource = dictGet(destination, 'ignore_source');
          const ignoreSourceTracked = dictGet(destination, 'ignore_source_tracked');
          if (dictGet(destination, 'allowed') !== true) {
            const message =
              (dictGet(destination, 'reason') as string | null) ??
              `destination ${dictGet(action, 'file')} cannot carry machine-local values`;
            appendDiagnostic(action, message);
            appendDiagnostic(plan, message);
          } else if (gitStatus === 'ignored' && ignoreSourceTracked === false) {
            appendDiagnostic(
              action,
              `destination ${dictGet(action, 'file')} is ignored by untracked ` +
                `${ignoreSource}; commit ${ignoreSource} so fresh checkouts ` +
                'inherit the ignore rule',
            );
          }
        } else if (
          !machineLocal &&
          inGitRepo &&
          isDict(dictGet(action, 'source_ref'))
        ) {
          const gitStatus = dictGet(destination, 'git_status');
          if (gitStatus === 'tracked' || gitStatus === 'untracked') {
            appendDiagnostic(
              action,
              `destination ${dictGet(action, 'file')} is ${
                gitStatus === 'tracked' ? 'tracked by Git' : 'not git-ignored'
              }; review the hidden source registration before applying so private arguments are not committed`,
            );
          }
        }
        refreshActionStates(action);
        (dictGet(plan, 'actions') as Dict[]).push(action);
        const files = dictGet(plan, 'files') as Map<string, unknown>;
        const digestFiles = new Set(actionFiles(action));
        if (
          client === 'opencode' &&
          (dictGet(action, 'action') === 'add' ||
            dictGet(action, 'action') === 'conflict-needs-resolution')
        ) {
          for (const rel of OPENCODE_PROJECT_PATHS) digestFiles.add(rel);
        }
        const sourceRef = dictGet(action, 'source_ref');
        if (isDict(sourceRef)) {
          digestFiles.add(
            (dictGet(sourceRef, 'file') as string | undefined) ??
              CLIENT_PATHS[dictGet(sourceRef, 'client') as string],
          );
        }
        if (outside) digestFiles.add(dictGet(action, 'file') as string);
        if (client === 'claude') {
          const settingsDestination = inspectDestination(
            resolvedRoot,
            CLAUDE_SETTINGS,
            { inGitRepo },
          );
          rememberDestination(plan, CLAUDE_SETTINGS, settingsDestination);
          if (
            dictGet(settingsDestination, 'inside_checkout') !== true ||
            dictGet(settingsDestination, 'symlink_loop') === true
          ) {
            digestFiles.add(CLAUDE_SETTINGS);
            const message =
              (dictGet(settingsDestination, 'reason') as string | null) ??
              `destination ${CLAUDE_SETTINGS} resolves outside the project root`;
            appendDiagnostic(action, message);
            appendDiagnostic(plan, message);
          }
        }
        for (const rel of digestFiles) {
          if (!files.has(rel)) files.set(rel, fileDigest(resolvedRoot, rel));
        }
      }
    }
    const personalT3 = personalT3Report(options.machineSelections, selected.keys());
    if ((dictGet(personalT3, 'entries') as unknown[]).length > 0) {
      dictSet(plan, 't3_personal', personalT3);
    }
    flagDuplicateRegistrations(plan);
    for (const action of dictGet(plan, 'actions') as Dict[]) {
      if (
        dictGet(action, 'client') === 'opencode' &&
        dictGet(action, 'action') === 'conflict-needs-resolution'
      ) {
        const files = dictGet(plan, 'files') as Map<string, unknown>;
        for (const rel of OPENCODE_PROJECT_PATHS) {
          if (!files.has(rel)) files.set(rel, fileDigest(resolvedRoot, rel));
        }
      }
      refreshActionStates(action);
    }
  }
  const servicesByClient = new Map<string, Dict[]>();
  for (const client of clients) {
    servicesByClient.set(client, []);
  }
  for (const act of dictGet(plan, 'actions') as Dict[]) {
    const client = dictGet(act, 'client') as string;
    const serviceId = dictGet(act, 'service') as string;
    const parsedClient = parsed.get(client);
    if (parsedClient === undefined) continue;
    const [block] = parsedClient;
    servicesByClient
      .get(client)
      ?.push(harnessServiceEntry(serviceId, planServiceRegistered(act, block)));
  }
  dictSet(plan, 'harnesses', buildHarnessesReport(selection, servicesByClient));
  return plan;
}

// --- Owner-selected Antigravity worktree setup ---------------------------------

function regularProjectFile(root: string, path: string): boolean {
  const parent = dirname(path);
  if (parent !== '.') {
    const directory = lstatSync(join(root, parent), { throwIfNoEntry: false });
    if (directory && !directory.isDirectory()) {
      throw new ValueError(`Expected a regular project directory at ${parent}`);
    }
  }
  const file = lstatSync(join(root, path), { throwIfNoEntry: false });
  if (file && !file.isFile()) {
    throw new ValueError(`Expected a regular project file at ${path}`);
  }
  return file !== undefined;
}

function antigravitySourceEndpoint(root: string, id: string, source: unknown): string {
  const client = isDict(source) ? dictGet(source, 'client') : null;
  const name = isDict(source) ? dictGet(source, 'registration') : null;
  if (
    !isDict(source) ||
    dictKeys(source).length !== 2 ||
    (client !== 'claude' && client !== 'opencode') ||
    typeof name !== 'string' ||
    registrationNameProblem(name) !== null
  ) {
    throw new ValueError(`Invalid Antigravity source selection for ${id}`);
  }
  const parsed = parseClient(root, client);
  const [entry, problems] = sourceEntry(new Map([[client, parsed]]), source);
  const path = entry?.file ?? CLIENT_PATHS[client];
  if (
    (client !== 'opencode' && !regularProjectFile(root, path)) ||
    (client === 'opencode' && dictGet(parsed[0], 'present') !== true)
  ) {
    throw new ValueError(`Missing Antigravity source for ${id} in ${path}`);
  }
  const raw = entry === null
    ? new Map<string, unknown>()
    : rawSourceFields(root, source, entry);
  const url = dictGet(raw, 'url');
  // Accept the plain project Streamable HTTP shapes used by the connection
  // renderer. Credential and unknown fields stay manual.
  const keys = client === 'claude' ? ['type', 'url'] : ['type', 'url', 'oauth', 'enabled'];
  if (
    problems.length > 0 ||
    entry?.transport !== 'remote' ||
    entry.enabled === false ||
    parsed[2].shadowed?.has(name) ||
    dictKeys(raw).some((key) => !keys.includes(key)) ||
    dictGet(raw, 'type') !== (client === 'claude' ? 'http' : 'remote') ||
    typeof url !== 'string' ||
    url !== entry.url ||
    (client === 'opencode' && (
      dictGet(raw, 'oauth') !== false || dictGetOr(raw, 'enabled', true) !== true
    ))
  ) {
    throw new ValueError(
      `Antigravity source for ${id} must be an enabled no-auth Streamable HTTP registration`,
    );
  }
  return url;
}

/** Build the complete create-only output, or return null when no write is needed. */
export function antigravityWorktreeConfig(root: string): string | null {
  if (!isDir(root)) throw new ValueError('Antigravity setup requires a project directory');
  if (!regularProjectFile(root, ANTIGRAVITY_SETUP)) return null;
  let policy: unknown;
  try {
    policy = jsonLoads(readText(join(root, ANTIGRAVITY_SETUP)));
  } catch {
    throw new ValueError(`Cannot read ${ANTIGRAVITY_SETUP} as JSON`);
  }
  const selected = isDict(policy) ? dictGet(policy, 'services') : null;
  if (
    !isDict(policy) ||
    dictKeys(policy).length !== 2 ||
    dictGet(policy, 'version') !== 1n ||
    !isDict(selected) ||
    dictKeys(selected).length === 0
  ) {
    throw new ValueError(
      `Expected version 1 and a nonempty services object in ${ANTIGRAVITY_SETUP}`,
    );
  }

  const target = CLIENT_PATHS.antigravity;
  const targetExists = regularProjectFile(root, target);
  regularProjectFile(root, mcpRequirements.MANIFEST);
  const [, services] = manifestOf(root);
  const byId = new Map(services.map((service) => [dictGet(service, 'id'), service]));
  const mapping = new Map<string, unknown>();
  const endpoints = new Map<string, string>();
  const localRefs = new Map<string, { endpoint: string }>();
  for (const [id, spec] of dictItems(selected)) {
    const service = byId.get(id);
    if (!service) {
      throw new ValueError('Every Antigravity setup selection must name a service in a valid MCP requirements manifest');
    }
    const name = isDict(spec) ? dictGet(spec, 'registration') : null;
    if (
      !isDict(spec) ||
      registrationNameProblem(name) !== null ||
      dictKeys(spec).some((key) => key !== 'registration' && key !== 'source')
    ) {
      throw new ValueError(`Invalid Antigravity setup selection for ${id}`);
    }
    const connection = dictGet(service, 'connection');
    if (
      !isDict(connection) ||
      dictGet(connection, 'type') !== 'remote' ||
      dictHas(connection, 'auth') ||
      antigravityRemoteAuthUnsupported(service)
    ) {
      throw new ValueError(`Antigravity setup for ${id} requires a no-auth remote service`);
    }

    const url = dictGet(connection, 'url');
    const source = dictGet(spec, 'source');
    let endpoint: string;
    if (source === undefined) {
      if (typeof url !== 'string') {
        throw new ValueError(`Antigravity setup for ${id} requires a project source for its local connection`);
      }
      endpoint = url;
    } else {
      const ref = dictGet(connection, 'local_config_ref');
      if (typeof ref !== 'string') {
        throw new ValueError(`Antigravity setup for ${id} must use its portable manifest URL`);
      }
      endpoint = antigravitySourceEndpoint(root, id, source);
      const previous = localRefs.get(ref);
      if (previous && previous.endpoint !== endpoint) {
        throw new ValueError(`Conflicting Antigravity sources for ${id}`);
      }
      localRefs.set(ref, { endpoint });
    }
    if ([...endpoints.values()].some((url) => equivalentUrl(url, endpoint))) {
      throw new ValueError(`Antigravity setup for ${id} duplicates another selected endpoint`);
    }
    endpoints.set(id, endpoint);
    mapping.set(id, { antigravity: name });
  }

  const plan = buildPlan(root, mapping, [...mapping.keys()], {
    clients: ['antigravity'],
    machine: { local_config_refs: localRefs },
  });
  const actions = dictGet(plan, 'actions') as Dict[];
  if (actions.length !== mapping.size) {
    throw new ValueError('MCP requirements changed during Antigravity setup; retry after review');
  }
  const servers = new Map<string, unknown>();
  for (const action of actions) {
    const kind = dictGet(action, 'action');
    const id = dictGet(action, 'service');
    if (kind === 'reuse') {
      if (!targetExists) {
        throw new ValueError('Antigravity destination appeared during setup; retry after review');
      }
      continue;
    }
    if (kind !== 'add') {
      throw new ValueError(`Antigravity setup for ${id}: ${kind}; inspect with mcp_configure and resolve explicitly`);
    }
    if (targetExists) {
      throw new ValueError(`Antigravity registration for ${id} is missing; existing ${target} is preserved. Use a reviewed mcp_configure plan to add it`);
    }
    const entry = dictGet(action, 'entry');
    if (
      !isDict(entry) ||
      typeof dictGet(entry, 'serverUrl') !== 'string' ||
      (dictGet(action, 'prerequisites') as string[]).length > 0
    ) {
      throw new ValueError(`Antigravity setup for ${id} requires a resolved no-auth endpoint`);
    }
    let outputEntry = entry;
    const localRef = dictGet(action, 'local_config_ref');
    if (typeof localRef === 'string') {
      if (dictGet(entry, 'serverUrl') !== localConfigRefPlaceholder(localRef)) {
        throw new ValueError(`Antigravity setup for ${id} requires a redacted local_config_ref endpoint`);
      }
      outputEntry = pyDeepCopy(entry) as Dict;
      dictSet(outputEntry, 'serverUrl', endpoints.get(id as string) as string);
    } else if (dictGet(entry, 'serverUrl') !== endpoints.get(id as string)) {
      throw new ValueError(`Antigravity setup for ${id} requires a resolved no-auth endpoint`);
    }
    servers.set(dictGet(action, 'registration') as string, outputEntry);
  }
  return servers.size === 0 ? null : `${jsonDumps({ mcpServers: servers })}\n`;
}

// --- Apply --------------------------------------------------------------------

function malformed(why: string): ValueError {
  return new ValueError(
    `malformed plan: ${why}; refusing — no files` + ' written',
  );
}

function escapesCheckoutLexically(rel: string): boolean {
  if (isAbsolute(rel) || rel === '~' || rel.startsWith('~/')) return true;
  const clean = normalize(rel);
  return clean === '..' || clean.startsWith(`..${sep}`) || clean.endsWith('.claude.json');
}

function outsideCheckoutPlanError(rel: string, claudeScope?: string): ValueError {
  if (claudeScope === 'local' || claudeScope === 'user' || rel.endsWith('.claude.json')) {
    return new ValueError(
      `destination ${rel} is outside the checkout: Claude '${claudeScope ?? 'local'}' ` +
        'scope writes to ~/.claude.json, not the checkout; project registration ' +
        "must use '.mcp.json'; refusing — no files written",
    );
  }
  return new ValueError(
    `destination ${rel} is outside the checkout; refusing — no files written`,
  );
}

function validateLocalConfigRef(action: Dict): void {
  const ref = dictGet(action, 'local_config_ref');
  const hasRef =
    dictHas(action, 'local_config_ref') && ref !== null && ref !== undefined;
  if (hasRef && (typeof ref !== 'string' || ref.length === 0)) {
    throw malformed("'local_config_ref' must be a non-empty string");
  }
  const entry = dictGet(action, 'entry');
  if (!isDict(entry)) return;
  if (hasRef && typeof ref === 'string') {
    const expectedField = endpointField(dictGet(action, 'client') as string);
    if (typeof dictGet(entry, expectedField) !== 'string') {
      throw malformed(
        `entry for local_config_ref ${pyStrRepr(ref)} is missing ${expectedField}`,
      );
    }
  }
  for (const field of ['url', 'serverUrl']) {
    const value = dictGet(entry, field);
    if (typeof value !== 'string') continue;
    const carriesPlaceholder = value.includes(LOCAL_CONFIG_REF_PREFIX);
    if (hasRef && typeof ref === 'string') {
      if (value !== localConfigRefPlaceholder(ref)) {
        throw malformed(
          `${field} for local_config_ref ${pyStrRepr(ref)} must be its redacted placeholder`,
        );
      }
    } else if (carriesPlaceholder) {
      throw malformed(
        `${field} carries a local_config_ref placeholder without a matching action local_config_ref`,
      );
    }
  }
}

const EXTERNAL_PROPOSAL_STATUSES = new Set([
  'proposed',
  'unverified',
  'rejected-outside-checkout',
  'rejected-git-boundary',
  'use-helper',
]);

function validateCommandRef(action: Dict): void {
  const ref = dictGet(action, 'command_ref');
  const hasRef =
    dictHas(action, 'command_ref') && ref !== null && ref !== undefined;
  if (hasRef && (typeof ref !== 'string' || ref.length === 0)) {
    throw malformed("'command_ref' must be a non-empty string");
  }
  const entry = dictGet(action, 'entry');
  if (!isDict(entry)) return;
  const client = dictGet(action, 'client');
  const command = dictGet(entry, 'command');
  const args = dictGet(entry, 'args');
  if (hasRef && typeof ref === 'string') {
    const placeholder = commandRefPlaceholder(ref);
    if (client === 'opencode') {
      if (
        !Array.isArray(command) ||
        command.length !== 1 ||
        command[0] !== placeholder
      ) {
        throw malformed(
          `command for command_ref ${pyStrRepr(ref)} must be its redacted placeholder`,
        );
      }
    } else if (command !== placeholder || dictHas(entry, 'args')) {
      throw malformed(
        `command for command_ref ${pyStrRepr(ref)} must be its redacted placeholder without args`,
      );
    }
    return;
  }
  const commandParts = Array.isArray(command)
    ? command
    : typeof command === 'string'
      ? [command]
      : [];
  const argParts = Array.isArray(args) ? args : [];
  for (const part of [...commandParts, ...argParts]) {
    if (typeof part === 'string' && part.includes(COMMAND_REF_PREFIX)) {
      throw malformed(
        'command carries a command_ref placeholder without a matching action command_ref',
      );
    }
  }
}

function sourceRefPlaceholderOccurrences(value: unknown): number {
  if (typeof value === 'string') {
    return value.split(SOURCE_REF_PREFIX).length - 1;
  }
  if (Array.isArray(value)) {
    return value.reduce(
      (count, item) => count + sourceRefPlaceholderOccurrences(item),
      0,
    );
  }
  if (isDict(value)) {
    let count = 0;
    for (const [key, item] of dictItems(value)) {
      count += sourceRefPlaceholderOccurrences(key);
      count += sourceRefPlaceholderOccurrences(item);
    }
    return count;
  }
  return 0;
}

function validateSourceRef(action: Dict, files: Dict): void {
  const ref = dictGet(action, 'source_ref');
  const hasRef =
    dictHas(action, 'source_ref') && ref !== null && ref !== undefined;
  const entry = dictGet(action, 'entry');
  if (!hasRef) {
    if (isDict(entry) && sourceRefPlaceholderOccurrences(entry) > 0) {
      throw malformed(
        'entry carries a source_ref placeholder without a matching action source_ref',
      );
    }
    return;
  }
  const refKeys = isDict(ref) ? pySortedStrings(dictKeys(ref)) : [];
  const shape = refKeys.join('|');
  if (
    !isDict(ref) ||
    (shape !== 'client|registration' && shape !== 'client|file|registration')
  ) {
    throw malformed("'source_ref' must be {client, registration} with optional file");
  }
  const srcClient = dictGet(ref, 'client');
  const srcRegistration = dictGet(ref, 'registration');
  if (
    typeof srcClient !== 'string' ||
    !Object.hasOwn(CLIENT_PATHS, srcClient)
  ) {
    throw malformed("'source_ref' names an unknown client");
  }
  if (
    typeof srcRegistration !== 'string' ||
    registrationNameProblem(srcRegistration) !== null
  ) {
    throw malformed("'source_ref' names an invalid registration");
  }
  const explicitFile = dictGet(ref, 'file');
  const sourceFile =
    explicitFile === undefined ? CLIENT_PATHS[srcClient] : explicitFile;
  if (typeof sourceFile !== 'string') {
    throw malformed("'source_ref' file must be a string");
  }
  if (srcClient !== 'opencode' && explicitFile !== undefined) {
    throw malformed(
      `source_ref file ${pyStrRepr(sourceFile)} is not a project file for ${srcClient}`,
    );
  }
  if (
    srcClient === 'opencode' &&
    !(OPENCODE_PROJECT_PATHS as readonly string[]).includes(sourceFile)
  ) {
    throw malformed(
      `source_ref file ${pyStrRepr(sourceFile)} is not a project file for ${srcClient}`,
    );
  }
  if (!dictHas(files, sourceFile)) {
    throw malformed(
      `no source digest recorded for ${pyStrRepr(sourceFile)}`,
    );
  }
  if (!isDict(entry)) return;
  const client = dictGet(action, 'client') as string;
  const placeholder = sourceRefPlaceholder(srcClient, srcRegistration);
  const command = dictGet(entry, 'command');
  const remoteMatches =
    dictGet(entry, endpointField(client)) === placeholder;
  const stdioMatches =
    client === 'opencode'
      ? Array.isArray(command) &&
        command.length === 1 &&
        command[0] === placeholder
      : command === placeholder && !dictHas(entry, 'args');
  if (!remoteMatches && !stdioMatches) {
    throw malformed(
      `entry for source_ref ${pyStrRepr(`${srcClient}/${srcRegistration}`)} must carry its redacted placeholder`,
    );
  }
  if (sourceRefPlaceholderOccurrences(entry) !== 1) {
    throw malformed(
      `entry for source_ref ${pyStrRepr(`${srcClient}/${srcRegistration}`)} carries a stray source_ref placeholder`,
    );
  }
}

function validateExternalProposals(planDict: Dict): void {
  if (!dictHas(planDict, 'external_proposals')) return;
  const proposals = dictGet(planDict, 'external_proposals');
  if (!Array.isArray(proposals)) {
    throw malformed("'external_proposals' must be a list");
  }
  for (const proposal of proposals) {
    if (
      !isDict(proposal) ||
      !EXTERNAL_PROPOSAL_STATUSES.has(dictGet(proposal, 'status') as string) ||
      typeof dictGet(proposal, 'allowed') !== 'boolean'
    ) {
      throw malformed('bad external_proposals record');
    }
  }
}

function validatePlan(plan: unknown): void {
  if (
    !isDict(plan) ||
    dictGet(plan, 'kind') !== PLAN_KIND ||
    !pyEq(dictGet(plan, 'version'), PLAN_VERSION)
  ) {
    throw malformed('expected a mcp-configure-plan v1 document');
  }
  const planDict = plan;
  if (
    typeof dictGet(planDict, 'root') !== 'string' ||
    !(dictGet(planDict, 'root') as string)
  ) {
    throw malformed('missing root');
  }
  if (typeof dictGet(planDict, 'confirmed') !== 'boolean') {
    throw malformed("'confirmed' must be a boolean");
  }
  validateExternalProposals(planDict);
  const files = dictGet(planDict, 'files');
  if (!isDict(files)) {
    throw malformed("'files' must be a mapping");
  }
  for (const [rel] of dictItems(files)) {
    if (escapesCheckoutLexically(rel)) throw outsideCheckoutPlanError(rel);
  }
  for (const [rel, meta] of dictItems(files)) {
    if (
      !DESTINATION_PATHS.has(rel) ||
      !isDict(meta) ||
      !(
        dictKeys(meta).length === 2 &&
        dictHas(meta, 'digest') &&
        dictHas(meta, 'present')
      ) ||
      typeof dictGet(meta, 'present') !== 'boolean' ||
      !(
        dictGet(meta, 'digest') === null ||
        dictGet(meta, 'digest') === undefined ||
        typeof dictGet(meta, 'digest') === 'string'
      )
    ) {
      throw malformed(`bad digest record for ${pyStrRepr(rel)}`);
    }
  }
  const actions = dictGet(planDict, 'actions');
  if (!Array.isArray(actions)) {
    throw malformed("'actions' must be a list");
  }
  for (const action of actions) {
    if (isDict(action)) {
      const file = dictGet(action, 'file');
      const scope = dictGet(action, 'scope');
      if (
        dictGet(action, 'client') === 'claude' &&
        (scope === 'local' || scope === 'user')
      ) {
        throw outsideCheckoutPlanError(
          typeof file === 'string' ? file : '~/.claude.json',
          scope as string,
        );
      }
      if (typeof file === 'string' && escapesCheckoutLexically(file)) {
        throw outsideCheckoutPlanError(file);
      }
    }
    const approvals = isDict(action) ? dictGet(action, 'approvals') : null;
    const resolution = isDict(action) ? dictGet(action, 'resolution') : null;
    if (
      !isDict(action) ||
      !(PLAN_ACTIONS as readonly unknown[]).includes(dictGet(action, 'action')) ||
      !Object.hasOwn(CLIENT_PATHS, dictGet(action, 'client') as string) ||
      !DESTINATION_PATHS.has(dictGet(action, 'file') as string) ||
      typeof dictGet(action, 'service') !== 'string' ||
      typeof dictGet(action, 'registration') !== 'string' ||
      !(
        dictGet(action, 'entry') === null ||
        dictGet(action, 'entry') === undefined ||
        isDict(dictGet(action, 'entry'))
      ) ||
      !Array.isArray(approvals) ||
      approvals.some((item) => typeof item !== 'string') ||
      !(
        resolution === null ||
        resolution === undefined ||
        isDict(resolution)
      )
    ) {
      throw malformed(
        `bad action record for ${pyRepr(dictGet(action as Dict, 'service'))}` +
          ` on ${pyRepr(dictGet(action as Dict, 'client'))}`,
      );
    }
    validateLocalConfigRef(action);
    validateCommandRef(action);
    validateSourceRef(action, files);
    const nameProblem = registrationNameProblem(
      dictGet(action, 'registration'),
    );
    if (nameProblem !== null) {
      throw malformed(
        `registration name ${pyStrRepr(dictGet(action, 'registration') as string)}` +
          ` is not supported; ${nameProblem}`,
      );
    }
    for (const item of approvals as string[]) {
      if (item.startsWith(MCP_PERMISSION_PREFIX)) {
        throw new ValueError(
          `stale plan: approval ${pyStrRepr(item)} uses the old` +
            ' permissions.allow form; rebuild the plan — no files written',
        );
      }
      if (item !== dictGet(action, 'registration')) {
        throw malformed(
          `approval ${pyStrRepr(item)} must be exactly` +
            ` ${pyStrRepr(dictGet(action, 'registration') as string)}` +
            ' — approvals are scoped to the action\'s selected' +
            ' registration, never wildcards or other names',
        );
      }
    }
    if (
      (dictGet(action, 'action') === 'add' ||
        dictGet(action, 'action') === 'conflict-needs-resolution') &&
      !dictHas(files, dictGet(action, 'file') as string)
    ) {
      if (
        dictGet(action, 'client') === 'opencode' &&
        dictGet(action, 'action') === 'conflict-needs-resolution'
      ) {
        throw new ValueError(
          `stale plan: no destination digest recorded for ` +
            `${pyStrRepr(dictGet(action, 'file') as string)}; rebuild the plan — no files written`,
        );
      }
      throw malformed(
        `no destination digest recorded for ${pyStrRepr(dictGet(action, 'file') as string)}`,
      );
    }
    if (
      dictGet(action, 'client') === 'opencode' &&
      (dictGet(action, 'action') === 'add' ||
        dictGet(action, 'action') === 'conflict-needs-resolution')
    ) {
      if (
        dictGet(action, 'action') === 'add' &&
        dictGet(action, 'file') !== CLIENT_PATHS['opencode']
      ) {
        throw malformed(
          'OpenCode write actions must target opencode.json; alternate OpenCode files are never rewritten',
        );
      }
      for (const rel of OPENCODE_PROJECT_PATHS) {
        if (!dictHas(files, rel)) {
          throw new ValueError(
            `stale plan: no OpenCode precedence digest recorded for ` +
              `${pyStrRepr(rel)}; rebuild the plan — no files written`,
          );
        }
      }
    }
    if (
      dictGet(action, 'client') === 'claude' &&
      (((approvals as string[]).length !== 0) ||
        dictGet(action, 'action') === 'add' ||
        dictGet(action, 'action') === 'approval-grant' ||
        dictGet(action, 'action') === 'conflict-needs-resolution') &&
      !dictHas(files, CLAUDE_SETTINGS)
    ) {
      throw malformed(
        `no destination digest recorded for ${pyStrRepr(CLAUDE_SETTINGS)}`,
      );
    }
  }
}

function effectiveKind(action: Dict): string {
  const kind = dictGet(action, 'action');
  if (kind === 'add') return 'add';
  if (kind === 'approval-grant') return 'approval';
  if (kind === 'conflict-needs-resolution') {
    const resolution = dictGetOr(action, 'resolution', null);
    return isDict(resolution)
      ? (dictGetOr(resolution, 'kind', 'keep') as string)
      : 'keep';
  }
  return 'skip';
}

interface JsonSlot {
  before: Dict;
  doc: Dict;
  touched: boolean;
  expect: Dict;
  expect_direct: Dict;
  deleted: Set<string>;
  enabled_added: string[];
  disabled_removed: Set<string>;
}

interface TomlSlot {
  text: string;
  before: Dict;
  touched: boolean;
  expect: Dict;
}

interface ApplyState {
  json: Map<string, JsonSlot>;
  toml: Map<string, TomlSlot>;
}

function jsonSlot(
  state: ApplyState,
  current: Map<string, string | null>,
  rel: string,
): JsonSlot {
  if (!state.json.has(rel)) {
    const text = current.get(rel) ?? null;
    const before = text === null ? new Map<string, unknown>() : strictDoc(text, rel);
    state.json.set(rel, {
      before,
      doc: pyDeepCopy(before) as Dict,
      touched: false,
      expect: new Map<string, unknown>(),
      expect_direct: new Map<string, unknown>(),
      deleted: new Set<string>(),
      enabled_added: [],
      disabled_removed: new Set<string>(),
    });
  }
  return state.json.get(rel) as JsonSlot;
}

function strictDoc(text: string, rel: string): Dict {
  if (isEmptyClientConfigText(text)) return new Map<string, unknown>();
  let doc: unknown;
  try {
    doc = jsonLoads(text);
  } catch (error) {
    if ((error as Error)?.name !== 'ValueError') throw error;
    let hint = '';
    try {
      parseJsonc(text);
      hint =
        ' it uses JSONC syntax the helper cannot rewrite' + ' safely;';
    } catch (inner) {
      if ((inner as Error)?.name !== 'ValueError') throw inner;
    }
    throw new ValueError(
      `unparseable ${rel}: ${errorText(error)};${hint} unsafe to edit — no` +
        ' files written',
    );
  }
  if (!isDict(doc)) {
    throw new ValueError(
      `${rel} is not a JSON object; unsafe to edit — no files` +
        ' written',
    );
  }
  return doc;
}

function tomlSlot(
  state: ApplyState,
  current: Map<string, string | null>,
  rel: string,
): TomlSlot {
  if (!state.toml.has(rel)) {
    const text = current.get(rel) ?? '';
    let before: Dict;
    try {
      before = pyStrip(text) ? tomlLoads(text) : new Map<string, unknown>();
    } catch (error) {
      if ((error as Error)?.name !== 'ValueError') throw error;
      throw new ValueError(
        `unparseable ${rel}: ${errorText(error)}; unsafe to edit — no` +
          ' files written',
      );
    }
    if (!isDict(before)) {
      throw new ValueError(
        `${rel} is not a TOML table; unsafe to edit — no files` +
          ' written',
      );
    }
    state.toml.set(rel, {
      text,
      before,
      touched: false,
      expect: new Map<string, unknown>(),
    });
  }
  return state.toml.get(rel) as TomlSlot;
}

function tableOf(doc: Dict, key: string, rel: string): Dict {
  let node = dictGetOr(doc, key, undefined);
  if (node === undefined || node === null) {
    node = new Map<string, unknown>();
    dictSet(doc, key, node);
  }
  if (!isDict(node)) {
    throw new ValueError(
      `${rel}: ${pyStrRepr(key)} is not an object; unsafe to edit — no` +
        ' files written',
    );
  }
  return node;
}

function putEntry(
  state: ApplyState,
  current: Map<string, string | null>,
  action: Dict,
  replace: boolean,
  machine?: Dict,
): void {
  const entry = dictGet(action, 'entry');
  if (!isDict(entry)) {
    throw new ValueError(
      `malformed plan: the ${dictGet(action, 'action')} action for` +
        ` ${pyStrRepr(dictGet(action, 'service') as string)} on` +
        ` ${dictGet(action, 'client')} carries no` +
        ' translated entry; refusing — no files written',
    );
  }
  if (dictGet(action, 'client') === 'codex') {
    putEntryToml(
      state,
      current,
      dictGet(action, 'file') as string,
      dictGet(action, 'registration') as string,
      entry,
      replace,
    );
  } else {
    putEntryJson(
      state,
      current,
      dictGet(action, 'file') as string,
      dictGet(action, 'client') as string,
      dictGet(action, 'registration') as string,
      entry,
      replace,
      machine,
    );
  }
}

function putEntryJson(
  state: ApplyState,
  current: Map<string, string | null>,
  rel: string,
  client: string,
  name: string,
  entry: Dict,
  replace: boolean,
  machine?: Dict,
): void {
  if (client === 'antigravity') {
    const refusals = antigravitySafetyGate({
      rawEntry: entry,
      mode: 'write',
      machine,
    });
    if (refusals.length) {
      throw new ValueError(
        `${rel}: refusing to write unsafe Antigravity entry` +
          ` mcpServers.${name} (${refusals.join('; ')}); no files written`,
      );
    }
  }
  const slot = jsonSlot(state, current, rel);
  const doc = slot.doc;
  let servers: Dict;
  if (client === 'claude' || client === 'antigravity') {
    servers = tableOf(doc, 'mcpServers', rel);
  } else {
    const mcp = tableOf(doc, 'mcp', rel);
    servers = tableOf(mcp, 'servers', rel);
    if (replace && isDict(dictGetOr(mcp, name, null))) {
      // A 'replace' resolution consolidates a conflicting legacy
      // mcp.<name> layer into the canonical mcp.servers entry.
      dictDel(mcp, name);
      slot.deleted.add(name);
      slot.touched = true;
    }
  }
  const existing = dictGetOr(servers, name, null);
  if (existing !== null && existing !== undefined && pyEq(existing, entry)) {
    return;
  }
  if (existing !== null && existing !== undefined && !replace) {
    throw new ValueError(
      `${rel}: registration ${pyStrRepr(name)} already exists and the plan` +
        " records no 'replace' resolution; refusing — no files" +
        ' written',
    );
  }
  dictSet(servers, name, entry);
  dictSet(slot.expect, name, entry);
  slot.touched = true;
}

function tomlServers(doc: Dict, rel: string): Dict {
  const servers = dictGetOr(doc, 'mcp_servers', null) ?? {};
  if (!isDict(servers)) {
    throw new ValueError(
      `${rel}: 'mcp_servers' is not a table; unsafe to edit — no` +
        ' files written',
    );
  }
  return servers;
}

/** (header_idx, end_idx) of [mcp_servers.name] and its subtables. */
function tomlSpan(lines: string[], name: string): [number, number] | null {
  // Returns null when the table's own header is absent, duplicated or
  // not contiguous with its subtables — the conditions under which a
  // targeted text replacement is unsafe.
  let own: number | null = null;
  const members: number[] = [];
  let end = lines.length;
  for (const [index, line] of lines.entries()) {
    const parsed = tomlKeyPath(line);
    if (parsed === null) continue;
    const [path] = parsed;
    if (path[0] === 'mcp_servers' && path[1] === name && path.length >= 2) {
      members.push(index);
      if (path.length === 2) {
        if (own !== null) return null;
        own = index;
      }
    }
  }
  if (own === null || members[0] !== own) return null;
  for (let index = own + 1; index < lines.length; index += 1) {
    const parsed = tomlKeyPath(lines[index]);
    if (
      parsed !== null &&
      !(parsed[0][0] === 'mcp_servers' && parsed[0][1] === name && parsed[0].length >= 2)
    ) {
      end = index;
      break;
    }
  }
  if (members.some((member) => member >= end)) return null;
  return [own, end];
}

function putEntryToml(
  state: ApplyState,
  current: Map<string, string | null>,
  rel: string,
  name: string,
  entry: Dict,
  replace: boolean,
): void {
  const slot = tomlSlot(state, current, rel);
  const existing = dictGetOr(
    tomlServers(slot.before, rel),
    name,
    null,
  );
  if (existing !== null && existing !== undefined && pyEq(existing, entry)) {
    return;
  }
  if (existing !== null && existing !== undefined && !replace) {
    throw new ValueError(
      `${rel}: mcp_servers.${name} already exists and the plan` +
        " records no 'replace' resolution; refusing — no files" +
        ' written',
    );
  }
  const block = codexBlock(name, entry);
  if (existing === null || existing === undefined) {
    const text = slot.text;
    slot.text =
      text + (!text || text.endsWith('\n') ? '' : '\n') + block;
  } else {
    const lines = splitlinesKeepends(slot.text);
    const span = tomlSpan(lines, name);
    if (span === null) {
      throw new ValueError(
        `${rel}: cannot locate a contiguous` +
          ` [mcp_servers.${name}] table to replace safely; edit it` +
          ' manually — no files written',
      );
    }
    slot.text =
      lines.slice(0, span[0]).join('') +
      block +
      lines.slice(span[1]).join('');
  }
  dictSet(slot.expect, name, entry);
  slot.touched = true;
}

/** Drop one name from Claude's disabledMcpjsonServers, if listed. */
function clearDisabled(
  state: ApplyState,
  current: Map<string, string | null>,
  name: string,
): void {
  const slot = jsonSlot(state, current, CLAUDE_SETTINGS);
  const disabled = dictGetOr(slot.doc, 'disabledMcpjsonServers', null);
  if (disabled === null || disabled === undefined) return;
  if (!Array.isArray(disabled)) {
    throw new ValueError(
      `${CLAUDE_SETTINGS}: 'disabledMcpjsonServers' is not a list;` +
        ' unsafe to edit — no files written',
    );
  }
  if (pyContains(disabled, name)) {
    dictSet(
      slot.doc,
      'disabledMcpjsonServers',
      (disabled as unknown[]).filter((value) => !pyEq(value, name)),
    );
    slot.disabled_removed.add(name);
    slot.touched = true;
  }
}

/** Append server names to enabledMcpjsonServers, scoped per name. */
function grantApprovals(
  state: ApplyState,
  current: Map<string, string | null>,
  items: string[],
): void {
  if (!items.length) return;
  const slot = jsonSlot(state, current, CLAUDE_SETTINGS);
  const disabled = dictGetOr(slot.doc, 'disabledMcpjsonServers', null) ?? [];
  if (!Array.isArray(disabled)) {
    throw new ValueError(
      `${CLAUDE_SETTINGS}: 'disabledMcpjsonServers' is not a list;` +
        ' unsafe to edit — no files written',
    );
  }
  let enabled = dictGetOr(slot.doc, 'enabledMcpjsonServers', undefined);
  if (enabled === undefined) {
    enabled = [] as unknown[];
    dictSet(slot.doc, 'enabledMcpjsonServers', enabled);
  }
  if (!Array.isArray(enabled)) {
    throw new ValueError(
      `${CLAUDE_SETTINGS}: 'enabledMcpjsonServers' is not a list;` +
        ' unsafe to edit — no files written',
    );
  }
  for (const item of items) {
    if (!pyContains(enabled, item)) {
      enabled.push(item);
      slot.enabled_added.push(item);
      slot.touched = true;
    }
  }
}

function reenable(
  state: ApplyState,
  current: Map<string, string | null>,
  action: Dict,
  machine?: Dict,
): void {
  const client = dictGet(action, 'client') as string;
  const name = dictGet(action, 'registration') as string;
  if (client === 'claude') {
    clearDisabled(state, current, name);
    return;
  }
  if (client === 'opencode') {
    const slot = jsonSlot(state, current, dictGet(action, 'file') as string);
    const mcp = dictGetOr(slot.doc, 'mcp', null);
    const candidates: [Dict, Dict][] = [];
    if (isDict(mcp)) {
      const servers = dictGetOr(mcp, 'servers', null);
      if (isDict(servers) && isDict(dictGetOr(servers, name, null))) {
        candidates.push([slot.expect, dictGet(servers, name) as Dict]);
      }
      if (isDict(dictGetOr(mcp, name, null))) {
        candidates.push([slot.expect_direct, dictGet(mcp, name) as Dict]);
      }
    }
    if (candidates.length > 1) {
      throw new ValueError(
        `${dictGet(action, 'file')}: ${pyStrRepr(name)} is defined in two` +
          " layers; 'reenable' is ambiguous — record 'replace' or" +
          " 'keep'; no files written",
      );
    }
    if (!candidates.length) {
      throw new ValueError(
        `${dictGet(action, 'file')}: no ${pyStrRepr(name)} entry to` +
          ' re-enable; no files written',
      );
    }
    const [expect, entry] = candidates[0];
    if (dictHas(entry, 'disabled')) {
      dictDel(entry, 'disabled');
      slot.touched = true;
    }
    if (dictGet(entry, 'enabled') === false) {
      dictSet(entry, 'enabled', true);
      slot.touched = true;
    }
    dictSet(expect, name, dictCopy(entry));
    return;
  }
  if (client === 'antigravity') {
    const rel = dictGet(action, 'file') as string;
    const slot = jsonSlot(state, current, rel);
    const servers = dictGetOr(slot.doc, 'mcpServers', null);
    const entry = isDict(servers) ? dictGetOr(servers, name, null) : null;
    if (!isDict(entry)) {
      throw new ValueError(
        `${rel}: no mcpServers.${name} entry to re-enable; no files written`,
      );
    }
    const refusals = antigravitySafetyGate({
      rawEntry: entry,
      mode: 'write',
      machine,
    });
    if (refusals.length) {
      throw new ValueError(
        `${rel}: refusing to re-enable unsafe Antigravity entry` +
          ` mcpServers.${name} (${refusals.join('; ')}); no files written`,
      );
    }
    if (dictHas(entry, 'disabled')) {
      dictDel(entry, 'disabled');
      slot.touched = true;
    }
    dictSet(slot.expect, name, dictCopy(entry));
    return;
  }
  const slot = tomlSlot(state, current, dictGet(action, 'file') as string);
  const existing = dictGetOr(
    tomlServers(slot.before, dictGet(action, 'file') as string),
    name,
    null,
  );
  if (!isDict(existing)) {
    throw new ValueError(
      `${dictGet(action, 'file')}: no mcp_servers.${name} table to` +
        ' re-enable; no files written',
    );
  }
  if (dictGet(existing, 'enabled') !== false) {
    return; // already enabled — an idempotent re-apply
  }
  const lines = splitlinesKeepends(slot.text);
  const span = tomlSpan(lines, name);
  if (span === null) {
    throw new ValueError(
      `${dictGet(action, 'file')}: cannot locate a contiguous` +
        ` [mcp_servers.${name}] table; edit it manually — no files` +
        ' written',
    );
  }
  let end = span[1];
  for (let index = span[0] + 1; index < span[1]; index += 1) {
    if (tomlKeyPath(lines[index]) !== null) {
      end = index;
      break;
    }
  }
  const enabledLine = /(\benabled\s*=\s*)false\b/;
  for (let index = span[0] + 1; index < end; index += 1) {
    if (enabledLine.test(lines[index])) {
      lines[index] = lines[index].replace(enabledLine, '$1true');
      slot.text = lines.join('');
      const expected = dictCopy(existing);
      dictSet(expected, 'enabled', true);
      dictSet(slot.expect, name, expected);
      slot.touched = true;
      return;
    }
  }
  throw new ValueError(
    `${dictGet(action, 'file')}: no 'enabled = false' line in` +
      ` [mcp_servers.${name}]; edit it manually — no files written`,
  );
}

/** Compute every mutation against verified current content. */
function applyActions(
  plan: Dict,
  current: Map<string, string | null>,
  machine?: Dict,
  writeEntries?: Map<Dict, Dict>,
): [ApplyState, Dict[], Dict[]] {
  const state: ApplyState = {
    json: new Map<string, JsonSlot>(),
    toml: new Map<string, TomlSlot>(),
  };
  const applied: Dict[] = [];
  const skipped: Dict[] = [];
  for (const action of dictGet(plan, 'actions') as Dict[]) {
    const kind = effectiveKind(action);
    const summary: Dict = new Map<string, unknown>([
      ['service', dictGet(action, 'service')],
      ['client', dictGet(action, 'client')],
      ['registration', dictGet(action, 'registration')],
      ['action', dictGet(action, 'action')],
      [
        'states',
        new Map<string, unknown>([
          ['registration', dictGet(action, 'action')],
          ['trust_or_approval', actionTrustState(action)],
          ['live_project_access', 'unverified'],
        ]),
      ],
    ]);
    if (kind === 'skip' || kind === 'keep') {
      const summaryWithReason = dictCopy(summary);
      dictSet(
        summaryWithReason,
        'reason',
        kind === 'skip'
          ? 'nothing to write'
          : "resolution 'keep' recorded",
      );
      skipped.push(summaryWithReason);
      continue;
    }
    if (kind === 'add' || kind === 'replace') {
      let writeAction = action;
      const resolvedEntry = writeEntries?.get(action);
      if (resolvedEntry !== undefined) {
        writeAction = dictCopy(action);
        dictSet(writeAction, 'entry', resolvedEntry);
      }
      putEntry(
        state,
        current,
        writeAction,
        kind === 'replace' || dictGet(action, 'personal_regenerate') === true,
        machine,
      );
      if (dictGet(action, 'client') === 'claude') {
        clearDisabled(state, current, dictGet(action, 'registration') as string);
      }
    } else if (kind === 'reenable') {
      reenable(state, current, action, machine);
    }
    if (dictGet(action, 'client') === 'claude') {
      grantApprovals(state, current, dictGet(action, 'approvals') as string[]);
    }
    applied.push(summary);
  }
  return [state, applied, skipped];
}

function verifyServers(
  rel: string,
  label: string,
  before: Dict,
  after: Dict,
  expect: Dict,
): void {
  for (const name of dictKeys(before)) {
    if (
      !dictHas(expect, name) &&
      !pyEq(dictGet(before, name), dictGetOr(after, name, undefined))
    ) {
      throw new ValueError(
        `${rel}: unrelated ${label}.${name} changed during the` +
          ' edit; refusing — no files written',
      );
    }
  }
  const added = dictKeys(after).filter(
    (name) => !dictHas(before, name) && !dictHas(expect, name),
  );
  if (added.length) {
    throw new ValueError(
      `${rel}: unexpected registrations appeared during the edit;` +
        ' refusing — no files written',
    );
  }
  for (const [name, entry] of dictItems(expect)) {
    if (!pyEq(dictGetOr(after, name, undefined), entry)) {
      throw new ValueError(
        `${rel}: ${label}.${name} did not take effect as planned;` +
          ' refusing — no files written',
      );
    }
  }
}

function verifyJsonClient(rel: string, slot: JsonSlot): void {
  const before = slot.before;
  const after = slot.doc;
  const expect = slot.expect;
  if (rel === CLIENT_PATHS['claude'] || rel === CLIENT_PATHS['antigravity']) {
    const keys = new Set([...dictKeys(before), ...dictKeys(after)]);
    for (const key of keys) {
      if (
        key !== 'mcpServers' &&
        !pyEq(dictGetOr(before, key, undefined), dictGetOr(after, key, undefined))
      ) {
        throw new ValueError(
          `${rel}: top-level field ${pyStrRepr(key)} changed during the` +
            ' edit; refusing — no files written',
        );
      }
    }
    verifyServers(
      rel,
      'mcpServers',
      (dictGetOr(before, 'mcpServers', null) ?? new Map()) as Dict,
      (dictGetOr(after, 'mcpServers', null) ?? new Map()) as Dict,
      expect,
    );
    return;
  }
  const keys = new Set([...dictKeys(before), ...dictKeys(after)]);
  for (const key of keys) {
    if (
      key !== 'mcp' &&
      !pyEq(dictGetOr(before, key, undefined), dictGetOr(after, key, undefined))
    ) {
      throw new ValueError(
        `${rel}: top-level field ${pyStrRepr(key)} changed during the` +
          ' edit; refusing — no files written',
      );
    }
  }
  const beforeMcp = (dictGetOr(before, 'mcp', null) ?? new Map()) as Dict;
  const afterMcp = (dictGetOr(after, 'mcp', null) ?? new Map()) as Dict;
  for (const key of dictKeys(beforeMcp)) {
    if (key === 'servers') continue;
    if (slot.deleted.has(key)) {
      if (dictHas(afterMcp, key)) {
        throw new ValueError(
          `${rel}: legacy mcp.${key} was not removed by the` +
            ' resolution; refusing — no files written',
        );
      }
    } else if (dictHas(slot.expect_direct, key)) {
      if (
        !pyEq(
          dictGetOr(afterMcp, key, undefined),
          dictGet(slot.expect_direct, key),
        )
      ) {
        throw new ValueError(
          `${rel}: mcp.${key} did not take effect as planned;` +
            ' refusing — no files written',
        );
      }
    } else if (
      !pyEq(dictGetOr(afterMcp, key, undefined), dictGet(beforeMcp, key))
    ) {
      throw new ValueError(
        `${rel}: unrelated mcp.${key} changed during the edit;` +
          ' refusing — no files written',
      );
    }
  }
  for (const key of dictKeys(afterMcp)) {
    if (!dictHas(beforeMcp, key) && key !== 'servers') {
      throw new ValueError(
        `${rel}: unexpected mcp.${key} appeared during the edit;` +
          ' refusing — no files written',
      );
    }
  }
  verifyServers(
    rel,
    'mcp.servers',
    (dictGetOr(beforeMcp, 'servers', null) ?? new Map()) as Dict,
    (dictGetOr(afterMcp, 'servers', null) ?? new Map()) as Dict,
    expect,
  );
}

/** Only the planned approval additions and rejection removals may differ. */
function verifySettings(slot: JsonSlot): void {
  const expected = (key: string): unknown => {
    const value = dictGetOr(slot.before, key, undefined);
    if (key === 'enabledMcpjsonServers' && slot.enabled_added.length) {
      return [...((value ?? []) as unknown[]), ...slot.enabled_added];
    }
    if (key === 'disabledMcpjsonServers' && slot.disabled_removed.size) {
      return (value as unknown[]).filter(
        (item) => ![...slot.disabled_removed].some((name) => pyEq(item, name)),
      );
    }
    return value;
  };
  for (const key of new Set([...dictKeys(slot.before), ...dictKeys(slot.doc)])) {
    if (!pyEq(expected(key), dictGetOr(slot.doc, key, undefined))) {
      throw new ValueError(
        `${CLAUDE_SETTINGS}: field ${pyStrRepr(key)} changed during the` +
          ' edit beyond the plan; refusing — no files written',
      );
    }
  }
}

/** Verify each mutated document, then render writes (no I/O yet). */
function serializeWrites(state: ApplyState): Map<string, string> {
  const writes = new Map<string, string>();
  for (const [rel, slot] of state.toml) {
    if (!slot.touched) continue;
    let after: Dict;
    try {
      after = tomlLoads(slot.text);
    } catch (error) {
      if ((error as Error)?.name !== 'ValueError') throw error;
      throw new ValueError(
        `edited ${rel} no longer parses: ${errorText(error)}; refusing —` +
          ' no files written',
      );
    }
    verifyToml(rel, slot.before, after, slot.expect);
    writes.set(rel, slot.text);
  }
  for (const [rel, slot] of state.json) {
    if (!slot.touched) continue;
    if (rel === CLAUDE_SETTINGS) {
      verifySettings(slot);
    } else {
      verifyJsonClient(rel, slot);
    }
    const text = `${jsonDumps(slot.doc)}\n`;
    if (!pyEq(jsonLoads(text), slot.doc)) {
      throw new ValueError(
        `edited ${rel} did not round-trip; refusing — no files` +
          ' written',
      );
    }
    writes.set(rel, text);
  }
  return writes;
}

function verifyToml(
  rel: string,
  before: Dict,
  after: Dict,
  expect: Dict,
): void {
  // Parsed before/after may differ only in the expected entries.
  const rest = (doc: Dict): Dict => {
    const remainder = new Map<string, unknown>();
    for (const [key, value] of dictItems(doc)) {
      if (key !== 'mcp_servers') remainder.set(key, value);
    }
    return remainder;
  };
  if (!pyDictEq(rest(before), rest(after))) {
    throw new ValueError(
      `${rel}: unrelated tables changed during the edit; refusing` +
        ' — no files written',
    );
  }
  const beforeServers = dictGetOr(before, 'mcp_servers', null) ?? {};
  const afterServers = dictGetOr(after, 'mcp_servers', null) ?? {};
  if (!isDict(beforeServers) || !isDict(afterServers)) {
    throw new ValueError(
      `${rel}: 'mcp_servers' is not a table; refusing` +
        ' — no files written',
    );
  }
  for (const name of dictKeys(beforeServers)) {
    if (
      !dictHas(expect, name) &&
      !pyEq(
        dictGet(beforeServers, name),
        dictGetOr(afterServers, name, undefined),
      )
    ) {
      throw new ValueError(
        `${rel}: unrelated mcp_servers.${name} changed during the` +
          ' edit; refusing — no files written',
      );
    }
  }
  const added = dictKeys(afterServers).filter(
    (name) => !dictHas(beforeServers, name) && !dictHas(expect, name),
  );
  if (added.length) {
    throw new ValueError(
      `${rel}: unexpected registrations appeared during the edit;` +
        ' refusing — no files written',
    );
  }
  for (const [name, entry] of dictItems(expect)) {
    if (!pyEq(dictGetOr(afterServers, name, undefined), entry)) {
      throw new ValueError(
        `${rel}: mcp_servers.${name} did not take effect as` +
          ' planned; refusing — no files written',
      );
    }
  }
}

function validHttpEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || !endpoint) return false;
  try {
    const scheme = pyUrlsplit(endpoint).scheme;
    return scheme === 'http' || scheme === 'https';
  } catch {
    return false;
  }
}

/** Resolve a redacted endpoint for writing without mutating the reviewed plan. */
function localConfigWriteEntry(action: Dict, machine?: Dict): Dict {
  const ref = dictGet(action, 'local_config_ref');
  const service = dictGet(action, 'service');
  const client = dictGet(action, 'client');
  if (typeof ref !== 'string') {
    throw new ValueError(
      `service ${pyStrRepr(service as string)} on ${client} is machine-local ` +
        'but carries no local_config_ref; refusing — no files written',
    );
  }
  const localRefs = isDict(machine as Dict)
    ? dictGetOr(machine as Dict, 'local_config_refs', null)
    : null;
  const details = isDict(localRefs) ? dictGetOr(localRefs, ref, null) : null;
  const endpoint = isDict(details) ? dictGet(details, 'endpoint') : null;
  if (!validHttpEndpoint(endpoint)) {
    throw new ValueError(
      `local_config_ref ${pyStrRepr(ref)} requires --machine with a valid ` +
        'http(s) endpoint; refusing — no files written',
    );
  }
  const entry = dictGet(action, 'entry');
  if (!isDict(entry)) {
    throw new ValueError(
      `local_config_ref ${pyStrRepr(ref)} carries no translated entry; ` +
        'refusing — no files written',
    );
  }
  const resolved = pyDeepCopy(entry) as Dict;
  dictSet(resolved, endpointField(client as string), endpoint);
  return resolved;
}

/** Resolve a redacted stdio command_ref for writing without mutating the plan. */
function commandRefWriteEntry(action: Dict, machine?: Dict): Dict {
  const ref = dictGet(action, 'command_ref');
  const service = dictGet(action, 'service');
  const client = dictGet(action, 'client');
  if (typeof ref !== 'string') {
    throw new ValueError(
      `service ${pyStrRepr(service as string)} on ${client} is machine-local ` +
        'but carries no command_ref; refusing — no files written',
    );
  }
  const localRefs = isDict(machine as Dict)
    ? dictGetOr(machine as Dict, 'local_config_refs', null)
    : null;
  const details = isDict(localRefs) ? dictGetOr(localRefs, ref, null) : null;
  const rawCommand = isDict(details) ? dictGet(details, 'command') : null;
  let command: string[] | null = null;
  if (typeof rawCommand === 'string' && rawCommand.length > 0) {
    command = [rawCommand];
  } else if (
    Array.isArray(rawCommand) &&
    rawCommand.length > 0 &&
    rawCommand.every((part) => typeof part === 'string' && part.length > 0)
  ) {
    command = rawCommand as string[];
  }
  if (command === null) {
    throw new ValueError(
      `command_ref ${pyStrRepr(ref)} requires --machine with a valid ` +
        'command; refusing — no files written',
    );
  }
  if (client !== 'antigravity') {
    const refusals = credentialArgs(
      command,
      machine ?? (new Map<string, unknown>() as Dict),
    );
    if (refusals.length) {
      throw new ValueError(
        `command_ref ${pyStrRepr(ref)} carries unsafe arguments (${refusals.join('; ')}); ` +
          'refusing — no files written',
      );
    }
  }
  const entry = dictGet(action, 'entry');
  if (!isDict(entry)) {
    throw new ValueError(
      `command_ref ${pyStrRepr(ref)} carries no translated entry; ` +
        'refusing — no files written',
    );
  }
  const resolved = pyDeepCopy(entry) as Dict;
  if (client === 'opencode') {
    dictSet(resolved, 'command', [...command]);
  } else {
    dictSet(resolved, 'command', command[0]);
    if (command.length > 1) dictSet(resolved, 'args', command.slice(1));
    else if (dictHas(resolved, 'args')) dictDel(resolved, 'args');
  }
  return resolved;
}

/** Resolve a redacted owner-selected source entry for writing. */
function sourceRefWriteEntry(
  action: Dict,
  resolvedRoot: string,
  machine: Dict,
): Dict {
  const ref = dictGet(action, 'source_ref');
  if (!isDict(ref)) {
    throw new ValueError(
      `service ${pyStrRepr(dictGet(action, 'service') as string)} on ` +
        `${dictGet(action, 'client')} carries no usable source_ref; ` +
        'refusing — no files written',
    );
  }
  const srcClient = dictGet(ref, 'client') as string;
  const srcRegistration = dictGet(ref, 'registration') as string;
  const explicitFile = dictGet(ref, 'file');
  const sourceFile =
    typeof explicitFile === 'string' ? explicitFile : CLIENT_PATHS[srcClient];
  const [block, entries, aux] = parseClient(
    resolvedRoot,
    srcClient,
    machine,
  );
  if (
    dictGet(block, 'present') !== true ||
    dictGet(block, 'readable') !== true ||
    dictGet(block, 'outside_checkout') === true ||
    aux.shadowed.has(srcRegistration) ||
    aux.file_conflicts?.has(srcRegistration) === true
  ) {
    throw new ValueError(
      `source_ref ${pyStrRepr(`${srcClient}/${srcRegistration}`)} cannot be ` +
        `re-read safely from ${sourceFile}; rebuild the plan — no files written`,
    );
  }
  const srcEntry = entries.get(srcRegistration);
  const actualSourceFile = srcEntry?.file ?? CLIENT_PATHS[srcClient];
  if (
    srcEntry === undefined ||
    srcEntry.inspection !== 'ok' ||
    actualSourceFile !== sourceFile
  ) {
    throw new ValueError(
      `source_ref ${pyStrRepr(`${srcClient}/${srcRegistration}`)} is not a ` +
        `usable registration in ${sourceFile}; rebuild the plan — no files written`,
    );
  }
  const entry = dictGet(action, 'entry');
  if (!isDict(entry)) {
    throw new ValueError(
      `source_ref ${pyStrRepr(`${srcClient}/${srcRegistration}`)} carries no ` +
        'translated entry; refusing — no files written',
    );
  }
  const client = dictGet(action, 'client') as string;
  const placeholder = sourceRefPlaceholder(srcClient, srcRegistration);
  const field = endpointField(client);
  const resolved = pyDeepCopy(entry) as Dict;
  if (dictGet(entry, field) === placeholder) {
    if (srcEntry.transport !== 'remote' || !validHttpEndpoint(srcEntry.url)) {
      throw new ValueError(
        `source_ref ${pyStrRepr(`${srcClient}/${srcRegistration}`)} no longer ` +
          'resolves to a valid remote http(s) endpoint; rebuild the plan — no files written',
      );
    }
    dictSet(resolved, field, srcEntry.url as string);
    return resolved;
  }
  const command = dictGet(entry, 'command');
  const stdioPlaceholder =
    client === 'opencode'
      ? Array.isArray(command) &&
        command.length === 1 &&
        command[0] === placeholder
      : command === placeholder && !dictHas(entry, 'args');
  if (stdioPlaceholder) {
    if (
      srcEntry.transport !== 'stdio' ||
      srcEntry.command === null ||
      srcEntry.command.length === 0
    ) {
      throw new ValueError(
        `source_ref ${pyStrRepr(`${srcClient}/${srcRegistration}`)} no longer ` +
          'resolves to a usable stdio command; rebuild the plan — no files written',
      );
    }
    if (client !== 'antigravity') {
      const refusals = credentialArgs(srcEntry.command, machine);
      if (refusals.length) {
        throw new ValueError(
          `source_ref ${pyStrRepr(`${srcClient}/${srcRegistration}`)} carries ` +
            `unsafe arguments (${refusals.join('; ')}); refusing — no files written`,
        );
      }
    }
    if (client === 'opencode') {
      dictSet(resolved, 'command', [...srcEntry.command]);
    } else {
      dictSet(resolved, 'command', srcEntry.command[0]);
      if (srcEntry.command.length > 1) {
        dictSet(resolved, 'args', srcEntry.command.slice(1));
      } else if (dictHas(resolved, 'args')) {
        dictDel(resolved, 'args');
      }
    }
    return resolved;
  }
  throw new ValueError(
    `source_ref ${pyStrRepr(`${srcClient}/${srcRegistration}`)} entry does not ` +
      'carry its redacted placeholder; refusing — no files written',
  );
}

/**
 * Execute a confirmed plan; refuses the whole plan before any write.
 *
 * Authorization is the confirmed plan alone — the caller's
 * `plan["confirmed"]` flag plus a recorded resolution on every
 * conflicted action. Prior alignment and earlier runs are never
 * consulted; read-only Git status only refuses machine-local writes that
 * would land in tracked or unignored files. Every destination file is
 * re-read and checked
 * against the digest recorded at plan time; a changed digest, a missing
 * confirmation, an unresolved conflict, a malformed plan or a
 * destination resolving outside the project root raises ValueError
 * before anything is written. On success the plan's digests are
 * refreshed and applied actions marked, so re-applying the same plan
 * is a no-op.
 */
export function apply(
  plan: unknown,
  root?: string,
  options?: { machine?: Dict; home?: string; machineSelections?: McpSelections },
): Dict {
  if (
    isDict(plan) &&
    Array.isArray(dictGetOr(plan, 'actions', [])) &&
    (dictGetOr(plan, 'actions', []) as unknown[]).some(
      (action) => isDict(action) && dictGet(action, 'client') === 't3',
    )
  ) {
    throw new ValueError(
      'T3 plan actions are agent-led through reviewed t3_mcp_server_update ' +
        'calls, not checkout file writes; refusing — no files written',
    );
  }
  validatePlan(plan);
  const planDict = plan as Dict;
  const resolvedRoot = resolvePath(dictGet(planDict, 'root') as string);
  if (resolvedRoot !== dictGet(planDict, 'root') || !isDir(resolvedRoot)) {
    throw new ValueError(
      `plan root ${pyRepr(dictGet(planDict, 'root'))} is unavailable or` +
        ' differs; refusing — no files written',
    );
  }
  if (root !== undefined && resolvePath(root) !== resolvedRoot) {
    throw new ValueError(
      `caller root ${pyRepr(resolvePath(root))} differs from plan root` +
        ` ${pyRepr(dictGet(planDict, 'root'))}; refusing — no files` +
        ' written',
    );
  }
  if (dictGet(planDict, 'confirmed') !== true) {
    throw new ValueError(
      "the plan's selections were not explicitly confirmed;" +
        ' refusing — no files written',
    );
  }
  for (const action of dictGet(planDict, 'actions') as Dict[]) {
    if (dictGet(action, 'action') === 'conflict-needs-resolution') {
      const resolution = dictGetOr(action, 'resolution', null);
      if (
        !isDict(resolution) ||
        !(RESOLUTION_KINDS as readonly unknown[]).includes(
          dictGet(resolution, 'kind'),
        )
      ) {
        throw new ValueError(
          `service ${pyStrRepr(dictGet(action, 'service') as string)} on` +
            ` ${dictGet(action, 'client')}` +
            ' is conflicted and the confirmed plan records no' +
            ` resolution (${RESOLUTION_KINDS.join('/')});` +
            ' refusing — no files written',
        );
      }
    }
  }
  let inGitRepo = false;
  try {
    inGitRepo =
      runGit(resolvedRoot, ['rev-parse', '--is-inside-work-tree']).status === 0;
  } catch {
    inGitRepo = false;
  }
  const requireCheckout = (
    rel: string,
    machineLocal = false,
  ): Dict => {
    const destination = inspectDestination(resolvedRoot, rel, {
      home: options?.home,
      machineLocal,
      inGitRepo,
    });
    if (
      dictGet(destination, 'inside_checkout') !== true ||
      dictGet(destination, 'symlink_loop') === true
    ) {
      throw new ValueError(
        (dictGet(destination, 'reason') as string | null) ??
          `destination ${rel} resolves outside the project root; refusing — no files written`,
      );
    }
    return destination;
  };

  const planActions = dictGet(planDict, 'actions') as Dict[];
  const writeDestinations = new Set<string>();
  for (const action of planActions) {
    const kind = effectiveKind(action);
    if (kind === 'skip' || kind === 'keep') continue;
    writeDestinations.add(dictGet(action, 'file') as string);
    if (dictGet(action, 'client') === 'claude') writeDestinations.add(CLAUDE_SETTINGS);
  }
  for (const [rel, meta] of dictItems(dictGet(planDict, 'files') as Dict)) {
    if (writeDestinations.has(rel) || dictGet(meta as Dict, 'present') === true) {
      requireCheckout(rel);
    }
  }
  for (const action of planActions) {
    const kind = effectiveKind(action);
    if (kind === 'skip' || kind === 'keep') continue;
    requireCheckout(dictGet(action, 'file') as string);
    if (dictGet(action, 'client') === 'claude') requireCheckout(CLAUDE_SETTINGS);
  }

  const externalProposals = dictGetOr(
    planDict,
    'external_proposals',
    [],
  ) as unknown[];
  const externalDeferred: Dict[] = [];
  for (const proposal of externalProposals) {
    if (!isDict(proposal)) continue;
    if (dictGet(proposal, 'allowed') !== true) {
      const client = dictGetOr(proposal, 'client', 'external');
      const reason = dictGet(proposal, 'reason');
      throw new ValueError(
        'plan contains rejected or unverified outside-helper proposal for ' +
          `${pyRepr(client)}${typeof reason === 'string' && reason ? ` (${reason})` : ''}; ` +
          'resolve or remove it before applying — refusing — no files written',
      );
    }
    const destInfo = dictGet(proposal, 'destination');
    const destPath = isDict(destInfo)
      ? (dictGet(destInfo, 'destination') as string | null)
      : null;
    if (typeof destPath === 'string' && destPath) {
      const checked = requireCheckout(
        destPath,
        dictGet(proposal, 'machine_local') === true,
      );
      if (dictGet(checked, 'allowed') !== true) {
        throw new ValueError(
          (dictGet(checked, 'reason') as string | null) ??
            `external proposal destination ${destPath} is no longer valid; refusing — no files written`,
        );
      }
    }
    externalDeferred.push(
      new Map<string, unknown>([
        ['service', dictGet(proposal, 'service')],
        ['client', dictGet(proposal, 'client')],
        ['destination', destPath],
        ['status', dictGet(proposal, 'status')],
        [
          'note',
          'verified external checkout proposal retained in reviewed plan without helper translation',
        ],
      ]),
    );
  }

  const machine = isDict(options?.machine)
    ? (dictCopy(options.machine as Dict) as Dict)
    : (new Map<string, unknown>() as Dict);
  const executionPlan = materializePersonalPlan(
    planDict,
    options?.machineSelections,
    machine,
  );
  const executionActions = dictGet(executionPlan, 'actions') as Dict[];
  const writeEntries = new Map<Dict, Dict>();
  for (const action of executionActions) {
    const kind = effectiveKind(action);
    if (kind !== 'add' && kind !== 'replace') continue;
    const ref = dictGet(action, 'local_config_ref');
    const cmdRef = dictGet(action, 'command_ref');
    const sourceRef = dictGet(action, 'source_ref');
    const sourceRefIsRemote =
      isDict(sourceRef) &&
      isDict(dictGet(action, 'entry')) &&
      typeof dictGet(
        dictGet(action, 'entry') as Dict,
        endpointField(dictGet(action, 'client') as string),
      ) === 'string';
    const machineLocal =
      dictGet(action, 'machine_local') === true ||
      typeof ref === 'string' ||
      typeof cmdRef === 'string' ||
      sourceRefIsRemote;
    if (machineLocal) {
      const destination = requireCheckout(
        dictGet(action, 'file') as string,
        true,
      );
      if (dictGet(destination, 'allowed') !== true) {
        throw new ValueError(
          (dictGet(destination, 'reason') as string | null) ??
            `destination ${dictGet(action, 'file')} cannot carry machine-local values; refusing — no files written`,
        );
      }
    }
  }

  const openCodeWriteAction = (action: Dict): boolean => {
    const kind = effectiveKind(action);
    return (
      dictGet(action, 'client') === 'opencode' &&
      (kind === 'add' || kind === 'replace' || kind === 'reenable')
    );
  };
  const openCodePathExists = (rel: string): boolean =>
    inspectOpenCodePath(resolvedRoot, rel).present;
  for (const action of executionActions) {
    if (!openCodeWriteAction(action)) continue;
    if (dictGet(action, 'file') !== CLIENT_PATHS['opencode']) {
      throw new ValueError(
        `OpenCode write action targets ${dictGet(action, 'file')}; ` +
          'alternate OpenCode files are never rewritten — no files written',
      );
    }
    const canonicalPresent = openCodePathExists(CLIENT_PATHS['opencode']);
    const otherFiles = OPENCODE_PROJECT_PATHS.filter(
      (rel) => rel !== CLIENT_PATHS['opencode'] && openCodePathExists(rel),
    );
    if (!canonicalPresent && otherFiles.length) {
      throw new ValueError(
        `OpenCode project file ${otherFiles[0]} appeared or exists beside ` +
          'an absent opencode.json; creating a second OpenCode file is ' +
          'refused — no files written',
      );
    }
    const planFiles = dictGet(planDict, 'files') as Dict;
    const appeared = otherFiles.filter((rel) => {
      const meta = dictGet(planFiles, rel);
      return !isDict(meta) || dictGet(meta, 'present') !== true;
    });
    if (appeared.length) {
      throw new ValueError(
        `OpenCode project file ${appeared[0]} appeared after planning; ` +
          'rebuild the plan — no files written',
      );
    }
  }

  const current = new Map<string, string | null>();
  for (const [rel, meta] of dictItems(dictGet(planDict, 'files') as Dict)) {
    const path = join(resolvedRoot, rel);
    const isOpenCodePath = (OPENCODE_PROJECT_PATHS as readonly string[]).includes(rel);
    if (!isOpenCodePath && !isRelativeTo(resolvedRoot, resolvePath(path))) {
      throw new ValueError(
        `destination ${rel} resolves outside the project root` +
          ' (a symlinked component escapes the checkout);' +
          ' refusing — no files written',
      );
    }
    let present = false;
    let digest: string | null = null;
    let text: string | null = null;
    if (isOpenCodePath) {
      const state = inspectOpenCodePath(resolvedRoot, rel);
      present = state.present;
      digest = state.bytes === null
        ? null
        : `sha256:${createHash('sha256').update(state.bytes).digest('hex')}`;
      text = state.readable ? state.text : null;
      if (
        state.present &&
        !state.readable &&
        dictGet(meta as Dict, 'digest') !== null &&
        dictGet(meta as Dict, 'digest') !== undefined
      ) {
        throw new ValueError(
          `stale plan: ${rel} exists but cannot be re-read;` +
            ' rebuild the plan — no files written',
        );
      }
    } else {
      try {
        present = isFile(path);
        digest = present
          ? `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`
          : null;
      } catch (error) {
        if (!isOSError(error)) {
          throw error;
        }
        throw new ValueError(
          `stale plan: ${rel} exists but cannot be re-read;` +
            ' rebuild the plan — no files written',
        );
      }
      if (present) {
        try {
          text = readText(path);
        } catch (error) {
          if (!isOSError(error) && (error as Error)?.name !== 'UnicodeDecodeError') {
            throw error;
          }
          throw new ValueError(
            `stale plan: ${rel} exists but cannot be re-read as UTF-8 text;` +
              ' rebuild the plan — no files written',
          );
        }
      }
    }
    if (
      digest !== dictGet(meta as Dict, 'digest') ||
      present !== dictGet(meta as Dict, 'present')
    ) {
      throw new ValueError(
        `stale plan: ${rel} changed since the plan was built;` +
          ' rebuild the plan — no files written',
      );
    }
    current.set(rel, text);
  }
  for (const action of executionActions) {
    if (!openCodeWriteAction(action)) continue;
    const canonicalPresent = openCodePathExists(CLIENT_PATHS['opencode']);
    if (canonicalPresent && current.get(CLIENT_PATHS['opencode']) === null) {
      throw new ValueError(
        'opencode.json exists at write time but is not a regular readable ' +
          'file; rebuilding the plan is required — no files written',
      );
    }
  }
  for (const action of executionActions) {
    const kind = effectiveKind(action);
    if (kind !== 'add' && kind !== 'replace') continue;
    const ref = dictGet(action, 'local_config_ref');
    const cmdRef = dictGet(action, 'command_ref');
    const sourceRef = dictGet(action, 'source_ref');
    if (typeof ref === 'string') {
      writeEntries.set(
        action,
        localConfigWriteEntry(action, options?.machine),
      );
    } else if (typeof cmdRef === 'string') {
      writeEntries.set(
        action,
        commandRefWriteEntry(action, options?.machine),
      );
    } else if (isDict(sourceRef)) {
      writeEntries.set(
        action,
        sourceRefWriteEntry(action, resolvedRoot, machine),
      );
    }
  }
  for (const action of dictGet(planDict, 'actions') as Dict[]) {
    if (dictGet(action, 'personal') === true) enforcePersonalGit(resolvedRoot, action);
  }
  // The plan has no digest for the main checkout's settings, so read them again.
  const claudeWrites = executionActions.filter(
    (action) =>
      dictGet(action, 'client') === 'claude' &&
      !['skip', 'keep'].includes(effectiveKind(action)),
  );
  if (claudeWrites.length) {
    const block: Dict = new Map([['approvals', claudeApprovals(resolvedRoot)]]);
    const main = claudeMainCheckout(block);
    const refusal =
      (main === null ? null : (dictGet(main, 'error') as string | null)) ??
      claudeWrites
        .map((action) =>
          claudeMainRejection(block, dictGet(action, 'registration') as string))
        .find((message) => message !== null);
    if (refusal != null) {
      throw new ValueError(`${refusal}; refusing — no files written`);
    }
  }
  const [state, applied, skipped] = applyActions(
    executionPlan,
    current,
    options?.machine,
    writeEntries,
  );
  const writes = serializeWrites(state);
  const ownershipEntries = readPersonalOwnership(resolvedRoot);
  let ownershipTouched = false;
  for (const action of applied) {
    const original = (dictGet(planDict, 'actions') as Dict[]).find(
      (candidate) =>
        dictGet(candidate, 'service') === dictGet(action, 'service') &&
        dictGet(candidate, 'client') === dictGet(action, 'client') &&
        dictGet(candidate, 'registration') === dictGet(action, 'registration'),
    );
    if (
      original !== undefined &&
      dictGet(original, 'personal') === true &&
      isDict(dictGet(original, 'entry')) &&
      effectiveKind(original) === 'add'
    ) {
      ownershipEntries.set(
        `${dictGet(original, 'client')}/${dictGet(original, 'service')}`,
        new Map<string, unknown>([
          ['registration', dictGet(original, 'registration')],
          ['digest', dictGet(original, 'entry_digest')],
        ]),
      );
      ownershipTouched = true;
    }
  }
  if (ownershipTouched) {
    const ownershipText = personalOwnershipText(ownershipEntries);
    if (current.get(PERSONAL_OWNERSHIP) !== ownershipText) {
      writes.set(PERSONAL_OWNERSHIP, ownershipText);
    }
  }
  for (const rel of writes.keys()) refuseUnusualWritePath(resolvedRoot, rel);
  for (const [rel, text] of writes) {
    atomic(join(resolvedRoot, rel), text);
    dictSet(dictGet(planDict, 'files') as Dict, rel, new Map<string, unknown>([
      [
        'digest',
        `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`,
      ],
      ['present', true],
    ]));
  }
  for (const action of dictGet(planDict, 'actions') as Dict[]) {
    dictSet(action, 'applied', true);
  }
  return new Map<string, unknown>([
    ['refused', false],
    ['files_written', pySortedStrings(writes.keys())],
    ['applied', applied],
    ['skipped', skipped],
    ['external_deferred', externalDeferred],
  ]);
}

// --- Codex TOML rendering ----------------------------------------------------

function tomlValue(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return jsonDumps(value);
  if (
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    value instanceof PyFloat
  ) {
    return pyRepr(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => tomlValue(item)).join(', ')}]`;
  }
  throw new ValueError(`cannot render TOML value ${pyRepr(value)}`);
}

function codexBlock(name: string, entry: Dict): string {
  const lines = [`[mcp_servers.${jsonDumps(name)}]`];
  for (const [key, value] of dictItems(entry)) {
    lines.push(`${key} = ${tomlValue(value)}`);
  }
  return `${lines.join('\n')}\n`;
}

/** (segments, is_array) for a TOML table-header line, else `null`. */
function tomlKeyPath(line: string): [string[], boolean] | null {
  const stripped = line.replace(/^[ \t]+/, '');
  if (!stripped.startsWith('[')) return null;
  const array = stripped.startsWith('[[');
  let index = array ? 2 : 1;
  const segments: string[] = [];
  for (;;) {
    while (index < stripped.length && ' \t'.includes(stripped[index])) {
      index += 1;
    }
    if (index >= stripped.length) return null;
    const char = stripped[index];
    if (char === '"') {
      let cursor = index + 1;
      while (cursor < stripped.length && stripped[cursor] !== '"') {
        if (stripped[cursor] === '\\') cursor += 1;
        cursor += 1;
      }
      if (cursor >= stripped.length) return null;
      try {
        segments.push(jsonLoads(stripped.slice(index, cursor + 1)) as string);
      } catch (error) {
        if ((error as Error)?.name !== 'ValueError') throw error;
        segments.push(stripped.slice(index + 1, cursor));
      }
      index = cursor + 1;
    } else if (char === "'") {
      const cursor = stripped.indexOf("'", index + 1);
      if (cursor < 0) return null;
      segments.push(stripped.slice(index + 1, cursor));
      index = cursor + 1;
    } else if (char === ']') {
      if (array) {
        if (stripped.slice(index, index + 2) !== ']]') return null;
        index += 2;
      } else {
        index += 1;
      }
      const rest = stripped.slice(index).trim();
      return !rest || rest.startsWith('#') ? [segments, array] : null;
    } else {
      let cursor = index;
      while (
        cursor < stripped.length &&
        !'. \t]'.includes(stripped[cursor])
      ) {
        cursor += 1;
      }
      segments.push(stripped.slice(index, cursor));
      index = cursor;
    }
    while (index < stripped.length && ' \t'.includes(stripped[index])) {
      index += 1;
    }
    if (index < stripped.length && stripped[index] === '.') {
      index += 1;
    }
  }
}

// --- Command line interface (issue #107, slice 3) ------------------------------

/** Load one names-and-pointers JSON input file. */
function jsonFile(path: string, what: string): unknown {
  try {
    return jsonLoads(readText(path));
  } catch (error) {
    if (isOSError(error)) {
      throw new ValueError(
        `cannot read the ${what} file ${pyStrRepr(path)}:` +
          ` ${errorText(pyOsError(error))}`,
      );
    }
    if ((error as Error)?.name === 'ValueError') {
      throw new ValueError(
        `the ${what} file ${pyStrRepr(path)} is not valid JSON:` +
          ` ${errorText(error)}`,
      );
    }
    throw error;
  }
}

const PROG = 'agent-workflows.ts mcp_configure';
const USAGE = `usage: ${PROG} [-h] {check,plan,apply,harnesses,discover,adopt-manifest,add,t3-verify} ...`;
const CHECK_USAGE =
  `usage: ${PROG} check [-h] [--root ROOT] [--clients CLIENTS]\n` +
  '                              [--mapping MAPPING] [--machine MACHINE]\n' +
  '                              [--inventory INVENTORY] [--no-inventory]\n' +
  '                              [--machine-selections MACHINE_SELECTIONS]\n' +
  '                              [--t3-state T3_STATE]\n' +
  '                              [--t3-scope {project,environment}]';
const PLAN_USAGE =
  `usage: ${PROG} plan [-h] [--root ROOT] [--clients CLIENTS] --mapping\n` +
  '                             MAPPING [--machine MACHINE]\n' +
  '                             [--selections SELECTIONS] [--external EXTERNAL]\n' +
  '                             [--t3-state T3_STATE] [--inventory INVENTORY]\n' +
  '                             [--t3-scope {project,environment}]\n' +
  '                             [--machine-selections MACHINE_SELECTIONS] [--out OUT]';
const APPLY_USAGE =
  `usage: ${PROG} apply [-h] --plan PLAN_FILE [--confirm]\n` +
  '                             [--machine MACHINE]\n' +
  '                             [--machine-selections MACHINE_SELECTIONS]';
const HARNESSES_USAGE =
  `usage: ${PROG} harnesses [-h] [--root ROOT] [--format {json,summary}]`;
const DISCOVER_USAGE =
  `usage: ${PROG} discover [-h] [--root ROOT]\n` +
  '                               [--format {json,summary,machine}]';
const ADOPT_MANIFEST_USAGE =
  `usage: ${PROG} adopt-manifest [-h] [--root ROOT] --inventory INVENTORY\n` +
  '                                      --decisions DECISIONS\n' +
  '                                      [--selections-file SELECTIONS_FILE]\n' +
  '                                      [--confirm --preview-digest DIGEST]';
const T3_VERIFY_USAGE =
  `usage: ${PROG} t3-verify [-h] --plan PLAN_FILE --baseline-state BASELINE_STATE\n` +
  '                                --observed-state OBSERVED_STATE\n' +
  '                                [--mapping MAPPING] [--machine MACHINE]\n' +
  '                                [--selections SELECTIONS] [--inventory INVENTORY]\n' +
  '                                [--machine-selections MACHINE_SELECTIONS]';
const ADD_USAGE =
  `usage: ${PROG} add [-h] [--root ROOT] --input INPUT\n` +
  '                            [--selections-file SELECTIONS_FILE]\n' +
  '                            [--confirm --preview-digest DIGEST]';
const USAGES: Record<string, string> = {
  check: CHECK_USAGE,
  plan: PLAN_USAGE,
  apply: APPLY_USAGE,
  harnesses: HARNESSES_USAGE,
  discover: DISCOVER_USAGE,
  'adopt-manifest': ADOPT_MANIFEST_USAGE,
  add: ADD_USAGE,
  't3-verify': T3_VERIFY_USAGE,
};

/** Raised to unwind `parser.error`/`--help` through `main`. */
class ExitError extends Error {
  code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

function parserError(
  usage: string,
  prog: string,
  message: string,
): never {
  process.stderr.write(`${usage}\n${prog}: error: ${message}\n`);
  throw new ExitError(2);
}

const TOP_HELP =
  `${USAGE}\n\n` +
  "Inspect, plan and apply authorized project MCP client configuration. 'check'\n" +
  "is read-only; 'plan' emits an unconfirmed redacted plan; 'apply' executes only\n" +
  'a plan the owner confirmed.\n\n' +
  'positional arguments:\n' +
  '  {check,plan,apply,harnesses,discover,adopt-manifest,add,t3-verify}\n' +
  '    check             print the redacted classification report; writes nothing\n' +
  '    plan              emit a redacted, unconfirmed plan for owner review\n' +
  '    apply             execute a confirmed checkout plan file; refuses otherwise\n' +
  '    harnesses         detect installed MCP client harnesses; writes nothing\n' +
  '    discover          inventory MCP registrations read-only\n' +
  '    adopt-manifest    add explicitly confirmed entries to the project manifest\n' +
  '    add               preview or add one MCP service to project or personal config\n' +
  '    t3-verify         verify an interrupted agent-led T3 apply offline\n\n' +
  'options:\n' +
  '  -h, --help          show this help message and exit\n';

const CHECK_HELP =
  `${CHECK_USAGE}\n\n` +
  'options:\n' +
  '  -h, --help         show this help message and exit\n' +
  '  --root ROOT\n' +
  '  --clients CLIENTS  comma-separated clients (claude, codex, opencode,\n' +
  '                     antigravity, t3) or auto; defaults to auto (all\n' +
  '                     installed supported checkout harnesses); t3 must be\n' +
  '                     selected alone\n' +
  '  --mapping MAPPING  JSON file with the confirmed\n' +
  '                     service->client->registration names\n' +
  '  --machine MACHINE  JSON file describing this machine: present env-var names,\n' +
  '                     resolvable executables and local_config_refs details\n' +
  '  --inventory INVENTORY\n' +
  '                     redacted mcp-discovery JSON report. For checkout clients\n' +
  '                     it is used for undeclared registrations and its machine\n' +
  '                     descriptor is used when --machine is absent; without this\n' +
  '                     option check runs the same read-only discovery itself.\n' +
  '                     For --clients t3 it is the required checkout registration\n' +
  '                     inventory used for collision checks.\n' +
  '  --no-inventory     skip discovery and the undeclared comparison (checkout clients)\n' +
  '  --machine-selections MACHINE_SELECTIONS\n' +
  '                     machine-local selections file outside the checkout\n' +
  '                     (default: XDG agent-workflows/mcp-selections.json)\n' +
  '  --t3-state T3_STATE\n' +
  '                     JSON capture of T3 project and environment server state\n' +
  '  --t3-scope {project,environment}\n' +
  '                     T3 write scope (default: project)\n';

const PLAN_HELP =
  `${PLAN_USAGE}\n\n` +
  'options:\n' +
  '  -h, --help            show this help message and exit\n' +
  '  --root ROOT\n' +
  '  --clients CLIENTS     comma-separated clients (claude, codex, opencode,\n' +
  '                        antigravity, t3) or auto; defaults to auto (all\n' +
  '                        installed supported checkout harnesses); t3 must be\n' +
  '                        selected alone\n' +
  '  --mapping MAPPING     JSON file with the confirmed\n' +
  '                        service->client->registration names\n' +
  '  --machine MACHINE     JSON file describing this machine\n' +
  '  --selections SELECTIONS\n' +
  '                        JSON file naming the selected services; defaults to\n' +
  '                        every declared service\n' +
  '  --out OUT             write the plan to this file instead of stdout\n' +
  '  --machine-selections MACHINE_SELECTIONS\n' +
  '                        machine-local selections file outside the checkout\n' +
  '                        (default: XDG agent-workflows/mcp-selections.json)\n' +
  '  --external EXTERNAL   JSON file listing outside-helper checkout proposals\n' +
  '  --t3-state T3_STATE   JSON capture of T3 project and environment server state\n' +
  '  --inventory INVENTORY JSON checkout registration inventory for T3 collision checks\n' +
  '  --t3-scope {project,environment}\n' +
  '                        T3 write scope (default: project)\n';

const HARNESSES_HELP =
  `${HARNESSES_USAGE}\n\n` +
  'Detect installed MCP client harnesses and print a redacted, versioned report.\n' +
  'The probe is read-only: it inspects executable candidates on PATH and known\n' +
  'project/user configuration locations, never writes and never launches them.\n\n' +
  'options:\n' +
  '  -h, --help              show this help message and exit\n' +
  '  --root ROOT             project checkout root (default: .)\n' +
  '  --format {json,summary} output format (default: json)\n';

const DISCOVER_HELP =
  `${DISCOVER_USAGE}\n\n` +
  'Inventory project and user MCP registrations for detected supported clients.\n' +
  'The probe is read-only: it parses configuration, checks command resolution\n' +
  'lexically on PATH and checks referenced environment variables by name only.\n' +
  'The machine format prints only the generated check --machine descriptor.\n\n' +
  'options:\n' +
  '  -h, --help              show this help message and exit\n' +
  '  --root ROOT             project checkout root (default: .)\n' +
  '  --format {json,summary,machine}\n' +
  '                          output format (default: json)\n';

const APPLY_HELP =
  `${APPLY_USAGE}\n\n` +
  'options:\n' +
  '  -h, --help        show this help message and exit\n' +
  '  --plan PLAN_FILE  the reviewed checkout plan JSON file\n' +
  '  --confirm         the recorded explicit go-ahead after the owner reviewed\n' +
  '                    the plan\n' +
  '  --machine MACHINE   JSON file describing this machine, resolving\n' +
  '                      local_config_ref and command_ref values at apply time only\n' +
  '  --machine-selections MACHINE_SELECTIONS\n' +
  '                      machine-local selections file outside the checkout\n';

const ADOPT_MANIFEST_HELP =
  `${ADOPT_MANIFEST_USAGE}\n\n` +
  'Preview or append to .agents/mcp-requirements.json using confirmed\n' +
  'undeclared checkout registrations. Without --confirm the command prints the\n' +
  'exact JSON diffs and writes nothing. --confirm is the recorded explicit\n' +
  'go-ahead after the owner reviewed those diffs. Declined entries update only\n' +
  'the machine-local selections file, never a checkout selections copy.\n\n' +
  'options:\n' +
  '  -h, --help           show this help message and exit\n' +
  '  --root ROOT          project checkout root (default: .)\n' +
  '  --inventory INVENTORY\n' +
  '                       redacted mcp-discovery JSON report\n' +
  '  --decisions DECISIONS\n' +
  '                       versioned JSON per-entry adopt/decline decisions\n' +
  '  --selections-file SELECTIONS_FILE\n' +
  '                       machine-local mcp-selections.json override (tests or\n' +
  '                       reviewed nonstandard layouts); defaults to the user\n' +
  '                       configuration location outside every checkout\n' +
  '  --confirm            write only after the owner reviewed the preview diff\n' +
  '  --preview-digest DIGEST  digest printed by the reviewed preview (required with --confirm)\n';

const T3_VERIFY_HELP =
  `${T3_VERIFY_USAGE}\n\n` +
  'Verify an interrupted agent-led T3 apply offline. This writes nothing and\n' +
  'never calls T3; it compares the confirmed plan, baseline and observed state\n' +
  'captures, identity/access evidence and resolution inputs, then reports an\n' +
  'exact observable prefix, ambiguity, or a fresh-plan stop.\n\n' +
  'options:\n' +
  '  -h, --help          show this help message and exit\n' +
  '  --plan PLAN_FILE    the owner-confirmed T3 plan JSON file\n' +
  '  --baseline-state BASELINE_STATE\n' +
  '                      the reviewed T3 state capture used to build the plan\n' +
  '  --observed-state OBSERVED_STATE\n' +
  '                      a fresh T3 state capture after interruption\n' +
  '  --mapping MAPPING   the approved mapping input\n' +
  '  --machine MACHINE   the approved machine descriptor\n' +
  '  --selections SELECTIONS\n' +
  '                      the approved selections input, when one was used\n' +
  '  --inventory INVENTORY\n' +
  '                      the approved checkout inventory input\n' +
  '  --machine-selections MACHINE_SELECTIONS\n' +
  '                      machine-local selections file outside the checkout\n' +
  '                      (default: XDG agent-workflows/mcp-selections.json)\n';

const ADD_HELP =
  `${ADD_USAGE}\n\n` +
  'Preview or add one MCP service to either the project manifest\n' +
  '(.agents/mcp-requirements.json) or machine-local personal selections\n' +
  '(mcp-selections.json outside the checkout). Without --confirm the command\n' +
  'prints exact JSON diffs and writes nothing. --confirm requires the\n' +
  '--preview-digest from the reviewed preview. Client configuration still uses\n' +
  'the normal check, plan, and confirmed apply flow.\n\n' +
  'options:\n' +
  '  -h, --help           show this help message and exit\n' +
  '  --root ROOT          project checkout root (default: .)\n' +
  '  --input INPUT        versioned JSON add specification for one MCP service\n' +
  '  --selections-file SELECTIONS_FILE\n' +
  '                       machine-local mcp-selections.json override (tests or\n' +
  '                       reviewed nonstandard layouts); defaults to the user\n' +
  '                       configuration location outside every checkout\n' +
  '  --confirm            write only after the owner reviewed the preview diff\n' +
  '  --preview-digest DIGEST  digest printed by the reviewed preview (required with --confirm)\n';

function cliHelp(command: string | null): string {
  if (command === 'check') return CHECK_HELP;
  if (command === 'plan') return PLAN_HELP;
  if (command === 'apply') return APPLY_HELP;
  if (command === 'harnesses') return HARNESSES_HELP;
  if (command === 'discover') return DISCOVER_HELP;
  if (command === 'adopt-manifest') return ADOPT_MANIFEST_HELP;
  if (command === 'add') return ADD_HELP;
  if (command === 't3-verify') return T3_VERIFY_HELP;
  return TOP_HELP;
}

interface OptionSpec {
  names: string[];
  dest: string;
  takesValue: boolean;
}

const CHECK_OPTIONS: OptionSpec[] = [
  { names: ['-h', '--help'], dest: 'help', takesValue: false },
  { names: ['--root'], dest: 'root', takesValue: true },
  { names: ['--clients'], dest: 'clients', takesValue: true },
  { names: ['--mapping'], dest: 'mapping', takesValue: true },
  { names: ['--machine'], dest: 'machine', takesValue: true },
  { names: ['--inventory', '--t3-inventory', '--target-inventory'], dest: 'inventory', takesValue: true },
  { names: ['--no-inventory'], dest: 'no_inventory', takesValue: false },
  { names: ['--machine-selections'], dest: 'machine_selections', takesValue: true },
  { names: ['--t3-state'], dest: 't3_state', takesValue: true },
  { names: ['--t3-scope'], dest: 't3_scope', takesValue: true },
];
const PLAN_OPTIONS: OptionSpec[] = [
  { names: ['-h', '--help'], dest: 'help', takesValue: false },
  { names: ['--root'], dest: 'root', takesValue: true },
  { names: ['--clients'], dest: 'clients', takesValue: true },
  { names: ['--mapping'], dest: 'mapping', takesValue: true },
  { names: ['--machine'], dest: 'machine', takesValue: true },
  { names: ['--selections'], dest: 'selections', takesValue: true },
  { names: ['--external'], dest: 'external', takesValue: true },
  { names: ['--t3-state'], dest: 't3_state', takesValue: true },
  { names: ['--inventory', '--t3-inventory', '--target-inventory'], dest: 'inventory', takesValue: true },
  { names: ['--t3-scope'], dest: 't3_scope', takesValue: true },
  { names: ['--out'], dest: 'out', takesValue: true },
  { names: ['--machine-selections'], dest: 'machine_selections', takesValue: true },
];
const APPLY_OPTIONS: OptionSpec[] = [
  { names: ['-h', '--help'], dest: 'help', takesValue: false },
  { names: ['--plan'], dest: 'plan_file', takesValue: true },
  { names: ['--confirm'], dest: 'confirm', takesValue: false },
  { names: ['--machine'], dest: 'machine', takesValue: true },
  { names: ['--machine-selections'], dest: 'machine_selections', takesValue: true },
];
const HARNESSES_OPTIONS: OptionSpec[] = [
  { names: ['-h', '--help'], dest: 'help', takesValue: false },
  { names: ['--root'], dest: 'root', takesValue: true },
  { names: ['--format'], dest: 'format', takesValue: true },
];
const DISCOVER_OPTIONS: OptionSpec[] = [
  { names: ['-h', '--help'], dest: 'help', takesValue: false },
  { names: ['--root'], dest: 'root', takesValue: true },
  { names: ['--format'], dest: 'format', takesValue: true },
];
const ADOPT_MANIFEST_OPTIONS: OptionSpec[] = [
  { names: ['-h', '--help'], dest: 'help', takesValue: false },
  { names: ['--root'], dest: 'root', takesValue: true },
  { names: ['--inventory'], dest: 'inventory', takesValue: true },
  { names: ['--decisions'], dest: 'decisions', takesValue: true },
  { names: ['--selections-file'], dest: 'selections_file', takesValue: true },
  { names: ['--preview-digest'], dest: 'preview_digest', takesValue: true },
  { names: ['--confirm'], dest: 'confirm', takesValue: false },
];
const T3_VERIFY_OPTIONS: OptionSpec[] = [
  { names: ['-h', '--help'], dest: 'help', takesValue: false },
  { names: ['--plan'], dest: 'plan_file', takesValue: true },
  { names: ['--baseline-state'], dest: 'baseline_state', takesValue: true },
  { names: ['--observed-state'], dest: 'observed_state', takesValue: true },
  { names: ['--mapping'], dest: 'mapping', takesValue: true },
  { names: ['--machine'], dest: 'machine', takesValue: true },
  { names: ['--selections'], dest: 'selections', takesValue: true },
  { names: ['--inventory', '--t3-inventory', '--target-inventory'], dest: 'inventory', takesValue: true },
  { names: ['--machine-selections'], dest: 'machine_selections', takesValue: true },
];
const ADD_OPTIONS: OptionSpec[] = [
  { names: ['-h', '--help'], dest: 'help', takesValue: false },
  { names: ['--root'], dest: 'root', takesValue: true },
  { names: ['--input'], dest: 'input', takesValue: true },
  { names: ['--selections-file'], dest: 'selections_file', takesValue: true },
  { names: ['--preview-digest'], dest: 'preview_digest', takesValue: true },
  { names: ['--confirm'], dest: 'confirm', takesValue: false },
];
const COMMAND_OPTIONS: Record<string, OptionSpec[]> = {
  check: CHECK_OPTIONS,
  plan: PLAN_OPTIONS,
  apply: APPLY_OPTIONS,
  harnesses: HARNESSES_OPTIONS,
  discover: DISCOVER_OPTIONS,
  'adopt-manifest': ADOPT_MANIFEST_OPTIONS,
  add: ADD_OPTIONS,
  't3-verify': T3_VERIFY_OPTIONS,
};

/**
 * argparse's `_parse_optional` classification: a `-`-leading token is a
 * value when it is `-` alone, a negative number (this parser has no
 * negative-number options) or contains a space.
 */
function isOptionLike(token: string): boolean {
  if (!token.startsWith('-') || token === '-') return false;
  if (/^-\d+$|^-\d*\.\d+$/.test(token)) return false;
  if (token.includes(' ')) return false;
  return true;
}

function optionLabel(option: OptionSpec): string {
  return option.names.join('/');
}

function parseArgs(
  argv: string[],
  options: OptionSpec[],
  usage: string,
  command: string,
): { values: Record<string, unknown>; extras: string[] } {
  const prog = `${PROG} ${command}`;
  const values: Record<string, unknown> = {};
  const extras: string[] = [];
  let index = 0;
  let pastSeparator = false;
  while (index < argv.length) {
    const arg = argv[index];
    index += 1;
    if (pastSeparator) {
      extras.push(arg);
      continue;
    }
    if (arg === '--') {
      pastSeparator = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const optName = eq < 0 ? arg : arg.slice(0, eq);
      const explicit = eq < 0 ? undefined : arg.slice(eq + 1);
      let option = options.find((o) => o.names.includes(optName));
      if (option === undefined) {
        const matched = options.flatMap((o) =>
          o.names.filter((name) => name.startsWith(optName)),
        );
        const candidates = options.filter((o) =>
          o.names.some((name) => matched.includes(name)),
        );
        if (candidates.length === 1) {
          option = candidates[0];
        } else if (candidates.length > 1) {
          parserError(
            usage,
            prog,
            `ambiguous option: ${optName} could match ${matched.join(', ')}`,
          );
        } else {
          extras.push(arg);
          continue;
        }
      }
      if (option.dest === 'help') {
        if (explicit !== undefined) {
          parserError(
            usage,
            prog,
            `argument ${optionLabel(option)}: ignored explicit argument` +
              ` ${pyRepr(explicit)}`,
          );
        }
        process.stdout.write(cliHelp(command));
        throw new ExitError(0);
      }
      if (!option.takesValue) {
        if (explicit !== undefined) {
          parserError(
            usage,
            prog,
            `argument ${optionLabel(option)}: ignored explicit argument` +
              ` ${pyRepr(explicit)}`,
          );
        }
        values[option.dest] = true;
        continue;
      }
      let value = explicit;
      if (value === undefined) {
        const next = argv[index];
        if (next === undefined || next === '--' || isOptionLike(next)) {
          parserError(
            usage,
            prog,
            `argument ${optionLabel(option)}: expected one argument`,
          );
        }
        value = next;
        index += 1;
      }
      values[option.dest] = value;
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      // `_parse_optional` for the parser's only short option: an exact
      // `-h` reaches the help action; anything else is unrecognized.
      if (arg === '-h') {
        process.stdout.write(cliHelp(command));
        throw new ExitError(0);
      }
      extras.push(arg);
      continue;
    }
    extras.push(arg);
  }
  return { values, extras };
}

/** The confirmed `--clients` list or a usage error. */
function cliClients(raw: string): string[] {
  const clients = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part);
  const unknown = clients.filter(
    (client) => client !== 't3' && !Object.hasOwn(CLIENT_PATHS, client),
  );
  if (!clients.length || unknown.length) {
    parserError(
      USAGE,
      PROG,
      `--clients must name supported clients` +
        ` (${[...Object.keys(CLIENT_PATHS), 't3'].join(', ')}); got ${pyStrRepr(raw)}`,
    );
  }
  return clients;
}

function parseCliClients(raw: string | undefined): string[] | 'auto' {
  if (raw === undefined || raw.trim() === 'auto') return 'auto';
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part);
  if (parts.includes('auto')) {
    parserError(
      USAGE,
      PROG,
      "--clients 'auto' cannot be combined with explicit client names",
    );
  }
  return cliClients(raw);
}

/** Every service the manifest declares; empty when none is readable. */
function defaultSelections(root: string): string[] {
  let manifest: Map<string, unknown> | null;
  try {
    manifest = mcpRequirements.loadManifest(root);
  } catch (error) {
    if ((error as Error)?.name !== 'ValueError') throw error;
    return [];
  }
  if (manifest === null) return [];
  return (dictGet(manifest, 'services') as Dict[]).map(
    (service) => dictGet(service, 'id') as string,
  );
}

/** Thin CLI over the library functions; exit 0 ok, 1 refusal, 2 usage. */
function cliT3Scope(
  raw: string | undefined,
  usage: string,
  prog: string,
): 'project' | 'environment' | undefined {
  if (raw === undefined) return undefined;
  if (raw !== 'project' && raw !== 'environment') {
    parserError(
      usage,
      prog,
      `argument --t3-scope: invalid choice: ${pyStrRepr(raw)}` +
        ' (choose from project, environment)',
    );
  }
  return raw;
}

function validateCliT3Options(
  clients: string[],
  values: Record<string, unknown>,
  usage: string,
  prog: string,
): void {
  const t3Only: Array<[string, string]> = [
    ['t3_state', '--t3-state'],
    ['t3_scope', '--t3-scope'],
  ];
  const supplied = t3Only.filter(([key]) => values[key] !== undefined);
  const selected = clients.includes('t3');
  if (!selected && supplied.length) {
    parserError(
      usage,
      prog,
      `argument ${supplied[0][1]}: only valid when --clients t3`,
    );
  }
  if (selected) {
    const missing: string[] = [];
    if (values['t3_state'] === undefined) missing.push('--t3-state');
    if (values['inventory'] === undefined) missing.push('--inventory');
    if (missing.length) {
      parserError(
        usage,
        prog,
        `the following arguments are required when --clients t3: ${missing.join(', ')}`,
      );
    }
  }
}

function runMain(argv: string[]): number {
  // Top-level parse: option-like tokens before the subcommand are parsed
  // against the main parser's options (`-h` fires immediately, the rest
  // become extras); the first non-option token — or the token after a
  // `--` separator — is the subcommand. argparse checks required actions
  // before reporting extras, so a missing `command` wins over
  // `unrecognized arguments`.
  const topExtras: string[] = [];
  let command: string | null = null;
  let index = 0;
  while (index < argv.length) {
    const token = argv[index];
    index += 1;
    if (token === '--') {
      if (index < argv.length) {
        command = argv[index];
        index += 1;
      }
      break;
    }
    if (!isOptionLike(token)) {
      command = token;
      break;
    }
    if (token === '-h' || token === '--help') {
      process.stdout.write(TOP_HELP);
      throw new ExitError(0);
    }
    if (token.startsWith('--help=')) {
      parserError(
        USAGE,
        PROG,
        `argument -h/--help: ignored explicit argument` +
          ` ${pyRepr(token.slice('--help='.length))}`,
      );
    }
    topExtras.push(token);
  }
  if (command === null) {
    parserError(USAGE, PROG, 'the following arguments are required: command');
  }
  if (!Object.hasOwn(COMMAND_OPTIONS, command)) {
    parserError(
      USAGE,
      PROG,
      `argument command: invalid choice: ${pyStrRepr(command)}` +
        ' (choose from check, plan, apply, harnesses, discover, adopt-manifest, add, t3-verify)',
    );
  }
  const usage = USAGES[command];
  const { values, extras } = parseArgs(
    argv.slice(index),
    COMMAND_OPTIONS[command],
    usage,
    command,
  );
  const prog = `${PROG} ${command}`;
  // Subparser required-argument errors fire before the main parser's
  // `unrecognized arguments` report.
  if (command === 'plan' && values['mapping'] === undefined) {
    parserError(
      usage,
      prog,
      'the following arguments are required: --mapping',
    );
  }
  if (command === 'apply' && values['plan_file'] === undefined) {
    parserError(
      usage,
      prog,
      'the following arguments are required: --plan',
    );
  }
  if (command === 'adopt-manifest') {
    const missing = [];
    if (values['inventory'] === undefined) missing.push('--inventory');
    if (values['decisions'] === undefined) missing.push('--decisions');
    if (missing.length) {
      parserError(
        usage,
        prog,
        `the following arguments are required: ${missing.join(', ')}`,
      );
    }
  }
  if (command === 'add' && values['input'] === undefined) {
    parserError(
      usage,
      prog,
      'the following arguments are required: --input',
    );
  }
  if (command === 't3-verify') {
    const required: string[] = [];
    for (const [key, label] of [
      ['plan_file', '--plan'],
      ['baseline_state', '--baseline-state'],
      ['observed_state', '--observed-state'],
      ['mapping', '--mapping'],
      ['machine', '--machine'],
    ] as Array<[string, string]>) {
      if (values[key] === undefined) required.push(label);
    }
    if (required.length) {
      parserError(
        usage,
        prog,
        `the following arguments are required: ${required.join(', ')}`,
      );
    }
  }
  const allExtras = [...topExtras, ...extras];
  if (allExtras.length) {
    parserError(
      USAGE,
      PROG,
      `unrecognized arguments: ${allExtras.join(' ')}`,
    );
  }
  try {
    if (command === 'harnesses') {
      const format = (values['format'] as string | undefined) ?? 'json';
      if (format !== 'json' && format !== 'summary') {
        parserError(
          usage,
          prog,
          `argument --format: invalid choice: ${pyStrRepr(format)}` +
            ' (choose from json, summary)',
        );
      }
      const report = detectHarnesses({
        root: (values['root'] as string | undefined) ?? '.',
      });
      if (format === 'json') process.stdout.write(`${jsonDumps(report)}\n`);
      else process.stdout.write(formatHarnessSummary(report));
      return 0;
    }
    if (command === 'discover') {
      const format = (values['format'] as string | undefined) ?? 'json';
      if (format !== 'json' && format !== 'summary' && format !== 'machine') {
        parserError(
          usage,
          prog,
          `argument --format: invalid choice: ${pyStrRepr(format)}` +
            ' (choose from json, summary, machine)',
        );
      }
      const report = discoverMcpRegistrations({
        root: (values['root'] as string | undefined) ?? '.',
      });
      if (format === 'json') process.stdout.write(`${jsonDumps(report)}\n`);
      else if (format === 'machine') {
        process.stdout.write(`${jsonDumps(report.machine)}\n`);
      } else process.stdout.write(formatDiscoverySummary(report));
      return 0;
    }
    if (command === 'check') {
      const root = (values['root'] as string | undefined) ?? '.';
      const parsedClients = parseCliClients(values['clients'] as string | undefined);
      const explicitList = parsedClients === 'auto' ? [] : parsedClients;
      validateCliT3Options(explicitList, values, usage, prog);
      if (values['inventory'] !== undefined && values['no_inventory'] === true) {
        parserError(usage, prog, '--inventory and --no-inventory are mutually exclusive');
      }
      const isT3 = explicitList.includes('t3');
      const inventory =
        values['inventory'] !== undefined
          ? jsonFile(values['inventory'] as string, 'inventory')
          : values['no_inventory'] === true || isT3
            ? undefined
            : discoverMcpRegistrations({ root });
      const harnessDetection = isT3
        ? undefined
        : (extractHarnessDetection(inventory) ??
            (parsedClients === 'auto' ? detectHarnesses({ root }) : undefined));
      let machine =
        values['machine'] !== undefined
          ? (jsonFile(values['machine'] as string, 'machine') as Dict)
          : undefined;
      if (!isT3 && machine === undefined && inventory !== undefined && isDict(inventory)) {
        const embedded = dictGetOr(inventory, 'machine', undefined);
        if (isDict(embedded)) machine = embedded;
      }
      const machineSelectionsPath =
        (values['machine_selections'] as string | undefined) ?? defaultSelectionsPath();
      assertOutsideCheckout(root, machineSelectionsPath);
      const machineSelections = readSelections(machineSelectionsPath);
      const report = assess(
        root,
        {
          machine,
          machineSelections,
          mapping:
            values['mapping'] !== undefined
              ? jsonFile(values['mapping'] as string, 'mapping')
              : undefined,
          clients: parsedClients,
          harnessDetection,
          inventory,
          t3State:
            values['t3_state'] !== undefined
              ? jsonFile(values['t3_state'] as string, 't3 state')
              : undefined,
          t3Inventory:
            values['inventory'] !== undefined
              ? jsonFile(values['inventory'] as string, 'inventory')
              : undefined,
          t3Scope: cliT3Scope(values['t3_scope'] as string | undefined, usage, prog),
        },
      );
      console.log(jsonDumps(report));
      return 0;
    }
    if (command === 'add') {
      const root = (values['root'] as string | undefined) ?? '.';
      const selectionsPath =
        (values['selections_file'] as string | undefined) ?? defaultSelectionsPath();
      assertOutsideCheckout(root, selectionsPath);
      const snapshot = readSelectionsSnapshot(selectionsPath);
      const preview = buildMcpAdd({
        root,
        input: jsonFile(values['input'] as string, 'add input'),
        selections: snapshot.selections,
        selectionsPresent: snapshot.present,
      });
      const previewDigest = 'sha256:' + createHash('sha256')
        .update(jsonDumps([resolve(root), resolve(selectionsPath), preview]))
        .digest('hex');
      if (values['confirm'] !== true) {
        process.stdout.write(`${jsonDumps({ ...preview, preview_digest: previewDigest })}\n`);
        return 0;
      }
      if (values['preview_digest'] !== previewDigest) {
        throw new ValueError(
          'confirmation requires the digest of the reviewed preview; regenerate and review the diff before applying',
        );
      }
      let outcome;
      if (preview.selections.json_diff.length > 0) {
        const lock = `${selectionsPath}.lock`;
        mkdirSync(dirname(lock), { recursive: true });
        try {
          mkdirSync(lock);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new ValueError(
              `machine selections lock ${lock} is already held; retry after the concurrent operation finishes`,
            );
          }
          throw error;
        }
        try {
          outcome = applyMcpAdd(preview, { root, selectionsPath });
        } finally {
          rmdirSync(lock);
        }
      } else {
        outcome = applyMcpAdd(preview, { root, selectionsPath });
      }
      process.stdout.write(`${jsonDumps(outcome)}\n`);
      return 0;
    }
    if (command === 'adopt-manifest') {
      const root = (values['root'] as string | undefined) ?? '.';
      const selectionsPath =
        (values['selections_file'] as string | undefined) ??
        defaultSelectionsPath();
      assertOutsideCheckout(root, selectionsPath);
      const selections = readSelections(selectionsPath);
      const preview = buildManifestAdoption({
        root,
        inventory: jsonFile(values['inventory'] as string, 'inventory'),
        decisions: jsonFile(values['decisions'] as string, 'adoption decisions'),
        selections,
      });
      const previewDigest = 'sha256:' + createHash('sha256')
        .update(jsonDumps([resolve(root), resolve(selectionsPath), preview]))
        .digest('hex');
      if (values['confirm'] !== true) {
        process.stdout.write(`${jsonDumps({ ...preview, preview_digest: previewDigest })}\n`);
        return 0;
      }
      if (values['preview_digest'] !== previewDigest) {
        throw new ValueError(
          'confirmation requires the digest of the reviewed preview; regenerate and review the diff before applying',
        );
      }
      const apply = () => applyManifestAdoption(preview, { root, selectionsPath });
      let outcome;
      if (preview.selections.json_diff.length) {
        const lock = `${selectionsPath}.lock`;
        mkdirSync(dirname(lock), { recursive: true });
        mkdirSync(lock);
        try {
          if (jsonDumps(readSelections(selectionsPath)) !== jsonDumps(selections)) {
            throw new ValueError('machine selections changed since preview; review a fresh diff before applying');
          }
          outcome = apply();
        } finally {
          rmdirSync(lock);
        }
      } else {
        outcome = apply();
      }
      process.stdout.write(`${jsonDumps(outcome)}\n`);
      return 0;
    }
    if (command === 't3-verify') {
      const planInput = jsonFile(values['plan_file'] as string, 'plan');
      const machineSelectionsPath =
        (values['machine_selections'] as string | undefined) ?? defaultSelectionsPath();
      if (isDict(planInput) && typeof dictGet(planInput, 'root') === 'string') {
        assertOutsideCheckout(dictGet(planInput, 'root') as string, machineSelectionsPath);
      }
      const machineSelections = readSelections(machineSelectionsPath);
      const verdict = verifyT3Recovery(
        planInput,
        jsonFile(values['baseline_state'] as string, 'baseline state'),
        jsonFile(values['observed_state'] as string, 'observed state'),
        {
          mapping: jsonFile(values['mapping'] as string, 'mapping'),
          selections:
            values['selections'] !== undefined
              ? jsonFile(values['selections'] as string, 'selections')
              : undefined,
          machine: jsonFile(values['machine'] as string, 'machine') as Dict,
          inventory:
            values['inventory'] !== undefined
              ? jsonFile(values['inventory'] as string, 'inventory')
              : undefined,
          machineSelections,
        },
      );
      console.log(jsonDumps(verdict));
      return 0;
    }
    if (command === 'plan') {
      const root = (values['root'] as string | undefined) ?? '.';
      const parsedClients = parseCliClients(values['clients'] as string | undefined);
      const explicitList = parsedClients === 'auto' ? [] : parsedClients;
      validateCliT3Options(explicitList, values, usage, prog);
      if (!explicitList.includes('t3') && values['inventory'] !== undefined) {
        parserError(usage, prog, 'argument --inventory: only valid for plan when --clients t3');
      }
      const harnessDetection =
        parsedClients === 'auto' ? detectHarnesses({ root }) : undefined;
      const resolvedClients =
        parsedClients === 'auto'
          ? installedSupportedClients(harnessDetection as HarnessDetectionReport)
          : parsedClients;
      const machineSelectionsPath =
        (values['machine_selections'] as string | undefined) ?? defaultSelectionsPath();
      assertOutsideCheckout(root, machineSelectionsPath);
      const machineSelections = readSelections(machineSelectionsPath);
      let selections: unknown;
      if (values['selections'] !== undefined) {
        selections = jsonFile(values['selections'] as string, 'selections');
      } else {
        const defaults = defaultSelections(root);
        const personalIds = Object.keys(machineSelections.personal).filter((id) =>
          machineSelections.personal[id].clients.t3 !== undefined ||
          resolvedClients.some((client) => (machineSelections.personal[id].clients as Record<string, PersonalClientSelection | undefined>)[client] !== undefined),
        );
        selections = Array.isArray(defaults)
          ? [...new Set([...defaults, ...personalIds])]
          : defaults;
      }
      const plan = buildPlan(
        root,
        jsonFile(values['mapping'] as string, 'mapping'),
        selections,
        {
          machine:
            values['machine'] !== undefined
              ? (jsonFile(values['machine'] as string, 'machine') as Dict)
              : undefined,
          clients: parsedClients,
          harnessDetection,
          machineSelections,
          external:
            values['external'] !== undefined
              ? (jsonFile(values['external'] as string, 'external') as unknown[])
              : undefined,
          t3State:
            values['t3_state'] !== undefined
              ? jsonFile(values['t3_state'] as string, 't3 state')
              : undefined,
          t3Inventory:
            values['inventory'] !== undefined
              ? jsonFile(values['inventory'] as string, 'inventory')
              : undefined,
          t3Scope: cliT3Scope(values['t3_scope'] as string | undefined, usage, prog),
        },
      );
      const text = `${jsonDumps(plan)}\n`;
      if (values['out'] !== undefined) {
        writeFileSync(values['out'] as string, text);
      } else {
        process.stdout.write(text);
      }
      return 0;
    }
    if (values['confirm'] !== true) {
      console.error(
        'refused: apply requires --confirm — the recorded ' +
          'explicit go-ahead after the owner reviewed the plan; ' +
          'no files written',
      );
      return 1;
    }
    const plan = jsonFile(values['plan_file'] as string, 'plan');
    const machineSelectionsPath =
      (values['machine_selections'] as string | undefined) ?? defaultSelectionsPath();
    const needsMachineSelections =
      isDict(plan) &&
      Array.isArray(dictGet(plan, 'actions')) &&
      (dictGet(plan, 'actions') as unknown[]).some(
        (action) => isDict(action) && dictGet(action, 'personal') === true,
      );
    let machineSelections = emptySelections();
    if (needsMachineSelections) {
      if (isDict(plan) && typeof dictGet(plan, 'root') === 'string') {
        assertOutsideCheckout(dictGet(plan, 'root') as string, machineSelectionsPath);
      }
      machineSelections = readSelections(machineSelectionsPath);
    }
    const outcome = apply(plan, undefined, {
      machine:
        values['machine'] !== undefined
          ? (jsonFile(values['machine'] as string, 'machine') as Dict)
          : undefined,
      machineSelections,
    });
    // Refresh the plan file in place so a re-run is a verified no-op:
    // destination digests and 'applied' markers now reflect reality.
    writeFileSync(values['plan_file'] as string, `${jsonDumps(plan)}\n`);
    console.log(jsonDumps(outcome));
    return 0;
  } catch (error) {
    if ((error as Error)?.name === 'ValueError') {
      console.error(`refused: ${errorText(error)}`);
      return 1;
    }
    throw error;
  }
}

export function main(argv: string[] = process.argv.slice(2)): number {
  try {
    return runMain(argv);
  } catch (error) {
    if (error instanceof ExitError) return error.code;
    throw error;
  }
}

// `if __name__ == "__main__"`: Node resolves the invoked entry to its
// real path for import.meta.url while argv[1] keeps the typed spelling,
// so an invocation through a symlink must be resolved before comparing.
if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolvePath(process.argv[1])).href
) {
  process.exitCode = main();
}
