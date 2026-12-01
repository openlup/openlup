import type { createM09InvoicingReferenceBinding } from "./m09InvoicingBinding.js";
import type { CommunicationsReferenceMount } from "./communications.js";
import type { createM14OperationsReferenceBinding } from "./m14OperationsBinding.js";
import { preflightAdminBffRoute, type AdminAuthBindingOptions } from "../auth/adminAuthBinding.js";
import { readCustomerRouteEnv } from "../../bff/customers/shared.js";
import { enforceDeploymentRoutePolicy } from "#deployment-route-policy";
import { withObservedRoute } from "../../_lib/observability/route.js";
import { sendBffError, sendMethodNotAllowed } from "../../_lib/bff/response.js";
import { createReferenceBffDispatcher } from "../bffDispatch.js";
import { admitReferenceIdentity, isReferencePrivacyRoute, type ReferenceIdentity, type ReferenceIdentityAdmission } from "../auth/referenceIdentity.js";
import type { admitReferenceOutbox } from "../outbox/candidateAdmission.js";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { allowStaticMethod, confinedFile, readStaticReference, requestPath, response, SECURITY_HEADERS, serveStaticResponse } from "./serve-static.ts";
import { createSubscriptionProfile, SUBSCRIPTION_PAGES } from "./subscriptionProfile.js";

import { IDENTITY_PAGES, IDENTITY_ROUTES, identityLocalOrigin, withIdentityReferencePolicy, type IdentityReferenceProfile } from "../auth/referenceIdentityPolicy.js";
import { adaptRequest, decorateRequest, decorateResponse } from "../../adapters/node/httpRequestAdapter.js";

/** The disposable profile augments the same admitted candidate used by other hosts. */
export type ReferenceIdentityRuntime = ReferenceIdentityAdmission & {
  profile: IdentityReferenceProfile;
  authOrigin?: string;
};

const runtimeEnvironment = process.env;
export type PublicReferenceServerOptions = {
  root?: string;
  distDir?: string;
  env?: NodeJS.ProcessEnv;
  communications?: CommunicationsReferenceMount;
  /** Selected portable operations default; host-owned ports and admin authority. */
  operations?: ReturnType<typeof createM14OperationsReferenceBinding>;
  /** Existing admin preflight's host-owned identity adapters. */
  operationsAdminAuth?: AdminAuthBindingOptions;
  /** Inert host admission seam; no invoice routes, cron or worker are mounted. */
  invoicing?: Pick<ReturnType<typeof createM09InvoicingReferenceBinding>, "readiness">;
  identity?: ReferenceIdentityAdmission & { profile?: IdentityReferenceProfile; authOrigin?: string };
};

function createServerForCandidate(options: PublicReferenceServerOptions, identityRuntime?: ReferenceIdentity) {
  const current = readStaticReference(options);
  const operationsHost = options.operations ? new URL(current.env.APP_BASE_URL ?? "").host : null;
  if (identityRuntime && identityRuntime.bundle !== (current.env.PLATFORM_BUNDLE ?? "node-supabase")) throw new Error("Identity candidate bundle does not match the reference host");
  const profileName = current.env.OPENLUP_REFERENCE_PROFILE;
  if (options.operations && (profileName || identityRuntime)) throw new Error("Operations reference requires its own host composition");
  if (profileName && !["subscription", "identity", "communications"].includes(profileName)) throw new Error("Unknown public reference profile");
  const communications=profileName==="communications"?options.communications:undefined;
  if(profileName==="communications"&&!communications)throw new Error("Communications reference requires startup admission");
  const identity = profileName === "identity" ? options.identity : undefined;
  if (profileName === "identity" && !identity?.profile) throw new Error("Identity reference requires composed routes and admission");
  if (identity && (identity.profile!.bundle !== current.env.PLATFORM_BUNDLE || identity.profile!.origin !== identityLocalOrigin(current.env.APP_BASE_URL ?? ""))) throw new Error("Identity composition does not match selected installation");
  const identityCsp = "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'" + (identity?.authOrigin ? ` ${identityLocalOrigin(identity.authOrigin)}` : "");
  const subscription = profileName === "subscription" ? createSubscriptionProfile(current.env) : null;
  const dispatch = createReferenceBffDispatcher(() => identityRuntime?.env ?? current.env,
    options.operations ? (req, res, route) => preflightAdminBffRoute(req, res, route, current.env, options.operationsAdminAuth) : identityRuntime?.preflight);
  return createServer((request, res) => {
    const pathname = requestPath(request);
    if (!pathname) return response(res, 404, "Not found\n", { "content-type": "text/plain; charset=utf-8" });
    const registeredIdentityRoutes = identityRuntime?.routes ?? [];
    const identityRoutes = identityRuntime?.bundle === "node-postgres" && isReferencePrivacyRoute(pathname.replace(/\/+$/, ""))
      ? registeredIdentityRoutes.filter(entry => entry.route === pathname) : registeredIdentityRoutes;
    const operationsRead = pathname === "/api/bff/admin/platform/alerts" ? options.operations?.alerts
      : pathname === "/api/bff/admin/platform/pipeline" ? options.operations?.pipeline : undefined;
    if (operationsRead) {
      if (request.headers.host !== operationsHost) return response(res, 403, "Reference host mismatch\n");
      for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value);
      const observed = withObservedRoute({ route: pathname, domain: "platform", surface: "admin", risk: pathname.endsWith("/pipeline") ? "mutation" : "read" }, async (req, decorated) => {
        if (req.method !== "GET") return sendMethodNotAllowed(decorated, ["GET"]);
        try {
          await dispatch([{ route: pathname, pattern: /^\/api\/bff\/admin\/platform\/(?:alerts|pipeline)$/, params: [], handler: operationsRead }], await adaptRequest(request, pathname, false, 32768), decorated);
        } catch {
          if (!res.headersSent) sendBffError(decorated, "UPSTREAM_UNAVAILABLE", "Operations unavailable", { status: 503 });
          else res.destroy();
        }
      });
      void observed(decorateRequest(request), decorateResponse(res)).catch(() => {
        if (!res.headersSent) response(res, 503, "Operations unavailable\n"); else res.destroy();
      });
      return;
    }
    if(communications&&(pathname.startsWith("/api/")||pathname===communications.page)) {
      try{communications.admission.assertCurrent();}catch{return response(res,503,"Communications admission stale\n");}
      if(request.headers.host!==new URL(communications.origin).host)return response(res,403,"Reference host mismatch\n");
      const csp="default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; script-src 'self'; style-src 'self'; connect-src 'self'";
      for(const [key,value] of Object.entries(SECURITY_HEADERS))res.setHeader(key,value);
      res.setHeader("content-security-policy",csp);
      if(pathname===communications.page){
        if(!["GET","HEAD"].includes(request.method??""))return response(res,405,"Method not allowed\n");
        const file=confinedFile(current.dist,resolve(current.dist,"index.html"));
        if(!file)return response(res,503,"Build the communications reference first\n");
        const document=readFileSync(file,"utf8");
        if(!document.includes('data-openlup-profile="communications"'))return response(res,503,"Build the communications reference first\n");
        return response(res,200,document,{"content-type":"text/html; charset=utf-8","content-security-policy":csp},request.method==="HEAD");
      }
      if(!communications.admission.runtime.routes.some(route=>route.id===pathname))return response(res,404,"Not found\n");
      if(request.headers.origin&&request.headers.origin!==communications.origin)return response(res,403,"Reference origin mismatch\n");
      void adaptRequest(request,pathname,communications.rawStreamRoutes.includes(pathname),32768).then(req=>communications.admission.route(pathname,req,decorateResponse(res))).catch(()=>{if(!res.headersSent)response(res,503,"Communications unavailable\n");else res.destroy();});
      return;
    }
    if (identity && pathname.startsWith("/api/")) {
      const route = identityRoutes.find(entry => entry.route === pathname);
      const method = IDENTITY_ROUTES.get(pathname);
      if (!route || !method) return response(res, 404, "Not found\n");
      if (request.headers.host !== new URL(identity.profile!.origin).host || request.method !== method
        || (method !== "GET" && (request.headers.origin !== identity.profile!.origin
          || request.headers["content-type"]?.split(";", 1)[0].trim() !== "application/json"))) return response(res, 403, "Identity reference request refused\n");
      for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value);
      res.setHeader("content-security-policy", identityCsp);
      void withIdentityReferencePolicy(identity.profile!, async () => {
        await dispatch(identityRoutes, await adaptRequest(request, pathname, false, 32768), decorateResponse(res));
      }).catch(() => { if (!res.headersSent) response(res, 503, "Identity reference unavailable\n"); else res.destroy(); });
      return;
    }
    if (identityRoutes.some(route => route.pattern.test(pathname))) {
      const decorated = decorateResponse(res);
      if (!enforceDeploymentRoutePolicy({ route: pathname, domain: "identity", surface: pathname.startsWith("/api/bff/admin/") ? "admin" : "customer", risk: "mutation" }, request, decorated)) return;
      void adaptRequest(request, pathname, false, 32768).then(req => dispatch(identityRoutes, req, decorateResponse(res))).catch(() => {
        if (!res.headersSent) response(res, 503, "Identity request unavailable\n");
      });
      return;
    }
    if (subscription?.hasRoute(pathname)) {
      for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value);
      void subscription.handle(request, res, pathname);
      return;
    }
    if (!allowStaticMethod(request, res)) return;
    if (pathname === "/healthz") return serveStaticResponse(current, request, res, pathname);

    if (identity && IDENTITY_PAGES.has(pathname)) {
      if (request.headers.host !== new URL(identity.profile!.origin).host) return response(res, 403, "Reference host mismatch\n");
      const index = confinedFile(current.dist, resolve(current.dist, "index.html"));
      if (!index) return response(res, 503, "Build the identity reference first\n");
      const document = readFileSync(index, "utf8");
      if (!document.includes('data-openlup-profile="identity"')) return response(res, 503, "Build the identity reference first\n");
      return response(res, 200, document, { "content-type": "text/html; charset=utf-8", "content-security-policy": identityCsp }, request.method === "HEAD");
    }
    if (subscription && SUBSCRIPTION_PAGES.has(pathname)) {
      if (request.headers.host !== new URL(subscription.origin).host) return response(res, 403, "Reference host mismatch\n");
      const index = confinedFile(current.dist, current.pages.get("/") ?? "");
      if (!index) return response(res, 503, "Build the subscription reference first\n");
      const document = readFileSync(index, "utf8");
      if (!document.includes('data-openlup-profile="subscription"')) return response(res, 503, "Build the subscription reference first\n");
      const shell = document.replace(/<div id="root">[\s\S]*<\/div>/, '<div id="root"></div>');
      return response(res, 200, shell, { "content-type": "text/html; charset=utf-8", "content-security-policy": subscription.csp }, request.method === "HEAD");
    }

    return serveStaticResponse(current, request, res, pathname);
  });
}

export function createPublicReferenceServer(options: PublicReferenceServerOptions = {}) {
  if ((options.env ?? runtimeEnvironment).OPENLUP_REFERENCE_PROFILE === "communications") throw new Error("Communications profile requires startup admission");
  if ((options.env ?? runtimeEnvironment).OPENLUP_REFERENCE_PROFILE === "identity") throw new Error("Identity profile requires startup admission");
  return createServerForCandidate(options);
}

/** Start the selected candidate only after its composed rail has been admitted. */
export async function startPublicReferenceServer(options: PublicReferenceServerOptions & {
  outbox?: Awaited<ReturnType<typeof admitReferenceOutbox>>;
  bindSchedule?: (id: string, cadenceSeconds: number, run: () => Promise<unknown>) => void;
  port?: number;
  host?: string;
} = {}) {
  if (options.invoicing && (await options.invoicing.readiness()).kind !== "ready") throw new Error("Public reference invoicing readiness refused before listener");
  const communicationsSelected=(options.env??runtimeEnvironment).OPENLUP_REFERENCE_PROFILE==="communications";
  if(communicationsSelected&&!options.communications)throw new Error("Communications reference requires startup admission");
  if(options.communications){
    if(!communicationsSelected||options.identity||options.outbox)throw new Error("Compose selected modules in one communications admission before listener");
    options.communications.admission.assertCurrent();
    if(options.communications.admission.runtime.bundle!==((options.env??runtimeEnvironment).PLATFORM_BUNDLE??"node-supabase"))throw new Error("Communications bundle mismatch");
    if(options.host&&!["127.0.0.1","localhost","::1"].includes(options.host))throw new Error("Communications listener must be loopback");
    const port=Number(new URL(options.communications.origin).port||"80");
    if(options.port!==undefined&&options.port!==port)throw new Error("Communications listener must match origin");
    if(options.communications.admission.runtime.schedules.length&&!options.bindSchedule)throw new Error("Communications schedule binding required before listener");
  }
  if (options.outbox && (!options.outbox.admitted || !options.bindSchedule)) throw new Error("Public reference outbox candidate refused before listener");
  if ((options.env ?? runtimeEnvironment).OPENLUP_REFERENCE_PROFILE === "identity") {
    if (!options.identity?.profile) throw new Error("Identity reference composition required before listener");
    if (options.host && !["127.0.0.1", "localhost", "::1"].includes(options.host)) throw new Error("Identity reference listener must be loopback");
    const port = Number(new URL(options.identity.profile!.origin).port || "80");
    if (options.port !== undefined && options.port !== port) throw new Error("Identity reference listener must match its owned origin");
    await options.identity.profile!.assertOwned();
  }
  if (options.identity && options.outbox) throw new Error("Compose selected module contributions together before combining identity and outbox");
  const assertIdentityEnvironment = () => {
    if (!options.identity) return;
    const ambient = readCustomerRouteEnv();
    const selected = options.env ?? ambient;
    const composed = options.identity.runtime.env;
    if (options.identity.runtime.bundle !== (selected.PLATFORM_BUNDLE ?? "node-supabase")) throw new Error("Identity candidate bundle does not match the reference host");
    // Mounted application handlers also read the ambient environment. Refuse a split composition.
    for (const key of new Set([...Object.keys(selected), ...Object.keys(composed), ...Object.keys(ambient)])) {
      if (selected[key] !== composed[key] || selected[key] !== ambient[key]) throw new Error("Identity candidate environment does not match the reference host");
    }
  };
  assertIdentityEnvironment();
  const identity = options.identity ? await admitReferenceIdentity(options.identity) : undefined;
  if (identity && !identity.admitted) throw new Error(`Public reference identity candidate refused before listener: ${identity.report.state}`);
  identity?.assertCurrent();
  assertIdentityEnvironment();
  const server = createServerForCandidate(options, options.identity?.runtime);
  const listen = () => new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? (options.communications ? Number(new URL(options.communications.origin).port || "80") : options.identity?.profile ? Number(new URL(options.identity.profile!.origin).port || "80") : 8080), options.host ?? "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  if (options.outbox?.admitted) await options.outbox.start({ listen, bind: options.bindSchedule! });
  else {
    if(options.communications){
      const admission=options.communications.admission;admission.assertCurrent();
      for(const schedule of admission.runtime.schedules)options.bindSchedule!(schedule.id,schedule.cadenceSeconds,()=>admission.run(schedule.id));
    }
    await listen();
  }
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  const port = Number(runtimeEnvironment.PORT ?? "8080");
  await startPublicReferenceServer({ port: Number.isSafeInteger(port) && port > 0 ? port : 8080, host: runtimeEnvironment.OPENLUP_REFERENCE_PROFILE === "subscription" ? "127.0.0.1" : "0.0.0.0" });
}
