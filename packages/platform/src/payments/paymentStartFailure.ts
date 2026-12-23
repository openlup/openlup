import { rowId, settleDiagnostic, writeDiagnosticLine } from "./operationalDiagnostic.js";
import { ATTEMPT_REASONS, readStoredField, webhookFailureReason } from "./webhookFailureReason.js";

export type PaymentStartStage = "validate" | "scope" | "prepare" | "dispatch" | "finalize";
type Recorder = (event: { name: string; domain: string; surface: string; details: Record<string, unknown> }) => void;

const NAME = "provider_payment_start_failed";
const PURPOSES = ["initial", "renewal-unattended", "recovery"];
/** In these stages the adapter runs. A network error there comes from the provider, not from the database. */
const ADAPTER_STAGES: ReadonlySet<PaymentStartStage> = new Set(["validate", "dispatch"]);

/** Copies the adapter's own codes once. Only plain names pass, so a printed code cannot break the log line. */
function declaredCodes(adapter: { readonly refusalCodes?: readonly string[] }): ReadonlySet<string> {
  const codes = new Set<string>();
  try {
    const listed: unknown = adapter.refusalCodes;
    if (Array.isArray(listed)) for (const code of listed.slice(0, 200) as unknown[]) {
      if (typeof code === "string" && /^[A-Za-z][A-Za-z0-9_]{2,79}$/u.test(code)) codes.add(code);
    }
  } catch { codes.clear(); }
  return codes;
}

/** Reports a payment that could not start. It never copies text from an error and never changes the caller's result. */
export function createPaymentStartFailureReporter(input: {
  adapter: { readonly refusalCodes?: readonly string[] };
  operationalEvents?: Recorder | undefined;
}) {
  const codes = declaredCodes(input.adapter);
  const declared = (text: unknown): string => {
    if (typeof text !== "string") return "unclassified";
    if (codes.has(text)) return text;
    const context = text.lastIndexOf(": "), own = context < 0 ? "" : text.slice(context + 2);
    return codes.has(own) ? own : "unclassified";
  };
  return (failure: { stage: PaymentStartStage; purpose: unknown; attemptId: string | null } & ({ error: unknown } | { execution: unknown })): void => {
    settleDiagnostic(() => {
      const { stage } = failure;
      const reason = "execution" in failure ? declared(readStoredField(readStoredField(failure.execution, "diagnostics"), "diagnosticCode"))
        : ADAPTER_STAGES.has(stage) ? declared(readStoredField(failure.error, "message"))
          : webhookFailureReason(failure.error, undefined, ATTEMPT_REASONS);
      const purpose = PURPOSES.find(known => known === failure.purpose) ?? null;
      const details = { stage, reason, purpose, attemptId: rowId(failure.attemptId) };
      if (!input.operationalEvents) return writeDiagnosticLine(NAME, details);
      return input.operationalEvents({ name: NAME, domain: "payment", surface: "rail", details });
    });
  };
}
