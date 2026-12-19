import { createAcquisitionSurveySubmitDirectHandler, createAcquisitionSurveyListDirectHandler, createAcquisitionNewsletterConsentDirectHandler } from "@openlup/platform/marketing/server";
import { bffResponder } from "../../../_lib/bff/response.js";
import type { HttpRequest, HttpResponse } from "../../../_lib/types/http.js";
import * as acquisitionCaseDirect from "../../clients/acquisitionCaseDirect.js";
import { enforceMachineCustomerRead, wrapMachineReadAudit } from "../../../_lib/admin-domain/agentCustomerReadGuard.js";
import type { VercelResponse } from "../../../_lib/types/vercel.js";
import { getBundleDescriptor, resolveBundleId } from "../../../domains/platform-runtime/platformKernel.js";
import { resolveAcquisitionEvidenceBinding } from "../../../runtime/marketing/acquisitionEvidenceBinding.js";
import { refuseAcquisitionCommandDuringLegacyDrain } from "../../../runtime/marketing/acquisitionLegacyDrain.js";
type Env = Record<string, string | undefined>;

export function isDirectAcquisitionEvidenceBundle(env: Env = process.env): boolean {
  return getBundleDescriptor(resolveBundleId(env)).capabilities.data === "postgres";
}

export function isAcquisitionSurveyView(req: HttpRequest): boolean {
  return (object(req.body)?.view ?? first(req.query.view)) === "acquisition_survey_v1";
}

function dependencies(env: Env) {
  let isMachineActor = false;
  return {
    respond: bffResponder,
    authorize: async (req: HttpRequest, res: HttpResponse) => {
      const actor = Object.hasOwn(acquisitionCaseDirect, "authorizeAcquisitionCaseAdminActor")
        ? await acquisitionCaseDirect.authorizeAcquisitionCaseAdminActor(req, res as VercelResponse, env)
        : await acquisitionCaseDirect.authorizeAcquisitionCaseAdmin(req, res as VercelResponse, env).then((p) => p ? { principalId: p, isMachineActor: false } : null);
      if (!actor) return null;
      if (!enforceMachineCustomerRead(actor.isMachineActor, env, res as VercelResponse)) return null;
      isMachineActor = actor.isMachineActor;
      return actor.principalId;
    },
    resolveBinding: async () => {
      const binding = await resolveAcquisitionEvidenceBinding(env);
      if (!binding || !isMachineActor) return binding;
      return { ...binding, listSurveys: wrapMachineReadAudit(isMachineActor, env, "/api/bff/admin/marketing/research/survey-responses", binding.listSurveys, (q) => q.actorReference, (q) => q, (r) => r.ok ? r.value.rows.map((row) => row.contactReference) : null) };
    },
  };
}
export async function handleAcquisitionSurveySubmit(req: HttpRequest, res: HttpResponse, env: Env = process.env): Promise<void> {
  if (req.method === "POST" && refuseAcquisitionCommandDuringLegacyDrain(res, env)) return;
  return createAcquisitionSurveySubmitDirectHandler(dependencies(env))(req, res);
}
export async function handleAcquisitionSurveyList(req: HttpRequest, res: HttpResponse, env: Env = process.env): Promise<void> {
  return createAcquisitionSurveyListDirectHandler(dependencies(env))(req, res);
}
export async function handleAcquisitionNewsletterConsent(value: unknown, res: HttpResponse, env: Env = process.env): Promise<void> {
  if (refuseAcquisitionCommandDuringLegacyDrain(res, env)) return;
  return createAcquisitionNewsletterConsentDirectHandler(dependencies(env))(value, res);
}
function first(value: string | string[] | undefined): string | undefined { return Array.isArray(value) ? value[0] : value; }
function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
