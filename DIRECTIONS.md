# Foundry directions

foundry directions -- graphql-rest-gateway
  iter-154
    lenses: performance-and-throughput, narrative-and-docs
    - Candidate A1 -- Parse each cached body once: a warm TTL hit stops re-running JSON.parse and the contract check on every request (warm SAMPLE 211 → 183 µs, -13 %)
    - Candidate A2 -- Quality gate on vitest `pool: 'threads'`: full suite 30.0-30.4 s → 25.0-25.3 s (-17 %), module-collect 75 s → 45-47 s, one config key, 0 test edits
    - Candidate A3 -- Cheaper downstream transport: each sent call costs ~104-157 µs of gateway CPU through WHATWG `fetch`, vs ~69-94 µs through `node:http` with a keep-alive Agent
    - Candidate B1 -- The `authenticate` row says a verifier timeout "answers `UNAUTHENTICATED` at 0 calls"; for every ungated read it actually answers 200 with data, as an anonymous caller
    - Candidate B2 -- The GraphiQL docs say the bulk roots accept "at most 100 ids per request"; the cap is per field, and one request reads 900 ids at 1 call
    - Candidate B3 -- `npm start` prints `http://localhost:4000` but listens on every interface, and the stub `Bearer user:42:write` token writes from the network (row 177)
    winner: B1
    ship: pending (not yet decided)
  iter-153
    lenses: performance-and-throughput
    - Candidate A1 -- One `close()` rule: delete the idle fast path and `DrainAwareListener.idle()`, so every close takes the same path and sets `drained`
    - Candidate A2 -- One option-key table: `KNOWN_KEYS = Object.keys(OPTION_ENV)`, delete options.ts's 19-line `KNOWN_KEY_SET` Record (row 130)
    - Candidate A3 -- One by-id loader factory: `authorById` / `bookById` / `reviewById` share one `byId(fetch)` body in loaders.ts
    - Candidate B1 -- A review write stops discarding unrelated in-flight TTL fills: the next `authors { books }` read after a write that overlapped it goes from 2 calls / ~89 ms to 0 calls / ~2 ms
    - Candidate B2 -- Walk each fixed-cost operation once: the execute-time complexity walk re-measures an unchanged document on every request (about 100 µs per request on a 380-field document, about 20% of a warm reply)
    - Candidate B3 -- Compress small GraphQL replies synchronously: under host load, the threadpool hop makes a gzip reply cost 2.1-2.3× an identity reply (+387-514 µs), while `gzipSync` of the same 2.9 KB costs 31-34 µs
    winner: B1
    ship: PUSHED e4a515f
  iter-152
    lenses: integration-and-adoption, simplification-and-deletion
    - Candidate A1 -- OPERATOR pin 2026-12-10: the Shutdown headline and the server.ts WHY comment claim only what holds after `close()` resolves (optionally row 30 makes the strong claim true)
    - Candidate A2 -- The types an `authenticate` / `rateLimit` / `restBaseUrls` / `onDownstreamCall` author implements are importable by name from the package entry
    - Candidate A3 -- A closed gateway answers in the wire formats its consumers already parse: `/readyz` gets the documented `{"status":"unready","code":…}` body, and GraphQL routes get typed JSON plus `connection: close`
    - B1 -- OPERATOR 2026-12-10 pin: the Shutdown headline (README:205) and the server.ts WHY comment (669-671) claim only what holds after `close()` resolves
    - B2 -- One `close()` rule: delete the idle fast path and `DrainAwareListener.idle()`, so every `close()` sets `drained`
    - B3 -- Shrink the internal module surface: drop `export` from 30 src symbols that no other src, test, or benchmark file imports
    winner: A2
    ship: PUSHED aebb741
  iter-151
    lenses: hardening/DX, integration-and-adoption
    - Candidate A1 -- Nothing runs after `close()` resolves: a verdict that settles after the 5 s drain cap sends 0 downstream calls (row 188)
    - Candidate A2 -- `onDownstreamCall` "rejections are swallowed" is false for a cross-realm Promise: one such hook crashes the process (row 189)
    - Candidate A3 -- The shutdown refusal is the only untyped edge refusal: `gateway.fetch` after `close()` is a bare 503 with an empty body, no content-type and no retry-after
    - Candidate B1 -- The types an `authenticate` / `rateLimit` / `restBaseUrls` / `onDownstreamCall` author needs are importable by name from the package entry
    - Candidate B2 -- `npm start` can authenticate for real: `AUTH_KEYS_FILE` builds the shipped `authenticate` seam from a sha256(key) → `{userId, scopes}` table (row 144, re-proposed)
    - Candidate B3 -- Auth refusals speak HTTP: an all-refused `UNAUTHENTICATED` answers 401 + `WWW-Authenticate: Bearer`, an all-refused `FORBIDDEN` answers 403 `error="insufficient_scope", scope="write"` (row 141, re-proposed)
    winner: A1
    ship: PUSHED edbbb28
  iter-150
    lenses: new-capability, hardening/DX
    - Candidate A0 -- OPERATOR PIN 2026-12-08: a crafted native Promise skips async verdict validation; wrap it in a fresh Promise and pin concurrent per-request verdicts and abort-mid-verdict
    - Candidate A1 -- W3C trace context: an incoming `traceparent` reaches every downstream call as a child span under the client's trace id, and is never part of the cache key
    - Candidate A2 -- Owner-only `Mutation.updateReview(id: ID!, rating: Int, body: String): Review!`, so a reviewer can correct their review instead of stacking a second one
    - Candidate B0 -- OPERATOR 2026-12-08 pin: a crafted-species native Promise skips async verdict validation; wrap the verdict in a fresh Promise and pin concurrent verdict isolation and abort-while-pending
    - Candidate B1 -- Nothing runs after `close()` resolves: a verdict that settles after the drain cap must not send a single downstream call (async-auth follow-up, narrow slice of row 30)
    - Candidate B2 -- `onDownstreamCall` "rejections are swallowed" is false for a cross-realm Promise: one such hook crashes the process (row 73, hook-hygiene half)
    winner: A0
    ship: PUSHED ebc311c
  iter-149
    lenses: narrative-and-docs, new-capability
    - Candidate A1 -- GraphiQL docs say the bulk roots take "at most 100 ids per request", but one request reads 900 ids at 1 call: the cap is per field, and `maxComplexity` is the real request bound
    - Candidate A2 -- README §7 says a failing `Book.author` prefetch is "re-sent once (2 calls)", while §6 says the opposite; at HEAD it is sent once in 9 of 9 probes
    - Candidate A3 -- Row 184 left check-backend's scriptable contract describing a one-origin estate: the exit-code paragraph's "configuration error" omits `REST_BASE_URL_<FAMILY>`, yet `REST_BASE_URL_REVIEWS=ftp://x` exits 2
    - Candidate B1 -- Async edge verifier: `authenticate` may return a Promise, awaited once per edge request, so a real JWT/JWKS verifier can actually log callers in (row 143)
    - Candidate B2 -- W3C trace-context propagation: an incoming `traceparent` reaches every downstream call as a child span, and is never part of the cache key (first slice of row 10)
    - Candidate B3 -- Owner-only `Mutation.deleteReview(id: ID!): Review!`, the second write verb, at 1 downstream call; the deleted review is gone from every read shape in the same and later responses (row 107)
    winner: B1
    ship: PUSHED 43cb1da
  iter-148
    lenses: narrative-and-docs
    - Candidate A1 -- A review write keeps every cached `/reviews/by-ids` body that has no miss: 30 warm review permalinks after one write go from 30 re-read calls to 0
    - Candidate A2 -- A review write in flight discards unrelated cold fills: the next `authors{books}` read pays 2 calls / 87 ms instead of 0 / 1 ms
    - Candidate A3 -- Compress small replies synchronously: compression is 81 µs (32%) of a warm cached SAMPLE reply, and `gzipSync` saves about 24 µs of it
    - Candidate B1 -- Row 185 left 6 prose surfaces saying a review write clears all `/reviews/by-book` bodies, and two §8 bullets now contradict their own tests: fix them and add a guard derived from `WRITE_KEYS`
    - Candidate B2 -- README §8 names 79 of 111 test files and the gap is growing: index the 32 unnamed suites and guard set-equality with `test/*.test.ts`
    - Candidate B3 -- The cache's write-invalidation trust model is a design decision whose WHY lives only in a source comment: add a README §9 bullet and pin it to the exported tables
    winner: B1
    ship: PUSHED 8355ac4
  iter-147
    lenses: simplification-and-deletion
    - Candidate A1 -- One family resolver: `familyOf(path)` exported from rest-client.ts replaces check-backend's second copy of the "first path segment is the family" rule and its `as RestFamily` cast (REV iter-146 NIT 1)
    - Candidate A2 -- check-backend names each route once: delete `skip(...)` and its 3 hand-written tails; `report()` marks every route not yet reached as skipped, from `CONTRACT_ROUTES` order
    - Candidate A3 -- One by-id path: `notFound(type, id)` + `eachById` in resolvers.ts and one `byId(fetch)` loader factory in loaders.ts (iter-146 scout B1+B2, re-verified at HEAD)
    - Candidate B1 -- A review write clears only the written book's cached `/reviews/by-book` bodies: one write over a warm 15-book catalog goes from 15 re-read calls to 1
    - Candidate B2 -- Parse each TTL hit once: a warm 0-call SAMPLE re-parses and re-contract-checks 4.4 KB of cached bodies on every request, about 21.5 µs of 172 µs (12.5%)
    - Candidate B3 -- Compress small replies synchronously: gzip of the 2082 B SAMPLE reply costs 39.7 µs through the zlib threadpool vs 15.2 µs with `gzipSync`
    winner: B1
    ship: PUSHED 2d82109
  iter-146
    lenses: integration-and-adoption, simplification-and-deletion
    - Candidate A1 -- `check-backend` checks the estate `npm start` actually runs: honour `REST_BASE_URL_{AUTHORS,BOOKS,REVIEWS}` and check each route on its family's origin (row 154, last third)
    - Candidate A2 -- The old way's dead end points at the new way: `QUERY_TOO_LARGE` names the bulk by-ids roots (row 183)
    - Candidate A3 -- `npm start` can turn on the shipped per-caller rate limit: `RATE_LIMIT=<max>/<windowMs>` → `rateLimit`, fail-fast naming the variable (row 161)
    - Candidate B1 -- One by-id miss and one bulk-root body: `notFound(type, id)` replaces 2 helpers + 3 inline `Book … not found` throws, and `eachById` replaces the 3 hand-copied `authorsByIds`/`books`/`reviews` bodies
    - Candidate B2 -- One by-id loader factory: `authorById`/`bookById`/`reviewById` share one `byId(fetch)` body in loaders.ts (−8 lines, 3 copies of the "never-sent key is missing" rule → 1)
    - Candidate B3 -- Retire the hand-kept README test-count and coverage figures (row 116): delete 2 badge literals, the §8 "N tests across M files" literal, and the ~16 duplicate `it`s in 11 files that re-pin them
    winner: A1
    ship: PUSHED cebc6dc
  iter-145
    lenses: hardening/DX, integration-and-adoption
    - Candidate A1 -- OPERATOR pin row 182: pin the static-cost `usesVariables` skip with an admit/refuse test pair
    - Candidate A2 -- The execute-time complexity gate's boundary is unpinned: `cost >= maxComplexity` leaves the whole suite green (N5)
    - Candidate A3 -- Downstream 2xx byte cap as OPT-IN first (rows 39 + 54): unblock it by deferring the default decision
    - B0 -- OPERATOR pin row 182: pin the static cost skip's `usesVariables` disjunct
    - B1 -- `check-backend` is the last surface that ignores the split estate: it passes 6/6 while `/readyz` says 503 and every `reviews` field fails (row 154, check-backend half)
    - B2 -- The old way's dead end names the new way: the `QUERY_TOO_LARGE` refusal points at `authorsByIds(ids:)` / `books(ids:)` / `reviews(ids:)`
    winner: A1
    ship: PUSHED a6bc193
  iter-144
    lenses: new-capability, hardening/DX
    - Candidate A1 -- Bulk `Query.authorsByIds(ids: [ID!]!): [Author]!` over the one batched `/authors/by-ids`, a BY_ID_ROOTS member from day one
    - Candidate A2 -- `Query.viewer: Viewer` (`id: ID!`, `scopes: [String!]!`) at 0 downstream calls, `null` when anonymous
    - Candidate A3 -- Price a query without running it: an opt-in dry run returns `extensions.queryComplexity` plus the admission verdict at 0 downstream calls
    - Candidate B1 -- Downstream 2xx body byte cap: a REST body over `maxDownstreamResponseBytes` fails fast as typed `DOWNSTREAM_RESPONSE_TOO_LARGE` instead of being buffered whole (rows 39 + 54)
    - Candidate B2 -- Pin the `usesVariables` disjunct: dropping it leaves all 2876 tests green while refusing a legal variable query at 0 calls
    - Candidate B3 -- Probes are never cacheable: `/healthz` and `/readyz` send `cache-control: no-store` (row 61)
    winner: A1
    ship: PUSHED 90004b1
  iter-143
    lenses: narrative-and-docs, new-capability
    - Candidate A1 -- README §7 "Request batching" says a batch costs "the same as one merged query"; a mixed by-id + list batch costs 4 calls against 3 merged, and `maxDownstreamCalls: 3` refuses it while admitting the merged op
    - Candidate A2 -- README §7 says variable-dependent cost is judged "with their runtime values", but nothing fails when that stops being true: dropping the `usesVariables` disjunct stays green
    - Candidate A3 -- README §7 "Downstream call budget" contrasts 100/100 with "the legitimate nested sample query costs **351**"; the live cost is **356**, and test_iter59 pins the stale figure (row 29)
    - Candidate B1 -- Second write verb: owner-only `Mutation.deleteReview(id: ID!): Review!` → bundled `DELETE /reviews/:id` at 1 call, and the deleted row is gone from every cache shape in the same response (row 107)
    - Candidate B2 -- Rating summary as scalars: `Book.reviewCount: Int!` + `Book.averageRating: Float` from the one batched `/reviews/by-book` fetch, priced as scalars
    - Candidate B3 -- First argument pushdown: `authors(orderBy: AuthorOrder)` sent to the backend as `GET /authors?offset&limit&sort=name`, with cursors bound to the order
    winner: A1
    ship: PUSHED ff3eee2
  iter-142
    lenses: performance-and-throughput, narrative-and-docs
    - Candidate A1 -- TTL cache answers `/reviews/by-ids` from fresh cached `/reviews/by-book` bodies (row 179, re-measured at HEAD)
    - Candidate A2 -- Batch-wide lookahead gate: mixed opt-in HTTP batch `[author(id){books}, authors{…books}]` costs the merged op's 3 calls, not 4, and fits the budget the merged op fits (row 44)
    - Candidate A3 -- `ETag` + `If-None-Match` → 304 on successful GraphQL GET JSON replies (row 133)
    - Candidate B1 -- `npm start` prints `http://localhost:4000` but serves every interface: say so in README §3 and the `RunningGateway.url` TSDoc, and pin the prose to `server.address()` (row 177)
    - Candidate B2 -- README §7 "Request batching" says a batch costs "the same as one merged query"; a mixed by-id + list batch costs more and is refused under a budget the merged op fits
    - Candidate B3 -- README §8 "Testing" names 74 of 105 test files; 31 suites (test_iter03-65 and test_iter98-100) appear nowhere a reader looks: backfill the index and add a set-equality guard
    winner: A1
    ship: PUSHED 40f0521
  iter-141
    lenses: simplification-and-deletion, performance-and-throughput
    - Candidate A1 -- Delete the validation→execute cache handshake: 0 of 12 executions take its fast path. Prototype is −42 net src lines, 2816/2816 green; keep the sentinel's hidden second job as an explicit gate (row 172)
    - Candidate A2 -- check-backend names each route once: `step` makes the call itself and `skip` derives the not-yet-run tail from `CONTRACT_ROUTES` instead of 3 hand-written lists (fresh)
    - Candidate A3 -- One option-key table: `KNOWN_KEYS` = `Object.keys(OPTION_ENV)`, delete options.ts's 19-line `KNOWN_KEY_SET` Record (row 130)
    - Candidate B1 -- TTL cache answers `/reviews/by-ids` from fresh cached `/reviews/by-book` bodies (row 179)
    - Candidate B2 -- `ETag` + `If-None-Match` → 304 on successful GraphQL GET JSON replies (row 133, re-measured)
    - Candidate B3 -- Stale-while-revalidate for `downstreamCacheTtlMs` (row 134, re-measured)
    winner: A1
    ship: PUSHED 54c32f3
  iter-139
    lenses: hardening/DX, integration-and-adoption
    - Candidate A1 -- `check-backend` passes an estate whose `/reviews/by-ids` is missing or mis-keyed, and every `Query.review` then fails: probe the 6th route, seeded from `/reviews/by-book` (row 178)
    - Candidate A2 -- Write-path key parity: `addReview` refuses a `bookId` that every read already calls unsendable, at 0 calls instead of 1 POST (row 108, narrowed)
    - Candidate A3 -- `DOWNSTREAM_ERROR` stops echoing the backend's HTTP reason phrase to every client: build the message from `STATUS_CODES[status]` (row 169)
    - Candidate B1 -- The package entry exports `checkBackend` (plus the `CheckReport`/`RouteResult` types), so a programmatic `createGateway` user can pre-flight their backend from their own boot or CI without spawning the bin
    - Candidate B2 -- `npm start` can turn on the shipped per-caller rate limit: `RATE_LIMIT=<max>/<windowMs>` → `rateLimit`, fail-fast and naming the variable (row 161)
    - Candidate B3 -- TypeScript consumers can import the SDL contract types: a `graphql-rest-gateway/types` subpath exports the codegen output that is already built and published but blocked by the `exports` map (row 114)
    winner: A1
    ship: PUSHED cefaeb7
  iter-138
    lenses: new-capability, hardening/DX
    - Candidate A1 -- Refetch a review by id: `Query.review(id: ID!): Review` / `Query.reviews(ids: [ID!]!): [Review]!` over one batched `GET /reviews/by-ids` (PRODUCT row 176)
    - Candidate A2 -- Pre-flight a query's price: an opt-in dry run returns `extensions.queryComplexity` plus the admission verdict at 0 downstream calls, without running resolvers
    - Candidate A3 -- `Query.viewer { id scopes }`: the caller can ask who the edge thinks it is, at 0 downstream calls (`null` when anonymous)
    - Candidate B1 -- Write-path key parity: `addReview` refuses a `bookId` the read path already calls unsendable (`,`, empty, padded, over-length) at 0 calls, instead of spending a POST (row 108, narrowed)
    - Candidate B2 -- `DOWNSTREAM_ERROR` stops echoing the backend's HTTP reason phrase to every GraphQL client: build the message from `STATUS_CODES[status]` (row 169)
    - Candidate B3 -- Every edge refusal is browser-readable: the 413 `REQUEST_TOO_LARGE` carries the CORS headers the 200, the preflight and the 429 already carry (row 140, CORS half)
    winner: A1
    ship: PUSHED 4884027
  iter-137
    lenses: narrative-and-docs, new-capability
    - Candidate A0 -- OPERATOR PIN 2026-12-03: the PORT '0' flake is an address-family shadow; fix the test probes (test-only, no src change)
    - Candidate A1 -- `npm start` says `http://localhost:4000` but listens on every interface: document the real bind address and pin the prose to `server.address()`
    - Candidate A2 -- README §6 "what a read costs" TTL table, checked row by row by a doc-test (row 174, re-proposed)
    - Candidate B0 -- OPERATOR PIN 2026-12-03: fix the PORT '0' flake class in the test helpers (test-only, no src change)
    - Candidate B1 -- Refetch a review by id: `Query.review(id: ID!): Review` and `Query.reviews(ids: [ID!]!): [Review]!` over one batched `GET /reviews/by-ids`
    - Candidate B2 -- Pre-flight a query's price: an opt-in dry run returns `extensions.queryComplexity` and the admission verdict at 0 downstream calls
    - Candidate B3 -- Search authors at the source: `authors(nameContains: String, first, after, …)` pushed down as `GET /authors?…&q=`
    winner: A0
    ship: PUSHED 848e015
  iter-136
    lenses: performance-and-throughput, narrative-and-docs
    - Candidate A1 -- A by-id TTL miss parses every cached list body: index each `ROW_SOURCES` entry's row ids at fill time, so `rowsFrom` costs a Set lookup per entry instead of a `JSON.parse`
    - Candidate A2 -- Parse each TTL hit once: memoise the contract-read value per cache entry (deep-frozen) instead of re-running `JSON.parse` and the contract check on every hit
    - Candidate A3 -- Brotli at pinned quality 5 for clients that accept it (row 101): SAMPLE goes over the wire as 403 B instead of 488 B gzip, and instead of 2082 B identity for a `br`-only client
    - Candidate B1 -- The TTL cache's call-count promises are spread over 6 places and no test reads any of them: one §6 "what a read costs" table, checked by a doc-test that posts each row
    - Candidate B2 -- Two tests pin contradictory costs for the same query: README §7 says the nested sample "costs **351**" (test_iter59 pins `\b351\b`) while the live gateway and test_iter71 say 356 (row 29)
    - Candidate B3 -- The coverage claim is 12 points low and test_iter17 enforces the stale figure: make vitest's `coverage.thresholds` the single source and have the README cite it
    winner: A1
    ship: PUSHED 83c434e
  iter-135
    lenses: performance-and-throughput
    - Candidate A1 -- Delete the validation→execute cache handshake: its fast path is never taken (`validation-cache.ts` get/set, both `-1` sentinels, server.ts's `cached` branch). `depthLimit` stays.
    - Candidate A2 -- One structural hop counter for the tests: collapse the 3 copies of `countingBackend` + `minHops` (test_iter76/78/81) and their 2 different hop rules into one `test/support/hops.ts`
    - Candidate A3 -- One README test-count guard: delete the ~16 duplicate `it`s in 17 files that re-pin the badge / "N tests across M files" line, and keep test_iter104's equality guard
    - Candidate B1 -- Cross-route TTL row coverage: book detail after the dashboard is served at 0 downstream calls instead of 2 (row 166)
    - Candidate B2 -- Stale-while-revalidate: the first request after TTL expiry is answered from the expired entry while ONE background fill refreshes it (row 134)
    - Candidate B3 -- Compress small GraphQL replies synchronously: cut the per-reply gzip penalty (~85 µs at 0 downstream calls) by skipping the zlib threadpool hop under a size bound
    winner: B1
    ship: PUSHED 26cb49a
  iter-134
    lenses: integration-and-adoption, simplification-and-deletion
    - Candidate A1 -- `check-backend` names where a redirecting `REST_BASE_URL` points and the base URL to set instead: the on-ramp for estates that iter-133's `redirect: 'manual'` just broke
    - Candidate A2 -- `npm start` consults the shipped `onDownstreamCall` hook: `LOG_DOWNSTREAM_CALLS=json` writes one JSON line per downstream call to stderr (row 84)
    - Candidate A3 -- The SDL contract is importable by consumers: `graphql-rest-gateway/types` (codegen output) and `graphql-rest-gateway/schema.graphql` subpath exports (row 114, widened)
    - Candidate B1 -- One positive-integer rule: `maxBatchSize` and `maxDownstreamCalls` go through `options.ts` `assertPositiveInt`. Delete `server.ts`'s private `validateMaxBatchSize` and the duplicate boot-time `validateMaxDownstreamCalls` call (row 60)
    - Candidate B2 -- One option-key table: derive `KNOWN_KEYS` from `OPTION_ENV` and delete `options.ts`'s second `Record<keyof GatewayOptions, true>` (row 130)
    - Candidate B3 -- One single-flight registry: delete `DownstreamCache`'s private `fills` / `inFlight()` and build the gateway's one `InFlightCalls` whenever `coalesceInFlight || downstreamCacheTtlMs` (row 158)
    winner: A1
    ship: PUSHED c4db534
  iter-133
    lenses: hardening/DX, integration-and-adoption
    - Candidate A1 -- The gateway silently follows a REST backend's 3xx to any origin: forwarded headers, the review write body and a foreign body all cross. Send `redirect: 'manual'` and turn every 3xx into a typed `DOWNSTREAM_ERROR`
    - Candidate A2 -- `DOWNSTREAM_ERROR` stops echoing the backend's HTTP reason phrase; build the message from `STATUS_CODES[status]` (PRODUCT row 169)
    - Candidate A3 -- Retire the last hop-class wall-clock upper bounds: test_iter58 (3), test_iter63 (5) and test_iter70 (3) `toBeLessThan(<ms>)` sites move onto one shared reply-aware hop counter, plus a shrink-only ratchet
    - Candidate B1 -- `npm start` consults the shipped `onDownstreamCall` hook: `LOG_DOWNSTREAM_CALLS=json` writes one JSON line per downstream call to stderr (row 84)
    - Candidate B2 -- TypeScript consumers can import the SDL contract types: `graphql-rest-gateway/types` subpath exports the codegen output (row 114)
    - Candidate B3 -- `--help`/`-h` on both bins prints every environment variable and exit code, generated from `OPTION_ENV` + `FAMILY_ENV`, and exits 0 without booting (row 124)
    winner: A1
    ship: PUSHED 28f63c6
  iter-132
    lenses: new-capability, hardening/DX
    - Candidate A0 -- OPERATOR PIN 2026-12-01b: take test_iter78 (3 sites) and test_iter81 (6 + `ONE_HOP_MS`) off wall-clock `toBeLessThan` with iter-131's counting backend
    - Candidate A1 -- Cost preview (dry run): an opt-in request flag returns `extensions.queryComplexity` and the admission verdict at 0 downstream calls, without running resolvers
    - Candidate A2 -- Nested Relay page `Author.booksConnection(first, after)` sliced from the one batched `/books/by-author` fetch (row 106)
    - Candidate B0 -- OPERATOR 2026-12-01b pin: take test_iter78 (3 sites) and test_iter81 (6 + `ONE_HOP_MS`) off wall-clock `toBeLessThan` with iter-131's counting backend
    - Candidate B1 -- `DOWNSTREAM_ERROR` echoes the backend's HTTP reason phrase verbatim to every GraphQL client; send the canonical phrase for the status instead
    - Candidate B2 -- Finish the hop de-flake class: move test_iter58/63/70's 11 `toBeLessThan(<ms>)` sites onto a shared counting-backend helper, with a ratchet guard on new wall-clock upper bounds
    winner: A0
    ship: PUSHED 86600ce
  iter-131
    lenses: narrative-and-docs, new-capability
    - Candidate A0 -- OPERATOR PIN: count test_iter76's hops by structure instead of `< 145 ms`, then `git am` the row-165 patch unchanged
    - Candidate A1 -- README §8 and 6 hop-test docstrings say a loaded host "cannot turn it red"; iter 130 shows it can
    - Candidate A2 -- README coverage line claims ~84/86/89 %; pin it to a vitest `coverage.thresholds` floor (re-proposed, row-29 family)
    - Candidate B0 -- OPERATOR PIN: count test_iter76's hops by structure instead of `< 145 ms`, then `git am` the row-165 patch unchanged
    - Candidate B1 -- Nested Relay page `Author.booksConnection(first, after)` cut from the one batched `/books/by-author` fetch (row 106)
    - Candidate B2 -- Rating summary fields `Book.reviewCount: Int!` and `Book.averageRating: Float`, computed from the one batched `/reviews/by-book` fetch
    winner: A0
    ship: PUSHED 51ad4e8
  iter-130
    lenses: performance-and-throughput, narrative-and-docs
    - Candidate A1 -- Cross-route TTL row coverage: an id-read whose rows all sit in a fresh cached LIST body of the same family is served from it at 0 calls; book detail after SAMPLE 2 calls / ~110 ms → 0 / ~2 ms, author detail 1 → 0
    - Candidate A2 -- Quality gate on vitest `pool: 'threads'` (iter-129 B1, re-proposed): one config key; full-suite wall ~36-44 s → ~31 s and module-collect ~-40 %, 0 test edits
    - Candidate A3 -- `ETag` + `If-None-Match` → 304 on GraphQL GET JSON replies (row 133, re-measured): a repeat dashboard poll sends 2082 B (490 B gzip) today, target 0 body bytes
    - Candidate B1 -- The IDE hover lies: the shipped `GatewayOptions` TSDoc says `restBaseUrls` is "Library-only" (false since iter-122), its `downstreamCacheTtlMs` block leaves out iter-129's subset by-key hits, and 4 of the 18 members have no TSDoc at all
    - Candidate B2 -- README's coverage claims are 12 points stale: badge "~86 % lines" and §8 "~84 % statements / ~86 % lines / ~89 % functions" vs a live 96.58 / 98.05 / 97.53 %; make the claim a floor that `vitest` enforces
    - Candidate B3 -- README §8 "Testing" leaves 31 of 96 test files unnamed (test_iter03-65 and test_iter98-100), so a reader cannot find what pins a behaviour; backfill the index and add a set-equality guard
    winner: B1
    ship: REVERTED
  iter-129
    lenses: simplification-and-deletion, performance-and-throughput
    - Candidate A1 -- One admission rule: fold `depthLimit` into the cost rule, delete `security/depth-limit.ts`, and delete the validation→execute cache handshake, whose fast path is never taken (rows 59 + the iter-87 A2 "dead cache", re-measured)
    - Candidate A2 -- One positive-integer rule: `maxBatchSize`/`maxDownstreamCalls` use options.ts `assertPositiveInt`; delete server.ts `validateMaxBatchSize` and `createGateway`'s second `validateMaxDownstreamCalls` call (row 60, re-measured at cbefeb8)
    - Candidate A3 -- One codegen-drift guard: delete the 3 duplicate "re-run graphql-codegen, compare byte-for-byte" tests (test_iter71, iter78, iter83) and keep test_iter62's (row 115, re-measured)
    - Candidate B1 -- Quality gate on `pool: 'threads'`: one vitest config key cuts module-collect worker time ~40 % and full-suite wall ~36-44 s → ~31 s, with 0 test edits (row 99's topic, new mechanism)
    - Candidate B2 -- Per-key slices of batched by-key bodies (row 132, re-measured at cbefeb8): an author detail view after the dashboard costs 1 call / ~55 ms instead of 3 calls / 110 ms
    - Candidate B3 -- Stale-while-revalidate (row 134, re-measured at cbefeb8): opt-in `downstreamCacheStaleMs` makes the first SAMPLE after TTL expiry ~1 ms instead of 161 ms, still 3 calls per window
    winner: B2
    ship: PUSHED 33725b7
  iter-128
    lenses: integration-and-adoption, simplification-and-deletion
    - Candidate A1 -- OPERATOR HOTFIX pin: test_iter124 EB10 waits for BOTH of A's GETs before the write (test-only; every oracle kept)
    - Candidate A2 -- `check-backend` checks the split estate `npm start` already runs: honour `REST_BASE_URL_{AUTHORS,BOOKS,REVIEWS}`, check each contract route on its family's origin, and name that origin in `--json` (row 154, check-backend half)
    - Candidate A3 -- `npm start` can turn on the shipped per-caller `rateLimit`: `RATE_LIMIT=<max>/<windowMs>` → `rateLimit`, fail-fast and naming the variable (row 161)
    - Candidate B1 -- OPERATOR HOTFIX pin: test_iter124 EB10 waits for BOTH of A's GETs before the write (test-only; every oracle kept)
    - Candidate B2 -- One positive-integer rule: `maxBatchSize`/`maxDownstreamCalls` go through options.ts `assertPositiveInt`; delete server.ts's private `validateMaxBatchSize` and `createGateway`'s second `validateMaxDownstreamCalls` call (row 60, re-measured)
    - Candidate B3 -- Thirteen internal `export`s that nothing outside their module imports go back to module-private
    winner: A1
    ship: PUSHED cbefeb8
  iter-127
    lenses: hardening/DX, integration-and-adoption
    - Candidate A1 -- OPERATOR pin: take test_iter111 EB3 off the wall clock by faking only `Date` (test-only, every oracle kept)
    - Candidate A2 -- Snapshot, then validate: `createGateway` reads each option once, so an accessor cannot pass validation with one value and boot with another
    - Candidate A3 -- Write-path input parity: `addReview` refuses unsendable `bookId`s and a blank caller at 0 calls, as reads already do (row 108, re-measured)
    - Candidate B1 -- OPERATOR pin: take test_iter111 EB3 off the wall clock by faking only `Date` (test-only, every oracle kept)
    - Candidate B2 -- `npm start` can turn on the shipped per-caller `rateLimit`: `RATE_LIMIT=<max>/<windowMs>` → `rateLimit`, validated fail-fast and naming the variable (row 161)
    - Candidate B3 -- `check-backend` passes the split estate `npm start` already runs: honour `REST_BASE_URL_{AUTHORS,BOOKS,REVIEWS}` and check each contract route on its own family's origin (row 154, check-backend half)
    winner: A1
    ship: PUSHED cae978a
  iter-126
    lenses: new-capability, hardening/DX
    - Candidate A1 -- Serve-stale-on-error: opt-in `downstreamCacheStaleIfErrorMs` answers a GET from its last good TTL body when the REST backend fails, instead of `data:null`
    - Candidate A2 -- Second write verb: owner-only `Mutation.updateReview(id: ID!, rating: Int, body: String): Review!` sent to a bundled `PATCH /reviews/:id` at 1 call
    - Candidate A3 -- `Query.viewer`: the verified caller can ask who the gateway thinks it is (`id`, `scopes`) at 0 downstream calls, `null` when anonymous
    - B1 -- Options are fixed at `createGateway`: mutating the caller's `loaderOptions` / `restBaseUrls` object afterwards can no longer bring back N+1 or re-point traffic
    - B2 -- A backwards clock step can no longer lock a caller out for longer than one window: `rateLimit` clamps `retryAfterMs` to `windowMs` and treats `now < windowStart` as a window reset
    - B3 -- Every edge refusal is browser-readable: the 413 `REQUEST_TOO_LARGE` carries Yoga's CORS headers like the 429 already does, and both expose `retry-after` / their typed code to browser JS (row 140, CORS half)
    winner: B1
    ship: PUSHED 4b77934
  iter-125
    lenses: narrative-and-docs, new-capability
    - Candidate A1 -- The shipped `.d.ts` says `restBaseUrls` is "Library-only", but `npm start` has set it from `REST_BASE_URL_{AUTHORS,BOOKS,REVIEWS}` since iter-122, and the 4 headline `GatewayOptions` members have no TSDoc at all
    - Candidate A2 -- README §9 "Design decisions" has not recorded a decision since iter-114: 1 of 17 options appears there, and iter-124's route-scoped invalidation has no rationale anywhere a reader would look (row 121, re-scoped)
    - Candidate A3 -- Two false figures that old tests pin as literals: coverage "~84/86/89 %" (live 96.43/97.96/97.43 %) and §7's "nested sample costs 351" (live 501 / 356) (rows 29 + 116, re-measured)
    - Candidate B1 -- Per-caller edge rate limit: opt-in `rateLimit: { windowMs, max }` keyed on the verified caller refuses the excess with a typed `RATE_LIMITED` (HTTP 429 + `Retry-After`) at 0 downstream calls
    - Candidate B2 -- Retry-safe writes: `addReview(..., idempotencyKey: String)` replays the stored review to the same verified caller at 0 downstream calls instead of storing a duplicate (row 153)
    - Candidate B3 -- Automatic persisted queries: opt-in `persistedQueries` lets clients send a 64-hex sha256 instead of the query text, so a CDN-cacheable GET is 164 chars instead of 710 (row 137)
    winner: B1
    ship: PUSHED c23f2d4
  iter-124
    lenses: performance-and-throughput, narrative-and-docs
    - Candidate A1 -- Route-scoped write invalidation: after `addReview`, SAMPLE costs 1 call / ~57 ms instead of 3 calls / 166 ms (row 147, re-measured)
    - Candidate A2 -- TTL cache answers subset by-key reads from a cached batched body: a detail or shorter page after the dashboard costs 1 call instead of 3 (114 → ~55 ms; 170 → ~55 ms) (row 132, re-measured)
    - Candidate A3 -- Stale-while-revalidate for the TTL cache: the read right after expiry costs ~1 ms instead of 163 ms, with ONE background refresh per key (row 134, re-measured)
    - Candidate B1 -- "The nested sample query costs 351", but no shipped query costs 351: name the one sample and pin every README sample figure to a live run (row 29, re-measured)
    - Candidate B2 -- README §9 "Design decisions" records 1 of 17 options: write down the cross-request and split-estate decisions of iters 100-123, with a guard that every opt-in option has a §9 entry (row 121, re-scoped)
    - Candidate B3 -- The shipped `.d.ts` explains the newest options but not the headline API: 27 of 52 public exports and members have no TSDoc, including `createGateway`, `restBaseUrl`, `maxDepth`, `maxComplexity`, `close` and `NAIVE` (row 148, re-measured)
    winner: A1
    ship: PUSHED 56e0f11
  iter-123
    lenses: simplification-and-deletion, performance-and-throughput
    - Candidate A1 -- One single-flight registry: delete `DownstreamCache`'s private `fills`/`inFlight()`, and build the gateway's one `InFlightCalls` whenever `coalesceInFlight || downstreamCacheTtlMs` (row 158, re-proposed)
    - Candidate A2 -- One positive-integer rule: `maxBatchSize` and `maxDownstreamCalls` go through `options.ts` `assertPositiveInt`; delete `server.ts`'s private `validateMaxBatchSize` and the second boot-time `validateMaxDownstreamCalls` call (row 60)
    - Candidate A3 -- One option-key table: derive `KNOWN_KEYS` from the `OPTION_ENV` map and delete `options.ts`'s second `Record<keyof GatewayOptions, true>` table (row 130)
    - Candidate B1 -- Route-scoped write invalidation: `addReview` clears only `/reviews/by-book` reads, so the dashboard re-read after a write costs 1 call / ~55 ms instead of 3 calls / 161 ms (row 147, re-measured)
    - Candidate B2 -- `coalesceInFlight` on by default: a cold burst of 50 identical dashboard queries costs 3 backend calls instead of 150, with `coalesceInFlight: false` / `COALESCE_IN_FLIGHT=0` as the off-switch (fresh)
    - Candidate B3 -- One `/authors` page per offset per request: same-offset pages of different sizes (`top: authors(first:2)` + `all: authors(first:5)`, or a 2-op batch of them) share the larger fetch, 2 calls → 1 (fresh)
    winner: B3
    ship: PUSHED 2697f78
  iter-122
    lenses: integration-and-adoption, simplification-and-deletion
    - Candidate A1 -- `npm start` can run a split REST estate: `REST_BASE_URL_{AUTHORS,BOOKS,REVIEWS}` feed `restBaseUrls` and are validated like `REST_BASE_URL` (row 154, env part)
    - Candidate A2 -- `check-backend` passes a correct split estate: each contract route is checked on its own family's origin, and `--json` names the origin per route (row 154, check-backend part)
    - Candidate A3 -- The `npm start` boot log names the effective non-default options and warns on unknown gateway-prefixed env vars, so an operator can see an opt-in took effect (row 111, re-measured)
    - Candidate B1 -- One single-flight registry: delete `DownstreamCache`'s private `fills` registry, so a write has one in-flight map to cut instead of two
    - Candidate B2 -- One option-key list and one derived count guard: delete `KNOWN_KEY_SET` (row 130) and the 9 literal `17`/"seventeen" pins in 7 test files (row 156)
    - Candidate B3 -- One family→origin rule: `createGateway` resolves `restBaseUrls` once into one `RestOrigins` snapshot that both routing and `/readyz` read
    winner: A1
    ship: PUSHED 6292ed8
  iter-121
    lenses: hardening/DX, integration-and-adoption
    - Candidate A1 -- Read-your-write across requests under `coalesceInFlight`: a read sent after the caller's own `addReview` settles must not join a GET that was in flight before the write (row 151)
    - Candidate A2 -- `close()` aborts the downstream fetches its 5 s drain cap gives up on, so an embedder's process exits at about 5 s instead of 30 s (row 30, abort half)
    - Candidate A3 -- Adding a `GatewayOptions` key stops editing 7 old test files: replace the literal `17` and "seventeen" pins with one derived set-equality guard
    - Candidate B1 -- `npm start` can run a split REST estate: `REST_BASE_URL_{AUTHORS,BOOKS,REVIEWS}` feed the library's `restBaseUrls` (row 154, env part)
    - Candidate B2 -- `check-backend` passes a correct split estate: each contract route is checked on its own family's origin (row 154, check-backend part)
    - Candidate B3 -- `npm start` stops trusting forged bearer tokens: `AUTH_KEYS_FILE` builds the shipped `authenticate` seam (row 144, re-proposed)
    winner: A1
    ship: PUSHED 135225c
  iter-120
    lenses: new-capability, hardening/DX
    - Candidate A1 -- Serve-stale-on-error: opt-in `downstreamCacheStaleIfErrorMs` answers a GET from its last good TTL body when the REST backend is failing, instead of `data:null`
    - Candidate A2 -- Per-caller edge rate limit: opt-in `rateLimit: { windowMs, max }` keyed on the verified caller, refused as typed `RATE_LIMITED` (HTTP 429 + `Retry-After`) at 0 downstream calls
    - Candidate A3 -- Second write verb: owner-only `Mutation.updateReview(id: ID!, rating: Int, body: String): Review!` sent to a bundled `PATCH /reviews/:id` at 1 call, so the verified reviewer, and only they, can correct their review
    - Candidate B1 -- `/readyz` probes every distinct REST origin, so a split estate with a dead books or reviews service reports 503 instead of "ready"
    - Candidate B2 -- Options are fixed at `createGateway`: one validated, frozen snapshot, so mutating the caller's object cannot bring back N+1, skip validation or re-point traffic away from `/readyz`
    - Candidate B3 -- Adding a `GatewayOptions` key stops costing 6 old test files: replace the hand count pins ("seventeen", `toHaveLength(17)`) with one derived set-equality guard
    winner: B1
    ship: PUSHED ed210a6
  iter-119
    lenses: narrative-and-docs, new-capability
    - Candidate A1 -- The docs promise "a GET started after a write never joins a fill sent before it", but with `coalesceInFlight` on it does, so a caller's read right after its own `addReview` can miss that review
    - Candidate A2 -- GraphiQL's docs for the by-id roots and `authors` name none of the field-specific error codes they emit; make every root field's SDL description list its codes and pin that to live behaviour
    - Candidate A3 -- `package.json` has said 1.0.0 for all 81 commits while ~10 default-visible behaviour changes shipped. Add an "Upgrading" record of each change and its off-switch, with a guard that every default-ON option has an entry
    - Candidate B1 -- Split REST estates: `restBaseUrls: { authors?, books?, reviews? }` sends each resource family to its own origin, so one gateway can front a catalog service and a reviews service
    - Candidate B2 -- Retry-safe writes: `addReview(..., idempotencyKey: String)`, where a retry with the same caller and key returns the first review instead of storing a duplicate
    - Candidate B3 -- `@stream` on list fields (row 96), re-measured: one SDL line makes it work at unchanged call counts, but it gives no earlier first byte on any batched shape
    winner: B1
    ship: PUSHED 894a2fc
  iter-118
    lenses: narrative-and-docs
    - Candidate A1 -- A write clears only the cache entries it can change: after `addReview`, SAMPLE costs 1 call / ~57 ms instead of 3 / 173 ms, and an author detail costs 0 calls instead of 2 (fresh)
    - Candidate A2 -- Row 132, re-measured: the TTL cache answers per-key lookups from batched by-key bodies, so a detail view after the dashboard costs 1 call instead of 3 (118 ms → ~55 ms)
    - Candidate A3 -- Row 133, re-measured: `ETag` + `If-None-Match` → 304 on successful GraphQL GET JSON replies, so an unchanged repeat poll costs 0 body bytes instead of 2227 B (505 B gzip)
    - Candidate B1 -- The shared-cache and coalescing docs name the wrong switch: they say "no effect under NAIVE loaders", but the real gate is `loaderOptions.cache === false`, so `{ batch: true, cache: false }` silently gets no TTL cache and no coalescing
    - Candidate B2 -- The shipped `.d.ts` explains itself: 27 of 51 public exports and members have no TSDoc, including `createGateway`, `GatewayServer.close`, the required `restBaseUrl`, `maxDepth`/`maxComplexity` and `NAIVE`. A compiler-API guard keeps it at 0
    - Candidate B3 -- "What the gateway refuses by default": one README table of the 12 limits that apply without opt-in, with each one's error code and off-switch (or "fixed"), and a guard that pins every number to its exported source constant
    winner: B1
    ship: PUSHED 37bc042
  iter-117
    lenses: simplification-and-deletion, performance-and-throughput
    - A1 -- `maxBatchSize` and `maxDownstreamCalls` use the library's one `assertPositiveInt` rule: delete `validateMaxBatchSize` and the second boot-time `validateMaxDownstreamCalls` call (fresh)
    - A2 -- One `restBaseUrl` rule: CLI `readRestBaseUrl` calls the library validator and keeps only its `?`/`#` add-on (row 128)
    - A3 -- One "integer or off" rule: `readCompressMinBytes`/`readMaxRequestBytes` and `assertCompressMinBytes`/`assertMaxRequestBytes` collapse into `readIntOrOff(name, raw, min)` and `assertIntOrFalse(key, value, min)`
    - Candidate B1 -- Canonical id lists: the 4 batched by-key loaders send their ids sorted, so a reordered id set hits the shared TTL cache and in-flight coalescing (2 calls / 110 ms → 0 calls / ~1.3 ms)
    - Candidate B2 -- `ETag` + `If-None-Match` → 304 on successful GraphQL GET JSON replies: an unchanged repeat poll costs 0 body bytes instead of 2922 B (600 B gzip) (row 133)
    - Candidate B3 -- Stale-while-revalidate for `downstreamCacheTtlMs`: opt-in `downstreamCacheStaleMs` serves the expired body while ONE background fill per key refreshes it (expiry spike 181 ms → about 1-3 ms) (row 134)
    winner: B1
    ship: PUSHED f4296a2
  iter-116
    lenses: integration-and-adoption
    - Candidate A1 -- `npm start` can authenticate for real: an `AUTH_KEYS_FILE` API-key table wired to the shipped `authenticate` seam
    - Candidate A2 -- Auth refusals speak HTTP: 401 / 403 with RFC 6750 `WWW-Authenticate` (row 141)
    - Candidate A3 -- `check-schema --against <old.graphql> [--json]`: a breaking-change CI gate (row 142)
    - Candidate B1 -- Server-Timing reads `dur` from the REST client's own per-request sum: delete `DownstreamTiming`, the `timings` WeakMap and the hook-wrapping branch (row 131)
    - Candidate B2 -- One `restBaseUrl` rule: `npm start` / check-backend call the library's URL validator and keep only their query/fragment add-on (row 128)
    - Candidate B3 -- One "integer or off" rule: `readCompressMinBytes`/`readMaxRequestBytes` and `assertCompressMinBytes`/`assertMaxRequestBytes` collapse into `readIntOrOff(name, raw, min)` and `assertIntOrFalse(key, value, min)` (fresh)
    winner: B1
    ship: PUSHED 9dbdfd2
  iter-115
    lenses: hardening/DX, integration-and-adoption
    - Candidate A1 -- Downstream response byte cap: a REST 2xx body over `maxDownstreamResponseBytes` fails fast as typed `DOWNSTREAM_RESPONSE_TOO_LARGE` instead of being buffered whole (rows 39 + 54)
    - Candidate A2 -- The 413 `REQUEST_TOO_LARGE` that shipped in iter-114 becomes readable by a browser (CORS headers like any 200), and an aborted `gw.fetch` stops reading the body at once (REV iter-114 NITs 1-2)
    - Candidate A3 -- `@requiresScope` fails closed at schema build: a directive it cannot enforce (interface-field placement, a blank, comma- or space-padded scope) throws at boot naming `Type.field` instead of being a silent no-op (row 138)
    - Candidate B1 -- Pluggable edge auth: `createGateway({ authenticate })` lets an embedder's real token verification drive the shipped `UNAUTHENTICATED` / `@requiresScope` / `pii` gates
    - Candidate B2 -- Auth refusals speak HTTP: `UNAUTHENTICATED` → 401 and `FORBIDDEN` → 403 with an RFC 6750 `WWW-Authenticate: Bearer error="insufficient_scope", scope="write"` header
    - Candidate B3 -- `npm run check-schema -- --against <old.graphql> [--json]`: a CI gate that tells a gateway owner, before deploy, that an SDL edit breaks clients already moved over
    winner: B1
    ship: PUSHED 0477655
  iter-114
    lenses: new-capability, hardening/DX
    - Candidate A1: Automatic persisted queries (APQ): clients send a 64-hex sha256 instead of the query text, and a CDN-friendly GET fits in 164 chars instead of 710
    - Candidate A2: Relay refetch: `interface Node` + `Query.node(id)` / `nodes(ids)` resolved through the existing batched by-id loaders (row 49)
    - Candidate A3: Retry-safe writes: `addReview(..., idempotencyKey: String)` replays the stored review at 0 downstream calls instead of creating a duplicate (row 107)
    - Candidate B1 -- Request-body byte cap (`maxRequestBytes`, default ON at 1 MiB): an oversized POST gets a typed HTTP 413 before it is buffered or parsed, instead of costing +225 MB RSS and still executing (row 35)
    - Candidate B2 -- Downstream response byte cap: a 2xx REST body over `maxDownstreamResponseBytes` fails fast as typed `DOWNSTREAM_RESPONSE_TOO_LARGE` instead of being buffered whole (rows 39 + 54)
    - Candidate B3 -- The `@requiresScope` gate fails closed at schema build: a directive it cannot enforce (on an interface field, or an empty/blank scope) throws at boot instead of being a silent no-op
    winner: B1
    ship: PUSHED 58778ee
  iter-113
    lenses: narrative-and-docs, new-capability
    - Candidate A1 -- README §9 Design decisions stops at iter-82: write down the cross-request and HTTP trade-offs shipped since, and add a guard that every opt-in `GatewayOptions` key has a §9 entry
    - Candidate A2 -- Coverage figures are 11 pp stale and an old test forbids correcting them: re-measure, correct the badge and §8, and re-pin to a checked tolerance
    - Candidate A3 -- README §8 has no test bullet for 3 shipped options (graphqlEndpoint, compression, coalesceInFlight), and 31 of its 81 test files are named nowhere: backfill and guard
    - Candidate B1 -- Retry-safe writes: `addReview(..., idempotencyKey: String)` returns the stored review at 0 downstream calls on a retry instead of creating a duplicate
    - Candidate B2 -- Scope-gated writes: `addReview` requires the `write` scope, so a read-only token gets a typed `FORBIDDEN` at 0 downstream calls instead of writing
    - Candidate B3 -- Live updates: `Subscription.reviewAdded(bookId: ID!): Review!` over the existing SSE path, fed by every `addReview` this gateway sends
    winner: B2
    ship: PUSHED cadadda
  iter-112
    lenses: performance-and-throughput, narrative-and-docs
    - Candidate A1 -- Stale-while-revalidate for the shared TTL cache: after expiry, readers get the expired body at 0 waited calls while ONE background fill per key refreshes it (expiry SAMPLE 173.6 ms → about 3 ms)
    - Candidate A2 -- The TTL cache answers per-key lookups from batched by-key bodies: a detail view after the dashboard costs 1 call instead of 3 (111 ms → about 55 ms), and a reordered subset costs 0 (row 132, which subsumes row 119)
    - Candidate A3 -- Quality-gate wall clock: prebundle the inlined graphql/Yoga chain with `deps.optimizer.ssr` (20.6 s → 18.8 s wall, 90 → 79 s CPU, 0 test edits; row 99, re-measured)
    - Candidate B1 -- The `restBaseUrl` row in the GatewayOptions reference states the iter-109 credential refusal, and a guard ties every row to what `createGateway` actually throws
    - Candidate B2 -- README §6 and §10 tell the cross-request story that iters 100-111 shipped: the architecture map stops saying "one HTTP call per invocation", and §10 stops listing shipped work as future
    - Candidate B3 -- The coverage figures in the badge and §8 are 11 pp stale. Correct them from a measured run, and make `npm run coverage` fail when the README drifts
    winner: B2
    ship: PUSHED a207f96
  iter-111
    lenses: performance-and-throughput
    - Candidate A1 -- One `restBaseUrl` rule (row 128): `npm start` and check-backend call the library validator, and keep only their query/fragment add-on
    - Candidate A2 -- One option-key list: `createGateway`'s known-key table is derived from `OPTION_ENV`, deleting the second `Record<keyof GatewayOptions, …>` copy
    - Candidate A3 -- Server-Timing reads its duration from the REST client's own stats: delete `DownstreamTiming`, the `timings` WeakMap and the hook-wrapping branch
    - Candidate B1 -- `downstreamCacheTtlMs` misses are single-flight: a cold burst of 50 SAMPLE queries costs 3 downstream calls, not 150, and so does every burst after a TTL expiry
    - Candidate B2 -- The TTL cache reuses batched by-key bodies per key: a detail view after the dashboard costs 1 call / about 55 ms instead of 3 calls / 111 ms
    - Candidate B3 -- `ETag` + `If-None-Match` on GraphQL GET JSON replies: an unchanged repeat poll gets a 304 with 0 body bytes instead of 2082 B (488 B gzip)
    winner: B1
    ship: PUSHED 8c9b224
  iter-110
    lenses: integration-and-adoption, simplification-and-deletion
    - Candidate A1 -- Opt-in `Server-Timing` header (`serverTiming` / `SERVER_TIMING=1`), so browser devtools and APM/RUM agents can see the downstream cost of a GraphQL reply
    - Candidate A2 -- The `npm start` boot log names the effective configuration (one `Options:` line generated from `OPTION_ENV`), so an operator can see that an opt-in took effect (row 111)
    - Candidate A3 -- The README's two-terminal on-ramp, `npm run backend`, follows the same fail-fast env contract as `npm start` and prints the exact next commands
    - Candidate B1 -- One `@skip`/`@include` predicate: the `@defer` accept guard reuses lookahead's `isIncluded` instead of keeping its own copy
    - Candidate B2 -- One `restBaseUrl` rule: `npm start` and check-backend call the library's URL validator and keep only their query/fragment add-on
    - Candidate B3 -- Delete the hand-kept README test-count and coverage figures, and the `it`s that pin them
    winner: A1
    ship: PUSHED 2912041
  iter-109
    lenses: integration-and-adoption
    - Candidate A1 -- Load de-flake, round 2: resample test_iter76's 2-hop `< 145` ms bounds alone, and make test_iter80 EB8's CLI `< 5000` ms bound load-robust
    - Candidate A2 -- A `REST_BASE_URL` (or `restBaseUrl`) containing credentials is refused at boot with the secret redacted, instead of being printed and then failing every query as `DOWNSTREAM_UNREACHABLE` (row 112)
    - Candidate A3 -- CI runs the product's own quality gate: `npm run typecheck` in ci.yml, named in README, with a guard that the workflow runs every command in the gate (row 53, typecheck half)
    - Candidate B1 -- `check-backend --writes`: the pre-flight covers the write route that `addReview` depends on, so a read-only backend no longer passes 5/5 and then turns every review into a false `NOT_FOUND` (row 110)
    - Candidate B2 -- `--help` on both installed bins prints every environment variable, generated from the shipped `OPTION_ENV` map, and exits 0 without booting
    - Candidate B3 -- Embedders reuse the CLI's env contract: the entry exports `optionsFromEnv(env)` (and `OPTION_ENV`), and `startFromEnv` calls it, so there is one reader path (row 113)
    winner: A2
    ship: PUSHED f9b6944
  iter-107
    lenses: unknown
    - Candidate A1 -- OPERATOR PIN: de-flake the suite's absolute wall-clock assertions so `npm test` stays green under full-suite load, and write the load-invariance rule into §8 with a guard
    - Candidate A2 -- The product's own quality gate appears nowhere a reader or CI looks: README never says `npm run typecheck`, §3 says `npm run build` "Type-check + emit", and the CI badge's workflow never type-checks test/
    - Candidate A3 -- README §6 says `rest-client.ts` makes "one HTTP call per invocation"; since iter-100/105 an invocation can cost 0 calls. Redraw the bottom of the map and pin the sentence to behaviour (row 120)
    - Candidate B1 -- OPERATOR PIN: de-flake the suite's absolute wall-clock assertions so the full suite stays green under load (do not touch 106's guard)
    - Candidate B2 -- Retry-safe writes: `addReview(..., idempotencyKey: String)` returns the stored review at 0 downstream calls on a retry instead of creating a duplicate
    - Candidate B3 -- Live updates: `Subscription.reviewAdded(bookId: ID!): Review!` over the existing SSE path, fed by every `addReview` sent through this gateway
    winner: A1
    ship: PUSHED a60d50b
  iter-106
    lenses: performance-and-throughput, narrative-and-docs
    - A1 -- Admission refuses repeated same-response-name selections before graphql-js's quadratic overlap rule, so a 2.2 KB request costs about 0.5 ms instead of 130 ms and that shape's throughput goes from 11 to over 1 000 req/s
    - A2 -- Canonical downstream key: sort and dedupe the id-list query params before building the URL, so a reordered read hits the shared TTL cache and coalesces (1 call / 16 ms → 0 calls / 1.3 ms)
    - A3 -- Row 37, re-scoped: charge spec-validation work per edge HTTP request under `maxBatchSize`, so one batched POST cannot hold the event loop for seconds (50 docs: 6.0 s → about 0.3 s)
    - Candidate B1 -- README §10 "What I'd do next" presents two shipped features as future work: the shared entity cache (iter-105 `downstreamCacheTtlMs`) and the per-call tracing seam (`onDownstreamCall`, still mis-named as `/__stats`). Re-tell §10 and guard every seam it names
    - Candidate B2 -- README §6 Architecture says `rest-client.ts` makes "one HTTP call per invocation", but since iter-100/105 one invocation can make 0 calls (a coalesced join or a TTL hit). Redraw the bottom of the map with the two cross-request layers, and pin that sentence to behaviour
    - Candidate B3 -- README §9 Design decisions stops at iter-82. None of the cross-request trade-offs shipped since (in-flight coalescing, the shared TTL cache, compression without `br`, the `@defer` 406 instead of buffering, never coalescing a POST) is recorded as a decision. Add them, with a guard that every opt-in option has a §9 entry
    winner: A1
    ship: PUSHED bcb46cb
  iter-105
    lenses: simplification-and-deletion, performance-and-throughput
    - Candidate A1 -- Delete the hand-maintained README test-count and coverage figures (2 badges, the §8 "N tests across M files" literal, the §8 coverage line) and the 19 `it`s in 14 files that pin them, one of which forbids fixing a figure that is 11 pp stale
    - Candidate A2 -- `check-backend` probes through the gateway's own data sources: delete its second copy of the 5 route paths and query-param names (row 63)
    - Candidate A3 -- `npm start` mounts `gateway.nodeListener` instead of building a second drain-aware listener: delete the CLI's duplicate `createDrainAwareListener`, its `shuttingDown` flag, `FLUSH_TIMEOUT_MS` and the second `flushed()` deadline
    - Candidate B1 -- Opt-in shared TTL for downstream GETs (`downstreamCacheTtlMs`, row 9 shared half): a repeat SAMPLE read within the TTL goes from 3 calls and 43 ms to 0 calls and 0.5 ms
    - Candidate B2 -- One batched POST cannot freeze the event loop: token budget per edge HTTP request under `maxBatchSize` (row 37), a 200-doc cap-sized batch answers in about 150 ms (at most 4 docs validated, about 34 ms each) instead of stalling every caller for 6.8 s
    - Candidate B3 -- Brotli at a pinned quality 5 for clients that accept it (row 101): SAMPLE goes over the wire as 403 B instead of 488 B (−17 %) for about 8 µs more CPU
    winner: B1
    ship: PUSHED 2190630
  iter-104
    lenses: integration-and-adoption), simplification-and-deletion
    - Candidate A1 -- The `npm start` boot log names the effective configuration, so an operator can see that `COALESCE_IN_FLIGHT=1` took effect, and it never prints REST_BASE_URL credentials
    - Candidate A2 -- TypeScript consumers can import the codegen contract types: `import type { Book, Review, MutationAddReviewArgs, Resolvers } from 'graphql-rest-gateway/types'`
    - Candidate A3 -- Embedders reuse the CLI's fail-fast env contract: exported `optionsFromEnv(env)` returns the same validated `GatewayOptions` that `npm start` builds
    - Candidate B1 -- One git-free content guard for the N+1 oracle replaces 18 "n-plus-1 is byte-identical to HEAD" copies (row 77), so the suite passes outside a git checkout
    - Candidate B2 -- One positive-integer rule: `maxBatchSize` and `maxDownstreamCalls` go through options.ts `assertPositiveInt`, and the private `validateMaxBatchSize` and the caller-less `RestClient.resetStats()` are deleted (row 60)
    - Candidate B3 -- One codegen-drift guard replaces 4 copies that each re-run graphql-codegen (iter62, 71, 78, 83)
    winner: B1
    ship: PUSHED 688f213
  iter-103
    lenses: hardening/DX, integration-and-adoption
    - Candidate A1 -- Admission control stops pricing selections `@skip`/`@include` excludes (row 69): `@include(if:$details)` with `$details:false` costs what the executor runs
    - Candidate A2 -- `close()` aborts the downstream fetches its 5 s drain cap gives up on (row 30, abort half), so SIGTERM really ends work at 5 s
    - Candidate A3 -- A downstream 2xx body over a byte cap fails fast as typed `DOWNSTREAM_RESPONSE_TOO_LARGE` instead of being buffered whole (row 39)
    - Candidate B1 -- `npm start` can turn on the shipped opt-ins: `COALESCE_IN_FLIGHT` (row 100) and `COMPRESS_MIN_BYTES`, fail-fast validated, plus a guard that every `GatewayOptions` key is either mapped to an env var or declared library-only
    - Candidate B2 -- `check-backend` covers the write path: an opt-in `--writes` probe sends `POST /reviews` a deliberately invalid body and requires the contract's 400, so a read-only legacy backend fails pre-flight instead of making `addReview` claim real books do not exist
    - Candidate B3 -- TypeScript consumers can import the codegen'd contract types: `import type { Book, Review, MutationAddReviewArgs, Resolvers } from 'graphql-rest-gateway/types'` (and the core shapes from the entry)
    winner: B1
    ship: PUSHED d578b54
  iter-102
    lenses: new-capability, hardening/DX
    - Candidate A1 -- Second write verb: `Mutation.deleteReview(id: ID!): Review!` → bundled `DELETE /reviews/:id` at 1 call, auth-gated, read-your-write (row 107)
    - Candidate A2 -- HTTP-cacheable GET reads: SDL `@cacheControl(maxAge: Int)` hints → `cache-control` on GraphQL GET replies (row 105)
    - Candidate A3 -- Filtered nested reviews: `Book.reviews(minRating: Int)` keeps rating ≥ N after the one batched fetch, before `orderBy`/`first`
    - Candidate B1 -- Write-path input parity: `addReview` refuses unsendable ids and blank callers at 0 calls, as reads already do (REV iter-101 NITs 1-2)
    - Candidate B2 -- The `@defer` accept guard refuses only defers the executor will run: it honours `@skip`/`@include` (row 95)
    - Candidate B3 -- Options are fixed at boot: `createGateway` snapshots `opts`, so mutating the caller's object cannot 500 every request, bring back N+1, or re-point traffic (row 50, snapshot half)
    winner: B2
    ship: PUSHED e35167b
  iter-101
    lenses: unknown
    - Candidate A1 -- README §8 Testing stopped at iter-97: the last 3 shipped features have no test bullet, and 31 of 69 test files are named nowhere in §8. Backfill the bullets and add a guard that every test file is named
    - Candidate A2 -- §6 says a shared loader would "leak one user's data into another user's response", and nothing explains why opt-in `coalesceInFlight` (cross-request sharing) does not. Write the decision into §6/§9, correct §10's cache bullet, and add a doc-test for the mixed-auth case
    - Candidate A3 -- Nothing runs the README Programmatic-usage snippet, and PRODUCT row 46 still says it "hangs >30 s today". Add a doc-test that executes the block as written, and correct the stale roadmap rows (46, 55)
    - Candidate B1 -- The gateway's first write path: `Mutation.addReview(bookId: ID!, rating: Int!, body: String!): Review!` proxied to `POST /reviews`, with the request's reviews-by-book key cleared so the same response shows the write
    - Candidate B2 -- HTTP-cacheable GET reads: SDL `@cacheControl(maxAge: Int)` hints give GET query replies `cache-control: public, max-age=N` (the minimum over the resolved fields), `private` when the request carries `authorization`, and no header otherwise
    - Candidate B3 -- Nested Relay pagination: `Author.booksConnection(first: Int, after: String): BookConnection!` pages an author's books with cursors, sliced from the one batched `/books/by-author` fetch (0 extra calls)
    winner: B1
    ship: PUSHED a3fb371
  iter-100
    lenses: performance-and-throughput
    - Candidate A1 -- Brotli at a pinned quality: `accept-encoding: br` makes SAMPLE 599 → 478 B (-20 %) and a 60-root reply 706 → 504 B (-29 %) at about the same CPU as gzip
    - Candidate A2 -- Opt-in in-flight coalescing across concurrent edge requests (row 65): a burst of 50 SAMPLE queries costs about 3 downstream calls instead of 150
    - Candidate A3 -- Quality-gate collect cut (row 99), re-specified with DETERMINISTIC acceptance: prebundle the inlined graphql/Yoga chain so collect drops from 37.2 s of worker time and gate wall from 18.7 s
    - Candidate B1: The README's word "sample" refers to three different queries, so its byte, cost and call figures cannot be checked. Name the one query behind each figure (`BENCHMARK_QUERY`) and check all three against a live run
    - Candidate B2: README §6 Architecture covers only the resolve half. Nine modules every request passes through are named nowhere in the README. Add the edge pipeline and guard that every gateway module is named
    - Candidate B3: The compression decisions are recorded only in the foundry log. README §9 should say why `br` is not offered and why SSE goes out with `content-encoding: none`, with a doc-test that keeps the second claim true
    winner: A2
    ship: PUSHED a968d68
  iter-99
    lenses: simplification-and-deletion, performance-and-throughput
    - Candidate A1 -- One positive-integer rule: `maxBatchSize` goes through options.ts `assertPositiveInt`, server.ts's private `validateMaxBatchSize` is deleted, and so is the uncalled `RestClient.resetStats()` (row 60, batch half)
    - Candidate A2 -- One README options-table drift guard: replace the 4 copies of "the table has exactly N rows" with 1 check derived from the `GatewayOptions` known-keys map
    - Candidate A3 -- One content guard for the N+1 oracle replaces the `git show HEAD:` / `git status` byte-copies scattered across old tests (row 77)
    - Candidate B1 -- The quality gate's test half drops from about 21.8 s to about 15.1 s wall (-31 %) with a config-only change: prebundle the inlined GraphQL dependency chain once, and start the slowest files first
    - Candidate B2 -- Compress GraphQL responses the client accepts: SAMPLE 2082 → 488 B (-77 %), a 60-root dashboard 15 994 → 1 040 B (-93 %), for about 0.25-0.35 ms CPU per request (row 66)
    - Candidate B3 -- Opt-in in-flight coalescing of identical downstream GETs across concurrent edge requests: a burst of 50 SAMPLE queries costs 3 downstream calls instead of 151 (row 65)
    winner: B2
    ship: PUSHED 31b3099
  iter-98
    lenses: integration-and-adoption
    - Candidate A1 -- A host-prefixed mount works for every method: a `graphqlEndpoint` option (`GRAPHQL_PATH` for `npm start`) makes GET queries, EventSource SSE and GraphiQL answer at, for example, `/api/graphql`, not POST alone
    - Candidate A2 -- `/readyz` can say "ready" in front of an auth-required legacy backend: an opt-in probe credential (`readinessHeaders`, `READYZ_HEADERS` for `npm start`) is sent only on the probe's single call (row 57)
    - Candidate A3 -- `npm start` consults the shipped pre-flight: `PREFLIGHT=warn|fail` runs `checkBackend` before listening, so a dead or off-contract `REST_BASE_URL` is named at boot instead of on the first query (row 41)
    - Candidate B1 -- One drain owner: `npm start` mounts `gateway.nodeListener`, and `close()` becomes a single `settleWithin` over fetches and then writes, deleting the CLI's second listener and the `inFlight`/`drainResolve` counter machinery
    - Candidate B2 -- One content guard for the N+1 oracle replaces about 20 `git show HEAD:` / `git status` byte-copies, which catch a committed weakening only 2 times out of 25 and turn the suite red outside a git checkout (row 77)
    - Candidate B3 -- One positive-integer rule: `maxBatchSize` goes through options.ts `assertPositiveInt`, server.ts's private `validateMaxBatchSize` is deleted, and so is `RestClient.resetStats()`, which has no callers (row 60, batch half, plus an iter-92 B3 rider)
    winner: A1
    ship: PUSHED 3457e47
  iter-97
    lenses: hardening/DX, integration-and-adoption
    - Candidate A1 -- `close()` cancels what drain cannot finish: an in-flight `/readyz` aborts at once, and leftover downstream fetches abort at the 5 s cap, so the process exits in about 5 s instead of 30.5 s (row 30, abort half)
    - Candidate A2 -- The `@defer` accept guard honours `@skip`/`@include` the way it already honours `@defer(if:false)` (row 95)
    - Candidate A3 -- Request-body byte cap: `maxRequestBytes` refuses an oversized POST with HTTP 413 at 0 downstream calls before it is buffered (row 35)
    - Candidate B1 -- `gateway.nodeListener` works inside an existing Fastify or Express app: it reads a body the host framework already parsed (`req.body`) instead of answering an empty 400, and README gains a tested "Embed in an existing server" recipe
    - Candidate B2 -- One importable error-code vocabulary: frozen `GATEWAY_ERROR_CODES` and `type GatewayErrorCode` from the entry, with `DownstreamCallEvent.errorCode` narrowed from `string | null` (row 58)
    - Candidate B3 -- The gateway mounts under an existing service's path: a `graphqlEndpoint` option (`GRAPHQL_PATH` for `npm start`) makes GET, POST and GraphiQL all answer at, e.g., `/api/graphql`, instead of POST-only by accident
    winner: B1
    ship: PUSHED ccdf7c6
  iter-96
    lenses: new-capability, hardening/DX
    - Candidate A1 -- `@stream` on list fields: one SDL line streams list items over the row 93 multipart/SSE path at unchanged calls, and a JSON-only client gets a typed 406 at 0 calls
    - Candidate A2 -- HTTP-cacheable reads: SDL `@cacheControl(maxAge:)` hints make GET query replies carry `cache-control: public, max-age=N`, or `private` when the request is authenticated
    - Candidate A3 -- Nested Relay pagination: `Author.booksConnection(first, after, orderBy): BookConnection!` pages an author's books with cursors, built from the one batched `/books/by-author` fetch (0 extra calls)
    - Candidate B1 -- A client that disconnects stops costing downstream calls: the edge request's abort signal reaches `RestClient`'s fetch
    - Candidate B2 -- The `@defer` accept guard refuses only defers the executor will actually run: it honours `@skip`/`@include`
    - Candidate B3 -- Options are validated for the gateway's lifetime: `createGateway` snapshots `opts`, so mutating the caller's object after boot cannot bypass validation or bring back N+1 (row 50, snapshot half)
    winner: B1
    ship: PUSHED 3d50b9f
  iter-95
    lenses: narrative-and-docs, new-capability
    - Candidate A1 -- Re-derive the README figures the suite pins as stale literals (coverage "~84/86/89%" against a measured 94.45/95.92/95.65 %, and §7's "351" against a live 356), and replace each literal pin with a check against its source (row 29)
    - Candidate A2 -- The §3 "Other entry points" table omits half of the product's own quality gate (`npm run typecheck`) and iter-94's `npm run bench:listener`, and says `npm run build` "type-checks" when it checks only `src/`. test_iter80 pins the stale table byte-for-byte. Replace that pin with a guard: every `package.json` script has a row, and every row names a real script
    - Candidate A3 -- The Programmatic-usage snippet no longer hangs (it exits 0 in 0.83 s, measured), but PRODUCT.md row 46 still says "hangs >30 s today", and nothing runs the block. Add a doc-test that executes the README snippet as written and close row 46
    - Candidate B1 -- Incremental delivery: the SDL declares `@defer`, so a client gets the fast part of a query after 1 hop (54 ms) instead of waiting for all 3 (158 ms), at an unchanged downstream call count
    - Candidate B2 -- The gateway's first write path: `Mutation.addReview(bookId: ID!, rating: Int!, body: String!): Review!` proxied to `POST /reviews`, with the request's `reviewsByBookId` key cleared so the same response shows the write
    - Candidate B3 -- Relay refetch: `interface Node { id: ID! }` on Author and Book, plus `Query.node(id: ID!): Node` / `nodes(ids: [ID!]!): [Node]!`, resolved by probing both by-id loaders in one tick, so any N ids cost at most 2 calls in 1 hop (row 49)
    winner: B1
    ship: PUSHED a3eff7c
  iter-94
    lenses: performance-and-throughput, narrative-and-docs
    - Candidate A1 -- Re-land iter-93's `nodeListener` direct chunk writes (+13 pp edge throughput) with the throughput claim moved OUT of vitest into `npm run benchmark`; the suite keeps only deterministic pins
    - Candidate A2 -- The quality gate's critical path drops from about 20 s to about 9 s wall: `test_iter61`'s sleep-bound shutdown tests run concurrently, each on its own backend and gateway
    - Candidate A3 -- The lookahead gate is computed once per execution, not on every by-id root and every `Book.author` resolve (row 67): about −18 % wall on a 60-root dashboard at an unchanged call count
    - Candidate B1 -- Two README figures the suite pins as stale literals: coverage under-claims by ~10 pp ("~84/86/89%" vs measured 95.5/96.65/96.7%) and §7 says the sample query "costs **351**" while the live gateway reports 356. Re-derive both and replace each literal pin with a check against its source (row 29)
    - Candidate B2 -- README §4 says its benchmark transcript is "from a real `npm run benchmark` run", but the block is not what the command prints. Regenerate it and pin it with an in-process doc-test that masks the timings
    - Candidate B3 -- README §10 calls the bundled backend's `/__stats` counter the OpenTelemetry "placeholder seam", contradicting §7 Observability, which documents `onDownstreamCall` as the operator per-call hook. Fix the bullet (row 80) and guard that every seam §10 names is exported by the package
    winner: A1
    ship: PUSHED 8aef7b5
  iter-93
    lenses: simplification-and-deletion), performance-and-throughput)
    - Candidate A1 -- `npm start` mounts `gateway.nodeListener` and delegates its drain to `gateway.close()`, deleting the CLI's private second copy of the drain-aware listener
    - Candidate A2 -- One drain primitive: `close()` is `settleWithin([...fetches, ...writes], 5 s)`, deleting the `inFlight` counter, `drainResolve`, the per-phase deadline arithmetic and the listener's `flushed()`/`idle()` pair
    - Candidate A3 -- `RestClient` shrinks: one transport `try` around fetch + 2xx body (iter-90's `bodyText` helper deleted) and the caller-less `resetStats()` deleted
    - Candidate B1 -- `gateway.nodeListener` stops costing 27 % edge throughput against `createServer(gw.yoga)`: write the response body chunks directly instead of `pipeline(Readable.from(body), res)`
    - Candidate B2 -- The lookahead gate is computed once per execution, not on every by-id root and every `Book.author` resolve (row 67): −18 % wall on a 60-root dashboard at an unchanged call count
    - Candidate B3 -- Compress GraphQL responses the client accepts (row 66): the 5-author page goes from 2 067 B to 480 B on the wire (−77 %) for about 16 µs CPU
    winner: B1
    ship: REVERTED
  iter-92
    lenses: integration-and-adoption, simplification-and-deletion
    - Candidate A1 -- Library embedders get the drain-aware Node listener: `gateway.nodeListener` (the bridge `npm start` already uses), and README stops telling them to mount the raw `gateway.yoga`, which keeps answering 200 after `close()`
    - Candidate A2 -- `--help` / `-h` on both installed bins prints every environment variable the command reads (name, default, bound) and exits 0, with a guard that fails when `parseEnv` reads a variable the help omits
    - Candidate A3 -- `check-backend --json` gives each route a machine-readable `code`, using the gateway's own vocabulary, so CI scripts stop regex-matching `problem` prose (iter-91 B1, deferred, not rejected)
    - Candidate B1 -- One drain primitive: `gateway.close()` waits on a `Set` of in-flight fetches via the same `settleWithin` that `http-adapter.ts` already ships, so the iter-91 hand-written copy goes away
    - Candidate B2 -- One transport `try` in `RestClient.send`: read the 2xx body inside the same `try` that wraps `fetch`, and delete iter-90's `bodyText` helper and its second `fetchFailure` call site
    - Candidate B3 -- Delete `RestClient.resetStats()`, a public method with zero callers anywhere
    winner: A1
    ship: PUSHED 84bd22f
  iter-91
    lenses: hardening/DX, integration-and-adoption
    - Candidate A1 -- `close()` is idempotent and lets the process exit once drained: no 5 s orphan drain timer, and a second `close()` cannot strand the first (row 30, timer and shared-drain half)
    - Candidate A2 -- A 2xx body the gateway cannot decode (corrupt `content-encoding`) is `DOWNSTREAM_BAD_RESPONSE`, not `DOWNSTREAM_UNREACHABLE`, for clients, `onDownstreamCall` and `/readyz`
    - Candidate A3 -- Only cursors the gateway issued are accepted: `decodeCursor` requires `encodeCursor(n) === cursor`, so lenient forms fail `BAD_CURSOR` at 0 calls (row 45, cursor-validation half)
    - Candidate B1 -- `check-backend --json` gives each route a machine-readable `code`, using the same vocabulary the gateway and `/readyz` already emit, so CI scripts stop regex-matching free-text `problem` strings
    - Candidate B2 -- `check-backend` honours the `DOWNSTREAM_TIMEOUT_MS` that `npm start` reads, so a green pre-flight means the gateway will not time out, and a bad value exits 2 like it does for `npm start` (row 42, timeout half)
    - Candidate B3 -- The package entry exports `checkBackend` (with the `CheckReport`/`RouteResult` types and `CONTRACT_ROUTES`), so a programmatic `createGateway` user can pre-flight their backend in their own boot code
    winner: A1
    ship: PUSHED b183854
  iter-90
    lenses: new-capability, hardening/DX
    - Candidate A1 -- Bulk `Query.authorsByIds(ids: [ID!]!): [Author]!`, the author twin of the shipped `books(ids:)`, in `BY_ID_ROOTS` from day one
    - Candidate A2 -- Filtered nested reviews: `Book.reviews(minRating: Int)` keeps only reviews rated at least N, applied after the one batched fetch and before `orderBy`/`first`
    - Candidate A3 -- Relay refetch: `interface Node { id: ID! }` on Author and Book + `Query.node(id: ID!): Node` / `nodes(ids: [ID!]!): [Node]!`, resolved by probing both by-id loaders, so any N ids cost at most 2 downstream calls in 1 hop (row 49)
    - Candidate B1 -- A 2xx whose body stalls or resets mid-read fails as typed `DOWNSTREAM_TIMEOUT` / `DOWNSTREAM_UNREACHABLE`, so clients and `/readyz` agree (row 54, behaviour half, no byte cap)
    - Candidate B2 -- Admission prices what execution runs: complexity and depth skip selections excluded by `@skip`/`@include`, for literals at validation and variables at execute time (row 69)
    - Candidate B3 -- Only cursors the gateway issued are accepted: `decodeCursor` requires an exact round-trip, so `""`, `offset:1abc`, `offset:2.9`, `offset:01` and padded or garbage base64 fail `BAD_CURSOR` at 0 calls (row 45, cursor-validation half)
    winner: B1
    ship: PUSHED bf88f82
  iter-89
    lenses: unknown
    - Candidate A1 -- Stale README figures that tests pin as literals: "351" and coverage "~84/86/89%" are re-derived, and each literal pin is replaced by a check against its source (row 29)
    - Candidate A2 -- The README Programmatic-usage snippet exits when run as written, and a doc-test runs the block itself (row 46)
    - Candidate A3 -- README §4's "real `npm run benchmark` run" transcript matches what the benchmark prints, and a doc-test regenerates it with the timings masked
    - Candidate B1 -- Ordered nested lists: `Author.books(first, orderBy: BookOrder)` / `Book.reviews(first, orderBy: ReviewOrder)`, sorted after the one batched fetch
    - Candidate B2 -- Bulk `Query.authorsByIds(ids: [ID!]!): [Author]!`, the author twin of the shipped `books(ids:)`, in `BY_ID_ROOTS` from day one
    - Candidate B3 -- Aggregates priced as scalars: `Book.reviewCount: Int!`, `Book.averageRating: Float`, `Author.bookCount: Int!`, from the already-batched child lists
    winner: B1
    ship: PUSHED 02f7fb4
  iter-88
    lenses: performance-and-throughput, narrative-and-docs
    - Candidate A1 -- `authors(last: N)` ("latest N") costs 1 downstream call and 1 serial hop on a warm gateway, not 2: a gateway-scoped `total` hint lets the tail be read directly and confirmed by the page's own `total`
    - Candidate A2 -- Contained `/authors` windows share one downstream call: `count+top3` 2 → 1 call, `top3+top10` 2 → 1, and `count+last3` 3 calls / 2 hops → 1 call / 1 hop
    - Candidate A3 -- Compress GraphQL responses the client accepts: the 10-author page goes from 1197 B to 371 B on the wire (−69 %) through the zero-dependency `useContentEncoding` already installed with Yoga (row 66)
    - Candidate B1 -- The pagination contract tells the truth in both places a client reads it: README §7 drops "out-of-range cursors surface `BAD_CURSOR`" (they return a 200 empty page), and the GraphiQL-visible SDL stops saying an edge cursor is only for `after`
    - Candidate B2 -- The README's Programmatic-usage snippet exits when run as written, and a doc-test runs the block itself (row 46)
    - Candidate B3 -- Stale figures locked in by tests: re-derive "351" and the coverage numbers, and replace the literal pins with checks against their sources (row 29)
    winner: B1
    ship: PUSHED 03cc65c
  iter-87
    lenses: simplification-and-deletion, performance-and-throughput
    - Candidate A1 -- One execute-phase result writer: fold `downstreamCallsPlugin` and `badUserInputPlugin` into `queryComplexityPlugin`, so each operation's result is rebuilt once instead of three times
    - Candidate A2 -- Delete the dead validation-to-execute cache only: remove `ValidationResult`'s WeakMap get/set, both `-1` sentinels and server.ts's never-taken `cached` branch, and keep `depthLimit` and `complexityLimit` as two separate rules
    - Candidate A3 -- Delete the reserved `requireAuth` helper and the never-emitted `UNAUTHENTICATED` code, plus the README sentence that apologises for them, as the declared prerequisite of row 58
    - Candidate B1 -- The `books(ids:)` bulk root joins the lookahead: its `reviews` (and `Book.author → books`) start in tick 0, so 5 measured shapes lose one serial hop at an unchanged call count
    - Candidate B2 -- Contained `/authors` windows share one downstream call: `c: authors{totalCount}` + `top: authors(first:3)` costs 1 call, not 2
    - Candidate B3 -- The quality gate's critical path drops from about 17 s to about 12 s: `test_iter61`'s 7 sleep-bound shutdown tests stop running back to back
    winner: B1
    ship: PUSHED 75704b6
  iter-86
    lenses: integration-and-adoption, simplification-and-deletion
    - Candidate A1 -- CI consults the quality bar: the workflow runs `npm run typecheck` and `npm run benchmark -- --threshold 3`, and the benchmark exits 2 on an unknown or malformed flag (row 53)
    - Candidate A2 -- Every error a client receives carries a machine-readable `extensions.code` from one importable vocabulary: variable-coercion errors get `BAD_USER_INPUT`, and the entry exports `type GatewayErrorCode` (row 58, widened)
    - Candidate A3 -- The pre-flight works against an authenticated legacy backend: `check-backend --header 'Name: value'` (repeatable) sends operator credentials on all 5 contract calls and never prints them (row 42, auth half)
    - Candidate B1 -- One admission rule, no cache handshake: fold `depthLimit` into the cost rule and delete `depth-limit.ts`, the per-document `cost`/`depth` cache and both `-1` sentinels. The cache never hits today, so behaviour is unchanged.
    - Candidate B2 -- One sendable-key gate in `loaders.ts`: collapse `fetchSendable` + `indexBy` + `groupBy` + the 2 post-filter ternaries into one `fetchByKey(keys, fetch, keyOf)` helper. `isSendableKey` is consulted at 1 site, not 5.
    - Candidate B3 -- Delete the reserved `requireAuth` helper and its never-emitted `UNAUTHENTICATED` code, plus the README sentence that apologises for them, before an error-code vocabulary freezes a code that no request can receive
    winner: A2
    ship: PUSHED 3315f25
  iter-85
    lenses: hardening/DX, integration-and-adoption
    - Candidate A1 -- By-id keys the REST list syntax cannot carry safely (contain `,`, are empty or padded, or exceed a length cap) resolve per-item `NOT_FOUND` at 0 downstream calls, instead of smuggling a batch past the 100-id cap or poisoning their honest siblings (row 83, widened)
    - Candidate A2 -- Admission skips what execution skips: complexity and depth honour `@skip`/`@include`, literal and variable alike, so the Apollo/Relay conditional-field idiom is priced by what runs (row 69)
    - Candidate A3 -- The quality gate is green outside a git checkout and catches a COMMITTED weakening of the N+1 test: one content guard replaces the git-HEAD pins on `test/n-plus-1.test.ts` (row 77)
    - Candidate B1 -- The SDL contract can be imported by name from the installed package: `exports` gains `./schema.graphql` + `./package.json`, and the entry re-exports a realm-free `typeDefs` string (row 52)
    - Candidate B2 -- CI enforces the stated quality bar: the workflow runs `npm run typecheck` and `npm run benchmark -- --threshold 3`, and the benchmark exits 2 on an unknown or malformed flag (row 53)
    - Candidate B3 -- The operator CLI consults the shipped `onDownstreamCall` hook: `LOG_DOWNSTREAM_CALLS=json` makes `npm start` / `npx graphql-rest-gateway` write one JSON line per downstream REST call to stderr
    winner: A1
    ship: PUSHED eca2592
  iter-84
    lenses: new-capability, hardening/DX
    - Candidate A1 -- Ordered nested lists: `Author.books(first, orderBy: BookOrder)` / `Book.reviews(first, orderBy: ReviewOrder)`, sorted after the one batched fetch
    - Candidate A2 -- Bulk `Query.authorsByIds(ids: [ID!]!): [Author]!` — the author twin of the shipped `books(ids:)`
    - Candidate A3 -- Filtered nested list: `Book.reviews(minRating: Int)`, applied after the one batched fetch and before `first`
    - Candidate B1 -- A by-id key that the REST list syntax cannot carry verbatim (it contains `,`, or is empty or padded) resolves `NOT_FOUND` at 0 downstream calls, instead of smuggling a whole batch past the 100-id cap and the cost model
    - Candidate B2 -- A 2xx whose body stalls or resets mid-read fails as typed `DOWNSTREAM_TIMEOUT` / `DOWNSTREAM_UNREACHABLE` for clients and `onDownstreamCall` (row 54, behaviour half, no byte cap)
    - Candidate B3 -- The suite runs green outside a git checkout and catches a COMMITTED weakening of the N+1 test: replace the 5 git-HEAD pins on `test/n-plus-1.test.ts` / `test/` with the one content guard that already exists (row 77)
    winner: A1
    ship: PUSHED 68bf329
  iter-83
    lenses: narrative-and-docs, new-capability
    - Candidate A1 -- README §7 "Request batching" promises a batch costs "the same as one merged query", but a mixed by-id + list batch costs 4 calls against the merged 3, and `maxDownstreamCalls: 3` refuses the batch while it admits the merged op. Disclose it and pin it with a prose==oracle test
    - Candidate A2 -- README §10 names the bundled backend's `/__stats` counter as the OpenTelemetry "placeholder seam", contradicting §7 Observability, which says `onDownstreamCall` is that seam. Fix §10 (row 80) and guard every named seam against what the package exports
    - Candidate A3 -- The GraphiQL-visible SDL still describes one-directional paging: `AuthorEdge.cursor` says "pass as `after` to page forward", and every `PageInfo` field has no description, although since iter-71 an edge cursor and `startCursor` are valid `before` values
    - Candidate B1 -- Ordered nested lists: `Author.books(first, orderBy: BookOrder)` / `Book.reviews(first, orderBy: ReviewOrder)`, sorted after the one batched fetch, so "latest N books" and "top review" screens become expressible at an unchanged call count
    - Candidate B2 -- Variable-driven bulk lookup `Query.books(ids: [ID!]!): [Book]!` (order-preserving, `null` + per-item `NOT_FOUND` for a missing id, max 100 ids, priced by list length), one downstream call through the existing by-id loader
    - Candidate B3 -- Aggregate fields `Book.reviewCount: Int!`, `Book.averageRating: Float` and `Author.bookCount: Int!`, computed from the already-batched child lists at 0 extra downstream calls
    winner: B2
    ship: PUSHED e651602
  iter-82
    lenses: performance-and-throughput, narrative-and-docs
    - Candidate A1 -- Batch-wide lookahead gate: a mixed opt-in HTTP batch `[author(id){books}, authors{…books}]` costs the merged operation's 3 calls, not 4 (row 44)
    - Candidate A2 -- Contained `/authors` windows share one downstream call: `c: authors{totalCount}` + `top: authors(first:3)` costs 1 call, not 2
    - Candidate A3 -- The lookahead gate runs once per execution, not per by-id root and per `Book.author` resolve (row 67): −20…−29% wall at 120 roots, which iter-81 made worse
    - Candidate B1 -- "The cost model is a conservative upper bound" is false, and inverted, for nested lists without `first`: re-tell it in README §7, §9 and the complexity.ts doc comment, and pin the measured counter-example
    - Candidate B2 -- README §7 claims a failing `Book.author` prefetch is "re-sent once (2 calls)", but it is sent exactly once (the services.ts comment says so too). Fix that sentence, the stale §8 iter-70 off-case list and PRODUCT row 55's premise, and pin all of it with the shipped `onDownstreamCall` oracle
    - Candidate B3 -- §10 names the retired `/__stats` counter as the OpenTelemetry seam; since iter-77 the seam is `onDownstreamCall` (§7 and PRODUCT row 10 already say so). Fix it, and guard that every "seam" the README names is something the package actually exports or serves
    winner: B1
    ship: PUSHED e0d824f
  iter-81
    lenses: simplification-and-deletion, performance-and-throughput
    - Candidate A1 -- One probe responder: `/healthz` and `/readyz` served by one plugin from one route table and one JSON-response builder (delete `healthzPlugin`)
    - Candidate A2 -- One execute-phase extensions writer: fold `downstreamCallsPlugin` into `queryComplexityPlugin`'s `onExecuteDone`, so each operation's result is rebuilt once instead of twice
    - Candidate A3 -- `check-backend` goes through the gateway's own data sources instead of re-spelling the 5 REST routes and their query-param names
    - Candidate B1 -- A list root whose subtree never reaches the prefetched loader keeps the lookahead: "detail + count" screens drop from 3 serial hops to 2 at the same call count (row 64)
    - Candidate B2 -- Batch-wide lookahead gate: a mixed opt-in HTTP batch stops paying +1 downstream call over the merged operation, at unchanged wall time (row 44)
    - Candidate B3 -- The lookahead gate is computed once per operation, not once per by-id root and per `Book.author` resolve (row 67): about −25% wall on wide by-id dashboards, unchanged below 15 roots
    winner: B1
    ship: PUSHED e762111
  iter-80
    lenses: integration-and-adoption, simplification-and-deletion
    - Candidate A1 -- The published package can run what the README tells operators to run: `bin` entries for the gateway and `check-backend` (`npx graphql-rest-gateway`, `npx graphql-rest-gateway-check-backend`)
    - Candidate A2 -- A per-request correlation id: echo or mint `x-request-id` on the response and put `requestId` on every `onDownstreamCall` event (row 72)
    - Candidate A3 -- Probes are never cacheable: `/healthz` and `/readyz` send `cache-control: no-store` (row 61)
    - Candidate B1 -- One admission rule: delete `security/depth-limit.ts` and the `depth: -1` sentinel, so cost and depth come from ONE `measureOperation` walk per operation
    - Candidate B2 -- One positive-integer rule for every numeric `createGateway` option: delete `validateMaxBatchSize` (server.ts:74) and `validateMaxDownstreamCalls` (rest-client.ts:47) in favour of options.ts's `assertPositiveInt`
    - Candidate B3 -- Replace the scattered "`n-plus-1.test.ts` unmodified vs git HEAD" guards with ONE content guard, so the suite runs outside a git checkout
    winner: A1
    ship: PUSHED 1a83b9d
  iter-79
    lenses: hardening/DX, integration-and-adoption
    - Candidate A1 -- Admission prices the clamped page size: `first`/`last` count as `min(n, 100)` for `authors`, `books` and `reviews`, so a query is never refused for rows the gateway would never fetch (row 74)
    - Candidate A2 -- A 2xx whose body stalls or resets mid-read fails as typed `DOWNSTREAM_TIMEOUT` / `DOWNSTREAM_UNREACHABLE`, not "Unexpected error." (row 54, behaviour half; no byte cap)
    - Candidate A3 -- `close()` lets the process exit as soon as the drain finishes, and concurrent `close()` calls share one drain (row 30, behaviour half)
    - Candidate B1 -- `npm start` consults the shipped `onDownstreamCall` hook: `LOG_DOWNSTREAM_CALLS=json` writes one JSON line per downstream REST call
    - Candidate B2 -- `npm start` opt-in boot pre-flight `PREFLIGHT=warn|fail` that runs the shipped `checkBackend` before listening (row 41)
    - Candidate B3 -- `/readyz` works against an authenticated backend: an opt-in, operator-owned readiness credential (`readinessHeaders` / `READYZ_HEADERS`), and the 503 body names the downstream status (row 57)
    winner: A1
    ship: PUSHED 15583d2
  iter-78
    lenses: new-capability, hardening/DX
    - Candidate A1 -- Bounded nested lists: `Author.books(first: Int)` / `Book.reviews(first: Int)`, sliced after the batched fetch (row 48)
    - Candidate A2 -- `onDownstreamCall` events carry per-request correlation: a `requestId` (gateway-generated, or taken from an opt-in validated header) echoed in the response, plus `operationName` when unambiguous (row 72)
    - Candidate A3 -- Opt-in shared cross-request entity cache (`entityCacheTtlMs`): a repeat by-id query within the TTL makes 0 downstream calls (row 9)
    - Candidate B1 -- Response keys follow the query's selection order at every level, not resolver completion order (row 68, widened: it is nested and deterministic, not 19/20 at the root)
    - Candidate B2 -- A 2xx whose body stalls or resets mid-read fails as typed `DOWNSTREAM_TIMEOUT` / `DOWNSTREAM_UNREACHABLE`, not "Unexpected error." (row 54, behaviour half; no byte cap)
    - Candidate B3 -- Request-body byte cap: HTTP 413 before the body is parsed (`maxRequestBytes`, finite default) (row 35)
    winner: A1
    ship: PUSHED dc1322e
  iter-77
    lenses: narrative-and-docs, new-capability
    - Candidate A1 -- README §7 says a failing `Book.author` prefetch is "re-sent once (2 calls)"; it is sent exactly once and always has been. Fix that sentence and the stale §8 lookahead off-case list, and close row 55
    - Candidate A2 -- The README's Programmatic usage snippet still never exits: add `await app.close()` and run the snippet itself as a doc-test (row 46)
    - Candidate A3 -- Stale figures pinned as literals: coverage badge and §8 say ~84/86/89 % (live 95.23/96.38/96.61 %); §7 says the sample query "costs 351" (live 501 for the §3 sample, 356 for the benchmark). Re-derive both and replace the literal pins (row 29)
    - Candidate B1 -- Relay global object identification: `interface Node` + `Query.node(id: ID!)` / `nodes(ids: [ID!]!)`, refetched through the existing batched by-id loaders (row 49)
    - Candidate B2 -- Bounded nested lists: `Author.books(first: Int)` / `Book.reviews(first: Int)`, sliced after the batched fetch (row 48)
    - Candidate B3 -- Operator-side downstream call hook: `createGateway({ onDownstreamCall })` receives `{ route, status, durationMs, errorCode, outcome }` for every REST call (row 10, dependency-free first slice)
    winner: B3
    ship: PUSHED 0ffeb67
  iter-76
    lenses: performance-and-throughput, narrative-and-docs
    - Candidate A1 -- Re-land iter-75's root-fragment / root `__typename` lookahead (3 serial hops → 2, same call count); it lost only to a reviewer auth outage
    - Candidate A2 -- Opt-in in-flight coalescing of identical downstream GETs across concurrent edge requests (thundering herd: 100 → 2 calls at 50 concurrent)
    - Candidate A3 -- Compress GraphQL responses when the client accepts it (10-author page: 2002 → 359 bytes on the wire, −82%)
    - Candidate B1 -- The README's Programmatic usage snippet never exits: add `await app.close()` and run the snippet as a doc-test
    - Candidate B2 -- Two §7 failure-contract sentences are false at HEAD: out-of-range cursors and body-stall timeouts. Rewrite them to the measured behaviour and pin each with a behaviour test
    - Candidate B3 -- The suite pins two false figures as literals (coverage ~84/86/89 % vs 95.3/96.3/96.6 %; "sample query costs 351" vs 501/356). Re-derive both and replace the literal pins with live checks
    winner: A1
    ship: PUSHED 0bb8e0f
  iter-75
    lenses: simplification-and-deletion, performance-and-throughput
    - Candidate A1 -- `check-backend` calls the gateway's own data sources instead of re-spelling the 5 routes and their query params, so a green check is about the requests the gateway actually sends
    - Candidate A2 -- One in-flight tracker: `gateway.close()` reuses http-adapter's `Set` + `settleWithin`, deleting the counter + single `drainResolve` slot (row 30)
    - Candidate A3 -- One probe-route responder: `/healthz` and `/readyz` served from one route table with one JSON-response builder (delete `healthzPlugin`)
    - Candidate B1 -- Root fragments and root `__typename` keep the lookahead: same operation, 3 serial hops → 2 at the same call count
    - Candidate B2 -- A list root that never reaches the prefetched loader no longer turns lookahead off ("current item + count" dashboards)
    - Candidate B3 -- Mixed opt-in HTTP batch costs +1 downstream call versus the merged operation (roadmap row 44)
    winner: B1
    ship: unknown
  iter-74
    lenses: simplification-and-deletion
    - Candidate A1 -- `GET /readyz`: a readiness probe that checks the downstream, so a load balancer stops sending traffic to a gateway whose REST backend is down or breaks the contract
    - Candidate A2 -- The typed error-code vocabulary is importable: `GATEWAY_ERROR_CODES` (frozen) + `type GatewayErrorCode` from the package entry, with a README §7 code table guarded against the source
    - Candidate A3 -- The SDL contract is importable by name: `exports` gains `./schema.graphql` (+ `./package.json`), and the entry re-exports a realm-free `typeDefs` string (row 52)
    - Candidate B1 -- One admission rule: delete `depth-limit.ts` and the `-1` sentinel protocol, so the cost and depth checks come from one `measureOperation` walk per document
    - Candidate B2 -- One in-flight tracker: `gateway.close()` reuses the `Set` + `settleWithin` rule that `http-adapter.ts` already ships, deleting the counter + single `drainResolve` slot (and closing row 30)
    - Candidate B3 -- One positive-integer rule for every numeric `createGateway` option: delete `validateMaxBatchSize` (server.ts) and `validateMaxDownstreamCalls` (rest-client.ts) in favour of options.ts's `assertPositiveInt`
    winner: A1
    ship: PUSHED 92c797f
  iter-73
    lenses: integration-and-adoption
    - Candidate A1 -- Options validated for the gateway's lifetime: snapshot `opts` at construction and reject unknown `loaderOptions` keys (row 50)
    - Candidate A2 -- A 2xx downstream body that breaks the REST contract fails as a typed `DOWNSTREAM_BAD_RESPONSE`, checked by the same row reader `check-backend` already uses (optionally widened with row 39's byte cap)
    - Candidate A3 -- Cursors are canonical or `BAD_CURSOR`: reject `""`, trailing junk, fractions and unsafe integers, and an empty page never claims `hasPreviousPage: true` with `startCursor: null` (row 45, behaviour half)
    - Candidate B1 -- The SDL contract is importable by name: export `./schema.graphql` (and `./package.json`) in the package `exports` map, plus a realm-free `typeDefs` string from the entry
    - Candidate B2 -- CI enforces the product's own gates: add `npm run typecheck`, and make "Prove the N+1 fix" actually able to fail (`benchmark --threshold`, unknown benchmark flags rejected with exit 2)
    - Candidate B3 -- `check-backend` can check an authenticated backend: repeatable `--header 'name: value'`, names validated by the shipped `validateForwardHeaders` (row 42, auth half)
    winner: A2
    ship: PUSHED 1664d6a
  iter-72
    lenses: new-capability, hardening/DX
    - Candidate A1 -- Relay global object identification: `interface Node` + `Query.node(id: ID!)` (and `nodes(ids:)`), with Author and Book refetched through the existing batched by-id loaders
    - Candidate A2 -- Bounded nested lists: `Author.books(first: Int)` and `Book.reviews(first: Int)`, sliced after the batched fetch, so a whole page still costs one downstream call per level and the client's cost becomes truthful
    - Candidate A3 -- Operator-side downstream call hook: `createGateway({ onDownstreamCall })` receives `{ path, status, durationMs, errorCode, outcome }` for every REST call (row 10, dependency-free first slice)
    - Candidate B1 -- `createGateway` validates its whole options object at construction: NaN/Infinity/0 limits, a missing or invalid `restBaseUrl`, and unknown keys all throw instead of silently disabling a limit (row 38, widened)
    - Candidate B2 -- `close()` stops holding the process open: clear the 5 s drain-bound timer, and make concurrent `close()` calls share one drain (row 30)
    - Candidate B3 -- Request-body byte cap with HTTP 413 before parse (`maxRequestBytes` / `MAX_REQUEST_BYTES`, finite default) (row 35)
    winner: B1
    ship: PUSHED 327b9f6
  iter-71
    lenses: narrative-and-docs, new-capability
    - A1 -- The README's Programmatic usage snippet never exits: add `await app.close()` and run the snippet as a doc-test
    - A2 -- README pagination contract and the GraphiQL-visible SDL descriptions told truthfully, checked against live behaviour
    - A3 -- Stale figures pinned as literals: coverage ~84/86/89 % (really 94/96/96 %) and "351" (really 356 / 501), re-derived from live runs
    - Candidate B1 -- Relay backward pagination on `Query.authors` (`last` / `before`), one downstream call per page (row 34)
    - Candidate B2 -- Operator-side downstream call hook: `createGateway({ onDownstreamCall })` gets `{ path, status, durationMs, errorCode, outcome }` for every REST call (row 10, dependency-free first slice)
    - Candidate B3 -- Opt-in cross-request entity cache (`entityCacheTtlMs` / `ENTITY_CACHE_TTL_MS`): a repeat by-id query within the TTL makes 0 downstream calls (row 9)
    winner: B1
    ship: PUSHED 72a155e
  iter-70
    lenses: performance-and-throughput, narrative-and-docs
    - Candidate A1 -- `Book.author` lookahead (roadmap row 31): `book(id){ author{ books } }` starts `/books/by-author` in the same tick as `/authors/by-ids`, so 3 serial hops become 2 at an identical call count
    - Candidate A2 -- Downstream transport on a keep-alive `node:http(s)` Agent instead of global `fetch`: about 20% less CPU per request and about 15% more req/s, re-measured
    - Candidate A3 -- One batched POST costs 34 ms of synchronous validation CPU per element, so 200 cap-sized docs block every caller for 6.7 s: budget the 2000-token cap per edge HTTP request (roadmap row 37)
    - B1 -- Redraw README §6 Architecture to match the code, and pin the diagram to the module tree
    - B2 -- Record the "read-only graph" invariant as a §9 design decision, with a tripwire on `type Mutation`
    - B3 -- §8 "N tests across M files" stops being a hand-maintained guess: M derived from the tree, N floor raised to now
    winner: A1
    ship: PUSHED 53bc47a
  iter-69
    lenses: simplification-and-deletion, performance-and-throughput
    - Candidate A1: Delete the four "working tree must match git HEAD" test guards (iter-62/64/66/68), which turn the suite red for any legitimate edit
    - Candidate A2: One admission rule instead of `depthLimit` + `complexityLimit`. Delete `depth-limit.ts` and the cross-rule `-1` sentinel protocol, which currently loses the depth and re-walks every request
    - Candidate A3: Delete the reserved `requireAuth` helper, its never-emitted `UNAUTHENTICATED` code and the README sentence that apologises for them (re-proposed; iter-68 B2)
    - Candidate B1 -- Request-scoped dedupe of identical list pages: one `/authors?offset&limit` call per distinct page per edge HTTP request, so a batch of N identical list operations costs what one costs
    - Candidate B2 -- Downstream transport on a keep-alive `node:http(s)` agent instead of global `fetch`: about 25% less CPU per request, about 18% more req/s
    - Candidate B3 -- `Book.author` lookahead (roadmap row 31): `book(id){ author{ books } }` starts `/books/by-author` alongside `/authors/by-ids`, cutting 3 serial hops to 2 with the same call count
    winner: B1
    ship: PUSHED fa5fc8e
  iter-68
    lenses: integration-and-adoption, simplification-and-deletion
    - Candidate A1 -- `npm start` runs the check-backend pre-flight before it listens (`PREFLIGHT=warn|fail`)
    - Candidate A2 -- `check-backend` can check an authenticated backend: repeatable `--header 'name: value'`, validated like `FORWARD_HEADERS`
    - Candidate A3 -- `check-backend` honours `npm start`'s `DOWNSTREAM_TIMEOUT_MS` and reports per-route latency, so a green check means the gateway will not time out
    - Candidate B1 -- One fragment-memoised selection walk yields both cost and depth (delete depth-limit.ts's private walker and `measureDepth`), which also ends a 2^n validation stall
    - Candidate B2 -- Delete the reserved `requireAuth` helper, its never-emitted `UNAUTHENTICATED` code, and the README sentence that apologises for them
    - Candidate B3 -- One positive-integer rule for every numeric `createGateway` option (collapse `validateMaxBatchSize` + `validateMaxDownstreamCalls`)
    winner: B1
    ship: PUSHED 8245c81
  iter-67
    lenses: hardening/DX, integration-and-adoption
    - Candidate A1 -- Opt-in batching undoes the iter-66 stall fix: one POST of 200 cap-sized documents freezes every caller for 6.5 s, so the token cap should count per edge HTTP request, not per operation
    - Candidate A2 -- Wrong numeric library options silently turn off the gateway's limits: `createGateway({ maxComplexity: NaN })` or `{ maxDepth: NaN }` accepts everything, and a bad `downstreamTimeoutMs` makes every request fail with an untyped error
    - Candidate A3 -- A misbehaving downstream can exhaust the gateway's memory: a 200 MB 2xx REST body is read whole (+704 MB RSS) to answer a 2-field query, with no cap and no typed error
    - Candidate B1 -- `npm run check-backend`: test an external REST service against the gateway's REST contract before you point clients at it
    - Candidate B2 -- `npm run benchmark -- --query <file.graphql> [--max-calls N]`: measure the user's own operation through the real gateway
    - Candidate B3 -- Export the typed error-code vocabulary (`GATEWAY_ERROR_CODES`, `type GatewayErrorCode`) from the package entry
    winner: B1
    ship: PUSHED 9080f3c
  iter-66
    lenses: hardening/DX
    - Candidate A1 -- Relay backward pagination: `authors(last: Int, before: String)` pages backward over the same `/authors?offset&limit` route, in one downstream call
    - Candidate A2 -- Opt-in shared TTL cache for by-key downstream results (`entityCacheTtlMs` / `ENTITY_CACHE_TTL_MS`): a repeat query within the TTL makes 0 downstream calls
    - Candidate A3 -- Persisted-operation allowlist (`allowedOperations` / `ALLOWED_OPERATIONS_FILE`): only documents the operator migrated may execute; anything else is refused before parse with 0 downstream calls
    - Candidate B1 -- One 40 KB query freezes the whole gateway for about 7 s. Run the gateway's own linear depth/complexity rules first, and add a parser token cap, so a hostile document is refused in milliseconds.
    - Candidate B2 -- Every non-HTTP-status downstream failure reaches clients as an untyped `"Unexpected error."`. Give each failure class a typed code.
    - Candidate B3 -- No request-body size limit: a 100 MB POST is read whole into memory and answered 200. Add a byte cap with HTTP 413.
    winner: B1
    ship: PUSHED 438a39e
  iter-65
    lenses: narrative-and-docs
    - Candidate A1 -- README §7's "sample query costs 351" figure was never true (the benchmark query costs 356, the §3 sample costs 501), and test_iter59 pins the wrong literal. Derive the figure from a live run instead.
    - Candidate A2 -- The README claims, twice, that the gateway hides backend topology from edge clients, but every DOWNSTREAM_ERROR / DOWNSTREAM_TIMEOUT message names the downstream route, and a test pins that it does. Write down the real policy.
    - Candidate A3 -- README §6 Architecture omits the lookahead layer and the edge/budget responsibilities, and says "resolvers: one field -> one service call", which the `author`/`book` resolvers break. Re-draw the map and guard it against the file tree.
    - Candidate B1 -- HTTP request batching: a JSON array of operations in one POST shares one loader set, so N batched operations cost the downstream calls of one merged operation
    - Candidate B2 -- Persisted operations: automatic persisted queries (APQ hash → document) plus an opt-in allowlist mode that refuses unknown documents with a typed error and 0 downstream calls
    - Candidate B3 -- Edge correlation id: the gateway mints `x-request-id` when the caller sent none, echoes it on the response, and stamps it on every downstream REST call of that request
    winner: B1
    ship: PUSHED cd45511
  iter-64
    lenses: performance-and-throughput, narrative-and-docs
    - Candidate A1 -- Edge lookahead on `Book.author`: `book(id){ author{ books } }` starts the `books/by-author` batch alongside the author fetch (one serial hop removed, same call count)
    - Candidate A2 -- `close()` stops lingering: clear the drain bound timer and make a second `close()` share the first drain (library-script exit about 6.4 s → about 2.2 s; double-close 5 005 ms → 218 ms)
    - Candidate A3 -- Cut the QC suite critical path (about 14 s wall) by splitting `test_iter61_behavior.test.ts` (11.8 s, 14 tests) into 3–4 worker files, with zero assertion edits
    - Candidate B1 -- The README's "sample query costs 351" figure was never true (it is 356 for the benchmark query and 501 for the README/GraphiQL sample), and a test pins the wrong number. Derive the README cost figures from a live run instead.
    - Candidate B2 -- The README documents public API the package does not export (`NAIVE`/`BATCHED`/`LoaderOptions`, `requireAuth`), and a consumer who follows it silently gets batched mode
    - Candidate B3 -- "The cost model is a conservative upper bound" (README §7, §9, `complexity.ts:31`) is contradicted by the README's own budget section and by a two-query probe
    winner: B2
    ship: PUSHED 2950645
  iter-63
    lenses: simplification-and-deletion, performance-and-throughput
    - Candidate A1 -- One selection-set walk yields both cost and depth (delete depth-limit.ts's private walker and `measureDepth`)
    - Candidate A2 -- One `prefetchKey` helper and one `byIdLoader` factory (services.ts / loaders.ts)
    - Candidate A3 -- One in-flight tracker for `GatewayServer.close()`: a Set of pending requests replaces the counter + single `drainResolve` slot (and fixes the double-close stall it hides)
    - Candidate B1 -- Multi-root by-id lookahead: aliased `a: author(id) b: author(id)` / `author(id) + book(id)` operations start their child batches in tick 0 (one serial round trip removed, same call count)
    - Candidate B2 -- Opt-in cross-request in-flight coalescing of identical downstream GETs (`coalesceDownstream: true`), keyed by URL + forwarded headers
    - Candidate B3 -- Cut the QC suite's critical path from 15.5 s to about 6 s by splitting `test_iter61_behavior.test.ts` along its describe blocks (zero assertion edits)
    winner: B1
    ship: PUSHED 8ac7a2b
  iter-62
    lenses: integration-and-adoption, simplification-and-deletion
    - Candidate A1 -- The published library entry point actually imports: built `dist/` loads under plain Node ESM and NodeNext TypeScript, and finds `schema.graphql`
    - Candidate A2 -- Opt-in structured access log for `npm start` (`ACCESS_LOG=json`): one JSON line per GraphQL request with cost, depth, downstreamCalls and error codes
    - Candidate A3 -- `npm start -- --check` / `--help`: validate and print the resolved config as JSON, then exit without listening
    - Candidate B1 -- One selection-set walk yields both cost and depth (delete depth-limit.ts's private walker and `measureDepth`)
    - Candidate B2 -- One generic `prefetchKey` helper and one `byIdLoader` factory (services.ts / loaders.ts)
    - Candidate B3 -- Collapse the execute-phase special cases: `getRootType` for the triplicated root ternary, one extensions writer
    winner: A1
    ship: PUSHED 5f0e523
  iter-61
    lenses: hardening/DX, integration-and-adoption
    - Candidate A1 -- Charge introspection/meta fields in the complexity and depth walkers (each `__schema`/`__type`/`__typename` node costs 1, never list-multiplied)
    - Candidate A2 -- Typed `DOWNSTREAM_BAD_RESPONSE` when a 2xx downstream body isn't the contract shape (non-JSON, empty, wrong top-level type, null rows)
    - Candidate A3 -- Parser token cap (`maxTokens`, default ~10k, plus a `MAX_TOKENS` env) so oversized documents are refused before parse/validate allocate
    - Candidate B1 -- `npm start` serves through the gateway's drain path, so SIGTERM gets the shipped 503 / in-flight drain instead of bypassing it
    - Candidate B2 -- Opt-in structured access log for `npm start`: one JSON line per GraphQL request (`ACCESS_LOG=json`)
    - Candidate B3 -- `npm start -- --check` / `--help`: validate and print the resolved config as JSON, then exit without listening
    winner: B1
    ship: PUSHED ff41240
  iter-60
    lenses: new-capability, hardening/DX
    - Candidate A1 -- Caller identity propagation: opt-in `forwardHeaders` allowlist so downstream REST calls carry the edge request's `authorization` / `x-request-id`
    - Candidate A2 -- `addReview` mutation: the gateway's first write path (REST POST), with request-scoped loader invalidation so the same response shows the write
    - Candidate A3 -- Opt-in per-request downstream trace: `extensions.downstreamCalls.calls[]` with `{ route, startMs, durationMs, status }` behind `traceDownstream: true` (roadmap row 10, dependency-free first slice)
    - Candidate B1 -- Close the zero-cost meta-field hole: each `__schema` / `__type` / `__typename` field node costs 1 (never list-multiplied), so aliasing introspection can't amplify past `maxComplexity`
    - Candidate B2 -- Typed `OPERATION_NOT_SUPPORTED` for `mutation` / `subscription` operations, rejected at validation with 0 downstream calls
    - Candidate B3 -- Typed `DOWNSTREAM_UNAVAILABLE` for refused/reset/DNS downstream failures (no more `"Unexpected error."` + logged stack)
    winner: A1
    ship: PUSHED 3548755
  iter-59
    lenses: narrative-and-docs, new-capability
    - Candidate A1 -- Write the downstream REST contract down: an external `REST_BASE_URL` service must match query encodings and response shapes that only exist in code comments today
    - Candidate A2 -- The README presents four symbols as public API that a package consumer cannot import (`BATCHED`, `NAIVE`, `LoaderOptions`, `requireAuth`)
    - Candidate A3 -- §6 Architecture still describes the pre-iter-53 layering: "resolvers: one field → one service call" is false since iter-58, and the diagram omits the edge layer
    - Candidate B1 -- Per-request downstream call budget `maxDownstreamCalls` -> typed `DOWNSTREAM_BUDGET_EXCEEDED` (+ `MAX_DOWNSTREAM_CALLS` env)
    - Candidate B2 -- `addReview` mutation: the gateway's first write path, with loader invalidation so the response shows the write
    - Candidate B3 -- Variable-driven bulk lookup `Query.books(ids: [ID!]!): [Book]!` (order-preserving, null for a missing id, one downstream call, max 100 ids)
    winner: B1
    ship: PUSHED d248cfe
  iter-58
    lenses: performance-and-throughput, narrative-and-docs
    - Candidate A1 -- Root-by-id lookahead prefetch: `author(id){ books }` and `book(id){ reviews }` start the child batch in the same tick as the root fetch
    - Candidate A2 -- Opt-in shared TTL cache for by-id entity rows (`entityCacheTtlMs`), roadmap row 9
    - Candidate A3 -- Request-scoped dedupe of identical list pages (`a: authors(first:5)` + `b: authors(first:5)` → one `/authors` call)
    - Candidate B1 -- Coverage figures are 9 points stale and a test pins the stale numbers: tie README, badge and a vitest coverage threshold together
    - Candidate B2 -- The pagination contract (README section 7 + the SDL description of `first`) promises behaviour the code does not have
    - Candidate B3 -- "The cost model is a conservative upper bound" is stated in three places and is false by about 10× on the default query shape
    winner: A1
    ship: PUSHED b30c7fb
  iter-57
    lenses: simplification-and-deletion, performance-and-throughput
    - Candidate A1 -- One `operationCost` + one execute-phase extensions writer (collapse iter-54's duplicated cost path and fold `downstreamCallsPlugin`)
    - Candidate A2 -- One selection-set walk yields both cost and depth (delete `depth-limit.ts`'s private walker and `measureDepth`)
    - Candidate A3 -- One integer-env rule for both entry points: `npm run backend` reuses `cli.ts`'s strict parser
    - Candidate B1 -- Root-entity lookahead prefetch: `author(id){ books }` starts the books batch in parallel with the author fetch (cut one serial round trip)
    - Candidate B2 -- Opt-in cross-request in-flight coalescing of identical downstream GETs (`coalesceDownstream: true`)
    - Candidate B3 -- Request-scoped dedupe of identical list pages (`a: authors(first:5)` + `b: authors(first:5)` share one `/authors` call)
    winner: A1
    ship: PUSHED e39c496
  iter-56
    lenses: integration-and-adoption, simplification-and-deletion
    - Candidate A1 -- `REST_BASE_URL` honours a path prefix (`http://legacy/api/v1`) instead of silently dropping it
    - Candidate A2 -- `/readyz` that actually consults the downstream REST service (keep `/healthz` as liveness)
    - Candidate A3 -- `npm run benchmark -- --query <file.graphql> --max-calls N`: measure a user's own operation through the real gateway pipeline, against `REST_BASE_URL`
    - Candidate B1 -- One `operationCost(schema, op, fragments, resolveVariable?)` for both the validation and execute phases
    - Candidate B2 -- Fold `downstreamCallsPlugin` into the single execute-phase extensions writer
    - Candidate B3 -- One selection-set walk yields both cost and depth (delete `depth-limit.ts`'s private walker and `measureDepth`)
    winner: A1
    ship: unknown
  iter-55
    lenses: hardening/DX, integration-and-adoption
    - Candidate A1 -- The cost estimate is not an upper bound: it ignores the SDL default `first: 10` and under-counts `first <= 0`, which the backend serves as a full page
    - Candidate A2 -- Typed `DOWNSTREAM_UNAVAILABLE` for refused/reset/DNS failures (finish the downstream error taxonomy)
    - Candidate A3 -- Strict canonical cursor decoding: reject non-canonical and out-of-range cursors with BAD_CURSOR
    - Candidate B1 -- `npm start` honours `REST_BASE_URL` so the gateway can front a REST service the user already runs (the strangler-fig on-ramp)
    - Candidate B2 -- Benchmark drives the real gateway and reads `extensions.downstreamCalls.total`, plus a `--max-calls N` CI gate for a user's own operation
    - Candidate B3 -- Export the error-code contract (`GatewayErrorCode` + response-extension types) from the library entry point, and make the README drift guard consult it
    winner: B1
    ship: PUSHED d140c32
  iter-54
    lenses: new-capability, hardening/DX
    - Candidate A1 -- Per-request downstream call budget: `maxDownstreamCalls` → typed `DOWNSTREAM_BUDGET_EXCEEDED`
    - Candidate A2 -- `Book.reviewCount: Int!` and `Book.averageRating: Float` aggregates that cost zero extra downstream calls
    - Candidate A3 -- Declarative `@requiresScope(scope: String!)` SDL directive replacing the hard-coded `pii` check
    - Candidate B1 -- Complexity limit honours `first` passed as a variable (close the variables bypass)
    - Candidate B2 -- Validate `first` (reject negative, clamp the estimator) so negative aliases can't cancel out cost
    - Candidate B3 -- Typed `DOWNSTREAM_UNAVAILABLE` for refused/reset/DNS failures (finish the downstream error taxonomy)
    winner: B1
    ship: PUSHED a698cd2
  iter-53
    lenses: narrative-and-docs, new-capability
    - Candidate A1 -- Correct the pagination contract prose: false "out-of-range cursor → BAD_CURSOR" claim + undocumented 100-item page cap
    - Candidate A2 -- README promises a `requireAuth(ctx)` helper that the public API doesn't export and nothing calls
    - Candidate A3 -- Stale coverage figures (README section 8 + badge) pinned by a vitest coverage threshold
    - Candidate B1 -- Per-response downstream call count in `extensions.downstreamCalls`
    - Candidate B2 -- Aggregate fields `Book.reviewCount: Int!` and `Book.averageRating: Float` with zero extra downstream calls
    - Candidate B3 -- Opt-in shared TTL entity cache behind the request-scoped loaders (roadmap item 9)
    winner: B1
    ship: PUSHED 75459ca
  iter-52
    lenses: unknown
    - Candidate A1 — Replace Buffer-based cursor encoding with native btoa/atob
    - Candidate A2 — Healthz fast-path: skip URL parsing on non-healthz requests
    - Candidate A3 — Benchmark warm-up isolation and multi-run percentile statistics
    - Candidate B1 — README "Error contract" quick-reference table with drift guard
    - Candidate B2 — Fix stale README coverage figures (badge + section 8 text)
    - Candidate B3 — SDL `Review.reviewer` description: add `pii` scope requirement
    winner: B3
    ship: PUSHED e18cfb7
  iter-41
    lenses: unknown
    - Candidate A1 — Document GatewayOptions/BackendOptions in README programmatic-usage section with drift guard
    - Candidate A2 — README section 9 post-launch design decisions (cross-loader priming, validation cache, scope-based auth)
    - Candidate A3 — README "Error contract" reference table with drift guard
    - Candidate B1 — Root-level Query.review(id) entry point
    - Candidate B2 — Paginated Query.books(first, after) Relay connection
    - Candidate B3 — Query.search(term) union-type cross-entity search
    winner: A1
    ship: PUSHED 065a2ad
  iter-40
    lenses: unknown
    - Candidate A1 — Deduplicate validation-phase AST walks (share computed cost+depth with the metrics plugin)
    - Candidate A2 — Pre-build downstream URLs in RestClient (avoid per-call `new URL()` construction)
    - Candidate A3 — Benchmark multi-run statistics (p50/p95/p99 wall-clock with warm-up isolation)
    - Candidate A1 — GatewayOptions and BackendOptions API reference in README programmatic usage
    - Candidate B1 — Document cross-loader priming and index-based lookups in README section 7
    - Candidate C1 — Expand README section 9 with post-launch design decisions
    winner: A1
    ship: PUSHED 9b0ebeb
  iter-38
    lenses: unknown
    - Candidate A1 -- Machine-readable benchmark output (--json flag + CI exit code)
    - Candidate A2 -- SDL sub-path export for downstream codegen consumers
    - Candidate A3 -- `bin` entry for `npx graphql-rest-gateway` as an adoption on-ramp
    - Candidate B1 -- Remove dead `requireAuth` export and unused `BackendStats` interface
    - Candidate B2 -- Remove REST backend `/__stats` and `/__stats/reset` endpoints
    - Candidate B3 -- Collapse duplicate fragment-parsing boilerplate across depth-limit, complexity, and queryComplexityPlugin
    winner: A1
    ship: PUSHED 712f450
  iter-37
    lenses: unknown
    - Candidate B1 -- Expose computed query cost and depth in response extensions
    - Candidate B2 -- Machine-readable benchmark output (--json flag + CI exit code)
    - Candidate B3 -- Configurable maxPageSize on GatewayOptions
    - Candidate B1 -- Export extension codes as a typed constant from the library entry point
    - Candidate B2 -- SDL sub-path export for downstream codegen consumers
    - Candidate B3 -- `bin` entry for `npx graphql-rest-gateway` as an adoption on-ramp
    winner: B1
    ship: PUSHED 93a6e1c
  iter-36
    lenses: new-capability, hardening/DX
    - Candidate A1 -- Root-level Query.review(id) entry point
    - Candidate B1 -- Filtered nested field: Book.reviews(minRating: Int)
    - Candidate C1 -- Union-type search: Query.search(term) returning Author | Book
    - Candidate B1 -- Typed DOWNSTREAM_ERROR for non-OK HTTP responses
    - Candidate B2 -- Expose computed query cost and depth in response extensions
    - Candidate B3 -- Configurable maxPageSize on GatewayOptions
    winner: B1
    ship: PUSHED 1e6ee54
  iter-35
    lenses: unknown
    - Candidate A1 -- Document the iter-behavior test pattern in README section 8
    - Candidate B1 -- Expand README programmatic-usage section to document GatewayOptions and BackendOptions
    - Candidate C1 -- Fix README requireAuth documentation vs public-API omission
    - Candidate B1 -- Root-level Query.review(id) entry point
    - Candidate B2 -- Paginated Query.books(first, after) Relay connection
    - Candidate B3 -- Scope-based field authorization on Review.reviewer
    winner: B3
    ship: PUSHED f870ff9
  iter-34
    lenses: unknown
    - Candidate A1 — reviewsByBookId primes bookById for back-edge traversals
    - Candidate A2 — Benchmark multi-run percentile reporting (p50/p95/p99)
    - Candidate A3 — ETag-based conditional fetch for downstream REST calls
    - Candidate B1 — Document downstream timeout and cross-loader priming in README section 7
    - Candidate B2 — Expand README programmatic usage to show full GatewayOptions
    - Candidate B3 — CI drift guard: README must mention every GraphQL extension code the code defines
    winner: B3
    ship: PUSHED ce89ddc
  iter-29
    lenses: unknown
    - Candidate A1 -- Update README section 10 to remove shipped features and add new planned items
    - Candidate A2 -- Fix README exported-symbols list and document BackendOptions in programmatic usage
    - Candidate A3 -- Document cross-loader priming and timeout in README architecture section
    - Candidate B1 — Structured NOT_FOUND errors for root-level entity queries
    - Candidate B2 — Root-level Query.review(id) entry point
    - Candidate B3 — Paginated book listing Query.books(first, after)
    winner: B1
    ship: PUSHED 9c733af
  iter-27
    lenses: unknown
    - Candidate A1 -- Remove three prose-only functions: `requireAuth`, `estimateComplexity`, `resetStats`
    - Candidate A2 -- Remove BackendStats tracking and `/__stats` endpoint from the REST backend
    - Candidate A3 -- Inline `models.ts` type aliases into codegen config
    - Candidate B1 — Eliminate 4-second keep-alive drain stall in iter-18 test teardown
    - Candidate B2 — Benchmark multi-run percentile reporting (p50/p95/p99)
    - Candidate B3 — Response caching layer for repeated identical queries (per-request scope)
    winner: B1
    ship: PUSHED a72cdf6
  iter-26
    lenses: unknown
    - Candidate A1 -- `.graphqlrc.yml` for editor and codegen schema discovery
    - Candidate A2 -- Machine-readable benchmark output (`--json` flag + CI exit code)
    - Candidate A3 -- SDL sub-path export for downstream codegen consumers
    - Candidate B1 -- Remove three prose-only exports: `requireAuth`, `estimateComplexity`, `resetStats`
    - Candidate B2 -- Remove BackendStats tracking and `/__stats` endpoints from the REST backend
    - Candidate B3 -- Inline the `models.ts` mapper aliases into codegen config
    winner: A1
    ship: PUSHED 481b4d9
  iter-19
    lenses: unknown
    - Candidate A1 — Health-check endpoint and graceful shutdown for the gateway process
    - Candidate A2 — Structured NOT_FOUND errors for root-level entity queries
    - Candidate A3 — GraphQL config file (.graphqlrc.yml) for editor and codegen discovery
    - Candidate B1 — `.graphqlrc.yml` for editor/codegen/tool discovery
    - Candidate B2 — SDL sub-path export for downstream codegen consumers
    - Candidate B3 — Machine-readable benchmark output (`--json` flag + CI exit code)
    winner: A1
    ship: PUSHED a76f8c3
  iter-18
    lenses: new-capability
    - Candidate A1 — Downstream request timeout with typed error mapping
    - Candidate A2 — Root-level Query.review entry point
    - Candidate A3 — Health-check endpoint on the GraphQL gateway
    - Candidate B1 — Downstream request timeout with typed error mapping
    - Candidate B2 — GraphQL config file (.graphqlrc.yml) for editor/codegen discovery
    - Candidate B3 — Graceful shutdown with in-flight request draining
    winner: A1
    ship: PUSHED 10705ed
  iter-17
    lenses: unknown
    - Candidate A1 — Fix stale README stats and decouple EB7 from hardcoded counts
    - Candidate A2 — Document cross-loader priming and index-based lookups in README
    - Candidate A3 — Add a CI-friendly README-stats drift guard
    - Candidate B1 — Downstream request timeout with typed error mapping
    - Candidate B2 — Root-level review lookup (Query.review)
    - Candidate B3 — Write-through mutation (Mutation.addReview)
    winner: A1
    ship: PUSHED 2aa20cc
  iter-16
    lenses: unknown
    - Candidate A1 — Index-based lookups in REST backend batch endpoints
    - Candidate A2 — Expose yoga's parse+validate cache hit rate in benchmark output
    - Candidate A3 — reviewsByBookId primes bookById for back-edge traversals
    - Candidate B1 — Fix stale test count and coverage stats in README + badges
    - Candidate B2 — Document cross-loader priming in README and update PRODUCT.md roadmap
    - Candidate B3 — Add a CI drift guard that fails when README test count disagrees with vitest output
    winner: A1
    ship: PUSHED 6f8c1de
  iter-15
    lenses: unknown
    - Candidate A1 -- Dead-export sweep: remove requireAuth, estimateComplexity, and RestClient.resetStats
    - Candidate A2 -- Remove BackendStats tracking and /__stats endpoints from the REST backend
    - Candidate A3 -- Replace hand-rolled pad/padStart with String.prototype builtins in benchmark
    - Candidate B1 -- Cross-loader priming to eliminate redundant back-edge fetches
    - Candidate B2 -- Parsed-operation document cache to amortize parse and validation cost
    - Candidate B3 -- Index-based lookups in REST backend batch endpoints
    winner: B1
    ship: PUSHED 41e106f
  iter-03
    lenses: unknown
    - Candidate A1 — Remove uncalled exports: requireAuth, estimateComplexity, resetStats
    - Candidate A2 — Remove BackendStats tracking and /__stats endpoints from the REST backend
    - Candidate A3 — Collapse duplicate call-counting: unify RestClient.stats and the backend's onRequest hook into one instrumentation path
    - Candidate B1 — Cross-loader priming to eliminate redundant back-edge fetches
    - Candidate B2 — Response cache for repeated unauthenticated queries
    - Candidate B3 — Per-phase cost breakdown in benchmark with regression thresholds
    winner: B1
    ship: PUSHED d14ab47
  iter-02
    lenses: unknown
    - Candidate A1 — GraphQL config file for editor/codegen schema discovery
    - Candidate A2 — Machine-readable benchmark output with exit-code CI gate
    - Candidate A3 — Introspection-off production default with explicit opt-in
    - Candidate B1 — Remove dead exports: requireAuth, estimateComplexity, resetStats
    - Candidate B2 — Remove dead BackendStats tracking and /__stats endpoints from the REST backend
    - Candidate B3 — Replace hand-rolled pad/padStart in benchmark with ES2022 String builtins
    winner: A2
    ship: REVERTED
  iter-01
    lenses: unknown
    - Candidate A1 — Downstream request timeout with typed error mapping
    - Candidate A2 — Structured error handling for missing entities in loaders
    - Candidate A3 — Health-check endpoint and graceful shutdown for the gateway process
    - Candidate B1 — Programmatic library entry point via package.json exports map
    - Candidate B2 — Machine-readable benchmark output for CI regression tracking
    - Candidate B3 — GraphQL config file for schema discovery by editor tooling and client codegen
    winner: B1
    ship: REVERTED
119 scouted iterations
