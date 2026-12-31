import { tryCreateClientOpaqueId } from "@/lib/clientOpaqueId";
import type { TFunction } from 'i18next';
import { toast } from 'sonner';

/** Generic "could not save" toast; the fallback whenever no specific reason is known. */
export const SUBSCRIPTION_ACTION_FALLBACK_TOAST_KEY = 'account:dashboard.saveFailed';

export function subscriptionActionKey(scope: string, t: TFunction): string | undefined {
  const key = tryCreateClientOpaqueId();
  if (key !== undefined) return `${scope}_${key}`;
  toast.error(t(SUBSCRIPTION_ACTION_FALLBACK_TOAST_KEY));
}
