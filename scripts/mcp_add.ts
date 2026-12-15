/**
 * Generic owner-reviewed `mcp_configure add` flow (issue #91).
 *
 * One guided flow adds any MCP service without hand-authored JSON: a
 * project service appends a reviewed entry to `.agents/mcp-requirements.json`
 * (portable HTTPS endpoint or `local_config_ref`/`command_ref` references
 * only); a personal service appends a reviewed entry to the machine-local
 * `mcp-selections.json` outside every checkout. The retired library catalog
 * carried vendor recipes; this engine carries only the reviewed `--spec`.
 *
 * `buildMcpAdd` writes nothing. It validates the spec, refuses duplicates
 * and cross-layer conflicts with zero writes, resolves ergonomic `guidance`
 * defaults, performs a read-only executable resolution check for personal
 * stdio commands, and returns the exact write documents plus a fully
 * redacted preview. Private endpoints, local paths, command arguments and
 * credential values never appear in the preview, notes or any thrown error:
 * URLs are validated before `mcpRequirements.diagnostics` sees them and
 * every refusal renders endpoints through `redactedEndpointUrl` and command
 * tokens through `redactCommandToken`.
 *
 * `applyMcpAdd` re-verifies both before-digests, enforces append-only
 * manifest growth plus `mcpRequirements.diagnostics`, and writes each file
 * atomically. The CLI binds the call to the reviewed preview digest; a
 * changed spec, file or preview refuses with no writes. Host applications
 * are never installed and OAuth flows are never signed into.
 */
import { createHash } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import * as mcpRequirements from './mcp_requirements.ts';
import { pyUrlsplit } from './lib/pyurl.ts';
import { jsonDiff } from './mcp_manifest_adoption.ts';
import {
  endpointReport,
  redactedEndpointUrl,
  redactCommandToken,
  SIMPLE_CLI_FLAG,
} from './lib/mcp_redaction.ts';
import {
  assertOutsideCheckout,
  readSelections,
  SELECTION_CLIENTS,
  validateSelections,
  withPersonalSelection,
  writeSelections,
  type McpSelections,
  type PersonalClientSelection,
  type PersonalRemoteAuth,
  type PersonalServiceSelection,
  type SelectionClient,
} from './mcp_selections.ts';
import { atomicWrite } from './lib/atomic.ts';
import { ValueError } from './lib/pyerrors.ts';
import { pyJson } from './lib/pyjson.ts';

export const ADD_KIND = 'mcp-service-add';
export const ADD_VERSION = 1;

type JsonObject = Record<string, unknown>;

const SERVICE_ID = /^[a-z][a-z0-9-]*$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const WORKFLOW = /^(?:\*|[a-z][a-z0-9-]*)$/;
const COMMAND_REF = /^[A-Za-z][A-Za-z0-9_.-]*$/;
const NO_CONTROLS = /^[^\x00-\x1f\x7f]+$/;
const WINDOWS_DRIVE = /[A-Za-z]:[/\\]/;
const VISIBLE_TEXT =
  /[^\t-\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;
const MANIFEST_URL =
  /^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)*(?::[0-9]*)?(?:\/[^#?]*)?$/;
const CHECKOUT_CLIENT_ORDER = ['claude', 'codex', 'opencode', 'antigravity'] as const;
const CLIENT_GUIDANCE: Record<string, string> = {
  claude: 'claude.md',
  codex: 'codex.md',
  opencode: 'opencode.md',
  antigravity: 'antigravity.md',
};

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toPlain(value: unknown): unknown {
  if (value instanceof Map) {
    return Object.fromEntries(
      [...value.entries()].map(([key, member]) => [key, toPlain(member)]),
    );
  }
  if (Array.isArray(value)) return value.map(toPlain);
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, member]) => [key, toPlain(member)]),
    );
  }
  if (typeof value === 'bigint') return Number(value);
  return value;
}

/** Refuse keys outside `allowed`; the spec is additionalProperties:false. */
function onlyKeys(value: JsonObject, allowed: string[], where: string): void {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length) {
    throw new ValueError(
      `${where}: unexpected field(s) present; allowed fields are ${allowed.join(', ')}`,
    );
  }
}

function requireKeys(value: JsonObject, required: string[], where: string): void {
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      throw new ValueError(`${where}: missing required field '${key}'`);
    }
  }
}

function clientOf(value: unknown, where: string): SelectionClient {
  if (
    typeof value !== 'string' ||
    !(SELECTION_CLIENTS as readonly string[]).includes(value)
  ) {
    throw new ValueError(
      `${where}: client must be one of ${SELECTION_CLIENTS.join(', ')}`,
    );
  }
  return value as SelectionClient;
}

/**
 * Literal-credential shapes refused in personal URLs and persisted
 * command/client arguments: token-like query keys, credential-bearing
 * flag assignments, Authorization headers, `ENV=value` credential
 * assignments and common literal token formats (Bearer, `sk-`, GitHub
 * `gh*_`, JWT). Nothing matched here is ever echoed — owners sometimes
 * paste a secret by mistake.
 */
const CREDENTIAL_PARAM_KEY =
  /^(?:.*[-_ ])?(?:(?:api|access|secret|private|signing|auth)[-_ ]?key|apikey|token|access[-_ ]?token|refresh[-_ ]?token|auth|authorization|bearer|secret|client[-_ ]?secret|pass(?:word|wd|phrase)?|pwd|cookie|credential|credentials|session(?:[_-]?id)?|jwt|pat|key)$/i;
const CAMEL_CREDENTIAL_KEY =
  /(?:^|[a-z0-9])(?:ApiKey|AccessKey|SecretKey|PrivateKey|SigningKey|AuthKey|SessionId|Token|Auth|Authorization|Bearer|Secret|Pass(?:word|wd|phrase)?|Pwd|Cookie|Credential|Credentials|Jwt|Pat)$/;
const STRICT_CAMEL_CREDENTIAL_KEY =
  /^(?:api|access|secret|private|signing|auth)Key$|^sessionId$/;
const CREDENTIAL_FLAG_NAME =
  /^(?:[A-Za-z0-9_-]*[-_])?(?:token|(?:api|access|secret|private|signing|auth)[-_]?key|apikey|secret|pass(?:word|wd|phrase)?|pwd|cookie|auth|authorization|bearer|credential|credentials|session[-_]?id|pat|jwt)$/i;
const COMPOUND_CREDENTIAL_NAME =
  /^[A-Za-z0-9_-]*(?:token|(?:api|access|secret|private|signing)[-_]?key|secret|password|passwd|passphrase|authorization|bearer|credential|credentials|session[-_]?id)$/i;
const ENV_CREDENTIAL =
  /^(?:(?:[A-Za-z_][A-Za-z0-9_]*)?(?:TOKEN|API_?KEY|SECRET|PASS(?:WORD|WD|PHRASE)?|COOKIE|(?<![Oo])AUTH(?:ORIZATION)?|BEARER|CREDENTIAL|PRIVATE_?KEY|SESSION_?ID)|(?:[A-Za-z_][A-Za-z0-9_]*_)?(?:PAT|JWT|PWD))=.+/i;
const ENV_REF_IN_BEARER =
  '\\$(?:[A-Z][A-Z0-9_]*|\\{[A-Z][A-Z0-9_]*\\}|\\{env:[A-Z][A-Z0-9_]*\\}|env:[A-Z][A-Z0-9_]*)(?=$|[\\s`"\'()\\[\\]{}<>,;])' +
  '|\\{env:[A-Z][A-Z0-9_]*\\}(?=$|[\\s`"\'()\\[\\]{}<>,;])' +
  '|%[A-Z][A-Z0-9_]*%(?=$|[\\s`"\'()\\[\\]{}<>,;])';
const TOKEN_BODY =
  '(?:' +
  'bearer\\s+(?:[`"\']\\s*)?(?!(?:auth(?:entication)?|flow|mode|scheme|support|headers?)(?:[^A-Za-z0-9_-]|$)|' +
  ENV_REF_IN_BEARER +
  ')[^\\s`"\'()\\[\\]{}<>,;]+' +
  '|sk-[A-Za-z0-9_-]{6,}' +
  '|(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{6,}' +
  '|gh[pousr]_[A-Za-z0-9]{6,}' +
  '|github_pat_[A-Za-z0-9_]{10,}' +
  '|glpat-[A-Za-z0-9_-]{6,}' +
  '|xox[baprs]-[A-Za-z0-9-]{6,}' +
  '|AKIA[0-9A-Z]{16}' +
  '|eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)?' +
  ')';
const LITERAL_CREDENTIAL = new RegExp(`^${TOKEN_BODY}$`, 'i');
const EMBEDDED_CREDENTIAL_TOKEN = new RegExp(
  `(?:^|[^A-Za-z0-9])${TOKEN_BODY}(?=$|[^A-Za-z0-9_])`,
  'i',
);
const CREDENTIAL_HEADER_KEY =
  '(?:(?:proxy-)?authorization|(?:set-)?cookie|[A-Za-z0-9-]*-(?:api-?key|auth(?:orization)?|token|secret|pass(?:word|wd|phrase)?|session(?:-?id)?|credential|cookie)|api-?key|private-token|session-?id)';
const CREDENTIAL_HEADER_RE = new RegExp(`^(${CREDENTIAL_HEADER_KEY})\\s*:(.*)$`, 'i');
const EMBEDDED_CREDENTIAL_HEADER_RE = new RegExp(
  `(?:^|:)${CREDENTIAL_HEADER_KEY}\\s*:`,
  'i',
);
const INLINE_HEADER_FLAG_RE = /^(?:-H[=:]?|--header[=:])(.+)$/;
const GENERIC_ROUTE_PREFIX = /^(?:auth|session)$/i;
const TOKEN_ROUTE_NEXT = /^(?:refresh|revoke|introspect|verify)$/i;

function isSimpleCredentialName(name: string): boolean {
  if (
    /^(?:[A-Za-z0-9_-]*[-_])?oauth2?$/i.test(name) ||
    /[a-z0-9]Oauth2?$/.test(name)
  ) {
    return false;
  }
  return (
    CREDENTIAL_FLAG_NAME.test(name) ||
    CAMEL_CREDENTIAL_KEY.test(name) ||
    STRICT_CAMEL_CREDENTIAL_KEY.test(name) ||
    COMPOUND_CREDENTIAL_NAME.test(name)
  );
}

const LOGGING_LEVEL_KEY_RE = /^logging\.level\./i;
const LOGGING_LEVEL_VALUE_RE = /^(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|OFF|ALL)$/i;

function parseStructuredPropertyKey(
  name: string,
): { outsideParts: string[]; bracketKeys: string[] } | null {
  if (!name.includes('.') && !name.includes('[')) return null;
  if (/[\s;|&()`"'=:]/.test(name)) return null;
  let outside = '';
  const bracketKeys: string[] = [];
  let bracketDepth = 0;
  let currentBracket = '';
  for (let i = 0; i < name.length; i += 1) {
    const ch = name[i];
    if (ch === '[') {
      if (bracketDepth > 0) currentBracket += ch;
      bracketDepth += 1;
    } else if (ch === ']') {
      if (bracketDepth === 0) return null;
      bracketDepth -= 1;
      if (bracketDepth === 0) {
        bracketKeys.push(currentBracket);
        currentBracket = '';
      } else {
        currentBracket += ch;
      }
    } else if (bracketDepth > 0) {
      currentBracket += ch;
    } else {
      outside += ch;
    }
  }
  if (bracketDepth !== 0) return null;
  if (!/^[A-Za-z0-9_.-]+$/.test(outside)) return null;
  const outsideParts = outside.split('.').filter((part) => part.length > 0);
  if (outsideParts.length === 0) return null;
  return { outsideParts, bracketKeys };
}

function isDottedPropertyKey(name: string): boolean {
  return parseStructuredPropertyKey(name) !== null;
}

function isSafeLoggingLevelAssignment(key: string, val: string): boolean {
  return LOGGING_LEVEL_KEY_RE.test(key) && LOGGING_LEVEL_VALUE_RE.test(val);
}

function isCredentialFlagName(name: string, allowBrackets = true): boolean {
  if (isSimpleCredentialName(name)) return true;
  const parsed = parseStructuredPropertyKey(name);
  if (parsed === null) return false;
  const { outsideParts, bracketKeys } = parsed;
  const last = outsideParts[outsideParts.length - 1];
  if (isSimpleCredentialName(last)) return true;
  if (
    outsideParts.length >= 2 &&
    isSimpleCredentialName(`${outsideParts[outsideParts.length - 2]}-${last}`)
  ) {
    return true;
  }
  if (!allowBrackets) return false;
  for (const rawKey of bracketKeys) {
    const cleaned = rawKey.replace(/^\/+|\/+$/g, '');
    if (cleaned.length === 0) continue;
    if (isCredentialFlagName(cleaned, false)) return true;
    const slashParts = cleaned.split('/').filter((part) => part.length > 0);
    if (
      slashParts.length > 1 &&
      isCredentialFlagName(slashParts[slashParts.length - 1], false)
    ) {
      return true;
    }
  }
  return false;
}

function decodeOneNestedPass(text: string): string | null {
  let failed = false;
  const decoded = text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      failed = true;
      return run;
    }
  });
  return failed ? null : decoded;
}

function decodePercentStrict(text: string): string | null {
  let current: string;
  try {
    current = decodeURIComponent(text);
  } catch {
    return null;
  }
  for (let pass = 0; pass < 3 && /%[0-9A-Fa-f]{2}/.test(current); pass += 1) {
    const next = decodeOneNestedPass(current);
    if (next === null) return null;
    if (next === current) break;
    current = next;
  }
  if (/%[0-9A-Fa-f]{2}/.test(current)) return null;
  return current;
}

function uriDecodedFully(text: string): string {
  let current = text;
  for (let pass = 0; pass < 4; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      next = current.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
        try {
          return decodeURIComponent(run);
        } catch {
          return run;
        }
      });
    }
    if (next === current) break;
    current = next;
  }
  return current;
}

function rawUrlParts(url: string): { path: string; query: string; fragment: string } | null {
  try {
    const parts = pyUrlsplit(url);
    return { path: parts.path, query: parts.query, fragment: parts.fragment };
  } catch {
    return null;
  }
}

/**
 * Whether a URL raw pathname has malformed percent-encoding, encoded
 * separators (`/`, `\`), or `.` / `..` / `\` segments after decoding.
 */
function hasDotPathSegments(url: string): boolean {
  const raw = rawUrlParts(url);
  if (raw === null || raw.path.includes('\\')) return true;
  const decodedPath = decodePercentStrict(raw.path);
  if (decodedPath === null || decodedPath.includes('\\')) return true;
  for (const rawSegment of raw.path.split('/')) {
    if (rawSegment === '.' || rawSegment === '..') return true;
    const decoded = decodePercentStrict(rawSegment);
    if (
      decoded === null ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded === '.' ||
      decoded === '..'
    ) {
      return true;
    }
  }
  return decodedPath
    .split(/[/\\]/)
    .some((segment) => segment === '.' || segment === '..');
}

function hasCredentialUrlHost(url: string): boolean {
  const hostnames: string[] = [];
  try {
    const h = pyUrlsplit(url).hostname;
    if (h) hostnames.push(h);
  } catch {
    // Fall through to WHATWG URL host scan.
  }
  try {
    const h = new URL(url).hostname;
    if (h) hostnames.push(h);
  } catch {
    // Keep scanning whichever hostnames parsed.
  }
  return hostnames.some((host) => {
    const cleanHost = host.replace(/^\[|\]$/g, '');
    return [cleanHost, ...cleanHost.split('.')].some(
      (part) =>
        LITERAL_CREDENTIAL.test(part) ||
        EMBEDDED_CREDENTIAL_TOKEN.test(part),
    );
  });
}

function hasPrivateEndpointInPath(url: string): boolean {
  const raw = rawUrlParts(url);
  if (raw === null) return true;
  const decodedFull = uriDecodedFully(raw.path);
  const candidates = [
    raw.path,
    decodedFull,
    ...decodedFull.split('/').filter((segment) => segment.length > 0),
  ];
  return candidates.some(
    (candidate) =>
      candidate.includes('://') ||
      IPV4_LITERAL.test(candidate) ||
      hasIpv6Literal(candidate) ||
      HOST_PORT.test(candidate) ||
      PRIVATE_HOST.test(candidate),
  );
}

/** Whether one URL parameter name/value pair carries a literal credential. */
function credentialParam(key: string, value: string): boolean {
  const name = uriDecodedFully(key);
  const namePlusDecoded = uriDecodedFully(key.replace(/\+/g, ' '));
  const val = uriDecodedFully(value);
  const plusDecoded = uriDecodedFully(value.replace(/\+/g, ' '));
  return (
    /%[0-9A-Fa-f]{2}/.test(name) ||
    /%[0-9A-Fa-f]{2}/.test(namePlusDecoded) ||
    /%[0-9A-Fa-f]{2}/.test(val) ||
    /%[0-9A-Fa-f]{2}/.test(plusDecoded) ||
    CREDENTIAL_PARAM_KEY.test(name) ||
    CREDENTIAL_PARAM_KEY.test(namePlusDecoded) ||
    COMPOUND_CREDENTIAL_NAME.test(name) ||
    COMPOUND_CREDENTIAL_NAME.test(namePlusDecoded) ||
    CAMEL_CREDENTIAL_KEY.test(name) ||
    STRICT_CAMEL_CREDENTIAL_KEY.test(name) ||
    LITERAL_CREDENTIAL.test(name) ||
    EMBEDDED_CREDENTIAL_TOKEN.test(name) ||
    LITERAL_CREDENTIAL.test(val) ||
    EMBEDDED_CREDENTIAL_TOKEN.test(val) ||
    EMBEDDED_CREDENTIAL_TOKEN.test(plusDecoded) ||
    hasCredentialAssignment(val) ||
    hasCredentialAssignment(plusDecoded)
  );
}

function hasCredentialUrlParams(url: string): boolean {
  const pairs: Array<[string, string]> = [];
  try {
    const parsedUrl = new URL(url);
    pairs.push(...parsedUrl.searchParams.entries());
    for (const raw of [parsedUrl.search.slice(1), parsedUrl.hash.slice(1)]) {
      for (const pair of raw.split(/[&#;]/)) {
        if (pair === '') continue;
        const eq = pair.indexOf('=');
        pairs.push(eq < 0 ? [pair, ''] : [pair.slice(0, eq), pair.slice(eq + 1)]);
      }
    }
  } catch {
    // Keep scanning raw query/fragment segments even if URL constructor throws.
  }
  const raw = rawUrlParts(url);
  if (raw !== null) {
    for (const part of [raw.query, raw.fragment]) {
      for (const pair of part.split(/[&#;]/)) {
        if (pair === '') continue;
        const eq = pair.indexOf('=');
        pairs.push(eq < 0 ? [pair, ''] : [pair.slice(0, eq), pair.slice(eq + 1)]);
      }
    }
  }
  return pairs.some(([key, val]) => credentialParam(key, val));
}

function isExpandableTokenSlice(
  token: ShellToken | undefined,
  startOffset: number,
  length: number,
): boolean {
  if (token === undefined) return true;
  if (length <= 0) return false;
  let pos = 0;
  const endOffset = startOffset + length;
  for (const segment of token.segments) {
    const segEnd = pos + segment.text.length;
    if (startOffset >= pos && endOffset <= segEnd) {
      return segment.quote !== "'" && !segment.literalDollar;
    }
    pos = segEnd;
  }
  return false;
}

const SAFE_URL_TOKEN_PREFIX =
  /^(?:--?[A-Za-z0-9_.\[\]-]+[=:](?:[A-Za-z][A-Za-z0-9+.-]*:)?|[A-Za-z_][A-Za-z0-9_.\[\]-]*=(?:[A-Za-z][A-Za-z0-9+.-]*:)?|[A-Za-z][A-Za-z0-9+.-]*:)?$/;
const SHELL_SUBST_URL_USERINFO_RE =
  /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\r\n]*(?:`[^`\r\n]*`|\$\([^)\r\n]*\))[^/?#\r\n]*@/i;
const SPACED_URL_USERINFO_RE =
  /[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#\r\n]+)@[^\s/?#]+/g;
const SAFE_HOST_ENTRY = '(?:\\[[0-9A-Fa-f:.]+\\]|[A-Za-z0-9._-]+)(?::\\d{1,5})?';
const SAFE_MULTI_HOST_RE = new RegExp(`^${SAFE_HOST_ENTRY}(?:,${SAFE_HOST_ENTRY})*$`);
const HOST_PORT_BEFORE_SPACE_RE =
  /^(?:localhost|(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}|(?:\d{1,3}\.){3}\d{1,3}):\d{1,5}$/;

function inspectUrlCredentials(
  text: string,
  allowEnvRefs = false,
  token?: ShellToken,
  urlDepth = 0,
): 'refuse' | 'safe-env-ref' | 'none' {
  if (SHELL_SUBST_URL_USERINFO_RE.test(text)) return 'refuse';
  if (token !== undefined) {
    SPACED_URL_USERINFO_RE.lastIndex = 0;
    let spacedMatch: RegExpExecArray | null;
    while ((spacedMatch = SPACED_URL_USERINFO_RE.exec(text)) !== null) {
      const userinfo = spacedMatch[1];
      if (!/\s/.test(userinfo) || !userinfo.includes(':')) continue;
      const firstSpace = userinfo.search(/\s/);
      const beforeFirstSpace = userinfo.slice(0, firstSpace);
      const afterFirstSpace = userinfo.slice(firstSpace);
      if (
        !(
          HOST_PORT_BEFORE_SPACE_RE.test(beforeFirstSpace) &&
          !afterFirstSpace.includes(':')
        )
      ) {
        return 'refuse';
      }
    }
  }

  const urlRe = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'`<>]+/g;
  let match: RegExpExecArray | null;
  let sawSafeEnvRef = false;
  let singleSafeUrlSpan = false;
  let matchCount = 0;

  while ((match = urlRe.exec(text)) !== null) {
    matchCount += 1;
    const candidate = match[0];
    const matchIndex = match.index;
    const schemeEnd = candidate.indexOf('://');
    const scheme = candidate.slice(0, schemeEnd).toLowerCase();
    const afterScheme = candidate.slice(schemeEnd + 3);
    const decodedAfterScheme = uriDecodedFully(afterScheme);

    if (afterScheme.includes('://')) {
      if (
        urlDepth >= 3 ||
        inspectUrlCredentials(afterScheme, false, undefined, urlDepth + 1) === 'refuse'
      ) {
        return 'refuse';
      }
    }
    if (decodedAfterScheme !== afterScheme && decodedAfterScheme.includes('://')) {
      if (
        urlDepth >= 3 ||
        inspectUrlCredentials(decodedAfterScheme, false, undefined, urlDepth + 1) === 'refuse'
      ) {
        return 'refuse';
      }
    }

    if (
      scheme === 'http' ||
      scheme === 'https' ||
      scheme === 'ws' ||
      scheme === 'wss'
    ) {
      const report = endpointReport(candidate);
      if (report?.userinfo_redacted) return 'refuse';
      if (hasCredentialUrlHost(candidate)) return 'refuse';
      if (hasCredentialUrlPath(candidate)) return 'refuse';
      if (hasCredentialUrlParams(candidate)) return 'refuse';
      if (hasDotPathSegments(candidate)) return 'refuse';
      continue;
    }

    if (hasCredentialUrlHost(candidate)) return 'refuse';
    if (hasCredentialUrlParams(candidate)) return 'refuse';

    const authorityEnd = afterScheme.search(/[/?#]/);
    const authority =
      authorityEnd < 0 ? afterScheme : afterScheme.slice(0, authorityEnd);
    const rest = authorityEnd < 0 ? '' : afterScheme.slice(authorityEnd);
    if (rest.length > 0 && (hasCredentialAssignment(rest) || hasCredentialAssignment(uriDecodedFully(rest)))) {
      return 'refuse';
    }

    const atIndex = authority.lastIndexOf('@');
    const hostPart = atIndex < 0 ? authority : authority.slice(atIndex + 1);
    if (
      hostPart.length > 0 &&
      (hasCredentialAssignment(hostPart) || hasCredentialAssignment(uriDecodedFully(hostPart)))
    ) {
      return 'refuse';
    }
    if (atIndex < 0) continue;

    const userinfo = authority.slice(0, atIndex);
    const userinfoOffset = matchIndex + schemeEnd + 3;
    const colonIndex = userinfo.indexOf(':');
    if (colonIndex >= 0) {
      const user = userinfo.slice(0, colonIndex);
      const pass = userinfo.slice(colonIndex + 1);
      if (
        LITERAL_CREDENTIAL.test(user) ||
        EMBEDDED_CREDENTIAL_TOKEN.test(user) ||
        uriDecodedFully(user).includes(':')
      ) {
        return 'refuse';
      }
      if (user.includes('$')) {
        if (
          !(
            allowEnvRefs &&
            isEnvVarReference(user) &&
            isExpandableTokenSlice(token, userinfoOffset, user.length)
          )
        ) {
          return 'refuse';
        }
      }
      if (pass.length > 0) {
        if (
          allowEnvRefs &&
          isEnvVarReference(pass) &&
          isExpandableTokenSlice(
            token,
            userinfoOffset + colonIndex + 1,
            pass.length,
          )
        ) {
          sawSafeEnvRef = true;
          if (
            matchIndex + candidate.length === text.length &&
            SAFE_URL_TOKEN_PREFIX.test(text.slice(0, matchIndex)) &&
            !/[\s;|()`"'<>]/.test(text) &&
            !rest.includes(',') &&
            SAFE_MULTI_HOST_RE.test(hostPart) &&
            !afterScheme.includes('://') &&
            !decodedAfterScheme.includes('://')
          ) {
            singleSafeUrlSpan = true;
          }
        } else {
          return 'refuse';
        }
      }
    } else {
      const decodedUser = uriDecodedFully(userinfo);
      if (
        decodedUser.includes(':') ||
        LITERAL_CREDENTIAL.test(decodedUser) ||
        EMBEDDED_CREDENTIAL_TOKEN.test(decodedUser) ||
        /^[0-9a-f]{16,}$/i.test(decodedUser) ||
        (decodedUser.length >= 24 && !/[.\s]/.test(decodedUser))
      ) {
        return 'refuse';
      }
      if (userinfo.includes('$')) {
        if (
          allowEnvRefs &&
          isEnvVarReference(userinfo) &&
          isExpandableTokenSlice(token, userinfoOffset, userinfo.length)
        ) {
          sawSafeEnvRef = true;
        } else {
          return 'refuse';
        }
      }
    }
  }

  if (sawSafeEnvRef && singleSafeUrlSpan && matchCount === 1) {
    return 'safe-env-ref';
  }
  return 'none';
}

function hasUrlCredentials(text: string, allowEnvRefs = false): boolean {
  return inspectUrlCredentials(text, allowEnvRefs) === 'refuse';
}

const ENV_VAR_REF_RE =
  /^(?:\$([A-Z][A-Z0-9_]*)|\$\{([A-Z][A-Z0-9_]*)\}|\$\{env:([A-Z][A-Z0-9_]*)\}|\{env:([A-Z][A-Z0-9_]*)\}|%([A-Z][A-Z0-9_]*)%|\$env:([A-Z][A-Z0-9_]*))$/;

function isEnvVarReference(value: string): boolean {
  const match = ENV_VAR_REF_RE.exec(value);
  if (!match) return false;
  const name = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6];
  return name !== undefined && isSafeEnvName(name);
}

function isEnvRefCookieList(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (isEnvVarReference(trimmed)) return true;
  const parts = trimmed
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return (
    parts.length > 0 &&
    parts.every((part) => {
      const eq = part.indexOf('=');
      if (eq <= 0) return false;
      const name = part.slice(0, eq).trim();
      return (
        /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name) &&
        isEnvVarReference(part.slice(eq + 1).trim())
      );
    })
  );
}

function isEnvRefHeaderValue(headerName: string, rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed) return false;
  if (isEnvVarReference(trimmed)) return true;
  const scheme = /^(?:bearer|basic|token)\s+(.+)$/i.exec(trimmed);
  if (scheme !== null && isEnvVarReference(scheme[1].trim())) return true;
  if (/^(?:(?:set-)?cookie|.*-cookie)$/i.test(headerName)) {
    return isEnvRefCookieList(trimmed);
  }
  return false;
}

function headerRawValueOffset(fullToken: string, headerText: string): number | null {
  const match = CREDENTIAL_HEADER_RE.exec(headerText);
  return match === null ? null : fullToken.length - match[2].length;
}

function isLiteralCredentialHeader(
  headerText: string,
  requireNonEmptyValue: boolean,
  allowEnvRefs: boolean,
): boolean {
  const match = CREDENTIAL_HEADER_RE.exec(headerText);
  if (!match) return false;
  const [, headerName, rawValue] = match;
  if (requireNonEmptyValue && rawValue.trim().length === 0) return false;
  return !(allowEnvRefs && isEnvRefHeaderValue(headerName, rawValue));
}

function isEnvRefFlagValue(flagName: string, val: string): boolean {
  if (isEnvVarReference(val)) return true;
  return /(?:^|[-_])cookie$/i.test(flagName) && isEnvRefCookieList(val);
}

function isEnvCredentialAssignment(text: string, allowEnvRefs: boolean): boolean {
  const eqIndex = text.indexOf('=');
  if (eqIndex <= 0) return false;
  const envKey = text.slice(0, eqIndex);
  const val = text.slice(eqIndex + 1);
  if (val.length === 0) return false;
  const isPlainEnvKey = /^[A-Za-z_][A-Za-z0-9_]*$/.test(envKey);
  const isDottedKey = !isPlainEnvKey && isDottedPropertyKey(envKey);
  if (!isPlainEnvKey && !isDottedKey) return false;
  if (allowEnvRefs && isEnvVarReference(val)) return false;
  if (isDottedKey) {
    if (isSafeLoggingLevelAssignment(envKey, val)) return false;
    return isCredentialFlagName(envKey);
  }
  return (
    ENV_CREDENTIAL.test(text) ||
    CREDENTIAL_PARAM_KEY.test(envKey) ||
    isCredentialFlagName(envKey)
  );
}

interface ShellSegment {
  text: string;
  quote: '' | "'" | '"';
  literalDollar: boolean;
}

interface ShellToken {
  text: string;
  segments: ShellSegment[];
}

const TRANSPARENT_LAUNCHERS = new Set([
  'env',
  'exec',
  'command',
  'nohup',
  'setsid',
  'time',
  'nice',
  'sudo',
  'doas',
  'timeout',
]);
const POSIX_SHELL_NAMES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ash',
  'ksh',
  'mksh',
  'fish',
  'csh',
  'tcsh',
]);

function commandBasename(token: string): string {
  const base = basename(token.replace(/\\/g, '/')).toLowerCase();
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

/**
 * Extract an expandable value substring starting at `valueStartOffset` ONLY
 * when it spans a single unconcatenated double-quoted or unquoted segment
 * with no literal `$` prefix/escape. Adjoining segments such as
 * `"$MCP_PASSWORD"SEEKRET999`, `$MCP_PASSWORD'SEEKRET999'`, `$'SEEKRET'`, or
 * `$"SEEKRET"` return `null` so env-ref exemptions never apply.
 */
function singleExpandableValue(
  token: ShellToken,
  valueStartOffset: number,
): string | null {
  let offset = valueStartOffset;
  const valSegments: ShellSegment[] = [];
  for (const segment of token.segments) {
    if (offset >= segment.text.length) {
      offset -= segment.text.length;
      continue;
    }
    const sliced = offset > 0 ? segment.text.slice(offset) : segment.text;
    offset = 0;
    if (sliced.length > 0) {
      valSegments.push({ ...segment, text: sliced });
    }
  }
  if (valSegments.length !== 1) return null;
  const [only] = valSegments;
  if (only.quote === "'" || only.literalDollar) return null;
  return only.text;
}

/**
 * Split one shell script string into unquoted pipeline/command lists of
 * shell words while preserving quote-segment boundaries intact. Marks
 * single-quoted `$`, backslash-escaped `\$`, and ANSI-C/locale `$'...'` /
 * `$"..."` prefixes as `literalDollar` so unexpanded literals are never
 * mistaken for environment expansions.
 */
function splitShellCommands(script: string): ShellToken[][] {
  const commands: ShellToken[][] = [];
  let tokens: ShellToken[] = [];
  let segments: ShellSegment[] = [];
  let segText = '';
  let segLiteralDollar = false;
  let quote: '' | "'" | '"' = '';
  let hasToken = false;

  const flushSegment = (): void => {
    if (segText.length === 0) {
      segLiteralDollar = false;
      return;
    }
    segments.push({ text: segText, quote, literalDollar: segLiteralDollar });
    segText = '';
    segLiteralDollar = false;
  };
  const flushToken = (): void => {
    flushSegment();
    if (!hasToken) return;
    tokens.push({
      text: segments.map((segment) => segment.text).join(''),
      segments,
    });
    segments = [];
    hasToken = false;
  };
  const flushCommand = (): void => {
    flushToken();
    if (tokens.length > 0) {
      commands.push(tokens);
      tokens = [];
    }
  };

  for (let index = 0; index < script.length; index += 1) {
    const ch = script[index];
    if (quote === "'") {
      if (ch === "'") {
        flushSegment();
        quote = '';
      } else {
        if (ch === '$') segLiteralDollar = true;
        segText += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        flushSegment();
        quote = '';
      } else if (
        ch === '\\' &&
        index + 1 < script.length &&
        (script[index + 1] === '"' || script[index + 1] === '\\')
      ) {
        segText += script[index + 1];
        index += 1;
      } else {
        segText += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (segText.endsWith('$')) segLiteralDollar = true;
      flushSegment();
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && index + 1 < script.length) {
      const nextChar = script[index + 1];
      if (nextChar === '$') segLiteralDollar = true;
      segText += nextChar;
      hasToken = true;
      index += 1;
      continue;
    }
    if (/[;|&()`\n\r]/.test(ch)) {
      flushCommand();
      continue;
    }
    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }
    segText += ch;
    hasToken = true;
  }
  flushCommand();
  return commands;
}

/**
 * Identify shell `-c` / `--command` / `eval` / `/c` / `-EncodedCommand` script
 * arguments in a single command vector after resolving leading `KEY=VAL`
 * assignments and transparent launchers (`env`, `exec`, `command`, etc.).
 */
function shellScriptArgs(tokens: readonly ShellToken[]): {
  scriptIndexes: Set<number>;
  skipIndexes: Set<number>;
  inlineScripts: string[];
  opaqueError: string | null;
} {
  const scriptIndexes = new Set<number>();
  const skipIndexes = new Set<number>();
  const inlineScripts: string[] = [];
  let index = 0;

  while (index < tokens.length) {
    const raw = tokens[index].text;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
      index += 1;
      continue;
    }
    const name = commandBasename(raw);
    if (!TRANSPARENT_LAUNCHERS.has(name)) break;
    index += 1;
    if (name === 'env') {
      while (index < tokens.length) {
        const arg = tokens[index].text;
        if (arg === '--') {
          index += 1;
          break;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
          index += 1;
          continue;
        }
        if (arg === '-u' || arg === '-C' || arg === '--unset' || arg === '--chdir') {
          index += 2;
          continue;
        }
        if (arg === '-S' || arg === '--split-string') {
          if (index + 1 < tokens.length) {
            scriptIndexes.add(index + 1);
            index += 2;
          } else {
            index += 1;
          }
          continue;
        }
        if (arg.startsWith('-S') || arg.startsWith('--split-string=')) {
          inlineScripts.push(
            arg.startsWith('--split-string=')
              ? arg.slice('--split-string='.length)
              : arg.slice(2),
          );
          index += 1;
          continue;
        }
        if (arg.startsWith('-')) {
          index += 1;
          continue;
        }
        break;
      }
    } else if (name === 'exec') {
      while (index < tokens.length) {
        const arg = tokens[index].text;
        if (arg === '--') {
          index += 1;
          break;
        }
        if (arg === '-a') {
          index += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          index += 1;
          continue;
        }
        break;
      }
    } else if (name === 'command' || name === 'nohup' || name === 'setsid' || name === 'time') {
      while (index < tokens.length && tokens[index].text.startsWith('-')) {
        if (tokens[index].text === '--') {
          index += 1;
          break;
        }
        index += 1;
      }
    } else if (name === 'nice' || name === 'timeout' || name === 'sudo' || name === 'doas') {
      while (index < tokens.length && tokens[index].text.startsWith('-')) {
        const arg = tokens[index].text;
        if (arg === '--') {
          index += 1;
          break;
        }
        if (
          (arg === '-n' || arg === '-u' || arg === '-g' || arg === '-s' || arg === '-k') &&
          index + 1 < tokens.length
        ) {
          index += 2;
        } else {
          index += 1;
        }
      }
      if (name === 'timeout' && index < tokens.length && /^\d/.test(tokens[index].text)) {
        index += 1;
      }
    }
  }

  if (index >= tokens.length) {
    return { scriptIndexes, skipIndexes, inlineScripts, opaqueError: null };
  }

  let shellName = commandBasename(tokens[index].text);
  if (shellName === 'busybox' && index + 1 < tokens.length) {
    const applet = commandBasename(tokens[index + 1].text);
    if (POSIX_SHELL_NAMES.has(applet)) {
      index += 1;
      shellName = applet;
    }
  }

  if (POSIX_SHELL_NAMES.has(shellName)) {
    let sawCommandFlag = false;
    for (let j = index + 1; j < tokens.length; j += 1) {
      const arg = tokens[j].text;
      if (arg === '--') {
        if (sawCommandFlag && j + 1 < tokens.length) scriptIndexes.add(j + 1);
        break;
      }
      if (arg === '--command') {
        sawCommandFlag = true;
        continue;
      }
      if (arg.startsWith('--command=')) {
        inlineScripts.push(arg.slice('--command='.length));
        break;
      }
      if (arg === '-o' || arg === '+o' || arg === '--rcfile' || arg === '--init-file') {
        j += 1;
        continue;
      }
      if (/^[-+][A-Za-z]+$/.test(arg) || arg.startsWith('--')) {
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) sawCommandFlag = true;
        continue;
      }
      if (sawCommandFlag) scriptIndexes.add(j);
      break;
    }
  } else if (shellName === 'eval') {
    let start = index + 1;
    if (start < tokens.length && tokens[start].text === '--') start += 1;
    const parts = tokens.slice(start).map((token) => token.text);
    if (parts.length > 0) {
      inlineScripts.push(parts.join(' '));
      for (let k = start; k < tokens.length; k += 1) skipIndexes.add(k);
    }
  } else if (shellName === 'cmd') {
    for (let j = index + 1; j < tokens.length; j += 1) {
      const arg = tokens[j].text.toLowerCase();
      if (arg === '/c' || arg === '/k') {
        if (j + 2 < tokens.length) {
          for (let k = j + 1; k < tokens.length; k += 1) skipIndexes.add(k);
          inlineScripts.push(
            tokens
              .slice(j + 1)
              .map((token) => token.text)
              .join(' '),
          );
        } else if (j + 1 < tokens.length) {
          scriptIndexes.add(j + 1);
        }
        break;
      }
    }
  } else if (shellName === 'powershell' || shellName === 'pwsh') {
    for (let j = index + 1; j < tokens.length; j += 1) {
      const arg = tokens[j].text;
      if (/^-(?:c|cmd|command)$/i.test(arg) && j + 1 < tokens.length) {
        scriptIndexes.add(j + 1);
        break;
      }
      if (/^-(?:e|ec|enc|encodedcommand)$/i.test(arg) && j + 1 < tokens.length) {
        const b64 = tokens[j + 1].text;
        const normalized = b64.replace(/\s+/g, '');
        if (
          normalized.length === 0 ||
          normalized.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)
        ) {
          return {
            scriptIndexes,
            skipIndexes,
            inlineScripts,
            opaqueError: 'opaque encoded shell command is not valid base64',
          };
        }
        const decoded = Buffer.from(normalized, 'base64').toString('utf16le');
        if (!NO_CONTROLS.test(decoded.replace(/[\r\n\t]/g, '')) || decoded.length === 0) {
          return {
            scriptIndexes,
            skipIndexes,
            inlineScripts,
            opaqueError: 'opaque encoded shell command could not be inspected',
          };
        }
        inlineScripts.push(decoded);
        break;
      }
    }
  }

  return { scriptIndexes, skipIndexes, inlineScripts, opaqueError: null };
}

function validateShellScriptText(
  script: string,
  where: string,
  depth: number,
  refuse: () => never,
): void {
  if (
    LITERAL_CREDENTIAL.test(script) ||
    EMBEDDED_CREDENTIAL_TOKEN.test(script) ||
    hasUrlCredentials(script, true)
  ) {
    refuse();
  }
  if (depth >= 3) refuse();
  for (const commandTokens of splitShellCommands(script)) {
    validateCommandTokens(commandTokens, where, true, depth + 1);
  }
}

/**
 * Refuse literal credentials in personal-layer command or client args:
 * tokens, keys, secrets, URL credentials and credential headers must never
 * persist in machine-local selections. Direct argv tokens never accept `$VAR`
 * placeholders unless wrapped in an actual shell that expands them.
 *
 * Tokens not recognized as a shell `-c`/`eval` script that still carry
 * whitespace, shell metacharacters, or `=`/`:` right-hand values undergo a
 * refuse-only fallback scan with `allowEnvRefs = false` so unrecognized
 * launchers (`uv`, `npx`, `docker`, `xargs`, `ssh`) or `--args=...` /
 * `VAR=...` smuggling can never persist literal credentials past preview.
 */
function validateCommandTokens(
  tokens: readonly ShellToken[],
  where: string,
  allowEnvRefs: boolean,
  depth: number,
): void {
  const refuse = (): never => {
    throw new ValueError(
      `${where}: literal credentials must not be persisted in machine-local selections; do not pass direct credential flags — inherit credentials from the environment, wrap the command in a shell that expands an environment variable (for example sh -c 'exec <cmd> --flag "$ENV_NAME"'), or use vendor/client auth configuration instead`,
    );
  };
  const { scriptIndexes, skipIndexes, inlineScripts, opaqueError } = shellScriptArgs(tokens);
  if (opaqueError !== null) refuse();

  for (const [index, token] of tokens.entries()) {
    if (skipIndexes.has(index)) continue;
    const arg = token.text;
    if (scriptIndexes.has(index)) {
      validateShellScriptText(arg, where, depth, refuse);
      continue;
    }

    const next = index + 1 < tokens.length ? tokens[index + 1] : undefined;
    const eqIndex = arg.indexOf('=');
    const colonIndex = arg.indexOf(':');
    const sepIndex =
      eqIndex >= 0 && (colonIndex < 0 || eqIndex < colonIndex)
        ? eqIndex
        : colonIndex;

    let credentialFlag = false;
    let credentialInline = false;
    let credentialEnv = false;
    let verifiedSafeEnvRefToken = false;

    if (arg.startsWith('-') && !/^--?$/.test(arg)) {
      const prefixLen = arg.startsWith('--') ? 2 : 1;
      if (sepIndex > prefixLen) {
        const flagName = arg.slice(prefixLen, sepIndex);
        const val = arg.slice(sepIndex + 1);
        const singleVal = allowEnvRefs
          ? singleExpandableValue(token, sepIndex + 1)
          : null;
        const canAllowEnv = singleVal !== null && singleVal === val;
        const isSafeLogLevel =
          isSafeLoggingLevelAssignment(flagName, val) ||
          (prefixLen === 1 &&
            arg[1] === 'D' &&
            isSafeLoggingLevelAssignment(arg.slice(2, sepIndex), val));
        const flagIsCred = isCredentialFlagName(flagName) && !isSafeLogLevel;
        const safeCredentialFlagValue =
          flagIsCred && canAllowEnv && isEnvRefFlagValue(flagName, val);
        const gluedShortEnv =
          prefixLen === 1 &&
          arg[sepIndex] === '=' &&
          arg.length > 2 &&
          isEnvCredentialAssignment(arg.slice(2), canAllowEnv);
        const gluedShortKey = arg.slice(2, sepIndex);
        const gluedShortSafeEnvRef =
          prefixLen === 1 &&
          arg[sepIndex] === '=' &&
          /^[A-Za-z]$/.test(arg[1]) &&
          (/^[A-Za-z_][A-Za-z0-9_]*$/.test(gluedShortKey) ||
            isDottedPropertyKey(gluedShortKey)) &&
          canAllowEnv &&
          isEnvVarReference(val);
        credentialInline =
          val.length > 0 &&
          ((flagIsCred && !safeCredentialFlagValue) ||
            (!safeCredentialFlagValue && isEnvCredentialAssignment(val, canAllowEnv)) ||
            gluedShortEnv);
        const valEq = val.indexOf('=');
        const verifiedSafeEnvAssign =
          canAllowEnv &&
          valEq > 0 &&
          /^[A-Za-z_][A-Za-z0-9_]*$/.test(val.slice(0, valEq)) &&
          isEnvVarReference(val.slice(valEq + 1));
        if (
          !credentialInline &&
          canAllowEnv &&
          val.length > 0 &&
          (/^[A-Za-z0-9_-]+$/.test(flagName) || isDottedPropertyKey(flagName)) &&
          (flagIsCred || verifiedSafeEnvAssign || gluedShortSafeEnvRef)
        ) {
          verifiedSafeEnvRefToken = true;
        }
      } else if (isCredentialFlagName(arg.slice(prefixLen))) {
        const flagName = arg.slice(prefixLen);
        const nextVal =
          allowEnvRefs && next !== undefined
            ? singleExpandableValue(next, 0)
            : null;
        const canAllowNextEnv = nextVal !== null && nextVal === next?.text;
        credentialFlag =
          next === undefined ||
          !(canAllowNextEnv && isEnvRefFlagValue(flagName, next.text));
        if (!credentialFlag && next !== undefined) {
          skipIndexes.add(index + 1);
        }
      }
    } else if (eqIndex > 0) {
      const envKey = arg.slice(0, eqIndex);
      const val = arg.slice(eqIndex + 1);
      const singleVal = allowEnvRefs ? singleExpandableValue(token, eqIndex + 1) : null;
      const canAllowEnv = singleVal !== null && singleVal === val;
      credentialEnv = isEnvCredentialAssignment(arg, canAllowEnv);
      if (
        !credentialEnv &&
        canAllowEnv &&
        (/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKey) || isDottedPropertyKey(envKey)) &&
        isEnvVarReference(val)
      ) {
        verifiedSafeEnvRefToken = true;
      }
    }

    const inlineHeader = INLINE_HEADER_FLAG_RE.exec(arg);
    const inlineRawOffset =
      inlineHeader === null ? null : headerRawValueOffset(arg, inlineHeader[1]);
    const inlineAllowEnv =
      allowEnvRefs &&
      inlineRawOffset !== null &&
      singleExpandableValue(token, inlineRawOffset) !== null;
    if (
      inlineHeader !== null &&
      inlineAllowEnv &&
      CREDENTIAL_HEADER_RE.test(inlineHeader[1]) &&
      !isLiteralCredentialHeader(inlineHeader[1], false, true)
    ) {
      verifiedSafeEnvRefToken = true;
    }

    const standaloneRawOffset = headerRawValueOffset(arg, arg);
    const standaloneAllowEnv =
      allowEnvRefs &&
      standaloneRawOffset !== null &&
      singleExpandableValue(token, standaloneRawOffset) !== null;
    if (
      standaloneAllowEnv &&
      CREDENTIAL_HEADER_RE.test(arg) &&
      !isLiteralCredentialHeader(arg, true, true)
    ) {
      verifiedSafeEnvRefToken = true;
    }

    const nextHeaderOffset =
      next === undefined ? null : headerRawValueOffset(next.text, next.text);
    const nextHeaderAllowEnv =
      allowEnvRefs &&
      next !== undefined &&
      nextHeaderOffset !== null &&
      singleExpandableValue(next, nextHeaderOffset) !== null;

    const urlStatus = inspectUrlCredentials(arg, allowEnvRefs, token);
    if (urlStatus === 'safe-env-ref') verifiedSafeEnvRefToken = true;

    if (
      credentialInline ||
      credentialFlag ||
      ((arg === '-H' || arg === '--header') &&
        next !== undefined &&
        isLiteralCredentialHeader(next.text, false, nextHeaderAllowEnv)) ||
      (inlineHeader !== null &&
        isLiteralCredentialHeader(inlineHeader[1], false, inlineAllowEnv)) ||
      isLiteralCredentialHeader(arg, true, standaloneAllowEnv) ||
      credentialEnv ||
      LITERAL_CREDENTIAL.test(arg) ||
      EMBEDDED_CREDENTIAL_TOKEN.test(arg) ||
      urlStatus === 'refuse'
    ) {
      refuse();
    }

    if (!verifiedSafeEnvRefToken) {
      const scanFallback = (text: string, allowUnchanged: boolean): void => {
        const fallbackCommands = splitShellCommands(text);
        const changed =
          allowUnchanged ||
          fallbackCommands.length > 1 ||
          (fallbackCommands.length === 1 &&
            (fallbackCommands[0].length > 1 ||
              (fallbackCommands[0].length === 1 &&
                fallbackCommands[0][0].text !== text)));
        if (!changed) return;
        if (depth >= 4) refuse();
        for (const cmd of fallbackCommands) {
          validateCommandTokens(cmd, where, false, depth + 1);
        }
      };

      if (/[\s;|&()`"']/.test(arg)) {
        scanFallback(arg, false);
      }

      if (arg.includes(',')) {
        for (const part of arg.split(',')) {
          if (part.length > 0) scanFallback(part, true);
        }
      } else if (
        !/^(?:https?|wss?):\/\/[^\s;|&()`"'<>]+$/i.test(arg) &&
        !(
          /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s;|&()`"'<>]+$/.test(arg) &&
          !hasCredentialAssignment(arg)
        )
      ) {
        const valueOffset =
          arg.startsWith('-') && !/^--?$/.test(arg)
            ? sepIndex > (arg.startsWith('--') ? 2 : 1)
              ? sepIndex + 1
              : -1
            : sepIndex > 0
              ? sepIndex + 1
              : -1;
        if (valueOffset > 0) {
          const rhs = arg.slice(valueOffset);
          if (
            rhs.length > 0 &&
            (/[\s;|&()`"']/.test(rhs) ||
              rhs.startsWith('-') ||
              rhs.includes('=') ||
              rhs.includes(':-') ||
              EMBEDDED_CREDENTIAL_HEADER_RE.test(rhs))
          ) {
            scanFallback(rhs, true);
          }
        }
      }
    }
  }

  for (const script of inlineScripts) {
    validateShellScriptText(script, where, depth, refuse);
  }
}

function assertNoCredentialArgs(args: readonly string[], where: string): void {
  const tokens: ShellToken[] = args.map((text) => ({
    text,
    segments: [{ text, quote: '', literalDollar: false }],
  }));
  validateCommandTokens(tokens, where, false, 0);
}

function argList(value: unknown, where: string): string[] {
  if (!Array.isArray(value)) {
    throw new ValueError(`${where} must be an array of argument strings`);
  }
  const args = value.map((entry, index) => {
    if (
      typeof entry !== 'string' ||
      entry.length === 0 ||
      !NO_CONTROLS.test(entry)
    ) {
      throw new ValueError(
        `${where}[${index}] must be a non-empty string without control characters`,
      );
    }
    return entry;
  });
  assertNoCredentialArgs(args, where);
  return args;
}

function isSafeEnvName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    ENV_NAME.test(value) &&
    !LITERAL_CREDENTIAL.test(value) &&
    !EMBEDDED_CREDENTIAL_TOKEN.test(value)
  );
}

function envNameOf(value: unknown, where: string): string {
  if (!isSafeEnvName(value)) {
    throw new ValueError(`${where} must match ^[A-Z][A-Z0-9_]*$ — credential names only, never values`);
  }
  return value;
}

function authOf(value: unknown, where: string): PersonalRemoteAuth {
  if (!isObject(value)) throw new ValueError(`${where} must be an object`);
  if (value.mechanism === 'oauth') {
    onlyKeys(value, ['mechanism'], where);
    requireKeys(value, ['mechanism'], where);
    return { mechanism: 'oauth' };
  }
  if (value.mechanism === 'api-key') {
    onlyKeys(value, ['mechanism', 'credential_ref'], where);
    requireKeys(value, ['mechanism', 'credential_ref'], where);
    return {
      mechanism: 'api-key',
      credential_ref: envNameOf(value.credential_ref, `${where}.credential_ref`),
    };
  }
  throw new ValueError(`${where}.mechanism must be 'oauth' or 'api-key'`);
}

/**
 * A descriptive `local_config_ref` pointer must not embed machine-specific
 * location data: absolute or home paths anywhere — including inside
 * backtick, bracket, quote or colon delimiters — Windows paths, URL
 * schemes, IP literals, host:port endpoints or private/local hostnames.
 * Descriptive pointers such as
 * `machine-local profile $XDG_CONFIG_HOME/agent-workflows/...` stay valid.
 * The value is never echoed in errors because owners sometimes paste a
 * path or endpoint by mistake.
 */
const EMBEDDED_ABS_PATH = /(?:^|[^A-Za-z0-9_%}])\/[^\s/]/;
const EMBEDDED_HOME_PATH =
  /(?:^|[^A-Za-z0-9_])~(?:[A-Za-z0-9._-]*\/|$|[\s`"'()[\]{}<>,;:!?])/;
const IPV4_LITERAL = /(?:^|[^0-9.])(?:\d{1,3}\.){3}\d{1,3}(?:[^0-9.]|$)/;
const IPV6_LITERAL = /\[[^\]]*:[^\]]*\]/;
const HOST_PORT =
  /[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?:\d{1,5}(?:\/|[^A-Za-z0-9_-]|$)/;
const PRIVATE_HOST =
  /(?:^|[^A-Za-z0-9])(?:localhost|home\.arpa|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:local|localdomain|lan|internal|home|home\.arpa|corp|ts\.net|localhost))(?=$|[^A-Za-z0-9-])/i;
const REF_CREDENTIAL_ASSIGNMENT =
  /\b[A-Za-z0-9_-]*(?:(?:api|access|secret|private|signing|auth)[-_ ]?key|apikey|token|access[-_ ]?token|refresh[-_ ]?token|auth|authorization|bearer|secret|client[-_ ]?secret|passphrase|password|passwd|pwd|cookie|credential|credentials|session[-_ ]?id|jwt|pat)\b[`"'\])}>]*\s*[=:]\s*\S+/i;
const REF_PASS_EQ =
  /(?<!(?:^|[^A-Za-z0-9])(?:by|com|encom|sur|tres|over|under))pass\b[`"'\])}>]*\s*=\s*\S+/i;
const REF_PREFIXED_PASS_COLON =
  /[A-Za-z0-9_-](?<!(?:^|[^A-Za-z0-9])(?:by|com|encom|sur|tres|over|under))pass\b[`"'\])}>]*\s*:\s*\S+/i;
const REF_UPPER_PASS_COLON = /\bPASS\b[`"'\])}>]*\s*:\s*\S+/;
const CREDENTIAL_PASS_LEADIN =
  /^(?:use|using|with|enter|set|send|provide|supply|my|your|our|their|login|logon|signin|sign-in|user|username|account|admin|root|db|database|sql|redis|postgres|mysql|mongo|smtp|imap|mail|email|ssh|ftp|sftp|proxy|vpn|wifi|vault|auth|key|token|secret|basic|master|sudo)$/i;
const STANDALONE_PASS_COLON = /\bpass([`"'\])}>]*)\s*:\s*/gi;
const PROSE_FIRST_WORD = /^[A-Za-z][a-z-]*$/;
const PROSE_SECOND_WORD = /^(?:[A-Za-z][a-z-]*|[A-Z]{2,5}|\d{1,3})$/;

function hasStandalonePassColon(text: string): boolean {
  STANDALONE_PASS_COLON.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = STANDALONE_PASS_COLON.exec(text)) !== null) {
    const start = match.index;
    const closingPunct = match[1];
    if (start > 0 && /[A-Za-z0-9_-]/.test(text[start - 1])) continue;
    if (closingPunct.length > 0) return true;
    const before = text.slice(0, start);
    const leadMatch = /(?:^|\s)((?:[A-Za-z][A-Za-z-]*|\d+(?:st|nd|rd|th)))\s+$/i.exec(before);
    if (!leadMatch || CREDENTIAL_PASS_LEADIN.test(leadMatch[1])) return true;
    const after = text.slice(STANDALONE_PASS_COLON.lastIndex);
    const clause = after.split(/[\n\r;)\]}]/)[0].trim();
    const words = clause.split(/\s+/).filter((word) => word.length > 0);
    if (words.length < 2) return true;
    const w0 = words[0];
    const w1 = words[1].replace(/[.,!?]+$/, '');
    if (!PROSE_FIRST_WORD.test(w0) || !PROSE_SECOND_WORD.test(w1)) return true;
  }
  return false;
}

function hasCredentialAssignment(text: string): boolean {
  return (
    REF_CREDENTIAL_ASSIGNMENT.test(text) ||
    REF_PASS_EQ.test(text) ||
    REF_PREFIXED_PASS_COLON.test(text) ||
    hasStandalonePassColon(text) ||
    REF_UPPER_PASS_COLON.test(text)
  );
}

function isIpv6Candidate(value: string): boolean {
  let current = value.replace(/^\.+|\.+$/g, '');
  if (!current.includes(':')) return false;
  if (isIPv6(current)) return true;
  if (current.endsWith(':') && isIpv6Candidate(current.slice(0, -1))) return true;
  while (current.includes('.')) {
    const lastDot = current.lastIndexOf('.');
    if (lastDot <= 0) break;
    const suffix = current.slice(lastDot + 1);
    if (!/^[A-Za-z0-9]+$/.test(suffix)) break;
    current = current.slice(0, lastDot);
    if (!current.includes(':')) return false;
    if (isIPv6(current)) return true;
    if (current.endsWith(':') && isIpv6Candidate(current.slice(0, -1))) return true;
  }
  return false;
}

function hasIpv6Literal(text: string): boolean {
  if (IPV6_LITERAL.test(text)) return true;
  if (!text.includes(':')) return false;
  for (const rawToken of text.split(/[^\p{L}\p{N}.:%]+/u)) {
    if (!rawToken.includes(':')) continue;
    const base = rawToken.replace(/^\.+|\.+$/g, '').split('%')[0];
    if (isIpv6Candidate(base)) return true;
    const colon = base.indexOf(':');
    if (colon > 0 && isIpv6Candidate(base.slice(colon + 1))) return true;
  }
  return false;
}

function isSafeProjectText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    VISIBLE_TEXT.test(value) &&
    NO_CONTROLS.test(value) &&
    !value.startsWith('/') &&
    !value.startsWith('~') &&
    !value.includes('\\') &&
    !WINDOWS_DRIVE.test(value) &&
    !EMBEDDED_ABS_PATH.test(value) &&
    !EMBEDDED_HOME_PATH.test(value) &&
    !value.includes('://') &&
    !IPV4_LITERAL.test(value) &&
    !hasIpv6Literal(value) &&
    !HOST_PORT.test(value) &&
    !PRIVATE_HOST.test(value) &&
    !hasCredentialAssignment(value) &&
    !EMBEDDED_CREDENTIAL_TOKEN.test(value)
  );
}

function isSafeLocalConfigRef(value: unknown): value is string {
  return isSafeProjectText(value);
}

function isSafeCommandRef(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    COMMAND_REF.test(value) &&
    isSafeProjectText(value) &&
    !LITERAL_CREDENTIAL.test(value)
  );
}

function isSafeGuidancePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    normalizedRepoPath(value) &&
    !value.includes('://') &&
    !IPV4_LITERAL.test(value) &&
    !hasIpv6Literal(value) &&
    !HOST_PORT.test(value) &&
    !PRIVATE_HOST.test(value) &&
    !LITERAL_CREDENTIAL.test(value) &&
    !EMBEDDED_CREDENTIAL_TOKEN.test(value) &&
    !hasCredentialAssignment(value)
  );
}

function localConfigRefOf(value: unknown, where: string): string {
  if (!isSafeLocalConfigRef(value)) {
    throw new ValueError(
      `${where} must be a non-empty machine-independent pointer, not an ` +
        'absolute or machine-specific path, URL, IP literal, host:port ' +
        'endpoint, private hostname or literal credential; describe where the ' +
        'separately configured local connection details live instead',
    );
  }
  return value;
}

// PosixPath.parts/as_posix for repo-relative references: collapse empty and
// '.' segments, keep '..', absolute when leading '/'.
function purePosixParts(reference: string): string[] {
  return reference.split('/').filter((part) => part !== '' && part !== '.');
}

function purePosixAsPosix(reference: string): string {
  if (reference === '') return '.';
  const joined = purePosixParts(reference).join('/');
  if (reference.startsWith('/')) {
    return reference.startsWith('//') ? `//${joined}` : `/${joined}`;
  }
  return joined === '' ? '.' : joined;
}

function normalizedRepoPath(value: string): boolean {
  if ([...value].some((c) => {
    const cp = c.codePointAt(0) ?? 0;
    return cp < 32 || cp === 127;
  })) return false;
  if (value.includes('\\') || WINDOWS_DRIVE.test(value)) return false;
  return (
    !value.startsWith('/') &&
    purePosixParts(value).length !== 0 &&
    !purePosixParts(value).includes('..') &&
    purePosixAsPosix(value) === value
  );
}

/**
 * `relPath` resolves to a regular file whose real path stays inside
 * `root`: intra-repo symlinks (for example `.agents/skills/... ->
 * .agent-workflows/...`) still resolve while a symlink escaping the
 * checkout does not.
 */
function isContainedFile(root: string, relPath: string): boolean {
  try {
    const canonRoot = realpathSync(resolve(root));
    const full = join(canonRoot, ...relPath.split('/'));
    if (!statSync(full).isFile()) return false;
    const real = realpathSync(full);
    const rel = relative(canonRoot, real);
    return (
      rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
    );
  } catch {
    return false;
  }
}

function executableFile(path: string, platform: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== 'win32') accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read-only executable resolution: filesystem metadata checks over an
 * absolute/relative path or `PATH` directories. Nothing is executed or
 * installed; the resolved path itself is never emitted.
 */
export function executableResolves(
  token: string,
  options: { root: string; env: Record<string, string | undefined>; platform: string },
): boolean {
  const isPath =
    isAbsolute(token) ||
    token.includes('/') ||
    (options.platform === 'win32' && token.includes('\\'));
  if (isPath) {
    const candidate = resolve(options.root, token);
    if (executableFile(candidate, options.platform)) return true;
    return (
      options.platform === 'win32' &&
      executableFile(`${candidate}.exe`, options.platform)
    );
  }
  const rawPath = options.env.PATH;
  const directories =
    options.platform === 'win32'
      ? (rawPath ?? '').split(';').filter((part) => part.length > 0)
      : rawPath === undefined
        ? ['/usr/bin', '/bin']
        : rawPath.split(':');
  for (const directory of directories) {
    const candidate = resolve(options.root, directory, token);
    if (executableFile(candidate, options.platform)) return true;
    if (
      options.platform === 'win32' &&
      executableFile(`${candidate}.exe`, options.platform)
    ) {
      return true;
    }
  }
  return false;
}

interface AddSpec {
  id: string;
  layer: 'project' | 'personal';
  purpose?: string;
  connection: JsonObject;
  clients: SelectionClient[];
  clientEntries: Partial<Record<SelectionClient, PersonalClientSelection>>;
  required: boolean;
  workflows: string[];
  guidance?: string[];
  credentialRefs: string[];
  verification?: { description: string; read_only: true };
}

function personalClients(
  spec: JsonObject,
  where: string,
): Partial<Record<SelectionClient, PersonalClientSelection>> {
  const clientsValue = spec.clients;
  const clientArgs = spec.client_args;
  if (isObject(clientsValue)) {
    // Form B: a client -> {"args": [...]} mapping.
    if (clientArgs !== undefined) {
      throw new ValueError(
        `${where}: client_args must not be provided when clients is an object mapping`,
      );
    }
    if (Object.keys(clientsValue).length === 0) {
      throw new ValueError(`${where}.clients must name at least one client`);
    }
    const out: Partial<Record<SelectionClient, PersonalClientSelection>> = {};
    for (const [name, entry] of Object.entries(clientsValue)) {
      const client = clientOf(name, `${where}.clients`);
      const entryWhere = `${where}.clients.${client}`;
      if (!isObject(entry)) throw new ValueError(`${entryWhere} must be an object`);
      onlyKeys(entry, ['args'], entryWhere);
      requireKeys(entry, ['args'], entryWhere);
      out[client] = { args: argList(entry.args, `${entryWhere}.args`) };
    }
    return out;
  }
  // Form A: a unique client list plus optional per-client client_args.
  if (!Array.isArray(clientsValue) || clientsValue.length === 0) {
    throw new ValueError(`${where}.clients must name at least one client`);
  }
  const clients = clientsValue.map((entry, index) =>
    clientOf(entry, `${where}.clients[${index}]`),
  );
  if (new Set(clients).size !== clients.length) {
    throw new ValueError(`${where}.clients: duplicate client`);
  }
  const out: Partial<Record<SelectionClient, PersonalClientSelection>> = {};
  for (const client of clients) out[client] = { args: [] };
  if (clientArgs !== undefined) {
    if (!isObject(clientArgs)) {
      throw new ValueError(`${where}.client_args must be an object`);
    }
    for (const [name, args] of Object.entries(clientArgs)) {
      const client = clientOf(name, `${where}.client_args`);
      if (!Object.hasOwn(out, client)) {
        throw new ValueError(
          `${where}.client_args names ${client}, which is not a selected client`,
        );
      }
      out[client] = { args: argList(args, `${where}.client_args.${client}`) };
    }
  }
  return out;
}

function projectClients(spec: JsonObject, where: string): SelectionClient[] {
  if (spec.client_args !== undefined) {
    throw new ValueError(
      `${where}.client_args is valid only for a personal-layer spec`,
    );
  }
  if (spec.clients === undefined) return [];
  if (!Array.isArray(spec.clients) || spec.clients.length === 0) {
    throw new ValueError(`${where}.clients must be a non-empty array of clients`);
  }
  const clients = spec.clients.map((entry, index) =>
    clientOf(entry, `${where}.clients[${index}]`),
  );
  if (new Set(clients).size !== clients.length) {
    throw new ValueError(`${where}.clients: duplicate client`);
  }
  return clients;
}

/** Validate the versioned `--spec` input into a normalized AddSpec. */
export function parseAddSpec(input: unknown): AddSpec {
  const spec = toPlain(input);
  const where = 'add spec';
  if (!isObject(spec)) throw new ValueError(`${where}: root must be an object`);
  onlyKeys(
    spec,
    [
      'version',
      'id',
      'layer',
      'purpose',
      'connection',
      'auth',
      'clients',
      'client_args',
      'required',
      'workflows',
      'guidance',
      'credential_refs',
      'verification',
    ],
    where,
  );
  requireKeys(spec, ['version', 'id', 'layer', 'connection'], where);
  if (spec.version !== ADD_VERSION) {
    throw new ValueError(
      `${where}: unsupported version; this flow accepts version ${ADD_VERSION}`,
    );
  }
  if (
    typeof spec.id !== 'string' ||
    !SERVICE_ID.test(spec.id) ||
    LITERAL_CREDENTIAL.test(spec.id) ||
    EMBEDDED_CREDENTIAL_TOKEN.test(spec.id)
  ) {
    throw new ValueError(
      `${where}.id must match ^[a-z][a-z0-9-]*$ and must not carry a literal credential`,
    );
  }
  const layer = spec.layer;
  if (layer !== 'project' && layer !== 'personal') {
    throw new ValueError(`${where}.layer must be 'project' or 'personal'`);
  }
  if (!isObject(spec.connection)) {
    throw new ValueError(`${where}.connection must be an object`);
  }
  const connection = spec.connection;
  const transport = connection.type;
  if (transport !== 'remote' && transport !== 'stdio') {
    throw new ValueError(`${where}.connection.type must be 'remote' or 'stdio'`);
  }

  const hasConnectionAuth =
    Object.hasOwn(connection, 'auth') && connection.auth !== undefined;
  const hasSpecAuth = spec.auth !== undefined;
  if (hasConnectionAuth && hasSpecAuth) {
    throw new ValueError(
      `${where}: provide auth either at connection.auth or at the top-level auth field, not both`,
    );
  }
  const authInput = hasConnectionAuth ? connection.auth : spec.auth;
  if (transport === 'stdio' && authInput !== undefined) {
    throw new ValueError(`${where}: auth applies only to a remote connection`);
  }
  const auth = authInput === undefined ? undefined : authOf(authInput, `${where}.auth`);

  if (layer === 'personal') {
    for (const field of ['required', 'workflows', 'guidance', 'credential_refs', 'verification']) {
      if (Object.hasOwn(spec, field)) {
        throw new ValueError(`${where}.${field} is valid only for a project-layer spec`);
      }
    }
  } else {
    for (const field of ['required', 'workflows', 'verification']) {
      if (Object.hasOwn(spec, field) && spec[field] === undefined) {
        throw new ValueError(`${where}.${field} must be a value when present`);
      }
    }
  }

  const out: AddSpec = {
    id: spec.id as string,
    layer,
    connection,
    clients: [],
    clientEntries: {},
    required: false,
    workflows: ['*'],
    credentialRefs: [],
  };

  if (spec.purpose !== undefined) {
    if (typeof spec.purpose !== 'string' || !VISIBLE_TEXT.test(spec.purpose)) {
      throw new ValueError(`${where}.purpose must be non-empty visible text`);
    }
    if (
      layer === 'project'
        ? !isSafeProjectText(spec.purpose)
        : hasCredentialAssignment(spec.purpose) ||
          EMBEDDED_CREDENTIAL_TOKEN.test(spec.purpose)
    ) {
      throw new ValueError(
        `${where}.purpose must not contain local paths, private endpoints or literal credentials`,
      );
    }
    out.purpose = spec.purpose;
  } else if (layer === 'project') {
    throw new ValueError(`${where}.purpose is required for a project-layer spec`);
  }

  if (layer === 'project') {
    out.clients = projectClients(spec, where);
    if (spec.required !== undefined) {
      if (typeof spec.required !== 'boolean') {
        throw new ValueError(`${where}.required must be a boolean`);
      }
      out.required = spec.required;
    }
    if (spec.workflows !== undefined) {
      if (!Array.isArray(spec.workflows) || spec.workflows.length === 0) {
        throw new ValueError(`${where}.workflows must be a non-empty array`);
      }
      out.workflows = spec.workflows.map((entry, index) => {
        if (
          typeof entry !== 'string' ||
          !WORKFLOW.test(entry) ||
          LITERAL_CREDENTIAL.test(entry) ||
          EMBEDDED_CREDENTIAL_TOKEN.test(entry)
        ) {
          throw new ValueError(
            `${where}.workflows[${index}] must be '*' or match ^[a-z][a-z0-9-]*$ without literal credentials`,
          );
        }
        return entry;
      });
    }
    if (spec.guidance !== undefined) {
      if (!Array.isArray(spec.guidance) || spec.guidance.length === 0) {
        throw new ValueError(`${where}.guidance must be a non-empty array`);
      }
      out.guidance = spec.guidance.map((entry, index) => {
        if (!isSafeGuidancePath(entry)) {
          throw new ValueError(
            `${where}.guidance[${index}] must be a normalized repo-relative path without credentials or private hostnames`,
          );
        }
        return entry;
      });
    }
    if (spec.credential_refs !== undefined) {
      if (!Array.isArray(spec.credential_refs)) {
        throw new ValueError(`${where}.credential_refs must be an array of environment-variable names`);
      }
      out.credentialRefs = spec.credential_refs.map((entry, index) =>
        envNameOf(entry, `${where}.credential_refs[${index}]`),
      );
    }
    if (spec.verification !== undefined) {
      const verification = spec.verification;
      if (typeof verification === 'string') {
        if (!VISIBLE_TEXT.test(verification)) {
          throw new ValueError(`${where}.verification must be non-empty visible text`);
        }
        if (!isSafeProjectText(verification)) {
          throw new ValueError(
            `${where}.verification must not contain local paths, private endpoints or literal credentials`,
          );
        }
        out.verification = { description: verification, read_only: true };
      } else if (isObject(verification)) {
        onlyKeys(verification, ['description', 'read_only'], `${where}.verification`);
        requireKeys(verification, ['description'], `${where}.verification`);
        if (
          typeof verification.description !== 'string' ||
          !VISIBLE_TEXT.test(verification.description)
        ) {
          throw new ValueError(`${where}.verification.description must be non-empty visible text`);
        }
        if (!isSafeProjectText(verification.description)) {
          throw new ValueError(
            `${where}.verification.description must not contain local paths, private endpoints or literal credentials`,
          );
        }
        if (verification.read_only !== true) {
          throw new ValueError(
            `${where}.verification.read_only must be literally true; this contract declares bounded read-only checks only`,
          );
        }
        out.verification = { description: verification.description, read_only: true };
      } else {
        throw new ValueError(`${where}.verification must be a string or an object`);
      }
    }
  } else {
    out.clientEntries = personalClients(spec, where);
    out.clients = Object.keys(out.clientEntries) as SelectionClient[];
  }

  if (auth !== undefined) {
    connection.auth = auth;
  }
  return out;
}

function looksLikeCredentialSegment(segment: string): boolean {
  if (LITERAL_CREDENTIAL.test(segment) || EMBEDDED_CREDENTIAL_TOKEN.test(segment)) {
    return true;
  }
  if (/^(?:(?:[a-z]+-)?v\d+(?:\.\d+)?|oauth2|oidc|mcp|sse|rpc|ws|api)$/i.test(segment)) {
    return false;
  }
  if (
    /(?:secret|seekret|token|passwd|password|apikey|api[_-]?key|credential|bearer)/i.test(
      segment,
    )
  ) {
    return true;
  }
  if (/[\d_+=]/.test(segment)) return true;
  if (/[A-Z]/.test(segment) && segment.length >= 6) return true;
  if (/^[A-Z]{4,}$/.test(segment)) return true;
  if (!segment.includes('-') && segment.length >= 20) return true;
  return false;
}

function pathSegmentsContainCredential(segments: readonly string[]): boolean {
  for (const [index, segment] of segments.entries()) {
    for (const part of segment.split(/[;,&]/)) {
      if (part === '') continue;
      if (
        LITERAL_CREDENTIAL.test(part) ||
        EMBEDDED_CREDENTIAL_TOKEN.test(part) ||
        hasCredentialAssignment(part)
      ) {
        return true;
      }
      const eq = part.indexOf('=');
      const colon = part.indexOf(':');
      const sepIndex =
        eq >= 0 && (colon < 0 || eq < colon) ? eq : colon;
      if (sepIndex > 0 && sepIndex < part.length - 1) {
        if (credentialParam(part.slice(0, sepIndex), part.slice(sepIndex + 1))) {
          return true;
        }
      }
    }
    const base = segment.split(';')[0];
    if (CREDENTIAL_PARAM_KEY.test(base) && index + 1 < segments.length) {
      const next = segments[index + 1];
      if (
        GENERIC_ROUTE_PREFIX.test(base) &&
        (next.toLowerCase() === 'token' || !looksLikeCredentialSegment(next))
      ) {
        continue;
      }
      if (/^token$/i.test(base) && TOKEN_ROUTE_NEXT.test(next)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

/**
 * Whether either the raw unnormalized pathname or the WHATWG URL pathname
 * carries credential-shaped segments or token literals, while allowing
 * ordinary route forms such as `/auth/product/mcp` or `/auth/v1/mcp`.
 */
function hasCredentialUrlPath(url: string): boolean {
  const paths: string[] = [];
  const raw = rawUrlParts(url);
  if (raw !== null) paths.push(raw.path);
  try {
    paths.push(new URL(url).pathname);
  } catch {
    // Keep the raw pathname scan even if WHATWG URL parsing rejects partial URLs.
  }
  return paths.some((pathname) =>
    pathSegmentsContainCredential(
      pathname
        .split('/')
        .flatMap((segment) => uriDecodedFully(segment).split('/'))
        .filter((segment) => segment.length > 0),
    ),
  );
}

/**
 * Validate one remote URL for a project manifest entry. Runs before any
 * `mcpRequirements.diagnostics` call so raw URLs — which may carry a pasted
 * credential or private host — are never echoed. Returns the redacted
 * endpoint for error messages.
 */
function manifestRemoteUrl(value: unknown, where: string): string {
  const refuse = (reason: string): never => {
    throw new ValueError(`${where}.connection.url ${reason}`);
  };
  if (typeof value !== 'string' || !value.startsWith('https://')) {
    refuse('must be a bare https URL — scheme https is required');
  }
  const url = value as string;
  const report = endpointReport(url);
  const redacted = redactedEndpointUrl(report) ?? '<redacted-url>';
  if (!NO_CONTROLS.test(url) || /\s/.test(url)) {
    throw new ValueError(
      `${where}.connection.url (${redacted}) must not contain whitespace or control characters`,
    );
  }
  if (report === null || report.scheme !== 'https') {
    throw new ValueError(`${where}.connection.url (${redacted}) is not a valid https URL`);
  }
  if (report.userinfo_redacted) {
    refuse(
      `(${redacted}) must not embed credentials; use 'credential_refs' to name the environment variable instead`,
    );
  }
  if (hasCredentialUrlHost(url)) {
    refuse(
      `(${redacted}) must not embed credentials in its hostname; use 'auth' with a credential_ref naming an environment variable or OAuth instead`,
    );
  }
  if (report.query_redacted || report.fragment_redacted) {
    refuse(
      `(${redacted}) must not carry a query string or fragment — parameterized endpoints belong to the machine-local details a 'local_config_ref' points at`,
    );
  }
  if (!MANIFEST_URL.test(url)) {
    refuse(
      `(${redacted}) is not a valid shareable manifest URL; the host must be a dot-separated ASCII hostname with an optional numeric port and path`,
    );
  }
  if (report.host_class !== 'public') {
    refuse(
      `(${redacted}) does not resolve to a public endpoint; private, loopback and link-local endpoints stay machine-local — use 'local_config_ref' or layer 'personal' instead`,
    );
  }
  if (hasPrivateEndpointInPath(url)) {
    refuse(
      `(${redacted}) must not embed private endpoints or URLs in its path; keep private endpoints machine-local via 'local_config_ref' or layer 'personal' instead`,
    );
  }
  if (hasCredentialUrlPath(url)) {
    refuse(
      `(${redacted}) must not embed credentials in its path; use 'auth' with a credential_ref naming an environment variable or OAuth instead`,
    );
  }
  if (hasDotPathSegments(url)) {
    refuse(
      `(${redacted}) must use a canonical path without malformed percent-encoding, encoded separators, '.', '..' or '\\' segments`,
    );
  }
  return url;
}

/** A personal remote URL: http(s) only, no embedded credentials. */
function personalRemoteUrl(value: unknown, where: string, notes: string[]): string {
  const refuse = (reason: string): never => {
    throw new ValueError(`${where}.connection.url ${reason}`);
  };
  if (typeof value !== 'string') {
    refuse('must be a string');
  }
  const url = value as string;
  const report = endpointReport(url);
  const redacted = redactedEndpointUrl(report) ?? '<redacted-url>';
  if (!NO_CONTROLS.test(url) || /\s/.test(url)) {
    refuse(`(${redacted}) must not contain whitespace or control characters`);
  }
  if (
    report === null ||
    (report.scheme !== 'http' && report.scheme !== 'https')
  ) {
    throw new ValueError(`${where}.connection.url (${redacted}) must be an http or https URL`);
  }
  if (report.userinfo_redacted) {
    refuse(
      `(${redacted}) must not embed credentials; use auth with a credential_ref naming the environment variable instead`,
    );
  }
  if (hasCredentialUrlHost(url)) {
    refuse(
      `(${redacted}) must not embed credentials in its hostname; use auth with a credential_ref naming an environment variable or OAuth instead`,
    );
  }
  if (hasCredentialUrlPath(url)) {
    refuse(
      `(${redacted}) must not embed credentials in its path; use auth with a credential_ref naming an environment variable or OAuth instead`,
    );
  }
  if (hasDotPathSegments(url)) {
    refuse(
      `(${redacted}) must use a canonical path without malformed percent-encoding, encoded separators, '.', '..' or '\\' segments`,
    );
  }
  // A literal credential hiding in a query or fragment parameter refuses
  // outright — never echoed — while ordinary parameters keep their
  // redacted note below.
  if (hasCredentialUrlParams(url)) {
    refuse(
      `(${redacted}) must not carry literal credentials in its query string or fragment; use auth with a credential_ref naming an environment variable or OAuth instead`,
    );
  }
  if (report.query_redacted || report.fragment_redacted) {
    const kinds = [
      report.query_redacted ? 'query string' : null,
      report.fragment_redacted ? 'fragment' : null,
    ].filter((kind) => kind !== null);
    notes.push(
      `the personal endpoint carries a ${kinds.join(' and ')}; the written selection keeps it machine-local, and it is redacted in this preview`,
    );
  }
  return url;
}

/** Build the project manifest service entry from a validated spec. */
function projectServiceEntry(spec: AddSpec, guidance: string[]): JsonObject {
  const connection = spec.connection;
  const entryConnection: JsonObject = { type: connection.type };
  if (connection.type === 'remote') {
    if (Object.hasOwn(connection, 'url')) entryConnection.url = connection.url;
    if (Object.hasOwn(connection, 'local_config_ref')) {
      entryConnection.local_config_ref = connection.local_config_ref;
    }
    if (Object.hasOwn(connection, 'auth')) {
      entryConnection.auth = structuredClone(connection.auth);
    }
  } else {
    entryConnection.command_ref = connection.command_ref;
    if (Object.hasOwn(connection, 'local_config_ref')) {
      entryConnection.local_config_ref = connection.local_config_ref;
    }
  }
  const service: JsonObject = {
    id: spec.id,
    purpose: spec.purpose,
    required: spec.required,
    workflows: [...spec.workflows],
    guidance: [...guidance],
    connection: entryConnection,
  };
  if (spec.credentialRefs.length) service.credential_refs = [...spec.credentialRefs];
  const defaultVerification = `Perform a bounded read-only inspection of the ${spec.id} MCP service through its configured client; do not mutate service or project state.`;
  const fallbackVerification =
    'Perform a bounded read-only inspection of this MCP service through its configured client; do not mutate service or project state.';
  service.verification = {
    description:
      spec.verification?.description ??
      (isSafeProjectText(defaultVerification) ? defaultVerification : fallbackVerification),
    read_only: true,
  };
  return service;
}

function defaultCommandRef(id: string): string {
  return `MCP_COMMAND_${id.toUpperCase().replace(/-/g, '_')}`;
}

/** Normalize the spec's connection into its layer shape, refusing bad keys. */
function normalizeConnection(
  spec: AddSpec,
  notes: string[],
  options: { root: string; env: Record<string, string | undefined>; platform: string },
): { manifestConnection?: JsonObject; personalEntry?: PersonalServiceSelection; resolution?: JsonObject } {
  const where = 'add spec';
  const connection = spec.connection;
  if (spec.layer === 'project') {
    if (connection.type === 'remote') {
      onlyKeys(connection, ['type', 'url', 'local_config_ref', 'auth'], `${where}.connection`);
      const hasUrl = Object.hasOwn(connection, 'url');
      const hasRef = Object.hasOwn(connection, 'local_config_ref');
      if (hasUrl === hasRef) {
        throw new ValueError(
          `${where}.connection: a remote project service declares exactly one of 'url' or 'local_config_ref'`,
        );
      }
      const out: JsonObject = { type: 'remote' };
      if (hasUrl) out.url = manifestRemoteUrl(connection.url, where);
      if (hasRef) {
        out.local_config_ref = localConfigRefOf(
          connection.local_config_ref,
          `${where}.connection.local_config_ref`,
        );
      }
      if (Object.hasOwn(connection, 'auth')) {
        out.auth = structuredClone(connection.auth);
      }
      return { manifestConnection: out };
    }
    if (Object.hasOwn(connection, 'command')) {
      throw new ValueError(
        `${where}.connection: a tracked manifest never carries the literal executable command or path; use 'command_ref' naming an environment variable or machine-local setting, or layer 'personal'`,
      );
    }
    onlyKeys(connection, ['type', 'command_ref', 'local_config_ref'], `${where}.connection`);
    const out: JsonObject = { type: 'stdio' };
    if (Object.hasOwn(connection, 'command_ref')) {
      const ref = connection.command_ref;
      if (!isSafeCommandRef(ref)) {
        throw new ValueError(
          `${where}.connection.command_ref must match ^[A-Za-z][A-Za-z0-9_.-]*$ and name a reference rather than a literal credential`,
        );
      }
      out.command_ref = ref;
    } else {
      const candidateRef = defaultCommandRef(spec.id);
      if (!isSafeCommandRef(candidateRef)) {
        throw new ValueError(
          `${where}.connection.command_ref: the default command_ref derived from this service id is not a safe shareable reference; pass an explicit safe connection.command_ref`,
        );
      }
      out.command_ref = candidateRef;
    }
    if (Object.hasOwn(connection, 'local_config_ref')) {
      out.local_config_ref = localConfigRefOf(
        connection.local_config_ref,
        `${where}.connection.local_config_ref`,
      );
    }
    return { manifestConnection: out };
  }

  if (connection.type === 'remote') {
    for (const field of ['local_config_ref', 'command', 'command_ref']) {
      if (Object.hasOwn(connection, field)) {
        throw new ValueError(
          `${where}.connection.${field} is valid only for a project-layer spec`,
        );
      }
    }
    onlyKeys(connection, ['type', 'url', 'auth'], `${where}.connection`);
    if (!Object.hasOwn(connection, 'url')) {
      throw new ValueError(`${where}.connection.url is required for a personal remote service`);
    }
    const url = personalRemoteUrl(connection.url, where, notes);
    const entry: PersonalServiceSelection = {
      type: 'remote',
      url,
      clients: spec.clientEntries,
    };
    if (Object.hasOwn(connection, 'auth')) {
      entry.auth = structuredClone(connection.auth) as PersonalRemoteAuth;
    }
    return { personalEntry: entry };
  }
  for (const field of ['url', 'local_config_ref', 'command_ref', 'auth']) {
    if (Object.hasOwn(connection, field)) {
      throw new ValueError(
        `${where}.connection.${field} is valid only for a ${
          field === 'auth' ? 'remote' : 'project-layer'
        } spec`,
      );
    }
  }
  onlyKeys(connection, ['type', 'command'], `${where}.connection`);
  if (!Object.hasOwn(connection, 'command')) {
    throw new ValueError(`${where}.connection.command is required for a personal stdio service`);
  }
  const command = argList(connection.command, `${where}.connection.command`);
  if (command.length === 0) {
    throw new ValueError(`${where}.connection.command must be a non-empty array`);
  }
  for (const [client, clientEntry] of Object.entries(spec.clientEntries)) {
    if (clientEntry === undefined) continue;
    const effectiveCommand = [...command, ...clientEntry.args];
    assertNoCredentialArgs(
      effectiveCommand,
      `${where}.connection.command+${client}`,
    );
    if (
      client === 'antigravity' &&
      effectiveCommand.some((part) =>
        /\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\{env:[A-Za-z_][A-Za-z0-9_]*\}/.test(
          part,
        ),
      )
    ) {
      throw new ValueError(
        `${where}.connection.command+antigravity: Antigravity does not expand environment references in workspace mcp_config.json arguments; omit 'antigravity' for shell-expanded env references or inherit credentials from the parent environment without command-line references`,
      );
    }
  }
  const state = executableResolves(command[0], options) ? 'resolved' : 'missing';
  if (state === 'missing') {
    notes.push(
      'missing-executable: the executable does not currently resolve on this machine; install the host application separately before aligning clients — configure-mcp never installs applications',
    );
  }
  const resolution: JsonObject = {
    command: redactCommandToken(command[0]) ?? '<redacted-command>',
    state,
  };
  const entry: PersonalServiceSelection = {
    type: 'stdio',
    command,
    clients: spec.clientEntries,
  };
  return { personalEntry: entry, resolution };
}

/**
 * Ergonomic `guidance` resolution for project specs: the first existing
 * regular file inside `root` in deterministic priority order.
 */
export function resolveDefaultGuidance(
  root: string,
  serviceId: string,
  clients: readonly string[] = [],
): { guidance: string[]; guidance_source: 'explicit' | 'default' } {
  const candidates: string[] = [
    `docs/integrations/${serviceId}.md`,
    `docs/mcp/${serviceId}.md`,
    'docs/integrations/index.md',
    'docs/integrations.md',
    'AGENTS.md',
    '.agent-workflows/docs/mcp-requirements.md',
    'docs/mcp-requirements.md',
  ];
  const orderedClients = [
    ...new Set([
      ...clients.filter((client) => (CHECKOUT_CLIENT_ORDER as readonly string[]).includes(client)),
      ...CHECKOUT_CLIENT_ORDER,
    ]),
  ];
  for (const client of orderedClients) {
    const name = Object.hasOwn(CLIENT_GUIDANCE, client)
      ? CLIENT_GUIDANCE[client]
      : undefined;
    if (name === undefined) continue;
    candidates.push(`.agent-workflows/docs/${name}`, `docs/${name}`);
  }
  candidates.push('README.md');
  for (const candidate of candidates) {
    if (isSafeGuidancePath(candidate) && isContainedFile(root, candidate)) {
      return { guidance: [candidate], guidance_source: 'default' };
    }
  }
  const safeExample = isSafeGuidancePath(`docs/integrations/${serviceId}.md`)
    ? `docs/integrations/${serviceId}.md`
    : 'docs/integrations/index.md';
  throw new ValueError(
    `add spec.guidance: no default project documentation resolves in the checkout; ` +
      `pass an explicit repo-relative guidance path or create a project doc (for example AGENTS.md or ${safeExample})`,
  );
}

function resolveGuidance(
  root: string,
  spec: AddSpec,
): { guidance: string[]; guidance_source: 'explicit' | 'default' } {
  if (spec.guidance !== undefined) {
    for (const [index, entry] of spec.guidance.entries()) {
      if (!isContainedFile(root, entry)) {
        throw new ValueError(
          `add spec.guidance[${index}] does not resolve to an existing file inside the checkout; create the document or fix the reference`,
        );
      }
    }
    return { guidance: [...spec.guidance], guidance_source: 'explicit' };
  }
  return resolveDefaultGuidance(root, spec.id, spec.clients);
}

/** Strip `loadManifest`'s internal `_`-prefixed bookkeeping fields. */
function stripInternal(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripInternal);
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !key.startsWith('_'))
        .map(([key, member]) => [key, stripInternal(member)]),
    );
  }
  return value;
}

function manifestSnapshot(root: string): { path: string; document: JsonObject | null; digest: string | null } {
  const path = join(root, mcpRequirements.MANIFEST);
  const metaCheck = (
    target: string,
    isDirectory: boolean,
  ): ReturnType<typeof lstatSync> | undefined => {
    let stat: ReturnType<typeof lstatSync> | undefined;
    try {
      stat = lstatSync(target, { throwIfNoEntry: false });
    } catch {
      throw new ValueError(
        'existing .agents/mcp-requirements.json is invalid or unreadable; fix the project manifest before running mcp_configure add — no files written',
      );
    }
    if (stat && (isDirectory ? !stat.isDirectory() : !stat.isFile())) {
      throw new ValueError('mcp_configure add requires a regular checkout manifest and directory');
    }
    return stat;
  };
  metaCheck(dirname(path), true);
  const manifestStat = metaCheck(path, false);
  let bytes: Buffer | null = null;
  let document: JsonObject | null = null;
  if (manifestStat !== undefined) {
    let loaded: unknown;
    try {
      bytes = readFileSync(path);
      loaded = mcpRequirements.loadManifest(root);
    } catch {
      throw new ValueError(
        'existing .agents/mcp-requirements.json is invalid or unreadable; fix the project manifest before running mcp_configure add — no files written',
      );
    }
    document = stripInternal(toPlain(loaded)) as JsonObject;
  }
  return {
    path,
    document,
    digest: bytes === null ? null : createHash('sha256').update(bytes).digest('hex'),
  };
}

function canonicalDigest(value: unknown): string {
  return `sha256:${createHash('sha256').update(pyJson(value), 'utf8').digest('hex')}`;
}

function sortedRecord<T>(value: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
}

function sortSelections(selections: McpSelections): McpSelections {
  const sorted: McpSelections = {
    version: selections.version,
    declined: sortedRecord(selections.declined),
    personal: sortedRecord(selections.personal),
  };
  if (selections.catalog !== undefined) {
    sorted.catalog = sortedRecord(selections.catalog);
  }
  return sorted;
}

function redactArgs(args: readonly string[]): string[] {
  return args.map((arg) => (SIMPLE_CLI_FLAG.test(arg) ? arg : '<redacted-arg>'));
}

/** A personal selection with every private value replaced by a redacted token. */
export function redactPersonalSelection(entry: PersonalServiceSelection): JsonObject {
  const clients = Object.fromEntries(
    Object.entries(entry.clients).map(([client, selection]) => [
      client,
      { args: redactArgs((selection as PersonalClientSelection).args) },
    ]),
  );
  if (entry.type === 'remote') {
    const out: JsonObject = {
      type: 'remote',
      url: redactedEndpointUrl(endpointReport(entry.url)) ?? '<redacted-url>',
      clients,
    };
    if (entry.auth !== undefined) {
      const authCopy = structuredClone(entry.auth) as JsonObject;
      if (
        typeof authCopy.credential_ref === 'string' &&
        !isSafeEnvName(authCopy.credential_ref)
      ) {
        authCopy.credential_ref = '<redacted-credential-ref>';
      }
      out.auth = authCopy;
    }
    return out;
  }
  return {
    type: 'stdio',
    command: [
      redactCommandToken(entry.command[0]) ?? '<redacted-command>',
      ...redactArgs(entry.command.slice(1)),
    ],
    clients,
  };
}

/** A selections document safe for preview diffs: personal values redacted. */
export function redactSelections(selections: McpSelections): JsonObject {
  const out: JsonObject = {
    version: selections.version,
    declined: structuredClone(selections.declined),
    personal: Object.fromEntries(
      Object.entries(selections.personal).map(([id, entry]) => [
        id,
        redactPersonalSelection(entry),
      ]),
    ),
  };
  if (selections.catalog !== undefined) {
    out.catalog = structuredClone(selections.catalog);
  }
  return out;
}

/**
 * The shareable endpoint shape accepted in a manifest: bare https, public
 * host, no credentials, query or fragment — the same contract
 * `manifestRemoteUrl` enforces for newly added services.
 */
function manifestUrlSafe(url: string): boolean {
  const report = endpointReport(url);
  return (
    NO_CONTROLS.test(url) &&
    !/\s/.test(url) &&
    report !== null &&
    report.scheme === 'https' &&
    !report.userinfo_redacted &&
    !hasCredentialUrlHost(url) &&
    !report.query_redacted &&
    !report.fragment_redacted &&
    !hasPrivateEndpointInPath(url) &&
    !hasCredentialUrlPath(url) &&
    !hasDotPathSegments(url) &&
    MANIFEST_URL.test(url) &&
    report.host_class === 'public'
  );
}

/**
 * A copy of a manifest document safe for preview output only. Any
 * hand-authored existing service whose `id`, `workflows`, `url`,
 * `local_config_ref`, `command_ref`, `credential_refs`, `purpose` or
 * `verification.description` would fail today's validation is replaced by
 * a redacted token so private endpoints, local paths or credentials never
 * echo into previews, diffs or apply stdout. The document written to disk
 * is never mutated.
 */
function redactManifestDocument(doc: JsonObject): JsonObject {
  const services = (doc.services ?? []) as JsonObject[];
  const redacted = services.map((service) => {
    if (!isObject(service)) return service;
    const copy = structuredClone(service) as JsonObject;
    if (
      typeof copy.id === 'string' &&
      (LITERAL_CREDENTIAL.test(copy.id) || EMBEDDED_CREDENTIAL_TOKEN.test(copy.id))
    ) {
      copy.id = '<redacted-id>';
    }
    if (Array.isArray(copy.workflows)) {
      copy.workflows = copy.workflows.map((entry) =>
        typeof entry === 'string' &&
        !LITERAL_CREDENTIAL.test(entry) &&
        !EMBEDDED_CREDENTIAL_TOKEN.test(entry)
          ? entry
          : '<redacted-workflow>',
      );
    }
    if (Array.isArray(copy.guidance)) {
      copy.guidance = copy.guidance.map((entry) =>
        isSafeGuidancePath(entry) ? entry : '<redacted-guidance>',
      );
    }
    if (typeof copy.purpose === 'string' && !isSafeProjectText(copy.purpose)) {
      copy.purpose = '<redacted-purpose>';
    }
    if (
      isObject(copy.verification) &&
      typeof copy.verification.description === 'string' &&
      !isSafeProjectText(copy.verification.description)
    ) {
      copy.verification.description = '<redacted-verification>';
    }
    if (Array.isArray(copy.credential_refs)) {
      copy.credential_refs = copy.credential_refs.map((entry) =>
        isSafeEnvName(entry) ? entry : '<redacted-credential-ref>',
      );
    }
    const connection = copy.connection;
    if (!isObject(connection)) return copy;
    if (
      isObject(connection.auth) &&
      typeof connection.auth.credential_ref === 'string' &&
      !isSafeEnvName(connection.auth.credential_ref)
    ) {
      (connection.auth as JsonObject).credential_ref = '<redacted-credential-ref>';
    }
    if (
      connection.type === 'remote' &&
      typeof connection.url === 'string' &&
      !manifestUrlSafe(connection.url)
    ) {
      connection.url =
        redactedEndpointUrl(endpointReport(connection.url)) ?? '<redacted-url>';
    }
    if (
      typeof connection.local_config_ref === 'string' &&
      !isSafeLocalConfigRef(connection.local_config_ref)
    ) {
      connection.local_config_ref = '<redacted-local-config-ref>';
    }
    if (
      typeof connection.command_ref === 'string' &&
      !isSafeCommandRef(connection.command_ref)
    ) {
      connection.command_ref = '<redacted-command-ref>';
    }
    return copy;
  });
  return { ...doc, services: redacted };
}

const DISPATCHER = 'node .agent-workflows/bin/agent-workflows.ts mcp_configure';

function nextSteps(
  clients: readonly string[],
  options: { customSelectionsFile?: boolean; needsMachine?: boolean } = {},
): string[] {
  const steps: string[] = [];
  const checkout = clients.filter((client) => client !== 't3');
  const selectionsFlag = options.customSelectionsFile
    ? ' --machine-selections SELECTIONS_JSON'
    : '';
  const machineFlag = options.needsMachine ? ' [--machine MACHINE_JSON]' : '';
  if (checkout.length) {
    steps.push(
      `${DISPATCHER} check --root . --clients ${checkout.join(',')} [--mapping MAPPING_JSON]${machineFlag}${selectionsFlag}`,
      `${DISPATCHER} plan --root . --clients ${checkout.join(',')} --mapping MAPPING_JSON --selections REVIEWED_SELECTIONS_JSON${machineFlag} --out PLAN_JSON${selectionsFlag}`,
      `${DISPATCHER} apply --plan PLAN_JSON${machineFlag} --confirm${selectionsFlag}`,
    );
  }
  if (clients.includes('t3')) {
    const verifyFlags = options.customSelectionsFile
      ? ' --selections REVIEWED_SELECTIONS_JSON and --machine-selections SELECTIONS_JSON'
      : ' --selections REVIEWED_SELECTIONS_JSON';
    steps.push(
      `${DISPATCHER} check --root . --clients t3 --mapping MAPPING_JSON --machine MACHINE_JSON --t3-state T3_STATE_JSON --inventory INVENTORY_JSON${selectionsFlag}`,
      `${DISPATCHER} plan --root . --clients t3 --mapping MAPPING_JSON --selections REVIEWED_SELECTIONS_JSON --machine MACHINE_JSON --t3-state T3_STATE_JSON --inventory INVENTORY_JSON --out PLAN_JSON${selectionsFlag}`,
      `apply the confirmed T3 plan through the agent-led workflow: t3-verify the baseline with${verifyFlags}, run each remaining action through T3 tools, and re-verify after every write`,
    );
  }
  return steps;
}

export function canonicalRoot(root: string): string {
  const resolved = resolve(root);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export interface BuiltMcpAdd {
  preview: JsonObject;
  payloadDigest: string;
  physicalRoot: string;
  writesManifest: boolean;
  writesSelections: boolean;
  writeManifestDocument: JsonObject | null;
  writeSelectionsDocument: McpSelections | null;
}

/**
 * Build the exact redacted add preview. This function writes nothing.
 * `env`/`platform` feed the read-only executable resolution check for
 * personal stdio specs and default to this machine.
 */
export function buildMcpAdd(options: {
  root: string;
  spec: unknown;
  selections: McpSelections;
  customSelectionsFile?: boolean;
  env?: Record<string, string | undefined>;
  platform?: string;
}): BuiltMcpAdd {
  const root = canonicalRoot(options.root);
  const spec = parseAddSpec(options.spec);
  const selections = validateSelections(structuredClone(options.selections));
  const resolution = {
    root,
    env: options.env ?? process.env,
    platform: options.platform ?? process.platform,
  };
  const notes: string[] = [];

  const current = manifestSnapshot(root);
  const existingServices = (current.document?.services ?? []) as JsonObject[];
  const manifestIds = new Set(
    existingServices
      .filter((service) => isObject(service) && typeof service.id === 'string')
      .map((service) => service.id as string),
  );
  if (manifestIds.has(spec.id)) {
    throw new ValueError(
      `service id ${JSON.stringify(spec.id)} is already declared in the project manifest; choose a different id — no files written`,
    );
  }
  if (Object.hasOwn(selections.personal, spec.id)) {
    throw new ValueError(
      `service id ${JSON.stringify(spec.id)} is already present in the machine-local personal selections; choose a different id — no files written`,
    );
  }

  const normalized = normalizeConnection(spec, notes, resolution);

  let service: JsonObject;
  let stepClients: readonly string[];
  let serviceEntry: JsonObject | undefined;
  let writeManifestDocument: JsonObject | null = null;
  let writeSelectionsDocument: McpSelections | null = null;
  if (spec.layer === 'project') {
    const { guidance, guidance_source } = resolveGuidance(root, spec);
    const connection = normalized.manifestConnection as JsonObject;
    if (
      connection.type === 'remote' &&
      typeof connection.url === 'string' &&
      existingServices.some(
        (existing) =>
          isObject(existing.connection) &&
          (existing.connection as JsonObject).url === connection.url,
      )
    ) {
      notes.push(
        `the endpoint URL is already declared by another manifest service under a different id; confirm this is a distinct service before confirming`,
      );
    }
    const entry = projectServiceEntry(
      { ...spec, connection },
      guidance,
    );
    serviceEntry = entry;
    writeManifestDocument = {
      version: mcpRequirements.SUPPORTED_VERSION,
      services: [...existingServices, entry],
    };
    const manifestDiagnostics = mcpRequirements.diagnostics(writeManifestDocument, root);
    if (manifestDiagnostics.length) {
      throw new ValueError(
        `the generated manifest entry does not satisfy the schema: ${manifestDiagnostics.length} validation error(s); check entry fields and use a bare HTTPS URL with no credentials, query, or fragment`,
      );
    }
    stepClients =
      spec.clients.length > 0
        ? spec.clients
        : CHECKOUT_CLIENT_ORDER.slice(0, 3);
    service = {
      id: spec.id,
      layer: 'project',
      purpose: spec.purpose,
      required: spec.required,
      workflows: spec.workflows,
      guidance,
      guidance_source,
      connection,
      clients: stepClients,
    };
    if (spec.credentialRefs.length) service.credential_refs = [...spec.credentialRefs];
    service.verification = entry.verification;
  } else {
    const entry = normalized.personalEntry as PersonalServiceSelection;
    writeSelectionsDocument = sortSelections(
      validateSelections(withPersonalSelection(selections, spec.id, entry)),
    );
    stepClients = spec.clients;
    service = {
      id: spec.id,
      layer: 'personal',
      ...(spec.purpose !== undefined
        ? {
            purpose: isSafeProjectText(spec.purpose)
              ? spec.purpose
              : '<redacted-purpose>',
          }
        : {}),
      selection: redactPersonalSelection(entry),
      clients: stepClients,
    };
    if (normalized.resolution !== undefined) {
      service.resolution = normalized.resolution;
    }
  }

  const currentSelections = sortSelections(selections);
  // The diff only ever carries the new entry: existing manifest services
  // are never echoed in `json_diff`.
  const manifestDiff: JsonObject[] =
    writeManifestDocument === null
      ? []
      : current.document === null
        ? [
            {
              op: 'add',
              path: '',
              value: redactManifestDocument(writeManifestDocument),
            },
          ]
        : [
            {
              op: 'add',
              path: `/services/${existingServices.length}`,
              value: serviceEntry as JsonObject,
            },
          ];
  const selectionsDiff = jsonDiff(
    redactSelections(currentSelections),
    redactSelections(writeSelectionsDocument ?? currentSelections),
  );
  const needsMachine =
    spec.layer === 'project' &&
    normalized.manifestConnection !== undefined &&
    (Object.hasOwn(normalized.manifestConnection, 'local_config_ref') ||
      Object.hasOwn(normalized.manifestConnection, 'command_ref'));
  const preview: JsonObject = {
    kind: ADD_KIND,
    version: ADD_VERSION,
    confirmed: false,
    service,
    manifest: {
      path: mcpRequirements.MANIFEST,
      present: current.document !== null,
      create: current.document === null && writeManifestDocument !== null,
      before_digest: current.digest,
      // Never echo the existing manifest: a personal add emits nothing and
      // a project add emits only the redacted write document.
      document:
        writeManifestDocument === null
          ? null
          : redactManifestDocument(writeManifestDocument),
      json_diff: manifestDiff,
    },
    selections: {
      before_digest: canonicalDigest(currentSelections),
      redacted: true,
      json_diff: selectionsDiff,
    },
    next_steps: nextSteps(stepClients, {
      customSelectionsFile: options.customSelectionsFile ?? false,
      needsMachine,
    }),
    notes: [
      'preview only: neither the project manifest nor the machine-local selections file is written without the recorded confirmation flag',
      'missing host applications are reported and are never installed by configure-mcp; OAuth flows are never signed into',
      ...notes,
    ],
  };
  const payloadDigest = canonicalDigest({
    manifest: writeManifestDocument,
    selections: writeSelectionsDocument,
  });
  return {
    preview,
    payloadDigest,
    physicalRoot: root,
    writesManifest: writeManifestDocument !== null,
    writesSelections: writeSelectionsDocument !== null,
    writeManifestDocument,
    writeSelectionsDocument,
  };
}

/**
 * Digest binding the reviewed preview to the physical checkout root,
 * selections path and exact write payload. Mutating any private URL, local
 * path, argument in `--spec`, or symlink target between preview and
 * confirm invalidates it.
 */
export function previewDigestForAdd(
  root: string,
  selectionsPath: string,
  built: BuiltMcpAdd,
): string {
  const physicalRoot = canonicalRoot(root);
  const safeSelectionsPath = assertOutsideCheckout(physicalRoot, selectionsPath);
  return canonicalDigest([
    physicalRoot,
    resolve(safeSelectionsPath),
    built.preview,
    built.payloadDigest,
  ]);
}

function stableLockBaseDir(): string {
  if (process.platform !== 'win32') {
    const baseTmp = existsSync('/tmp') ? realpathSync('/tmp') : '/tmp';
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
    return join(baseTmp, `agent-workflows-mcp-locks-${uid}`);
  }
  const base =
    process.env.LOCALAPPDATA?.trim() || userInfo().homedir || tmpdir();
  return join(
    existsSync(base) ? realpathSync(base) : base,
    'agent-workflows-mcp-locks',
  );
}

/**
 * Root-keyed lock path for project manifest writes, anchored in a stable
 * OS lock directory outside every checkout rather than mutable `TMPDIR`,
 * `HOME` or `--selections-file` directories so separate processes targeting
 * the same repository serialize consistently.
 */
export function manifestLockPath(root: string): string {
  const canonRoot = canonicalRoot(root);
  return join(
    stableLockBaseDir(),
    `.mcp-manifest-${createHash('sha256').update(canonRoot).digest('hex').slice(0, 32)}.lock`,
  );
}

/**
 * Mutual exclusion over a `--confirm` run: both the manifest and the
 * machine-local selections are locked before revalidation so a racing
 * preview-confirm cannot interleave its own write. Lock directories live
 * strictly outside the checkout — the `.agents/` tree is never touched.
 */
export function withAddLocks<T>(
  root: string,
  selectionsPath: string,
  fn: () => T,
): T {
  const physicalRoot = canonicalRoot(root);
  const safeSelectionsPath = assertOutsideCheckout(physicalRoot, selectionsPath);
  const selectionsDir = dirname(safeSelectionsPath);
  const manifestLock = manifestLockPath(physicalRoot);
  const manifestLockDir = dirname(manifestLock);
  const lockRefusal = (): never => {
    throw new ValueError(
      'unable to acquire confirmation lock for MCP selections or manifest; verify directory permissions outside every checkout — no files written',
    );
  };
  assertOutsideCheckout(physicalRoot, join(manifestLockDir, '.lock-check'));
  let selectionsLock: string;
  try {
    mkdirSync(selectionsDir, { recursive: true });
    mkdirSync(manifestLockDir, { recursive: true, mode: 0o700 });
    const lockDirStat = lstatSync(manifestLockDir);
    if (
      lockDirStat.isSymbolicLink() ||
      !lockDirStat.isDirectory() ||
      (process.platform !== 'win32' &&
        typeof process.getuid === 'function' &&
        lockDirStat.uid !== process.getuid())
    ) {
      lockRefusal();
    }
    selectionsLock = join(
      realpathSync(selectionsDir),
      `${basename(safeSelectionsPath)}.lock`,
    );
  } catch (error) {
    if (error instanceof ValueError) throw error;
    lockRefusal();
  }
  const locks = [selectionsLock!, manifestLock];
  const acquired: string[] = [];
  try {
    for (const lock of locks) {
      try {
        mkdirSync(lock);
        acquired.push(lock);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new ValueError(
            'another mcp_configure add or adoption confirmation is in progress; retry after reviewing a fresh preview — no files written',
          );
        }
        lockRefusal();
      }
    }
    return fn();
  } finally {
    for (const lock of acquired.slice().reverse()) {
      try {
        rmdirSync(lock);
      } catch {
        // Best-effort unlock cleanup; never replace the original outcome with an OS path.
      }
    }
  }
}

/**
 * Write the reviewed add outcome. The caller must have shown the exact
 * redacted preview; both before-digests are re-verified before any write
 * and every file is written atomically.
 */
export function applyMcpAdd(
  built: BuiltMcpAdd,
  options: { root: string; selectionsPath: string },
): JsonObject {
  const preview = built.preview;
  if (preview.kind !== ADD_KIND || preview.version !== ADD_VERSION) {
    throw new ValueError('add preview is not a version 1 mcp-service-add document');
  }
  const root = canonicalRoot(options.root);
  if (built.physicalRoot !== root) {
    throw new ValueError(
      'checkout root changed since preview; review a fresh diff before applying — no files written',
    );
  }
  const safeSelectionsPath = assertOutsideCheckout(root, options.selectionsPath);
  const manifest = preview.manifest as JsonObject;
  const selectionsInfo = preview.selections as JsonObject;
  const current = manifestSnapshot(root);
  if (current.digest !== manifest.before_digest) {
    throw new ValueError('manifest changed since preview; review a fresh diff before applying — no files written');
  }
  const currentSelections = sortSelections(readSelections(safeSelectionsPath));
  if (canonicalDigest(currentSelections) !== selectionsInfo.before_digest) {
    throw new ValueError('machine selections changed since preview; review a fresh diff before applying — no files written');
  }
  const serviceId = (preview.service as JsonObject).id;
  if (
    typeof serviceId === 'string' &&
    ((current.document?.services ?? []) as JsonObject[]).some(
      (entry) => isObject(entry) && entry.id === serviceId,
    )
  ) {
    throw new ValueError('service id is already declared in the project manifest since preview; choose a different id — no files written');
  }
  if (
    typeof serviceId === 'string' &&
    Object.hasOwn(currentSelections.personal, serviceId)
  ) {
    throw new ValueError('service id is already present in the machine-local personal selections since preview; choose a different id — no files written');
  }
  const written: string[] = [];
  if (built.writesManifest && built.writeManifestDocument !== null) {
    const before = (current.document?.services ?? []) as JsonObject[];
    const after = (built.writeManifestDocument.services ?? []) as JsonObject[];
    if (
      pyJson(after.slice(0, before.length)) !== pyJson(before) ||
      mcpRequirements.diagnostics(built.writeManifestDocument, root).length
    ) {
      throw new ValueError('add may only append valid services to the manifest — no files written');
    }
    try {
      atomicWrite(current.path, `${pyJson(built.writeManifestDocument, 2)}\n`, {
        createOnly: current.document === null,
      });
    } catch (error) {
      if (error instanceof ValueError) throw error;
      throw new ValueError(
        'unable to write .agents/mcp-requirements.json; verify directory permissions — no files written',
      );
    }
    written.push(mcpRequirements.MANIFEST);
  }
  if (built.writesSelections && built.writeSelectionsDocument !== null) {
    writeSelections(
      safeSelectionsPath,
      validateSelections(built.writeSelectionsDocument),
    );
    written.push('<machine-selections>');
  }
  return {
    kind: ADD_KIND,
    version: ADD_VERSION,
    applied: true,
    written,
    service: preview.service,
    next_steps: preview.next_steps,
    preview,
  };
}
