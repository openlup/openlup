/** @vitest-environment jsdom -- exercises browser-path behavior (window/storage/DOM). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  capturePaymentRecoveryTokenFromUrl,
  clearPaymentRecoverySession,
  consumeCustomerReturnTo,
  CUSTOMER_RETURN_TO_STORAGE_KEY,
  PAYMENT_RECOVERY_CROSS_TAB_STORAGE_KEY,
  PAYMENT_RECOVERY_COOKIE_NAME,
  PAYMENT_RECOVERY_TOKEN_STORAGE_KEY,
  readCustomerReturnTo,
  readPaymentRecoveryToken,
  savePaymentRecoveryToken,
  saveCustomerReturnTo,
} from "./customerRecoverySession";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2020-01-15T12:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearPaymentRecoverySession();
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("customer recovery session return-to normalization", () => {
  it("allows Polish and English customer account return targets", () => {
    saveCustomerReturnTo("/account/payment/recover");
    expect(window.sessionStorage.getItem(CUSTOMER_RETURN_TO_STORAGE_KEY)).toBe("/account/payment/recover");
    expect(consumeCustomerReturnTo()).toBe("/account/payment/recover");

    saveCustomerReturnTo("/konto/platnosc/napraw");
    expect(consumeCustomerReturnTo()).toBe("/konto/platnosc/napraw");
  });

  it("preserves query and hash and allows a callback target to override same-tab storage", () => {
    saveCustomerReturnTo("/konto?zamowienie=configurator");
    expect(readCustomerReturnTo()).toBe("/konto?zamowienie=configurator");
    expect(consumeCustomerReturnTo("/konto/zamowienie/status?orderId=abc#payment")).toBe(
      "/konto/zamowienie/status?orderId=abc#payment",
    );
    expect(readCustomerReturnTo()).toBeNull();
  });

  it("rejects non-customer and absolute return targets", () => {
    saveCustomerReturnTo("/admin");
    expect(consumeCustomerReturnTo()).toBeNull();

    saveCustomerReturnTo("https://evil.test/account");
    expect(consumeCustomerReturnTo()).toBeNull();

    saveCustomerReturnTo("/accountant");
    expect(consumeCustomerReturnTo()).toBeNull();

    saveCustomerReturnTo("/konto/../admin");
    expect(consumeCustomerReturnTo()).toBeNull();
  });
});

describe("payment recovery fragment capture and storage containment", () => {
  it("captures #token= from URL fragment into sessionStorage without writing to localStorage", () => {
    window.history.replaceState(null, "", "/account/payment/recover#token=opaque-token&source=card");

    expect(capturePaymentRecoveryTokenFromUrl()).toBe(
      "/account/payment/recover#source=card",
    );

    expect(window.location.hash).toBe("#source=card");
    expect(window.sessionStorage.getItem(PAYMENT_RECOVERY_TOKEN_STORAGE_KEY)).toBe("opaque-token");
    expect(window.localStorage.getItem(PAYMENT_RECOVERY_CROSS_TAB_STORAGE_KEY)).toBeNull();
    expect(readPaymentRecoveryToken()).toBe("opaque-token");
  });

  it("strips #token= completely when it is the only hash parameter", () => {
    window.history.replaceState(null, "", "/konto/platnosc/napraw#token=opaque-token");

    expect(capturePaymentRecoveryTokenFromUrl()).toBe("/konto/platnosc/napraw");
    expect(window.location.hash).toBe("");
    expect(readPaymentRecoveryToken()).toBe("opaque-token");
  });

  it("reads #token= directly from the URL fragment before session storage", () => {
    window.history.replaceState(null, "", "/account/payment/recover#token=fragment-token");
    expect(readPaymentRecoveryToken()).toBe("fragment-token");
  });

  it("supports transitional ?token= query parameter capture while preserving fragment anchors", () => {
    window.history.replaceState(null, "", "/account/payment/recover?token=opaque-token&source=card#payment");

    expect(capturePaymentRecoveryTokenFromUrl()).toBe(
      "/account/payment/recover?source=card#payment",
    );

    expect(window.location.href).toContain("/account/payment/recover?source=card#payment");
    expect(window.location.search).not.toContain("token=");
    expect(window.sessionStorage.getItem(PAYMENT_RECOVERY_TOKEN_STORAGE_KEY)).toBe("opaque-token");
    expect(window.localStorage.getItem(PAYMENT_RECOVERY_CROSS_TAB_STORAGE_KEY)).toBeNull();
  });

  it("never writes the recovery token to localStorage even when sessionStorage fails", () => {
    savePaymentRecoveryToken("opaque-token");
    expect(window.localStorage.getItem(PAYMENT_RECOVERY_CROSS_TAB_STORAGE_KEY)).toBeNull();

    window.history.replaceState(null, "", "/account/payment/recover#token=opaque-token");
    failSessionStorageWrites();

    expect(capturePaymentRecoveryTokenFromUrl()).toBe("/account/payment/recover");
    expect(window.location.hash).toBe("");
    expect(window.localStorage.getItem(PAYMENT_RECOVERY_CROSS_TAB_STORAGE_KEY)).toBeNull();
    expect(document.cookie).toContain(`${PAYMENT_RECOVERY_COOKIE_NAME}=opaque-token`);
    expect(readPaymentRecoveryToken()).toBe("opaque-token");
  });

  it("uses a path-scoped cookie and strips the URL when storage writes fail", () => {
    window.history.replaceState(null, "", "/account/payment/recover?token=opaque-token&source=card#payment");
    failSessionStorageWrites();
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    const returnTo = capturePaymentRecoveryTokenFromUrl();
    expect(returnTo).toBe("/account/payment/recover?source=card#payment");
    expect(window.location.href).toContain("/account/payment/recover?source=card#payment");
    expect(window.location.search).not.toContain("token=");
    expect(document.cookie).toContain(`${PAYMENT_RECOVERY_COOKIE_NAME}=opaque-token`);
    expect(readPaymentRecoveryToken()).toBe("opaque-token");
    window.history.replaceState(null, "", `/sign-in?returnTo=${encodeURIComponent(returnTo ?? "")}`);
    expect(readCustomerReturnTo()).toBe(returnTo);

    expect(window.sessionStorage.getItem(PAYMENT_RECOVERY_TOKEN_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(PAYMENT_RECOVERY_CROSS_TAB_STORAGE_KEY)).toBeNull();
  });

  it("clears recovery state including any legacy cross-tab key", () => {
    savePaymentRecoveryToken("opaque-token");
    window.localStorage.setItem(PAYMENT_RECOVERY_CROSS_TAB_STORAGE_KEY, "legacy");
    clearPaymentRecoverySession();

    expect(readPaymentRecoveryToken()).toBeNull();
    expect(window.localStorage.getItem(PAYMENT_RECOVERY_CROSS_TAB_STORAGE_KEY)).toBeNull();
  });

  it("degrades without throwing when browser storage rejects writes", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    expect(() => savePaymentRecoveryToken("opaque-token")).not.toThrow();
    expect(readPaymentRecoveryToken()).toBe("opaque-token");
  });
});

function failSessionStorageWrites(): void {
  vi.spyOn(window.sessionStorage, "setItem").mockImplementation(() => {
    throw new DOMException("blocked", "SecurityError");
  });
}
