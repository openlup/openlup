import type pg from 'pg';
import { z } from 'zod';
import { createPostgresPaymentMethodSetup, createPostgresPaymentMethodStore,
  type PaymentProviderExecutor, type PostgresProviderPaymentRail } from '@openlup/platform/payments';
import type { PaymentAdapter, PaymentIngressPort } from '@openlup/platform/payments/contracts';
import type { cardReplacementInput } from '../shared/account-operation-schemas.ts';
import type { OperationValue } from '../shared/api.ts';

type Scope = { principalId: string; clientId: string };
type Request = z.infer<typeof cardReplacementInput>;
type Binding = NonNullable<OperationValue<'account.read'>['renewal']>['subscriptions'][number]['cardBinding'];
type Result = OperationValue<'account.paymentMethodSetup'>;

/** Read the latest setup and attached, still usable card directly from this provider
 * account. Return provider-recorded metadata, never echoed request parameters. */
export interface HostedCardSetup {
  adapter: PaymentAdapter;
  redirectOrigin: string;
  read(requestId: string): Promise<{ status: 'pending' | 'cancelled' } | {
    status: 'verified'; provider: string; accountRef: string; mode: 'test' | 'live';
    clientId: string; subscriptionId: string; methodId: string; requestId: string; customer: string;
    reference: string; unattended: true; expiresAt: string;
  }>;
}

const health = z.object({
  payment_method_ref_id: z.uuid().nullable(), provider_method_ref: z.string().nullable(),
  provider_customer_ref: z.string().nullable(), provider_kind: z.string().nullable(), method_kind: z.string().nullable(),
  consent_snapshot: z.object({ cardSetupKey: z.string().optional() }).nullable(), groupMethod: z.boolean().optional(),
});

async function ownedCards(db: PaymentProviderExecutor, scope: Scope, ids: string[], provider?: string, lock = false) {
  const { rows } = await db.query(`SELECT s.id, public.subscription_method_health_read(s.id) AS health,
      public.subscription_method_has_recorded_ref(s.id) AND NOT public.subscription_method_chargeable_unattended(s.id,now()) AS unusable,
      EXISTS(SELECT FROM public.subscription_purchase_group_links(NULL,s.id) WHERE status='active') AS grouped,
      (t.settlement_channel_key=$4 AND t.unattended_charge_authorized_at IS NOT NULL
       AND (t.payer_account_ref IS NULL OR t.payer_account_ref=public.subscription_method_health_read(s.id)->>'provider_customer_ref')
       AND public.subscription_method_chargeable_unattended(s.id,now())
       -- A declined renewal that waits for its next payment can use the new card. While a payment has no result, the card stays.
       AND NOT EXISTS(SELECT FROM public.subscription_cycles c WHERE c.subscription_id=s.id AND c.status='payment_pending'
         AND NOT EXISTS(SELECT FROM public.subscription_retry_obligations o WHERE o.cycle_id=c.id AND o.state='waiting' AND o.retry_attempt>0
           AND o.cycle_snapshot#>>'{pricingSnapshot,pricingMode}' IS DISTINCT FROM 'net_fixed'))) AS eligible
    FROM public.subscriptions s JOIN public.clients client ON client.id=s.client_id
    LEFT JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
    WHERE s.id=ANY($1::uuid[]) AND s.status='active' AND client.id=$2 AND client.principal_id=$3
    ${lock ? 'FOR UPDATE OF s' : ''}`, [ids, scope.clientId, scope.principalId, provider ?? null]);
  return rows.map(row => {
    const card = health.parse(row.health);
    const usability = row.unusable ? { unusable: true } : {};
    const binding: Binding = row.grouped || card.groupMethod ? { kind: 'group', ...usability }
      : row.eligible && card.provider_kind === provider && card.method_kind === 'card'
        && card.provider_customer_ref && card.provider_method_ref && card.payment_method_ref_id
        ? { kind: 'individual', methodId: card.payment_method_ref_id }
        : { kind: 'unavailable', ...usability, ...(card.payment_method_ref_id && card.method_kind === 'card'
          ? { methodId: card.payment_method_ref_id } : {}) };
    return { subscriptionId: String(row.id), binding, card };
  });
}

export async function readCardBindings(db: PaymentProviderExecutor, scope: Scope, ids: string[], provider?: string) {
  const rows = ids.length ? await ownedCards(db, scope, ids, provider) : [];
  return new Map(rows.map(row => [row.subscriptionId, row.binding]));
}

export function composeCardSetup(pool: pg.Pool, rail?: Pick<PostgresProviderPaymentRail, 'provider' | 'adapter' | 'mode'>,
  hosted?: HostedCardSetup) {
  if (!hosted || !rail || hosted.adapter !== rail.adapter) return;
  const { provider, mode, adapter } = rail;
  const { accountScope, methodPort, capabilities } = adapter;
  if (!methodPort || typeof hosted.read !== 'function' || !accountScope?.accountRef || accountScope.mode !== mode || capabilities.providerKind !== provider
    || capabilities.unattended !== 'supported' || capabilities.readback !== 'supported') return;
  const unavailable = { status: 'unavailable' } as const;

  // One session per provider across starter instances. The new reference isn't
  // known until readback. A lifecycle refresh also needs this lock from its
  // first read through its last write. Never wait here and exhaust the pool.
  async function serialized<T>(work: (db: pg.PoolClient) => Promise<T>): Promise<T> {
    const db = await pool.connect();
    const args = ['starter:hosted-card:' + provider];
    let discard = true;
    try {
      if (!(await db.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', args)).rows[0]?.acquired) {
        discard = false;
        throw new Error('starter_card_setup_busy');
      }
      const result = await work(db);
      discard = !(await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0)) AS released', args)).rows[0]?.released;
      return result;
    } finally {
      // Closing a failed session also rolls back any incomplete binding.
      db.release(discard);
    }
  }

  function ingress(create: (db: PaymentProviderExecutor) => PaymentIngressPort): PaymentIngressPort {
    return { async receive(input) {
      try { return await serialized(db => create(db).receive(input)); }
      catch { return { status: 503, data: { ok: false, code: 'starter_payment_delivery_unavailable' } }; }
    } };
  }

  const execute = async (scope: Scope, request: Request): Promise<Result> => {
    const { subscriptionId, methodId, requestId } = request;
    const key = `account-card:${subscriptionId}:${methodId}:${requestId}`;
    const [before] = await ownedCards(pool, scope, [subscriptionId], provider);
    if (before?.binding.kind !== 'individual') return unavailable;
    if (before.binding.methodId !== methodId) {
      // A lost reply can only acknowledge the still-current committed replacement.
      return request.phase === 'confirm' && before.card.consent_snapshot?.cardSetupKey === key ? { status: 'replaced' } : unavailable;
    }
    const customer = before.card.provider_customer_ref, original = before.card.provider_method_ref;
    if (request.phase === 'start') {
      const setup = createPostgresPaymentMethodSetup(pool, {
        enabled: () => true,
        async ensureCustomer() { throw new Error('starter_existing_customer_required'); },
        methodPort: { async setupMethod(input) {
          if (input.customer !== customer || input.metadata.clientId !== scope.clientId) return { kind: 'unsupported' };
          return methodPort.setupMethod({ ...input, metadata: { ...input.metadata, methodId, requestId } });
        } },
      });
      const result = await setup.execute(scope.principalId, { subscriptionId, idempotencyKey: `${methodId}:${requestId}` });
      if (result.kind !== 'ready' || result.handoff.kind !== 'redirect') return unavailable;
      const url = URL.parse(result.handoff.url);
      if (url?.protocol !== 'https:' || url.origin !== hosted.redirectOrigin || url.username || url.password) return unavailable;
      return { status: 'ready', setupUrl: url.href };
    }

    return serialized<Result>(async db => {
      // No provider I/O while holding a subscription or method lock.
      const result = await hosted.read(requestId);
      if (result.status === 'pending' || result.status === 'cancelled') return { status: result.status };
      if (result.status !== 'verified') return unavailable;
      if (result.provider !== provider || result.mode !== mode || result.accountRef !== accountScope.accountRef
        || result.clientId !== scope.clientId || result.subscriptionId !== subscriptionId || result.customer !== customer
        || result.methodId !== methodId || result.requestId !== requestId || result.unattended !== true
        || typeof result.reference !== 'string' || !/^\S{1,255}$/u.test(result.reference)
        || /^\d{12,19}$/u.test(result.reference) || !(Date.parse(result.expiresAt) > Date.now())) return unavailable;
      await db.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      const bound = await bind(db, result.reference, result.expiresAt);
      await db.query('COMMIT');
      return bound;
    });

    async function bind(db: PaymentProviderExecutor, reference: string, expiresAt: string): Promise<Result> {
      const [current] = await ownedCards(db, scope, [subscriptionId], provider, true);
      if (current?.binding.kind !== 'individual' || current.binding.methodId !== methodId
        || current.card.provider_customer_ref !== customer || current.card.provider_method_ref !== original) return unavailable;
      // A run that prepared the next payment while this waited changed the row, so PostgreSQL ends this replacement.
      await db.query("SELECT id FROM public.subscription_retry_obligations WHERE subscription_id=$1 AND state='waiting' FOR UPDATE", [subscriptionId]);
      const locked = await db.query(`SELECT public.payment_method_ref_for_subscription_read($1,$2,now())->>'id' AS id`,
        [subscriptionId, current.card.provider_method_ref]);
      if (locked.rows[0]?.id !== methodId) return unavailable;
      const store = createPostgresPaymentMethodStore(db);
      if (await store.read(provider, reference)) return unavailable;
      const saved = await store.upsert({ key, clientId: scope.clientId, subscriptionId, provider, methodKind: 'card', customer,
        reference, mandate: null, status: 'active', active: true, expiresAt,
        consent: { cardSetupKey: key, recurringModel: 'O' }, payload: {} });
      // Upsert can otherwise move an existing reference, including an inactive one.
      if (saved.replayed) throw new Error('starter_card_reference_conflict');
      await db.query('SELECT public.payment_method_ref_link_subscription_mirror($1,$2,$3)', [key, subscriptionId, saved.id]);
      const [linked] = await ownedCards(db, scope, [subscriptionId], provider);
      if (linked?.binding.kind !== 'individual' || linked.binding.methodId !== saved.id
        || linked.card.provider_method_ref !== reference) throw new Error('starter_card_link_missing');
      return { status: 'replaced' };
    }
  };
  return { provider, execute, ingress };
}
