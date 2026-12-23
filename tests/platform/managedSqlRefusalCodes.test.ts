import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
// eslint-disable-next-line no-restricted-imports -- repeat Core's generator check for a change that runs no package checks
import { readManagedSqlRefusals, renderManagedSqlRefusals } from "../../packages/core/scripts/documentation-managed-sql-refusals.ts";

// A root test, because a change to the managed migrations alone does not run the package checks.
it("documents each code that the generator reads from the managed migrations", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const page = readFileSync(`${root}/packages/core/docs/guide/reference/refusal-codes.md`, "utf8");
  expect(page).toContain(renderManagedSqlRefusals(readManagedSqlRefusals(root)).trim());
});
