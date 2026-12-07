export type CarrierTrackingStatus =
  | "pre_transit"
  | "in_transit"
  | "out_for_delivery"
  | "delivered"
  | "available_for_pickup"
  | "delivery_attempted"
  | "exception"
  | "return_to_sender"
  | "expired"
  | "unknown";

export interface CarrierTrackingCheckpoint {
  readonly occurredAtIso: string;
  readonly status: CarrierTrackingStatus;
  readonly message: string;
  readonly city?: string;
  readonly subdivision?: string;
  readonly postalCode?: string;
  readonly countryCode?: string;
  readonly rawStatusCode?: string;
}

export interface CarrierTrackingSnapshot {
  readonly trackingNumber: string;
  readonly carrierCode: string;
  readonly status: CarrierTrackingStatus;
  readonly deliveredAtIso?: string;
  readonly estimatedDeliveryAtIso?: string;
  readonly checkpoints: readonly CarrierTrackingCheckpoint[];
  readonly providerTrackingId?: string;
}

export interface CarrierTrackingRegisterRequest {
  readonly trackingNumber: string;
  readonly carrierCode?: string;
  readonly orderRef?: string;
  readonly destinationCountryCode?: string;
  readonly destinationPostalCode?: string;
  readonly idempotencyKey?: string;
  readonly signal?: AbortSignal;
}

export interface CarrierTrackingLookupRequest {
  readonly trackingNumber: string;
  readonly carrierCode?: string;
  readonly providerTrackingId?: string;
  readonly signal?: AbortSignal;
}

export type CarrierTrackingFailureReason =
  | "not_found"
  | "invalid_tracking_number"
  | "rate_limited"
  | "provider_rejected"
  | "configuration_error";

export type CarrierTrackingResult =
  | {
      readonly ok: true;
      readonly snapshot: CarrierTrackingSnapshot;
    }
  | {
      readonly ok: false;
      readonly reason: CarrierTrackingFailureReason;
      readonly retryable: boolean;
      readonly message: string;
    };

export interface CarrierTrackingCapabilities {
  readonly registerTracking: boolean;
  readonly lookupTracking: boolean;
  readonly webhookNormalization: boolean;
}

export interface CarrierTrackingPort {
  readonly providerKind: string;
  readonly capabilities: CarrierTrackingCapabilities;
  lookupTracking(request: CarrierTrackingLookupRequest): Promise<CarrierTrackingResult>;
  registerTracking?(request: CarrierTrackingRegisterRequest): Promise<CarrierTrackingResult>;
}
