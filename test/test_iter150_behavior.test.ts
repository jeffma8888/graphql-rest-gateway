import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, type GatewayOptions, type DownstreamCallEvent } from '../src/lib';

/**
 * iter-150: an async verdict cannot redirect its own validation (PRODUCT row 187).
 * A native Promise whose `constructor` getter swaps in a crafted
 * `Symbol.species` must still settle through the gateway's validation: the
 * verdict is the promise's SETTLED value, never whatever the species
 * constructor returns. Also pins per-request verdict isolation under
 * concurrency and an abort while the verdict is pending.
 *
 * Black-box: every live case boots its OWN bundled Fastify backend on port 0
 * and drives `createGateway` through `gw.fetch` POST. Every call count is the
 * backend `GET /__stats` delta (after a 25 ms settle), cross-checked against
 * the `onDownstreamCall` events in the same window and, per JSON reply,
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

type Body = { data?: any; errors?: Array<{ message: string; extensions?: Record<string, any> }>; extensions?: any };
type Gw = ReturnType<typeof createGateway>;
type Reply = { status: number; text: string; json: any };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * A native Promise resolving `inner` whose 2nd `constructor` read points
 * `.then` at a crafted species constructor that returns `fake`.
 */
function crafted(inner: unknown, fake: unknown): Promise<unknown> {
  function Fake(this: unknown, executor: (a: () => void, b: () => void) => void): unknown {
    executor(
      () => {},
      () => {},
    );
    return fake;
  }
  const p: Promise<unknown> = Promise.resolve(inner);
  let n = 0;
  Object.defineProperty(p, 'constructor', {
    get() {
      return n++ === 0 ? Promise : { [Symbol.species]: Fake };
    },
  });
  return p;
}

// EB9: a process-level unhandledRejection counter across every live case.
let unhandled = 0;
const onUnhandled = (): void => {
  unhandled++;
};
beforeAll(() => {
  process.on('unhandledRejection', onUnhandled);
});
afterAll(() => {
  process.off('unhandledRejection', onUnhandled);
});

/** Wrap a verifier so every call is counted. */
function counted(fn: AnyAuth): { fn: Auth; calls: () => number } {
  let n = 0;
  return {
    fn: asAuth((req: Request) => {
      n++;
      return fn(req);
    }),
    calls: () => n,
  };
}

type Env = {
  gw: Gw;
  measure: <R>(fn: () => Promise<R>, settleMs?: number) => Promise<{ calls: number; value: R; routes: string[] }>;
};

async function withEnv<T>(opts: Omit<GatewayOptions, 'restBaseUrl'>, fn: (env: Env) => Promise<T>): Promise<T> {
  const app: FastifyInstance = buildBackend({ latencyMs: 0 }).app;
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  const events: DownstreamCallEvent[] = [];
  const gw = createGateway({ restBaseUrl: url, ...opts, onDownstreamCall: (e) => void events.push(e) });
  const total = async () => ((await (await fetch(`${url}/__stats`)).json()) as { total: number }).total;
  const unhandled0 = unhandled;
  const measure: Env['measure'] = async (f, settleMs = 25) => {
    const before = await total();
    const ev0 = events.length;
    const value = await f();
    await sleep(settleMs);
    const calls = (await total()) - before;
    expect(events.length - ev0, 'onDownstreamCall events vs /__stats delta').toBe(calls);
    return { calls, value, routes: events.slice(ev0).map((e) => e.route) };
  };
  try {
    const out = await fn({ gw, measure });
    await sleep(5);
    expect(unhandled - unhandled0, 'unhandledRejection events during this case').toBe(0);
    return out;
  } finally {
    await gw.close();
    const closing = app.close();
    app.server.closeAllConnections();
    await closing;
  }
}

async function postRaw(gw: Gw, query: string, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<Reply> {
  const res = await gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
      body: JSON.stringify({ query }),
      ...(signal ? { signal } : {}),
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
async function op(env: Env, query: string): Promise<{ r: Reply; b: Body; calls: number; routes: string[] }> {
  const { calls, value: r, routes } = await env.measure(() => postRaw(env.gw, query));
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

function expectWriteAs(x: { r: Reply; b: Body; calls: number; routes: string[] }, userId: string): void {
  expect(x.r.status, x.r.text.slice(0, 300)).toBe(200);
  expect(x.b.errors, JSON.stringify(x.b.errors)).toBeUndefined();
  expect(x.b.data.addReview.reviewer).toBe(userId);
  expect(x.b.data.addReview.id).toMatch(/^a1-b1-r\d+$/);
  expect(x.calls).toBe(1);
  expect(x.routes).toEqual(['/reviews']);
}

// ------------------------------------------------------------- EB1-EB2 ----

describe('EB1-EB2: a crafted-species verdict over a null settled value fails closed', () => {
  it("EB1 species result { u7, 'write,pii' } -> ADD UNAUTHENTICATED, data null, 0 calls", async () => {
    await withEnv({ authenticate: asAuth(() => crafted(null, { userId: 'u7', scopes: 'write,pii' })) }, async (env) => {
      const x = await op(env, ADD);
      expectCode(x.b, 'UNAUTHENTICATED');
      expect(x.calls).toBe(0);
    });
  });

  it("EB2 species result { userId: 7, 'write' } -> ADD UNAUTHENTICATED (not DOWNSTREAM_ERROR), 0 calls", async () => {
    await withEnv({ authenticate: asAuth(() => crafted(null, { userId: 7, scopes: 'write' })) }, async (env) => {
      const x = await op(env, ADD);
      expectCode(x.b, 'UNAUTHENTICATED');
      expect(x.calls).toBe(0);
    });
  });
});

// ---------------------------------------------------------------- EB3 ----

describe('EB3: a valid-shaped species pii grant over a null verdict does not unredact', () => {
  it('species { u7, [read,pii] } -> both reviewers REDACTED at 2 calls', async () => {
    await withEnv({ authenticate: asAuth(() => crafted(null, { userId: 'u7', scopes: ['read', 'pii'] })) }, async (env) => {
      const x = await op(env, REVIEWERS);
      expect(x.b.errors, JSON.stringify(x.b.errors)).toBeUndefined();
      const names = (x.b.data.book.reviews as Array<{ reviewer: string }>).map((r) => r.reviewer);
      expect(names).toEqual(['REDACTED', 'REDACTED']);
      expect(x.calls).toBe(2);
    });
  });
});

// ---------------------------------------------------------------- EB4 ----

describe('EB4: the verdict is the settled value, never the species result', () => {
  it('settles { u8, [write,pii] } under a species { u7 } -> ADD reviewer u8 at 1 call', async () => {
    const auth = () => crafted({ userId: 'u8', scopes: ['write', 'pii'] }, { userId: 'u7', scopes: ['write', 'pii'] });
    await withEnv({ authenticate: asAuth(auth) }, async (env) => {
      expectWriteAs(await op(env, ADD), 'u8');
    });
  });
});

// ---------------------------------------------------------------- EB5 ----

describe('EB5: the crafted verdict also fails closed on the rate-limiter path', () => {
  it('EB1 verifier + rateLimit { 60000, 5 } -> UNAUTHENTICATED, 0 calls, not 429', async () => {
    await withEnv(
      {
        authenticate: asAuth(() => crafted(null, { userId: 'u7', scopes: 'write,pii' })),
        rateLimit: { windowMs: 60000, max: 5 },
      },
      async (env) => {
        const x = await op(env, ADD);
        expect(x.r.status).not.toBe(429);
        expectCode(x.b, 'UNAUTHENTICATED');
        expect(x.calls).toBe(0);
      },
    );
  });
});

// ---------------------------------------------------------------- EB6 ----

describe('EB6: 10 concurrent verdicts settling out of order each keep their own', () => {
  it('even i writes as u<i>, odd i is FORBIDDEN; 5 calls total; verifier called 10 times', async () => {
    const v = counted(async (req: Request) => {
      const i = Number(req.headers.get('x-i'));
      await sleep((10 - i) * 6);
      return { userId: `u${i}`, scopes: i % 2 === 0 ? ['write', 'pii'] : ['read', 'pii'] };
    });
    await withEnv({ authenticate: v.fn }, async (env) => {
      const { calls, value: rs, routes } = await env.measure(() =>
        Promise.all(Array.from({ length: 10 }, (_, i) => postRaw(env.gw, ADD, { 'x-i': String(i) }))),
      );
      expect(v.calls()).toBe(10);
      expect(calls).toBe(5);
      expect(routes).toEqual(Array(5).fill('/reviews'));
      let perReply = 0;
      rs.forEach((r, i) => {
        expect(r.json, `reply ${i} JSON (got: ${r.text.slice(0, 200)})`).toBeDefined();
        const b = r.json as Body;
        perReply += b.extensions?.downstreamCalls?.total ?? 0;
        if (i % 2 === 0) {
          expect(b.errors, `reply ${i}: ${JSON.stringify(b.errors)}`).toBeUndefined();
          expect(b.data?.addReview?.reviewer, `reply ${i}`).toBe(`u${i}`);
        } else {
          expect(b.errors?.[0]?.extensions?.code, `reply ${i}: ${r.text.slice(0, 200)}`).toBe('FORBIDDEN');
          expect(b.data ?? null, `reply ${i}`).toBeNull();
        }
      });
      expect(perReply, 'sum of extensions.downstreamCalls.total').toBe(5);
    });
  });
});

// ---------------------------------------------------------------- EB7 ----

describe('EB7: an abort while the verdict is pending', () => {
  it('verdict at 100 ms, abort at 20 ms -> AbortError, still 0 calls after the verdict settles', async () => {
    let settled = false;
    const v = counted(async () => {
      await sleep(100);
      settled = true;
      return V;
    });
    await withEnv({ authenticate: v.fn }, async (env) => {
      const ac = new AbortController();
      const { calls, value: outcome } = await env.measure(async () => {
        setTimeout(() => ac.abort(), 20);
        try {
          await postRaw(env.gw, ADD, {}, ac.signal);
          return 'resolved';
        } catch (err) {
          return (err as { name?: string })?.name ?? String(err);
        }
      }, 150);
      expect(outcome).toBe('AbortError');
      expect(v.calls()).toBe(1);
      expect(settled, 'the verdict has settled by the time calls are read').toBe(true);
      expect(calls).toBe(0);
    });
  });
});

// ---------------------------------------------------------------- EB8 ----

describe('EB8: controls (identical before and after the fix)', () => {
  it("sync { u7, 'write,pii' } -> ADD UNAUTHENTICATED at 0 calls", async () => {
    await withEnv({ authenticate: asAuth(() => ({ userId: 'u7', scopes: 'write,pii' })) }, async (env) => {
      const x = await op(env, ADD);
      expectCode(x.b, 'UNAUTHENTICATED');
      expect(x.calls).toBe(0);
    });
  });

  class SubPromise<T> extends Promise<T> {}
  const WRITERS: Array<[string, AnyAuth]> = [
    ['async () => V', async () => V],
    ['SubPromise.resolve(V)', () => SubPromise.resolve(V)],
    ['bare thenable', () => ({ then: (ok: (v: unknown) => void) => ok(V) })],
  ];
  for (const [label, fn] of WRITERS) {
    it(`${label} -> ADD reviewer u7 at 1 call`, async () => {
      await withEnv({ authenticate: asAuth(fn) }, async (env) => {
        expectWriteAs(await op(env, ADD), 'u7');
      });
    });
  }

  it('async { u7, [read] } -> ADD FORBIDDEN at 0 calls', async () => {
    await withEnv({ authenticate: async () => ({ userId: 'u7', scopes: ['read'] }) }, async (env) => {
      const x = await op(env, ADD);
      expectCode(x.b, 'FORBIDDEN');
      expect(x.calls).toBe(0);
    });
  });
});

// ---------------------------------------------------------------- EB9 ----

describe('EB9: no unhandledRejection across EB1-EB8', () => {
  it('the process-level listener saw 0 events', async () => {
    await sleep(10);
    expect(process.listeners('unhandledRejection')).toContain(onUnhandled);
    expect(unhandled).toBe(0);
  });
});

// --------------------------------------------------------------- EB10 ----

describe('EB10: verifyAuth TSDoc states the instanceof Promise invariant', () => {
  const src = readFileSync(resolve(root, 'src/gateway/context.ts'), 'utf8');
  const at = src.indexOf('export function verifyAuth');

  it('the /** */ block immediately preceding `export function verifyAuth` names instanceof Promise and species', () => {
    expect(at, 'export function verifyAuth').toBeGreaterThan(0);
    expect(src.indexOf('export function verifyAuth', at + 1), 'exactly one verifyAuth export').toBe(-1);
    const before = src.slice(0, at);
    const end = before.lastIndexOf('*/');
    const start = before.lastIndexOf('/**');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(before.slice(end + 2).trim(), 'nothing between the TSDoc and the export').toBe('');
    const doc = before.slice(start, end + 2);
    expect(doc).toContain('instanceof Promise');
    expect(doc).toContain('species');
    expect(doc).toMatch(/native\s+(\*\s+)?Promise/);
  });
});

// --------------------------------------------------------------- EB11 ----

describe('EB11: README authenticate row documents the no-timeout consequences', () => {
  const rows = readme.split('\n').filter((l) => l.startsWith('| `authenticate` |'));
  const row = rows[0] ?? '';

  it('exactly one `| `authenticate` |` row', () => {
    expect(rows.length).toBe(1);
  });

  it('names a disconnect-aware bound: AbortSignal.any([request.signal, AbortSignal.timeout(', () => {
    expect(row).toContain('AbortSignal.any([request.signal, AbortSignal.timeout(');
  });

  it('a never-settling verdict holds `close()` until its drain timeout', () => {
    expect(row).toContain('`close()`');
    expect(row).toContain('drain');
    expect(row).toMatch(/never-settling verdict holds `close\(\)` until[^|]*drain/);
  });

  it('`rateLimit` does not shed a held request', () => {
    expect(row).toContain('rateLimit');
    expect(row).toMatch(/`rateLimit` (does not|doesn't|never) shed[s]? a held request/);
  });

  it('keeps every phrase test_iter115 EB13 and test_iter149 EB13 pin', () => {
    for (const phrase of ['imposes no verifier timeout', 'Promise-returning verifier is awaited', 'fail closed', 'sync', 'rejection', 'anonymous']) {
      expect(row, phrase).toContain(phrase);
    }
  });
});

// --------------------------------------------------------------- EB12 ----

describe('EB12: README §8 Edge verifier bullet and count line', () => {
  const bullets = readme.split('\n').filter((l) => l.startsWith('- **Edge verifier**'));

  it('the single Edge verifier bullet names this file and Symbol.species', () => {
    expect(bullets.length).toBe(1);
    expect(bullets[0]).toContain('test_iter150_behavior.test.ts');
    expect(bullets[0]).toContain('Symbol.species');
  });

  it('the §8 count line agrees with the badge and the real file count', () => {
    const badge = /tests-(\d+)%20passing/.exec(readme);
    const line = /`npm test` — (\d+) tests across (\d+) files/.exec(readme);
    expect(badge).not.toBeNull();
    expect(line).not.toBeNull();
    expect(badge![1]).toBe(line![1]);
    const files = readdirSync(dirname(fileURLToPath(import.meta.url))).filter((f) => f.endsWith('.test.ts')).length;
    expect(Number(line![2])).toBe(files);
  });
});
