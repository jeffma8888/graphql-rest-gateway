import { FAMILY_ENV, readRestBaseUrl, readRestBaseUrls } from './cli.js';
import {
  AUTHOR_FIELDS,
  BOOK_FIELDS,
  ContractMismatch,
  REVIEW_FIELDS,
  describeValue,
  readAuthorPage,
  readRows as readContractRows,
  type RowSpec,
} from './gateway/datasources/contract.js';
import {
  DownstreamBadResponse,
  DownstreamHttpError,
  DownstreamUnreachable,
  REST_FAMILIES,
  RestClient,
  type RestBaseUrls,
  type RestFamily,
} from './gateway/datasources/rest-client.js';
import type { AuthorRow, BookRow, ReviewRow } from './rest-backend/data.js';
import { buildBackend } from './rest-backend/server.js';

/**
 * `npm run check-backend`: a REST-contract pre-flight for the strangler-fig
 * on-ramp. WHY it exists: the gateway refuses a contract-breaking body (a
 * snake_case `author_id`, a wrapped list) only when a client query hits it,
 * and it does not check join keys or ids at all, which answer HTTP 200 with
 * silently wrong data (`books: []`, a false `NOT_FOUND`). This check calls each
 * contract route once, seeded from the previous route's answer, and names the
 * first wrong field, so the operator learns about the mismatch before a client
 * does. The row specs are the gateway's own (`./gateway/datasources/contract`).
 *
 * Side-effect free like `./cli`: no listeners, no `process.exit`. The process
 * concerns live in `./check-backend-main`.
 */

/** One line of the report: a contract route and why it failed (`null` when it passed). */
export interface RouteResult {
  route: string;
  ok: boolean;
  problem: string | null;
  /**
   * Present only when the route failed on a 3xx with a parseable `Location`.
   * WHY: the gateway never follows redirects, so an estate whose base URL
   * redirects (http→https, a moved prefix) fails every query; this names the
   * target and, when it can be derived, the `REST_BASE_URL` to set instead.
   */
  redirect?: Redirect;
}

/** A 3xx answer as check-backend reports it. */
export interface Redirect {
  status: number;
  /** `Location`, resolved against the requested URL. */
  location: string;
  /** The target minus the route path, or `null` when its path does not end with the route. */
  suggestedBaseUrl: string | null;
}

export interface CheckReport {
  baseUrl: string;
  ok: boolean;
  routes: RouteResult[];
}

/** Output sink, injectable so tests capture lines instead of patching `console`. */
export interface CheckIo {
  out(line: string): void;
  err(line: string): void;
}

type Env = Record<string, string | undefined>;

/**
 * The read routes the pre-flight checks, in the order it seeds them: every
 * route the gateway's data sources read, so a backend that would break any
 * shipped root (including `review`/`reviews` over `/reviews/by-ids`) FAILs here.
 */
export const CONTRACT_ROUTES = [
  '/authors',
  '/authors/by-ids',
  '/books/by-author',
  '/books/by-ids',
  '/reviews/by-book',
  '/reviews/by-ids',
] as const;

type ContractRoute = (typeof CONTRACT_ROUTES)[number];

/** Fixed, not configurable: a pre-flight that hangs is worse than one that reports a timeout. */
const CHECK_TIMEOUT_MS = 5000;
/** Page size for the seeding `/authors` call; one page is enough to exercise every join. */
const SEED_LIMIT = 10;
/**
 * The id `/reviews/by-ids` is probed with when `/reviews/by-book` returned no
 * rows. WHY: an estate with no reviews is legal, but the route must still exist
 * and answer an array, so it is called with an id no real review is expected
 * to have and only the shape is checked.
 */
const SENTINEL_REVIEW_ID = 'check-backend-probe';

/** The shared row reader, with values echoed: this report goes to the backend's owner. */
function readRows<R>(body: unknown, spec: RowSpec<R>): R[] {
  return readContractRows(body, spec, describeValue);
}

/** `GET /authors` must match the page contract AND hold at least one author to seed from. */
function seedAuthorIds(body: unknown): string[] {
  const { items } = readAuthorPage(body, describeValue);
  if (items.length === 0) {
    throw new ContractMismatch('no authors were returned (items is empty); the later routes need one to check');
  }
  return unique(items.map((row) => row.id));
}

/** By-id lookups must echo the requested row; a missing one is what surfaces as a false `NOT_FOUND`. */
function requireId(rows: ReadonlyArray<{ id: string }>, id: string): void {
  if (!rows.some((row) => row.id === id)) {
    throw new ContractMismatch(`requested id "${id}" is missing from the response`);
  }
}

/**
 * Batch-by-parent routes must key every row by a requested parent id. WHY this
 * matters: the gateway groups rows by that key, so a row keyed otherwise is
 * silently dropped and the parent shows an empty list.
 */
function requireJoin<R>(rows: R[], key: keyof R & string, requested: ReadonlyArray<string>): void {
  const wanted = new Set(requested);
  rows.forEach((row, i) => {
    const value = row[key];
    if (typeof value !== 'string' || !wanted.has(value)) {
      throw new ContractMismatch(
        `row ${i}: ${key} ${JSON.stringify(value)} is not one of the requested ids (${requested.join(',')})`,
      );
    }
  });
}

function unique(ids: string[]): string[] {
  return [...new Set(ids)];
}

/**
 * Problem text for a transport/parse failure. WHY read `cause`: fetch reports
 * every network failure as a bare "fetch failed"; the actionable part
 * (`ECONNREFUSED`, "bad port") is only on the cause.
 */
function describeError(thrown: unknown): string {
  // The client already typed the failure; unwrap to the underlying parse or
  // fetch error, whose text (incl. `ECONNREFUSED`) is what the operator needs.
  const err = thrown instanceof DownstreamBadResponse || thrown instanceof DownstreamUnreachable ? thrown.detail : thrown;
  if (err instanceof ContractMismatch) return err.message;
  if (err instanceof SyntaxError) return `response body is not valid JSON (${err.message})`;
  if (!(err instanceof Error)) return String(err);
  const cause: unknown = err.cause;
  if (!(cause instanceof Error)) return err.message;
  const code: unknown = (cause as Error & { code?: unknown }).code;
  return `request failed: ${err.message} (${typeof code === 'string' ? code : cause.message})`;
}

/**
 * The base URL a redirect implies: if the target's path ends with the route
 * path, what precedes it is the moved base. The query string is ignored, and a
 * trailing `/` is dropped so the value reads like any other `REST_BASE_URL`.
 */
function suggestBaseUrl(location: string, route: string): string | null {
  const target = new URL(location);
  if (!target.pathname.endsWith(route)) return null;
  return target.origin + target.pathname.slice(0, -route.length).replace(/\/+$/, '');
}

/**
 * The variable that sets `route`'s origin: its family's `REST_BASE_URL_<FAMILY>`
 * when that is set, else `REST_BASE_URL`. WHY: redirect advice must name the
 * variable the operator actually has to change. The family is the route's first
 * path segment, the same rule `RestClient` routes by, and every contract route
 * starts with one.
 */
function variableFor(route: ContractRoute, restBaseUrls: RestBaseUrls | undefined): string {
  const family = route.split('/')[1] as RestFamily;
  return restBaseUrls?.[family] === undefined ? 'REST_BASE_URL' : FAMILY_ENV[family];
}

/** The failed-route verdict; a 3xx with a usable `Location` also names where it points. */
function failure(route: ContractRoute, err: unknown, restBaseUrls: RestBaseUrls | undefined): RouteResult {
  const problem = describeError(err);
  if (!(err instanceof DownstreamHttpError) || err.location === null) return { route, ok: false, problem };
  const { location } = err;
  const status = err.extensions.status as number;
  const suggestedBaseUrl = suggestBaseUrl(location, route);
  const advice = suggestedBaseUrl === null ? '' : `; set ${variableFor(route, restBaseUrls)} to ${suggestedBaseUrl}`;
  return {
    route,
    ok: false,
    problem: `${problem}; redirected to ${location}, which the gateway never follows${advice}`,
    redirect: { status, location, suggestedBaseUrl },
  };
}

/**
 * Runs the contract routes in order against `baseUrl` (path prefix honoured via
 * the gateway's own `RestClient` join). Never throws: every failure, including
 * nothing listening, becomes a per-route problem, and routes whose seed ids are
 * unavailable are reported as `skipped`.
 *
 * @param restBaseUrls A split estate's per-family origins (`REST_BASE_URL_<FAMILY>`):
 *   each route goes to its family's origin, else `baseUrl`, through the same
 *   `RestOrigins` routing the gateway uses, so both agree on where a route goes.
 */
export async function checkBackend(baseUrl: string, restBaseUrls?: RestBaseUrls): Promise<CheckReport> {
  const client = new RestClient(restBaseUrls ? { ...restBaseUrls, fallback: baseUrl } : baseUrl, CHECK_TIMEOUT_MS);
  const routes: RouteResult[] = [];

  /** Calls one route, records the verdict, and returns the validated value (undefined on FAIL). */
  async function step<T>(route: ContractRoute, call: () => Promise<unknown>, read: (body: unknown) => T) {
    try {
      const value = read(await call());
      routes.push({ route, ok: true, problem: null });
      return value;
    } catch (err) {
      routes.push(failure(route, err, restBaseUrls));
      return undefined;
    }
  }
  const skip = (needs: ContractRoute, ...skipped: ContractRoute[]): void => {
    for (const route of skipped) routes.push({ route, ok: false, problem: `skipped: needs a passing ${needs}` });
  };
  const report = (): CheckReport => ({ baseUrl, ok: routes.every((r) => r.ok), routes });

  const authorIds = await step(
    '/authors',
    () => client.get('/authors', { offset: 0, limit: SEED_LIMIT }),
    seedAuthorIds,
  );
  if (authorIds === undefined) {
    skip('/authors', '/authors/by-ids', '/books/by-author', '/books/by-ids', '/reviews/by-book', '/reviews/by-ids');
    return report();
  }
  const firstAuthor = authorIds[0] as string;
  await step('/authors/by-ids', () => client.get('/authors/by-ids', { ids: [firstAuthor] }), (body) => {
    requireId(readRows<AuthorRow>(body, AUTHOR_FIELDS), firstAuthor);
  });

  const bookIds = await step('/books/by-author', () => client.get('/books/by-author', { authorIds }), (body) => {
    const rows = readRows<BookRow>(body, BOOK_FIELDS);
    if (rows.length === 0) {
      throw new ContractMismatch(`no books were returned for the ${authorIds.length} requested author id(s)`);
    }
    requireJoin(rows, 'authorId', authorIds);
    return unique(rows.map((row) => row.id));
  });
  if (bookIds === undefined) {
    skip('/books/by-author', '/books/by-ids', '/reviews/by-book', '/reviews/by-ids');
    return report();
  }
  const firstBook = bookIds[0] as string;
  await step('/books/by-ids', () => client.get('/books/by-ids', { ids: [firstBook] }), (body) => {
    requireId(readRows<BookRow>(body, BOOK_FIELDS), firstBook);
  });
  // Reviews are the leaf of the graph, so an empty list is legal; only shape and join are checked.
  const reviewIds = await step('/reviews/by-book', () => client.get('/reviews/by-book', { bookIds }), (body) => {
    const rows = readRows<ReviewRow>(body, REVIEW_FIELDS);
    requireJoin(rows, 'bookId', bookIds);
    return rows.map((row) => row.id);
  });
  if (reviewIds === undefined) {
    skip('/reviews/by-book', '/reviews/by-ids');
    return report();
  }
  // A real seed must be echoed (a missing row is a false `NOT_FOUND` for `review(id)`);
  // the sentinel only proves the route exists and answers review-shaped rows.
  const firstReview = reviewIds[0];
  const probeId = firstReview ?? SENTINEL_REVIEW_ID;
  await step('/reviews/by-ids', () => client.get('/reviews/by-ids', { ids: [probeId] }), (body) => {
    const rows = readRows<ReviewRow>(body, REVIEW_FIELDS);
    if (firstReview !== undefined) requireId(rows, firstReview);
  });
  return report();
}

const defaultIo: CheckIo = {
  // eslint-disable-next-line no-console
  out: (line) => console.log(line),
  // eslint-disable-next-line no-console
  err: (line) => console.error(line),
};

function formatHuman(report: CheckReport, bundled: boolean, restBaseUrls: RestBaseUrls | undefined): string[] {
  // Name the target first: a mistyped variable (`REST_BASEURL=…`) silently falls
  // back to the bundled backend, and a green 6/6 must not hide that. A split
  // estate names every family's origin and the variable it came from.
  const target = bundled ? 'the bundled backend (REST_BASE_URL is unset)' : 'REST_BASE_URL';
  const lines =
    restBaseUrls === undefined
      ? [`Checking ${report.baseUrl} -- ${target}`]
      : REST_FAMILIES.map((family) => {
          const own = restBaseUrls[family];
          return own === undefined
            ? `Checking ${family} at ${report.baseUrl} -- ${target}`
            : `Checking ${family} at ${own} -- ${FAMILY_ENV[family]}`;
        });
  lines.push(...report.routes.map((r) => (r.ok ? `PASS ${r.route}` : `FAIL ${r.route} -- ${r.problem ?? ''}`)));
  const passed = report.routes.filter((r) => r.ok).length;
  lines.push(`${passed}/${CONTRACT_ROUTES.length} routes match the REST contract`);
  return lines;
}

/**
 * The `--json` document. A split estate adds `origins` (every family's origin)
 * after `backend`; `baseUrl` is then `null` when no family falls back to it.
 * Without a family variable the document is exactly the single-origin one.
 */
function jsonDoc(report: CheckReport, bundled: boolean, restBaseUrls: RestBaseUrls | undefined): object {
  const { baseUrl, ok, routes } = report;
  const backend = bundled ? 'bundled' : 'external';
  if (restBaseUrls === undefined) return { baseUrl, backend, ok, routes };
  const origins = Object.fromEntries(REST_FAMILIES.map((family) => [family, restBaseUrls[family] ?? baseUrl]));
  return { baseUrl: usesFallback(restBaseUrls) ? baseUrl : null, backend, origins, ok, routes };
}

/** True when some family has no `REST_BASE_URL_<FAMILY>`, so `REST_BASE_URL` (or the bundled backend) serves it. */
function usesFallback(restBaseUrls: RestBaseUrls | undefined): boolean {
  return restBaseUrls === undefined || REST_FAMILIES.some((family) => restBaseUrls[family] === undefined);
}

/**
 * CLI composition for `npm run check-backend [--json]`. Reads `REST_BASE_URL`
 * and `REST_BASE_URL_{AUTHORS,BOOKS,REVIEWS}` with the same readers `npm start`
 * uses, so both reject the same values with the same message, and checks each
 * route on its family's origin. A family with no variable uses `REST_BASE_URL`,
 * or a bundled backend booted in-process and closed afterwards when that is
 * unset too; nothing is booted when every family has its own origin. Resolves
 * the exit code: 0 all routes pass, 1 any mismatch, 2 a configuration error
 * (no request is made).
 */
export async function runCheckBackend(argv: string[], env: Env, io: CheckIo = defaultIo): Promise<number> {
  const unknown = argv.find((arg) => arg !== '--json');
  if (unknown !== undefined) {
    io.err(`check-backend: unknown argument ${JSON.stringify(unknown)} (supported: --json)`);
    return 2;
  }
  let externalBaseUrl: string | undefined;
  let restBaseUrls: RestBaseUrls | undefined;
  try {
    // REST_BASE_URL first, as in `npm start`, so its message wins when both are invalid.
    externalBaseUrl = readRestBaseUrl(env.REST_BASE_URL);
    restBaseUrls = readRestBaseUrls(env);
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 2;
  }

  const bundled =
    externalBaseUrl === undefined && usesFallback(restBaseUrls)
      ? buildBackend({ latencyMs: 0, forceCloseConnections: true }).app
      : undefined;
  let report: CheckReport;
  try {
    // With every family set and no REST_BASE_URL, the fallback is never routed to;
    // any family origin satisfies `RestOrigins`, and `--json` reports `baseUrl: null`.
    const baseUrl = bundled
      ? await bundled.listen({ port: 0, host: '127.0.0.1' })
      : (externalBaseUrl ?? (restBaseUrls?.authors as string));
    report = await checkBackend(baseUrl, restBaseUrls);
  } finally {
    await bundled?.close();
  }

  if (argv.includes('--json')) {
    io.out(JSON.stringify(jsonDoc(report, bundled !== undefined, restBaseUrls), null, 2));
  } else {
    for (const line of formatHuman(report, bundled !== undefined, restBaseUrls)) io.out(line);
  }
  return report.ok ? 0 : 1;
}
