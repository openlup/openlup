import type { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import {
  type CreateQuoteResponse,
  type CommerceQuotePricingComponent,
} from "./contracts/quote.js";
import {
  CommerceQuoteSnapshotError,
  type CommerceQuotePort,
  type CommerceQuoteSnapshotVerifierPort,
} from "./quotePorts.js";
import { projectPublicQuoteSnapshot } from "./catalogFactsProvenance.js";
import { createExpectedQuote } from "./commerceQuoteSnapshotExpect.js";

export function createDbBackedCommerceQuoteSnapshotVerifier<Request, Response extends CreateQuoteResponse>(
  quotePort: CommerceQuotePort<Request, Response>,
  quoteRequestFromSnapshot: (snapshot: Response) => Request,
  createQuoteResponseSchema: z.ZodType<Response>,
): CommerceQuoteSnapshotVerifierPort<Response> {
  async function verifyAndEnrich(snapshot: Response): Promise<Response> {
    const publicSnapshot = projectPublicQuoteSnapshot(snapshot);
    const expected = await createExpectedQuote(
      quotePort.createServerAuthoritativeQuote
        ? { createQuote: quotePort.createServerAuthoritativeQuote.bind(quotePort) }
        : quotePort,
      quoteRequestFromSnapshot(publicSnapshot),
      {
        invalidResponseMessage: "Commerce DB-backed quote verifier returned invalid response",
        catalogMismatchMessage:
          "Commerce quote snapshot does not match current DB-backed catalog pricing",
      },
      createQuoteResponseSchema,
    );
    if (isDeepStrictEqual(publicSnapshot, projectPublicQuoteSnapshot(expected))) return expected;

    // An older snapshot can lack the fallback adjustment. Compare against exactly
    // what the same quote would have returned before the adjustment existed, and
    // retain those bytes for order-draft replay while keeping trusted server facts.
    const historical = historicalFallbackSnapshot(expected);
    if (historical && isDeepStrictEqual(publicSnapshot, projectPublicQuoteSnapshot(historical))) return historical;

    throw new CommerceQuoteSnapshotError(
      "QUOTE_SNAPSHOT_MISMATCH",
      "Commerce quote snapshot does not match current DB-backed catalog pricing",
      {
        reason: "snapshot_does_not_match_db_backed_quote",
        skus: publicSnapshot.quote.lines.map((line) => line.sku),
      },
    );
  }

  return {
    verifyQuoteSnapshot: verifyAndEnrich,
  };
}

function isFallbackAdjustment(component: CommerceQuotePricingComponent): boolean {
  return component.scope === "line" && component.componentType === "mode_discount"
    && component.reasonCode === "subscription_price_fallback";
}

function historicalFallbackSnapshot<Response extends CreateQuoteResponse>(expected: Response): Response | null {
  const { quote } = expected;
  if (!quote.pricingComponents?.some(isFallbackAdjustment)) return null;
  return {
    ...expected,
    quote: {
      ...quote,
      pricingComponents: quote.pricingComponents.filter((component) => !isFallbackAdjustment(component)),
      lines: quote.lines.map((line) => line.pricingComponents
        ? { ...line, pricingComponents: line.pricingComponents.filter((component) => !isFallbackAdjustment(component)) }
        : line),
    },
  };
}
