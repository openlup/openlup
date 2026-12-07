export interface AddressValidationInput {
  readonly line1: string;
  readonly line2?: string;
  readonly city?: string;
  readonly subdivision?: string;
  readonly postalCode?: string;
  readonly countryCode: string;
  readonly recipientName?: string;
  readonly signal?: AbortSignal;
}

export interface ValidatedPostalAddress {
  readonly line1: string;
  readonly line2?: string;
  readonly city: string;
  readonly subdivision?: string;
  readonly postalCode: string;
  readonly postalCodeExtension?: string;
  readonly countryCode: string;
  readonly residential?: boolean | null;
}

export type AddressDeliverability =
  | "deliverable"
  | "deliverable_missing_secondary"
  | "deliverable_incorrect_secondary"
  | "undeliverable"
  | "unverified";

export type AddressValidationFailureReason =
  | "invalid_input"
  | "unsupported_country"
  | "rate_limited"
  | "provider_rejected"
  | "configuration_error";

export type AddressValidationResult =
  | {
      readonly ok: true;
      readonly deliverability: AddressDeliverability;
      readonly normalized: ValidatedPostalAddress;
      readonly dpvCodes?: readonly string[];
      readonly warnings?: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: AddressValidationFailureReason;
      readonly retryable: boolean;
      readonly message: string;
    };

export interface AddressValidationCapabilities {
  readonly supportedCountries: readonly string[] | "global";
  readonly cassCertified?: boolean;
  readonly ncoaSupported?: boolean;
  readonly residentialClassification?: boolean;
}

export interface AddressValidationPort {
  readonly providerKind: string;
  readonly capabilities: AddressValidationCapabilities;
  validateAddress(input: AddressValidationInput): Promise<AddressValidationResult>;
}
