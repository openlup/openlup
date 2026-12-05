import {
  customerPauseResumePreviewSchema,
  customerRetentionSchema,
  type CustomerAccountV2Response,
} from "../../../src/domains/customers/accountV2Contracts.js";

type Retention = Pick<CustomerAccountV2Response["subscriptions"][number], "retention" | "pauseResumePreview">;

type RetentionRow = {
  subscription_id: string;
  retention: unknown;
  pause_resume_preview: unknown;
};

type RetentionRpcClient = {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: RetentionRow[] | null; error: unknown }>;
};

export async function readCustomerAccountRetention(
  service: RetentionRpcClient,
  clientId: string,
  subscriptionIds: readonly string[],
): Promise<Map<string, Retention>> {
  const scope = new Set(subscriptionIds.slice(0, 50));
  if (scope.size === 0) return new Map();

  try {
    const { data, error } = await service.rpc("customer_self_service_account_retention", {
      p_client_id: clientId,
      p_subscription_ids: [...scope],
    });
    if (error) throw error;

    const result = new Map<string, Retention>();
    for (const row of data ?? []) {
      if (!row || !scope.has(row.subscription_id)) continue;
      const retention = customerRetentionSchema.safeParse(row.retention);
      const preview = row.pause_resume_preview === null
        ? undefined
        : customerPauseResumePreviewSchema.safeParse(row.pause_resume_preview);
      if (!retention.success || preview?.success === false) {
        console.warn("Customer account retention row invalid");
        continue;
      }
      result.set(row.subscription_id, { retention: retention.data, ...(preview && { pauseResumePreview: preview.data }) });
    }
    return result;
  } catch {
    console.warn("Customer account retention read failed");
    return new Map();
  }
}
