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
let answer: unknown, reads: number, host: HTMLElement, root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  reads = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (!url.endsWith("operator.workspaceMetadata")) return { ok: false, json: async () => ({ ok: false, code: "starter_unavailable" }) };
    reads++;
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

const open = async (first: unknown) => {
  answer = first;
  await act(async () => root.render(createElement(AdminShell, { locale: "en", config: Object.values(configurations)[0]! })));
};
const minute = () => act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
const notices = () => [...host.querySelectorAll('[data-testid="background-work-notice"]')].map(node => node.textContent!);
const typed = () => host.querySelector<HTMLInputElement>("input")!;

it("shows each notice about background work and reads them again every minute and on a change of tab", async () => {
  await open(workspace(["stopped", "renewals_off"]));
  expect(notices()).toEqual([expect.stringContaining("not running"), expect.stringContaining("renewals are off")]);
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
