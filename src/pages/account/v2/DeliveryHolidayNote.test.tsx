import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { createReferenceI18n } from "@/public-reference/subscriptionMessages";
import type { CustomerAccountV2Response } from "@/domains/customers/accountV2Contracts";
import type { Subscription } from "./lib/subscriptionEditModel";
import { formatDayMonth, formatDayMonthShort } from "./lib/format";
import { RescheduleModal } from "./subscriptions/modals/RescheduleModal";
import { SubscriptionHeaderSchedule } from "./subscriptions/SubscriptionHeaderSchedule";
import { PlanFacts } from "./subscriptions/PlanFacts";
import { DeliveryTimeline } from "./subscriptions/DeliveryTimeline";
import { SubscriptionScreen } from "./subscriptions/SubscriptionScreen";
import { DeliveryHero } from "./start/DeliveryHero";
import { StatusTiles } from "./start/StatusTiles";

const { HOLIDAYS } = vi.hoisted(() => ({ HOLIDAYS: [] as string[] }));
vi.mock("#delivery-dispatch-policy", () => ({
  DELIVERY_DISPATCH_POLICY: {
    timeZone: "Europe/Warsaw", cutoffHour: 16, businessDays: [1, 2, 3, 4, 5],
    holidays: HOLIDAYS, minTransitBusinessDays: 1, maxTransitBusinessDays: 2,
  },
}));
const NOW = new Date("2026-07-17T06:00:00.000Z");
const PICKED = "2026-07-20T10:00:00.000Z";
const NOTE = "A public holiday may move this estimate later.";
const testI18n = createReferenceI18n();
if (typeof Element.prototype.scrollIntoView !== "function") {
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, writable: true, value: () => {} });
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  HOLIDAYS.length = 0;
});
afterEach(() => { vi.useRealTimers(); });
function pick() {
  const subscription = {
    subscriptionId: "synthetic-subscription", status: "active", cadenceDays: 21,
    nextCycleAt: "2026-07-28T10:00:00.000Z", editCutoffAt: null,
    canEditUpcomingPackage: true, editBlockedReason: null,
  } as unknown as Subscription;
  render(<I18nextProvider i18n={testI18n}><RescheduleModal open onOpenChange={vi.fn()} subscription={subscription} lang="en" onAction={vi.fn()} /></I18nextProvider>);
  fireEvent.click(screen.getByText(formatDayMonth(PICKED, "en")));
}
describe("selected renewal modal delivery estimate", () => {
  it("separates renewal and charge from the estimate without a permanent holiday caveat", async () => {
    pick();
    expect(await screen.findByText(/Planned renewal and charge:/)).toBeInTheDocument();
    expect(screen.getByText(/Estimated delivery window, not guaranteed:/)).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(NOTE))).not.toBeInTheDocument();
  });
  it("adds the caveat only when the picked date's own delivery estimate is deferred", async () => {
    HOLIDAYS.push("2026-07-21");
    pick();
    expect(await screen.findByText(new RegExp(`Estimated delivery window, not guaranteed: .* · ${NOTE}$`))).toBeInTheDocument();
    expect(screen.getByText(/Planned renewal and charge:/)).toBeInTheDocument();
  });
});

const STALE_NEXT = "2031-04-10T10:00:00.000Z";
const STALE_CUTOFF = "2031-04-07T10:00:00.000Z";
const RESUME_NEXT = "2031-05-02T10:00:00.000Z";

function makeSubscription(patch: Partial<Subscription> = {}): Subscription {
  return {
    subscriptionId: "11111111-1111-4111-8111-111111111111",
    petId: null,
    shippingAddressId: null,
    status: "active",
    pausePreset: null,
    pauseStartedAt: null,
    pauseEndsAt: null,
    cadenceDays: 14,
    nextCycleAt: STALE_NEXT,
    hasScheduledCycle: true,
    scheduledResumeNextCycleAt: null,
    editCutoffAt: STALE_CUTOFF,
    canEditUpcomingPackage: true,
    editBlockedReason: null,
    paymentMethodKind: "card",
    paymentMethodStatus: "usable",
    templateVersion: 1,
    sizeConstraint: null,
    packageSummary: null,
    recurringPrice: null,
    lines: [],
    ...patch,
  };
}

function makeAccount(subscription: Subscription): CustomerAccountV2Response {
  return {
    contractVersion: "customer.account.v3",
    profile: { clientId: "c1", email: "user@example.invalid", firstName: null, lastName: null, phone: null, lifecycleStage: "customer" },
    pets: [],
    subscriptions: [subscription],
    addresses: [],
    ordererProfiles: [],
    billingProfiles: [],
    paymentPreferences: [],
    deliveryPreferences: [],
    recentOrders: [],
    events: [],
    actionRequired: [],
  };
}

const noopActions = {
  onEdit: vi.fn(),
  onReschedule: vi.fn(),
  onSkip: vi.fn(),
  onPause: vi.fn(),
  onResume: vi.fn(),
  onCancel: vi.fn(),
  onManageAddons: vi.fn(),
  onReactivate: vi.fn(),
  onOrderNow: vi.fn(),
  onChangeAddress: vi.fn(),
  onCompletePayment: vi.fn(),
  onRepair: vi.fn(),
};

describe("Account V2 schedule truthfulness", () => {
  it("hides stale pre-pause delivery windows and cutoffs on cancelled subscriptions across all schedule surfaces", () => {
    const cancelled = makeSubscription({
      status: "cancelled",
      hasScheduledCycle: false,
      scheduledResumeNextCycleAt: null,
      canEditUpcomingPackage: false,
      editBlockedReason: "not_active",
    });
    const { container } = render(
      <I18nextProvider i18n={testI18n}>
        <SubscriptionHeaderSchedule subscription={cancelled} lang="en" inFlight={null} />
        <PlanFacts subscription={cancelled} address={null} lang="en" inFlight={null} />
        <DeliveryTimeline nextCycleAt={cancelled.nextCycleAt} hasScheduledCycle={cancelled.hasScheduledCycle} cadenceDays={14} lang="en" />
        <DeliveryHero subscription={cancelled} pet={null} address={null} lang="en" actions={noopActions} onManage={vi.fn()} />
        <StatusTiles subscription={cancelled} recentOrder={null} lang="en" blocked={false} onSelectTab={vi.fn()} onRepair={vi.fn()} />
        <SubscriptionScreen account={makeAccount(cancelled)} subscription={cancelled} pet={null} lang="en" actions={noopActions} />
      </I18nextProvider>,
    );
    expect(container.textContent).not.toContain(formatDayMonth(STALE_NEXT, "en"));
    expect(container.textContent).not.toContain(formatDayMonth(STALE_CUTOFF, "en"));
    expect(container.textContent).not.toContain(formatDayMonthShort(STALE_NEXT, "en"));
    expect(container.textContent).not.toContain(formatDayMonthShort(STALE_CUTOFF, "en"));
    expect(container.textContent).not.toContain("dashboard.subscriptionV2.schedule.title");
  });

  it("shows projected post-pause cycle date instead of stale pre-pause dates on dated paused subscriptions", () => {
    const paused = makeSubscription({
      status: "paused",
      pausePreset: "2_weeks",
      pauseStartedAt: "2031-04-04T10:00:00.000Z",
      pauseEndsAt: "2031-04-18T10:00:00.000Z",
      hasScheduledCycle: false,
      scheduledResumeNextCycleAt: RESUME_NEXT,
      canEditUpcomingPackage: false,
      editBlockedReason: "not_active",
    });
    const { container } = render(
      <I18nextProvider i18n={testI18n}>
        <SubscriptionHeaderSchedule subscription={paused} lang="en" inFlight={null} />
        <PlanFacts subscription={paused} address={null} lang="en" inFlight={null} />
        <DeliveryTimeline nextCycleAt={paused.nextCycleAt} hasScheduledCycle={paused.hasScheduledCycle} cadenceDays={14} lang="en" />
        <DeliveryHero subscription={paused} pet={null} address={null} lang="en" actions={noopActions} onManage={vi.fn()} />
        <StatusTiles subscription={paused} recentOrder={null} lang="en" blocked={false} onSelectTab={vi.fn()} onRepair={vi.fn()} />
      </I18nextProvider>,
    );
    expect(container.textContent).not.toContain(formatDayMonth(STALE_NEXT, "en"));
    expect(container.textContent).not.toContain(formatDayMonth(STALE_CUTOFF, "en"));
    expect(container.textContent).not.toContain("dashboard.subscriptionV2.schedule.inDays");
    expect(container.textContent).toContain(formatDayMonth(RESUME_NEXT, "en"));
  });

  it("disables the DeliveryHero Pause quick action when payment is blocked", () => {
    const blocked = makeSubscription({
      status: "active",
      hasScheduledCycle: true,
      canEditUpcomingPackage: false,
      editBlockedReason: "payment_blocked",
    });
    render(
      <I18nextProvider i18n={testI18n}>
        <DeliveryHero subscription={blocked} pet={null} address={null} lang="en" blocked actions={noopActions} onManage={vi.fn()} />
      </I18nextProvider>,
    );
    const pauseButton = screen.getByRole("button", { name: "dashboard.subscriptionV2.quickActions.pause" });
    expect(pauseButton).toBeDisabled();
  });
});
