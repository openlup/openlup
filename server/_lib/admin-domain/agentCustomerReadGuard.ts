/**
 * GENERIC AGENT-OPERABLE DOMAIN KIT — domain-neutral home (`server/_lib/admin-domain/`).
 *
 * Actor-kind-aware governance for agent-operable CUSTOMER reads (clients + OMS).
 * Wave 7a. The customer read BFF routes are consumed by BOTH the human admin UI
 * and the machine MCP agent. Governance is keyed strictly on `isMachineActor`
 * (re-derived from `admin_users.is_machine_actor` upstream, never trusted from the
 * caller): humans behave EXACTLY as before — no flag gate, no masking, no audit;
 * the machine/agent path is flag-gated, PII-masked on broad search surfaces, and
 * non-repudiably audited.
 *
 * Neutral home: imports nothing from `src/domains/*` / `server/domains/*`.
 */

import type { VercelResponse } from "../types/vercel.js";
import { sendBffError } from "../bff/response.js";
import { readProcessEnvironment } from "../observability/runtimeProvenance.js";
import { authorizeAdminWithUser, createServiceRoleClient, resolveSupabaseServiceRoleEnv } from "./auth.js";

export const AGENT_CUSTOMER_READ_FLAG = "COMMERCE_AGENT_CUSTOMER_READ_ENABLED";

/** Reads the kill-switch for the machine/agent customer-read path. */
export function commerceAgentCustomerReadEnabled(): boolean {
  return process.env.COMMERCE_AGENT_CUSTOMER_READ_ENABLED === "true";
}

/**
 * Flag gate, machine-only. Humans are never blocked (the feature flag is a
 * kill-switch for the AGENT path, not the human admin UI). A blocked machine read
 * lets the caller send the catalog-style disabled envelope (UPSTREAM_UNAVAILABLE +
 * { reason: "feature_flag_disabled", featureFlag: AGENT_CUSTOMER_READ_FLAG }).
 */
export function enforceAgentCustomerRead(input: {
  isMachineActor: boolean;
  flagEnabled: boolean;
}): { blocked: boolean } {
  return { blocked: input.isMachineActor && !input.flagEnabled };
}

/**
 * Minimal structural Supabase client — only `record_admin_audit_event` is needed.
 * Mirrors `AdminPromotionsSupabaseClient` so any service-role client satisfies it.
 */
export interface AgentAuditClient {
  rpc(
    fn: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: unknown }>;
}

export interface AgentCustomerReadAuditEntry {
  actorId: string;
  route: string;
  query: Record<string, unknown>;
  customerIds: string[];
}

export class AgentCustomerReadAuditError extends Error {
  constructor(cause?: unknown) {
    super("agent_customer_read_audit_failed");
    this.name = "AgentCustomerReadAuditError";
    if (cause !== undefined) this.cause = cause;
  }
}

/**
 * Fail-closed non-repudiable audit of a machine customer read through the frozen
 * `record_admin_audit_event` RPC. Records entity_type/action `customer_read`,
 * source `mcp_agent`, and the read parameters in `new_value`. Reports failures
 * via `onError` and throws `AgentCustomerReadAuditError` so an unaudited machine
 * read cannot return customer data.
 *
 * Humans are NOT audited: this is only called when `isMachineActor` is true.
 */
export async function auditAgentCustomerRead(
  client: AgentAuditClient,
  entry: AgentCustomerReadAuditEntry,
  onError?: (error: unknown) => void,
): Promise<void> {
  try {
    const { error } = await client.rpc("record_admin_audit_event", {
      p_actor_id: entry.actorId,
      p_action: "customer_read",
      p_source: "mcp_agent",
      p_entity_type: "customer_read",
      p_entity_id: null,
      p_old: null,
      p_new: {
        route: entry.route,
        query: entry.query,
        customer_ids: entry.customerIds,
      },
    });
    if (error) throw error;
  } catch (error) {
    onError?.(error);
    throw new AgentCustomerReadAuditError(error);
  }
}

// SHAPED AFTER the SQL maskers the same response already applies to a search
// preview (`commerce_oms_mask_email` / `commerce_oms_mask_phone`), so one response
// cannot show the same address or number at two redaction levels. Where the two
// disagree on HOW MUCH to reveal, these keep the stricter bound — a gate may
// deliver less than SQL, never more:
//   * local part: 1 char here, 2 in SQL;
//   * a 1-4 character input: last character here, last 3 digits in SQL.
// Both are idempotent over the SQL output, which is what lets the gate re-mask a
// preview SQL already masked.

/** email → `j***@x.com`: first local char + the domain; no local part or no domain → fully redacted. */
export function maskEmail(value: string | null | undefined): string | null {
  if (value == null) return value ?? null;
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  const at = trimmed.indexOf("@");
  // No domain, or an empty local part: nothing here is safe to keep.
  if (at <= 0) return "[redacted]";
  // Only the segment up to a second "@" — a malformed address must not smuggle
  // the rest of itself through the "domain" half.
  const domain = trimmed.slice(at + 1).split("@")[0];
  return `${trimmed.slice(0, 1)}***@${domain}`;
}

/** phone → `***123`: the last 3 digits only; the country prefix is not a free reveal. */
export function maskPhone(value: string | null | undefined): string | null {
  if (value == null) return value ?? null;
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  const digits = trimmed.replace(/\D+/g, "");
  if (!digits) return null;
  if (trimmed.length <= 4) return `***${trimmed.slice(-1)}`;
  return `***${digits.slice(-3)}`;
}

/** A candidate row carrying maskable customer PII (clients search surface). */
export interface MaskableCustomerPii {
  email?: string | null;
  phone?: string | null;
}

/**
 * Mask the email/phone on each candidate of a search result, in place-safe
 * fashion (returns a shallow-cloned result + cloned candidate rows). A no-op when
 * `mask` is false (the human path), so the human response is byte-identical.
 */
export function maskClientSearchPii<
  TCandidate extends MaskableCustomerPii,
  TResult extends { candidates: TCandidate[] },
>(result: TResult, mask: boolean): TResult {
  if (!mask) return result;
  return {
    ...result,
    candidates: result.candidates.map((candidate) => ({
      ...candidate,
      email: maskEmail(candidate.email),
      phone: maskPhone(candidate.phone),
    })),
  };
}

export function enforceMachineCustomerRead(isMachineActor: boolean, env: Record<string, string | undefined>, res: VercelResponse): boolean {
  if (!enforceAgentCustomerRead({ isMachineActor, flagEnabled: env.COMMERCE_AGENT_CUSTOMER_READ_ENABLED === "true" }).blocked) return true;
  sendBffError(res, "UPSTREAM_UNAVAILABLE", "Agent customer reads are disabled", { details: { reason: "feature_flag_disabled", featureFlag: AGENT_CUSTOMER_READ_FLAG } });
  return false;
}

export async function authorizeManagedAdminRead(
  client: Parameters<typeof authorizeAdminWithUser>[0], accessToken: string | null, res: VercelResponse, env: Record<string, string | undefined> = readProcessEnvironment(),
): Promise<{ userId: string; isMachineActor: boolean } | null> {
  let authz: Awaited<ReturnType<typeof authorizeAdminWithUser>>;
  try { authz = await authorizeAdminWithUser(client, accessToken, { allowedRoles: ["admin"] }); }
  catch { sendBffError(res, "UPSTREAM_UNAVAILABLE", "Admin authorization failed"); return null; }
  if (authz.ok === false) { sendBffError(res, authz.code, authz.message); return null; }
  return enforceMachineCustomerRead(authz.isMachineActor, env, res) ? { userId: authz.userId, isMachineActor: authz.isMachineActor } : null;
}

export async function auditBestEffortMachineCustomerRead(
  env: Record<string, string | undefined> | undefined, actorId: string, route: string, query: Record<string, unknown>, customerIds: string[],
): Promise<void> {
  const resolvedEnv = env ?? readProcessEnvironment();
  const serviceEnv = resolveSupabaseServiceRoleEnv(resolvedEnv);
  if (!serviceEnv) {
    if ((resolvedEnv.PLATFORM_BUNDLE ?? "").trim() === "node-postgres") return;
    throw new AgentCustomerReadAuditError("supabase_service_role_not_configured");
  }
  await auditAgentCustomerRead(createServiceRoleClient(serviceEnv) as unknown as AgentAuditClient, { actorId, route, query, customerIds }, (e) => console.error("agent_customer_read_audit_failed", e));
}

export function wrapMachineReadAudit<A extends unknown[], R>(
  enabled: boolean, env: Record<string, string | undefined> | undefined, route: string, fn: (...args: A) => Promise<R>,
  actorOf: (...args: A) => string, queryOf: (...args: A) => Record<string, unknown>, idsOf: (result: R) => string[] | null,
): (...args: A) => Promise<R> {
  if (!enabled) return fn;
  return async (...args: A) => {
    const res = await fn(...args);
    const ids = idsOf(res);
    if (ids) await auditBestEffortMachineCustomerRead(env, actorOf(...args), route, queryOf(...args), ids);
    return res;
  };
}

const machineMaskedTargets = new WeakSet<object>();

export function withMachineJsonMask<T>(res: VercelResponse, enabled: boolean, maskData: (data: T) => T): VercelResponse {
  if (!enabled) return res;
  const applyJsonMask = (target: VercelResponse): VercelResponse => {
    if (machineMaskedTargets.has(target) || typeof target.json !== "function") return target;
    machineMaskedTargets.add(target);
    const orig = target.json.bind(target);
    target.json = ((payload: unknown) => {
      const p = payload && typeof payload === "object" ? payload as { ok?: boolean; data?: T } : null;
      return orig(p?.ok === true && p.data !== undefined ? { ...p, data: maskData(p.data) } : payload);
    }) as VercelResponse["json"];
    return target;
  };
  applyJsonMask(res);
  if (typeof res.status === "function") {
    const origStatus = res.status.bind(res);
    res.status = ((code: number) => {
      const next = origStatus(code);
      if (next && typeof next === "object") return applyJsonMask(next);
      return res;
    }) as VercelResponse["status"];
  }
  return res;
}
