import { describe, expect, it, vi } from "vitest";
import { createFixtureBindings, storefrontFixtureStates, storefrontScenarios } from "../../../src/storefront/testing/index.js";

const command = { subject: "buyer@example.test", commandKey: "create-one", fingerprint: "cart-and-details" };
const options = { scenario: "decline_retry", identifierSeed: "fixture", clock: { now: () => 1_800_000_000_000 } };
type Fixture = ReturnType<typeof createFixtureBindings>;
type Result = Awaited<ReturnType<Fixture["create"]>>;
const value = (result: Result) => {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.code);
  return result.value;
};
const pay = (fixture: Fixture, orderId: string, commandKey = "pay-one", subject = command.subject) => fixture.pay({ subject, orderId, commandKey });
const ledger = (fixture: Fixture, counts: { attempts: number; captures: number; payableOrders?: number; holds?: number }) =>
  expect(fixture.observer.ledger(command.subject)).resolves.toEqual({ orders: 1, payableOrders: 1, holds: 1, ...counts });

async function expectSameAttemptRetry(fixture: Fixture, declined: ReturnType<typeof value>, actionKind: "redirect" | "embedded") {
  expect(declined).toMatchObject({ state: "declined", attemptStatus: "failed", action: null });
  expect(declined.attemptId).not.toBeNull();
  await ledger(fixture, { attempts: 1, captures: 0 });
  const retryCommand = { subject: command.subject, orderId: declined.orderId, commandKey: "retry-one", actionKind };
  const retry = value(await fixture.pay(retryCommand));
  expect(retry.attemptId, "retry must keep the same provider attempt").toBe(declined.attemptId);
  expect(retry).toMatchObject({ state: "awaiting_payment", attemptStatus: "requires_action", action: { kind: actionKind } });
  expect(value(await fixture.pay({ ...retryCommand, commandKey: "resume-one" }))).toEqual(retry);
  expect(await fixture.pay(retryCommand)).toEqual({ ok: true, replayed: true, value: retry });
  await ledger(fixture, { attempts: 1, captures: 0 });
}

describe("scripted fixture bindings", () => {
  it("reads a scripted active subscription using the store's product and cadence", () => {
    const fixture = createFixtureBindings({ state: "account.signed_in", identifierSeed: options.identifierSeed, clock: options.clock });
    const product = { sku: "store-sku", title: "Store product", cadenceDays: 28 };
    expect(fixture.readAccount(product)).toEqual({
      subscriptionId: "fixture-subscription", status: "active",
      nextCycleAt: new Date(options.clock.now() + 28 * 86_400_000).toISOString(),
      cadenceDays: 28, line: { sku: product.sku, title: product.title, quantity: 1 },
    });
    expect(createFixtureBindings({ state: "account.delivery_late", identifierSeed: options.identifierSeed, clock: options.clock }).readAccount(product)?.status).toBe("active");
    expect(createFixtureBindings(options).readAccount(product)).toBeNull();
  });

  it("reports views and interaction results without changing the order ledger", async () => {
    const fixture = createFixtureBindings({ ...options, scenario: "client_action_pending_reload_return" });
    const order = value(await fixture.create(command));
    const onView = vi.fn(), onResult = vi.fn();
    const element = fixture.paymentElement;
    const handle = await element.binding.mount({ container: {} as HTMLElement, payload: "synthetic", onView, onResult });
    for (const view of ["loading", "unavailable", "load_failed", "ready"] as const) {
      element.show(view);
      expect(onView).toHaveBeenLastCalledWith(view);
    }
    for (const result of [{ kind: "cancelled" }, { kind: "failed", code: "declined" }, { kind: "submitted" }] as const) {
      element.report(result);
      expect(onResult).toHaveBeenLastCalledWith(result);
    }
    handle.unmount();
    element.report({ kind: "submitted" });
    expect(onResult).toHaveBeenCalledTimes(3);
    expect(value(await fixture.status({ subject: command.subject, orderId: order.orderId }))).toEqual(order);
    await ledger(fixture, { attempts: 1, captures: 0 });
  });

  it("keeps create and exact replay on one order, returns current status, and refuses changed fingerprints", async () => {
    const fixture = createFixtureBindings(options);
    const order = value(await fixture.create(command));
    expect(await fixture.replay(command)).toEqual({ ok: true, replayed: true, value: order });
    await expect(fixture.create({ ...command, fingerprint: "edited" })).resolves.toEqual({ ok: false, code: "storefront_fixture_payload_changed" });
    await pay(fixture, order.orderId);
    await fixture.outcomes.produce("declined", command);
    expect(value(await fixture.replay(command)).state).toBe("declined");
    await ledger(fixture, { attempts: 1, captures: 0 });
  });

  it("updates a changed payload only under the explicit update policy and never creates another order", async () => {
    for (const policy of [undefined, "refuse_changed", "unknown", "update_in_place"] as const) {
      const fixture = createFixtureBindings({ ...options, changedPayloadPolicy: policy as "update_in_place" });
      const order = value(await fixture.create(command));
      const changed = await fixture.replay({ ...command, fingerprint: "edited" });
      expect(changed.ok).toBe(policy === "update_in_place");
      if (changed.ok) expect(changed.value.orderId).toBe(order.orderId);
      await ledger(fixture, { attempts: 0, captures: 0 });
    }
  });

  it("retries a definitive decline once and replays or resumes the issued action on that same attempt", async () => {
    const fixture = createFixtureBindings(options);
    const order = value(await fixture.create(command));
    const first = value(await pay(fixture, order.orderId));
    await fixture.outcomes.produce("declined", command);
    const retry = value(await pay(fixture, order.orderId, "retry-one"));
    expect(retry.attemptId).not.toBe(first.attemptId);
    expect(value(await pay(fixture, order.orderId, "retry-one"))).toEqual(retry);
    expect(value(await pay(fixture, order.orderId, "resume-one"))).toEqual(retry);
    await fixture.outcomes.produce("settled", command);
    expect(value(await fixture.status({ subject: command.subject, orderId: order.orderId })).state).toBe("paid");
    expect(value(await pay(fixture, order.orderId, "after-paid")).state).toBe("paid");
    // Exact payment receipts stay historical; create replay and status are current authority.
    expect(value(await pay(fixture, order.orderId, "retry-one"))).toEqual(retry);
    await ledger(fixture, { attempts: 2, captures: 1, payableOrders: 0, holds: 0 });
  });

  it.each(["redirect", "embedded"] as const)("issues a fresh %s action on the declined card attempt and retains the retry answer", async (actionKind) => {
    const { identifierSeed, clock } = options;
    const fixture = createFixtureBindings({ state: "checkout.declined_retry_same_attempt", identifierSeed, clock });
    await expectSameAttemptRetry(fixture, value(await fixture.create(command)), actionKind);
  });

  it("rejects a sandbox binding that opens a new attempt as evidence of a same-attempt retry", async () => {
    const { identifierSeed, clock } = options;
    const fixture = createFixtureBindings({ state: "checkout.declined", identifierSeed, clock });
    await expect(expectSameAttemptRetry(fixture, value(await fixture.create(command)), "redirect"))
      .rejects.toThrow("retry must keep the same provider attempt");
    await ledger(fixture, { attempts: 2, captures: 0 });
  });

  it("resumes redirect and embedded actions without issuing another action or attempt", async () => {
    for (const actionKind of ["redirect", "embedded"] as const) {
      const fixture = createFixtureBindings(options);
      const order = value(await fixture.create(command));
      const issued = value(await fixture.pay({ ...command, orderId: order.orderId, actionKind }));
      expect(issued.action?.kind).toBe(actionKind);
      expect(value(await fixture.status({ subject: command.subject, orderId: order.orderId }))).toEqual(issued);
      expect(value(await fixture.pay({ ...command, orderId: order.orderId, commandKey: "resume", actionKind }))).toEqual(issued);
      await expect(fixture.pay({ ...command, orderId: order.orderId, actionKind: actionKind === "redirect" ? "embedded" : "redirect" }))
        .resolves.toEqual({ ok: false, code: "storefront_fixture_payload_changed" });
      await ledger(fixture, { attempts: 1, captures: 0 });
    }
  });

  it("runs each selected scenario's outcomes for both clean and control subjects", async () => {
    for (const scenario of storefrontScenarios) {
      const fixture = createFixtureBindings({ ...options, scenario: scenario.id });
      expect(fixture.outcomes.capabilities).toEqual(scenario.requires.outcomes);
      for (const subject of [command.subject, "control@example.test"]) {
        if (scenario.budget.creates === 0) {
          for (const step of scenario.steps) {
            if (step.kind === "outcome") await fixture.outcomes.produce(step.outcome, { subject });
          }
          expect(await fixture.observer.ledger(subject)).toEqual({ orders: 0, payableOrders: 0, holds: 0, attempts: 0, captures: 0 });
          continue;
        }
        const order = value(await fixture.create({ ...command, subject }));
        let nextPay = 0;
        for (const step of scenario.steps) {
          if (step.kind === "act" && !step.submitsCreate) await pay(fixture, order.orderId, `pay-${++nextPay}`, subject);
          if (step.kind === "outcome") await fixture.outcomes.produce(step.outcome, { subject });
        }
        const counts = await fixture.observer.ledger(subject);
        expect(counts.orders).toBe(1);
        expect(counts.captures).toBe(scenario.requires.outcomes.some(outcome => outcome.startsWith("settled") || outcome === "activation_pending") ? 1 : 0);
        expect(counts.attempts).toBe(scenario.id === "decline_retry" ? 2 : scenario.requires.outcomes.length > 0 ? 1 : 0);
      }
    }
  });

  it("refuses out-of-order non-payment quote outcomes without creating orders or attempts", async () => {
    const fixture = createFixtureBindings({ ...options, scenario: "stale_quote" });
    await expect(fixture.outcomes.produce("quote_price_changed", command)).rejects.toThrow("storefront_fixture_outcome_refused");
    await fixture.outcomes.produce("quote_expired", command);
    await expect(fixture.outcomes.produce("quote_expired", command)).rejects.toThrow("storefront_fixture_outcome_refused");
    await expect(fixture.observer.ledger(command.subject)).resolves.toEqual({ orders: 0, payableOrders: 0, holds: 0, attempts: 0, captures: 0 });
  });

  it("keeps a pending attempt across repeated reads and settles it without another attempt", async () => {
    const fixture = createFixtureBindings({ ...options, scenario: "reload_pending_attempt" });
    const order = value(await fixture.create(command));
    await pay(fixture, order.orderId);
    await fixture.outcomes.produce("pending", command);
    for (let read = 0; read < 3; read += 1) {
      expect(value(await fixture.status({ subject: command.subject, commandKey: command.commandKey })).state).toBe("awaiting_authority");
      expect(value(await fixture.replay(command)).attemptStatus).toBe("processing");
    }
    await fixture.outcomes.produce("settled_after_pending", command);
    await ledger(fixture, { attempts: 1, captures: 1, payableOrders: 0, holds: 0 });
  });

  it("refuses out-of-order, duplicate, unadmitted and ambiguous outcomes without ledger effects", async () => {
    const fixture = createFixtureBindings(options);
    await expect(fixture.outcomes.produce("declined", command)).rejects.toThrow("storefront_fixture_outcome_refused");
    const order = value(await fixture.create(command));
    await expect(fixture.outcomes.produce("declined", command)).rejects.toThrow("storefront_fixture_outcome_refused");
    await pay(fixture, order.orderId);
    await expect(fixture.outcomes.produce("settled", command)).rejects.toThrow("storefront_fixture_outcome_refused");
    await fixture.outcomes.produce("declined", command);
    await expect(fixture.outcomes.produce("declined", command)).rejects.toThrow("storefront_fixture_outcome_refused");
    await expect(fixture.outcomes.produce("settled", command)).rejects.toThrow("storefront_fixture_outcome_refused");
    await ledger(fixture, { attempts: 1, captures: 0 });
    await fixture.create({ ...command, commandKey: "second-order" });
    await expect(fixture.outcomes.produce("settled", command)).rejects.toThrow("storefront_fixture_outcome_refused");
  });

  it("isolates subjects and sessions, including equal keys and seeds, and returns detached values", async () => {
    const fixture = createFixtureBindings(options);
    const order = value(await fixture.create(command));
    const other = { ...command, subject: "other@example.test" };
    await expect(fixture.status({ subject: other.subject, orderId: order.orderId })).resolves.toEqual({ ok: false, code: "storefront_fixture_order_unknown" });
    await expect(pay(fixture, order.orderId, "other-pay", other.subject)).resolves.toEqual({ ok: false, code: "storefront_fixture_order_unknown" });
    const second = value(await fixture.create(other));
    expect(second.orderId).not.toBe(order.orderId);
    const issued = value(await pay(fixture, order.orderId));
    if (issued.action?.kind === "redirect") (issued.action as { url: string }).url = "altered";
    expect(value(await pay(fixture, order.orderId)).action).not.toEqual(issued.action);
    const fresh = createFixtureBindings(options);
    await expect(fresh.observer.ledger(command.subject)).resolves.toEqual({ orders: 0, payableOrders: 0, holds: 0, attempts: 0, captures: 0 });
    expect(value(await fresh.create(command))).toEqual(order);
  });

  it("stages every catalogue state lazily and keeps captured and expired states from taking another payment", async () => {
    for (const state of storefrontFixtureStates) {
      const fixture = createFixtureBindings({ state: state.id, clock: { now: () => state.clock }, identifierSeed: state.seed });
      expect(fixture.outcomes.capabilities).toEqual([]);
      expect((await fixture.observer.ledger(command.subject)).orders).toBe(0);
      if (state.id === "checkout.consent_required" || state.id === "checkout.price_changed") {
        expect((await fixture.create(command)).ok).toBe(false);
        expect((await fixture.observer.ledger(command.subject)).orders).toBe(0);
      }
      const order = value(await fixture.create({ ...command, consentAccepted: true, priceAccepted: true }));
      const before = await fixture.observer.ledger(command.subject);
      const paid = await pay(fixture, order.orderId);
      if (state.id === "checkout.expired" || state.id === "checkout.recovery_link_expired") {
        expect(paid.ok).toBe(false);
        expect(await fixture.observer.ledger(command.subject)).toEqual(before);
        expect(before.payableOrders).toBe(state.id === "checkout.expired" ? 0 : 1);
      }
      if (state.id === "checkout.paid_pending_activation") {
        expect(value(paid).state).toBe("paid_pending_activation");
        await ledger(fixture, { attempts: 1, captures: 1, payableOrders: 0, holds: 0 });
      }
    }
  });

  it("uses only the injected clock on different system dates and keeps reads and replays inert", async () => {
    const run = async (systemTime: number) => {
      vi.setSystemTime(systemTime);
      let milliseconds = 1_800_000_000_000;
      const fixture = createFixtureBindings({ ...options, clock: { now: () => milliseconds } });
      const order = value(await fixture.create(command));
      milliseconds += 1_000;
      const paid = value(await pay(fixture, order.orderId));
      expect(paid.updatedAt).not.toBe(order.updatedAt);
      milliseconds += 1_000;
      expect(value(await fixture.replay(command))).toEqual(paid);
      return { order, paid, ledger: await fixture.observer.ledger(command.subject) };
    };
    vi.useFakeTimers();
    try { expect(await run(0)).toEqual(await run(2_000_000_000_000)); }
    finally { vi.useRealTimers(); }
  });

  it("names unknown selections and invalid seeds, and refuses bad commands without effects", async () => {
    for (const selection of [{}, { scenario: options.scenario, state: "browse.default" }])
      expect(() => createFixtureBindings({ ...options, scenario: undefined, ...selection })).toThrow("storefront_fixture_selection_invalid");
    expect(() => createFixtureBindings({ ...options, scenario: "unknown" })).toThrow("storefront_fixture_scenario_unknown");
    expect(() => createFixtureBindings({ ...options, scenario: undefined, state: "checkout.unknown" })).toThrow("storefront_fixture_state_unknown");
    expect(() => createFixtureBindings({ ...options, identifierSeed: "bad seed" })).toThrow("storefront_fixture_seed_invalid");
    expect(() => createFixtureBindings({ ...options, clock: { now: () => -1 } })).toThrow("storefront_run_input_invalid");
    const fixture = createFixtureBindings(options);
    await expect(fixture.create({ ...command, fingerprint: "" })).resolves.toEqual({ ok: false, code: "storefront_fixture_command_invalid" });
    await expect(fixture.status({ subject: command.subject })).resolves.toEqual({ ok: false, code: "storefront_fixture_command_invalid" });
    await expect(fixture.status({ subject: command.subject, commandKey: "missing" })).resolves.toEqual({ ok: false, code: "storefront_fixture_order_unknown" });
    expect((await fixture.observer.ledger(command.subject)).orders).toBe(0);
  });
});
