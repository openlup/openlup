import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

const OTP_PATTERN = /^\d{6}$/u;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;

/** Generates a uniformly random 6-digit numeric one-time code. */
export function generateSixDigitOtp(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

/** Generates a 16-byte cryptographic hex salt for OTP HMAC hashing. */
export function generateOtpSalt(): string {
  return randomBytes(16).toString("hex");
}

/** Computes a salted HMAC-SHA256 digest for a 6-digit OTP code. */
export function hashOtpCode(secret: string, salt: string, code: string): string {
  if (!secret || secret.trim().length < 16) {
    throw new Error("otp_hmac_secret_invalid");
  }
  if (!salt || salt.length < 8) {
    throw new Error("otp_salt_invalid");
  }
  if (!OTP_PATTERN.test(code)) {
    throw new Error("otp_code_format_invalid");
  }
  return createHmac("sha256", secret).update(`${salt}:${code}`, "utf8").digest("hex");
}

/** Constant-time verification of a 6-digit OTP code against a stored salted HMAC-SHA256 digest. */
export function verifyOtpCode(
  secret: string,
  salt: string,
  code: string,
  expectedHash: string,
): boolean {
  if (!OTP_PATTERN.test(code) || !SHA256_HEX_PATTERN.test(expectedHash) || !salt || !secret) {
    return false;
  }
  const computed = createHmac("sha256", secret).update(`${salt}:${code}`, "utf8").digest("hex");
  return timingSafeEqual(Buffer.from(computed, "hex"), Buffer.from(expectedHash, "hex"));
}

export interface OtpRateLimitResult {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

export interface OtpRateLimiterOptions {
  readonly windowMs?: number;
  readonly maxPerEmail?: number;
  readonly maxPerIp?: number;
  readonly now?: () => number;
}

/** Sliding-window per-email and per-IP rate limiter for OTP request and verify endpoints. */
export function createOtpRateLimiter(options: OtpRateLimiterOptions = {}) {
  const windowMs = options.windowMs ?? 600_000;
  const maxPerEmail = options.maxPerEmail ?? 5;
  const maxPerIp = options.maxPerIp ?? 20;
  const now = options.now ?? Date.now;
  const emailHits = new Map<string, number[]>();
  const ipHits = new Map<string, number[]>();

  function prune(bucket: number[], cutoff: number): number[] {
    let idx = 0;
    while (idx < bucket.length && bucket[idx]! <= cutoff) idx += 1;
    return idx > 0 ? bucket.slice(idx) : bucket;
  }

  function checkBucket(store: Map<string, number[]>, key: string, max: number, currentMs: number): number {
    const cutoff = currentMs - windowMs;
    const pruned = prune(store.get(key) ?? [], cutoff);
    store.set(key, pruned);
    if (pruned.length >= max) {
      const oldest = pruned[0] ?? currentMs;
      return Math.max(1, Math.ceil((oldest + windowMs - currentMs) / 1000));
    }
    return 0;
  }

  function record(store: Map<string, number[]>, key: string, currentMs: number): void {
    const existing = store.get(key) ?? [];
    existing.push(currentMs);
    store.set(key, existing);
  }

  return {
    consume(input: { email?: string; ip?: string }): OtpRateLimitResult {
      const currentMs = now();
      const emailKey = input.email?.trim().toLowerCase();
      const ipKey = input.ip?.trim().toLowerCase();
      let retryAfter = 0;
      if (emailKey) {
        retryAfter = Math.max(retryAfter, checkBucket(emailHits, emailKey, maxPerEmail, currentMs));
      }
      if (ipKey) {
        retryAfter = Math.max(retryAfter, checkBucket(ipHits, ipKey, maxPerIp, currentMs));
      }
      if (retryAfter > 0) {
        return { allowed: false, retryAfterSeconds: retryAfter };
      }
      if (emailKey) record(emailHits, emailKey, currentMs);
      if (ipKey) record(ipHits, ipKey, currentMs);
      return { allowed: true, retryAfterSeconds: 0 };
    },
    clear(): void {
      emailHits.clear();
      ipHits.clear();
    },
  };
}
