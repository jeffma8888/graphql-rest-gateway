import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, BATCHED, NAIVE, type GatewayOptions, type DownstreamCallEvent } from '../src/lib';
import { BENCHMARK_QUERY } from '../benchmark/benchmark';

/**
 * iter-126: `createGateway` reads the per-request options (`restBaseUrl`,
 * own-key `restBaseUrls`, `loaderOptions`, `downstreamTimeoutMs`,
 * `maxDownstreamCalls`, `onDownstreamCall`) once at boot (PRODUCT row 162).
 * Mutating, replacing or inheriting fields on the caller's object afterwards
 * changes nothing about routing, batching, budget, timeout, hook or `/readyz`.
 *
 * Black-box: every case boots its own bundled `buildBackend` on 127.0.0.1
 * port 0 and drives `createGateway` through `gw.fetch`. "calls" is
 * `extensions.downstreamCalls.total`. No wall-clock bound (H2), no sha or
 * line-number pin (H1).
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(resolve(root, 'README.md'), 'utf8');

const SAMPLE = BENCHMARK_QUERY;
const DEAD = 'http://127.0.0.1:1';

type Body = { data?: any; errors?: Array<{ message: string; extensions?: Record<string, any> }>; extensions?: any };
type Gw = ReturnType<typeof createGateway>;
/** The caller's options object, kept by reference and mutated after boot. */
type Opts = Record<string, any>;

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

async function backend(latencyMs = 0): Promise<string> {
  const app: FastifyInstance = buildBackend({ latencyMs }).app;
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  opened.push({
    close: async () => {
      const closing = app.close();
      app.server.closeAllConnections();
      await closing;
    },
  });
  return url;
}

function boot(opts: Opts): Gw {
  const gw = createGateway(opts as GatewayOptions);
  opened.push({ close: () => gw.close() });
  return gw;
}

async function sample(gw: Gw): Promise<{ status: number; body: Body; calls: number }> {
  const res = await gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ query: SAMPLE }),
    }),
  );
  const body = (await res.json()) as Body;
  return { status: res.status, body, calls: body.extensions?.downstreamCalls?.total };
}

async function readyz(gw: Gw): Promise<{ status: number; json: any }> {
  const res = await gw.fetch(new Request('http://gateway.local/readyz'));
  return { status: res.status, json: await res.json() };
}

async function expectOk(gw: Gw, calls = 3): Promise<Body> {
  const r = await sample(gw);
  expect(r.status).toBe(200);
  expect(r.body.errors).toBeUndefined();
  expect(r.body.data?.authors?.edges?.length).toBe(5);
  expect(r.calls).toBe(calls);
  return r.body;
}

async function expectCode(gw: Gw, code: string): Promise<void> {
  const r = await sample(gw);
  expect(r.status).toBe(200);
  expect(r.body.errors?.[0]?.extensions?.code).toBe(code);
}

const UNREADY_REVIEWS = { status: 'unready', code: 'DOWNSTREAM_UNREACHABLE', family: 'reviews' };

describe('EB1: baseline', () => {
  it('{restBaseUrl, maxDepth:12} → SAMPLE 200, no errors, 3 calls', async () => {
    const gw = boot({ restBaseUrl: await backend(), maxDepth: 12 });
    await expectOk(gw, 3);
  });
});

describe('EB2-5: loaderOptions is fixed at boot (call-count assertions)', () => {
  it('EB2: opts.loaderOptions.batch = false after boot → still 3 calls', async () => {
    const opts: Opts = { restBaseUrl: await backend(), maxDepth: 12, loaderOptions: { batch: true, cache: true } };
    const gw = boot(opts);
    opts.loaderOptions.batch = false;
    await expectOk(gw, 3);
    await expectOk(gw, 3);
  });

  it('EB3: opts.loaderOptions.cache = false after boot → still 3 calls', async () => {
    const opts: Opts = { restBaseUrl: await backend(), maxDepth: 12, loaderOptions: { batch: true, cache: true } };
    const gw = boot(opts);
    opts.loaderOptions.cache = false;
    await expectOk(gw, 3);
  });

  it('EB4: opts.loaderOptions = NAIVE after boot → still 3 calls', async () => {
    const opts: Opts = { restBaseUrl: await backend(), maxDepth: 12, loaderOptions: { batch: true, cache: true } };
    const gw = boot(opts);
    opts.loaderOptions = NAIVE;
    await expectOk(gw, 3);
  });

  it('EB4: replacing a boot-time BATCHED by NAIVE (or deleting it) → still 3 calls', async () => {
    const opts: Opts = { restBaseUrl: await backend(), maxDepth: 12, loaderOptions: BATCHED };
    const gw = boot(opts);
    opts.loaderOptions = NAIVE;
    await expectOk(gw, 3);
    delete opts.loaderOptions;
    await expectOk(gw, 3);
  });

  it('EB5: boot with non-frozen {batch:false, cache:false}, then set both true → still 21 calls (NAIVE honoured)', async () => {
    const opts: Opts = { restBaseUrl: await backend(), maxDepth: 12, loaderOptions: { batch: false, cache: false } };
    const gw = boot(opts);
    opts.loaderOptions.batch = true;
    opts.loaderOptions.cache = true;
    await expectOk(gw, 21);
    opts.loaderOptions = BATCHED;
    await expectOk(gw, 21);
  });
});

describe('EB6-10: routing and /readyz share one boot-time origin plan', () => {
  it('EB6: opts.restBaseUrls.reviews = dead after boot → SAMPLE ok at 3 calls and /readyz 200 ready', async () => {
    const url = await backend();
    const opts: Opts = { restBaseUrl: url, maxDepth: 12, restBaseUrls: { reviews: url } };
    const gw = boot(opts);
    opts.restBaseUrls.reviews = DEAD;
    await expectOk(gw, 3);
    expect(await readyz(gw)).toEqual({ status: 200, json: { status: 'ready' } });
  });

  it('EB6: adding a new own family key after boot (authors = dead) also has no effect', async () => {
    const url = await backend();
    const opts: Opts = { restBaseUrl: url, maxDepth: 12, restBaseUrls: { reviews: url } };
    const gw = boot(opts);
    opts.restBaseUrls.authors = DEAD;
    opts.restBaseUrls.books = DEAD;
    await expectOk(gw, 3);
    expect(await readyz(gw)).toEqual({ status: 200, json: { status: 'ready' } });
  });

  it('EB7: opts.restBaseUrls = {reviews: dead} (object replaced) → SAMPLE ok at 3 calls and /readyz 200', async () => {
    const url = await backend();
    const opts: Opts = { restBaseUrl: url, maxDepth: 12, restBaseUrls: { reviews: url } };
    const gw = boot(opts);
    opts.restBaseUrls = { reviews: DEAD };
    await expectOk(gw, 3);
    expect(await readyz(gw)).toEqual({ status: 200, json: { status: 'ready' } });
  });

  it('EB8: opts.restBaseUrl = dead after boot → SAMPLE ok at 3 calls and /readyz 200', async () => {
    const opts: Opts = { restBaseUrl: await backend(), maxDepth: 12 };
    const gw = boot(opts);
    opts.restBaseUrl = DEAD;
    await expectOk(gw, 3);
    expect(await readyz(gw)).toEqual({ status: 200, json: { status: 'ready' } });
  });

  it('EB8: adding restBaseUrls = {reviews: dead} after a boot without it → no effect', async () => {
    const opts: Opts = { restBaseUrl: await backend(), maxDepth: 12 };
    const gw = boot(opts);
    opts.restBaseUrls = { reviews: DEAD };
    await expectOk(gw, 3);
    expect((await readyz(gw)).status).toBe(200);
  });

  it('EB9: inherited restBaseUrls key (Object.create({reviews: dead})) → SAMPLE ok at 3 calls and /readyz 200 ready', async () => {
    const restBaseUrls = Object.create({ reviews: DEAD });
    expect(Object.keys(restBaseUrls)).toEqual([]);
    const gw = boot({ restBaseUrl: await backend(), maxDepth: 12, restBaseUrls });
    await expectOk(gw, 3);
    expect(await readyz(gw)).toEqual({ status: 200, json: { status: 'ready' } });
  });

  it('EB10: own key {reviews: dead} still routes: SAMPLE DOWNSTREAM_UNREACHABLE and /readyz 503 family reviews', async () => {
    const gw = boot({ restBaseUrl: await backend(), maxDepth: 12, restBaseUrls: { reviews: DEAD } });
    await expectCode(gw, 'DOWNSTREAM_UNREACHABLE');
    expect(await readyz(gw)).toEqual({ status: 503, json: UNREADY_REVIEWS });
  });
});

describe('EB11: maxDownstreamCalls is fixed at boot (both directions)', () => {
  it('boot without a budget, then opts.maxDownstreamCalls = 1 → no errors, 3 calls', async () => {
    const opts: Opts = { restBaseUrl: await backend(), maxDepth: 12 };
    const gw = boot(opts);
    opts.maxDownstreamCalls = 1;
    await expectOk(gw, 3);
  });

  it('boot with maxDownstreamCalls: 1, then delete it → still DOWNSTREAM_BUDGET_EXCEEDED', async () => {
    const opts: Opts = { restBaseUrl: await backend(), maxDepth: 12, maxDownstreamCalls: 1 };
    const gw = boot(opts);
    delete opts.maxDownstreamCalls;
    await expectCode(gw, 'DOWNSTREAM_BUDGET_EXCEEDED');
    opts.maxDownstreamCalls = 100;
    await expectCode(gw, 'DOWNSTREAM_BUDGET_EXCEEDED');
  });
});

describe('EB12: downstreamTimeoutMs is fixed at boot', () => {
  it('40 ms backend, boot without a timeout, then opts.downstreamTimeoutMs = 1 → no errors, 3 calls', async () => {
    const opts: Opts = { restBaseUrl: await backend(40), maxDepth: 12 };
    const gw = boot(opts);
    opts.downstreamTimeoutMs = 1;
    await expectOk(gw, 3);
  });
});

describe('EB13: onDownstreamCall is fixed at boot', () => {
  it('replacing the hook after one SAMPLE: A gets 6 events over two SAMPLEs, B gets 0', async () => {
    const a: DownstreamCallEvent[] = [];
    const b: DownstreamCallEvent[] = [];
    const opts: Opts = { restBaseUrl: await backend(), maxDepth: 12, onDownstreamCall: (e: DownstreamCallEvent) => void a.push(e) };
    const gw = boot(opts);
    await expectOk(gw, 3);
    expect(a.length).toBe(3);
    opts.onDownstreamCall = (e: DownstreamCallEvent) => void b.push(e);
    await expectOk(gw, 3);
    expect(a.length).toBe(6);
    expect(b.length).toBe(0);
  });

  it('setting opts.onDownstreamCall = undefined after boot leaves A receiving every event', async () => {
    const a: DownstreamCallEvent[] = [];
    const opts: Opts = { restBaseUrl: await backend(), maxDepth: 12, onDownstreamCall: (e: DownstreamCallEvent) => void a.push(e) };
    const gw = boot(opts);
    opts.onDownstreamCall = undefined;
    await expectOk(gw, 3);
    expect(a.length).toBe(3);
    delete opts.onDownstreamCall;
    await expectOk(gw, 3);
    expect(a.length).toBe(6);
  });
});

describe('EB14: a fresh gateway reads the current (mutated) object', () => {
  it('after EB2 mutation: new gateway costs 21 calls while the first still costs 3', async () => {
    const opts: Opts = { restBaseUrl: await backend(), maxDepth: 12, loaderOptions: { batch: true, cache: true } };
    const first = boot(opts);
    opts.loaderOptions.batch = false;
    opts.loaderOptions.cache = false;
    const second = boot(opts);
    await expectOk(second, 21);
    await expectOk(first, 3);
    await expectOk(second, 21);
  });

  it('after EB6 mutation: new gateway is DOWNSTREAM_UNREACHABLE and /readyz 503 while the first stays ready', async () => {
    const url = await backend();
    const opts: Opts = { restBaseUrl: url, maxDepth: 12, restBaseUrls: { reviews: url } };
    const first = boot(opts);
    opts.restBaseUrls.reviews = DEAD;
    const second = boot(opts);
    await expectCode(second, 'DOWNSTREAM_UNREACHABLE');
    expect(await readyz(second)).toEqual({ status: 503, json: UNREADY_REVIEWS });
    await expectOk(first, 3);
    expect(await readyz(first)).toEqual({ status: 200, json: { status: 'ready' } });
  });

  it('after EB11 mutation: new gateway is DOWNSTREAM_BUDGET_EXCEEDED while the first stays unbudgeted', async () => {
    const opts: Opts = { restBaseUrl: await backend(), maxDepth: 12 };
    const first = boot(opts);
    opts.maxDownstreamCalls = 1;
    const second = boot(opts);
    await expectCode(second, 'DOWNSTREAM_BUDGET_EXCEEDED');
    await expectOk(first, 3);
  });
});

describe('EB15: the caller objects are neither frozen nor modified', () => {
  it('opts, opts.restBaseUrls and opts.loaderOptions stay unfrozen and deep-equal to what was passed', async () => {
    const url = await backend();
    const hook = (_e: DownstreamCallEvent) => undefined;
    const opts: Opts = {
      restBaseUrl: url,
      maxDepth: 12,
      restBaseUrls: { reviews: url },
      loaderOptions: { batch: true, cache: true },
      maxDownstreamCalls: 50,
      downstreamTimeoutMs: 5000,
      onDownstreamCall: hook,
    };
    const before = { ...opts, restBaseUrls: { ...opts.restBaseUrls }, loaderOptions: { ...opts.loaderOptions } };
    const keysBefore = Object.keys(opts);
    const gw = boot(opts);
    await expectOk(gw, 3);
    expect(Object.isFrozen(opts)).toBe(false);
    expect(Object.isFrozen(opts.restBaseUrls)).toBe(false);
    expect(Object.isFrozen(opts.loaderOptions)).toBe(false);
    expect(Object.isSealed(opts.loaderOptions)).toBe(false);
    expect(opts).toEqual(before);
    expect(Object.keys(opts)).toEqual(keysBefore);
    expect(Object.keys(opts.restBaseUrls)).toEqual(['reviews']);
    expect(Object.keys(opts.loaderOptions)).toEqual(['batch', 'cache']);
    expect(opts.onDownstreamCall).toBe(hook);
  });

  it('the exported BATCHED / NAIVE constants are still accepted: 3 and 21 calls', async () => {
    const url = await backend();
    await expectOk(boot({ restBaseUrl: url, maxDepth: 12, loaderOptions: BATCHED }), 3);
    await expectOk(boot({ restBaseUrl: url, maxDepth: 12, loaderOptions: NAIVE }), 21);
    expect(BATCHED).toEqual({ batch: true, cache: true });
    expect(NAIVE).toEqual({ batch: false, cache: false });
  });
});

describe('EB16: validation is unchanged (same class and message as HEAD)', () => {
  // Literals captured by running createGateway at the pre-change commit.
  const cases: Array<[string, Opts, typeof TypeError | typeof RangeError, string]> = [
    ['restBaseUrls.review', { restBaseUrls: { review: DEAD } }, TypeError, 'restBaseUrls.review is not a resource family (allowed keys: authors, books, reviews)'],
    ['loaderOptions {batch:true}', { loaderOptions: { batch: true } }, TypeError, 'loaderOptions must be { batch: boolean, cache: boolean } (BATCHED or NAIVE), got {"batch":true}'],
    ['loaderOptions cache string', { loaderOptions: { batch: true, cache: 'yes' } }, TypeError, 'loaderOptions must be { batch: boolean, cache: boolean } (BATCHED or NAIVE), got {"batch":true,"cache":"yes"}'],
    ['restBaseUrls array', { restBaseUrls: [] }, TypeError, 'restBaseUrls must be an object with optional keys authors, books, reviews, got []'],
    ['restBaseUrls.reviews ftp', { restBaseUrls: { reviews: 'ftp://x' } }, TypeError, 'restBaseUrls.reviews must be an absolute http(s) URL, got "ftp://x"'],
    ['maxDownstreamCalls 0', { maxDownstreamCalls: 0 }, RangeError, 'maxDownstreamCalls must be a positive integer, got 0'],
    ['maxDownstreamCalls NaN', { maxDownstreamCalls: NaN }, RangeError, 'maxDownstreamCalls must be a positive integer, got NaN'],
    ['downstreamTimeoutMs -1', { downstreamTimeoutMs: -1 }, RangeError, 'downstreamTimeoutMs must be a positive integer <= 2147483647, got -1'],
    ['onDownstreamCall string', { onDownstreamCall: 'x' }, TypeError, 'onDownstreamCall must be a function, got "x"'],
    ['restBaseUrl relative', { restBaseUrl: '/api' }, TypeError, 'restBaseUrl must be an absolute http(s) URL, got "/api"'],
  ];
  it.each(cases)('%s → same error class and message', (_n, extra, cls, message) => {
    let err: unknown;
    try {
      const gw = createGateway({ restBaseUrl: DEAD, ...extra } as GatewayOptions);
      opened.push({ close: () => gw.close() });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(cls);
    expect((err as Error).constructor).toBe(cls);
    expect((err as Error).message).toBe(message);
  });
});

describe('EB17: README', () => {
  it('the Options reference section states options are read once at createGateway', () => {
    const prog = README.indexOf('### Programmatic usage');
    expect(prog).toBeGreaterThanOrEqual(0);
    const start = README.indexOf('#### Options reference', prog);
    expect(start).toBeGreaterThan(prog);
    const rest = README.slice(start + 1);
    const next = rest.search(/\n#{1,4} /);
    const section = (next < 0 ? rest : rest.slice(0, next)).replace(/`/g, '').replace(/\s+/g, ' ');
    expect(section).toContain(
      'Options are read once when createGateway is called; changing the options object afterwards has no effect on that gateway.',
    );
  });
});
