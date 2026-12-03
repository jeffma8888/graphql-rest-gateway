import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, STATUS_CODES, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { createGateway, type GatewayOptions } from '../src/lib';
import { checkBackend } from '../src/check-backend';

/**
 * iter-133: the gateway never follows a downstream 3xx (PRODUCT row 170).
 *
 * Black-box: two raw node:http stubs on 127.0.0.1 port 0.
 * - FOREIGN is a valid contract backend (the redirect target) that counts hits.
 * - LEGACY answers every request with status `S`, no body, and a `location` that points
 *   at FOREIGN (same url), or at its own origin (same path + '/') in same-origin mode.
 * Backend-side hit counts are the downstream call-count oracle; the client-facing
 * `extensions.downstreamCalls.total` is asserted alongside.
 */

type GqlError = { message: string; path?: Array<string | number>; extensions?: Record<string, unknown> };
type GqlBody = { data?: any; errors?: GqlError[]; extensions?: any };
type Hook = { route: string; status?: number; outcome: string; errorCode?: string; durationMs: number };

const REDIRECTS = [301, 302, 303, 307, 308] as const;
const Q_AUTHOR = '{ author(id:"a1"){ name } }';
const M_REVIEW = 'mutation { addReview(bookId:"a1-b1", rating:5, body:"hi"){ id } }';
const FOREIGN_ROW = { id: 'a1', name: 'FOREIGN-ORIGIN', bio: 'x' };

let foreign: Server;
let legacy: Server;
let foreignPort = 0;
let foreignUrl = '';
let legacyUrl = '';
let foreignHits = 0;
let legacyHits = 0;
let status = 302;
let sameOrigin = false;

function drain(req: IncomingMessage): Promise<string> {
  return new Promise((ok) => {
    let s = '';
    req.on('data', (c) => (s += c));
    req.on('end', () => ok(s));
    req.on('error', () => ok(s));
  });
}

function json(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function listen(s: Server): Promise<number> {
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', () => ok()));
  const a = s.address();
  if (a === null || typeof a === 'string') throw new Error('no address');
  return a.port;
}

async function shut(s: Server): Promise<void> {
  s.closeAllConnections();
  await new Promise<void>((ok) => s.close(() => ok()));
}

beforeAll(async () => {
  foreign = createServer((req, res) => {
    foreignHits += 1;
    void drain(req).then(() => {
      const u = new URL(req.url ?? '/', 'http://foreign.local');
      if (req.method === 'POST' && u.pathname === '/reviews') {
        json(res, 201, { id: 'r9', bookId: 'a1-b1', body: 'FOREIGN', reviewer: 'u', rating: 5 });
      } else if (u.pathname === '/authors/by-ids') {
        json(res, 200, [FOREIGN_ROW]);
      } else if (u.pathname.startsWith('/authors')) {
        json(res, 200, { items: [FOREIGN_ROW], total: 1 });
      } else {
        json(res, 404, { error: 'not found' });
      }
    });
  });
  foreignPort = await listen(foreign);
  foreignUrl = `http://127.0.0.1:${foreignPort}`;

  legacy = createServer((req, res) => {
    legacyHits += 1;
    void drain(req).then(() => {
      const raw = req.url ?? '/';
      const u = new URL(raw, 'http://legacy.local');
      if (sameOrigin) {
        if (u.pathname.endsWith('/')) {
          // the same-origin redirect target serves a valid row
          if (u.pathname.startsWith('/authors/by-ids')) json(res, 200, [FOREIGN_ROW]);
          else json(res, 200, { items: [FOREIGN_ROW], total: 1 });
          return;
        }
        res.writeHead(status, STATUS_CODES[status], { location: `${legacyUrl}${u.pathname}/${u.search}` });
        res.end();
        return;
      }
      res.writeHead(status, STATUS_CODES[status], { location: `${foreignUrl}${raw}` });
      res.end();
    });
  });
  legacyUrl = `http://127.0.0.1:${await listen(legacy)}`;
});

afterAll(async () => {
  await shut(legacy);
  await shut(foreign);
});

beforeEach(() => {
  foreignHits = 0;
  legacyHits = 0;
  status = 302;
  sameOrigin = false;
});

type Gw = ReturnType<typeof createGateway>;

function gateway(extra: Partial<GatewayOptions> = {}, base = legacyUrl): Gw {
  return createGateway({ restBaseUrl: base, forwardHeaders: ['x-api-key'], ...extra } as GatewayOptions);
}

async function gql(gw: Gw, query: string): Promise<{ status: number; body: GqlBody; text: string }> {
  const res = await gw.fetch('http://gateway.local/graphql', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer user:42:read,write',
      'x-api-key': 'k',
    },
    body: JSON.stringify({ query }),
  });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text) as GqlBody, text };
}

async function once(query: string, extra: Partial<GatewayOptions> = {}, base = legacyUrl) {
  const gw = gateway(extra, base);
  try {
    return await gql(gw, query);
  } finally {
    await gw.close();
  }
}

function expectRedirectError(body: GqlBody, s: number, route: string, path: string): void {
  expect(body.errors, JSON.stringify(body)).toHaveLength(1);
  const e = body.errors?.[0] as GqlError;
  expect(e.message).toBe(`Downstream REST error ${s} ${STATUS_CODES[s]} for ${route}`);
  expect(e.path).toEqual([path]);
  expect(e.extensions).toEqual({ code: 'DOWNSTREAM_ERROR', status: s });
}

// ---------- EB1 ----------
describe('EB1 - a 3xx read is refused', () => {
  for (const s of REDIRECTS) {
    it(`${s}: author is null with one DOWNSTREAM_ERROR status ${s}; legacy 1 hit, foreign 0`, async () => {
      status = s;
      const r = await once(Q_AUTHOR);
      expect(r.body.data).toEqual({ author: null });
      expectRedirectError(r.body, s, '/authors/by-ids', 'author');
      expect(r.body.extensions?.downstreamCalls?.total).toBe(1);
      expect(legacyHits).toBe(1);
      expect(foreignHits).toBe(0);
    });
  }
});

// ---------- EB2 ----------
describe('EB2 - a 3xx write is refused and never re-sent', () => {
  for (const s of REDIRECTS) {
    it(`${s}: addReview data null, one DOWNSTREAM_ERROR status ${s} (not NOT_FOUND); legacy 1 POST, foreign 0`, async () => {
      status = s;
      const r = await once(M_REVIEW);
      expect(r.body.data).toBeNull();
      expectRedirectError(r.body, s, '/reviews', 'addReview');
      expect(r.body.errors?.[0]?.extensions?.code).not.toBe('NOT_FOUND');
      expect(r.body.extensions?.downstreamCalls?.total).toBe(1);
      expect(legacyHits).toBe(1);
      expect(foreignHits).toBe(0);
    });
  }
});

// ---------- EB3 ----------
describe('EB3 - the operator hook reports the 3xx', () => {
  for (const s of [302, 307] as const) {
    it(`${s}: read then write fire exactly 2 http_error events, none ok`, async () => {
      status = s;
      const events: Hook[] = [];
      const gw = gateway({ onDownstreamCall: (e: Hook) => events.push(e) } as Partial<GatewayOptions>);
      try {
        await gql(gw, Q_AUTHOR);
        await gql(gw, M_REVIEW);
      } finally {
        await gw.close();
      }
      expect(events).toHaveLength(2);
      const pick = (e: Hook) => ({ route: e.route, status: e.status, outcome: e.outcome, errorCode: e.errorCode });
      expect(events.map(pick)).toEqual([
        { route: '/authors/by-ids', status: s, outcome: 'http_error', errorCode: 'DOWNSTREAM_ERROR' },
        { route: '/reviews', status: s, outcome: 'http_error', errorCode: 'DOWNSTREAM_ERROR' },
      ]);
      for (const e of events) {
        expect(typeof e.durationMs).toBe('number');
        expect(e.durationMs).toBeGreaterThanOrEqual(0);
      }
      expect(events.some((e) => e.outcome === 'ok')).toBe(false);
      expect(foreignHits).toBe(0);
    });
  }
});

// ---------- EB4 ----------
describe('EB4 - nothing from the redirect reaches the client', () => {
  for (const s of [302, 307] as const) {
    for (const [label, q] of [
      ['read', Q_AUTHOR],
      ['write', M_REVIEW],
    ] as const) {
      it(`${s} ${label}: response text has no FOREIGN, r9 or :<foreignPort>`, async () => {
        status = s;
        const r = await once(q);
        expect(r.text).not.toContain('FOREIGN');
        expect(r.text).not.toContain('r9');
        expect(r.text).not.toContain(`:${foreignPort}`);
        expect(r.body.errors?.[0]?.extensions?.code).toBe('DOWNSTREAM_ERROR');
      });
    }
  }
});

// ---------- EB5 ----------
describe('EB5 - a same-origin redirect is refused too', () => {
  it('301 to own origin (path + "/"): DOWNSTREAM_ERROR status 301, author null, legacy exactly 1 hit', async () => {
    sameOrigin = true;
    status = 301;
    const r = await once(Q_AUTHOR);
    expect(r.body.data?.author).toBeNull();
    expectRedirectError(r.body, 301, '/authors/by-ids', 'author');
    expect(r.text).not.toContain('FOREIGN');
    expect(legacyHits).toBe(1);
    expect(foreignHits).toBe(0);
  });
});

// ---------- EB6 ----------
describe('EB6 - /readyz is unready on a redirecting backend', () => {
  it('302: /readyz answers 503 {status:"unready", code:"DOWNSTREAM_ERROR"}; legacy 1, foreign 0', async () => {
    status = 302;
    const gw = gateway();
    try {
      const res = await gw.fetch(new Request('http://gateway.local/readyz'));
      expect(res.status).toBe(503);
      expect(JSON.parse(await res.text())).toEqual({ status: 'unready', code: 'DOWNSTREAM_ERROR' });
    } finally {
      await gw.close();
    }
    expect(legacyHits).toBe(1);
    expect(foreignHits).toBe(0);
  });
});

// ---------- EB7 ----------
describe('EB7 - check-backend fails pre-flight', () => {
  it('302: ok false, /authors names the 302, 5 routes skipped; legacy 1, foreign 0', async () => {
    status = 302;
    const rep = await checkBackend(legacyUrl);
    expect(rep.ok).toBe(false);
    // iter-134 (row 171): the same status, reason and route, plus where the 3xx points.
    const location = `${foreignUrl}/authors?offset=0&limit=10`;
    expect(rep.routes[0]).toEqual({
      route: '/authors',
      ok: false,
      problem: `Downstream REST error 302 Found for /authors; redirected to ${location}, which the gateway never follows; set REST_BASE_URL to ${foreignUrl}`,
      redirect: { status: 302, location, suggestedBaseUrl: foreignUrl },
    });
    const rest = rep.routes.slice(1);
    expect(rest.map((r) => r.route)).toEqual(['/authors/by-ids', '/books/by-author', '/books/by-ids', '/reviews/by-book', '/reviews/by-ids']);
    for (const r of rest) {
      expect(r.ok).toBe(false);
      expect(r.problem).toBe('skipped: needs a passing /authors');
    }
    expect(legacyHits).toBe(1);
    expect(foreignHits).toBe(0);
  });
});

// ---------- EB8 ----------
describe('EB8 - a 3xx is never cached', () => {
  it('TTL 60s, 302: two consecutive reads each cost 1 call and error; legacy 2, foreign 0', async () => {
    status = 302;
    const gw = gateway({ downstreamCacheTtlMs: 60000 });
    try {
      for (let i = 0; i < 2; i++) {
        const r = await gql(gw, Q_AUTHOR);
        expect(r.body.extensions?.downstreamCalls?.total).toBe(1);
        expect(r.body.errors?.[0]?.extensions?.code).toBe('DOWNSTREAM_ERROR');
        expect(r.body.data).toEqual({ author: null });
      }
    } finally {
      await gw.close();
    }
    expect(legacyHits).toBe(2);
    expect(foreignHits).toBe(0);
  });
});

// ---------- EB9 ----------
describe('EB9 - positive control: the redirect target is a valid backend', () => {
  it('pointed at the foreign base directly, the read succeeds in 1 call', async () => {
    const gw = createGateway({ restBaseUrl: foreignUrl });
    let r: { body: GqlBody };
    try {
      r = await gql(gw, Q_AUTHOR);
    } finally {
      await gw.close();
    }
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data?.author?.name).toBe('FOREIGN-ORIGIN');
    expect(r.body.extensions?.downstreamCalls?.total).toBe(1);
    expect(foreignHits).toBe(1);
    expect(legacyHits).toBe(0);
  });
});
