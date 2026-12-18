import type { AdminOmsOrderListItem } from "../contracts/omsTypes.js";

export const OMS_CSV_EXPORT_MAX_ROWS = 5_000;

export class OmsExportRowLimitExceededError extends Error {
  readonly code = "oms_export_row_limit_exceeded" as const;
  readonly limit = OMS_CSV_EXPORT_MAX_ROWS;
  readonly rowCount: number;

  constructor(rowCount: number) {
    super(`OMS CSV export exceeds maximum of ${OMS_CSV_EXPORT_MAX_ROWS} rows (requested ${rowCount}). Narrow your filters before exporting.`);
    this.name = "OmsExportRowLimitExceededError";
    this.rowCount = rowCount;
  }
}

const FORMULA_PREFIX = /^[=+\-@\t\r]/u;

function escapeCsvCell(raw: unknown): string {
  const str = raw === null || raw === undefined ? "" : String(raw);
  const safe = FORMULA_PREFIX.test(str) ? `'${str}` : str;
  if (/[",\r\n]/u.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

const CSV_HEADERS = [
  "orderId",
  "orderNumber",
  "status",
  "mode",
  "paymentStatus",
  "fulfillmentStatus",
  "customerEmail",
  "totalMinor",
  "currency",
  "activeHoldCount",
  "attentionReason",
  "nextAction",
  "createdAt",
] as const;

/**
 * Formats OMS orders as RFC-4180 CSV with formula-injection neutralization and
 * an explicit 5,000-row safety cap (`oms_export_row_limit_exceeded`).
 */
export function formatOmsOrdersCsv(
  orders: readonly AdminOmsOrderListItem[],
  options: { totalCount?: number } = {},
): string {
  const effectiveCount = Math.max(orders.length, options.totalCount ?? 0);
  if (effectiveCount > OMS_CSV_EXPORT_MAX_ROWS) {
    throw new OmsExportRowLimitExceededError(effectiveCount);
  }
  const lines = [CSV_HEADERS.join(",")];
  for (const order of orders) {
    lines.push([
      order.orderId,
      order.orderNumber ?? "",
      order.status,
      order.mode,
      order.paymentStatus,
      order.fulfillmentStatus ?? "",
      order.customer?.email ?? "",
      order.pricingSummary.finalTotal.amountMinor ?? order.total.amountMinor,
      order.pricingSummary.finalTotal.currency ?? order.total.currency,
      order.activeHoldCount,
      order.attentionReason,
      order.nextAction,
      order.createdAt,
    ].map(escapeCsvCell).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}
