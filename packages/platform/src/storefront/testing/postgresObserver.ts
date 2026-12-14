import type { StorefrontObserver } from "./contracts.js";

// Each read also reports the two session settings it ran under, so a read that
// did not run inside this observer's own transaction is refused, not trusted.
const SESSION_COLUMNS = `current_setting('row_security') AS row_security,
  current_setting('transaction_read_only') AS transaction_read_only`;

// One statement per ledger. `s` holds the subject's orders; each count is its
// own scalar subquery over `s`, so no join multiplies another count.
const LEDGER_SQL = `WITH s AS (
  SELECT o.id, o.status
  FROM public.commerce_orders o
  JOIN public.clients c ON c.id = o.client_id
  WHERE lower(c.email) = lower($1::text)
)
SELECT
  ${SESSION_COLUMNS},
  (SELECT count(*) FROM s) AS orders,
  (SELECT count(*) FROM s WHERE s.status = 'pending_payment') AS payable_orders,
  (SELECT count(DISTINCT r.purchase_order_id) FROM public.fulfillment_inventory_reservations r
    WHERE r.purchase_order_id IN (SELECT id FROM s) AND r.status = 'held') AS holds,
  (SELECT count(*) FROM public.payment_simulator_attempts a
    JOIN public.commerce_settlement_intents i ON i.id = a.settlement_intent_id
    WHERE i.order_id IN (SELECT id FROM s))
  + (SELECT count(*) FROM public.payment_provider_attempts a
    JOIN public.commerce_settlement_intents i ON i.id = a.settlement_intent_id
    WHERE i.order_id IN (SELECT id FROM s) AND a.status <> 'blocked_preflight') AS attempts,
  (SELECT count(*) FROM public.payment_simulator_attempts a
    JOIN public.commerce_settlement_intents i ON i.id = a.settlement_intent_id
    WHERE i.order_id IN (SELECT id FROM s) AND a.state = 'captured')
  + (SELECT count(*) FROM public.payment_provider_attempts a
    JOIN public.commerce_settlement_intents i ON i.id = a.settlement_intent_id
    WHERE i.order_id IN (SELECT id FROM s) AND a.status = 'succeeded') AS captures`;

const DATABASE_PAYABLE_SQL = `SELECT
  ${SESSION_COLUMNS},
  (SELECT count(*) FROM public.commerce_orders WHERE status = 'pending_payment') AS payable_orders`;

type Executor = {
  query(text: string, values?: readonly unknown[]): Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
};

function inputInvalid(detail: string): TypeError {
  return new TypeError(`storefront_observer_input_invalid: ${detail} Pass an executor with query(text, values), options { exclusive?: boolean } and a subject e-mail without surrounding whitespace.`);
}

function countInvalid(detail: string): Error {
  return new Error(`storefront_observer_count_invalid: ${detail} The ledger is not read as zero; check the executor and the platform schema.`);
}

const SESSION_INVALID = "storefront_observer_session_invalid: the ledger read did not run inside the observer's own READ ONLY transaction with row security off."
  + " Cause: the executor sends statements to more than one database session, or the session was already inside a transaction."
  + " Fix: pass an executor over one session, such as asPostgresSqlExecutor(await pool.connect()), and call the observer outside a transaction."
  + " Recheck: run the scenario again with that executor.";

const ROW_SECURITY = "storefront_observer_row_security: the reading role is subject to row-level security on a table the ledger reads."
  + " Cause: with row security the role would see filtered rows and read the ledger as zeros, so the observer turns it off and PostgreSQL refuses the read."
  + " Fix: read as the owner of the platform tables or as a role with BYPASSRLS, in addition to SELECT on the six tables."
  + " Recheck: run the scenario again with that executor.";

/** A count from PostgreSQL `bigint` text, or a number some drivers already parsed; anything else refuses. */
function count(row: Readonly<Record<string, unknown>>, column: string): number {
  const value = row[column];
  const parsed = typeof value === "string" && /^(?:0|[1-9][0-9]*)$/.test(value) ? Number(value)
    : typeof value === "number" ? value : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw countInvalid(`${column} is not a non-negative safe integer.`);
  return parsed;
}

function isRowSecurityRefusal(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "42501" && /row-level security/i.test(error.message);
}

/**
 * Runs one read in its own READ ONLY transaction with row security off, checks
 * that the read ran there and that its counts are readable, and ends the
 * transaction: COMMIT after a read it accepts, ROLLBACK after any failure.
 */
async function readOnce<T>(executor: Executor, text: string, values: readonly unknown[], parse: (row: Readonly<Record<string, unknown>>) => T): Promise<T> {
  try {
    await executor.query("BEGIN READ ONLY");
    await executor.query("SET LOCAL row_security = off");
    const { rows } = await executor.query(text, values);
    const [row] = rows;
    if (rows.length !== 1 || row === undefined) throw countInvalid(`the statement answered ${rows.length} rows, not one.`);
    if (row.row_security !== "off" || row.transaction_read_only !== "on") throw new Error(SESSION_INVALID);
    const parsed = parse(row);
    await executor.query("COMMIT");
    return parsed;
  } catch (error) {
    await executor.query("ROLLBACK").catch(() => undefined);
    throw isRowSecurityRefusal(error) ? new Error(ROW_SECURITY, { cause: error }) : error;
  }
}

/**
 * A storefront observer over the platform's own PostgreSQL tables, so a
 * PostgreSQL-tier proof needs no store-written observer. `executor` is any
 * object with `query(text, values)` resolving `{ rows }` over one database
 * session, for example `asPostgresSqlExecutor(await pool.connect())` from
 * `@openlup/platform/data`; this entry imports no database client.
 *
 * `ledger(subject)` finds the subject's orders through the client whose e-mail
 * equals the subject case-insensitively: `orders` in any status;
 * `payableOrders` in `pending_payment`; `holds` orders with at least one
 * `held` stock reservation; `attempts` simulator attempts and provider attempts
 * on their settlement intents, except provider attempts `blocked_preflight`
 * (refused before reaching the provider; a `created` one counts); `captures`
 * captured simulator attempts and succeeded provider attempts, one per
 * capture. Each count is its own subquery, so no join multiplies another. The
 * subject is the run's e-mail as given and must carry no surrounding
 * whitespace; otherwise the read rejects `storefront_observer_input_invalid`.
 *
 * Every read is one statement in its own `BEGIN READ ONLY` transaction with
 * `SET LOCAL row_security = off`, ended by `COMMIT`, or `ROLLBACK` after any
 * failure, so call the observer outside a transaction. With row security off a
 * role subject to a row-level security policy is refused by PostgreSQL instead
 * of reading filtered rows; the observer rejects that as
 * `storefront_observer_row_security`. The reading role therefore needs `SELECT`
 * on `commerce_orders`, `clients`, `fulfillment_inventory_reservations`,
 * `commerce_settlement_intents`, `payment_simulator_attempts` and
 * `payment_provider_attempts` and must own those tables or have `BYPASSRLS`;
 * the grants alone are not sufficient. A read that did not run in its own
 * transaction (an executor over several sessions) rejects
 * `storefront_observer_session_invalid`.
 *
 * With `exclusive: true` it adds `payableOrdersInDatabase()`, every payable
 * order in the database. Set it only when the database is exclusive to one
 * run: the runner then requires that the payable orders added in the database
 * equal those added for the run's subjects. Each call is its own transaction,
 * so `ledger` and `payableOrdersInDatabase` read separate snapshots.
 *
 * A count that is not a non-negative safe integer, or an answer that is not
 * one row, rejects `storefront_observer_count_invalid`, never zero; any other
 * executor rejection is passed through. A host whose records live elsewhere
 * supplies its own observer.
 *
 * @experimental
 */
export function createPostgresStorefrontObserver(executor: Executor, options?: { readonly exclusive?: boolean }): StorefrontObserver {
  if (typeof executor !== "object" || executor === null || typeof executor.query !== "function") {
    throw inputInvalid("executor has no query function.");
  }
  if (options !== undefined && (typeof options !== "object" || options === null)) throw inputInvalid("options is not an object.");
  const exclusive = options?.exclusive;
  if (exclusive !== undefined && typeof exclusive !== "boolean") throw inputInvalid("options.exclusive is not a boolean.");
  const ledger = async (subject: string) => {
    if (typeof subject !== "string" || subject.length === 0 || subject.trim() !== subject) {
      throw inputInvalid("the subject is not a non-empty string without surrounding whitespace.");
    }
    return readOnce(executor, LEDGER_SQL, [subject], (row) => ({
      orders: count(row, "orders"),
      payableOrders: count(row, "payable_orders"),
      holds: count(row, "holds"),
      attempts: count(row, "attempts"),
      captures: count(row, "captures"),
    }));
  };
  if (exclusive !== true) return Object.freeze({ kind: "package", ledger });
  return Object.freeze({
    kind: "package",
    ledger,
    payableOrdersInDatabase: () => readOnce(executor, DATABASE_PAYABLE_SQL, [], (row) => count(row, "payable_orders")),
  });
}


/**
 * Read one settled sandbox purchase using the same read-only session checks as the ledger.
 * The comparison happens in PostgreSQL so the report never copies buyer or payment identifiers,
 * request bodies or disclosure text. A second order or settlement is an ambiguous observation.
 * @experimental
 */
export async function readPostgresStorefrontPurchase(executor: Executor, subject: string, expected: {
  currency: string; disclosureVersion: string; renderedDisclosure: string; cadenceDays: number;
  selection?: { lines: readonly { lineKey?: string; sku: string; quantity: number; mode?: string }[]; scheduleRevision: string };
}): Promise<{
  captures: number; activations: number; acceptances: number; attached: boolean;
  orderMinor: number; settledMinor: number; termsMatch: boolean;
}> {
  if (!subject.trim() || subject.trim() !== subject || !expected.disclosureVersion || !expected.renderedDisclosure) {
    throw inputInvalid("the checkout evidence needs a subject and an accepted disclosure.");
  }
  return readOnce(executor, `SELECT ${SESSION_COLUMNS},
    o.total_amount_minor AS order_minor, i.amount_minor AS settled_minor,
    (SELECT count(*) FROM public.payment_simulator_attempts p
      WHERE p.settlement_intent_id=i.id AND p.state='captured') AS captures,
    (SELECT count(*) FROM public.subscription_activations s WHERE s.order_id=o.id AND s.state='active') AS activations,
    (SELECT count(*) FROM public.subscription_terms_acceptances a
      WHERE a.order_id=o.id AND a.client_id=o.client_id AND a.subscription_id=s.subscription_id) AS acceptances,
    t.subscription_id IS NOT NULL AS attached,
    (i.channel_key='sandbox' AND i.status='settled' AND o.currency_code=$2 AND i.currency_code=$2) AS settled,
    (a.disclosure_version=$3 AND a.rendered_disclosure=$4 AND s.cadence_days=$5
      AND s.client_id=o.client_id AND t.settlement_channel_key=i.channel_key
      AND ($6::jsonb IS NULL OR (
        o.metadata#>'{quoteSnapshot,quote,context,purchaseSelection,lines}'=$6::jsonb
        AND o.metadata#>'{orderDraftSnapshot,context,purchaseSelection}'=o.metadata#>'{quoteSnapshot,quote,context,purchaseSelection}'
        AND o.metadata#>>'{quoteSnapshot,quote,context,renewalScheduleRevision}'=$7::text))
      AND o.metadata#>>'{quoteSnapshot,quote,context,termsDisclosure,disclosureVersion}'=a.disclosure_version
      AND o.metadata#>>'{quoteSnapshot,quote,context,termsDisclosure,renderedDisclosure}'=a.rendered_disclosure
      AND (o.metadata#>>'{quoteSnapshot,quote,context,termsDisclosure,acceptedAt}')::timestamptz=a.accepted_at
      AND o.metadata#>>'{quoteSnapshot,quote,context,termsDisclosure,pricingMode}'=a.pricing_mode) AS terms_match
    FROM public.commerce_orders o JOIN public.clients c ON c.id=o.client_id
    LEFT JOIN public.commerce_settlement_intents i ON i.order_id=o.id
    LEFT JOIN public.subscription_activations s ON s.order_id=o.id
    LEFT JOIN public.subscription_renewal_terms t ON t.subscription_id=s.subscription_id
    LEFT JOIN public.subscription_terms_acceptances a ON a.order_id=o.id AND a.subscription_id=s.subscription_id
    WHERE lower(c.email)=lower($1::text)`,
  [subject, expected.currency, expected.disclosureVersion, expected.renderedDisclosure, expected.cadenceDays,
    expected.selection ? JSON.stringify(expected.selection.lines) : null, expected.selection?.scheduleRevision ?? null], (row) => {
    if (row.settled !== true || typeof row.attached !== "boolean") throw countInvalid("no unique matching settlement.");
    return { captures: count(row, "captures"), activations: count(row, "activations"), acceptances: count(row, "acceptances"),
      attached: row.attached, orderMinor: count(row, "order_minor"), settledMinor: count(row, "settled_minor"),
      termsMatch: row.terms_match === true };
  });
}

/**
 * Read one settled follow-up order and its actual elapsed cycle after a mixed purchase.
 * The current catalogue and the shopper's chosen quantities are not evidence of delivery.
 * @experimental
 */
export async function readPostgresStorefrontRenewal(
  executor: Executor, subject: string, currency: string, cycle: 2 | 3,
): Promise<{ lines: { sku: string; quantity: number }[]; settledMinor: number; captures: number; cadenceDays: number }> {
  if (!subject.trim() || subject.trim() !== subject || !/^[A-Z]{3}$/.test(currency) || (cycle !== 2 && cycle !== 3)) {
    throw inputInvalid("provide the purchase subject, currency and expected renewal cycle.");
  }
  return readOnce(executor, `WITH purchases AS (
      SELECT o.*, c.subscription_id, c.scheduled_at, c.status AS cycle_status,
        row_number() OVER (ORDER BY c.scheduled_at) AS cycle, count(*) OVER () AS order_count,
        lag(c.scheduled_at) OVER (PARTITION BY c.subscription_id ORDER BY c.scheduled_at) AS previous
      FROM public.clients buyer JOIN public.commerce_orders o ON o.client_id=buyer.id
      LEFT JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
      WHERE lower(buyer.email)=lower($1::text)
    )
    SELECT ${SESSION_COLUMNS}, i.amount_minor AS settled_minor,
      (extract(epoch FROM o.scheduled_at-o.previous)/86400)::float8 AS cadence_days,
      (SELECT count(*) FROM public.subscription_renewal_outcomes event
        WHERE event.renewal_operation_id=op.id AND event.outcome='succeeded'
          AND event.event_key='sandbox-observation:'||op.id::text AND event.external_ref=op.external_attempt_ref) AS captures,
      (SELECT jsonb_agg(items ORDER BY items.sku) FROM (
        SELECT sku.sku,sum(l.quantity) AS quantity FROM public.commerce_order_items l
        JOIN public.catalog_skus sku ON sku.id=l.sku_id WHERE l.order_id=o.id GROUP BY sku.sku
      ) items) AS lines
    FROM purchases o JOIN public.commerce_settlement_intents i ON i.order_id=o.id
    JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id AND op.subscription_id=o.subscription_id
    JOIN public.subscription_activations a ON a.subscription_id=o.subscription_id AND a.client_id=o.client_id
    WHERE o.cycle=$3 AND o.order_count=$3 AND o.cycle_status='paid' AND op.state='succeeded'
      AND i.channel_key='sandbox' AND i.status='settled' AND o.currency_code=$2 AND i.currency_code=$2
      AND i.amount_minor=o.total_amount_minor AND op.scheduled_at=o.scheduled_at
      AND a.order_id=(SELECT id FROM purchases WHERE cycle=1)`, [subject, currency, cycle], row => {
    if (!Array.isArray(row.lines) || !row.lines.length) throw countInvalid("missing renewal items.");
    const lines = row.lines.map(item => {
      if (!item || typeof item.sku !== "string" || !item.sku.trim()) throw countInvalid("invalid renewal item.");
      return { sku: item.sku, quantity: count(item, "quantity") };
    });
    return { lines, settledMinor: count(row, "settled_minor"), captures: count(row, "captures"), cadenceDays: count(row, "cadence_days") };
  });
}
