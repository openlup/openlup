import { createHash } from "node:crypto";
import type {
  AccountingDocumentProviderInvoiceSnapshot,
  AccountingDocumentProviderPort,
} from "../../../src/domains/accounting/ports.js";
import {
  buildFakturowniaCreateInvoiceRequest,
  buildFakturowniaCorrectionRequest,
  type FakturowniaInvoiceSnapshot,
} from "../../infra/fakturownia/invoiceMapper.js";
import { MissingInvoiceIdError, type FakturowniaClient, type FakturowniaInvoiceResult } from "../../infra/fakturownia/client.js";

const FAKTUROWNIA_MAX_OID_LENGTH = 40;

export function createFakturowniaAccountingDocumentProvider(client: FakturowniaClient): AccountingDocumentProviderPort {
  return {
    async createInvoice(
      snapshot: AccountingDocumentProviderInvoiceSnapshot,
      options: { recoveryLookupRequired: boolean },
    ) {
      if (options.recoveryLookupRequired) {
        const existing = await client.findInvoiceByOid(snapshot.orderRef);
        if (existing) return existing;
      }
      return client.createInvoice(buildFakturowniaCreateInvoiceRequest(mapSnapshot(snapshot)));
    },
    correctionRecovery: {
      async createFullCorrection(snapshot, options) {
        const shortOid = options.correctionOid ?? deriveFakturowniaCorrectionOid(options.correctionRef);
        if (options.recoveryLookupRequired) {
          const lookupRefs = shortOid === options.correctionRef ? [shortOid] : [shortOid, options.correctionRef];
          let recovered: Awaited<ReturnType<typeof client.findInvoiceByOid>> = null;
          for (const oid of lookupRefs) {
            let existing: FakturowniaInvoiceResult | null;
            try {
              existing = await checkedCorrection(
                client.findInvoiceByOid(oid, "correction"), snapshot, options.correctedProviderInvoiceId, oid, true,
              );
            } catch (error) {
              // A retry has no record of the first credit and could accept a different one.
              if (!recovered || (error instanceof Error && "kind" in error && error.kind === "blocked")) throw error;
              correctionConflict("accounting_correction_recovery_incomplete");
            }
            if (existing) {
              if (recovered && (recovered.providerInvoiceId !== existing.providerInvoiceId
                || recovered.providerInvoiceNumber !== existing.providerInvoiceNumber)) {
                correctionConflict("accounting_correction_recovery_unknown");
              }
              recovered = existing;
            }
          }
          // Neither lookup proves that a prior write failed.
          if (!recovered) throw new Error("accounting_correction_recovery_unknown");
          return recovered;
        }
        return createCorrection(client, snapshot, {
          correctionReason: options.correctionReason,
          correctedProviderInvoiceId: options.correctedProviderInvoiceId,
          oid: shortOid,
        });
      },
    },
    async createFullCorrection(
      snapshot: AccountingDocumentProviderInvoiceSnapshot,
      options: { correctionReason: string; correctedProviderInvoiceId: string },
    ) {
      return createCorrection(client, snapshot, options);
    },
    async downloadInvoicePdf(providerInvoiceId: string) {
      return client.downloadInvoicePdf(providerInvoiceId);
    },
    async downloadGovernmentAttachment(providerInvoiceId: string, kind: "gov" | "gov_upo") {
      return client.downloadKsefAttachment(providerInvoiceId, kind);
    },
    async downloadKsefAttachment(providerInvoiceId: string, kind: "gov" | "gov_upo") {
      return client.downloadKsefAttachment(providerInvoiceId, kind);
    },
    async getGovernmentSubmissionStatus(providerInvoiceId: string) {
      const status = await client.getInvoiceKsefStatus(providerInvoiceId);
      return {
        status: status.ksefStatus,
        number: status.ksefNumber,
        raw: status.raw,
      };
    },
    async getInvoiceKsefStatus(providerInvoiceId: string) {
      return client.getInvoiceKsefStatus(providerInvoiceId);
    },
  };
}

// The one place the platform-neutral clearance flag becomes this provider's own
// national name. The E2-F4 rename stops here on purpose: inside an adapter the
// field really is about that provider's clearance system, and generalising a
// vendor's vocabulary would only hide which system a document is bound for.
function mapSnapshot(snapshot: AccountingDocumentProviderInvoiceSnapshot): FakturowniaInvoiceSnapshot {
  return {
    ...snapshot,
    ksefRequired: snapshot.governmentClearanceRequired === true,
  };
}

async function createCorrection(
  client: FakturowniaClient,
  snapshot: AccountingDocumentProviderInvoiceSnapshot,
  options: { correctionReason: string; correctedProviderInvoiceId: string; oid?: string },
) {
  const payload = buildFakturowniaCorrectionRequest({
    providerInvoiceId: options.correctedProviderInvoiceId,
    orderRef: snapshot.orderRef,
    reason: options.correctionReason,
    documentKind: snapshot.documentKind === "b2b_vat" ? "b2b_vat" : "b2c_named",
    ksefRequired: snapshot.governmentClearanceRequired === true,
    buyer: snapshot.buyer,
    ...(options.oid ? { oid: options.oid } : {}),
    lines: snapshot.lines.map((line) => ({
      name: line.name,
      quantityBefore: line.quantity,
      quantityAfter: 0,
      quantityUnit: line.quantityUnit,
      totalGrossBeforeMinor: lineGrossMinor(line),
      totalGrossAfterMinor: 0,
      vatRate: line.vatRate,
    })),
  });
  return checkedCorrection(client.createCorrection(payload), snapshot, options.correctedProviderInvoiceId, options.oid, false);
}

function lineGrossMinor(line: AccountingDocumentProviderInvoiceSnapshot["lines"][number]) {
  return line.totalGrossMinor ?? (line.unitGrossMinor ?? line.unitNetMinor) * line.quantity;
}

function deriveFakturowniaCorrectionOid(correctionRef: string): string {
  const digest = createHash("sha256").update(correctionRef).digest("hex");
  return `cor-${digest}`.slice(0, FAKTUROWNIA_MAX_OID_LENGTH);
}

function correctionConflict(message: string): never {
  throw Object.assign(new Error(message), { kind: "blocked" });
}

async function checkedCorrection<T extends FakturowniaInvoiceResult | null>(
  pending: Promise<T>,
  snapshot: AccountingDocumentProviderInvoiceSnapshot,
  parent: string,
  oid: string | undefined,
  recovery: boolean,
): Promise<T> {
  let result: T;
  try {
    result = await pending;
  } catch (error) {
    // Missing identity alone allows lookup. A known contradiction must
    // survive even if the next lookup omits the conflicting field.
    if (error instanceof MissingInvoiceIdError) {
      checkCorrectionReceipt(error.receipt, undefined, snapshot, parent, oid, false);
    }
    throw error;
  }
  if (result) checkCorrectionReceipt(result.raw, result.providerInvoiceId, snapshot, parent, oid, recovery);
  return result;
}

function checkCorrectionReceipt(
  raw: Record<string, unknown>,
  providerInvoiceId: string | undefined,
  snapshot: AccountingDocumentProviderInvoiceSnapshot,
  parent: string,
  oid: string | undefined,
  recovery: boolean,
): void {
  // A sparse create receipt is valid. Lookup must identify the original
  // document, and neither path may discard a conflicting second parent.
  const parents = ["from_invoice_id", "invoice_id"].filter(key => key in raw);
  if (((recovery || "kind" in raw) && raw.kind !== "correction")
    || (recovery && !parents.length)
    || parents.some(key => !matchesId(raw[key], parent))) {
    correctionConflict("accounting_correction_parent_mismatch");
  }
  if ((raw.id != null && typeof raw.id === "object")
    || (providerInvoiceId !== undefined && (!providerInvoiceId.trim() || providerInvoiceId === parent
    || ("id" in raw && !matchesId(raw.id, providerInvoiceId))))
    || (oid !== undefined && (recovery || "oid" in raw) && raw.oid !== oid)) {
    correctionConflict("accounting_correction_recovery_unknown");
  }
  if ("currency" in raw && raw.currency !== snapshot.currency) correctionConflict("accounting_correction_currency_mismatch");
  if ("price_gross" in raw) {
    // The correction zeroes all positions. Parse the signed decimal without
    // rounding a fractional cent or multiplying a floating-point amount.
    const value = raw.price_gross;
    const match = (typeof value === "number" || typeof value === "string")
      ? /^-(\d+)(?:\.(\d{1,2})0*)?$/u.exec(String(value)) : null;
    const gross = snapshot.lines.reduce((sum, line) => sum + lineGrossMinor(line), 0);
    if (!match || !Number.isSafeInteger(gross) || Number(match[1] + (match[2] ?? "").padEnd(2, "0")) !== gross) {
      correctionConflict("accounting_correction_amount_mismatch");
    }
  }
}

function matchesId(value: unknown, expected: string): boolean {
  return (typeof value === "string" || Number.isSafeInteger(value)) && String(value) === expected;
}
