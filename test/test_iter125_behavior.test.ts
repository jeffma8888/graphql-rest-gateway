import { describe, it, expect, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, NAIVE, type GatewayOptions, type DownstreamCallEvent } from '../src/lib';
import * as cli from '../src/cli';
import { BENCHMARK_QUERY } from '../benchmark/benchmark';

/**
 * iter-125: opt-in per-caller `rateLimit: { windowMs, max }` (PRODUCT row 160).
 * A fixed window per verified `userId` (one shared anonymous bucket); an
 * over-limit GraphQL edge request gets HTTP 429 + `retry-after` + typed
 * `RATE_LIMITED` before parse, at 0 downstream calls.
 *
 * Black-box: every case boots its own bundled `buildBackend` on 127.0.0.1
 * port 0 with an `onRequest` hook logging `METHOD path` (excluding `/health`
 * and `/__stats*`), and drives `createGateway` through `gw.fetch`. Window time
 * is controlled with `vi.useFakeTimers({ toFake: ['Date'] })` +
 * `vi.setSystemTime` (only `Date` is faked). No wall-clock bound (H2), no sha
 * or line-number pin (H1).
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(resolve(root, 'README.md'), 'utf8');

const SAMPLE = BENCHMARK_QUERY;
const CHEAP = '{ __typename }';
const WRITE = 'mutation { addReview(bookId: "a1-b1", rating: 5, body: "Rate limited read") { id } }';
const REVIEWS_OF_B1 = '{ book(id: "a1-b1") { reviews { id } } }';
const U7 = { authorization: 'Bearer user:u7:read' };
const U8 = { authorization: 'Bearer user:u8:read' };
const T0 = new Date('2030-01-01T00:00:00.000Z').getTime();

type Body = { data?: any; errors?: Array<{ message: string; extensions?: Record<string, any> }>; extensions?: any };
type Gw = ReturnType<typeof createGateway>;
type Reply = { status: number; headers: Headers; text: string; json: any; calls: number; events: number };
type Backend = { url: string; log: string[] };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Long sequential loops yield every 10 requests so this file never pins a core
 * while time-sensitive files of the parallel suite run (load hygiene, no oracle). */
const pace = (i: number) => (i % 10 === 9 ? sleep(2) : Promise.resolve());
const pathOf = (u: string) => new URL(u, 'http://x').pathname;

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

type Env = { be: Backend; gw: Gw; events: DownstreamCallEvent[] };

async function env(opts: Omit<GatewayOptions, 'restBaseUrl'> = {}, be?: Backend): Promise<Env> {
  const b = be ?? (await backend());
  const events: DownstreamCallEvent[] = [];
  const gw = createGateway({ restBaseUrl: b.url, onDownstreamCall: (e) => void events.push(e), ...opts });
  opened.push({ close: () => gw.close() });
  return { be: b, gw, events };
}

async function send(e: Env, req: Request): Promise<Reply> {
  const mark = e.be.log.length;
  const ev = e.events.length;
  const res = await e.gw.fetch(req);
  const text = await res.text();
  let json: any = undefined;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, headers: res.headers, text, json, calls: e.be.log.length - mark, events: e.events.length - ev };
}

function postReq(body: unknown, headers: Record<string, string> = {}, path = '/graphql'): Request {
  return new Request(`http://gateway.local${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const post = (e: Env, query: string, headers: Record<string, string> = {}) => send(e, postReq({ query }, headers));
const get = (e: Env, query: string, headers: Record<string, string> = {}) =>
  send(e, new Request(`http://gateway.local/graphql?query=${encodeURIComponent(query)}`, { headers: { accept: 'application/json', ...headers } }));

function expectAdmittedSample(r: Reply, label = 'admitted SAMPLE') {
  expect(r.status, `${label}: status`).toBe(200);
  expect(r.json?.errors, `${label}: errors`).toBeUndefined();
  expect(r.json?.data?.authors?.edges?.length, `${label}: data`).toBe(5);
  expect(r.calls, `${label}: downstream calls`).toBe(3);
  expect(r.headers.get('retry-after'), `${label}: retry-after`).toBeNull();
}

function expectLimited(r: Reply, label = 'limited') {
  expect(r.status, `${label}: status`).toBe(429);
  expect(r.calls, `${label}: downstream calls`).toBe(0);
  expect(r.json?.errors?.[0]?.extensions?.code, `${label}: code`).toBe('RATE_LIMITED');
}

function fakeDate(at: number) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at);
}

// ---------------------------------------------------------------- EB1 ----

describe('EB1: off by default, byte-identical', () => {
  it('without rateLimit, 100 sequential SAMPLE requests from one caller are all 200 at 300 calls, no retry-after', async () => {
    const e = await env();
    let calls = 0;
    for (let i = 0; i < 100; i++) {
      await pace(i);
      const r = await post(e, SAMPLE, U7);
      expect(r.status).toBe(200);
      expect(r.json?.data?.authors?.edges?.length).toBe(5);
      expect(r.headers.get('retry-after')).toBeNull();
      calls += r.calls;
    }
    expect(calls).toBe(300);
  });

  it('rateLimit: undefined behaves the same (100 x 200, 300 calls) and bodies are byte-identical to a gateway without the key', async () => {
    const be = await backend();
    const plain = await env({}, be);
    const undef = await env({ rateLimit: undefined }, be);
    let calls = 0;
    for (let i = 0; i < 100; i++) {
      await pace(i);
      const r = await post(undef, SAMPLE, U7);
      expect(r.status).toBe(200);
      expect(r.headers.get('retry-after')).toBeNull();
      calls += r.calls;
    }
    expect(calls).toBe(300);
    const a = await post(plain, SAMPLE, U7);
    const b = await post(undef, SAMPLE, U7);
    expect(b.text).toBe(a.text);
    expect(b.calls).toBe(a.calls);
  });

  it('under the limit, a rateLimit gateway answers the same body bytes as one without it', async () => {
    const be = await backend();
    const plain = await env({}, be);
    const limited = await env({ rateLimit: { windowMs: 60000, max: 10 } }, be);
    const a = await post(plain, SAMPLE, U7);
    const b = await post(limited, SAMPLE, U7);
    expectAdmittedSample(b);
    expect(b.text).toBe(a.text);
  });
});

// ---------------------------------------------------------------- EB2 ----

describe('EB2: limit enforced at 0 calls', () => {
  it('max 3: requests 1-3 are 200 at 3 calls each, request 4 is 429 RATE_LIMITED at 0 calls and 0 hook events', async () => {
    const e = await env({ rateLimit: { windowMs: 60000, max: 3 } });
    for (let i = 1; i <= 3; i++) {
      const r = await post(e, SAMPLE, U7);
      expectAdmittedSample(r, `request ${i}`);
      expect(r.events).toBe(3);
    }
    const r4 = await post(e, SAMPLE, U7);
    await sleep(25);
    expectLimited(r4, 'request 4');
    expect(r4.events).toBe(0);
    expect(r4.headers.get('content-type') ?? '').toMatch(/^application\/json/);
    expect(Object.keys(r4.json)).toEqual(['errors']);
    expect(r4.json.errors).toHaveLength(1);
    const err = r4.json.errors[0];
    expect(typeof err.message).toBe('string');
    expect(err.extensions.code).toBe('RATE_LIMITED');
    expect(Number.isInteger(err.extensions.retryAfterMs)).toBe(true);
    expect(err.extensions.retryAfterMs).toBeGreaterThanOrEqual(1);
  });

  it('SAMPLE stays at 3 calls (21 under NAIVE) with rateLimit set and under the limit', async () => {
    const be = await backend();
    const batched = await env({ rateLimit: { windowMs: 60000, max: 5 } }, be);
    const naive = await env({ rateLimit: { windowMs: 60000, max: 5 }, loaderOptions: NAIVE }, be);
    const a = await post(batched, SAMPLE, U7);
    const b = await post(naive, SAMPLE, U7);
    expect(a.calls).toBe(3);
    expect(b.calls).toBe(21);
    expect(b.json.data).toEqual(a.json.data);
  });
});

// ---------------------------------------------------------------- EB3 ----

describe('EB3: Retry-After', () => {
  it('windowMs 10000, max 1: at t0+2500 retry-after 8 / retryAfterMs 7500; at t0+9999 retry-after 1 / retryAfterMs 1', async () => {
    const e = await env({ rateLimit: { windowMs: 10000, max: 1 } });
    fakeDate(T0);
    expectAdmittedSample(await post(e, SAMPLE, U7), 't0');
    vi.setSystemTime(T0 + 2500);
    const r1 = await post(e, SAMPLE, U7);
    expectLimited(r1, 't0+2500');
    expect(r1.headers.get('retry-after')).toBe('8');
    expect(r1.json.errors[0].extensions.retryAfterMs).toBe(7500);
    vi.setSystemTime(T0 + 9999);
    const r2 = await post(e, SAMPLE, U7);
    expectLimited(r2, 't0+9999');
    expect(r2.headers.get('retry-after')).toBe('1');
    expect(r2.json.errors[0].extensions.retryAfterMs).toBe(1);
  });

  it('retry-after rounds up: 1 ms into a 10000 ms window gives 10 / 9999', async () => {
    const e = await env({ rateLimit: { windowMs: 10000, max: 1 } });
    fakeDate(T0);
    expect((await post(e, CHEAP, U7)).status).toBe(200);
    vi.setSystemTime(T0 + 1);
    const r = await post(e, CHEAP, U7);
    expectLimited(r);
    expect(r.headers.get('retry-after')).toBe('10');
    expect(r.json.errors[0].extensions.retryAfterMs).toBe(9999);
  });
});

// ------------------------------------------------------------ EB4 + EB5 ----

describe('EB4/EB5: window resets; refused requests do not consume', () => {
  it('windowMs 1000, max 2: 2 admitted, 429 at t0+999, admitted at t0+1000 (3 calls), 1 more, then 429', async () => {
    const e = await env({ rateLimit: { windowMs: 1000, max: 2 } });
    fakeDate(T0);
    expectAdmittedSample(await post(e, SAMPLE, U7), '1st');
    expectAdmittedSample(await post(e, SAMPLE, U7), '2nd');
    vi.setSystemTime(T0 + 999);
    expectLimited(await post(e, SAMPLE, U7), 't0+999');
    vi.setSystemTime(T0 + 1000);
    expectAdmittedSample(await post(e, SAMPLE, U7), 't0+1000');
    vi.setSystemTime(T0 + 1500);
    expectAdmittedSample(await post(e, SAMPLE, U7), 't0+1500');
    vi.setSystemTime(T0 + 1999);
    const r = await post(e, SAMPLE, U7);
    expectLimited(r, 't0+1999');
    // the new window started at t0+1000, so 1 ms is left
    expect(r.json.errors[0].extensions.retryAfterMs).toBe(1);
  });

  it('50 refused requests inside the window do not delay the reset: the first request at t0+1000 is admitted', async () => {
    const e = await env({ rateLimit: { windowMs: 1000, max: 2 } });
    fakeDate(T0);
    expectAdmittedSample(await post(e, SAMPLE, U7), '1st');
    expectAdmittedSample(await post(e, SAMPLE, U7), '2nd');
    let refusedCalls = 0;
    for (let i = 0; i < 50; i++) {
      vi.setSystemTime(T0 + 500 + i * 10);
      const r = await post(e, SAMPLE, U7);
      expect(r.status).toBe(429);
      refusedCalls += r.calls;
    }
    expect(refusedCalls).toBe(0);
    vi.setSystemTime(T0 + 1000);
    expectAdmittedSample(await post(e, SAMPLE, U7), 't0+1000');
  });
});

// ---------------------------------------------------------------- EB6 ----

describe('EB6: per-caller buckets', () => {
  it('after u7 is refused, u8 still gets 2 admitted requests before its own 429', async () => {
    const e = await env({ rateLimit: { windowMs: 60000, max: 2 } });
    expectAdmittedSample(await post(e, SAMPLE, U7));
    expectAdmittedSample(await post(e, SAMPLE, U7));
    expectLimited(await post(e, SAMPLE, U7), 'u7 3rd');
    expectAdmittedSample(await post(e, SAMPLE, U8), 'u8 1st');
    expectAdmittedSample(await post(e, SAMPLE, U8), 'u8 2nd');
    expectLimited(await post(e, SAMPLE, U8), 'u8 3rd');
    expectLimited(await post(e, SAMPLE, U7), 'u7 still');
  });

  it('scopes do not split a bucket: user:u7:read and user:u7:read,write,pii share it', async () => {
    const e = await env({ rateLimit: { windowMs: 60000, max: 2 } });
    expect((await post(e, CHEAP, { authorization: 'Bearer user:u7:read' })).status).toBe(200);
    expect((await post(e, CHEAP, { authorization: 'Bearer user:u7:read,write,pii' })).status).toBe(200);
    expectLimited(await post(e, CHEAP, { authorization: 'Bearer user:u7:read' }), 'read token');
    expectLimited(await post(e, CHEAP, { authorization: 'Bearer user:u7:read,write,pii' }), 'pii token');
  });
});

// ---------------------------------------------------------------- EB7 ----

describe('EB7: anonymous callers share one bucket', () => {
  it('no header + Bearer garbage are admitted, a 3rd anonymous request (either form) is 429', async () => {
    const e = await env({ rateLimit: { windowMs: 60000, max: 2 } });
    expectAdmittedSample(await post(e, SAMPLE), 'no header');
    expectAdmittedSample(await post(e, SAMPLE, { authorization: 'Bearer garbage' }), 'garbage');
    expectLimited(await post(e, SAMPLE), 'no header 3rd');
    expectLimited(await post(e, SAMPLE, { authorization: 'Bearer garbage' }), 'garbage 3rd');
  });

  it('the anonymous bucket is distinct from user id "anonymous"', async () => {
    const e = await env({ rateLimit: { windowMs: 60000, max: 2 } });
    expect((await post(e, CHEAP)).status).toBe(200);
    expect((await post(e, CHEAP, { authorization: 'Bearer garbage' })).status).toBe(200);
    expectLimited(await post(e, CHEAP), 'anon spent');
    const ua = { authorization: 'Bearer user:anonymous:read' };
    expectAdmittedSample(await post(e, SAMPLE, ua), 'user:anonymous 1st');
    expectAdmittedSample(await post(e, SAMPLE, ua), 'user:anonymous 2nd');
    expectLimited(await post(e, SAMPLE, ua), 'user:anonymous 3rd');
  });
});

// ---------------------------------------------------------------- EB8 ----

describe('EB8: identity follows authenticate', () => {
  function verifier() {
    const calls: string[] = [];
    const fn: NonNullable<GatewayOptions['authenticate']> = (req) => {
      const k = req.headers.get('x-api-key') ?? '';
      calls.push(k);
      if (k === 'nul') return null;
      if (k === 'boom') throw new Error('verifier exploded');
      return { userId: k === 'k1' ? 'svc-1' : 'svc-2', scopes: ['read'] };
    };
    return { fn, calls };
  }

  it('max 1: k1 admitted then refused, k2 still admitted once', async () => {
    const v = verifier();
    const e = await env({ rateLimit: { windowMs: 60000, max: 1 }, authenticate: v.fn });
    expectAdmittedSample(await post(e, SAMPLE, { 'x-api-key': 'k1' }), 'k1 1st');
    expectLimited(await post(e, SAMPLE, { 'x-api-key': 'k1' }), 'k1 2nd');
    expectAdmittedSample(await post(e, SAMPLE, { 'x-api-key': 'k2' }), 'k2 1st');
    expectLimited(await post(e, SAMPLE, { 'x-api-key': 'k2' }), 'k2 2nd');
  });

  it('a verifier returning null or throwing counts as anonymous (one shared bucket)', async () => {
    const v = verifier();
    const e = await env({ rateLimit: { windowMs: 60000, max: 1 }, authenticate: v.fn });
    expectAdmittedSample(await post(e, SAMPLE, { 'x-api-key': 'nul' }), 'null 1st');
    expectLimited(await post(e, SAMPLE, { 'x-api-key': 'boom' }), 'throw after null');
    expectLimited(await post(e, SAMPLE, { 'x-api-key': 'nul' }), 'null 2nd');
    // a verified caller is unaffected by the spent anonymous bucket
    expectAdmittedSample(await post(e, SAMPLE, { 'x-api-key': 'k1' }), 'k1');
  });

  it('a throwing verifier is anonymous first, then null shares its spent bucket', async () => {
    const v = verifier();
    const e = await env({ rateLimit: { windowMs: 60000, max: 1 }, authenticate: v.fn });
    const r = await post(e, SAMPLE, { 'x-api-key': 'boom' });
    expectAdmittedSample(r, 'throw 1st');
    expect(r.text).not.toContain('verifier exploded');
    expectLimited(await post(e, SAMPLE, { 'x-api-key': 'nul' }), 'null after throw');
  });

  it('with rateLimit set, the verifier runs exactly once per request: admitted, syntax error, validation error, 429, 3-op batch', async () => {
    const v = verifier();
    const e = await env({ rateLimit: { windowMs: 60000, max: 4 }, authenticate: v.fn, maxBatchSize: 5 });
    const k1 = { 'x-api-key': 'k1' };
    const steps: Array<[string, () => Promise<Reply>, number]> = [
      ['admitted', () => post(e, CHEAP, k1), 200],
      ['syntax', () => post(e, '{', k1), 400],
      ['validation', () => post(e, '{ nope }', k1), 400],
      ['batch', () => send(e, postReq([{ query: CHEAP }, { query: CHEAP }, { query: CHEAP }], k1)), 200],
      ['429', () => post(e, CHEAP, k1), 429],
      ['429 batch', () => send(e, postReq([{ query: CHEAP }, { query: CHEAP }, { query: CHEAP }], k1)), 429],
    ];
    for (const [label, step, status] of steps) {
      const before = v.calls.length;
      const r = await step();
      if (status === 429) expectLimited(r, label);
      else expect(r.status, label).not.toBe(429);
      if (label === 'admitted' || label === 'batch') expect(r.status, label).toBe(200);
      expect(v.calls.length - before, `verifier calls for ${label}`).toBe(1);
    }
  });

  it('without rateLimit, a request refused at parse or validation never calls the verifier', async () => {
    const v = verifier();
    const e = await env({ authenticate: v.fn });
    await post(e, '{', { 'x-api-key': 'k1' });
    await post(e, '{ nope }', { 'x-api-key': 'k1' });
    expect(v.calls).toHaveLength(0);
    expect((await post(e, CHEAP, { 'x-api-key': 'k1' })).status).toBe(200);
    expect(v.calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- EB9 ----

describe('EB9: what counts', () => {
  it('a 3-op batched POST (maxBatchSize 5) uses 1 unit', async () => {
    const e = await env({ rateLimit: { windowMs: 60000, max: 2 }, maxBatchSize: 5 });
    const b = await send(e, postReq([{ query: SAMPLE }, { query: SAMPLE }, { query: SAMPLE }], U7));
    expect(b.status).toBe(200);
    expect(Array.isArray(b.json)).toBe(true);
    expect(b.json).toHaveLength(3);
    expectAdmittedSample(await post(e, SAMPLE, U7), 'after batch');
    expectLimited(await post(e, SAMPLE, U7), '3rd request');
  });

  it('GET queries use 1 unit each', async () => {
    const e = await env({ rateLimit: { windowMs: 60000, max: 2 } });
    expectAdmittedSample(await get(e, SAMPLE, U7), 'GET 1');
    expectAdmittedSample(await get(e, SAMPLE, U7), 'GET 2');
    expectLimited(await get(e, SAMPLE, U7), 'GET 3');
    expectLimited(await post(e, SAMPLE, U7), 'POST after GETs');
  });

  for (const [label, query, opts] of [
    ['syntax error', '{ authors(first: ', {}],
    ['validation error', '{ nope }', {}],
    ['QUERY_TOO_DEEP', SAMPLE, { maxDepth: 2 }],
  ] as Array<[string, string, Partial<GatewayOptions>]>) {
    it(`a request refused for ${label} uses 1 unit (then 1 SAMPLE, then 429)`, async () => {
      const e = await env({ rateLimit: { windowMs: 60000, max: 2 }, ...opts });
      const refused = await post(e, query, U7);
      // refused with its usual error (not a 429), no data, 0 calls
      expect(refused.status).not.toBe(429);
      expect(refused.calls).toBe(0);
      expect(refused.json?.errors?.length).toBeGreaterThan(0);
      expect(refused.json?.errors?.[0]?.extensions?.code).not.toBe('RATE_LIMITED');
      expect(refused.json?.data ?? null).toBeNull();
      if (label === 'QUERY_TOO_DEEP') {
        expect(refused.json.errors[0].extensions.code).toBe('QUERY_TOO_DEEP');
        const ok = await post(e, CHEAP, U7);
        expect(ok.status).toBe(200);
      } else {
        expectAdmittedSample(await post(e, SAMPLE, U7), 'SAMPLE after refusal');
      }
      expectLimited(await post(e, SAMPLE, U7), '3rd request');
    });
  }
});

// --------------------------------------------------------------- EB10 ----

describe('EB10: what never counts or gets refused', () => {
  it('/healthz and /readyz answer 200 with the bucket spent (readyz at 1 probe call)', async () => {
    const e = await env({ rateLimit: { windowMs: 60000, max: 1 } });
    expectAdmittedSample(await post(e, SAMPLE), 'anon');
    expectLimited(await post(e, SAMPLE), 'anon spent');
    for (let i = 0; i < 3; i++) {
      const h = await send(e, new Request('http://gateway.local/healthz'));
      expect(h.status).toBe(200);
      expect(h.calls).toBe(0);
      const r = await send(e, new Request('http://gateway.local/readyz'));
      expect(r.status).toBe(200);
      expect(r.calls).toBe(1);
    }
  });

  it('/healthz and /readyz spend no units', async () => {
    const e = await env({ rateLimit: { windowMs: 60000, max: 1 } });
    for (let i = 0; i < 5; i++) {
      expect((await send(e, new Request('http://gateway.local/healthz'))).status).toBe(200);
      expect((await send(e, new Request('http://gateway.local/readyz'))).status).toBe(200);
    }
    expectAdmittedSample(await post(e, SAMPLE), 'first GraphQL request');
    expectLimited(await post(e, SAMPLE), 'second GraphQL request');
  });

  it('an over-cap body gets its usual 413 REQUEST_TOO_LARGE and spends no unit', async () => {
    const e = await env({ rateLimit: { windowMs: 60000, max: 1 }, maxRequestBytes: 2048 });
    const big = JSON.stringify({ query: CHEAP, variables: { pad: 'x'.repeat(4096) } });
    for (let i = 0; i < 3; i++) {
      const r = await send(e, postReq(big, U7));
      expect(r.status).toBe(413);
      expect(r.json.errors[0].extensions.code).toBe('REQUEST_TOO_LARGE');
      expect(r.calls).toBe(0);
    }
    expectAdmittedSample(await post(e, SAMPLE, U7), 'after 413s');
    expectLimited(await post(e, SAMPLE, U7), 'spent');
    // the body cap still answers first with the bucket spent
    const r = await send(e, postReq(big, U7));
    expect(r.status).toBe(413);
    expect(r.json.errors[0].extensions.code).toBe('REQUEST_TOO_LARGE');
  });

  it('after close() has begun, requests get the usual 503 (not 429), spent bucket or fresh caller', async () => {
    const e = await env({ rateLimit: { windowMs: 60000, max: 1 } });
    expectAdmittedSample(await post(e, SAMPLE, U7), 'u7');
    expectLimited(await post(e, SAMPLE, U7), 'u7 spent');
    const closing = e.gw.close();
    for (const h of [U7, U8, U7]) {
      const r = await post(e, SAMPLE, h);
      expect(r.status).toBe(503);
      expect(r.calls).toBe(0);
    }
    await closing;
  });
});

// --------------------------------------------------------------- EB11 ----

describe('EB11: writes are limited too', () => {
  it('max 1: one addReview is admitted (1 POST), a second is 429 at 0 calls, the backend stores only 1 new review', async () => {
    const e = await env({ rateLimit: { windowMs: 60000, max: 1 } });
    const before = await post(e, REVIEWS_OF_B1, U8);
    const n0 = before.json.data.book.reviews.length;
    const w = { authorization: 'Bearer user:u7:read,write' };
    const w1 = await post(e, WRITE, w);
    expect(w1.status).toBe(200);
    expect(w1.json.errors).toBeUndefined();
    expect(typeof w1.json.data.addReview.id).toBe('string');
    expect(e.be.log.slice(-w1.calls)).toEqual(['POST /reviews']);
    const w2 = await post(e, WRITE, w);
    expectLimited(w2, 'second write');
    const after = await post(e, REVIEWS_OF_B1, { authorization: 'Bearer user:u9:read' });
    expect(after.json.data.book.reviews.length).toBe(n0 + 1);
    expect(e.be.log.filter((l) => l === 'POST /reviews')).toHaveLength(1);
  });
});

// --------------------------------------------------------------- EB12 ----

describe('EB12: bounded memory', () => {
  it('1000 buckets max: u1000 evicts the oldest (u0), so u0 is admitted again while u1 is still refused', async () => {
    const e = await env({ rateLimit: { windowMs: 60000, max: 1 } });
    const as = (id: string) => ({ authorization: `Bearer user:${id}:read` });
    for (let i = 0; i < 1000; i++) {
      await pace(i);
      const r = await post(e, CHEAP, as(`u${i}`));
      if (r.status !== 200) expect(r.status, `u${i} first request`).toBe(200);
    }
    expect((await post(e, CHEAP, as('u1000'))).status).toBe(200);
    // u1 is checked BEFORE u0 returns: u0's fresh bucket is itself a new
    // entry and may in turn evict u1, the next-oldest
    expectLimited(await post(e, CHEAP, as('u1')), 'u1 still tracked');
    expectLimited(await post(e, CHEAP, as('u1000')), 'u1000 tracked');
    const u0 = await post(e, CHEAP, as('u0'));
    expect(u0.status, 'u0 after eviction').toBe(200);
    expect(u0.json.data.__typename).toBe('Query');
    expect(u0.headers.get('retry-after')).toBeNull();
  });
});

// --------------------------------------------------------------- EB13 ----

describe('EB13: per gateway', () => {
  it('two gateways with the same rateLimit do not share buckets', async () => {
    const be = await backend();
    const rl = { windowMs: 60000, max: 1 };
    const a = await env({ rateLimit: rl }, be);
    const b = await env({ rateLimit: rl }, be);
    expectAdmittedSample(await post(a, SAMPLE, U7), 'A');
    expectLimited(await post(a, SAMPLE, U7), 'A spent');
    expectAdmittedSample(await post(b, SAMPLE, U7), 'B');
    expectLimited(await post(b, SAMPLE, U7), 'B spent');
  });
});

// --------------------------------------------------------------- EB14 ----

describe('EB14: validation at createGateway', () => {
  const throwsOf = (extra: Record<string, unknown>, restBaseUrl = 'http://127.0.0.1:9'): unknown => {
    try {
      const gw = createGateway({ restBaseUrl, ...extra } as GatewayOptions);
      void gw.close();
      return undefined;
    } catch (e) {
      return e;
    }
  };

  it('non-object values throw TypeError naming rateLimit, at 0 downstream calls', async () => {
    const be = await backend();
    for (const v of [null, '10/1000', [], true]) {
      const e = throwsOf({ rateLimit: v }, be.url);
      expect(e instanceof TypeError, `rateLimit: ${JSON.stringify(v)}`).toBe(true);
      expect((e as Error).message).toContain('rateLimit');
    }
    await sleep(25);
    expect(be.log).toHaveLength(0);
  });

  it('an unknown inner key throws TypeError naming rateLimit.burst', () => {
    const e = throwsOf({ rateLimit: { windowMs: 1000, max: 1, burst: 2 } });
    expect(e instanceof TypeError).toBe(true);
    expect((e as Error).message).toContain('rateLimit.burst');
  });

  for (const field of ['max', 'windowMs'] as const) {
    it(`a missing or bad ${field} throws RangeError naming rateLimit.${field}`, () => {
      const good = { windowMs: 1000, max: 1 };
      const missing: Record<string, unknown> = { ...good };
      delete missing[field];
      const cases: Array<[string, Record<string, unknown>]> = [['missing', missing]];
      for (const v of [0, -1, 1.5, NaN, Infinity, '10']) cases.push([String(v), { ...good, [field]: v }]);
      for (const [label, rl] of cases) {
        const e = throwsOf({ rateLimit: rl });
        expect(e instanceof RangeError, `${field} ${label}: RangeError`).toBe(true);
        expect((e as Error).message, `${field} ${label}: message`).toContain(`rateLimit.${field}`);
      }
    });
  }

  it('windowMs 2147483648 throws RangeError; 2147483647 is accepted', () => {
    const e = throwsOf({ rateLimit: { windowMs: 2147483648, max: 1 } });
    expect(e instanceof RangeError).toBe(true);
    expect((e as Error).message).toContain('rateLimit.windowMs');
    expect(throwsOf({ rateLimit: { windowMs: 2147483647, max: 1 } })).toBeUndefined();
    expect(throwsOf({ rateLimit: { windowMs: 1, max: 1 } })).toBeUndefined();
  });

  it('a misspelled top-level ratelimit throws the unknown-key TypeError with a did-you-mean naming rateLimit', () => {
    const e = throwsOf({ ratelimit: { windowMs: 1000, max: 1 } });
    expect(e instanceof TypeError).toBe(true);
    const msg = (e as Error).message;
    expect(msg).toContain('ratelimit');
    expect(msg).toContain('rateLimit');
  });
});

// --------------------------------------------------------------- EB15 ----

describe('EB15: library-only, documented', () => {
  type Running = { url: string; close(): Promise<void> };
  type StartFromEnv = (env: Record<string, string | undefined>, log?: (line: string) => void) => Promise<Running>;
  const mod = cli as unknown as { OPTION_ENV: Record<string, string | null>; startFromEnv: StartFromEnv };

  it('OPTION_ENV.rateLimit is null and no value names a RATE_LIMIT variable', () => {
    expect('rateLimit' in mod.OPTION_ENV).toBe(true);
    expect(mod.OPTION_ENV.rateLimit).toBeNull();
    expect(Object.values(mod.OPTION_ENV).filter((v) => typeof v === 'string' && /RATE_LIMIT/.test(v))).toEqual([]);
  });

  it('npm start ignores a RATE_LIMIT env var (5 requests from one caller all admitted)', async () => {
    const lines: string[] = [];
    const running = await mod.startFromEnv({ PORT: '0', RATE_LIMIT: '1' }, (l) => void lines.push(l));
    opened.push({ close: () => running.close() });
    for (let i = 0; i < 5; i++) {
      const res = await fetch(running.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...U7 },
        body: JSON.stringify({ query: CHEAP }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('retry-after')).toBeNull();
      expect(((await res.json()) as Body).data?.__typename).toBe('Query');
    }
    expect(lines.join('\n')).not.toMatch(/RATE_LIMIT/i);
  });

  const tableRow = (key: string) => {
    const at = README.indexOf('**`GatewayOptions`**');
    expect(at).toBeGreaterThan(-1);
    const rest = README.slice(at);
    const end = rest.indexOf('\n\n', rest.indexOf('| --- |'));
    const rows = rest.slice(0, end).split('\n').filter((l) => l.startsWith('| `'));
    return rows.find((l) => l.startsWith(`| \`${key}\` |`));
  };

  it('README GatewayOptions table has a rateLimit row with type, default, key rule, what counts, 429 shape, cap and per-process note', () => {
    const row = tableRow('rateLimit');
    expect(row, 'rateLimit row').toBeDefined();
    const r = row!;
    expect(r).toContain('windowMs');
    expect(r).toContain('max');
    expect(r).toMatch(/no limit/);
    expect(r).toContain('userId');
    expect(r).toMatch(/anonymous/);
    expect(r).toMatch(/batch/);
    expect(r).toContain('429');
    expect(r).toContain('RATE_LIMITED');
    expect(r).toContain('retryAfterMs');
    expect(r.toLowerCase()).toContain('retry-after');
    expect(r).toContain('1000');
    expect(r).toMatch(/replica/);
    expect(r).toMatch(/Library-only/i);
  });

  it('README sentence naming the library-only options names rateLimit, and the authenticate row mentions rateLimit', () => {
    const lines = README.split('\n').filter((l) => /are library-only/.test(l));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      for (const k of ['loaderOptions', 'onDownstreamCall', 'authenticate', 'rateLimit']) expect(l, k).toContain(`\`${k}\``);
    }
    const auth = tableRow('authenticate');
    expect(auth).toBeDefined();
    expect(auth!).toContain('`rateLimit`');
    expect(auth!).toMatch(/before parse/);
  });

  it('README §8 has a bullet naming this test file', () => {
    const s8 = README.slice(README.indexOf('## 8. Testing'), README.indexOf('## 9.'));
    expect(s8.split('\n').some((l) => l.startsWith('- ') && l.includes('`test_iter125_behavior.test.ts`'))).toBe(true);
  });
});
