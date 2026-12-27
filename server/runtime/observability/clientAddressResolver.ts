import { isIP } from "node:net";
import type { VercelRequest } from "../../_lib/types/vercel.js";
import { readHostedClientAddress } from "../../adapters/vercel/runtimeProvenance.js";

type Env = Record<string, string | undefined>;

export const TRUSTED_PROXY_HOPS_ENV_KEY = "CUSTOMER_DIAGNOSTIC_TRUSTED_PROXY_HOPS";
const INVALID_TRUSTED_PROXY_HOPS = "OPENLUP_E_TRUSTED_PROXY_HOPS_INVALID";

export function readTrustedProxyHops(env: Env): number | null {
  const declared = env[TRUSTED_PROXY_HOPS_ENV_KEY]?.trim() ?? "";
  if (!declared) return null;
  if (!/^\d+$/.test(declared)) {
    throw Object.assign(new Error([
      INVALID_TRUSTED_PROXY_HOPS,
      `Observed: ${TRUSTED_PROXY_HOPS_ENV_KEY} is malformed.`,
      "Cause: The hop count must be a non-negative decimal integer.",
      "Fix: Set it to the number of trusted forwarding hops, or unset it to disable the forwarded address.",
      "Recheck: Call a rate-limited route through the configured ingress and verify that this code is absent from the logs.",
    ].join("\n")), { code: INVALID_TRUSTED_PROXY_HOPS });
  }
  return Number(declared);
}

export function isInvalidTrustedProxyHopsError(error: unknown): error is Error {
  return error instanceof Error && "code" in error && error.code === INVALID_TRUSTED_PROXY_HOPS;
}

export interface ClientAddressInput {
  /**
   * Parse with readTrustedProxyHops before resolving an address. Handle a
   * malformed setting before any rung can run. `null` leaves the forwarded rung unused.
   */
  trustedProxyHops: number | null;
  env: Env;
}

/**
 * Resolves the address for diagnostic admission and rate-limit buckets through rungs
 * that degrade instead of trusting a caller-chosen header (ADR 003: the host
 * adapter is one replaceable rung, the Node socket is the non-provider path).
 *
 * 1. the hop an operator declares trustworthy in `x-forwarded-for`, counted from
 *    the right — it wins over the platform header, because an operator sets it
 *    precisely when a CDN sits in front of the platform and the platform's own
 *    header then names the CDN;
 * 2. the host adapter's platform client address;
 * 3. the transport peer on a directly exposed host;
 * 4. `"unknown"` — one shared bucket, the accepted regression named in
 *    `docs/platform/RUNTIME_AND_SELF_HOSTING.md`.
 */
export function resolveClientAddress(req: VercelRequest, input: ClientAddressInput): string {
  const hops = input.trustedProxyHops;
  if (hops !== null && hops > 0) {
    const forwarded = forwardedHop(req, hops);
    // A chain that exists but is empty at the trusted hop is a caller padding
    // the header; it lands in the shared bucket rather than a weaker rung.
    if (forwarded !== null) return forwarded || "unknown";
  }
  const platform = readHostedClientAddress(req.headers ?? {}, input.env);
  if (platform) return normalizeAddress(platform) || "unknown";
  const peer = req.socket?.remoteAddress?.trim();
  if (peer) return normalizeAddress(peer) || "unknown";
  return "unknown";
}

function forwardedHop(req: VercelRequest, hops: number): string | null {
  const forwarded = header(req, "x-forwarded-for");
  if (!forwarded) return null;
  const entries = forwarded.split(",").map((entry) => entry.trim());
  if (hops > entries.length) return null;
  return normalizeAddress(entries[entries.length - hops] ?? "");
}

/** `[2001:db8::1]:51234` and `203.0.113.7:51234` name one peer, not one per source port,
 * IPv4-mapped IPv6 maps to plain IPv4, and IPv6 addresses collapse to their `/64` prefix. */
function normalizeAddress(entry: string): string {
  const trimmed = entry.trim();
  if (!trimmed) return "";
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(trimmed);
  const withoutPort = bracketed
    ? bracketed[1]!
    : (/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(trimmed)?.[1] ?? trimmed);
  const zoneStripped = withoutPort.split("%")[0]!;
  if (isIP(zoneStripped) === 6) {
    const short = URL.parse(`http://[${zoneStripped}]/`)?.hostname.slice(1, -1);
    if (short) {
      const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/u.exec(short);
      if (mapped) {
        return mapped.slice(1).map((part) => parseInt(part, 16)).flatMap((pair) => [pair >> 8, pair & 255]).join(".");
      }
      const [head = [], tail = []] = short.split("::").map((side) => side.split(":").filter(Boolean));
      const groups = [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail];
      return `${groups.slice(0, 4).join(":")}::/64`;
    }
  }
  return withoutPort.toLowerCase();
}

function header(req: VercelRequest, name: string): string | null {
  const entry = Object.entries(req.headers ?? {}).find(([key]) => key.toLowerCase() === name);
  const value = entry?.[1];
  if (typeof value === "string" && value.trim()) return value.trim();
  if (Array.isArray(value) && value.length === 1 && value[0]?.trim()) return value[0].trim();
  return null;
}
