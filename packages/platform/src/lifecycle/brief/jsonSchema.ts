import { z } from "zod";
import { frozenJsonSchema } from "../storefrontVerdictSchema.js";
import { briefSchema, productFile, productList } from "./schema.js";

/**
 * The brief's JSON Schema (draft-07), as data. Frozen. It covers the shape of
 * each field; `checkStoreBrief` also checks files and rules between fields.
 *
 * @experimental
 */
export const storeBriefJsonSchema: Readonly<Record<string, unknown>> = frozenJsonSchema(
  briefSchema.extend({ products: z.union([productList, productFile]) }));
