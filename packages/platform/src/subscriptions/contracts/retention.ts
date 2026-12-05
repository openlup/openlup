/** @experimental Dated presets supported by the managed customer command. */
export type ManagedDatedPausePreset = "2_weeks" | "1_month" | "2_months";

/** @experimental Attribution vocabulary for managed retention outcomes. */
export type ManagedRetentionOfferKind =
  | "pause" | "skip" | "reschedule" | "plan_length" | "recipe_mix" | "support_callback"
  | "slide" | "package_edit" | "address" | "support_contact" | "retention_discount";

/** @experimental Customer date edits on the current pause window. */
export type SubscriptionPauseResumeDate = { action: "set_pause_resume_date" } & (
  | { mode: "set"; pausePreset: ManagedDatedPausePreset }
  | { mode: "extend"; pausePreset?: never }
);

/** @experimental Customer date edits on the current managed pause window. */
export type ManagedPauseResumeDateAction = SubscriptionPauseResumeDate & {
  idempotencyKey: string;
  subscriptionId: string;
};
