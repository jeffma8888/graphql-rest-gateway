import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, type GatewayOptions } from '../src/lib';

/**
 * iter-141: the validation→execute cache handshake is deleted (PRODUCT row 172).
 * Admission keeps today's observable behaviour, and the rule "the static cost
 * check skips variable-dependent and multi-operation documents; execute
 * enforces them" is pinned per request and per operation run.
 *
 * Black-box: every case boots its own bundled `buildBackend` with an
 * `onRequest` hook logging `METHOD path` (excluding `/health` and
 * `/__stats*`). Call counts are checked against that log, `onDownstreamCall`
 * events and `extensions.downstreamCalls.total`. EB9 is the spec's own
 * structural check, read from files at test time. No wall-clock assertion
 * (H2), no sha or line pin (H1).
 */

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(REPO, 'src');

const DEEP = `{ edges { node { name books { title reviews { rating } } } } }`;
const VAR_Q = `query Q($n: Int) { authors(first: $n) ${DEEP} }`;
const MULTI = `query A { book(id: "a1-b1") { title } } query B { authors(first: 100) ${DEEP} }`;
const STATIC_BIG = `{ authors(first: 100) ${DEEP} }`;
const STATIC_SMALL = `{ book(id: "a1-b1") { title } }`;
const DEPTH_DOC = `query A { book(id: "a1-b1") { title } } query B { authors(first: 1) ${DEEP} }`;

const TOO_COMPLEX_MSG = 'Query is too complex: cost 3901 exceeds the maximum of 50.';
const TOO_COMPLEX_EXT = { code: 'QUERY_TOO_COMPLEX', cost: 3901, maxComplexity: 50 };

type GqlError = { message: string; path?: Array<string | number>; extensions?: Record<string, any> };
type Body = { data?: any; errors?: GqlError[]; extensions?: any };
type Gw = ReturnType<typeof createGateway>;
type Backend = { url: string; log: string[] };

const pathOf = (u: string) => new URL(u, 'http://x').pathname;

const opened: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  for (const o of opened.splice(0).reverse()) {
    try {
      await o.close();
    } catch {
      /* ignore */
    }
  }
});

async function backend(): Promise<Backend> {
  const app: FastifyInstance = buildBackend({ latencyMs: 0 }).app;
  const log: string[] = [];
  app.addHook('onRequest', async (req) => {
    const p = pathOf(req.url);
    if (p === '/health' || p.startsWith('/__stats')) return;
    log.push(`${req.method} ${p}`);
  });
  const url = (await app.listen({ port: 0, host: '127.0.0.1' })).replace(/\/$/, '');
  opened.push({
    close: async () => {
      const closing = app.close();
      app.server.closeAllConnections();
      await closing;
    },
  });
  return { url, log };
}

type Setup = { be: Backend; gw: Gw; events: string[] };

async function setup(extra: Partial<GatewayOptions> = {}): Promise<Setup> {
  const be = await backend();
  const events: string[] = [];
  const gw = createGateway({
    restBaseUrl: be.url,
    maxComplexity: 50,
    onDownstreamCall: (e: { route: string }) => {
      events.push(e.route);
    },
    ...extra,
  } as GatewayOptions);
  opened.push({ close: () => gw.close() });
  return { be, gw, events };
}

type Run = { status: number; body: Body; calls: string[]; events: string[] };

async function run(
  s: Setup,
  query: string,
  variables?: Record<string, unknown>,
  operationName?: string,
): Promise<Run> {
  const mark = s.be.log.length;
  const emark = s.events.length;
  const payload: Record<string, unknown> = { query };
  if (variables) payload.variables = variables;
  if (operationName) payload.operationName = operationName;
  const res = await s.gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  );
  const body = (await res.json()) as Body;
  await new Promise((r) => setTimeout(r, 10)); // let late hook events settle
  return { status: res.status, body, calls: s.be.log.slice(mark), events: s.events.slice(emark) };
}

/** Exact call count, agreed by backend log, hook events and downstreamCalls.total. */
function expectCalls(r: Run, n: number): void {
  expect(r.calls).toHaveLength(n);
  expect(r.events).toHaveLength(n);
  expect(r.body.extensions?.downstreamCalls?.total ?? 0).toBe(n);
}

/** Never a `-1` sentinel on a reply. */
function expectNoSentinel(r: Run): void {
  const qc = r.body.extensions?.queryComplexity;
  if (qc !== undefined) {
    expect(qc.cost).not.toBe(-1);
    expect(qc.depth).not.toBe(-1);
  }
  for (const e of r.body.errors ?? []) {
    expect(e.extensions?.cost).not.toBe(-1);
    expect(e.extensions?.depth).not.toBe(-1);
  }
}

function expectOkCheapVar(r: Run): void {
  expect(r.status).toBe(200);
  expect(r.body.errors).toBeUndefined();
  expect(r.body.data?.authors?.edges).toHaveLength(1);
  expect(r.body.extensions?.queryComplexity).toEqual({ cost: 40, depth: 6 });
  expectCalls(r, 3);
  expectNoSentinel(r);
}

function expectTooComplex(r: Run): void {
  expect(r.status).toBe(200);
  const errors = r.body.errors ?? [];
  expect(errors).toHaveLength(1);
  expect(errors.map((e) => e.message)).toEqual([TOO_COMPLEX_MSG]);
  expect(errors.map((e) => e.extensions)).toEqual([TOO_COMPLEX_EXT]);
  expect(r.body.data?.authors ?? undefined).toBeUndefined();
  expect(r.body.extensions?.queryComplexity).toBeUndefined();
  expectCalls(r, 0);
  expectNoSentinel(r);
}

function expectOkBookA(r: Run): void {
  expect(r.status).toBe(200);
  expect(r.body.errors).toBeUndefined();
  expect(typeof r.body.data?.book?.title).toBe('string');
  expect((r.body.data?.book?.title as string).length).toBeGreaterThan(0);
  expect(r.body.extensions?.queryComplexity).toEqual({ cost: 2, depth: 2 });
  expectCalls(r, 1);
  expectNoSentinel(r);
}

// ---------- EB1 ----------
describe('EB1 - variable doc, cheap variables', () => {
  it('n=1 runs: 1 edge, cost 40 / depth 6, 3 downstream calls', async () => {
    const s = await setup();
    expectOkCheapVar(await run(s, VAR_Q, { n: 1 }));
  });
});

// ---------- EB2 ----------
describe('EB2 - variable doc, expensive variables', () => {
  it('n=100 is refused with QUERY_TOO_COMPLEX cost 3901 at 0 calls', async () => {
    const s = await setup();
    expectTooComplex(await run(s, VAR_Q, { n: 100 }));
  });
});

// ---------- EB3 ----------
describe('EB3 - variable verdicts are per request, never per document', () => {
  it('n=100, n=1, n=100, n=1 on one gateway: rejected, ok, rejected, ok', async () => {
    const s = await setup();
    expectTooComplex(await run(s, VAR_Q, { n: 100 }));
    expectOkCheapVar(await run(s, VAR_Q, { n: 1 }));
    expectTooComplex(await run(s, VAR_Q, { n: 100 }));
    expectOkCheapVar(await run(s, VAR_Q, { n: 1 }));
  });

  it('ok first, then rejected: a cheap verdict is not reused for expensive variables', async () => {
    const s = await setup();
    expectOkCheapVar(await run(s, VAR_Q, { n: 1 }));
    expectTooComplex(await run(s, VAR_Q, { n: 100 }));
  });
});

// ---------- EB4 ----------
describe('EB4 - multi-operation doc, cheap operation run', () => {
  it('operationName A runs at cost 2 / depth 2, 1 call; sibling B does not refuse it', async () => {
    const s = await setup();
    expectOkBookA(await run(s, MULTI, undefined, 'A'));
  });
});

// ---------- EB5 ----------
describe('EB5 - multi-operation doc, expensive operation run', () => {
  it('operationName B is refused with cost 3901 at 0 calls', async () => {
    const s = await setup();
    expectTooComplex(await run(s, MULTI, undefined, 'B'));
  });
});

// ---------- EB6 ----------
describe('EB6 - multi-operation verdicts are per operation run', () => {
  it('A, B, A, B on one gateway: ok, rejected, ok, rejected', async () => {
    const s = await setup();
    expectOkBookA(await run(s, MULTI, undefined, 'A'));
    expectTooComplex(await run(s, MULTI, undefined, 'B'));
    expectOkBookA(await run(s, MULTI, undefined, 'A'));
    expectTooComplex(await run(s, MULTI, undefined, 'B'));
  });

  it('B first, then A: a rejected sibling leaves A admissible', async () => {
    const s = await setup();
    expectTooComplex(await run(s, MULTI, undefined, 'B'));
    expectOkBookA(await run(s, MULTI, undefined, 'A'));
  });
});

// ---------- EB7 ----------
describe('EB7 - static docs refused statically and measured on every send', () => {
  it('a static over-budget doc sent twice is refused both times at 0 calls', async () => {
    const s = await setup();
    expectTooComplex(await run(s, STATIC_BIG));
    expectTooComplex(await run(s, STATIC_BIG));
  });

  it('a static cheap doc sent 3 times reports cost 2 / depth 2 every time at 1 call', async () => {
    const s = await setup();
    for (let i = 0; i < 3; i++) {
      expectOkBookA(await run(s, STATIC_SMALL));
    }
  });
});

// ---------- EB8 ----------
describe('EB8 - depth stays whole-document', () => {
  it('maxDepth 4: operation A of a doc whose sibling B is depth 6 is refused QUERY_TOO_DEEP at 0 calls', async () => {
    const s = await setup({ maxDepth: 4 });
    const r = await run(s, DEPTH_DOC, undefined, 'A');
    expect(r.status).toBe(200);
    const errors = r.body.errors ?? [];
    expect(errors).toHaveLength(1);
    expect(errors.map((e) => e.message)).toEqual(['Query is too deep: depth 6 exceeds the maximum of 4.']);
    expect(errors.map((e) => e.extensions)).toEqual([{ code: 'QUERY_TOO_DEEP', depth: 6, maxDepth: 4 }]);
    expectCalls(r, 0);
  });
});

// ---------- EB9 ----------
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

const rel = (p: string) => path.relative(REPO, p).split(path.sep).join('/');

describe('EB9 - the handshake is gone (structural)', () => {
  it('no file under src/ names getValidationResult, setValidationResult or ValidationResult', () => {
    const files = walk(SRC);
    expect(files.length).toBeGreaterThan(0);
    const hits: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      for (const id of ['getValidationResult', 'setValidationResult', 'ValidationResult']) {
        if (text.includes(id)) hits.push(`${rel(f)}: ${id}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('validation-cache.ts still exports buildFragmentMap and declares no WeakMap', () => {
    const text = readFileSync(path.join(SRC, 'gateway', 'security', 'validation-cache.ts'), 'utf8');
    expect(/export\s+(async\s+)?(function|const|let)\s+buildFragmentMap\b/.test(text)).toBe(true);
    expect(text.match(/.{0,40}WeakMap.{0,40}/g) ?? []).toEqual([]);
  });

  it('no security/ file nor server.ts contains a cost: -1 or depth: -1 sentinel', () => {
    const files = [
      ...walk(path.join(SRC, 'gateway', 'security')),
      path.join(SRC, 'gateway', 'server.ts'),
    ];
    const hits: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      if (/\bcost\s*:\s*-\s*1\b/.test(text)) hits.push(`${rel(f)}: cost: -1`);
      if (/\bdepth\s*:\s*-\s*1\b/.test(text)) hits.push(`${rel(f)}: depth: -1`);
    }
    expect(hits).toEqual([]);
  });

  it("server.ts no longer says the rules fill the shared validation cache queryComplexityPlugin reads", () => {
    const text = readFileSync(path.join(SRC, 'gateway', 'server.ts'), 'utf8');
    expect(text.includes('securityPlugin')).toBe(true);
    // Collapse comment line breaks and leading `*` so a wrapped sentence still matches.
    const flat = text.replace(/\n\s*\*\s?/g, ' ').replace(/\s+/g, ' ');
    // Report only the offending snippet, never the whole file.
    const claims = [
      /fill[^.]{0,40}shared validation cache/i,
      /validation cache[^.]{0,40}queryComplexityPlugin[^.]{0,20}reads/i,
    ]
      .map((re) => flat.match(re)?.[0])
      .filter((m): m is string => m !== undefined);
    expect(claims).toEqual([]);
  });
});
