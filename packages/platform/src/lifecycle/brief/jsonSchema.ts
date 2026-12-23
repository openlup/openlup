import { z } from "zod";
import { frozenJsonSchema } from "../storefrontVerdictSchema.js";
import { briefSchema, productFile, productList } from "./schema.js";

/**
 * The brief's JSON Schema (draft-07), as data. Frozen. It covers the shape of
 * each field. `checkStoreBrief` can still refuse a brief that passes, because it
 * also checks files, the content of a value and rules between fields.
 *
 * @experimental
 */
export const storeBriefJsonSchema: Readonly<Record<string, unknown>> = frozenJsonSchema(
  briefSchema.extend({ products: z.union([productList, productFile]) }));
