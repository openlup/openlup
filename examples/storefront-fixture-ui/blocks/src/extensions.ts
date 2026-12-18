import type { ReactNode } from 'react';
import type { AccountOrderItem, AccountReadValue } from '@starter/shared/account-client';
import type { Locale } from '@starter/shared/locales';

export interface AccountExtensionContext {
  readonly locale: Locale;
  readonly account: AccountReadValue;
  readonly onReload: () => Promise<void>;
}

export interface AccountExtraTab {
  readonly id: string;
  readonly label: { readonly en: string; readonly pl: string };
  readonly render: (context: AccountExtensionContext) => ReactNode;
}

/** Typed extension slots so adopters customize `/account` without ejecting `_managed/` blocks. */
export interface AccountPortalExtensions {
  readonly extraTabs?: readonly AccountExtraTab[];
  readonly overviewBanners?: (context: AccountExtensionContext) => ReactNode;
  readonly subscriptionCardFooter?: (
    subscription: NonNullable<AccountReadValue['renewal']>['subscriptions'][number],
    context: AccountExtensionContext,
  ) => ReactNode;
  readonly orderDetailSections?: (
    order: AccountOrderItem | { readonly orderId: string },
    context: AccountExtensionContext,
  ) => ReactNode;
}

export const defaultAccountExtensions: AccountPortalExtensions = {};
