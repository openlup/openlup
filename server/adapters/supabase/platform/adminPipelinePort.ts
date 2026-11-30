import type { createClient } from "@supabase/supabase-js";

import type {
  AdminPipelineEmailEvent,
  AdminPipelineEmailTemplate,
  AdminPipelineTester,
} from "../../../../src/domains/platform/contracts.js";
import type { AdminPipelinePort } from "../../../../src/domains/platform/ports.js";
import type { Database } from "../../../../src/integrations/supabase/types.js";

type SupabaseClient = ReturnType<typeof createClient<Database>>;

const POSTGREST_PAGE_SIZE = 1000;

interface PaginatableQuery extends PromiseLike<{ data: unknown; error: unknown }> {
  order?: (column: string, options?: { ascending?: boolean }) => PaginatableQuery;
  range?: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>;
}

async function readAllPages<T>(buildQuery: () => unknown): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; ; offset += POSTGREST_PAGE_SIZE) {
    let query = buildQuery() as PaginatableQuery;
    if (typeof query.order === "function") {
      query = query.order("id", { ascending: true });
    }
    const hasRange = typeof query.range === "function";
    const result = hasRange
      ? await query.range!(offset, offset + POSTGREST_PAGE_SIZE - 1)
      : await query;
    if (result.error) throw result.error;
    const page = Array.isArray(result.data) ? (result.data as T[]) : [];
    rows.push(...page);
    if (!hasRange || page.length < POSTGREST_PAGE_SIZE) {
      break;
    }
  }
  return rows;
}

export function createSupabaseAdminPipelinePort(
  client: SupabaseClient,
): Pick<AdminPipelinePort, "readPipeline"> {
  return {
    async readPipeline() {
      const [testers, templates, emailSends, emailEvents] = await Promise.all([
        readAllPages<AdminPipelineTester>(() =>
          client
            .from("testers")
            .select("id, status, email_sequence_step, email_sequence_paused")),
        readAllPages<AdminPipelineEmailTemplate>(() =>
          client
            .from("email_templates")
            .select("id, name, sequence_order")
            .not("sequence_order", "is", null)
            .order("sequence_order", { ascending: true })),
        client
          .from("email_sends")
          .select("*", { count: "exact", head: true }),
        readAllPages<AdminPipelineEmailEvent>(() =>
          client
            .from("email_events")
            .select("event_type")),
      ]);

      if (emailSends.error) throw emailSends.error;

      return {
        testers,
        templates,
        emailSendCount: emailSends.count ?? 0,
        emailEvents,
      };
    },
  };
}
