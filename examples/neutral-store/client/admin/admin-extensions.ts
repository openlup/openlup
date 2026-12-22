import type { ReactNode } from 'react';
import type { OperationValue } from '../../shared/api.ts';
import type { StoreConfig } from '../../shared/config.ts';
import type { Locale } from '../../shared/locales.ts';

export type StoreAdminActionDescriptor = Readonly<OperationValue<'operator.workspaceMetadata'>['storeAdminActions'][number]>;

export interface AdminWorkspaceTabExtension {
  readonly id: string;
  readonly label: string;
  readonly render: (context: { locale: Locale; config: StoreConfig }) => ReactNode;
}

export type LabelReference = Readonly<{ orderId: string; shipmentId: string; labelOperationId: string }>;
export type LabelReadResult = 'retrieved' | 'stale' | 'unavailable' | 'retryable';

export interface AdminWorkspaceExtensions {
  /** Authorize and retrieve an existing label. Never issue, dispatch or print during this read. */
  readonly retrieveLabel?: (reference: LabelReference, signal: AbortSignal) => Promise<LabelReadResult>;
  readonly customTabs?: readonly AdminWorkspaceTabExtension[];
  readonly orderDetailSlot?: (context: { orderId: string; locale: Locale }) => ReactNode;
  readonly customerDetailSlot?: (context: { customerId: string; locale: Locale }) => ReactNode;
  readonly storeActionsRenderer?: (context: {
    actions: readonly StoreAdminActionDescriptor[];
    locale: Locale;
    runAction: (action: StoreAdminActionDescriptor) => Promise<void>;
  }) => ReactNode;
}

export const defaultAdminExtensions: AdminWorkspaceExtensions = {
  customTabs: [],
};
