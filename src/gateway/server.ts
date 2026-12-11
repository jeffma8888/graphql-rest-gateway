import type { RequestListener } from 'node:http';
import { createYoga, isAsyncIterable, type YogaServerInstance, type Plugin } from 'graphql-yoga';
import { getOperationAST, validate, GraphQLError, type DocumentNode, type ExecutionResult } from 'graphql';
import { schema } from './schema.js';
import { createContext, parseAuth, verifyAuth, type AuthContext, type Authenticate, type GatewayContext } from './context.js';
import {
  RestClient,
  InFlightCalls,
  DownstreamCache,
  validateForwardHeaders,
  validateMaxDownstreamCalls,
  type DownstreamCallHook,
  REST_FAMILIES,
  type RestBaseUrls,
  type RestFamily,
} from './datasources/rest-client.js';
import { AuthorDataSource, BookDataSource, ReviewDataSource } from './datasources/index.js';
import type { LoaderOptions } from './loaders.js';
import { createDrainAwareListener } from '../http-adapter.js';
import { depthLimit } from './security/depth-limit.js';
import {
  complexityLimit,
  complexityError,
  measureOperation,
  variableResolver,
} from './security/complexity.js';
import { buildFragmentMap } from './security/validation-cache.js';
import { parseWithTokenLimit } from './security/token-limit.js';
import { mergedSelectionErrors } from './security/merged-selections.js';
import { validateGatewayOptions } from './options.js';
import { deferAcceptPlugin } from './defer.js';
import { compressionPlugin } from './compression.js';
import { serverTimingPlugin, type DownstreamTotals } from './server-timing.js';
import { DEFAULT_MAX_REQUEST_BYTES, admitRequestBody, requestTooLarge } from './request-size.js';
import { RateLimiter, rateLimitPlugin, type RateLimitOptions } from './rate-limit.js';

/**
 * Options for `createGateway`. Read once by `createGateway`; changing this
 * object afterwards has no effect on that gateway.
 */
export interface GatewayOptions {
  /**
   * Base URL of the downstream REST backend; required (env `REST_BASE_URL`).
   * An absolute http(s) URL, else `TypeError`; credentials in it are refused.
   * A path prefix such as `/api/v1` is kept, so every route is resolved under
   * it, and a query string or fragment is ignored here (the `REST_BASE_URL`
   * env path refuses one instead). WHY keep the prefix: legacy REST is
   * usually mounted under a versioned path, not at the origin root.
   */
  restBaseUrl: string;
  /**
   * Largest query nesting depth admitted (default 10; env `MAX_DEPTH`). A
   * deeper document is refused before execution, at 0 downstream calls. WHY:
   * each nesting level can add a downstream wave, so depth bounds latency.
   * A positive integer, else `RangeError`.
   */
  maxDepth?: number;
  /**
   * Largest query cost admitted, field count times list fan-out (default
   * 1000; env `MAX_COMPLEXITY`). A costlier document is refused before
   * execution, at 0 downstream calls. WHY: a shallow query can still fan out
   * into many REST calls, which depth alone does not bound. A positive
   * integer, else `RangeError`.
   */
  maxComplexity?: number;
  /**
   * Library-only DataLoader mode, a `batch` and a `cache` boolean (default
   * `BATCHED`). Pass `NAIVE` (both frozen, importable from the package entry)
   * to see the unbatched N+1 cost. `cache: false` (`NAIVE` included) also turns off
   * `downstreamCacheTtlMs`, `coalesceInFlight` and list-page dedupe, so an
   * uncached run shows every call it makes. WHY expose it: `NAIVE` is the
   * measurable N+1 baseline that the batched default is compared against.
   * Anything else is a `TypeError`.
   */
  loaderOptions?: LoaderOptions;
  /** Downstream REST call timeout in ms. Finite default (30s) when omitted. */
  downstreamTimeoutMs?: number;
  /**
   * Per-request ceiling on downstream REST calls actually sent. A call past it
   * is refused before it leaves the gateway (`DOWNSTREAM_BUDGET_EXCEEDED`).
   * Unlimited when omitted.
   */
  maxDownstreamCalls?: number;
  /**
   * Edge request headers (case-insensitive names) copied onto every downstream
   * REST call of the same request, e.g. `['authorization', 'x-request-id']`.
   * Opt-in allowlist: nothing is forwarded when omitted, and a header the
   * caller did not send is not sent. Invalid or hop-by-hop names throw.
   */
  forwardHeaders?: readonly string[];
  /**
   * Opt-in GraphQL-over-HTTP request batching: a POST whose JSON body is an
   * array of up to this many operations is served as one batch, and every
   * operation in it shares one request-scoped `RestClient`, loader set and
   * `maxDownstreamCalls` budget. Batching is off (400) when omitted.
   */
  maxBatchSize?: number;
  /**
   * Library-only operator hook called once for every downstream REST call
   * this gateway sends, after it settles, with its route template, HTTP
   * status, duration, outcome and error code (see `DownstreamCallEvent`).
   * WHY a hook and not a response field: per-route data is backend topology,
   * which clients must not see.
   * Never awaited; a throw or rejection is swallowed, so it cannot change a
   * response. Budget-refused calls, calls refused after the edge client
   * disconnected, and the `/readyz` probe fire nothing; a call cancelled in
   * flight by that disconnect fires `outcome: 'aborted'`. An orphaned
   * lookahead prefetch can fire after its response was sent.
   */
  onDownstreamCall?: DownstreamCallHook;
  /**
   * Path at which GraphQL GET, POST, SSE and GraphiQL are served (default
   * `/graphql`). WHY: a host that mounts the gateway under a prefix such as
   * Fastify's `{ prefix: '/api' }` forwards the full `/api/graphql` URL, which
   * the default endpoint matches only for POST. `/healthz` and `/readyz`
   * stay at the root. An absolute path, no trailing slash, else `TypeError`.
   */
  graphqlEndpoint?: string;
  /**
   * Smallest identity body, in bytes, of a non-streaming GraphQL JSON response
   * that is gzip/deflate-compressed when the client's `accept-encoding` allows
   * it (default 1024; `0` = always; `false` = off). WHY a threshold: below
   * about 1 KB the coding overhead outweighs the saving. `@defer` multipart
   * and SSE are never compressed: a compressor would buffer every part.
   */
  compressMinBytes?: number | false;
  /**
   * Opt-in (default `false`): while a downstream GET is in flight, an
   * identical one (same URL and query string, same forwarded header values)
   * from any concurrent request on this gateway waits for it instead of
   * sending its own. WHY: DataLoader dedupes only within one request, so a
   * burst of identical dashboard queries otherwise pays the backend once per
   * request. Nothing is cached: the entry goes when the call settles. The
   * sender counts, budgets and reports the call; a joined call counts 0 in
   * `downstreamCalls`. Every write this gateway sends, whatever its outcome,
   * cuts new joins: a GET started after it never joins one sent before it,
   * so a client's read after its own write sees that write. No effect when
   * `loaderOptions` has `cache: false` (NAIVE included), so an uncached run
   * shows every call it makes.
   */
  coalesceInFlight?: boolean;
  /**
   * Opt-in (default off): for this many ms after a downstream GET succeeds,
   * an identical GET (same URL and query string, same forwarded header values)
   * from any request on this gateway is answered from a shared cache instead
   * of the backend. WHY: polling dashboards and BFFs otherwise pay the full
   * waterfall on every repeat read. The trade-off is staleness: a change made
   * on the backend by anyone but this gateway shows up only once the TTL
   * expires. Only contract-valid 2xx bodies are kept, at most 1000 entries
   * (oldest evicted first). A sent `addReview` (`POST /reviews`) clears only
   * the cached `/reviews/by-book` bodies whose sent book ids include the
   * written `bookId` and every cached `/reviews/by-ids` body (other books'
   * review lists stay warm); a write that clears a by-id route also drops the
   * list bodies that could answer it, those kept review lists aside; any other
   * write clears it all. A hit counts 0 in `downstreamCalls`, uses no
   * `maxDownstreamCalls` unit and fires no `onDownstreamCall`. Never used by `/readyz`, nor when
   * `loaderOptions` has `cache: false` (NAIVE included), so an uncached run
   * shows every call it makes: `{ batch: true, cache: false }` repeats at full
   * cost while `{ batch: false, cache: true }` repeats at 0.
   * A by-key GET (`/authors/by-ids`, `/books/by-ids`, `/books/by-author`,
   * `/reviews/by-book`, `/reviews/by-ids`) whose ids are a subset of the ids one fresh cached GET
   * of the same route, origin and forwarded headers sent is a hit too,
   * answered from that body filtered to its ids; a partial overlap is sent
   * unchanged. Cross-route rows: an `/authors/by-ids`, `/books/by-ids` or
   * `/reviews/by-ids` GET whose every id has a row in a fresh cached `/authors`
   * page, `/books/by-author` or `/reviews/by-book` body (respectively) of the
   * same origin and forwarded headers is a hit
   * too, answered from those rows (list and by-id rows are assumed to share a
   * shape, and a served row is as old as its list body). Concurrent identical misses share one in-flight GET even with
   * `coalesceInFlight` off (the sender counts it, joiners count 0), and a GET
   * started after a write never joins a fill sent before it, so a cold or
   * expiring burst sends once.
   */
  downstreamCacheTtlMs?: number;
  /**
   * Opt-in (default `false`): every non-streamed GraphQL JSON reply carries
   * `server-timing: downstream;dur=<ms>;desc="<N> calls"`, the request's
   * downstream REST cost, for devtools, RUM/APM agents and CDN logs. `N` is
   * `extensions.downstreamCalls.total` (batch-wide for a batched POST); `dur`
   * is the SUM of the settled calls' `durationMs`, not wall-clock. WHY opt-in
   * and aggregate only: timing is a latency side channel to every client, and
   * per-route data is backend topology. Never on `@defer`/SSE streams, whose
   * headers leave before the count is final.
   */
  serverTiming?: boolean;
  /**
   * Largest request body, in bytes, that `fetch`/`nodeListener` will read
   * (default 1048576 = 1 MiB; `false` = off). A body over it is refused with
   * HTTP 413 `REQUEST_TOO_LARGE` and `connection: close`, before it is parsed
   * and at 0 downstream calls; a declared `content-length` over it is refused
   * without reading. WHY default-on: the token and depth/complexity limits
   * run only after a full buffer and `JSON.parse`, so without it one
   * anonymous oversized POST costs memory in proportion to its size. Counted
   * per HTTP request (a whole batch), on wire bytes. `yoga` mounted directly
   * bypasses it, as it bypasses the drain.
   */
  maxRequestBytes?: number | false;
  /**
   * Library-only edge verifier, called at most once per GraphQL edge HTTP
   * request (a batch shares one call; a request refused at parse or
   * validation never calls it, unless `rateLimit` is set, which calls it
   * exactly once per request, before parse) with that `Request`, in place
   * of the stub `Bearer user:<id>:<scopes>` parser. Its `AuthContext` drives
   * the shipped `UNAUTHENTICATED`, `@requiresScope` and `pii` gates; `null`
   * means anonymous. A Promise or thenable verdict is awaited before any
   * resolver runs or any downstream call is sent, and the limiter and the
   * context share that one verdict. It FAILS CLOSED: a throw or rejection
   * (its message never reaches a response) or a malformed result is treated
   * as anonymous. The gateway imposes no verifier timeout: one that never
   * settles holds its request open, so bound it inside the verifier (e.g.
   * `AbortSignal.timeout`). Never called for `/healthz`, `/readyz` or a 413.
   */
  authenticate?: Authenticate;
  /**
   * Split REST estate: a separate origin per resource family, the first path
   * segment of the downstream route (`authors`, `books`, `reviews`), e.g. a
   * `reviews` origin for a separate reviews service. Env
   * `REST_BASE_URL_AUTHORS`, `REST_BASE_URL_BOOKS` and `REST_BASE_URL_REVIEWS`
   * set it from `npm start`. An unset family uses `restBaseUrl`. WHY: legacy
   * REST is rarely one service, and a reverse proxy in front would put a
   * second hop behind this edge. Each URL follows `restBaseUrl`'s rules (path
   * prefix kept); `forwardHeaders` go to every origin, and `/readyz` probes
   * every distinct origin once, concurrently: `authors` with its first page, `books` with
   * `/books/by-ids?ids=__readyz__`, `reviews` with
   * `/reviews/by-book?bookIds=__readyz__` (the first family in that order
   * names a shared origin). A split estate's 503 adds `family`, the first
   * failing family in the order `authors`, `books`, `reviews`.
   */
  restBaseUrls?: RestBaseUrls;
  /**
   * Library-only, opt-in (default unset = no limit): a fixed window of at most
   * `max` GraphQL edge HTTP requests per caller per `windowMs` ms. WHY:
   * `maxDownstreamCalls` and `maxBatchSize` cap one request, but nothing else
   * stops one caller turning a request flood into backend load. The caller is
   * the verified `userId` (`authenticate`, else the stub bearer parser); every
   * anonymous caller shares ONE bucket. With only the stub parser the key is
   * client-chosen, so the limit is advisory; set `authenticate` to enforce it. One request = 1 unit whatever its
   * outcome or op count (a batch, or a parse/validation refusal, is 1 unit).
   * Over the limit: HTTP 429 `RATE_LIMITED` with `retry-after` (seconds,
   * rounded up) and `extensions.retryAfterMs`, before parse, at 0 downstream
   * calls; a 429-refused request spends no unit. `/healthz`, `/readyz`, a 413 and
   * a draining 503 never count. At most 1000 callers are tracked (oldest
   * window evicted first), per gateway and per process: N replicas allow
   * N × `max`. Both fields are positive integers, `windowMs` <= 2147483647.
   */
  rateLimit?: RateLimitOptions;
}

type YogaInstance = YogaServerInstance<Record<string, never>, GatewayContext>;

export interface GatewayServer {
  /**
   * The underlying GraphQL Yoga instance, for hosts that need its plugin or
   * router surface. Mounting it directly bypasses `maxRequestBytes` and the
   * drain, so prefer `fetch` or `nodeListener` for serving.
   */
  yoga: YogaInstance;
  /**
   * WHATWG `fetch` handler serving GraphQL, `/healthz` and `/readyz`; it
   * enforces `maxRequestBytes`. After `close()` every call answers 503 at once,
   * and `close()` waits for the calls already in flight.
   */
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  /**
   * Drain-aware listener for `http.createServer`: every request goes through
   * `fetch`, so after `close()` it answers 503, and every response then carries
   * `connection: close`. WHY not mount `yoga` directly: that bypasses `fetch`,
   * so it keeps serving after `close()` and `close()` cannot wait for it.
   * The same function on every read, so it can be passed and compared freely.
   */
  nodeListener: RequestListener;
  /**
   * Starts draining: new requests get 503, and the promise resolves once the
   * in-flight `fetch` calls and `nodeListener` writes settle, or after a 5 s
   * cap. Safe to call twice (SIGINT then SIGTERM): a later call shares the
   * pending drain. It does not close an `http.Server`; the host does that.
   * A request whose context is built after it resolves (an async verdict
   * that settled past the cap) sends no downstream call.
   */
  close(): Promise<void>;
}

const DRAIN_TIMEOUT_MS = 5000;

/** Same rule as the other numeric limits: a positive safe integer, or omitted. */
function validateMaxBatchSize(value: number | undefined): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`maxBatchSize must be a positive integer, got ${String(value)}`);
  }
}

/**
 * Edge admission control, cheapest check first. WHY this order: the token
 * cap bounds the document at parse time, then the gateway's own linear
 * depth/complexity rules run on their own, then (only when they pass) the
 * linear merged-selection cap, and only a document within all of those
 * reaches graphql-js's specified rules (some of which are quadratic in
 * repeated fields, which is what the merged-selection cap bounds).
 * A limit rejection is returned alone, so a hostile document never pays for,
 * or reports, spec-rule validation. The static cost rule skips
 * variable-dependent and multi-operation documents; `queryComplexityPlugin`
 * enforces those at execute time for the operation actually run.
 */
function securityPlugin(maxDepth: number, maxComplexity: number): Plugin {
  // Per gateway (its limits are fixed) and per parsed document: Yoga's parse
  // cache hands repeat queries the same DocumentNode, so the walk runs once.
  // Keyed on the document only because the schema is fixed per gateway; a
  // future schema swap (setSchema) would need the schema in the key too.
  const limitErrors = new WeakMap<DocumentNode, readonly GraphQLError[]>();
  return {
    onParse({ setParseFn }) {
      setParseFn(parseWithTokenLimit);
    },
    onValidate({ params, setResult }) {
      let errors = limitErrors.get(params.documentAST);
      if (!errors) {
        errors = validate(params.schema, params.documentAST, [
          depthLimit(maxDepth),
          complexityLimit(maxComplexity),
        ]);
        if (errors.length === 0) errors = mergedSelectionErrors(params.documentAST);
        limitErrors.set(params.documentAST, errors);
      }
      if (errors.length > 0) setResult(errors);
    },
  };
}

function healthzPlugin(): Plugin {
  return {
    onRequest({ request, endResponse, fetchAPI }) {
      if (new URL(request.url).pathname === '/healthz') {
        endResponse(
          new fetchAPI.Response(JSON.stringify({ status: 'ok' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
    },
  };
}

/** A readiness verdict: the HTTP status and JSON body every waiting probe gets. */
interface Readiness {
  status: 200 | 503;
  body: { status: 'ready' } | { status: 'unready'; code: string; family?: RestFamily };
}

/** One readiness probe: a distinct origin and the family whose route probes it. */
interface ReadinessProbe {
  family: RestFamily;
  origin: string;
}

/** An id no backend holds, so a by-key probe reads one empty row array. */
const READYZ_SENTINEL = '__readyz__';

/**
 * Each family's cheapest read, through the same data source (and so the same
 * contract reader) the resolvers use. WHY by-key routes with a sentinel for
 * books and reviews: those families have no list route, and an unknown id
 * answers `[]`, which proves the route and its contract without loading data.
 */
const PROBE_READS: Readonly<Record<RestFamily, (client: RestClient) => Promise<unknown>>> = {
  authors: (client) => new AuthorDataSource(client).listAuthors(0, 1),
  books: (client) => new BookDataSource(client).booksByIds([READYZ_SENTINEL]),
  reviews: (client) => new ReviewDataSource(client).reviewsByBookIds([READYZ_SENTINEL]),
};

/**
 * One probe per distinct effective origin (exact-string compare), named after
 * the first family in `REST_FAMILIES` order that routes to it. WHY distinct
 * origins, not families: readiness means "can reach every backend it routes
 * to", and a single-origin gateway must keep its one `/authors` page probe.
 */
function readinessPlan(restBaseUrl: string, restBaseUrls: RestBaseUrls | undefined): ReadinessProbe[] {
  const plan: ReadinessProbe[] = [];
  for (const family of REST_FAMILIES) {
    const origin = restBaseUrls?.[family] ?? restBaseUrl;
    if (!plan.some((probe) => probe.origin === origin)) plan.push({ family, origin });
  }
  return plan;
}

/**
 * Runs one probe and returns its failure, or undefined when ready. WHY a
 * fresh client per probe, with no forwarded headers and no budget: the probe
 * belongs to no caller, so it must never carry one caller's credential or
 * spend one caller's budget, and nothing from an earlier check (a counter, a
 * result) may leak into the next. The code is the typed downstream error's
 * own `extensions.code`, so the probe and GraphQL clients name the same
 * failure the same way.
 */
async function probeFailure(
  probe: ReadinessProbe,
  timeoutMs: number | undefined,
): Promise<{ family: RestFamily; code: string } | undefined> {
  try {
    await PROBE_READS[probe.family](new RestClient(probe.origin, timeoutMs));
    return undefined;
  } catch (err: unknown) {
    const code = err instanceof GraphQLError ? err.extensions.code : undefined;
    return { family: probe.family, code: typeof code === 'string' ? code : 'DOWNSTREAM_UNREACHABLE' };
  }
}

/**
 * Probes every origin concurrently and waits for all of them (never short-
 * circuits), so the verdict is the first failure in plan order whatever
 * order the probes settle in. `family` appears only on a split estate, so a
 * single-origin body stays exactly `{status, code}`.
 */
async function checkReadiness(plan: readonly ReadinessProbe[], timeoutMs: number | undefined): Promise<Readiness> {
  const failures = await Promise.all(plan.map((probe) => probeFailure(probe, timeoutMs)));
  const failure = failures.find((f) => f !== undefined);
  if (!failure) return { status: 200, body: { status: 'ready' } };
  const { code, family } = failure;
  return { status: 503, body: plan.length > 1 ? { status: 'unready', code, family } : { status: 'unready', code } };
}

/**
 * `/readyz`: readiness for a load balancer, next to `/healthz`'s liveness.
 * WHY concurrent probes share one in-flight check: a fleet of LB probes must
 * not multiply into downstream load. WHY it is cleared on settle and never
 * cached: a cached verdict would keep routing to a backend that just died,
 * or keep refusing one that just recovered.
 */
function readyzPlugin(plan: readonly ReadinessProbe[], timeoutMs: number | undefined): Plugin {
  let inFlight: Promise<Readiness> | null = null;
  const check = (): Promise<Readiness> => {
    inFlight ??= checkReadiness(plan, timeoutMs).finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
  return {
    async onRequest({ request, endResponse, fetchAPI }) {
      if (new URL(request.url).pathname !== '/readyz') return;
      const { status, body } = await check();
      endResponse(
        new fetchAPI.Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
      );
    },
  };
}

/**
 * Reports `extensions.queryComplexity` and enforces `maxComplexity` for
 * variable-dependent operations and multi-operation documents. WHY here:
 * validation rules never see variable values, so `authors(first: $n)` is only
 * knowable at execute time, and only execute knows which operation of several
 * runs (an expensive sibling must not refuse a cheap operation).
 * Rejecting via `setResultAndStopExecution` happens before any resolver (zero
 * downstream calls) and, because this plugin precedes `downstreamCallsPlugin`,
 * the rejection carries no extensions -- the same shape as a validation
 * rejection. The variable-resolved cost is per request and never cached.
 */
function queryComplexityPlugin(maxComplexity: number, defaultListSize: number): Plugin {
  return {
    onExecute({ args, setResultAndStopExecution }) {
      const doc = args.document;
      const gqlSchema = args.schema;
      // The operation actually being executed, not merely the first in the document.
      const op = getOperationAST(doc, args.operationName);
      if (!op) return;
      const { cost, depth } = measureOperation(
        gqlSchema,
        op,
        buildFragmentMap(doc),
        defaultListSize,
        variableResolver(op, args.variableValues),
      );
      if (cost > maxComplexity) {
        setResultAndStopExecution({ errors: [complexityError(cost, maxComplexity, op)] });
        return;
      }

      const extensions = { queryComplexity: { cost, depth } };
      return {
        onExecuteDone({ result, setResult }) {
          if (!isAsyncIterable(result)) {
            setResult(withExtensions(result, extensions));
            return;
          }
          // A streamed (@defer) reply: the estimate is known up front, so it
          // rides on the first payload, where a client reads it before any
          // deferred part arrives.
          let first = true;
          return {
            onNext({ result: payload, setResult: setPayload }) {
              if (first) setPayload(withExtensions(payload, extensions));
              first = false;
            },
          };
        },
      };
    },
  };
}

/**
 * Copies one result (or one streamed payload) with `extra` merged into its
 * `extensions`. WHY one helper for both shapes: a plain reply and a @defer
 * payload must carry the extension keys in the same order and form.
 */
function withExtensions(result: ExecutionResult, extra: Record<string, unknown>): ExecutionResult {
  return { ...result, extensions: { ...result.extensions, ...extra } };
}

/**
 * Picks the allowlisted headers off one edge request. WHY per request and
 * only present ones: values belong to that caller alone, and an absent header
 * must stay absent downstream rather than become an empty credential.
 */
function pickHeaders(headers: Headers, names: readonly string[]): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const name of names) {
    const value = headers.get(name);
    if (value !== null) picked[name] = value;
  }
  return picked;
}

/**
 * Injects `extensions.downstreamCalls.total`: the measured number of REST calls
 * this request sent (incl. failed/timed-out; calls refused by `maxDownstreamCalls`
 * are not counted), next to `queryComplexity`'s estimate. WHY: it turns the
 * batching claim into proof on every live response. Safe to read per request
 * because the context factory builds one `RestClient` (and counter) per edge
 * HTTP request. In a batch every operation shares that counter, so each
 * element reports the batch-wide total at the moment its operation finished.
 * Only `total` is exposed -- a per-path breakdown would leak backend topology
 * to edge clients. Validation-rejected queries never reach `onExecute`, so
 * they carry no extension.
 */
function downstreamCallsPlugin(): Plugin<GatewayContext> {
  return {
    onExecute({ args }) {
      const { restClient } = args.contextValue;
      const stamp = (result: ExecutionResult): ExecutionResult =>
        withExtensions(result, { downstreamCalls: { total: restClient.stats.total } });
      return {
        onExecuteDone({ result, setResult }) {
          if (!isAsyncIterable(result)) {
            setResult(stamp(result));
            return;
          }
          // A streamed (@defer) reply: the count is only final once every
          // deferred part has resolved, so it rides on the last payload
          // (`hasNext: false`) and on no earlier one.
          return {
            onNext({ result: payload, setResult: setPayload }) {
              if ((payload as { hasNext?: boolean }).hasNext === false) setPayload(stamp(payload));
            },
          };
        },
      };
    },
  };
}

/**
 * Stamps `extensions.code = "BAD_USER_INPUT"` on graphql-js's variable-coercion
 * errors (`$n: Int` sent `"x"`, a missing `$id: ID!`, `null` in `[ID!]!`). WHY:
 * every other error a client can trigger carries a code, and clients branch on
 * it, but these arrive with none. Matched on ORIGIN, never on message text: by
 * the time `onExecute` runs, Yoga has already resolved the operation, so an
 * execution result with no `data` means the executor stopped while building
 * its execution context, i.e. while coercing variables, before any resolver
 * (0 downstream calls). Errors that already carry a code or a `path` (field
 * errors) are left untouched as defence in depth. Message, locations and
 * `originalError` are preserved. The HTTP 400 comes from the executor's
 * `extensions.http.status`, which survives only through the
 * `...error.extensions` spread below; do not drop it.
 */
function badUserInputPlugin(): Plugin {
  return {
    onExecute() {
      return {
        onExecuteDone({ result, setResult }) {
          if (isAsyncIterable(result)) return;
          if (result.data !== undefined || !result.errors?.length) return;
          setResult({ ...result, errors: result.errors.map(withBadUserInputCode) });
        },
      };
    },
  };
}

/** Copies one request error with `code` added, unless it is a field error or already coded. */
function withBadUserInputCode(error: GraphQLError): GraphQLError {
  if (error.path !== undefined || error.extensions?.code !== undefined) return error;
  return new GraphQLError(error.message, {
    nodes: error.nodes,
    source: error.source,
    positions: error.positions,
    originalError: error.originalError,
    extensions: { ...error.extensions, code: 'BAD_USER_INPUT' },
  });
}

/** The options read on every request (and by `/readyz`), as fixed at boot. */
type RequestOptions = Pick<
  GatewayOptions,
  'restBaseUrl' | 'restBaseUrls' | 'loaderOptions' | 'downstreamTimeoutMs' | 'maxDownstreamCalls' | 'onDownstreamCall'
>;

/**
 * Copies the per-request options once, after validation. WHY: they used to be
 * read from the caller's live object on every request, so a later
 * `opts.loaderOptions.batch = false` brought N+1 back unvalidated, and a
 * re-pointed origin was routed to while `/readyz` kept probing the boot one.
 * `restBaseUrls` keeps OWN enumerable keys only, the keys validation checked,
 * so routing and `/readyz` can never disagree over an inherited key. Shallow
 * copies, never freezes: the caller's objects stay theirs.
 */
function snapshotRequestOptions(opts: GatewayOptions): RequestOptions {
  const { restBaseUrls, loaderOptions } = opts;
  return {
    restBaseUrl: opts.restBaseUrl,
    restBaseUrls: restBaseUrls === undefined ? undefined : { ...restBaseUrls },
    loaderOptions: loaderOptions === undefined ? undefined : { batch: loaderOptions.batch, cache: loaderOptions.cache },
    downstreamTimeoutMs: opts.downstreamTimeoutMs,
    maxDownstreamCalls: opts.maxDownstreamCalls,
    onDownstreamCall: opts.onDownstreamCall,
  };
}

export function createGateway(opts: GatewayOptions): GatewayServer {
  validateGatewayOptions(opts);
  validateMaxDownstreamCalls(opts.maxDownstreamCalls);
  const forwardHeaders = validateForwardHeaders(opts.forwardHeaders);
  validateMaxBatchSize(opts.maxBatchSize);
  // Every per-request read below goes through `fixed`, never the live `opts`.
  const fixed = snapshotRequestOptions(opts);
  const maxDepth = opts.maxDepth ?? 10;
  const maxComplexity = opts.maxComplexity ?? 1000;
  const compressMinBytes = opts.compressMinBytes ?? 1024;
  const maxRequestBytes = opts.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  // Captured once: clearing the caller's field later must not fail open back to the stub parser.
  const authenticate = opts.authenticate;
  // WHY a per-handling memo: the limiter resolves the caller before parse, and
  // the context must reuse that result so the verifier still runs once per
  // request. An async verdict is memoised as its Promise, so both await one call.
  const edgeAuths = new WeakMap<Request, AuthContext | Promise<AuthContext>>();
  // The edge identity rule, shared by the limiter and the context so both see the same caller.
  const resolveAuth = (request: Request): AuthContext | Promise<AuthContext> => {
    let auth = edgeAuths.get(request);
    if (auth === undefined) {
      auth = authenticate ? verifyAuth(authenticate, request) : parseAuth(request.headers.get('authorization'));
      edgeAuths.set(request, auth);
    }
    return auth;
  };
  const limiter = opts.rateLimit === undefined ? undefined : new RateLimiter({ ...opts.rateLimit });
  // One registry per gateway, never module-global: two gateways never share a call.
  const inFlightCalls = opts.coalesceInFlight === true ? new InFlightCalls() : undefined;
  const downstreamCache =
    opts.downstreamCacheTtlMs === undefined ? undefined : new DownstreamCache(opts.downstreamCacheTtlMs);

  let shuttingDown = false;
  let inFlight = 0;
  // Fires at most once, so it is never reset to null: no new work is
  // admitted after shuttingDown, so inFlight reaches 0 only once after it.
  let drainResolve: (() => void) | null = null;
  let drainPromise: Promise<void> | null = null;
  // WHY: set once close() has resolved. A context built after that (an async
  // verdict that settled past the drain cap) gets an already-aborted signal,
  // so RestClient refuses every call at 0 sends. A request already executing
  // when the cap released close() is not aborted here: it can still send
  // further calls, writes included, each bounded only by downstreamTimeoutMs.
  let drained = false;

  // WHY memoised per Request: Yoga calls the context factory once per
  // operation, but hands every operation of one batched POST the same
  // `Request`. Keying on it makes a batch share one RestClient/loader set/
  // budget, while a new edge HTTP request (a new Request) never reuses one.
  const contexts = new WeakMap<Request, GatewayContext>();
  const contextFor = (request: Request, auth: AuthContext): GatewayContext => {
    let context = contexts.get(request);
    if (!context) {
      context = createContext({
        restBaseUrl: fixed.restBaseUrl,
        restBaseUrls: fixed.restBaseUrls,
        authorization: request.headers.get('authorization'),
        auth,
        loaderOptions: fixed.loaderOptions,
        downstreamTimeoutMs: fixed.downstreamTimeoutMs,
        maxDownstreamCalls: fixed.maxDownstreamCalls,
        downstreamHeaders: pickHeaders(request.headers, forwardHeaders),
        onDownstreamCall: fixed.onDownstreamCall,
        // `/readyz` builds its own client without one: a prober leaving must
        // not cancel the check other probers share.
        signal: drained ? AbortSignal.abort() : request.signal,
        inFlightCalls,
        downstreamCache,
      });
      contexts.set(request, context);
    }
    return context;
  };
  /** This handling's totals; undefined when no context was built (0 calls sent). */
  const totalsFor = (request: Request): DownstreamTotals | undefined => {
    const context = contexts.get(request);
    if (!context) return undefined;
    return { calls: context.restClient.stats.total, durationMs: context.restClient.settledMs };
  };

  const yoga = createYoga<Record<string, never>, GatewayContext>({
    schema,
    // Undefined keeps Yoga's own default (`/graphql`), so HEAD behaviour is unchanged.
    graphqlEndpoint: opts.graphqlEndpoint,
    // Yoga awaits a Promise context before executing, which is what holds
    // every resolver (and so every downstream call) until the verdict settles.
    context: ({ request }) => {
      const auth = resolveAuth(request);
      return auth instanceof Promise ? auth.then((settled) => contextFor(request, settled)) : contextFor(request, auth);
    },
    batching: opts.maxBatchSize === undefined ? false : { limit: opts.maxBatchSize },
    plugins: [
      {
        // One memo entry per handling: a caller-reused Request (GET) must not
        // inherit the previous call's loaders, counter or budget.
        onRequest({ request }) {
          contexts.delete(request);
          edgeAuths.delete(request);
        },
      },
      healthzPlugin(),
      readyzPlugin(readinessPlan(fixed.restBaseUrl, fixed.restBaseUrls), fixed.downstreamTimeoutMs),
      ...(limiter === undefined ? [] : [rateLimitPlugin(limiter, resolveAuth)]),
      securityPlugin(maxDepth, maxComplexity),
      deferAcceptPlugin(),
      queryComplexityPlugin(maxComplexity, 5),
      downstreamCallsPlugin(),
      badUserInputPlugin(),
      ...(opts.serverTiming === true ? [serverTimingPlugin(totalsFor)] : []),
      // `false` adds no plugin at all, so an opted-out gateway is HEAD byte for byte.
      ...(compressMinBytes === false ? [] : [compressionPlugin(compressMinBytes)]),
    ],
    graphiql: {
      title: 'graphql-rest-gateway',
      defaultQuery: `# Nested query -- one call from the client, batched downstream.
query Sample {
  authors(first: 5) {
    totalCount
    pageInfo { hasNextPage endCursor }
    edges {
      cursor
      node {
        id
        name
        books {
          id
          title
          reviews { id rating reviewer }
        }
      }
    }
  }
}`,
    },
  });

  // `gateway` is read lazily, on the first request, so referencing it before its declaration is safe.
  const drainListener = createDrainAwareListener((request) => gateway.fetch(request), () => shuttingDown);
  const gateway: GatewayServer = {
    yoga,
    nodeListener: drainListener.listener,
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      if (shuttingDown) {
        return Promise.resolve(new Response(null, { status: 503 }));
      }
      inFlight++;
      const done = () => {
        inFlight--;
        if (shuttingDown && inFlight === 0 && drainResolve) drainResolve();
      };
      if (maxRequestBytes === false) {
        const result = yoga.fetch(input as any, init as any);
        if (result instanceof Promise) {
          return result.finally(done);
        }
        done();
        return Promise.resolve(result);
      }
      // Inside the in-flight count: close() must wait for a body still being read.
      return admitRequestBody(input, init, maxRequestBytes)
        .then((admitted) =>
          admitted === null ? requestTooLarge(maxRequestBytes) : yoga.fetch(admitted.input as any, admitted.init as any),
        )
        .finally(done);
    },
    // WHY one shared drain: a second close() (SIGINT + SIGTERM, afterAll +
    // helper) must not overwrite the first caller's resolver and strand it
    // until the cap. WHY clearTimeout: an uncleared cap timer keeps a drained
    // process alive for the rest of the 5 s, which embedders that await
    // close() and expect Node to exit would pay as a silent tail. WHY one
    // deadline for fetches AND nodeListener writes: an embedder calls
    // closeAllConnections() right after close(), which would truncate a body
    // still being written, yet a stuck request must not cost 5 s per phase.
    close(): Promise<void> {
      shuttingDown = true;
      if (!drainPromise) {
        if (inFlight === 0 && drainListener.idle()) return Promise.resolve();
        const deadline = Date.now() + DRAIN_TIMEOUT_MS;
        const fetches =
          inFlight === 0
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                const cap = setTimeout(resolve, DRAIN_TIMEOUT_MS);
                drainResolve = () => {
                  clearTimeout(cap);
                  resolve();
                };
              });
        drainPromise = fetches
          .then(() => drainListener.flushed(Math.max(0, deadline - Date.now())))
          .then(() => {
            drained = true;
          });
      }
      return drainPromise;
    },
  };
  return gateway;
}
