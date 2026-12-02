import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as TS from 'typescript';
import * as cli from '../src/cli';

/**
 * iter-130: the shipped `GatewayOptions` / `GatewayServer` TSDoc is true and
 * complete (PRODUCT row 165). The docs are read through the TypeScript
 * compiler API (`ts.createSourceFile` + `ts.getJSDocCommentsAndTags`) from
 * `src/gateway/server.ts`, and tied to the exported `OPTION_ENV` /
 * `FAMILY_ENV` maps, so "library-only" wording cannot drift from what the
 * environment can actually set.
 *
 * Static only: no gateway boot, no `tsc` subprocess, no build (`dist/` is not
 * asserted; EB7 checks the `tsconfig.build.json` setting instead).
 */

// Loaded through Node's own require (not the Vite transform): the compiler is a
// ~9 MB CommonJS file, and requiring it natively keeps collection fast and quiet.
const ts = createRequire(import.meta.url)('typescript') as typeof TS;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_TS = path.join(ROOT, 'src', 'gateway', 'server.ts');

const OPTION_ENV = (cli as unknown as { OPTION_ENV: Record<string, string | null> }).OPTION_ENV;
const FAMILY_ENV = (cli as unknown as { FAMILY_ENV: Record<string, string> }).FAMILY_ENV;

/** Text of one JSDoc node: description plus every tag (name and comment). */
function jsDocText(node: TS.Node): string {
  const parts: string[] = [];
  for (const d of ts.getJSDocCommentsAndTags(node)) {
    if (ts.isJSDoc(d)) {
      parts.push(ts.getTextOfJSDocComment(d.comment) ?? '');
      for (const tag of d.tags ?? []) {
        parts.push(`@${tag.tagName.text} ${ts.getTextOfJSDocComment(tag.comment) ?? ''}`);
      }
    } else {
      parts.push(`@${d.tagName.text} ${ts.getTextOfJSDocComment(d.comment) ?? ''}`);
    }
  }
  return parts.join('\n').trim();
}

/** Map of property name -> doc text for an exported interface. */
function interfaceDocs(source: string, name: string): Map<string, string> {
  const sf = ts.createSourceFile(SERVER_TS, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const out = new Map<string, string>();
  let found = false;
  const visit = (n: TS.Node): void => {
    if (ts.isInterfaceDeclaration(n) && n.name.text === name) {
      const exported = n.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
      if (exported) {
        found = true;
        for (const m of n.members) {
          if ((ts.isPropertySignature(m) || ts.isMethodSignature(m)) && m.name && ts.isIdentifier(m.name)) {
            out.set(m.name.text, jsDocText(m));
          }
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (!found) throw new Error(`exported interface ${name} not found`);
  return out;
}

const SOURCE = readFileSync(SERVER_TS, 'utf8');
const OPTS = interfaceDocs(SOURCE, 'GatewayOptions');
const SERVER = interfaceDocs(SOURCE, 'GatewayServer');
const doc = (k: string): string => OPTS.get(k) ?? '';
const lc = (s: string): string => s.toLowerCase();
const LIB_ONLY = 'library-only';
const libOnlyExpected = (k: string): boolean => OPTION_ENV[k] === null && k !== 'restBaseUrls';

describe('EB1: full coverage of GatewayOptions and GatewayServer docs', () => {
  it('GatewayOptions has exactly the 18 keys of OPTION_ENV', () => {
    expect(Object.keys(OPTION_ENV)).toHaveLength(18);
    expect([...OPTS.keys()].sort()).toEqual(Object.keys(OPTION_ENV).sort());
  });

  it.each(Object.keys(OPTION_ENV))('GatewayOptions.%s has a doc of at least 40 characters', (k) => {
    expect(OPTS.has(k)).toBe(true);
    expect(doc(k).length).toBeGreaterThanOrEqual(40);
  });

  it('GatewayServer has exactly yoga, fetch, nodeListener, close', () => {
    expect([...SERVER.keys()].sort()).toEqual(['close', 'fetch', 'nodeListener', 'yoga']);
  });

  it.each(['yoga', 'fetch', 'nodeListener', 'close'])('GatewayServer.%s has a non-empty doc', (k) => {
    expect((SERVER.get(k) ?? '').trim().length).toBeGreaterThan(0);
  });
});

describe('EB2: "library-only" iff OPTION_ENV[k] === null && k !== restBaseUrls', () => {
  it.each(Object.keys(OPTION_ENV))('%s: library-only wording matches env-settability', (k) => {
    expect(lc(doc(k)).includes(LIB_ONLY)).toBe(libOnlyExpected(k));
  });

  it('exactly loaderOptions, onDownstreamCall, authenticate, rateLimit are library-only', () => {
    const lib = Object.keys(OPTION_ENV).filter((k) => lc(doc(k)).includes(LIB_ONLY)).sort();
    expect(lib).toEqual(['authenticate', 'loaderOptions', 'onDownstreamCall', 'rateLimit']);
    expect(Object.keys(OPTION_ENV).filter(libOnlyExpected).sort()).toEqual(lib);
  });

  it('restBaseUrls is OPTION_ENV null yet NOT documented library-only', () => {
    expect(OPTION_ENV.restBaseUrls).toBeNull();
    expect(lc(doc('restBaseUrls'))).not.toContain(LIB_ONLY);
  });
});

describe('EB3: restBaseUrls names every FAMILY_ENV variable', () => {
  it('FAMILY_ENV values are the three REST_BASE_URL_* names', () => {
    expect(Object.values(FAMILY_ENV).sort()).toEqual([
      'REST_BASE_URL_AUTHORS',
      'REST_BASE_URL_BOOKS',
      'REST_BASE_URL_REVIEWS',
    ]);
  });

  it.each(Object.values(FAMILY_ENV))('restBaseUrls doc contains %s', (v) => {
    expect(doc('restBaseUrls')).toContain(v);
  });

  it('restBaseUrls doc still says an unset family falls back to restBaseUrl', () => {
    const d = doc('restBaseUrls');
    // `restBaseUrl` as a whole word (not only as a prefix of `restBaseUrls`).
    expect(d).toMatch(/`?restBaseUrl`?(?!s)/);
    expect(lc(d)).toMatch(/unset|omitted|missing|absent|not set|without/);
  });
});

describe('EB4: env names on the new headline docs', () => {
  it.each([
    ['restBaseUrl', 'REST_BASE_URL'],
    ['maxDepth', 'MAX_DEPTH'],
    ['maxComplexity', 'MAX_COMPLEXITY'],
  ])('%s doc contains %s, equal to its OPTION_ENV value', (k, env) => {
    expect(OPTION_ENV[k]).toBe(env);
    expect(doc(k)).toMatch(new RegExp(`\\b${env}\\b`));
  });
});

describe('EB5: headline defaults', () => {
  it('restBaseUrl doc says required and that a path prefix is kept', () => {
    const d = lc(doc('restBaseUrl'));
    expect(d).toContain('required');
    expect(d).toContain('prefix');
    expect(d).toMatch(/kept|keep|preserved|retained/);
  });

  it('maxDepth doc contains 10 as a whole number', () => {
    expect(doc('maxDepth')).toMatch(/(?<![\d.])10(?![\d.]*\d)/);
  });

  it('maxComplexity doc contains 1000', () => {
    expect(doc('maxComplexity')).toMatch(/(?<![\d.])1000(?!\d)/);
  });

  it('loaderOptions doc names `BATCHED` (default) and `NAIVE`', () => {
    const d = doc('loaderOptions');
    expect(d).toContain('`BATCHED`');
    expect(d).toContain('`NAIVE`');
    expect(lc(d)).toContain('default');
  });

  it('loaderOptions doc says cache: false also turns off downstreamCacheTtlMs and coalesceInFlight', () => {
    const d = doc('loaderOptions');
    expect(d).toMatch(/cache:\s*false/);
    expect(d).toContain('downstreamCacheTtlMs');
    expect(d).toContain('coalesceInFlight');
  });
});

describe('EB6: downstreamCacheTtlMs doc is complete', () => {
  const d = (): string => doc('downstreamCacheTtlMs');

  it('mentions subset hits and names a by-key route', () => {
    expect(lc(d())).toContain('subset');
    expect(d()).toMatch(/\/(authors\/by-ids|books\/by-ids|books\/by-author|reviews\/by-book)/);
  });

  it('says a partial overlap is sent unchanged', () => {
    expect(lc(d())).toContain('partial');
  });

  it('says concurrent identical misses share one in-flight GET even with coalesceInFlight off', () => {
    expect(lc(d())).toContain('concurrent');
    expect(d()).toContain('coalesceInFlight');
  });

  it('keeps the existing clauses: 1000 entries, POST /reviews clears /reviews/by-book, hit costs nothing, NAIVE bypass', () => {
    const t = d();
    expect(t).toMatch(/(?<![\d.])1000(?!\d)/);
    expect(t).toContain('POST /reviews');
    expect(t).toContain('/reviews/by-book');
    expect(t).toMatch(/\b0\b|zero|no downstream/i);
    expect(lc(t)).toMatch(/budget|maxdownstreamcalls/);
    expect(lc(t)).toMatch(/hook|ondownstreamcall/);
    expect(t).toContain('NAIVE');
  });
});

describe('EB7: docs reach the emitted .d.ts', () => {
  /** Resolve an `extends` chain of relative tsconfig files into merged compilerOptions. */
  function resolvedCompilerOptions(file: string): Record<string, unknown> {
    const read = ts.readConfigFile(file, ts.sys.readFile);
    expect(read.error).toBeUndefined();
    const cfg = read.config as { extends?: string; compilerOptions?: Record<string, unknown> };
    const own = cfg.compilerOptions ?? {};
    if (!cfg.extends) return { ...own };
    const base = resolvedCompilerOptions(path.resolve(path.dirname(file), cfg.extends));
    return { ...base, ...own };
  }

  it('tsconfig.build.json (after extends) does not set removeComments: true', () => {
    const opts = resolvedCompilerOptions(path.join(ROOT, 'tsconfig.build.json'));
    expect(opts.removeComments).not.toBe(true);
  });

  it('the compiler-parsed build config agrees (removeComments not true)', () => {
    const file = path.join(ROOT, 'tsconfig.build.json');
    const read = ts.readConfigFile(file, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT, undefined, file);
    expect(parsed.options.removeComments).not.toBe(true);
    expect(parsed.options.declaration).toBe(true);
  });
});
