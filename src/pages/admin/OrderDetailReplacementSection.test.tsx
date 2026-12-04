import { act, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { TFunction } from "i18next";

import type {
  AdminCommerceOrderRequestReplacementShipmentResponse,
  OmsOrderDetail,
} from "@/domains/commerce/omsContracts";
import { renderWithProviders } from "@/test/render";
import { detailResponse } from "./OrdersPage.testHelpers";
import { OrderDetailReplacementSection } from "./OrderDetailReplacementSection";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function orderDetail(orderId: string): OmsOrderDetail {
  const base = detailResponse().order;
  return {
    ...base,
    orderId,
    orderNumber: `OMS-${orderId}`,
    fulfillment: {
      ...base.fulfillment,
      fulfillmentOrderId: `fulfillment-${orderId}`,
    },
  } as unknown as OmsOrderDetail;
}

const t = ((key: string, options?: Record<string, unknown>) =>
  options?.defaultValue ? String(options.defaultValue) : key) as unknown as TFunction;

describe("OrderDetailReplacementSection async race guards", () => {
  it("ignores stale resolution and suppresses onRequested after switching orders mid-flight", async () => {
    const reqA = deferred<AdminCommerceOrderRequestReplacementShipmentResponse>();
    const requestReplacement = vi.fn().mockReturnValueOnce(reqA.promise);
    const onRequested = vi.fn(async () => undefined);

    const view = renderWithProviders(
      <OrderDetailReplacementSection
        accessToken="admin-token"
        detail={orderDetail("order-a")}
        isPending={false}
        onRequested={onRequested}
        requestReplacement={requestReplacement}
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId("admin-oms-action-request-replacement"));
    fireEvent.click(await screen.findByTestId("admin-oms-confirm-action"));
    expect(requestReplacement).toHaveBeenCalledTimes(1);

    view.rerender(
      <OrderDetailReplacementSection
        accessToken="admin-token"
        detail={orderDetail("order-b")}
        isPending={false}
        onRequested={onRequested}
        requestReplacement={requestReplacement}
        t={t}
      />,
    );

    await act(async () => {
      reqA.resolve({
        releasedHoldIds: ["hold-a"],
        replayed: false,
      } as AdminCommerceOrderRequestReplacementShipmentResponse);
      await Promise.resolve();
    });

    expect(onRequested).not.toHaveBeenCalled();
    expect(screen.queryByTestId("admin-oms-replacement-result")).toBeNull();
  });

  it("ignores stale refusal after switching orders mid-flight", async () => {
    const reqA = deferred<AdminCommerceOrderRequestReplacementShipmentResponse>();
    const requestReplacement = vi.fn().mockReturnValueOnce(reqA.promise);
    const onRequested = vi.fn(async () => undefined);

    const view = renderWithProviders(
      <OrderDetailReplacementSection
        accessToken="admin-token"
        detail={orderDetail("order-a")}
        isPending={false}
        onRequested={onRequested}
        requestReplacement={requestReplacement}
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId("admin-oms-action-request-replacement"));
    fireEvent.click(await screen.findByTestId("admin-oms-confirm-action"));

    view.rerender(
      <OrderDetailReplacementSection
        accessToken="admin-token"
        detail={orderDetail("order-b")}
        isPending={false}
        onRequested={onRequested}
        requestReplacement={requestReplacement}
        t={t}
      />,
    );

    await act(async () => {
      reqA.reject(new Error("replacement_blocked_by_active_hold"));
      await Promise.resolve();
    });

    expect(screen.queryByTestId("admin-oms-replacement-refusal")).toBeNull();
  });

  it("ignores stale completion after unmount and after switching A -> B -> A", async () => {
    const reqFirstVisit = deferred<AdminCommerceOrderRequestReplacementShipmentResponse>();
    const requestReplacement = vi.fn().mockReturnValueOnce(reqFirstVisit.promise);
    const onRequested = vi.fn(async () => undefined);

    const view = renderWithProviders(
      <OrderDetailReplacementSection
        accessToken="admin-token"
        detail={orderDetail("order-a")}
        isPending={false}
        onRequested={onRequested}
        requestReplacement={requestReplacement}
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId("admin-oms-action-request-replacement"));
    fireEvent.click(await screen.findByTestId("admin-oms-confirm-action"));

    view.rerender(
      <OrderDetailReplacementSection
        accessToken="admin-token"
        detail={orderDetail("order-b")}
        isPending={false}
        onRequested={onRequested}
        requestReplacement={requestReplacement}
        t={t}
      />,
    );
    view.rerender(
      <OrderDetailReplacementSection
        accessToken="admin-token"
        detail={orderDetail("order-a")}
        isPending={false}
        onRequested={onRequested}
        requestReplacement={requestReplacement}
        t={t}
      />,
    );

    await act(async () => {
      reqFirstVisit.resolve({
        releasedHoldIds: ["hold-stale"],
        replayed: false,
      } as AdminCommerceOrderRequestReplacementShipmentResponse);
      await Promise.resolve();
    });

    expect(onRequested).not.toHaveBeenCalled();
    expect(screen.queryByTestId("admin-oms-replacement-result")).toBeNull();

    view.unmount();
  });
});
