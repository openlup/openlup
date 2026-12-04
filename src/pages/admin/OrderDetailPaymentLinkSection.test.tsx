import { act, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { TFunction } from "i18next";

import type {
  AdminCommerceOrderPaymentLinkResponse,
  OmsOrderDetail,
} from "@/domains/commerce/omsContracts";
import { renderWithProviders } from "@/test/render";
import { detailResponse } from "./OrdersPage.testHelpers";
import { OrderDetailPaymentLinkSection } from "./OrderDetailPaymentLinkSection";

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
  return {
    ...detailResponse().order,
    orderId,
    orderNumber: `OMS-${orderId}`,
    status: "pending_payment",
  } as unknown as OmsOrderDetail;
}

const t = ((key: string, options?: Record<string, unknown>) =>
  options?.defaultValue ? String(options.defaultValue) : key) as unknown as TFunction;

describe("OrderDetailPaymentLinkSection async race guards", () => {
  it("ignores a stale resolution from an earlier order after switching to another order", async () => {
    const orderA = deferred<AdminCommerceOrderPaymentLinkResponse>();
    const orderB = deferred<AdminCommerceOrderPaymentLinkResponse>();
    const generatePaymentLink = vi.fn()
      .mockReturnValueOnce(orderA.promise)
      .mockReturnValueOnce(orderB.promise);

    const view = renderWithProviders(
      <OrderDetailPaymentLinkSection
        accessToken="admin-token"
        detail={orderDetail("order-a")}
        generatePaymentLink={generatePaymentLink}
        isPending={false}
        locale="en"
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId("admin-oms-action-generate-payment-link"));
    expect(generatePaymentLink).toHaveBeenCalledWith("admin-token", { orderId: "order-a" });

    view.rerender(
      <OrderDetailPaymentLinkSection
        accessToken="admin-token"
        detail={orderDetail("order-b")}
        generatePaymentLink={generatePaymentLink}
        isPending={false}
        locale="en"
        t={t}
      />,
    );

    await act(async () => {
      orderA.resolve({
        token: "token-order-a",
        expiresAt: "2026-08-01T00:00:00Z",
        emailQueued: true,
      } as AdminCommerceOrderPaymentLinkResponse);
      await Promise.resolve();
    });

    expect(screen.queryByTestId("admin-oms-payment-link-result")).toBeNull();

    fireEvent.click(screen.getByTestId("admin-oms-action-generate-payment-link"));
    expect(generatePaymentLink).toHaveBeenCalledWith("admin-token", { orderId: "order-b" });

    await act(async () => {
      orderB.resolve({
        token: "token-order-b",
        expiresAt: "2026-08-02T00:00:00Z",
        emailQueued: false,
      } as AdminCommerceOrderPaymentLinkResponse);
      await Promise.resolve();
    });

    const input = await screen.findByTestId("admin-oms-payment-link-url");
    expect((input as HTMLInputElement).value).toContain("token=token-order-b");
    expect(screen.queryByTestId("admin-oms-payment-link-emailed")).toBeNull();
  });

  it("ignores a stale refusal from an earlier order after switching orders", async () => {
    const orderA = deferred<AdminCommerceOrderPaymentLinkResponse>();
    const generatePaymentLink = vi.fn().mockReturnValueOnce(orderA.promise);

    const view = renderWithProviders(
      <OrderDetailPaymentLinkSection
        accessToken="admin-token"
        detail={orderDetail("order-a")}
        generatePaymentLink={generatePaymentLink}
        isPending={false}
        locale="en"
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId("admin-oms-action-generate-payment-link"));

    view.rerender(
      <OrderDetailPaymentLinkSection
        accessToken="admin-token"
        detail={orderDetail("order-b")}
        generatePaymentLink={generatePaymentLink}
        isPending={false}
        locale="en"
        t={t}
      />,
    );

    await act(async () => {
      orderA.reject(new Error("payment_link_order_already_paid"));
      await Promise.resolve();
    });

    expect(screen.queryByTestId("admin-oms-payment-link-refusal")).toBeNull();
  });

  it("ignores late completion after unmount mid-flight", async () => {
    const orderA = deferred<AdminCommerceOrderPaymentLinkResponse>();
    const generatePaymentLink = vi.fn().mockReturnValueOnce(orderA.promise);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const view = renderWithProviders(
        <OrderDetailPaymentLinkSection
          accessToken="admin-token"
          detail={orderDetail("order-a")}
          generatePaymentLink={generatePaymentLink}
          isPending={false}
          locale="en"
          t={t}
        />,
      );

      fireEvent.click(screen.getByTestId("admin-oms-action-generate-payment-link"));
      view.unmount();

      await act(async () => {
        orderA.resolve({
          token: "token-after-unmount",
          expiresAt: "2026-08-01T00:00:00Z",
          emailQueued: false,
        } as AdminCommerceOrderPaymentLinkResponse);
        await Promise.resolve();
      });

      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});
