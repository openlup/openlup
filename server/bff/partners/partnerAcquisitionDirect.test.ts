import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PartnerAcquisitionPort } from "../../../src/domains/partners/ports.js";
vi.mock("#deployment-route-policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#deployment-route-policy")>();
  return { ...actual, enforceDeploymentRoutePolicy: () => true };
});
import partnerSubmitRoute from "./b2b-inquiries.js";
import partnerTransitionRoute from "../admin/partners/b2b-inquiries/status.js";
import surveySubmitRoute from "../marketing/research/survey-responses.js";
import newsletterConsentRoute from "../marketing/research/newsletter-consent.js";
import {
  createPartnerAcquisitionListHandler,
  createPartnerAcquisitionSubmitHandler,
  createPartnerAcquisitionTransitionHandler,
} from "./partnerAcquisitionDirect.js";

const TOKEN = "o".repeat(32);
const ACTOR = "9f576216-011a-4f67-8404-3f28f7f624d5";
const ENV = {
  PLATFORM_BUNDLE: "node-postgres",
  DATABASE_URL: "postgres://direct/partners",
  PLATFORM_OPERATOR_TOKEN: TOKEN,
  PLATFORM_OPERATOR_ID: ACTOR,
};
const TRUSTED_HOPS = "CUSTOMER_DIAGNOSTIC_TRUSTED_PROXY_HOPS";
const SUBMISSION = {
  company: "Acme Foods", country: "US", firstName: "Jane", lastName: "Smith", email: "jane@acme.example",
};
const CASE = {
  contractVersion: "partner_acquisition_v1" as const,
  caseRef: "acquisition-case:11111111-1111-4111-8111-111111111111",
  contactRef: "acquisition-contact:22222222-2222-4222-8222-222222222222",
  organization: { name: "Acme Foods", country: "US" },
  contact: { firstName: "Jane", lastName: "Smith", email: "jane@acme.example", phone: "+15551234567" },
  notes: "Retail inquiry",
  status: "new" as const,
  version: 1,
  createdAt: "2026-08-17T10:00:00.000+00:00",
  updatedAt: "2026-08-17T10:00:00.000+00:00",
};

type Handler = ReturnType<typeof createPartnerAcquisitionSubmitHandler>;
type HttpRequest = Parameters<Handler>[0];
type HttpResponse = Parameters<Handler>[1];

function port(): PartnerAcquisitionPort {
  return {
    submit: vi.fn(async () => ({ ok: true as const, value: CASE, replayed: false })),
    list: vi.fn(async () => ({
      ok: true as const,
      value: { contractVersion: "partner_acquisition_v1" as const, cases: [CASE], nextCursor: null },
    })),
    transition: vi.fn(async () => ({
      ok: true as const,
      value: { ...CASE, status: "contacted" as const, version: 2 },
      replayed: false,
    })),
    close: vi.fn(async () => undefined),
  };
}

function request(
  method: string,
  body?: unknown,
  query: Record<string, string> = {},
  token?: string,
): HttpRequest {
  return {
    method,
    body,
    query,
    headers: {
      "idempotency-key": "partner-command-0001",
      "x-forwarded-for": "127.0.0.1",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as HttpRequest;
}

function response() {
  const res = { setHeader: vi.fn(), status: vi.fn(), json: vi.fn() } as unknown as HttpResponse;
  vi.mocked(res.status).mockReturnValue(res);
  vi.mocked(res.json).mockReturnValue(res);
  return res;
}

function authOptions(allowed = true, human = false) {
  return {
    checkerFactory: vi.fn(async () => ({
      isOperatorAllowed: vi.fn(async () => allowed),
      close: vi.fn(async () => undefined),
    })),
    ...(human ? {
      humanAuthFactory: vi.fn(() => ({
        authorize: vi.fn(async () => ({ ok: allowed as true, principalId: ACTOR, role: "admin" as const, isMachineActor: false })),
        close: vi.fn(async () => undefined),
      })),
    } : {}),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2020-01-15T12:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("partner acquisition direct BFF", () => {
  it("refuses submit and authorized transition throughout the declared legacy drain", async () => {
    const adapter = port();
    const env = { ...ENV, OPENLUP_ACQUISITION_DRAIN_STARTED_AT: new Date(Date.now() - 1000).toISOString(),
      OPENLUP_ACQUISITION_DRAIN_MAX_SECONDS: "3600" };
    const submit = response();
    await createPartnerAcquisitionSubmitHandler({ env, resolvePort: async () => adapter })(request("POST", {
      company: "Acme Foods", country: "US", firstName: "Jane", lastName: "Smith", email: "jane@acme.example",
    }), submit);
    expect(submit.status).toHaveBeenCalledWith(503);
    expect(submit.setHeader).toHaveBeenCalledWith("Retry-After", expect.stringMatching(/^[1-9][0-9]*$/));
    expect(adapter.submit).not.toHaveBeenCalled();
    const transition = response();
    await createPartnerAcquisitionTransitionHandler({ env, resolvePort: async () => adapter, authOptions: authOptions() })(
      request("POST", { id: CASE.caseRef, expectedVersion: 1, status: "contacted" }, {}, TOKEN), transition);
    expect(transition.status).toHaveBeenCalledWith(503);
    expect(adapter.transition).not.toHaveBeenCalled();
    const unauthenticated = response();
    const deniedAuth = authOptions(false);
    await createPartnerAcquisitionTransitionHandler({ env, resolvePort: async () => adapter, authOptions: deniedAuth })(
      request("POST", { id: CASE.caseRef, expectedVersion: 1, status: "contacted" }), unauthenticated);
    expect(unauthenticated.status).toHaveBeenCalledWith(503);
    expect(deniedAuth.checkerFactory).not.toHaveBeenCalled();
    expect(adapter.transition).not.toHaveBeenCalled();
  });
  it("fails closed for a future cut-over start without claiming a long legacy drain", async () => {
    const adapter = port();
    const env = { ...ENV, OPENLUP_ACQUISITION_DRAIN_STARTED_AT: new Date(Date.now() + 86_400_000).toISOString(),
      OPENLUP_ACQUISITION_DRAIN_MAX_SECONDS: "3600" };
    const res = response();
    await createPartnerAcquisitionSubmitHandler({ env, resolvePort: async () => adapter })(request("POST", {}), res);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      error: expect.objectContaining({ details: { reason: "acquisition_cutover_configuration" } }),
    }));
    expect(res.setHeader).not.toHaveBeenCalledWith("Retry-After", expect.anything());
    expect(adapter.submit).not.toHaveBeenCalled();
  });
  it("submits through the mounted neutral port and returns the existing public envelope", async () => {
    const adapter = port();
    const res = response();
    await createPartnerAcquisitionSubmitHandler({
      env: ENV,
      resolvePort: async () => adapter,
    })(request("POST", {
      company: "Acme Foods", country: "US", firstName: "Jane", lastName: "Smith",
      email: "jane@acme.example", phone: "+1 555 123 4567", notes: "Retail inquiry",
    }), res);
    expect(adapter.submit).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: "partner-command-0001",
      requesterKey: "127.0.0.1",
      policyVersion: "partner-inquiry-request-v1",
      sourcePath: "/partners/b2b-inquiries",
    }));
    expect(res.json).toHaveBeenCalledWith({
      ok: true,
      data: { success: true, id: CASE.caseRef },
    });
  });

  it("keys port commands by the socket peer across different forwarding values", async () => {
    const adapter = port();
    const submit = createPartnerAcquisitionSubmitHandler({ env: ENV, resolvePort: async () => adapter });
    for (const [peer, forwarded] of [
      ["192.0.2.7", "198.51.100.7"],
      ["192.0.2.7", "198.51.100.8"],
      ["192.0.2.8", "198.51.100.7"],
    ] as const) {
      const req = request("POST", SUBMISSION);
      req.headers["x-forwarded-for"] = forwarded;
      req.socket = { remoteAddress: peer } as HttpRequest["socket"];
      await submit(req, response());
    }
    expect(vi.mocked(adapter.submit).mock.calls.map(([command]) => command.requesterKey))
      .toEqual(["192.0.2.7", "192.0.2.7", "192.0.2.8"]);
  });

  it("uses the selected environment's hosted address despite ambient hop configuration", async () => {
    vi.stubEnv(TRUSTED_HOPS, "1");
    const adapter = port();
    const submit = createPartnerAcquisitionSubmitHandler({
      env: { ...ENV, VERCEL: "1" },
      resolvePort: async () => adapter,
    });
    const req = request("POST", SUBMISSION);
    req.headers["x-real-ip"] = "203.0.113.7";
    await submit(req, response());

    expect(adapter.submit).toHaveBeenCalledWith(expect.objectContaining({ requesterKey: "203.0.113.7" }));
  });

  it("uses the shared requester key for malformed hop configuration", async () => {
    const adapter = port();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await createPartnerAcquisitionSubmitHandler({
      env: { ...ENV, [TRUSTED_HOPS]: "invalid" },
      resolvePort: async () => adapter,
    })(request("POST", SUBMISSION), response());

    expect(adapter.submit).toHaveBeenCalledWith(expect.objectContaining({ requesterKey: "unknown" }));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("OPENLUP_E_TRUSTED_PROXY_HOPS_INVALID"));
  });

  it("uses the shared requester key when address provenance is absent", async () => {
    const adapter = port();
    const req = request("POST", SUBMISSION);
    delete req.headers["x-forwarded-for"];
    const withoutPeer = { ...req, socket: undefined } as unknown as HttpRequest;
    const res = response();
    await createPartnerAcquisitionSubmitHandler({ env: ENV, resolvePort: async () => adapter })(withoutPeer, res);

    expect(adapter.submit).toHaveBeenCalledWith(expect.objectContaining({ requesterKey: "unknown" }));
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("refuses an invalid idempotency key on a valid body before opening the port", async () => {
    const resolvePort = vi.fn(async () => port());
    const req = request("POST", SUBMISSION);
    req.headers["idempotency-key"] = "bad";
    const res = response();
    await createPartnerAcquisitionSubmitHandler({ env: ENV, resolvePort })(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(resolvePort).not.toHaveBeenCalled();
  });

  it("authorizes before opening the partner port", async () => {
    const resolvePort = vi.fn(async () => port());
    const unauthorized = response();
    const options = { env: ENV, resolvePort, authOptions: authOptions() };
    await createPartnerAcquisitionListHandler(options)(request("GET", undefined, {
      view: "partner_acquisition_v1",
    }), unauthorized);
    expect(unauthorized.status).toHaveBeenCalledWith(401);
    expect(resolvePort).not.toHaveBeenCalled();

    const forbidden = response();
    await createPartnerAcquisitionListHandler({
      ...options,
      authOptions: authOptions(false),
    })(request("GET", undefined, { view: "partner_acquisition_v1" }, TOKEN), forbidden);
    expect(forbidden.status).toHaveBeenCalledWith(403);
    expect(resolvePort).not.toHaveBeenCalled();
  });

  it("lists and transitions the same case for a human operator, and gates/fences machine actors", async () => {
    const adapter = port();
    const humanOptions = {
      env: { ...ENV, OPERATOR_IDENTITY_AUDIENCE: "operator" },
      resolvePort: async () => adapter,
      authOptions: authOptions(true, true),
    };
    const listed = response();
    await createPartnerAcquisitionListHandler(humanOptions)(request("GET", undefined, {
      view: "partner_acquisition_v1", limit: "10",
    }, "human-operator-jwt"), listed);
    expect(adapter.list).toHaveBeenCalledWith({
      view: "partner_acquisition_v1", limit: 10, actorRef: ACTOR,
    });
    expect(listed.status).toHaveBeenCalledWith(200);

    const transitioned = response();
    await createPartnerAcquisitionTransitionHandler(humanOptions)(request("POST", {
      id: CASE.caseRef, expectedVersion: 1, status: "contacted",
    }, {}, "human-operator-jwt"), transitioned);
    expect(adapter.transition).toHaveBeenCalledWith({
      actorRef: ACTOR,
      idempotencyKey: "partner-command-0001",
      request: { id: CASE.caseRef, expectedVersion: 1, status: "contacted" },
    });
    expect(transitioned.json).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));

    const machineOptions = { env: ENV, resolvePort: async () => adapter, authOptions: authOptions(true, false) };
    const machineWrite = response();
    await createPartnerAcquisitionTransitionHandler(machineOptions)(request("POST", {
      id: CASE.caseRef, expectedVersion: 1, status: "contacted",
    }, {}, TOKEN), machineWrite);
    expect(machineWrite.status).toHaveBeenCalledWith(403);
    expect(machineWrite.json).toHaveBeenCalledWith(expect.objectContaining({
      error: expect.objectContaining({ details: { reason: "machine_actor_write_refused" } }),
    }));

    const machineReadBlocked = response();
    await createPartnerAcquisitionListHandler(machineOptions)(request("GET", undefined, {
      view: "partner_acquisition_v1",
    }, TOKEN), machineReadBlocked);
    expect(machineReadBlocked.status).toHaveBeenCalledWith(503);

    const machineReadAllowed = response();
    await createPartnerAcquisitionListHandler({
      ...machineOptions,
      env: { ...ENV, COMMERCE_AGENT_CUSTOMER_READ_ENABLED: "true" },
    })(request("GET", undefined, { view: "partner_acquisition_v1" }, TOKEN), machineReadAllowed);
    expect(machineReadAllowed.status).toHaveBeenCalledWith(200);
    expect(machineReadAllowed.json).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        cases: [expect.objectContaining({ contact: expect.objectContaining({ email: "j***@acme.example", phone: "***567" }) })],
      }),
    }));
  });

  it("maps validation and conflict before exposing internal errors", async () => {
    const adapter = port();
    vi.mocked(adapter.submit).mockResolvedValueOnce({ ok: false, error: { kind: "conflict" } });
    const conflict = response();
    await createPartnerAcquisitionSubmitHandler({ env: ENV, resolvePort: async () => adapter })(
      request("POST", {
        company: "Acme Foods", country: "US", firstName: "Jane", lastName: "Smith",
        email: "jane@acme.example",
      }), conflict,
    );
    expect(conflict.status).toHaveBeenCalledWith(409);

    const invalid = response();
    await createPartnerAcquisitionSubmitHandler({ env: ENV, resolvePort: async () => adapter })(
      request("POST", { company: "x" }), invalid,
    );
    expect(invalid.status).toHaveBeenCalledWith(400);
  });
});

const acquisitionEntries = [
  { route: "partner submit", handler: partnerSubmitRoute, body: {} },
  { route: "partner transition", handler: partnerTransitionRoute, body: {} },
  { route: "survey submit", handler: surveySubmitRoute, body: { view: "acquisition_survey_v1" } },
  { route: "newsletter integration event", handler: newsletterConsentRoute, body: "not-json" },
] as const;

describe("active acquisition command route entries", () => {
  afterEach(() => vi.unstubAllEnvs());
  it.each(acquisitionEntries)("refuses $route before parsing, authorization, signature or port work", async ({ handler, body }) => {
    vi.stubEnv("PLATFORM_BUNDLE", "node-postgres");
    vi.stubEnv("DATABASE_URL", "postgres://unreachable/acquisition");
    vi.stubEnv("OPENLUP_ACQUISITION_DRAIN_STARTED_AT", new Date(Date.now() - 1000).toISOString());
    vi.stubEnv("OPENLUP_ACQUISITION_DRAIN_MAX_SECONDS", "3600");
    const req = { method: "POST", body, query: {}, headers: {} } as never;
    const res = { statusCode: 200, setHeader: vi.fn(), status: vi.fn(), json: vi.fn() } as unknown as HttpResponse;
    vi.mocked(res.status).mockReturnValue(res);
    vi.mocked(res.json).mockReturnValue(res);
    await handler(req, res as never);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.setHeader).toHaveBeenCalledWith("Retry-After", expect.stringMatching(/^[1-9][0-9]*$/));
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      ok: false, error: expect.objectContaining({ details: expect.objectContaining({ reason: "acquisition_legacy_drain" }) }),
    }));
  });
});
