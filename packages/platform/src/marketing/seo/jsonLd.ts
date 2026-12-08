import type { OrganizationFacts } from "../contracts/contactLegal.js";
import { isRestrictedCirculationNumber } from "./restrictedCirculationNumber.js";

export type JsonLdNode = Record<string, unknown> & { "@context"?: string; "@id"?: string };

export function jsonLdGraph(...nodes: JsonLdNode[]) {
  const seen = new Set<string>();
  const graph = nodes.flatMap(({ "@context": _context, ...node }) => {
    if (node["@id"] && seen.has(node["@id"] as string)) return [];
    if (node["@id"]) seen.add(node["@id"] as string);
    return [node];
  });
  return { "@context": "https://schema.org", "@graph": graph };
}

export function entityIds(origin: string) {
  const site = origin.replace(/\/$/, "");
  return {
    organization: `${site}/#organization`,
    website: `${site}/#website`,
    brand: `${site}/#brand`,
  };
}

export function organizationLd(origin: string, type: "Organization" | "OnlineStore", facts: OrganizationFacts) {
  return {
    "@context": "https://schema.org",
    "@id": entityIds(origin).organization,
    "@type": type,
    name: facts.name,
    legalName: facts.legalName,
    url: facts.url,
    logo: {
      "@type": "ImageObject",
      url: facts.logo.url,
      contentUrl: facts.logo.contentUrl,
      width: facts.logo.width,
      height: facts.logo.height,
    },
    email: facts.email,
    vatID: facts.vatID,
    taxID: facts.taxID,
    areaServed: facts.areaServed,
    sameAs: facts.sameAs,
    contactPoint: {
      "@type": "ContactPoint",
      email: facts.contactPoint.email,
      contactType: facts.contactPoint.contactType,
      availableLanguage: facts.contactPoint.availableLanguage,
    },
    address: {
      "@type": "PostalAddress",
      streetAddress: facts.address.streetAddress,
      addressLocality: facts.address.addressLocality,
      postalCode: facts.address.postalCode,
      addressRegion: facts.address.addressRegion,
      addressCountry: facts.address.addressCountry,
    },
  };
}

export function brandLd(origin: string, name: string, url: string) {
  return { "@context": "https://schema.org", "@id": entityIds(origin).brand, "@type": "Brand", name, url };
}

export function websiteLd(origin: string, name: string, url: string, inLanguage: string[]) {
  return {
    "@context": "https://schema.org",
    "@id": entityIds(origin).website,
    "@type": "WebSite",
    name,
    url,
    inLanguage,
    publisher: { "@id": entityIds(origin).organization },
  };
}

export function contactPageLd(origin: string, pageUrl: string) {
  return {
    "@context": "https://schema.org",
    "@id": `${pageUrl.replace(/\/$/, "")}#webpage`,
    "@type": "ContactPage",
    url: pageUrl,
    publisher: { "@id": entityIds(origin).organization },
    mainEntity: { "@id": entityIds(origin).organization },
  };
}

export interface NetContent { unscaled: number; scale: number; unit: string }

export function schemaWeight(netContent: NetContent) {
  const { unscaled, scale, unit } = netContent;
  const unitCode = unit === "GRAM" || unit === "G" ? "GRM" : unit;
  return { "@type": "QuantitativeValue", value: unscaled / 10 ** scale, unitCode };
}

export interface ProductFacts {
  url: string;
  name: string;
  inLanguage: string;
  brandName: string;
  category?: string;
  images: string[];
  sku?: string;
  gtin13?: string;
  netContent?: NetContent;
}

export function productLd(origin: string, product: ProductFacts) {
  return {
    "@context": "https://schema.org",
    "@id": `${product.url.replace(/\/$/, "")}#product`,
    "@type": "Product",
    name: product.name,
    inLanguage: product.inLanguage,
    brand: { "@id": entityIds(origin).brand, "@type": "Brand", name: product.brandName },
    manufacturer: { "@id": entityIds(origin).organization },
    ...(product.category !== undefined ? { category: product.category } : {}),
    image: product.images,
    ...(product.sku !== undefined ? { sku: product.sku } : {}),
    ...(product.gtin13 !== undefined && !isRestrictedCirculationNumber(product.gtin13) ? { gtin13: product.gtin13 } : {}),
    ...(product.netContent ? { weight: schemaWeight(product.netContent) } : {}),
    url: product.url,
  };
}

/**
 * Pre-formatted server quote offer facts for Schema.org `Offer` structured data.
 * Callers pass formatted strings derived from the server quote/view so marketing SEO
 * helpers remain pure and free of pricing math.
 *
 * @experimental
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

const DECIMAL_PRICE = /^\d+(?:\.\d{1,4})?$/u;
const ISO_CURRENCY = /^[A-Z]{3}$/u;

function assertProductOfferFacts(offer: ProductOfferFacts, index: number): void {
  const prefix = `productWithOffersLd: offer[${index}]`;
  const price = offer.price.trim();
  const currency = offer.priceCurrency.trim();
  if (!DECIMAL_PRICE.test(price)) throw new TypeError(`${prefix} price must be a non-negative decimal string.`);
  if (!ISO_CURRENCY.test(currency)) throw new TypeError(`${prefix} priceCurrency must be a 3-letter uppercase ISO currency code.`);
  if (offer.url.trim().length === 0) throw new TypeError(`${prefix} url must be a non-empty string.`);
  if (offer.mode === "subscription") {
    const recurring = offer.recurringPrice?.trim() ?? "";
    if (!DECIMAL_PRICE.test(recurring)) throw new TypeError(`${prefix} recurringPrice must be a non-negative decimal string for subscription offers.`);
    if (!Number.isInteger(offer.billingDurationDays) || (offer.billingDurationDays ?? 0) <= 0) {
      throw new TypeError(`${prefix} billingDurationDays must be a positive integer for subscription offers.`);
    }
  }
}

/**
 * Schema.org `UnitPriceSpecification` node emitted for subscription offer pricing.
 *
 * @experimental
 */
export interface UnitPriceSpecificationLd {
  "@type": "UnitPriceSpecification";
  price: string;
  priceCurrency: string;
  priceType?: string;
  referenceQuantity?: { "@type": "QuantitativeValue"; value: number; unitCode: "DAY" };
  billingDuration?: number;
}

/**
 * Schema.org `Offer` node emitted by `productWithOffersLd`.
 *
 * @experimental
 */
export interface ProductOfferLd {
  "@type": "Offer";
  "@id": string;
  price: string;
  priceCurrency: string;
  availability: string;
  url: string;
  priceSpecification?: UnitPriceSpecificationLd[];
  shippingDetails?: { "@id": string };
  hasMerchantReturnPolicy?: { "@id": string };
}

/**
 * Build a Schema.org `Product` node carrying quoted `Offer` entries per purchase mode.
 *
 * @experimental
 */
export function productWithOffersLd(
  origin: string,
  product: ProductFacts,
  offers: readonly ProductOfferFacts[],
): ReturnType<typeof productLd> & { offers: ProductOfferLd[] } {
  if (!Array.isArray(offers) || offers.length === 0) {
    throw new TypeError("productWithOffersLd: at least one quoted offer is required.");
  }
  const baseUrl = product.url.replace(/\/$/, "");
  return {
    ...productLd(origin, product),
    offers: offers.map((offer, index): ProductOfferLd => {
      assertProductOfferFacts(offer, index);
      const price = offer.price.trim();
      const priceCurrency = offer.priceCurrency.trim();
      const url = offer.url.trim();
      const recurringSpec: { priceSpecification?: UnitPriceSpecificationLd[] } = offer.mode === "subscription" ? {
        priceSpecification: [
          ...(offer.recurringPrice!.trim() !== price ? [{
            "@type": "UnitPriceSpecification" as const,
            price,
            priceCurrency,
            priceType: "https://schema.org/SalePrice",
          }] : []),
          {
            "@type": "UnitPriceSpecification" as const,
            price: offer.recurringPrice!.trim(),
            priceCurrency,
            referenceQuantity: { "@type": "QuantitativeValue" as const, value: 1, unitCode: "DAY" as const },
            billingDuration: offer.billingDurationDays!,
          },
        ],
      } : {};
      return {
        "@type": "Offer",
        "@id": `${baseUrl}#offer-${offer.mode}-${index}`,
        price,
        priceCurrency,
        availability: `https://schema.org/${offer.availability}`,
        url,
        ...recurringSpec,
        ...(offer.shippingDetailsId ? { shippingDetails: { "@id": offer.shippingDetailsId } } : {}),
        ...(offer.returnPolicyId ? { hasMerchantReturnPolicy: { "@id": offer.returnPolicyId } } : {}),
      };
    }),
  };
}

const pageEntityId = (pageUrl: string, fragment: string) => `${pageUrl.replace(/\/$/, "")}#${fragment}`;

export function faqPageLd(faqs: { question: string; answer: string }[], pageUrl: string) {
  return {
    "@context": "https://schema.org",
    "@id": pageEntityId(pageUrl, "faq"),
    "@type": "FAQPage",
    mainEntity: faqs.map((faq) => ({
      "@type": "Question",
      name: faq.question,
      acceptedAnswer: { "@type": "Answer", text: faq.answer },
    })),
  };
}

export function breadcrumbLd(items: { name: string; url?: string }[], pageUrl: string) {
  return {
    "@context": "https://schema.org",
    "@id": pageEntityId(pageUrl, "breadcrumb"),
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: item.name,
      ...(item.url ? { item: item.url } : {}),
    })),
  };
}
