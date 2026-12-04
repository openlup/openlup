import { expect, it } from "vitest";
import { resolveRecoveryDestination as packageResolve } from "@openlup/platform/commerce";
import { resolveRecoveryDestination as portResolve } from "./recoveryDestinationPorts.js";

it("binds the reference entrypoint to the single package recovery policy", () => {
  expect(portResolve).toBe(packageResolve);
});
