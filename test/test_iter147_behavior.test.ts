import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, type GatewayOptions } from '../src/lib';

/**
 * iter-147: with `downstreamCacheTtlMs` on, a sent `addReview(bookId: X)`
 * drops only the cached `/reviews/by-book` bodies whose sent ids include X
 * (PRODUCT row 185). `/reviews/by-ids` bodies are still cleared whole.
 *
 * Black-box: every case boots its own bundled `buildBackend` (latency 0) with
 * an `onRequest` hook logging `METHOD path` (excluding `/health` and
 * `/__stats*`), puts `createGateway` in front of it and drives
 * `gateway.fetch`. Call counts come from `onDownstreamCall` events,
 * cross-checked against `extensions.downstreamCalls.total` and the backend
 * log. No wall-clock bound (H2), no sha or line pin (H1).
 */

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(path.join(REPO, 'README.md'), 'utf8');

const TTL = 600000;
const W = { authorization: 'Bearer user:9:write' };

const DETAIL = (id: string) => `{ book(id: "${id}") { id title reviews { id rating } } }`;
const SAMPLE = '{ authors(first: 5) { edges { node { id books { id reviews { id } } } } } }';
const WRITE = (b: string, rating = 5) =>
  `mutation { addReview(bookId: "${b}", rating: ${rating}, body: "x") { id } }`;
const REVIEW = (id: string) => `{ review(id: "${id}") { id } }`;

type GqlError = { message: string; extensions?: Record<string, any> };
type Body = { data?: any; errors?: GqlError[]; extensions?: any };
type Gw = ReturnType<typeof createGateway>;
type Backend = { url: string; log: string[] };
type Setup = { be: Backend; gw: Gw; events: string[] };
type Run = { body: Body; calls: string[]; events: string[] };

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
  const app: FastifyInstance = buildBackend({}).app;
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

async function setup(extra: Partial<GatewayOptions> = { downstreamCacheTtlMs: TTL }): Promise<Setup> {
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

async function run(s: Setup, query: string, headers: Record<string, string> = W): Promise<Run> {
  const mark = s.be.log.length;
  const emark = s.events.length;
  const res = await s.gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ query }),
    }),
  );
  const body = (await res.json()) as Body;
  await sleep(5); // let late hook events settle
  const r = { body, calls: s.be.log.slice(mark), events: s.events.slice(emark) };
  // "Calls" = onDownstreamCall events, equal to extensions.downstreamCalls.total
  // and to the backend's own log.
  const total = body.extensions?.downstreamCalls?.total;
  if (total !== undefined) expect(total).toBe(r.events.length);
  expect(r.calls.length).toBe(r.events.length);
  return r;
}

async function bookIds(): Promise<string[]> {
  const s = await setup({});
  const r = await run(s, '{ authors(first:5){ edges{ node{ books{ id } } } } }');
  return r.body.data.authors.edges.flatMap((e: any) => e.node.books.map((b: any) => b.id as string));
}

const reviewIds = (b: Body): string[] => b.data.book.reviews.map((r: any) => r.id as string);

describe('EB1/EB2: warm 15-book detail catalog after one write', () => {
  it('lists the 15 bundled books a1-b1 .. a5-b3', async () => {
    const ids = await bookIds();
    const want: string[] = [];
    for (let a = 1; a <= 5; a++) for (let b = 1; b <= 3; b++) want.push(`a${a}-b${b}`);
    expect(ids).toEqual(want);
  });

  it('30 cold, 0 warm, write 1 POST, re-read costs exactly 1 by-book call (a1-b1), read-your-write holds', async () => {
    const ids = await bookIds();
    expect(ids).toHaveLength(15);
    const s = await setup();

    let cold = 0;
    const before = new Map<string, any>();
    for (const id of ids) {
      const r = await run(s, DETAIL(id));
      expect(r.body.errors).toBeUndefined();
      before.set(id, r.body.data);
      cold += r.events.length;
    }
    expect(cold).toBe(30);

    let warm = 0;
    for (const id of ids) warm += (await run(s, DETAIL(id))).events.length;
    expect(warm).toBe(0);

    const w = await run(s, WRITE('a1-b1'));
    expect(w.body.errors).toBeUndefined();
    expect(w.body.data).toEqual({ addReview: { id: 'a1-b1-r3' } });
    expect(w.events).toEqual(['/reviews']);
    expect(w.calls).toEqual(['POST /reviews']);

    const per = new Map<string, Run>();
    for (const id of ids) per.set(id, await run(s, DETAIL(id)));
    const all = [...per.values()].flatMap((r) => r.events);
    expect(all).toEqual(['/reviews/by-book']);
    expect(per.get('a1-b1')!.events).toEqual(['/reviews/by-book']);
    for (const id of ids) {
      if (id === 'a1-b1') continue;
      expect(per.get(id)!.events, id).toEqual([]);
      // EB2: other 14 details deep-equal their pre-write reply
      expect(per.get(id)!.body.data, id).toEqual(before.get(id));
    }

    // EB2: read-your-write
    expect(reviewIds(per.get('a1-b1')!.body)).toEqual(['a1-b1-r1', 'a1-b1-r2', 'a1-b1-r3']);

    const r3 = await run(s, REVIEW('a1-b1-r3'));
    expect(r3.body.data).toEqual({ review: { id: 'a1-b1-r3' } });
    expect(r3.events).toEqual([]);
    const r21 = await run(s, REVIEW('a2-b1-r1'));
    expect(r21.body.data).toEqual({ review: { id: 'a2-b1-r1' } });
    expect(r21.events).toEqual([]);
  });
});

describe('EB3: unwritten book stays warm, written book re-reads', () => {
  it('WRITE(a2-b1): a1-b1 detail 0 calls, a2-b1 detail 1 by-book call with 3 reviews', async () => {
    const s = await setup();
    expect((await run(s, DETAIL('a1-b1'))).events.length).toBeGreaterThan(0);
    expect((await run(s, DETAIL('a2-b1'))).events.length).toBeGreaterThan(0);
    const w = await run(s, WRITE('a2-b1'));
    expect(w.events).toEqual(['/reviews']);
    expect(w.body.errors).toBeUndefined();

    const a1 = await run(s, DETAIL('a1-b1'));
    expect(a1.events).toEqual([]);
    expect(a1.body.data.book.id).toBe('a1-b1');

    const a2 = await run(s, DETAIL('a2-b1'));
    expect(a2.events).toEqual(['/reviews/by-book']);
    expect(a2.body.data.book.reviews).toHaveLength(3);
    expect(reviewIds(a2.body)).toContain(w.body.data.addReview.id);
  });
});

describe('EB4: a batched by-book body containing the key is still dropped (control)', () => {
  for (const b of ['a1-b1', 'a5-b1']) {
    it(`SAMPLE 3, WRITE(${b}) 1, next SAMPLE exactly 1 by-book call`, async () => {
      const s = await setup();
      const cold = await run(s, SAMPLE);
      expect(cold.events).toHaveLength(3);
      expect(cold.body.extensions.downstreamCalls.total).toBe(3);
      const w = await run(s, WRITE(b));
      expect(w.events).toEqual(['/reviews']);
      expect(w.body.errors).toBeUndefined();
      const next = await run(s, SAMPLE);
      expect(next.events).toEqual(['/reviews/by-book']);
      expect(next.body.extensions.downstreamCalls.total).toBe(1);
      const books = next.body.data.authors.edges.flatMap((e: any) => e.node.books);
      const written = books.find((x: any) => x.id === b);
      expect(written.reviews.map((r: any) => r.id)).toContain(w.body.data.addReview.id);
    });
  }
});

describe('EB5: /reviews/by-ids bodies are still cleared whole (control)', () => {
  it('review(a2-b1-r1) 1 then 0; after WRITE(a1-b1) exactly 1 by-ids call', async () => {
    const s = await setup();
    const first = await run(s, REVIEW('a2-b1-r1'));
    expect(first.events).toHaveLength(1);
    expect((await run(s, REVIEW('a2-b1-r1'))).events).toEqual([]);
    expect((await run(s, WRITE('a1-b1'))).events).toEqual(['/reviews']);
    const after = await run(s, REVIEW('a2-b1-r1'));
    expect(after.events).toEqual(['/reviews/by-ids']);
    expect(after.body.data).toEqual({ review: { id: 'a2-b1-r1' } });
  });
});

describe('EB6: backend-rejected write for an unknown book', () => {
  it('WRITE(nope-b9) is NOT_FOUND after 1 call and the next warm SAMPLE costs 0', async () => {
    const s = await setup();
    expect((await run(s, SAMPLE)).events).toHaveLength(3);
    const w = await run(s, WRITE('nope-b9'));
    expect(w.events).toHaveLength(1);
    expect(w.calls).toEqual(['POST /reviews']);
    expect(w.body.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
    const next = await run(s, SAMPLE);
    expect(next.events).toEqual([]);
    expect(next.body.extensions.downstreamCalls.total).toBe(0);
  });

  it('by-ids is still cleared by the rejected write (1 call after it)', async () => {
    const s = await setup();
    expect((await run(s, REVIEW('a2-b1-r1'))).events).toHaveLength(1);
    expect((await run(s, REVIEW('a2-b1-r1'))).events).toEqual([]);
    const w = await run(s, WRITE('nope-b9'));
    expect(w.events).toHaveLength(1);
    expect(w.body.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
    const after = await run(s, REVIEW('a2-b1-r1'));
    expect(after.events).toHaveLength(1);
    expect(after.body.data).toEqual({ review: { id: 'a2-b1-r1' } });
  });
});

describe('EB7: gateway-rejected writes clear nothing (control)', () => {
  const cases: Array<[string, string, Record<string, string>]> = [
    ['UNAUTHENTICATED', WRITE('a1-b1'), {}],
    ['FORBIDDEN', WRITE('a1-b1'), { authorization: 'Bearer user:u7:read' }],
    ['BAD_ARGUMENT', WRITE('a1-b1', 9), W],
  ];
  for (const [code, q, h] of cases) {
    it(`${code}: 0 calls, next SAMPLE after a warm one costs 0`, async () => {
      const s = await setup();
      expect((await run(s, SAMPLE)).events).toHaveLength(3);
      const w = await run(s, q, h);
      expect(w.events).toEqual([]);
      expect(w.body.errors?.[0]?.extensions?.code).toBe(code);
      const next = await run(s, SAMPLE);
      expect(next.events).toEqual([]);
    });
  }
});

describe('EB8: off by default', () => {
  it('no TTL: DETAIL, WRITE (1), DETAIL costs exactly 2 calls', async () => {
    const s = await setup({});
    expect((await run(s, DETAIL('a1-b1'))).events).toHaveLength(2);
    expect((await run(s, WRITE('a2-b1'))).events).toEqual(['/reviews']);
    const again = await run(s, DETAIL('a1-b1'));
    expect([...again.events].sort()).toEqual(['/books/by-ids', '/reviews/by-book']);
  });
});

describe('EB9: the two named re-pins no longer say "still clears"', () => {
  it('test_iter105 EB8 and test_iter124 EB5 titles are re-pinned', () => {
    const t105 = readFileSync(path.join(REPO, 'test', 'test_iter105_behavior.test.ts'), 'utf8');
    const t124 = readFileSync(path.join(REPO, 'test', 'test_iter124_behavior.test.ts'), 'utf8');
    expect(t105).not.toContain('NOT_FOUND after 1 call) still clears the cache');
    expect(t124).not.toContain('NOT_FOUND after 1 POST, next SAMPLE costs 1 by-book call');
  });
});

describe('EB10: README §6 sentence', () => {
  it('follows "any other write the gateway sends clears it all." in the DataLoader paragraph', () => {
    const start = README.indexOf('**Where DataLoader lives');
    expect(start).toBeGreaterThan(-1);
    const anchor = 'any other write the gateway sends clears it all.';
    const i = README.indexOf(anchor, start);
    expect(i).toBeGreaterThan(start);
    const rest = README.slice(i + anchor.length).trimStart();
    const sentence = rest.slice(0, rest.indexOf('. ') + 1);
    expect(sentence).toContain('/reviews/by-book');
    expect(sentence).toContain('bookId');
    expect(sentence).toMatch(/0 calls/);
    expect(sentence).toMatch(/other books/);
  });
});
