import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createServer, type Server } from 'node:http';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend } from '../src/rest-backend/server';
import { runCheckBackend } from '../src/check-backend';
import * as cli from '../src/cli';

/**
 * iter-146: `check-backend` reads `REST_BASE_URL_{AUTHORS,BOOKS,REVIEWS}`
 * exactly as `npm start` does, validates them with the same messages (exit 2)
 * and sends each contract route to its family's origin (PRODUCT row 184).
 *
 * Black-box, all in-process on 127.0.0.1 port 0: bundled `buildBackend`
 * Fastify apps with an `onRequest` path log (registered before `listen`) as
 * the per-origin downstream call-count oracle, plus one tiny `node:http`
 * redirector. Driven through `runCheckBackend(argv, env, io)` and, for the
 * exit codes, the tsx entry of the bin. No wall-clock bound (H2), no sha or
 * line pin (H1).
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(resolve(root, 'README.md'), 'utf8');
const DEAD = 'http://127.0.0.1:9';
const AUTHOR_ROUTES = ['/authors', '/authors/by-ids'];
const BOOK_ROUTES = ['/books/by-author', '/books/by-ids'];
const REVIEW_ROUTES = ['/reviews/by-book', '/reviews/by-ids'];
const ALL_ROUTES = [...AUTHOR_ROUTES, ...BOOK_ROUTES, ...REVIEW_ROUTES];
const PASS_ALL = [...ALL_ROUTES.map((r) => `PASS ${r}`), '6/6 routes match the REST contract'];
const BUNDLED_HEADER = /^Checking (http:\/\/\S+) -- the bundled backend \(REST_BASE_URL is unset\)$/;

type Env = Record<string, string | undefined>;
type Origin = { url: string; paths: string[]; close(): Promise<void> };
type RouteResult = { route: string; ok: boolean; problem: string | null; redirect?: { suggestedBaseUrl: string | null } };
type Report = {
  baseUrl: string | null;
  backend: string;
  origins?: Record<string, string>;
  ok: boolean;
  routes: RouteResult[];
};

type Running = { close(): Promise<void> };
type StartFromEnv = (env: Env, log?: (line: string) => void) => Promise<Running>;
const startFromEnv = (cli as unknown as { startFromEnv: StartFromEnv }).startFromEnv;

const opened: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (opened.length) await opened.pop()!.close();
});

async function live(): Promise<Origin> {
  const app: FastifyInstance = buildBackend({ latencyMs: 0 }).app;
  const paths: string[] = [];
  app.addHook('onRequest', async (req) => {
    paths.push(new URL(req.url, 'http://x').pathname);
  });
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  const o: Origin = {
    url,
    paths,
    close: async () => {
      const closing = app.close();
      app.server.closeAllConnections();
      await closing;
    },
  };
  opened.push(o);
  return o;
}

/** Answers every request 301 with `Location: <target><request-url>`. */
async function redirector(target: string): Promise<Origin> {
  const paths: string[] = [];
  const server: Server = createServer((req, res) => {
    paths.push(new URL(req.url ?? '/', 'http://x').pathname);
    res.writeHead(301, { location: target + (req.url ?? '/') });
    res.end();
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no address');
  const o: Origin = {
    url: `http://127.0.0.1:${addr.port}`,
    paths,
    close: () =>
      new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
  opened.push(o);
  return o;
}

async function run(argv: string[], env: Env): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCheckBackend(argv, env, { out: (l: string) => out.push(l), err: (l: string) => err.push(l) });
  return { code, out, err };
}

async function runJson(env: Env): Promise<{ code: number; rep: Report; raw: string; err: string[] }> {
  const r = await run(['--json'], env);
  const raw = r.out.join('\n');
  return { code: r.code, rep: JSON.parse(raw) as Report, raw, err: r.err };
}

function bin(env: Env): Promise<{ code: number; stdout: string; stderr: string }> {
  const clean: Env = { ...process.env };
  for (const k of Object.keys(clean)) if (k.startsWith('REST_BASE_URL')) delete clean[k];
  return new Promise((ok) => {
    execFile(
      resolve(root, 'node_modules/.bin/tsx'),
      [resolve(root, 'src/check-backend-main.ts')],
      { cwd: root, env: { ...clean, ...env } as NodeJS.ProcessEnv, timeout: 25_000 },
      (e, stdout, stderr) => {
        const code = e === null ? 0 : typeof (e as { code?: unknown }).code === 'number' ? (e as { code: number }).code : -1;
        ok({ code, stdout, stderr });
      },
    );
  });
}

async function startMessage(env: Env): Promise<string> {
  try {
    const r = await startFromEnv({ ...env, PORT: '0' }, () => {});
    await r.close();
    return '<started>';
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

function route(rep: Report, name: string): RouteResult {
  const r = rep.routes.find((x) => x.route === name);
  if (r === undefined) throw new Error(`route ${name} missing from report`);
  return r;
}

describe('EB1 - no family variable set: output unchanged', () => {
  it('REST_BASE_URL=<A>: single header, 6 PASS, 6/6, exit 0, 6 GETs on <A>', async () => {
    const A = await live();
    const r = await run([], { REST_BASE_URL: A.url });
    expect(r.code).toBe(0);
    expect(r.err).toEqual([]);
    expect(r.out).toEqual([`Checking ${A.url} -- REST_BASE_URL`, ...PASS_ALL]);
    expect(A.paths).toEqual(ALL_ROUTES);
  });

  it('REST_BASE_URL=<A> --json: keys exactly baseUrl, backend, ok, routes (no origins)', async () => {
    const A = await live();
    const { code, rep } = await runJson({ REST_BASE_URL: A.url });
    expect(code).toBe(0);
    expect(Object.keys(rep)).toEqual(['baseUrl', 'backend', 'ok', 'routes']);
    expect(rep.baseUrl).toBe(A.url);
    expect(rep.backend).toBe('external');
    expect(rep.ok).toBe(true);
    expect(rep.routes.map((x) => x.route)).toEqual(ALL_ROUTES);
  });

  it('empty REST_BASE_URL_REVIEWS counts as unset: human and --json output identical to plain REST_BASE_URL', async () => {
    const A = await live();
    const plain = await run([], { REST_BASE_URL: A.url });
    const withEmpty = await run([], { REST_BASE_URL: A.url, REST_BASE_URL_REVIEWS: '' });
    expect(withEmpty.code).toBe(0);
    expect(withEmpty.out).toEqual(plain.out);
    expect(withEmpty.out[0]).toBe(`Checking ${A.url} -- REST_BASE_URL`);
    const j1 = await runJson({ REST_BASE_URL: A.url });
    const j2 = await runJson({ REST_BASE_URL: A.url, REST_BASE_URL_REVIEWS: '' });
    expect(j2.raw).toBe(j1.raw);
    expect(Object.keys(j2.rep)).not.toContain('origins');
  });

  it('REST_BASE_URL unset: one bundled header line, 6 PASS, exit 0; --json has no origins key', async () => {
    const r = await run([], {});
    expect(r.code).toBe(0);
    expect(r.out[0]).toMatch(BUNDLED_HEADER);
    expect(r.out.slice(1)).toEqual(PASS_ALL);
    const { code, rep } = await runJson({});
    expect(code).toBe(0);
    expect(Object.keys(rep)).toEqual(['baseUrl', 'backend', 'ok', 'routes']);
    expect(rep.backend).toBe('bundled');
  });

  it('REST_BASE_URL unset with every family variable empty: same single bundled header', async () => {
    const r = await run([], { REST_BASE_URL_AUTHORS: '', REST_BASE_URL_BOOKS: '', REST_BASE_URL_REVIEWS: '' });
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(8);
    expect(r.out[0]).toMatch(BUNDLED_HEADER);
    expect(r.out.slice(1)).toEqual(PASS_ALL);
  });
});

describe('EB2 - dead reviews origin FAILs (exit 1, 4/6)', () => {
  it('human output lists 3 family headers, 4 PASS, the bad-port FAIL, the skip, 4/6', async () => {
    const A = await live();
    const r = await run([], { REST_BASE_URL: A.url, REST_BASE_URL_REVIEWS: DEAD });
    expect(r.code).toBe(1);
    expect(r.out).toHaveLength(10);
    expect(r.out.slice(0, 3)).toEqual([
      `Checking authors at ${A.url} -- REST_BASE_URL`,
      `Checking books at ${A.url} -- REST_BASE_URL`,
      `Checking reviews at ${DEAD} -- REST_BASE_URL_REVIEWS`,
    ]);
    expect(r.out.slice(3, 7)).toEqual([...AUTHOR_ROUTES, ...BOOK_ROUTES].map((x) => `PASS ${x}`));
    expect(r.out[7]).toMatch(/^FAIL \/reviews\/by-book -- request failed: /);
    expect(r.out[7]).toContain('bad port');
    expect(r.out[8]).toBe('FAIL /reviews/by-ids -- skipped: needs a passing /reviews/by-book');
    expect(r.out[9]).toBe('4/6 routes match the REST contract');
  });

  it('<A> receives only the 4 authors/books routes, no reviews route', async () => {
    const A = await live();
    await run([], { REST_BASE_URL: A.url, REST_BASE_URL_REVIEWS: DEAD });
    expect(A.paths).toEqual([...AUTHOR_ROUTES, ...BOOK_ROUTES]);
  });

  it('the bin exits 1 with 4/6 on the same env', { timeout: 30_000 }, async () => {
    const A = await live();
    const r = await bin({ REST_BASE_URL: A.url, REST_BASE_URL_REVIEWS: DEAD });
    expect(r.code).toBe(1);
    expect(r.stdout).toContain(`Checking reviews at ${DEAD} -- REST_BASE_URL_REVIEWS`);
    expect(r.stdout).toContain('4/6 routes match the REST contract');
  });
});

describe('EB3 - invalid family value: exit 2, no request', () => {
  const FTP_MSG = 'REST_BASE_URL_REVIEWS must use http: or https:, got "ftp://x"';

  it('REST_BASE_URL_REVIEWS=ftp://x: exit 2, stderr exactly the one message, stdout empty, <A> 0 requests', async () => {
    const A = await live();
    const r = await run([], { REST_BASE_URL: A.url, REST_BASE_URL_REVIEWS: 'ftp://x' });
    expect(r.code).toBe(2);
    expect(r.err).toEqual([FTP_MSG]);
    expect(r.out).toEqual([]);
    expect(A.paths).toEqual([]);
  });

  it('--json with ftp://x: also exit 2, stdout empty, 0 requests', async () => {
    const A = await live();
    const r = await run(['--json'], { REST_BASE_URL: A.url, REST_BASE_URL_REVIEWS: 'ftp://x' });
    expect(r.code).toBe(2);
    expect(r.err).toEqual([FTP_MSG]);
    expect(r.out).toEqual([]);
    expect(A.paths).toEqual([]);
  });

  it('the message is the same text startFromEnv rejects with', async () => {
    const A = await live();
    const env = { REST_BASE_URL: A.url, REST_BASE_URL_REVIEWS: 'ftp://x' };
    expect(await startMessage(env)).toBe(FTP_MSG);
    const r = await run([], env);
    expect(r.err).toEqual([await startMessage(env)]);
  });

  it('the bin exits 2 with the message on stderr and empty stdout', { timeout: 30_000 }, async () => {
    const A = await live();
    const r = await bin({ REST_BASE_URL: A.url, REST_BASE_URL_REVIEWS: 'ftp://x' });
    expect(r.code).toBe(2);
    expect(r.stderr.trim()).toBe(FTP_MSG);
    expect(r.stdout).toBe('');
    expect(A.paths).toEqual([]);
  });

  it('precedence: REST_BASE_URL=ftp://y plus REST_BASE_URL_REVIEWS=ftp://x reports the REST_BASE_URL message', async () => {
    const env = { REST_BASE_URL: 'ftp://y', REST_BASE_URL_REVIEWS: 'ftp://x' };
    const r = await run([], env);
    expect(r.code).toBe(2);
    expect(r.err).toEqual(['REST_BASE_URL must use http: or https:, got "ftp://y"']);
    expect(r.out).toEqual([]);
    expect(await startMessage(env)).toBe(r.err[0]);
  });

  const cases: Array<[string, Env, string]> = [
    [
      'credentials in REST_BASE_URL_REVIEWS',
      { REST_BASE_URL_REVIEWS: 'http://svc:pw@127.0.0.1:9/' },
      `REST_BASE_URL_REVIEWS must not contain credentials (user:password@ is refused by Node's fetch), got "http://***@127.0.0.1:9/"`,
    ],
    [
      'query string in REST_BASE_URL_BOOKS',
      { REST_BASE_URL_BOOKS: 'http://h/?x=1' },
      'REST_BASE_URL_BOOKS must not contain a query string or fragment, got "http://h/?x=1"',
    ],
    [
      'fragment in REST_BASE_URL_AUTHORS',
      { REST_BASE_URL_AUTHORS: 'http://h/#f' },
      'REST_BASE_URL_AUTHORS must not contain a query string or fragment, got "http://h/#f"',
    ],
    [
      'ftp scheme in REST_BASE_URL_AUTHORS',
      { REST_BASE_URL_AUTHORS: 'ftp://x' },
      'REST_BASE_URL_AUTHORS must use http: or https:, got "ftp://x"',
    ],
  ];
  for (const [name, fam, msg] of cases) {
    it(`${name}: exit 2 under its own name, same text as startFromEnv, 0 requests`, async () => {
      const A = await live();
      const env = { REST_BASE_URL: A.url, ...fam };
      const r = await run([], env);
      expect(r.code).toBe(2);
      expect(r.err).toEqual([msg]);
      expect(r.out).toEqual([]);
      expect(r.err.join('\n')).not.toContain('pw');
      expect(A.paths).toEqual([]);
      expect(await startMessage(env)).toBe(msg);
    });
  }
});

describe('EB4 - each route goes to its family origin', () => {
  it('3 family variables, REST_BASE_URL unset: 2+2+2 GETs, exit 0, 6/6, 3 headers, nothing bundled', async () => {
    const A = await live();
    const B = await live();
    const R = await live();
    const r = await run([], { REST_BASE_URL_AUTHORS: A.url, REST_BASE_URL_BOOKS: B.url, REST_BASE_URL_REVIEWS: R.url });
    expect(r.code).toBe(0);
    expect(r.err).toEqual([]);
    expect(r.out).toEqual([
      `Checking authors at ${A.url} -- REST_BASE_URL_AUTHORS`,
      `Checking books at ${B.url} -- REST_BASE_URL_BOOKS`,
      `Checking reviews at ${R.url} -- REST_BASE_URL_REVIEWS`,
      ...PASS_ALL,
    ]);
    expect(A.paths).toEqual(AUTHOR_ROUTES);
    expect(B.paths).toEqual(BOOK_ROUTES);
    expect(R.paths).toEqual(REVIEW_ROUTES);
    expect(A.paths.length + B.paths.length + R.paths.length).toBe(6);
    expect(r.out.some((l) => l.includes('bundled'))).toBe(false);
  });
});

describe('EB5 - partial estate without REST_BASE_URL', () => {
  it('REST_BASE_URL_REVIEWS=<R> only: bundled authors/books headers share one url, <R> gets the 2 reviews routes, exit 0', async () => {
    const R = await live();
    const r = await run([], { REST_BASE_URL_REVIEWS: R.url });
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(10);
    const m = /^Checking authors at (http:\/\/\S+) -- the bundled backend \(REST_BASE_URL is unset\)$/.exec(r.out[0] ?? '');
    expect(m).not.toBeNull();
    const u = m![1]!;
    expect(u).not.toBe(R.url);
    expect(r.out.slice(1, 3)).toEqual([
      `Checking books at ${u} -- the bundled backend (REST_BASE_URL is unset)`,
      `Checking reviews at ${R.url} -- REST_BASE_URL_REVIEWS`,
    ]);
    expect(r.out.slice(3)).toEqual(PASS_ALL);
    expect(R.paths).toEqual(REVIEW_ROUTES);
    await expect(fetch(`${u}/authors`)).rejects.toThrow();
  });
});

describe('EB6 - --json on a split estate', () => {
  it("EB2's env: keys baseUrl, backend, origins, ok, routes; values as specified; exit 1", async () => {
    const A = await live();
    const { code, rep } = await runJson({ REST_BASE_URL: A.url, REST_BASE_URL_REVIEWS: DEAD });
    expect(code).toBe(1);
    expect(Object.keys(rep)).toEqual(['baseUrl', 'backend', 'origins', 'ok', 'routes']);
    expect(rep.baseUrl).toBe(A.url);
    expect(rep.backend).toBe('external');
    expect(rep.origins).toEqual({ authors: A.url, books: A.url, reviews: DEAD });
    expect(Object.keys(rep.origins!)).toEqual(['authors', 'books', 'reviews']);
    expect(rep.ok).toBe(false);
    expect(rep.routes.map((x) => x.route)).toEqual(ALL_ROUTES);
    expect(rep.routes.slice(0, 4).every((x) => x.ok)).toBe(true);
    expect(route(rep, '/reviews/by-book').ok).toBe(false);
    expect(route(rep, '/reviews/by-book').problem).toContain('bad port');
    expect(route(rep, '/reviews/by-ids')).toMatchObject({ ok: false, problem: 'skipped: needs a passing /reviews/by-book' });
  });

  it("EB2's env: --json routes match the human report line for line", async () => {
    const A = await live();
    const env = { REST_BASE_URL: A.url, REST_BASE_URL_REVIEWS: DEAD };
    const human = await run([], env);
    const { rep } = await runJson(env);
    const fromJson = rep.routes.map((x) => (x.ok ? `PASS ${x.route}` : `FAIL ${x.route} -- ${x.problem}`));
    expect(fromJson).toEqual(human.out.slice(3, 9));
  });

  it("EB4's env: baseUrl null, backend external, origins = 3 distinct urls", async () => {
    const A = await live();
    const B = await live();
    const R = await live();
    const { code, rep } = await runJson({ REST_BASE_URL_AUTHORS: A.url, REST_BASE_URL_BOOKS: B.url, REST_BASE_URL_REVIEWS: R.url });
    expect(code).toBe(0);
    expect(Object.keys(rep)).toEqual(['baseUrl', 'backend', 'origins', 'ok', 'routes']);
    expect(rep.baseUrl).toBeNull();
    expect(rep.backend).toBe('external');
    expect(rep.origins).toEqual({ authors: A.url, books: B.url, reviews: R.url });
    expect(new Set(Object.values(rep.origins!)).size).toBe(3);
    expect(rep.ok).toBe(true);
  });

  it("EB5's env: backend bundled, baseUrl equals origins.authors and origins.books", async () => {
    const R = await live();
    const { code, rep } = await runJson({ REST_BASE_URL_REVIEWS: R.url });
    expect(code).toBe(0);
    expect(Object.keys(rep)).toEqual(['baseUrl', 'backend', 'origins', 'ok', 'routes']);
    expect(rep.backend).toBe('bundled');
    expect(typeof rep.baseUrl).toBe('string');
    expect(rep.origins!.authors).toBe(rep.baseUrl);
    expect(rep.origins!.books).toBe(rep.baseUrl);
    expect(rep.origins!.reviews).toBe(R.url);
    expect(R.paths).toEqual(REVIEW_ROUTES);
  });
});

describe('EB7 - redirect advice names the right variable', () => {
  it('reviews redirector: /reviews/by-book FAIL ends with "; set REST_BASE_URL_REVIEWS to <R>/v3", exit 1', async () => {
    const A = await live();
    const R = await live();
    const X = await redirector(`${R.url}/v3`);
    const r = await run([], { REST_BASE_URL: A.url, REST_BASE_URL_REVIEWS: X.url });
    expect(r.code).toBe(1);
    const line = r.out.find((l) => l.startsWith('FAIL /reviews/by-book -- '));
    expect(line).toBeDefined();
    expect(line!.endsWith(`; set REST_BASE_URL_REVIEWS to ${R.url}/v3`)).toBe(true);
    expect(r.out.join('\n')).not.toContain('set REST_BASE_URL to');
    expect(X.paths).toEqual(['/reviews/by-book']);
    expect(A.paths).toEqual([...AUTHOR_ROUTES, ...BOOK_ROUTES]);
  });

  it('reviews redirector --json: redirect.suggestedBaseUrl is <R>/v3', async () => {
    const A = await live();
    const R = await live();
    const X = await redirector(`${R.url}/v3`);
    const { code, rep } = await runJson({ REST_BASE_URL: A.url, REST_BASE_URL_REVIEWS: X.url });
    expect(code).toBe(1);
    expect(route(rep, '/reviews/by-book').redirect?.suggestedBaseUrl).toBe(`${R.url}/v3`);
    expect(route(rep, '/reviews/by-book').problem!.endsWith(`; set REST_BASE_URL_REVIEWS to ${R.url}/v3`)).toBe(true);
  });

  it('control: the same redirector as REST_BASE_URL, no family variable, still says "set REST_BASE_URL to <R>/v3"', async () => {
    const R = await live();
    const X = await redirector(`${R.url}/v3`);
    const r = await run([], { REST_BASE_URL: X.url });
    expect(r.code).toBe(1);
    expect(r.out[0]).toBe(`Checking ${X.url} -- REST_BASE_URL`);
    const line = r.out.find((l) => l.startsWith('FAIL /authors -- '));
    expect(line).toBeDefined();
    expect(line!.endsWith(`; set REST_BASE_URL to ${R.url}/v3`)).toBe(true);
    expect(r.out.join('\n')).not.toContain('REST_BASE_URL_');
  });
});

describe('EB8 - README section 3 tells the truth', () => {
  const start = README.indexOf('\n## 3.');
  const end = README.indexOf('\n## 4.');
  const s3 = README.slice(start, end);
  const sentences = s3.split(/(?<=[.!?])\s+|\n+/);

  it('section 3 is found', () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
  });

  it('no longer says a REST_BASE_URL_REVIEWS origin "is not pre-flighted" or that check-backend ignores the family variables', () => {
    expect(s3).not.toMatch(/is not pre-?flighted/i);
    const bad = sentences.filter((x) => /check-backend/.test(x) && /ignor/i.test(x) && /REST_BASE_URL_/.test(x));
    expect(bad).toEqual([]);
  });

  it("a sentence names check-backend and REST_BASE_URL_REVIEWS together and says each route is checked on its family's origin", () => {
    const hit = sentences.filter(
      (x) => x.includes('check-backend') && x.includes('REST_BASE_URL_REVIEWS') && /family's origin/.test(x),
    );
    expect(hit.length).toBeGreaterThan(0);
  });

  it('the check-backend section mentions the per-family header line and the --json origins object', () => {
    expect(s3).toContain('`Checking <family> at <url> -- <variable>`');
    expect(s3).toMatch(/`origins`/);
  });
});
