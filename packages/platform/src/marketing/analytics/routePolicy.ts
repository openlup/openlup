import type { AnalyticsRoutePolicyInput } from "../contracts/analytics.js";
export type { AnalyticsRoutePolicyInput } from "../contracts/analytics.js";
const CAMPAIGN_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"] as const;
const CAMPAIGN_VALUE = /^[A-Za-z0-9_-]{1,100}$/;
const NO_ADDITIONAL_PATHS: ReadonlySet<string> = new Set();

function safeDecodePathname(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    let out = "";
    for (let i = 0; i < pathname.length;) {
      if (pathname[i] === "%" && i + 2 < pathname.length && /^[0-9A-Fa-f]{2}$/.test(pathname.slice(i + 1, i + 3))) {
        let end = i + 3;
        while (end + 2 < pathname.length && end - i < 12 && pathname[end] === "%" && /^[0-9A-Fa-f]{2}$/.test(pathname.slice(end + 1, end + 3))) {
          end += 3;
        }
        let decoded: string | null = null;
        for (; end > i; end -= 3) {
          try {
            decoded = decodeURIComponent(pathname.slice(i, end));
            break;
          } catch {
            // Try a shorter UTF-8 byte sequence; keep raw triplet if invalid.
          }
        }
        if (decoded !== null) {
          out += decoded;
          i = end;
        } else {
          out += pathname.slice(i, i + 3);
          i += 3;
        }
      } else {
        out += pathname[i];
        i += 1;
      }
    }
    return out;
  }
}

export function normalizeAnalyticsPathname(pathname: string): string {
  const rawPath = pathname.split(/[?#]/, 1)[0] ?? "";
  const decoded = safeDecodePathname(rawPath).replace(/\/+/g, "/");
  const withLeadingSlash = decoded.startsWith("/") ? decoded : `/${decoded}`;
  const withoutTrailingSlash = withLeadingSlash.length > 1
    ? withLeadingSlash.replace(/\/+$/, "") : withLeadingSlash;
  return withoutTrailingSlash.toLowerCase();
}

/** Route manifests and sensitive paths are explicit host policy. */
export function createAnalyticsRoutePolicy(input: AnalyticsRoutePolicyInput) {
  const manifestPaths = new Set(input.publicPaths.map(normalizeAnalyticsPathname));
  const redirectPaths = new Set(input.redirectSources.filter(source => !source.includes(":"))
    .map(normalizeAnalyticsPathname));
  const privatePathPrefixes = input.privatePathPrefixes.map(normalizeAnalyticsPathname);
  const privateAuthPaths = new Set(input.privateAuthPaths.map(normalizeAnalyticsPathname));
  const capabilityPathPrefixes = input.capabilityPathPrefixes.map(normalizeAnalyticsPathname);
  function isNormalizedSensitivePath(normalized: string): boolean {
    return privatePathPrefixes.some(prefix => normalized === prefix || normalized.startsWith(`${prefix}/`))
      || privateAuthPaths.has(normalized)
      || capabilityPathPrefixes.some(prefix => normalized === prefix || normalized.startsWith(`${prefix}/`));
  }
  function isNormalizedDeploymentEligible(normalized: string,
    additionalPublicPaths: ReadonlySet<string> = NO_ADDITIONAL_PATHS): boolean {
    if (isNormalizedSensitivePath(normalized)) return false;
    return manifestPaths.has(normalized) || redirectPaths.has(normalized) || additionalPublicPaths.has(normalized);
  }
  function isSensitiveAnalyticsPath(pathname: string): boolean {
    return isNormalizedSensitivePath(normalizeAnalyticsPathname(pathname));
  }
  function isOptionalAnalyticsRouteEligible(pathname: string): boolean {
    return !isNormalizedSensitivePath(normalizeAnalyticsPathname(pathname));
  }
  function isDeploymentAnalyticsRouteEligible(pathname: string,
    additionalPublicPaths: ReadonlySet<string> = NO_ADDITIONAL_PATHS): boolean {
    return isNormalizedDeploymentEligible(normalizeAnalyticsPathname(pathname), additionalPublicPaths);
  }
  function sanitizeDeploymentAnalyticsUrl(rawUrl: string, currentOrigin: string,
    additionalPublicPaths?: ReadonlySet<string>): string | null {
    let base: URL;
    let url: URL;
    try { base = new URL(currentOrigin); url = new URL(rawUrl, base); } catch { return null; }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password
      || url.origin !== base.origin) return null;
    const pathname = normalizeAnalyticsPathname(url.pathname);
    if (!isNormalizedDeploymentEligible(pathname, additionalPublicPaths)) return null;
    const campaign = new URLSearchParams();
    for (const key of CAMPAIGN_KEYS) {
      const values = url.searchParams.getAll(key);
      if (values.length === 1 && CAMPAIGN_VALUE.test(values[0]!)) campaign.set(key, values[0]!);
    }
    url.pathname = pathname;
    url.search = campaign.toString();
    url.hash = "";
    return url.href;
  }
  return { isSensitiveAnalyticsPath, isOptionalAnalyticsRouteEligible,
    isDeploymentAnalyticsRouteEligible, sanitizeDeploymentAnalyticsUrl };
}
