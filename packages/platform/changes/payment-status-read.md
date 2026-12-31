- Payment status readers can validate their request and response without loading checkout or quote schemas.

Migration: Keep `createCheckoutResponseSchemas` for the combined result. For separate browser reads, use `createPaymentStatusSchemas` from the experimental `@openlup/platform/commerce/read-contracts` entry. Supply the same client action, intent status, attempt status and failure display validators. Use experimental `createCheckoutResponseSchema` from `@openlup/platform/commerce` with the quote, quote expectation and client action validators for checkout alone.
