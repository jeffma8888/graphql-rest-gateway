import { describe, it, expect, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildBackend, createGateway, NAIVE, type GatewayOptions } from '../src/lib';
import { BENCHMARK_QUERY } from '../benchmark/benchmark';

/**
 * iter-135: cross-route TTL rows (PRODUCT row 166).
 * Under `downstreamCacheTtlMs`, an `/authors/by-ids` GET is answered from the
 * `items` of a fresh cached `/authors` page, and a `/books/by-ids` GET from
 * fresh cached `/books/by-author` bodies, only when EVERY requested id has a
 * row there (same origin, base path and forwarded header values). Book detail
 * and author detail after the dashboard (SAMPLE) therefore cost 0 calls.
 *
 * Black-box: every case boots its own bundled `buildBackend` with an
 * `onRequest` hook logging `METHOD path` (and the full URL), excluding
 * `/health` and `/__stats*`. Answers are compared with a second gateway that
 * has NO cache option on the SAME backend. No wall-clock assertion (H2);
 * expiry uses a faked `Date` only.
 */

const SAMPLE = BENCHMARK_QUERY;
const BOOK_DETAIL = `{ book(id: "a1-b1") { title author { name } reviews { rating } } }`;
const AUTHOR_A3 = `{ author(id: "a3") { name bio books { title } } }`;
const AUTHOR_A1 = `{ author(id: "a1") { name books { title reviews { rating } } } }`;
const BULK_BOOKS = `{ books(ids: ["a2-b3", "a1-b1", "a2-b3"]) { id title year author { id name bio } } }`;
const FIRST_TWO = `{ authors(first: 2) { edges { node { id books { id } } } } }`;
const PARTIAL_BOOKS = `{ books(ids: ["a1-b1", "a5-b1"]) { id title author { name } } }`;
const MISSING_BOOK = `{ book(id: "zz-b9") { title } }`;
const WRITE = `mutation { addReview(bookId: "a1-b1", rating: 5, body: "Great read") { id } }`;
const AUTH = { authorization: 'Bearer user:u7:read,write' };
const TTL = 60000;

const AUTHORS = 'GET /authors';
const AUTHORS_BY_IDS = 'GET /authors/by-ids';
const BOOKS_BY_IDS = 'GET /books/by-ids';
const BOOKS_BY_AUTHOR = 'GET /books/by-author';
const REVIEWS_BY_BOOK = 'GET /reviews/by-book';

const pathOf = (u: string) => new URL(u, 'http://x').pathname;
const idsParam = (u: string) => (new URL(u, 'http://x').searchParams.get('ids') ?? '').split(',').sort();

type Body = { data?: any; errors?: Array<{ message: string; path?: unknown[]; extensions?: Record<string, any> }>; extensions?: any };
type Gw = ReturnType<typeof createGateway>;
type Backend = { url: string; log: string[]; urls: string[] };

const opened: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const o of opened.splice(0).reverse()) {
    try {
      await o.close();
    } catch {
      /* ignore */
    }
  }
});

async function backend(): Promise<Backend> {
  const app: FastifyInstance = buildBackend({ latencyMs: 0 }).app;
  const log: string[] = [];
  const urls: string[] = [];
  app.addHook('onRequest', async (req) => {
    const p = pathOf(req.url);
    if (p === '/health' || p.startsWith('/__stats')) return;
    log.push(`${req.method} ${p}`);
    urls.push(req.url);
  });
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  opened.push({
    close: async () => {
      const closing = app.close();
      app.server.closeAllConnections();
      await closing;
    },
  });
  return { url, log, urls };
}

function gateway(opts: GatewayOptions): Gw {
  const gw = createGateway(opts);
  opened.push({ close: () => gw.close() });
  return gw;
}

async function q(gw: Gw, query: string, headers: Record<string, string> = {}): Promise<Body> {
  const res = await gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ query }),
    }),
  );
  return (await res.json()) as Body;
}

const totalOf = (b: Body) => b.extensions?.downstreamCalls?.total as number;
const sorted = (xs: string[]) => [...xs].sort();

async function run(gw: Gw, be: Backend, query: string, headers: Record<string, string> = {}) {
  const mark = be.log.length;
  const body = await q(gw, query, headers);
  return { body, calls: be.log.slice(mark), urls: be.urls.slice(mark), total: totalOf(body) };
}

async function uncached(be: Backend, query: string, headers: Record<string, string> = {}) {
  const gw = gateway({ restBaseUrl: be.url });
  const b = await q(gw, query, headers);
  expect(b.errors).toBeUndefined();
  return b.data;
}

async function setup(extra: Partial<GatewayOptions> = {}) {
  const be = await backend();
  const gw = gateway({ restBaseUrl: be.url, downstreamCacheTtlMs: TTL, ...extra } as GatewayOptions);
  return { be, gw };
}

async function sample(gw: Gw, be: Backend, headers: Record<string, string> = {}, expected = 3) {
  const s = await run(gw, be, SAMPLE, headers);
  expect(s.body.errors).toBeUndefined();
  expect(s.calls.length).toBe(expected);
  return s;
}

describe('EB1 book detail after the dashboard is free', () => {
  it('SAMPLE costs exactly /authors + /books/by-author + /reviews/by-book', async () => {
    const { be, gw } = await setup();
    const s = await sample(gw, be);
    expect(sorted(s.calls)).toEqual(sorted([AUTHORS, BOOKS_BY_AUTHOR, REVIEWS_BY_BOOK]));
  });

  it('BOOK_DETAIL after SAMPLE costs 0 calls, total 0, no errors, data equals uncached', async () => {
    const { be, gw } = await setup();
    await sample(gw, be);
    const d = await run(gw, be, BOOK_DETAIL);
    expect(d.calls).toEqual([]);
    expect(d.total).toBe(0);
    expect(d.body.errors).toBeUndefined();
    expect(d.body.data.book.title).toEqual(expect.any(String));
    expect(d.body.data).toEqual(await uncached(be, BOOK_DETAIL));
  });
});

describe('EB2 author detail after the dashboard is free', () => {
  it('author a3 { name bio books } after SAMPLE costs 0 calls, total 0, data equals uncached', async () => {
    const { be, gw } = await setup();
    await sample(gw, be);
    const d = await run(gw, be, AUTHOR_A3);
    expect(d.calls).toEqual([]);
    expect(d.total).toBe(0);
    expect(d.body.errors).toBeUndefined();
    expect(d.body.data.author.bio).toEqual(expect.any(String));
    expect(d.body.data).toEqual(await uncached(be, AUTHOR_A3));
  });

  it('author a1 with books and reviews after SAMPLE costs 0, and an immediate repeat costs 0', async () => {
    const { be, gw } = await setup();
    await sample(gw, be);
    const d = await run(gw, be, AUTHOR_A1);
    expect(d.calls).toEqual([]);
    expect(d.total).toBe(0);
    expect(d.body.errors).toBeUndefined();
    expect(d.body.data).toEqual(await uncached(be, AUTHOR_A1));
    const r = await run(gw, be, AUTHOR_A1);
    expect(r.calls).toEqual([]);
    expect(r.total).toBe(0);
    expect(r.body.data).toEqual(d.body.data);
  });
});

describe('EB3 bulk books keep order and repeats', () => {
  it('books(ids: [a2-b3, a1-b1, a2-b3]) after SAMPLE costs 0 calls in the requested order', async () => {
    const { be, gw } = await setup();
    await sample(gw, be);
    const d = await run(gw, be, BULK_BOOKS);
    expect(d.calls).toEqual([]);
    expect(d.total).toBe(0);
    expect(d.body.errors).toBeUndefined();
    expect(d.body.data.books.map((b: any) => b.id)).toEqual(['a2-b3', 'a1-b1', 'a2-b3']);
    expect(d.body.data.books.map((b: any) => b.author.id)).toEqual(['a2', 'a1', 'a2']);
    expect(d.body.data).toEqual(await uncached(be, BULK_BOOKS));
  });
});

describe('EB4 no partial merge', () => {
  it('authors(first: 2) costs exactly /authors + /books/by-author', async () => {
    const { be, gw } = await setup();
    const f = await run(gw, be, FIRST_TWO);
    expect(f.body.errors).toBeUndefined();
    expect(sorted(f.calls)).toEqual(sorted([AUTHORS, BOOKS_BY_AUTHOR]));
  });

  it('books(ids: [a1-b1, a5-b1]) after it sends the full id lists for both by-id routes', async () => {
    const { be, gw } = await setup();
    const f = await run(gw, be, FIRST_TWO);
    expect(f.calls.length).toBe(2);
    const d = await run(gw, be, PARTIAL_BOOKS);
    expect(d.calls.length).toBe(2);
    expect(sorted(d.calls)).toEqual(sorted([AUTHORS_BY_IDS, BOOKS_BY_IDS]));
    const bookUrl = d.urls.find((u) => pathOf(u) === '/books/by-ids')!;
    const authorUrl = d.urls.find((u) => pathOf(u) === '/authors/by-ids')!;
    expect(idsParam(bookUrl)).toEqual(['a1-b1', 'a5-b1']);
    expect(idsParam(authorUrl)).toEqual(['a1', 'a5']);
    expect(d.body.errors).toBeUndefined();
    expect(d.body.data).toEqual(await uncached(be, PARTIAL_BOOKS));
  });
});

describe('EB5 absence is never inferred from a list', () => {
  it('book(zz-b9) after SAMPLE costs exactly 1 /books/by-ids call and is NOT_FOUND', async () => {
    const { be, gw } = await setup();
    await sample(gw, be);
    const d = await run(gw, be, MISSING_BOOK);
    expect(d.calls).toEqual([BOOKS_BY_IDS]);
    expect(d.body.data).toEqual({ book: null });
    expect((d.body.errors ?? []).map((e) => e.extensions?.code)).toEqual(['NOT_FOUND']);
  });
});

describe('EB6 forwarded headers isolate', () => {
  const opts = { forwardHeaders: ['x-tenant'] } as Partial<GatewayOptions>;

  it('SAMPLE t1 (3), BOOK_DETAIL t2 pays exactly 3, BOOK_DETAIL t1 then 0', async () => {
    const { be, gw } = await setup(opts);
    await sample(gw, be, { 'x-tenant': 't1' });
    const t2 = await run(gw, be, BOOK_DETAIL, { 'x-tenant': 't2' });
    expect(sorted(t2.calls)).toEqual([AUTHORS_BY_IDS, BOOKS_BY_IDS, REVIEWS_BY_BOOK]);
    expect(t2.body.errors).toBeUndefined();
    const t1 = await run(gw, be, BOOK_DETAIL, { 'x-tenant': 't1' });
    expect(t1.calls).toEqual([]);
    expect(t1.total).toBe(0);
    expect(t1.body.data).toEqual(t2.body.data);
  });
});

describe('EB7 expiry (faked Date only)', () => {
  const T0 = Date.UTC(2030, 0, 1);

  it('SAMPLE at T0, BOOK_DETAIL at T0+500 costs 0 calls', async () => {
    const { be, gw } = await setup({ downstreamCacheTtlMs: 1000 });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    await sample(gw, be);
    vi.setSystemTime(T0 + 500);
    const d = await run(gw, be, BOOK_DETAIL);
    expect(d.calls).toEqual([]);
    expect(d.total).toBe(0);
  });

  it('fresh gateway: SAMPLE at T0, BOOK_DETAIL at T0+1001 costs exactly 3 calls', async () => {
    const { be, gw } = await setup({ downstreamCacheTtlMs: 1000 });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    await sample(gw, be);
    vi.setSystemTime(T0 + 1001);
    const d = await run(gw, be, BOOK_DETAIL);
    expect(d.calls.length).toBe(3);
    expect(sorted(d.calls)).toEqual([AUTHORS_BY_IDS, BOOKS_BY_IDS, REVIEWS_BY_BOOK]);
    expect(d.body.errors).toBeUndefined();
  });
});

describe('EB8 writes still invalidate (row 147)', () => {
  it('addReview costs exactly POST /reviews; BOOK_DETAIL then costs exactly /reviews/by-book and sees the 5', async () => {
    const { be, gw } = await setup();
    await sample(gw, be);
    const w = await run(gw, be, WRITE, AUTH);
    expect(w.body.errors).toBeUndefined();
    expect(w.calls).toEqual(['POST /reviews']);
    const d = await run(gw, be, BOOK_DETAIL);
    expect(d.calls).toEqual([REVIEWS_BY_BOOK]);
    expect(d.body.errors).toBeUndefined();
    expect(d.body.data.book.reviews.map((r: any) => r.rating)).toContain(5);
    expect(d.body.data).toEqual(await uncached(be, BOOK_DETAIL));
  });
});

describe('EB9 accounting and off paths', () => {
  it('(a) onDownstreamCall: SAMPLE fires 3 events, BOOK_DETAIL after it fires 0', async () => {
    const events: unknown[] = [];
    const { be, gw } = await setup({ onDownstreamCall: (e: unknown) => events.push(e) } as Partial<GatewayOptions>);
    await sample(gw, be);
    expect(events.length).toBe(3);
    const d = await run(gw, be, BOOK_DETAIL);
    expect(d.calls).toEqual([]);
    expect(events.length).toBe(3);
  });

  it('(b) with coalesceInFlight too, BOOK_DETAIL after SAMPLE still costs 0', async () => {
    const { be, gw } = await setup({ coalesceInFlight: true } as Partial<GatewayOptions>);
    await sample(gw, be);
    const d = await run(gw, be, BOOK_DETAIL);
    expect(d.calls).toEqual([]);
    expect(d.total).toBe(0);
  });

  it('(c) with no downstreamCacheTtlMs, BOOK_DETAIL after SAMPLE costs exactly 3', async () => {
    const be = await backend();
    const gw = gateway({ restBaseUrl: be.url });
    await sample(gw, be);
    const d = await run(gw, be, BOOK_DETAIL);
    expect(d.calls.length).toBe(3);
    expect(d.total).toBe(3);
  });

  it('(d) NAIVE loaders plus the TTL: SAMPLE 21, BOOK_DETAIL after it exactly 3', async () => {
    const { be, gw } = await setup({ loaderOptions: NAIVE });
    await sample(gw, be, {}, 21);
    const d = await run(gw, be, BOOK_DETAIL);
    expect(d.calls.length).toBe(3);
    expect(d.body.errors).toBeUndefined();
  });

  it('(e) SAMPLE cold stays 3 calls and its repeat 0', async () => {
    const { be, gw } = await setup();
    await sample(gw, be);
    const r = await run(gw, be, SAMPLE);
    expect(r.calls).toEqual([]);
    expect(r.total).toBe(0);
  });
});
