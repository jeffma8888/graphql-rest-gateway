import { describe, it, expect } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildBackend, createGateway, NAIVE, type GatewayOptions } from '../src/lib';
import { BENCHMARK_QUERY } from '../benchmark/benchmark';

/**
 * iter-123: same-offset `authors` list pages of different sizes, requested in
 * ONE edge request, share one `GET /authors` at the largest requested limit
 * (PRODUCT row 159). Each field still slices its own window.
 *
 * Black-box: every case builds its OWN bundled `buildBackend` app with an
 * `onRequest` hook that records every `GET /authors` URL (path + query string)
 * and, for EB10, can answer every `/authors` request with a 500. A fresh
 * gateway per case; "calls" are the `/authors` requests logged during one
 * awaited edge request (H2: call counts only, no wall-clock assertion).
 *
 * Spec readings:
 * - "deep-equals that operation sent alone" (EB1/EB2/EB7) is compared on
 *   `data` and `errors`; `extensions` carries per-request call totals, which
 *   are expected to differ when a page is shared.
 * - Query strings are compared as the `offset`/`limit` params, order-free.
 */

const F = 'edges { cursor node { id } } pageInfo { hasNextPage endCursor } totalCount';
const C = (n: number): string => Buffer.from(`offset:${n}`).toString('base64');
const EB1_Q = `{ a: authors(first:2){${F}} b: authors(first:5){${F}} }`;
const EB2_Q = `{ b: authors(first:5){${F}} a: authors(first:2){${F}} }`;

type GqlError = { message: string; extensions?: Record<string, any> };
type Body = { data?: any; errors?: GqlError[]; extensions?: any };
type Gw = ReturnType<typeof createGateway>;
type Env = {
  gw: Gw;
  /** run one edge request and return its body plus the `/authors` calls it made. */
  send: (payload: unknown) => Promise<{ status: number; body: any; calls: string[] }>;
  /** `/authors` calls as normalised `offset=X&limit=Y` strings. */
};

const pathOf = (u: string) => new URL(u, 'http://x').pathname;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function norm(url: string): string {
  const p = new URL(url, 'http://x').searchParams;
  return `offset=${p.get('offset') ?? ''}&limit=${p.get('limit') ?? ''}`;
}

async function withEnv<T>(
  opts: Omit<GatewayOptions, 'restBaseUrl'>,
  fn: (env: Env) => Promise<T>,
  failAuthors = false,
): Promise<T> {
  const app: FastifyInstance = buildBackend({}).app;
  const log: string[] = [];
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'GET' && pathOf(req.url) === '/authors') {
      log.push(req.url);
      if (failAuthors) {
        reply.code(500).send({ error: 'boom' });
        return reply;
      }
    }
  });
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  const gw = createGateway({ restBaseUrl: url, ...opts });
  const send = async (payload: unknown) => {
    log.length = 0;
    const res = await gw.fetch(
      new Request('http://gateway.local/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    );
    const body = await res.json();
    await sleep(20);
    return { status: res.status, body, calls: log.map(norm) };
  };
  try {
    return await fn({ gw, send });
  } finally {
    await gw.close();
    const closing = app.close();
    app.server.closeAllConnections();
    await closing;
  }
}

const ids = (conn: any): string[] => conn.edges.map((e: any) => e.node.id);
const A = (n: number) => Array.from({ length: n }, (_, i) => `a${i + 1}`);

async function alone(opts: Omit<GatewayOptions, 'restBaseUrl'>, query: string): Promise<Body> {
  return withEnv(opts, async ({ send }) => (await send({ query })).body as Body);
}

function expectEb1Data(body: Body): void {
  expect(body.errors).toBeUndefined();
  const { a, b } = body.data;
  expect(ids(a)).toEqual(['a1', 'a2']);
  expect(a.pageInfo.hasNextPage).toBe(true);
  expect(a.pageInfo.endCursor).toBe(C(2));
  expect(a.totalCount).toBe(5);
  expect(ids(b)).toEqual(A(5));
  expect(b.pageInfo.hasNextPage).toBe(false);
  expect(b.totalCount).toBe(5);
}

describe('helpers', () => {
  it('C(1) is the base64 of offset:1', () => {
    expect(C(1)).toBe('b2Zmc2V0OjE=');
  });
});

describe('EB1 - first:2 + first:5 share one limit=5 fetch', () => {
  it('exactly 1 call offset=0&limit=5, per-alias data as specified', async () => {
    await withEnv({}, async ({ send }) => {
      const r = await send({ query: EB1_Q });
      expect(r.status).toBe(200);
      expect(r.calls).toEqual(['offset=0&limit=5']);
      expectEb1Data(r.body);
    });
  });

  it('each alias deep-equals the same alias sent alone', async () => {
    const both = await alone({}, EB1_Q);
    const a = await alone({}, `{ a: authors(first:2){${F}} }`);
    const b = await alone({}, `{ b: authors(first:5){${F}} }`);
    expect(a.errors).toBeUndefined();
    expect(b.errors).toBeUndefined();
    expect(both.data.a).toEqual(a.data.a);
    expect(both.data.b).toEqual(b.data.b);
  });
});

describe('EB2 - opposite alias order', () => {
  it('first:5 then first:2 also makes exactly 1 call (limit=5), same per-alias data', async () => {
    await withEnv({}, async ({ send }) => {
      const r = await send({ query: EB2_Q });
      expect(r.calls).toEqual(['offset=0&limit=5']);
      expectEb1Data(r.body);
    });
  });
});

describe('EB3 - first:0 + first:3', () => {
  it('exactly 1 call offset=0&limit=3; a is empty with totalCount 5', async () => {
    await withEnv({}, async ({ send }) => {
      const r = await send({ query: `{ a: authors(first:0){${F}} b: authors(first:3){${F}} }` });
      expect(r.calls).toEqual(['offset=0&limit=3']);
      expect(r.body.errors).toBeUndefined();
      const { a, b } = r.body.data;
      expect(a.edges).toEqual([]);
      expect(a.totalCount).toBe(5);
      expect(a.pageInfo.hasNextPage).toBe(true);
      expect(a.pageInfo.endCursor).toBeNull();
      expect(ids(b)).toEqual(['a1', 'a2', 'a3']);
    });
  });
});

describe('EB4 - default page + first:3', () => {
  it('exactly 1 call at the default limit=10', async () => {
    await withEnv({}, async ({ send }) => {
      const r = await send({ query: `{ a: authors{${F}} b: authors(first:3){${F}} }` });
      expect(r.calls).toEqual(['offset=0&limit=10']);
      expect(r.body.errors).toBeUndefined();
      expect(ids(r.body.data.a)).toEqual(A(5));
      expect(ids(r.body.data.b)).toEqual(['a1', 'a2', 'a3']);
    });
  });
});

describe('EB5 - same non-zero offset merges', () => {
  it('first:2 + first:1 after C(1): exactly 1 call offset=1&limit=2', async () => {
    await withEnv({}, async ({ send }) => {
      const r = await send({
        query: `{ a: authors(first:2, after:"${C(1)}"){${F}} b: authors(first:1, after:"${C(1)}"){${F}} }`,
      });
      expect(r.calls).toEqual(['offset=1&limit=2']);
      expect(r.body.errors).toBeUndefined();
      expect(ids(r.body.data.a)).toEqual(['a2', 'a3']);
      expect(ids(r.body.data.b)).toEqual(['a2']);
      expect(r.body.data.b.pageInfo.hasNextPage).toBe(true);
    });
  });
});

describe('EB6 - different offsets never merge', () => {
  it('x first:2, y first:3, z first:2 after C(1): exactly 2 calls', async () => {
    await withEnv({}, async ({ send }) => {
      const r = await send({
        query: `{ x: authors(first:2){ edges { node { id } } } y: authors(first:3){ edges { node { id } } } z: authors(first:2, after:"${C(1)}"){ edges { node { id } } } }`,
      });
      expect([...r.calls].sort()).toEqual(['offset=0&limit=3', 'offset=1&limit=2']);
      expect(r.body.errors).toBeUndefined();
      expect(ids(r.body.data.x)).toEqual(['a1', 'a2']);
      expect(ids(r.body.data.y)).toEqual(['a1', 'a2', 'a3']);
      expect(ids(r.body.data.z)).toEqual(['a2', 'a3']);
    });
  });

  it('first:5 + last:2: exactly 2 calls (offset=0&limit=5, offset=3&limit=2)', async () => {
    await withEnv({}, async ({ send }) => {
      const r = await send({ query: `{ a: authors(first:5){${F}} b: authors(last:2){${F}} }` });
      expect(r.calls).toHaveLength(2);
      expect(r.calls).toContain('offset=0&limit=5');
      expect(r.calls).toContain('offset=3&limit=2');
      expect(r.body.errors).toBeUndefined();
      expect(ids(r.body.data.a)).toEqual(A(5));
      expect(ids(r.body.data.b)).toEqual(['a4', 'a5']);
    });
  });
});

describe('EB7 - batched operations', () => {
  it('maxBatchSize 5, [first:5, first:2]: exactly 1 call total, each element equals the op sent alone', async () => {
    const op5 = `{ authors(first:5){${F}} }`;
    const op2 = `{ authors(first:2){${F}} }`;
    await withEnv({ maxBatchSize: 5 }, async ({ send }) => {
      const r = await send([{ query: op5 }, { query: op2 }]);
      expect(r.status).toBe(200);
      expect(Array.isArray(r.body)).toBe(true);
      expect(r.body).toHaveLength(2);
      expect(r.calls).toEqual(['offset=0&limit=5']);
      const s5 = await alone({ maxBatchSize: 5 }, op5);
      const s2 = await alone({ maxBatchSize: 5 }, op2);
      expect(s5.errors).toBeUndefined();
      expect(s2.errors).toBeUndefined();
      expect(r.body[0].errors).toBeUndefined();
      expect(r.body[1].errors).toBeUndefined();
      expect(r.body[0].data).toEqual(s5.data);
      expect(r.body[1].data).toEqual(s2.data);
      expect(ids(r.body[1].data.authors)).toEqual(['a1', 'a2']);
    });
  });
});

describe('EB8 - pages are request-scoped', () => {
  it('first:5 then first:2 as two sequential requests: 1 call each', async () => {
    await withEnv({}, async ({ send }) => {
      const r1 = await send({ query: `{ authors(first:5){${F}} }` });
      expect(r1.calls).toEqual(['offset=0&limit=5']);
      const r2 = await send({ query: `{ authors(first:2){${F}} }` });
      expect(r2.calls).toEqual(['offset=0&limit=2']);
      expect(ids(r2.body.data.authors)).toEqual(['a1', 'a2']);
    });
  });
});

describe('EB9 - cache:false gate unchanged', () => {
  for (const [label, opts] of [
    ['loaderOptions { batch: true, cache: false }', { loaderOptions: { batch: true, cache: false } }],
    ['loaderOptions: NAIVE', { loaderOptions: NAIVE }],
  ] as const) {
    it(`${label}: EB1 query makes exactly 2 calls (limit=2 and limit=5), EB1 data`, async () => {
      await withEnv(opts as Omit<GatewayOptions, 'restBaseUrl'>, async ({ send }) => {
        const r = await send({ query: EB1_Q });
        expect([...r.calls].sort()).toEqual(['offset=0&limit=2', 'offset=0&limit=5']);
        expectEb1Data(r.body);
      });
    });
  }
});

describe('EB10 - a failing merged page is called once', () => {
  it('every /authors replies 500: 1 call, data null, every error DOWNSTREAM_ERROR status 500', async () => {
    await withEnv(
      {},
      async ({ send }) => {
        const r = await send({ query: EB1_Q });
        expect(r.calls).toEqual(['offset=0&limit=5']);
        expect(r.body.data).toBeNull();
        expect(Array.isArray(r.body.errors)).toBe(true);
        expect(r.body.errors.length).toBeGreaterThanOrEqual(1);
        for (const e of r.body.errors as GqlError[]) {
          expect(e.extensions?.code).toBe('DOWNSTREAM_ERROR');
          expect(e.extensions?.status).toBe(500);
        }
      },
      true,
    );
  });
});

describe('EB11 - the budget sees merged calls', () => {
  it('maxDownstreamCalls 1: EB1 served with no errors at 1 call, downstreamCalls.total 1', async () => {
    await withEnv({ maxDownstreamCalls: 1 }, async ({ send }) => {
      const r = await send({ query: EB1_Q });
      expect(r.calls).toEqual(['offset=0&limit=5']);
      expectEb1Data(r.body);
      expect(r.body.extensions?.downstreamCalls?.total).toBe(1);
    });
  });
});

describe('EB12 - unchanged controls', () => {
  it('BENCHMARK_QUERY costs 3 backend calls in total under default options', async () => {
    const app: FastifyInstance = buildBackend({}).app;
    let total = 0;
    app.addHook('onRequest', async () => {
      total += 1;
    });
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    const gw = createGateway({ restBaseUrl: url });
    try {
      const res = await gw.fetch(
        new Request('http://gateway.local/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: BENCHMARK_QUERY }),
        }),
      );
      const body = (await res.json()) as Body;
      await sleep(20);
      expect(body.errors).toBeUndefined();
      expect(body.data).toBeTruthy();
      expect(total).toBe(3);
    } finally {
      await gw.close();
      const closing = app.close();
      app.server.closeAllConnections();
      await closing;
    }
  });

  it('identical first:2 aliases cost 1 call (limit=2)', async () => {
    await withEnv({}, async ({ send }) => {
      const r = await send({ query: `{ a: authors(first:2){${F}} b: authors(first:2){${F}} }` });
      expect(r.calls).toEqual(['offset=0&limit=2']);
      expect(r.body.errors).toBeUndefined();
      expect(r.body.data.a).toEqual(r.body.data.b);
    });
  });
});
