import type { VercelRequest, VercelResponse } from "../../_lib/types/vercel.js";
import {
  sendBffError,
  sendBffSuccess,
  sendMethodNotAllowed,
} from "../../_lib/bff/response.js";
import {
  TPAY_PAYMENT_CHANNELS_CONTRACT_VERSION,
  tpayPaymentChannelsResponseSchema,
  type TpayPaymentChannel,
} from "../../../src/domains/commerce/tpayChannelsContracts.js";

export interface TpayChannelsReadPort {
  listPaymentChannels(): Promise<TpayPaymentChannel[]>;
}

export interface ChannelsRetryOptions {
  /** Maximum total attempts (initial + retries), bounded to [1, 3]. Defaults to 2. */
  maxAttempts?: number;
  /** Optional delay in milliseconds between retry attempts, bounded to [0, 1000]. Defaults to 0. */
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  shouldRetry?: (error: unknown) => boolean;
}

export interface TpayChannelsHandlerDeps {
  channelsPort: TpayChannelsReadPort;
  enabled: () => boolean;
  retry?: ChannelsRetryOptions;
}

const CHANNEL_FEATURE = "tpay-channels";

const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const TIMEOUT_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

type UpstreamChannelClassification = {
  reason: "upstream_timeout" | "upstream_http_error" | "upstream_network_error";
  transient: boolean;
};

function classifyUpstreamChannelError(error: unknown, depth = 0): UpstreamChannelClassification | null {
  if (depth > 4 || error == null || typeof error !== "object") return null;
  const record = error as { name?: unknown; code?: unknown; httpStatus?: unknown; message?: unknown; cause?: unknown };
  const name = typeof record.name === "string" ? record.name : "";
  const code = typeof record.code === "string" ? record.code : "";
  const message = typeof record.message === "string" ? record.message : "";
  const httpStatus = typeof record.httpStatus === "number" ? record.httpStatus : undefined;

  if (name === "TpayHttpError" || code.startsWith("tpay_")) {
    const isTimeout = code.endsWith("_timeout") || httpStatus === 408 || httpStatus === 504;
    return {
      reason: isTimeout ? "upstream_timeout" : "upstream_http_error",
      transient: isTimeout || httpStatus === 429 || (httpStatus !== undefined && httpStatus >= 500),
    };
  }
  if (name === "AbortError" || name === "TimeoutError" || TIMEOUT_ERROR_CODES.has(code)) {
    return { reason: "upstream_timeout", transient: true };
  }
  if (NETWORK_ERROR_CODES.has(code) || /fetch failed|socket hang up|network|timed?\s*out|ECONN|ETIMEDOUT|ENOTFOUND/iu.test(message)) {
    const isTimeout = /timed?\s*out|ETIMEDOUT/iu.test(message);
    return { reason: isTimeout ? "upstream_timeout" : "upstream_network_error", transient: true };
  }
  return record.cause !== undefined ? classifyUpstreamChannelError(record.cause, depth + 1) : null;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function createTpayChannelsHandler({
  channelsPort,
  enabled,
  retry,
}: TpayChannelsHandlerDeps) {
  const maxAttempts = clampInt(retry?.maxAttempts ?? 2, 1, 3);
  const delayMs = clampInt(retry?.delayMs ?? 0, 0, 1000);
  const sleep = retry?.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const shouldRetry = retry?.shouldRetry ?? ((error: unknown) => classifyUpstreamChannelError(error)?.transient === true);

  return async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
    if (req.method !== "GET") {
      sendMethodNotAllowed(res, ["GET"]);
      return;
    }
    if (!enabled()) {
      sendBffError(res, "UPSTREAM_UNAVAILABLE", "Tpay payment channels are disabled", {
        details: {
          feature: CHANNEL_FEATURE,
          featureFlag: "PAYMENTS_TPAY_SANDBOX_ENABLED",
          reason: "feature_flag_disabled",
        },
      });
      return;
    }

    let channels: TpayPaymentChannel[];
    for (let attempt = 1; ; attempt += 1) {
      try {
        channels = await channelsPort.listPaymentChannels();
        break;
      } catch (error) {
        const classified = classifyUpstreamChannelError(error);
        if (attempt < maxAttempts && shouldRetry(error)) {
          if (delayMs > 0) await sleep(delayMs);
          continue;
        }
        if (classified) {
          sendBffError(res, "UPSTREAM_UNAVAILABLE", "Payment channels are unavailable", {
            details: {
              feature: CHANNEL_FEATURE,
              reason: classified.reason,
            },
          });
          return;
        }
        throw error;
      }
    }

    const response = tpayPaymentChannelsResponseSchema.parse({
      contractVersion: TPAY_PAYMENT_CHANNELS_CONTRACT_VERSION,
      channels,
    });
    sendBffSuccess(res, response, { contractVersion: TPAY_PAYMENT_CHANNELS_CONTRACT_VERSION });
  };
}
