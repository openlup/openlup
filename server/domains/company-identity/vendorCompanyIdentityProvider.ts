import { createHash } from "node:crypto";

import type {
  CompanyIdentityCompany,
  CompanyIdentityLookupRequest,
} from "../../../src/domains/company-identity/companyIdentityContracts.js";
import type { CompanyIdentityProvider } from "./companyIdentityService.js";

export interface VendorCompanyIdentityConfig {
  baseUrl: string;
  path: string;
  apiToken: string | null;
  timeoutMs: number;
  providerKind: string;
}

export function readVendorCompanyIdentityConfig(
  env: Record<string, string | undefined>,
): VendorCompanyIdentityConfig | null {
  if (env.COMPANY_IDENTITY_VENDOR_ENABLED !== "true") return null;
  const baseUrl = env.COMPANY_IDENTITY_VENDOR_BASE_URL?.trim().replace(/\/+$/, "");
  if (!baseUrl) return null;
  return {
    baseUrl,
    path: env.COMPANY_IDENTITY_VENDOR_LOOKUP_PATH?.trim() || "/company-identity/lookup",
    apiToken: env.COMPANY_IDENTITY_VENDOR_API_TOKEN?.trim() || null,
    timeoutMs: positiveInt(env.COMPANY_IDENTITY_VENDOR_TIMEOUT_MS, 5_000),
    providerKind: env.COMPANY_IDENTITY_VENDOR_PROVIDER_KIND?.trim() || "commercial_company_lookup",
  };
}

export function createVendorCompanyIdentityProvider(
  config: VendorCompanyIdentityConfig,
  fetchImpl: typeof fetch = fetch,
): CompanyIdentityProvider {
  return {
    providerKind: config.providerKind,
    async lookup(request) {
      try {
        const body = await requestVendor(fetchImpl, config, request);
        const company = mapVendorCompany(body, request);
        return {
          status: company?.legalName && company.registeredAddress ? "found" : company ? "partial" : "not_found",
          company,
          source: {
            providerKind: config.providerKind,
            status: company?.legalName && company.registeredAddress ? "found" : company ? "partial" : "not_found",
            observedAt: new Date().toISOString(),
            evidenceHash: company ? hashEvidence({ providerKind: config.providerKind, company }) : null,
          },
        };
      } catch {
        return {
          status: "provider_unavailable",
          company: null,
          source: {
            providerKind: config.providerKind,
            status: "provider_unavailable",
            observedAt: new Date().toISOString(),
            evidenceHash: null,
          },
        };
      }
    },
  };
}

const MAX_VENDOR_RESPONSE_BYTES = 256 * 1024;

async function requestVendor(
  fetchImpl: typeof fetch,
  config: VendorCompanyIdentityConfig,
  request: CompanyIdentityLookupRequest,
): Promise<unknown> {
  const baseUrl = new URL(config.baseUrl);
  const url = new URL(config.path, baseUrl);
  if (url.origin !== baseUrl.origin) {
    throw new Error("vendor_origin_mismatch");
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(config.apiToken ? { Authorization: `Bearer ${config.apiToken}` } : {}),
      },
      body: JSON.stringify({
        country: request.country,
        identifierKind: request.identifierKind,
        identifierValue: request.identifierValue,
      }),
    });
    if (response.status >= 300 && response.status < 400) {
      await Promise.resolve(response.body?.cancel()).catch(() => {});
      throw new Error(`vendor_${response.status}`);
    }
    if (!response.ok) {
      await Promise.resolve(response.body?.cancel()).catch(() => {});
      throw new Error(`vendor_${response.status}`);
    }
    const rawText = await readBoundedText(response, controller.signal, MAX_VENDOR_RESPONSE_BYTES);
    return JSON.parse(rawText) as unknown;
  } finally {
    clearTimeout(timeout);
  }
}

async function readBoundedText(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
): Promise<string> {
  if (signal.aborted) {
    await Promise.resolve(response.body?.cancel()).catch(() => {});
    throw new Error("vendor_timeout");
  }
  const contentLength = response.headers?.get?.("content-length") ?? null;
  if (contentLength !== null && /^\d+$/u.test(contentLength.trim())) {
    const declared = Number.parseInt(contentLength.trim(), 10);
    if (declared > maxBytes) {
      await Promise.resolve(response.body?.cancel()).catch(() => {});
      throw new Error("vendor_response_too_large");
    }
  }
  const stream = response.body;
  if (stream == null || typeof stream.getReader !== "function") {
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error("vendor_timeout"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    aborted.catch(() => {});
    try {
      const text = await Promise.race([response.text(), aborted]);
      if (signal.aborted) throw new Error("vendor_timeout");
      if (Buffer.byteLength(text, "utf8") > maxBytes) {
        throw new Error("vendor_response_too_large");
      }
      return text;
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }
  const reader = stream.getReader();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      void Promise.resolve(reader.cancel()).catch(() => {});
      reject(new Error("vendor_timeout"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {});
  try {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    for (;;) {
      const chunk = await Promise.race([reader.read(), aborted]);
      if (signal.aborted) {
        await Promise.resolve(reader.cancel()).catch(() => {});
        throw new Error("vendor_timeout");
      }
      if (chunk.done) break;
      if (!chunk.value) continue;
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxBytes) {
        await Promise.resolve(reader.cancel()).catch(() => {});
        throw new Error("vendor_response_too_large");
      }
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks, totalBytes).toString("utf8");
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // stream already cancelled or locked
    }
  }
}

function mapVendorCompany(body: unknown, request: CompanyIdentityLookupRequest): CompanyIdentityCompany | null {
  const raw = isRecord(body) && isRecord(body.company) ? body.company : isRecord(body) ? body : null;
  if (!raw) return null;
  const address = isRecord(raw.registeredAddress) || isRecord(raw.address)
    ? (raw.registeredAddress ?? raw.address) as Record<string, unknown>
    : null;
  return {
    country: request.country,
    identifierKind: request.identifierKind,
    identifierValue: readString(raw, "identifierValue", "taxId", "nip") ?? request.identifierValue,
    legalName: readString(raw, "legalName", "name", "companyName"),
    registeredAddress: address ? {
      line1: readString(address, "line1", "street", "addressLine") ?? "",
      postalCode: readString(address, "postalCode", "zip") ?? "",
      city: readString(address, "city", "locality", "town") ?? "",
      country: readString(address, "country") ?? request.country,
    } : null,
    registryStatus: readString(raw, "registryStatus", "status"),
    regon: readString(raw, "regon"),
    vatStatus: readString(raw, "vatStatus"),
  };
}

function readString(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hashEvidence(value: unknown): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
