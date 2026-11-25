import { RelayError } from "./errors.js";

/** Relay limits. Defaults are wire 6.3. */
export interface RelayLimits {
  /** Largest WebSocket message a viewer may send, and largest `data` body a daemon may send. */
  maxMessageBytes: number;
  /** Bytes queued for one socket before it is closed with `relay.slow_consumer`. */
  maxBufferedBytes: number;
  maxViewersPerHub: number;
  /** Live sockets, daemons and viewers together. */
  maxConnections: number;
  maxConnectionsPerIp: number;
  upgradesPerMinutePerIp: number;
  pingIntervalMs: number;
  /** How long a daemon socket may take to answer the challenge. */
  registerTimeoutMs: number;
}

export const DEFAULT_LIMITS: Readonly<RelayLimits> = Object.freeze({
  maxMessageBytes: 1024 * 1024,
  maxBufferedBytes: 4 * 1024 * 1024,
  maxViewersPerHub: 64,
  maxConnections: 2000,
  maxConnectionsPerIp: 50,
  upgradesPerMinutePerIp: 120,
  pingIntervalMs: 30_000,
  registerTimeoutMs: 10_000,
});

export function resolveLimits(overrides: Partial<RelayLimits> = {}): RelayLimits {
  const limits = { ...DEFAULT_LIMITS };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    if (!(key in DEFAULT_LIMITS)) {
      throw new RelayError("relay.invalid_config", `Unknown limit "${key}".`, { details: { key } });
    }
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      throw new RelayError("relay.invalid_config", `Limit "${key}" must be a positive integer.`, {
        details: { key, value },
      });
    }
    limits[key as keyof RelayLimits] = value;
  }
  return limits;
}

export type RateDecision = { allowed: true } | { allowed: false; retryAfterMs: number; overBy: number };

interface Bucket {
  count: number;
  windowStartMs: number;
}

/**
 * Fixed window counter per key (kept from 0.1). Least recently used buckets are evicted past `maxBuckets`, so a
 * flood of distinct keys cannot grow memory without bound.
 */
export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly maxPerWindow: number,
    private readonly windowMs: number,
    private readonly maxBuckets = 100_000,
  ) {}

  hit(key: string, now: number): RateDecision {
    let bucket = this.buckets.get(key);
    if (!bucket || now - bucket.windowStartMs >= this.windowMs) {
      bucket = { count: 0, windowStartMs: now };
    }
    bucket.count += 1;
    this.buckets.delete(key);
    this.buckets.set(key, bucket);
    while (this.buckets.size > this.maxBuckets) {
      const oldest = this.buckets.keys().next();
      if (oldest.done) break;
      this.buckets.delete(oldest.value);
    }
    if (bucket.count <= this.maxPerWindow) return { allowed: true };
    return {
      allowed: false,
      retryAfterMs: Math.max(1, bucket.windowStartMs + this.windowMs - now),
      overBy: bucket.count - this.maxPerWindow,
    };
  }

  sweep(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.windowStartMs >= this.windowMs) this.buckets.delete(key);
    }
  }

  get size(): number {
    return this.buckets.size;
  }
}
