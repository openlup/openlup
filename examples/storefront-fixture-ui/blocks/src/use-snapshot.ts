import { useSyncExternalStore } from 'react';
import type { Checkout } from './bindings';

export function usePurchaseContinuation(controller: Checkout['controller']) {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}
