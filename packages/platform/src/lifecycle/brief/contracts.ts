/** Where a finding is. `pointer` always addresses the whole brief, also for a product read from a file. @experimental */
export type StoreBriefLocation = {
  /** The brief, or the product file that was read, as the brief names it. */
  file: string;
  /** Row and column of a CSV product file; the header is row 1. Otherwise `null`. */
  row: number | null;
  /** Only a known column name. For an unknown column, `observed` gives its number. */
  column: string | null;
  /** RFC 6901 JSON Pointer with camelCase names. Empty for the whole brief. For an unknown field, the object that holds it. */
  pointer: string;
};

/** One problem and how to repair it. It never repeats refused text, because that could be a secret. `code` is an open set that starts with `brief_`. @experimental */
export type StoreBriefFinding = {
  code: string;
  severity: "error";
  location: StoreBriefLocation;
  observed: string;
  cause: string;
  fix: string;
  recheck: string;
};

/** One purchase mode permitted by a checked brief. @experimental */
export type StoreBriefPurchaseMode = "one_time" | "subscription";

/** Commercial profile derived from a checked brief's plans, offer and product purchase modes. @experimental */
export type StoreBriefCommercialProfile = "one_time_only" | "one_time_with_subscriptions" | "subscription_first";

/** One return reason of a checked brief. @experimental */
export type StoreBriefReturnReason = { code: string; label: string };

/** One product of a checked brief. An absent `gtin` means that the product has none. @experimental */
export type StoreBriefProduct = {
  slug: string;
  sku: string;
  name: string;
  description: string;
  details: string;
  contents: string;
  priceMinor: number;
  subscribable: boolean;
  oneTime?: boolean | undefined;
  permittedPurchaseModes?: StoreBriefPurchaseMode[] | undefined;
  stock: number;
  netWeightG: number;
  gtin?: string | undefined;
  image?: string | undefined;
  imageAlt?: string | undefined;
  warning?: string | undefined;
};

/** A checked `openlup.brief/v1` in normal form: products inline, amounts in minor units, defaults filled in. @experimental */
export type StoreBrief = {
  format: "openlup.brief/v1";
  store: { id: string; mode: "demo" | "test_store" };
  brand: {
    name: string;
    strapline: string;
    description: string;
    supportEmail: string;
    colors: { ink: string; paper: string; accent: string; accentInk: string; border: string };
    hero: { image?: string | undefined; alt: string; title: string; body: string };
  };
  market: { country: "US"; currency: "USD"; locale: "en"; timezone: string };
  products: StoreBriefProduct[];
  plans?: { cadencesDays: number[]; defaultCadenceDays: number; discountBps: number } | undefined;
  offer?: {
    profile: StoreBriefCommercialProfile;
    leadingMode: StoreBriefPurchaseMode;
    permittedPurchaseModes: StoreBriefPurchaseMode[];
  } | undefined;
  shipping: { flatMinor: number; freeFromMinor?: number | undefined };
  returns?: { days?: number | undefined; reasons?: StoreBriefReturnReason[] | undefined } | undefined;
  tax: { mode: "not_calculated_test_only" | "us_exclusive_test_table" };
  providers: { payments: string; email: string; tax: string; shipping: string };
  /** Intended initial operator identity only; naming an operator in a brief never grants access on its own. */
  operator?: { email: string } | undefined;
  target: { kind: "local" | "server"; publicOrigin?: string | undefined };
};

/** One image file as the check read it. Compare the digest before you use the file, because it can change after the check. @experimental */
export type StoreBriefImage = { sha256: string; bytes: number; format: "jpeg" | "png" | "webp" | "avif" };

/** The result of one check, ready for `JSON.stringify`. `images` has each image file once, by its path in the brief. At most 100 findings are listed; `omittedFindings` counts the rest. @experimental */
export type StoreBriefReport =
  | { formatVersion: 1; status: "valid"; brief: StoreBrief; images: Record<string, StoreBriefImage>; findings: []; omittedFindings: 0 }
  | { formatVersion: 1; status: "refused"; brief: null; findings: StoreBriefFinding[]; omittedFindings: number };
