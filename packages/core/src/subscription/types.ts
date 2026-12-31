export { MAX_CADENCE_DAYS } from "./limits/index.js";

export {
  SUBSCRIPTION_STATUSES,
  SUBSCRIPTION_RECORD_STATUSES,
  SUBSCRIPTION_CYCLE_STATUSES,
  type SubscriptionStatus,
  type SubscriptionRecordStatus,
  type SubscriptionCycleStatus,
} from "../commerce-status/index.js";

/** @beta */
export const SUBSCRIPTION_ENGINE_EVENT_TYPES = [
  "subscription.created",
  "subscription.template_updated",
  "subscription.edit_window_opened",
  "subscription.next_cycle_at_updated",
  "subscription.cycle_planned",
  "subscription.payment_requested",
  "subscription.payment_failed",
  "subscription.retry_scheduled",
  "subscription.payment_recovered",
  "subscription.cycle_paid",
  "subscription.cycle_skipped",
  "subscription.cycle_cancelled",
  "subscription.paused",
  "subscription.resumed",
  "subscription.cancelled",
  "subscription.completed",
] as const;
/** @beta */
export type SubscriptionEngineEventType = (typeof SUBSCRIPTION_ENGINE_EVENT_TYPES)[number];

/** @beta */
export interface SubscriptionLineSnapshot {
  variant_id: string;
  qty: number;
  sort_order: number;
  is_addon: boolean;
}

/** @beta */
export interface SubscriptionTemplateSnapshot {
  cadence_days: number;
  size_constraint: Record<string, unknown> | null;
  currency: string;
  region_code: string;
  edit_window_hours?: number | null;
  lines: SubscriptionLineSnapshot[];
}

/** @beta */
export interface SubscriptionEngineEvent {
  event_id: string;
  event_type: SubscriptionEngineEventType;
  subscription_id: string;
  cycle_number?: number;
  template?: SubscriptionTemplateSnapshot;
  next_cycle_at?: string;
  payment_payload?: {
    payment_id?: string;
    amount_minor: number;
    currency: string;
    order_lines: Array<{
      variant_id: string;
      qty: number;
      unit_price_minor: number;
    }>;
  };
  raw_payload: Record<string, unknown>;
}

/** @beta */
export interface CreateSubscriptionInput {
  template: SubscriptionTemplateSnapshot;
  client_ref: string;
  payment_method_ref: string;
}
