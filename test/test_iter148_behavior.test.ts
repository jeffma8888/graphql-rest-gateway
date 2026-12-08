import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WRITE_KEYS, WRITE_INVALIDATES } from '../src/gateway/datasources/writes';

/**
 * iter-148: docs sweep for the key-scoped `/reviews/by-book` write clear
 * (PRODUCT row 186). Row 185 scoped an `addReview` clear of cached
 * `/reviews/by-book` bodies to the written `bookId`; this pins every prose
 * surface that describes that clear (README options table, §6 diagram, §10,
 * two §8 bullets, and two public TSDoc blocks) against the exported
 * `WRITE_KEYS` table via one guard rule `G`: a surface naming a keyed route
 * must also name its key field.
 *
 * Black-box doc test: surfaces are located by heading/prefix/marker substrings
 * read at test time (no line numbers, no sha, H1). No server boot, no timing
 * bound (H2).
 */

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(path.join(REPO, 'README.md'), 'utf8');
const README_LINES = README.split('\n');
const SERVER_TS = readFileSync(path.join(REPO, 'src/gateway/server.ts'), 'utf8');
const REST_CLIENT_TS = readFileSync(path.join(REPO, 'src/gateway/datasources/rest-client.ts'), 'utf8');

type Keys = Record<string, { route: string; field: string }>;

/** Guard rule G: for every {route, field} of keys, text naming route also names field. */
function G(text: string, keys: Keys): boolean {
  return Object.values(keys).every(({ route, field }) => !text.includes(route) || text.includes(field));
}

function lineStartingWith(prefix: string): string {
  const hits = README_LINES.filter((l) => l.startsWith(prefix));
  expect(hits.length, `README lines starting with ${prefix}`).toBe(1);
  return hits[0]!;
}

function lineContaining(needle: string): string {
  const hits = README_LINES.filter((l) => l.includes(needle));
  expect(hits.length, `README lines containing ${needle}`).toBe(1);
  return hits[0]!;
}

/** Text from the last `/**` before `marker` up to `marker`. */
function tsdocAbove(src: string, marker: string): string {
  const at = src.indexOf(marker);
  expect(at, `marker ${marker}`).toBeGreaterThan(0);
  const start = src.lastIndexOf('/**', at);
  expect(start, `TSDoc opener above ${marker}`).toBeGreaterThanOrEqual(0);
  return src.slice(start, at);
}

function s3(): string {
  const from = README_LINES.findIndex((l) => l.startsWith('writes.ts'));
  expect(from, 'diagram line starting with writes.ts').toBeGreaterThanOrEqual(0);
  const rel = README_LINES.slice(from + 1).findIndex((l) => l.startsWith('rest-client.ts'));
  expect(rel, 'diagram line starting with rest-client.ts after writes.ts').toBeGreaterThanOrEqual(0);
  return README_LINES.slice(from, from + 1 + rel).join('\n');
}

const S1 = () => lineStartingWith('| `downstreamCacheTtlMs` |');
const S2 = () => tsdocAbove(SERVER_TS, 'downstreamCacheTtlMs?:');
const S3 = s3;
const S4 = () => lineStartingWith('- **A cross-replica downstream cache**');
const S5 = () => tsdocAbove(REST_CLIENT_TS, 'export class DownstreamCache');
const S6 = () => lineContaining('(`test_iter105_behavior.test.ts`)');
const S7 = () => lineContaining('(`test_iter124_behavior.test.ts`)');

const S1_TO_S4: Array<[string, () => string]> = [
  ['S1 options table', S1],
  ['S2 downstreamCacheTtlMs TSDoc', S2],
  ['S3 §6 diagram writes.ts block', S3],
  ['S4 §10 cross-replica bullet', S4],
];

describe('iter-148 EB1: S1–S4 satisfy G(text, WRITE_KEYS)', () => {
  for (const [name, get] of S1_TO_S4) {
    it(`${name} is non-empty and satisfies the WRITE_KEYS guard`, () => {
      const text = get();
      expect(text.trim().length).toBeGreaterThan(0);
      expect(G(text, WRITE_KEYS)).toBe(true);
    });
    it(`${name} mentions /reviews/by-book and its key field bookId`, () => {
      const text = get();
      expect(text).toContain('/reviews/by-book');
      expect(text).toContain('bookId');
    });
  }
});

describe('iter-148 EB2: S1, S2, S4 say the scope is the written key', () => {
  for (const [name, get] of [S1_TO_S4[0]!, S1_TO_S4[1]!, S1_TO_S4[3]!]) {
    it(`${name} contains "written"`, () => {
      expect(get()).toMatch(/\bwritten\b/);
    });
  }
});

describe('iter-148 EB3: S1–S4 still say /reviews/by-ids is cleared', () => {
  for (const [name, get] of S1_TO_S4) {
    it(`${name} contains /reviews/by-ids`, () => {
      expect(get()).toContain('/reviews/by-ids');
    });
  }
});

describe('iter-148 EB4: S2 states the list-bodies rule', () => {
  it('S2 contains "list bodies"', () => {
    expect(S2()).toContain('list bodies');
  });
  it('S1 also contains "list bodies" (already stated before row 186)', () => {
    expect(S1()).toContain('list bodies');
  });
});

describe('iter-148 EB5: DownstreamCache TSDoc names WRITE_KEYS', () => {
  it('S5 is a non-empty TSDoc block containing WRITE_KEYS', () => {
    const text = S5();
    expect(text.startsWith('/**')).toBe(true);
    expect(text.trim().length).toBeGreaterThan(3);
    expect(text).toContain('WRITE_KEYS');
  });
});

describe('iter-148 EB6: §8 test_iter105 bullet no longer claims every sent write clears', () => {
  it('S6 drops "every sent write"', () => {
    expect(S6()).not.toContain('every sent write');
  });
  it('S6 mentions other books', () => {
    expect(S6()).toContain('other books');
  });
});

describe('iter-148 EB7: §8 test_iter124 bullet no longer claims a rejected write still clears reviews', () => {
  it('S7 drops "still clears reviews"', () => {
    expect(S7()).not.toContain('still clears reviews');
  });
  it('S7 mentions other books', () => {
    expect(S7()).toContain('other books');
  });
});

describe('iter-148 EB8: G is a real, table-derived rule (negative control)', () => {
  const FIXTURE =
    'a sent `addReview` (`POST /reviews`) clears only the cached `/reviews/by-book` and `/reviews/by-ids` bodies';
  it('the route-wide fixture fails G with WRITE_KEYS', () => {
    expect(G(FIXTURE, WRITE_KEYS)).toBe(false);
  });
  it('the same fixture passes G with an empty table', () => {
    expect(G(FIXTURE, {})).toBe(true);
  });
  it('adding the key field to the fixture makes it pass G with WRITE_KEYS', () => {
    expect(G(`${FIXTURE} for the written \`bookId\``, WRITE_KEYS)).toBe(true);
  });
});

describe('iter-148 EB9: write tables unchanged (docs fixed to code)', () => {
  it('WRITE_KEYS deep-equals the row-185 table', () => {
    expect(WRITE_KEYS).toEqual({ '/reviews': { route: '/reviews/by-book', field: 'bookId' } });
  });
  it('WRITE_INVALIDATES deep-equals the route table', () => {
    expect(WRITE_INVALIDATES).toEqual({ '/reviews': ['/reviews/by-book', '/reviews/by-ids'] });
  });
});

describe('iter-148 EB10: existing doc pins on the swept surfaces still hold', () => {
  it('S1 keeps the iter124 EB13 wording shape', () => {
    const s1 = S1();
    expect(s1).toMatch(/only[^|]*\/reviews\/by-book/);
    expect(s1).toMatch(/any other write[^|]*clears[^|]*all/i);
    expect(s1).not.toMatch(/every (sent )?write/i);
  });
  it('S2 still contains cache: false (iter118)', () => {
    expect(S2()).toContain('cache: false');
  });
  it('§6 still carries the "any other write the gateway sends clears it all." sentence', () => {
    expect(README).toContain('any other write the gateway sends clears it all.');
  });
});

describe('iter-148 EB11: README §8 names this file and the counts agree', () => {
  it('§8 has a bullet in the "- **Title** (`test_iter148_behavior.test.ts`): …" format', () => {
    const s8 = README.slice(README.indexOf('## 8. Testing'), README.indexOf('## 9.'));
    expect(s8).toMatch(/^- \*\*[^*]+\*\* \(`test_iter148_behavior\.test\.ts`\): \S/m);
  });
  it('badge total equals the "N tests across M files" line, and M is the test file count', () => {
    const badge = /tests-(\d+)%20passing/.exec(README);
    const line = /`npm test` — (\d+) tests across (\d+) files/.exec(README);
    expect(badge).not.toBeNull();
    expect(line).not.toBeNull();
    expect(badge![1]).toBe(line![1]);
    const files = readdirSync(path.join(REPO, 'test')).filter((f) => f.endsWith('.test.ts'));
    expect(Number(line![2])).toBe(files.length);
  });
});
