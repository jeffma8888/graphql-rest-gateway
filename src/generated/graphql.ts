import { GraphQLResolveInfo } from 'graphql';
import { AuthorRow, BookRow, ReviewRow } from '../rest-backend/data.js';
import { AuthorConnectionModel, AuthorEdgeModel } from '../gateway/models.js';
import { GatewayContext } from '../gateway/context.js';
export type Maybe<T> = T | null;
export type InputMaybe<T> = Maybe<T>;
export type Exact<T extends { [key: string]: unknown }> = { [K in keyof T]: T[K] };
export type MakeOptional<T, K extends keyof T> = Omit<T, K> & { [SubKey in K]?: Maybe<T[SubKey]> };
export type MakeMaybe<T, K extends keyof T> = Omit<T, K> & { [SubKey in K]: Maybe<T[SubKey]> };
export type MakeEmpty<T extends { [key: string]: unknown }, K extends keyof T> = { [_ in K]?: never };
export type Incremental<T> = T | { [P in keyof T]?: P extends ' $fragmentName' | '__typename' ? T[P] : never };
export type RequireFields<T, K extends keyof T> = Omit<T, K> & { [P in K]-?: NonNullable<T[P]> };
/** All built-in and custom scalars, mapped to their actual values */
export type Scalars = {
  ID: { input: string; output: string; }
  String: { input: string; output: string; }
  Boolean: { input: boolean; output: boolean; }
  Int: { input: number; output: number; }
  Float: { input: number; output: number; }
};

export type Author = {
  bio: Scalars['String']['output'];
  /**
   * All books by this author. Resolved through a batched DataLoader -> one downstream call for a whole page of authors.
   * `first` keeps at most that many books (clamped to 0..100; omitted or null keeps all). The
   * slice happens after the one batched fetch, so it never adds a downstream call.
   * `orderBy` sorts the fetched books in the gateway BEFORE `first` is applied (omitted or
   * null keeps backend order); it is not pushed down, so calls and admission cost are unchanged.
   */
  books: Array<Book>;
  id: Scalars['ID']['output'];
  name: Scalars['String']['output'];
};


export type AuthorBooksArgs = {
  first?: InputMaybe<Scalars['Int']['input']>;
  orderBy?: InputMaybe<BookOrder>;
};

export type AuthorConnection = {
  edges: Array<AuthorEdge>;
  pageInfo: PageInfo;
  /** Total number of authors available across all pages. */
  totalCount: Scalars['Int']['output'];
};

export type AuthorEdge = {
  /** Opaque cursor marking this edge's position; pass as `after` to read the items following this node, or as `before` to read the items preceding it. */
  cursor: Scalars['String']['output'];
  node: Author;
};

export type Book = {
  /** The author of this book (batched by author id). */
  author: Author;
  id: Scalars['ID']['output'];
  /**
   * All reviews for this book. Batched by book id -> one downstream call for a whole page of books.
   * `first` keeps at most that many reviews (same clamp and semantics as `Author.books(first)`).
   * `orderBy` sorts the fetched reviews in the gateway BEFORE `first` is applied, with the same
   * semantics as `Author.books(orderBy)`: `reviews(first: 1, orderBy: RATING_DESC)` is the top review.
   */
  reviews: Array<Review>;
  title: Scalars['String']['output'];
  year: Scalars['Int']['output'];
};


export type BookReviewsArgs = {
  first?: InputMaybe<Scalars['Int']['input']>;
  orderBy?: InputMaybe<ReviewOrder>;
};

/**
 * Order for `Author.books(orderBy)`, applied in the gateway to the books the backend
 * returned. The sort is stable: books with equal years keep backend order.
 */
export type BookOrder =
  /** Oldest first (publication year ascending). */
  | 'YEAR_ASC'
  /** Newest first (publication year descending): `books(first: 1, orderBy: YEAR_DESC)` is the latest book. */
  | 'YEAR_DESC';

/** The write path. Root fields of a mutation run one after another, in document order. */
export type Mutation = {
  /**
   * Adds a review to the book `bookId` and returns the stored review. Requires an
   * authenticated caller (a missing or unparseable bearer token is UNAUTHENTICATED)
   * whose token carries the `write` scope (e.g. `Bearer user:42:read,write`); without
   * it the request is FORBIDDEN at 0 downstream calls, checked after UNAUTHENTICATED
   * and before the argument checks. The caller's user id becomes the reviewer.
   * `rating` must be an integer in 1..5 and `body` non-empty after trimming, at most
   * 2000 characters; otherwise BAD_ARGUMENT. All checks run before any downstream call. Costs exactly 1 downstream call
   * (`POST /reviews`), never shared with another request's identical write; an unknown
   * book is NOT_FOUND. Afterwards, `Book.reviews` in the same response includes it.
   */
  addReview: Review;
};


/** The write path. Root fields of a mutation run one after another, in document order. */
export type MutationAddReviewArgs = {
  body: Scalars['String']['input'];
  bookId: Scalars['ID']['input'];
  rating: Scalars['Int']['input'];
};

export type PageInfo = {
  /** Cursor of the last edge on this page; pass as `after` to read the next page. */
  endCursor?: Maybe<Scalars['String']['output']>;
  /** True when more items follow this page; keep paging forward with `after: endCursor`. */
  hasNextPage: Scalars['Boolean']['output'];
  /** True when more items precede this page; keep paging backward with `before: startCursor`. */
  hasPreviousPage: Scalars['Boolean']['output'];
  /** Cursor of the first edge on this page; pass as `before` to read the previous page. */
  startCursor?: Maybe<Scalars['String']['output']>;
};

export type Query = {
  /** Fetch a single author by id (batched via DataLoader under the hood). */
  author?: Maybe<Author>;
  /**
   * Relay-style cursor-paginated list of authors.
   * Forward: `first` (default 10 when neither `first` nor `last` is given) items
   * after the opaque `after` cursor. Backward: the `last` items before the opaque
   * `before` cursor (or before the end of the list). `first` and `last` together
   * is a BAD_PAGINATION_ARGS error. Page sizes clamp to 0..100.
   */
  authors: AuthorConnection;
  /**
   * Bulk lookup: the authors for `ids`, in the order given (a repeated id repeats
   * its author). One batched downstream call for the whole list. An unknown id
   * yields `null` at its index plus a NOT_FOUND error for that item. At most 100
   * ids per request; more is a BAD_ARGUMENT error before any downstream call.
   * Named `authorsByIds` because `authors` is the cursor-paginated connection.
   */
  authorsByIds: Array<Maybe<Author>>;
  /** Fetch a single book by id (batched via DataLoader under the hood). */
  book?: Maybe<Book>;
  /**
   * Bulk lookup: the books for `ids`, in the order given (a repeated id repeats
   * its book). One batched downstream call for the whole list. An unknown id
   * yields `null` at its index plus a NOT_FOUND error for that item. At most 100
   * ids per request; more is a BAD_ARGUMENT error before any downstream call.
   */
  books: Array<Maybe<Book>>;
  /**
   * Fetch a single review by id, e.g. the id `addReview` returned (batched via
   * DataLoader under the hood). An unknown id is `null` plus a NOT_FOUND error.
   */
  review?: Maybe<Review>;
  /**
   * Bulk lookup: the reviews for `ids`, in the order given (a repeated id repeats
   * its review). One batched downstream call for the whole list. An unknown id
   * yields `null` at its index plus a NOT_FOUND error for that item. At most 100
   * ids per request; more is a BAD_ARGUMENT error before any downstream call.
   */
  reviews: Array<Maybe<Review>>;
};


export type QueryAuthorArgs = {
  id: Scalars['ID']['input'];
};


export type QueryAuthorsArgs = {
  after?: InputMaybe<Scalars['String']['input']>;
  before?: InputMaybe<Scalars['String']['input']>;
  first?: InputMaybe<Scalars['Int']['input']>;
  last?: InputMaybe<Scalars['Int']['input']>;
};


export type QueryAuthorsByIdsArgs = {
  ids: Array<Scalars['ID']['input']>;
};


export type QueryBookArgs = {
  id: Scalars['ID']['input'];
};


export type QueryBooksArgs = {
  ids: Array<Scalars['ID']['input']>;
};


export type QueryReviewArgs = {
  id: Scalars['ID']['input'];
};


export type QueryReviewsArgs = {
  ids: Array<Scalars['ID']['input']>;
};

export type Review = {
  body: Scalars['String']['output'];
  /** The book this review is for (batched by book id). */
  book: Book;
  id: Scalars['ID']['output'];
  rating: Scalars['Int']['output'];
  /**
   * Reviewer display name. Demonstrates auth-context threading: redacted to
   * "REDACTED" unless the request carries a valid bearer token AND the `pii`
   * scope is present.
   */
  reviewer: Scalars['String']['output'];
};

/**
 * Order for `Book.reviews(orderBy)`, applied in the gateway to the reviews the backend
 * returned. The sort is stable: reviews with equal ratings keep backend order.
 */
export type ReviewOrder =
  /** Lowest rating first. */
  | 'RATING_ASC'
  /** Highest rating first. */
  | 'RATING_DESC';

export type WithIndex<TObject> = TObject & Record<string, any>;
export type ResolversObject<TObject> = WithIndex<TObject>;

export type ResolverTypeWrapper<T> = Promise<T> | T;


export type ResolverWithResolve<TResult, TParent, TContext, TArgs> = {
  resolve: ResolverFn<TResult, TParent, TContext, TArgs>;
};
export type Resolver<TResult, TParent = {}, TContext = {}, TArgs = {}> = ResolverFn<TResult, TParent, TContext, TArgs> | ResolverWithResolve<TResult, TParent, TContext, TArgs>;

export type ResolverFn<TResult, TParent, TContext, TArgs> = (
  parent: TParent,
  args: TArgs,
  context: TContext,
  info: GraphQLResolveInfo
) => Promise<TResult> | TResult;

export type SubscriptionSubscribeFn<TResult, TParent, TContext, TArgs> = (
  parent: TParent,
  args: TArgs,
  context: TContext,
  info: GraphQLResolveInfo
) => AsyncIterable<TResult> | Promise<AsyncIterable<TResult>>;

export type SubscriptionResolveFn<TResult, TParent, TContext, TArgs> = (
  parent: TParent,
  args: TArgs,
  context: TContext,
  info: GraphQLResolveInfo
) => TResult | Promise<TResult>;

export interface SubscriptionSubscriberObject<TResult, TKey extends string, TParent, TContext, TArgs> {
  subscribe: SubscriptionSubscribeFn<{ [key in TKey]: TResult }, TParent, TContext, TArgs>;
  resolve?: SubscriptionResolveFn<TResult, { [key in TKey]: TResult }, TContext, TArgs>;
}

export interface SubscriptionResolverObject<TResult, TParent, TContext, TArgs> {
  subscribe: SubscriptionSubscribeFn<any, TParent, TContext, TArgs>;
  resolve: SubscriptionResolveFn<TResult, any, TContext, TArgs>;
}

export type SubscriptionObject<TResult, TKey extends string, TParent, TContext, TArgs> =
  | SubscriptionSubscriberObject<TResult, TKey, TParent, TContext, TArgs>
  | SubscriptionResolverObject<TResult, TParent, TContext, TArgs>;

export type SubscriptionResolver<TResult, TKey extends string, TParent = {}, TContext = {}, TArgs = {}> =
  | ((...args: any[]) => SubscriptionObject<TResult, TKey, TParent, TContext, TArgs>)
  | SubscriptionObject<TResult, TKey, TParent, TContext, TArgs>;

export type TypeResolveFn<TTypes, TParent = {}, TContext = {}> = (
  parent: TParent,
  context: TContext,
  info: GraphQLResolveInfo
) => Maybe<TTypes> | Promise<Maybe<TTypes>>;

export type IsTypeOfResolverFn<T = {}, TContext = {}> = (obj: T, context: TContext, info: GraphQLResolveInfo) => boolean | Promise<boolean>;

export type NextResolverFn<T> = () => Promise<T>;

export type DirectiveResolverFn<TResult = {}, TParent = {}, TContext = {}, TArgs = {}> = (
  next: NextResolverFn<TResult>,
  parent: TParent,
  args: TArgs,
  context: TContext,
  info: GraphQLResolveInfo
) => TResult | Promise<TResult>;



/** Mapping between all available schema types and the resolvers types */
export type ResolversTypes = ResolversObject<{
  Author: ResolverTypeWrapper<AuthorRow>;
  AuthorConnection: ResolverTypeWrapper<AuthorConnectionModel>;
  AuthorEdge: ResolverTypeWrapper<AuthorEdgeModel>;
  Book: ResolverTypeWrapper<BookRow>;
  BookOrder: BookOrder;
  Boolean: ResolverTypeWrapper<Scalars['Boolean']['output']>;
  ID: ResolverTypeWrapper<Scalars['ID']['output']>;
  Int: ResolverTypeWrapper<Scalars['Int']['output']>;
  Mutation: ResolverTypeWrapper<{}>;
  PageInfo: ResolverTypeWrapper<PageInfo>;
  Query: ResolverTypeWrapper<{}>;
  Review: ResolverTypeWrapper<ReviewRow>;
  ReviewOrder: ReviewOrder;
  String: ResolverTypeWrapper<Scalars['String']['output']>;
}>;

/** Mapping between all available schema types and the resolvers parents */
export type ResolversParentTypes = ResolversObject<{
  Author: AuthorRow;
  AuthorConnection: AuthorConnectionModel;
  AuthorEdge: AuthorEdgeModel;
  Book: BookRow;
  Boolean: Scalars['Boolean']['output'];
  ID: Scalars['ID']['output'];
  Int: Scalars['Int']['output'];
  Mutation: {};
  PageInfo: PageInfo;
  Query: {};
  Review: ReviewRow;
  String: Scalars['String']['output'];
}>;

export type DeferDirectiveArgs = {
  if?: Scalars['Boolean']['input'];
  label?: Maybe<Scalars['String']['input']>;
};

export type DeferDirectiveResolver<Result, Parent, ContextType = GatewayContext, Args = DeferDirectiveArgs> = DirectiveResolverFn<Result, Parent, ContextType, Args>;

export type RequiresScopeDirectiveArgs = {
  scope: Scalars['String']['input'];
};

export type RequiresScopeDirectiveResolver<Result, Parent, ContextType = GatewayContext, Args = RequiresScopeDirectiveArgs> = DirectiveResolverFn<Result, Parent, ContextType, Args>;

export type AuthorResolvers<ContextType = GatewayContext, ParentType extends ResolversParentTypes['Author'] = ResolversParentTypes['Author']> = ResolversObject<{
  bio?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  books?: Resolver<Array<ResolversTypes['Book']>, ParentType, ContextType, Partial<AuthorBooksArgs>>;
  id?: Resolver<ResolversTypes['ID'], ParentType, ContextType>;
  name?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  __isTypeOf?: IsTypeOfResolverFn<ParentType, ContextType>;
}>;

export type AuthorConnectionResolvers<ContextType = GatewayContext, ParentType extends ResolversParentTypes['AuthorConnection'] = ResolversParentTypes['AuthorConnection']> = ResolversObject<{
  edges?: Resolver<Array<ResolversTypes['AuthorEdge']>, ParentType, ContextType>;
  pageInfo?: Resolver<ResolversTypes['PageInfo'], ParentType, ContextType>;
  totalCount?: Resolver<ResolversTypes['Int'], ParentType, ContextType>;
  __isTypeOf?: IsTypeOfResolverFn<ParentType, ContextType>;
}>;

export type AuthorEdgeResolvers<ContextType = GatewayContext, ParentType extends ResolversParentTypes['AuthorEdge'] = ResolversParentTypes['AuthorEdge']> = ResolversObject<{
  cursor?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  node?: Resolver<ResolversTypes['Author'], ParentType, ContextType>;
  __isTypeOf?: IsTypeOfResolverFn<ParentType, ContextType>;
}>;

export type BookResolvers<ContextType = GatewayContext, ParentType extends ResolversParentTypes['Book'] = ResolversParentTypes['Book']> = ResolversObject<{
  author?: Resolver<ResolversTypes['Author'], ParentType, ContextType>;
  id?: Resolver<ResolversTypes['ID'], ParentType, ContextType>;
  reviews?: Resolver<Array<ResolversTypes['Review']>, ParentType, ContextType, Partial<BookReviewsArgs>>;
  title?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  year?: Resolver<ResolversTypes['Int'], ParentType, ContextType>;
  __isTypeOf?: IsTypeOfResolverFn<ParentType, ContextType>;
}>;

export type MutationResolvers<ContextType = GatewayContext, ParentType extends ResolversParentTypes['Mutation'] = ResolversParentTypes['Mutation']> = ResolversObject<{
  addReview?: Resolver<ResolversTypes['Review'], ParentType, ContextType, RequireFields<MutationAddReviewArgs, 'body' | 'bookId' | 'rating'>>;
}>;

export type PageInfoResolvers<ContextType = GatewayContext, ParentType extends ResolversParentTypes['PageInfo'] = ResolversParentTypes['PageInfo']> = ResolversObject<{
  endCursor?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  hasNextPage?: Resolver<ResolversTypes['Boolean'], ParentType, ContextType>;
  hasPreviousPage?: Resolver<ResolversTypes['Boolean'], ParentType, ContextType>;
  startCursor?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  __isTypeOf?: IsTypeOfResolverFn<ParentType, ContextType>;
}>;

export type QueryResolvers<ContextType = GatewayContext, ParentType extends ResolversParentTypes['Query'] = ResolversParentTypes['Query']> = ResolversObject<{
  author?: Resolver<Maybe<ResolversTypes['Author']>, ParentType, ContextType, RequireFields<QueryAuthorArgs, 'id'>>;
  authors?: Resolver<ResolversTypes['AuthorConnection'], ParentType, ContextType, Partial<QueryAuthorsArgs>>;
  authorsByIds?: Resolver<Array<Maybe<ResolversTypes['Author']>>, ParentType, ContextType, RequireFields<QueryAuthorsByIdsArgs, 'ids'>>;
  book?: Resolver<Maybe<ResolversTypes['Book']>, ParentType, ContextType, RequireFields<QueryBookArgs, 'id'>>;
  books?: Resolver<Array<Maybe<ResolversTypes['Book']>>, ParentType, ContextType, RequireFields<QueryBooksArgs, 'ids'>>;
  review?: Resolver<Maybe<ResolversTypes['Review']>, ParentType, ContextType, RequireFields<QueryReviewArgs, 'id'>>;
  reviews?: Resolver<Array<Maybe<ResolversTypes['Review']>>, ParentType, ContextType, RequireFields<QueryReviewsArgs, 'ids'>>;
}>;

export type ReviewResolvers<ContextType = GatewayContext, ParentType extends ResolversParentTypes['Review'] = ResolversParentTypes['Review']> = ResolversObject<{
  body?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  book?: Resolver<ResolversTypes['Book'], ParentType, ContextType>;
  id?: Resolver<ResolversTypes['ID'], ParentType, ContextType>;
  rating?: Resolver<ResolversTypes['Int'], ParentType, ContextType>;
  reviewer?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  __isTypeOf?: IsTypeOfResolverFn<ParentType, ContextType>;
}>;

export type Resolvers<ContextType = GatewayContext> = ResolversObject<{
  Author?: AuthorResolvers<ContextType>;
  AuthorConnection?: AuthorConnectionResolvers<ContextType>;
  AuthorEdge?: AuthorEdgeResolvers<ContextType>;
  Book?: BookResolvers<ContextType>;
  Mutation?: MutationResolvers<ContextType>;
  PageInfo?: PageInfoResolvers<ContextType>;
  Query?: QueryResolvers<ContextType>;
  Review?: ReviewResolvers<ContextType>;
}>;

export type DirectiveResolvers<ContextType = GatewayContext> = ResolversObject<{
  defer?: DeferDirectiveResolver<any, any, ContextType>;
  requiresScope?: RequiresScopeDirectiveResolver<any, any, ContextType>;
}>;
