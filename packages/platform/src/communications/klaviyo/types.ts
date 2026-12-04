import type {
  ConsentPushPort,
  ConsentPushRequest,
  ConsentPushResult,
  MarketingSyncProvider,
  ProfileProjection,
  SyncAudience,
  SyncBinding,
  SyncRequest,
  SyncResult,
} from "../contracts/marketingSync.js";
import type {
  MarketingAutomationClaim,
  MarketingAutomationProviderPort,
  MarketingAutomationScope,
} from "../contracts/marketingAutomation.js";
import type { NewsletterSyncProviderPort } from "../contracts/newsletter.js";
import type {
  EcommerceEvent,
  EcommerceEventExportRequest,
  EcommerceEventsPort,
} from "../contracts/ecommerceEvents.js";

export const REVISION = "2026-07-15";
export const ORIGIN = "https://a.klaviyo.com";
// settings-candidate: excluded (transport limit on the provider's HTTP retry delay)
export const MAX_RETRY_AFTER_SECONDS = 86_400;

export type QuarantineCause = { kind: "grants"; grants: Map<string, string> } | { kind: "non-grant" };

export type AdapterRequest = SyncRequest | ConsentPushRequest;
export type AdapterResult = SyncResult | ConsentPushResult;
export type AdapterOperation = AdapterRequest["operation"];
export type AdapterFailure = Extract<AdapterResult, { kind: "refused" | "retryable" | "unknown" }>;
export type AdapterReason = Extract<AdapterFailure, { kind: "refused" }>["reason"];

export type Subject = {
  binding: SyncBinding;
  subjectReference: string;
  generation: number;
  erased: boolean;
  id?: string;
  email: string;
  externalReference: string;
  ownedFields: readonly (keyof ProfileProjection["fields"])[];
  ownedProperties: readonly string[];
};

export type LocalEvidence = {
  binding: SyncBinding;
  subjectReference: string;
  audience: SyncAudience;
  purpose: string;
  action: "profile" | "grant" | "withdraw" | "erase";
  current: boolean;
  projection?: ProfileProjection;
  caseReference?: string;
  authorityReference?: string;
  allPurposes?: boolean;
};

export type Authorization = {
  binding: SyncBinding;
  subjectReference: string;
  audience: SyncAudience;
  operation: AdapterOperation;
  expiresAtMs: number;
};

export type Verification = {
  binding: SyncBinding;
  audience: SyncAudience;
  evidenceReference: string;
  revision: string;
  operations: readonly Exclude<AdapterOperation, "erasure.read">[];
  scopes: readonly string[];
  noTrigger: { profile: boolean; accountWideGrant: boolean; doi: boolean };
  safeCreate: boolean;
  safeListRemoval: boolean;
  suppressionSafeAtEffect: boolean;
  negativeSourcesComplete: boolean;
  listMappings: Readonly<Record<string, SyncAudience>>;
};

export type Entry = {
  request: AdapterRequest;
  semantic: string;
  target: Subject;
  result?: AdapterResult;
  phase: "admitted" | "dispatched" | "settled";
  remoteId?: string;
  grantSettled?: boolean;
};

export type Ledger = {
  version: 1;
  coolingUntil: number;
  nextAt: number;
  slot: boolean;
  quarantined: boolean;
  entries: Record<string, Entry>;
  mappings: Record<string, string>;
  tombstones: string[];
  withdrawals: Record<string, { owner: string; audience: SyncAudience; earlier: string[]; resolved: boolean }>;
};

export type Storage = {
  availability: { account: string; environment: string; busy: boolean; quarantined: boolean };
  get(key: string): Promise<string | null>;
  compareAndSwap(key: string, expected: string | null, value: string): Promise<boolean>;
};

export type Configuration = {
  binding: SyncBinding;
  audience: SyncAudience;
  subjectMapper(subjectReference: string): Subject | undefined;
  resolveCredential(): { binding: SyncBinding; key: string } | undefined;
  authorizations: ReadonlyMap<string, Authorization>;
  localEvidence: ReadonlyMap<string, LocalEvidence>;
  storage: Storage;
  verification?: Verification;
  grantSettlements?: ReadonlyMap<string, {
    binding: SyncBinding;
    subjectReference: string;
    requestId: string;
    source: "provider-read";
    evidenceReference: string;
    settledAtMs: number;
  }>;
  fetch?: typeof fetch;
  now?: () => number;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  maxFeedbackItems?: number;
  timeoutMs?: number;
  rateIntervalMs?: number;
  events?: {
    liveSinceMs: number;
    authorize(request: EcommerceEventExportRequest): boolean;
    verification?: {
      binding: SyncBinding;
      revision: string;
      evidenceReference: string;
      scopes: readonly string[];
      sourceTypes: readonly EcommerceEvent["sourceType"][];
      accountEffectsVerified: boolean;
      messageOwnershipVerified: boolean;
    };
  };
  legacy?: {
    scope: MarketingAutomationScope;
    claims: ReadonlyMap<string, { claim: MarketingAutomationClaim; request: AdapterRequest }>;
  };
};

export type EventCapabilities = {
  readonly binding: SyncBinding;
  readonly state: "supported" | "unsupported" | "verification_pending";
  readonly sourceTypes: readonly EcommerceEvent["sourceType"][];
};

export type MarketingAdapter = MarketingSyncProvider & MarketingAutomationProviderPort & {
  readonly consentPush: ConsentPushPort;
  readonly newsletter: NewsletterSyncProviderPort;
  readonly events: EcommerceEventsPort & { readonly capabilities: EventCapabilities };
};
