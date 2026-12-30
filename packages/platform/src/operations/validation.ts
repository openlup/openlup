import { z, type ZodType } from "zod";
z.config({ jitless: true });
export { z };

/** Project a tool contract as inline Draft 7 JSON Schema. */
export function toolInputSchema(schema: ZodType, io: "input" | "output" = "input"): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: "draft-07", io, reused: "inline" });
}
