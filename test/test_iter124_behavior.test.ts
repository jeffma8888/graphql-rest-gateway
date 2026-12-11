import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, NAIVE, type GatewayOptions } from '../src/lib';
import { RestClient, DownstreamCache } from '../src/gateway/datasources/rest-client';
import { BENCHMARK_QUERY } from '../benchmark/benchmark';

/**
 * iter-124: route-scoped write invalidation of the shared downstream cache
 * (PRODUCT row 147). Under `downstreamCacheTtlMs`, a sent `addReview`
 * (`POST /reviews`) clears only cached `GET /reviews/by-book` bodies; author
 * and book bodies stay warm. A write route that is not declared still clears
 * everything.
 *
 * Black-box: every case boots its own bundled `buildBackend` (writes are per
 * instance) with an `onRequest` hook logging `METHOD path` (excluding
 * `/health` and `/__stats*`), plus an optional `onSend` hold gate for one
 * chosen GET path. Ordering waits on hit counts or the gate (H2: no
 * wall-clock assertion).
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(resolve(root, 'README.md'), 'utf8');

const SAMPLE = BENCHMARK_QUERY;
const WRITE = 'mutation { addReview(bookId: "a1-b1", rating: 5, body: "Great read") { id } }';
const AUTH = { authorization: 'Bearer user:u7:read,write' };
const BY_BOOK = 'GET /reviews/by-book';
const TTL = 60000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const pathOf = (u: string) => new URL(u, 'http://x').pathname;

type Body = { data?: any; errors?: Array<{ message: string; extensions?: Record<string, any> }>; extensions?: any };
type Gw = ReturnType<typeof createGateway>;

type Backend = {
  url: string;
  log: string[];
  /** hold replies of `GET <path>` at onSend until release(). */
  hold: (path: string) => void;
  release: () => void;
  parked: () => number;
};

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
  let heldPath: string | null = null;
  const waiters: Array<() => void> = [];
  app.addHook('onRequest', async (req) => {
    const p = pathOf(req.url);
    if (p === '/health' || p.startsWith('/__stats')) return;
    log.push(`${req.method} ${p}`);
  });
  app.addHook('onSend', async (req, _reply, payload) => {
    if (heldPath !== null && req.method === 'GET' && pathOf(req.url) === heldPath) {
      await new Promise<void>((r) => waiters.push(r));
    }
    return payload;
  });
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  const be: Backend = {
    url,
    log,
    hold: (p) => {
      heldPath = p;
    },
    release: () => {
      heldPath = null;
      for (const w of waiters.splice(0)) w();
    },
    parked: () => waiters.length,
  };
  opened.push({
    close: async () => {
      be.release();
      const closing = app.close();
      app.server.closeAllConnections();
      await closing;
    },
  });
  return be;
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

/** Send a query and return its body plus the backend log lines it caused. */
async function run(gw: Gw, be: Backend | Backend[], query: string, headers: Record<string, string> = {}) {
  const bes = Array.isArray(be) ? be : [be];
  const marks = bes.map((b) => b.log.length);
  const body = await q(gw, query, headers);
  const calls = bes.map((b, i) => b.log.slice(marks[i]));
  return { body, calls: calls.length === 1 ? calls[0]! : calls.flat(), perBackend: calls, total: totalOf(body) };
}

async function until(pred: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for: ${label}`);
    await sleep(5);
  }
}

const totalOf = (b: Body) => b.extensions?.downstreamCalls?.total as number;
const codes = (b: Body) => (b.errors ?? []).map((e) => e.extensions?.code);
const sampleReviewIds = (b: Body, bookId = 'a1-b1'): string[] => {
  for (const e of b.data?.authors?.edges ?? []) {
    for (const bk of e.node.books ?? []) if (bk.id === bookId) return bk.reviews.map((r: { id: string }) => r.id);
  }
  throw new Error(`book ${bookId} not in SAMPLE`);
};
const bookReviewIds = (b: Body): string[] => (b.data?.book?.reviews ?? []).map((r: { id: string }) => r.id);

async function setup(extra: Partial<GatewayOptions> = {}) {
  const be = await backend();
  const gw = gateway({ restBaseUrl: be.url, downstreamCacheTtlMs: TTL, ...extra } as GatewayOptions);
  return { be, gw };
}

async function write(gw: Gw, be: Backend | Backend[]) {
  const r = await run(gw, be, WRITE, AUTH);
  expect(r.body.errors).toBeUndefined();
  expect(r.calls).toEqual(['POST /reviews']);
  const id = r.body.data?.addReview?.id as string;
  expect(typeof id).toBe('string');
  return id;
}

describe('EB1/EB2: write-then-read costs 1 call, then warm', () => {
  it('SAMPLE 3, repeat 0, WRITE 1, SAMPLE 1 (by-book only), then 0', async () => {
    const { be, gw } = await setup();
    const s1 = await run(gw, be, SAMPLE);
    expect(s1.calls.length).toBe(3);
    expect(s1.total).toBe(3);
    const s2 = await run(gw, be, SAMPLE);
    expect(s2.calls).toEqual([]);
    expect(s2.total).toBe(0);
    const id = await write(gw, be);

    const s3 = await run(gw, be, SAMPLE);
    expect(s3.body.errors).toBeUndefined();
    expect(s3.calls).toEqual([BY_BOOK]);
    expect(s3.total).toBe(1);
    expect(sampleReviewIds(s3.body)).toContain(id);

    const fresh = gateway({ restBaseUrl: be.url });
    const f = await q(fresh, SAMPLE);
    expect(s3.body.data).toEqual(f.data);

    // EB2
    const s4 = await run(gw, be, SAMPLE);
    expect(s4.calls).toEqual([]);
    expect(s4.total).toBe(0);
    expect(s4.body.data).toEqual(s3.body.data);
  });
});

describe('EB3: unaffected detail reads stay warm', () => {
  it('author and book detail cost 0 after WRITE; book reviews cost 1 by-book and list the new review', async () => {
    const { be, gw } = await setup();
    const A = '{ author(id: "a1") { id name } }';
    const B = '{ book(id: "a1-b1") { id title } }';
    const BR = '{ book(id: "a1-b1") { id reviews { id } } }';
    expect((await run(gw, be, A)).calls.length).toBe(1);
    expect((await run(gw, be, B)).calls.length).toBe(1);
    const br0 = await run(gw, be, BR);
    expect(br0.calls).toEqual([BY_BOOK]); // book body already warm
    const id = await write(gw, be);
    const a = await run(gw, be, A);
    expect(a.calls).toEqual([]);
    expect(a.total).toBe(0);
    expect(a.body.data.author.id).toBe('a1');
    const b = await run(gw, be, B);
    expect(b.calls).toEqual([]);
    expect(b.total).toBe(0);
    const br = await run(gw, be, BR);
    expect(br.calls).toEqual([BY_BOOK]);
    expect(br.total).toBe(1);
    expect(bookReviewIds(br.body)).toContain(id);
  });
});

describe('EB4: steady mix', () => {
  it('4 x (WRITE, SAMPLE, SAMPLE) costs 1,0,1,0,1,0,1,0 = 4 by-book calls', async () => {
    const { be, gw } = await setup();
    expect((await run(gw, be, SAMPLE)).calls.length).toBe(3);
    const perRead: number[] = [];
    const ids: string[] = [];
    const allCalls: string[] = [];
    for (let i = 0; i < 4; i++) {
      ids.push(await write(gw, be));
      for (let k = 0; k < 2; k++) {
        const s = await run(gw, be, SAMPLE);
        perRead.push(s.calls.length);
        expect(s.total).toBe(s.calls.length);
        allCalls.push(...s.calls);
        expect(sampleReviewIds(s.body)).toEqual(expect.arrayContaining(ids));
      }
    }
    expect(perRead).toEqual([1, 0, 1, 0, 1, 0, 1, 0]);
    expect(allCalls).toEqual([BY_BOOK, BY_BOOK, BY_BOOK, BY_BOOK]);
  });
});

describe('EB5: a backend-rejected write for an unknown book keeps the other books\' reviews (row 185)', () => {
  it('NOT_FOUND after 1 POST, next SAMPLE costs 0 calls', async () => {
    const { be, gw } = await setup();
    expect((await run(gw, be, SAMPLE)).calls.length).toBe(3);
    const w = await run(gw, be, 'mutation { addReview(bookId: "nope-b9", rating: 5, body: "x") { id } }', AUTH);
    expect(codes(w.body)).toContain('NOT_FOUND');
    expect(w.calls).toEqual(['POST /reviews']);
    const s = await run(gw, be, SAMPLE);
    expect(s.calls).toEqual([]);
    expect(s.total).toBe(0);
  });
});

describe('EB6: a gateway-rejected write clears nothing (control)', () => {
  it.each([
    ['no authorization', WRITE, {}, 'UNAUTHENTICATED'],
    ['read-only scope', WRITE, { authorization: 'Bearer user:u7:read' }, 'FORBIDDEN'],
    ['bad rating', 'mutation { addReview(bookId: "a1-b1", rating: 9, body: "x") { id } }', AUTH, 'BAD_ARGUMENT'],
  ] as const)('%s: 0 calls, next SAMPLE 0 calls', async (_n, mut, headers, code) => {
    const { be, gw } = await setup();
    expect((await run(gw, be, SAMPLE)).calls.length).toBe(3);
    const w = await run(gw, be, mut, { ...headers });
    expect(codes(w.body)).toContain(code);
    expect(w.calls).toEqual([]);
    const s = await run(gw, be, SAMPLE);
    expect(s.calls).toEqual([]);
    expect(s.total).toBe(0);
  });
});

describe('EB7: split estate', () => {
  it('reviews on origin R: post-write SAMPLE is 1 by-book on R, 0 on M', async () => {
    const M = await backend();
    const R = await backend();
    const gw = gateway({ restBaseUrl: M.url, restBaseUrls: { reviews: R.url }, downstreamCacheTtlMs: TTL } as GatewayOptions);
    const s1 = await run(gw, [M, R], SAMPLE);
    expect(s1.body.errors).toBeUndefined();
    expect(s1.perBackend[0]!.length).toBe(2);
    expect(s1.perBackend[1]).toEqual([BY_BOOK]);
    expect((await run(gw, [M, R], SAMPLE)).calls).toEqual([]);
    const w = await run(gw, [M, R], WRITE, AUTH);
    expect(w.body.errors).toBeUndefined();
    expect(w.perBackend).toEqual([[], ['POST /reviews']]);
    const s = await run(gw, [M, R], SAMPLE);
    expect(s.perBackend).toEqual([[], [BY_BOOK]]);
    expect(s.total).toBe(1);
    expect(sampleReviewIds(s.body)).toContain(w.body.data.addReview.id);
  });
});

function client(url: string, cache: DownstreamCache): RestClient {
  return new RestClient(url, 5000, undefined, {}, undefined, undefined, undefined, cache);
}

describe('EB8/EB9: RestClient level', () => {
  it('EB8: an undeclared write route clears everything', async () => {
    const be = await backend();
    const cache = new DownstreamCache(TTL);
    const a = client(be.url, cache);
    await a.get('/authors', { offset: 0, limit: 2 });
    expect(a.stats.total).toBe(1);
    const b = client(be.url, cache);
    await b.get('/authors', { offset: 0, limit: 2 });
    expect(b.stats.total).toBe(0);
    const c = client(be.url, cache);
    await c.post('/__stats/reset', {}, (x: unknown) => x);
    const mark = be.log.length;
    const d = client(be.url, cache);
    await d.get('/authors', { offset: 0, limit: 2 });
    expect(d.stats.total).toBe(1);
    expect(be.log.slice(mark)).toEqual(['GET /authors']);
  });

  it('EB9: POST /reviews keeps /authors warm and refetches /reviews/by-book', async () => {
    const be = await backend();
    const cache = new DownstreamCache(TTL);
    const a = client(be.url, cache);
    await a.get('/authors', { offset: 0, limit: 2 });
    await a.get('/reviews/by-book', { bookIds: 'a1-b1' });
    expect(a.stats.total).toBe(2);
    const warm = client(be.url, cache);
    await warm.get('/authors', { offset: 0, limit: 2 });
    await warm.get('/reviews/by-book', { bookIds: 'a1-b1' });
    expect(warm.stats.total).toBe(0);
    const w = client(be.url, cache);
    const posted = (await w.post('/reviews', { bookId: 'a1-b1', rating: 4, body: 'ok', reviewer: 'u1' }, (x: unknown) => x)) as any;
    const mark = be.log.length;
    const n = client(be.url, cache);
    await n.get('/authors', { offset: 0, limit: 2 });
    expect(n.stats.total).toBe(0);
    const rb = await n.get('/reviews/by-book', { bookIds: 'a1-b1' });
    expect(n.stats.total).toBe(1);
    expect(be.log.slice(mark)).toEqual([BY_BOOK]);
    const postedId = posted?.id ?? posted?.review?.id;
    expect(typeof postedId).toBe('string');
    expect(JSON.stringify(rb)).toContain(postedId);
  });
});

describe('EB10: a fill in flight across a write is dropped only for a route the write clears', () => {
  it('held GET /reviews/by-book released after the write: a later read refetches and lists the review', async () => {
    const { be, gw } = await setup();
    const R = '{ book(id: "a1-b1") { id reviews { id } } }';
    be.hold('/reviews/by-book');
    const A = q(gw, R);
    await until(() => be.parked() === 1 && be.log.includes('GET /books/by-ids'), 'by-book parked and /books/by-ids sent');
    const id = await write(gw, be);
    be.release();
    await A;
    const later = await run(gw, be, R);
    expect(later.calls).toContain(BY_BOOK);
    expect(bookReviewIds(later.body)).toContain(id);
  });

  it('held GET /authors released after the write: stored, a later read costs 0 calls', async () => {
    const { be, gw } = await setup();
    const R = '{ authors(first: 2) { edges { node { id name } } } }';
    be.hold('/authors');
    const A = q(gw, R);
    await until(() => be.parked() === 1, '/authors parked');
    await write(gw, be);
    be.release();
    const a = await A;
    expect(a.errors).toBeUndefined();
    const later = await run(gw, be, R);
    expect(later.calls).toEqual([]);
    expect(later.total).toBe(0);
  });
});

describe('EB11: the writer reads its own write', () => {
  it('addReview { book { reviews } } costs POST + by-ids + by-book and lists its own id', async () => {
    const { be, gw } = await setup();
    const BR = '{ book(id: "a1-b1") { id reviews { id } } }';
    expect((await run(gw, be, BR)).calls.length).toBe(2);
    const w = await run(gw, be, 'mutation { addReview(bookId: "a1-b1", rating: 4, body: "ok") { id book { reviews { id } } } }', AUTH);
    expect(w.body.errors).toBeUndefined();
    expect([...w.calls].sort()).toEqual(['GET /books/by-ids', BY_BOOK, 'POST /reviews'].sort());
    expect(w.calls[0]).toBe('POST /reviews');
    expect(w.total).toBe(3);
    const ids = w.body.data.addReview.book.reviews.map((r: { id: string }) => r.id);
    expect(ids).toContain(w.body.data.addReview.id);
  });
});

describe('EB12: other modes unchanged (controls)', () => {
  it('no TTL: SAMPLE after WRITE costs 3', async () => {
    const be = await backend();
    const gw = gateway({ restBaseUrl: be.url });
    expect((await run(gw, be, SAMPLE)).calls.length).toBe(3);
    await write(gw, be);
    const s = await run(gw, be, SAMPLE);
    expect(s.calls.length).toBe(3);
    expect(s.total).toBe(3);
  });

  it('NAIVE + TTL: SAMPLE after WRITE costs 21', async () => {
    const { be, gw } = await setup({ loaderOptions: NAIVE });
    expect((await run(gw, be, SAMPLE)).calls.length).toBe(21);
    await write(gw, be);
    const s = await run(gw, be, SAMPLE);
    expect(s.calls.length).toBe(21);
    expect(s.total).toBe(21);
  });

  it('coalesceInFlight + TTL: EB1 holds (1 call after a write)', async () => {
    const { be, gw } = await setup({ coalesceInFlight: true });
    expect((await run(gw, be, SAMPLE)).calls.length).toBe(3);
    expect((await run(gw, be, SAMPLE)).calls).toEqual([]);
    const id = await write(gw, be);
    const s = await run(gw, be, SAMPLE);
    expect(s.calls).toEqual([BY_BOOK]);
    expect(s.total).toBe(1);
    expect(sampleReviewIds(s.body)).toContain(id);
  });

  it('coalesceInFlight + TTL: a GET sent after a write settles never joins one sent before it', async () => {
    const { be, gw } = await setup({ coalesceInFlight: true });
    const R = '{ book(id: "a1-b1") { id reviews { id } } }';
    be.hold('/reviews/by-book');
    const A = q(gw, R);
    await until(() => be.parked() === 1 && be.log.includes('GET /books/by-ids'), 'A by-book parked and /books/by-ids sent');
    const id = await write(gw, be);
    const byBookBefore = be.log.filter((l) => l === BY_BOOK).length;
    const B = q(gw, R);
    await until(() => be.log.filter((l) => l === BY_BOOK).length === byBookBefore + 1, 'B sent its own by-book GET');
    be.release();
    const [, b] = await Promise.all([A, B]);
    expect(bookReviewIds(b)).toContain(id);
  });
});

describe('EB13: README', () => {
  const section = (start: RegExp, end: RegExp) => {
    const i = README.search(start);
    expect(i).toBeGreaterThanOrEqual(0);
    const rest = README.slice(i);
    const j = rest.slice(1).search(end);
    return j < 0 ? rest : rest.slice(0, j + 1);
  };

  it('options-table row names addReview / POST /reviews clearing only /reviews/by-book, any other write clears all', () => {
    const row = README.split('\n').find((l) => l.startsWith('| `downstreamCacheTtlMs`'));
    expect(row).toBeDefined();
    expect(row!).not.toMatch(/every (sent )?write/i);
    expect(row!).toContain('addReview');
    expect(row!).toContain('POST /reviews');
    expect(row!).toMatch(/only[^|]*\/reviews\/by-book/);
    expect(row!).toMatch(/any other write[^|]*clears[^|]*all/i);
  });

  // The spec calls it the §7 paragraph; in this README it sits at the end of
  // §6, so it is located by its bold lead-in, not by section number.
  it('§6 map and the "Where DataLoader lives" paragraph no longer say every write clears', () => {
    const s6 = section(/^## 6\b/m, /^## /m);
    expect(s6).not.toMatch(/every\s+write[\s\S]{0,80}clears/i);
    const dl = README.split('\n').find((l) => l.startsWith('**Where DataLoader lives'));
    expect(dl).toBeDefined();
    expect(dl!).not.toMatch(/every\s+write[\s\S]{0,80}clears/i);
    expect(dl!).toMatch(/only[^.]*\/reviews\/by-book/);
    expect(dl!).toMatch(/any other write[^.;]*clears[^.;]*all/i);
    expect(s6).toMatch(/\/reviews\/by-book|POST \/reviews|addReview/);
  });

  it('§8 lists this file and counts match', () => {
    expect(README).toMatch(/- \*\*[^*]+\*\* \(`test_iter124_behavior\.test\.ts`\)/);
    const badge = README.match(/tests-(\d+)%20passing/);
    const line = README.match(/(\d+) tests across (\d+) files/);
    expect(badge).not.toBeNull();
    expect(line).not.toBeNull();
    expect(badge![1]).toBe(line![1]);
    expect(Number(line![2])).toBeGreaterThanOrEqual(93);
  });
});
