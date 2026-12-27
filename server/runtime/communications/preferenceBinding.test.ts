import { expect, it } from "vitest";
import { resolveCommunicationPreferenceBinding } from "./preferenceBinding.js";

it("selects native persistence without managed fallback and refuses incomplete selection", () => {
  expect(() => resolveCommunicationPreferenceBinding({ PLATFORM_BUNDLE: "node-postgres", SUPABASE_URL: "https://managed.invalid", SUPABASE_SERVICE_ROLE_KEY: "synthetic" })).toThrow();
  expect(() => resolveCommunicationPreferenceBinding({ PLATFORM_BUNDLE: "node-postgres", DATABASE_URL: "injected" })).toThrow("binding_required");
});

it("rejects non-marketing purposes on the native unsubscribe client", async () => {
  const binding = resolveCommunicationPreferenceBinding({
    PLATFORM_BUNDLE: "node-postgres",
    DATABASE_URL: "postgres://localhost:5432/test",
    COMMUNICATIONS_BINDING: "binding-1",
    COMMUNICATIONS_MEMBERSHIP_PROVIDER: "provider-1",
  });
  const client = binding.unsubscribeClient();
  await expect(client.rpc!("communication_apply_unsubscribe", {
    p_email: "user@example.invalid",
    p_purposes: ["transactional"],
    p_source_table: null,
  })).rejects.toThrow("native_unsubscribe_unsupported");
  await expect(client.rpc!("communication_apply_unsubscribe", {
    p_email: "user@example.invalid",
    p_purposes: ["subscription_dunning"],
    p_source_table: null,
  })).rejects.toThrow("native_unsubscribe_unsupported");
});
