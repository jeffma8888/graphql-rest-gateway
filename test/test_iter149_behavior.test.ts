import { describe, it, expect } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, type GatewayOptions, type DownstreamCallEvent } from '../src/lib';
import { BENCHMARK_QUERY } from '../benchmark/benchmark';

/**
 * iter-149: async edge verifier `createGateway({ authenticate })` (PRODUCT row 143).
 * A verifier may return a Promise or a thenable; the verdict is awaited once per
 * edge HTTP request before anything executes, shared by the rate limiter and the
 * context, and every failure (throw, rejection, malformed resolution, throwing
 * getter) is the anonymous caller.
 *
 * Black-box: every case boots its OWN bundled Fastify backend on port 0 and
 * drives `createGateway` through `gw.fetch` POST. Every call count is a
 * THREE-way oracle: the backend `GET /__stats` delta must equal the
 * `onDownstreamCall` events in the same window and, for a single JSON reply,
 * `extensions.downstreamCalls.total`. No wall-clock bound is asserted.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readme = readFileSync(resolve(root, 'README.md'), 'utf8');

type Auth = NonNullable<GatewayOptions['authenticate']>;
type AnyAuth = (req: Request) => unknown;
const asAuth = (fn: AnyAuth): Auth => fn as unknown as Auth;

const V = { userId: 'u7', scopes: ['write', 'pii'] };
const ADD = 'mutation { addReview(bookId: "a1-b1", rating: 5, body: "ok") { id reviewer } }';
const REVIEWERS = '{ book(id:"a1-b1") { reviews { reviewer } } }';
const AUTHOR = '{ author(id:"a1") { name } }';
const SECRET = 'jwks-secret-detail';

type Body = { data?: any; errors?: Array<{ message: string; extensions?: Record<string, any> }>; extensions?: any };
type Gw = ReturnType<typeof createGateway>;
type Stats = { total: number };
type Reply = { status: number; text: string; json: any };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Wrap a verifier so every call is counted. */
function counted(fn: AnyAuth): { fn: Auth; calls: () => number; reset: () => void } {
  let n = 0;
  return {
    fn: asAuth((req: Request) => {
      n++;
      return fn(req);
    }),
    calls: () => n,
    reset: () => {
      n = 0;
    },
  };
}

type Env = {
  gw: Gw;
  measure: <R>(fn: () => Promise<R>) => Promise<{ calls: number; value: R; routes: string[] }>;
};

async function withEnv<T>(opts: Omit<GatewayOptions, 'restBaseUrl'>, fn: (env: Env) => Promise<T>): Promise<T> {
  const app: FastifyInstance = buildBackend({ latencyMs: 0 }).app;
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  const events: DownstreamCallEvent[] = [];
  const gw = createGateway({ restBaseUrl: url, ...opts, onDownstreamCall: (e) => void events.push(e) });
  const stats = async () => (await (await fetch(`${url}/__stats`)).json()) as Stats;
  const measure: Env['measure'] = async (f) => {
    const before = await stats();
    const ev0 = events.length;
    const value = await f();
    await sleep(25);
    const after = await stats();
    const calls = after.total - before.total;
    expect(events.length - ev0, 'onDownstreamCall events vs /__stats delta').toBe(calls);
    return { calls, value, routes: events.slice(ev0).map((e) => e.route) };
  };
  try {
    return await fn({ gw, measure });
  } finally {
    await gw.close();
    const closing = app.close();
    app.server.closeAllConnections();
    await closing;
  }
}

async function postRaw(gw: Gw, payload: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const res = await gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
      body: JSON.stringify(payload),
    }),
  );
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, text, json };
}

/** One GraphQL op with the 3-way call oracle. */
async function op(env: Env, query: string, headers: Record<string, string> = {}): Promise<{ r: Reply; b: Body; calls: number; routes: string[] }> {
  const { calls, value: r, routes } = await env.measure(() => postRaw(env.gw, { query }, headers));
  expect(r.json, `JSON body (got: ${r.text.slice(0, 200)})`).toBeDefined();
  const b = r.json as Body;
  expect(b.extensions?.downstreamCalls?.total ?? 0, 'extensions.downstreamCalls.total vs backend hits').toBe(calls);
  return { r, b, calls, routes };
}

function expectCode(b: Body, code: string): void {
  expect(b.errors, `errors (body: ${JSON.stringify(b).slice(0, 300)})`).toBeDefined();
  expect(b.errors![0]!.extensions?.code).toBe(code);
  expect(b.data ?? null).toBeNull();
}

function expectWriteAsU7(x: { r: Reply; b: Body; calls: number; routes: string[] }): void {
  expect(x.r.status, x.r.text.slice(0, 300)).toBe(200);
  expect(x.b.errors, JSON.stringify(x.b.errors)).toBeUndefined();
  expect(x.b.data.addReview.reviewer).toBe('u7');
  expect(x.b.data.addReview.id).toMatch(/^a1-b1-r\d+$/);
  expect(x.calls).toBe(1);
  expect(x.routes).toEqual(['/reviews']);
}

function reviewers(b: Body): string[] {
  return (b.data.book.reviews as Array<{ reviewer: string }>).map((r) => r.reviewer);
}

// ---------------------------------------------------------------- EB1-3 ----

describe('EB1-EB3: an awaited async / delayed / thenable verdict writes at 1 call', () => {
  const CASES: Array<[string, AnyAuth]> = [
    ['EB1 async function', async () => V],
    ['EB2 5 ms delayed Promise', () => new Promise((r) => setTimeout(() => r(V), 5))],
    ['EB3 bare thenable', () => ({ then: (ok: (v: unknown) => void) => ok(V) })],
  ];
  for (const [label, fn] of CASES) {
    it(`${label}: ADD -> reviewer u7, no errors, exactly 1 call`, async () => {
      await withEnv({ authenticate: asAuth(fn) }, async (env) => {
        expectWriteAsU7(await op(env, ADD));
      });
    });
  }
});

// ---------------------------------------------------------------- EB4 ----

describe('EB4: an async read-only verdict is FORBIDDEN (not UNAUTHENTICATED)', () => {
  it('async { u7, [read] } -> FORBIDDEN, requiredScope write, 0 calls', async () => {
    await withEnv({ authenticate: async () => ({ userId: 'u7', scopes: ['read'] }) }, async (env) => {
      const x = await op(env, ADD);
      expectCode(x.b, 'FORBIDDEN');
      expect(x.b.errors![0]!.extensions?.requiredScope).toBe('write');
      expect(x.calls).toBe(0);
    });
  });
});

// ---------------------------------------------------------------- EB5 ----

describe('EB5: an async pii grant unredacts at the sync call count', () => {
  it('5 ms async pii verifier -> ["nadia","omar"], same call count as sync (2)', async () => {
    const syncCalls = await withEnv({ authenticate: () => V }, async (env) => {
      const x = await op(env, REVIEWERS);
      expect(x.b.errors).toBeUndefined();
      expect(reviewers(x.b)).toEqual(['nadia', 'omar']);
      return x.calls;
    });
    expect(syncCalls).toBe(2);
    await withEnv({ authenticate: () => sleep(5).then(() => V) }, async (env) => {
      const x = await op(env, REVIEWERS);
      expect(x.b.errors, JSON.stringify(x.b.errors)).toBeUndefined();
      expect(reviewers(x.b)).toEqual(['nadia', 'omar']);
      expect(x.calls).toBe(syncCalls);
    });
  });
});

// ---------------------------------------------------------------- EB6 ----

describe('EB6: a batched POST awaits one verifier call', () => {
  it('maxBatchSize 5, 3 copies of the EB5 query -> verifier once, 3 unredacted replies, 2 calls total', async () => {
    const v = counted(() => sleep(5).then(() => V));
    await withEnv({ authenticate: v.fn, maxBatchSize: 5 }, async (env) => {
      const { calls, value: r } = await env.measure(() =>
        postRaw(env.gw, [{ query: REVIEWERS }, { query: REVIEWERS }, { query: REVIEWERS }]),
      );
      expect(r.status, r.text.slice(0, 300)).toBe(200);
      expect(Array.isArray(r.json), r.text.slice(0, 300)).toBe(true);
      const replies = r.json as Body[];
      expect(replies).toHaveLength(3);
      for (const b of replies) {
        expect(b.errors, JSON.stringify(b.errors)).toBeUndefined();
        expect(reviewers(b)).toEqual(['nadia', 'omar']);
      }
      expect(v.calls()).toBe(1);
      expect(calls).toBe(2);
    });
  });
});

// ---------------------------------------------------------------- EB7 ----

describe('EB7: the rate-limit bucket follows the async userId', () => {
  it('max 1: async userIds a, a, b -> 200, 429, 200', async () => {
    const ids = ['a', 'a', 'b'];
    let i = 0;
    await withEnv(
      { authenticate: async () => ({ userId: ids[i++] ?? 'z', scopes: [] }), rateLimit: { max: 1, windowMs: 60000 } },
      async (env) => {
        const statuses: number[] = [];
        const counts: number[] = [];
        for (let k = 0; k < 3; k++) {
          const { calls, value: r } = await env.measure(() => postRaw(env.gw, { query: AUTHOR }));
          statuses.push(r.status);
          counts.push(calls);
        }
        expect(statuses).toEqual([200, 429, 200]);
        expect(counts[1]).toBe(0);
        expect(i).toBe(3);
      },
    );
  });
});

// ---------------------------------------------------------------- EB8 ----

describe('EB8 (control): with rateLimit an async verifier is called exactly once per request', () => {
  it('admitted request -> 1 verifier call; syntax-error request -> 1 verifier call', async () => {
    const v = counted(() => sleep(5).then(() => V));
    await withEnv({ authenticate: v.fn, rateLimit: { max: 10, windowMs: 60000 } }, async (env) => {
      const ok = await op(env, AUTHOR);
      expect(ok.r.status).toBe(200);
      expect(ok.b.errors).toBeUndefined();
      expect(ok.b.data.author.name).toEqual(expect.any(String));
      expect(v.calls()).toBe(1);
      v.reset();
      const bad = await op(env, '{ nope');
      expectCode(bad.b, 'GRAPHQL_PARSE_FAILED');
      expect(bad.calls).toBe(0);
      expect(v.calls()).toBe(1);
    });
  });
});

// ---------------------------------------------------------------- EB9 ----

describe('EB9 (control): without rateLimit a parse-refused request never calls the verifier', () => {
  it('syntax error -> GRAPHQL_PARSE_FAILED, 0 calls, verifier 0 times', async () => {
    const v = counted(() => sleep(5).then(() => V));
    await withEnv({ authenticate: v.fn }, async (env) => {
      const bad = await op(env, '{ nope');
      expectCode(bad.b, 'GRAPHQL_PARSE_FAILED');
      expect(bad.calls).toBe(0);
      expect(v.calls()).toBe(0);
    });
  });
});

// ---------------------------------------------------------------- EB10 ----

describe('EB10 (control): async failures fail closed', () => {
  const BAD: Array<[string, AnyAuth, boolean]> = [
    ['(a) rejection', () => Promise.reject(new Error(SECRET)), true],
    ['(b) async null', async () => null, false],
    ['(c) numeric userId', async () => ({ userId: 7, scopes: ['write'] }), false],
    ['(d) empty userId', async () => ({ userId: '', scopes: ['write'] }), false],
    ['(e) no scopes', async () => ({ userId: '7' }), false],
    [
      '(f) throwing userId getter',
      async () => ({
        get userId(): string {
          throw new Error(SECRET);
        },
        scopes: ['write'],
      }),
      true,
    ],
  ];
  for (const [label, fn, secret] of BAD) {
    it(`${label} -> UNAUTHENTICATED, data null, 0 calls`, async () => {
      await withEnv({ authenticate: asAuth(fn) }, async (env) => {
        const x = await op(env, ADD);
        expectCode(x.b, 'UNAUTHENTICATED');
        expect(x.calls).toBe(0);
        if (secret) expect(x.r.text).not.toContain(SECRET);
      });
    });
  }

  it('(a) a rejection raises no unhandledRejection within 50 ms after the reply', async () => {
    const seen: unknown[] = [];
    const onRej = (e: unknown) => void seen.push(e);
    process.on('unhandledRejection', onRej);
    try {
      await withEnv({ authenticate: asAuth(() => Promise.reject(new Error(SECRET))) }, async (env) => {
        const x = await op(env, ADD);
        expectCode(x.b, 'UNAUTHENTICATED');
        expect(x.r.text).not.toContain(SECRET);
        await sleep(50);
        await new Promise<void>((r) => setImmediate(r));
      });
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRej);
    }
  });

  it('control: the well-formed async shape does write (so the cases above are not vacuous)', async () => {
    await withEnv({ authenticate: async () => ({ userId: 'u7', scopes: ['write'] }) }, async (env) => {
      const x = await op(env, ADD);
      expect(x.b.errors, JSON.stringify(x.b.errors)).toBeUndefined();
      expect(x.calls).toBe(1);
    });
  });
});

// ---------------------------------------------------------------- EB11 ----

describe('EB11 (control): with a verifier set, the stub bearer parser stays off', () => {
  it('async null + Bearer user:42:read,write -> UNAUTHENTICATED at 0 calls', async () => {
    await withEnv({ authenticate: async () => null }, async (env) => {
      const x = await op(env, ADD, { authorization: 'Bearer user:42:read,write' });
      expectCode(x.b, 'UNAUTHENTICATED');
      expect(x.calls).toBe(0);
    });
  });

  it('control: without a verifier the same header writes at 1 call', async () => {
    await withEnv({}, async (env) => {
      const x = await op(env, ADD, { authorization: 'Bearer user:42:read,write' });
      expect(x.b.errors, JSON.stringify(x.b.errors)).toBeUndefined();
      expect(x.calls).toBe(1);
    });
  });
});

// ---------------------------------------------------------------- EB12 ----

describe('EB12 (control): sync verifier unchanged, sample stays at 3 calls', () => {
  it('sync V writes ADD at 1 call as u7', async () => {
    await withEnv({ authenticate: () => V }, async (env) => {
      expectWriteAsU7(await op(env, ADD));
    });
  });

  it('BENCHMARK_QUERY costs exactly 3 calls with an async V, same as with no verifier', async () => {
    const none = await withEnv({}, async (env) => {
      const x = await op(env, BENCHMARK_QUERY);
      expect(x.b.errors).toBeUndefined();
      return x.calls;
    });
    expect(none).toBe(3);
    await withEnv({ authenticate: async () => V }, async (env) => {
      const x = await op(env, BENCHMARK_QUERY);
      expect(x.b.errors, JSON.stringify(x.b.errors)).toBeUndefined();
      expect(x.calls).toBe(3);
    });
  });
});

// ---------------------------------------------------------------- EB13 ----

describe('EB13: README documents the async verifier', () => {
  const row = readme.split('\n').find((l) => l.startsWith('| `authenticate` |')) ?? '';
  const para = readme.split('\n').find((l) => l.startsWith('A bearer token is parsed per request')) ?? '';
  const realAuth = readme.split('\n').find((l) => l.startsWith('- **Real auth**')) ?? '';

  it('options-table row: Promise in the type cell, awaited, rejection anonymous, no "called sync"', () => {
    expect(row, 'authenticate options row').not.toBe('');
    const cells = row.split(/(?<!\\)\|/).map((c) => c.trim());
    const typeCell = cells[2] ?? '';
    expect(typeCell).toContain('Promise');
    expect(row).not.toMatch(/called sync\b/);
    expect(row).not.toMatch(/a Promise or a malformed/);
    expect(row).toMatch(/Promise-returning verifier is awaited/);
    expect(row).toMatch(/rejection/);
    expect(row).toMatch(/anonymous/);
  });

  it('§6 auth paragraph: awaited, rejection anonymous, no "sync verifier" / "a Promise or"', () => {
    expect(para, '§6 auth paragraph').not.toBe('');
    expect(para).not.toMatch(/a sync verifier/);
    expect(para).not.toMatch(/a Promise or a malformed/);
    expect(para).toMatch(/Promise-returning verifier is awaited/);
    expect(para).toMatch(/rejection/);
    expect(para).toMatch(/anonymous/);
  });

  it('README states the gateway imposes no verifier timeout', () => {
    expect(readme).toMatch(/imposes no verifier timeout/);
  });

  it('§10 "Real auth" bullet no longer lists async verification as future work', () => {
    expect(realAuth, '§10 Real auth bullet').not.toBe('');
    expect(realAuth).not.toMatch(/today fails closed/);
    const next = realAuth.split(/\bnext is\b/)[1] ?? '';
    expect(next).not.toMatch(/async|Promise/i);
  });
});
