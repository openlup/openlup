import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { CustomerAccountV2Response } from '@/domains/customers/accountV2Contracts';
import { OrdersScreen } from './OrdersScreen';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

it.each([
  ['succeeded', ['paid', 'transit']],
  [null, ['transit']],
] as const)('uses real evidence at the OrdersScreen caller with payment %s', (paymentStatus, completed) => {
  const account = { subscriptions: [], recentOrders: [{ orderId: 'order', orderRef: 'order_example', orderNumber: null,
    status: 'paid', paymentStatus, fulfillmentStatus: 'in_transit', customerFulfillmentStep: 'transit',
    trackingTimeline: [], trackingReferences: [], trackingNumbers: [], trackingNumber: null, trackingUrl: null,
    total: { amountMinor: 100, currency: 'XXX' }, createdAt: '2026-10-22T00:00:00Z', invoice: null, deliverySelection: null,
  }] } as unknown as CustomerAccountV2Response;
  const view = render(<OrdersScreen account={account} lang="en" onDownloadInvoice={vi.fn()} onCompletePayment={vi.fn()} onRepairSubscriptionPayment={vi.fn()} />);
  expect([...view.container.querySelectorAll('[data-complete="true"]')].map(el => el.getAttribute('data-step'))).toEqual(completed);
  expect(view.container.querySelector('[aria-current="step"]')).toHaveAttribute('data-step', 'transit');
  expect(screen.getByText('account:dashboard.ordersV2.steps.accepted')).toHaveTextContent('oczekuje');
  expect(screen.getByText('account:dashboard.ordersV2.steps.packing')).toHaveTextContent('oczekuje');
});

it('suppresses javascript: and data: trackingUrl anchors while rendering https: tracking links', () => {
  const account = { subscriptions: [], recentOrders: [{ orderId: 'order', orderRef: 'order_example', orderNumber: '1001',
    status: 'paid', paymentStatus: 'succeeded', fulfillmentStatus: 'in_transit', customerFulfillmentStep: 'transit',
    trackingTimeline: [], trackingNumbers: ['TRK-SAFE', 'TRK-JS', 'TRK-DATA'], trackingNumber: 'TRK-SAFE', trackingUrl: null,
    trackingReferences: [
      { providerKind: 'carrier-a', trackingNumber: 'TRK-SAFE', trackingUrl: 'https://track.example/TRK-SAFE', carrierKind: 'carrier-a', service: null, updatedAt: null },
      { providerKind: 'carrier-a', trackingNumber: 'TRK-JS', trackingUrl: 'javascript:alert(1)', carrierKind: 'carrier-a', service: null, updatedAt: null },
      { providerKind: 'carrier-a', trackingNumber: 'TRK-DATA', trackingUrl: 'data:text/html,<script>alert(1)</script>', carrierKind: 'carrier-a', service: null, updatedAt: null },
    ],
    total: { amountMinor: 100, currency: 'XXX' }, createdAt: '2030-10-22T00:00:00Z', invoice: null, deliverySelection: null,
  }] } as unknown as CustomerAccountV2Response;
  const view = render(<OrdersScreen account={account} lang="en" onDownloadInvoice={vi.fn()} onCompletePayment={vi.fn()} onRepairSubscriptionPayment={vi.fn()} />);
  const anchors = view.container.querySelectorAll('a');
  expect(anchors).toHaveLength(1);
  expect(anchors[0]).toHaveAttribute('href', 'https://track.example/TRK-SAFE');
});
