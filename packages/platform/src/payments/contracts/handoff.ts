declare const transientSecret: unique symbol;

/**
 * One-time customer authorization or opaque client handoff, held only in memory.
 * Never persist, log, fingerprint, or include in request/response diagnostics.
 * The host brands a value only at the transient client/server input boundary.
 */
export type TransientSecret = string & { readonly [transientSecret]: true };

/** Hosted navigation or client confirmation; opaque payloads are transient only. */
export type PaymentMethodHandoff =
  | { kind: "redirect"; url: string }
  | { kind: "client-confirmed"; payload: TransientSecret };

export type PaymentRecoveryAction = { provider: string } & PaymentMethodHandoff;

/** Method collection only. Hosts authorize ownership before calling this port.
 * The result never confirms payment, redeems a token or writes a subscription.
 * Handoffs remain transient; unsupported must be shown as an explicit refusal.
 */
export interface PaymentRepairMethodPort {
  setupMethod(input: {
    customer: string;
    metadata: Record<string, string>;
    idempotencyKey: string;
  }): Promise<
    | { kind: "ready"; setupRef: string; handoff: PaymentMethodHandoff; replayed: boolean }
    | { kind: "unsupported" }
  >;
}
