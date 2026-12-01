import { createClientOpaqueId } from "@/lib/clientOpaqueId";

export function createCustomerJourneyActionKey(): string {
  return createClientOpaqueId();
}
