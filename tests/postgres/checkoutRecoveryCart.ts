import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { expect } from "vitest";
import { composeAccountCart } from "../../examples/neutral-store/host/account-cart.ts";
import { createSessions } from "../../examples/neutral-store/host/sessions.ts";
import { installAccountCart } from "../../examples/neutral-store/installation/account-cart.js";
import { selectConfiguration } from "../../examples/neutral-store/owned/store.config.ts";
import { isOperationValue } from "../../examples/neutral-store/shared/operation-types.ts";

export async function seedCart(db: Pool) {
  await installAccountCart(db);
  const config = structuredClone(selectConfiguration());
  config.offer.purchaseSelectionVersion = 2;
  config.offer.savedCartDays = 2;
  const cart = { schemaVersion: 2, configuration: config.id,
    lines: [{ lineKey: "item", sku: config.offer.products[0]!.sku, mode: "subscription", quantity: 1 }],
    subscription: { offerVersion: "classic", cadenceDays: 28 } };

  async function login(pool: Pool, customerRef: string) {
    const sessions = createSessions(false);
    const act = composeAccountCart(pool, sessions);
    const { accessToken: sessionToken } = await sessions.issuer("customer").issue({
      principalId: customerRef, email: `${customerRef}@example.test`,
    });
    const call = (input: Record<string, unknown>) => act(input, {
      config, commandKey: randomUUID(), requestCookie: sessions.cookie(sessionToken).split(";")[0]!,
      actor: { customerRef, principalRef: customerRef, sessionToken, operatorRef: null },
    });
    async function read() {
      const result = await call({ action: "read" });
      if (!result.ok || !isOperationValue("account.cart", result.value)) throw new Error("expected valid account cart");
      return result.value;
    }
    return { call, read };
  }

  async function save(customer: string) {
    const { call, read } = await login(db, customer);
    const { scope, revision } = await read();
    expect(await call({ action: "save", scope, revision, cart })).toMatchObject({ ok: true });
    const current = await read();
    expect(current.saved?.cart).toEqual(cart);
    return { scope, revision, current };
  }

  const active = randomUUID(), expired = randomUUID();
  const original = await save(active);
  const stale = await save(expired);
  await db.query("UPDATE public.starter_account_carts SET expires_at = now() - interval '1 second' WHERE customer_id = $1", [expired]);

  return async (target: Pool) => {
    const { call, read } = await login(target, active);
    const { scope, revision, saved } = await read();
    expect({ revision, saved }).toEqual({ revision: original.current.revision, saved: original.current.saved });
    const retry = { action: "save", cart, scope: original.scope, revision };
    expect(await call(retry)).toMatchObject({ ok: false, code: "customer_session_required" });
    expect(await call({ ...retry, scope, revision: original.revision })).toMatchObject({ ok: false, code: "starter_cart_conflict" });
    expect(await read()).toMatchObject({ revision, saved });
    expect((await target.query("SELECT revision FROM public.starter_account_carts WHERE customer_id = $1", [expired])).rows)
      .toEqual([{ revision: stale.current.revision }]);
    const cleared = await (await login(target, expired)).read();
    expect(cleared.saved).toBeNull();
    expect(cleared.revision).not.toBe(stale.current.revision);
  };
}
