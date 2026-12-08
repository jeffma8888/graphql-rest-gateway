import type { Plugin } from 'graphql-yoga';
import type { AuthContext } from './context.js';

/**
 * Opt-in per-caller request limit (`createGateway({ rateLimit })`). WHY it
 * exists: every GraphQL request fans out into several REST calls, and
 * `maxDownstreamCalls`/`maxBatchSize` cap only ONE request, so a single noisy
 * caller could still turn a request flood into unbounded backend load. The
 * limit is keyed on the identity the edge already resolves, not on an IP, so
 * it follows the caller through proxies and NAT.
 */

/** A fixed window: at most `max` GraphQL edge HTTP requests per caller per `windowMs`. */
export interface RateLimitOptions {
  windowMs: number;
  max: number;
}

/**
 * Most caller buckets one gateway tracks. WHY bounded: callers are keyed on
 * a caller-chosen `userId`, so an unbounded map would let a client that mints
 * ids grow gateway memory without limit. The oldest bucket goes first.
 */
export const MAX_RATE_LIMIT_BUCKETS = 1000;

/** One key for every signed-out caller. WHY a symbol: no `userId` string can ever collide with it. */
const ANONYMOUS: unique symbol = Symbol('anonymous');

interface Bucket {
  windowStart: number;
  count: number;
}

/** Admitted, or refused with the ms left in the caller's window. */
type Admission = { admitted: true } | { admitted: false; retryAfterMs: number };

/**
 * Fixed-window counters, one per caller, per gateway (never module-global).
 * WHY a `Map` in insertion order: a bucket is re-inserted when its window
 * restarts, so the first entry is always the one with the oldest window,
 * which makes eviction O(1).
 */
export class RateLimiter {
  private readonly buckets = new Map<string | typeof ANONYMOUS, Bucket>();

  constructor(private readonly options: RateLimitOptions) {}

  /** Counts one request for `userId` (null = anonymous). A 429-refused request spends no unit. */
  admit(userId: string | null, now: number = Date.now()): Admission {
    const key = userId ?? ANONYMOUS;
    const { windowMs, max } = this.options;
    let bucket = this.buckets.get(key);
    if (bucket === undefined || now - bucket.windowStart >= windowMs) {
      this.buckets.delete(key);
      bucket = { windowStart: now, count: 0 };
      this.buckets.set(key, bucket);
      this.evictOverflow();
    }
    if (bucket.count >= max) return { admitted: false, retryAfterMs: bucket.windowStart + windowMs - now };
    bucket.count += 1;
    return { admitted: true };
  }

  private evictOverflow(): void {
    for (const key of this.buckets.keys()) {
      if (this.buckets.size <= MAX_RATE_LIMIT_BUCKETS) return;
      this.buckets.delete(key);
    }
  }
}

/**
 * The typed 429. Same envelope as the 413 `REQUEST_TOO_LARGE`, with no
 * `data` key because nothing was executed. `Retry-After` is whole seconds
 * rounded up (HTTP allows no fractions), never 0, so a client honouring it
 * never retries before the window ends.
 */
export function rateLimited(retryAfterMs: number): Response {
  const body = {
    errors: [
      {
        message: `Rate limit exceeded, retry in ${retryAfterMs} ms`,
        extensions: { code: 'RATE_LIMITED', retryAfterMs },
      },
    ],
  };
  return new Response(JSON.stringify(body), {
    status: 429,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'retry-after': String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
    },
  });
}

/**
 * Admission at the GraphQL edge. WHY `onRequestParse`: Yoga runs it once
 * per HTTP request (a whole batch included) after every `onRequest` hook, so
 * `/healthz`, `/readyz`, GraphiQL, CORS preflights and unknown paths have
 * already been answered and never spend a unit, and before the body is
 * parsed, so a refused request costs no parse and 0 downstream calls.
 * `resolveAuth` is the edge's own identity rule; it runs here, before parse,
 * which is why the `authenticate` verifier is called even for a request
 * later refused at parse or validation (its result is reused by the context).
 * An async verdict is awaited here (Yoga awaits a Promise from this hook), so
 * the bucket is the verified `userId`, never a provisional anonymous one.
 */
export function rateLimitPlugin(
  limiter: RateLimiter,
  resolveAuth: (request: Request) => AuthContext | Promise<AuthContext>,
): Plugin {
  return {
    onRequestParse({ request, endResponse }) {
      const admit = (auth: AuthContext): void => {
        const admission = limiter.admit(auth.userId);
        if (!admission.admitted) endResponse(rateLimited(admission.retryAfterMs));
      };
      const auth = resolveAuth(request);
      return auth instanceof Promise ? auth.then(admit) : admit(auth);
    },
  };
}
