import { useEffect, useLayoutEffect, useState, useSyncExternalStore, type RefObject } from 'react';
import type { CheckoutFlow, ReviewSnapshot } from '@starter/shared/checkout-flow';

/** One flow per mounted surface: it begins after the first render and is disposed when the surface unmounts. */
export function useCheckoutFlow(create: () => CheckoutFlow) {
  const [flow] = useState(create);
  useEffect(() => {
    flow.begin();
    return () => flow.dispose();
  }, [flow]);
  const snapshot = useSyncExternalStore(flow.subscribe, flow.getSnapshot, flow.getSnapshot);
  return [flow, snapshot] as const;
}

/** Synchronize consent clearing and review presentation acknowledgement with the rendered review revision. */
export function usePresentedReview(flow: CheckoutFlow, review: ReviewSnapshot, consent: RefObject<HTMLInputElement | null>) {
  useLayoutEffect(() => {
    if (consent.current) consent.current.checked = false;
  }, [consent, review.clears]);
  useLayoutEffect(() => {
    if (review.kind === 'ready') flow.markReviewPresented(review.revision);
  }, [flow, review.kind, review.render, review.revision]);
}
