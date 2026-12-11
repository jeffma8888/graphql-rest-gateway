import { GraphQLError } from 'graphql';
import { ContractMismatch } from './contract.js';
import { BY_KEY_ROUTES, ROW_SOURCES } from './index.js';
import { WRITE_INVALIDATES, WRITE_KEYS } from './writes.js';

/**
 * Thin HTTP client for the downstream REST service.
 *
 * It also *counts* outbound calls. That counter is the instrument behind the
 * whole repo: the benchmark and the N+1 regression test read `stats.total` to
 * prove that DataLoader collapses many logical loads into few real HTTP calls.
 */

export interface RestClientStats {
  total: number;
  byPath: Record<string, number>;
}

export type QueryParams = Record<string, string | number | ReadonlyArray<string> | undefined>;

/** Default downstream timeout when none is configured (30 seconds). */
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * The downstream resource families, each the first path segment of its routes
 * (`/authors`, `/authors/by-ids` → `authors`). WHY a closed set: the SDL's
 * three resources are the contract, so an arbitrary route map would only add
 * ways to mis-route a call.
 */
export const REST_FAMILIES = ['authors', 'books', 'reviews'] as const;
export type RestFamily = (typeof REST_FAMILIES)[number];

/** Per-family origin overrides (`createGateway`'s `restBaseUrls`); an unset family uses the fallback. */
export type RestBaseUrls = { readonly [F in RestFamily]?: string };

/** A split REST estate: `fallback` (`restBaseUrl`) plus any per-family origin. */
export interface RestOrigins extends RestBaseUrls {
  readonly fallback: string;
}

function isFamily(segment: string): segment is RestFamily {
  return (REST_FAMILIES as readonly string[]).includes(segment);
}

/**
 * The base URL that serves `path`. WHY chosen per path, here: every call
 * (batched, naive, list, prefetch, write) builds its URL through this client,
 * so one lookup routes all of them and the route template the hook reports
 * stays origin-free.
 */
function baseFor(base: string | RestOrigins, path: string): string {
  if (typeof base === 'string') return base;
  const segment = path.split('/')[1] ?? '';
  return (isFamily(segment) ? base[segment] : undefined) ?? base.fallback;
}

/**
 * Joins an absolute route path onto the base URL *keeping* the base's path
 * prefix. WHY not `new URL(path, base)`: WHATWG resolution of an absolute path
 * discards the base pathname, so a legacy service mounted at `http://h/api/v1`
 * would silently receive `/authors` and 404. Trailing slashes on the base are
 * stripped so `/api/v1`, `/api/v1/` and `/api/v1//` all yield `/api/v1/authors`.
 * The base's query string and fragment are not carried over, as before.
 * The base is parsed per call (not pre-parsed in the constructor) on purpose:
 * an invalid base must keep failing at request time, not at construction.
 * A split estate picks the family's origin first (see {@link baseFor}).
 */
function joinBaseUrl(base: string | RestOrigins, path: string): URL {
  const url = new URL(baseFor(base, path));
  url.pathname = url.pathname.replace(/\/+$/, '') + path;
  url.search = '';
  url.hash = '';
  return url;
}

/**
 * Fails fast on a budget that could never be honoured as a call count. WHY a
 * throw instead of clamping: `0`, `1.5` or `NaN` silently becoming "refuse
 * everything" or "unlimited" is a misconfiguration the operator must see.
 * Lives next to `RestClient` so every entry point (`createGateway`, the public
 * `createContext`, a hand-built client) is checked the same way.
 */
export function validateMaxDownstreamCalls(value: number | undefined): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`maxDownstreamCalls must be a positive integer, got ${String(value)}`);
  }
}

/** RFC 9110 `token`: the only legal characters in a header field name. */
const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Connection-scoped/framing headers. WHY rejected: they describe the edge
 * hop, not the caller; copying `host` or `content-length` onto a different
 * downstream request would mis-route or corrupt it (and fetch forbids most).
 */
const HOP_BY_HOP = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-connection',
  // Not hop-by-hop, but Node's undici fetch throws on it ("expect header not
  // supported"), so forwarding it would fail every downstream call.
  'expect',
]);

/**
 * Validates and normalizes a header-forwarding allowlist to lowercase names.
 * WHY a throw at configuration time: a typo'd or illegal name would otherwise
 * surface only as every downstream call silently missing its credential.
 * `label` names the setting in the message (`forwardHeaders` for the library,
 * `FORWARD_HEADERS` for the CLI) so the operator knows what to fix.
 */
export function validateForwardHeaders(
  names: readonly string[] | undefined,
  label = 'forwardHeaders',
): string[] {
  if (names === undefined) return [];
  if (!Array.isArray(names)) throw new TypeError(`${label} must be an array of header names`);
  const normalized: string[] = [];
  for (const name of names) {
    if (typeof name !== 'string' || !HTTP_TOKEN.test(name)) {
      throw new Error(`${label} entry ${JSON.stringify(name)} is not a valid HTTP header name`);
    }
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower)) {
      throw new Error(`${label} entry ${JSON.stringify(name)} is a hop-by-hop header and cannot be forwarded`);
    }
    if (!normalized.includes(lower)) normalized.push(lower);
  }
  return normalized;
}

/**
 * A 2xx downstream body that is not valid JSON or breaks the REST contract.
 * WHY typed: without it the parse/shape failure escaped as an untyped
 * "Unexpected error.", indistinguishable from a gateway bug. The message and
 * extensions name only the route and status, never the body (an error page or
 * row data is not the client's to see); `detail` keeps the underlying error
 * for operator tooling and is not serialized into GraphQL responses.
 */
export class DownstreamBadResponse extends GraphQLError {
  constructor(
    route: string,
    status: number,
    problem: string,
    readonly detail: Error,
  ) {
    super(`Downstream REST response for ${route} ${problem}`, {
      extensions: { code: 'DOWNSTREAM_BAD_RESPONSE', status, route },
    });
  }
}

/** Turns a 2xx body into `T` via `read`, or fails as `DownstreamBadResponse`. */
function readBody<T>(route: string, status: number, text: string, read: (body: unknown) => T): T {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (err: unknown) {
    throw new DownstreamBadResponse(route, status, 'is not valid JSON', err as Error);
  }
  try {
    return read(body);
  } catch (err: unknown) {
    if (!(err instanceof ContractMismatch)) throw err;
    throw new DownstreamBadResponse(route, status, `breaks the contract: ${err.message}`, err);
  }
}

const parsedJson = (body: unknown): unknown => body;

/**
 * The downstream transport failed (connection refused, DNS failure, a reset
 * before or during the body). WHY typed: it used to escape as an untyped
 * "Unexpected error.", which a client cannot tell from a gateway bug and a
 * readiness probe cannot name. The message names only the route: the host,
 * port and errno (`ECONNREFUSED`) describe the backend's topology, which is not
 * the client's to see. `detail` keeps the original fetch error for operator
 * tooling (`npm run check-backend`) and is not serialized into responses.
 */
export class DownstreamUnreachable extends GraphQLError {
  constructor(
    route: string,
    readonly detail: Error,
  ) {
    super(`Downstream request to ${route} failed: backend unreachable`, {
      extensions: { code: 'DOWNSTREAM_UNREACHABLE' },
    });
  }
}

/**
 * A non-2xx downstream status, as `DOWNSTREAM_ERROR` + `status`. WHY a
 * subclass: a 3xx's resolved `Location` is the one value an operator needs to
 * fix `REST_BASE_URL` (`npm run check-backend` names it), but it describes the
 * backend's topology, so it must never reach a client. It lives in a private
 * field behind a getter: not enumerable, so neither GraphQL serialization nor
 * a `JSON.stringify` of the error can carry it.
 */
export class DownstreamHttpError extends GraphQLError {
  readonly #location: string | null;

  constructor(route: string, res: Response, location: string | null) {
    super(`Downstream REST error ${res.status} ${res.statusText} for ${route}`, {
      extensions: { code: 'DOWNSTREAM_ERROR', status: res.status },
    });
    this.#location = location;
  }

  /** The absolute redirect target of a 3xx, or `null` (not a 3xx, no or unparseable `Location`). */
  get location(): string | null {
    return this.#location;
  }
}

/** Resolves a 3xx `Location` against the requested URL; `null` when there is none to report. */
function redirectTarget(res: Response, requested: URL): string | null {
  const raw = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
  if (raw === null) return null;
  try {
    return new URL(raw, requested).href;
  } catch {
    return null;
  }
}

/**
 * The edge client hung up, so the gateway stopped spending downstream calls on
 * it. WHY a code of its own: operators must tell "the caller left" apart from a
 * real backend outage, so it is never `DOWNSTREAM_UNREACHABLE` or `_TIMEOUT`.
 */
function clientClosed(path: string): GraphQLError {
  return new GraphQLError(`Downstream request to ${path} cancelled: the client closed the request`, {
    extensions: { code: 'CLIENT_CLOSED_REQUEST' },
  });
}

/**
 * Types a rejected `fetch` or body read. WHY every other non-timeout rejection
 * is "unreachable": the URL is built (and the base validated) before `fetch`,
 * so what is left is the transport failing, before the headers or mid-body.
 * An aborted edge signal wins over both: that rejection is our own cancel.
 */
function fetchFailure(path: string, timeoutMs: number, err: unknown, edge?: AbortSignal): GraphQLError {
  // A deadline that loses a same-tick race to a disconnect is reported as the
  // disconnect: the client is gone either way.
  if (edge?.aborted) return clientClosed(path);
  if (err instanceof DOMException && err.name === 'TimeoutError') {
    return new GraphQLError(`Downstream request to ${path} timed out after ${timeoutMs}ms`, {
      extensions: { code: 'DOWNSTREAM_TIMEOUT' },
    });
  }
  return new DownstreamUnreachable(path, err instanceof Error ? err : new Error(String(err)));
}

/**
 * Reads a 2xx body as text, typed like a failed `fetch`. WHY the same mapping:
 * the call's signal passed to `fetch` (its deadline, plus the edge abort when
 * there is one) also bounds the body read, so a body that stalls past the
 * deadline rejects with the same `TimeoutError`, an edge abort mid-body is
 * `CLIENT_CLOSED_REQUEST`, and
 * a connection reset mid-body is the transport failing exactly as before the
 * headers arrived. Left untyped, both reached clients as "Unexpected error."
 * while `/readyz` reported a code, so the two disagreed.
 */
async function bodyText(path: string, timeoutMs: number, res: Response, edge?: AbortSignal): Promise<string> {
  try {
    return await res.text();
  } catch (err: unknown) {
    throw fetchFailure(path, timeoutMs, err, edge);
  }
}

interface CallSignal {
  signal: AbortSignal;
  /** Cancels this one call (used to fan out the edge abort). */
  abort: (reason: unknown) => void;
  /** Detaches the deadline listener; call once the call has settled. */
  release: () => void;
}

/**
 * The signal one downstream fetch runs under: its own deadline, plus the edge
 * request's abort when there is one (fanned out by `RestClient`, see
 * `callSignal` there).
 *
 * WHY abort listeners and not `AbortSignal.any`: `any` holds its sources only
 * weakly, so the `AbortSignal.timeout` source (referenced by nothing else) can
 * be collected along with its timer, and a 2xx body that stalls then hangs
 * forever instead of failing as `DOWNSTREAM_TIMEOUT` (measured on Node 22).
 * A listener keeps the timeout alive exactly as fetch's own listener did when
 * it was passed alone. This also works on Node 20.0-20.2, which lack `any`.
 */
function deadlineSignal(timeoutMs: number): CallSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  const call = new AbortController();
  const onTimeout = (): void => call.abort(timeout.reason);
  timeout.addEventListener('abort', onTimeout, { once: true });
  return {
    signal: call.signal,
    abort: (reason: unknown) => call.abort(reason),
    release: () => timeout.removeEventListener('abort', onTimeout),
  };
}

/**
 * How one sent downstream call ended. The five typed failures map 1:1 onto the
 * `extensions.code` a client sees (`aborted` = `CLIENT_CLOSED_REQUEST`: the edge
 * client left while the call was in flight); `other` covers anything left
 * untyped (e.g. a contract reader throwing an unexpected exception).
 */
export type DownstreamCallOutcome =
  | 'ok'
  | 'http_error'
  | 'bad_response'
  | 'unreachable'
  | 'timeout'
  | 'aborted'
  | 'other';

/**
 * One settled downstream REST call, as reported to `onDownstreamCall`. WHY so
 * few fields: the event is operator-side, but it must still carry no URL, id,
 * host, header or query param, so a hook that ships it to a log or metrics
 * backend can never leak a caller's credential or row data. `route` is the
 * route template (`/books/by-author`), never the base URL's path prefix.
 */
export interface DownstreamCallEvent {
  route: string;
  /**
   * HTTP status that arrived, or `null` when no headers did. A body-read
   * timeout or reset after the headers keeps the status (e.g. 200).
   */
  status: number | null;
  durationMs: number;
  outcome: DownstreamCallOutcome;
  /** The client-visible `extensions.code` of the failure, or `null` (`ok`, `other`). */
  errorCode: string | null;
}

/** Called once per sent downstream call, after it settles. */
export type DownstreamCallHook = (event: DownstreamCallEvent) => void;

const OUTCOME_BY_CODE: Readonly<Record<string, DownstreamCallOutcome>> = {
  DOWNSTREAM_ERROR: 'http_error',
  DOWNSTREAM_BAD_RESPONSE: 'bad_response',
  DOWNSTREAM_UNREACHABLE: 'unreachable',
  DOWNSTREAM_TIMEOUT: 'timeout',
  CLIENT_CLOSED_REQUEST: 'aborted',
};

type Verdict = Pick<DownstreamCallEvent, 'outcome' | 'errorCode'>;

const OK: Verdict = { outcome: 'ok', errorCode: null };

/** Classifies a failed call by the typed error the client will see. */
function classify(err: unknown): Verdict {
  const code = err instanceof GraphQLError ? err.extensions.code : undefined;
  const outcome = typeof code === 'string' ? OUTCOME_BY_CODE[code] : undefined;
  return outcome && typeof code === 'string' ? { outcome, errorCode: code } : { outcome: 'other', errorCode: null };
}

/**
 * Invokes the operator hook without letting it touch the response. WHY not
 * awaited and both throw paths swallowed: a slow, throwing or rejecting hook
 * must never change a client's data or errors, nor surface as an
 * `unhandledRejection` that could crash the process. Synchronous hook work
 * still runs inline on the request path, so keep the hook cheap.
 */
function emit(hook: DownstreamCallHook, event: DownstreamCallEvent): void {
  try {
    const result: unknown = hook(event);
    if (result instanceof Promise) result.catch(() => undefined);
  } catch {
    // Swallowed on purpose; see above.
  }
}

/** A 2xx downstream reply as text: what concurrent identical GETs share. */
interface SharedBody {
  status: number;
  text: string;
}

/**
 * One downstream GET that several requests are waiting on. WHY reference
 * counted: a waiter whose edge client leaves must not cancel a fetch another
 * waiter still needs, yet once every waiter has left the call is pure waste
 * on the legacy backend, so it is cancelled exactly as an unshared call is.
 */
export class SharedCall {
  /** The HTTP status once headers arrive, for the sender's hook event. */
  status: number | null = null;
  readonly result: Promise<SharedBody>;
  private waiters = 1;
  /** Aborted only when the last waiter leaves; typed as `CLIENT_CLOSED_REQUEST`. */
  private readonly abandoned = new AbortController();
  private readonly deadline: CallSignal;

  constructor(
    timeoutMs: number,
    run: (signal: AbortSignal, abandoned: AbortSignal, onStatus: (status: number) => void) => Promise<SharedBody>,
    private readonly onDone: () => void,
  ) {
    this.deadline = deadlineSignal(timeoutMs);
    this.result = run(this.deadline.signal, this.abandoned.signal, (status) => (this.status = status)).finally(() => {
      this.deadline.release();
      this.onDone();
    });
    // Every waiter may have left before it settles; the rejection is still handled.
    this.result.catch(() => undefined);
  }

  join(): void {
    this.waiters += 1;
  }

  /** One waiter's edge client left; the last one out cancels the fetch. */
  leave(): void {
    this.waiters -= 1;
    if (this.waiters > 0) return;
    // Dropped from the registry first, so no new request joins a doomed call.
    this.onDone();
    this.abandoned.abort();
    this.deadline.abort(this.abandoned.signal.reason);
  }
}

/**
 * Per-gateway registry of in-flight downstream GETs (`coalesceInFlight`).
 * WHY per gateway and keyed by URL plus forwarded header values: two
 * concurrent requests may only share a call that would have been byte-for-byte
 * the same request, so one caller's credential never answers another's. WHY
 * an entry lives only while its fetch is in flight: this is coalescing, not a
 * cache, so a request that starts after a call settled always sends its own.
 */
export class InFlightCalls {
  private calls = new Map<string, SharedCall>();

  /**
   * Stops every call now in flight from answering new joins (called when a
   * write is sent and again when it settles). WHY the map is replaced, not
   * emptied: a GET sent before a write may carry pre-write data, so a later
   * read must send its own, yet the calls keep their waiters and settle as
   * usual; their settle-time delete checks identity, so it never evicts an
   * entry started after the reset.
   */
  reset(): void {
    this.calls = new Map();
  }

  /** The in-flight call for `key`, now counting one more waiter, if any. */
  join(key: string): SharedCall | undefined {
    const call = this.calls.get(key);
    call?.join();
    return call;
  }

  /** Starts the shared call for `key`; the caller is its first waiter. */
  start(
    key: string,
    timeoutMs: number,
    run: (signal: AbortSignal, abandoned: AbortSignal, onStatus: (status: number) => void) => Promise<SharedBody>,
  ): SharedCall {
    const call: SharedCall = new SharedCall(timeoutMs, run, () => {
      if (this.calls.get(key) === call) this.calls.delete(key);
    });
    this.calls.set(key, call);
    return call;
  }
}

/** Most entries a {@link DownstreamCache} holds; the oldest is evicted past it. */
const MAX_CACHED_BODIES = 1000;

/** A by-key route's id-list query param and the row field carrying each id (`BY_KEY_ROUTES`). */
export interface ByKeyRoute {
  readonly param: string;
  readonly field: string;
}

/** A list route whose rows can answer a by-id route (`ROW_SOURCES`). */
export interface RowSource {
  /** The by-id route (a `BY_KEY_ROUTES` entry) its rows answer. */
  readonly target: string;
  /** The row field carrying each id. */
  readonly field: string;
  /** The key of the row array in a paged body; unset when the body is the array. */
  readonly items?: string;
}

/**
 * A cached list body's {@link RowSource} plus the scope a read of its target
 * route must have: the target's coalescing key without the id list, so
 * origin, base path and forwarded header values must all match.
 */
export interface ListRows {
  scope: string;
  source: RowSource;
}

/**
 * A by-key GET seen by the TTL cache: its coalescing key with the id list left
 * out (so method, origin, base path, route and forwarded headers must all
 * match), the ids it sent, and the row field that carries them.
 */
export interface KeyedRead {
  scope: string;
  ids: readonly string[];
  field: string;
}

interface CachedBody extends SharedBody {
  /** `Date.now()` after which the entry is stale and never served. */
  expires: number;
  /**
   * The route template the body was read from (`/reviews/by-book`). WHY kept:
   * a scoped write clears by route, and the key's URL carries the base path
   * prefix and origin, which must never change what a write clears.
   */
  route: string;
  /** Set for a by-key route: the scope and the SENT ids, so a subset read can be answered. */
  keyed?: { scope: string; ids: ReadonlySet<string> };
  /** Set for a `ROW_SOURCES` list route, so a by-id read of its target can be answered. */
  rows?: ListRows;
  /** For a `rows` entry: the ids that have a row in `text`, built once at fill time (`rowIdsOf`). */
  rowIds?: ReadonlySet<string>;
}

/**
 * `text` (a contract-checked row array) cut to the rows whose `field` is in
 * `ids`, in body order (this equals the backend's own answer for the subset
 * only because loaders send sorted ids, row 145). WHY the sent ids and not
 * the returned rows decide a hit: an id the backend had no row for is then
 * answered as "no row" too.
 * Returns undefined for a body that is not an array, so it is never served.
 */
function filterRows(text: string, field: string, ids: ReadonlySet<string>): string | undefined {
  const rows: unknown = JSON.parse(text);
  if (!Array.isArray(rows)) return undefined;
  return JSON.stringify(
    rows.filter((row: unknown) => {
      const id: unknown = typeof row === 'object' && row !== null ? (row as Record<string, unknown>)[field] : undefined;
      return typeof id === 'string' && ids.has(id);
    }),
  );
}

/** `value[name]` when `value` is a non-null object, else undefined. */
function fieldOf(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined;
}

/**
 * The entries a write to `route` with JSON `body` leaves cached (see
 * `WRITE_KEYS`): bodies of the keyed route whose SENT ids miss the written
 * key. WHY the sent ids: a cached "no rows" for the written key is exactly
 * what the write makes stale. WHY undefined (keep nothing) for an undeclared
 * route, a non-string key or an unkeyed entry: forgetting a key costs calls,
 * never correctness.
 */
function keptByWrite(route: string, body: unknown): ((entry: CachedBody) => boolean) | undefined {
  const scoped = Object.hasOwn(WRITE_KEYS, route) ? WRITE_KEYS[route] : undefined;
  const written = scoped && fieldOf(body, scoped.field);
  if (scoped === undefined || typeof written !== 'string') return undefined;
  return (entry) => entry.route === scoped.route && entry.keyed !== undefined && !entry.keyed.ids.has(written);
}

/**
 * The ids that have a row in a list body (`text`), by the same rule as
 * `pickRows` (string ids only), so "the set holds every id" equals "`pickRows`
 * answers". WHY built at fill time: `rowsFrom` then parses only a body that
 * covers the read instead of every same-scope body on each miss. Returns an
 * empty set for a body that is not JSON or holds no row array, so it never answers.
 */
function rowIdsOf(text: string, source: RowSource): ReadonlySet<string> {
  const ids = new Set<string>();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return ids;
  }
  const rows: unknown = source.items === undefined ? body : fieldOf(body, source.items);
  if (!Array.isArray(rows)) return ids;
  for (const row of rows as unknown[]) {
    const id = fieldOf(row, source.field);
    if (typeof id === 'string') ids.add(id);
  }
  return ids;
}

/**
 * The rows of a cached list body (`text`) for `ids`, one per requested id in
 * the requested order (a by-id answer's shape), or undefined unless EVERY id
 * has a row. WHY all-or-nothing: a list proves an id present, never absent,
 * and a partial merge would split one by-id read into two answers.
 */
function pickRows(text: string, source: RowSource, ids: readonly string[]): string | undefined {
  const body: unknown = JSON.parse(text);
  const rows: unknown = source.items === undefined ? body : fieldOf(body, source.items);
  if (!Array.isArray(rows)) return undefined;
  const byId = new Map<string, unknown>();
  for (const row of rows as unknown[]) {
    const id = fieldOf(row, source.field);
    if (typeof id === 'string' && !byId.has(id)) byId.set(id, row);
  }
  if (!ids.every((id) => byId.has(id))) return undefined;
  return JSON.stringify(ids.map((id) => byId.get(id)));
}

/**
 * Per-gateway shared TTL cache of settled downstream GET bodies
 * (`downstreamCacheTtlMs`). WHY the coalescing key: an entry may only answer a
 * request that would have sent byte-for-byte the same GET, so one caller's
 * forwarded credential never answers another's. The one widening: a by-key
 * GET (`BY_KEY_ROUTES`) whose ids are all among a fresh entry's sent ids, the
 * rest of its key equal, is answered from that body filtered to its ids
 * (`covering`). The cross-route widening: a by-id GET whose ids
 * all have a row in a fresh `ROW_SOURCES` list body of the same scope is
 * answered from those rows (`rowsFrom`), so detail after the dashboard costs 0
 * calls; a served row is never older than the TTL of the body it came from.
 * WHY the raw text and not the
 * parsed value: every hit is parsed and contract-read afresh, so no two
 * requests ever share (and could mutate) one object. WHY a hard entry cap,
 * oldest first: distinct keys (per-tenant headers, cursors) must not grow the
 * process without bound. Failures are never stored. A declared write clears the
 * GET routes it can change (`WRITE_INVALIDATES`), and within a keyed route
 * only the bodies whose sent ids include the written key (`WRITE_KEYS`); any
 * other write clears it all.
 */
export class DownstreamCache {
  private readonly entries = new Map<string, CachedBody>();
  /** Bumped by an unscoped `clear`; any fill started before one is dropped (see `filler`). */
  private generation = 0;
  /** Bumped per route by a scoped `clear`; a fill of (or answering) a cleared route started before it is dropped. */
  private readonly routeGenerations = new Map<string, number>();
  /**
   * Misses being filled right now, so concurrent identical misses share one
   * GET even with `coalesceInFlight` off. WHY replaced (not emptied) by
   * `clear`: a fill sent before a write may carry pre-write data, so a GET
   * that starts after the write must never join it; the old registry lives on
   * only for the waiters it already has.
   */
  private fills = new InFlightCalls();

  constructor(private readonly ttlMs: number) {}

  /** The fresh body for `key`, if any; a stale entry is dropped on sight. */
  get(key: string): SharedBody | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (Date.now() <= entry.expires) return entry;
    this.entries.delete(key);
    return undefined;
  }

  /**
   * A fresh by-key body of the same scope whose sent ids include every id of
   * `read`, filtered to those ids; a stale covering entry met on the way is dropped.
   * WHY a scan and not an index: the map is capped at MAX_CACHED_BODIES and
   * this runs only on an exact-key miss of a by-key route, so a linear pass
   * stays far below one downstream round trip.
   */
  covering(read: KeyedRead): SharedBody | undefined {
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      const keyed = entry.keyed;
      if (keyed?.scope !== read.scope || !read.ids.every((id) => keyed.ids.has(id))) continue;
      if (now > entry.expires) {
        this.entries.delete(key);
        continue;
      }
      const text = filterRows(entry.text, read.field, new Set(read.ids));
      if (text !== undefined) return { status: entry.status, text };
    }
    return undefined;
  }

  /**
   * A by-id answer built from the rows of a fresh `ROW_SOURCES` list body of
   * the same scope that holds a row for every id of `read` (see `pickRows`);
   * a stale source met on the way is dropped. WHY consulted last: an exact or
   * same-route body is the backend's own by-id answer, a list row only an
   * equal-shaped stand-in. Same linear scan bound as `covering`, and each
   * entry costs one Set check against its fill-time `rowIds`: only a body
   * that covers every id of `read` is parsed.
   */
  rowsFrom(read: KeyedRead): SharedBody | undefined {
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      if (entry.rows?.scope !== read.scope) continue;
      if (now > entry.expires) {
        this.entries.delete(key);
        continue;
      }
      const rowIds = entry.rowIds;
      if (!rowIds || !read.ids.every((id) => rowIds.has(id))) continue;
      const text = pickRows(entry.text, entry.rows.source, read.ids);
      if (text !== undefined) return { status: entry.status, text };
    }
    return undefined;
  }

  /**
   * A one-shot store for `key`, taken when the GET is sent and called only
   * once its body has passed the contract read. WHY it captures the
   * generations: a GET in flight across a write may carry pre-write data, so
   * the body is not stored if meanwhile an unscoped clear happened or a scoped
   * one cleared its route (or, for a list GET, the route its rows answer).
   * WHY a fill of any other route is still stored: it trusts the same declared
   * `WRITE_INVALIDATES` table that already keeps that route's stored entries. `route` is
   * recorded so a scoped clear can find the entry, `keyed` (a by-key GET)
   * so a later subset read can be answered from it, and `rows` (a list GET)
   * so a later by-id read of its target can.
   */
  filler(key: string, route: string, keyed?: KeyedRead, rows?: ListRows): (body: SharedBody) => void {
    const generation = this.generation;
    const routeGen = this.routeGeneration(route, rows);
    const subset = keyed && { scope: keyed.scope, ids: new Set(keyed.ids) };
    return (body) => {
      if (generation !== this.generation || routeGen !== this.routeGeneration(route, rows)) return;
      // Re-inserted, so a refreshed key moves to the young end of the eviction order.
      this.entries.delete(key);
      if (this.entries.size >= MAX_CACHED_BODIES) {
        const oldest = this.entries.keys().next();
        if (!oldest.done) this.entries.delete(oldest.value);
      }
      this.entries.set(key, { status: body.status, text: body.text, expires: Date.now() + this.ttlMs, route, keyed: subset, rows, rowIds: rows && rowIdsOf(body.text, rows.source) });
    };
  }

  /** The scoped-clear count of `route` and of the route its rows answer, as one comparable key. */
  private routeGeneration(route: string, rows?: ListRows): string {
    return `${this.routeGenerations.get(route) ?? 0}:${rows ? (this.routeGenerations.get(rows.source.target) ?? 0) : 0}`;
  }

  /** The registry of this generation's in-flight fills (see `fills`). */
  inFlight(): InFlightCalls {
    return this.fills;
  }

  /**
   * Drops the entries read from `routes`, plus the list entries whose rows
   * answer one of `routes` (WHY: a source must never answer a route a write
   * cleared), or every entry when `routes` is undefined, and every in-flight fill: called when a write is sent and again
   * when it settles. An entry `keep` accepts survives a scoped clear, even as
   * a row source (see `keptByWrite`). WHY a scoped clear bumps only the
   * generations of `routes`: an in-flight fill of a route the write cannot
   * change carries no pre-write data, so it is stored (see `filler`). WHY the
   * new `fills` stays global even when scoped: a GET sent after any write
   * must never join a fill sent before it, whatever its route.
   */
  clear(routes?: readonly string[], keep?: (entry: CachedBody) => boolean): void {
    this.fills = new InFlightCalls();
    if (routes === undefined) {
      this.generation += 1;
      this.entries.clear();
      return;
    }
    for (const route of routes) this.routeGenerations.set(route, (this.routeGenerations.get(route) ?? 0) + 1);
    for (const [key, entry] of this.entries) {
      if (keep?.(entry)) continue;
      if (routes.includes(entry.route) || (entry.rows && routes.includes(entry.rows.source.target))) this.entries.delete(key);
    }
  }
}

/** How one unshared call is sent: GET without a body, or POST with a JSON one. */
interface Send {
  method: 'GET' | 'POST';
  body?: string;
}

const GET: Send = { method: 'GET' };

export class RestClient {
  readonly stats: RestClientStats = { total: 0, byPath: {} };
  /** Behind {@link settledMs}; private so only a settling sent call moves it. */
  private settledTotalMs = 0;
  /** Set by the first `post`; from then on this request's GETs are never coalesced nor cached. */
  private wrote = false;
  /** Per-request deadline in milliseconds for every downstream call. */
  readonly timeoutMs: number;
  /** Abort callbacks of calls (and shared-call waits) in flight under the edge signal; see `watchEdge`. */
  private readonly inFlight = new Set<(reason: unknown) => void>();
  private readonly onEdgeAbort = (): void => {
    for (const abort of this.inFlight) abort(this.signal?.reason);
  };

  /**
   * @param baseUrl One backend origin, or a split estate's {@link RestOrigins}
   *   (each route goes to its family's origin, else `fallback`).
   * @param maxCalls Hard ceiling on calls this client may *send* (undefined =
   *   unlimited). WHY on the client: it is already the per-request counter
   *   behind `extensions.downstreamCalls`, so the budget is enforced on the
   *   measured number whatever the query shape, batching mode or prefetch path.
   * @param headers Edge headers to send on every call (already allowlisted by
   *   the caller). WHY on the client: every downstream path -- batched, naive,
   *   list, prefetch, write -- funnels through `get` or `post`, so none can forget them, and the
   *   client is per request, so one caller's credential never reaches another's.
   * @param onCall Operator hook fired once per *sent* call after it settles
   *   (see {@link DownstreamCallEvent}), passed the same `durationMs` that
   *   {@link settledMs} adds. WHY here: `get`/`post` are the one place every
   *   counted call passes, so once every sent call has settled, events equal
   *   `stats.total` (a call still in flight when the response is sent -- an
   *   orphaned prefetch or an error-orphaned NAIVE sibling -- fires later).
   * @param signal The edge request's abort signal. WHY on the client: once the
   *   caller has hung up, every later `get` is refused unsent (like a budget
   *   refusal) and an in-flight fetch is cancelled, so a client that left stops
   *   costing the legacy backend calls -- whatever hop, loader or batch is next.
   * @param coalesce The gateway's in-flight registry (`coalesceInFlight`), or
   *   undefined. WHY optional here: the caller leaves it unset under NAIVE
   *   loaders, so the N+1 demonstration can never be hidden by sharing.
   * @param cache The gateway's shared TTL cache (`downstreamCacheTtlMs`), or
   *   undefined; left unset under NAIVE loaders for the same reason.
   */
  constructor(
    private readonly baseUrl: string | RestOrigins,
    timeoutMs?: number,
    private readonly maxCalls?: number,
    private readonly headers: Readonly<Record<string, string>> = {},
    private readonly onCall?: DownstreamCallHook,
    private readonly signal?: AbortSignal,
    private readonly coalesce?: InFlightCalls,
    private readonly cache?: DownstreamCache,
  ) {
    validateMaxDownstreamCalls(maxCalls);
    this.timeoutMs = timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Sum of this client's settled *sent* calls' `durationMs` (backend time, not
   * wall-clock). WHY here: every sent call settles in `sendCounted`/`sendShared`,
   * so `Server-Timing` reads exactly what the hook events carry, hook or not.
   */
  get settledMs(): number {
    return this.settledTotalMs;
  }

  /**
   * Adds one sent call's duration to {@link settledMs}, then reports it to the
   * operator's hook (if any). WHY one function: the header and the event must
   * be fed the same computed value, never two `performance.now()` reads.
   */
  private settle(route: string, status: number | null, started: number, verdict: Verdict): void {
    const durationMs = performance.now() - started;
    this.settledTotalMs += durationMs;
    if (this.onCall) emit(this.onCall, { route, status, durationMs, ...verdict });
  }

  /**
   * Refuses a call once the edge client has gone. Runs before `track`, like
   * the budget check, so a call never sent is never counted nor reported.
   */
  private checkClientPresent(path: string): void {
    if (this.signal?.aborted) throw clientClosed(path);
  }

  /**
   * Refuses a call once the budget is spent. Runs before `track`, so a refused
   * call is never counted: `stats.total` only ever reports calls actually sent.
   */
  private checkBudget(): void {
    if (this.maxCalls === undefined || this.stats.total < this.maxCalls) return;
    throw new GraphQLError(
      `Downstream call budget of ${this.maxCalls} exceeded; call refused`,
      { extensions: { code: 'DOWNSTREAM_BUDGET_EXCEEDED', budget: this.maxCalls } },
    );
  }

  /**
   * Registers `onAbort` to run if the edge client leaves; returns its release.
   * WHY one edge listener per client, fanned out, and not one per call: Node's
   * EventTarget prints a `MaxListenersExceededWarning` ("possible memory
   * leak") at 11 listeners on one signal, and a single request easily has more
   * calls in flight (12 aliased roots batched, ~15 concurrent
   * `/reviews/by-book` under NAIVE). The listener is attached while any call
   * is in flight and detached when the last settles, so the caller's signal is
   * left as it was found -- we never `setMaxListeners` on an object the
   * embedder owns.
   */
  private watchEdge(edge: AbortSignal, onAbort: (reason: unknown) => void): () => void {
    if (this.inFlight.size === 0) edge.addEventListener('abort', this.onEdgeAbort, { once: true });
    this.inFlight.add(onAbort);
    return () => {
      if (this.inFlight.delete(onAbort) && this.inFlight.size === 0) {
        edge.removeEventListener('abort', this.onEdgeAbort);
      }
    };
  }

  /** The signal for one unshared call under this client: its deadline plus the edge abort. */
  private callSignal(): CallSignal {
    const edge = this.signal;
    if (!edge) return { signal: AbortSignal.timeout(this.timeoutMs), abort: () => undefined, release: () => undefined };
    const call = deadlineSignal(this.timeoutMs);
    if (edge.aborted) call.abort(edge.reason);
    const unwatch = this.watchEdge(edge, call.abort);
    return {
      ...call,
      release: () => {
        call.release();
        unwatch();
      },
    };
  }

  private track(path: string): void {
    this.stats.total += 1;
    this.stats.byPath[path] = (this.stats.byPath[path] ?? 0) + 1;
  }

  /**
   * Sends one counted GET. `read` checks the parsed body against the contract
   * and returns it typed. WHY the reader is passed in rather than cast after:
   * a cast is where a contract-breaking body used to slip through unchecked.
   * Without a reader the parsed JSON is returned as `unknown`.
   */
  get(path: string, params?: QueryParams): Promise<unknown>;
  get<T>(path: string, params: QueryParams | undefined, read: (body: unknown) => T): Promise<T>;
  async get<T>(path: string, params?: QueryParams, read?: (body: unknown) => T): Promise<T | unknown> {
    this.checkClientPresent(path);
    const reader = read ?? parsedJson;
    // Without `coalesceInFlight`, a TTL miss still single-flights through the
    // cache's own per-generation registry, so a cold or expiry burst sends once.
    const registry = this.coalesce ?? this.cache?.inFlight();
    // After this request wrote, its reads are never answered by a GET another
    // request started (or a body stored) before the write landed (read-your-write).
    if (!registry || this.wrote) {
      return this.sendCounted(path, () => this.buildUrl(path, params), GET, reader);
    }
    const url = this.buildUrl(path, params);
    const key = this.coalesceKey(url);
    const keyed = this.cache && this.keyedRead(path, params);
    // A hit (exact, a subset of a cached by-key body, or rows of a cached
    // list body) or a join sends nothing, so it is neither budget-checked,
    // counted nor reported.
    const hit = this.cache?.get(key) ?? (keyed && (this.cache?.covering(keyed) ?? this.cache?.rowsFrom(keyed)));
    if (hit) return readBody(path, hit.status, hit.text, reader);
    const joined = registry.join(key);
    if (joined) return this.wait(joined, path, joined.result.then((body) => readBody(path, body.status, body.text, reader)));
    const fill = this.cache?.filler(key, path, keyed, this.cache && this.listRows(path));
    this.checkBudget();
    this.track(path);
    return this.sendShared(registry, key, url, path, reader, fill);
  }

  /**
   * Sends one counted POST of `body` as JSON. WHY it shares `sendCounted`
   * with `get`: a write must be budgeted, counted, header-forwarded,
   * hook-reported and edge-cancelled exactly like a read. WHY it is never
   * shared through the in-flight registry: a POST is not idempotent, so two
   * identical writes are two writes, and sharing one would silently drop the
   * other.
   */
  async post<T>(path: string, body: unknown, read: (body: unknown) => T): Promise<T> {
    this.checkClientPresent(path);
    this.wrote = true;
    const init: Send = { method: 'POST', body: JSON.stringify(body) };
    // Invalidated on send and again on settle, whatever the outcome: a GET
    // that raced the write may have stored (or be about to store) pre-write data.
    this.invalidateReads(path, body);
    try {
      return await this.sendCounted(path, () => joinBaseUrl(this.baseUrl, path), init, read);
    } finally {
      this.invalidateReads(path, body);
    }
  }

  /**
   * Clears the cached bodies the write to `route` can change (all of them for
   * an undeclared route, see `WRITE_INVALIDATES`) and cuts new joins to the
   * gateway's in-flight GETs. WHY both: with `coalesceInFlight` on, `get`
   * joins through the gateway registry rather than the cache's own fills, so
   * clearing the cache alone would let any later read (from any request) join
   * a pre-write GET. WHY the registry reset stays global: like the cache's
   * fills, an in-flight GET's route is not worth the risk of a stale join.
   */
  private invalidateReads(route: string, body: unknown): void {
    this.cache?.clear(Object.hasOwn(WRITE_INVALIDATES, route) ? WRITE_INVALIDATES[route] : undefined, keptByWrite(route, body));
    this.coalesce?.reset();
  }

  /**
   * Budget-checks, counts and sends one unshared call, timing it and firing
   * the hook once it settles. `url` is a thunk so an invalid base still fails AFTER
   * `track`, as a counted, reported call.
   */
  private async sendCounted<T>(
    path: string,
    url: () => URL,
    init: Send,
    read: (body: unknown) => T,
  ): Promise<T> {
    this.checkBudget();
    this.track(path);
    const started = performance.now();
    let status: number | null = null;
    let verdict = OK;
    try {
      return await this.send(path, url, init, read, (arrived) => (status = arrived));
    } catch (err: unknown) {
      verdict = classify(err);
      throw err;
    } finally {
      this.settle(path, status, started, verdict);
    }
  }

  /** The full downstream URL: base path prefix, route, then the defined params. */
  private buildUrl(path: string, params: QueryParams | undefined): URL {
    const url = joinBaseUrl(this.baseUrl, path);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value === undefined) continue;
        url.searchParams.set(key, Array.isArray(value) ? value.join(',') : String(value));
      }
    }
    return url;
  }

  /**
   * The {@link KeyedRead} of a GET to a `BY_KEY_ROUTES` route sent with an id
   * list, else undefined (any other route, or the param given as a plain
   * string), so only declared by-key reads ever take a subset answer.
   */
  private keyedRead(path: string, params: QueryParams | undefined): KeyedRead | undefined {
    const route = Object.hasOwn(BY_KEY_ROUTES, path) ? BY_KEY_ROUTES[path] : undefined;
    const ids = route && params?.[route.param];
    if (!route || !Array.isArray(ids)) return undefined;
    const scope = this.coalesceKey(this.buildUrl(path, { ...params, [route.param]: undefined }));
    return { scope, ids, field: route.field };
  }

  /**
   * The {@link ListRows} of a GET to a `ROW_SOURCES` list route, else
   * undefined. WHY the target's param-less URL as scope: it is exactly the
   * scope `keyedRead` gives a by-id read of the target through this client.
   */
  private listRows(path: string): ListRows | undefined {
    const source = Object.hasOwn(ROW_SOURCES, path) ? ROW_SOURCES[path] : undefined;
    if (!source) return undefined;
    return { scope: this.coalesceKey(this.buildUrl(source.target, undefined)), source };
  }

  /**
   * Method, full URL and the forwarded header values, sorted by name. WHY
   * JSON: header values may contain any separator, so plain joining could
   * make two different requests collide on one key.
   */
  private coalesceKey(url: URL): string {
    const headers = Object.entries(this.headers).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return JSON.stringify(['GET', url.href, headers]);
  }

  /**
   * Sends one counted GET that concurrent identical GETs may join; only the
   * sender's client times it (a joiner sent nothing). It settles when the
   * shared fetch does, not when this request stops waiting: the call was sent
   * either way, and if another waiter is still served, the event reports that
   * outcome (an `ok` stays `ok` after this caller left).
   */
  private sendShared<T>(
    registry: InFlightCalls,
    key: string,
    url: URL,
    path: string,
    read: (body: unknown) => T,
    fill?: (body: SharedBody) => void,
  ): Promise<T> {
    const started = performance.now();
    const call = registry.start(key, this.timeoutMs, (signal, abandoned, onStatus) =>
      this.fetchText(url, path, signal, abandoned, onStatus),
    );
    // Only the sender fills, so a coalesced miss is stored once, joiners or not.
    const parsed = call.result.then((body) => {
      const value = readBody(path, body.status, body.text, read);
      fill?.(body);
      return value;
    });
    parsed.then(
      () => this.settle(path, call.status, started, OK),
      (err: unknown) => this.settle(path, call.status, started, classify(err)),
    );
    return this.wait(call, path, parsed);
  }

  /**
   * Waits for a shared call's `outcome` unless this request's edge client
   * leaves first: then only this waiter rejects, as `CLIENT_CLOSED_REQUEST`,
   * and the shared fetch is cancelled only if it was the last one waiting.
   */
  private wait<T>(call: SharedCall, path: string, outcome: Promise<T>): Promise<T> {
    const edge = this.signal;
    if (!edge) return outcome;
    return new Promise<T>((resolve, reject) => {
      const unwatch = this.watchEdge(edge, () => {
        unwatch();
        call.leave();
        reject(clientClosed(path));
      });
      outcome.then(resolve, reject).finally(unwatch);
    });
  }

  /**
   * The uncounted transport for one unshared call: build the URL, fetch the
   * text, then contract-check it. WHY the URL is built here, after `track`:
   * an invalid base must keep failing as a counted, reported call.
   */
  private async send<T>(
    path: string,
    url: () => URL,
    init: Send,
    read: (body: unknown) => T,
    onStatus?: (status: number) => void,
  ): Promise<T> {
    const target = url();
    const { signal, release } = this.callSignal();
    try {
      const body = await this.fetchText(target, path, signal, this.signal, onStatus, init);
      return readBody(path, body.status, body.text, read);
    } finally {
      release();
    }
  }

  /**
   * Fetch, check status, read the body as text. `cancelled` is the signal
   * whose abort means "the client left" (the edge, or a shared call's last
   * waiter leaving), so that rejection is typed `CLIENT_CLOSED_REQUEST`.
   * `onStatus` reports the HTTP status as soon as headers arrive, so a
   * failure while reading the body still knows it.
   */
  private async fetchText(
    url: URL,
    path: string,
    signal: AbortSignal,
    cancelled: AbortSignal | undefined,
    onStatus?: (status: number) => void,
    init: Send = GET,
  ): Promise<SharedBody> {
    let res: Response;
    try {
      res = await fetch(url, { ...this.request(init), signal });
    } catch (err: unknown) {
      throw fetchFailure(path, this.timeoutMs, err, cancelled);
    }
    onStatus?.(res.status);

    if (!res.ok) throw new DownstreamHttpError(path, res, redirectTarget(res, url));
    return { status: res.status, text: await bodyText(path, this.timeoutMs, res, cancelled) };
  }

  /**
   * Method, headers and body for `fetch`. A JSON body's `content-type` is set
   * last so an allowlisted edge `content-type` can never mislabel it.
   * WHY `redirect: 'manual'`: fetch follows 3xx by default, which would send
   * forwarded credential headers and a write body to whatever host `Location`
   * names and serve its bytes as contract data. Manual mode hands back the
   * 3xx itself (`ok === false`), so it fails as `DOWNSTREAM_ERROR` and the
   * configured base URL stays the only host the gateway talks to.
   */
  private request(init: Send): RequestInit {
    if (init.body === undefined) return { method: init.method, headers: this.headers, redirect: 'manual' };
    return {
      method: init.method,
      headers: { ...this.headers, 'content-type': 'application/json' },
      body: init.body,
      redirect: 'manual',
    };
  }

  /** Zeros the call counters and {@link settledMs} together. */
  resetStats(): void {
    this.stats.total = 0;
    this.stats.byPath = {};
    this.settledTotalMs = 0;
  }
}
