import { z } from "../../lib/validation/zod.js";

export const adminUserRoleSchema = z.enum(["admin", "distributor"]);

export const adminPlatformMeResponseSchema = z.object({
  isAdmin: z.boolean(),
  role: adminUserRoleSchema.nullable(),
});

export const adminMagicLinkResponseSchema = z
  .object({
    accepted: z.literal(true),
  })
  .strict();

export type AdminPlatformMeResponse = z.infer<typeof adminPlatformMeResponseSchema>;
export type AdminMagicLinkResponse = z.infer<typeof adminMagicLinkResponseSchema>;
