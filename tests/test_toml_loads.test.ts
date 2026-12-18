/**
 * `tomlLoads` is the `tomllib` stand-in `scripts/validate.ts` uses for
 * Codex agent profiles: it must refuse the documents smol-toml accepts but
 * CPython's `tomllib` rejects, and still parse the ones both accept.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ValueError } from '../scripts/lib/pyerrors.ts';
import { tomlLoads } from '../scripts/lib/pytoml.ts';

const REFUSED = [
  // Trailing comma / raw newline inside an inline table.
  'unrelated = { a = 1, }\n',
  'unrelated = {\na = 1\n}\n',
  // `\e` and `\x` escapes `tomllib` does not allow.
  'unrelated = "\\e"\n',
  'unrelated = "\\x41"\n',
  // Calendar dates `datetime` rejects.
  'unrelated = 1979-02-29\n',
  'unrelated = 0000-01-01\n',
  // Local time without a seconds field.
  'unrelated = 10:00\n',
];

test('tomllib verdict gaps are refused with a ValueError', () => {
  for (const document of REFUSED) {
    assert.throws(
      () => tomlLoads(document),
      (error: unknown) =>
        error instanceof ValueError &&
        /Invalid TOML document: .*\(at line \d+, column \d+\)/.test(
          error.message,
        ),
      document,
    );
  }
});

test('documents tomllib also accepts still parse', () => {
  const data = tomlLoads(
    'unrelated = { a = 1, b = [\n1,\n2\n], c = 2020-02-29 }\n',
  ) as { unrelated: { a: unknown; b: unknown[]; c: Date } };
  assert.equal(Number(data.unrelated.a), 1);
  assert.deepEqual(data.unrelated.b.map(Number), [1, 2]);
  assert.equal(data.unrelated.c.toISOString().slice(0, 10), '2020-02-29');
});
