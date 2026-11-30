import { describe, it, expect } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, NAIVE, type GatewayOptions, type DownstreamCallEvent } from '../src/lib';
import { BENCHMARK_QUERY } from '../benchmark/benchmark';

/**
 * iter-121: read-your-write across requests under `coalesceInFlight`
 * (PRODUCT row 151). A downstream GET started after this gateway sent a write
 * (whatever its outcome) never joins an identical GET already in flight
 * before that write, so a read sent after the caller's own `addReview`
 * settles lists the new review.
 *
 * Black-box: every case builds its OWN bundled `buildBackend` app (writes are
 * per instance) with, before `listen`:
 * - an `onRequest` hook counting hits per `METHOD path`;
 * - an `onSend` hook that holds every `GET /reviews/by-book` reply until the
 *   test opens a gate. `onSend` (not `onRequest`) so the held reply body is
 *   computed BEFORE any later write, which exposes stale data.
 * Ordering waits on hit counts, hook events or the gate (H2: no wall-clock
 * assertion; the short "grace" sleeps can only make a test fail, never pass).
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(resolve(root, 'README.md'), 'utf8');
const SERVER_TS = readFileSync(resolve(root, 'src', 'gateway', 'server.ts'), 'utf8');

const R = '{ book(id: "a1-b1") { reviews { id } } }';
const W = 'mutation { addReview(bookId: "a1-b1", rating: 5, body: "Great read") { id } }';
const W_UNKNOWN = 'mutation { addReview(bookId: "nope-b9", rating: 5, body: "x") { id } }';
const W_BAD = 'mutation { addReview(bookId: "a1-b1", rating: 9, body: "x") { id } }';
const AUTH = { authorization: 'Bearer user:u7:write' };
const BY_BOOK = 'GET /reviews/by-book';
const BY_IDS = 'GET /books/by-ids';
const POST_REVIEWS = 'POST /reviews';
const GRACE = 150;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const pathOf = (u: string) => new URL(u, 'http://x').pathname;

type Body = { data?: any; errors?: Array<{ message: string; extensions?: Record<string, any> }>; extensions?: any };
type Reply = { status: number; body: Body };
type Gw = ReturnType<typeof createGateway>;

type Env = {
  gw: Gw;
  events: DownstreamCallEvent[];
  /** hits per `METHOD path` seen by the backend. */
  count: (key: string) => number;
  totalHits: () => number;
  /** open the by-book hold gate (idempotent; held replies and later ones go through). */
  release: () => void;
  /** number of by-book replies currently parked at the gate. */
  parked: () => number;
};

async function until(pred: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for: ${label}`);
    await sleep(5);
  }
}

async function withEnv<T>(
  opts: Omit<GatewayOptions, 'restBaseUrl' | 'onDownstreamCall'>,
  fn: (env: Env) => Promise<T>,
  hold = true,
): Promise<T> {
  const app: FastifyInstance = buildBackend({}).app;
  const hits: Record<string, number> = {};
  let open = !hold;
  const waiters: Array<() => void> = [];
  app.addHook('onRequest', async (req) => {
    const k = `${req.method} ${pathOf(req.url)}`;
    hits[k] = (hits[k] ?? 0) + 1;
  });
  app.addHook('onSend', async (req, _reply, payload) => {
    if (!open && req.method === 'GET' && pathOf(req.url) === '/reviews/by-book') {
      await new Promise<void>((r) => waiters.push(r));
    }
    return payload;
  });
  const release = () => {
    open = true;
    for (const w of waiters.splice(0)) w();
  };
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  const events: DownstreamCallEvent[] = [];
  const gw = createGateway({ restBaseUrl: url, ...opts, onDownstreamCall: (e) => events.push(e) });
  try {
    return await fn({
      gw,
      events,
      count: (k) => hits[k] ?? 0,
      totalHits: () => Object.values(hits).reduce((s, n) => s + n, 0),
      release,
      parked: () => waiters.length,
    });
  } finally {
    release();
    await gw.close();
    const closing = app.close();
    app.server.closeAllConnections();
    await closing;
  }
}

async function post(gw: Gw, query: string, headers: Record<string, string> = {}): Promise<Reply> {
  const res = await gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ query }),
    }),
  );
  return { status: res.status, body: (await res.json()) as Body };
}

const totalOf = (b: Body) => b.extensions?.downstreamCalls?.total as number;
const codes = (b: Body) => (b.errors ?? []).map((e) => e.extensions?.code);
const reviewIds = (b: Body): string[] => (b.data?.book?.reviews ?? []).map((r: { id: string }) => r.id);
const byIdsEvents = (env: Env, from = 0) => env.events.slice(from).filter((e) => e.route === '/books/by-ids').length;

/**
 * Send A (`R`) and wait until "A is held": exactly 1 by-book GET at the
 * backend, parked at the gate, and the hook has already reported A's
 * `/books/by-ids` call. Returns `{ A }` (never a bare promise, which `await`
 * would unwrap and wait on).
 */
async function holdA(env: Env, byBookBefore = 0, eventsFrom = 0): Promise<{ A: Promise<Reply> }> {
  const A = post(env.gw, R);
  await until(() => env.count(BY_BOOK) === byBookBefore + 1 && env.parked() === 1, 'A by-book GET parked');
  await until(() => byIdsEvents(env, eventsFrom) >= 1, "hook reported A's /books/by-ids");
  expect(env.count(BY_BOOK)).toBe(byBookBefore + 1);
  return { A };
}

async function successfulWrite(env: Env): Promise<string> {
  const before = env.count(POST_REVIEWS);
  const w = await post(env.gw, W, AUTH);
  expect(w.status).toBe(200);
  expect(w.body.errors).toBeUndefined();
  const n = w.body.data?.addReview?.id;
  expect(typeof n).toBe('string');
  expect(env.count(POST_REVIEWS) - before).toBe(1);
  return n as string;
}

/** EB1/EB2/EB3 sequence: A held, W settles, C sent while A still held. */
async function readAfterOwnWrite(opts: Omit<GatewayOptions, 'restBaseUrl' | 'onDownstreamCall'>, expectCutWhileHeld: boolean) {
  return withEnv(opts, async (env) => {
    const { A } = await holdA(env);
    const n = await successfulWrite(env);
    const C = post(env.gw, R);
    if (expectCutWhileHeld) {
      // C sends its own by-book GET before the hold is released.
      await until(() => env.count(BY_BOOK) === 2, 'C sends its own GET /reviews/by-book');
    } else {
      await until(() => env.count(BY_BOOK) >= 2, 'C sends its own GET /reviews/by-book');
    }
    expect(env.count(BY_BOOK)).toBe(2);
    env.release();
    const [a, c] = await Promise.all([A, C]);
    return { a, c, n, byBook: env.count(BY_BOOK) };
  });
}

// ---------------------------------------------------------------- EB1/EB4
describe('iter121 EB1+EB4: coalesceInFlight only, successful write', () => {
  it('C sent after the write settles sends its own by-book GET, lists N, total 2; held A still resolves', async () => {
    const { a, c, n, byBook } = await readAfterOwnWrite({ coalesceInFlight: true }, true);
    expect(byBook).toBe(2);
    expect(c.status).toBe(200);
    expect(c.body.errors).toBeUndefined();
    expect(reviewIds(c.body)).toContain(n);
    expect(totalOf(c.body)).toBe(2);
    // EB4: the held pre-write read is not broken (contents vs N not pinned)
    expect(a.status).toBe(200);
    expect(a.body.errors).toBeUndefined();
    expect(Array.isArray(a.body.data?.book?.reviews)).toBe(true);
  });
});

// ---------------------------------------------------------------- EB2/EB4
describe('iter121 EB2+EB4: both opt-ins, successful write', () => {
  it('coalesceInFlight + downstreamCacheTtlMs: by-book 2, C lists N, total 1; held A still resolves', async () => {
    const { a, c, n, byBook } = await readAfterOwnWrite({ coalesceInFlight: true, downstreamCacheTtlMs: 60_000 }, true);
    expect(byBook).toBe(2);
    expect(c.status).toBe(200);
    expect(c.body.errors).toBeUndefined();
    expect(reviewIds(c.body)).toContain(n);
    // iter124 re-pin 2 -> 1: addReview clears only /reviews/by-book bodies, so A's cached /books/by-ids stays warm.
    expect(totalOf(c.body)).toBe(1);
    expect(a.status).toBe(200);
    expect(a.body.errors).toBeUndefined();
    expect(Array.isArray(a.body.data?.book?.reviews)).toBe(true);
  });
});

// ---------------------------------------------------------------- EB3
describe('iter121 EB3: controls unchanged', () => {
  // iter124 re-pin 2 -> 1 under the TTL cache: addReview clears only /reviews/by-book bodies.
  for (const [label, opts, cost] of [
    ['no options', {}, 2],
    ['downstreamCacheTtlMs only', { downstreamCacheTtlMs: 60_000 }, 1],
  ] as const) {
    it(`${label}: C lists N and costs ${cost}`, async () => {
      const { c, n, byBook } = await readAfterOwnWrite(opts, false);
      expect(byBook).toBe(2);
      expect(c.status).toBe(200);
      expect(c.body.errors).toBeUndefined();
      expect(reviewIds(c.body)).toContain(n);
      expect(totalOf(c.body)).toBe(cost);
    });
  }
});

// ---------------------------------------------------------------- EB5
describe('iter121 EB5: a pre-write join is still allowed', () => {
  it('B sent before the write joins A: 1 by-book GET in total, A total 2, B total 1', async () => {
    await withEnv({ coalesceInFlight: true }, async (env) => {
      const { A } = await holdA(env);
      const B = post(env.gw, R);
      await until(() => env.count(BY_IDS) === 2, "B's own GET /books/by-ids");
      await sleep(GRACE); // lets B reach its reviews hop; a late B can only make this fail
      await successfulWrite(env);
      env.release();
      const [a, b] = await Promise.all([A, B]);
      for (const r of [a, b]) {
        expect(r.status).toBe(200);
        expect(r.body.errors).toBeUndefined();
      }
      expect(env.count(BY_BOOK)).toBe(1);
      expect(totalOf(a.body)).toBe(2);
      expect(totalOf(b.body)).toBe(1);
    });
  });
});

// ---------------------------------------------------------------- EB6
describe('iter121 EB6: coalescing still works after a write', () => {
  it("after W, A' and B' share one by-book GET and both list N (totals 2 and 1)", async () => {
    await withEnv({ coalesceInFlight: true }, async (env) => {
      const n = await successfulWrite(env);
      const by0 = env.count(BY_BOOK);
      const ids0 = env.count(BY_IDS);
      const ev0 = env.events.length;
      const { A } = await holdA(env, by0, ev0);
      const B = post(env.gw, R);
      await until(() => env.count(BY_IDS) === ids0 + 2, "B' own GET /books/by-ids");
      await sleep(GRACE);
      env.release();
      const [a, b] = await Promise.all([A, B]);
      for (const r of [a, b]) {
        expect(r.status).toBe(200);
        expect(r.body.errors).toBeUndefined();
        expect(reviewIds(r.body)).toContain(n);
      }
      expect(env.count(BY_BOOK) - by0).toBe(1);
      expect(totalOf(a.body)).toBe(2);
      expect(totalOf(b.body)).toBe(1);
    });
  });
});

// ---------------------------------------------------------------- EB7
describe('iter121 EB7: a failed sent write also cuts', () => {
  it('NOT_FOUND write after 1 POST, then C sends its own by-book GET and costs 2', async () => {
    await withEnv({ coalesceInFlight: true }, async (env) => {
      const { A } = await holdA(env);
      const w = await post(env.gw, W_UNKNOWN, AUTH);
      expect(codes(w.body)).toContain('NOT_FOUND');
      expect(env.count(POST_REVIEWS)).toBe(1);
      const C = post(env.gw, R);
      await until(() => env.count(BY_BOOK) === 2, 'C sends its own GET /reviews/by-book');
      env.release();
      const [a, c] = await Promise.all([A, C]);
      expect(a.status).toBe(200);
      expect(c.status).toBe(200);
      expect(c.body.errors).toBeUndefined();
      expect(totalOf(c.body)).toBe(2);
      expect(env.count(BY_BOOK)).toBe(2);
    });
  });
});

// ---------------------------------------------------------------- EB8
describe('iter121 EB8: a write refused before sending does not cut', () => {
  it('BAD_ARGUMENT at 0 POSTs, then C still joins A: 1 by-book GET in total, C total 1', async () => {
    await withEnv({ coalesceInFlight: true }, async (env) => {
      const { A } = await holdA(env);
      const w = await post(env.gw, W_BAD, AUTH);
      expect(codes(w.body)).toContain('BAD_ARGUMENT');
      expect(env.count(POST_REVIEWS)).toBe(0);
      const C = post(env.gw, R);
      await until(() => env.count(BY_IDS) === 2, "C's own GET /books/by-ids");
      await sleep(GRACE);
      env.release();
      const [a, c] = await Promise.all([A, C]);
      expect(a.status).toBe(200);
      expect(c.status).toBe(200);
      expect(c.body.errors).toBeUndefined();
      expect(env.count(BY_BOOK)).toBe(1);
      expect(totalOf(c.body)).toBe(1);
    });
  });
});

// ---------------------------------------------------------------- EB9
describe('iter121 EB9: N+1 contract unchanged after a write', () => {
  for (const [label, opts, expected] of [
    ['coalesceInFlight', { coalesceInFlight: true }, 3],
    ['coalesceInFlight + NAIVE', { coalesceInFlight: true, loaderOptions: NAIVE }, 21],
  ] as const) {
    it(`${label}: the nested sample query costs exactly ${expected} after a settled write`, async () => {
      await withEnv(
        opts,
        async (env) => {
          await successfulWrite(env);
          const h0 = env.totalHits();
          const r = await post(env.gw, BENCHMARK_QUERY);
          expect(r.status).toBe(200);
          expect(r.body.errors).toBeUndefined();
          expect(env.totalHits() - h0).toBe(expected);
          expect(totalOf(r.body)).toBe(expected);
        },
        false,
      );
    });
  }
});

// ---------------------------------------------------------------- EB10
/** The `/** … *\/` docblock directly above the first `<member>?:` line, as flat text. */
function docblockAbove(src: string, member: string): string {
  const m = new RegExp('\\n([ \\t]*)' + member + '\\?:').exec(src);
  expect(m, `${member}?: in server.ts`).not.toBeNull();
  const head = src.slice(0, m!.index);
  const end = head.lastIndexOf('*/');
  expect(end).toBeGreaterThan(-1);
  expect(head.slice(end + 2).trim()).toBe('');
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

describe('iter121 EB10: docs say it', () => {
  it('(a) README GatewayOptions row for coalesceInFlight says after a write it never joins, and keeps cache: false', () => {
    const row = README.split('\n').find((l) => l.startsWith('| `coalesceInFlight` |'));
    expect(row, 'coalesceInFlight table row').toBeDefined();
    expect(row!).toMatch(/after a write/i);
    expect(row!).toMatch(/never joins/i);
    expect(row!).toContain('cache: false');
  });

  it('(b) README write-path paragraph states the cross-request rule', () => {
    const paras = README.split(/\n\s*\n/).filter((p) => p.includes('It is never coalesced'));
    expect(paras.length).toBe(1);
    const p = paras[0]!;
    expect(/read sent after (the|a|its) write/i.test(p) || /any later read/i.test(p)).toBe(true);
  });

  it('(c) the coalesceInFlight TSDoc block in src/gateway/server.ts mentions write', () => {
    expect(docblockAbove(SERVER_TS, 'coalesceInFlight')).toMatch(/\bwrite/);
  });

  it('negative control: the paragraph matcher rejects the paragraph without the cross-request sentence', () => {
    const rule = (p: string) => /read sent after (the|a|its) write/i.test(p) || /any later read/i.test(p);
    expect(rule('It is never coalesced: two identical concurrent writes are two POSTs.')).toBe(false);
    expect(rule('so a read sent after the write settles lists it')).toBe(true);
  });
});
