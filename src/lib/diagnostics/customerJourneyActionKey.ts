import { tryCreateClientOpaqueId } from "@/lib/clientOpaqueId";

export function createCustomerJourneyActionKey(): string | undefined {
  return tryCreateClientOpaqueId();
}
