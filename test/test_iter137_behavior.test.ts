import { describe, it, expect, vi } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * iter-137: the ephemeral-port test flake class (PRODUCT row 175).
 *
 * A CLI gateway (`startFromEnv({ PORT: '0' })`) listens on the `::` wildcard.
 * On some platforms a foreign socket may still bind `127.0.0.1:P` and answer
 * IPv4 clients. The vitest setup file pins client sockets to the family the
 * wildcard owns, so a probe of a CLI port can no longer be shadowed.
 *
 * Black-box: reads the client defaults inside a test file, plants a foreign
 * `127.0.0.1:P` server next to a real CLI gateway and probes it open and
 * closed, and reads the named helper bodies as text. No retry, no wall-clock
 * assertion (H2), no git baseline (H1).
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');
/** Source text without block or line comments (a comment saying "not a retry" is not a retry). */
const code = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

type Running = { url: string; restBaseUrl: string; close(): Promise<void> };
type StartFromEnv = (env: Record<string, string | undefined>, log?: (line: string) => void) => Promise<Running>;
async function loadStart(): Promise<StartFromEnv> {
  return ((await import('../src/cli')) as unknown as { startFromEnv: StartFromEnv }).startFromEnv;
}

const QUERY = JSON.stringify({ query: '{ authors(first: 1) { edges { node { id } } } }' });

type Plant = { server: http.Server; bind: 'ok' | string; hits: () => number };

/** Bind a foreign server on 127.0.0.1:port answering 200 `FOREIGN`; resolves with the bind outcome, never retries. */
function plant(port: number): Promise<Plant> {
  let hits = 0;
  const server = http.createServer((_q, s) => {
    hits++;
    s.writeHead(200, { 'content-type': 'text/plain' });
    s.end('FOREIGN');
  });
  return new Promise((ok) => {
    server.once('error', (e: NodeJS.ErrnoException) => ok({ server, bind: e.code ?? String(e), hits: () => hits }));
    server.listen(port, '127.0.0.1', () => ok({ server, bind: 'ok', hits: () => hits }));
  });
}

async function closePlant(p: Plant): Promise<void> {
  if (p.bind !== 'ok') return;
  p.server.closeAllConnections();
  await new Promise<void>((ok) => p.server.close(() => ok()));
}

/** One TCP connect attempt: 'connected' or the error code. */
function probe(host: string, port: number): Promise<string> {
  return new Promise((ok) => {
    const s = net.connect({ host, port });
    s.once('connect', () => {
      s.destroy();
      ok('connected');
    });
    s.once('error', (e: NodeJS.ErrnoException) => ok(e.code ?? String(e)));
  });
}

async function postQuery(url: string): Promise<{ status: number; text: string }> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: QUERY });
  return { status: r.status, text: await r.text() };
}

function expectOneAuthor(r: { status: number; text: string }): void {
  expect(r.text).not.toBe('FOREIGN');
  expect(r.status).toBe(200);
  const body = JSON.parse(r.text) as { data?: { authors?: { edges?: unknown[] } }; errors?: unknown };
  expect(body.errors).toBeUndefined();
  expect(body.data?.authors?.edges?.length).toBe(1);
}

/** Text of the top-level `function <name>(` declaration up to its closing `\n}`. */
function fnBody(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`no function ${name}`);
  const end = src.indexOf('\n}', start);
  if (end < 0) throw new Error(`function ${name} never closes`);
  return src.slice(start, end + 2);
}

/** Text of the top-level `describe('<prefix>` block up to the next top-level `describe(`. */
function describeBlock(src: string, prefix: string): string {
  const start = src.indexOf(`\ndescribe('${prefix}`);
  if (start < 0) throw new Error(`no describe ${prefix}`);
  const next = src.indexOf('\ndescribe(', start + 1);
  return src.slice(start, next < 0 ? undefined : next);
}

/** Every `rawPost(...)` call text in `block` (balanced parentheses). */
function rawPostCalls(block: string): string[] {
  const out: string[] = [];
  let i = block.indexOf('rawPost(');
  while (i >= 0) {
    let depth = 0;
    let j = i + 'rawPost'.length;
    for (; j < block.length; j++) {
      if (block[j] === '(') depth++;
      else if (block[j] === ')') {
        depth--;
        if (depth === 0) break;
      }
    }
    out.push(block.slice(i, j + 1));
    i = block.indexOf('rawPost(', j);
  }
  return out;
}

// ---------------------------------------------------------------- EB1 ----

describe('EB1: loopback-family setup file', () => {
  const SETUP = 'test/setup/loopback-family.ts';

  it('test/setup/loopback-family.ts exists and is not a *.test.ts file', () => {
    expect(existsSync(join(root, SETUP))).toBe(true);
    expect(SETUP.endsWith('.test.ts')).toBe(false);
    expect(read(SETUP).length).toBeGreaterThan(0);
  });

  it("vitest.config.ts registers setupFiles: ['test/setup/loopback-family.ts'] exactly once", () => {
    const cfg = read('vitest.config.ts');
    expect(cfg).toMatch(/setupFiles:\s*\[\s*'test\/setup\/loopback-family\.ts'\s*,?\s*\]/);
    expect(cfg.match(/setupFiles/g)?.length).toBe(1);
  });

  it('inside a test file net.getDefaultAutoSelectFamily() is false', () => {
    expect(net.getDefaultAutoSelectFamily()).toBe(false);
  });

  it("inside a test file dns.getDefaultResultOrder() is 'ipv6first'", () => {
    expect(dns.getDefaultResultOrder()).toBe('ipv6first');
  });

  it("a runtime that rejects 'ipv6first' does not throw; order unchanged, autoSelectFamily still false", async () => {
    const prevOrder = dns.getDefaultResultOrder();
    const prevFamily = net.getDefaultAutoSelectFamily();
    const real = dns.setDefaultResultOrder.bind(dns);
    try {
      real('verbatim');
      net.setDefaultAutoSelectFamily(true);
      const spy = vi.spyOn(dns, 'setDefaultResultOrder').mockImplementation((order: string) => {
        if (order === 'ipv6first') {
          const e = new TypeError(`The argument 'order' must be one of: 'verbatim', 'ipv4first'. Received '${order}'`);
          (e as NodeJS.ErrnoException).code = 'ERR_INVALID_ARG_VALUE';
          throw e;
        }
        real(order as 'verbatim' | 'ipv4first');
      });
      vi.resetModules();
      await expect(import('./setup/loopback-family')).resolves.toBeDefined();
      expect(spy.mock.calls.some((c) => c[0] === 'ipv6first')).toBe(true);
      expect(dns.getDefaultResultOrder()).toBe('verbatim');
      expect(net.getDefaultAutoSelectFamily()).toBe(false);
    } finally {
      vi.restoreAllMocks();
      real(prevOrder as 'verbatim' | 'ipv4first' | 'ipv6first');
      net.setDefaultAutoSelectFamily(prevFamily);
    }
    expect(dns.getDefaultResultOrder()).toBe('ipv6first');
    expect(net.getDefaultAutoSelectFamily()).toBe(false);
  });
});

// ------------------------------------------------------------ EB2/EB3 ----

describe('EB2/EB3: a foreign 127.0.0.1:P bind cannot shadow a CLI gateway', () => {
  it('open gateway: fetch(running.url) gets our GraphQL answer, not FOREIGN (or the plant hit EADDRINUSE)', async () => {
    const running = await (await loadStart())({ PORT: '0' }, () => {});
    const port = Number(new URL(running.url).port);
    expect(port).toBeGreaterThan(0);
    const p = await plant(port);
    try {
      if (p.bind === 'ok') {
        expectOneAuthor(await postQuery(running.url));
        expect(p.hits()).toBe(0);
        // control: the plant really owns 127.0.0.1:P
        const foreign = await fetch(`http://127.0.0.1:${port}/`);
        expect(await foreign.text()).toBe('FOREIGN');
        expect(p.hits()).toBe(1);
      } else {
        expect(p.bind).toBe('EADDRINUSE');
        expectOneAuthor(await postQuery(running.url));
      }
    } finally {
      await running.close();
      await closePlant(p);
    }
  });

  it('closed gateway: localhost:P is ECONNREFUSED, never connected; 127.0.0.1:P is the live plant', async () => {
    const running = await (await loadStart())({ PORT: '0' }, () => {});
    const port = Number(new URL(running.url).port);
    const p = await plant(port);
    let closed = false;
    try {
      if (p.bind !== 'ok') expect(p.bind).toBe('EADDRINUSE');
      await running.close();
      closed = true;
      const viaLocalhost = await probe('localhost', port);
      expect(viaLocalhost).not.toBe('connected');
      expect(viaLocalhost).toBe('ECONNREFUSED');
      if (p.bind === 'ok') expect(await probe('127.0.0.1', port)).toBe('connected');
    } finally {
      if (!closed) await running.close();
      await closePlant(p);
    }
  });

  it('the open-case POST and the closed-case probe use the same port the gateway reported', async () => {
    const running = await (await loadStart())({ PORT: '0' }, () => {});
    try {
      const u = new URL(running.url);
      expect(Number(u.port)).toBeGreaterThan(0);
      expect(await probe('localhost', Number(u.port))).toBe('connected');
    } finally {
      await running.close();
    }
  });
});

// ---------------------------------------------------------------- EB4 ----

describe('EB4: hard-coded IPv4 helpers follow the CLI gateway family (static)', () => {
  it("test_iter114 EB13 block: every rawPost( call passes host 'localhost' or '::1'", () => {
    const block = describeBlock(read('test/test_iter114_behavior.test.ts'), 'EB13');
    const calls = rawPostCalls(block);
    expect(calls.length).toBeGreaterThan(0);
    const bad = calls.filter((c) => !/host:\s*'(localhost|::1)'/.test(c));
    expect(bad).toEqual([]);
  });

  it("test_iter114 rawPost accepts a host option whose default stays '127.0.0.1'", () => {
    const body = fnBody(read('test/test_iter114_behavior.test.ts'), 'rawPost');
    expect(body).toMatch(/host\?\s*:\s*string/);
    expect(body).toMatch(/host\s*\?\?\s*'127\.0\.0\.1'/);
  });

  it('test_iter98 send does not contain 127.0.0.1', () => {
    expect(fnBody(read('test/test_iter98_behavior.test.ts'), 'send')).not.toContain('127.0.0.1');
  });

  it('test_iter109 portIsClosed does not contain 127.0.0.1', () => {
    expect(fnBody(read('test/test_iter109_behavior.test.ts'), 'portIsClosed')).not.toContain('127.0.0.1');
  });
});

// ---------------------------------------------------------------- EB5 ----

describe('EB5: test_iter104 sandbox copies the setup file', () => {
  it('test_iter104 references test/setup/loopback-family.ts', () => {
    expect(read('test/test_iter104_behavior.test.ts')).toContain('loopback-family.ts');
  });
});

// ---------------------------------------------------------------- EB6 ----

describe('EB6: no retry or widened timeout in the harness', () => {
  it('vitest.config.ts has no retry and keeps testTimeout 15000 / hookTimeout 20000', () => {
    const cfg = code(read('vitest.config.ts'));
    expect(cfg).not.toMatch(/\bretry\b/);
    expect(cfg).toMatch(/testTimeout:\s*15000\b/);
    expect(cfg).toMatch(/hookTimeout:\s*20000\b/);
  });

  it('the setup file has no retry and no loop', () => {
    const s = code(read('test/setup/loopback-family.ts'));
    expect(s).toContain('setDefaultAutoSelectFamily');
    expect(s).not.toMatch(/\bretry\b/i);
    expect(s).not.toMatch(/\b(for|while)\s*\(/);
  });
});
