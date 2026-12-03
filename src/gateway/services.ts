import { GraphQLError } from 'graphql';
import type {
  AuthorBooksArgs,
  BookOrder,
  BookReviewsArgs,
  MutationAddReviewArgs,
  ReviewOrder,
} from '../generated/graphql.js';
import type { AuthorRow, BookRow, ReviewRow } from '../rest-backend/data.js';
import type { AuthorPage, DataSources } from './datasources/index.js';
import type { Loaders } from './loaders.js';
import { MAX_PAGE_SIZE } from './pagination/page-size.js';
import { buildConnection, decodeCursor, offsetFromCursor, type Connection } from './pagination/relay.js';

/**
 * Service layer: the business-logic seam between thin resolvers and the data
 * access layer. Resolvers call services; services decide whether a fetch goes
 * through a batched DataLoader (per-key lookups) or a datasource (list/page
 * queries). No HTTP or fetch logic lives above this line.
 */

/** Applied in the service, not as an SDL default, so `last` alone is not read as `first` + `last`. */
const DEFAULT_PAGE_SIZE = 10;

const clamp = (n: number): number => Math.min(Math.max(n, 0), MAX_PAGE_SIZE);

/**
 * Nested-list `first` (`Author.books`, `Book.reviews`): the first `first` rows
 * in downstream order, under the same clamp as `authors`. Applied AFTER the
 * batched by-key load, never as part of the loader key, so aliases with
 * different bounds (and the lookahead prefetch, which ignores arguments) share
 * one cached list and one downstream call. `slice` returns a new array, so the
 * DataLoader-cached list is never mutated. Omitted/null keeps the whole list.
 */
function takeFirst<T>(rows: T[], first: number | null | undefined): T[] {
  return first == null ? rows : rows.slice(0, clamp(first));
}

/**
 * A numeric sort key and its direction (1 ascending, -1 descending). The
 * comparator subtracts keys, so `key` must return a finite number (today the
 * contract-validated `Int!` fields `year` and `rating`); a string key such as a
 * future `TITLE_ASC` needs its own comparator, not this subtraction.
 */
interface Ordering<T> {
  key: (row: T) => number;
  dir: 1 | -1;
}

/**
 * Nested-list `orderBy`: the sort key and direction for each enum value.
 * Sorting runs in the gateway over the rows the by-key route already returned
 * (the REST contract has no sort parameter), so it never adds a downstream
 * call and never enters a loader key, the lookahead or the complexity rule.
 */
const BOOK_ORDER: Record<BookOrder, Ordering<BookRow>> = {
  YEAR_ASC: { key: (b) => b.year, dir: 1 },
  YEAR_DESC: { key: (b) => b.year, dir: -1 },
};
const REVIEW_ORDER: Record<ReviewOrder, Ordering<ReviewRow>> = {
  RATING_DESC: { key: (r) => r.rating, dir: -1 },
  RATING_ASC: { key: (r) => r.rating, dir: 1 },
};

/**
 * Sorted COPY of `rows` (omitted/null order returns `rows` as is). Never
 * `.sort()` the loader result itself: it is the DataLoader-cached list shared
 * by every alias and by the lookahead prefetch, so an in-place sort would leak
 * one alias's order into another's. `Array.prototype.sort` is stable (ES2019),
 * so ties keep backend order. The bundled data has no ties.
 */
function orderRows<T>(rows: T[], order: Ordering<T> | undefined): T[] {
  if (order === undefined) return rows;
  const { key, dir } = order;
  return [...rows].sort((a, b) => dir * (key(a) - key(b)));
}

export interface PageArgs {
  first?: number | null;
  after?: string | null;
  last?: number | null;
  before?: string | null;
}

/** A `/authors` page fetched (or about to be) at one offset with `limit`. */
interface SentPage {
  limit: number;
  page: Promise<AuthorPage>;
}

/** A page fetched for `[offset, offset + limit)`; `page.items` may exceed `limit`. */
interface PageWindow {
  offset: number;
  limit: number;
  page: AuthorPage;
}

export class AuthorService {
  /**
   * Request-scoped memo of the `/authors` pages sent downstream, grouped by
   * offset (after cursor decode and clamp). By-key loaders already dedupe
   * across a batch, but the list root calls the datasource directly, so
   * without this N batched ops (or a `top: authors(first:3)` + `all: authors`
   * alias pair) would each re-fetch the head of the list. Pages asked for at
   * one offset in the same tick collect into one fetch at the largest limit,
   * and a later ask whose limit fits a page already sent at that offset (in
   * flight or settled) reuses it: each caller slices its own window, so a
   * bigger page is always safe to share. Other offsets are never sliced from
   * it, which keeps every call a plain `offset`/`limit` page. Promises are
   * stored before they settle and a rejection is kept, so a failing page is
   * called once, not retried per op. `null` when the loaders run without a
   * cache (`cache: false`, as in NAIVE): no dedupe at all. Safe only because
   * no write path changes authors (`addReview` writes reviews only): a future
   * author write must clear `pages`, or later ops in a batch see stale pages.
   */
  private readonly pages: Map<number, SentPage[]> | null;
  /** The page still collecting limits at each offset until its tick ends. */
  private readonly collecting = new Map<number, SentPage>();

  constructor(
    private readonly ds: DataSources,
    private readonly loaders: Loaders,
    dedupePages: boolean,
  ) {
    this.pages = dedupePages ? new Map() : null;
  }

  getAuthor(id: string): Promise<AuthorRow | null> {
    return this.loaders.authorById.load(id);
  }

  /**
   * Relay `first`/`after` (forward) and `last`/`before` (backward) over the
   * offset-paged `/authors` route. Both cursors are validated before any
   * downstream call, and the page is truncated to its clamped size because the
   * backend's `limit` is not trusted (the bundled one maps `limit=0` to 10),
   * which keeps a 0-row page at complexity cost 1 truthful and also enforces
   * the end of a window cut short by `before`.
   */
  async listConnection(args: PageArgs): Promise<Connection<AuthorRow>> {
    const { first, last, after, before } = args;
    if (first != null && last != null) {
      throw new GraphQLError('Pass `first` or `last`, not both', {
        extensions: { code: 'BAD_PAGINATION_ARGS' },
      });
    }
    const start = offsetFromCursor(after);
    // An edge cursor encodes "position after this node", so `before: c` ends the
    // window just before the node whose cursor is c (never before `start`).
    const end = before ? Math.max(start, decodeCursor(before) - 1) : undefined;
    const { offset, limit, page } =
      last == null
        ? await this.forwardWindow(start, end, clamp(first ?? DEFAULT_PAGE_SIZE))
        : await this.backwardWindow(start, end, clamp(last));
    const items = page.items.slice(0, limit);
    for (const author of items) this.loaders.authorById.prime(author.id, author);
    return buildConnection(items, offset, page.total);
  }

  /** The first `limit` items from `start`, cut short by a known `end`. */
  private async forwardWindow(start: number, end: number | undefined, limit: number): Promise<PageWindow> {
    const size = end === undefined ? limit : Math.min(limit, end - start);
    return { offset: start, limit: size, page: await this.fetchPage(start, size) };
  }

  /**
   * The last `limit` items of `[start, end)`. With a known `end` that is one
   * call. Without one the list length is unknown until a page returns `total`
   * (the REST contract has no count or tail route), so read from `start` and,
   * only when the tail does not fit in that page, re-read the last `limit`
   * items: 1 call when the tail fits, 2 when it does not.
   */
  private async backwardWindow(start: number, end: number | undefined, limit: number): Promise<PageWindow> {
    if (end !== undefined) {
      const offset = Math.max(start, end - limit);
      return { offset, limit: end - offset, page: await this.fetchPage(offset, end - offset) };
    }
    const head = await this.fetchPage(start, limit);
    if (head.total - start <= limit) return { offset: start, limit, page: head };
    const offset = head.total - limit;
    // A 0-size tail needs no rows, only the `total` already in hand.
    const page = limit > 0 ? await this.fetchPage(offset, limit) : head;
    return { offset, limit, page };
  }

  /** One downstream call per offset per tick, reused by any limit it covers. */
  private fetchPage(offset: number, limit: number): Promise<AuthorPage> {
    if (this.pages === null) return this.ds.author.listAuthors(offset, limit);
    const sent = this.pages.get(offset)?.find((p) => p.limit >= limit);
    if (sent !== undefined) return sent.page;
    const open = this.collecting.get(offset);
    if (open !== undefined) {
      open.limit = Math.max(open.limit, limit);
      return open.page;
    }
    return this.collect(this.pages, offset, limit).page;
  }

  /**
   * Open a collection window at `offset`: the fetch waits one microtask, so
   * sibling fields and batched ops resolving in the same tick can raise its
   * limit before it is sent. It is recorded as sent at the moment it goes out,
   * so later asks within its limit join it instead of fetching again.
   */
  private collect(pages: Map<number, SentPage[]>, offset: number, limit: number): SentPage {
    const open = { limit };
    const page = Promise.resolve().then(() => {
      this.collecting.delete(offset);
      pages.set(offset, [...(pages.get(offset) ?? []), entry]);
      return this.ds.author.listAuthors(offset, entry.limit);
    });
    const entry: SentPage = Object.assign(open, { page });
    this.collecting.set(offset, entry);
    return entry;
  }
}

/** Normalise a rejection reason so it can be primed into a DataLoader cache. */
function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export class BookService {
  constructor(
    private readonly loaders: Loaders,
    private readonly prefetch: boolean,
  ) {}

  /**
   * Speculatively start `booksForAuthor` so it runs in parallel with the root
   * by-id fetch. DataLoader clears a key whose batch rejects, so a downstream
   * failure that lands before the root fetch returns would otherwise make
   * `Author.books`' own load() re-issue the failing call. The catch therefore
   * re-primes the key with the error (prime only writes when the key is
   * absent and attaches its own no-op catch): the child load reuses that
   * rejection and the failing route is still called exactly once.
   * No-op without a loader cache: the child load could not reuse the result.
   */
  prefetchBooksForAuthor(authorId: string): void {
    if (!this.prefetch) return;
    const loader = this.loaders.booksByAuthorId;
    loader.load(authorId).catch((err: unknown) => {
      loader.prime(authorId, toError(err));
    });
  }

  getBook(id: string): Promise<BookRow | null> {
    return this.loaders.bookById.load(id);
  }

  /** Sort (if `orderBy`) BEFORE `first`, so `first: 1, orderBy: YEAR_DESC` is the latest book. */
  async booksForAuthor(
    authorId: string,
    first?: AuthorBooksArgs['first'],
    orderBy?: AuthorBooksArgs['orderBy'],
  ): Promise<BookRow[]> {
    const books = await this.loaders.booksByAuthorId.load(authorId);
    return takeFirst(orderRows(books, orderBy == null ? undefined : BOOK_ORDER[orderBy]), first);
  }
}

/** Longest accepted review `body`, in UTF-16 code units (`String.length`). */
export const MAX_REVIEW_BODY = 2000;

function badArgument(argument: string, message: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code: 'BAD_ARGUMENT', argument } });
}

/**
 * Refuses an `addReview` the backend would reject, BEFORE any downstream
 * call. WHY in the gateway too: a typed `BAD_ARGUMENT` at 0 calls beats a
 * spent call answered by an opaque downstream 400. `Int!` already rules out
 * non-integers, so only the range is left to check.
 */
function validateNewReview(args: MutationAddReviewArgs): void {
  if (args.rating < 1 || args.rating > 5) {
    throw badArgument('rating', `Argument \`rating\` must be an integer from 1 to 5; received ${args.rating}.`);
  }
  if (args.body.trim().length === 0) {
    throw badArgument('body', 'Argument `body` must not be empty.');
  }
  if (args.body.length > MAX_REVIEW_BODY) {
    throw badArgument('body', `Argument \`body\` accepts at most ${MAX_REVIEW_BODY} characters; received ${args.body.length}.`);
  }
}

/** True for the downstream 404 the create route answers for an unknown book. */
function isDownstreamNotFound(err: unknown): boolean {
  return err instanceof GraphQLError && err.extensions.code === 'DOWNSTREAM_ERROR' && err.extensions.status === 404;
}

export class ReviewService {
  constructor(
    private readonly ds: DataSources,
    private readonly loaders: Loaders,
    private readonly prefetch: boolean,
  ) {}

  /**
   * Validates, then sends the one `POST /reviews` (as `reviewer`, the
   * authenticated caller). On success the book's `reviewsByBookId` key and
   * the new id's `reviewById` key are cleared, so a later `Book.reviews` or
   * `review(id)` in this response re-reads and sees the new review
   * (read-your-write, even after an earlier miss on that id in a shared-loader
   * HTTP batch); a rejected write leaves the cache as it was.
   */
  async addReview(reviewer: string, args: MutationAddReviewArgs): Promise<ReviewRow> {
    validateNewReview(args);
    const { bookId, rating, body } = args;
    let row: ReviewRow;
    try {
      row = await this.ds.reviewWrite.addReview({ bookId, rating, body, reviewer });
    } catch (err: unknown) {
      if (!isDownstreamNotFound(err)) throw err;
      throw new GraphQLError(`Book ${bookId} not found`, { extensions: { code: 'NOT_FOUND', id: bookId } });
    }
    this.loaders.reviewsByBookId.clear(bookId);
    this.loaders.reviewById.clear(row.id);
    return row;
  }

  getReview(id: string): Promise<ReviewRow | null> {
    return this.loaders.reviewById.load(id);
  }

  /** Same contract as `BookService.prefetchBooksForAuthor`, for `Book.reviews`. */
  prefetchReviewsForBook(bookId: string): void {
    if (!this.prefetch) return;
    const loader = this.loaders.reviewsByBookId;
    loader.load(bookId).catch((err: unknown) => {
      loader.prime(bookId, toError(err));
    });
  }

  /** Same sort-then-`first` contract as `BookService.booksForAuthor`. */
  async reviewsForBook(
    bookId: string,
    first?: BookReviewsArgs['first'],
    orderBy?: BookReviewsArgs['orderBy'],
  ): Promise<ReviewRow[]> {
    const reviews = await this.loaders.reviewsByBookId.load(bookId);
    return takeFirst(orderRows(reviews, orderBy == null ? undefined : REVIEW_ORDER[orderBy]), first);
  }
}

export interface Services {
  author: AuthorService;
  book: BookService;
  review: ReviewService;
}

/**
 * `prefetch` must mirror the loaders' `cache` option: a speculative load only
 * pays off when the child resolver's later load() is served from that cache.
 * The same flag gates the author page memo, so NAIVE stays a true no-cache
 * baseline (every resolver call is a downstream call).
 */
export function buildServices(ds: DataSources, loaders: Loaders, prefetch: boolean): Services {
  return {
    author: new AuthorService(ds, loaders, prefetch),
    book: new BookService(loaders, prefetch),
    review: new ReviewService(ds, loaders, prefetch),
  };
}
