import { describe, it, expect } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, NAIVE, type GatewayOptions, type DownstreamCallEvent } from '../src/lib';

/**
 * iter-120: on a split REST estate (`restBaseUrls`), `GET /readyz` probes every
 * distinct effective REST origin once, concurrently (PRODUCT row 155):
 * authors → `GET /authors?offset=0&limit=1`, books → `GET /books/by-ids?ids=__readyz__`,
 * reviews → `GET /reviews/by-book?bookIds=__readyz__`. A failing origin gives
 * 503 with `family` (split estates only); several failures report the first
 * family in the order authors, books, reviews. One distinct origin is unchanged.
 *
 * Black-box: every backend is a bundled `buildBackend` Fastify app on
 * 127.0.0.1 port 0 with an `onRequest` hook (added before `listen`) that logs
 * `METHOD url` (query string included) plus the request headers, 404s paths
 * outside its family set and applies a test-controlled `mode`
 * (`ok` | `500` | `bad` | `stall`). A dead origin is `http://127.0.0.1:1`.
 * No wall-clock bounds (H2: EB9 concurrency is proven with a barrier that only
 * opens when both origins have received their probe), no git/sha pins (H1).
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(resolve(root, 'README.md'), 'utf8');

const SAMPLE = '{ authors(first: 5) { edges { node { id name books { id title reviews { id rating } } } } } }';
const CLOSED = 'http://127.0.0.1:1';
const AUTHORS_PROBE = 'GET /authors?offset=0&limit=1';
const BOOKS_PROBE = 'GET /books/by-ids?ids=__readyz__';
const REVIEWS_PROBE = 'GET /reviews/by-book?bookIds=__readyz__';

type Gw = ReturnType<typeof createGateway>;
type Body = { data?: any; errors?: Array<{ message: string; extensions?: Record<string, any> }>; extensions?: any };
type Mode = 'ok' | '500' | 'bad' | 'stall';

type Backend = {
  url: string;
  /** `METHOD url` (with query string) for every request seen. */
  log: string[];
  /** request headers, one entry per request. */
  headers: Array<Record<string, unknown>>;
  statuses: number[];
  /** mutable failure mode, read on every request. */
  mode: Mode;
  /** optional gate awaited by every served request before answering. */
  gate?: () => Promise<void>;
  close: () => Promise<void>;
};

const pathOf = (u: string) => new URL(u, 'http://x').pathname;
const all = () => true;
const isAuthors = (p: string) => p.startsWith('/authors');
const isBooks = (p: string) => p.startsWith('/books');
const isReviews = (p: string) => p.startsWith('/reviews');
const isCatalog = (p: string) => isAuthors(p) || isBooks(p);

async function startBackend(serves: (path: string) => boolean): Promise<Backend> {
  const app: FastifyInstance = buildBackend({}).app;
  const releases: Array<() => void> = [];
  const b: Backend = {
    url: '',
    log: [],
    headers: [],
    statuses: [],
    mode: 'ok',
    close: async () => {
      for (const r of releases) r();
      const closing = app.close();
      app.server.closeAllConnections();
      await closing;
    },
  };
  app.addHook('onRequest', async (req, reply) => {
    b.log.push(`${req.method} ${req.url}`);
    b.headers.push({ ...req.headers });
    if (!serves(pathOf(req.url))) {
      reply.code(404).send({ error: 'not served by this origin' });
      return reply;
    }
    if (b.gate) await b.gate();
    if (b.mode === 'stall') {
      await new Promise<void>((r) => releases.push(r));
      reply.code(503).send({ error: 'released at close' });
      return reply;
    }
    if (b.mode === '500') {
      reply.code(500).send({ error: 'boom' });
      return reply;
    }
    if (b.mode === 'bad') {
      reply.code(200).send({ not: 'an array' });
      return reply;
    }
  });
  app.addHook('onResponse', async (_req, reply) => {
    b.statuses.push(reply.statusCode);
  });
  b.url = await app.listen({ port: 0, host: '127.0.0.1' });
  return b;
}

async function withBackends<T>(specs: Array<(p: string) => boolean>, fn: (b: Backend[]) => Promise<T>): Promise<T> {
  const bs: Backend[] = [];
  try {
    for (const s of specs) bs.push(await startBackend(s));
    return await fn(bs);
  } finally {
    for (const b of bs) await b.close();
  }
}

async function withGw<T>(opts: GatewayOptions, fn: (gw: Gw) => Promise<T>): Promise<T> {
  const gw = createGateway(opts);
  try {
    return await fn(gw);
  } finally {
    await gw.close();
  }
}

async function readyz(gw: Gw, headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await gw.fetch(new Request('http://gateway.local/readyz', { headers }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function post(gw: Gw, query: string): Promise<Body> {
  const res = await gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ query }),
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Body;
}

const totalOf = (b: Body) => b.extensions?.downstreamCalls?.total as number;
const READY = { status: 'ready' };
const unready = (code: string, family?: string) =>
  family === undefined ? { status: 'unready', code } : { status: 'unready', code, family };

/** EB3 estate: A=authors, B=books, R=reviews, D=restBaseUrl fallback. */
async function withThree<T>(
  extra: Omit<GatewayOptions, 'restBaseUrl'>,
  fn: (env: { gw: Gw; A: Backend; B: Backend; R: Backend; D: Backend }) => Promise<T>,
): Promise<T> {
  return withBackends([isAuthors, isBooks, isReviews, all], async ([A, B, R, D]) =>
    withGw({ restBaseUrl: D!.url, ...extra, restBaseUrls: { authors: A!.url, books: B!.url, reviews: R!.url } }, (gw) =>
      fn({ gw, A: A!, B: B!, R: R!, D: D! }),
    ),
  );
}

/** EB2 estate: catalog = restBaseUrl, reviews = restBaseUrls.reviews. */
async function withSplit<T>(
  extra: Omit<GatewayOptions, 'restBaseUrl'>,
  fn: (env: { gw: Gw; catalog: Backend; reviews: Backend }) => Promise<T>,
): Promise<T> {
  return withBackends([isCatalog, isReviews], async ([catalog, reviews]) =>
    withGw({ restBaseUrl: catalog!.url, ...extra, restBaseUrls: { reviews: reviews!.url } }, (gw) =>
      fn({ gw, catalog: catalog!, reviews: reviews! }),
    ),
  );
}

// ------------------------------------------------------------------- EBs ---

describe('EB1: single distinct origin is unchanged', () => {
  const shapes: Array<[string, (url: string) => Omit<GatewayOptions, 'restBaseUrl'>]> = [
    ['no restBaseUrls', () => ({})],
    ['restBaseUrls: {}', () => ({ restBaseUrls: {} })],
    ['every family = restBaseUrl', (u) => ({ restBaseUrls: { authors: u, books: u, reviews: u } })],
    ['only reviews = restBaseUrl', (u) => ({ restBaseUrls: { reviews: u } })],
    ['books + reviews = restBaseUrl', (u) => ({ restBaseUrls: { books: u, reviews: u } })],
  ];

  it.each(shapes)('%s: ready → exactly 1 request GET /authors?offset=0&limit=1 and 200 {"status":"ready"}', async (_n, extra) => {
    await withBackends([all], async ([b]) => {
      await withGw({ restBaseUrl: b!.url, ...extra(b!.url) }, async (gw) => {
        const r = await readyz(gw);
        expect(r.status).toBe(200);
        expect(r.body).toEqual(READY);
        expect(b!.log).toEqual([AUTHORS_PROBE]);
      });
    });
  });

  it.each(shapes)('%s: a 500 backend → 1 request and exactly {"status","code"} (no family)', async (_n, extra) => {
    await withBackends([all], async ([b]) => {
      b!.mode = '500';
      await withGw({ restBaseUrl: b!.url, ...extra(b!.url) }, async (gw) => {
        const r = await readyz(gw);
        expect(r.status).toBe(503);
        expect(r.body).toEqual(unready('DOWNSTREAM_ERROR'));
        expect(Object.keys(r.body).sort()).toEqual(['code', 'status']);
        expect(b!.log).toEqual([AUTHORS_PROBE]);
      });
    });
  });

  it.each(shapes)('%s: a closed port → 503 exactly {"status":"unready","code":"DOWNSTREAM_UNREACHABLE"}', async (_n, extra) => {
    await withGw({ restBaseUrl: CLOSED, ...extra(CLOSED) }, async (gw) => {
      const r = await readyz(gw);
      expect(r.status).toBe(503);
      expect(r.body).toEqual(unready('DOWNSTREAM_UNREACHABLE'));
    });
  });
});

describe('EB2: each distinct origin gets exactly one probe', () => {
  it('catalog + reviews: one authors probe on catalog, one reviews probe on reviews, no 404, 200 ready', async () => {
    await withSplit({}, async ({ gw, catalog, reviews }) => {
      const r = await readyz(gw);
      expect(r.status).toBe(200);
      expect(r.body).toEqual(READY);
      expect(catalog.log).toEqual([AUTHORS_PROBE]);
      expect(reviews.log).toEqual([REVIEWS_PROBE]);
      expect(catalog.statuses).not.toContain(404);
      expect(reviews.statuses).not.toContain(404);
      expect(reviews.statuses).toEqual([200]);
    });
  });
});

describe('EB3: three origins means three probes', () => {
  it('A/B/R each get their family probe, the restBaseUrl backend gets 0, 200 ready', async () => {
    await withThree({}, async ({ gw, A, B, R, D }) => {
      const r = await readyz(gw);
      expect(r.status).toBe(200);
      expect(r.body).toEqual(READY);
      expect(A.log).toEqual([AUTHORS_PROBE]);
      expect(B.log).toEqual([BOOKS_PROBE]);
      expect(R.log).toEqual([REVIEWS_PROBE]);
      expect(D.log).toEqual([]);
      for (const b of [A, B, R]) expect(b.statuses).toEqual([200]);
    });
  });

  it('books + reviews sharing one non-default origin: probed once, through the books route', async () => {
    await withBackends([isAuthors, (p) => isBooks(p) || isReviews(p)], async ([A, BR]) => {
      await withGw({ restBaseUrl: A!.url, restBaseUrls: { books: BR!.url, reviews: BR!.url } }, async (gw) => {
        const r = await readyz(gw);
        expect(r.status).toBe(200);
        expect(A!.log).toEqual([AUTHORS_PROBE]);
        expect(BR!.log).toEqual([BOOKS_PROBE]);
      });
    });
  });
});

describe('EB4: a dead non-authors origin is unready', () => {
  it('reviews on a closed port → 503 UNREACHABLE family reviews; the live origin still gets its one probe', async () => {
    await withBackends([all], async ([live]) => {
      await withGw({ restBaseUrl: live!.url, restBaseUrls: { reviews: CLOSED } }, async (gw) => {
        const r = await readyz(gw);
        expect(r.status).toBe(503);
        expect(r.body).toEqual(unready('DOWNSTREAM_UNREACHABLE', 'reviews'));
        expect(live!.log).toEqual([AUTHORS_PROBE]);
      });
    });
  });

  it('books on a closed port → 503 UNREACHABLE family books; the live origin still gets its one probe', async () => {
    await withBackends([all], async ([live]) => {
      await withGw({ restBaseUrl: live!.url, restBaseUrls: { books: CLOSED } }, async (gw) => {
        const r = await readyz(gw);
        expect(r.status).toBe(503);
        expect(r.body).toEqual(unready('DOWNSTREAM_UNREACHABLE', 'books'));
        expect(live!.log).toEqual([AUTHORS_PROBE]);
      });
    });
  });
});

describe('EB5: a dead authors origin on a split estate names its family', () => {
  it('authors on a closed port, rest live → 503 UNREACHABLE family authors; live origin probed via books', async () => {
    await withBackends([all], async ([live]) => {
      await withGw({ restBaseUrl: live!.url, restBaseUrls: { authors: CLOSED } }, async (gw) => {
        const r = await readyz(gw);
        expect(r.status).toBe(503);
        expect(r.body).toEqual(unready('DOWNSTREAM_UNREACHABLE', 'authors'));
        expect(live!.log).toEqual([BOOKS_PROBE]);
      });
    });
  });
});

describe('EB6: family appears only on a split estate', () => {
  it('two distinct origins: unready body has exactly status, code, family', async () => {
    await withSplit({}, async ({ gw, reviews }) => {
      reviews.mode = '500';
      const r = await readyz(gw);
      expect(r.status).toBe(503);
      expect(Object.keys(r.body).sort()).toEqual(['code', 'family', 'status']);
    });
  });

  it('one distinct origin (all families on the same failing URL): exactly status, code', async () => {
    await withBackends([all], async ([b]) => {
      b!.mode = 'bad';
      await withGw({ restBaseUrl: b!.url, restBaseUrls: { authors: b!.url, books: b!.url, reviews: b!.url } }, async (gw) => {
        const r = await readyz(gw);
        expect(r.status).toBe(503);
        expect(r.body).toEqual(unready('DOWNSTREAM_BAD_RESPONSE'));
        expect('family' in r.body).toBe(false);
      });
    });
  });

  it('a ready split estate body is exactly {"status":"ready"}', async () => {
    await withThree({}, async ({ gw }) => {
      const r = await readyz(gw);
      expect(r.body).toEqual(READY);
    });
  });
});

describe('EB7: codes match the GraphQL codes (family reviews)', () => {
  const cases: Array<[Mode, string]> = [
    ['500', 'DOWNSTREAM_ERROR'],
    ['bad', 'DOWNSTREAM_BAD_RESPONSE'],
    ['stall', 'DOWNSTREAM_TIMEOUT'],
  ];
  it.each(cases)('reviews origin in mode %s → /readyz 503 %s and a GraphQL client sees the same code', async (mode, code) => {
    await withSplit({ downstreamTimeoutMs: 300 }, async ({ gw, catalog, reviews }) => {
      reviews.mode = mode;
      const r = await readyz(gw);
      expect(r.status).toBe(503);
      expect(r.body).toEqual(unready(code, 'reviews'));
      expect(catalog.log).toEqual([AUTHORS_PROBE]);
      expect(reviews.log).toEqual([REVIEWS_PROBE]);
      // the GraphQL client gets the same code for the same failure
      const body = await post(gw, SAMPLE);
      const codes = (body.errors ?? []).map((e) => e.extensions?.code);
      expect(codes).toContain(code);
    });
  });

  it('books origin answering 500 → DOWNSTREAM_ERROR family books (other family, same mapping)', async () => {
    await withBackends([(p) => isAuthors(p) || isReviews(p), isBooks], async ([ar, b]) => {
      b!.mode = '500';
      await withGw({ restBaseUrl: ar!.url, restBaseUrls: { books: b!.url } }, async (gw) => {
        const r = await readyz(gw);
        expect(r.status).toBe(503);
        expect(r.body).toEqual(unready('DOWNSTREAM_ERROR', 'books'));
        expect(b!.log).toEqual([BOOKS_PROBE]);
      });
    });
  });
});

describe('EB8: several failures report the first family in authors, books, reviews order', () => {
  it('books closed + reviews 500 → UNREACHABLE family books', async () => {
    await withBackends([isAuthors, isReviews], async ([A, R]) => {
      R!.mode = '500';
      await withGw({ restBaseUrl: A!.url, restBaseUrls: { books: CLOSED, reviews: R!.url } }, async (gw) => {
        const r = await readyz(gw);
        expect(r.status).toBe(503);
        expect(r.body).toEqual(unready('DOWNSTREAM_UNREACHABLE', 'books'));
        expect(A!.log).toEqual([AUTHORS_PROBE]);
        expect(R!.log).toEqual([REVIEWS_PROBE]);
      });
    });
  });

  it('the earlier family fails SLOWLY (timeout) and the later one fast (500): still the earlier family', async () => {
    await withThree({ downstreamTimeoutMs: 300 }, async ({ gw, B, R }) => {
      B.mode = 'stall';
      R.mode = '500';
      const r = await readyz(gw);
      expect(r.status).toBe(503);
      expect(r.body).toEqual(unready('DOWNSTREAM_TIMEOUT', 'books'));
    });
  });

  it('authors slow (timeout) + books bad + reviews 500 → TIMEOUT family authors; every origin probed once', async () => {
    await withThree({ downstreamTimeoutMs: 300 }, async ({ gw, A, B, R }) => {
      A.mode = 'stall';
      B.mode = 'bad';
      R.mode = '500';
      const r = await readyz(gw);
      expect(r.status).toBe(503);
      expect(r.body).toEqual(unready('DOWNSTREAM_TIMEOUT', 'authors'));
      expect(A.log).toEqual([AUTHORS_PROBE]);
      expect(B.log).toEqual([BOOKS_PROBE]);
      expect(R.log).toEqual([REVIEWS_PROBE]);
    });
  });

  it('only the last family fails → that family (reviews bad, others fine)', async () => {
    await withThree({}, async ({ gw, R }) => {
      R.mode = 'bad';
      const r = await readyz(gw);
      expect(r.body).toEqual(unready('DOWNSTREAM_BAD_RESPONSE', 'reviews'));
    });
  });
});

describe('EB9: probes run concurrently, each with its own deadline', () => {
  it('a barrier that opens only once BOTH origins hold a probe still yields 200 (a serial check would time out)', async () => {
    await withSplit({ downstreamTimeoutMs: 2000 }, async ({ gw, catalog, reviews }) => {
      let open!: () => void;
      const opened = new Promise<void>((r) => (open = r));
      let arrived = 0;
      const gate = async () => {
        arrived += 1;
        if (arrived >= 2) open();
        await opened;
      };
      catalog.gate = gate;
      reviews.gate = gate;
      const r = await readyz(gw);
      expect(r.status).toBe(200);
      expect(r.body).toEqual(READY);
      expect(arrived).toBe(2);
      expect(catalog.log).toEqual([AUTHORS_PROBE]);
      expect(reviews.log).toEqual([REVIEWS_PROBE]);
    });
  });

  it('negative control for the barrier: with only one origin arriving, the probe times out', async () => {
    await withBackends([all], async ([b]) => {
      let open!: () => void;
      const opened = new Promise<void>((r) => (open = r));
      let arrived = 0;
      b!.gate = async () => {
        arrived += 1;
        if (arrived >= 2) open();
        await Promise.race([opened, new Promise<void>((r) => setTimeout(r, 1500))]);
      };
      await withGw({ restBaseUrl: b!.url, downstreamTimeoutMs: 300 }, async (gw) => {
        const r = await readyz(gw);
        expect(r.status).toBe(503);
        expect(r.body).toEqual(unready('DOWNSTREAM_TIMEOUT'));
      });
    });
  });

  it('a stalled reviews origin times out on its own deadline while the catalog probe answers', async () => {
    await withSplit({ downstreamTimeoutMs: 300 }, async ({ gw, catalog, reviews }) => {
      reviews.mode = 'stall';
      const r = await readyz(gw);
      expect(r.body).toEqual(unready('DOWNSTREAM_TIMEOUT', 'reviews'));
      expect(catalog.statuses).toEqual([200]);
    });
  });
});

describe('EB10: concurrent /readyz share one check; nothing is cached', () => {
  it('10 simultaneous probes → 1 request per origin, all 200; the next probe checks again', async () => {
    await withThree({}, async ({ gw, A, B, R, D }) => {
      const rs = await Promise.all(Array.from({ length: 10 }, () => readyz(gw)));
      for (const r of rs) {
        expect(r.status).toBe(200);
        expect(r.body).toEqual(READY);
      }
      expect(A.log).toEqual([AUTHORS_PROBE]);
      expect(B.log).toEqual([BOOKS_PROBE]);
      expect(R.log).toEqual([REVIEWS_PROBE]);
      const again = await readyz(gw);
      expect(again.status).toBe(200);
      expect(A.log).toEqual([AUTHORS_PROBE, AUTHORS_PROBE]);
      expect(B.log).toEqual([BOOKS_PROBE, BOOKS_PROBE]);
      expect(R.log).toEqual([REVIEWS_PROBE, REVIEWS_PROBE]);
      expect(D.log).toEqual([]);
    });
  });

  it('a reviews backend flipped from 500 to ok on the same URL is 503 then 200', async () => {
    await withThree({}, async ({ gw, R }) => {
      R.mode = '500';
      const bad = await readyz(gw);
      expect(bad.status).toBe(503);
      expect(bad.body).toEqual(unready('DOWNSTREAM_ERROR', 'reviews'));
      R.mode = 'ok';
      const good = await readyz(gw);
      expect(good.status).toBe(200);
      expect(good.body).toEqual(READY);
      expect(R.log).toEqual([REVIEWS_PROBE, REVIEWS_PROBE]);
    });
  });
});

describe('EB11: probe properties hold on every origin', () => {
  it('no forwarded x-tenant reaches any origin', async () => {
    await withThree({ forwardHeaders: ['x-tenant'] }, async ({ gw, A, B, R }) => {
      const r = await readyz(gw, { 'x-tenant': 't1' });
      expect(r.status).toBe(200);
      for (const b of [A, B, R]) {
        expect(b.headers).toHaveLength(1);
        for (const h of b.headers) expect(h['x-tenant']).toBeUndefined();
      }
    });
  });

  it('control: a GraphQL request with x-tenant does forward it (so the probe check above can fail)', async () => {
    await withThree({ forwardHeaders: ['x-tenant'] }, async ({ gw, A }) => {
      const res = await gw.fetch(
        new Request('http://gateway.local/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-tenant': 't1' },
          body: JSON.stringify({ query: '{ authors(first: 1) { edges { node { id } } } }' }),
        }),
      );
      expect(res.status).toBe(200);
      expect(A.headers.some((h) => h['x-tenant'] === 't1')).toBe(true);
    });
  });

  it('maxDownstreamCalls: 1 does not limit the probes: 3 probes, 200 ready', async () => {
    await withThree({ maxDownstreamCalls: 1 }, async ({ gw, A, B, R }) => {
      const r = await readyz(gw);
      expect(r.status).toBe(200);
      expect(r.body).toEqual(READY);
      expect([...A.log, ...B.log, ...R.log]).toEqual([AUTHORS_PROBE, BOOKS_PROBE, REVIEWS_PROBE]);
    });
  });

  it('no onDownstreamCall event for any probe (ready and unready)', async () => {
    const events: DownstreamCallEvent[] = [];
    await withThree({ onDownstreamCall: (e) => events.push(e) }, async ({ gw, R }) => {
      expect((await readyz(gw)).status).toBe(200);
      R.mode = '500';
      expect((await readyz(gw)).status).toBe(503);
      await new Promise((r) => setTimeout(r, 20));
      expect(events).toEqual([]);
      // control: GraphQL calls do fire events
      await post(gw, '{ authors(first: 1) { edges { node { id } } } }');
      await new Promise((r) => setTimeout(r, 20));
      expect(events.length).toBeGreaterThan(0);
    });
  });

  it('after close() resolves, /readyz answers 503 with 0 requests to any origin', async () => {
    await withBackends([isAuthors, isBooks, isReviews, all], async ([A, B, R, D]) => {
      const gw = createGateway({ restBaseUrl: D!.url, restBaseUrls: { authors: A!.url, books: B!.url, reviews: R!.url } });
      await gw.close();
      const res = await gw.fetch('http://gateway.local/readyz');
      expect(res.status).toBe(503);
      for (const b of [A!, B!, R!, D!]) expect(b.log).toEqual([]);
    });
  });
});

describe('EB12: the N+1 guard is unchanged on the split estate', () => {
  it('SAMPLE costs 3 batched and 21 under NAIVE', async () => {
    await withSplit({}, async ({ gw }) => {
      const b = await post(gw, SAMPLE);
      expect(b.errors).toBeUndefined();
      expect(totalOf(b)).toBe(3);
    });
    await withSplit({ loaderOptions: NAIVE }, async ({ gw }) => {
      const b = await post(gw, SAMPLE);
      expect(b.errors).toBeUndefined();
      expect(totalOf(b)).toBe(21);
    });
  });

  it('/readyz before, during and after SAMPLE adds nothing to extensions.downstreamCalls', async () => {
    await withSplit({}, async ({ gw, catalog, reviews }) => {
      expect((await readyz(gw)).status).toBe(200);
      const [b, r] = await Promise.all([post(gw, SAMPLE), readyz(gw)]);
      expect(r.status).toBe(200);
      expect(b.errors).toBeUndefined();
      expect(totalOf(b)).toBe(3);
      expect((await readyz(gw)).status).toBe(200);
      const b2 = await post(gw, SAMPLE);
      expect(totalOf(b2)).toBe(3);
      // 3 probe rounds: 3 authors probes on catalog, 3 reviews probes on reviews
      expect(catalog.log.filter((l) => l === AUTHORS_PROBE)).toHaveLength(3);
      expect(reviews.log.filter((l) => l === REVIEWS_PROBE)).toHaveLength(3);
    });
  });
});

// ------------------------------------------------------------- docs helpers
function tableRow(anchor: string, key: string): string {
  const at = README.indexOf(anchor);
  expect(at).toBeGreaterThanOrEqual(0);
  const row = README.slice(at)
    .split('\n')
    .filter((l) => l.startsWith(`| \`${key}\` |`));
  expect(row.length).toBeGreaterThanOrEqual(1);
  return row[0]!;
}

function sectionAfter(heading: string): string {
  const at = README.indexOf(heading);
  expect(at).toBeGreaterThanOrEqual(0);
  const rest = README.slice(at + heading.length);
  const next = rest.search(/\n#{2,3} /);
  return next < 0 ? rest : rest.slice(0, next);
}

describe('EB13: docs tell the truth', () => {
  it('GatewayOptions restBaseUrls row: no "probes only the authors origin", has "`/readyz` probes every distinct origin"', () => {
    const r = tableRow('**`GatewayOptions`**', 'restBaseUrls');
    expect(r).not.toContain('probes only the authors origin');
    expect(r).toContain('`/readyz` probes every distinct origin');
  });

  it('README "Readiness probe" section states the routes, the sentinel, family (split only) and the order', () => {
    const s = sectionAfter('### Readiness probe');
    expect(s).toContain('GET /authors?offset=0&limit=1');
    expect(s).toContain('GET /books/by-ids?ids=__readyz__');
    expect(s).toContain('GET /reviews/by-book?bookIds=__readyz__');
    expect(s).toContain('__readyz__');
    expect(s).toMatch(/`family`/);
    expect(s).toMatch(/split estate/i);
    expect(s).toMatch(/`authors`, `books`, `reviews`/);
    expect(s).not.toContain('probes only the authors origin');
  });

  it('restBaseUrls TSDoc in src/gateway/server.ts names the sentinel and family and drops "only the authors origin"', () => {
    const src = readFileSync(resolve(root, 'src/gateway/server.ts'), 'utf8');
    expect(src).toContain('__readyz__');
    expect(src).toMatch(/family/);
    expect(src).not.toMatch(/probes only the authors origin/);
  });

  it('README §8 lists this file; badge, count line and file count agree', async () => {
    const at = README.indexOf('## 8. Testing');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(README.slice(at).includes('(`test_iter120_behavior.test.ts`)')).toBe(true);
    const badge = /tests-(\d+)%20passing/.exec(README);
    const line = /`npm test` — (\d+) tests across (\d+) files/.exec(README);
    expect(badge).not.toBeNull();
    expect(line).not.toBeNull();
    expect(badge![1]).toBe(line![1]);
    const { readdirSync } = await import('node:fs');
    const files = readdirSync(dirname(fileURLToPath(import.meta.url))).filter((f) => f.endsWith('.test.ts')).length;
    expect(Number(line![2])).toBe(files);
  });

  it('n-plus-1.test.ts still pins 21 naive vs 3 batched', () => {
    const src = readFileSync(resolve(root, 'test/n-plus-1.test.ts'), 'utf8');
    expect(src).toMatch(/toBe\(21\)/);
    expect(src).toMatch(/toBe\(3\)/);
  });
});
