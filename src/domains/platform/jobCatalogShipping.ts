import type { JobCatalogEntry } from "./observabilityContracts.js";

export const SHIPPING_JOB_CATALOG: readonly JobCatalogEntry[] = [
  {
    jobName: "carrier-tracking-sweep",
    owner: "platform/fulfillment",
    severity: "p2",
    expectedEverySeconds: 60 * 60,
    startGraceSeconds: 30 * 60,
    finishGraceSeconds: 15 * 60,
    runbookUrl: "/docs/platform/RUNTIME_AND_SELF_HOSTING.md",
    alertChannels: ["webhook"],
    requiresFlag: "CARRIER_TRACKING_SWEEP_ENABLED",
  },
];
