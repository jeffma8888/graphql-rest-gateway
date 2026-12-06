# graphql-rest-gateway — Product Roadmap

## Summary

A production-shaped GraphQL gateway that fronts REST backends and resolves nested queries through request-scoped DataLoaders, eliminating the N+1 call explosion. The canonical strangler-fig migration layer: stand it up in front of legacy REST, move clients over query by query, and never expose the fan-out to callers.

## Target User

Backend engineers migrating REST estates to a graph who need batching, pagination shape, depth/complexity limiting, and per-request auth handled once at the edge, with proof (benchmarks, regression tests) rather than promises.

## Quality Bar

- TypeScript strict on Node >=20; vitest + tsc --noEmit must stay green and fast
- Everything boots in-process with the bundled Fastify REST backend (no network, Docker, or accounts in tests)
- Schema-first: SDL is the contract, generated types via codegen never hand-edited
- Resolver/loader changes ship a downstream call-count assertion; the N+1 regression test may never be weakened
- MIT, publication-safe (generic identifiers, no machine paths)

## Roadmap

| # | Feature | Status | Iteration |
|---|---------|--------|-----------|
| 1 | Programmatic library entry point (exports map, barrel, .d.ts) | done | 03 |
| 2 | Cross-loader priming (eliminate redundant back-edge fetches) | done | 15 |
| 3 | Index-based lookups in REST backend batch endpoints | done | 16 |
| 4 | Downstream request timeout with typed error mapping | done | 18 |
| 5 | Health-check endpoint and graceful shutdown | done | 19 |
| 6 | Structured NOT_FOUND errors for root-level entity queries | done | 29 |
| 7 | Machine-readable benchmark output (--json, CI exit code) | done | 38 |
| 8 | GraphQL config file (.graphqlrc.yml) for editor/codegen discovery | done | 26 |
| 9 | Response caching layer: per-request (DataLoader) + opt-in shared TTL for downstream GETs (`downstreamCacheTtlMs` / `DOWNSTREAM_CACHE_TTL_MS`): repeat SAMPLE 3 → 0 calls; key = URL + forwarded headers, 2xx contract-valid only, 1000-entry cap, cleared on write, inert under NAIVE/`/readyz` (iter-105 scout B1) | done | 105 |
| 10 | OpenTelemetry tracing spans per resolver and downstream call (seam: row 71 `onDownstreamCall`) | planned | — |
| 11 | Extension-code README drift guard + doc backfill | done | 34 |
| 12 | Scope-based field authorization (pii scope on Review.reviewer) | done | 35 |
| 13 | Typed DOWNSTREAM_ERROR for non-OK HTTP responses | done | 36 |
| 14 | Query cost and depth in response extensions | done | 37 |
| 15 | Deduplicate validation-phase AST walks (shared cache) | done | 40 |
| 16 | GatewayOptions/BackendOptions API reference + drift guard | done | 41 |
| 17 | SDL Review.reviewer doc-comment pii scope fix + drift guard | done | 52 |
| 18 | Per-response downstream call count (`extensions.downstreamCalls.total`) | done | 53 |
| 19 | Complexity limit honours variable `first`/`last` + non-negative cost clamp | done | 54 |
| 20 | `npm start` fronts an external REST service (`REST_BASE_URL`) + limit env vars, fail-fast validated | done | 55 |
| 21 | Downstream base URL honours a path prefix (`/api/v1`); `REST_BASE_URL` rejects query/fragment | done | 57 |
| 22 | Root-by-id lookahead prefetch (`author(id){books}`, `book(id){reviews}`): child batch starts with the root fetch | done | 58 |
| 23 | Per-request downstream call budget (`maxDownstreamCalls` / `MAX_DOWNSTREAM_CALLS`) → typed `DOWNSTREAM_BUDGET_EXCEEDED` | done | 59 |
| 24 | Edge header forwarding allowlist (`forwardHeaders` / `FORWARD_HEADERS`) for authenticated downstream REST | done | 60 |
| 25 | `npm start` serves through the drain path: SIGTERM → 503 + `connection: close`, in-flight drain, prompt keep-alive shutdown | done | 61 |
| 26 | Built package imports under plain Node ESM + NodeNext TS (`.js` specifiers, layout-independent SDL lookup, `files`/`prepack`) | done | 62 |
| 27 | Multi-root by-id lookahead prefetch (aliased `author(id)`/`book(id)` roots skip one serial hop; call counts unchanged) | done | 63 |
| 28 | Package entry exports `NAIVE`/`BATCHED` (frozen) + `type LoaderOptions`; README export list computed-guarded; `requireAuth` prose corrected | done | 64 |
| 29 | README cost figures derived from a live run: §7 says the sample costs a stale "351" (`BENCHMARK_QUERY` 356, §3 `Sample` 501); test_iter59 pins `\b351\b` vs test_iter71 356; name the one sample query (iter-124 scout B1) | planned | — |
| 30 | `close()` aborts what drain cannot finish: in-flight `/readyz` at once, leftover downstream fetches at the 5 s cap (iter-97 scout A1: 1 stuck fetch keeps the process alive 30.5 s, past k8s' 30 s grace; timer + shared-drain half shipped as row 90) | planned | — |
| 31 | `Book.author` → `Author.books` lookahead (`book(id){author{books}}`: 3 hops → 2, call counts unchanged) | done | 70 |
| 32 | Opt-in HTTP request batching (`maxBatchSize` / `MAX_BATCH_SIZE`): ops in one POST share one loader set + one call budget | done | 65 |
| 33 | Hostile-document refusal: fixed 2000-token parser cap → `QUERY_TOO_LARGE`; depth/complexity rules run first and short-circuit (7 s stall → ms) | done | 66 |
| 34 | Relay backward pagination on `Query.authors` (`last`/`before`; 1 call with `before`, ≤2 without) + pages truncated to the clamped size (`first: 0` → empty) | done | 71 |
| 35 | Request-body byte cap: `maxRequestBytes` (default 1 MiB, `false`/`MAX_REQUEST_BYTES=off` = off) → HTTP 413 `REQUEST_TOO_LARGE` at 0 calls before parse (64 MB POST was 200, +225 MB RSS) (iter-114 scout B1) | done | 114 |
| 36 | `npm run check-backend`: REST-contract pre-flight for `REST_BASE_URL` (5 routes, PASS/FAIL per field, exit 0/1/2, `--json`) | done | 67 |
| 37 | Token cap budgeted per edge HTTP request under `maxBatchSize` -- superseded by row 118 (iter-117 scout B re-measure: 50 cap-sized docs 26-128 ms, was 6.0 s) | dropped | 117 |
| 38 | `createGateway` validates its whole options object: NaN/0/Infinity limits, `downstreamTimeoutMs` > 2^31-1, bad `restBaseUrl`/`loaderOptions` and unknown keys (did-you-mean) throw | done | 72 |
| 39 | Downstream response byte cap → typed `DOWNSTREAM_RESPONSE_TOO_LARGE` (200 MB body = +704 MB RSS; iter-115 scout A1: 100 MB +470 MB, reuse `readWithin`) | planned | — |
| 40 | Fragment spreads walked once per document: one memoised cost+depth walk ends the 2^n repeated-spread validation stall | done | 68 |
| 41 | `npm start` opt-in pre-flight (`PREFLIGHT=warn\|fail`) runs check-backend before listening | planned | — |
| 42 | `check-backend` checks authenticated backends (`--header`) and honours `DOWNSTREAM_TIMEOUT_MS` with per-route latency | planned | — |
| 43 | Identical `authors(first, after)` list pages fetched once per edge HTTP request (batch of 10 identical ops: 12 → 3 calls) | done | 69 |
| 44 | Batch-wide lookahead gate: under `maxBatchSize`, one gate-off op turns prefetch off for every op in the POST (mixed batches split today: +1 call) | planned | — |
| 45 | Cursor behaviour (docs half shipped as row 87): a past-end `after`/`before` must never give `hasPreviousPage: true` with `startCursor: null`; `""` cursors → `BAD_CURSOR` (today treated as absent) | planned | — |
| 46 | Doc-test that RUNS the README Programmatic-usage snippet (iter-101 scout A3: the hang is fixed since iter-91 and the block exits 0 in <1 s, but 3 rewrites since then have no executing check) | planned | — |
| 47 | Complexity prices the implicit default page size (`authors{…}` with no `first`/`last` costs 34 but fetches 10 rows, like `first: 10` at 331). iter-79 TEST: a connection with no `first`/`last` gets multiplier ×1 (`authors{edges{node{id}}}` = 4), not the default 5; only nested plain lists use 5 iter-82: README now says the cost bounds work only when every list carries `first`/`last` (row 79); this row is the behaviour fix | planned | — |
| 48 | Bounded nested lists `Author.books(first)` / `Book.reviews(first)` (clamp 0..100), sliced after the batched fetch: BATCHED calls unchanged (3), benchmark-shaped cost 346 → 46 with `first: 1` | done | 78 |
| 49 | Relay `interface Node` + `Query.node(id)`/`nodes(ids)` refetch via the batched by-id loaders (global id never a loader key). Decide first: raw `id` vs global id (Relay normalises on `Node.id`; changing it breaks `author(id:)` round-trips); cap + price `nodes(ids)` by length | planned | — |
| 50 | Options validated for the gateway's lifetime: snapshot `opts` before validating (post-construction mutation such as `downstreamTimeoutMs = 2**31` re-opens the 1 ms clamp) and reject extra `loaderOptions` keys (`maxBatchSize: 1` there turns 2 calls into 6). `/readyz` and `contextFor` must read the same snapshot (iter-74: mutating `restBaseUrl` after boot leaves `/readyz` 200 while every query fails) | planned | — |
| 51 | 2xx downstream body that breaks the REST contract (non-JSON, wrong shape, bad row field) → typed `DOWNSTREAM_BAD_RESPONSE` naming the route, via check-backend's shared row reader | done | 73 |
| 52 | SDL contract importable by name: `exports` gains `./schema.graphql` + `./package.json`; entry re-exports realm-free `typeDefs` (`ERR_PACKAGE_PATH_NOT_EXPORTED` today) | planned | — |
| 53 | CI enforces the quality bar: `npm run typecheck` step (test/ type errors pass CI today) + `benchmark --threshold`; unknown benchmark flags exit 2 | planned | — |
| 54 | Mid-body 2xx stall/reset typing shipped as row 89 (iter 90); what remains is pairing it with row 39's byte cap (an oversized 2xx body → typed error, not OOM) | planned | — |
| 55 | A failed `Book.author` lookahead prefetch is reused by the field's own `Author.books` load instead of re-sent (2 calls and 2 budget units today). iter-75/76/77 scouts: NOT reproduced (1 hit in 3 failure modes × 4 shapes, false since 1664d6a): fix README §7 sentence + §8 iter-70 off-case list | planned | — |
| 56 | `GET /readyz` readiness probe: one coalesced `/authors?offset=0&limit=1` contract check → 200 ready / 503 typed code; connection refused → typed `DOWNSTREAM_UNREACHABLE` for clients too | done | 74 |
| 57 | `/readyz` against an auth-required backend (opt-in probe credential/header; the probe forwards nothing today, so a 401 backend reports unready) | planned | — |
| 58 | Error-code vocabulary importable: frozen `GATEWAY_ERROR_CODES` + `type GatewayErrorCode` from the entry, README §7 code table guarded against source (variable-error half shipped as row 85; `UNAUTHENTICATED` is now emitted by row 102's `addReview`, so keep it in the table; iter-86 scout B3) | planned | — |
| 59 | One admission rule: merge `depthLimit` into the cost walk, delete `depth-limit.ts` (handshake gone since iter-141) (iter-80 scout: the second walk adds ≈ 17% admission CPU, 2.43 vs 2.05 ms/doc; pin depth-error-first order) | planned | — |
| 60 | One positive-integer validator: `maxBatchSize`/`maxDownstreamCalls` use options.ts `assertPositiveInt` (`"10"` renders as `got 10` today) | planned | — |
| 61 | `/healthz` and `/readyz` send `cache-control: no-store`, so a caching intermediary cannot replay a stale ready verdict | planned | — |
| 62 | Root fragments (named/inline) and root `__typename` keep the by-id lookahead (3 hops → 2, calls unchanged); a hidden list root still refuses | done | 76 |
| 63 | `check-backend` sends its 5 probes through the gateway's own data sources (a renamed param today: check 5/5 PASS, gateway `books: []`) | planned | — |
| 64 | List root whose subtree never selects `books`/`reviews` keeps lookahead (`author(id){books{reviews}}` + `authors{totalCount}`: 3 hops → 2, 169 → 113 ms, calls unchanged) | done | 81 |
| 65 | Opt-in in-flight coalescing (`coalesceInFlight`, default off): identical downstream GETs (URL + forwarded header values) from concurrent requests share one call (C=2 SAMPLE 6 → 3, C=50 150 → 3 measured); sender counts/budgets/hooks it, joiner counts 0; refcounted abort; inert under NAIVE; not a cache | done | 100 |
| 66 | Compressed GraphQL JSON for clients that accept it: gzip/deflate by q-value at ≥ `compressMinBytes` (default 1024, `false` = off); SAMPLE 2082 → 488 B at unchanged 3/21 calls; `@defer` multipart and SSE never compressed (naive plugin buffered the first part) | done | 99 |
| 67 | Lookahead gate computed once per operation: memoise `rootsArePrefetchSafe` -- iter-99 scout B prototype measured noise (60-root dashboard 4.5-5.4 ms both ways; 200 roots refused pre-execution) | dropped | 99 |
| 68 | Response keys follow query field order at every level, not resolver completion order. iter-78 scout: deterministic and nested (`{ author{ books{id} name } }` → `name,books`); root cause `@graphql-tools/executor` `promiseForObject` keys in completion order; test_iter63 sorts keys as a workaround | planned | — |
| 69 | Complexity/depth skip selections excluded by `@skip`/`@include` (`{ A ...L @skip(if:true) }` costs 55/5 vs 38/4 for `{ A }`, so a skipped fragment can trip admission) | planned | — |
| 70 | Test hygiene: merge the README lookahead's two adjacent opposite-polarity `@skip`/`@include` sentences (test_iter70 EB10 pins every HEAD sentence, so that guard must be loosened too); test_iter74 EB14 also accepts `A test/test_iterNN_behavior.test.ts` (a staged new tester file turns it red today) | planned | — |
| 71 | Operator hook `createGateway({ onDownstreamCall })`: one `{ route, status, durationMs, outcome, errorCode }` event per sent downstream call (== `downstreamCalls.total` once all calls settle; never for budget-refused or `/readyz`), throws swallowed | done | 77 |
| 72 | `onDownstreamCall` events carry per-request correlation (operation name / opt-in request-id header) without leaking forwarded credentials. iter-78: correlate per edge request (`requestId`); `operationName` only when the POST carries 1 op (a `maxBatchSize` batch shares one `RestClient`) | planned | — |
| 73 | `extensions.downstreamCalls.total` counts calls sent after the response went out (iter-77 REV: NAIVE `authors{books{reviews}}` with `/reviews/by-book` failing reports total 9-21 against 21 real sends; graphql-js finishes the list on the first null error while sibling loads are still being sent). Also hook hygiene: duck-type the returned thenable in `emit` (not `instanceof Promise`), narrow `classify`'s double `typeof code` check | planned | — |
| 74 | Complexity prices the clamped page size `min(max(first\|last, 0), 100)` for root and nested lists, from one shared `MAX_PAGE_SIZE` (`books(first:1000)` 1002 refused → 102 admitted; `authors(first:101)` 304 → 301; wide refusals still refused, 3901) | done | 79 |
| 75 | Nested-list hygiene (iter-78 REV, split from row 74): keep the no-`first` path non-`async` in services.ts (one extra microtask per nested resolve today); test_iter73 EB15 should assert `existsSync(src/gateway/schema.graphql) === false` instead of an empty `git status`; iter-79 REV: test_iter69:24 and test_iter78:345 spec-note comments still quote a "1002 > 1000" cost the clamp removed (now 100+100 and 102) | planned | — |
| 76 | Installed package runs the operator CLIs: `bin` `graphql-rest-gateway` + `graphql-rest-gateway-check-backend` (shebangs); gateway rejects any argv with exit 2 | done | 80 |
| 77 | One git-free content guard `test/n-plus-1-guard.test.ts` pins the N+1 oracle (titles, 3/21, per-path counts, no `.skip`); every `git`-spawning test removed so the suite passes outside a git checkout (16 red in a `git archive` export) | done | 104 |
| 78 | CLI hygiene (iter-80 REV/TEST): rename pure `rejectArguments` → `unsupportedArgumentMessage` (it returns a string, the caller rejects); pin the argv-before-env order (`MAX_DEPTH=x … --help` exits 2, not 1; REV-probed, untested) | planned | — |
| 79 | Cost-model truth: README §7/§9 + complexity.ts doc drop "conservative upper bound"; it bounds work only when every list has `first`/`last` (`author(id){books{id}}` priced 8 for 150 rows; `authors{…}` 4 vs `first:10` 31, same data) | done | 82 |
| 80 | README §10 re-told (unedited since iter-35): OTel bullet names `onDownstreamCall`, not `/__stats`; cache bullet says shipped `downstreamCacheTtlMs`, next = cross-replica store; backtick-identifier guard (iter-82 B3, iter-106 B1; shipped together iter-112 scout B2) | done | 112 |
| 81 | Bulk lookup `Query.books(ids: [ID!]!): [Book]!`: order kept, `null` + per-item NOT_FOUND, max 100 ids (`BAD_ARGUMENT`, 0 calls), priced `1 + n × subtree`; 15 ids = 1 call (NAIVE 15). Bulk half of row 49 without its global-id question | done | 83 |
| 82 | HOTFIX (e651602 post-release BROKEN): hop/latency tests assert the FASTEST of ≥5 samples (test_iter68: of 3), not the median; thresholds + call counts byte-identical (load 29-63 redded medians) | done | 84 |
| 83 | By-id keys the REST list syntax cannot carry (contain `,`, empty, padded, > `MAX_ID_LENGTH` 256) never reach a URL: `NOT_FOUND` at 0 calls on all 4 loaders. Was: `book(id:"a1-b1,…")` sent 150 ids past row 81's cap; one 20k id 431'd its honest batch siblings | done | 85 |
| 84 | Operator CLI consults `onDownstreamCall`: `LOG_DOWNSTREAM_CALLS=json` writes one JSON event line per downstream call to stderr; other values fail fast exit 1 (iter-85 scout B3) | planned | — |
| 85 | Variable-coercion errors (bad `$n:Int` value, missing `$id:ID!`, `[null]` in `[ID!]!`) carry `extensions.code = BAD_USER_INPUT`; HTTP 400, message and 0 calls unchanged (client half of row 58, iter-86 scout A2) | done | 86 |
| 86 | `books(ids:)` bulk root joins the lookahead (in `BY_ID_ROOTS`): its `reviews` / `author{books}` prefetch in tick 0 and siblings keep theirs; −1 serial hop at equal calls (all-missing list 1→2 calls) | done | 87 |
| 87 | Pagination contract truth: README §7 says malformed cursors → `BAD_CURSOR` at 0 calls, past-end `after` / start `before` cursors → 200 empty page, no error; SDL `AuthorEdge.cursor` valid as `after` or `before`, all 4 `PageInfo` fields described (codegen regen) | done | 88 |
| 88 | Ordered nested lists: `Author.books(first, orderBy: BookOrder)` (`YEAR_ASC`/`YEAR_DESC`), `Book.reviews(first, orderBy: ReviewOrder)` (`RATING_DESC`/`RATING_ASC`); stable sort of a copy after the one batched fetch, then `first`; calls (3/21) and cost unchanged (latest book 0/5 → 5/5, top review 5/15 → 15/15) | done | 89 |
| 89 | Typed body-read failures: a 2xx whose body stalls past `downstreamTimeoutMs` → `DOWNSTREAM_TIMEOUT`, a mid-body reset → `DOWNSTREAM_UNREACHABLE` (was INTERNAL_SERVER_ERROR / hook `other`); `/readyz` names the same code; re-pins test_iter77 EB8 | done | 90 |
| 90 | `close()` is idempotent: every call shares one drain (2nd call no longer strands the 1st until the 5 s cap) and the cap timer is cleared, so a drained process exits at once (was ~4.9 s tail) | done | 91 |
| 91 | Library embedders get `gateway.nodeListener` (drain-aware `createServer` listener: 503 + `connection: close` after `close()`, 0 calls); `close()` also awaits its response writes under the one 5 s cap; README drops the raw `gateway.yoga` mount advice | done | 92 |
| 92 | `nodeListener` writes Yoga's body chunks straight to the socket (no `Readable.from` + `pipeline`): edge req/s ~0.72 → ~0.86 of a raw `gateway.yoga` mount, bytes and calls unchanged; the 0.80 floor lives in serial `npm run bench:listener`, not the parallel suite | done | 94 |
| 93 | `@defer` incremental delivery: SDL declares `directive @defer`; first part after 1 hop at unchanged calls (3/3); streamed payloads carry `queryComplexity` (first) + `downstreamCalls` (last); JSON-only accept → 406 `DEFER_NOT_ACCEPTED` at 0 calls (was empty 406 after 1 call); `@stream` later | done | 95 |
| 94 | A client that aborts its edge request stops costing downstream calls: `request.signal` reaches `RestClient` fetch (hop-1 abort 3 → 1 calls, NAIVE 21 → 1, cancelled `@defer` 3 → 2); in-flight call → `CLIENT_CLOSED_REQUEST`, hook outcome `aborted`; `/readyz` unaffected | done | 96 |
| 95 | `@defer` accept guard honours `@skip`/`@include` (iter-95 REV/TEST follow-up): 7 skipped-defer shapes were 406 `DEFER_NOT_ACCEPTED` at 0 calls under JSON accept, now plain 200 at 1 call; an active defer beside them still 406 (iter-102 scout B2) | done | 102 |
| 96 | `@stream` on list fields over the row 93 path (one SDL line streams at 3/3 calls); JSON-only accept → typed 406 at 0 calls (today empty 406 after 1 call); build on row 95's guard (iter-96 scout A1); re-measured iter-119 B3: 0 ms first-byte win on every batched shape, low value | planned | — |
| 97 | `nodeListener` inside a host framework: a POST whose stream Fastify/Express already read is rebuilt from `req.body` (string/Buffer, or JSON object); unrebuildable → JSON 500 `REQUEST_BODY_CONSUMED` at 0 calls (was empty 400); README Fastify recipe (iter-97 scout B1) | done | 97 |
| 98 | Host-prefix mount: `graphqlEndpoint` option / `GRAPHQL_PATH` serves GET, SSE, POST and GraphiQL at e.g. `/api/graphql` (prefixed Fastify recipe was GET/SSE 404 at 0 calls, POST 200); old `/graphql` 404s when set; `/healthz`/`/readyz` stay at root; bad value → TypeError / exit 1 (iter-98 scout A1) | done | 98 |
| 99 | Quality-gate speed: vitest `deps.optimizer.ssr` prebundles the inlined graphql/Yoga chain + duration-first sequencer (iter-99 scout B1 prototype: 21.8 → 15.1 s wall, 0 test edits; needs a one-realm guard) | planned | — |
| 100 | `npm start` reaches the shipped opt-ins: `COALESCE_IN_FLIGHT` (`1`/`true`/`0`/`false`) → row 65 coalescing (burst of 50: 150 → 3 calls) and `COMPRESS_MIN_BYTES` (int or `off`), fail-fast; exported `OPTION_ENV` maps every `GatewayOptions` key to its env var or `null` (library-only: `loaderOptions`, `onDownstreamCall`) with a README drift guard (iter-103 scout B1) | done | 103 |
| 101 | Brotli at a pinned quality (q4/q5, never Node's default 11 = ~100× CPU): `br` SAMPLE 599 → 478 B vs gzip; re-pins test_iter99's 3 `br` expectations (iter-100 scout A1) | planned | — |
| 102 | First write path: `Mutation.addReview(bookId, rating, body)` → bundled `POST /reviews` at 1 call; `requireAuth` → `UNAUTHENTICATED` and `BAD_ARGUMENT` at 0 calls; never coalesced; clears `reviewsByBookId` key (read-your-write) (iter-101 scout B1) | done | 101 |
| 103 | README §8 names every `test/*.test.ts` (31 of 69 unnamed at iter 101, incl. iters 98-100), with a set-equality guard (iter-101 scout A1) | planned | — |
| 104 | README §6/§9 say why opt-in `coalesceInFlight` cannot leak across users (key = URL + forwarded headers, redaction per request; pii/anon/no-scope 9 → 3 hits); mixed-auth doc-test (iter-101 scout A2) | planned | — |
| 105 | `@cacheControl(maxAge)` SDL hints → GET replies `public, max-age=min`; any `authorization` → `private` + `vary`; errors/streams `no-store`; half of row 9 (iter-101 scout B2) | planned | — |
| 106 | Nested Relay page `Author.booksConnection(first, after)` sliced from the one batched fetch (0 extra calls, strict cursors) (iter-101 scout B3) | planned | — |
| 107 | Write-path follow-ups (row 102): more mutations (update/delete review), idempotency key, and `check-backend` probing `POST /reviews` | planned | — |
| 108 | Write-path input parity: `addReview` refuses unsendable `bookId` (`,`/empty/padded/>256) as `NOT_FOUND` and a blank user id as `UNAUTHENTICATED` at 0 calls (5 shapes cost 1 POST, 2 opaque 400s) (iter-102 scout B1) | planned | — |
| 109 | `Book.reviews(minRating: Int)` filters after the one batched fetch, before `orderBy`/`first`; 1..5 else `BAD_ARGUMENT` at 0 calls; calls 3/21 unchanged (iter-102 scout A3) | planned | — |
| 110 | Write-path pre-flight + honest 404: `check-backend --writes` probes `POST /reviews` with an invalid body (400 = PASS, 404/405 = route missing, 2xx = FAIL), and `addReview` distinguishes a missing route from a missing book (a read-only backend makes real `a1-b1` answer `NOT_FOUND` today) (iter-103 scout B2) | planned | — |
| 111 | Boot log names the effective config: one `Options:` line generated from `OPTION_ENV` (today a 5-option boot is byte-identical to `{}`) (iter-104 scout A1) | planned | — |
| 112 | Credentialed `restBaseUrl`/`REST_BASE_URL` (`user:pw@`) refused at config time, userinfo redacted (`http://***@h/`): TypeError / `npm start` exit 1 / check-backend exit 2 at 0 calls; was printed on boot + check lines, then every query a misleading `DOWNSTREAM_UNREACHABLE` (iter-109 scout A2) | done | 109 |
| 113 | Exported `optionsFromEnv(env)` so embedders reuse the CLI's fail-fast env readers; `startFromEnv` calls it (one reader path) (iter-104 scout A3) | planned | — |
| 114 | `graphql-rest-gateway/types` subpath exports the codegen types (`Book`, `MutationAddReviewArgs`, `Resolvers`; 3× TS2305 today) (iter-104 scout A2) | planned | — |
| 115 | One codegen-drift guard replaces the 4 sandbox codegen re-runs in test_iter62/71/78/83 (iter-104 scout B3) | planned | — |
| 116 | Delete the hand-kept README test-count/coverage figures (2 badges, §8 literals; coverage claims ~86 % lines vs measured 97.7 %) and the 19 `it`s pinning them (iter-105 scout A1) | planned | — |
| 117 | `npm start` mounts `gateway.nodeListener`; drop the CLI's duplicate drain listener, `FLUSH_TIMEOUT_MS` and second deadline (iter-105 scout A3) | planned | — |
| 118 | Repeated-selection cap: >32 field selections merging into one response position → `QUERY_TOO_REPETITIVE` at 0 calls, before graphql-js's quadratic overlap rule (`book(id){id}`×220: 146 ms validate → refused; worst admitted ~13 ms); exported `MAX_MERGED_SELECTIONS` (iter-106 scout A1) | done | 106 |
| 119 | Order-insensitive downstream key: sort id-list params so TTL cache + coalescing hit on reordered ids (`YEAR_ASC`→`YEAR_DESC` 1 call → 0) (iter-106 scout A2) -- shipped as row 145 | dropped | 118 |
| 120 | README §6: `rest-client.ts` "one HTTP call per invocation" is false under coalescing/TTL (30 invocations → 3 calls); name both cross-request layers + `writes.ts`, behaviour-pinned (iter-106 scout B2; shipped together iter-112 scout B2) | done | 112 |
| 121 | README §9 records post-iter-82 decisions (coalescing, TTL cache, no `br`, `@defer` 406, POST never coalesced); guard: every opt-in option named in §9 (iter-106 scout B3) | planned | — |
| 122 | HOTFIX (bcb46cb post-release BROKEN): burst + absolute-latency tests load-robust; `< 145` sites resample alone (min over more samples is sound, load only adds time), iter77 timeout 50→500 ms, iter103 burst failures self-describing; counts/thresholds unchanged | done | 107 |
| 123 | Load de-flake round 2: test_iter76 `< 145` resampled alone (21 reds in 3 loaded suites) + test_iter80 EB8 CLI `< 5000` re-measured alone; bounds unchanged (iter-109 scout A1) | planned | — |
| 124 | `--help`/`-h` on both bins lists every env var from `OPTION_ENV` (+ `PORT`, `REST_LATENCY_MS`), exit 0, nothing listens; guard: help names = `env.*` reads (iter-109 scout B2) | planned | — |
| 125 | Opt-in `serverTiming`/`SERVER_TIMING=1`: `server-timing: downstream;dur=<Σ ms>;desc="N calls"` on non-streamed GraphQL JSON replies; N == extensions total == hook events (iter-110 scout A1) | done | 110 |
| 126 | `npm run backend` reuses the CLI's fail-fast readers (`REST_LATENCY_MS=abc` serves at 0 ms today, `REST_PORT=abc` raw stack) and prints `REST_BASE_URL=<addr>` next steps (iter-110 scout A3) | planned | — |
| 127 | One `@skip`/`@include` predicate: defer guard reuses lookahead `isIncluded` (keep the THROWING null-`if` semantics: `book{reviews @skip(if:null)}` stays 0 calls) (iter-110 scout B1) | planned | — |
| 128 | One `restBaseUrl` rule: CLI `readRestBaseUrl` calls the library validator (+ its query/fragment add-on); then fix iter-109 REV NIT 1 (`/?#\` in a password leaks on parse failure) once (iter-110 scout B2) | planned | — |
| 129 | Single-flight TTL fills: with `downstreamCacheTtlMs` on, concurrent identical misses share one in-flight GET (cold/expiry 50-burst SAMPLE 150 → 3 calls); sender counts, joiners 0; never joins a pre-write fill (iter-111 scout B1) | done | 111 |
| 130 | One option-key list: `KNOWN_KEYS` derived from `OPTION_ENV` (moved to options.ts, re-exported by cli.ts); deletes the second `Record<keyof GatewayOptions,…>` table (iter-111 scout A2) | planned | — |
| 131 | Server-Timing `dur` read from `RestClient.settledMs` (delete `DownstreamTiming`, `timings` WeakMap, hook wrap); `dur` must still equal Σ hook `durationMs` exactly (iter-111 scout A3) | done | 116 |
| 132 | TTL cache answers by-key subset reads: a by-key GET whose ids all sit in a fresh cached body of the same route/origin/headers is served filtered at 0 calls; author detail after SAMPLE 3 → 1, book detail 3 → 2, subset `books(ids:)` 1 → 0; partial overlap sent unchanged (iter-111 B2, iter-129 scout B2) | done | 129 |
| 133 | `ETag` + `If-None-Match` → 304 on successful GraphQL GET JSON replies (repeat poll 2082 B / 488 B gzip → 0 body bytes); never on POST/errors/defer (iter-111 scout B3) | planned | — |
| 134 | Stale-while-revalidate for `downstreamCacheTtlMs`: opt-in `downstreamCacheStaleMs` serves an expired entry while ONE background fill refreshes it (expiry SAMPLE 173.6 ms → ~3 ms, calls unchanged 3/window) (iter-112 scout A1) | planned | — |
| 135 | Scope-gated writes: SDL `@requiresScope(scope: "write")` on `addReview`; `user:9:read`/scope-less token was 1 POST, now `FORBIDDEN` at 0 calls (after `UNAUTHENTICATED`, before `BAD_ARGUMENT`); every Mutation field gated by SDL guard (iter-113 scout B2) | done | 113 |
| 136 | `Subscription.reviewAdded(bookId)` over Yoga SSE, fed by this process's `addReview` (0 calls to subscribe; today a 200 SSE with an untyped "not configured" error) (iter-113 scout B3) | planned | — |
| 137 | Opt-in automatic persisted queries (`persistedQueries`): sha256-only POST/GET (body 321 → 127 B, GET URL 710 → 164 chars); register only after the token cap, re-admit depth/complexity every run, bounded LRU (iter-114 scout A1) | planned | — |
| 138 | `@requiresScope` fails closed at schema build: interface-field placement, blank or `,`/whitespace scope, or an ungated `Mutation` field throws naming `Type.field` (REV iter-113 NIT 1; iter-114 scout B3) | planned | — |
| 139 | Pluggable edge auth: sync `createGateway({ authenticate })` (`(request) => AuthContext \| null`) replaces stub `parseAuth`; throw/malformed/Promise fail closed; 1 call per edge request (iter-115 scout B1) | done | 115 |
| 140 | iter-114 413 follow-ups: `REQUEST_TOO_LARGE` carries Yoga's CORS headers (browser sees the typed code) and an aborted `gw.fetch` stops reading the body at once (REV iter-114 NITs 1-2; iter-115 scout A2) | planned | — |
| 141 | Auth refusals speak HTTP: `UNAUTHENTICATED` → 401 + `WWW-Authenticate: Bearer`, `FORBIDDEN` → 403 `error="insufficient_scope", scope="write"` via `extensions.http` (iter-115 scout B2) | planned | — |
| 142 | `check-schema --against <old.graphql> [--json]`: graphql-js `findBreakingChanges` CI gate (exit 0/1/2) + `AUTH_TIGHTENED` for new `@requiresScope` (iter-115 scout B3) | planned | — |
| 143 | Async `authenticate` (JWKS fetch): promise-memoised per-Request context, verifier still once per edge request, rejection fails closed (row 139 follow-up) | planned | — |
| 144 | `npm start` real auth: `AUTH_KEYS_FILE` JSON table of sha256(key) → `{userId, scopes}` builds the sync `authenticate` seam at boot (bad file → exit 2, path/contents never echoed); stub `user:42:read,write` → `UNAUTHENTICATED` at 0 calls (iter-116 scout A1) | planned | — |
| 145 | Canonical id lists: the 4 batched by-key loaders send distinct ids sorted, so a reordered set hits the TTL cache / in-flight coalescing (`books(ids)` reorder 2 calls → 0; burst Q1,Q2,Q1 4 → 2) (iter-117 scout B1) | done | 117 |
| 146 | Docs name the real gate: TTL cache, `coalesceInFlight` and list-page dedupe are off when `loaderOptions.cache` is `false`, not only NAIVE (`{batch:true,cache:false}` TTL repeat 3, not 0); live matrix guard (iter-118 scout B1) | done | 118 |
| 147 | Route-scoped write invalidation: `POST /reviews` clears only cached `/reviews/by-book` bodies (route-matched, declared table), undeclared writes keep clear-all; after `addReview` SAMPLE 3 → 1 call, 4×(write, 2 reads) 12 → 4 (iter-118/124 scout A1) | done | 124 |
| 148 | TSDoc on every public export/member beyond `GatewayOptions`/`GatewayServer` (row 165): `createGateway`, `NAIVE`, error types; compiler-API census guard (iter-118 scout B2) | planned | — |
| 149 | README "refused by default" table: 12 default limits with code, status and off-switch, each cell pinned to its exported source constant (iter-118 scout B3); fold in iter-119 A3: per-default "since iter N" upgrade note | planned | — |
| 150 | Split REST estates: library-only `restBaseUrls: {authors?,books?,reviews?}` routes each first-path-segment family to its own origin, unset → `restBaseUrl`; split-estate SAMPLE `data:null` → full data at 3 calls, `addReview` false NOT_FOUND → ok; `/readyz` follows the authors origin (iter-119 scout B1) | done | 119 |
| 151 | Read-your-write under `coalesceInFlight`: a write also swaps the gateway `InFlightCalls`, so a read sent after the caller's own settled `addReview` never joins a pre-write GET (coalesce-only/both: misses own review → sees it); README TTL-row promise made true (iter-119 scout A1) | done | 121 |
| 152 | SDL root descriptions name their field codes (`author`/`book`: null + NOT_FOUND incl. unsendable id at 0 calls; `authors`: BAD_CURSOR); live probe-code ⊆ description guard (iter-119 scout A2) | planned | — |
| 153 | Retry-safe `addReview(idempotencyKey:)` scoped to the verified caller: forwarded as `Idempotency-Key`, bounded gateway store answers a retry at 0 calls; timeout+retry 2 stored copies → 1 (iter-119 scout B2) | planned | — |
| 154 | `restBaseUrls` follow-ups: `check-backend` per origin (env part shipped as row 157, `/readyz` third as row 155, snapshot half as row 162) (row 150 follow-up, iter-119 REV NIT 1) | planned | — |
| 155 | `/readyz` probes every distinct REST origin once, concurrently (authors page / `books/by-ids` / `reviews/by-book` with a `__readyz__` sentinel); split estate with a dead books or reviews origin: 200 → 503 + `family`; single origin unchanged at 1 call (iter-120 scout B1, row 154's `/readyz` third) | done | 120 |
| 156 | One derived option-key guard: compiler-API `GatewayOptions` members = `KNOWN_KEY_SET` = README table column (negative controls); replaces the 9 literal `17`/"seventeen" pins in 7 test files (iter-120 B3, iter-121 scout A3) | planned | — |
| 157 | `npm start` split estates: `REST_BASE_URL_{AUTHORS,BOOKS,REVIEWS}` (exported `FAMILY_ENV`) feed `restBaseUrls`, validated like `REST_BASE_URL` naming the variable; one `REST backend (<family>)` boot line each; CLI split SAMPLE `DOWNSTREAM_ERROR` at 0 reviews-origin calls → full data 2+1, `/readyz` 503 `family`; `ftp://` boots → rejects (iter-122 scout A1, row 154 env part) | done | 122 |
| 158 | One single-flight registry: delete `DownstreamCache`'s private `fills`/`inFlight()`, build the one gateway `InFlightCalls` when `coalesceInFlight \|\| downstreamCacheTtlMs`; cache-only 50-burst stays 3 (test_iter111), 0 test edits (iter-122 scout B1) | planned | — |
| 159 | Same-offset `/authors` pages share one fetch per edge request: pages at one offset collect (same tick) into the largest limit and later ≤-limit pages reuse it; aliases `first:2`+`first:5` 2 → 1, batch `[first:5, first:2]` 2 → 1, `first:5`+`last:2` 3 → 2; `cache: false` unchanged (iter-123 scout B3) | done | 123 |
| 160 | Per-caller edge rate limit: library-only `rateLimit: {windowMs, max}` fixed window keyed on verified `userId` (one shared anonymous bucket, 1000-bucket cap) → 429 `RATE_LIMITED` + `Retry-After` at 0 calls; 100 SAMPLE from one caller 300 → 30 calls at max 10 (iter-120 A2, iter-125 scout B1) | done | 125 |
| 161 | `npm start` rate limit: `RATE_LIMIT=<max>/<windowMs>` env → `rateLimit`, fail-fast validated naming the variable (row 160 follow-up) | planned | — |
| 162 | Options fixed at `createGateway`: per-request `restBaseUrl`/`restBaseUrls` (own keys)/`loaderOptions`/`downstreamTimeoutMs`/`maxDownstreamCalls`/`onDownstreamCall` snapshotted once, shared by routing and `/readyz`; post-boot `loaderOptions.batch=false` SAMPLE 21 → 3 calls, inherited `restBaseUrls` key `/readyz` 503 → 200 (iter-126 scout B1, row 154 snapshot half) | done | 126 |
| 163 | test_iter111 EB3 off the wall clock: fake only `Date` (`vi.setSystemTime(T0+300)` replaces `sleep(300)`), oracles kept (3, `[3,3,3]`, repeat 0); test-only, no src (OPERATOR 2026-11-30 pin, iter-127 scout A1/B1) | done | 127 |
| 164 | test_iter124 EB10/EB12 de-flake: wait for A's `/reviews/by-book` park AND `GET /books/by-ids` before the write, so `write()`'s exact `['POST /reviews']` holds under load; test-only, oracles kept (OPERATOR 2026-11-30 hotfix pin, iter-128 scout A1/B1) | done | 128 |
| 165 | True `.d.ts` hover: `GatewayOptions`/`GatewayServer` TSDoc complete; `restBaseUrls` drops false "Library-only" (names `REST_BASE_URL_*`), TTL doc adds subset hits + single-flight; guard: "library-only" iff `OPTION_ENV` null (iter-130 scout B1) | done | 130 |
| 166 | Cross-route TTL row coverage: `/authors/by-ids` from fresh `/authors` page `.items`, `/books/by-ids` from fresh `/books/by-author` bodies, only when every id is found; book detail after SAMPLE 2 → 0 calls (iter-130 scout A1, iter-135 scout B1); author detail 1 → 0 | done | 135 |
| 167 | test_iter76 hops counted structurally (in-flight waves, 50 ms hold, min of 3); `<145 ms` sites → exact 2/3, `>=` kept; test-only (OPERATOR 2026-12-01 pin, iter-131 scout A0/B0) | done | 131 |
| 168 | test_iter78/81 hops counted structurally (reply-aware, 50 ms hold, min of 3); `<` sites → exact 1/2, `>=` kept + exact 3; test-only (OPERATOR 2026-12-01b pin, iter-132 scout A0/B0) | done | 132 |
| 169 | `DOWNSTREAM_ERROR` message uses the canonical `STATUS_CODES` reason phrase, never the backend's `statusText` (topology leak; iter-132 scout B1) | planned | — |
| 170 | Downstream 3xx never followed (`redirect: 'manual'`): every 3xx is `DOWNSTREAM_ERROR` + `extensions.status`, 0 calls to the `Location` origin, so forwarded headers and write bodies stay put; `/readyz` 503, check-backend FAIL (iter-133 scout A1) | done | 133 |
| 171 | check-backend names a 3xx route's resolved `Location` and the `REST_BASE_URL` to set (human + `--json` `redirect: {status, location, suggestedBaseUrl}`); clients, hooks, `/readyz` never see it (iter-134 scout A1) | done | 134 |
| 172 | Delete the dead validation→execute cache handshake (get/set, WeakMap, both `-1` sentinels, server.ts `cached` branch; fast path 0/12); static cost skip for variable/multi-op docs kept explicit and pinned (iter-135/141 scout A1) | done | 141 |
| 173 | TTL by-id miss indexes list bodies: each `ROW_SOURCES` entry keeps a row-id Set built once at fill, so `rowsFrom` parses only a body holding every id (miss at 1000 bodies: 1000 → 0 `JSON.parse`; iter-136 scout A1) | done | 136 |
| 174 | README §6 "what a read costs" TTL table (repeat 0, 50 cold → 3, after write 1, detail 0/0) checked row-by-row by a doc-test (iter-136 scout B1) | planned | — |
| 175 | Test harness pins client sockets to the wildcard's family (`setupFiles`: ipv6first + autoSelectFamily off; CLI-port helpers dial `localhost`), so a foreign `127.0.0.1:P` cannot shadow a PORT '0' gateway; test-only (OPERATOR 2026-12-03) | done | 137 |
| 176 | `Query.review(id)` / `reviews(ids)` over one batched `GET /reviews/by-ids`: addReview's id readable; 15 ids = 1 call (NAIVE 15), max 100 ids, `/reviews/by-ids` by-key TTL route cleared by `POST /reviews` (iter-137/138 scout A1) | done | 138 |
| 177 | Document that `npm start` listens on all interfaces (`::`), README + `RunningGateway.url` TSDoc, doc-test against `server.address()` (iter-137 scout A1) | planned | — |
| 178 | `check-backend` probes `/reviews/by-ids` as route 6 (seeded from `/reviews/by-book`, sentinel id when empty); a 404 or mis-keyed route FAILs, exit 1; `CONTRACT_ROUTES` 5 → 6; `/readyz` unchanged (iter-138 PM, iter-139 scout A1) | done | 139 |
| 179 | TTL answers `/reviews/by-ids` from fresh cached `/reviews/by-book` bodies (`ROW_SOURCES` entry; review detail after book detail 1 → 0) (iter-138 PM) | planned | — |
