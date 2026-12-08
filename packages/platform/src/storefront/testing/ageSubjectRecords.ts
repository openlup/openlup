type SqlExecutor = {
  query(text: string, values?: readonly unknown[]): Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
};

/**
 * Options for ageing one subject's timestamps in a disposable test database.
 *
 * @experimental
 */
export interface AgePostgresSubjectOptions {
  readonly subjectEmail: string;
  readonly shiftSeconds: number;
  readonly confirmDisposable: true;
}

/**
 * Counts returned after shifting a subject's timestamps in a disposable database.
 *
 * @experimental
 */
export interface AgePostgresSubjectResult {
  readonly clientId: string;
  readonly shiftedSeconds: number;
  readonly updatedSubscriptions: number;
  readonly updatedOrders: number;
  readonly updatedDunningCases: number;
}

const FIND_CLIENT_SQL = "SELECT id FROM public.clients WHERE lower(email) = lower($1::text) LIMIT 1";

const AGE_SUBSCRIPTIONS_SQL = `UPDATE public.subscriptions
  SET started_at = started_at - make_interval(secs => $2),
      next_cycle_at = CASE WHEN next_cycle_at IS NOT NULL THEN next_cycle_at - make_interval(secs => $2) ELSE NULL END,
      ended_at = CASE WHEN ended_at IS NOT NULL THEN ended_at - make_interval(secs => $2) ELSE NULL END,
      created_at = created_at - make_interval(secs => $2),
      updated_at = updated_at - make_interval(secs => $2)
  WHERE client_id = $1::uuid
  RETURNING id`;

const AGE_CYCLES_SQL = `UPDATE public.subscription_cycles
  SET scheduled_at = scheduled_at - make_interval(secs => $2),
      created_at = created_at - make_interval(secs => $2),
      updated_at = updated_at - make_interval(secs => $2)
  WHERE subscription_id IN (SELECT id FROM public.subscriptions WHERE client_id = $1::uuid)`;

const AGE_OCCURRENCES_SQL = `UPDATE public.subscription_cycle_occurrences
  SET original_anchor_at = original_anchor_at - make_interval(secs => $2),
      effective_due_at = effective_due_at - make_interval(secs => $2),
      cancellation_effective_at = CASE WHEN cancellation_effective_at IS NOT NULL THEN cancellation_effective_at - make_interval(secs => $2) ELSE NULL END
  WHERE client_id = $1::uuid`;

const AGE_PAUSE_WINDOWS_SQL = `UPDATE public.subscription_pause_windows
  SET starts_at = starts_at - make_interval(secs => $2),
      ends_at = CASE WHEN ends_at IS NOT NULL THEN ends_at - make_interval(secs => $2) ELSE NULL END,
      resumed_at = CASE WHEN resumed_at IS NOT NULL THEN resumed_at - make_interval(secs => $2) ELSE NULL END,
      created_at = created_at - make_interval(secs => $2),
      updated_at = updated_at - make_interval(secs => $2)
  WHERE subscription_id IN (SELECT id FROM public.subscriptions WHERE client_id = $1::uuid)`;

const AGE_DUNNING_SQL = `UPDATE public.subscription_dunning_cases
  SET opened_at = opened_at - make_interval(secs => $2),
      next_retry_at = CASE WHEN next_retry_at IS NOT NULL THEN next_retry_at - make_interval(secs => $2) ELSE NULL END,
      recovered_at = CASE WHEN recovered_at IS NOT NULL THEN recovered_at - make_interval(secs => $2) ELSE NULL END,
      expired_at = CASE WHEN expired_at IS NOT NULL THEN expired_at - make_interval(secs => $2) ELSE NULL END,
      updated_at = updated_at - make_interval(secs => $2)
  WHERE client_id = $1::uuid
  RETURNING id`;

const AGE_ORDERS_SQL = `UPDATE public.commerce_orders
  SET created_at = created_at - make_interval(secs => $2),
      updated_at = updated_at - make_interval(secs => $2)
  WHERE client_id = $1::uuid
  RETURNING id`;

/**
 * Shift one buyer subject's subscription, cycle, pause, dunning, and order timestamps backward
 * inside a single transaction on a disposable test PostgreSQL database, eliminating the need
 * for a production application clock port.
 *
 * @experimental
 */
export async function agePostgresSubjectRecords(
  executor: SqlExecutor,
  options: AgePostgresSubjectOptions,
): Promise<AgePostgresSubjectResult> {
  if (!executor || typeof executor.query !== "function") {
    throw new TypeError("storefront_age_subject_invalid: executor with query(text, values) is required.");
  }
  if (options.confirmDisposable !== true) {
    throw new TypeError("storefront_age_subject_requires_disposable_db: set confirmDisposable: true; never age records outside a disposable test DB.");
  }
  const email = typeof options.subjectEmail === "string" ? options.subjectEmail : "";
  if (!email || email !== email.trim() || /\s/u.test(email)) {
    throw new TypeError("storefront_age_subject_invalid: pass a non-empty subjectEmail without whitespace.");
  }
  if (!Number.isSafeInteger(options.shiftSeconds) || options.shiftSeconds <= 0) {
    throw new TypeError("storefront_age_subject_invalid: shiftSeconds must be a positive safe integer.");
  }

  await executor.query("BEGIN");
  try {
    const clientRes = await executor.query(FIND_CLIENT_SQL, [email]);
    const clientId = clientRes.rows[0]?.id;
    if (typeof clientId !== "string" || clientId.length === 0) {
      throw new Error(`storefront_age_subject_missing: no client found for ${email}.`);
    }

    const subs = await executor.query(AGE_SUBSCRIPTIONS_SQL, [clientId, options.shiftSeconds]);
    await executor.query(AGE_CYCLES_SQL, [clientId, options.shiftSeconds]);
    await executor.query(AGE_OCCURRENCES_SQL, [clientId, options.shiftSeconds]);
    await executor.query(AGE_PAUSE_WINDOWS_SQL, [clientId, options.shiftSeconds]);
    const dunning = await executor.query(AGE_DUNNING_SQL, [clientId, options.shiftSeconds]);
    const orders = await executor.query(AGE_ORDERS_SQL, [clientId, options.shiftSeconds]);

    await executor.query("COMMIT");
    return {
      clientId,
      shiftedSeconds: options.shiftSeconds,
      updatedSubscriptions: subs.rows.length,
      updatedOrders: orders.rows.length,
      updatedDunningCases: dunning.rows.length,
    };
  } catch (error) {
    try { await executor.query("ROLLBACK"); } catch { /* ignore rollback errors over closed session */ }
    throw error;
  }
}
