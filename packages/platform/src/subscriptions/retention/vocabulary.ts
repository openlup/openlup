/** @experimental Dated presets in the order of the managed pause-window CHECK. */
export const MANAGED_DATED_PAUSE_PRESETS = Object.freeze(["2_weeks", "1_month", "2_months"] as const);

/** @experimental Presets in the order of the managed pause-window CHECK. */
export const MANAGED_PAUSE_PRESETS = Object.freeze([...MANAGED_DATED_PAUSE_PRESETS, "indefinite"] as const);

/** @experimental A preset accepted by the managed pause window. */
export type ManagedPausePreset = typeof MANAGED_PAUSE_PRESETS[number];

/** @experimental Modes of the managed set_pause_resume_date command, in declaration order. */
export const MANAGED_PAUSE_RESUME_DATE_MODES = Object.freeze(["set", "extend"] as const);

/** @experimental Managed retention attribution kinds, in declaration order. */
export const MANAGED_RETENTION_OFFER_KINDS = Object.freeze([
  "pause", "skip", "reschedule", "plan_length", "recipe_mix", "support_callback",
  "slide", "package_edit", "address", "support_contact", "retention_discount",
] as const);

/** @experimental Check for a dated managed pause preset. */
export function isManagedDatedPausePreset(value: unknown): value is typeof MANAGED_DATED_PAUSE_PRESETS[number] {
  return MANAGED_DATED_PAUSE_PRESETS.some(preset => preset === value);
}

/** @experimental Check for any managed pause preset. */
export function isManagedPausePreset(value: unknown): value is ManagedPausePreset {
  return MANAGED_PAUSE_PRESETS.some(preset => preset === value);
}

/** @experimental Check for a managed pause-resume-date mode. */
export function isManagedPauseResumeDateMode(value: unknown): value is typeof MANAGED_PAUSE_RESUME_DATE_MODES[number] {
  return MANAGED_PAUSE_RESUME_DATE_MODES.some(mode => mode === value);
}

/** @experimental Check for a managed retention attribution kind. */
export function isManagedRetentionOfferKind(value: unknown): value is typeof MANAGED_RETENTION_OFFER_KINDS[number] {
  return MANAGED_RETENTION_OFFER_KINDS.some(kind => kind === value);
}

/**
 * @experimental Duration descriptors from private.customer_pause_duration.
 * The month is a calendar month. A null duration has no scheduled end.
 */
export const MANAGED_PAUSE_PRESET_DURATIONS = Object.freeze({
  "2_weeks": Object.freeze({ unit: "day", value: 14 } as const),
  "1_month": Object.freeze({ unit: "month", value: 1 } as const),
  "2_months": Object.freeze({ unit: "day", value: 61 } as const),
  indefinite: null,
} satisfies Record<ManagedPausePreset, { unit: "day" | "month"; value: number } | null>);
