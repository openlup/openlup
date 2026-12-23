import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { readManagedSqlRefusals, renderManagedSqlRefusals } from "../../packages/core/scripts/documentation-managed-sql-refusals.ts";

// A root test, because a change to the managed migrations alone does not run the package checks.
it("documents every code that the managed migrations raise", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const page = readFileSync(`${root}/packages/core/docs/guide/reference/refusal-codes.md`, "utf8");
  expect(page).toContain(renderManagedSqlRefusals(readManagedSqlRefusals(root)).trim());
});
