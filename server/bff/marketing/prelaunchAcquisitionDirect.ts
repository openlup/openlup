import { PRELAUNCH_ACQUISITION_VIEW, prelaunchAcquisitionDetailRequestSchema } from "@openlup/platform/marketing";
import { createPrelaunchAcquisitionListHandler as createList, createPrelaunchAcquisitionDetailHandler as createDetail } from "@openlup/platform/marketing/server";
import { bffResponder } from "../../_lib/bff/response.js";
import type * as HttpTypes from "../../_lib/types/vercel.js";
import { getBundleDescriptor, resolveBundleId } from "../../domains/platform-runtime/platformKernel.js";
import * as acquisitionCaseDirect from "../clients/acquisitionCaseDirect.js";
import { enforceMachineCustomerRead, wrapMachineReadAudit } from "../../_lib/admin-domain/agentCustomerReadGuard.js";
import {
  resolveAcquisitionCaseRuntimeBinding,
  type AcquisitionCaseRuntimeBinding,
} from "../../runtime/clients/acquisitionCaseBinding.js";

type Env = Record<string, string | undefined>;
type HttpRequest = HttpTypes.VercelRequest;
type HttpResponse = HttpTypes.VercelResponse;
type BindingResolver = () => Promise<AcquisitionCaseRuntimeBinding | null>;
type Authorize = (req: HttpRequest, res: HttpResponse) => Promise<string | null>;

interface Options {
  env?: Env;
  resolveBinding?: BindingResolver;
  authorize?: Authorize;
}

export function isDirectPrelaunchAcquisitionBundle(env: Env = process.env): boolean {
  return getBundleDescriptor(resolveBundleId(env)).capabilities.data === "postgres";
}

export function isPrelaunchAcquisitionListView(req: HttpRequest): boolean {
  return first(req.query.view) === PRELAUNCH_ACQUISITION_VIEW;
}

export function isPrelaunchAcquisitionSourceRef(req: HttpRequest): boolean {
  return prelaunchAcquisitionDetailRequestSchema.safeParse({ sourceRef: first(req.query.sourceRef) }).success;
}

function dependencies(options: Options) {
  const env = options.env ?? process.env;
  let isMachineActor = false;
  return {
    respond: bffResponder,
    authorize: async (req: HttpRequest, res: HttpResponse) => {
      if (options.authorize) return options.authorize(req, res);
      const actor = Object.hasOwn(acquisitionCaseDirect, "authorizeAcquisitionCaseAdminActor")
        ? await acquisitionCaseDirect.authorizeAcquisitionCaseAdminActor(req, res, env)
        : await acquisitionCaseDirect.authorizeAcquisitionCaseAdmin(req, res, env).then((p) => p ? { principalId: p, isMachineActor: false } : null);
      if (!actor) return null;
      if (!enforceMachineCustomerRead(actor.isMachineActor, env, res)) return null;
      isMachineActor = actor.isMachineActor;
      return actor.principalId;
    },
    resolveBinding: async () => {
      const resolved = await (options.resolveBinding ?? (() => resolveAcquisitionCaseRuntimeBinding(env)))();
      if (!resolved || !isMachineActor) return resolved;
      return {
        ...resolved,
        handlers: {
          ...resolved.handlers,
          list: wrapMachineReadAudit(isMachineActor, env, "/api/bff/admin/marketing/prelaunch/leads", resolved.handlers.list, (a) => a, (_a, q) => q, (r) => r.ok ? r.value.cases.map((e) => e.contactRef) : null),
          get: wrapMachineReadAudit(isMachineActor, env, "/api/bff/admin/marketing/prelaunch/leads/:sourceRef", resolved.handlers.get, (a) => a, (_a, sourceRef) => ({ sourceRef }), (r) => r.ok ? [r.value.contactRef] : null),
        },
      };
    },
  };
}
export function createPrelaunchAcquisitionListHandler(options: Options = {}) {
  return (req: HttpRequest, res: HttpResponse) => createList(dependencies(options))(req, res);
}
export function createPrelaunchAcquisitionDetailHandler(options: Options = {}) {
  return (req: HttpRequest, res: HttpResponse) => createDetail(dependencies(options))(req, res);
}
function first(value: string | string[] | undefined): string | undefined { return Array.isArray(value) ? value[0] : value; }
