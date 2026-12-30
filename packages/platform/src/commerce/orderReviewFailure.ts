import type { OrderReviewFailure } from "./orderReviewContracts.js";

export function orderReviewFailure(code: string | undefined): OrderReviewFailure {
  if (code === "order_review_conflict" || code === "23505") return { kind: "conflict" };
  if (code === "order_review_invalid" || code === "22023") return { kind: "invalid" };
  return { kind: "unavailable" };
}
