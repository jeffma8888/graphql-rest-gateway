import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, NAIVE, type GatewayOptions } from '../src/lib';
import { runCheckBackend } from '../src/check-backend';
import { BENCHMARK_QUERY } from '../benchmark/benchmark';

/**
 * iter-138: `Query.review(id)` / `Query.reviews(ids)` over one batched
 * `GET /reviews/by-ids?ids=` route (PRODUCT row 176).
 *
 * Black-box: every case boots its own bundled `buildBackend` with an
 * `onRequest` hook logging `METHOD path` and the full URL (excluding
 * `/health` and `/__stats*`). Call counts are checked against that backend
 * log, `onDownstreamCall` events and `extensions.downstreamCalls.total`.
 * Review rows are read from the backend's own REST routes, never from source.
 * No wall-clock assertion (H2), no sha or line pin (H1).
 */

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE_MODULES = path.join(REPO, 'node_modules');
const CODEGEN = path.join(NODE_MODULES, '@graphql-codegen', 'cli', 'cjs', 'bin.js');
const SDL = readFileSync(path.join(REPO, 'schema.graphql'), 'utf8');

const RW = { authorization: 'Bearer user:42:read,write' };
const READ = { authorization: 'Bearer user:42:read' };
const PII = { authorization: 'Bearer user:42:read,pii' };
const TTL = 60000;

const REVIEWS_BY_IDS = 'GET /reviews/by-ids';
const BOOKS_BY_IDS = 'GET /books/by-ids';
const AUTHORS_BY_IDS = 'GET /authors/by-ids';
const POST_REVIEWS = 'POST /reviews';

const IDS15: string[] = [
  'a1-b1-r1', 'a1-b1-r2', 'a1-b2-r1', 'a1-b2-r2', 'a1-b3-r1', 'a1-b3-r2', 'a2-b1-r1', 'a2-b1-r2',
  'a2-b2-r1', 'a2-b2-r2', 'a2-b3-r1', 'a2-b3-r2', 'a3-b1-r1', 'a3-b1-r2', 'a3-b2-r1',
];

type GqlError = { message: string; path?: Array<string | number>; extensions?: Record<string, any> };
type Body = { data?: any; errors?: GqlError[]; extensions?: any };
type Gw = ReturnType<typeof createGateway>;
type Backend = { url: string; log: string[]; urls: string[] };
type ReviewRow = { id: string; bookId: string; rating: number; body: string; reviewer: string };

const pathOf = (u: string) => new URL(u, 'http://x').pathname;
const idsParam = (u: string) => new URL(u, 'http://x').searchParams.get('ids');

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

type Setup = { be: Backend; gw: Gw; events: string[] };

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

async function post(gw: Gw, query: string, headers: Record<string, string>, variables?: Record<string, unknown>): Promise<Body> {
  const res = await gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(variables ? { query, variables } : { query }),
    }),
  );
  return (await res.json()) as Body;
}

type Run = { body: Body; calls: string[]; urls: string[]; events: string[] };

async function run(s: Setup, query: string, headers: Record<string, string> = RW, variables?: Record<string, unknown>): Promise<Run> {
  const mark = s.be.log.length;
  const emark = s.events.length;
  const body = await post(s.gw, query, headers, variables);
  await new Promise((r) => setTimeout(r, 10)); // let late hook events settle
  return { body, calls: s.be.log.slice(mark), urls: s.be.urls.slice(mark), events: s.events.slice(emark) };
}

/** Exact call count, agreed by backend log, hook events and downstreamCalls.total. */
function expectCalls(r: Run, n: number): void {
  expect(r.calls).toHaveLength(n);
  expect(r.events).toHaveLength(n);
  expect(r.body.extensions?.downstreamCalls?.total ?? 0).toBe(n);
}

const codes = (b: Body) => (b.errors ?? []).map((e) => e.extensions?.code);

async function rowsOf(be: Backend, bookIds: string[]): Promise<ReviewRow[]> {
  const r = await fetch(`${be.url}/reviews/by-book?bookIds=${bookIds.join(',')}`);
  return (await r.json()) as ReviewRow[];
}

// ---------- EB1 ----------
describe('EB1 - bundled backend GET /reviews/by-ids', () => {
  it('answers the known rows in requested order, skips unknown ids, full row shape', async () => {
    const be = await backend();
    const res = await fetch(`${be.url}/reviews/by-ids?ids=a1-b1-r2,nope,a1-b1-r1`);
    expect(res.status).toBe(200);
    const rows = (await res.json()) as ReviewRow[];
    expect(rows.map((r) => r.id)).toEqual(['a1-b1-r2', 'a1-b1-r1']);
    const byBook = await rowsOf(be, ['a1-b1']);
    for (const r of rows) {
      expect(Object.keys(r).sort()).toEqual(['body', 'bookId', 'id', 'rating', 'reviewer']);
      expect(r).toEqual(byBook.find((x) => x.id === r.id));
    }
  });

  it('no ids param answers []', async () => {
    const be = await backend();
    const res = await fetch(`${be.url}/reviews/by-ids`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it('a review created by POST /reviews is returned afterwards', async () => {
    const be = await backend();
    const before = (await (await fetch(`${be.url}/reviews/by-ids?ids=a1-b1-r3`)).json()) as ReviewRow[];
    expect(before).toEqual([]);
    const created = await fetch(`${be.url}/reviews`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bookId: 'a1-b1', rating: 4, body: 'fresh', reviewer: 'u42' }),
    });
    expect(created.status).toBeLessThan(300);
    const made = (await created.json()) as ReviewRow;
    expect(made.id).toBe('a1-b1-r3');
    const after = (await (await fetch(`${be.url}/reviews/by-ids?ids=a1-b1-r3`)).json()) as ReviewRow[];
    expect(after.map((r) => [r.id, r.bookId, r.rating, r.body])).toEqual([['a1-b1-r3', 'a1-b1', 4, 'fresh']]);
  });
});

// ---------- EB2 ----------
describe('EB2 - single read', () => {
  it('review(id) equals the book(id){reviews} row, no errors, exactly 1 call to /reviews/by-ids', async () => {
    const s = await setup();
    const r = await run(s, '{ review(id: "a1-b1-r1") { id rating body } }');
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.review.id).toBe('a1-b1-r1');
    expectCalls(r, 1);
    expect(r.calls).toEqual([REVIEWS_BY_IDS]);
    expect(r.events).toEqual(['/reviews/by-ids']);
    const viaBook = await run(s, '{ book(id: "a1-b1") { reviews { id rating body } } }');
    expect(viaBook.body.errors).toBeUndefined();
    const same = (viaBook.body.data.book.reviews as Array<{ id: string }>).find((x) => x.id === 'a1-b1-r1');
    expect(same).toBeDefined();
    expect(r.body.data.review).toEqual(same);
  });
});

// ---------- EB3 ----------
describe('EB3 - single miss', () => {
  it('unknown id: data.review null, one NOT_FOUND with id, message and path, at 1 call', async () => {
    const s = await setup();
    const r = await run(s, '{ review(id: "nope") { id } }');
    expect(r.body.data).toEqual({ review: null });
    expect(codes(r.body)).toEqual(['NOT_FOUND']);
    const e = (r.body.errors ?? [])[0];
    expect(e?.message).toBe('Review nope not found');
    expect(e?.path).toEqual(['review']);
    expect(e?.extensions?.id).toBe('nope');
    expectCalls(r, 1);
  });

  for (const key of ['a1-b1-r1,a1-b1-r2', '', ' a1-b1-r1']) {
    it(`unsendable key ${JSON.stringify(key)}: same NOT_FOUND at 0 calls`, async () => {
      const s = await setup();
      const r = await run(s, 'query($id: ID!){ review(id: $id) { id } }', RW, { id: key });
      expect(r.body.data).toEqual({ review: null });
      expect(codes(r.body)).toEqual(['NOT_FOUND']);
      const e = (r.body.errors ?? [])[0];
      expect(e?.message).toBe(`Review ${key} not found`);
      expect(e?.path).toEqual(['review']);
      expect(e?.extensions?.id).toBe(key);
      expectCalls(r, 0);
    });
  }
});

// ---------- EB4 ----------
describe('EB4 - bulk read: order, nulls, one call', () => {
  it('keeps order and duplicates, null + per-item NOT_FOUND, 1 call with sorted distinct ids', async () => {
    const s = await setup();
    const r = await run(s, '{ reviews(ids: ["a1-b1-r2", "nope", "a1-b1-r1", "a1-b1-r2"]) { id } }');
    expect(r.body.data).toEqual({ reviews: [{ id: 'a1-b1-r2' }, null, { id: 'a1-b1-r1' }, { id: 'a1-b1-r2' }] });
    expect(codes(r.body)).toEqual(['NOT_FOUND']);
    const e = (r.body.errors ?? [])[0];
    expect(e?.path).toEqual(['reviews', 1]);
    expect(e?.extensions?.id).toBe('nope');
    expectCalls(r, 1);
    expect(r.calls).toEqual([REVIEWS_BY_IDS]);
    expect(r.urls.map(idsParam)).toEqual(['a1-b1-r1,a1-b1-r2,nope']);
  });

  it('reviews(ids: []) returns [] at 0 calls', async () => {
    const s = await setup();
    const r = await run(s, '{ reviews(ids: []) { id } }');
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data).toEqual({ reviews: [] });
    expectCalls(r, 0);
  });
});

// ---------- EB5 ----------
describe('EB5 - batched vs naive call counts', () => {
  const Q = 'query($ids: [ID!]!){ reviews(ids: $ids) { id rating } }';

  it('15 distinct found ids: 1 call BATCHED, 15 calls NAIVE, identical data', async () => {
    const b = await setup();
    const rb = await run(b, Q, RW, { ids: IDS15 });
    expect(rb.body.errors).toBeUndefined();
    expect((rb.body.data.reviews as Array<{ id: string }>).map((x) => x.id)).toEqual(IDS15);
    expectCalls(rb, 1);
    expect(rb.calls).toEqual([REVIEWS_BY_IDS]);

    const n = await setup({ loaderOptions: NAIVE });
    const rn = await run(n, Q, RW, { ids: IDS15 });
    expect(rn.body.errors).toBeUndefined();
    expectCalls(rn, 15);
    expect(new Set(rn.calls)).toEqual(new Set([REVIEWS_BY_IDS]));
    expect(rn.body.data).toEqual(rb.body.data);
  });

  it('adding book { id title } costs exactly 2 calls BATCHED (/reviews/by-ids + one /books/by-ids)', async () => {
    const s = await setup();
    const r = await run(s, 'query($ids: [ID!]!){ reviews(ids: $ids) { id rating book { id title } } }', RW, { ids: IDS15 });
    expect(r.body.errors).toBeUndefined();
    expectCalls(r, 2);
    expect([...r.calls].sort()).toEqual([BOOKS_BY_IDS, REVIEWS_BY_IDS].sort());
    for (const x of r.body.data.reviews as Array<{ id: string; book: { id: string } }>) {
      expect(x.id.startsWith(`${x.book.id}-r`)).toBe(true);
    }
  });

  it('review(id){ book { author { id } } } costs exactly 3 calls', async () => {
    const s = await setup();
    const r = await run(s, '{ review(id: "a1-b1-r1") { book { author { id } } } }');
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data).toEqual({ review: { book: { author: { id: 'a1' } } } });
    expectCalls(r, 3);
    expect([...r.calls].sort()).toEqual([AUTHORS_BY_IDS, BOOKS_BY_IDS, REVIEWS_BY_IDS].sort());
  });
});

// ---------- EB6 ----------
describe('EB6 - size cap', () => {
  it('101 ids: one BAD_ARGUMENT with message and extensions, 0 calls', async () => {
    const s = await setup();
    const ids = Array.from({ length: 101 }, (_, i) => `x${i}`);
    const r = await run(s, 'query($ids: [ID!]!){ reviews(ids: $ids) { id } }', RW, { ids });
    expect(codes(r.body)).toEqual(['BAD_ARGUMENT']);
    const e = (r.body.errors ?? [])[0];
    expect(e?.message).toBe('Argument `ids` accepts at most 100 ids; received 101.');
    expect(e?.extensions?.argument).toBe('ids');
    expect(e?.extensions?.max).toBe(100);
    expect(e?.extensions?.received).toBe(101);
    expectCalls(r, 0);
  });

  it('100 ids are accepted (1 call, no errors)', async () => {
    const s = await setup({ maxComplexity: 5000 });
    const ids = Array.from({ length: 100 }, (_, i) => IDS15[i % 15]!);
    const r = await run(s, 'query($ids: [ID!]!){ reviews(ids: $ids) { id } }', RW, { ids });
    expect(r.body.errors).toBeUndefined();
    expect((r.body.data.reviews as Array<{ id: string }>).map((x) => x.id)).toEqual(ids);
    expectCalls(r, 1);
  });
});

// ---------- EB7 ----------
describe('EB7 - pricing', () => {
  it('review(id){id rating} is {cost 3, depth 2}', async () => {
    const s = await setup({ maxComplexity: 100000, maxDepth: 50 });
    const r = await run(s, '{ review(id: "a1-b1-r1") { id rating } }');
    expect(r.body.errors).toBeUndefined();
    expect(r.body.extensions?.queryComplexity).toEqual({ cost: 3, depth: 2 });
  });

  it('reviews(ids: 2){id rating} is {cost 5, depth 2}', async () => {
    const s = await setup({ maxComplexity: 100000, maxDepth: 50 });
    const r = await run(s, '{ reviews(ids: ["a1-b1-r1", "a1-b1-r2"]) { id rating } }');
    expect(r.body.errors).toBeUndefined();
    expect(r.body.extensions?.queryComplexity).toEqual({ cost: 5, depth: 2 });
  });

  it('books(ids: 15){id title} price is unchanged at 31', async () => {
    const s = await setup({ maxComplexity: 100000, maxDepth: 50 });
    const ids = Array.from({ length: 15 }, (_, i) => `a${1 + Math.floor(i / 3)}-b${1 + (i % 3)}`);
    const r = await run(s, 'query($ids: [ID!]!){ books(ids: $ids) { id title } }', RW, { ids });
    expect(r.body.errors).toBeUndefined();
    expect(r.body.extensions?.queryComplexity?.cost).toBe(31);
  });
});

// ---------- EB8 ----------
describe('EB8 - read-after-write', () => {
  it('addReview mints a1-b1-r3 and a following review(id) reads it back with its book', async () => {
    const s = await setup();
    const w = await run(s, 'mutation { addReview(bookId: "a1-b1", rating: 4, body: "fresh") { id } }');
    expect(w.body.errors).toBeUndefined();
    expect(w.body.data).toEqual({ addReview: { id: 'a1-b1-r3' } });
    const r = await run(s, '{ review(id: "a1-b1-r3") { id rating body book { id } } }');
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data).toEqual({ review: { id: 'a1-b1-r3', rating: 4, body: 'fresh', book: { id: 'a1-b1' } } });
  });
});

// ---------- EB9 ----------
describe('EB9 - redaction parity', () => {
  const ONE = '{ review(id: "a1-b1-r1") { reviewer } }';
  const MANY = '{ reviews(ids: ["a1-b1-r1", "a1-b1-r2"]) { id reviewer } }';

  for (const [label, headers] of [
    ['Bearer user:42:read', READ],
    ['no Authorization header', {}],
  ] as const) {
    it(`${label}: review and reviews give REDACTED`, async () => {
      const s = await setup();
      const one = await run(s, ONE, headers);
      expect(one.body.errors).toBeUndefined();
      expect(one.body.data).toEqual({ review: { reviewer: 'REDACTED' } });
      const many = await run(s, MANY, headers);
      expect(many.body.errors).toBeUndefined();
      expect(many.body.data).toEqual({
        reviews: [
          { id: 'a1-b1-r1', reviewer: 'REDACTED' },
          { id: 'a1-b1-r2', reviewer: 'REDACTED' },
        ],
      });
    });
  }

  it('pii token: same reviewer strings as book(id){reviews{id reviewer}}', async () => {
    const s = await setup();
    const viaBook = await run(s, '{ book(id: "a1-b1") { reviews { id reviewer } } }', PII);
    expect(viaBook.body.errors).toBeUndefined();
    const want = new Map((viaBook.body.data.book.reviews as Array<{ id: string; reviewer: string }>).map((x) => [x.id, x.reviewer]));
    expect(want.get('a1-b1-r1')).not.toBe('REDACTED');
    expect(typeof want.get('a1-b1-r1')).toBe('string');
    const one = await run(s, ONE, PII);
    expect(one.body.errors).toBeUndefined();
    expect(one.body.data).toEqual({ review: { reviewer: want.get('a1-b1-r1') } });
    const many = await run(s, MANY, PII);
    expect(many.body.errors).toBeUndefined();
    expect(many.body.data).toEqual({
      reviews: [
        { id: 'a1-b1-r1', reviewer: want.get('a1-b1-r1') },
        { id: 'a1-b1-r2', reviewer: want.get('a1-b1-r2') },
      ],
    });
  });
});

// ---------- EB10 ----------
describe('EB10 - TTL cache', () => {
  it('(a) repeating review(id) in a second request costs 0 calls', async () => {
    const s = await setup({ downstreamCacheTtlMs: TTL });
    const q = '{ review(id: "a1-b1-r1") { id } }';
    const r1 = await run(s, q);
    expectCalls(r1, 1);
    const r2 = await run(s, q);
    expect(r2.body.errors).toBeUndefined();
    expect(r2.body.data).toEqual(r1.body.data);
    expectCalls(r2, 0);
  });

  it('(b) reviews([r1]) after reviews([r1, r2]) costs 0 calls (by-key subset route)', async () => {
    const s = await setup({ downstreamCacheTtlMs: TTL });
    const r1 = await run(s, '{ reviews(ids: ["a1-b1-r1", "a1-b1-r2"]) { id rating } }');
    expect(r1.body.errors).toBeUndefined();
    expectCalls(r1, 1);
    const r2 = await run(s, '{ reviews(ids: ["a1-b1-r1"]) { id rating } }');
    expect(r2.body.errors).toBeUndefined();
    expect(r2.body.data).toEqual({ reviews: [r1.body.data.reviews[0]] });
    expectCalls(r2, 0);
  });

  it('(c) a sent addReview clears cached /reviews/by-ids bodies; (d) book bodies stay warm', async () => {
    const s = await setup({ downstreamCacheTtlMs: TTL });
    const BOOK = '{ book(id: "a1-b2") { title } }';
    const warm = await run(s, BOOK);
    expect(warm.body.errors).toBeUndefined();
    expectCalls(warm, 1);

    const READ3 = '{ review(id: "a1-b1-r3") { id rating body } }';
    const miss = await run(s, READ3);
    expect(miss.body.data).toEqual({ review: null });
    expect(codes(miss.body)).toEqual(['NOT_FOUND']);
    expectCalls(miss, 1);

    const w = await run(s, 'mutation { addReview(bookId: "a1-b1", rating: 4, body: "fresh") { id } }');
    expect(w.body.errors).toBeUndefined();
    expect(w.body.data).toEqual({ addReview: { id: 'a1-b1-r3' } });
    expect(w.calls).toEqual([POST_REVIEWS]);

    const hit = await run(s, READ3);
    expect(hit.body.errors).toBeUndefined();
    expect(hit.body.data).toEqual({ review: { id: 'a1-b1-r3', rating: 4, body: 'fresh' } });
    expectCalls(hit, 1);
    expect(hit.calls).toEqual([REVIEWS_BY_IDS]);

    const again = await run(s, BOOK);
    expect(again.body.errors).toBeUndefined();
    expect(again.body.data).toEqual(warm.body.data);
    expectCalls(again, 0);
  });
});

// ---------- EB11 ----------
describe('EB11 - nothing else moves', () => {
  it('schema.graphql documents both new fields with their exact signatures', () => {
    const q = SDL.slice(SDL.indexOf('type Query'));
    const body = q.slice(0, q.indexOf('\n}'));
    expect(body).toMatch(/\n\s*review\(id: ID!\): Review(\n|$)/);
    expect(body).toMatch(/\n\s*reviews\(ids: \[ID!\]!\): \[Review\]!(\n|$)/);
    // each new field carries a doc string right above it
    expect(body).toMatch(/"""\s*\n\s*review\(id: ID!\)|"[^"\n]+"\s*\n\s*review\(id: ID!\)/);
    expect(body).toMatch(/"""\s*\n\s*reviews\(ids: \[ID!\]!\)|"[^"\n]+"\s*\n\s*reviews\(ids: \[ID!\]!\)/);
  });

  it('introspection exposes review: Review and reviews: [Review]! with descriptions', async () => {
    const s = await setup();
    const r = await run(
      s,
      '{ __type(name: "Query") { fields { name description type { kind name ofType { kind name } } args { name type { kind name ofType { kind ofType { kind name } } } } } } }',
    );
    expect(r.body.errors).toBeUndefined();
    const fields = r.body.data.__type.fields as any[];
    const one = fields.find((f) => f.name === 'review');
    const many = fields.find((f) => f.name === 'reviews');
    expect(one?.type).toEqual({ kind: 'OBJECT', name: 'Review', ofType: null });
    expect(one?.args.map((a: any) => a.name)).toEqual(['id']);
    expect(many?.type).toEqual({ kind: 'NON_NULL', name: null, ofType: { kind: 'LIST', name: null } });
    expect(many?.args.map((a: any) => a.name)).toEqual(['ids']);
    expect(typeof one?.description).toBe('string');
    expect(typeof many?.description).toBe('string');
    expect((one?.description ?? '').length).toBeGreaterThan(0);
    expect((many?.description ?? '').length).toBeGreaterThan(0);
  });

  it('src/generated/graphql.ts equals a fresh `npm run codegen` of the current SDL', { timeout: 60_000 }, async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'gw-iter138-'));
    try {
      cpSync(path.join(REPO, 'codegen.ts'), path.join(tmp, 'codegen.ts'));
      cpSync(path.join(REPO, 'schema.graphql'), path.join(tmp, 'schema.graphql'));
      cpSync(path.join(REPO, 'package.json'), path.join(tmp, 'package.json'));
      symlinkSync(NODE_MODULES, path.join(tmp, 'node_modules'), 'dir');
      mkdirSync(path.join(tmp, 'src', 'generated'), { recursive: true });
      const code = await new Promise<number>((resolveRun) => {
        execFile(
          process.execPath,
          [CODEGEN, '--config', 'codegen.ts'],
          { cwd: tmp, env: { ...process.env, NODE_OPTIONS: '' }, timeout: 50_000 },
          (err) => resolveRun(err ? 1 : 0),
        );
      });
      expect(code).toBe(0);
      const fresh = path.join(tmp, 'src', 'generated', 'graphql.ts');
      expect(existsSync(fresh)).toBe(true);
      const generated = readFileSync(path.join(REPO, 'src', 'generated', 'graphql.ts'), 'utf8');
      expect(readFileSync(fresh, 'utf8')).toBe(generated);
      expect(generated).toContain('reviews');
      expect(generated).toMatch(/QueryReviewArgs/);
      expect(generated).toMatch(/QueryReviewsArgs/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('the sample (benchmark) query still costs 3 calls and never touches /reviews/by-ids', async () => {
    const s = await setup();
    const r = await run(s, BENCHMARK_QUERY);
    expect(r.body.errors).toBeUndefined();
    expectCalls(r, 3);
    expect(r.calls).not.toContain(REVIEWS_BY_IDS);
  });

  it('book(id){reviews} still uses /reviews/by-book, not /reviews/by-ids (2 calls)', async () => {
    const s = await setup();
    const r = await run(s, '{ book(id: "a1-b1") { reviews { id } } }');
    expect(r.body.errors).toBeUndefined();
    expectCalls(r, 2);
    expect(r.calls).not.toContain(REVIEWS_BY_IDS);
    expect(r.calls).toContain('GET /reviews/by-book');
  });

  // Re-pinned iter-139 (row 178): check-backend now probes /reviews/by-ids as its 6th route.
  it('check-backend reports 6/6 routes against the bundled backend and probes /reviews/by-ids exactly once', async () => {
    const be = await backend();
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
    await expect(runCheckBackend([], { REST_BASE_URL: be.url }, io)).resolves.toBe(0);
    expect(out[out.length - 1]).toBe('6/6 routes match the REST contract');
    expect(be.log.filter((l) => l === REVIEWS_BY_IDS)).toHaveLength(1);
  });

  it('/readyz is ready and sends only /authors (no /reviews/by-ids)', async () => {
    const s = await setup();
    const mark = s.be.log.length;
    const res = await s.gw.fetch(new Request('http://gateway.local/readyz'));
    expect(res.status).toBe(200);
    await res.text();
    expect(s.be.log.slice(mark)).toEqual(['GET /authors']);
  });
});
