import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, type GatewayOptions, type DownstreamCallEvent } from '../src/lib';

/**
 * iter-154: the README `authenticate` row stops claiming a verifier timeout
 * answers `UNAUTHENTICATED` (PRODUCT row 193). A timed-out verifier makes the
 * request anonymous: `@requiresScope` fields answer `UNAUTHENTICATED` at 0
 * downstream calls, ungated reads still run, and `pii` fields read `REDACTED`.
 *
 * Black-box: every case boots its OWN bundled Fastify backend on 127.0.0.1
 * port 0 and drives `createGateway` through `gw.fetch` POST. Call counts come
 * from `onDownstreamCall` events over one awaited request plus a short settle,
 * cross-checked against the backend's `GET /__stats` delta. No wall-clock
 * bound is asserted.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readme = readFileSync(resolve(root, 'README.md'), 'utf8');

type Auth = NonNullable<GatewayOptions['authenticate']>;
type Body = { data?: any; errors?: Array<{ message: string; extensions?: Record<string, any> }>; extensions?: any };
type Gw = ReturnType<typeof createGateway>;

const HEADERS = { 'content-type': 'application/json', accept: 'application/json', authorization: 'Bearer real-token' };
const AUTHORS = '{ authors(first: 2) { edges { node { id name } } } }';
const PII = '{ book(id: "a1-b1") { reviews { id reviewer } } }';
const ADD = 'mutation { addReview(bookId: "a1-b1", rating: 5, body: "x") { id } }';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The README recipe at a test-sized bound: it always rejects with the timeout reason. */
let timeoutCalls = 0;
const timeoutVerifier: Auth = async (request: Request) => {
  timeoutCalls++;
  await new Promise((_, reject) => {
    const s = AbortSignal.any([request.signal, AbortSignal.timeout(50)]);
    s.addEventListener('abort', () => reject(s.reason));
  });
  return { userId: 'u1', scopes: ['pii', 'write'] };
};

const goodVerifier: Auth = async () => ({ userId: 'u1', scopes: ['pii', 'write'] });

let unhandled = 0;
const onUnhandled = () => {
  unhandled++;
};
beforeAll(() => {
  process.on('unhandledRejection', onUnhandled);
});
afterAll(() => {
  process.off('unhandledRejection', onUnhandled);
});

async function run(authenticate: Auth, query: string): Promise<{ status: number; body: Body; calls: number; stats: number }> {
  const app: FastifyInstance = buildBackend({ latencyMs: 0 }).app;
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  const events: DownstreamCallEvent[] = [];
  const gw: Gw = createGateway({ restBaseUrl: url, authenticate, onDownstreamCall: (e) => void events.push(e) });
  const statsTotal = async () => ((await (await fetch(`${url}/__stats`)).json()) as { total: number }).total;
  try {
    const before = await statsTotal();
    const res = await gw.fetch(
      new Request('http://gateway.local/graphql', { method: 'POST', headers: HEADERS, body: JSON.stringify({ query }) }),
    );
    const text = await res.text();
    await sleep(20);
    const after = await statsTotal();
    let body: Body;
    try {
      body = JSON.parse(text) as Body;
    } catch {
      throw new Error(`non-JSON reply: ${text.slice(0, 200)}`);
    }
    return { status: res.status, body, calls: events.length, stats: after - before };
  } finally {
    await gw.close();
    const closing = app.close();
    app.server.closeAllConnections();
    await closing;
  }
}

// ---------------------------------------------------------- EB1 / EB2 ----

describe('EB1/EB2: README authenticate row states the real timeout outcome', () => {
  const rows = readme.split('\n').filter((l) => l.startsWith('| `authenticate` |'));
  const row = rows[0] ?? '';

  it('exactly one `| `authenticate` |` row', () => {
    expect(rows.length).toBe(1);
    expect(row.length).toBeGreaterThan(100);
  });

  it('EB1: the row no longer says a timeout answers `UNAUTHENTICATED`', () => {
    expect(row).not.toContain('a timeout answers `UNAUTHENTICATED`');
  });

  it('EB1: README no longer contains the retired clause anywhere', () => {
    expect(readme).not.toContain('which a timeout answers `UNAUTHENTICATED` at 0 calls');
  });

  it('EB2: the row says a timeout makes the request anonymous, then names the three outcomes', () => {
    const phrase = 'a timeout makes the request anonymous';
    const at = row.indexOf(phrase);
    expect(at, phrase).toBeGreaterThanOrEqual(0);
    const after = row.slice(at + phrase.length);
    for (const s of ['`@requiresScope`', '`UNAUTHENTICATED`', 'ungated reads', '`REDACTED`']) {
      expect(after, `after the phrase: ${s}`).toContain(s);
    }
  });

  it('EB2: the recipe stays (AbortSignal.timeout(2000))', () => {
    expect(row).toContain('AbortSignal.timeout(2000)');
  });

  it('keeps the phrases earlier doc tests pin and adds no banned `is dropped`', () => {
    for (const p of ['imposes no verifier timeout', 'Promise-returning verifier is awaited', 'fail closed', 'sync', 'rejection', 'anonymous']) {
      expect(row, p).toContain(p);
    }
    expect(row).not.toContain('is dropped');
  });
});

// ---------------------------------------------------------- EB3..EB6 ----

describe('EB3-EB6: the README recipe with a timed-out verifier makes the request anonymous', () => {
  it('EB3: ungated read answers 200, no errors, 2 authors, exactly 1 downstream call', async () => {
    const t0 = timeoutCalls;
    const u0 = unhandled;
    const r = await run(timeoutVerifier, AUTHORS);
    expect(timeoutCalls - t0, 'verifier called once').toBe(1);
    expect(r.status).toBe(200);
    expect(r.body.errors, JSON.stringify(r.body.errors)).toBeUndefined();
    expect(r.body.data.authors.edges.length).toBe(2);
    expect(r.calls).toBe(1);
    expect(r.stats, '/__stats delta vs onDownstreamCall').toBe(r.calls);
    expect(unhandled - u0).toBe(0);
  });

  it('EB4: pii read answers 200, no errors, every reviewer "REDACTED", exactly 2 downstream calls', async () => {
    const t0 = timeoutCalls;
    const r = await run(timeoutVerifier, PII);
    expect(timeoutCalls - t0, 'verifier called once').toBe(1);
    expect(r.status).toBe(200);
    expect(r.body.errors, JSON.stringify(r.body.errors)).toBeUndefined();
    const reviews = r.body.data.book.reviews as Array<{ id: string; reviewer: unknown }>;
    expect(reviews.length).toBeGreaterThanOrEqual(1);
    for (const rv of reviews) expect(rv.reviewer).toBe('REDACTED');
    expect(r.calls).toBe(2);
    expect(r.stats).toBe(r.calls);
  });

  it('EB5: write answers UNAUTHENTICATED with null data at 0 downstream calls', async () => {
    const t0 = timeoutCalls;
    const r = await run(timeoutVerifier, ADD);
    expect(timeoutCalls - t0, 'verifier called once').toBe(1);
    expect(r.body.errors, JSON.stringify(r.body)).toBeDefined();
    expect(r.body.errors![0]!.extensions?.code).toBe('UNAUTHENTICATED');
    expect(r.body.data?.addReview ?? null).toBeNull();
    expect(r.calls).toBe(0);
    expect(r.stats).toBe(0);
  });

  it('EB6: control verifier with the same header sees real reviewer names (the downgrade is the timeout)', async () => {
    const r = await run(goodVerifier, PII);
    expect(r.status).toBe(200);
    expect(r.body.errors, JSON.stringify(r.body.errors)).toBeUndefined();
    const reviews = r.body.data.book.reviews as Array<{ id: string; reviewer: unknown }>;
    expect(reviews.length).toBeGreaterThanOrEqual(1);
    for (const rv of reviews) {
      expect(typeof rv.reviewer).toBe('string');
      expect((rv.reviewer as string).length).toBeGreaterThan(0);
      expect(rv.reviewer).not.toBe('REDACTED');
    }
    expect(r.calls).toBe(2);
  });

  it('EB6: control verifier can write (1 downstream call, no errors)', async () => {
    const r = await run(goodVerifier, ADD);
    expect(r.body.errors, JSON.stringify(r.body.errors)).toBeUndefined();
    expect(typeof r.body.data.addReview.id).toBe('string');
    expect(r.calls).toBe(1);
  });

  it('no unhandledRejection across every timeout case', () => {
    expect(unhandled).toBe(0);
  });
});

// --------------------------------------------------------------- EB7 ----

describe('EB7: auth source comments agree with the anonymous outcome', () => {
  const src = readFileSync(resolve(root, 'src/gateway/context.ts'), 'utf8');

  it('context.ts no longer says the gates refuse it at 0 downstream calls', () => {
    expect(src.length).toBeGreaterThan(0);
    expect(src).not.toContain('gates refuse it at 0 downstream calls');
  });

  it('a doc comment on `Authenticate` or `verifyAuth` mentions ungated reads', () => {
    const docBefore = (marker: string): string => {
      const at = src.indexOf(marker);
      if (at < 0) return '';
      const before = src.slice(0, at);
      const start = before.lastIndexOf('/**');
      return start < 0 ? '' : before.slice(start);
    };
    const docs = [docBefore('export type Authenticate'), docBefore('export function verifyAuth')];
    expect(docs.some((d) => d.length > 0), 'found at least one target declaration').toBe(true);
    // The verifyAuth WHY comment may live inside the function body: include it.
    const fnAt = src.indexOf('export function verifyAuth');
    const fnBody = fnAt < 0 ? '' : src.slice(fnAt, src.indexOf('\n}', fnAt) + 2);
    const ok = docs.some((d) => d.includes('ungated')) || /\/[/*][^\n]*ungated|\*[^\n]*ungated/.test(fnBody);
    expect(ok, '`ungated` in an Authenticate/verifyAuth comment').toBe(true);
  });
});

// ------------------------------------------------------- README count ----

describe('README count line agrees with the badge and the real file count', () => {
  it('badge and §8 line agree and name the file count', () => {
    const badge = /tests-(\d+)%20passing/.exec(readme);
    const line = /`npm test` — (\d+) tests across (\d+) files/.exec(readme);
    expect(badge).not.toBeNull();
    expect(line).not.toBeNull();
    expect(badge![1]).toBe(line![1]);
    const files = readdirSync(dirname(fileURLToPath(import.meta.url))).filter((f) => f.endsWith('.test.ts')).length;
    expect(Number(line![2])).toBe(files);
  });
});
