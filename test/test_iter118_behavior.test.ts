import { describe, it, expect } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, BATCHED, NAIVE, type GatewayOptions } from '../src/lib';

/**
 * iter-118 (PRODUCT row 146): the shared TTL cache, `coalesceInFlight` and
 * list-page dedupe are gated by `loaderOptions.cache === false` (NAIVE is one
 * such shape), not by "NAIVE" as such. README + TSDoc say so, and a live
 * call-count matrix over the 4 loader shapes pins the rule.
 *
 * Black-box: every gateway runs in-process against its own bundled Fastify
 * backend on port 0; counts come from `extensions.downstreamCalls.total`.
 * No wall-clock bound (H2), no sha or line-number pin (H1).
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(resolve(root, 'README.md'), 'utf8');
const SERVER_TS = readFileSync(resolve(root, 'src', 'gateway', 'server.ts'), 'utf8');

const Q = '{ authors(first:5){ edges{ node{ id name books{ id title reviews{ id rating } } } } } }';

type Shape = { batch: boolean; cache: boolean };
type Gw = ReturnType<typeof createGateway>;
type Body = { data?: any; errors?: unknown[]; extensions?: any };

const SHAPES: Array<{ name: string; lo: Shape }> = [
  { name: 'BATCHED', lo: BATCHED as Shape },
  { name: '{batch:true,cache:false}', lo: { batch: true, cache: false } },
  { name: '{batch:false,cache:true}', lo: { batch: false, cache: true } },
  { name: 'NAIVE', lo: NAIVE as Shape },
];

async function withBackend<T>(latencyMs: number, fn: (url: string) => Promise<T>): Promise<T> {
  const app: FastifyInstance = buildBackend({ latencyMs }).app;
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  try {
    return await fn(url);
  } finally {
    const closing = app.close();
    app.server.closeAllConnections();
    await closing;
  }
}

async function withGw<T>(url: string, opts: Omit<GatewayOptions, 'restBaseUrl'>, fn: (gw: Gw) => Promise<T>): Promise<T> {
  const gw = createGateway({ restBaseUrl: url, ...opts });
  try {
    return await fn(gw);
  } finally {
    await gw.close();
  }
}

async function postRaw(gw: Gw, body: unknown): Promise<unknown> {
  const res = await gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  expect(res.status).toBe(200);
  return res.json();
}

async function post(gw: Gw, query: string): Promise<Body> {
  const b = (await postRaw(gw, { query })) as Body;
  expect(b.errors).toBeUndefined();
  return b;
}

const totalOf = (b: Body) => b.extensions?.downstreamCalls?.total as number;

// ---------------------------------------------------------------- EB1-EB3
describe('iter118 EB1: TTL cache matrix (first, repeat) per loader shape', () => {
  const expected: Record<string, [number, number]> = {
    BATCHED: [3, 0],
    '{batch:true,cache:false}': [3, 3],
    '{batch:false,cache:true}': [21, 0],
    NAIVE: [21, 21],
  };
  for (const { name, lo } of SHAPES) {
    it(`${name} -> ${expected[name]!.join(', ')}`, async () => {
      const got = await withBackend(0, (url) =>
        withGw(url, { loaderOptions: lo, downstreamCacheTtlMs: 60000 }, async (gw) => {
          const a = totalOf(await post(gw, Q));
          const b = totalOf(await post(gw, Q));
          return [a, b];
        }),
      );
      expect(got).toEqual(expected[name]);
    });
  }
});

describe('iter118 EB2: coalescing matrix (sum of two concurrent totals, backend latency 50 ms)', () => {
  const expected: Record<string, number> = {
    BATCHED: 3,
    '{batch:true,cache:false}': 6,
    '{batch:false,cache:true}': 21,
    NAIVE: 42,
  };
  for (const { name, lo } of SHAPES) {
    it(`${name} -> ${expected[name]}`, async () => {
      await withBackend(50, async (url) => {
        const reference = await withGw(url, {}, async (gw) => (await post(gw, Q)).data);
        expect(reference.authors.edges).toHaveLength(5);
        const [r1, r2] = await withGw(url, { loaderOptions: lo, coalesceInFlight: true }, (gw) =>
          Promise.all([post(gw, Q), post(gw, Q)]),
        );
        expect(totalOf(r1!) + totalOf(r2!)).toBe(expected[name]);
        expect(r1!.data).toEqual(reference);
        expect(r2!.data).toEqual(reference);
      });
    });
  }
});

describe('iter118 EB3: list-page dedupe matrix (larger element total of a 2-op batch)', () => {
  const expected: Record<string, number> = {
    BATCHED: 3,
    '{batch:true,cache:false}': 6,
    '{batch:false,cache:true}': 21,
    NAIVE: 42,
  };
  for (const { name, lo } of SHAPES) {
    it(`${name} -> ${expected[name]}`, async () => {
      const arr = await withBackend(0, (url) =>
        withGw(url, { loaderOptions: lo, maxBatchSize: 10 }, (gw) => postRaw(gw, [{ query: Q }, { query: Q }])),
      );
      expect(Array.isArray(arr)).toBe(true);
      const els = arr as Body[];
      expect(els).toHaveLength(2);
      expect(Math.max(...els.map(totalOf))).toBe(expected[name]);
    });
  }
});

// ---------------------------------------------------------------- README helpers
function optionRow(key: string): string {
  const prefix = '| `' + key + '` |';
  const rows = README.split('\n').filter((l) => l.startsWith(prefix));
  expect(rows, `README option row for ${key}`).toHaveLength(1);
  return rows[0]!;
}

function sentenceAround(text: string, idx: number): string {
  const before = text.slice(0, idx);
  const start = Math.max(before.lastIndexOf('. '), before.lastIndexOf('.\n'));
  const after = text.indexOf('. ', idx);
  return text.slice(start < 0 ? 0 : start + 2, after < 0 ? text.length : after + 1);
}

/** EB7 checker: returns every line naming the NAIVE gate without `cache: false`. */
function linesMissingCacheFalse(doc: string): string[] {
  return doc
    .split('\n')
    .filter((l) => /no effect under NAIVE|do not dedupe/i.test(l))
    .filter((l) => !l.includes('cache: false'));
}

// ---------------------------------------------------------------- EB4-EB7
describe('iter118 EB4: coalesceInFlight / downstreamCacheTtlMs option rows', () => {
  for (const key of ['coalesceInFlight', 'downstreamCacheTtlMs']) {
    it(`${key} row keeps /no effect under NAIVE/i and names \`cache: false\``, () => {
      const row = optionRow(key);
      expect(row).toMatch(/no effect under NAIVE/i);
      expect(row).toContain('`cache: false`');
    });
  }
});

describe('iter118 EB5: loaderOptions option row', () => {
  it('description cell names cache: false turning off downstreamCacheTtlMs, coalesceInFlight and list-page dedupe', () => {
    const cells = optionRow('loaderOptions').split('|').map((c) => c.trim());
    // ['', key, type, default, description, '']
    expect(cells[2]).toBe('`LoaderOptions`');
    expect(cells[3]).toBe('`BATCHED`');
    const desc = cells[4]!;
    expect(desc).toContain('cache: false');
    expect(desc).toContain('downstreamCacheTtlMs');
    expect(desc).toContain('coalesceInFlight');
    expect(desc).toMatch(/list-page dedupe/i);
    expect(desc).toMatch(/turns? (them |both )?off|disables?/i);
    expect(desc).toMatch(/else `TypeError`$/);
  });
});

describe('iter118 EB6: §7 Request batching sentence', () => {
  it('keeps the test_iter69 pin and the same sentence names `cache: false`', () => {
    const start = README.indexOf('### Request batching');
    expect(start).toBeGreaterThan(-1);
    const rest = README.slice(start + 1);
    const next = rest.search(/\n#{2,3} /);
    const section = next < 0 ? rest : rest.slice(0, next);
    const pin = 'NAIVE loaders (no cache) do not dedupe';
    const idx = section.indexOf(pin);
    expect(idx).toBeGreaterThan(-1);
    expect(section).toMatch(/NAIVE loaders \(no cache\) do not dedupe/);
    expect(sentenceAround(section, idx)).toContain('`cache: false`');
  });
});

describe('iter118 EB7: sentence sweep guard', () => {
  it('every README line naming the NAIVE gate also names cache: false (at least the 3 known lines)', () => {
    const gated = README.split('\n').filter((l) => /no effect under NAIVE|do not dedupe/i.test(l));
    expect(gated.length).toBeGreaterThanOrEqual(3);
    expect(gated.some((l) => l.startsWith('| `coalesceInFlight` |'))).toBe(true);
    expect(gated.some((l) => l.startsWith('| `downstreamCacheTtlMs` |'))).toBe(true);
    expect(gated.some((l) => l.includes('NAIVE loaders (no cache) do not dedupe'))).toBe(true);
    expect(linesMissingCacheFalse(README)).toEqual([]);
  });

  it('negative control: removing cache: false from one gated line is reported', () => {
    const lines = README.split('\n');
    const i = lines.findIndex((l) => l.startsWith('| `coalesceInFlight` |'));
    expect(i).toBeGreaterThan(-1);
    const broken = lines[i]!.split('cache: false').join('cache: off');
    const copy = [...lines.slice(0, i), broken, ...lines.slice(i + 1)].join('\n');
    expect(linesMissingCacheFalse(copy)).toEqual([broken]);

    const j = lines.findIndex((l) => l.includes('do not dedupe'));
    const broken2 = lines[j]!.split('cache: false').join('cache: off');
    const copy2 = [...lines.slice(0, j), broken2, ...lines.slice(j + 1)].join('\n');
    expect(linesMissingCacheFalse(copy2)).toEqual([broken2]);
  });
});

// ---------------------------------------------------------------- EB8
/** The `/** … *\/` docblock directly above the first `<member>?:` line, as flat text. */
function docblockAbove(src: string, member: string): string {
  const m = new RegExp('\\n([ \\t]*)' + member + '\\?:').exec(src);
  expect(m, `${member}?: in server.ts`).not.toBeNull();
  const head = src.slice(0, m!.index);
  const end = head.lastIndexOf('*/');
  expect(end).toBeGreaterThan(-1);
  expect(head.slice(end + 2).trim()).toBe(''); // directly above: only whitespace between
  const open = head.lastIndexOf('/**', end);
  expect(open).toBeGreaterThan(-1);
  return head
    .slice(open + 3, end)
    .split('\n')
    .map((l) => l.replace(/^\s*\*\s?/, '').trim())
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('iter118 EB8: TSDoc in src/gateway/server.ts', () => {
  for (const member of ['coalesceInFlight', 'downstreamCacheTtlMs']) {
    it(`docblock above ${member}?: names cache: false`, () => {
      expect(docblockAbove(SERVER_TS, member)).toContain('cache: false');
    });
  }

  it('downstreamCacheTtlMs docblock has no bare "under NAIVE loaders." sentence', () => {
    const doc = docblockAbove(SERVER_TS, 'downstreamCacheTtlMs');
    let from = 0;
    for (;;) {
      const i = doc.indexOf('under NAIVE loaders.', from);
      if (i < 0) break;
      expect(sentenceAround(doc, i)).toContain('cache: false');
      from = i + 1;
    }
  });

  it('docblock helper rejects a block that does not name cache: false (negative control)', () => {
    const fake = '\n  /**\n   * Opt-in. No effect under NAIVE loaders.\n   */\n  coalesceInFlight?: boolean;\n';
    expect(docblockAbove(fake, 'coalesceInFlight')).toBe('Opt-in. No effect under NAIVE loaders.');
    expect(docblockAbove(fake, 'coalesceInFlight')).not.toContain('cache: false');
  });
});

// ---------------------------------------------------------------- EB9
describe('iter118 EB9: no behaviour change', () => {
  it('the N+1 contract holds on a default gateway: BATCHED 3, NAIVE 21, identical data', async () => {
    await withBackend(0, async (url) => {
      const b = await withGw(url, {}, (gw) => post(gw, Q));
      const n = await withGw(url, { loaderOptions: NAIVE }, (gw) => post(gw, Q));
      expect(totalOf(b)).toBe(3);
      expect(totalOf(n)).toBe(21);
      expect(n.data).toEqual(b.data);
    });
  });

  it('the N+1 regression test still asserts its exact counts', () => {
    const s = readFileSync(resolve(root, 'test', 'n-plus-1.test.ts'), 'utf8');
    expect(s).toContain('expect(total).toBe(21)');
    expect(s).toContain('expect(total).toBe(3)');
  });

  it('README §8 lists this file', () => {
    expect(README.includes('(`test_iter118_behavior.test.ts`)')).toBe(true);
  });
});
