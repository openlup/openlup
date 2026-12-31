import { z } from "zod";
z.config({ jitless: true });
export { z };

// A bare re-export can bypass this module in a tree-shaken browser build.
// Use a local binding for the public sellable schemas so initialization runs.
export const catalogZod = z;
