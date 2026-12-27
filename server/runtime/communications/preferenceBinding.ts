import { defaultCommunicationPurposeRegistry } from "@openlup/platform/communications";
import { COMMUNICATION_PURPOSES, type CommunicationPurpose } from "../../../src/domains/communications/types.js";
import { createPostgresCommunicationPreferencesPort } from "../../adapters/postgres/communicationPreferences.js";
import type { UnsubscribeClient } from "../../../api/unsubscribe.js";

const MARKETING_UNSUBSCRIBE_PURPOSES = new Set<string>(
  COMMUNICATION_PURPOSES.filter(
    (purpose) => defaultCommunicationPurposeRegistry.classification(purpose) === "marketing",
  ),
);

type MarketingUnsubscribePurpose = Extract<CommunicationPurpose, "marketing_launch_offer" | "marketing_newsletter">;
type LegacyPreferencePurpose = Extract<CommunicationPurpose, "tester_program" | "marketing_launch_offer" | "marketing_newsletter">;

export function resolveCommunicationPreferenceBinding(env: Record<string, string | undefined>) {
  if (env.PLATFORM_BUNDLE !== "node-postgres") throw new Error("native_preference_bundle_required");
  if (!env.DATABASE_URL?.trim()) throw new Error("database_url_required");
  if (!env.COMMUNICATIONS_BINDING?.trim() || !env.COMMUNICATIONS_MEMBERSHIP_PROVIDER?.trim()) {
    throw new Error("communications_preference_binding_required");
  }
  const port = () => createPostgresCommunicationPreferencesPort(
    { connectionString: env.DATABASE_URL! },
    { binding: env.COMMUNICATIONS_BINDING!, providerKind: env.COMMUNICATIONS_MEMBERSHIP_PROVIDER! },
  );
  return {
    async updatePreference(payload: { email: string; purpose: LegacyPreferencePurpose }, state: "denied" | "suppressed") {
      const selected = port();
      try {
        return await selected.updatePreference(payload, state);
      } finally {
        await selected.close();
      }
    },
    unsubscribeClient(): UnsubscribeClient {
      return {
        from: () => {
          throw new Error("native_legacy_tester_source_unavailable");
        },
        rpc: async (name, args) => {
          const purpose = Array.isArray(args.p_purposes) && args.p_purposes.length === 1
            ? String(args.p_purposes[0])
            : "";
          if (
            name !== "communication_apply_unsubscribe"
            || args.p_source_table !== null
            || !MARKETING_UNSUBSCRIBE_PURPOSES.has(purpose)
          ) {
            throw new Error("native_unsubscribe_unsupported");
          }
          const result = await this.updatePreference(
            { email: String(args.p_email), purpose: purpose as MarketingUnsubscribePurpose },
            "suppressed",
          );
          return {
            data: {
              status: result.alreadySuppressed ? "already_suppressed" : "applied",
              durablySuppressed: true,
              requestedPurposeCount: 1,
              suppressedPurposeCount: 1,
            },
          };
        },
      };
    },
  };
}
