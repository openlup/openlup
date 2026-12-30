/**
 * Pre-formatted server quote offer facts for Schema.org `Offer` structured data.
 * Callers pass formatted strings derived from the server quote/view so marketing SEO
 * helpers remain pure and free of pricing math.
 */
export interface ProductOfferFacts {
  mode: "one_time" | "subscription";
  price: string;
  priceCurrency: string;
  availability: "InStock" | "OutOfStock" | "PreOrder";
  url: string;
  recurringPrice?: string;
  billingDurationDays?: number;
  shippingDetailsId?: string;
  returnPolicyId?: string;
}
