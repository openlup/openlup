import { readProcessEnvironment } from "../server/_lib/observability/runtimeProvenance.js";
/**
 * Public one-click unsubscribe, served by the application runtime.
 *
 * This is the only unsubscribe implementation. It began as a faithful port of
 * the `unsubscribe` Edge function — the same two request shapes (a signed
 * marketing token, and the legacy tester `id`+`email` link), the same
 * `communication_apply_unsubscribe` RPC contract with the same durability
 * preconditions, and the original rendered copy — and that Edge function was retired
 * in source on 2026-08-30 with no redirect shim.
 *
 * Which host a delivered link points at is a per-environment configuration fact
 * (`UNSUBSCRIBE_FUNCTIONS_BASE_URL`), not a property of this file. Links minted
 * before that value named an application origin still address the Supabase host
 * and stop working once its bundle is undeployed — a measured, owner-accepted
 * cost, mitigated by the account-settings and contact opt-out channels.
 *
 * Tokens minted from now on carry a signed 548-day `exp`; older tokens carry
 * none and stay verifiable, so this route must keep accepting both.
 *
 * M04 B2 delegates only localized display and escaping to neutral content.
 *
 * Privacy: the token rides in the query string, so the response suppresses the
 * referrer and forbids caching; the structured log records the outcome only,
 * never the address or the token.
 */
import type { VercelRequest, VercelResponse } from "../server/_lib/types/vercel.js";
import { resolveCommunicationPreferenceBinding } from "../server/runtime/communications/preferenceBinding.js";
import { createServiceRoleClient } from "../server/_lib/admin-domain/auth.js";
import { verifyUnsubscribeToken } from "../src/domains/communications/unsubscribeToken.js";
import {
  COMMUNICATION_PURPOSES,
  type CommunicationPurpose,
} from "../src/domains/communications/types.js";
import { emailPresentation } from "#email-presentation";
import { defaultCommunicationPurposeRegistry } from "@openlup/platform/communications";
import type { Locale } from "@openlup/platform/communications/contracts";
import { renderOptOutPage, renderReferenceOptOut } from "../src/domains/communications/email/referenceContentBinding.js";

/** Marketing purposes a recipient may switch off via signed token, derived from COMMUNICATION_PURPOSES. */
const MARKETING_UNSUBSCRIBE_PURPOSES = new Set<CommunicationPurpose>(
  COMMUNICATION_PURPOSES.filter(
    (purpose) => defaultCommunicationPurposeRegistry.classification(purpose) === "marketing",
  ),
);

/** Purposes a recipient may switch off through an unsubscribe link, derived from COMMUNICATION_PURPOSES. */
const UNSUBSCRIBE_PURPOSES = new Set<CommunicationPurpose>(
  COMMUNICATION_PURPOSES.filter(
    (purpose) => purpose === "tester_program" || MARKETING_UNSUBSCRIBE_PURPOSES.has(purpose),
  ),
);

export function htmlPage(title: string, message: string, locale: Locale = "pl"): string {
  return renderOptOutPage(title, message, locale);
}

export type UnsubscribeClient = {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (field: string, value: string) => {
        eq: (field: string, value: string) => {
          maybeSingle: () => Promise<{
            data: { id: string; email: string } | null;
            error?: unknown;
          }>;
        };
      };
    };
  };
  rpc?: (name: string, params: Record<string, unknown>) => Promise<{ data: unknown; error?: unknown }>;
};

export interface UnsubscribeRouteDeps {
  createClient: () => UnsubscribeClient;
  tokenSecret?: string;
  /** GET always renders a POST confirmation form to prevent prefetch/CSRF mutations. */
  getMode?: "confirm_post";
}

function escapeHtmlValue(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function renderConfirmOptOutPage(locale: Locale, fields: Record<string, string>): string {
  const brandName = emailPresentation.brand.email.copyBrandName;
  const copy = locale === "en"
    ? {
        title: "Confirm unsubscribe",
        message: "Confirm that you want to unsubscribe from these emails.",
        button: "Confirm unsubscribe",
      }
    : {
        title: "Potwierdź wypisanie",
        message: "Potwierdź, że chcesz zrezygnować z otrzymywania tych wiadomości.",
        button: "Potwierdź rezygnację",
      };
  const hiddenInputs = Object.entries(fields)
    .map(([key, value]) => `<input type="hidden" name="${escapeHtmlValue(key)}" value="${escapeHtmlValue(value)}">`)
    .join("\n      ");
  return `<!DOCTYPE html>
<html lang="${locale}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtmlValue(copy.title)} - ${escapeHtmlValue(brandName)}</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0a0a0f; color: #f0efe9; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { max-width: 400px; text-align: center; padding: 3rem 2rem; border: 1px solid rgba(240,239,233,0.08); border-radius: 1rem; background: rgba(30,30,40,0.5); }
    h1 { color: #5de0c0; font-size: 1.5rem; margin-bottom: 0.5rem; }
    p { color: rgba(240,239,233,0.6); line-height: 1.6; margin-bottom: 1.5rem; }
    button { background: #5de0c0; color: #0a0a0f; border: 0; border-radius: 0.5rem; padding: 0.75rem 1.5rem; font: inherit; font-weight: 600; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtmlValue(copy.title)}</h1>
    <p>${escapeHtmlValue(copy.message)}</p>
    <form method="POST" action="/api/unsubscribe">
      ${hiddenInputs}
      <button type="submit">${escapeHtmlValue(copy.button)}</button>
    </form>
  </div>
</body>
</html>`;
}

type UnsubscribeResult = { status: "applied" | "already_suppressed" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/**
 * Suppress the requested purposes and refuse to confirm anything the database
 * did not durably record. A write that did not stick must render an error, never
 * a false "you are unsubscribed".
 */
async function applyUnsubscribe(
  client: UnsubscribeClient,
  input: {
    email: string;
    purposes: CommunicationPurpose[];
    sourceTable?: "testers";
    sourceId?: string;
    metadata: Record<string, unknown>;
  },
): Promise<UnsubscribeResult> {
  if (!client.rpc) throw new Error("unsubscribe_rpc_unavailable");

  const { data, error } = await client.rpc("communication_apply_unsubscribe", {
    p_email: input.email,
    p_purposes: input.purposes,
    p_source_table: input.sourceTable ?? null,
    p_source_id: input.sourceId ?? null,
    p_metadata: input.metadata,
  });
  if (error) throw new Error("unsubscribe_rpc_failed");
  if (!isRecord(data)) throw new Error("unsubscribe_rpc_unreadable");

  const status = data.status;
  const expectedCount = input.purposes.length;
  if (
    (status !== "applied" && status !== "already_suppressed")
    || data.durablySuppressed !== true
    || data.requestedPurposeCount !== expectedCount
    || data.suppressedPurposeCount !== expectedCount
  ) {
    throw new Error("unsubscribe_rpc_unconfirmed");
  }

  return { status };
}

function singleParam(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return typeof value === "string" ? value : null;
}

/**
 * The platform parses the query string for us, but the self-hosted runtime and
 * unit tests may hand over only `req.url`. Read whichever is populated.
 */
function readSearchParams(req: VercelRequest): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(req.query ?? {})) {
    const single = singleParam(value);
    if (single !== null) params.set(key, single);
  }
  if (Array.from(params.keys()).length > 0) return params;
  try {
    return new URL(req.url ?? "/", "https://unsubscribe.invalid").searchParams;
  } catch {
    return params;
  }
}

function sendPage(res: VercelResponse, status: number, body: string): void {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  // The token travels in the query string; never leak it to a third party.
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("x-email-presentation", emailPresentation.id);
  res.status(status).send(body);
}

function logOutcome(outcome: string, detail: Record<string, unknown> = {}): void {
  console.log("[unsubscribe]", JSON.stringify({ type: "unsubscribe_request", outcome, ...detail }));
}

async function readPostFormParams(req: VercelRequest): Promise<URLSearchParams> {
  if (typeof req.body === "string") return new URLSearchParams(req.body);
  if (isRecord(req.body)) {
    const out = new URLSearchParams();
    for (const [k, v] of Object.entries(req.body)) if (typeof v === "string") out.set(k, v);
    return out;
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  if (Symbol.asyncIterator in req) {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if ((bytes += buf.byteLength) > 8192) throw new Error("unsubscribe_body_too_large");
      chunks.push(buf);
    }
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/**
 * The route logic, with its collaborators injected so the contract can be proved
 * without a database or a configured environment.
 */
export function createUnsubscribeRouteHandler(deps: UnsubscribeRouteDeps) {
  return async function handleUnsubscribe(req: VercelRequest, res: VercelResponse): Promise<void> {
    if (req.method !== "GET" && req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      res.status(405).json({ error: "method not allowed" });
      return;
    }

    let lang: Locale = "pl";
    try {
      const params = readSearchParams(req);
      const isPost = req.method === "POST";
      const postForm = isPost ? await readPostFormParams(req) : null;
      lang = (params.get("lang") ?? postForm?.get("lang")) === "en" ? "en" : "pl";
      const confirmGet = !isPost;

      // Commerce/marketing path: a signed token carrying {email, purpose}. No
      // testers row required (commerce customers are not testers). The token is
      // HMAC-signed by us; we still refuse anything outside marketing purposes.
      const token = params.get("token") ?? postForm?.get("token") ?? null;
      const testerId = params.get("id") ?? postForm?.get("id") ?? null;
      const email = params.get("email") ?? postForm?.get("email") ?? null;
      const rawPurpose = (params.get("purpose") ?? postForm?.get("purpose")) as CommunicationPurpose | null;

      if (token || (isPost && !(testerId && email))) {
        const payload = token && deps.tokenSecret
          ? await verifyUnsubscribeToken(token, deps.tokenSecret)
          : null;
        if (
          !payload
          || !MARKETING_UNSUBSCRIBE_PURPOSES.has(payload.purpose as CommunicationPurpose)
        ) {
          logOutcome("token_rejected", { secretConfigured: Boolean(deps.tokenSecret), ...(isPost ? { method: "POST" } : {}) });
          sendPage(res, 400, renderReferenceOptOut(lang, "invalid_link"));
          return;
        }

        if (confirmGet && token) {
          logOutcome("token_confirm_rendered", { purpose: payload.purpose });
          sendPage(res, 200, renderConfirmOptOutPage(lang, { token, lang }));
          return;
        }

        const result = await applyUnsubscribe(deps.createClient(), {
          email: payload.email,
          purposes: [payload.purpose as CommunicationPurpose],
          metadata: { linkPurpose: payload.purpose, channel: isPost ? "rfc8058_one_click" : "token" },
        });
        logOutcome("token_applied", { rpcStatus: result.status, purpose: payload.purpose, ...(isPost ? { method: "POST" } : {}) });
        sendPage(res, 200, renderReferenceOptOut(lang, "marketing_applied"));
        return;
      }

      if (!testerId || !email) {
        logOutcome("missing_params");
        sendPage(res, 400, renderReferenceOptOut(lang, "missing_information"));
        return;
      }

      if (confirmGet) {
        logOutcome("tester_confirm_rendered", { ...(rawPurpose ? { purpose: rawPurpose } : {}) });
        sendPage(res, 200, renderConfirmOptOutPage(lang, {
          id: testerId,
          email,
          lang,
          ...(rawPurpose ? { purpose: rawPurpose } : {}),
        }));
        return;
      }

      const client = deps.createClient();
      const { data: tester, error: testerError } = await client
        .from("testers")
        .select("id, email")
        .eq("id", testerId)
        .eq("email", email)
        .maybeSingle();

      if (testerError) throw new Error("unsubscribe_tester_lookup_failed");

      if (!tester) {
        logOutcome("tester_not_found");
        sendPage(res, 404, renderReferenceOptOut(lang, "not_found"));
        return;
      }

      const purposes = rawPurpose && UNSUBSCRIBE_PURPOSES.has(rawPurpose)
        ? [rawPurpose]
        : Array.from(UNSUBSCRIBE_PURPOSES);
      const shouldPauseLegacySequence = purposes.includes("tester_program");

      const result = await applyUnsubscribe(client, {
        email: tester.email,
        sourceTable: "testers",
        sourceId: tester.id,
        purposes,
        metadata: { linkPurpose: rawPurpose ?? "all_legacy_tester_unsubscribe" },
      });
      logOutcome("tester_applied", { rpcStatus: result.status, purposeCount: purposes.length });

      if (result.status === "already_suppressed" && shouldPauseLegacySequence) {
        sendPage(res, 200, renderReferenceOptOut(lang, "legacy_replay"));
        return;
      }

      sendPage(res, 200, renderReferenceOptOut(lang, "legacy_applied"));
    } catch (error) {
      logOutcome("error", { reason: error instanceof Error ? error.message : "unknown" });
      sendPage(res, 500, renderReferenceOptOut(lang, "error"));
    }
  };
}

function createRuntimeClient(): UnsubscribeClient {
  const env=readProcessEnvironment();
  if (env.PLATFORM_BUNDLE === "node-postgres") return resolveCommunicationPreferenceBinding(env).unsubscribeClient();
  const url = process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) throw new Error("unsubscribe_datastore_not_configured");
  return createServiceRoleClient({ url, serviceRoleKey }) as unknown as UnsubscribeClient;
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  // Read the environment per request rather than at module load: the secret is
  // what makes the signed-token path work at all, and a cold module captured
  // before the runtime bound it would disable every marketing opt-out silently.
  const env = readProcessEnvironment();
  const route = createUnsubscribeRouteHandler({
    createClient: createRuntimeClient,
    tokenSecret: env.UNSUBSCRIBE_TOKEN_SECRET || "",
  });
  await route(req, res);
}
