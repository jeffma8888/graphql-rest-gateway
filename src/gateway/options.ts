import type { GatewayOptions } from './server.js';
import { REST_FAMILIES } from './datasources/rest-client.js';

/**
 * Boot-time validation of the library options object. WHY it exists: the CLI
 * validates every env var strictly, but a library caller wiring the gateway
 * from a spread, JSON-loaded or plain-JS config bypasses TypeScript's excess
 * property check. Before this, `maxComplexity: NaN` silently disabled the edge
 * limit, a typo key (`maxComplexty`) was ignored, and `{}` targeted a
 * hard-coded backend. A bad value now throws synchronously from
 * `createGateway`, before anything is built or any downstream call is made.
 *
 * `maxDownstreamCalls`, `maxBatchSize` and `forwardHeaders` keep their own
 * existing validators (and messages); this module adds only the rest.
 */

/**
 * The single source of truth for which keys `createGateway` accepts. A
 * `Record` over `keyof GatewayOptions` makes tsc fail if a field is added to
 * (or removed from) the interface without updating this list.
 */
const KNOWN_KEY_SET: Record<keyof GatewayOptions, true> = {
  restBaseUrl: true,
  maxDepth: true,
  maxComplexity: true,
  loaderOptions: true,
  downstreamTimeoutMs: true,
  maxDownstreamCalls: true,
  forwardHeaders: true,
  maxBatchSize: true,
  onDownstreamCall: true,
  graphqlEndpoint: true,
  compressMinBytes: true,
  coalesceInFlight: true,
  downstreamCacheTtlMs: true,
  serverTiming: true,
  maxRequestBytes: true,
  authenticate: true,
  restBaseUrls: true,
  rateLimit: true,
};
const KNOWN_KEYS: readonly string[] = Object.keys(KNOWN_KEY_SET);

/**
 * Largest delay `setTimeout`/`AbortSignal.timeout` honour. Anything above it
 * is clamped to 1 ms by Node, so every downstream call would "time out" at once.
 */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** Edit distance at or under which an unknown key is assumed to be a typo. */
const MAX_TYPO_DISTANCE = 2;
/** Shared leading characters that still count as "meant this key" (`loaders` → `loaderOptions`). */
const HINT_PREFIX_LENGTH = 6;

/** Levenshtein distance, single-row DP: option keys are short, so this is trivially cheap. */
function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j]!;
      const substitution = diagonal + (a[i - 1] === b[j - 1] ? 0 : 1);
      row[j] = Math.min(above + 1, row[j - 1]! + 1, substitution);
      diagonal = above;
    }
  }
  return row[b.length]!;
}

/**
 * The known key the caller most likely meant: the closest case-insensitive
 * match within {@link MAX_TYPO_DISTANCE}, else one sharing the first
 * {@link HINT_PREFIX_LENGTH} characters. Undefined when nothing is close, so
 * an unrelated key (`foo`) never gets a misleading hint.
 */
export function suggestKey(unknownKey: string): string | undefined {
  const lower = unknownKey.toLowerCase();
  let best: string | undefined;
  let bestDistance = MAX_TYPO_DISTANCE + 1;
  for (const known of KNOWN_KEYS) {
    const distance = editDistance(lower, known.toLowerCase());
    if (distance < bestDistance) {
      best = known;
      bestDistance = distance;
    }
  }
  if (best !== undefined || lower.length < HINT_PREFIX_LENGTH) return best;
  const prefix = lower.slice(0, HINT_PREFIX_LENGTH);
  return KNOWN_KEYS.find((known) => known.toLowerCase().startsWith(prefix));
}

/**
 * Strings are quoted so `"10"` is visibly not the number 10; objects are shown
 * as JSON. A value JSON cannot encode (a cycle) must not replace the real error.
 */
function describe(value: unknown): string {
  if (typeof value !== 'string' && (typeof value !== 'object' || value === null)) return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function assertObject(opts: unknown): asserts opts is Record<string, unknown> {
  if (typeof opts !== 'object' || opts === null) {
    throw new TypeError(`createGateway options must be an object, got ${describe(opts)}`);
  }
}

/** Checked even for `undefined` values: a typo'd key is a typo whatever it holds. */
function assertKnownKeys(opts: Record<string, unknown>): void {
  for (const key of Object.keys(opts)) {
    if (KNOWN_KEYS.includes(key)) continue;
    const hint = suggestKey(key);
    throw new TypeError(`Unknown createGateway option ${JSON.stringify(key)}${hint ? ` (did you mean ${hint}?)` : ''}`);
  }
}

/**
 * The raw URL text with its userinfo replaced by `***`, so an error message
 * that echoes a backend URL never writes a password to a log aggregator.
 * WHY raw text and not `URL.href`: the messages quote what the operator
 * typed, including values `URL` cannot parse at all (`ht!tp://u:p@x`).
 * The authority starts after the first `:` or `//` (whichever comes first)
 * plus any run of `/` or `\`, which also covers WHATWG's lenient
 * `http:u:p@h` and `http:\\u:p@h` spellings, and it ends at the first
 * `/`, `\`, `?` or `#`; everything up to its LAST `@` is userinfo (an
 * unencoded `@` in a password, `a:b@c@h`, still belongs to it).
 */
export function redactUserinfo(raw: string): string {
  const colon = raw.indexOf(':');
  const slashes = raw.search(/[/\\]{2}/);
  const marks = [colon === -1 ? -1 : colon + 1, slashes].filter((i) => i !== -1);
  if (marks.length === 0) return raw;
  let start = Math.min(...marks);
  while (raw[start] === '/' || raw[start] === '\\') start += 1;
  const end = raw.slice(start).search(/[/\\?#]/);
  const authority = end === -1 ? raw.slice(start) : raw.slice(start, start + end);
  const at = authority.lastIndexOf('@');
  return at === -1 ? raw : `${raw.slice(0, start)}***${raw.slice(start + at)}`;
}

/**
 * Node's fetch (undici) refuses to build a request from a URL with a
 * non-empty username or password, so such a backend URL can never serve a
 * single call: every query would surface as a misleading
 * `DOWNSTREAM_UNREACHABLE`. The library and the CLI both refuse it with this
 * one rule and this one (redacted) wording. `http://@h/` parses to empty
 * userinfo and is fetchable, so it stays accepted.
 */
export function credentialsError(name: string, raw: string, url: URL): string | undefined {
  if (url.username === '' && url.password === '') return undefined;
  return `${name} must not contain credentials (user:password@ is refused by Node's fetch), got ${JSON.stringify(redactUserinfo(raw))}`;
}

/** {@link describe}, but a string's userinfo is redacted first. */
function describeUrl(value: unknown): string {
  return describe(typeof value === 'string' ? redactUserinfo(value) : value);
}

/**
 * Required, and only http(s): `localhost:4001` parses with protocol
 * `localhost:`. Credentials are refused (see {@link credentialsError}). A
 * query string or fragment stays accepted (and ignored) here, as the README
 * documents; only the CLI rejects it. `name` lets `restBaseUrls.<family>`
 * share the rule under its own key.
 */
function assertRestBaseUrl(value: unknown, name: string = 'restBaseUrl'): void {
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : undefined;
  if (typeof value !== 'string' || url === undefined || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new TypeError(`${name} must be an absolute http(s) URL, got ${describeUrl(value)}`);
  }
  const credentials = credentialsError(name, value, url);
  if (credentials !== undefined) throw new TypeError(credentials);
}

/**
 * A plain object keyed only by the closed family set. WHY an unknown key
 * throws even when `undefined`: a typo (`review`) would otherwise silently
 * send that family to `restBaseUrl` and 404 there.
 */
function assertRestBaseUrls(value: unknown): void {
  if (value === undefined) return;
  const allowed = REST_FAMILIES.join(', ');
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`restBaseUrls must be an object with optional keys ${allowed}, got ${describeUrl(value)}`);
  }
  for (const [key, url] of Object.entries(value)) {
    if (!(REST_FAMILIES as readonly string[]).includes(key)) {
      throw new TypeError(`restBaseUrls.${key} is not a resource family (allowed keys: ${allowed})`);
    }
    if (url !== undefined) assertRestBaseUrl(url, `restBaseUrls.${key}`);
  }
}

/** Omitted means default; `NaN`/`Infinity`/`0`/`2.5`/`"10"`/`null` are all rejected. */
function assertPositiveInt(key: string, value: unknown, max: number = Number.MAX_SAFE_INTEGER): void {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    const bound = max < Number.MAX_SAFE_INTEGER ? ` <= ${max}` : '';
    throw new RangeError(`${key} must be a positive integer${bound}, got ${describe(value)}`);
  }
}

/** Both flags are required booleans: a partial object would mix batched and naive behaviour by accident. */
function assertLoaderOptions(value: unknown): void {
  if (value === undefined) return;
  const ok =
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Record<string, unknown>).batch === 'boolean' &&
    typeof (value as Record<string, unknown>).cache === 'boolean';
  if (!ok) {
    throw new TypeError(`loaderOptions must be { batch: boolean, cache: boolean } (BATCHED or NAIVE), got ${describe(value)}`);
  }
}

/** A hook that is not callable would otherwise throw on the first downstream call, mid-request. */
function assertFunction(key: string, value: unknown): void {
  if (value === undefined || typeof value === 'function') return;
  throw new TypeError(`${key} must be a function, got ${describe(value)}`);
}

/**
 * One or more `/segment`s of RFC 3986 path characters: no empty segment, so no
 * bare `/` and no trailing slash, and no `?`, `#` or whitespace, which Yoga
 * would never match against a request pathname. The URLPattern metacharacters
 * `:` `*` `(` `)` `+` are excluded too: Yoga hands the endpoint to
 * `new URLPattern({ pathname })`, so `/a(b` would 500 every other path and
 * `/api/*` would silently become a wildcard route.
 */
const ENDPOINT_PATH = /^(?:\/[A-Za-z0-9\-._~!$&',;=@%]+)+$/;
/** The probes stay at the root; an endpoint there would shadow one of them. */
const RESERVED_PATHS: readonly string[] = ['/healthz', '/readyz'];

/**
 * WHY validated here: Yoga accepts any string, so a relative `graphql` or a
 * `/api/graphql/` would boot fine and then 404 every request at 0 calls.
 * Exported so the CLI rejects `GRAPHQL_PATH` with the same rule, under its own name.
 */
export function assertGraphqlEndpoint(value: unknown, name: string = 'graphqlEndpoint'): void {
  if (value === undefined) return;
  if (typeof value !== 'string' || !ENDPOINT_PATH.test(value)) {
    throw new TypeError(`${name} must be an absolute path such as /api/graphql (no trailing slash, query, fragment or URLPattern syntax : * ( ) +), got ${describe(value)}`);
  }
  if (RESERVED_PATHS.includes(value)) {
    throw new TypeError(`${name} must not be ${RESERVED_PATHS.join(' or ')} (reserved for the probes), got ${describe(value)}`);
  }
}

/**
 * A non-negative integer (`0` compresses every GraphQL JSON reply) or `false`
 * (off). WHY `TypeError` for `null`/`true`/`'1024'` alike: each looks like a
 * plausible "on/off" or env-string value that would otherwise silently pick
 * a threshold the caller never meant.
 */
function assertCompressMinBytes(value: unknown): void {
  if (value === undefined || value === false) return;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`compressMinBytes must be a non-negative integer or false, got ${describe(value)}`);
  }
}

/**
 * A positive integer or `false` (off). WHY `0` is rejected rather than read
 * as "off": a cap of 0 would refuse every POST, and `false` is the one
 * spelling for off, as for `compressMinBytes`.
 */
function assertMaxRequestBytes(value: unknown): void {
  if (value === undefined || value === false) return;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`maxRequestBytes must be a positive integer or false, got ${describe(value)}`);
  }
}

/** The `rateLimit` fields; an unknown one (`burst`) throws, so a typo cannot silently change the limit. */
const RATE_LIMIT_KEYS: readonly string[] = ['windowMs', 'max'];

/**
 * A plain `{ windowMs, max }` with both fields required. WHY `TypeError` for
 * `null`/`'10/1000'`/`[]`/`true`: each looks like a plausible shorthand that
 * would otherwise switch the limit off (or on) by accident. `windowMs` is
 * capped at {@link MAX_TIMEOUT_MS} like the other ms options.
 */
function assertRateLimit(value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`rateLimit must be an object { windowMs, max }, got ${describe(value)}`);
  }
  const fields = value as Record<string, unknown>;
  const unknown = Object.keys(fields).find((key) => !RATE_LIMIT_KEYS.includes(key));
  if (unknown !== undefined) {
    throw new TypeError(`rateLimit.${unknown} is not a rateLimit field (allowed: ${RATE_LIMIT_KEYS.join(', ')})`);
  }
  assertRequiredPositiveInt('rateLimit.windowMs', fields.windowMs, MAX_TIMEOUT_MS);
  assertRequiredPositiveInt('rateLimit.max', fields.max);
}

/** {@link assertPositiveInt}, but a missing value is an error too: there is no default to fall back on. */
function assertRequiredPositiveInt(key: string, value: unknown, max?: number): void {
  if (value === undefined) throw new RangeError(`${key} is required (a positive integer)`);
  assertPositiveInt(key, value, max);
}

/** WHY strictly boolean: `'false'` or `1` from a JSON or env-derived config would silently opt in. */
function assertBoolean(key: string, value: unknown): void {
  if (value === undefined || typeof value === 'boolean') return;
  throw new TypeError(`${key} must be a boolean, got ${describe(value)}`);
}

/** Throws `TypeError`/`RangeError` naming the offending key; called first thing in `createGateway`. */
export function validateGatewayOptions(opts: unknown): asserts opts is GatewayOptions {
  assertObject(opts);
  assertKnownKeys(opts);
  assertRestBaseUrl(opts.restBaseUrl);
  assertRestBaseUrls(opts.restBaseUrls);
  assertPositiveInt('maxDepth', opts.maxDepth);
  assertPositiveInt('maxComplexity', opts.maxComplexity);
  assertPositiveInt('downstreamTimeoutMs', opts.downstreamTimeoutMs, MAX_TIMEOUT_MS);
  assertPositiveInt('downstreamCacheTtlMs', opts.downstreamCacheTtlMs, MAX_TIMEOUT_MS);
  assertLoaderOptions(opts.loaderOptions);
  assertFunction('onDownstreamCall', opts.onDownstreamCall);
  assertGraphqlEndpoint(opts.graphqlEndpoint);
  assertCompressMinBytes(opts.compressMinBytes);
  assertBoolean('coalesceInFlight', opts.coalesceInFlight);
  assertBoolean('serverTiming', opts.serverTiming);
  assertMaxRequestBytes(opts.maxRequestBytes);
  assertFunction('authenticate', opts.authenticate);
  assertRateLimit(opts.rateLimit);
}
