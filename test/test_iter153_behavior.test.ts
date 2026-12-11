import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, NAIVE, type GatewayOptions } from '../src/lib';
import { RestClient, DownstreamCache } from '../src/gateway/datasources/rest-client';
import { BENCHMARK_QUERY } from '../benchmark/benchmark';

/**
 * iter-153: a review write stops discarding unrelated in-flight TTL fills
 * (PRODUCT row 191). With `downstreamCacheTtlMs` on, an `addReview`
 * (`POST /reviews`) drops only the in-flight fills of the routes it clears
 * (`/reviews/by-book`, `/reviews/by-ids`); an `/authors` or
 * `/books/by-author` fill in flight across the write is stored. An
 * undeclared write still drops every in-flight fill, and a GET sent after a
 * write still never joins a fill sent before it.
 *
 * Black-box: each case boots its own bundled backend (latency 0) with an
 * `onRequest` log of `METHOD /path` (query stripped, `/__*` and `/health*`
 * excluded) and an `onSend` hold gate for one GET path. Ordering waits on the
 * gate's parked count (H2: no wall-clock assertion).
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(resolve(root, 'README.md'), 'utf8');
const REST_CLIENT_SRC = readFileSync(resolve(root, 'src/gateway/datasources/rest-client.ts'), 'utf8');
const ITER124_SRC = readFileSync(resolve(root, 'test/test_iter124_behavior.test.ts'), 'utf8');

const TTL = 600000;
const WRITE = 'mutation { addReview(bookId: "a1-b1", rating: 5, body: "x") { id } }';
const AUTH = { authorization: 'Bearer user:u7:write' };
const R = '{ authors(first: 2) { edges { node { id name } } } }';
const D = '{ authors(first: 5) { edges { node { id books { id title } } } } }';
const BOOK_REVIEWS = '{ book(id: "a1-b1") { id reviews { id } } }';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const pathOf = (u: string) => new URL(u, 'http://x').pathname;

type Body = { data?: any; errors?: Array<{ message: string; extensions?: Record<string, any> }>; extensions?: any };
type Gw = ReturnType<typeof createGateway>;

type Backend = {
  url: string;
  log: string[];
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
    if (p.startsWith('/__') || p.startsWith('/health')) return;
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

async function setup(extra: Partial<GatewayOptions> = {}) {
  const be = await backend();
  const gw = gateway({ restBaseUrl: be.url, downstreamCacheTtlMs: TTL, ...extra } as GatewayOptions);
  return { be, gw };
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

/** Send one awaited request; return its body and the backend calls it caused. */
async function run(gw: Gw, be: Backend, query: string, headers: Record<string, string> = {}) {
  const mark = be.log.length;
  const body = await q(gw, query, headers);
  return { body, calls: be.log.slice(mark), total: body.extensions?.downstreamCalls?.total as number | undefined };
}

async function until(pred: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for: ${label}`);
    await sleep(5);
  }
}

async function write(gw: Gw, be: Backend): Promise<string> {
  const r = await run(gw, be, WRITE, AUTH);
  expect(r.body.errors).toBeUndefined();
  expect(r.calls).toEqual(['POST /reviews']);
  const id = r.body.data?.addReview?.id as string;
  expect(typeof id).toBe('string');
  return id;
}

function client(url: string, cache: DownstreamCache): RestClient {
  return new RestClient(url, 5000, undefined, {}, undefined, undefined, undefined, cache);
}

describe('EB1: a held /authors fill survives a review write', () => {
  it('released after the write, an identical read costs 0 calls and returns the same data', async () => {
    const { be, gw } = await setup();
    be.hold('/authors');
    const A = q(gw, R);
    await until(() => be.parked() === 1, '/authors parked');
    await write(gw, be);
    be.release();
    const first = await A;
    expect(first.errors).toBeUndefined();
    expect(first.data?.authors?.edges?.length).toBe(2);
    const later = await run(gw, be, R);
    expect(later.body.errors).toBeUndefined();
    expect(later.calls).toEqual([]);
    expect(later.total).toBe(0);
    expect(later.body.data).toEqual(first.data);
  });
});

describe('EB2: a held /books/by-author fill survives a review write', () => {
  it('released after the write, an identical dashboard read costs 0 calls; book detail control is 0 too', async () => {
    const { be, gw } = await setup();
    be.hold('/books/by-author');
    const A = q(gw, D);
    await until(() => be.parked() === 1, '/books/by-author parked');
    await write(gw, be);
    be.release();
    const first = await A;
    expect(first.errors).toBeUndefined();
    const later = await run(gw, be, D);
    expect(later.body.errors).toBeUndefined();
    expect(later.calls).toEqual([]);
    expect(later.total).toBe(0);
    expect(later.body.data).toEqual(first.data);
    const book = await run(gw, be, '{ book(id: "a1-b1") { id title } }');
    expect(book.body.errors).toBeUndefined();
    expect(book.calls).toEqual([]);
    expect(book.body.data?.book?.title).toBe("Ada's Volume 1");
  });
});

describe('EB3: control -- a held /reviews/by-book fill is still not stored', () => {
  it('the read after the write refetches by-book only and lists the written review', async () => {
    const { be, gw } = await setup();
    be.hold('/reviews/by-book');
    const A = q(gw, BOOK_REVIEWS);
    await until(() => be.parked() === 1 && be.log.includes('GET /books/by-ids'), 'by-book parked and /books/by-ids sent');
    const id = await write(gw, be);
    be.release();
    const first = await A;
    expect(first.errors).toBeUndefined();
    const later = await run(gw, be, BOOK_REVIEWS);
    expect(later.body.errors).toBeUndefined();
    expect(later.calls).toEqual(['GET /reviews/by-book']);
    expect((later.body.data?.book?.reviews ?? []).map((r: { id: string }) => r.id)).toContain(id);
  });
});

describe('EB4: control -- a held /reviews/by-ids fill is still not stored', () => {
  it('the read after the write refetches /reviews/by-ids', async () => {
    const { be, gw } = await setup();
    const RV = '{ review(id: "a1-b1-r1") { id } }';
    be.hold('/reviews/by-ids');
    const A = q(gw, RV);
    await until(() => be.parked() === 1, '/reviews/by-ids parked');
    await write(gw, be);
    be.release();
    const first = await A;
    expect(first.errors).toBeUndefined();
    expect(first.data?.review?.id).toBe('a1-b1-r1');
    const later = await run(gw, be, RV);
    expect(later.body.errors).toBeUndefined();
    expect(later.calls).toEqual(['GET /reviews/by-ids']);
  });
});

describe('EB5: RestClient level -- declared write keeps an in-flight /authors fill, undeclared drops it', () => {
  async function scenario(route: string): Promise<{ total: number; aRows: unknown }> {
    const be = await backend();
    const cache = new DownstreamCache(TTL);
    const a = client(be.url, cache);
    be.hold('/authors');
    const A = a.get('/authors', { offset: 0, limit: 2 });
    await until(() => be.parked() === 1, '/authors parked');
    const b = client(be.url, cache);
    await b.post(route, { bookId: 'a1-b1', rating: 5, body: 'y', reviewer: 'u7' }, (x: unknown) => x).catch(() => undefined);
    be.release();
    const aRows = await A;
    expect(a.stats.total).toBe(1);
    const d = client(be.url, cache);
    await d.get('/authors', { offset: 0, limit: 2 });
    return { total: d.stats.total, aRows };
  }

  it('(a) POST /reviews (declared): a fresh client\'s identical GET costs 0', async () => {
    const { total, aRows } = await scenario('/reviews');
    expect(aRows).toBeTruthy();
    expect(total).toBe(0);
  });

  it('(b) POST /__stats/reset (undeclared): a fresh client\'s identical GET costs 1 (control)', async () => {
    const { total } = await scenario('/__stats/reset');
    expect(total).toBe(1);
  });
});

describe('EB6: join rule unchanged -- a post-write GET never joins a pre-write fill', () => {
  it('R2 sent after the write sends its own GET /authors (2 in total)', async () => {
    const { be, gw } = await setup();
    be.hold('/authors');
    const R1 = q(gw, R);
    await until(() => be.parked() === 1, 'R1 /authors parked');
    await write(gw, be);
    const R2 = q(gw, R);
    await until(() => be.parked() === 2, 'R2 /authors parked separately');
    be.release();
    const [b1, b2] = await Promise.all([R1, R2]);
    expect(b1.errors).toBeUndefined();
    expect(b2.errors).toBeUndefined();
    expect(be.log.filter((l) => l === 'GET /authors').length).toBe(2);
  });
});

describe('EB7: counts with no write in flight are unchanged (controls)', () => {
  it('TTL on: sample 3 cold, 0 warm, 1 (by-book) after a write, then 0', async () => {
    const { be, gw } = await setup();
    expect((await run(gw, be, BENCHMARK_QUERY)).calls.length).toBe(3);
    expect((await run(gw, be, BENCHMARK_QUERY)).calls).toEqual([]);
    await write(gw, be);
    const after = await run(gw, be, BENCHMARK_QUERY);
    expect(after.body.errors).toBeUndefined();
    expect(after.calls).toEqual(['GET /reviews/by-book']);
    expect((await run(gw, be, BENCHMARK_QUERY)).calls).toEqual([]);
  });

  it('no TTL: sample 3 before and after a write', async () => {
    const be = await backend();
    const gw = gateway({ restBaseUrl: be.url });
    expect((await run(gw, be, BENCHMARK_QUERY)).calls.length).toBe(3);
    await write(gw, be);
    expect((await run(gw, be, BENCHMARK_QUERY)).calls.length).toBe(3);
  });

  it('fresh NAIVE + TTL gateway: sample costs 21 after one write', async () => {
    const { be, gw } = await setup({ loaderOptions: NAIVE });
    await write(gw, be);
    const s = await run(gw, be, BENCHMARK_QUERY);
    expect(s.body.errors).toBeUndefined();
    expect(s.calls.length).toBe(21);
  });
});

describe('EB8: test_iter124 EB10 case 2 re-pinned honestly', () => {
  const lines = ITER124_SRC.split('\n');
  const one = (pred: (l: string) => boolean, label: string): number => {
    const idx = lines.map((l, i) => (pred(l) ? i : -1)).filter((i) => i >= 0);
    expect(idx, label).toHaveLength(1);
    return idx[0]!;
  };

  it('case 2 expects 0 calls later and its titles no longer say "not stored" / "never stored"', () => {
    const d = one((l) => l.startsWith("describe('EB10"), 'EB10 describe');
    expect(lines[d]!).not.toMatch(/never stored|not stored/);
    const c2 = one((l) => /^\s+it\('held GET \/authors/.test(l), 'EB10 /authors case');
    expect(lines[c2]!).not.toMatch(/never stored|not stored/);
    const rest = lines.slice(c2 + 1);
    const end = rest.findIndex((l) => /^\s+it\(|^describe\(/.test(l));
    const body = (end < 0 ? rest : rest.slice(0, end)).join('\n');
    expect(body).toContain('expect(later.calls).toEqual([]);');
    expect(body).toContain('expect(later.total).toBe(0);');
  });
});

describe('EB9: docs', () => {
  const lineStartingWith = (prefix: string): string => {
    const hits = README.split('\n').filter((l) => l.startsWith(prefix));
    expect(hits, prefix).toHaveLength(1);
    return hits[0]!;
  };
  const sentences = (s: string) => s.split(/(?<=\.)\s+/);

  it('§8 route-scoped bullet: no "never stored"; an in-flight sentence says only cleared routes drop', () => {
    const bullet = lineStartingWith('- **Route-scoped write invalidation**');
    expect(bullet).not.toContain('a fill in flight across a write is never stored');
    const s = sentences(bullet).filter((x) => x.includes('in flight across a write'));
    expect(s.length).toBeGreaterThanOrEqual(1);
    expect(s.some((x) => x.includes('clears'))).toBe(true);
    for (const x of s) if (x.includes('/reviews/by-book')) expect(x).toContain('bookId');
  });

  it('downstreamCacheTtlMs row says author and book GETs in flight across an addReview are still stored', () => {
    const row = lineStartingWith('| `downstreamCacheTtlMs`');
    expect(row).toContain('in flight');
    expect(row).toMatch(/author and book[^.;|]*in flight across an `?addReview`?[^.;|]*stored/);
  });

  it('§8 bullet for test_iter153 exists and counts match', () => {
    const hits = README.split('\n').filter((l) => /^- \*\*[^*]+\*\* \(`test_iter153_behavior\.test\.ts`\)/.test(l));
    expect(hits).toHaveLength(1);
    for (const x of sentences(hits[0]!)) if (x.includes('/reviews/by-book')) expect(x).toContain('bookId');
    const badge = README.match(/tests-(\d+)%20passing/);
    const line = README.match(/(\d+) tests across (\d+) files/);
    expect(badge).not.toBeNull();
    expect(line).not.toBeNull();
    expect(badge![1]).toBe(line![1]);
    expect(Number(line![1])).toBeGreaterThan(3075);
    expect(Number(line![2])).toBeGreaterThanOrEqual(117);
  });

  it('rest-client.ts no longer claims the "conservative guard"', () => {
    expect(REST_CLIENT_SRC).not.toContain('dropping all of them is the conservative guard');
  });
});
