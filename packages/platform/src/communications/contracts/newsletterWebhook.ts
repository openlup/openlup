import type { NewsletterMarketingPurpose, NewsletterWebhookEvent } from "./newsletter.js";
export type NormalizedNewsletterWebhookEvent<Purpose extends string = NewsletterMarketingPurpose> = NewsletterWebhookEvent<Purpose>;
export interface NewsletterWebhookProcessResult {
  provider: string;
  providerEventId: string;
  replayed?: boolean;
  status?: "processed" | "ignored";
  reason?: string;
  localState?: "granted" | "suppressed";
}
export interface NewsletterWebhookPort<Purpose extends string = NewsletterMarketingPurpose> {
  processEvent?(input: NewsletterWebhookEvent<Purpose> & {
    state: "granted" | "suppressed" | null;
    reason: string;
    processingStatus: "received" | "ignored";
    purposes: readonly Purpose[];
  }): Promise<NewsletterWebhookProcessResult>;
  recordProviderEvent(input: NewsletterWebhookEvent<Purpose> & {
    state: "unknown" | "granted" | "denied" | "suppressed" | null;
    processingStatus: "received" | "ignored";
  }): Promise<{ providerEventId: string; contactId: string | null; inserted: boolean }>;
  recordPermission(input: {
    contactId: string;
    providerKind: string;
    providerEventId: string;
    purpose: Purpose;
    state: "granted" | "suppressed";
    reason: string;
    occurredAt?: string | null;
    metadata: Record<string, unknown>;
  }): Promise<void>;
  markProviderEvent(input: {
    providerEventId: string;
    status: "processed" | "ignored" | "failed";
    metadata: Record<string, unknown>;
  }): Promise<void>;
}
