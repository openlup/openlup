// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AdminShell } from "../../examples/neutral-store/client/admin/AdminShell.ts";
import { configurations } from "../../examples/neutral-store/owned/store.config.ts";

const operator = "11111111-1111-4111-8111-111111111111";
const workspace = (backgroundWork: string[], principalId = operator) => ({ ok: true, value: {
  operator: { principalId, email: "admin@example.test", role: "admin" },
  capabilities: { returns: true, communications: true, privacyDsar: true, settings: true, diagnostics: true,
    dunningRetry: true, returnDecideStock: false, returnIssueRefund: true, privacyApproveExport: true, privacyExecuteErasure: true,
    adminInvite: true, adminRemove: true },
  storeAdminActions: [], backgroundWork,
} });
let answer: unknown, hold: ((value: unknown) => void)[] | undefined, reads: number, viewCode: string, host: HTMLElement, root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  reads = 0;
  hold = undefined;
  viewCode = "starter_unavailable";
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (!url.endsWith("operator.workspaceMetadata")) return { ok: false, json: async () => ({ ok: false, code: viewCode }) };
    reads++;
    // This answer arrives when the test says so, also after the read was cancelled.
    if (hold) { const late = await new Promise(done => { hold!.push(done); }); return { ok: true, json: async () => late }; }
    if (answer instanceof Error) throw answer;
    return { ok: true, json: async () => answer };
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren(); vi.unstubAllGlobals(); vi.useRealTimers();
});

const open = async (first: unknown, locale: "en" | "pl" = "en") => {
  answer = first;
  await act(async () => root.render(createElement(AdminShell, { locale, config: Object.values(configurations)[0]! })));
};
const minute = () => act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
const notices = () => [...host.querySelectorAll('[data-testid="background-work-notice"]')].map(node => node.textContent!);
const typed = () => host.querySelector<HTMLInputElement>("input")!;

it("shows each notice about background work and reads them again every minute and on a change of tab", async () => {
  await open(workspace(["stopped", "renewals_off"]));
  expect(notices()).toEqual([expect.stringContaining("runs no background work"), expect.stringContaining("renewals are off")]);
  answer = workspace(["renewals_off"]);
  await minute();
  expect(notices()).toEqual([expect.stringContaining("renewals are off")]);
  answer = workspace([]);
  await act(async () => host.querySelector<HTMLElement>('[data-testid="admin-tab-staff"]')!.click());
  expect(notices()).toEqual([]);
  expect(reads).toBe(3);
});

it("keeps the open page and the typed text when a refresh fails or brings news", async () => {
  await open(workspace([]));
  await act(async () => host.querySelector<HTMLElement>('[data-testid="admin-tab-customers"]')!.click());
  const field = typed();
  // Type as a browser does, so that React learns the value.
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "half a word");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  for (const failure of [new Error("offline"), { ok: false, code: "starter_unavailable" }, { ok: true, value: { unknown: true } }, workspace(["stopped"])]) {
    answer = failure;
    await minute();
    expect(typed()).toBe(field);
    expect(field.value).toBe("half a word");
  }
  expect(reads).toBe(6);
  expect(notices()).toHaveLength(1);
});

it("asks for a sign-in when it ended or belongs to another operator", async () => {
  for (const ended of [{ ok: false, code: "operator_required" }, workspace([], "22222222-2222-4222-8222-222222222222")]) {
    await open(workspace([]));
    expect(host.querySelector('[data-testid="admin-workspace-shell"]')).not.toBeNull();
    answer = ended;
    await minute();
    expect(host.querySelector('[data-testid="admin-workspace-shell"]')).toBeNull();
    await act(async () => root.unmount());
    root = createRoot(host);
  }
});

it("shows only the latest answer when an older one arrives after it", async () => {
  await open(workspace([]));
  const reply = (index: number, value: unknown) => act(async () => { hold![index]!(value); });
  const tab = (id: string) => act(async () => host.querySelector<HTMLElement>(`[data-testid="admin-tab-${id}"]`)!.click());
  // A timed read and a read for a change of tab.
  hold = [];
  await minute();
  await tab("staff");
  await reply(1, workspace(["stopped"]));
  expect(notices()).toHaveLength(1);
  await reply(0, workspace([]));
  expect(notices()).toHaveLength(1);
  // A read for the previous locale.
  hold = [];
  await tab("customers");
  await open(undefined, "pl");
  await reply(1, workspace(["renewals_off"]));
  await reply(0, workspace([]));
  expect(notices()).toEqual([expect.stringContaining("Odnowienia subskrypcji są wyłączone")]);
});

it("keeps the sign-in page when an answer arrives after the session ended", async () => {
  await open(workspace([]));
  hold = [];
  // The next page asks for its data, and the server says that the session ended. The read of the workspace still runs.
  viewCode = "operator_required";
  await act(async () => host.querySelector<HTMLElement>('[data-testid="admin-tab-staff"]')!.click());
  expect(host.querySelector('[data-testid="admin-workspace-shell"]')).toBeNull();
  // Another refusal must not hide a page that opened again.
  viewCode = "starter_unavailable";
  await act(async () => { hold![0]!(workspace([])); });
  expect(host.querySelector('[data-testid="admin-workspace-shell"]')).toBeNull();
});

it("says only that the last run of a job ended or failed, and where mail and cases are shown", async () => {
  await open(workspace([]));
  const finishedAt = "2026-01-01T00:00:00.000Z";
  vi.mocked(fetch).mockImplementation(async () => ({ ok: true, json: async () => ({ ok: true, value: {
    checkedAt: finishedAt, pendingOutboxCount: 1, failedRenewalCount: 0, activeHoldsCount: 0, activeOperatorsCount: 1,
    backgroundWork: { state: "working", jobs: [{ job: "renewal", state: "finished", finishedAt },
      { job: "care", state: "failed", code: "starter_worker_job_failed", finishedAt }] },
  } }) }) as never);
  await act(async () => host.querySelector<HTMLElement>('[data-testid="admin-tab-diagnostics"]')!.click());
  const section = host.querySelector('[data-testid="background-work"]')!;
  expect([...section.querySelectorAll("li")].map(item => item.textContent)).toEqual([
    `Order mail and renewals · last run ended · ${finishedAt}`,
    `Subscription reminders · last run failed (starter_worker_job_failed) · ${finishedAt}`]);
  expect(section.textContent).toContain("does not mean that all mail was sent or every case was solved. Communications shows mail. Exceptions and Dunning show cases.");
});
