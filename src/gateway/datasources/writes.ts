import type { ReviewRow } from '../../rest-backend/data.js';
import { REVIEW_FIELDS, describeKind, readRow } from './contract.js';
import type { RestClient } from './rest-client.js';

/**
 * REST WRITE data sources: the downstream routes that change data. WHY a
 * module of their own, apart from the read sources in `./index`: `npm run
 * check-backend` probes every read route in `./index` before cut-over, and a
 * write must never be probed (it would create data on the operator's
 * backend), so the two route lists are kept apart by construction.
 */

/** The route `addReview` posts to. */
const REVIEWS_ROUTE = '/reviews';

/**
 * Write route → the GET routes (in `./index`) whose bodies it can change.
 * WHY declared here: this module owns the write routes, and the shared TTL
 * cache reads this table on every sent write to clear only those routes'
 * bodies (matched by route template, never URL, so a base path prefix or a
 * split estate changes nothing). A new review changes only the review bodies:
 * the by-book lists gain a row, and a cached by-id body may hold the new id as
 * a miss (a read-before-write probe), which must not outlive the write. No
 * author or book row carries a review-derived field. A write route
 * missing here clears every cached body, so forgetting an entry costs calls,
 * never correctness.
 */
export const WRITE_INVALIDATES: Readonly<Record<string, readonly string[]>> = {
  [REVIEWS_ROUTE]: ['/reviews/by-book', '/reviews/by-ids'],
};

/**
 * Write route → the one by-key GET route (of its `WRITE_INVALIDATES` list)
 * that the body's key `field` scopes: of that route's cached bodies, only
 * those whose sent ids include the written key are dropped. WHY: the backend
 * assumption is that `POST /reviews` changes only the posted book's by-book
 * list, so the other books' lists (and the rows they serve to by-id reads)
 * stay valid. WHY `/reviews/by-ids` is not keyed: a cached miss there may be
 * the new review's id, which the body does not carry, so it is still cleared
 * whole. A write route missing here, or a body whose key is not a string,
 * clears its routes whole.
 */
export const WRITE_KEYS: Readonly<Record<string, { route: string; field: string }>> = {
  [REVIEWS_ROUTE]: { route: '/reviews/by-book', field: 'bookId' },
};

/** The `POST /reviews` body: a review row minus the id the backend assigns. */
export type NewReview = Omit<ReviewRow, 'id'>;

const reviewRow = (body: unknown): ReviewRow => readRow<ReviewRow>(body, REVIEW_FIELDS, describeKind, 'review');

export class ReviewWriteDataSource {
  constructor(private readonly client: RestClient) {}

  /** Creates one review; the reply is the stored row, contract-checked like a read. */
  addReview(input: NewReview): Promise<ReviewRow> {
    return this.client.post(REVIEWS_ROUTE, input, reviewRow);
  }
}
