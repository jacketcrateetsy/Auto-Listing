import type { NextFunction, Response } from 'express';
import type { AuthenticatedRequest } from '../auth/verifyFirebaseToken.ts';

export interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
  now?: () => number;
  maxTrackedKeys?: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly now: () => number;
  private readonly maxTrackedKeys: number;

  constructor(options: Omit<RateLimitOptions, 'keyPrefix'>) {
    if (!Number.isFinite(options.windowMs) || options.windowMs <= 0) {
      throw new Error('Rate limiter windowMs must be positive.');
    }
    if (!Number.isInteger(options.maxRequests) || options.maxRequests <= 0) {
      throw new Error('Rate limiter maxRequests must be a positive integer.');
    }
    this.windowMs = options.windowMs;
    this.maxRequests = options.maxRequests;
    this.now = options.now ?? (() => Date.now());
    this.maxTrackedKeys = options.maxTrackedKeys ?? 10_000;
  }

  check(key: string): RateLimitDecision {
    const current = this.now();
    const cutoff = current - this.windowMs;
    const existing = this.buckets.get(key) || [];
    const active = existing.filter((ts) => ts > cutoff);

    if (active.length >= this.maxRequests) {
      const oldest = active[0];
      const retryAfterMs = Math.max(1000, oldest + this.windowMs - current);
      this.buckets.set(key, active);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
      };
    }

    active.push(current);
    if (this.buckets.size >= this.maxTrackedKeys && !this.buckets.has(key)) {
      this.prune(cutoff);
      if (this.buckets.size >= this.maxTrackedKeys) {
        const firstKey = this.buckets.keys().next().value;
        if (firstKey !== undefined) {
          this.buckets.delete(firstKey);
        }
      }
    }
    this.buckets.set(key, active);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - active.length),
      retryAfterSeconds: 0,
    };
  }

  private prune(cutoff: number): void {
    for (const [k, timestamps] of this.buckets.entries()) {
      const filtered = timestamps.filter((ts) => ts > cutoff);
      if (filtered.length === 0) {
        this.buckets.delete(k);
      } else {
        this.buckets.set(k, filtered);
      }
    }
  }
}

export function createUserRateLimiter(options: RateLimitOptions) {
  const limiter = new SlidingWindowRateLimiter(options);
  const middleware = (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const identity = req.user?.uid || req.ip || 'anonymous';
    const decision = limiter.check(`${options.keyPrefix}:${identity}`);
    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(decision.remaining));
    if (!decision.allowed) {
      res.setHeader('Retry-After', String(decision.retryAfterSeconds));
      res.status(429).json({
        error: `Rate limit exceeded. Please retry in ${decision.retryAfterSeconds} second(s).`,
        retryAfterSeconds: decision.retryAfterSeconds,
      });
      return;
    }
    next();
  };
  return Object.assign(middleware, { limiter });
}
