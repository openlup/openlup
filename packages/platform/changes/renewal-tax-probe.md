- Add experimental `verifyRenewalTaxProbe` to `@openlup/platform/tax/stripe` for checking a US test renewal against an independently attested tax interval. The check cannot schedule or charge a payment.

Migration: Keep existing calls to `compareTaxRecalculationProbe` unchanged. The declaration reports now include the internal comparison result shared by both checks. To check a separately attested renewal window, import `verifyRenewalTaxProbe` from `@openlup/platform/tax/stripe`. No database or configuration changes are required.
