import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, STATUS_CODES, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { createGateway, type GatewayOptions } from '../src/lib';
import { checkBackend, runCheckBackend } from '../src/check-backend';
import { buildBackend } from '../src/rest-backend/server';

/**
 * iter-134: check-backend names where a redirecting backend points and the
 * REST_BASE_URL to set instead (PRODUCT row 171).
 *
 * Black-box, all in-process on 127.0.0.1 port 0:
 * - FOREIGN is the bundled Fastify backend (a valid contract backend, base `F`),
 *   counting hits with an `onRequest` hook registered before `listen`.
 * - LEGACY (base `G`) is a raw node:http stub that counts hits and answers every
 *   request with status `S`, no body, and a per-case `location` header.
 * Backend-side hit counts are the downstream call-count oracle. No wall-clock bounds.
 */

const REDIRECTS = [301, 302, 303, 307, 308] as const;
const PAGE = '/authors?offset=0&limit=10';
const SKIPPED = 'skipped: needs a passing /authors';
const LATER_ROUTES = ['/authors/by-ids', '/books/by-author', '/books/by-ids', '/reviews/by-book', '/reviews/by-ids'];

let foreign: FastifyInstance;
let legacy: Server;
let F = '';
let G = '';
let foreignPort = 0;
let foreignHits = 0;
let legacyHits = 0;
let status = 301;
/** Computes the `location` header from the raw request url; `undefined` = no header. */
let locationFor: (rawUrl: string) => string | undefined = () => undefined;

function drain(req: IncomingMessage): Promise<void> {
  return new Promise((ok) => {
    req.on('data', () => undefined);
    req.on('end', () => ok());
    req.on('error', () => ok());
  });
}

function answer(req: IncomingMessage, res: ServerResponse): void {
  const loc = locationFor(req.url ?? '/');
  const headers: Record<string, string> = {};
  if (loc !== undefined) headers.location = loc;
  res.writeHead(status, STATUS_CODES[status], headers);
  res.end();
}

beforeAll(async () => {
  foreign = buildBackend({ latencyMs: 0, forceCloseConnections: true } as Parameters<typeof buildBackend>[0]).app;
  foreign.addHook('onRequest', async () => {
    foreignHits += 1;
  });
  F = (await foreign.listen({ port: 0, host: '127.0.0.1' })).replace(/\/$/, '');
  foreignPort = Number(new URL(F).port);

  legacy = createServer((req, res) => {
    legacyHits += 1;
    void drain(req).then(() => answer(req, res));
  });
  await new Promise<void>((ok) => legacy.listen(0, '127.0.0.1', () => ok()));
  const a = legacy.address();
  if (a === null || typeof a === 'string') throw new Error('no address');
  G = `http://127.0.0.1:${a.port}`;
});

afterAll(async () => {
  legacy.closeAllConnections();
  await new Promise<void>((ok) => legacy.close(() => ok()));
  await foreign.close();
});

beforeEach(() => {
  foreignHits = 0;
  legacyHits = 0;
  status = 301;
  locationFor = (raw) => F + raw;
});

const PREFIX = (s: number) => `Downstream REST error ${s} ${STATUS_CODES[s]} for /authors`;

function expectedRoute0(s: number, location: string, suggested: string | null) {
  const tail = suggested === null ? '' : `; set REST_BASE_URL to ${suggested}`;
  return {
    route: '/authors',
    ok: false,
    problem: `${PREFIX(s)}; redirected to ${location}, which the gateway never follows${tail}`,
    redirect: { status: s, location, suggestedBaseUrl: suggested },
  };
}

function expectSkippedRest(routes: Array<Record<string, unknown>>): void {
  expect(routes.slice(1)).toEqual(LATER_ROUTES.map((route) => ({ route, ok: false, problem: SKIPPED })));
  for (const r of routes.slice(1)) expect(Object.prototype.hasOwnProperty.call(r, 'redirect')).toBe(false);
}

function mkIo() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

// ---------- EB1 ----------
describe('EB1 - checkBackend report object names the redirect', () => {
  for (const s of REDIRECTS) {
    it(`${s}: routes[0] carries problem + redirect {status, location, suggestedBaseUrl: F}; legacy 1, foreign 0`, async () => {
      status = s;
      const rep = await checkBackend(G);
      expect(rep.ok).toBe(false);
      expect(rep.routes).toHaveLength(6);
      expect(rep.routes[0]).toEqual(expectedRoute0(s, F + PAGE, F));
      expectSkippedRest(rep.routes as unknown as Array<Record<string, unknown>>);
      expect(legacyHits).toBe(1);
      expect(foreignHits).toBe(0);
    });
  }
});

// ---------- EB2 ----------
describe('EB2 - human CLI output', () => {
  it('301: exit 1, exact lines in order; foreign 0', async () => {
    status = 301;
    const { io, out } = mkIo();
    await expect(runCheckBackend([], { REST_BASE_URL: G }, io)).resolves.toBe(1);
    expect(out).toEqual([
      `Checking ${G} -- REST_BASE_URL`,
      `FAIL /authors -- ${expectedRoute0(301, F + PAGE, F).problem}`,
      ...LATER_ROUTES.map((r) => `FAIL ${r} -- ${SKIPPED}`),
      '0/6 routes match the REST contract',
    ]);
    expect(legacyHits).toBe(1);
    expect(foreignHits).toBe(0);
  });
});

// ---------- EB3 + EB4 ----------
async function runJson308(): Promise<{ code: number; body: any }> {
  status = 308;
  const { io, out } = mkIo();
  const code = await runCheckBackend(['--json'], { REST_BASE_URL: G }, io);
  expect(out).toHaveLength(1);
  return { code, body: JSON.parse(out[0] as string) };
}

describe('EB3 - --json CLI output', () => {
  it('308: exit 1, one JSON line, backend external, routes[0] = EB1 object; foreign 0', async () => {
    const { code, body } = await runJson308();
    expect(code).toBe(1);
    expect(body.backend).toBe('external');
    expect(body.ok).toBe(false);
    expect(body.routes[0]).toEqual(expectedRoute0(308, F + PAGE, F));
    expect(body.routes).toHaveLength(6);
    for (const r of body.routes.slice(1)) expect(Object.prototype.hasOwnProperty.call(r, 'redirect')).toBe(false);
    expect(legacyHits).toBe(1);
    expect(foreignHits).toBe(0);
  });
});

describe('EB4 - end-to-end on-ramp: the suggested base passes', () => {
  it('re-running with redirect.suggestedBaseUrl exits 0 with 6/6', async () => {
    const { body } = await runJson308();
    const suggested = body.routes[0].redirect.suggestedBaseUrl as string;
    expect(suggested).toBe(F);
    legacyHits = 0;
    foreignHits = 0;
    const { io, out } = mkIo();
    await expect(runCheckBackend([], { REST_BASE_URL: suggested }, io)).resolves.toBe(0);
    expect(out[out.length - 1]).toBe('6/6 routes match the REST contract');
    expect(legacyHits).toBe(0);
    expect(foreignHits).toBe(6);
  });
});

// ---------- EB5 ----------
describe('EB5 - moved path prefix', () => {
  it('base G/old, 301 to F/api/v1/...: suggestedBaseUrl F/api/v1', async () => {
    status = 301;
    locationFor = (raw) => F + '/api/v1' + raw.replace(/^\/old/, '');
    const rep = await checkBackend(G + '/old');
    const loc = F + '/api/v1' + PAGE;
    expect(rep.routes[0]?.redirect?.location).toBe(loc);
    expect(rep.routes[0]?.redirect?.suggestedBaseUrl).toBe(F + '/api/v1');
    expect((rep.routes[0]?.problem ?? '').endsWith(`set REST_BASE_URL to ${F}/api/v1`)).toBe(true);
    expect(rep.routes[0]).toEqual(expectedRoute0(301, loc, F + '/api/v1'));
    expect(legacyHits).toBe(1);
    expect(foreignHits).toBe(0);
  });
});

// ---------- EB6 ----------
describe('EB6 - relative Location resolves against the requested URL', () => {
  it('307 to /v2/authors?...: location G/v2/..., suggestedBaseUrl G/v2', async () => {
    status = 307;
    locationFor = () => '/v2/authors?offset=0&limit=10';
    const rep = await checkBackend(G);
    expect(rep.routes[0]?.redirect).toEqual({ status: 307, location: G + '/v2' + PAGE, suggestedBaseUrl: G + '/v2' });
    expect(rep.routes[0]).toEqual(expectedRoute0(307, G + '/v2' + PAGE, G + '/v2'));
    expect(legacyHits).toBe(1);
    expect(foreignHits).toBe(0);
  });
});

// ---------- EB7 ----------
describe('EB7 - no suggestion when the target path does not end with the route', () => {
  it('302 to F/login: suggestedBaseUrl null, no "set REST_BASE_URL" clause', async () => {
    status = 302;
    locationFor = () => F + '/login';
    const rep = await checkBackend(G);
    expect(rep.routes[0]).toEqual({
      route: '/authors',
      ok: false,
      problem: `${PREFIX(302)}; redirected to ${F}/login, which the gateway never follows`,
      redirect: { status: 302, location: `${F}/login`, suggestedBaseUrl: null },
    });
    expect(legacyHits).toBe(1);
    expect(foreignHits).toBe(0);
  });

  it('suggestion rule: trailing "/" is never emitted and the query string is ignored', async () => {
    status = 301;
    locationFor = () => F + '/authors?other=1';
    const rep = await checkBackend(G);
    expect(rep.routes[0]?.redirect).toEqual({ status: 301, location: F + '/authors?other=1', suggestedBaseUrl: F });
    expect(rep.routes[0]?.redirect?.suggestedBaseUrl?.endsWith('/')).toBe(false);
  });
});

// ---------- EB8 ----------
describe('EB8 - unchanged text when there is nothing to report', () => {
  const cases: Array<[string, number, (raw: string) => string | undefined]> = [
    ['302 with no location header', 302, () => undefined],
    ['302 with an unparseable location', 302, () => 'http://['],
    ['500 carrying a location', 500, (raw) => F + raw],
  ];
  for (const [label, s, loc] of cases) {
    it(`${label}: routes[0] is exactly today's object, no redirect key`, async () => {
      status = s;
      locationFor = loc;
      const rep = await checkBackend(G);
      expect(rep.routes[0]).toEqual({ route: '/authors', ok: false, problem: PREFIX(s) });
      expect(Object.prototype.hasOwnProperty.call(rep.routes[0], 'redirect')).toBe(false);
      expect(legacyHits).toBe(1);
      expect(foreignHits).toBe(0);
    });
  }
});

// ---------- EB9 ----------
describe('EB9 - nothing reaches clients, hooks or /readyz', () => {
  it('301: GraphQL error text/extensions unchanged, no F origin or "redirected" in the response or events', async () => {
    status = 301;
    const events: unknown[] = [];
    const gw = createGateway({ restBaseUrl: G, onDownstreamCall: (e: unknown) => events.push(e) } as GatewayOptions);
    let text = '';
    try {
      const res = await gw.fetch('http://gateway.local/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ author(id:"a1"){ name } }' }),
      });
      text = await res.text();
    } finally {
      await gw.close();
    }
    const body = JSON.parse(text);
    expect(body.errors?.[0]?.message).toBe('Downstream REST error 301 Moved Permanently for /authors/by-ids');
    expect(body.errors?.[0]?.extensions).toEqual({ code: 'DOWNSTREAM_ERROR', status: 301 });
    expect(text).not.toContain(`127.0.0.1:${foreignPort}`);
    expect(text).not.toContain('redirected');
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) {
      expect(JSON.stringify(e)).not.toContain(`127.0.0.1:${foreignPort}`);
      expect(Object.prototype.hasOwnProperty.call(e, 'location')).toBe(false);
    }
    expect(foreignHits).toBe(0);
  });

  it('301: /readyz answers 503 with the exact unready body; foreign 0', async () => {
    status = 301;
    const gw = createGateway({ restBaseUrl: G });
    try {
      const res = await gw.fetch(new Request('http://gateway.local/readyz'));
      expect(res.status).toBe(503);
      expect(await res.text()).toBe('{"status":"unready","code":"DOWNSTREAM_ERROR"}');
    } finally {
      await gw.close();
    }
    expect(foreignHits).toBe(0);
  });
});

// ---------- EB10 ----------
describe('EB10 - call counts: one legacy call, zero foreign, then stop', () => {
  for (const s of REDIRECTS) {
    it(`${s}: human CLI makes exactly 1 legacy call and 0 foreign calls`, async () => {
      status = s;
      const { io } = mkIo();
      await expect(runCheckBackend([], { REST_BASE_URL: G }, io)).resolves.toBe(1);
      expect(legacyHits).toBe(1);
      expect(foreignHits).toBe(0);
    });
  }

  it('fixture control: FOREIGN counts hits (a direct check costs exactly 6)', async () => {
    const rep = await checkBackend(F);
    expect(rep.ok).toBe(true);
    expect(foreignHits).toBe(6);
    expect(legacyHits).toBe(0);
  });
});
