import { z } from "zod";
import type { SizedEditRequest } from "./contracts/sizedEdit.js";
import { SIZED_PARCEL_LEVER_KIND } from "./sizedParcelLever.js";

const line = z.object({ variantId: z.uuid(), qty: z.number().int().positive() }).strict();
const schema = z.object({ subscriptionId: z.uuid(), planDays: z.number().int().positive(),
  base: z.array(line).min(1), addons: z.array(line).default([]),
  expectedTemplateVersion: z.number().int().positive().optional(), acceptedQuoteHash: z.string().regex(/^[a-f0-9]{64}$/u).optional() }).strict();
const acceptance = { subscriptionId: z.uuid(), expectedTemplateVersion: z.number().int().positive().optional(),
  acceptedQuoteHash: z.string().regex(/^[a-f0-9]{64}$/u).optional() };
const exactSchema = z.discriminatedUnion("action", [
  z.object({ ...acceptance, action: z.literal("swap_base_line"), fromVariantId: z.uuid(), toVariantId: z.uuid() }).strict(),
  z.object({ ...acceptance, action: z.literal("add_addon"), variantId: z.uuid(), qty: z.number().int().positive() }).strict(),
  z.object({ ...acceptance, action: z.literal("update_addon_quantity"), variantId: z.uuid(), qty: z.number().int().positive() }).strict(),
  z.object({ ...acceptance, action: z.literal("remove_addon"), variantId: z.uuid() }).strict(),
  z.object({ ...acceptance, action: z.literal("update_plan_length"), planDays: z.number().int().positive() }).strict(),
  z.object({ ...acceptance, action: z.literal("update_base_mix"), base: z.array(line).min(1) }).strict(),
  z.object({ ...acceptance, action: z.literal("update_portion"), portionMode: z.string().min(1) }).strict(),
]);
const classicRequest = z.union([schema, exactSchema]);
export function parseClassicEdit(input: unknown) {
  const result = classicRequest.safeParse(input);
  if (!result.success) throw new Error("subscription_reprice_invalid_request");
  return result.data;
}
const uuid = z.uuid().transform(value => value.toLowerCase());
const sizedLine = z.object({ variantId: uuid, qty: z.number().int().positive() }).strict();
const sizedAcceptance = { subscriptionId: uuid, expectedTemplateVersion: z.number().int().positive().optional(), acceptedQuoteHash: z.string().regex(/^[a-f0-9]{64}$/u).optional() };
const constraint = z.record(z.string(), z.unknown());
const parcel = z.object({ kind: z.literal(SIZED_PARCEL_LEVER_KIND), value: z.object({ coreLines: z.array(sizedLine).min(1), optInToSized: z.literal(true).optional() }).strict() }).strict();
const sizedRequest = z.discriminatedUnion("action", [
  z.object({ ...sizedAcceptance, action: z.literal("resize_bundle"), cadenceDays: z.number().int().positive(), compositionConstraint: constraint,
    resizeLever: z.union([parcel, z.object({ kind: z.literal("portionMode"), value: z.object({ portionMode: z.string().min(1), planDays: z.number().int().positive() }).strict() }).strict()]) }).strict(),
  z.object({ ...sizedAcceptance, action: z.literal("update_bundle"), coreLines: z.array(sizedLine).min(1),
    addonLines: z.array(sizedLine).optional(), cadenceDays: z.number().int().positive().optional(), compositionConstraint: constraint }).strict(),
  z.object({ ...sizedAcceptance, action: z.literal("update_base_mix"), base: z.array(sizedLine).min(1) }).strict(),
  z.object({ ...sizedAcceptance, action: z.literal("update_plan_length"), planDays: z.number().int().positive() }).strict(),
  z.object({ ...sizedAcceptance, action: z.literal("update_portion"), portionMode: z.string().min(1) }).strict(),
  z.object({ ...sizedAcceptance, action: z.literal("add_addon"), variantId: uuid, qty: z.number().int().positive() }).strict(),
  z.object({ ...sizedAcceptance, action: z.literal("update_addon_quantity"), variantId: uuid, qty: z.number().int().positive() }).strict(),
  z.object({ ...sizedAcceptance, action: z.literal("remove_addon"), variantId: uuid }).strict(),
]);
export function parseSizedEdit(input: unknown): SizedEditRequest {
  const result = sizedRequest.safeParse(input);
  if (!result.success) throw new Error("subscription_reprice_invalid_request");
  return result.data;
}

/** Stored edit identity is exact in either existing parser; never reconstruct
 * a historical rewrite using mutable graduation or offer facts. */
export function editReceiptCommands(input: unknown, clientId: string) {
  const classic = classicRequest.safeParse(input), sized = sizedRequest.safeParse(input);
  return [classic, sized].flatMap(result => {
    if (!result.success) return [];
    const { subscriptionId, ...payload } = result.data;
    const action = "action" in payload ? payload.action : "update_package_template";
    return [{ clientId, subscriptionId, action, payload }];
  });
}
