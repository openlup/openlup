import type { PurchaseContinuation } from "./purchaseContinuation.js";

/** The view reported by a mount. This union is open, and unknown views render as unavailable.
 * @experimental
 */
export type PaymentElementView = "unavailable" | "loading" | "ready" | "load_failed";

/** A customer interaction, with no authority over the purchase. This union is open.
 * @experimental
 */
export type PaymentElementResult =
  | { kind: "submitted" }
  | { kind: "cancelled" }
  | { kind: "failed"; code: string };

/** Releases the mount and resources owned by the binding.
 * @experimental
 */
export interface PaymentElementHandle {
  unmount(): void;
}

/** Mounts one provider element. The handoff payload stays in memory and must not enter storage or diagnostics.
 * @experimental
 */
export interface PaymentElementBinding {
  mount(input: {
    container: HTMLElement;
    payload: string;
    onView(view: PaymentElementView): void;
    onResult(result: PaymentElementResult): void;
  }): PaymentElementHandle | Promise<PaymentElementHandle>;
}

/**
 * Attaches one element. Submission marks a customer return and lets the host
 * start its authoritative status read. Cancellation leaves the purchase alone.
 * Failures go to the host's classifier. Unknown results go there as `unknown`.
 *
 * A mount error reports `load_failed`. A host can unmount and attach again with
 * the same in-memory handoff. Unmount ignores later callbacks and releases any
 * handle that arrives after disposal.
 *
 * @experimental
 */
export function attachPaymentElement(
  continuation: Pick<PurchaseContinuation<unknown, unknown>, "recordReturn">,
  binding: PaymentElementBinding,
  input: {
    container: HTMLElement;
    payload: string;
    onView(view: PaymentElementView): void;
    onSubmitted(): void;
    classifyFailure(code: string): void;
  },
): PaymentElementHandle {
  let disposed = false;
  let submitted = false;
  let handle: PaymentElementHandle | undefined;
  const onView = (view: PaymentElementView) => {
    if (disposed || submitted) return;
    input.onView(view === "loading" || view === "ready" || view === "load_failed" ? view : "unavailable");
  };
  onView("loading");
  async function mount(): Promise<void> {
    let mounted: PaymentElementHandle;
    try {
      mounted = await binding.mount({
        container: input.container,
        payload: input.payload,
        onView,
        onResult(result) {
          if (disposed || submitted) return;
          if (result?.kind === "submitted") {
            submitted = true;
            continuation.recordReturn();
            input.onSubmitted();
          } else if (result?.kind !== "cancelled") {
            input.classifyFailure(result?.kind === "failed" && typeof result.code === "string" ? result.code : "unknown");
          }
        },
      });
    } catch {
      onView("load_failed");
      return;
    }
    if (disposed) mounted.unmount();
    else handle = mounted;
  }
  void mount();
  return {
    unmount() {
      if (disposed) return;
      disposed = true;
      handle?.unmount();
      handle = undefined;
    },
  };
}
