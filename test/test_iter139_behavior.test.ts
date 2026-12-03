import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createServer, type Server } from 'node:http';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend } from '../src/rest-backend/server';
import { AUTHORS, BOOKS, REVIEWS } from '../src/rest-backend/data';
import { createGateway, type GatewayOptions } from '../src/lib';
import { CONTRACT_ROUTES, checkBackend, runCheckBackend } from '../src/check-backend';
import { BENCHMARK_QUERY } from '../benchmark/benchmark';

/**
 * iter-139: check-backend probes `GET /reviews/by-ids` as its 6th contract
 * route, seeded from the first `/reviews/by-book` row, or with the sentinel
 * id `check-backend-probe` when that list is empty (PRODUCT row 178).
 *
 * Black-box, all in-process on 127.0.0.1 port 0: the bundled Fastify backend
 * (with an `onRequest` URL log) and tiny node:http fakes that serve the
 * contract from the bundled dataset, each breaking only `/reviews/by-ids` (or
 * one upstream route). Request logs are the downstream call-count oracle.
 * No wall-clock bound (H2), no sha or line pin (H1).
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');

const ROUTES = ['/authors', '/authors/by-ids', '/books/by-author', '/books/by-ids', '/reviews/by-book', '/reviews/by-ids'] as const;
type Route = (typeof ROUTES)[number];
type Row = Record<string, unknown>;
type Reply = { status?: number; body?: unknown };
type Hook = (q: URLSearchParams, correct: unknown) => Reply;
type Seen = { path: string; query: Record<string, string> };
type Fake = { url: string; seen: Seen[]; bodies: Array<{ path: string; body: unknown }>; close(): Promise<void> };
type RouteResult = { route: string; ok: boolean; problem: string | null };
type Report = { ok: boolean; routes: RouteResult[] };

const SENTINEL = 'check-backend-probe';
const BY_IDS = '/reviews/by-ids';

function correctBody(route: Route, q: URLSearchParams): unknown {
  const list = (k: string): string[] => (q.get(k) ?? '').split(',').filter(Boolean);
  switch (route) {
    case '/authors': {
      const o = Number(q.get('offset') ?? 0);
      const l = Number(q.get('limit') ?? 10);
      return { items: AUTHORS.slice(o, o + l), total: AUTHORS.length };
    }
    case '/authors/by-ids':
      return AUTHORS.filter((a) => list('ids').includes(a.id));
    case '/books/by-author':
      return BOOKS.filter((b) => list('authorIds').includes(b.authorId));
    case '/books/by-ids':
      return BOOKS.filter((b) => list('ids').includes(b.id));
    case '/reviews/by-book':
      return REVIEWS.filter((r) => list('bookIds').includes(r.bookId));
    case '/reviews/by-ids':
      return REVIEWS.filter((r) => list('ids').includes(r.id));
  }
}

const fakes: Fake[] = [];

async function fake(hooks: Partial<Record<Route, Hook>> = {}, prefix = ''): Promise<Fake> {
  const seen: Seen[] = [];
  const bodies: Array<{ path: string; body: unknown }> = [];
  const server: Server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://fake.local');
    seen.push({ path: u.pathname, query: Object.fromEntries(u.searchParams) });
    let p: string | null = u.pathname;
    if (prefix) p = u.pathname.startsWith(prefix + '/') ? u.pathname.slice(prefix.length) : null;
    const route = ROUTES.find((r) => r === p);
    if (!route) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not found"}');
      return;
    }
    const c = structuredClone(correctBody(route, u.searchParams));
    const hook = hooks[route];
    const r: Reply = hook ? hook(u.searchParams, c) : { body: c };
    bodies.push({ path: route, body: r.body });
    res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(r.body ?? { error: 'x' }));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no address');
  const f: Fake = {
    url: `http://127.0.0.1:${addr.port}`,
    seen,
    bodies,
    close: () =>
      new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
  fakes.push(f);
  return f;
}

const notFound: Hook = () => ({ status: 404, body: { error: 'not found' } });
const mapRows =
  (fn: (r: Row) => Row): Hook =>
  (_q, c) => ({ body: (c as Row[]).map(fn) });

function mkIo() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

function route(rep: Report, name: Route): RouteResult {
  const r = rep.routes.find((x) => x.route === name);
  if (r === undefined) throw new Error(`route ${name} missing from report`);
  return r;
}

async function check(url: string): Promise<Report> {
  const rep = (await checkBackend(url)) as unknown as Report;
  expect(rep.routes.map((r) => r.route)).toEqual([...ROUTES]);
  expect(rep.ok).toBe(rep.routes.every((r) => r.ok));
  return rep;
}

/** The seeded id: the first row the fake actually returned from /reviews/by-book. */
function seedOf(f: Fake): string {
  const b = f.bodies.find((x) => x.path === '/reviews/by-book');
  const rows = (b?.body ?? []) as Array<{ id: string }>;
  const first = rows[0];
  if (first === undefined) throw new Error('no /reviews/by-book row');
  return first.id;
}

const byIdsSeen = (f: Fake) => f.seen.filter((s) => s.path.endsWith(BY_IDS));

function expectFirstFivePass(rep: Report): void {
  expect(rep.routes.slice(0, 5)).toEqual(ROUTES.slice(0, 5).map((r) => ({ route: r, ok: true, problem: null })));
}

let app: FastifyInstance;
let bundledUrl = '';
const bundledLog: string[] = [];
let spawned: Promise<{ code: number; stdout: string; stderr: string }>;

beforeAll(async () => {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.REST_BASE_URL;
  spawned = new Promise((ok) => {
    execFile('npm', ['run', '--silent', 'check-backend'], { cwd: root, env, timeout: 30_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 99) : 0;
      ok({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
  app = buildBackend({ latencyMs: 0 }).app;
  app.addHook('onRequest', async (req) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (p === '/health' || p.startsWith('/__stats')) return;
    bundledLog.push(`${req.method} ${req.url}`);
  });
  bundledUrl = (await app.listen({ port: 0, host: '127.0.0.1' })).replace(/\/$/, '');
});

afterAll(async () => {
  await Promise.all(fakes.map((f) => f.close()));
  const closing = app.close();
  app.server.closeAllConnections();
  await closing;
});

// ---------- EB1 ----------
describe('EB1 - CONTRACT_ROUTES', () => {
  it('deep-equals the 6 routes in order, /reviews/by-ids last', () => {
    expect([...CONTRACT_ROUTES]).toEqual([...ROUTES]);
  });
});

// ---------- EB2 ----------
describe('EB2 - the bundled backend passes 6/6 with exactly 6 requests', () => {
  it('ok, 6 passing routes, 1 request per route, 6th = GET /reviews/by-ids?ids=<first by-book row>', async () => {
    const mark = bundledLog.length;
    const rep = await check(bundledUrl);
    const calls = bundledLog.slice(mark);
    expect(rep.ok).toBe(true);
    expect(rep.routes).toEqual(ROUTES.map((r) => ({ route: r, ok: true, problem: null })));
    expect(calls).toHaveLength(6);
    expect(calls.map((c) => new URL(c.split(' ')[1] ?? '', 'http://x').pathname)).toEqual([...ROUTES]);
    for (const c of calls) expect(c.startsWith('GET ')).toBe(true);
    // Re-fetch the exact /reviews/by-book request to learn what the backend returned.
    const byBook = calls[4]?.split(' ')[1] ?? '';
    const rows = (await (await fetch(bundledUrl + byBook)).json()) as Array<{ id: string }>;
    expect(rows.length).toBeGreaterThan(0);
    const sixth = new URL(calls[5]?.split(' ')[1] ?? '', 'http://x');
    expect(sixth.pathname).toBe(BY_IDS);
    expect(Object.fromEntries(sixth.searchParams)).toEqual({ ids: rows[0]?.id });
  });

  it('the correct fake also passes and its 6th request carries the first returned review id', async () => {
    const f = await fake();
    const rep = await check(f.url);
    expect(rep.ok).toBe(true);
    expect(f.seen).toHaveLength(6);
    expect(f.seen[5]).toEqual({ path: BY_IDS, query: { ids: seedOf(f) } });
  });

  it('"first" means first RETURNED: a reversed /reviews/by-book moves the seed', async () => {
    const f = await fake({ '/reviews/by-book': (_q, c) => ({ body: [...(c as Row[])].reverse() }) });
    const rep = await check(f.url);
    expect(rep.ok).toBe(true);
    const seed = seedOf(f);
    const normal = await fake();
    await check(normal.url);
    expect(seed).not.toBe(seedOf(normal));
    expect(f.seen[5]).toEqual({ path: BY_IDS, query: { ids: seed } });
  });
});

// ---------- EB3 ----------
describe('EB3 - human output', () => {
  it('runCheckBackend([], {}) resolves 0: Checking line, 6 PASS lines in order, last line 6/6', async () => {
    const { io, out } = mkIo();
    await expect(runCheckBackend([], {}, io)).resolves.toBe(0);
    expect(out).toHaveLength(8);
    expect(out[0]?.startsWith('Checking ')).toBe(true);
    expect(out.slice(1, 7)).toEqual(ROUTES.map((r) => `PASS ${r}`));
    expect(out[7]).toBe('6/6 routes match the REST contract');
  });

  it('spawned `npm run check-backend` with REST_BASE_URL unset exits 0 with last line 6/6', { timeout: 30_000 }, async () => {
    const r = await spawned;
    expect(r.code).toBe(0);
    const lines = r.stdout.split('\n').filter((l) => l.trim() !== '');
    expect(lines[lines.length - 1]).toBe('6/6 routes match the REST contract');
    expect(lines.filter((l) => l.startsWith('PASS '))).toEqual(ROUTES.map((x) => `PASS ${x}`));
  });
});

// ---------- EB4 ----------
describe('EB4 - --json', () => {
  it('one JSON document: ok true, backend "bundled", 6 routes; resolves 0', async () => {
    const { io, out } = mkIo();
    await expect(runCheckBackend(['--json'], {}, io)).resolves.toBe(0);
    expect(out).toHaveLength(1);
    const doc = JSON.parse(out[0] ?? '') as { ok: boolean; backend: string; routes: RouteResult[] };
    expect(doc.ok).toBe(true);
    expect(doc.backend).toBe('bundled');
    expect(doc.routes).toHaveLength(6);
    expect(doc.routes).toEqual(ROUTES.map((r) => ({ route: r, ok: true, problem: null })));
  });
});

// ---------- EB5 ----------
describe('EB5 - /reviews/by-ids absent (404)', () => {
  it('checkBackend: ok false, routes 1-5 pass, route 6 fails naming 404', async () => {
    const f = await fake({ '/reviews/by-ids': notFound });
    const rep = await check(f.url);
    expect(rep.ok).toBe(false);
    expectFirstFivePass(rep);
    const r6 = route(rep, BY_IDS);
    expect(r6.ok).toBe(false);
    expect(r6.problem ?? '').toContain('404');
    expect(byIdsSeen(f)).toHaveLength(1);
  });

  it('CLI resolves 1, prints `FAIL /reviews/by-ids -- ...`, last line 5/6', async () => {
    const f = await fake({ '/reviews/by-ids': notFound });
    const { io, out } = mkIo();
    await expect(runCheckBackend([], { REST_BASE_URL: f.url }, io)).resolves.toBe(1);
    expect(out.filter((l) => l.startsWith('FAIL /reviews/by-ids -- '))).toHaveLength(1);
    expect(out.filter((l) => l.startsWith('FAIL '))).toHaveLength(1);
    expect(out.slice(1, 6)).toEqual(ROUTES.slice(0, 5).map((r) => `PASS ${r}`));
    expect(out[out.length - 1]).toBe('5/6 routes match the REST contract');
  });
});

// ---------- EB6 ----------
describe('EB6 - mis-keyed rows', () => {
  it('ids rewritten to x-<id>: route 6 problem is exactly `requested id "<R>" is missing from the response`', async () => {
    const f = await fake({ '/reviews/by-ids': mapRows((r) => ({ ...r, id: `x-${String(r.id)}` })) });
    const rep = await check(f.url);
    expect(rep.ok).toBe(false);
    expectFirstFivePass(rep);
    const seed = seedOf(f);
    expect(route(rep, BY_IDS)).toEqual({ route: BY_IDS, ok: false, problem: `requested id "${seed}" is missing from the response` });
  });

  it('an empty array for a real seeded id also fails route 6 with the same wording', async () => {
    const f = await fake({ '/reviews/by-ids': () => ({ body: [] }) });
    const rep = await check(f.url);
    expect(route(rep, BY_IDS)).toEqual({
      route: BY_IDS,
      ok: false,
      problem: `requested id "${seedOf(f)}" is missing from the response`,
    });
  });
});

// ---------- EB7 ----------
describe('EB7 - wrong row shape uses the /reviews/by-book wording', () => {
  const dropRating = mapRows((r) => {
    const c = { ...r };
    delete c.rating;
    return c;
  });
  const wrapped: Hook = (_q, c) => ({ body: { items: c } });

  it('rows without rating fail route 6 naming rating, like /reviews/by-book', async () => {
    const f6 = await fake({ '/reviews/by-ids': dropRating });
    const rep6 = await check(f6.url);
    expectFirstFivePass(rep6);
    const p6 = route(rep6, BY_IDS);
    expect(p6.ok).toBe(false);
    expect(p6.problem ?? '').toContain('rating');

    const f5 = await fake({ '/reviews/by-book': dropRating });
    const p5 = route(await check(f5.url), '/reviews/by-book');
    expect(p5.ok).toBe(false);
    expect(p6.problem).toBe((p5.problem ?? '').split('/reviews/by-book').join(BY_IDS));
  });

  it('{ items: [...] } fails route 6 naming the non-array body, like /reviews/by-book', async () => {
    const f6 = await fake({ '/reviews/by-ids': wrapped });
    const rep6 = await check(f6.url);
    expectFirstFivePass(rep6);
    const p6 = route(rep6, BY_IDS);
    expect(p6.ok).toBe(false);
    expect(p6.problem ?? '').toMatch(/array/i);

    const f5 = await fake({ '/reviews/by-book': wrapped });
    const p5 = route(await check(f5.url), '/reviews/by-book');
    expect(p5.ok).toBe(false);
    expect(p6.problem).toBe((p5.problem ?? '').split('/reviews/by-book').join(BY_IDS));
  });
});

// ---------- EB8 ----------
describe('EB8 - empty-seed rule', () => {
  it('[] from /reviews/by-book: route 5 ok, exactly 1 by-ids request with ids=check-backend-probe; [] there passes 6/6', async () => {
    const f = await fake({ '/reviews/by-book': () => ({ body: [] }), '/reviews/by-ids': () => ({ body: [] }) });
    const rep = await check(f.url);
    expect(route(rep, '/reviews/by-book')).toEqual({ route: '/reviews/by-book', ok: true, problem: null });
    expect(byIdsSeen(f)).toEqual([{ path: BY_IDS, query: { ids: SENTINEL } }]);
    expect(rep.ok).toBe(true);
    expect(rep.routes).toEqual(ROUTES.map((r) => ({ route: r, ok: true, problem: null })));

    const { io, out } = mkIo();
    await expect(runCheckBackend([], { REST_BASE_URL: f.url }, io)).resolves.toBe(0);
    expect(out[out.length - 1]).toBe('6/6 routes match the REST contract');
  });

  it('[] from /reviews/by-book and 404 on the sentinel probe fails route 6', async () => {
    const f = await fake({ '/reviews/by-book': () => ({ body: [] }), '/reviews/by-ids': notFound });
    const rep = await check(f.url);
    expect(rep.ok).toBe(false);
    expectFirstFivePass(rep);
    const r6 = route(rep, BY_IDS);
    expect(r6.ok).toBe(false);
    expect(r6.problem ?? '').toContain('404');
    expect(byIdsSeen(f)).toEqual([{ path: BY_IDS, query: { ids: SENTINEL } }]);
  });
});

// ---------- EB9 ----------
describe('EB9 - skip chains', () => {
  const skipped = (r: string, need: string) => ({ route: r, ok: false, problem: `skipped: needs a passing ${need}` });

  it('/authors fails: routes 2-6 skipped with needs a passing /authors', async () => {
    const f = await fake({ '/authors': () => ({ status: 500, body: { error: 'boom' } }) });
    const rep = await check(f.url);
    expect(rep.routes).toHaveLength(6);
    expect(route(rep, '/authors').ok).toBe(false);
    expect(rep.routes.slice(1)).toEqual(ROUTES.slice(1).map((r) => skipped(r, '/authors')));
    expect(byIdsSeen(f)).toHaveLength(0);
  });

  it('/books/by-author fails: /books/by-ids, /reviews/by-book, /reviews/by-ids skipped', async () => {
    const f = await fake({ '/books/by-author': notFound });
    const rep = await check(f.url);
    expect(rep.routes).toHaveLength(6);
    expect(route(rep, '/authors').ok).toBe(true);
    expect(route(rep, '/authors/by-ids').ok).toBe(true);
    expect(route(rep, '/books/by-author').ok).toBe(false);
    expect(rep.routes.slice(3)).toEqual(ROUTES.slice(3).map((r) => skipped(r, '/books/by-author')));
    expect(byIdsSeen(f)).toHaveLength(0);
  });

  it('/reviews/by-book 404: /reviews/by-ids skipped and never requested', async () => {
    const f = await fake({ '/reviews/by-book': notFound });
    const rep = await check(f.url);
    expect(rep.routes).toHaveLength(6);
    expect(rep.routes.slice(0, 4).every((r) => r.ok)).toBe(true);
    expect(route(rep, '/reviews/by-book').ok).toBe(false);
    expect(route(rep, BY_IDS)).toEqual(skipped(BY_IDS, '/reviews/by-book'));
    expect(byIdsSeen(f)).toHaveLength(0);
    expect(f.seen).toHaveLength(5);
  });
});

// ---------- EB10 ----------
describe('EB10 - path prefix', () => {
  for (const tail of ['/api/v1', '/api/v1/']) {
    it(`REST_BASE_URL=<fake>${tail} passes 6/6 and the 6th path is /api/v1/reviews/by-ids`, async () => {
      const f = await fake({}, '/api/v1');
      const { io, out } = mkIo();
      await expect(runCheckBackend([], { REST_BASE_URL: f.url + tail }, io)).resolves.toBe(0);
      expect(out[out.length - 1]).toBe('6/6 routes match the REST contract');
      expect(f.seen).toHaveLength(6);
      expect(f.seen[5]?.path).toBe('/api/v1/reviews/by-ids');
      expect(f.seen.map((s) => s.path)).toEqual(ROUTES.map((r) => '/api/v1' + r));
    });
  }
});

// ---------- EB11 ----------
describe('EB11 - the gateway does not change', () => {
  async function gateway() {
    const events: string[] = [];
    const gw = createGateway({
      restBaseUrl: bundledUrl,
      onDownstreamCall: (e: { route: string }) => {
        events.push(e.route);
      },
    } as GatewayOptions);
    return { gw, events };
  }
  async function gql(gw: ReturnType<typeof createGateway>, query: string) {
    const res = await gw.fetch(
      new Request('http://gateway.local/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer user:42:read' },
        body: JSON.stringify({ query }),
      }),
    );
    return (await res.json()) as { data?: any; errors?: unknown[]; extensions?: any };
  }

  it('the nested sample query costs 3 downstream calls', async () => {
    const { gw, events } = await gateway();
    try {
      const mark = bundledLog.length;
      const body = await gql(gw, BENCHMARK_QUERY);
      expect(body.errors).toBeUndefined();
      await new Promise((r) => setTimeout(r, 10));
      expect(bundledLog.slice(mark)).toHaveLength(3);
      expect(events).toHaveLength(3);
    } finally {
      await gw.close();
    }
  });

  it('review(id) costs 1 downstream call', async () => {
    const { gw, events } = await gateway();
    try {
      const id = REVIEWS[0]?.id ?? '';
      const mark = bundledLog.length;
      const body = await gql(gw, `{ review(id: "${id}") { id rating } }`);
      expect(body.errors).toBeUndefined();
      expect(body.data?.review?.id).toBe(id);
      await new Promise((r) => setTimeout(r, 10));
      expect(bundledLog.slice(mark).map((c) => c.split('?')[0])).toEqual([`GET ${BY_IDS}`]);
      expect(events).toHaveLength(1);
    } finally {
      await gw.close();
    }
  });

  it('/readyz is 200 and probes only GET /authors, never /reviews/by-ids', async () => {
    const { gw } = await gateway();
    try {
      const mark = bundledLog.length;
      const res = await gw.fetch(new Request('http://gateway.local/readyz'));
      expect(res.status).toBe(200);
      await res.text();
      const calls = bundledLog.slice(mark).map((c) => c.split('?')[0]);
      expect(calls).toEqual(['GET /authors']);
    } finally {
      await gw.close();
    }
  });
});

// ---------- EB12 ----------
describe('EB12 - drift guard restored (no carve-out)', () => {
  it('route literals in src/gateway/datasources/index.ts equal check-backend routes exactly', async () => {
    const src = readFileSync(resolve(root, 'src/gateway/datasources/index.ts'), 'utf8');
    const literals = new Set([...src.matchAll(/['"`](\/[A-Za-z][\w-]*(?:\/[\w-]+)*)/g)].map((m) => m[1]));
    expect(literals.has(BY_IDS)).toBe(true);
    const rep = await check(bundledUrl);
    expect(new Set(rep.routes.map((r) => r.route))).toEqual(literals);
    expect(new Set(CONTRACT_ROUTES)).toEqual(literals);
  });

  it("test_iter67's drift guard no longer deletes /reviews/by-ids from the literals", () => {
    const t67 = readFileSync(resolve(root, 'test/test_iter67_behavior.test.ts'), 'utf8');
    expect(t67).toContain("the checker's route list equals the route literals");
    expect(t67).not.toContain('literals.delete(');
  });
});
