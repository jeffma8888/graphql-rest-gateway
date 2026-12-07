import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, NAIVE, type GatewayOptions } from '../src/lib';
import { runCheckBackend } from '../src/check-backend';

/**
 * iter-144: bulk `Query.authorsByIds(ids: [ID!]!): [Author]!` over the batched
 * `GET /authors/by-ids` route, joining the lookahead as a by-id root so a
 * selected `books` prefetches in the same tick (PRODUCT row 181).
 *
 * Black-box: every case boots its own bundled `buildBackend` whose `onRequest`
 * hook logs `METHOD path` plus the raw URL (excluding `/health`, `/__stats*`).
 * Call counts are checked at the backend, through `onDownstreamCall` and
 * through `extensions.downstreamCalls.total`.
 *
 * "Same tick" is checked STRUCTURALLY, never by wall time: in hold mode the
 * backend parks every request before its handler runs, so no reply can be
 * delivered. A request that arrives while the first one is still parked was
 * sent without waiting for any reply. A settle window only gives requests the
 * chance to arrive; a slow machine can only make the check fail, never pass.
 * No wall-clock assertion (H2), no sha or line pin (H1).
 */

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE_MODULES = path.join(REPO, 'node_modules');
const CODEGEN = path.join(NODE_MODULES, '@graphql-codegen', 'cli', 'cjs', 'bin.js');
const README = readFileSync(path.join(REPO, 'README.md'), 'utf8');
/** The README's pre-filled sample query, read at test time (anchored on `query Sample {`). */
const SAMPLE = (README.match(/```graphql\n(query Sample \{[\s\S]*?)\n```/) ?? [])[1] ?? '';

const AUTHORS_BY_IDS = 'GET /authors/by-ids';
const BOOKS_BY_AUTHOR = 'GET /books/by-author';
const BOOKS_BY_IDS = 'GET /books/by-ids';
const REVIEWS_BY_BOOK = 'GET /reviews/by-book';

const F = ['a1', 'a2', 'a3', 'a4', 'a5'];
const NAMES: Record<string, string> = { a1: 'Ada Lovelace', a2: 'Alan Turing' };

type GqlError = { message: string; path?: Array<string | number>; extensions?: Record<string, any> };
type Body = { data?: any; errors?: GqlError[]; extensions?: any };
type Gw = ReturnType<typeof createGateway>;
type Backend = {
  url: string;
  log: string[];
  urls: string[];
  hold: () => void;
  release: () => void;
};

const pathOf = (u: string) => new URL(u, 'http://x').pathname;
const param = (u: string | undefined, k: string) => new URL(u ?? '', 'http://x').searchParams.get(k);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
  const urls: string[] = [];
  let holding = false;
  let waiters: Array<() => void> = [];
  app.addHook('onRequest', async (req) => {
    const p = pathOf(req.url);
    if (p === '/health' || p.startsWith('/__stats')) return;
    log.push(`${req.method} ${p}`);
    urls.push(req.url);
    if (holding) await new Promise<void>((r) => waiters.push(r));
  });
  const url = (await app.listen({ port: 0, host: '127.0.0.1' })).replace(/\/$/, '');
  const release = () => {
    holding = false;
    const w = waiters;
    waiters = [];
    for (const r of w) r();
  };
  opened.push({
    close: async () => {
      release();
      const closing = app.close();
      app.server.closeAllConnections();
      await closing;
    },
  });
  return { url, log, urls, hold: () => (holding = true), release };
}

type Setup = { be: Backend; gw: Gw; events: string[] };

async function setup(extra: Partial<GatewayOptions> = {}): Promise<Setup> {
  const be = await backend();
  const events: string[] = [];
  const gw = createGateway({
    restBaseUrl: be.url,
    onDownstreamCall: (e: { route: string }) => {
      events.push(e.route);
    },
    ...extra,
  } as GatewayOptions);
  opened.push({ close: () => gw.close() });
  return { be, gw, events };
}

async function postRaw(gw: Gw, query: string, variables?: Record<string, unknown>): Promise<{ status: number; body: Body }> {
  const res = await gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(variables ? { query, variables } : { query }),
    }),
  );
  return { status: res.status, body: (await res.json()) as Body };
}

type Run = { status: number; body: Body; calls: string[]; urls: string[]; events: string[] };

async function run(s: Setup, query: string, variables?: Record<string, unknown>): Promise<Run> {
  const mark = s.be.log.length;
  const emark = s.events.length;
  const { status, body } = await postRaw(s.gw, query, variables);
  await sleep(150); // let any late (speculative) request reach the backend
  return { status, body, calls: s.be.log.slice(mark), urls: s.be.urls.slice(mark), events: s.events.slice(emark) };
}

/**
 * Run with the backend in hold mode. Returns the requests that reached the
 * backend while every reply was still parked ("same tick"), then releases.
 */
async function runHeld(s: Setup, query: string): Promise<Run & { early: string[] }> {
  const mark = s.be.log.length;
  const emark = s.events.length;
  s.be.hold();
  const pending = postRaw(s.gw, query);
  for (let i = 0; i < 200 && s.be.log.length === mark; i++) await sleep(10);
  await sleep(250);
  const early = s.be.log.slice(mark);
  s.be.release();
  const { status, body } = await pending;
  await sleep(150);
  return { status, body, early, calls: s.be.log.slice(mark), urls: s.be.urls.slice(mark), events: s.events.slice(emark) };
}

/** Exact call count, agreed by backend log, hook events and downstreamCalls.total. */
function expectCalls(r: Run, n: number): void {
  expect(r.calls).toHaveLength(n);
  expect(r.events).toHaveLength(n);
  expect(r.body.extensions?.downstreamCalls?.total ?? 0).toBe(n);
}

const urlOf = (r: Run, route: string) => r.urls.filter((_, i) => r.calls[i] === route);
const codes = (b: Body) => (b.errors ?? []).map((e) => e.extensions?.code);
const sorted = (a: string[]) => [...a].sort();

// ---------- EB1 ----------
describe('EB1 - order, nulls, one call', () => {
  it('returns items in request order with null + NOT_FOUND for an unknown id, repeats repeat', async () => {
    const s = await setup();
    const r = await run(s, '{ authorsByIds(ids: ["a2", "nope", "a1", "a2"]) { id name } }');
    expect(r.status).toBe(200);
    expect(r.body.data.authorsByIds).toEqual([
      { id: 'a2', name: 'Alan Turing' },
      null,
      { id: 'a1', name: 'Ada Lovelace' },
      { id: 'a2', name: 'Alan Turing' },
    ]);
    expect(r.body.errors).toHaveLength(1);
    const e = r.body.errors![0]!;
    expect(e.message).toBe('Author nope not found');
    expect(e.path).toEqual(['authorsByIds', 1]);
    expect(e.extensions).toEqual({ code: 'NOT_FOUND', id: 'nope' });
  });

  it('costs exactly 1 call: GET /authors/by-ids?ids=a1,a2,nope (distinct, sorted)', async () => {
    const s = await setup();
    const r = await run(s, '{ authorsByIds(ids: ["a2", "nope", "a1", "a2"]) { id name } }');
    expectCalls(r, 1);
    expect(r.calls).toEqual([AUTHORS_BY_IDS]);
    expect(param(r.urls[0], 'ids')).toBe('a1,a2,nope');
  });

  it('empty ids returns [] with no errors and 0 calls', async () => {
    const s = await setup();
    const r = await run(s, '{ authorsByIds(ids: []) { id } }');
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.authorsByIds).toEqual([]);
    expectCalls(r, 0);
  });
});

// ---------- EB2 ----------
describe('EB2 - unsendable ids', () => {
  const UNSENDABLE = '["a1,a2", "", " a1"]';

  for (const sel of ['id', 'id books { id }']) {
    it(`${UNSENDABLE} { ${sel} } -> [null,null,null], 3 NOT_FOUND at indexes 0..2, 0 calls`, async () => {
      const s = await setup();
      const r = await run(s, `{ authorsByIds(ids: ${UNSENDABLE}) { ${sel} } }`);
      expect(r.body.data.authorsByIds).toEqual([null, null, null]);
      expect(r.body.errors).toHaveLength(3);
      expect(codes(r.body)).toEqual(['NOT_FOUND', 'NOT_FOUND', 'NOT_FOUND']);
      expect(sorted((r.body.errors ?? []).map((e) => JSON.stringify(e.path)))).toEqual([
        JSON.stringify(['authorsByIds', 0]),
        JSON.stringify(['authorsByIds', 1]),
        JSON.stringify(['authorsByIds', 2]),
      ]);
      expectCalls(r, 0);
    });
  }

  it('adding a sendable "a3" sends exactly 1 call whose ids = a3', async () => {
    const s = await setup();
    const r = await run(s, '{ authorsByIds(ids: ["a1,a2", "", " a1", "a3"]) { id } }');
    expect(r.body.data.authorsByIds).toEqual([null, null, null, { id: 'a3' }]);
    expect(codes(r.body)).toEqual(['NOT_FOUND', 'NOT_FOUND', 'NOT_FOUND']);
    expectCalls(r, 1);
    expect(r.calls).toEqual([AUTHORS_BY_IDS]);
    expect(param(r.urls[0], 'ids')).toBe('a3');
  });
});

// ---------- EB3 ----------
describe('EB3 - variable document', () => {
  it('query($ids) with [a1,a5] -> [{a1},{a5}], 1 call, queryComplexity {cost:3, depth:2}', async () => {
    const s = await setup();
    const r = await run(s, 'query($ids:[ID!]!){ authorsByIds(ids:$ids){ id } }', { ids: ['a1', 'a5'] });
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.authorsByIds).toEqual([{ id: 'a1' }, { id: 'a5' }]);
    expectCalls(r, 1);
    expect(r.calls).toEqual([AUTHORS_BY_IDS]);
    expect(r.body.extensions?.queryComplexity).toEqual({ cost: 3, depth: 2 });
  });
});

// ---------- EB4 ----------
describe('EB4 - batched vs naive call counts', () => {
  const FL = JSON.stringify(F);
  const Q1 = `{ authorsByIds(ids: ${FL}) { id name } }`;
  const Q2 = `{ authorsByIds(ids: ${FL}) { id books { title } } }`;

  it('{ id name }: 1 call batched, 5 under NAIVE, identical data', async () => {
    const b = await run(await setup(), Q1);
    const n = await run(await setup({ loaderOptions: NAIVE }), Q1);
    expect(b.body.errors).toBeUndefined();
    expect(n.body.errors).toBeUndefined();
    expectCalls(b, 1);
    expectCalls(n, 5);
    expect(b.body.data.authorsByIds.map((a: any) => a.id)).toEqual(F);
    expect(b.body.data.authorsByIds[0].name).toBe(NAMES.a1);
    expect(b.body.data.authorsByIds[1].name).toBe(NAMES.a2);
    expect(n.body.data).toEqual(b.body.data);
  });

  it('{ id books { title } }: 2 calls batched (one /authors/by-ids, one /books/by-author a1..a5), 10 NAIVE, identical data', async () => {
    const b = await run(await setup(), Q2);
    const n = await run(await setup({ loaderOptions: NAIVE }), Q2);
    expect(b.body.errors).toBeUndefined();
    expect(n.body.errors).toBeUndefined();
    expectCalls(b, 2);
    expect(sorted(b.calls)).toEqual([AUTHORS_BY_IDS, BOOKS_BY_AUTHOR]);
    expect(param(urlOf(b, BOOKS_BY_AUTHOR)[0], 'authorIds')).toBe('a1,a2,a3,a4,a5');
    expect(param(urlOf(b, AUTHORS_BY_IDS)[0], 'ids')).toBe('a1,a2,a3,a4,a5');
    expectCalls(n, 10);
    for (const a of b.body.data.authorsByIds) expect(a.books).toHaveLength(3);
    expect(n.body.data).toEqual(b.body.data);
  });
});

// ---------- EB5 ----------
describe('EB5 - lookahead: authorsByIds is a by-id root', () => {
  it('EB4 books query: /books/by-author reaches the backend while /authors/by-ids is still held (1 serial hop)', async () => {
    const s = await setup();
    const r = await runHeld(s, `{ authorsByIds(ids: ${JSON.stringify(F)}) { id books { title } } }`);
    expect(r.body.errors).toBeUndefined();
    expect(sorted(r.early)).toEqual([AUTHORS_BY_IDS, BOOKS_BY_AUTHOR]);
    expectCalls(r, 2);
  });

  it('control: without books selected only /authors/by-ids is sent', async () => {
    const s = await setup();
    const r = await runHeld(s, '{ authorsByIds(ids: ["a1"]) { id } }');
    expect(r.early).toEqual([AUTHORS_BY_IDS]);
    expectCalls(r, 1);
  });

  it('["nope"] { id books { id } }: 2 calls (speculative /books/by-author spent), [null] + one NOT_FOUND', async () => {
    const s = await setup();
    const r = await run(s, '{ authorsByIds(ids: ["nope"]) { id books { id } } }');
    expect(r.body.data.authorsByIds).toEqual([null]);
    expect(codes(r.body)).toEqual(['NOT_FOUND']);
    expect(r.body.errors![0]!.message).toBe('Author nope not found');
    expectCalls(r, 2);
    expect(sorted(r.calls)).toEqual([AUTHORS_BY_IDS, BOOKS_BY_AUTHOR]);
  });
});

// ---------- EB6 ----------
describe('EB6 - mixed roots keep batches whole', () => {
  it('(a) author(id:a1){books} + authorsByIds([a2]){books}: 2 calls, ids a1,a2 / authorIds a1,a2, same tick', async () => {
    const s = await setup();
    const r = await runHeld(s, '{ x: author(id: "a1") { books { id } } authorsByIds(ids: ["a2"]) { books { id } } }');
    expect(r.body.errors).toBeUndefined();
    expectCalls(r, 2);
    expect(sorted(r.early)).toEqual([AUTHORS_BY_IDS, BOOKS_BY_AUTHOR]);
    expect(param(urlOf(r, AUTHORS_BY_IDS)[0], 'ids')).toBe('a1,a2');
    expect(param(urlOf(r, BOOKS_BY_AUTHOR)[0], 'authorIds')).toBe('a1,a2');
  });

  it('(b) authorsByIds([a1]){id} + author(id:a2){books}: 2 calls, /books/by-author in the same tick', async () => {
    const s = await setup();
    const r = await runHeld(s, '{ authorsByIds(ids: ["a1"]) { id } x: author(id: "a2") { books { id } } }');
    expect(r.body.errors).toBeUndefined();
    expectCalls(r, 2);
    expect(sorted(r.early)).toEqual([AUTHORS_BY_IDS, BOOKS_BY_AUTHOR]);
  });

  it('(c) authorsByIds + books(ids){reviews}: 3 calls, all in the same tick', async () => {
    const s = await setup();
    const r = await runHeld(s, '{ authorsByIds(ids: ["a1","a2"]) { id } books(ids: ["a3-b1"]) { reviews { id } } }');
    expect(r.body.errors).toBeUndefined();
    expectCalls(r, 3);
    expect(sorted(r.early)).toEqual([AUTHORS_BY_IDS, BOOKS_BY_IDS, REVIEWS_BY_BOOK]);
  });

  it('(d) authorsByIds{books} + authors(first:2) connection{books}: 3 calls, ONE /books/by-author a1,a2', async () => {
    const s = await setup();
    const r = await run(
      s,
      '{ authorsByIds(ids: ["a1"]) { books { id } } authors(first: 2) { edges { node { books { id } } } } }',
    );
    expect(r.body.errors).toBeUndefined();
    expectCalls(r, 3);
    const ba = urlOf(r, BOOKS_BY_AUTHOR);
    expect(ba).toHaveLength(1);
    expect(param(ba[0], 'authorIds')).toBe('a1,a2');
  });

  it('(e) book{author{books}} + authorsByIds([a2]){books}: 5 calls, same as the author(id:a2) spelling', async () => {
    const s = await setup();
    const r = await run(s, '{ book(id: "a3-b1") { author { books { id } } } authorsByIds(ids: ["a2"]) { books { id } } }');
    expect(r.body.errors).toBeUndefined();
    expectCalls(r, 5);
    const t = await setup();
    const h = await run(t, '{ book(id: "a3-b1") { author { books { id } } } x: author(id: "a2") { books { id } } }');
    expectCalls(h, 5);
  });
});

// ---------- EB7 ----------
describe('EB7 - size cap', () => {
  const ids101 = Array.from({ length: 101 }, (_, i) => F[i % 5]);
  const ids100 = ids101.slice(0, 100);
  const SUB = 'id name bio books(first: 1, orderBy: YEAR_DESC) { id title year }';

  for (const sel of ['id', 'id books { id }']) {
    it(`101 ids { ${sel} } -> data null, one BAD_ARGUMENT, 0 calls`, async () => {
      const s = await setup();
      const r = await run(s, `{ authorsByIds(ids: ${JSON.stringify(ids101)}) { ${sel} } }`);
      expect(r.body.data).toBeNull();
      expect(r.body.errors).toHaveLength(1);
      const e = r.body.errors![0]!;
      expect(e.message).toBe('Argument `ids` accepts at most 100 ids; received 101.');
      expect(e.path).toEqual(['authorsByIds']);
      expect(e.extensions).toEqual({ code: 'BAD_ARGUMENT', argument: 'ids', max: 100, received: 101 });
      expectCalls(r, 0);
    });
  }

  it('100 ids under default limits with the realistic subtree: 200, 100 items, cost 701 depth 3, 2 calls', async () => {
    const s = await setup();
    const r = await run(s, `{ authorsByIds(ids: ${JSON.stringify(ids100)}) { ${SUB} } }`);
    expect(r.status).toBe(200);
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.authorsByIds).toHaveLength(100);
    expect(r.body.data.authorsByIds.map((a: any) => a.id)).toEqual(ids100);
    for (const a of r.body.data.authorsByIds) expect(a.books).toHaveLength(1);
    expect(r.body.extensions?.queryComplexity).toEqual({ cost: 701, depth: 3 });
    expectCalls(r, 2);
  });

  it('the 80-alias author(id) form of the same subtree is still QUERY_TOO_LARGE at 0 calls', async () => {
    const s = await setup();
    const q = '{' + Array.from({ length: 80 }, (_, i) => `x${i}: author(id: "a${(i % 5) + 1}") { ${SUB} }`).join(' ') + '}';
    const r = await run(s, q);
    expect(codes(r.body)).toContain('QUERY_TOO_LARGE');
    expectCalls(r, 0);
  });
});

// ---------- EB8 ----------
describe('EB8 - pricing 1 + n x subtree', () => {
  const cases: Array<[string, { cost: number; depth: number }]> = [
    ['{ authorsByIds(ids: ["a1","a2"]) { id name } }', { cost: 5, depth: 2 }],
    ['{ authorsByIds(ids: ["a1"]) { id } }', { cost: 2, depth: 2 }],
    ['{ authorsByIds(ids: []) { id } }', { cost: 1, depth: 2 }],
  ];
  for (const [q, want] of cases) {
    it(`${q} reports ${JSON.stringify(want)}`, async () => {
      const s = await setup();
      const r = await run(s, q);
      expect(r.body.errors).toBeUndefined();
      expect(r.body.extensions?.queryComplexity).toEqual(want);
    });
  }
});

// ---------- EB9 ----------
describe('EB9 - TTL cache', () => {
  const TTL = { downstreamCacheTtlMs: 60000 } as Partial<GatewayOptions>;

  it('(a) after authors(first:5), authorsByIds(F){id name} costs 0 calls with the right names', async () => {
    const s = await setup(TTL);
    const fill = await run(s, '{ authors(first: 5) { edges { node { id } } } }');
    expect(fill.body.errors).toBeUndefined();
    expect(fill.calls.length).toBeGreaterThan(0);
    const r = await run(s, `{ authorsByIds(ids: ${JSON.stringify(F)}) { id name } }`);
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.authorsByIds.map((a: any) => a.id)).toEqual(F);
    expect(r.body.data.authorsByIds[0].name).toBe(NAMES.a1);
    expect(r.body.data.authorsByIds[1].name).toBe(NAMES.a2);
    expect(r.calls).toHaveLength(0);
    expect(r.events).toHaveLength(0);
  });

  it('(b) repeating authorsByIds([a2,a1]){id} costs 0 calls the second time', async () => {
    const s = await setup(TTL);
    const q = '{ authorsByIds(ids: ["a2","a1"]) { id } }';
    const first = await run(s, q);
    expectCalls(first, 1);
    const r = await run(s, q);
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.authorsByIds).toEqual([{ id: 'a2' }, { id: 'a1' }]);
    expect(r.calls).toHaveLength(0);
    expect(r.events).toHaveLength(0);
  });

  it('(c) fresh gateway: author(id:a2){name} after authorsByIds([a1,a2]) costs 0 calls', async () => {
    const s = await setup(TTL);
    const first = await run(s, '{ authorsByIds(ids: ["a1","a2"]) { id } }');
    expectCalls(first, 1);
    const r = await run(s, '{ author(id: "a2") { name } }');
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.author).toEqual({ name: NAMES.a2 });
    expect(r.calls).toHaveLength(0);
    expect(r.events).toHaveLength(0);
  });

  it('control: without the TTL cache the repeat costs 1 call again', async () => {
    const s = await setup();
    const q = '{ authorsByIds(ids: ["a2","a1"]) { id } }';
    expectCalls(await run(s, q), 1);
    expectCalls(await run(s, q), 1);
  });
});

// ---------- EB10 ----------
describe('EB10 - nothing else moves', () => {
  it('introspection: authorsByIds(ids) is [Author]! with a doc string in the books(ids:) style', async () => {
    const s = await setup();
    const r = await run(
      s,
      '{ __type(name: "Query") { fields { name description args { name type { kind ofType { kind ofType { kind ofType { name } } } } } type { kind name ofType { kind name ofType { name } } } } } }',
    );
    expect(r.body.errors).toBeUndefined();
    const fields = r.body.data.__type.fields as any[];
    const f = fields.find((x) => x.name === 'authorsByIds');
    const books = fields.find((x) => x.name === 'books');
    expect(f).toBeDefined();
    expect(f.type).toEqual({ kind: 'NON_NULL', name: null, ofType: { kind: 'LIST', name: null, ofType: { name: 'Author' } } });
    expect(f.args.map((a: any) => a.name)).toEqual(['ids']);
    expect(f.args[0].type).toEqual(books.args.find((a: any) => a.name === 'ids').type);
    const d: string = f.description ?? '';
    const bd: string = books.description ?? '';
    expect(d.length).toBeGreaterThan(0);
    for (const token of ['Bulk lookup', 'order', 'repeat', 'NOT_FOUND', '100', 'BAD_ARGUMENT']) {
      if (bd.includes(token)) expect(d).toContain(token);
    }
  });

  it('src/generated/graphql.ts equals a fresh `npm run codegen` of the current SDL', { timeout: 60_000 }, async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'gw-iter144-'));
    try {
      cpSync(path.join(REPO, 'codegen.ts'), path.join(tmp, 'codegen.ts'));
      cpSync(path.join(REPO, 'schema.graphql'), path.join(tmp, 'schema.graphql'));
      cpSync(path.join(REPO, 'package.json'), path.join(tmp, 'package.json'));
      symlinkSync(NODE_MODULES, path.join(tmp, 'node_modules'), 'dir');
      mkdirSync(path.join(tmp, 'src', 'generated'), { recursive: true });
      const code = await new Promise<number>((resolveRun) => {
        execFile(
          process.execPath,
          [CODEGEN, '--config', 'codegen.ts'],
          { cwd: tmp, env: { ...process.env, NODE_OPTIONS: '' }, timeout: 50_000 },
          (err) => resolveRun(err ? 1 : 0),
        );
      });
      expect(code).toBe(0);
      const fresh = path.join(tmp, 'src', 'generated', 'graphql.ts');
      expect(existsSync(fresh)).toBe(true);
      const generated = readFileSync(path.join(REPO, 'src', 'generated', 'graphql.ts'), 'utf8');
      expect(readFileSync(fresh, 'utf8') === generated).toBe(true);
      expect(generated).toMatch(/QueryAuthorsByIdsArgs/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // pm.md EB10 says "README sample query ... cost 196/depth 6". The README's
  // pre-filled `query Sample` prices at 501/6 (same on a HEAD copy); 196/6 is
  // the nested `{ name books { title reviews { rating } } }` shape the PM probed.
  // Both are pinned as unchanged; the discrepancy is a PM note.
  it('the README `query Sample` stays at 3 calls with an unchanged price (501 / depth 6)', async () => {
    expect(SAMPLE).toMatch(/^query Sample \{/);
    const s = await setup();
    const r = await run(s, SAMPLE);
    expect(r.body.errors).toBeUndefined();
    expectCalls(r, 3);
    expect(r.body.extensions?.queryComplexity).toEqual({ cost: 501, depth: 6 });
  });

  it('the nested sample shape authors(first:5){name books{title reviews{rating}}} stays at 3 calls, cost 196 / depth 6', async () => {
    const s = await setup();
    const r = await run(s, '{ authors(first: 5) { edges { node { name books { title reviews { rating } } } } } }');
    expect(r.body.errors).toBeUndefined();
    expectCalls(r, 3);
    expect(r.body.extensions?.queryComplexity).toEqual({ cost: 196, depth: 6 });
  });

  it('check-backend against the bundled backend still passes all 6 routes', async () => {
    const be = await backend();
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
    await expect(runCheckBackend([], { REST_BASE_URL: be.url }, io)).resolves.toBe(0);
    expect(out[out.length - 1]).toBe('6/6 routes match the REST contract');
  });

  it('/readyz is ready and sends only GET /authors', async () => {
    const s = await setup();
    const mark = s.be.log.length;
    const res = await s.gw.fetch(new Request('http://gateway.local/readyz'));
    expect(res.status).toBe(200);
    await res.text();
    await sleep(50);
    expect(s.be.log.slice(mark)).toEqual(['GET /authors']);
  });
});
