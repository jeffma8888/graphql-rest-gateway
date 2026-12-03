import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend } from '../src/lib';
import * as cli from '../src/cli';

/**
 * iter-122: `npm start` (`startFromEnv`) reads `REST_BASE_URL_AUTHORS`,
 * `REST_BASE_URL_BOOKS` and `REST_BASE_URL_REVIEWS` into the library's
 * `restBaseUrls` (PRODUCT row 157).
 *
 * Black-box: every REST origin is a bundled `buildBackend` Fastify app on
 * 127.0.0.1 port 0 with an `onRequest` hook (added before `listen`) that logs
 * `METHOD path` and 404s paths outside its family set, plus an `onResponse`
 * status log. The gateway is booted through `startFromEnv(env, log)` with
 * `PORT: '0'` and driven over HTTP. No wall-clock bounds (H2), no sha or
 * line-number pins (H1).
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(resolve(root, 'README.md'), 'utf8');
const CLI_SRC = readFileSync(resolve(root, 'src/cli.ts'), 'utf8');

const SAMPLE = '{ authors(first: 2) { edges { node { name books { title reviews { rating } } } } } }';
const FAMILIES = ['authors', 'books', 'reviews'] as const;
const VARS = { authors: 'REST_BASE_URL_AUTHORS', books: 'REST_BASE_URL_BOOKS', reviews: 'REST_BASE_URL_REVIEWS' } as const;
const GQL_LINE = /^GraphQL gateway \+ GraphiQL: http:\/\/localhost:\d+\/graphql$/;

type Running = { url: string; restBaseUrl: string; backend: 'bundled' | 'external'; close(): Promise<void> };
type StartFromEnv = (env: Record<string, string | undefined>, log?: (line: string) => void) => Promise<Running>;
const startFromEnv = (cli as unknown as { startFromEnv: StartFromEnv }).startFromEnv;

type Body = { data?: any; errors?: Array<{ message: string; extensions?: Record<string, any> }>; extensions?: any };

type Backend = { url: string; log: string[]; statuses: number[]; close: () => Promise<void> };

const pathOf = (u: string) => new URL(u, 'http://x').pathname;
const isCatalog = (p: string) => p.startsWith('/authors') || p.startsWith('/books');
const isReviews = (p: string) => p.startsWith('/reviews');
const all = () => true;

const opened: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  while (opened.length) await opened.pop()!.close();
});

async function startBackend(serves: (path: string) => boolean): Promise<Backend> {
  const app: FastifyInstance = buildBackend({ latencyMs: 0 }).app;
  const log: string[] = [];
  const statuses: number[] = [];
  app.addHook('onRequest', async (req, reply) => {
    const p = pathOf(req.url);
    log.push(`${req.method} ${p}`);
    if (!serves(p)) {
      reply.code(404).send({ error: 'not served by this origin' });
      return reply;
    }
  });
  app.addHook('onResponse', async (_req, reply) => {
    statuses.push(reply.statusCode);
  });
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  const b: Backend = {
    url,
    log,
    statuses,
    close: async () => {
      const closing = app.close();
      app.server.closeAllConnections();
      await closing;
    },
  };
  opened.push(b);
  return b;
}

async function boot(env: Record<string, string | undefined>): Promise<{ r: Running; logs: string[]; port: number }> {
  const logs: string[] = [];
  const r = await startFromEnv({ PORT: '0', ...env }, (l) => logs.push(l));
  opened.push(r);
  return { r, logs, port: Number(new URL(r.url).port) };
}

/** CLI gateways listen on the `::` wildcard: dial `localhost` (::1 under the loopback-family setup), never 127.0.0.1. */
async function gql(port: number, query: string): Promise<Body> {
  const res = await fetch(`http://localhost:${port}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ query }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Body;
}

async function readyz(port: number): Promise<{ status: number; text: string }> {
  const res = await fetch(`http://localhost:${port}/readyz`);
  return { status: res.status, text: await res.text() };
}

async function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createNetServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => ok(p));
    });
  });
}

function portIsClosed(port: number): Promise<boolean> {
  return fetch(`http://localhost:${port}/graphql`).then(
    () => false,
    () => true,
  );
}

/** Reference: SAMPLE against a single unfiltered backend through the env boot. */
async function referenceSample(): Promise<Body> {
  const b = await startBackend(all);
  const { port } = await boot({ REST_BASE_URL: b.url });
  return gql(port, SAMPLE);
}

const onlyPaths = (log: string[]) => log.map((l) => l.split(' ')[1]!);

// ---------- EB1 ----------
describe('EB1: split query works from env', () => {
  it('SAMPLE has no errors and data equal to a single-origin boot', async () => {
    const ref = await referenceSample();
    expect(ref.errors).toBeUndefined();
    const catalog = await startBackend(isCatalog);
    const reviews = await startBackend(isReviews);
    const { port } = await boot({ REST_BASE_URL: catalog.url, REST_BASE_URL_REVIEWS: reviews.url });
    const body = await gql(port, SAMPLE);
    expect(body.errors).toBeUndefined();
    expect(body.data).toEqual(ref.data);
    expect(body.data.authors.edges).toHaveLength(2);
  });

  it('catalog gets exactly /authors + /books/by-author, reviews gets exactly /reviews/by-book, no 404', async () => {
    const catalog = await startBackend(isCatalog);
    const reviews = await startBackend(isReviews);
    const { port } = await boot({ REST_BASE_URL: catalog.url, REST_BASE_URL_REVIEWS: reviews.url });
    const body = await gql(port, SAMPLE);
    expect(body.errors).toBeUndefined();
    expect(catalog.log).toHaveLength(2);
    expect(onlyPaths(catalog.log).sort()).toEqual(['/authors', '/books/by-author']);
    expect(reviews.log).toEqual(['GET /reviews/by-book']);
    expect(catalog.statuses).not.toContain(404);
    expect(reviews.statuses).not.toContain(404);
  });
});

// ---------- EB2 ----------
describe('EB2: readiness follows the env split', () => {
  it('both origins up: /readyz is 200 {"status":"ready"} and each origin is probed without 404', async () => {
    const catalog = await startBackend(isCatalog);
    const reviews = await startBackend(isReviews);
    const { port } = await boot({ REST_BASE_URL: catalog.url, REST_BASE_URL_REVIEWS: reviews.url });
    const r = await readyz(port);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toEqual({ status: 'ready' });
    expect(reviews.log.length).toBeGreaterThanOrEqual(1);
    expect(catalog.log.length).toBeGreaterThanOrEqual(1);
    expect([...catalog.statuses, ...reviews.statuses]).not.toContain(404);
  });

  it('REST_BASE_URL_REVIEWS on a closed port: 503 with the exact reviews body', async () => {
    const catalog = await startBackend(isCatalog);
    const closed = `http://127.0.0.1:${await freePort()}`;
    const { port } = await boot({ REST_BASE_URL: catalog.url, REST_BASE_URL_REVIEWS: closed });
    const r = await readyz(port);
    expect(r.status).toBe(503);
    expect(r.text).toBe('{"status":"unready","code":"DOWNSTREAM_UNREACHABLE","family":"reviews"}');
  });
});

// ---------- EB3 ----------
describe('EB3: all three families set → fallback unused', () => {
  it('SAMPLE full data, F gets 0 requests from SAMPLE and /readyz, /readyz 200', async () => {
    const ref = await referenceSample();
    const F = await startBackend(all);
    const G = await startBackend(all);
    const { port } = await boot({
      REST_BASE_URL: F.url,
      REST_BASE_URL_AUTHORS: G.url,
      REST_BASE_URL_BOOKS: G.url,
      REST_BASE_URL_REVIEWS: G.url,
    });
    const body = await gql(port, SAMPLE);
    expect(body.errors).toBeUndefined();
    expect(body.data).toEqual(ref.data);
    expect(G.log).toHaveLength(3);
    const r = await readyz(port);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toEqual({ status: 'ready' });
    expect(F.log).toEqual([]);
  });
});

// ---------- EB4 ----------
describe('EB4: bundled mode plus one family', () => {
  it("boots backend 'bundled', SAMPLE has no errors, its one /reviews/by-book lands on the reviews origin", async () => {
    const reviews = await startBackend(isReviews);
    const { r, port } = await boot({ REST_BASE_URL_REVIEWS: reviews.url, REST_LATENCY_MS: '0' });
    expect(r.backend).toBe('bundled');
    const body = await gql(port, SAMPLE);
    expect(body.errors).toBeUndefined();
    expect(body.data.authors.edges).toHaveLength(2);
    expect(reviews.log).toEqual(['GET /reviews/by-book']);
    expect(reviews.statuses).toEqual([200]);
  });
});

// ---------- EB5 ----------
describe('EB5: boot log', () => {
  it('EB1 env logs exactly 3 lines: external, reviews, GraphQL', async () => {
    const catalog = await startBackend(isCatalog);
    const reviews = await startBackend(isReviews);
    const { logs } = await boot({ REST_BASE_URL: catalog.url, REST_BASE_URL_REVIEWS: reviews.url });
    expect(logs).toHaveLength(3);
    expect(logs[0]).toBe(`REST backend (external): ${catalog.url}`);
    expect(logs[1]).toBe(`REST backend (reviews): ${reviews.url}`);
    expect(logs[2]).toMatch(GQL_LINE);
  });

  it('all three family variables: 5 lines, authors/books/reviews between backend and GraphQL lines, URLs as given', async () => {
    const F = await startBackend(all);
    const G = await startBackend(all);
    const a = `${G.url}/`;
    const b = `${G.url}/api/v1`;
    const c = G.url;
    const { logs } = await boot({ REST_BASE_URL: F.url, REST_BASE_URL_REVIEWS: c, REST_BASE_URL_BOOKS: b, REST_BASE_URL_AUTHORS: a });
    expect(logs).toHaveLength(5);
    expect(logs[0]).toBe(`REST backend (external): ${F.url}`);
    expect(logs[1]).toBe(`REST backend (authors): ${a}`);
    expect(logs[2]).toBe(`REST backend (books): ${b}`);
    expect(logs[3]).toBe(`REST backend (reviews): ${c}`);
    expect(logs[4]).toMatch(GQL_LINE);
  });

  it('bundled mode: the bundled line first, then the reviews line, then GraphQL', async () => {
    const reviews = await startBackend(isReviews);
    const { logs } = await boot({ REST_BASE_URL_REVIEWS: reviews.url });
    expect(logs).toHaveLength(3);
    expect(logs[0]).toMatch(/^REST backend \(bundled\): http:\/\/127\.0\.0\.1:\d+ \(latency \d+ms\/request\)$/);
    expect(logs[1]).toBe(`REST backend (reviews): ${reviews.url}`);
    expect(logs[2]).toMatch(GQL_LINE);
  });
});

// ---------- EB6 ----------
describe('EB6: validation is fail-fast and names the variable', () => {
  const CASES: Array<[string, (n: string) => string]> = [
    ['ftp://nope', (n) => `${n} must use http: or https:, got "ftp://nope"`],
    ['localhost:4001', (n) => `${n} must use http: or https:, got "localhost:4001"`],
    ['not a url', (n) => `${n} must be an absolute http(s) URL, got "not a url"`],
    ['http://127.0.0.1:1/?x=1', (n) => `${n} must not contain a query string or fragment, got "http://127.0.0.1:1/?x=1"`],
  ];

  async function rejection(env: Record<string, string | undefined>): Promise<{ err: unknown; logCalls: number; port: number }> {
    const port = await freePort();
    let logCalls = 0;
    let err: unknown;
    try {
      const r = await startFromEnv({ PORT: String(port), ...env }, () => {
        logCalls++;
      });
      opened.push(r);
    } catch (e) {
      err = e;
    }
    return { err, logCalls, port };
  }

  for (const f of FAMILIES) {
    const name = VARS[f];
    for (const withBase of [true, false]) {
      const label = withBase ? 'with REST_BASE_URL set' : 'with REST_BASE_URL unset';
      for (const [value, msg] of CASES) {
        it(`${name}=${JSON.stringify(value)} ${label}: exact message, no log, PORT never bound`, async () => {
          const base = withBase ? await startBackend(all) : undefined;
          const { err, logCalls, port } = await rejection({ REST_BASE_URL: base?.url, [name]: value });
          expect(err).toBeInstanceOf(Error);
          expect((err as Error).message).toBe(msg(name));
          expect(logCalls).toBe(0);
          expect(await portIsClosed(port)).toBe(true);
          if (base) expect(base.log).toEqual([]);
        });
      }
      it(`${name} with credentials ${label}: message starts with the variable, secret never shown`, async () => {
        const base = withBase ? await startBackend(all) : undefined;
        const { err, logCalls, port } = await rejection({ REST_BASE_URL: base?.url, [name]: 'http://u:s3cret@127.0.0.1:1/' });
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message.startsWith(`${name} must not contain credentials`)).toBe(true);
        expect((err as Error).message).not.toContain('s3cret');
        expect(logCalls).toBe(0);
        expect(await portIsClosed(port)).toBe(true);
        if (base) expect(base.log).toEqual([]);
      });
    }
  }
});

// ---------- EB7 ----------
describe('EB7: empty means unset', () => {
  it("REST_BASE_URL_REVIEWS='' boots like absent: 2 lines, all 3 SAMPLE requests on the one backend", async () => {
    const b = await startBackend(all);
    const { logs, port } = await boot({ REST_BASE_URL: b.url, REST_BASE_URL_REVIEWS: '' });
    expect(logs).toHaveLength(2);
    expect(logs[0]).toBe(`REST backend (external): ${b.url}`);
    expect(logs[1]).toMatch(GQL_LINE);
    const body = await gql(port, SAMPLE);
    expect(body.errors).toBeUndefined();
    expect(b.log).toHaveLength(3);
    expect(onlyPaths(b.log).sort()).toEqual(['/authors', '/books/by-author', '/reviews/by-book']);
  });
});

// ---------- EB8 ----------
describe('EB8: no family variable → unchanged', () => {
  it('2 log lines, total === 3 all on that backend, restBaseUrl as given', async () => {
    const b = await startBackend(all);
    const given = `${b.url}/`;
    const { r, logs, port } = await boot({ REST_BASE_URL: given });
    expect(logs).toHaveLength(2);
    expect(logs[0]).toBe(`REST backend (external): ${given}`);
    expect(logs[1]).toMatch(GQL_LINE);
    expect(r.restBaseUrl).toBe(given);
    const body = await gql(port, SAMPLE);
    expect(body.errors).toBeUndefined();
    expect(body.extensions?.downstreamCalls?.total).toBe(3);
    expect(b.log).toHaveLength(3);
  });
});

// ---------- EB9 ----------
describe('EB9: exported FAMILY_ENV; OPTION_ENV unchanged', () => {
  const mod = cli as unknown as { FAMILY_ENV?: unknown; OPTION_ENV: Record<string, string | null> };

  it('FAMILY_ENV is exactly the three variable names', () => {
    expect(mod.FAMILY_ENV).toEqual({
      authors: 'REST_BASE_URL_AUTHORS',
      books: 'REST_BASE_URL_BOOKS',
      reviews: 'REST_BASE_URL_REVIEWS',
    });
  });

  it('each variable is read in src/cli.ts as env.<NAME>', () => {
    for (const n of Object.values(VARS)) expect(CLI_SRC).toMatch(new RegExp(`\\benv\\.${n}\\b`));
  });

  it('OPTION_ENV keeps 18 entries (rateLimit, iter-125), restBaseUrls null, no family variable among its values', () => {
    const keys = Object.keys(mod.OPTION_ENV);
    expect(keys).toHaveLength(18);
    expect(mod.OPTION_ENV.restBaseUrls).toBeNull();
    const values = Object.values(mod.OPTION_ENV);
    for (const n of Object.values(VARS)) expect(values).not.toContain(n);
    expect(mod.OPTION_ENV.restBaseUrl).toBe('REST_BASE_URL');
  });

  it('OPTION_ENV TSDoc says restBaseUrls is set per family via FAMILY_ENV', () => {
    const at = CLI_SRC.indexOf('export const OPTION_ENV');
    expect(at).toBeGreaterThan(0);
    const before = CLI_SRC.slice(0, at);
    const start = before.lastIndexOf('/**');
    const end = before.lastIndexOf('*/');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    // the doc block must directly precede the declaration
    expect(before.slice(end + 2).trim()).toBe('');
    const doc = before.slice(start, end);
    expect(doc).toContain('restBaseUrls');
    expect(doc).toContain('FAMILY_ENV');
  });
});

// ---------- EB10 ----------
function section(heading: string): string {
  const at = README.indexOf(heading);
  expect(at, heading).toBeGreaterThanOrEqual(0);
  const rest = README.slice(at + heading.length);
  const next = rest.search(/\n#{2,3} /);
  return next === -1 ? rest : rest.slice(0, next);
}

describe('EB10: README', () => {
  const env = section('### Front your own REST service');
  const tableRows = env
    .split('\n')
    .filter((l) => l.startsWith('|'))
    .slice(2); // header + separator

  it('env table has 18 rows, one per family variable with restBaseUrls + key + fallback', () => {
    expect(tableRows).toHaveLength(18);
    for (const f of FAMILIES) {
      const rows = tableRows.filter((l) => l.startsWith(`| \`${VARS[f]}\``));
      expect(rows, VARS[f]).toHaveLength(1);
      const cells = rows[0]!.split('|').map((c) => c.trim());
      const rule = cells[2]!;
      expect(rule).toContain('`restBaseUrls`');
      expect(rule).toContain(`\`${f}\``);
      expect(rule).toMatch(/unset or empty uses `REST_BASE_URL`/);
      expect(rule).toContain('bundled backend');
    }
  });

  it('library-only sentence names loaderOptions/onDownstreamCall/authenticate, not restBaseUrls', () => {
    const lines = env.split('\n').filter((l) => /library-only/.test(l) && !l.startsWith('|'));
    expect(lines.length).toBeGreaterThanOrEqual(1);
    const s = lines.find((l) => l.includes('loaderOptions'));
    expect(s).toBeDefined();
    expect(s).toContain('`onDownstreamCall`');
    expect(s).toContain('`authenticate`');
    for (const l of lines) expect(l).not.toContain('restBaseUrls');
  });

  it('restBaseUrls options row has no "Library-only" and names the three variables', () => {
    const rows = README.split('\n').filter((l) => l.startsWith('| `restBaseUrls`'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toMatch(/library-only/i);
    for (const n of Object.values(VARS)) expect(rows[0]).toContain(n);
  });

  it('§7 Readiness text no longer says "library only" for restBaseUrls', () => {
    const r = section('### Readiness probe');
    expect(r).toContain('restBaseUrls');
    for (const l of r.split('\n').filter((x) => x.includes('restBaseUrls'))) expect(l).not.toMatch(/library[- ]only/i);
  });

  it('env section says check-backend does not read the per-family variables, in one sentence', () => {
    const sentences = env.split(/(?<=[.!?])\s+/);
    const hit = sentences.filter((s) => s.includes('check-backend') && s.includes('REST_BASE_URL_REVIEWS'));
    expect(hit.length).toBeGreaterThanOrEqual(1);
  });
});
