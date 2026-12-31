import { z } from 'zod';
import { orderReviewModerationSchema, orderReviewReadResultSchema, orderReviewSchema } from '@openlup/platform/commerce/read-contracts';
import { acquisitionCaseProjectionSchema, partnerAcquisitionListResponseSchema, partnerAcquisitionTransitionResponseSchema } from '@openlup/platform/marketing/read-contracts';

const text = z.string();
const partnerTransition = ['contacted', 'qualified', 'disqualified', 'closed_won', 'closed_lost'] as const;

export const acquisitionInput = z.strictObject({
  email: text.max(254).refine(value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value.trim())),
  consent: z.literal(true), addressChoiceId: text, locale: text,
});
export const acquisitionReceipt = z.object({ caseRef: acquisitionCaseProjectionSchema.shape.caseRef });
export const partnerReceipt = z.object({ caseRef: partnerAcquisitionTransitionResponseSchema.shape.acquisitionCase.shape.caseRef });
export const partnerInput = z.object({ company: text, country: text, firstName: text, lastName: text, email: text,
  phone: text.nullish(), notes: text.nullish() });
export const partnerTransitionInput = z.object({ id: text, expectedVersion: z.int(), status: z.enum(partnerTransition) });
export const partnersResult = partnerAcquisitionListResponseSchema;
// The starter sends the native port's case projection directly.
export const partnerTransitionResult = partnerAcquisitionTransitionResponseSchema.shape.acquisitionCase;
export function partnerTransitionWire(input: Record<string, unknown>) {
  const request = partnerTransitionInput.safeParse(input);
  return request.success ? partnerTransitionResult.refine(value => value.caseRef === request.data.id
    && value.status === request.data.status && value.version === request.data.expectedVersion + 1) : z.never();
}

// Keep grant presence distinct from the native read and submit grant-format decisions.
const rating = z.int().min(1).max(5);
export const reviewReadInput = z.object({ grant: text.min(1) });
export const reviewSubmitInput = reviewReadInput.extend({ rating, comment: text.optional() });
export const reviewModerationInput = orderReviewModerationSchema.pick({ reviewRef: true, action: true }).strip();
export const reviewResult = orderReviewSchema;
export const reviewReadResult = orderReviewReadResultSchema;
export const reviewsResult = z.object({ items: z.array(reviewResult), nextCursor: text.optional() });

export function reviewModerationWire(input: Record<string, unknown>) {
  const request = reviewModerationInput.safeParse(input);
  return request.success ? reviewResult.refine(value => value.reviewRef === request.data.reviewRef
    && value.moderation === (request.data.action === 'publish' ? 'visible' : 'hidden')) : z.never();
}
