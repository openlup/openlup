import type { Pool } from 'pg';
import type { OperationInput, OperationValue } from '../shared/api.ts';
import { careTransaction } from './account-renewal.ts';
import { exceptionSources, readAssignmentStaff } from './support-exceptions.ts';

type Command = OperationInput<'operator.exceptionsAssign'>;
type Result = OperationValue<'operator.exceptionsAssign'> | { error: string };

// Acquire the per-reference lock before the fresh read, in a separate statement.
// No list page (or stale scheduled selection) can prove a case has disappeared.
async function change(pool: Pool, storeId: string, reference: string, at: string | null,
  command?: { actor: string; key: string; input: Command }) {
  return careTransaction(pool)(async db => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1||':'||$2,0))", [storeId, reference]);
    const { rows } = await db.query(`${exceptionSources}
      SELECT public.support_assignment_change($1,$2,p.witness,
        CASE WHEN p.kind IN ('stock','hold','payment','activation','renewal_unconfirmed')
          OR (p.kind='refund' AND p.reference='refund:'||p.witness) THEN p.due END,
        $3,$4,$5,coalesce($6::timestamptz,clock_timestamp())) AS result
      FROM (SELECT 1) target LEFT JOIN projected p ON p.reference=$2`,
    [storeId, reference, command?.actor, command?.key, command?.input, at]);
    return rows[0]!.result as Result | null;
  });
}

export async function assignException(pool: Pool, storeId: string, actor: string, key: string, input: Command): Promise<Result> {
  const result = await change(pool, storeId, input.reference, null, { actor, key, input });
  return result ?? { error: 'unavailable' };
}

export async function reconcileSupportAssignments(pool: Pool, storeId: string, now?: string) {
  const staff = await readAssignmentStaff(pool, storeId, true);
  if (!staff) return;
  const { rows } = await pool.query<{ reference: string }>(`${exceptionSources}
    SELECT coalesce(p.reference,a.reference) AS reference FROM projected p
    FULL JOIN public.support_assignment_open($1) a USING (reference)
    WHERE p.reference IS NULL OR (a.reference IS NULL AND $4::uuid=ANY($2::uuid[])) OR (a.witness=p.witness AND
      (NOT a.owner_id=ANY($2::uuid[]) OR (NOT a.escalated AND a.due_at<=coalesce($3::timestamptz,now()))))
    ORDER BY coalesce(a.due_at,p.due),coalesce(p.reference,a.reference) LIMIT 50`,
  [storeId, staff.members.map(member => member.principalId), now, staff.leadId]);
  for (const { reference } of rows) {
    const result = await change(pool, storeId, reference, now ?? null);
    if (result && 'error' in result) throw new Error('support_assignment_' + result.error);
  }
}
