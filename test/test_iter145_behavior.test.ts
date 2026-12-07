import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildBackend, createGateway, type GatewayOptions } from '../src/lib';

/**
 * iter-145: pin the cost gate's variable-document skip and the execute-time
 * cost boundary (PRODUCT row 182).
 *
 * The static validation rule cannot see variable values, so a document that
 * uses variables is priced at execute time with the runtime values. A query
 * whose runtime cost equals `maxComplexity` is admitted (strict `>`); one past
 * it is refused, at 0 downstream calls, with the runtime cost in the message.
 *
 * Black-box: every case boots its own bundled `buildBackend` whose
 * `onRequest` hook logs each request path (excluding `/health*` and `/__*`).
 * Calls are read after a >=300 ms settle, and `onDownstreamCall` events must
 * agree. No subprocess, no wall-clock assertion (H2), no sha or line pin (H1).
 */

const V = 'query Q($n: Int) { author(id: "a1") { books(first: $n) { id reviews(first: $n) { id } } } }';
const L1 = '{ author(id: "a1") { books(first: 1) { id reviews(first: 1) { id } } } }';
const L3 = '{ author(id: "a1") { books(first: 3) { id reviews(first: 3) { id } } } }';

const ADMITTED_DATA = { author: { books: [{ id: 'a1-b1', reviews: [{ id: 'a1-b1-r1' }] }] } };
const ADMITTED_PATHS = ['/authors/by-ids', '/books/by-author', '/reviews/by-book'];
const SETTLE_MS = 300;

type GqlError = { message: string; extensions?: Record<string, unknown> };
type Body = { data?: unknown; errors?: GqlError[]; extensions?: Record<string, unknown> };
type Gw = ReturnType<typeof createGateway>;
type Setup = { log: string[]; events: string[]; gw: Gw };
type Run = { status: number; body: Body; calls: string[]; events: string[] };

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

async function setup(maxComplexity: number): Promise<Setup> {
  const app: FastifyInstance = buildBackend({ latencyMs: 0 }).app;
  const log: string[] = [];
  app.addHook('onRequest', async (req) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (p.startsWith('/health') || p.startsWith('/__')) return;
    log.push(p);
  });
  const url = (await app.listen({ port: 0, host: '127.0.0.1' })).replace(/\/$/, '');
  opened.push({
    close: async () => {
      const closing = app.close();
      app.server.closeAllConnections();
      await closing;
    },
  });
  const events: string[] = [];
  const gw = createGateway({
    restBaseUrl: url,
    maxComplexity,
    onDownstreamCall: (e: { route: string }) => {
      events.push(e.route);
    },
  } as GatewayOptions);
  opened.push({ close: () => gw.close() });
  return { log, events, gw };
}

async function run(s: Setup, query: string, variables?: Record<string, unknown>): Promise<Run> {
  const mark = s.log.length;
  const emark = s.events.length;
  const res = await s.gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(variables ? { query, variables } : { query }),
    }),
  );
  const status = res.status;
  const body = (await res.json()) as Body;
  await sleep(SETTLE_MS);
  return { status, body, calls: s.log.slice(mark), events: s.events.slice(emark) };
}

function expectAdmitted(r: Run): void {
  expect(r.status).toBe(200);
  expect(r.body.errors).toBeUndefined();
  expect(r.body.data).toEqual(ADMITTED_DATA);
  expect(r.body.extensions?.queryComplexity).toEqual({ cost: 5, depth: 4 });
  expect([...r.calls].sort()).toEqual(ADMITTED_PATHS);
  expect([...r.events].sort()).toEqual(ADMITTED_PATHS);
}

function expectRefused(r: Run, cost: number, max: number): void {
  expect(r.status).toBe(200);
  expect(r.body.errors).toHaveLength(1);
  const err = r.body.errors?.[0];
  expect(err?.message).toBe(`Query is too complex: cost ${cost} exceeds the maximum of ${max}.`);
  expect(err?.extensions).toEqual({ code: 'QUERY_TOO_COMPLEX', cost, maxComplexity: max });
  expect(r.body.data ?? null).toBeNull();
  expect(r.body.extensions?.queryComplexity).toBeUndefined();
  expect(r.calls).toEqual([]);
  expect(r.events).toEqual([]);
}

describe('iter-145 EB1: a variable document at exactly the limit is admitted', () => {
  it('V {n:1} at maxComplexity 5 is admitted at cost 5/depth 4 with 3 backend calls', async () => {
    const s = await setup(5);
    expectAdmitted(await run(s, V, { n: 1 }));
  });
});

describe('iter-145 EB2: a variable document over the limit is refused with its runtime cost', () => {
  it('V {n:3} at maxComplexity 5 is refused with cost 17 (not the static 37) at 0 calls', async () => {
    const s = await setup(5);
    expectRefused(await run(s, V, { n: 3 }), 17, 5);
  });
});

describe('iter-145 EB3: an omitted variable falls back to the default list size', () => {
  it('V with no variables at maxComplexity 5 is refused with cost 37 at 0 calls', async () => {
    const s = await setup(5);
    expectRefused(await run(s, V), 37, 5);
  });
});

describe('iter-145 EB4: one past the limit is refused', () => {
  it('V {n:1} at maxComplexity 4 is refused with cost 5 at max 4, 0 calls', async () => {
    const s = await setup(4);
    expectRefused(await run(s, V, { n: 1 }), 5, 4);
  });
});

describe('iter-145 EB5: literal twins on the static path', () => {
  it('L1 at maxComplexity 5 is admitted exactly like EB1', async () => {
    const s = await setup(5);
    expectAdmitted(await run(s, L1));
  });

  it('L3 at maxComplexity 5 is refused with cost 17 at 0 calls', async () => {
    const s = await setup(5);
    expectRefused(await run(s, L3), 17, 5);
  });
});

describe('iter-145 EB6: verdicts are per request on one gateway', () => {
  it('n=3, n=1, n=3, n=1 on one gateway: refused, admitted, refused, admitted; deltas 0, 3, 0, 3', async () => {
    const s = await setup(5);
    const r1 = await run(s, V, { n: 3 });
    expectRefused(r1, 17, 5);
    const r2 = await run(s, V, { n: 1 });
    expectAdmitted(r2);
    const r3 = await run(s, V, { n: 3 });
    expectRefused(r3, 17, 5);
    const r4 = await run(s, V, { n: 1 });
    expectAdmitted(r4);
    expect([r1, r2, r3, r4].map((r) => r.calls.length)).toEqual([0, 3, 0, 3]);
    expect(s.log).toHaveLength(6);
    expect(s.events).toHaveLength(6);
  });
});
