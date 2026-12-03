import { describe, it, expect, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildBackend, createGateway, NAIVE, type GatewayOptions } from '../src/lib';
import { BENCHMARK_QUERY } from '../benchmark/benchmark';

/**
 * iter-129: the TTL cache answers subset by-key reads (PRODUCT row 132).
 * Under `downstreamCacheTtlMs`, a GET to a by-key route (`/authors/by-ids`,
 * `/books/by-ids`, `/books/by-author`, `/reviews/by-book`) whose ids are all
 * among the ids a fresh cached body of the same route, origin and forwarded
 * headers sent is answered from that body, filtered, at 0 downstream calls.
 * Since iter-135 (row 166) a by-id read can also be answered from the rows of
 * a cached `/authors` page or `/books/by-author` body, so the detail reads
 * after SAMPLE are pinned at 0 calls here.
 *
 * Black-box: every case boots its own bundled `buildBackend` with an
 * `onRequest` hook logging `METHOD path` (and the full URL), excluding
 * `/health` and `/__stats*`. Each result is compared with a second gateway
 * that has NO cache option on the SAME backend. No wall-clock assertion (H2);
 * expiry uses a faked `Date` only.
 */

const SAMPLE = BENCHMARK_QUERY;
const A1 = 'a1';
const B1 = 'a1-b1';
const AUTHOR_DETAIL = `{ author(id: "${A1}") { name books { title reviews { rating } } } }`;
const BOOK_DETAIL = `{ book(id: "${B1}") { title author { name } reviews { rating } } }`;
const WRITE = `mutation { addReview(bookId: "${B1}", rating: 5, body: "Great read") { id } }`;
const AUTH = { authorization: 'Bearer user:u7:read,write' };
const TTL = 60000;
const X = 'a1-b1';
const Y = 'a2-b2';
const Z = 'a3-b3';
const W = 'a4-b1';

const AUTHORS_BY_IDS = 'GET /authors/by-ids';
const BOOKS_BY_IDS = 'GET /books/by-ids';
const BOOKS_BY_AUTHOR = 'GET /books/by-author';
const REVIEWS_BY_BOOK = 'GET /reviews/by-book';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const pathOf = (u: string) => new URL(u, 'http://x').pathname;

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
const codes = (b: Body) => (b.errors ?? []).map((e) => e.extensions?.code);
const sorted = (xs: string[]) => [...xs].sort();

/** Send a query and return its body plus the backend log lines (and URLs) it caused. */
async function run(gw: Gw, be: Backend, query: string, headers: Record<string, string> = {}) {
  const mark = be.log.length;
  const body = await q(gw, query, headers);
  return { body, calls: be.log.slice(mark), urls: be.urls.slice(mark), total: totalOf(body) };
}

/** The uncached answer: a second gateway with no cache option on the same backend. */
async function uncached(be: Backend, query: string, headers: Record<string, string> = {}, extra: Partial<GatewayOptions> = {}) {
  const gw = gateway({ restBaseUrl: be.url, ...extra } as GatewayOptions);
  const b = await q(gw, query, headers);
  return { data: b.data, errors: b.errors };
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

describe('fixtures', () => {
  it('SAMPLE returns A1 first, B1 as its first book, and X/Y/Z/W as distinct books', async () => {
    const be = await backend();
    const gw = gateway({ restBaseUrl: be.url });
    const s = await q(gw, SAMPLE);
    const edges = s.data.authors.edges;
    expect(edges[0].node.id).toBe(A1);
    expect(edges[0].node.books[0].id).toBe(B1);
    const ids = edges.flatMap((e: any) => e.node.books.map((b: any) => b.id));
    for (const id of [X, Y, Z, W]) expect(ids).toContain(id);
    expect(new Set([X, Y, Z, W]).size).toBe(4);
  });
});

describe('EB1: author detail after the dashboard', () => {
  it('AUTHOR_DETAIL after SAMPLE makes 0 calls (iter-135: author row from the /authors page), total 0, uncached data; repeat 0', async () => {
    const { be, gw } = await setup();
    await sample(gw, be);
    const d = await run(gw, be, AUTHOR_DETAIL);
    expect(d.body.errors).toBeUndefined();
    expect(d.calls).toEqual([]);
    expect(d.total).toBe(0);
    const ref = await uncached(be, AUTHOR_DETAIL);
    expect(ref.errors).toBeUndefined();
    expect(d.body.data).toEqual(ref.data);
    expect(d.body.data.author.books.length).toBeGreaterThan(0);

    const r = await run(gw, be, AUTHOR_DETAIL);
    expect(r.calls).toEqual([]);
    expect(r.total).toBe(0);
    expect(r.body.data).toEqual(ref.data);
  });
});

describe('EB2: book detail after the dashboard', () => {
  it('BOOK_DETAIL after SAMPLE makes 0 calls (iter-135: book and author rows from the list bodies), no reviews/by-book', async () => {
    const { be, gw } = await setup();
    await sample(gw, be);
    const d = await run(gw, be, BOOK_DETAIL);
    expect(d.body.errors).toBeUndefined();
    expect(d.calls).toEqual([]);
    expect(d.calls).not.toContain(REVIEWS_BY_BOOK);
    expect(d.total).toBe(0);
    const ref = await uncached(be, BOOK_DETAIL);
    expect(ref.errors).toBeUndefined();
    expect(d.body.data).toEqual(ref.data);
  });
});

describe('EB3: same-route subset (books(ids:))', () => {
  it('[X,Y,Z] costs 1, then [Y] and [Z,X] cost 0, each equal to the uncached answer in order', async () => {
    const { be, gw } = await setup();
    const QXYZ = `{ books(ids: ["${X}", "${Y}", "${Z}"]) { id title } }`;
    const QY = `{ books(ids: ["${Y}"]) { id title } }`;
    const QZX = `{ books(ids: ["${Z}", "${X}"]) { id title } }`;

    const a = await run(gw, be, QXYZ);
    expect(a.body.errors).toBeUndefined();
    expect(a.calls).toEqual([BOOKS_BY_IDS]);
    expect(a.body.data).toEqual((await uncached(be, QXYZ)).data);

    const b = await run(gw, be, QY);
    expect(b.body.errors).toBeUndefined();
    expect(b.calls).toEqual([]);
    expect(b.total).toBe(0);
    expect(b.body.data).toEqual((await uncached(be, QY)).data);
    expect(b.body.data.books.map((x: any) => x.id)).toEqual([Y]);

    const c = await run(gw, be, QZX);
    expect(c.body.errors).toBeUndefined();
    expect(c.calls).toEqual([]);
    expect(c.total).toBe(0);
    expect(c.body.data).toEqual((await uncached(be, QZX)).data);
    expect(c.body.data.books.map((x: any) => x.id)).toEqual([Z, X]);
  });
});

describe('EB4: partial overlap is sent unchanged', () => {
  it('[X,W] after [X,Y,Z] makes 1 GET /books/by-ids with ids exactly {X,W}', async () => {
    const { be, gw } = await setup();
    expect((await run(gw, be, `{ books(ids: ["${X}", "${Y}", "${Z}"]) { id title } }`)).calls).toEqual([BOOKS_BY_IDS]);
    const QXW = `{ books(ids: ["${X}", "${W}"]) { id title } }`;
    const r = await run(gw, be, QXW);
    expect(r.body.errors).toBeUndefined();
    expect(r.calls).toEqual([BOOKS_BY_IDS]);
    const ids = new URL(r.urls[0]!, 'http://x').searchParams.get('ids') ?? '';
    expect(sorted(ids.split(','))).toEqual(sorted([X, W]));
    expect(r.body.data).toEqual((await uncached(be, QXW)).data);
  });
});

describe('EB5: ids with no backend rows', () => {
  it('["no-such-book"] after [B1,"no-such-book"] costs 0 and is { books: [null] } with NOT_FOUND at ["books",0]', async () => {
    const { be, gw } = await setup();
    const first = await run(gw, be, `{ books(ids: ["${B1}", "no-such-book"]) { id } }`);
    expect(first.calls).toEqual([BOOKS_BY_IDS]);
    const QN = '{ books(ids: ["no-such-book"]) { id } }';
    const r = await run(gw, be, QN);
    expect(r.calls).toEqual([]);
    expect(r.total).toBe(0);
    expect(r.body.data).toEqual({ books: [null] });
    expect(codes(r.body)).toEqual(['NOT_FOUND']);
    expect(r.body.errors?.[0]?.path).toEqual(['books', 0]);
    const ref = await uncached(be, QN);
    expect(r.body.data).toEqual(ref.data);
    expect(codes(r.body)).toEqual((ref.errors ?? []).map((e) => e.extensions?.code));
    expect(r.body.errors?.[0]?.path).toEqual(ref.errors?.[0]?.path);
  });
});

describe('EB6: forwarded headers isolate subset hits', () => {
  const opts = { forwardHeaders: ['x-tenant'] } as Partial<GatewayOptions>;

  it('SAMPLE with t1, then AUTHOR_DETAIL with t2 makes the 3 calls', async () => {
    const { be, gw } = await setup(opts);
    await sample(gw, be, { 'x-tenant': 't1' });
    const d = await run(gw, be, AUTHOR_DETAIL, { 'x-tenant': 't2' });
    expect(d.body.errors).toBeUndefined();
    expect(sorted(d.calls)).toEqual(sorted([AUTHORS_BY_IDS, BOOKS_BY_AUTHOR, REVIEWS_BY_BOOK]));
    expect(d.total).toBe(3);
  });

  it('fresh gateway: SAMPLE with t1, then AUTHOR_DETAIL with t1 makes 0 calls', async () => {
    const { be, gw } = await setup(opts);
    await sample(gw, be, { 'x-tenant': 't1' });
    const d = await run(gw, be, AUTHOR_DETAIL, { 'x-tenant': 't1' });
    expect(d.body.errors).toBeUndefined();
    expect(d.calls).toEqual([]);
    expect(d.total).toBe(0);
  });
});

describe('EB7: expiry (fake Date only)', () => {
  const T0 = new Date('2030-01-01T00:00:00.000Z').getTime();

  it('AUTHOR_DETAIL at T0+500 makes 0 calls', async () => {
    const { be, gw } = await setup({ downstreamCacheTtlMs: 1000 });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    await sample(gw, be);
    vi.setSystemTime(T0 + 500);
    const d = await run(gw, be, AUTHOR_DETAIL);
    expect(d.body.errors).toBeUndefined();
    expect(d.calls).toEqual([]);
  });

  it('fresh gateway: AUTHOR_DETAIL at T0+1001 makes 3 calls', async () => {
    const { be, gw } = await setup({ downstreamCacheTtlMs: 1000 });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    await sample(gw, be);
    vi.setSystemTime(T0 + 1001);
    const d = await run(gw, be, AUTHOR_DETAIL);
    expect(d.body.errors).toBeUndefined();
    expect(sorted(d.calls)).toEqual(sorted([AUTHORS_BY_IDS, BOOKS_BY_AUTHOR, REVIEWS_BY_BOOK]));
  });
});

describe('EB8: writes still invalidate (row 147 holds)', () => {
  it('after addReview, AUTHOR_DETAIL is exactly reviews/by-book with the new review; SAMPLE then costs 1 by-book', async () => {
    const { be, gw } = await setup();
    await sample(gw, be);
    const w = await run(gw, be, WRITE, AUTH);
    expect(w.body.errors).toBeUndefined();
    expect(w.calls).toEqual(['POST /reviews']);

    const d = await run(gw, be, AUTHOR_DETAIL);
    expect(d.body.errors).toBeUndefined();
    expect(d.calls).toEqual([REVIEWS_BY_BOOK]);
    const ref = await uncached(be, AUTHOR_DETAIL);
    expect(d.body.data).toEqual(ref.data);
    const b1 = d.body.data.author.books[0];
    expect(b1.reviews.map((r: any) => r.rating)).toContain(5);

    const s = await run(gw, be, SAMPLE);
    expect(s.body.errors).toBeUndefined();
    expect(s.calls).toEqual([REVIEWS_BY_BOOK]);
    expect(s.body.data).toEqual((await uncached(be, SAMPLE)).data);
  });
});

describe('EB9: off paths and accounting', () => {
  it('(a) NAIVE with the TTL: SAMPLE 21, AUTHOR_DETAIL after it 5', async () => {
    const { be, gw } = await setup({ loaderOptions: NAIVE });
    await sample(gw, be, {}, 21);
    const d = await run(gw, be, AUTHOR_DETAIL);
    expect(d.body.errors).toBeUndefined();
    expect(d.calls.length).toBe(5);
  });

  it('(b) no TTL: AUTHOR_DETAIL after SAMPLE makes 3 calls', async () => {
    const be = await backend();
    const gw = gateway({ restBaseUrl: be.url });
    await sample(gw, be);
    const d = await run(gw, be, AUTHOR_DETAIL);
    expect(d.body.errors).toBeUndefined();
    expect(sorted(d.calls)).toEqual(sorted([AUTHORS_BY_IDS, BOOKS_BY_AUTHOR, REVIEWS_BY_BOOK]));
  });

  it('(c) onDownstreamCall: AUTHOR_DETAIL after SAMPLE fires exactly 0 events', async () => {
    const events: Array<{ route: string }> = [];
    const { be, gw } = await setup({ onDownstreamCall: (e: { route: string }) => events.push(e) } as Partial<GatewayOptions>);
    await sample(gw, be);
    await sleep(20);
    const mark = events.length;
    expect(mark).toBe(3);
    const d = await run(gw, be, AUTHOR_DETAIL);
    expect(d.body.errors).toBeUndefined();
    await sleep(20);
    expect(events.slice(mark).map((e) => e.route)).toEqual([]);
  });

  it('(d) maxDownstreamCalls 1: the subset hit is not charged, so books(ids:[X]) { author } succeeds at 1 call', async () => {
    const { be, gw } = await setup({ maxDownstreamCalls: 1 });
    const a = await run(gw, be, `{ books(ids: ["${X}", "${Y}", "${Z}"]) { id } }`);
    expect(a.body.errors).toBeUndefined();
    expect(a.calls).toEqual([BOOKS_BY_IDS]);
    const QA = `{ books(ids: ["${X}"]) { id author { name } } }`;
    const r = await run(gw, be, QA);
    expect(r.body.errors).toBeUndefined();
    expect(codes(r.body)).not.toContain('DOWNSTREAM_BUDGET_EXCEEDED');
    expect(r.calls).toEqual([AUTHORS_BY_IDS]);
    expect(r.total).toBe(1);
    expect(r.body.data).toEqual((await uncached(be, QA)).data);
  });
});

describe('EB10: existing guarantees', () => {
  it('SAMPLE cold stays 3 calls (one per route) and its repeat stays 0', async () => {
    const { be, gw } = await setup();
    const s = await sample(gw, be);
    expect(sorted(s.calls)).toEqual(sorted(['GET /authors', BOOKS_BY_AUTHOR, REVIEWS_BY_BOOK]));
    expect(s.total).toBe(3);
    const r = await run(gw, be, SAMPLE);
    expect(r.calls).toEqual([]);
    expect(r.total).toBe(0);
    expect(r.body.data).toEqual(s.body.data);
  });
});
