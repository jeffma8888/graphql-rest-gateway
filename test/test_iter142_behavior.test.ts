import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, NAIVE, type GatewayOptions } from '../src/lib';
import { ROW_SOURCES } from '../src/gateway/datasources/index';
import { BENCHMARK_QUERY } from '../benchmark/benchmark';

/**
 * iter-142: with `downstreamCacheTtlMs` on, a `/reviews/by-ids` GET whose
 * every id has a row in a fresh cached `/reviews/by-book` body (same origin
 * and forwarded headers) is answered from those rows at 0 downstream calls
 * (PRODUCT row 179).
 *
 * Black-box: every case boots its own bundled `buildBackend` (latency 0) with
 * an `onRequest` hook logging `METHOD path` and the full URL (excluding
 * `/health` and `/__stats*`), puts `createGateway` in front of it and drives
 * `gateway.fetch`. Call counts come from that backend log, cross-checked
 * against `onDownstreamCall` events and `extensions.downstreamCalls.total`.
 * Timing: no wall-clock bound is asserted (H2). EB7 only sleeps 150 ms past
 * a 50 ms TTL. No sha or line pin (H1).
 */

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(path.join(REPO, 'README.md'), 'utf8');
const SERVER_TS = readFileSync(path.join(REPO, 'src', 'gateway', 'server.ts'), 'utf8');

const TTL = 60000;
const RW = { authorization: 'Bearer user:42:read,write' };
const PII = { authorization: 'Bearer user:1:read,pii' };

const REVIEWS_BY_IDS = 'GET /reviews/by-ids';
const REVIEWS_BY_BOOK = 'GET /reviews/by-book';
const BOOKS_BY_IDS = 'GET /books/by-ids';

const BD = '{ book(id:"a1-b1"){ id reviews{ id rating body } } }';
const R1 = '{ review(id:"a1-b1-r1"){ id rating body } }';
const R2 = '{ review(id:"a1-b1-r2"){ id rating body } }';

const IDS15: string[] = [
  'a1-b1-r1', 'a1-b2-r1', 'a1-b3-r1', 'a2-b1-r1', 'a2-b2-r2', 'a2-b3-r1', 'a3-b1-r1', 'a3-b2-r1',
  'a3-b3-r2', 'a4-b1-r1', 'a4-b2-r1', 'a4-b3-r1', 'a5-b1-r1', 'a5-b2-r1', 'a5-b3-r2',
];

type GqlError = { message: string; path?: Array<string | number>; extensions?: Record<string, any> };
type Body = { data?: any; errors?: GqlError[]; extensions?: any };
type Gw = ReturnType<typeof createGateway>;
type Backend = { url: string; log: string[]; urls: string[] };
type Setup = { be: Backend; gw: Gw; events: string[] };
type Run = { body: Body; calls: string[]; urls: string[]; events: string[] };

const pathOf = (u: string) => new URL(u, 'http://x').pathname;
const idsParam = (u: string) => new URL(u, 'http://x').searchParams.get('ids');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
  const url = (await app.listen({ port: 0, host: '127.0.0.1' })).replace(/\/$/, '');
  opened.push({
    close: async () => {
      const closing = app.close();
      app.server.closeAllConnections();
      await closing;
    },
  });
  return { url, log, urls };
}

async function setup(extra: Partial<GatewayOptions> = {}): Promise<Setup> {
  const be = await backend();
  const events: string[] = [];
  const gw = createGateway({
    restBaseUrl: be.url,
    onDownstreamCall: (e: { route: string }) => {
      events.push(e.route);
    },
    ...extra,
  } as GatewayOptions);
  opened.push({ close: () => gw.close() });
  return { be, gw, events };
}

async function run(s: Setup, query: string, headers: Record<string, string> = {}): Promise<Run> {
  const mark = s.be.log.length;
  const emark = s.events.length;
  const res = await s.gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ query }),
    }),
  );
  const body = (await res.json()) as Body;
  await sleep(10); // let late hook events settle
  return { body, calls: s.be.log.slice(mark), urls: s.be.urls.slice(mark), events: s.events.slice(emark) };
}

const TTL_ON: Partial<GatewayOptions> = { downstreamCacheTtlMs: TTL };

describe('EB1 review detail after book detail costs 0', () => {
  it('book(a1-b1){reviews} = 2 calls, then review(a1-b1-r1) = 0 calls with uncached data', async () => {
    const s = await setup(TTL_ON);
    const b = await run(s, BD);
    expect(b.body.errors).toBeUndefined();
    expect(b.calls).toHaveLength(2);
    const r = await run(s, R1);
    expect(r.calls).toEqual([]);
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.review.id).toBe('a1-b1-r1');

    const plain = await setup();
    const p = await run(plain, R1);
    expect(p.calls).toEqual([REVIEWS_BY_IDS]);
    expect(r.body.data).toEqual(p.body.data);
  });

  it('review(a1-b1-r2) next is also 0 and equals the uncached answer', async () => {
    const s = await setup(TTL_ON);
    await run(s, BD);
    expect((await run(s, R1)).calls).toEqual([]);
    const r2 = await run(s, R2);
    expect(r2.calls).toEqual([]);
    expect(r2.body.errors).toBeUndefined();
    const plain = await setup();
    const p = await run(plain, R2);
    expect(r2.body.data).toEqual(p.body.data);
    expect(r2.body.data.review.id).toBe('a1-b1-r2');
  });

  it('the review rows served match the book detail rows', async () => {
    const s = await setup(TTL_ON);
    const b = await run(s, BD);
    const rows = b.body.data.book.reviews as Array<{ id: string; rating: number; body: string }>;
    const row = rows.find((x) => x.id === 'a1-b1-r1');
    const r = await run(s, R1);
    expect(r.calls).toHaveLength(0);
    expect(r.body.data.review).toEqual(row);
  });
});

describe('EB2 bulk after SAMPLE costs 0, request order, duplicates kept', () => {
  it('SAMPLE (3 calls) then reviews(15 ids SAMPLE listed) = 0 calls, non-null in request order', async () => {
    const s = await setup(TTL_ON);
    const sample = await run(s, BENCHMARK_QUERY);
    expect(sample.body.errors).toBeUndefined();
    expect(sample.calls).toHaveLength(3);
    const listed = new Set<string>();
    for (const e of sample.body.data.authors.edges) {
      for (const bk of e.node.books) for (const rv of bk.reviews) listed.add(rv.id);
    }
    for (const id of IDS15) expect(listed.has(id)).toBe(true);

    const q = `{ reviews(ids:${JSON.stringify(IDS15)}){ id rating } }`;
    const r = await run(s, q);
    expect(r.calls).toEqual([]);
    expect(r.body.errors).toBeUndefined();
    const got = r.body.data.reviews as Array<{ id: string } | null>;
    expect(got).toHaveLength(15);
    for (const x of got) expect(x).not.toBeNull();
    expect(got.map((x) => x?.id)).toEqual(IDS15);
  });

  it('15-id bulk without the SAMPLE fill costs 1 (control)', async () => {
    const s = await setup(TTL_ON);
    const r = await run(s, `{ reviews(ids:${JSON.stringify(IDS15)}){ id } }`);
    expect(r.calls).toEqual([REVIEWS_BY_IDS]);
  });

  it('after book detail, reviews([r2, r1, r2]) = 0 calls and exactly [r2, r1, r2]', async () => {
    const s = await setup(TTL_ON);
    await run(s, BD);
    const r = await run(s, '{ reviews(ids:["a1-b1-r2","a1-b1-r1","a1-b1-r2"]){ id } }');
    expect(r.calls).toEqual([]);
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.reviews).toEqual([{ id: 'a1-b1-r2' }, { id: 'a1-b1-r1' }, { id: 'a1-b1-r2' }]);
  });
});

describe('EB3 no partial merge', () => {
  it('after book detail a1-b1 only, reviews([a1-b1-r1, a2-b1-r1]) = 1 by-ids call carrying both ids', async () => {
    const s = await setup(TTL_ON);
    await run(s, BD);
    const r = await run(s, '{ reviews(ids:["a1-b1-r1","a2-b1-r1"]){ id } }');
    expect(r.calls).toEqual([REVIEWS_BY_IDS]);
    expect(r.urls).toHaveLength(1);
    expect(idsParam(r.urls[0] ?? '')).toBe('a1-b1-r1,a2-b1-r1');
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.reviews).toEqual([{ id: 'a1-b1-r1' }, { id: 'a2-b1-r1' }]);
  });
});

describe('EB4 a list never proves absence', () => {
  it('after book detail, review(a1-b1-r9) = 1 by-ids call, null + NOT_FOUND, same as no TTL', async () => {
    const q = '{ review(id:"a1-b1-r9"){ id } }';
    const s = await setup(TTL_ON);
    await run(s, BD);
    const r = await run(s, q);
    expect(r.calls).toEqual([REVIEWS_BY_IDS]);
    expect(r.body.data.review).toBeNull();
    const codes = (r.body.errors ?? []).map((e) => e.extensions?.code);
    expect(codes).toContain('NOT_FOUND');

    const plain = await setup();
    const p = await run(plain, q);
    expect(p.calls).toEqual([REVIEWS_BY_IDS]);
    expect(r.body.data).toEqual(p.body.data);
    expect(codes).toEqual((p.body.errors ?? []).map((e) => e.extensions?.code));
  });
});

describe('EB5 scope is per forwarded headers', () => {
  it("forwardHeaders ['x-tenant']: filled under t1, t2 pays 1 and t1 pays 0", async () => {
    const s = await setup({ downstreamCacheTtlMs: TTL, forwardHeaders: ['x-tenant'] });
    const b = await run(s, BD, { 'x-tenant': 't1' });
    expect(b.calls).toHaveLength(2);
    const t2 = await run(s, R1, { 'x-tenant': 't2' });
    expect(t2.calls).toEqual([REVIEWS_BY_IDS]);
    expect(t2.body.data.review.id).toBe('a1-b1-r1');
    const t1 = await run(s, R2, { 'x-tenant': 't1' });
    expect(t1.calls).toEqual([]);
    expect(t1.body.data.review.id).toBe('a1-b1-r2');
  });

  it('t1 review read right after its own fill costs 0', async () => {
    const s = await setup({ downstreamCacheTtlMs: TTL, forwardHeaders: ['x-tenant'] });
    await run(s, BD, { 'x-tenant': 't1' });
    expect((await run(s, R1, { 'x-tenant': 't1' })).calls).toEqual([]);
  });
});

describe('EB6 field auth still runs on a hit', () => {
  it('anon hit redacts reviewer; pii-token hit returns the real reviewer; both 0 calls and equal to uncached', async () => {
    const q = '{ review(id:"a1-b1-r1"){ id reviewer } }';
    const s = await setup(TTL_ON);
    await run(s, BD);
    const anon = await run(s, q);
    expect(anon.calls).toEqual([]);
    expect(anon.body.data.review.reviewer).toBe('REDACTED');
    const pii = await run(s, q, PII);
    expect(pii.calls).toEqual([]);
    expect(pii.body.errors).toBeUndefined();
    expect(pii.body.data.review.reviewer).not.toBe('REDACTED');

    const plain = await setup();
    const pAnon = await run(plain, q);
    const pPii = await run(plain, q, PII);
    expect(anon.body.data).toEqual(pAnon.body.data);
    expect(pii.body.data).toEqual(pPii.body.data);
  });
});

describe('EB7 expiry', () => {
  it('TTL 50: review read 150 ms after book detail costs 1 again', async () => {
    const s = await setup({ downstreamCacheTtlMs: 50 });
    expect((await run(s, BD)).calls).toHaveLength(2);
    await sleep(150);
    const r = await run(s, R1);
    expect(r.calls).toEqual([REVIEWS_BY_IDS]);
    expect(r.body.data.review.id).toBe('a1-b1-r1');
  });
});

describe('EB8 writes invalidate', () => {
  it('after addReview, review(a1-b1-r1) costs 1 and the new id a1-b1-r3 is readable', async () => {
    const s = await setup(TTL_ON);
    await run(s, BD);
    const w = await run(s, 'mutation { addReview(bookId:"a1-b1", rating:5, body:"fresh"){ id } }', RW);
    expect(w.body.errors).toBeUndefined();
    expect(w.body.data.addReview.id).toBe('a1-b1-r3');
    const r = await run(s, '{ review(id:"a1-b1-r1"){ id } }');
    expect(r.calls).toEqual([REVIEWS_BY_IDS]);
    expect(r.body.data.review).toEqual({ id: 'a1-b1-r1' });
    const r3 = await run(s, '{ review(id:"a1-b1-r3"){ id } }');
    expect(r3.body.errors).toBeUndefined();
    expect(r3.body.data.review).toEqual({ id: 'a1-b1-r3' });
  });
});

describe('EB9 hit bookkeeping', () => {
  it('EB1 review read fires 0 onDownstreamCall events and reports total 0', async () => {
    const s = await setup(TTL_ON);
    await run(s, BD);
    const r = await run(s, R1);
    expect(r.calls).toEqual([]);
    expect(r.events).toEqual([]);
    expect(r.body.extensions?.downstreamCalls?.total).toBe(0);
  });

  it('maxDownstreamCalls 2: review hit + book(a2-b1){reviews} completes with no errors at exactly 2 calls', async () => {
    const s = await setup({ downstreamCacheTtlMs: TTL, maxDownstreamCalls: 2 });
    const b = await run(s, BD);
    expect(b.body.errors).toBeUndefined();
    expect(b.calls).toHaveLength(2);
    const r = await run(s, '{ r: review(id:"a1-b1-r1"){ id } b: book(id:"a2-b1"){ id reviews{ id } } }');
    expect(r.body.errors).toBeUndefined();
    expect([...r.calls].sort()).toEqual([BOOKS_BY_IDS, REVIEWS_BY_BOOK].sort());
    expect(r.body.data.r).toEqual({ id: 'a1-b1-r1' });
    expect(r.body.data.b.id).toBe('a2-b1');
    expect((r.body.data.b.reviews as unknown[]).length).toBeGreaterThan(0);
  });
});

describe('EB10 controls unchanged', () => {
  it('no TTL: review read after book detail costs 1', async () => {
    const s = await setup();
    expect((await run(s, BD)).calls).toHaveLength(2);
    expect((await run(s, R1)).calls).toEqual([REVIEWS_BY_IDS]);
  });

  it('NAIVE loaders + TTL: review read after book detail costs 1', async () => {
    const s = await setup({ downstreamCacheTtlMs: TTL, loaderOptions: NAIVE });
    await run(s, BD);
    expect((await run(s, R1)).calls).toEqual([REVIEWS_BY_IDS]);
  });

  it('SAMPLE stays 3 batched and 21 NAIVE', async () => {
    const a = await setup();
    expect((await run(a, BENCHMARK_QUERY)).calls).toHaveLength(3);
    const n = await setup({ loaderOptions: NAIVE });
    expect((await run(n, BENCHMARK_QUERY)).calls).toHaveLength(21);
  });

  it('book detail and author detail after SAMPLE stay at 0', async () => {
    const s = await setup(TTL_ON);
    expect((await run(s, BENCHMARK_QUERY)).calls).toHaveLength(3);
    const b = await run(s, '{ book(id:"a1-b1"){ id title } }');
    expect(b.calls).toEqual([]);
    expect(b.body.data.book.id).toBe('a1-b1');
    const a = await run(s, '{ author(id:"a1"){ id name } }');
    expect(a.calls).toEqual([]);
    expect(a.body.data.author.id).toBe('a1');
  });

  it('coalesceInFlight + TTL keeps EB1 at 0', async () => {
    const s = await setup({ downstreamCacheTtlMs: TTL, coalesceInFlight: true });
    expect((await run(s, BD)).calls).toHaveLength(2);
    expect((await run(s, R1)).calls).toEqual([]);
  });
});

describe('EB11 declared table', () => {
  it("ROW_SOURCES['/reviews/by-book'] targets /reviews/by-ids on field id with no items key", () => {
    const e = ROW_SOURCES['/reviews/by-book'] as Record<string, unknown> | undefined;
    expect(e).toBeDefined();
    expect(e?.target).toBe('/reviews/by-ids');
    expect(e?.field).toBe('id');
    expect(e !== undefined && 'items' in e).toBe(false);
  });

  it('the two existing entries keep their targets', () => {
    expect(Object.keys(ROW_SOURCES).sort()).toEqual(['/authors', '/books/by-author', '/reviews/by-book']);
    expect((ROW_SOURCES['/authors'] as Record<string, unknown> | undefined)?.target).toBe('/authors/by-ids');
    expect((ROW_SOURCES['/books/by-author'] as Record<string, unknown> | undefined)?.target).toBe('/books/by-ids');
  });
});

describe('EB12 docs say so', () => {
  const optionsRow = README.split('\n').find((l) => l.startsWith('| `downstreamCacheTtlMs` |')) ?? '';
  const para = README.split('\n').find((l) => l.startsWith('**Where DataLoader lives')) ?? '';

  it('README options row names /reviews/by-ids answered from a /reviews/by-book body', () => {
    expect(optionsRow).not.toBe('');
    expect(optionsRow).toMatch(/`\/reviews\/by-ids` GET whose every id has a row in a fresh cached[^|]*`\/reviews\/by-book` body/);
  });

  it('README §6 "Where DataLoader lives" paragraph names it too', () => {
    expect(para).not.toBe('');
    expect(para).toMatch(/`\/reviews\/by-ids` GET whose every id has a row in a fresh cached[^\n]*`\/reviews\/by-book` body/);
  });

  it('server.ts downstreamCacheTtlMs TSDoc "Cross-route rows" sentence names both routes', () => {
    const at = SERVER_TS.indexOf('Cross-route rows');
    expect(at).toBeGreaterThan(-1);
    const end = SERVER_TS.indexOf('*/', at);
    const doc = SERVER_TS.slice(at, end === -1 ? at + 1500 : end);
    expect(doc).toContain('/reviews/by-ids');
    expect(doc).toContain('/reviews/by-book');
  });

  it('README §8 Testing index has a bullet naming this file', () => {
    const s8 = README.slice(README.indexOf('## 8. Testing'), README.indexOf('## 9.'));
    expect(s8).toMatch(/^- \*\*[^\n]*`test_iter142_behavior\.test\.ts`/m);
  });
});
