import { describe, it, expect } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, NAIVE, type GatewayOptions, type DownstreamCallEvent } from '../src/lib';
import { OPTION_ENV } from '../src/cli';

/**
 * iter-119: `createGateway({ restBaseUrls: { authors?, books?, reviews? } })`
 * routes each downstream path family (first path segment) to its own REST
 * origin; unset families fall back to `restBaseUrl` (PRODUCT row 150).
 *
 * Black-box: every backend is a bundled `buildBackend` Fastify app on
 * 127.0.0.1 port 0 with an `onRequest` hook (added before `listen`) that
 * records `METHOD path` and answers 404 for paths outside its family set.
 * The gateway is driven in-process through `createGateway(...).fetch`.
 * No wall-clock bounds (H2), no git/sha pins (H1).
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(resolve(root, 'README.md'), 'utf8');

const SAMPLE = '{ authors(first: 10) { edges { node { name books { title reviews { rating } } } } } }';
/** Same downstream URLs as SAMPLE, plus ids so a specific book can be located. */
const SAMPLE_IDS = '{ authors(first: 10) { edges { node { id name books { id title reviews { id rating } } } } } }';
const WRITE_AUTH = { authorization: 'Bearer user:42:read,write' };
const ADD_REVIEW = 'mutation { addReview(bookId:"a1-b1", rating:5, body:"x") { id } }';
const CLOSED = 'http://127.0.0.1:1';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Gw = ReturnType<typeof createGateway>;
type Body = { data?: any; errors?: Array<{ message: string; extensions?: Record<string, any> }>; extensions?: any };

type Backend = {
  url: string;
  /** `METHOD pathname` for every request seen (served or refused). */
  log: string[];
  /** raw `req.url` (with query string) for every request seen. */
  raw: string[];
  /** response status codes sent. */
  statuses: number[];
  close: () => Promise<void>;
};

const pathOf = (u: string) => new URL(u, 'http://x').pathname;

/** Start a bundled backend that serves only paths for which `serves(path)` is true; others 404. */
async function startBackend(serves: (path: string) => boolean): Promise<Backend> {
  const app: FastifyInstance = buildBackend({}).app;
  const log: string[] = [];
  const raw: string[] = [];
  const statuses: number[] = [];
  app.addHook('onRequest', async (req, reply) => {
    const p = pathOf(req.url);
    log.push(`${req.method} ${p}`);
    raw.push(req.url);
    if (!serves(p)) {
      reply.code(404).send({ error: 'not served by this origin' });
      return reply;
    }
  });
  app.addHook('onResponse', async (_req, reply) => {
    statuses.push(reply.statusCode);
  });
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  return {
    url,
    log,
    raw,
    statuses,
    close: async () => {
      const closing = app.close();
      app.server.closeAllConnections();
      await closing;
    },
  };
}

const isCatalog = (p: string) => p.startsWith('/authors') || p.startsWith('/books');
const isReviews = (p: string) => p.startsWith('/reviews');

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

async function post(gw: Gw, query: string, headers: Record<string, string> = {}): Promise<Body> {
  const res = await gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
      body: JSON.stringify({ query }),
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Body;
}

const totalOf = (b: Body) => b.extensions?.downstreamCalls?.total as number;

/** Split estate (EB2): catalog = restBaseUrl, reviews = restBaseUrls.reviews. */
async function withSplit<T>(
  extra: Omit<GatewayOptions, 'restBaseUrl'>,
  fn: (env: { gw: Gw; catalog: Backend; reviews: Backend }) => Promise<T>,
): Promise<T> {
  return withBackends([isCatalog, isReviews], async ([catalog, reviews]) =>
    withGw({ restBaseUrl: catalog!.url, ...extra, restBaseUrls: { reviews: reviews!.url, ...(extra.restBaseUrls ?? {}) } }, (gw) =>
      fn({ gw, catalog: catalog!, reviews: reviews! }),
    ),
  );
}

/** SAMPLE data from a plain single-origin gateway (the reference). */
async function singleOriginSample(): Promise<Body> {
  return withBackends([() => true], async ([b]) => withGw({ restBaseUrl: b!.url }, (gw) => post(gw, SAMPLE)));
}

function bookReviews(body: Body, authorId: string, bookId: string): unknown[] {
  const author = body.data.authors.edges.map((e: any) => e.node).find((n: any) => n.id === authorId);
  expect(author, `author ${authorId}`).toBeTruthy();
  const book = author.books.find((b: any) => b.id === bookId);
  expect(book, `book ${bookId}`).toBeTruthy();
  return book.reviews as unknown[];
}

// ------------------------------------------------------------------- EBs ---

describe('EB1: unset restBaseUrls = unchanged single-origin behaviour', () => {
  it.each([
    ['omitted', {}],
    ['{}', { restBaseUrls: {} }],
    ['all keys undefined', { restBaseUrls: { authors: undefined, books: undefined, reviews: undefined } }],
  ] as Array<[string, Omit<GatewayOptions, 'restBaseUrl'>]>)('%s: SAMPLE full data at 3 calls, 21 under NAIVE', async (_n, extra) => {
    await withBackends([() => true], async ([b]) => {
      const ref = await withGw({ restBaseUrl: b!.url }, (gw) => post(gw, SAMPLE));
      const batched = await withGw({ restBaseUrl: b!.url, ...extra }, (gw) => post(gw, SAMPLE));
      expect(batched.errors).toBeUndefined();
      expect(batched.data.authors.edges.length).toBeGreaterThan(0);
      expect(batched.data).toEqual(ref.data);
      expect(totalOf(batched)).toBe(3);
      const naive = await withGw({ restBaseUrl: b!.url, ...extra, loaderOptions: NAIVE }, (gw) => post(gw, SAMPLE));
      expect(naive.errors).toBeUndefined();
      expect(naive.data).toEqual(ref.data);
      expect(totalOf(naive)).toBe(21);
      expect(b!.statuses.every((s) => s < 400)).toBe(true);
    });
  });
});

describe('EB2: split estate read', () => {
  it('SAMPLE has the single-origin data at 3 calls; each origin sees only its family; no 404', async () => {
    const ref = await singleOriginSample();
    expect(ref.errors).toBeUndefined();
    await withSplit({}, async ({ gw, catalog, reviews }) => {
      const body = await post(gw, SAMPLE);
      expect(body.errors).toBeUndefined();
      expect(body.data).toEqual(ref.data);
      expect(totalOf(body)).toBe(3);
      await sleep(10);
      expect([...catalog.log].sort()).toEqual(['GET /authors', 'GET /books/by-author']);
      expect(reviews.log).toEqual(['GET /reviews/by-book']);
      expect(catalog.statuses).not.toContain(404);
      expect(reviews.statuses).not.toContain(404);
    });
  });

  it('negative control: at the same split estate WITHOUT restBaseUrls the sample fails (reviews 404 at catalog)', async () => {
    await withBackends([isCatalog, isReviews], async ([catalog, reviews]) => {
      const body = await withGw({ restBaseUrl: catalog!.url }, (gw) => post(gw, SAMPLE));
      expect(body.errors?.length ?? 0).toBeGreaterThan(0);
      expect(catalog!.statuses).toContain(404);
      expect(reviews!.log).toEqual([]);
    });
  });
});

describe('EB3: split estate under NAIVE', () => {
  it('SAMPLE at 21 calls, every request on its family origin, no 404', async () => {
    await withSplit({ loaderOptions: NAIVE }, async ({ gw, catalog, reviews }) => {
      const body = await post(gw, SAMPLE);
      expect(body.errors).toBeUndefined();
      expect(totalOf(body)).toBe(21);
      await sleep(10);
      expect(catalog.log.length).toBeGreaterThan(0);
      expect(reviews.log.length).toBeGreaterThan(0);
      for (const l of catalog.log) expect(l, l).toMatch(/^[A-Z]+ \/(authors|books)/);
      for (const l of reviews.log) expect(l, l).toMatch(/^[A-Z]+ \/reviews/);
      expect(catalog.log.length + reviews.log.length).toBe(21);
      expect(catalog.statuses).not.toContain(404);
      expect(reviews.statuses).not.toContain(404);
    });
  });
});

describe('EB4: split estate write', () => {
  it('addReview lands on the reviews origin as exactly one POST /reviews and is read back', async () => {
    await withSplit({}, async ({ gw, catalog, reviews }) => {
      const w = await post(gw, ADD_REVIEW, WRITE_AUTH);
      expect(w.errors).toBeUndefined();
      const id = w.data?.addReview?.id as string;
      expect(typeof id).toBe('string');
      expect(id.length).toBeGreaterThan(0);
      await sleep(10);
      expect(reviews.log.filter((l) => l === 'POST /reviews')).toHaveLength(1);
      expect(reviews.log.filter((l) => l.startsWith('POST '))).toHaveLength(1);
      expect(catalog.log.filter((l) => l.startsWith('POST '))).toEqual([]);
      const r = await post(gw, '{ book(id:"a1-b1") { reviews { id } } }');
      expect(r.errors).toBeUndefined();
      expect(r.data.book.reviews.map((x: { id: string }) => x.id)).toContain(id);
      expect(catalog.statuses).not.toContain(404);
      expect(reviews.statuses).not.toContain(404);
    });
  });
});

describe('EB5: three origins, fallback unused', () => {
  const authorsOnly = (p: string) => p.startsWith('/authors');
  const booksOnly = (p: string) => p.startsWith('/books');
  const nothing = () => false;

  it('SAMPLE at 3 calls, each origin sees only its route, fallback sees 0; root lookups hit by-ids', async () => {
    const ref = await singleOriginSample();
    await withBackends([authorsOnly, booksOnly, isReviews, nothing], async ([a, bk, rv, fb]) => {
      await withGw(
        { restBaseUrl: fb!.url, restBaseUrls: { authors: a!.url, books: bk!.url, reviews: rv!.url } },
        async (gw) => {
          const body = await post(gw, SAMPLE);
          expect(body.errors).toBeUndefined();
          expect(body.data).toEqual(ref.data);
          expect(totalOf(body)).toBe(3);
          await sleep(10);
          expect(a!.log).toEqual(['GET /authors']);
          expect(bk!.log).toEqual(['GET /books/by-author']);
          expect(rv!.log).toEqual(['GET /reviews/by-book']);
          expect(fb!.log).toEqual([]);

          const au = await post(gw, '{ author(id:"a1"){ name } }');
          expect(au.errors).toBeUndefined();
          expect(typeof au.data.author.name).toBe('string');
          const bo = await post(gw, '{ book(id:"a1-b1"){ title } }');
          expect(bo.errors).toBeUndefined();
          expect(typeof bo.data.book.title).toBe('string');
          await sleep(10);
          expect(a!.log).toEqual(['GET /authors', 'GET /authors/by-ids']);
          expect(bk!.log).toEqual(['GET /books/by-author', 'GET /books/by-ids']);
          expect(fb!.log).toEqual([]);
          for (const b of [a!, bk!, rv!]) expect(b.statuses).not.toContain(404);
        },
      );
    });
  });
});

describe('EB6: a path prefix on a family origin is kept', () => {
  it.each([
    ['trailing slash', '/svc/'],
    ['no trailing slash', '/svc'],
  ])('%s: reviews arrive at /svc/reviews/by-book with bookIds in the query', async (_n, prefix) => {
    await withBackends([isCatalog, () => true], async ([catalog, origin]) => {
      await withGw({ restBaseUrl: catalog!.url, restBaseUrls: { reviews: `${origin!.url}${prefix}` } }, async (gw) => {
        await post(gw, SAMPLE);
        await sleep(10);
        const rev = origin!.raw.filter((u) => pathOf(u).includes('reviews'));
        expect(rev).toHaveLength(1);
        expect(pathOf(rev[0]!)).toBe('/svc/reviews/by-book');
        const ids = new URL(rev[0]!, 'http://x').searchParams.get('bookIds');
        expect(ids).toBeTruthy();
        expect(ids!.split(',')).toContain('a1-b1');
        expect(catalog!.log.some((l) => l.includes('reviews'))).toBe(false);
      });
    });
  });
});

describe('EB7: shape validation', () => {
  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'http://127.0.0.1:1'],
    ['a number', 42],
  ])('%s → TypeError "restBaseUrls must be an object..." with no downstream request', async (_n, value) => {
    await withBackends([() => true], async ([b]) => {
      let err: unknown;
      try {
        createGateway({ restBaseUrl: b!.url, restBaseUrls: value } as unknown as GatewayOptions);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(TypeError);
      expect((err as Error).message.startsWith('restBaseUrls must be an object')).toBe(true);
      await sleep(10);
      expect(b!.log).toEqual([]);
    });
  });

  it.each(['review', 'foo', 'Authors'])('unknown key %s → TypeError naming restBaseUrls.<key> and the allowed keys', (key) => {
    let err: unknown;
    try {
      createGateway({ restBaseUrl: CLOSED, restBaseUrls: { [key]: 'http://127.0.0.1:2' } } as unknown as GatewayOptions);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TypeError);
    expect((err as Error).message).toContain(`restBaseUrls.${key}`);
    expect((err as Error).message).toContain('authors, books, reviews');
  });

  it('an unknown key next to valid ones still throws', () => {
    expect(() =>
      createGateway({ restBaseUrl: CLOSED, restBaseUrls: { reviews: 'http://127.0.0.1:2', foo: 'http://127.0.0.1:3' } } as unknown as GatewayOptions),
    ).toThrow(TypeError);
  });
});

describe('EB8: value validation per family', () => {
  const families = ['authors', 'books', 'reviews'] as const;
  const bad: Array<[string, unknown]> = [
    ['a number', 123],
    ['an object', {}],
    ['a relative URL', '/api'],
    ['a non-http(s) URL', 'ftp://h'],
  ];
  for (const fam of families) {
    it.each(bad)(`${fam}: %s → TypeError "restBaseUrls.${fam} must be an absolute http(s) URL"`, (_n, value) => {
      let err: unknown;
      try {
        createGateway({ restBaseUrl: CLOSED, restBaseUrls: { [fam]: value } } as unknown as GatewayOptions);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(TypeError);
      expect((err as Error).message).toContain(`restBaseUrls.${fam} must be an absolute http(s) URL`);
    });

    it(`${fam}: userinfo → TypeError "must not contain credentials" without echoing the secret`, () => {
      let err: unknown;
      try {
        createGateway({ restBaseUrl: CLOSED, restBaseUrls: { [fam]: 'http://u:s3cret@127.0.0.1:1' } } as unknown as GatewayOptions);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(TypeError);
      expect((err as Error).message).toContain(`restBaseUrls.${fam} must not contain credentials`);
      expect((err as Error).message).not.toContain('s3cret');
    });

    it(`${fam}: a valid http and https URL is accepted`, async () => {
      for (const u of ['http://127.0.0.1:2/base/', 'https://reviews.example/v2']) {
        const gw = createGateway({ restBaseUrl: CLOSED, restBaseUrls: { [fam]: u } });
        await gw.close();
      }
    });
  }
});

describe('EB9: TTL cache across origins', () => {
  it('repeat SAMPLE costs 0, a write clears the cache and the new review shows up', async () => {
    await withSplit({ downstreamCacheTtlMs: 60000 }, async ({ gw }) => {
      const first = await post(gw, SAMPLE_IDS);
      expect(first.errors).toBeUndefined();
      expect(totalOf(first)).toBe(3);
      const before = bookReviews(first, 'a1', 'a1-b1').length;

      const second = await post(gw, SAMPLE_IDS);
      expect(second.errors).toBeUndefined();
      expect(second.data).toEqual(first.data);
      expect(totalOf(second)).toBe(0);
      const plain = await post(gw, SAMPLE);
      expect(plain.errors).toBeUndefined();
      expect(totalOf(plain)).toBe(0);

      const w = await post(gw, ADD_REVIEW, WRITE_AUTH);
      expect(w.errors).toBeUndefined();
      expect(w.data.addReview.id).toBeTruthy();

      const after = await post(gw, SAMPLE_IDS);
      expect(after.errors).toBeUndefined();
      expect(totalOf(after)).toBeGreaterThan(0);
      expect(bookReviews(after, 'a1', 'a1-b1').length).toBe(before + 1);
    });
  });
});

describe('EB10: /readyz probes every distinct origin', () => {
  it('split estate: /readyz is 200 with GET /authors on catalog and one GET /reviews/by-book on reviews', async () => {
    await withSplit({}, async ({ gw, catalog, reviews }) => {
      const res = await gw.fetch('http://gateway.local/readyz');
      expect(res.status).toBe(200);
      await sleep(10);
      expect(catalog.log).toContain('GET /authors');
      expect(reviews.log).toEqual(['GET /reviews/by-book']);
    });
  });

  it('authors on a closed port + healthy restBaseUrl → 503 DOWNSTREAM_UNREACHABLE; the healthy origin is not probed', async () => {
    await withBackends([() => true], async ([b]) => {
      await withGw({ restBaseUrl: b!.url, restBaseUrls: { authors: CLOSED } }, async (gw) => {
        const res = await gw.fetch('http://gateway.local/readyz');
        expect(res.status).toBe(503);
        const json = (await res.json()) as { code?: string };
        expect(json.code).toBe('DOWNSTREAM_UNREACHABLE');
        await sleep(10);
        expect(b!.log.filter((l) => l.startsWith('GET /authors'))).toEqual([]);
      });
    });
  });

  it('control: reviews on a closed port makes /readyz 503 with family reviews', async () => {
    await withBackends([() => true], async ([b]) => {
      await withGw({ restBaseUrl: b!.url, restBaseUrls: { reviews: CLOSED } }, async (gw) => {
        const res = await gw.fetch('http://gateway.local/readyz');
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ status: 'unready', code: 'DOWNSTREAM_UNREACHABLE', family: 'reviews' });
      });
    });
  });
});

describe('EB11: hook route carries no origin', () => {
  it('onDownstreamCall routes are the bare templates on a split estate', async () => {
    const events: DownstreamCallEvent[] = [];
    await withSplit({ onDownstreamCall: (e) => events.push(e) }, async ({ gw }) => {
      const body = await post(gw, SAMPLE);
      expect(body.errors).toBeUndefined();
      await sleep(20);
    });
    expect(events.map((e) => e.route).sort()).toEqual(['/authors', '/books/by-author', '/reviews/by-book']);
    for (const e of events) expect(e.outcome).toBe('ok');
  });

  it('with a /svc prefix on the reviews origin the route is still /reviews/by-book', async () => {
    const events: DownstreamCallEvent[] = [];
    await withBackends([isCatalog, isReviews], async ([catalog]) => {
      // reviews origin with a prefix; whatever it answers, the route template must stay bare
      await withBackends([() => true], async ([pref]) => {
        await withGw(
          { restBaseUrl: catalog!.url, restBaseUrls: { reviews: `${pref!.url}/svc` }, onDownstreamCall: (e) => events.push(e) },
          async (gw) => {
            await post(gw, SAMPLE);
            await sleep(20);
          },
        );
      });
    });
    expect(events.map((e) => e.route)).toContain('/reviews/by-book');
    for (const e of events) expect(e.route.startsWith('/svc')).toBe(false);
    for (const e of events) expect(e.route.includes('127.0.0.1')).toBe(false);
  });
});

// ---------------------------------------------------------------- README helpers
function tableAfter(anchor: string): string[] {
  const at = README.indexOf(anchor);
  expect(at).toBeGreaterThanOrEqual(0);
  const lines = README.slice(at).split('\n');
  const start = lines.findIndex((l) => l.startsWith('|'));
  expect(start).toBeGreaterThan(0);
  const rows: string[] = [];
  for (let i = start + 2; i < lines.length && lines[i]!.startsWith('|'); i++) rows.push(lines[i]!);
  return rows;
}

describe('EB12: library-only + docs', () => {
  it('OPTION_ENV.restBaseUrls is null', () => {
    expect(Object.prototype.hasOwnProperty.call(OPTION_ENV, 'restBaseUrls')).toBe(true);
    expect((OPTION_ENV as Record<string, string | null>).restBaseUrls).toBeNull();
  });

  it('README GatewayOptions table has a restBaseUrls row with keys, fallback, family rule, forwardHeaders and /readyz', () => {
    const rows = tableAfter('**`GatewayOptions`**');
    const row = rows.filter((r) => r.startsWith('| `restBaseUrls` |'));
    expect(row).toHaveLength(1);
    const r = row[0]!;
    for (const k of ['authors', 'books', 'reviews']) expect(r).toContain(k);
    expect(r).toMatch(/unset families use `restBaseUrl`/);
    expect(r).toMatch(/first path segment/);
    expect(r).toContain('forwardHeaders');
    expect(r).toMatch(/every origin/);
    expect(r).toMatch(/`\/readyz` probes every distinct origin/);
  });

  it('the GatewayOptions table has exactly 18 rows (rateLimit, iter-125)', () => {
    expect(tableAfter('**`GatewayOptions`**')).toHaveLength(18);
  });

  it('README §8 lists this file', () => {
    expect(README.includes('(`test_iter119_behavior.test.ts`)')).toBe(true);
  });
});

describe('EB13: N+1 oracle intact', () => {
  it('n-plus-1.test.ts still asserts 21 naive vs 3 batched', () => {
    const src = readFileSync(resolve(root, 'test/n-plus-1.test.ts'), 'utf8');
    expect(src).toMatch(/toBe\(21\)/);
    expect(src).toMatch(/toBe\(3\)/);
    expect(src).not.toMatch(/restBaseUrls/);
  });

  it('live: one origin, 21 naive vs 3 batched with identical data', async () => {
    await withBackends([() => true], async ([b]) => {
      const naive = await withGw({ restBaseUrl: b!.url, loaderOptions: NAIVE }, (gw) => post(gw, SAMPLE));
      const batched = await withGw({ restBaseUrl: b!.url }, (gw) => post(gw, SAMPLE));
      expect(totalOf(naive)).toBe(21);
      expect(totalOf(batched)).toBe(3);
      expect(batched.data).toEqual(naive.data);
    });
  });
});
