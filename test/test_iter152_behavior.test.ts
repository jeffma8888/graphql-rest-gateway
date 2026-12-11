import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackend, createGateway, type GatewayOptions, type DownstreamCallEvent } from '../src/lib.js';
import type { Authenticate, RateLimitOptions, RestBaseUrls, DownstreamCallHook } from '../src/lib.js';

/**
 * iter-152: the package entry type-re-exports the four option types an
 * embedder implements (`Authenticate`, `RateLimitOptions`, `RestBaseUrls`,
 * `DownstreamCallHook`, PRODUCT row 190), README documents them, and the
 * Shutdown paragraph stops claiming "nothing runs after close()" and names
 * the in-flight limit (OPERATOR 2026-12-10 ride-along).
 *
 * EB1/EB2 are type-level: the `import type` above and the `Equals` /
 * `@ts-expect-error` checks below are enforced by `npm run typecheck`
 * (`test/` is in tsconfig `include`); vitest strips them. EB8 is a live,
 * deterministic late-verdict case on its own bundled Fastify backend
 * (port 0), counted by the backend `GET /__stats` delta cross-checked with
 * `onDownstreamCall` events. No fake timers; the only duration check is the
 * spec's structural lower bound on the 5 s drain cap.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readme = readFileSync(resolve(root, 'README.md'), 'utf8');

/** The single README line starting with `prefix`; fails loudly on 0 or >1. */
function lineStartingWith(prefix: string): string {
  const hits = readme.split('\n').filter((l) => l.startsWith(prefix));
  expect(hits, `README lines starting with ${prefix}`).toHaveLength(1);
  return hits[0]!;
}

// ---------- EB1 / EB2: type-level (enforced by tsc --noEmit) ----------

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

const eqAuthenticate: Equals<Authenticate, NonNullable<GatewayOptions['authenticate']>> = true;
const eqRateLimit: Equals<RateLimitOptions, NonNullable<GatewayOptions['rateLimit']>> = true;
const eqRestBaseUrls: Equals<RestBaseUrls, NonNullable<GatewayOptions['restBaseUrls']>> = true;
const eqHook: Equals<DownstreamCallHook, NonNullable<GatewayOptions['onDownstreamCall']>> = true;
// Teeth: the Equals helper itself must distinguish distinct types.
const eqTeeth: Equals<RateLimitOptions, RestBaseUrls> = false;

const sampleAuth: Authenticate = async (_req: Request) => null;
const sampleRate: RateLimitOptions = { windowMs: 60000, max: 2 };
const sampleUrls: RestBaseUrls = { reviews: 'http://127.0.0.1:1' };
const sampleHook: DownstreamCallHook = () => {};
// @ts-expect-error -- a RateLimitOptions without `max` must be a type error
const badRate: RateLimitOptions = { windowMs: 60000 };

describe('EB1/EB2 type-only re-exports (type-checked by npm run typecheck)', () => {
  it('the type-level equalities compiled to literal true (and the teeth case to false)', () => {
    expect([eqAuthenticate, eqRateLimit, eqRestBaseUrls, eqHook]).toEqual([true, true, true, true]);
    expect(eqTeeth).toBe(false);
  });

  it('sample values typed with the re-exported types are accepted by createGateway', async () => {
    expect(typeof sampleAuth).toBe('function');
    expect(await sampleAuth(new Request('http://x.local/'))).toBeNull();
    expect(sampleRate).toEqual({ windowMs: 60000, max: 2 });
    expect(sampleUrls).toEqual({ reviews: 'http://127.0.0.1:1' });
    expect(sampleHook({} as DownstreamCallEvent)).toBeUndefined();
    expect(badRate).toEqual({ windowMs: 60000 });
    const opts: GatewayOptions = {
      restBaseUrl: 'http://127.0.0.1:1',
      authenticate: sampleAuth,
      rateLimit: sampleRate,
      restBaseUrls: sampleUrls,
      onDownstreamCall: sampleHook,
    };
    const gw = createGateway(opts);
    expect(typeof gw.close).toBe('function');
    await gw.close();
  });
});

// ---------- EB3: runtime keys unchanged ----------

describe('EB3 the change is type-only at runtime', () => {
  it('sorted runtime keys of the entry are exactly the 8 value exports', async () => {
    const mod = (await import('../src/lib.js')) as Record<string, unknown>;
    const keys = Object.keys(mod).sort();
    expect(keys).toEqual(
      ['BATCHED', 'MAX_MERGED_SELECTIONS', 'NAIVE', 'buildBackend', 'createContext', 'createGateway', 'parseAuth', 'schema'].sort(),
    );
    for (const n of ['Authenticate', 'RateLimitOptions', 'RestBaseUrls', 'DownstreamCallHook']) {
      expect(keys, n).not.toContain(n);
      expect(n in mod, n).toBe(false);
    }
  });
});

// ---------- EB4: README Exported symbols line ----------

describe('EB4 README `Exported symbols:` line names the four types as (type)', () => {
  it('each new name is backticked and marked (type), like DownstreamCallEvent', () => {
    const line = lineStartingWith('Exported symbols:');
    expect(line).toContain('`DownstreamCallEvent` (type)');
    for (const n of ['Authenticate', 'RateLimitOptions', 'RestBaseUrls', 'DownstreamCallHook']) {
      const hits = line.split(`\`${n}\``).length - 1;
      expect(hits, `${n} named once`).toBe(1);
      expect(line, n).toContain(`\`${n}\` (type)`);
    }
  });

  it('every runtime key of the entry is named on the line, and the (type) names are not runtime keys', async () => {
    const line = lineStartingWith('Exported symbols:');
    const named = new Set([...line.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`/g)].map((m) => m[1]!));
    const typed = new Set([...line.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)` \(type\)/g)].map((m) => m[1]!));
    const mod = (await import('../src/lib.js')) as Record<string, unknown>;
    for (const k of Object.keys(mod)) expect(named.has(k), `runtime key ${k} on README line`).toBe(true);
    expect(typed.size).toBeGreaterThanOrEqual(5);
    for (const t of typed) expect(t in mod, `${t} is type-only`).toBe(false);
  });
});

// ---------- EB5: authenticate row ----------

describe('EB5 README authenticate row says type it as `Authenticate`', () => {
  it('row contains the new hint and README drops the old one', () => {
    const row = lineStartingWith('| `authenticate` |');
    expect(row).toContain('type it as `Authenticate`');
    expect(readme).not.toContain("type it as `GatewayOptions['authenticate']`");
  });
});

// ---------- EB6: no "nothing runs after close()" claim ----------

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

describe('EB6 no surface claims nothing runs after close()', () => {
  const banned = [/nothing new runs after/i, /nothing runs after close\(\)/i];

  it('README.md carries neither phrase', () => {
    for (const re of banned) expect(readme, String(re)).not.toMatch(re);
  });

  it('no file under src/ carries either phrase', () => {
    const files = walk(resolve(root, 'src'));
    expect(files.length).toBeGreaterThan(5);
    const offenders: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      for (const re of banned) if (re.test(text)) offenders.push(`${f.slice(root.length + 1)} ${re}`);
    }
    expect(offenders).toEqual([]);
  });
});

// ---------- EB7: Shutdown paragraph ----------

describe('EB7 Shutdown paragraph keeps the verdict clause and names the in-flight limit', () => {
  it('keeps the test_iter151 verdict clause', () => {
    const p = lineStartingWith('`close()` is idempotent:');
    expect(p).toMatch(/after (`close\(\)` resolves|that point)[^.]*sends no downstream call/);
    expect(p).toContain('CLIENT_CLOSED_REQUEST');
    expect(p).toContain('addReview');
  });

  it('states that a request admitted before close() can still send calls, writes included, bounded by downstreamTimeoutMs', () => {
    const p = lineStartingWith('`close()` is idempotent:');
    expect(p).toContain('admitted before');
    expect(p).toMatch(/admitted before[^.]*downstreamTimeoutMs/);
    expect(p).toMatch(/writes included|including writes/);
    // the writes clause belongs to the same admitted-before sentence
    expect(p).toMatch(/admitted before[^.]*(writes included|including writes)/);
  });
});

// ---------- EB8: deterministic late verdict ----------

let unhandled = 0;
const onUnhandled = (): void => {
  unhandled++;
};

type Body = { data?: any; errors?: Array<{ message: string; extensions?: Record<string, any> }>; extensions?: any };
type Gw = ReturnType<typeof createGateway>;
type Reply = { status: number; text: string; json: Body | undefined };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const LATE = 'mutation { addReview(bookId: "a1-b1", rating: 5, body: "late") { reviewer } }';
const CONTROL = 'mutation { addReview(bookId: "a1-b1", rating: 5, body: "control") { reviewer } }';
const REVIEWS = '{ book(id: "a1-b1") { reviews { body } } }';

async function post(gw: Gw, query: string): Promise<Reply> {
  const res = await gw.fetch(
    new Request('http://gateway.local/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ query }),
    }),
  );
  const text = await res.text();
  let json: Body | undefined;
  try {
    json = JSON.parse(text) as Body;
  } catch {
    json = undefined;
  }
  return { status: res.status, text, json };
}

type Backend = { url: string; total: () => Promise<number>; stop: () => Promise<void> };
const backends: Backend[] = [];
async function startBackend(): Promise<Backend> {
  const app: FastifyInstance = buildBackend({ latencyMs: 0 }).app;
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  const total = async () => ((await (await fetch(`${url}/__stats`)).json()) as { total: number }).total;
  const stop = async () => {
    const closing = app.close();
    app.server.closeAllConnections();
    await closing;
  };
  const b = { url, total, stop };
  backends.push(b);
  return b;
}

async function bodiesOnBackend(b: Backend): Promise<string[]> {
  const fresh = createGateway({ restBaseUrl: b.url });
  try {
    const r = await post(fresh, REVIEWS);
    expect(r.status, r.text.slice(0, 300)).toBe(200);
    const reviews = r.json?.data?.book?.reviews as Array<{ body: string }> | undefined;
    expect(Array.isArray(reviews), r.text.slice(0, 300)).toBe(true);
    return reviews!.map((x) => x.body);
  } finally {
    await fresh.close();
  }
}

type LateRun = {
  reply: Reply;
  closeMs: number;
  calls: number;
  events: number;
  verifierCalls: number;
  bodies: string[];
};

let late: LateRun;

beforeAll(async () => {
  process.on('unhandledRejection', onUnhandled);
  const backend = await startBackend();
  const events: DownstreamCallEvent[] = [];
  let release!: (v: { userId: string; scopes: string[] }) => void;
  const verdict = new Promise<{ userId: string; scopes: string[] }>((r) => {
    release = r;
  });
  let called!: () => void;
  const verifierCalledP = new Promise<void>((r) => {
    called = r;
  });
  let verifierCalls = 0;
  const authenticate: Authenticate = () => {
    verifierCalls++;
    called();
    return verdict;
  };
  const gw = createGateway({ restBaseUrl: backend.url, authenticate, onDownstreamCall: (e) => void events.push(e) });
  const before = await backend.total();
  const replyP = post(gw, LATE);
  await verifierCalledP;
  const c0 = performance.now();
  await gw.close();
  release({ userId: 'u7', scopes: ['write'] });
  const closeMs = performance.now() - c0;
  const reply = await replyP;
  await sleep(60);
  const calls = (await backend.total()) - before;
  const evCount = events.length;
  const bodies = await bodiesOnBackend(backend);
  late = { reply, closeMs, calls, events: evCount, verifierCalls, bodies };
}, 20000);

afterAll(async () => {
  process.off('unhandledRejection', onUnhandled);
  await Promise.all(backends.map((b) => b.stop()));
});

describe('EB8 a verdict released on the line after `await close()` sends nothing', () => {
  it('close() resolved at the 5 s cap with the verifier called once', () => {
    expect(late.verifierCalls).toBe(1);
    expect(late.closeMs).toBeGreaterThanOrEqual(4900);
  });

  it('reply is 200 with errors[0] CLIENT_CLOSED_REQUEST and no addReview data', () => {
    const r = late.reply;
    expect(r.status, r.text.slice(0, 300)).toBe(200);
    expect(r.json, r.text.slice(0, 300)).toBeDefined();
    expect(r.json!.errors?.[0]?.extensions?.code, r.text.slice(0, 300)).toBe('CLIENT_CLOSED_REQUEST');
    const data = r.json!.data ?? null;
    expect(data === null || data.addReview == null, r.text.slice(0, 300)).toBe(true);
  });

  it('0 downstream calls on the backend and 0 onDownstreamCall events', () => {
    expect(late.calls).toBe(0);
    expect(late.events).toBe(0);
  });

  it('a fresh gateway on the same backend lists no review with body `late`', () => {
    expect(late.bodies.length).toBeGreaterThan(0);
    expect(late.bodies).not.toContain('late');
  });

  it('non-vacuity control: the same verifier shape released before close() writes at 1 call and is listed', async () => {
    const backend = await startBackend();
    const events: DownstreamCallEvent[] = [];
    const authenticate: Authenticate = () => Promise.resolve({ userId: 'u7', scopes: ['write'] });
    const gw = createGateway({ restBaseUrl: backend.url, authenticate, onDownstreamCall: (e) => void events.push(e) });
    try {
      const before = await backend.total();
      const r = await post(gw, CONTROL);
      await sleep(25);
      expect(r.status, r.text.slice(0, 300)).toBe(200);
      expect(r.json?.errors, r.text.slice(0, 300)).toBeUndefined();
      expect(r.json?.data?.addReview, r.text.slice(0, 300)).toBeTruthy();
      expect((await backend.total()) - before).toBe(1);
      expect(events).toHaveLength(1);
    } finally {
      await gw.close();
    }
    expect(await bodiesOnBackend(backend)).toContain('control');
  });

  it('no unhandledRejection across the file', () => {
    expect(unhandled).toBe(0);
  });
});
