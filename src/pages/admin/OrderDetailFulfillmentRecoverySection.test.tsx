import { act, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { TFunction } from "i18next";

import type { OmsOrderDetail } from "@/domains/commerce/omsContracts";
import type {
  AdminPaidFulfillmentRecoveryExecuteResponse,
  AdminPaidFulfillmentRecoveryPreviewResponse,
} from "@/domains/commerce/recoveryOpsContracts";
import { renderWithProviders } from "@/test/render";
import { detailResponse } from "./OrdersPage.testHelpers";
import { OrderDetailFulfillmentRecoverySection } from "./OrderDetailFulfillmentRecoverySection";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function orderDetail(orderId: string, outboxEventId: string): OmsOrderDetail {
  return {
    ...detailResponse().order,
    orderId,
    fulfillmentHealth: {
      healthStatus: "missing_local_commitment",
      attentionReasons: ["order_paid_outbox_discarded"],
      oldestAgeSeconds: 120,
      dispatchRefId: null,
      dispatchStatus: null,
      opaqueIds: {
        orderId,
        fulfillmentOrderId: null,
        outboxEventId,
        dispatchRefFulfillmentOrderId: null,
        latestEvidenceFulfillmentOrderId: null,
      },
    },
  } as unknown as OmsOrderDetail;
}

function previewResponse(orderId: string, outboxEventId: string): AdminPaidFulfillmentRecoveryPreviewResponse {
  return {
    candidates: [
      {
        orderId,
        outboxEventId,
        recommendedAction: "requeue_discarded_order_paid_outbox",
        recoveryPosture: "automatic_local_requeue_safe",
      },
    ],
  } as unknown as AdminPaidFulfillmentRecoveryPreviewResponse;
}

const t = ((key: string, options?: Record<string, unknown>) =>
  options?.defaultValue ? String(options.defaultValue) : key) as unknown as TFunction;

describe("OrderDetailFulfillmentRecoverySection async race guards", () => {
  it("aborts in-flight preview and ignores stale preview responses after switching orders", async () => {
    const previewA = deferred<AdminPaidFulfillmentRecoveryPreviewResponse>();
    const previewRecovery = vi.fn().mockReturnValueOnce(previewA.promise);
    const executeRecovery = vi.fn();
    const onRecovered = vi.fn(async () => undefined);

    const view = renderWithProviders(
      <OrderDetailFulfillmentRecoverySection
        accessToken="admin-token"
        detail={orderDetail("order-a", "outbox-a")}
        isPending={false}
        onRecovered={onRecovered}
        previewRecovery={previewRecovery}
        executeRecovery={executeRecovery}
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId("admin-oms-recovery-preview"));
    expect(previewRecovery).toHaveBeenCalledWith(
      "admin-token",
      expect.objectContaining({ operation: "preview", orderIds: ["order-a"] }),
      { signal: expect.any(AbortSignal) },
    );
    const signalA = previewRecovery.mock.calls[0]?.[2]?.signal as AbortSignal;
    expect(signalA.aborted).toBe(false);

    view.rerender(
      <OrderDetailFulfillmentRecoverySection
        accessToken="admin-token"
        detail={orderDetail("order-b", "outbox-b")}
        isPending={false}
        onRecovered={onRecovered}
        previewRecovery={previewRecovery}
        executeRecovery={executeRecovery}
        t={t}
      />,
    );

    expect(signalA.aborted).toBe(true);

    await act(async () => {
      previewA.resolve(previewResponse("order-a", "outbox-a"));
      await Promise.resolve();
    });

    expect(screen.queryByTestId("admin-oms-recovery-execute")).toBeNull();
  });

  it("aborts preview on unmount mid-flight", async () => {
    const previewA = deferred<AdminPaidFulfillmentRecoveryPreviewResponse>();
    const previewRecovery = vi.fn().mockReturnValueOnce(previewA.promise);

    const view = renderWithProviders(
      <OrderDetailFulfillmentRecoverySection
        accessToken="admin-token"
        detail={orderDetail("order-a", "outbox-a")}
        isPending={false}
        onRecovered={vi.fn(async () => undefined)}
        previewRecovery={previewRecovery}
        executeRecovery={vi.fn()}
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId("admin-oms-recovery-preview"));
    const signalA = previewRecovery.mock.calls[0]?.[2]?.signal as AbortSignal;
    expect(signalA.aborted).toBe(false);

    view.unmount();
    expect(signalA.aborted).toBe(true);

    await act(async () => {
      previewA.reject(new DOMException("aborted", "AbortError"));
      await Promise.resolve();
    });
  });

  it("guards state and onRecovered callback when switching orders mid-flight during execute", async () => {
    const executeA = deferred<AdminPaidFulfillmentRecoveryExecuteResponse>();
    const previewRecovery = vi.fn().mockResolvedValueOnce(previewResponse("order-a", "outbox-a"));
    const executeRecovery = vi.fn().mockReturnValueOnce(executeA.promise);
    const onRecovered = vi.fn(async () => undefined);

    const view = renderWithProviders(
      <OrderDetailFulfillmentRecoverySection
        accessToken="admin-token"
        detail={orderDetail("order-a", "outbox-a")}
        isPending={false}
        onRecovered={onRecovered}
        previewRecovery={previewRecovery}
        executeRecovery={executeRecovery}
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId("admin-oms-recovery-preview"));
    const executeBtn = await screen.findByTestId("admin-oms-recovery-execute");
    fireEvent.click(executeBtn);
    expect(executeRecovery).toHaveBeenCalledTimes(1);

    view.rerender(
      <OrderDetailFulfillmentRecoverySection
        accessToken="admin-token"
        detail={orderDetail("order-b", "outbox-b")}
        isPending={false}
        onRecovered={onRecovered}
        previewRecovery={previewRecovery}
        executeRecovery={executeRecovery}
        t={t}
      />,
    );

    await act(async () => {
      executeA.resolve({} as AdminPaidFulfillmentRecoveryExecuteResponse);
      await Promise.resolve();
    });

    expect(onRecovered).not.toHaveBeenCalled();
    expect(screen.queryByText("admin:adminOms.fulfillmentRecovery.done")).toBeNull();
  });

  it("ignores stale execute rejection after switching orders mid-flight", async () => {
    const executeA = deferred<AdminPaidFulfillmentRecoveryExecuteResponse>();
    const previewRecovery = vi.fn().mockResolvedValueOnce(previewResponse("order-a", "outbox-a"));
    const executeRecovery = vi.fn().mockReturnValueOnce(executeA.promise);

    const view = renderWithProviders(
      <OrderDetailFulfillmentRecoverySection
        accessToken="admin-token"
        detail={orderDetail("order-a", "outbox-a")}
        isPending={false}
        onRecovered={vi.fn(async () => undefined)}
        previewRecovery={previewRecovery}
        executeRecovery={executeRecovery}
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId("admin-oms-recovery-preview"));
    fireEvent.click(await screen.findByTestId("admin-oms-recovery-execute"));

    view.rerender(
      <OrderDetailFulfillmentRecoverySection
        accessToken="admin-token"
        detail={orderDetail("order-b", "outbox-b")}
        isPending={false}
        onRecovered={vi.fn(async () => undefined)}
        previewRecovery={previewRecovery}
        executeRecovery={executeRecovery}
        t={t}
      />,
    );

    await act(async () => {
      executeA.reject(new Error("recovery_execute_failed"));
      await Promise.resolve();
    });

    expect(screen.queryByRole("status")).toBeNull();
  });

  it("does not call onRecovered when unmounted mid-flight during execute", async () => {
    const executeA = deferred<AdminPaidFulfillmentRecoveryExecuteResponse>();
    const previewRecovery = vi.fn().mockResolvedValueOnce(previewResponse("order-a", "outbox-a"));
    const executeRecovery = vi.fn().mockReturnValueOnce(executeA.promise);
    const onRecovered = vi.fn(async () => undefined);

    const view = renderWithProviders(
      <OrderDetailFulfillmentRecoverySection
        accessToken="admin-token"
        detail={orderDetail("order-a", "outbox-a")}
        isPending={false}
        onRecovered={onRecovered}
        previewRecovery={previewRecovery}
        executeRecovery={executeRecovery}
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId("admin-oms-recovery-preview"));
    fireEvent.click(await screen.findByTestId("admin-oms-recovery-execute"));

    view.unmount();

    await act(async () => {
      executeA.resolve({} as AdminPaidFulfillmentRecoveryExecuteResponse);
      await Promise.resolve();
    });

    expect(onRecovered).not.toHaveBeenCalled();
  });
});
