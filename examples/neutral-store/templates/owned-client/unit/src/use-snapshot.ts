import { useEffect, useState, useSyncExternalStore } from 'react';
import type { CheckoutFlow } from '@starter/shared/checkout-flow';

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
