import { platformCurrencySchema } from "../../lib/currency/platformCurrency.js";
import { createCommerceQuotePrimitives } from "@openlup/platform/pricing/browser";

const primitives = createCommerceQuotePrimitives(platformCurrencySchema);
export const { commerceTaxCountrySchema, commerceTaxCategorySchema, commerceTaxLegalBasisSchema, commerceSkuSchema } = primitives;
// Keep the exact host schema type: the existing pricing factory widens input.
export const commerceCurrencySchema = platformCurrencySchema;
export const commerceMoneySchema = primitives.commerceMoneySchema.extend({ currency: commerceCurrencySchema });
