import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, type GatewayOptions } from '../src/lib';

/**
 * iter-143: README §7 "Request batching" states the per-operation lookahead
 * exception (PRODUCT row 180). A mixed batch `[A, L]` (a by-id op plus a list
 * op reaching the same `/books/by-author` loader) costs 4 downstream calls,
 * against 3 for the merged document, so `maxDownstreamCalls: 3` admits the
 * merged document and refuses the batch's list element.
 *
 * Black-box: every case boots its own bundled `buildBackend` (latency 0) with
 * an `onRequest` hook logging `METHOD path` and the full URL (excluding
 * `/health` and `/__stats*`), puts `createGateway({ maxBatchSize: 10 })` in
 * front of it and drives `gateway.fetch`. Call order inside a batch is not part
 * of the contract, so only per-route counts and `authorIds` key sets are
 * asserted. No wall-clock bound (H2), no sha or line pin (H1).
 */

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(path.join(REPO, 'README.md'), 'utf8');

const A = '{ author(id:"a1"){ id books{ id } } }';
const A2 = '{ author(id:"a2"){ id books{ id } } }';
const L = '{ authors(first:5){ edges{ node{ id books{ id } } } } }';
const LC = '{ authors(first:5){ totalCount } }';
const AL = '{ author(id:"a1"){ id books{ id } } authors(first:5){ edges{ node{ id books{ id } } } } }';
const AA2 = '{ x: author(id:"a1"){ id books{ id } } y: author(id:"a2"){ id books{ id } } }';
const ALC = '{ author(id:"a1"){ id books{ id } } authors(first:5){ totalCount } }';

const AUTHORS = 'GET /authors';
const AUTHORS_BY_IDS = 'GET /authors/by-ids';
const BOOKS_BY_AUTHOR = 'GET /books/by-author';

type GqlError = { message: string; path?: Array<string | number>; extensions?: Record<string, any> };
type Body = { data?: any; errors?: GqlError[]; extensions?: any };
type Gw = ReturnType<typeof createGateway>;
type Backend = { url: string; log: string[]; urls: string[] };
type Setup = { be: Backend; gw: Gw };
type Run = { status: number; body: any; calls: string[]; urls: string[] };

const pathOf = (u: string) => new URL(u, 'http://x').pathname;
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
  app.addHook('onRequest', async (req) => {
    const p = pathOf(req.url);
    if (p === '/health' || p.startsWith('/__stats')) return;
    log.push(`${req.method} ${p}`);
    urls.push(req.url);
  });
  const url = (await app.listen({ port: 0, host: '127.0.0.1' })).replace(/\/$/, '');
  opened.push({
    close: async () => {
      const closing = app.close();
      app.server.closeAllConnections();
      await closing;
    },
  });
  return { url, log, urls };
}

async function setup(extra: Partial<GatewayOptions> = {}): Promise<Setup> {
  const be = await backend();
  const gw = createGateway({ restBaseUrl: be.url, maxBatchSize: 10, ...extra } as GatewayOptions);
  opened.push({ close: () => gw.close() });
  return { be, gw };
}

async function post(s: Setup, payload: unknown): Promise<Run> {
  const mark = s.be.log.length;
  const res = await s.gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  );
  const body = (await res.json()) as unknown;
  await sleep(30); // let stragglers land
  return { status: res.status, body, calls: s.be.log.slice(mark), urls: s.be.urls.slice(mark) };
}

const one = (q: string) => ({ query: q });
const batch = (...qs: string[]) => qs.map((q) => ({ query: q }));

function counts(calls: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of calls) out[c] = (out[c] ?? 0) + 1;
  return out;
}

/** Sorted `authorIds` key set of every `/books/by-author` call, sorted by set. */
function byAuthorSets(urls: string[]): string[][] {
  return urls
    .filter((u) => pathOf(u) === '/books/by-author')
    .map((u) => {
      const sp = new URL(u, 'http://x').searchParams;
      const ids = sp
        .getAll('authorIds')
        .flatMap((v) => v.split(','))
        .map((v) => v.trim())
        .filter((v) => v.length > 0);
      return [...new Set(ids)].sort();
    })
    .sort((x, y) => x.length - y.length || x.join(',').localeCompare(y.join(',')));
}

function noErrors(b: Body): void {
  expect(b.errors).toBeUndefined();
  expect(b.data).toBeTruthy();
}

function asBatch(r: Run, n: number): Body[] {
  expect(r.status).toBe(200);
  expect(Array.isArray(r.body)).toBe(true);
  expect(r.body).toHaveLength(n);
  return r.body as Body[];
}

describe('EB1 mixed batch [A, L] costs 4', () => {
  it('200, two error-free elements, 4 calls split /authors 1, /authors/by-ids 1, /books/by-author 2', async () => {
    const s = await setup();
    const r = await post(s, batch(A, L));
    const [a, l] = asBatch(r, 2);
    noErrors(a!);
    noErrors(l!);
    expect(r.calls).toHaveLength(4);
    expect(counts(r.calls)).toEqual({ [AUTHORS]: 1, [AUTHORS_BY_IDS]: 1, [BOOKS_BY_AUTHOR]: 2 });
  });

  it('the /authors call pages offset=0&limit=5 and /authors/by-ids asks for a1', async () => {
    const s = await setup();
    const r = await post(s, batch(A, L));
    asBatch(r, 2);
    const list = r.urls.filter((u) => pathOf(u) === '/authors');
    expect(list).toHaveLength(1);
    const lp = new URL(list[0]!, 'http://x').searchParams;
    expect(lp.get('offset')).toBe('0');
    expect(lp.get('limit')).toBe('5');
    const byIds = r.urls.filter((u) => pathOf(u) === '/authors/by-ids');
    expect(byIds).toHaveLength(1);
    expect(new URL(byIds[0]!, 'http://x').searchParams.get('ids')).toBe('a1');
  });

  it('the two /books/by-author key sets are exactly {a1} and {a2,a3,a4,a5}', async () => {
    const s = await setup();
    const r = await post(s, batch(A, L));
    asBatch(r, 2);
    expect(byAuthorSets(r.urls)).toEqual([['a1'], ['a2', 'a3', 'a4', 'a5']]);
  });

  it('both elements report extensions.downstreamCalls.total = 4', async () => {
    const s = await setup();
    const r = await post(s, batch(A, L));
    const els = asBatch(r, 2);
    expect(els.map((e) => e.extensions?.downstreamCalls?.total)).toEqual([4, 4]);
  });
});

describe('EB2 order-independent', () => {
  it('[L, A] is 200, error-free, 4 calls with the EB1 per-route counts and key sets', async () => {
    const s = await setup();
    const r = await post(s, batch(L, A));
    const [l, a] = asBatch(r, 2);
    noErrors(l!);
    noErrors(a!);
    expect(r.calls).toHaveLength(4);
    expect(counts(r.calls)).toEqual({ [AUTHORS]: 1, [AUTHORS_BY_IDS]: 1, [BOOKS_BY_AUTHOR]: 2 });
    expect(byAuthorSets(r.urls)).toEqual([['a1'], ['a2', 'a3', 'a4', 'a5']]);
  });
});

describe('EB3 merged AL costs 3 with the same data', () => {
  it('single op AL: 200, error-free, 3 calls, one /books/by-author for a1..a5', async () => {
    const s = await setup();
    const r = await post(s, one(AL));
    expect(r.status).toBe(200);
    noErrors(r.body as Body);
    expect(r.calls).toHaveLength(3);
    expect(counts(r.calls)).toEqual({ [AUTHORS]: 1, [AUTHORS_BY_IDS]: 1, [BOOKS_BY_AUTHOR]: 1 });
    expect(byAuthorSets(r.urls)).toEqual([['a1', 'a2', 'a3', 'a4', 'a5']]);
  });

  it('AL data.author / data.authors deep-equal the [A, L] elements', async () => {
    const s1 = await setup();
    const m = (await post(s1, one(AL))).body as Body;
    const s2 = await setup();
    const [a, l] = asBatch(await post(s2, batch(A, L)), 2);
    expect(m.data.author).toBeTruthy();
    expect(m.data.authors.edges).toHaveLength(5);
    expect(m.data.author).toEqual(a!.data.author);
    expect(m.data.authors).toEqual(l!.data.authors);
  });
});

describe('EB4 separate POSTs', () => {
  it('A alone = 2 (/authors/by-ids 1, /books/by-author 1); L alone = 2 (/authors 1, /books/by-author 1); sum = batch', async () => {
    const s = await setup();
    const a = await post(s, one(A));
    noErrors(a.body as Body);
    expect(counts(a.calls)).toEqual({ [AUTHORS_BY_IDS]: 1, [BOOKS_BY_AUTHOR]: 1 });
    const l = await post(s, one(L));
    noErrors(l.body as Body);
    expect(counts(l.calls)).toEqual({ [AUTHORS]: 1, [BOOKS_BY_AUTHOR]: 1 });

    const s2 = await setup();
    const b = await post(s2, batch(A, L));
    asBatch(b, 2);
    expect(a.calls.length + l.calls.length).toBe(4);
    expect(b.calls.length).toBe(a.calls.length + l.calls.length);
  });
});

describe('EB5 controls where batch = merged', () => {
  it('[A, A2] = 2 and AA2 = 2, each /authors/by-ids 1 + /books/by-author 1 keyed {a1,a2}', async () => {
    const s1 = await setup();
    const b = await post(s1, batch(A, A2));
    for (const e of asBatch(b, 2)) noErrors(e);
    expect(b.calls).toHaveLength(2);
    expect(counts(b.calls)).toEqual({ [AUTHORS_BY_IDS]: 1, [BOOKS_BY_AUTHOR]: 1 });
    expect(byAuthorSets(b.urls)).toEqual([['a1', 'a2']]);

    const s2 = await setup();
    const m = await post(s2, one(AA2));
    expect(m.status).toBe(200);
    noErrors(m.body as Body);
    expect(m.calls).toHaveLength(2);
    expect(counts(m.calls)).toEqual({ [AUTHORS_BY_IDS]: 1, [BOOKS_BY_AUTHOR]: 1 });
    expect(byAuthorSets(m.urls)).toEqual([['a1', 'a2']]);
  });

  it('[A, LC] = 3 and ALC = 3, no errors', async () => {
    const s1 = await setup();
    const b = await post(s1, batch(A, LC));
    for (const e of asBatch(b, 2)) noErrors(e);
    expect(b.calls).toHaveLength(3);

    const s2 = await setup();
    const m = await post(s2, one(ALC));
    expect(m.status).toBe(200);
    noErrors(m.body as Body);
    expect(m.calls).toHaveLength(3);
  });
});

describe('EB6 budget 3 admits merged, refuses the batch', () => {
  it('AL under maxDownstreamCalls 3: 200, no errors, 3 calls, total 3', async () => {
    const s = await setup({ maxDownstreamCalls: 3 });
    const r = await post(s, one(AL));
    expect(r.status).toBe(200);
    const b = r.body as Body;
    noErrors(b);
    expect(r.calls).toHaveLength(3);
    expect(b.extensions?.downstreamCalls?.total).toBe(3);
  });

  it('[A, L] under 3: 3 calls sent, A intact, L data null with one DOWNSTREAM_BUDGET_EXCEEDED at authors.edges.1.node.books', async () => {
    const s = await setup({ maxDownstreamCalls: 3 });
    const r = await post(s, batch(A, L));
    const [a, l] = asBatch(r, 2);
    expect(r.calls).toHaveLength(3);
    noErrors(a!);
    expect((a!.data.author.books as Array<{ id: string }>).map((x) => x.id)).toEqual(['a1-b1', 'a1-b2', 'a1-b3']);
    expect(l!.data).toBeNull();
    expect(l!.errors).toHaveLength(1);
    const err = l!.errors![0]!;
    expect(err.extensions?.code).toBe('DOWNSTREAM_BUDGET_EXCEEDED');
    expect(err.extensions?.budget).toBe(3);
    expect(err.path).toEqual(['authors', 'edges', 1, 'node', 'books']);
  });
});

describe('EB7 budget 4 admits the batch', () => {
  it('[A, L] under maxDownstreamCalls 4: 200, no errors, 4 calls', async () => {
    const s = await setup({ maxDownstreamCalls: 4 });
    const r = await post(s, batch(A, L));
    for (const e of asBatch(r, 2)) noErrors(e);
    expect(r.calls).toHaveLength(4);
  });
});

/** README text from `### Request batching` up to the next `##`/`###` heading. */
function batchingSection(): string {
  const start = README.indexOf('### Request batching');
  if (start < 0) return '';
  const rest = README.slice(start + '### Request batching'.length);
  const m = /\n#{2,3} /.exec(rest);
  return m ? rest.slice(0, m.index) : rest;
}

function passage(): string {
  const sec = batchingSection();
  const from = sec.indexOf('9 as separate POSTs');
  const to = sec.indexOf('Identical `authors` list pages');
  if (from < 0 || to < 0 || to <= from) return '';
  return sec.slice(from + '9 as separate POSTs'.length, to);
}

describe('EB8 README states the exception after the example', () => {
  it('section keeps "9 as separate POSTs" before "Identical `authors` list pages"', () => {
    const sec = batchingSection();
    expect(sec.length).toBeGreaterThan(0);
    const from = sec.indexOf('9 as separate POSTs');
    const to = sec.indexOf('Identical `authors` list pages');
    expect(from).toBeGreaterThanOrEqual(0);
    expect(to).toBeGreaterThan(from);
  });

  it('(a) the passage says "per operation" and "lookahead"', () => {
    const p = passage();
    expect(p).toContain('per operation');
    expect(p).toMatch(/\blookahead\b/);
  });

  it('(b) the passage quotes A and L verbatim', () => {
    const p = passage();
    expect(p).toContain(A);
    expect(p).toContain(L);
  });

  it('(c) one sentence says "4 downstream calls", "merged" and "3"', () => {
    const p = passage();
    const at = p.indexOf('4 downstream calls');
    expect(at).toBeGreaterThanOrEqual(0);
    // the sentence holding that phrase: from the previous ". " to the next ". "
    const s0 = p.lastIndexOf('. ', at);
    const s1 = p.indexOf('. ', at);
    const sentence = p.slice(s0 < 0 ? 0 : s0 + 2, s1 < 0 ? p.length : s1 + 1);
    expect(sentence).toMatch(/\bmerged\b/);
    expect(sentence.replace('4 downstream calls', '')).toMatch(/\b3\b/);
  });

  it('(d) the passage names `maxDownstreamCalls: 3` and `DOWNSTREAM_BUDGET_EXCEEDED`', () => {
    const p = passage();
    expect(p).toContain('`maxDownstreamCalls: 3`');
    expect(p).toContain('`DOWNSTREAM_BUDGET_EXCEEDED`');
  });

  it('(e) the passage names /books/by-author', () => {
    expect(passage()).toContain('/books/by-author');
  });
});
