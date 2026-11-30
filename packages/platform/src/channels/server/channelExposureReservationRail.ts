import { canonicalChannelSource } from "./adapters/channelSourceStore.js";
import type { createChannelPurchasedSourceStore } from "./adapters/channelSourceStore.js";
import type { createManagedChannelPurchasedContextRead } from "./adapters/channelPurchasedContextRead.js";
import type { ChannelIngestReservationPort } from "../channelIngestStorePort.js";
import type { ChannelPurchaseCapture } from "../channelPurchaseSourceContracts.js";
import { ChannelControlError } from "./channelPurchasedIngestStep.js";

const READ_ORDER_LINE_ITEMS_BY_REF = Symbol.for("@openlup/platform.channels.readOrderLineItemsByRef");

type OrderLineItemsByRefReader = (orderId: string) => Promise<Map<string, { orderItemId: string; skuId: string; quantity: number }[]>>;

/** A sealed original command proves the atomic conversion committed, including after response loss. */
export function createChannelExposureReservationRail(input: {
  jobRunId: string; ledgerId: string; capture: ChannelPurchaseCapture;
  source: Pick<ReturnType<typeof createChannelPurchasedSourceStore>, "originalConversion">;
  read: Pick<ReturnType<typeof createManagedChannelPurchasedContextRead>, "exposure" | "lineItems" | "reservations">;
  newId(): string;
}): ChannelIngestReservationPort {
  return { async reserveChannelOrderItems(order) {
    const { capture, source } = input;
    if (!capture.retainedRows) throw new ChannelControlError("input_conflict");
    const retainedByLineRef = new Map<string, NonNullable<ChannelPurchaseCapture["retainedRows"]>>();
    for (const row of capture.retainedRows) {
      const group = retainedByLineRef.get(row.externalLineRef);
      if (group) group.push(row);
      else retainedByLineRef.set(row.externalLineRef, [row]);
    }
    const orderItemsById = new Map(order.items.map(item => [item.orderItemId, item]));
    for (const line of capture.normalized.lines) {
      const pinned = retainedByLineRef.get(line.externalLineRef) ?? [];
      if (!pinned.length || new Set(pinned.map(row => row.retained.listingId)).size !== 1) throw new ChannelControlError("input_conflict");
      const listingId = pinned[0].retained.listingId;
      const args = { ledgerId: input.ledgerId, externalLineRef: line.externalLineRef, jobRunId: input.jobRunId };
      let original = await source.originalConversion({ ...args, canonicalText: null });
      if (original === null) {
        const issued = await input.read.exposure(listingId);
        const command = { schemaVersion: "channel.exposure.v1", resourceKind: "listing", resourceId: listingId,
          operationId: input.newId(), operation: "exposure_convert_sale", expectedGeneration: issued.exposure_generation,
          payload: { scope: { connectionId: capture.scope.connectionId, channelId: capture.scope.channelId, connectorProviderKind: capture.scope.connectorKind,
            connectorShape: "direct", applicationRef: capture.namespace.applicationRef, environmentRef: capture.scope.environmentRef,
            sellerRef: capture.scope.sellerRef, channelExternalRef: capture.namespace.channelExternalRef, externalOfferRef: line.sellable.externalOfferRef },
          issuedBasisRef: issued.exposure_issued_basis_ref, ingestId: input.ledgerId, externalLineRef: line.externalLineRef,
          orderId: order.orderId, purchasedSets: line.quantity } };
        try { original = await source.originalConversion({ ...args, canonicalText: canonicalChannelSource(command) }); }
        catch (error) {
          original = await source.originalConversion({ ...args, canonicalText: null });
          if (original === null) throw error;
        }
      }
      if (original === null) throw new ChannelControlError("response_invalid");
      const command = JSON.parse(original) as { operation?: string; resourceId?: string; payload?: { ingestId?: string; orderId?: string; externalLineRef?: string; purchasedSets?: number } };
      if (canonicalChannelSource(command) !== original || command.operation !== "exposure_convert_sale" || command.resourceId !== listingId ||
        command.payload?.ingestId !== input.ledgerId || command.payload.orderId !== order.orderId || command.payload.externalLineRef !== line.externalLineRef ||
        command.payload.purchasedSets !== line.quantity) throw new ChannelControlError("response_invalid");
    }
    let reservedItemCount = 0;
    if (capture.normalized.lines.length > 0) {
      const readAllLineItems = (input.read as Record<symbol, unknown>)[READ_ORDER_LINE_ITEMS_BY_REF] as OrderLineItemsByRefReader | undefined;
      const lineItemsByRef = typeof readAllLineItems === "function"
        ? await readAllLineItems(order.orderId)
        : new Map<string, { orderItemId: string; skuId: string; quantity: number }[]>();
      if (typeof readAllLineItems !== "function") {
        const uniqueLineRefs = [...new Set(capture.normalized.lines.map(line => line.externalLineRef))];
        for (const externalLineRef of uniqueLineRefs) {
          lineItemsByRef.set(externalLineRef, await input.read.lineItems(order.orderId, externalLineRef));
        }
      }
      const allReservations = await input.read.reservations(order.orderId);
      const holdsByOrderItemId = new Map<string, typeof allReservations>();
      for (const hold of allReservations) {
        const group = holdsByOrderItemId.get(hold.order_item_id);
        if (group) group.push(hold);
        else holdsByOrderItemId.set(hold.order_item_id, [hold]);
      }
      for (const line of capture.normalized.lines) {
        const actual = lineItemsByRef.get(line.externalLineRef) ?? [];
        // The sealed conversion used the order's original delivery provider. Local allocation may
        // split one item across lots and records only source metadata; current channel policy is
        // neither the allocation receipt nor a reason to reject those already committed holds.
        if (!actual.length || actual.some(item => {
          const itemHolds = holdsByOrderItemId.get(item.orderItemId) ?? [];
          return !itemHolds.length || itemHolds.some(hold => hold.sku_id !== item.skuId || hold.status !== "reserved" || hold.expires_at !== null ||
            hold.idempotency_key !== `ch:${capture.scope.channelId}:ord:${capture.externalOrderRef}:inventory:${item.orderItemId}`) ||
            itemHolds.reduce((quantity, hold) => quantity + hold.quantity, 0) !== item.quantity;
        }) ||
          actual.some(item => {
            const known = orderItemsById.get(item.orderItemId);
            return !known || known.skuId !== item.skuId || known.quantity !== item.quantity;
          })) {
          throw new ChannelControlError("response_invalid");
        }
        reservedItemCount += actual.length;
      }
    }
    if (reservedItemCount !== order.items.length) throw new ChannelControlError("response_invalid");
    return { reservedItemCount };
  } };
}
