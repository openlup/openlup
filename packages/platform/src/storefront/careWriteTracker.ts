/** @experimental */
export interface CareWritePendingEntry<Op extends string = string, Input = unknown> {
  readonly op: Op;
  readonly input: Input;
  readonly key: string;
  readonly running: boolean;
}

/** @experimental */
export type CareWriteSubmitResult<Result> =
  | { readonly ok: false; readonly busy: true }
  | { readonly ok: false; readonly busy: false; readonly result: Result }
  | { readonly ok: true; readonly uncertain: boolean; readonly key: string; readonly result: Result };

/** @experimental */
export interface CareWriteTrackerOptions<Op extends string, Input, Result> {
  readonly send: (op: Op, input: Input, key: string) => Promise<Result>;
  readonly makeKey: () => string | undefined;
  readonly isUncertain?: (result: Result) => boolean;
  readonly unavailableResult: () => Result;
  readonly subjectOf?: (input: Input) => string | undefined;
  readonly onChange?: () => void;
}

/**
 * In-flight write lock and idempotent retry tracker for customer care mutations.
 *
 * @experimental
 */
export function createCareWriteTracker<Op extends string = string, Input = unknown, Result = unknown>(
  options: CareWriteTrackerOptions<Op, Input, Result>,
) {
  const pending = new Map<string, { mapKey: string; op: Op; input: Input; key: string; running: boolean }>();
  const keyOf = (op: Op, subjectRef?: unknown) =>
    typeof subjectRef === "string" && subjectRef ? `${op}:${subjectRef}` : op;

  const execute = async (entry: { mapKey: string; op: Op; input: Input; key: string; running: boolean }): Promise<CareWriteSubmitResult<Result>> => {
    if (entry.running) return { ok: false, busy: true };
    entry.running = true;
    options.onChange?.();
    const result = await options.send(entry.op, entry.input, entry.key);
    entry.running = false;
    const uncertain = options.isUncertain?.(result) ?? false;
    if (!uncertain) pending.delete(entry.mapKey);
    options.onChange?.();
    return { ok: true, uncertain, key: entry.key, result };
  };

  return {
    pending(): readonly CareWritePendingEntry<Op, Input>[] {
      return [...pending.values()].map(({ op, key, running, input }) => ({ op, key, running, input }));
    },
    has(op: Op, subjectRef?: string): boolean {
      return subjectRef ? pending.has(keyOf(op, subjectRef)) : [...pending.values()].some(entry => entry.op === op);
    },
    async submit(op: Op, input: Input): Promise<CareWriteSubmitResult<Result>> {
      const subject = options.subjectOf
        ? options.subjectOf(input)
        : (input && typeof input === "object" && "subscriptionRef" in input
          ? (input as { subscriptionRef?: unknown }).subscriptionRef
          : undefined);
      const mapKey = keyOf(op, subject);
      if (pending.has(mapKey)) return { ok: false, busy: true };
      const key = options.makeKey();
      if (!key) return { ok: false, busy: false, result: options.unavailableResult() };
      const entry = { mapKey, op, input, key, running: false };
      pending.set(mapKey, entry);
      return execute(entry);
    },
    retry(op: Op, subjectRef?: string): Promise<CareWriteSubmitResult<Result>> | undefined {
      const entry = subjectRef ? pending.get(keyOf(op, subjectRef)) : [...pending.values()].find(item => item.op === op);
      return entry ? execute(entry) : undefined;
    },
  };
}
