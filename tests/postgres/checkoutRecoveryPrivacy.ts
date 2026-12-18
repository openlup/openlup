import { expect } from "vitest";
import { ACQUISITION_TERMS_CAPABILITY } from "@openlup/platform/pricing";
import { assertNoAcquisitionCampaign } from "../../examples/neutral-store/host/acquisition-predecessors.ts";
import { selectConfiguration } from "../../examples/neutral-store/owned/store.config.ts";
import { demoAcquisitionPromotion } from "../../examples/neutral-store/shared/quote-config.ts";
import { applyRecoveryPrivacy, assertRecoveryPrivacy, seedRecoveryPrivacy } from "./m14OlderSnapshotRecovery.js";
import type { LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";

export async function seedPrivacy(source: LifecycleInstallation) {
  const subjects = await seedRecoveryPrivacy(source.owner, source.runtime.options.connectionString!);
  const config = structuredClone(selectConfiguration());
  const offer = config.quote.acquisition;
  config.features.acquisition = offer.enabled = false;
  const campaign = demoAcquisitionPromotion(config.id, config.market.country, offer, ACQUISITION_TERMS_CAPABILITY);
  await source.owner.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,false)",
    [campaign.id, campaign]);

  return async (target: LifecycleInstallation) => {
    // A later request arrives outside the frozen backup. Apply it before opening the restored store.
    const runtimeUrl = target.runtime.options.connectionString!;
    const later = subjects.later;
    expect((await target.owner.query("SELECT email FROM public.clients WHERE id=$1", [later.contact])).rows)
      .toEqual([{ email: later.email }]);
    await applyRecoveryPrivacy(runtimeUrl, { admin: subjects.admin, subject: later, completedAt: new Date().toISOString() });
    await assertRecoveryPrivacy(target.owner, runtimeUrl, subjects);

    // Prior approval is never carried across the restore. Review the exact paused row in the new database.
    await expect(assertNoAcquisitionCampaign(target.runtime, config)).rejects.toThrow("acquisition_terms_not_effective");
    const { rows } = await target.owner.query(`SELECT d.active,d.definition,
      encode(sha256(convert_to(jsonb_build_array(current_database(),d.promotion_id,d.definition_fingerprint,
        extract(epoch from d.created_at),d.revision,d.xmin::text)::text,'UTF8')),'hex') AS row_version
      FROM public.commerce_promotion_definitions d WHERE d.promotion_id=$1`, [campaign.id]);
    expect(rows).toEqual([{ active: false, definition: campaign, row_version: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    offer.retiredVersion = rows[0].row_version;
    await assertNoAcquisitionCampaign(target.runtime, config);
  };
}
