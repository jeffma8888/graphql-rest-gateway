import { describe, it, expect, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildBackend, createGateway, type GatewayOptions } from '../src/lib';
import { DownstreamCache } from '../src/gateway/datasources/rest-client';
import { ROW_SOURCES } from '../src/gateway/datasources/index';
import { BENCHMARK_QUERY } from '../benchmark/benchmark';

/**
 * iter-136: the TTL cache's by-id-from-list path indexes list bodies (PRODUCT
 * row 173). Each `ROW_SOURCES` list entry keeps the set of its row ids, built
 * once at fill time, so `rowsFrom` parses only a body holding every requested
 * id: a miss parses nothing, a hit parses exactly one body.
 *
 * Black-box: drives the public `DownstreamCache` methods (`filler`,
 * `rowsFrom`, `clear`) and counts `JSON.parse` calls with `vi.spyOn` around
 * the single call under test only. Gateway-level call counts use the bundled
 * backend with an `onRequest` hook. No wall-clock assertion (H2); expiry
 * fakes `Date` only.
 */

const TTL = 600000;
function source<T>(s: T | undefined, name: string): T {
  if (s === undefined) throw new Error(`ROW_SOURCES has no ${name}`);
  return s;
}
const BOOKS_SRC = source(ROW_SOURCES['/books/by-author'], '/books/by-author');
const AUTHORS_SRC = source(ROW_SOURCES['/authors'], '/authors');

type Row = { id: string; authorId: string; title: string; year: number };
type Answer = { status: number; text: string } | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Count JSON.parse calls made by `fn` only. */
function parses<T>(fn: () => T): { value: T; count: number } {
  const spy = vi.spyOn(JSON, 'parse');
  try {
    const value = fn();
    return { value, count: spy.mock.calls.length };
  } finally {
    spy.mockRestore();
  }
}

function rowsOf(i: number): Row[] {
  const rows: Row[] = [];
  for (let a = 10 * i; a <= 10 * i + 9; a++) {
    for (let b = 1; b <= 3; b++) rows.push({ id: `a${a}-b${b}`, authorId: `a${a}`, title: 't', year: 2000 });
  }
  return rows;
}

const findRow = (i: number, id: string): Row => {
  const r = rowsOf(i).find((x) => x.id === id);
  if (!r) throw new Error(`no row ${id} in entry ${i}`);
  return r;
};

/** F(n): n `/books/by-author` list entries in scope 'S'. */
function F(n: number): DownstreamCache {
  const cache = new DownstreamCache(TTL);
  for (let i = 0; i < n; i++) {
    cache.filler(`k${i}`, '/books/by-author', undefined, { scope: 'S', source: BOOKS_SRC })({
      status: 200,
      text: JSON.stringify(rowsOf(i)),
    });
  }
  return cache;
}

const read = (cache: DownstreamCache, ids: string[], scope = 'S'): { value: Answer; count: number } =>
  parses(() => cache.rowsFrom({ scope, field: 'id', ids }) as Answer);

describe('EB1 a miss parses nothing', () => {
  it('F(1000): an id held by no entry returns undefined with 0 parses', () => {
    const cache = F(1000);
    const r = read(cache, ['zz-b1']);
    expect(r.value).toBeUndefined();
    expect(r.count).toBe(0);
  });

  it('F(10): a miss also parses nothing (count does not scale with entries)', () => {
    const r = read(F(10), ['zz-b1']);
    expect(r.value).toBeUndefined();
    expect(r.count).toBe(0);
  });
});

describe('EB2 a hit parses exactly one body', () => {
  it('F(1000): two ids held only by the newest entry answer in requested order with 1 parse', () => {
    const cache = F(1000);
    const r = read(cache, ['a9999-b3', 'a9990-b1']);
    expect(r.value).toBeDefined();
    expect(r.value?.status).toBe(200);
    expect(r.value?.text).toBe(JSON.stringify([findRow(999, 'a9999-b3'), findRow(999, 'a9990-b1')]));
    expect(r.count).toBe(1);
  });

  it('F(1000): ids held only by the oldest entry also cost exactly 1 parse', () => {
    const cache = F(1000);
    const r = read(cache, ['a5-b2']);
    expect(r.value?.text).toBe(JSON.stringify([findRow(0, 'a5-b2')]));
    expect(r.count).toBe(1);
  });

  it('a repeated hit parses again (no memo): 1 parse each time, same answer', () => {
    const cache = F(10);
    const a = read(cache, ['a42-b1']);
    const b = read(cache, ['a42-b1']);
    expect(a.count).toBe(1);
    expect(b.count).toBe(1);
    expect(b.value?.text).toBe(a.value?.text);
    expect(JSON.parse(a.value?.text ?? 'null')).toEqual([findRow(4, 'a42-b1')]);
  });
});

describe('EB3 spanning ids stay a miss and parse nothing', () => {
  it('F(10): ids in entries 0 and 9 (no single entry holds both) give undefined with 0 parses', () => {
    const r = read(F(10), ['a0-b1', 'a99-b3']);
    expect(r.value).toBeUndefined();
    expect(r.count).toBe(0);
  });

  it('F(1): two ids in entry 0 are answered, 2 rows in requested order', () => {
    const r = read(F(1), ['a9-b3', 'a0-b1']);
    expect(r.value?.status).toBe(200);
    expect(r.value?.text).toBe(JSON.stringify([findRow(0, 'a9-b3'), findRow(0, 'a0-b1')]));
    expect(r.count).toBe(1);
  });

  it('F(1): ids in the original order are answered in that order', () => {
    const r = read(F(1), ['a0-b1', 'a9-b3']);
    expect(r.value?.text).toBe(JSON.stringify([findRow(0, 'a0-b1'), findRow(0, 'a9-b3')]));
  });
});

describe('EB4 paged source (/authors, rows under items)', () => {
  const PAGE = '{"items":[{"id":"a1","name":"x"},{"id":"a2","name":"y"}],"totalCount":5}';
  function paged(): DownstreamCache {
    const cache = new DownstreamCache(TTL);
    cache.filler('p', '/authors', undefined, { scope: 'S', source: AUTHORS_SRC })({ status: 200, text: PAGE });
    return cache;
  }

  it('ids [a2, a1] return those rows in requested order with 1 parse', () => {
    const r = read(paged(), ['a2', 'a1']);
    expect(r.value?.status).toBe(200);
    expect(r.value?.text).toBe('[{"id":"a2","name":"y"},{"id":"a1","name":"x"}]');
    expect(r.count).toBe(1);
  });

  it('ids [a1, a9] (a9 absent) return undefined with 0 parses', () => {
    const r = read(paged(), ['a1', 'a9']);
    expect(r.value).toBeUndefined();
    expect(r.count).toBe(0);
  });
});

describe('EB5 fill cost is bounded', () => {
  it('a list fill with rows set makes at most 1 parse (books source)', () => {
    const cache = new DownstreamCache(TTL);
    const fill = cache.filler('k', '/books/by-author', undefined, { scope: 'S', source: BOOKS_SRC });
    const r = parses(() => fill({ status: 200, text: JSON.stringify(rowsOf(3)) }));
    expect(r.count).toBeLessThanOrEqual(1);
    // and the fill is usable afterwards
    expect(read(cache, ['a31-b2']).value?.text).toBe(JSON.stringify([findRow(3, 'a31-b2')]));
  });

  it('a list fill with rows set makes at most 1 parse (paged authors source)', () => {
    const cache = new DownstreamCache(TTL);
    const fill = cache.filler('p', '/authors', undefined, { scope: 'S', source: AUTHORS_SRC });
    const r = parses(() => fill({ status: 200, text: '{"items":[{"id":"a1","name":"x"}],"totalCount":1}' }));
    expect(r.count).toBeLessThanOrEqual(1);
  });

  it('every fill of F-style entries stays at <= 1 parse each (100 fills <= 100 parses)', () => {
    const cache = new DownstreamCache(TTL);
    let total = 0;
    for (let i = 0; i < 100; i++) {
      const fill = cache.filler(`k${i}`, '/books/by-author', undefined, { scope: 'S', source: BOOKS_SRC });
      const r = parses(() => fill({ status: 200, text: JSON.stringify(rowsOf(i)) }));
      expect(r.count).toBeLessThanOrEqual(1);
      total += r.count;
    }
    expect(total).toBeLessThanOrEqual(100);
  });

  it('a plain fill (rows unset) makes 0 parses', () => {
    const cache = new DownstreamCache(TTL);
    const fill = cache.filler('plain', '/books/by-author');
    const r = parses(() => fill({ status: 200, text: JSON.stringify(rowsOf(0)) }));
    expect(r.count).toBe(0);
  });

  it('a by-key fill (keyed set, rows unset) makes 0 parses', () => {
    const cache = new DownstreamCache(TTL);
    const fill = cache.filler('x', '/books/by-ids', { scope: 'S', ids: ['a1-b1'], field: 'id' });
    const r = parses(() => fill({ status: 200, text: '[{"id":"a1-b1","authorId":"a1","title":"t","year":2000}]' }));
    expect(r.count).toBe(0);
  });

  it('a plain or by-key entry is never an answer source for rowsFrom', () => {
    const cache = new DownstreamCache(TTL);
    cache.filler('plain', '/books/by-author')({ status: 200, text: JSON.stringify(rowsOf(0)) });
    cache.filler('x', '/books/by-ids', { scope: 'S', ids: ['a1-b1'], field: 'id' })({
      status: 200,
      text: '[{"id":"a1-b1","authorId":"a1","title":"t","year":2000}]',
    });
    const r = read(cache, ['a1-b1']);
    expect(r.value).toBeUndefined();
    expect(r.count).toBe(0);
  });
});

describe('EB6 scope, expiry and clear are unchanged', () => {
  it('F(10): a read in another scope returns undefined with 0 parses', () => {
    const cache = F(10);
    const r = read(cache, ['a42-b1'], 'T');
    expect(r.value).toBeUndefined();
    expect(r.count).toBe(0);
    // same id in the filled scope is answered (control)
    expect(read(cache, ['a42-b1']).value?.text).toBe(JSON.stringify([findRow(4, 'a42-b1')]));
  });

  it('after the TTL passes (fake Date only) a held id is no longer answered', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date('2030-01-01T00:00:00Z').getTime();
    vi.setSystemTime(t0);
    const cache = F(10);
    expect(read(cache, ['a42-b1']).value?.text).toBe(JSON.stringify([findRow(4, 'a42-b1')]));
    vi.setSystemTime(t0 + TTL + 1);
    expect(read(cache, ['a42-b1']).value).toBeUndefined();
  });

  it("clear(['/books/by-ids']) drops the list rows a by-id read would use", () => {
    const cache = F(10);
    cache.clear(['/books/by-ids']);
    expect(read(cache, ['a42-b1']).value).toBeUndefined();
  });

  it("clear(['/reviews/by-book']) leaves the list rows answering", () => {
    const cache = F(10);
    cache.clear(['/reviews/by-book']);
    const r = read(cache, ['a42-b1']);
    expect(r.value?.text).toBe(JSON.stringify([findRow(4, 'a42-b1')]));
    expect(r.count).toBe(1);
  });

  it('clear() with no routes drops everything', () => {
    const cache = F(10);
    cache.clear();
    expect(read(cache, ['a42-b1']).value).toBeUndefined();
  });
});

describe('EB7 a malformed list body never answers', () => {
  for (const text of ['{"nope":1}', '[1,"x",null]']) {
    it(`books source filled with ${text}: no throw on fill or read, answers nothing`, () => {
      const cache = new DownstreamCache(TTL);
      const fill = cache.filler('k', '/books/by-author', undefined, { scope: 'S', source: BOOKS_SRC });
      expect(() => fill({ status: 200, text })).not.toThrow();
      for (const ids of [['x'], ['1'], ['null'], ['a0-b1']]) {
        let ans: Answer = { status: 0, text: 'sentinel' };
        expect(() => {
          ans = cache.rowsFrom({ scope: 'S', field: 'id', ids }) as Answer;
        }).not.toThrow();
        expect(ans).toBeUndefined();
      }
    });

    it(`authors source filled with ${text}: no throw on fill or read, answers nothing`, () => {
      const cache = new DownstreamCache(TTL);
      const fill = cache.filler('p', '/authors', undefined, { scope: 'S', source: AUTHORS_SRC });
      expect(() => fill({ status: 200, text })).not.toThrow();
      let ans: Answer = { status: 0, text: 'sentinel' };
      expect(() => {
        ans = cache.rowsFrom({ scope: 'S', field: 'id', ids: ['x'] }) as Answer;
      }).not.toThrow();
      expect(ans).toBeUndefined();
    });
  }

  it('a malformed entry does not block a later good entry from answering', () => {
    const cache = new DownstreamCache(TTL);
    cache.filler('bad', '/books/by-author', undefined, { scope: 'S', source: BOOKS_SRC })({ status: 200, text: '{"nope":1}' });
    cache.filler('good', '/books/by-author', undefined, { scope: 'S', source: BOOKS_SRC })({
      status: 200,
      text: JSON.stringify(rowsOf(0)),
    });
    const r = read(cache, ['a0-b1']);
    expect(r.value?.text).toBe(JSON.stringify([findRow(0, 'a0-b1')]));
    expect(r.count).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// EB8 gateway-level call counts are unchanged

type Body = { data?: any; errors?: Array<{ message: string; extensions?: Record<string, any> }>; extensions?: any };
type Gw = ReturnType<typeof createGateway>;
type Backend = { url: string; log: string[] };

const opened: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  for (const o of opened.splice(0).reverse()) {
    try {
      await o.close();
    } catch {
      /* ignore */
    }
  }
});

const pathOf = (u: string) => new URL(u, 'http://x').pathname;

async function backend(): Promise<Backend> {
  const app: FastifyInstance = buildBackend({ latencyMs: 0 }).app;
  const log: string[] = [];
  app.addHook('onRequest', async (req) => {
    const p = pathOf(req.url);
    if (p === '/health' || p.startsWith('/__stats')) return;
    log.push(`${req.method} ${p}`);
  });
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  opened.push({
    close: async () => {
      const closing = app.close();
      app.server.closeAllConnections();
      await closing;
    },
  });
  return { url, log };
}

function gateway(opts: GatewayOptions): Gw {
  const gw = createGateway(opts);
  opened.push({ close: () => gw.close() });
  return gw;
}

async function q(gw: Gw, query: string): Promise<Body> {
  const res = await gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
    }),
  );
  return (await res.json()) as Body;
}

async function run(gw: Gw, be: Backend, query: string) {
  const mark = be.log.length;
  const body = await q(gw, query);
  return { body, calls: be.log.slice(mark) };
}

const BOOK_DETAIL = `{ book(id: "a1-b1") { title author { name } reviews { rating } } }`;
const MISSING_BOOK = `{ book(id: "zz-b9") { title } }`;

describe('EB8 gateway-level call counts are unchanged', () => {
  it('book detail after BENCHMARK_QUERY costs 0 calls and equals an uncached answer', async () => {
    const be = await backend();
    const gw = gateway({ restBaseUrl: be.url, downstreamCacheTtlMs: 60000 });
    const s = await run(gw, be, BENCHMARK_QUERY);
    expect(s.body.errors).toBeUndefined();
    expect(s.calls.length).toBeGreaterThan(0);
    const d = await run(gw, be, BOOK_DETAIL);
    expect(d.body.errors).toBeUndefined();
    expect(d.calls).toEqual([]);
    const plain = gateway({ restBaseUrl: be.url });
    const u = await q(plain, BOOK_DETAIL);
    expect(u.errors).toBeUndefined();
    expect(d.body.data).toEqual(u.data);
    expect(d.body.data?.book?.title).toEqual(expect.any(String));
  });

  it('an unknown book id after BENCHMARK_QUERY costs exactly 1 GET /books/by-ids and returns book: null', async () => {
    const be = await backend();
    const gw = gateway({ restBaseUrl: be.url, downstreamCacheTtlMs: 60000 });
    await run(gw, be, BENCHMARK_QUERY);
    const m = await run(gw, be, MISSING_BOOK);
    expect(m.calls).toEqual(['GET /books/by-ids']);
    expect(m.body.data).toEqual({ book: null });
  });
});
