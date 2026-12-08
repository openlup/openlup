export type HelpdeskTicketStatus = "open" | "pending" | "solved" | "closed";

export type HelpdeskTicketPriority = "low" | "normal" | "high" | "urgent";

export type HelpdeskTicketChannel = "email" | "web" | "chat" | "api";

export type HelpdeskRefusalReason =
  | "invalid_request"
  | "not_found"
  | "rate_limited"
  | "provider_unavailable"
  | "provider_rejected"
  | "unsupported"
  | "configuration_error";

export interface HelpdeskPortCapabilities {
  readonly providerKind: string;
  readonly supportsTicketCreate: boolean;
  readonly supportsTicketReply: boolean;
  readonly supportsCustomerContextSync: boolean;
  readonly supportsOrderTimelineLink: boolean;
  readonly supportsWebhookVerification: boolean;
}

export interface CreateHelpdeskTicketRequest {
  readonly idempotencyKey: string;
  readonly subject: string;
  readonly body: string;
  readonly customerEmail: string;
  readonly customerName?: string;
  readonly orderRef?: string;
  readonly subscriptionRef?: string;
  readonly tags?: readonly string[];
  readonly priority?: HelpdeskTicketPriority;
  readonly channel?: HelpdeskTicketChannel;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export type CreateHelpdeskTicketResult =
  | {
      readonly outcome: "created";
      readonly ticketReference: string;
      readonly status: HelpdeskTicketStatus;
      readonly ticketUrl?: string;
      readonly retryable: false;
    }
  | {
      readonly outcome: "refused";
      readonly reason: HelpdeskRefusalReason;
      readonly retryable: boolean;
      readonly message: string;
    };

export interface GetHelpdeskTicketRequest {
  readonly ticketReference: string;
  readonly signal?: AbortSignal;
}

export interface HelpdeskTicketSnapshot {
  readonly ticketReference: string;
  readonly subject: string;
  readonly status: HelpdeskTicketStatus;
  readonly priority?: HelpdeskTicketPriority;
  readonly customerEmail: string;
  readonly orderRef?: string;
  readonly subscriptionRef?: string;
  readonly tags?: readonly string[];
  readonly ticketUrl?: string;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export type GetHelpdeskTicketResult =
  | {
      readonly outcome: "found";
      readonly ticket: HelpdeskTicketSnapshot;
      readonly retryable: false;
    }
  | {
      readonly outcome: "not_found";
      readonly retryable: false;
      readonly message: string;
    }
  | {
      readonly outcome: "refused";
      readonly reason: HelpdeskRefusalReason;
      readonly retryable: boolean;
      readonly message: string;
    };

export interface SyncHelpdeskCustomerContextRequest {
  readonly idempotencyKey: string;
  readonly customerEmail: string;
  readonly customerRef?: string;
  readonly displayName?: string;
  readonly locale?: string;
  readonly countryCode?: string;
  readonly activeSubscriptionCount?: number;
  readonly totalOrderCount?: number;
  readonly recentOrderRefs?: readonly string[];
  readonly tags?: readonly string[];
  readonly signal?: AbortSignal;
}

export type SyncHelpdeskCustomerContextResult =
  | {
      readonly outcome: "synced";
      readonly externalCustomerReference: string;
      readonly retryable: false;
    }
  | {
      readonly outcome: "refused";
      readonly reason: HelpdeskRefusalReason;
      readonly retryable: boolean;
      readonly message: string;
    };

export interface HelpdeskPort {
  capabilities(): HelpdeskPortCapabilities;
  createTicket(request: CreateHelpdeskTicketRequest): Promise<CreateHelpdeskTicketResult>;
  getTicket(request: GetHelpdeskTicketRequest): Promise<GetHelpdeskTicketResult>;
  syncCustomerContext?(request: SyncHelpdeskCustomerContextRequest): Promise<SyncHelpdeskCustomerContextResult>;
}
