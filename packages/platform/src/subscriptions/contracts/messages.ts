export type SubscriptionLifecycleFact = {
  factId: string; idempotencyKey: string; subscriptionId: string; clientId: string;
  cycleId: string | null; caseId: string | null; orderId: string | null;
  occurredAt: string; firstRecordedAt: string;
} & (
  | { kind: "payment_failed" | "payment_expired"; retryAttempt: number; nextRetryAt: string | null; failureClass: string | null; amountMinor: number | null; currency: string | null }
  | { kind: "payment_recovered"; paymentEvidenceRef: string }
  | { kind: "stock_wait_started" | "stock_wait_resumed"; frozenFingerprint: string }
  | { kind: "winback_eligible"; cancelledAt: string; paymentMethodRef: string }
);
/** M04 receives a descriptor; host owns copy, recipient, consent and transport. */
export interface SubscriptionLifecycleMessageDescriptor {
  fact: SubscriptionLifecycleFact; messageKey: string; templateSlug: string;
  recipientRef: string; locale: string; recoveryUrlPath: string | null;
}
export interface SubscriptionLifecycleMessagePort {
  enqueue(descriptor: SubscriptionLifecycleMessageDescriptor): Promise<{ notificationId: string; replayed: boolean }>;
}

/** Timing and attempt limits for subscription messages. Hosts supply delivery and storage separately. */
export type SubscriptionLifecycleMessagePolicy = {
  /** Neutral safety defaults: 60-second lease, 6 attempts, 900-second backoff. Starter hosts supply explicit configured values. */
  dispatch?: { leaseSeconds?: number; maxAttempts?: number; transientBackoffSeconds?: number };
  /** Neutral safety default: 172800-second recency. Starter hosts supply an explicit configured window. */
  recovered?: { windowSeconds?: number };
  /** Trusted host timing/cap values. Seconds are explicit; day identities remain UTC. */
  notices?: { renewalMinSeconds?: number; renewalMaxSeconds?: number; ordinaryFreshnessSeconds?: number;
    starterFreshnessSeconds?: number; pauseWindowSeconds?: number; atRiskMinDays?: number; atRiskMaxDays?: number;
    atRiskMaxDaysPerCause?: number; operatorLeaseSeconds?: number; operatorMaxAttempts?: number;
    operatorHorizonSeconds?: number; operatorTransientBackoffSeconds?: number };
};
