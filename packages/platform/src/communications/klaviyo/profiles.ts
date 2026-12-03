import type { ConsentReadback, NegativeFeedback, ProfileProjection, SyncAudience } from "../contracts/marketingSync.js";
import { copy, equal, id, object, validAudience } from "./primitives.js";
import type { Subject, Verification } from "./types.js";

export function profileAttributes(p: ProfileProjection, creating: boolean) {
  const names = { givenName: "first_name", familyName: "last_name", locale: "locale" };
  return {
    ...(creating ? { email: p.email, external_id: p.externalReference } : {}),
    ...Object.fromEntries(Object.entries(p.fields).map(([k, v]) => [names[k as keyof typeof names], v])),
    properties: p.properties,
  };
}

export function profileData(body: unknown, target: Subject, projection?: ProfileProjection): string | null {
  const d = object(object(body).data), a = object(d.attributes);
  if (d.type !== "profile" || !id(d.id) || (target.id && d.id !== target.id) || a.email !== target.email || a.external_id !== target.externalReference) return null;
  if (projection) {
    const wanted = profileAttributes(projection, false);
    for (const [k, v] of Object.entries(wanted)) {
      if (k === "properties") { for (const [name, value] of Object.entries(object(v))) if (!equal(object(a.properties)[name], value)) return null; }
      else if (!equal(a[k], v)) return null;
    }
  }
  return d.id;
}

export function consentValue(
  body: unknown,
  target: Subject,
  audience: SyncAudience,
  verification: Verification,
  now: number,
  max: number,
): ConsentReadback | null {
  if (!profileData(body, target)) return null;
  const m = object(object(object(object(object(object(body).data).attributes).subscriptions).email).marketing);
  const states: Record<string, ConsentReadback["remoteConsent"]> = { SUBSCRIBED: "subscribed", UNSUBSCRIBED: "unsubscribed", NEVER_SUBSCRIBED: "never_subscribed", PENDING: "pending" };
  let complete = verification.negativeSourcesComplete && Array.isArray(m.suppression) && Array.isArray(m.list_suppressions) && typeof m.can_receive_email_marketing === "boolean" && typeof m.consent === "string" && m.consent in states;
  const feedback: NegativeFeedback[] = [];
  const kinds = { UNSUBSCRIBE: "unsubscribe", SPAM_REPORT: "complaint", SPAM_COMPLAINT: "complaint", USER_SUPPRESSED: "manual_block", HARD_BOUNCE: "hard_bounce", INVALID_EMAIL: "invalid_address" } as const;
  function add(reason: keyof typeof kinds, timestamp: unknown, scope: SyncAudience, source: string) {
    if (feedback.length >= max) { complete = false; return; }
    const kind = kinds[reason];
    feedback.push(copy({
      kind,
      outcome: kind === "hard_bounce" || kind === "invalid_address" ? "deny_delivery" : "deny_permission",
      sourceReference: source,
      occurredAtMs: typeof timestamp === "string" && Number.isFinite(Date.parse(timestamp)) ? Date.parse(timestamp) : null,
      audience: scope,
    }) as NegativeFeedback);
  }
  if (m.consent === "UNSUBSCRIBED") add("UNSUBSCRIBE", m.consent_timestamp, { kind: "account-wide" }, `negative:${target.id}:consent`);
  for (const [source, values] of [["global", m.suppression], ["list", m.list_suppressions]] as const) {
    if (!Array.isArray(values)) continue;
    // Current-state arrays are bounded by the response rail; no history, metrics discovery or pagination.
    for (const [n, value] of values.entries()) {
      const item = object(value);
      if (typeof item.reason !== "string" || !Object.hasOwn(kinds, item.reason)) { complete = false; continue; }
      const scope = source === "global" ? { kind: "account-wide" } as const : typeof item.list_id === "string" ? verification.listMappings[item.list_id] : undefined;
      if (!scope || !validAudience(scope)) { complete = false; continue; }
      add(item.reason as keyof typeof kinds, item.timestamp, scope, `negative:${target.id}:${source}:${n}`);
    }
  }
  if (m.can_receive_email_marketing === false && feedback.length === 0) complete = false;
  return copy({
    audience,
    observedAtMs: now,
    remoteConsent: audience.kind === "account-wide" ? states[String(m.consent)] ?? "unknown" : "unknown",
    feedback,
    coverage: complete ? "complete" : "partial",
  });
}
