import { z } from "zod";
import type { PackageEditActor } from "./packageEditContracts.js";
import { editReceiptCommands } from "./editRequests.js";
import { subscriptionRecord, type SubscriptionQueryExecutor } from "./postgresRenewalStore.js";

const editResult = z.object({
  status: z.enum(["applied", "noop"]),
  subscriptionId: z.string(),
  action: z.string(),
  subscriptionStatus: z.string(),
  nextCycleAt: z.string().nullable(),
  templateVersion: z.number().int(),
  eventId: z.string().nullable(),
});

export function assertPostgresEditResultIdentity(result: Record<string, unknown>, status: unknown, action: unknown, subscriptionId: string) {
  if (result.status !== status || result.action !== action || result.subscriptionId !== subscriptionId) {
    throw new Error("subscription_command_response_invalid");
  }
}

/** Called under actor/key and authorized subscription ownership on one connection. */
export async function readCompletedPostgresEdit(db: SubscriptionQueryExecutor, actor: PackageEditActor, key: string, request: { subscriptionId: string }) {
  const commands = editReceiptCommands(request, actor.clientId.toLowerCase())
    .map(command => ({ ...command, subscriptionId: command.subscriptionId.toLowerCase() }));
  if (!commands.length) return null;
  const prior = (await db.query(`SELECT r.status,r.result,r.command->>'action' AS action,r.subscription_id::text AS subscription_id,
    r.client_id=$1::uuid AND r.subscription_id=$2::uuid AND EXISTS (
      SELECT 1 FROM jsonb_array_elements($5::jsonb) AS asked(command)
      WHERE r.command=asked.command AND r.quote_hash IS NOT DISTINCT FROM (asked.command#>>'{payload,acceptedQuoteHash}')
    ) AS matches
    FROM public.subscription_command_receipts r WHERE r.actor_id=$3::uuid AND r.idempotency_key=$4::text`,
  [actor.clientId, request.subscriptionId, actor.actorId, key, JSON.stringify(commands)])).rows[0];
  if (!prior || prior.status === "previewed") return null;
  if (!prior.matches) throw new Error("subscription_command_idempotency_conflict");
  const result = subscriptionRecord(prior.result);
  if (prior.status === "refused") throw new Error(String(result.reason));
  assertPostgresEditResultIdentity(result, prior.status, prior.action, String(prior.subscription_id));
  const parsed = editResult.safeParse(result);
  if (!parsed.success) throw new Error("subscription_command_response_invalid");
  return { ...parsed.data, status: "replayed" as const, originalStatus: parsed.data.status };
}
