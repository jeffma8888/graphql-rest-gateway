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
 * split estate changes nothing). A new review changes only the by-book review
 * lists: no author or book row carries a review-derived field. A write route
 * missing here clears every cached body, so forgetting an entry costs calls,
 * never correctness.
 */
export const WRITE_INVALIDATES: Readonly<Record<string, readonly string[]>> = {
  [REVIEWS_ROUTE]: ['/reviews/by-book'],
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
