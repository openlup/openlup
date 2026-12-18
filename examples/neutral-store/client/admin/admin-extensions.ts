import type { ReactNode } from 'react';
import type { StoreConfig } from '../../shared/config.ts';
import type { Locale } from '../../shared/locales.ts';

export interface StoreAdminActionDescriptor {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly operation: string;
  readonly scope: 'global' | 'order' | 'customer';
  readonly confirmText?: string;
}

export interface AdminWorkspaceTabExtension {
  readonly id: string;
  readonly label: string;
  readonly render: (context: { locale: Locale; config: StoreConfig }) => ReactNode;
}

export interface AdminWorkspaceExtensions {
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
