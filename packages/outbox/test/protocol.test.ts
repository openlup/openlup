import { describe, expect, it, vi } from "vitest";
import { runOutboxDispatchWorker, runImmediateAggregateDrain, uniqueRegistry, composeHandlers, composeIndependentHandlers, readOutboxDispatchConfig, validateScheduledConfig, withPayloadSchema, OutboxHandlerExecutionTrace, type AggregateOutboxStore, type OutboxHandler, type OutboxHandlerOutcome, type OutboxStore } from "../src/index.js";
import { syntheticOutboxRow } from "../src/testing.js";
const config = { batchSize: 3, maxAttempts: 8, visibilitySeconds: 300, backoffBaseSeconds: 60, backoffCapSeconds: 3600, snoozeSeconds: 300, maxSnoozes: 48, softBudgetMs: 40000 };
function store(batches = [[syntheticOutboxRow()]]) {
  return { claimBatch: vi.fn(async () => batches.shift() ?? []), markProcessed: vi.fn(async () => ({ applied: true })), markFailed: vi.fn(async () => ({ status: "failed" as const })), releaseUnprocessed: vi.fn(async (items) => items.length) } satisfies OutboxStore;
}
const processed = (type = "example.created", timeoutMs = 10): OutboxHandler => ({ eventType: type, timeoutMs, handle: vi.fn(async () => ({ kind: "processed", detail: { synthetic: true } })) });

describe("independent same-event handlers", () => {
  const options = { maxConcurrency: 2, timeoutMs: 100 };
  const withOutcome = (outcome: OutboxHandlerOutcome): OutboxHandler => ({
    ...processed(), handle: vi.fn(async () => outcome),
  });

  it("rejects missing and mixed event handlers and invalid group bounds", () => {
    expect(() => composeIndependentHandlers([], options)).toThrow("outbox_independent_handlers_require_same_event_type");
    expect(() => composeIndependentHandlers([processed(), processed("example.other")], options))
      .toThrow("outbox_independent_handlers_require_same_event_type");
    expect(() => composeIndependentHandlers([processed()], { ...options, maxConcurrency: 0 }))
      .toThrow("outbox_independent_handlers_invalid_concurrency");
    expect(() => composeIndependentHandlers([processed()], { ...options, timeoutMs: 2_147_483_148 }))
      .toThrow("outbox_independent_handlers_invalid_timeout");
  });

  it("bounds concurrent work, forwards the invocation and projects in declaration order", async () => {
    const releases: Array<() => void> = [];
    const handlers = [0, 1, 2].map(id => ({ ...processed(), handle: vi.fn<OutboxHandler["handle"]>(async () => {
      await new Promise<void>(resolve => { releases[id] = resolve; });
      return { kind: "processed", detail: { id, internal: "anonymous@example.invalid" } };
    }) }));
    const group = composeIndependentHandlers(handlers, {
      ...options,
      projectProcessedDetail: outcomes => ({ ids: outcomes.map(outcome => outcome.kind === "processed" && outcome.detail?.id) }),
    });
    const row = syntheticOutboxRow(), signal = new AbortController().signal, execution = new OutboxHandlerExecutionTrace();
    const result = group.handle(row, signal, execution);
    expect(group.timeoutMs).toBe(100);
    expect(handlers[0]!.handle).toHaveBeenCalledExactlyOnceWith(row, signal, execution);
    expect(handlers[1]!.handle).toHaveBeenCalledExactlyOnceWith(row, signal, execution);
    expect(handlers[2]!.handle).not.toHaveBeenCalled();
    releases[1]!();
    await vi.waitFor(() => expect(handlers[2]!.handle).toHaveBeenCalledExactlyOnceWith(row, signal, execution));
    releases[2]!();
    releases[0]!();
    await expect(result).resolves.toEqual({ kind: "processed", detail: { ids: [0, 1, 2] } });
  });

  it("keeps independent receipt protection when the worker snoozes and then replays the event", async () => {
    const row = syntheticOutboxRow();
    const receipts = new Set<string>();
    const send = vi.fn();
    const first = { ...processed(), handle: vi.fn<OutboxHandler["handle"]>(async event => {
      if (!receipts.has(event.idempotency_key)) {
        receipts.add(event.idempotency_key);
        send();
      }
      return { kind: "processed", detail: { internal: "anonymous@example.invalid" } };
    }) };
    const second = { ...processed(), handle: vi.fn<OutboxHandler["handle"]>()
      .mockResolvedValueOnce({ kind: "snooze", reason: "delivery_reconciliation_required" })
      .mockResolvedValueOnce({ kind: "processed" }) };
    const registry = uniqueRegistry([composeIndependentHandlers([first, second], options)]);
    const initial = store([[row]]);
    initial.markFailed.mockResolvedValueOnce({ status: "snoozed" } as never);
    expect(await runOutboxDispatchWorker({ store: initial, registry, config })).toMatchObject({ snoozed: 1, processed: 0 });
    expect(initial.markFailed.mock.calls[0]![0]).toMatchObject({ outcome: "snooze", error: "delivery_reconciliation_required" });
    expect(initial.markProcessed).not.toHaveBeenCalled();

    const replay = store([[row]]);
    expect(await runOutboxDispatchWorker({ store: replay, registry, config })).toMatchObject({ processed: 1 });
    expect(replay.markProcessed.mock.calls[0]![0].metadata).toBeUndefined();
    expect(first.handle).toHaveBeenCalledTimes(2);
    expect(second.handle).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
  });

  it("orders snooze over retry, uses stable ties and redacts thrown explanation", async () => {
    const throws = { ...processed(), handle: vi.fn(() => { throw new Error("anonymous@example.invalid"); }) };
    const retry = withOutcome({ kind: "retry", reason: "later_retry" });
    const extraDetail = { kind: "snooze" as const, reason: "first_snooze", detail: { unapproved: "anonymous@example.invalid" } };
    const snooze = withOutcome(extraDetail);
    const last = withOutcome({ kind: "snooze", reason: "last_snooze" });
    const row = syntheticOutboxRow(), signal = new AbortController().signal;
    await expect(composeIndependentHandlers([throws, retry, snooze, last], options).handle(row, signal))
      .resolves.toEqual({ kind: "snooze", reason: "first_snooze" });
    await expect(composeIndependentHandlers([throws, retry], options).handle(row, signal))
      .resolves.toEqual({ kind: "retry", reason: "outbox_independent_handler_failed" });
    expect(last.handle).toHaveBeenCalledOnce();
  });

  it("supports explicit acknowledgement of discarded destinations with safe metadata", async () => {
    const handlers = [withOutcome({ kind: "discard", reason: "gone", benign: true }),
      withOutcome({ kind: "processed", detail: { internal: "anonymous@example.invalid" } }),
      withOutcome({ kind: "discard", reason: "invalid_payload" })];
    const row = syntheticOutboxRow(), signal = new AbortController().signal;
    const refused = store();
    refused.markFailed.mockResolvedValueOnce({ status: "discarded" } as never);
    const logger = { warn: vi.fn(), error: vi.fn() };
    const initialRegistry = uniqueRegistry([composeIndependentHandlers(handlers, options)]);
    await expect(runOutboxDispatchWorker({ store: refused, registry: initialRegistry, config, logger }))
      .resolves.toMatchObject({ discarded: 1 });
    expect(refused.markFailed.mock.calls[0]![0]).toMatchObject({ outcome: "discard", error: "invalid_payload" });
    expect(refused.markProcessed).not.toHaveBeenCalled();
    const group = composeIndependentHandlers(handlers, {
      ...options, acknowledgeDiscardedHandlers: true,
      projectProcessedDetail: outcomes => ({ destinations: outcomes.map(outcome => outcome.kind) }),
    });
    const accepted = store();
    await expect(runOutboxDispatchWorker({ store: accepted, registry: uniqueRegistry([group]), config }))
      .resolves.toMatchObject({ processed: 1 });
    expect(accepted.markProcessed.mock.calls[0]![0]).toMatchObject({
      metadata: { destinations: ["discard", "processed", "discard"] },
    });
    expect(accepted.markFailed).not.toHaveBeenCalled();
    await expect(composeIndependentHandlers(handlers, {
      ...options, acknowledgeDiscardedHandlers: true,
      projectProcessedDetail: () => { throw new Error("anonymous@example.invalid"); },
    }).handle(row, signal)).resolves.toEqual({ kind: "retry", reason: "outbox_independent_projection_failed" });
  });

  it.each([
    { kind: "snooze", expectedReason: "destination_reconciliation_required" },
    { kind: "retry", expectedReason: "outbox_handler_timeout" },
  ] as const)("stops admitting queued siblings on abort with a completed $kind", async ({ kind, expectedReason }) => {
    vi.useFakeTimers();
    try {
      const waiting = { ...processed(), handle: vi.fn<OutboxHandler["handle"]>(async (_row, signal) =>
        new Promise(resolve => signal.addEventListener("abort", () => resolve({ kind, reason: "destination_reconciliation_required" }), { once: true }))) };
      const queued = processed();
      const group = composeIndependentHandlers([waiting, queued], { ...options, maxConcurrency: 1 });
      const db = store();
      if (kind === "snooze") db.markFailed.mockResolvedValueOnce({ status: "snoozed" } as never);
      const run = runOutboxDispatchWorker({ store: db, registry: uniqueRegistry([group]), config });
      await vi.advanceTimersByTimeAsync(options.timeoutMs);
      await expect(run).resolves.toMatchObject({ processed: 0 });
      expect(db.markFailed.mock.calls[0]![0]).toMatchObject({ outcome: kind, error: expectedReason });
      expect(queued.handle).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("uses the worker backstop for an active sibling that never settles", async () => {
    vi.useFakeTimers();
    try {
      const waiting = { ...processed(), handle: async () => new Promise<OutboxHandlerOutcome>(() => {}) };
      const snooze = withOutcome({ kind: "snooze", reason: "delivery_reconciliation_required" });
      const group = composeIndependentHandlers([waiting, snooze], options);
      const db = store();
      const run = runOutboxDispatchWorker({ store: db, registry: uniqueRegistry([group]), config });
      await vi.advanceTimersByTimeAsync(options.timeoutMs + 500);
      await expect(run).resolves.toMatchObject({ retried: 1, processed: 0 });
      expect(db.markFailed.mock.calls[0]![0]).toMatchObject({ outcome: "retry", error: "outbox_handler_timeout" });
      expect(snooze.handle).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});
describe("portable worker protocol", () => {
  it("derives only the claim allowlist, retains explicit known ordering and mark arguments", async () => {
    const db = store(), handler = processed(); const known = ["example.future", "example.created"];
    const result = await runOutboxDispatchWorker({ store: db, registry: uniqueRegistry([handler]), config, knownEventTypes: known });
    expect(db.claimBatch).toHaveBeenCalledWith({ eventTypes: [handler.eventType], knownEventTypes: known, batchSize: 3, visibilitySeconds: 300, maxAttempts: 8 });
    expect(db.markProcessed).toHaveBeenCalledWith({ eventId: syntheticOutboxRow().id, claimToken: "synthetic-token", metadata: { synthetic: true } });
    expect(result).toMatchObject({ ok: true, checked: 1, updated: 1, claimed: 1, processed: 1, failures: 0, batches: 1 });
  });
  it("sorts by full timestamp precision and id before effects", async () => {
    const effects: string[] = []; const a = syntheticOutboxRow({ id: "a", created_at: "2026-01-01T00:00:00.000002Z" }); const b = syntheticOutboxRow({ id: "b" });
    const db = store([[a,b]]); const handler = { ...processed(), handle: async (row) => { effects.push(row.id); return { kind: "processed" as const }; } };
    await runOutboxDispatchWorker({ store: db, registry: uniqueRegistry([handler]), config }); expect(effects).toEqual(["b","a"]);
  });
  it("isolates per-row markProcessed, markFailed, and releaseUnprocessed errors so healthy rows continue", async () => {
    const row1 = syntheticOutboxRow({ id: "first", created_at: "2024-01-01T00:00:00.000001Z" });
    const row2 = syntheticOutboxRow({ id: "second", created_at: "2024-01-01T00:00:00.000002Z" });
    const row3 = syntheticOutboxRow({ id: "third", created_at: "2024-01-01T00:00:00.000003Z" });
    const db = store([[row1, row2, row3]]);
    db.markProcessed.mockRejectedValueOnce(new Error("ack failed"));
    db.markFailed.mockRejectedValueOnce(new Error("fail mark failed"));
    const logger = { warn: vi.fn(), error: vi.fn() };
    const handler: OutboxHandler = {
      ...processed(),
      handle: vi.fn(async (row) => (row.id === "second" ? { kind: "retry", reason: "transient" } : { kind: "processed" })),
    };
    const result = await runOutboxDispatchWorker({ store: db, registry: uniqueRegistry([handler]), config, logger });
    expect(handler.handle).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ ok: true, claimed: 3, processed: 1, failures: 2, markErrors: 2 });
    expect(logger.error).toHaveBeenCalledWith("[outbox-dispatch] mark_processed_failed", "first", "ack failed");
    expect(logger.error).toHaveBeenCalledWith("[outbox-dispatch] mark_failed_error", "second", "fail mark failed");

    const dupDb = store([[row1, row2], [row1, row3]]);
    dupDb.releaseUnprocessed.mockRejectedValueOnce(new Error("release failed"));
    const dupHandler = processed();
    const dupLogger = { warn: vi.fn(), error: vi.fn() };
    const dupResult = await runOutboxDispatchWorker({
      store: dupDb,
      registry: uniqueRegistry([dupHandler]),
      config: { ...config, batchSize: 2 },
      logger: dupLogger,
    });
    expect(dupHandler.handle).toHaveBeenCalledTimes(3);
    expect(dupResult).toMatchObject({ ok: true, processed: 3, duplicateInRun: 1, released: 0, failures: 1, markErrors: 1 });
    expect(dupLogger.error).toHaveBeenCalledWith("[outbox-dispatch] release_unprocessed_failed", "release failed");
  });
  it("refunds the soft-budget tail and keeps the bare immediate configuration accepted", async () => {
    const db = store(); const handler = processed("example.created", 1000);
    const result = await runOutboxDispatchWorker({ store: db, registry: uniqueRegistry([handler]), config: {...config,softBudgetMs:2000} });
    expect(handler.handle).not.toHaveBeenCalled(); expect(result.released).toBe(1); expect(db.releaseUnprocessed).toHaveBeenCalledWith([{eventId:syntheticOutboxRow().id,claimToken:"synthetic-token"}],0);
  });
  it("globally circuit-breaks snooze and refunds all later claims", async () => {
    const db = store([[syntheticOutboxRow(), syntheticOutboxRow({id:"second",event_type:"example.other"})]]);
    const first = {...processed(),handle:async () => ({kind:"snooze" as const,reason:"provider_outage"})};
    const second=processed("example.other"); db.markFailed.mockResolvedValueOnce({status:"snoozed"} as never);
    const r=await runOutboxDispatchWorker({store:db,registry:uniqueRegistry([first,second]),config});
    expect(r).toMatchObject({snoozed:1,released:1,reason:"provider_outage"}); expect(second.handle).not.toHaveBeenCalled(); expect(db.markFailed.mock.calls[0][0]).toMatchObject({outcome:"snooze",snoozeSeconds:300});
  });
  it("consumes an attempt instead of breaking the circuit after snooze budget", async () => {
    const db=store([[syntheticOutboxRow({metadata:{claimToken:"token",snoozeCount:48}})]]);
    const h={...processed(),handle:async()=>({kind:"snooze" as const,reason:"unavailable"})};
    const r=await runOutboxDispatchWorker({store:db,registry:uniqueRegistry([h]),config}); expect(r.retried).toBe(1); expect(r.reason).toBeUndefined(); expect(db.markFailed.mock.calls[0][0]).toMatchObject({outcome:"retry",error:"snooze_budget_exhausted:unavailable"});
  });
  it("releases a duplicate in-run without a second effect",async()=>{
    const row=syntheticOutboxRow(),db=store([[row],[row]]),h=processed();
    const r=await runOutboxDispatchWorker({store:db,registry:uniqueRegistry([h]),config:{...config,batchSize:1}}); expect(h.handle).toHaveBeenCalledTimes(1);expect(r.duplicateInRun).toBe(1);expect(r.released).toBe(1);
  });
  it("keeps discard logging, counters and diagnostic hook isolation",async()=>{
    const db=store(),error=vi.fn(),warn=vi.fn();db.markFailed.mockResolvedValueOnce({status:"discarded"} as never);
    const h={...processed(),handle:async()=>({kind:"discard" as const,reason:"synthetic",benign:true})};
    const r=await runOutboxDispatchWorker({store:db,registry:uniqueRegistry([h]),config,logger:{error,warn},observe:()=>{throw new Error("ignored");}});
    expect(r).toMatchObject({discarded:1,failures:1});expect(error).not.toHaveBeenCalled();expect(warn.mock.calls[0][0]).toBe("[outbox-dispatch] event_discarded");expect(JSON.parse(warn.mock.calls[0][1])).toMatchObject({reason:"synthetic",benign:true});
  });
  it("reports lost fences and malformed tokens without accepting an effect",async()=>{
    const db=store([[syntheticOutboxRow({metadata:{}}),syntheticOutboxRow({id:"other"})]]),h=processed();db.markProcessed.mockResolvedValueOnce({applied:false});
    const r=await runOutboxDispatchWorker({store:db,registry:uniqueRegistry([h]),config,logger:{warn:vi.fn(),error:vi.fn()}});expect(r.leaseLost).toBe(2);expect(r.processed).toBe(0);
  });
  it("aborts the handler, qualifies the phase and clears timers",async()=>{
    const db=store();const h:OutboxHandler={eventType:"example.created",timeoutMs:5,handle:async(_,signal,ctx)=>{ctx?.setPhase("PROVIDER / WAIT");return new Promise(resolve=>signal.addEventListener("abort",()=>resolve({kind:"retry",reason:"outbox_handler_timeout"}),{once:true}));}};
    await runOutboxDispatchWorker({store:db,registry:uniqueRegistry([h]),config});expect(db.markFailed.mock.calls[0][0].error).toBe("outbox_handler_timeout:provider___wait");
    const trace=new OutboxHandlerExecutionTrace();trace.setPhase("x".repeat(100));expect(trace.timeoutReason().length).toBe("outbox_handler_timeout:".length+48);
  });
  it("backstops a non-abortable handler",async()=>{
    const db=store();const h:OutboxHandler={eventType:"example.created",timeoutMs:1,handle:async()=>new Promise(()=>{})};
    await runOutboxDispatchWorker({store:db,registry:uniqueRegistry([h]),config});expect(db.markFailed.mock.calls[0][0].error).toBe("outbox_handler_timeout");
  });
  it("composes in order, sums timeouts, replays first after second retry, and forwards execution context",async()=>{
    const calls:string[]=[],contexts:unknown[]=[];let retry=true;
    const first:OutboxHandler={...processed(),handle:async(_,__,ctx)=>{calls.push("first");contexts.push(ctx);return {kind:"processed",detail:{resendId:"first",x:1}};}};
    const second:OutboxHandler={...processed(),handle:async(_,__,ctx)=>{calls.push("second");contexts.push(ctx);if(retry){retry=false;return {kind:"retry",reason:"retry"};}return {kind:"processed",detail:{resendId:"second",dedupe:true}};}};
    const h=uniqueRegistry([first,second]).get(first.eventType)!;expect(h.timeoutMs).toBe(20);const signal=new AbortController().signal;
    const execution={setPhase:()=>{}};
    expect((await h.handle(syntheticOutboxRow(),signal,execution)).kind).toBe("retry");
    expect(await h.handle(syntheticOutboxRow(),signal)).toEqual({kind:"processed",detail:{resendId:"first",dedupe:true,first:{resendId:"first",x:1},second:{resendId:"second",dedupe:true}}});expect(calls).toEqual(["first","second","first","second"]);expect(contexts).toEqual([execution,execution,undefined,undefined]);
  });
  it("opt-in validation discards invalid payloads; config helper preserves parse/clamp",async()=>{
    const h=processed();const typed=withPayloadSchema(h,{"~standard":{version:1,vendor:"synthetic",validate:()=>({issues:[{message:"invalid"}]})}});
    expect(await typed.handle(syntheticOutboxRow(),new AbortController().signal)).toEqual({kind:"discard",reason:"outbox_payload_invalid"});expect(h.handle).not.toHaveBeenCalled();
    expect(readOutboxDispatchConfig({X_BATCH_SIZE:"2.5"},"X_").batchSize).toBe(2);
  });
  it.each(["throw", "receiver"])("a %s logger cannot interrupt acknowledged work or its claimed tail",async(mode)=>{
    const db=store([[syntheticOutboxRow(),syntheticOutboxRow({id:"second"})]]),h=processed();db.markProcessed.mockResolvedValueOnce({applied:false});
    const logger={calls:0,warn(){this.calls++;if(mode==="throw")throw new Error("logger");},error(){this.calls++;if(mode==="throw")throw new Error("logger");}};
    const result=await runOutboxDispatchWorker({store:db,registry:uniqueRegistry([h]),config,logger});
    expect(h.handle).toHaveBeenCalledTimes(2);expect(result).toMatchObject({leaseLost:1,processed:1});expect(logger.calls).toBe(1);
  });
  it("a throwing queue-stat logger still returns the worker result and finish observation",async()=>{
    const observe=vi.fn();const result=await runOutboxDispatchWorker({store:store([]),registry:uniqueRegistry([processed()]),config,diagnostics:{queueStats:async()=>{throw new Error("stats");}},logger:{warn(){throw new Error("log");},error(){throw new Error("log");}},observe});
    expect(result.ok).toBe(true);expect(observe).toHaveBeenCalledWith({event:"finished",count:0});
  });

  it("isolates snooze to the snoozed event type and affected aggregates when snoozeScope is event_type", async () => {
    const batch1 = [
      syntheticOutboxRow({ id: "e-1", aggregate_id: "agg-a", event_type: "example.slow", created_at: "1999-01-01T00:00:01Z" }),
      syntheticOutboxRow({ id: "e-2", aggregate_id: "agg-a", event_type: "example.fast", created_at: "1999-01-01T00:00:02Z" }),
      syntheticOutboxRow({ id: "e-3", aggregate_id: "agg-b", event_type: "example.fast", created_at: "1999-01-01T00:00:03Z" }),
      syntheticOutboxRow({ id: "e-4", aggregate_id: "agg-c", event_type: "example.slow", created_at: "1999-01-01T00:00:04Z" }),
      syntheticOutboxRow({ id: "e-5", aggregate_id: "agg-c", event_type: "example.fast", created_at: "1999-01-01T00:00:05Z" }),
    ];
    const batch2 = [
      syntheticOutboxRow({ id: "e-6", aggregate_id: "agg-d", event_type: "example.fast", created_at: "1999-01-01T00:00:06Z" }),
    ];
    const db = store([batch1, batch2]);
    db.markFailed.mockResolvedValueOnce({ status: "snoozed" } as never);
    const slow = { ...processed("example.slow"), handle: vi.fn(async () => ({ kind: "snooze" as const, reason: "provider_rate_limit" })) };
    const fast = processed("example.fast");

    const r = await runOutboxDispatchWorker({
      store: db,
      registry: uniqueRegistry([slow, fast]),
      knownEventTypes: ["example.slow", "example.fast", "example.external"],
      config: { ...config, batchSize: 5, snoozeScope: "event_type" },
    });

    // e-1 snoozes; e-2 (same agg-a), e-4 (same event_type), and e-5 (transitively same agg-c as e-4) are released;
    // e-3 (independent agg-b) and batch2's e-6 (independent agg-d) are processed cleanly!
    expect(r).toMatchObject({ ok: true, snoozed: 1, released: 3, processed: 2, batches: 2 });
    expect(r.reason).toBeUndefined();
    expect(slow.handle).toHaveBeenCalledTimes(1);
    expect(fast.handle).toHaveBeenCalledTimes(2);
    expect(db.releaseUnprocessed).toHaveBeenCalledWith(
      [
        { eventId: "e-2", claimToken: "synthetic-token" },
        { eventId: "e-4", claimToken: "synthetic-token" },
        { eventId: "e-5", claimToken: "synthetic-token" },
      ],
      300,
    );
    // Second claimBatch omits example.slow from BOTH eventTypes and knownEventTypes so aggregate ordering holds
    expect(db.claimBatch).toHaveBeenNthCalledWith(2, {
      eventTypes: ["example.fast"],
      knownEventTypes: ["example.fast", "example.external"],
      batchSize: 5,
      visibilitySeconds: 300,
      maxAttempts: 8,
    });
  });

  it("circuit-breaks with provider_outage under snoozeScope event_type once every registered type snoozes", async () => {
    const db = store([[
      syntheticOutboxRow({ id: "e-1", aggregate_id: "agg-a", event_type: "example.one", created_at: "1999-01-01T00:00:01Z" }),
      syntheticOutboxRow({ id: "e-2", aggregate_id: "agg-b", event_type: "example.two", created_at: "1999-01-01T00:00:02Z" }),
      syntheticOutboxRow({ id: "e-3", aggregate_id: "agg-c", event_type: "example.two", created_at: "1999-01-01T00:00:03Z" }),
    ]]);
    db.markFailed.mockResolvedValue({ status: "snoozed" } as never);
    const one = { ...processed("example.one"), handle: vi.fn(async () => ({ kind: "snooze" as const, reason: "down_1" })) };
    const two = { ...processed("example.two"), handle: vi.fn(async () => ({ kind: "snooze" as const, reason: "down_2" })) };

    const r = await runOutboxDispatchWorker({
      store: db,
      registry: uniqueRegistry([one, two]),
      config: { ...config, snoozeScope: "event_type" },
    });
    expect(r).toMatchObject({ ok: true, snoozed: 2, released: 1, processed: 0, reason: "provider_outage" });
    expect(db.releaseUnprocessed).toHaveBeenCalledWith([{ eventId: "e-3", claimToken: "synthetic-token" }], 300);
  });

  it("validates snoozeScope in validateScheduledConfig", () => {
    expect(() => validateScheduledConfig({ ...config, snoozeScope: "all" }, 60, [100])).not.toThrow();
    expect(() => validateScheduledConfig({ ...config, snoozeScope: "event_type" }, 60, [100])).not.toThrow();
    expect(() => validateScheduledConfig({ ...config, snoozeScope: "invalid" as never }, 60, [100])).toThrow(/snoozeScope/);
  });

  it("preserves aggregate ordering and soft-budget drain stop when tail-gated rows meet snoozeScope event_type", async () => {
    const batch1 = [
      syntheticOutboxRow({ id: "e-1", aggregate_id: "agg-x", event_type: "example.heavy", created_at: "1999-01-01T00:00:01Z" }),
      syntheticOutboxRow({ id: "e-2", aggregate_id: "agg-x", event_type: "example.light", created_at: "1999-01-01T00:00:02Z" }),
      syntheticOutboxRow({ id: "e-3", aggregate_id: "agg-y", event_type: "example.light", created_at: "1999-01-01T00:00:03Z" }),
    ];
    const db = store([batch1, [syntheticOutboxRow({ id: "e-4", aggregate_id: "agg-z", event_type: "example.heavy" })]]);
    db.markFailed.mockResolvedValue({ status: "snoozed" } as never);
    const heavy = processed("example.heavy", 15_000);
    const light = { ...processed("example.light", 500), handle: vi.fn(async () => ({ kind: "snooze" as const, reason: "down" })) };

    const r = await runOutboxDispatchWorker({
      store: db,
      registry: uniqueRegistry([heavy, light]),
      config: { ...config, batchSize: 3, softBudgetMs: 5_000, snoozeScope: "event_type" },
      clock: { now: () => 1_000 },
    });

    // e-1 (heavy) exceeds soft budget -> tail-gated; e-2 (same agg-x) must NOT overtake e-1;
    // e-3 (independent agg-y) runs and snoozes, releasing e-2 (same snoozed type) with snoozeSeconds,
    // while keeping earlier healthy e-1 for delay-0 release and stopping before a second claimBatch.
    expect(heavy.handle).not.toHaveBeenCalled();
    expect(light.handle).toHaveBeenCalledTimes(1);
    expect(db.claimBatch).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ ok: true, snoozed: 1, released: 2, processed: 0, batches: 1 });
    expect(db.releaseUnprocessed).toHaveBeenNthCalledWith(1, [{ eventId: "e-2", claimToken: "synthetic-token" }], 300);
    expect(db.releaseUnprocessed).toHaveBeenNthCalledWith(2, [{ eventId: "e-1", claimToken: "synthetic-token" }], 0);
  });

  it("keeps knownEventTypes undefined across batches when omitted under snoozeScope event_type", async () => {
    const db = store([
      [syntheticOutboxRow({ id: "e-1", aggregate_id: "agg-a", event_type: "example.one" })],
      [syntheticOutboxRow({ id: "e-2", aggregate_id: "agg-b", event_type: "example.two" })],
    ]);
    db.markFailed.mockResolvedValue({ status: "snoozed" } as never);
    const one = { ...processed("example.one"), handle: vi.fn(async () => ({ kind: "snooze" as const, reason: "down" })) };
    const two = processed("example.two");

    const r = await runOutboxDispatchWorker({
      store: db,
      registry: uniqueRegistry([one, two]),
      config: { ...config, batchSize: 1, snoozeScope: "event_type" },
    });
    expect(r).toMatchObject({ ok: true, snoozed: 1, processed: 1, batches: 2 });
    expect(db.claimBatch).toHaveBeenNthCalledWith(2, {
      eventTypes: ["example.two"],
      knownEventTypes: undefined,
      batchSize: 1,
      visibilitySeconds: 300,
      maxAttempts: 8,
    });
  });

});

describe("runImmediateAggregateDrain", () => {
  const aggregateStore = (batches: ReturnType<typeof syntheticOutboxRow>[][] = [[syntheticOutboxRow()]]) => {
    const base = store(batches);
    return {
      ...base,
      claimAggregateBatch: vi.fn(async () => batches.shift() ?? []),
    } satisfies AggregateOutboxStore & { claimAggregateBatch: ReturnType<typeof vi.fn> };
  };

  it("refuses blank aggregateType or aggregateId before touching the store and preserves surrounding whitespace verbatim", async () => {
    const db = aggregateStore([]);
    const registry = uniqueRegistry([processed()]);
    await expect(runImmediateAggregateDrain({ store: db, registry, aggregateType: "   ", aggregateId: "agg-1", config }))
      .rejects.toThrow("outbox_immediate_aggregate_scope_required");
    await expect(runImmediateAggregateDrain({ store: db, registry, aggregateType: "order", aggregateId: "", config }))
      .rejects.toThrow("outbox_immediate_aggregate_scope_required");
    expect(db.claimAggregateBatch).not.toHaveBeenCalled();

    await runImmediateAggregateDrain({ store: db, registry, aggregateType: " order ", aggregateId: "agg-1", config });
    expect(db.claimAggregateBatch).toHaveBeenCalledWith(expect.objectContaining({
      aggregateType: " order ",
      aggregateId: "agg-1",
    }));
  });

  it("uses atomic admitAndClaimAggregateBatch when bound, stops on refusal, and reports accurate admissionChecks count", async () => {
    const refusedStore: AggregateOutboxStore & { admitAndClaimAggregateBatch: ReturnType<typeof vi.fn> } = {
      ...store([]),
      claimAggregateBatch: vi.fn(async () => []),
      admitAndClaimAggregateBatch: vi.fn(async () => ({ kind: "refused" as const, reason: "job_paused" })),
    };
    const skippedRes = await runImmediateAggregateDrain({
      store: refusedStore,
      registry: uniqueRegistry([processed()]),
      aggregateType: "example",
      aggregateId: "agg-skip",
      config,
    });
    expect(refusedStore.claimAggregateBatch).not.toHaveBeenCalled();
    expect(skippedRes).toMatchObject({
      ok: true,
      skipped: true,
      reason: "job_paused",
      batches: 0,
      claimed: 0,
      processed: 0,
      admissionChecked: true,
      admissionChecks: 1,
      admissionReason: "job_paused",
    });

    // Empty registry or exhausted budget never runs an admission check: admissionChecked stays false.
    const neverCalledAdmit = vi.fn(async () => ({ kind: "empty" as const }));
    const noopStore: AggregateOutboxStore = {
      ...store([]),
      claimAggregateBatch: vi.fn(async () => []),
      admitAndClaimAggregateBatch: neverCalledAdmit,
    };
    const emptyRegRes = await runImmediateAggregateDrain({
      store: noopStore,
      registry: new Map(),
      aggregateType: "example",
      aggregateId: "agg-empty-reg",
      config,
    });
    expect(emptyRegRes).toMatchObject({ ok: true, skipped: true, reason: "outbox_registry_empty", admissionChecked: false, admissionChecks: 0 });
    const zeroBudgetRes = await runImmediateAggregateDrain({
      store: noopStore,
      registry: uniqueRegistry([processed()]),
      aggregateType: "example",
      aggregateId: "agg-zero-budget",
      config: { ...config, softBudgetMs: 0 },
    });
    expect(zeroBudgetRes).toMatchObject({ ok: true, skipped: false, batches: 0, admissionChecked: false, admissionChecks: 0 });
    expect(neverCalledAdmit).not.toHaveBeenCalled();

    const batch1 = [
      syntheticOutboxRow({ id: "e-1", created_at: "1999-01-01T00:00:01.000001Z" }),
      syntheticOutboxRow({ id: "e-2", created_at: "1999-01-01T00:00:02.000001Z" }),
      syntheticOutboxRow({ id: "e-3", created_at: "1999-01-01T00:00:03.000001Z" }),
    ];
    let calls = 0;
    const acked: string[] = [];
    const atomicDb: AggregateOutboxStore & { admitAndClaimAggregateBatch: ReturnType<typeof vi.fn> } = {
      claimAggregateBatch: vi.fn(async () => []),
      markProcessed: vi.fn(async (input) => { acked.push(input.eventId); return { applied: true }; }),
      markFailed: vi.fn(async () => ({ status: "failed" as const })),
      releaseUnprocessed: vi.fn(async () => 0),
      admitAndClaimAggregateBatch: vi.fn(async () => {
        calls += 1;
        return calls === 1 ? { kind: "claimed" as const, rows: batch1 } : { kind: "refused" as const, reason: "job_paused" };
      }),
    };
    const handler = processed();
    const res = await runImmediateAggregateDrain({
      store: atomicDb,
      registry: uniqueRegistry([handler]),
      aggregateType: "example",
      aggregateId: "agg-a",
      config,
      knownEventTypes: ["example.created", "example.other"],
    });
    expect(calls).toBe(2);
    expect(atomicDb.admitAndClaimAggregateBatch).toHaveBeenCalledWith({
      aggregateType: "example",
      aggregateId: "agg-a",
      eventTypes: ["example.created"],
      knownEventTypes: ["example.created", "example.other"],
      batchSize: 3,
      visibilitySeconds: 300,
      maxAttempts: 8,
    });
    expect(acked).toEqual(["e-1", "e-2", "e-3"]);
    expect(res).toMatchObject({
      ok: true,
      skipped: false,
      reason: "job_paused",
      batches: 1,
      claimed: 3,
      processed: 3,
      admissionChecked: true,
      admissionChecks: 2,
      admissionReason: "job_paused",
    });
  });

  it("reports admissionChecked false when unguarded and deduplicates per-effect across composeHandlers retries", async () => {
    const receipts = new Set<string>();
    let emailCalls = 0;
    let crmCalls = 0;
    let failCrmOnce = true;

    const emailHandler: OutboxHandler = {
      eventType: "example.created",
      timeoutMs: 100,
      async handle(row) {
        const key = `${row.id}:email`;
        if (!receipts.has(key)) {
          receipts.add(key);
          emailCalls += 1;
        }
        return { kind: "processed", detail: { channel: "email" } };
      },
    };
    const crmHandler: OutboxHandler = {
      eventType: "example.created",
      timeoutMs: 100,
      async handle(row) {
        const key = `${row.id}:crm`;
        if (failCrmOnce) {
          failCrmOnce = false;
          return { kind: "retry", reason: "crm_temporary_timeout" };
        }
        if (!receipts.has(key)) {
          receipts.add(key);
          crmCalls += 1;
        }
        return { kind: "processed", detail: { channel: "crm" } };
      },
    };

    const composed = composeHandlers(emailHandler, crmHandler);
    const registry = uniqueRegistry([composed]);
    const row = syntheticOutboxRow({ id: "evt-composed-1" });

    const attempt1Db = aggregateStore([[row]]);
    const first = await runImmediateAggregateDrain({
      store: attempt1Db,
      registry,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      config,
    });
    expect(first).toMatchObject({ ok: true, retried: 1, processed: 0, admissionChecked: false, admissionChecks: 0 });
    expect(first.admissionReason).toBeUndefined();
    expect(emailCalls).toBe(1);
    expect(crmCalls).toBe(0);

    const attempt2Db = aggregateStore([[row]]);
    const second = await runImmediateAggregateDrain({
      store: attempt2Db,
      registry,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      config,
    });
    expect(second).toMatchObject({ ok: true, retried: 0, processed: 1, admissionChecked: false, admissionChecks: 0 });
    expect(emailCalls).toBe(1);
    expect(crmCalls).toBe(1);
  });

  it("drains sequential aggregate chains across underfull batches when progress occurs, and stops on retry", async () => {
    const seqDb = aggregateStore([
      [syntheticOutboxRow({ id: "seq-1", created_at: "1999-01-01T00:00:01.000001Z" })],
      [syntheticOutboxRow({ id: "seq-2", created_at: "1999-01-01T00:00:02.000001Z" })],
    ]);
    const seqRes = await runImmediateAggregateDrain({
      store: seqDb,
      registry: uniqueRegistry([processed()]),
      aggregateType: "example",
      aggregateId: "agg-seq",
      config: { ...config, batchSize: 5 },
    });
    expect(seqDb.claimAggregateBatch).toHaveBeenCalledTimes(3);
    expect(seqRes).toMatchObject({ ok: true, batches: 2, claimed: 2, processed: 2, skipped: false });

    const retryDb = aggregateStore([[syntheticOutboxRow({ id: "retry-1" })]]);
    const retryHandler: OutboxHandler = {
      eventType: "example.created",
      timeoutMs: 10,
      handle: vi.fn(async () => ({ kind: "retry" as const, reason: "transient_error" })),
    };
    const retryRes = await runImmediateAggregateDrain({
      store: retryDb,
      registry: uniqueRegistry([retryHandler]),
      aggregateType: "example",
      aggregateId: "agg-retry",
      config: { ...config, batchSize: 5 },
    });
    expect(retryDb.claimAggregateBatch).toHaveBeenCalledTimes(1);
    expect(retryRes).toMatchObject({ ok: true, batches: 1, claimed: 1, processed: 0, retried: 1 });
  });

  it("preserves `this` on admitAndClaimAggregateBatch and keeps draining after terminal discard in an underfull batch", async () => {
    class ClassAggregateStore implements AggregateOutboxStore {
      private readonly batches: ReturnType<typeof syntheticOutboxRow>[][];
      private readonly tag = "bound-store";
      readonly boundTags: string[] = [];

      constructor(batches: ReturnType<typeof syntheticOutboxRow>[][]) {
        this.batches = batches;
      }

      async claimAggregateBatch(): Promise<ReturnType<typeof syntheticOutboxRow>[]> {
        return [];
      }

      async admitAndClaimAggregateBatch() {
        this.boundTags.push(this.tag);
        const rows = this.batches.shift() ?? [];
        return rows.length === 0 ? { kind: "empty" as const } : { kind: "claimed" as const, rows };
      }

      async markProcessed(): Promise<{ applied: boolean }> {
        return { applied: true };
      }

      async markFailed(): Promise<{ status: "discarded" }> {
        return { status: "discarded" };
      }

      async releaseUnprocessed(): Promise<number> {
        return 0;
      }
    }

    const row1 = syntheticOutboxRow({ id: "disc-1", created_at: "1999-01-01T00:00:01.000001Z" });
    const row2 = syntheticOutboxRow({ id: "ok-2", created_at: "1999-01-01T00:00:02.000001Z" });
    const classStore = new ClassAggregateStore([[row1], [row2]]);

    const handler: OutboxHandler = {
      eventType: "example.created",
      timeoutMs: 10,
      handle: vi.fn(async (row) =>
        row.id === "disc-1"
          ? { kind: "discard" as const, reason: "bad_payload" }
          : { kind: "processed" as const },
      ),
    };

    const res = await runImmediateAggregateDrain({
      store: classStore,
      registry: uniqueRegistry([handler]),
      aggregateType: "example",
      aggregateId: "agg-discard",
      config: { ...config, batchSize: 5 },
    });

    expect(classStore.boundTags).toEqual(["bound-store", "bound-store", "bound-store"]);
    expect(res).toMatchObject({
      ok: true,
      batches: 2,
      claimed: 2,
      discarded: 1,
      processed: 1,
      skipped: false,
      admissionChecked: true,
      admissionChecks: 3,
    });
  });
});
