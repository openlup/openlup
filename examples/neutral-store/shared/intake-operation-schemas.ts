import { z } from 'zod';
import { orderReviewModerationSchema, orderReviewReadResultSchema, orderReviewSchema } from '@openlup/platform/commerce';
import { partnerAcquisitionListResponseSchema, partnerAcquisitionTransitionResponseSchema } from '@openlup/platform/marketing';

const text = z.string();
const partnerTransition = ['contacted', 'qualified', 'disqualified', 'closed_won', 'closed_lost'] as const;

export const acquisitionInput = z.strictObject({
  email: text.max(254).refine(value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value.trim())),
  consent: z.literal(true), addressChoiceId: text, locale: text,
});
export const intakeReceipt = z.object({ caseRef: text.min(1) });
export const partnerInput = z.object({ company: text, country: text, firstName: text, lastName: text, email: text,
  phone: text.nullish(), notes: text.nullish() });
export const partnerTransitionInput = z.object({ id: text, expectedVersion: z.int(), status: z.enum(partnerTransition) });
export const partnersResult = partnerAcquisitionListResponseSchema;
// The starter sends the native port's case projection directly.
export const partnerTransitionResult = partnerAcquisitionTransitionResponseSchema.shape.acquisitionCase;

// Keep grant presence distinct from the native read and submit grant-format decisions.
const rating = z.int().min(1).max(5);
export const reviewReadInput = z.object({ grant: text.min(1) });
export const reviewSubmitInput = reviewReadInput.extend({ rating, comment: text.optional() });
export const reviewModerationInput = orderReviewModerationSchema.pick({ reviewRef: true, action: true }).strip();
export const reviewResult = orderReviewSchema;
export const reviewReadResult = orderReviewReadResultSchema;
export const reviewsResult = z.object({ items: z.array(reviewResult), nextCursor: text.optional() });
