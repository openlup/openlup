import { describe, expect, it } from "vitest";
import {
  assertNoCanaryLeak,
  containsSensitiveCanary,
  rejectDeepProxy,
  rejectProxy,
} from "../../src/_internal/conformanceGuards.js";

const CANARY = "secret-canary/marker+01";

function failLeak(): never {
  throw new Error("LEAK_DETECTED");
}

function failProxy(): never {
  throw new Error("PROXY_DETECTED");
}

describe("conformanceGuards", () => {
  it("rejects direct and nested Proxies while permitting plain values and circular graphs", () => {
    const proxyObj = new Proxy({ ok: true }, {});
    const proxyFn = new Proxy(() => true, {});
    expect(() => rejectProxy(proxyObj, failProxy)).toThrow("PROXY_DETECTED");
    expect(() => rejectProxy(proxyFn, failProxy)).toThrow("PROXY_DETECTED");
    expect(() => rejectProxy({ ok: true }, failProxy)).not.toThrow();
    expect(() => rejectProxy(null, failProxy)).not.toThrow();

    expect(() => rejectDeepProxy({ nested: [{ target: proxyObj }] }, failProxy)).toThrow("PROXY_DETECTED");

    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;
    expect(() => rejectDeepProxy(circular, failProxy)).not.toThrow();
  });

  it("matches raw and URL-encoded canaries and ignores short values (<4 chars)", () => {
    expect(containsSensitiveCanary(`prefix ${CANARY} suffix`, [CANARY])).toBe(true);
    expect(containsSensitiveCanary(`url=${encodeURIComponent(CANARY)}`, [CANARY])).toBe(true);
    expect(containsSensitiveCanary(`url=${encodeURIComponent(CANARY).toLowerCase()}`, [CANARY])).toBe(true);
    expect(containsSensitiveCanary("abc", ["abc"])).toBe(false);
    expect(containsSensitiveCanary("clean payload", [CANARY])).toBe(false);
  });

  it("detects canary leaks in Error.message, Error.cause, and Error custom properties", () => {
    const inMessage = new Error(`upstream failed: ${CANARY}`);
    expect(() => assertNoCanaryLeak(inMessage, [CANARY], failLeak)).toThrow("LEAK_DETECTED");

    const inCause = new Error("sanitized outer message", { cause: new Error(`inner: ${CANARY}`) });
    expect(() => assertNoCanaryLeak(inCause, [CANARY], failLeak)).toThrow("LEAK_DETECTED");

    const inCustomProp = Object.assign(new Error("sanitized"), { detail: { token: encodeURIComponent(CANARY) } });
    expect(() => assertNoCanaryLeak(inCustomProp, [CANARY], failLeak)).toThrow("LEAK_DETECTED");
  });

  it("detects canary leaks in ArrayBuffer, Uint8Array, Buffer, Headers, URL, Map, Set, and nested objects", () => {
    const bytes = new TextEncoder().encode(`binary:${CANARY}`);
    expect(() => assertNoCanaryLeak(bytes.buffer, [CANARY], failLeak)).toThrow("LEAK_DETECTED");
    expect(() => assertNoCanaryLeak(bytes, [CANARY], failLeak)).toThrow("LEAK_DETECTED");
    expect(() => assertNoCanaryLeak(Buffer.from(CANARY, "utf8"), [CANARY], failLeak)).toThrow("LEAK_DETECTED");

    const headers = new Headers({ "x-debug": CANARY });
    expect(() => assertNoCanaryLeak(headers, [CANARY], failLeak)).toThrow("LEAK_DETECTED");

    const url = new URL(`https://example.invalid/callback?token=${encodeURIComponent(CANARY)}`);
    expect(() => assertNoCanaryLeak(url, [CANARY], failLeak)).toThrow("LEAK_DETECTED");

    const map = new Map<string, unknown>([["safe", { nested: [CANARY] }]]);
    expect(() => assertNoCanaryLeak(map, [CANARY], failLeak)).toThrow("LEAK_DETECTED");

    const set = new Set<unknown>([CANARY]);
    expect(() => assertNoCanaryLeak(set, [CANARY], failLeak)).toThrow("LEAK_DETECTED");
  });

  it("handles circular references safely when no canary is present and still detects leaks in cyclic graphs", () => {
    const cleanCircular: Record<string, unknown> = { status: "ok", items: [1, 2, 3] };
    cleanCircular.self = cleanCircular;
    expect(() => assertNoCanaryLeak(cleanCircular, [CANARY], failLeak)).not.toThrow();

    const leakyCircular: Record<string, unknown> = { status: "ok" };
    leakyCircular.self = leakyCircular;
    leakyCircular.nested = { secret: CANARY };
    expect(() => assertNoCanaryLeak(leakyCircular, [CANARY], failLeak)).toThrow("LEAK_DETECTED");
  });
});
