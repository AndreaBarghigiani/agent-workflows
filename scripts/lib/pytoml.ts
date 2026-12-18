/**
 * `tomllib` stand-in: the vendored smol-toml parser behind CPython 3.12's
 * accept/reject verdict. Only `scripts/validate.ts` loads TOML now (Codex
 * agent profiles); the library parses no routing or connection TOML.
 */
import {
  parse as tomlParse,
  TomlError,
} from '../vendor/smol-toml/index.js';
import { ValueError } from './pyerrors.ts';

/**
 * `tomllib.loads` through the vendored smol-toml parser. Parse verdicts
 * and values are CPython-compatible: accepted documents are re-scanned
 * by `tomllibCompatCheck`, which raises `ValueError` on the constructs
 * smol-toml accepts but `tomllib` rejects. Embedded diagnostic wording
 * is smol-toml's or the check's and is allowed difference 3 in
 * docs/node-port.md. Do not translate it into `tomllib` sentences.
 */
export function tomlLoads(text: string): Record<string, unknown> {
  let data: Record<string, unknown>;
  try {
    data = tomlParse(text, { integersAsBigInt: true }) as Record<
      string,
      unknown
    >;
  } catch (error) {
    if (error instanceof TomlError) {
      const short = error.message.split('\n')[0];
      throw new ValueError(
        `${short} (at line ${error.line}, column ${error.column})`,
      );
    }
    throw error;
  }
  tomllibCompatCheck(text);
  return data;
}

// --- `tomllib` verdict compatibility ---------------------------------------
//
// smol-toml 1.9.1 accepts documents CPython 3.12 `tomllib` rejects, so
// `tomlLoads` re-scans every accepted document for those constructs and
// raises `ValueError`; every load path in this module shares `tomllib`'s
// verdict while parsed values still come from smol-toml. The covered
// classes:
//
// - inline tables spanning a newline — any raw `\n`/`\r` between `{`
//   and its `}` outside strings — or carrying a trailing comma;
// - `\e` and `\x` escapes in basic strings, including quoted keys;
//   `tomllib` accepts only `\b \t \n \f \r \" \\ \uXXXX \UXXXXXXXX`
//   while smol-toml maps `\e` to ESC and reads `\x` as a two-digit
//   Unicode escape;
// - local times without a seconds field (`10:00`, including inside
//   datetimes) — `tomllib` requires `HH:MM:SS`;
// - calendar values JavaScript's `Date` normalizes where `datetime`
//   raises: `1979-02-29`, `0000-01-01` and friends roll over.
//
// The document already parsed, so the scan only lexes strings, comments,
// bare atoms and the `{}`/`[]` nesting — it does not re-validate grammar.

/** Escape characters `tomllib` allows after `\` in a basic string. */
const TOML_BASIC_ESCAPES = new Set('btnfr"\\uU');

/**
 * `tomllib`'s datetime grammar minus the space separator — a
 * space-separated pair is validated in two steps below. Offsets and
 * ranges are regex-bound so a full match only needs the calendar check.
 */
const TOML_DATETIME =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:[Tt]([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,6}\d*)?(?:(?:[Zz])|(?:[+-])([01]\d|2[0-3]):([0-5]\d))?)?$/;
/** The time half of a space-separated datetime (offset allowed). */
const TOML_DATETIME_TIME =
  /^([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,6}\d*)?(?:(?:[Zz])|(?:[+-])([01]\d|2[0-3]):([0-5]\d))?$/;
/** `tomllib`'s local-time grammar: seconds are required. */
const TOML_LOCALTIME =
  /^([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,6}\d*)?$/;
const TOML_DATE_LIKE = /^\d{4}-\d{2}-\d{2}/;
const TOML_TIME_LIKE = /^\d{2}:\d{2}/;
/** Characters that terminate a bare TOML value token. */
const TOML_ATOM_END = /[\s,#[\]{}"'=]/;

/** Line/column for `pos`, computed like smol-toml's `TomlError`. */
function tomlLineColumn(text: string, pos: number): [number, number] {
  const before = text.slice(0, pos).split(/\r?\n/);
  return [before.length, before[before.length - 1].length + 1];
}

function tomlCompatReject(text: string, pos: number, reason: string): never {
  const [line, column] = tomlLineColumn(text, pos);
  throw new ValueError(
    `Invalid TOML document: ${reason} (at line ${line}, column ${column})`,
  );
}

/** Days in `month` of `year`, matching `datetime`'s calendar rules. */
function tomlDaysInMonth(year: number, month: number): number {
  if (month === 2) {
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/**
 * Scan a string token starting at `start` (`'` or `"`, single-line or
 * triple-quoted) and return the index after its closing delimiter.
 * Basic strings are checked for escapes `tomllib` rejects.
 */
function scanTomlString(text: string, start: number): number {
  const quote = text.charCodeAt(start);
  const multiline =
    text.charCodeAt(start + 1) === quote &&
    text.charCodeAt(start + 2) === quote;
  let i = start + (multiline ? 3 : 1);
  if (multiline) {
    // The first newline after the opening delimiter is trimmed.
    if (text.charCodeAt(i) === 0x0a) i += 1;
    else if (text.charCodeAt(i) === 0x0d && text.charCodeAt(i + 1) === 0x0a)
      i += 2;
  }
  const basic = quote === 0x22;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === quote) {
      if (!multiline) return i + 1;
      if (
        text.charCodeAt(i + 1) === quote &&
        text.charCodeAt(i + 2) === quote
      ) {
        // A run of 3-5 quotes closes the string; the fourth and fifth
        // are content.
        i += 3;
        while (text.charCodeAt(i) === quote) i += 1;
        return i;
      }
      i += 1;
      continue;
    }
    if (basic && c === 0x5c /* \ */) {
      const next = text.charCodeAt(i + 1);
      const lineEscape =
        multiline &&
        (next === 0x20 ||
          next === 0x09 ||
          next === 0x0a ||
          (next === 0x0d && text.charCodeAt(i + 2) === 0x0a));
      if (!lineEscape && !TOML_BASIC_ESCAPES.has(text[i + 1] ?? '')) {
        tomlCompatReject(text, i, 'unsupported escape sequence');
      }
      i += 2;
      continue;
    }
    if (!multiline && (c === 0x0a || c === 0x0d)) return i;
    i += 1;
  }
  return i;
}

/**
 * Scan a `[table]` or `[[array]]` header at `start` and return the index
 * after its closing bracket(s). Quoted key parts go through the string
 * scanner so `\e`-style escapes in keys are checked.
 */
function scanTomlTableHeader(text: string, start: number): number {
  let i = start + 1;
  let closing = 1;
  if (text.charCodeAt(i) === 0x5b) {
    i += 1;
    closing = 2;
  }
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 0x22 || c === 0x27) {
      i = scanTomlString(text, i);
      continue;
    }
    if (c === 0x5d /* ] */) {
      i += 1;
      closing -= 1;
      if (closing === 0) return i;
      continue;
    }
    i += 1;
  }
  return i;
}

/** Index after the bare atom starting at `start`. */
function scanTomlAtomEnd(text: string, start: number): number {
  let i = start;
  while (i < text.length && !TOML_ATOM_END.test(text[i])) i += 1;
  return i;
}

/**
 * Scan a bare value token at `start`, validate date/time shapes against
 * `tomllib`'s grammar, and return the index after it. A `YYYY-MM-DD`
 * atom followed by a space and a digit is smol-toml's space-separated
 * datetime; the time atom is validated too.
 */
function scanTomlValueAtom(text: string, start: number): number {
  const end = scanTomlAtomEnd(text, start);
  const atom = text.slice(start, end);
  const reject = (pos: number): never =>
    tomlCompatReject(text, pos, 'invalid date, datetime or time value');
  if (TOML_DATE_LIKE.test(atom)) {
    const match = TOML_DATETIME.exec(atom);
    if (match === null) reject(start);
    else {
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      if (year === 0 || day > tomlDaysInMonth(year, month)) reject(start);
      if (
        match[4] === undefined &&
        text[end] === ' ' &&
        text.charCodeAt(end + 1) >= 0x30 &&
        text.charCodeAt(end + 1) <= 0x39
      ) {
        // Space-separated datetime: the second atom must be a full
        // time.
        const timeEnd = scanTomlAtomEnd(text, end + 1);
        if (!TOML_DATETIME_TIME.test(text.slice(end + 1, timeEnd))) {
          reject(end + 1);
        }
        return timeEnd;
      }
    }
  } else if (TOML_TIME_LIKE.test(atom) && !TOML_LOCALTIME.test(atom)) {
    reject(start);
  }
  return end;
}

/**
 * Reject an accepted document when `tomllib` would reject it — see the
 * section comment for the covered constructs.
 */
function tomllibCompatCheck(text: string): void {
  const stack: ('a' | 'i')[] = [];
  let mode: 'stmt' | 'key' | 'ikey' | 'value' | 'sep' = 'stmt';
  let afterComma = false;
  let i = 0;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 0x20 || c === 0x09) {
      i += 1;
      continue;
    }
    if (c === 0x23 /* # */) {
      while (i < text.length && text.charCodeAt(i) !== 0x0a) i += 1;
      continue;
    }
    if (c === 0x0a || c === 0x0d) {
      // Only the innermost container matters: a newline inside an array
      // nested in an inline table is legal because the array's parser
      // consumes it.
      if (stack[stack.length - 1] === 'i') {
        tomlCompatReject(
          text,
          i,
          'newlines are not allowed inside inline tables',
        );
      }
      i += c === 0x0d && text.charCodeAt(i + 1) === 0x0a ? 2 : 1;
      if (stack.length === 0) mode = 'stmt';
      else if (stack[stack.length - 1] === 'a') mode = 'value';
      continue;
    }
    switch (mode) {
      case 'stmt': {
        if (c === 0x5b /* [ */) {
          i = scanTomlTableHeader(text, i);
          mode = 'sep';
        } else {
          mode = 'key';
        }
        break;
      }
      case 'key': {
        if (c === 0x3d /* = */) {
          i += 1;
          mode = 'value';
        } else if (c === 0x22 || c === 0x27) {
          i = scanTomlString(text, i);
        } else {
          i += 1;
        }
        break;
      }
      case 'ikey': {
        if (c === 0x7d /* } */) {
          if (afterComma) {
            tomlCompatReject(
              text,
              i,
              'trailing commas are not allowed inside inline tables',
            );
          }
          stack.pop();
          i += 1;
          mode = 'sep';
        } else if (c === 0x3d) {
          i += 1;
          afterComma = false;
          mode = 'value';
        } else if (c === 0x22 || c === 0x27) {
          afterComma = false;
          i = scanTomlString(text, i);
        } else {
          afterComma = false;
          i += 1;
        }
        break;
      }
      case 'value': {
        if (c === 0x7b /* { */) {
          stack.push('i');
          afterComma = false;
          i += 1;
          mode = 'ikey';
        } else if (c === 0x5b /* [ */) {
          stack.push('a');
          i += 1;
        } else if (c === 0x22 || c === 0x27) {
          i = scanTomlString(text, i);
          mode = 'sep';
        } else if (c === 0x5d /* ] */ && stack[stack.length - 1] === 'a') {
          stack.pop();
          i += 1;
          mode = 'sep';
        } else if (c === 0x2c || c === 0x3d || c === 0x7d) {
          // Not a value start; unreachable for accepted documents.
          i += 1;
        } else {
          i = scanTomlValueAtom(text, i);
          mode = 'sep';
        }
        break;
      }
      case 'sep': {
        if (c === 0x2c /* , */) {
          i += 1;
          if (stack[stack.length - 1] === 'i') {
            mode = 'ikey';
            afterComma = true;
          } else {
            mode = 'value';
          }
        } else if (c === 0x5d && stack[stack.length - 1] === 'a') {
          stack.pop();
          i += 1;
        } else if (c === 0x7d && stack[stack.length - 1] === 'i') {
          stack.pop();
          i += 1;
        } else {
          // Unreachable for accepted documents.
          i += 1;
        }
        break;
      }
    }
  }
}
