import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, type GatewayOptions, type DownstreamCallEvent } from '../src/lib';

/**
 * iter-151: nothing runs after `close()` resolves (PRODUCT row 188).
 * An async `authenticate` verdict that settles after the 5 s drain cap
 * released `close()` must send 0 downstream calls (no `addReview` write, no
 * read) and answer `data: null` with `CLIENT_CLOSED_REQUEST`. A verdict that
 * settles inside the drain still executes as before.
 *
 * Black-box: every live case boots its OWN bundled Fastify backend on port 0
 * and drives `createGateway` through `gw.fetch` POST. Calls are the backend
 * `GET /__stats` `total` delta, cross-checked against `onDownstreamCall`
 * events. The ~5.6 s cases run concurrently in one `beforeAll`, each on its
 * own backend and gateway. Ordering is asserted via monotonic sequence
 * stamps; the only duration checks are generous structural bounds (the 5 s
 * cap vs a 300 ms verdict), never exact milliseconds. No fake timers.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readme = readFileSync(resolve(root, 'README.md'), 'utf8');

type Auth = NonNullable<GatewayOptions['authenticate']>;
type Gw = ReturnType<typeof createGateway>;
type Body = { data?: any; errors?: Array<{ message: string; extensions?: Record<string, any> }>; extensions?: any };
type Reply = { status: number; text: string; json: Body | undefined; contentType: string | null };

const V = { userId: 'u7', scopes: ['write'] };
const write = (body: string) => `mutation { addReview(bookId: "a1-b1", rating: 5, body: "${body}") { reviewer } }`;
const WRITE = write('x');
const READ = '{ authors(first: 2) { edges { node { id books { id } } } } }';
const REVIEWS = '{ book(id: "a1-b1") { reviews { body } } }';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const asyncAuth = (d: number): Auth => (async () => {
  await sleep(d);
  return { ...V, scopes: [...V.scopes] };
}) as unknown as Auth;
const syncAuth: Auth = (() => ({ ...V, scopes: [...V.scopes] })) as unknown as Auth;

async function post(gw: Gw, query: string, onResponse?: () => void): Promise<Reply> {
  const res = await gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ query }),
    }),
  );
  onResponse?.();
  const text = await res.text();
  let json: Body | undefined;
  try {
    json = JSON.parse(text) as Body;
  } catch {
    json = undefined;
  }
  return { status: res.status, text, json, contentType: res.headers.get('content-type') };
}

let unhandled = 0;
const onUnhandled = (): void => {
  unhandled++;
};

type Backend = { url: string; app: FastifyInstance; total: () => Promise<number>; stop: () => Promise<void> };
const backends: Backend[] = [];

async function startBackend(): Promise<Backend> {
  const app: FastifyInstance = buildBackend({ latencyMs: 0 }).app;
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  const total = async () => ((await (await fetch(`${url}/__stats`)).json()) as { total: number }).total;
  const stop = async () => {
    const closing = app.close();
    app.server.closeAllConnections();
    await closing;
  };
  const b = { url, app, total, stop };
  backends.push(b);
  return b;
}

/** Result of one "request, then close() ~20 ms later" run. */
type CloseRun = {
  reply: Reply;
  backend: Backend;
  /** downstream calls (stats delta) observed when close() resolved */
  callsAtClose: number;
  /** hook events observed when close() resolved */
  eventsAtClose: number;
  /** total downstream calls after the reply settled (+ settle) */
  callsTotal: number;
  eventsTotal: number;
  routes: string[];
  /** monotonic sequence: which settled first */
  order: Array<'close' | 'reply'>;
  /** ms from close() call to close() resolving */
  closeMs: number;
};

async function closeRun(query: string, authenticate: Auth): Promise<CloseRun> {
  const backend = await startBackend();
  const events: DownstreamCallEvent[] = [];
  const gw = createGateway({ restBaseUrl: backend.url, authenticate, onDownstreamCall: (e) => void events.push(e) });
  const before = await backend.total();
  const order: Array<'close' | 'reply'> = [];
  // 'reply' is stamped when gw.fetch resolves its Response (the request settled).
  const replyP = post(gw, query, () => order.push('reply'));
  await sleep(20);
  const c0 = performance.now();
  let eventsAtClose = -1;
  const closeP = gw.close().then(() => {
    eventsAtClose = events.length;
    order.push('close');
  });
  await closeP;
  const closeMs = performance.now() - c0;
  const callsAtClose = (await backend.total()) - before;
  const reply = await replyP;
  await closeP;
  await sleep(60);
  const callsTotal = (await backend.total()) - before;
  return {
    reply,
    backend,
    callsAtClose,
    eventsAtClose,
    callsTotal,
    eventsTotal: events.length,
    routes: events.map((e) => e.route),
    order,
    closeMs,
  };
}

function expectClosedRequest(r: Reply): void {
  expect(r.status, r.text.slice(0, 300)).toBe(200);
  expect(r.json, `JSON body (got: ${r.text.slice(0, 200)})`).toBeDefined();
  const b = r.json!;
  expect(b.data ?? null, JSON.stringify(b).slice(0, 300)).toBeNull();
  expect(Array.isArray(b.errors) && b.errors.length > 0, `errors present: ${JSON.stringify(b).slice(0, 300)}`).toBe(true);
  for (const e of b.errors!) expect(e.extensions?.code, JSON.stringify(e)).toBe('CLIENT_CLOSED_REQUEST');
}

let eb1: CloseRun;
let eb2: CloseRun;
let eb2Read: Reply;
let eb3: CloseRun;
let eb4: CloseRun;
let eb5: CloseRun;
let unhandledDuringSlow = 0;

beforeAll(async () => {
  process.on('unhandledRejection', onUnhandled);
  const u0 = unhandled;
  [eb1, eb2, eb3, eb4, eb5] = await Promise.all([
    closeRun(WRITE, asyncAuth(5600)),
    closeRun(write('late-x'), asyncAuth(5600)),
    closeRun(READ, asyncAuth(5600)),
    closeRun(WRITE, asyncAuth(300)),
    closeRun(READ, asyncAuth(300)),
  ]);
  // EB2: read the stored reviews through a second, freshly created gateway on the same backend.
  const gw2 = createGateway({ restBaseUrl: eb2.backend.url });
  try {
    eb2Read = await post(gw2, REVIEWS);
  } finally {
    await gw2.close();
  }
  await sleep(10);
  unhandledDuringSlow = unhandled - u0;
}, 30_000);

afterAll(async () => {
  process.off('unhandledRejection', onUnhandled);
  await Promise.all(backends.map((b) => b.stop()));
});

// ------------------------------------------------------------------ EB1 ----

describe('EB1: WRITE whose verdict settles after the 5 s cap sends nothing after close()', () => {
  it('close() resolves with 0 calls sent so far', () => {
    expect(eb1.callsAtClose).toBe(0);
    expect(eb1.eventsAtClose).toBe(0);
  });
  it('the late reply is 200, data null, every error CLIENT_CLOSED_REQUEST', () => {
    expectClosedRequest(eb1.reply);
  });
  it('0 downstream calls and 0 onDownstreamCall events after close() resolved (no POST /reviews)', () => {
    expect(eb1.callsTotal - eb1.callsAtClose).toBe(0);
    expect(eb1.callsTotal).toBe(0);
    expect(eb1.eventsTotal).toBe(0);
    expect(eb1.routes).not.toContain('/reviews');
  });
  it('no addReview data is returned', () => {
    expect(eb1.reply.json?.data?.addReview).toBeUndefined();
  });
});

// ------------------------------------------------------------------ EB2 ----

describe('EB2: the late write never reaches the backend', () => {
  it('the late-x write itself answered CLIENT_CLOSED_REQUEST at 0 calls', () => {
    expectClosedRequest(eb2.reply);
    expect(eb2.callsTotal).toBe(0);
    expect(eb2.eventsTotal).toBe(0);
  });
  it('a fresh gateway on the same backend lists the reviews of a1-b1 without "late-x"', () => {
    expect(eb2Read.status, eb2Read.text.slice(0, 300)).toBe(200);
    expect(eb2Read.json?.errors, JSON.stringify(eb2Read.json)).toBeUndefined();
    const reviews = eb2Read.json?.data?.book?.reviews;
    expect(Array.isArray(reviews), eb2Read.text.slice(0, 300)).toBe(true);
    expect(eb2Read.text).not.toContain('late-x');
    for (const r of reviews as Array<{ body: string }>) expect(r.body).not.toBe('late-x');
  });
});

// ------------------------------------------------------------------ EB3 ----

describe('EB3: READ whose verdict settles after the 5 s cap sends nothing after close()', () => {
  it('the late reply is 200, data null, every error CLIENT_CLOSED_REQUEST', () => {
    expectClosedRequest(eb3.reply);
    expect(eb3.reply.json?.data?.authors).toBeUndefined();
  });
  it('0 downstream calls and 0 hook events, at close() and after it', () => {
    expect(eb3.callsAtClose).toBe(0);
    expect(eb3.eventsAtClose).toBe(0);
    expect(eb3.callsTotal - eb3.callsAtClose).toBe(0);
    expect(eb3.eventsTotal).toBe(0);
  });
});

// ------------------------------------------------------------------ EB4 ----

describe('EB4 (control): WRITE whose verdict settles inside the drain still writes', () => {
  it('close() resolves only after the reply settled, well under the 5 s cap', () => {
    expect(eb4.order).toEqual(['reply', 'close']);
    expect(eb4.closeMs).toBeLessThan(4500);
  });
  it('the reply is 200 with data.addReview.reviewer, no errors, at exactly 1 call (POST /reviews)', () => {
    expect(eb4.reply.status, eb4.reply.text.slice(0, 300)).toBe(200);
    expect(eb4.reply.json?.errors, JSON.stringify(eb4.reply.json)).toBeUndefined();
    expect(typeof eb4.reply.json?.data?.addReview?.reviewer).toBe('string');
    expect(eb4.callsTotal).toBe(1);
    expect(eb4.eventsTotal).toBe(1);
    expect(eb4.routes).toEqual(['/reviews']);
  });
  it('the call was sent before close() resolved', () => {
    expect(eb4.callsAtClose).toBe(1);
    expect(eb4.eventsAtClose).toBe(1);
  });
});

// ------------------------------------------------------------------ EB5 ----

describe('EB5 (control): READ whose verdict settles inside the drain still reads', () => {
  it('200 with 2 author edges, no errors, exactly 2 calls, all before close() resolved', () => {
    expect(eb5.reply.status, eb5.reply.text.slice(0, 300)).toBe(200);
    expect(eb5.reply.json?.errors, JSON.stringify(eb5.reply.json)).toBeUndefined();
    expect(eb5.reply.json?.data?.authors?.edges).toHaveLength(2);
    expect(eb5.callsTotal).toBe(2);
    expect(eb5.eventsTotal).toBe(2);
    expect(eb5.callsAtClose).toBe(2);
    expect(eb5.eventsAtClose).toBe(2);
    expect(eb5.order).toEqual(['reply', 'close']);
  });
});

// ------------------------------------------------------------------ EB6 ----

describe('EB6 (control): a sync authenticate still writes before any close()', () => {
  it('WRITE → 200 with data.addReview.reviewer at 1 call', async () => {
    const backend = await startBackend();
    const events: DownstreamCallEvent[] = [];
    const gw = createGateway({ restBaseUrl: backend.url, authenticate: syncAuth, onDownstreamCall: (e) => void events.push(e) });
    try {
      const before = await backend.total();
      const r = await post(gw, WRITE);
      await sleep(25);
      expect(r.status, r.text.slice(0, 300)).toBe(200);
      expect(r.json?.errors, JSON.stringify(r.json)).toBeUndefined();
      expect(typeof r.json?.data?.addReview?.reviewer).toBe('string');
      expect((await backend.total()) - before).toBe(1);
      expect(events.map((e) => e.route)).toEqual(['/reviews']);
    } finally {
      await gw.close();
    }
  });
});

// ------------------------------------------------------------------ EB7 ----

describe('EB7 (control): a fetch after close() resolved still answers a bare 503 at 0 calls', () => {
  it('503, empty body, 0 calls, 0 hook events', async () => {
    const backend = await startBackend();
    const events: DownstreamCallEvent[] = [];
    const gw = createGateway({ restBaseUrl: backend.url, authenticate: syncAuth, onDownstreamCall: (e) => void events.push(e) });
    await gw.close();
    const before = await backend.total();
    const r = await post(gw, WRITE);
    await sleep(25);
    expect(r.status).toBe(503);
    expect(r.text).toBe('');
    expect((await backend.total()) - before).toBe(0);
    expect(events).toHaveLength(0);
  });
});

// ------------------------------------------------------------------ EB8 ----

describe('EB8 (control): in EB1/EB3 close() is released by the 5 s cap, not held by the verdict', () => {
  it('close() resolves before the late reply settles', () => {
    expect(eb1.order).toEqual(['close', 'reply']);
    expect(eb2.order).toEqual(['close', 'reply']);
    expect(eb3.order).toEqual(['close', 'reply']);
  });
  it('close() waited for the drain (>= 4.5 s), i.e. it was the cap that released it', () => {
    expect(eb1.closeMs).toBeGreaterThanOrEqual(4500);
    expect(eb3.closeMs).toBeGreaterThanOrEqual(4500);
  });
  it('no unhandledRejection fired during the close() runs', () => {
    expect(unhandledDuringSlow).toBe(0);
  });
});

// ----------------------------------------------------------------- docs ----

function lineStartingWith(prefix: string): string {
  const lines = readme.split('\n').filter((l) => l.startsWith(prefix));
  expect(lines, `README lines starting with ${prefix}`).toHaveLength(1);
  return lines[0]!;
}

describe('README documents the post-close() contract', () => {
  it('the Shutdown paragraph says a verdict settling after close() resolved sends no downstream call and answers CLIENT_CLOSED_REQUEST', () => {
    const p = lineStartingWith('`close()` is idempotent:');
    expect(p).toMatch(/after (`close\(\)` resolves|that point)[^.]*sends no downstream call/);
    expect(p).toContain('CLIENT_CLOSED_REQUEST');
    expect(p).toContain('addReview');
  });
  it('the authenticate options row says the same next to the never-settling verdict sentence', () => {
    const row = lineStartingWith('| `authenticate` |');
    const i = row.indexOf('a never-settling verdict holds `close()`');
    expect(i).toBeGreaterThan(-1);
    const tail = row.slice(i);
    expect(tail).toMatch(/settles after `close\(\)` resolved sends no downstream call/);
    expect(tail).toContain('CLIENT_CLOSED_REQUEST');
  });
  it('§8 lists this file', () => {
    const bullets = readme.split('\n').filter((l) => l.startsWith('- **') && l.includes('`test_iter151_behavior.test.ts`'));
    expect(bullets).toHaveLength(1);
    expect(bullets[0]).toContain('CLIENT_CLOSED_REQUEST');
  });
});
