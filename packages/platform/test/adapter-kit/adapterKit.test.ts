import { createHmac, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createHardenedFetch,
  createOAuth2TokenManager,
  createRetryAfterCooldown,
  HardenedFetchError,
  OAuth2TokenError,
  parseRetryAfter,
  verifyEd25519Signature,
  verifyHardenedStandardWebhook,
  verifyHmacSha256,
} from "../../src/adapter-kit/index.js";

describe("@openlup/platform/adapter-kit", () => {
  it("pins HTTPS origins, enforces redirect: error, caps streaming bytes, and cancels non-2xx bodies", async () => {
    expect(() =>
      createHardenedFetch({ allowedOrigins: ["http://insecure.example"], fetchImpl: async () => new Response() }),
    ).toThrow(HardenedFetchError);
    expect(() =>
      createHardenedFetch({ allowedOrigins: ["https://api.example.test/with-path"], fetchImpl: async () => new Response() }),
    ).toThrow(HardenedFetchError);

    let seenRedirect: RequestRedirect | undefined;
    let bodyCancelled = false;
    const client = createHardenedFetch({
      allowedOrigins: ["https://api.example.test"],
      maxResponseBytes: 16,
      clock: () => 1_700_000_000_000,
      fetchImpl: async (url, init) => {
        seenRedirect = init?.redirect;
        const u = String(url);
        if (u.endsWith("/ok")) {
          return new Response(JSON.stringify({ ok: 1 }), { status: 200 });
        }
        if (u.endsWith("/large")) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(10));
              controller.enqueue(new Uint8Array(10));
              controller.close();
            },
          });
          return new Response(stream, { status: 200 });
        }
        const errStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("secret-upstream-body"));
            controller.close();
          },
          cancel() {
            bodyCancelled = true;
          },
        });
        return new Response(errStream, {
          status: 429,
          headers: { "retry-after": "45" },
        });
      },
    });

    const ok = await client.fetchJson<{ ok: number }>("https://api.example.test/ok");
    expect(ok.data).toEqual({ ok: 1 });
    expect(seenRedirect).toBe("error");

    await expect(client.fetchJson("https://evil.example.test/ok")).rejects.toMatchObject({
      kind: "origin_rejected",
      diagnosticCode: "ORIGIN_NOT_ALLOWED",
    });

    await expect(client.fetchBytes("https://api.example.test/large")).rejects.toMatchObject({
      kind: "body_too_large",
      diagnosticCode: "RESPONSE_BODY_TOO_LARGE",
    });

    try {
      await client.fetchJson("https://api.example.test/rate-limited");
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(HardenedFetchError);
      const err = error as HardenedFetchError;
      expect(err.kind).toBe("http_error");
      expect(err.status).toBe(429);
      expect(err.retryAfterSeconds).toBe(45);
      expect(err.message).not.toContain("secret-upstream-body");
      expect(bodyCancelled).toBe(true);
    }
  });

  it("parses integer and HTTP-date Retry-After headers and tracks cooldown via injected clock", () => {
    const baseMs = Date.UTC(2030, 0, 1, 0, 0, 0);
    expect(parseRetryAfter("120", baseMs)).toBe(120);
    expect(parseRetryAfter(new Date(baseMs + 30_000).toUTCString(), baseMs)).toBe(30);
    expect(parseRetryAfter("0", baseMs)).toBeUndefined();
    expect(parseRetryAfter("invalid", baseMs)).toBeUndefined();

    let now = baseMs;
    const cooldown = createRetryAfterCooldown({ clock: () => now });
    expect(cooldown.isCoolingDown()).toBe(false);
    expect(cooldown.recordRetryAfter("15")).toBe(15);
    expect(cooldown.isCoolingDown()).toBe(true);
    expect(cooldown.remainingSeconds()).toBe(15);
    now += 16_000;
    expect(cooldown.isCoolingDown()).toBe(false);
    expect(cooldown.remainingSeconds()).toBe(0);
  });

  it("deduplicates concurrent OAuth2 token requests, enforces refresh skew, guards invalidate epoch, and redacts secrets", async () => {
    let now = 1_700_000_000_000;
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secretCanary = "oauth-secret-canary-marker";

    const manager = createOAuth2TokenManager({
      tokenUrl: "https://auth.example.test/oauth2/token",
      grant: { type: "client_credentials", clientId: "cid-1", clientSecret: secretCanary, scope: "read" },
      clock: () => now,
      refreshSkewSeconds: 60,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) await firstGate;
        if (calls === 3) {
          return new Response(JSON.stringify({ error: `invalid ${secretCanary}` }), { status: 401 });
        }
        return new Response(JSON.stringify({ access_token: `tok-${calls}`, expires_in: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    // Single-flight deduplication
    const p1 = manager.getAccessToken();
    const p2 = manager.getAccessToken();
    releaseFirst();
    const [t1, t2] = await Promise.all([p1, p2]);
    expect(t1).toBe("tok-1");
    expect(t2).toBe("tok-1");
    expect(calls).toBe(1);

    // Cached hit before refresh skew
    now += 3_000_000;
    expect(await manager.getAccessToken()).toBe("tok-1");
    expect(calls).toBe(1);

    // Refresh skew triggers renewal
    now += 550_000;
    expect(await manager.getAccessToken()).toBe("tok-2");
    expect(calls).toBe(2);

    // Invalidate forces new fetch; 401 maps to auth_failed without leaking secret
    await manager.invalidate();
    try {
      await manager.getAccessToken();
      throw new Error("expected auth_failed");
    } catch (error) {
      expect(error).toBeInstanceOf(OAuth2TokenError);
      expect((error as OAuth2TokenError).kind).toBe("auth_failed");
      expect((error as Error).message).not.toContain(secretCanary);
    }
  });

  it("verifies HMAC-SHA256 (hex/base64 + rotation), hardened Standard Webhooks, and Ed25519 signatures", () => {
    const body = '{"event":"order.paid"}';
    const hexSig = createHmac("sha256", "sec-new").update(body).digest("hex");
    expect(
      verifyHmacSha256({ payload: body, signature: `sha256=${hexSig}`, secrets: ["sec-old", "sec-new"], prefix: "sha256=" }),
    ).toBe(true);
    expect(
      verifyHmacSha256({ payload: body, signature: `sha256=${hexSig}`, secrets: ["sec-wrong"], prefix: "sha256=" }),
    ).toBe(false);

    const b64Sig = createHmac("sha256", "shopify-sec").update(body).digest("base64");
    expect(verifyHmacSha256({ payload: body, signature: b64Sig, secrets: ["shopify-sec"], encoding: "base64" })).toBe(true);

    // Standard Webhooks (whsec_ >= 16 bytes canonical base64)
    const rawKey = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
    const whsec = `whsec_${rawKey.toString("base64")}`;
    const ts = "1700000100";
    const id = "msg_01";
    const expectedB64 = createHmac("sha256", rawKey).update(`${id}.${ts}.${body}`).digest("base64");
    expect(
      verifyHardenedStandardWebhook({
        rawBody: body,
        webhookId: id,
        timestamp: ts,
        signature: `v1,bad v1,${expectedB64}`,
        secrets: ["whsec_short", whsec],
        now: () => 1_700_000_200,
      }),
    ).toBe(true);
    // Rejects stale timestamp
    expect(
      verifyHardenedStandardWebhook({
        rawBody: body,
        webhookId: id,
        timestamp: ts,
        signature: `v1,${expectedB64}`,
        secrets: [whsec],
        now: () => 1_700_001_000,
      }),
    ).toBe(false);

    // Ed25519
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const edSig = cryptoSign(null, Buffer.from(body, "utf8"), privateKey).toString("base64");
    expect(verifyEd25519Signature({ payload: body, signature: edSig, publicKeyPem: pubPem })).toBe(true);
    expect(verifyEd25519Signature({ payload: `${body} `, signature: edSig, publicKeyPem: pubPem })).toBe(false);
    expect(verifyEd25519Signature({ payload: body, signature: "not-valid!", publicKeyPem: pubPem })).toBe(false);
    expect(
      verifyHardenedStandardWebhook({
        rawBody: body,
        webhookId: id,
        timestamp: ts,
        signature: `v1,${expectedB64}`,
        secrets: [whsec],
        now: () => Number.NaN,
      }),
    ).toBe(false);
  });

  it("prevents OAuth2 invalidate() cache races, isolates caller aborts, and validates per-request fetch bounds", async () => {
    const client = createHardenedFetch({
      allowedOrigins: ["https://api.example.test"],
      defaultHeaders: { Authorization: "Bearer default" },
      fetchImpl: async (_url, init) => {
        const hdrs = new Headers(init?.headers);
        return new Response(JSON.stringify({ auth: hdrs.get("authorization") }), { status: 200 });
      },
    });
    await expect(
      client.fetchBytes("https://api.example.test/ok", { maxResponseBytes: Number.NaN }),
    ).rejects.toMatchObject({ diagnosticCode: "INVALID_MAX_RESPONSE_BYTES" });
    await expect(
      client.fetchBytes("https://api.example.test/ok", { timeoutMs: 0 }),
    ).rejects.toMatchObject({ diagnosticCode: "INVALID_TIMEOUT_MS" });
    const overridden = await client.fetchJson<{ auth: string }>("https://api.example.test/ok", {
      headers: { authorization: "Bearer override" },
    });
    expect(overridden.data.auth).toBe("Bearer override");

    let releaseCache!: () => void;
    const cacheGate = new Promise<void>((r) => { releaseCache = r; });
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((r) => { releaseFetch = r; });
    let cacheCleared = false;
    let fetchCalls = 0;
    const manager = createOAuth2TokenManager({
      tokenUrl: "https://auth.example.test/oauth2/token",
      grant: { type: "client_credentials", clientId: "cid", clientSecret: "sec-marker" },
      clock: () => 1_700_000_000_000,
      cache: {
        async get() {
          if (cacheCleared) return null;
          await cacheGate;
          return { accessToken: "stale-from-cache", expiresAtMs: 1_700_009_000_000 };
        },
        set() {},
        clear() {
          cacheCleared = true;
        },
      },
      fetchImpl: async () => {
        fetchCalls += 1;
        if (fetchCalls === 1) await fetchGate;
        return new Response(JSON.stringify({ access_token: `fresh-${fetchCalls}`, expires_in: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    // invalidate() while cache.get() is pending must discard stale-from-cache
    const pendingToken = manager.getAccessToken();
    await manager.invalidate();
    releaseCache();
    await Promise.resolve();
    await Promise.resolve();
    releaseFetch();
    expect(await pendingToken).toBe("fresh-1");
    expect(fetchCalls).toBe(1);

    // Initiating Caller A aborts mid-flight while Caller B awaits the same single-flight fetch
    let releaseSharedFetch!: () => void;
    const sharedFetchGate = new Promise<void>((r) => { releaseSharedFetch = r; });
    let sharedFetchStarted!: () => void;
    const sharedFetchStartedPromise = new Promise<void>((r) => { sharedFetchStarted = r; });
    let sharedFetchCalls = 0;
    const sharedManager = createOAuth2TokenManager({
      tokenUrl: "https://auth.example.test/oauth2/token",
      grant: { type: "client_credentials", clientId: "cid", clientSecret: "sec-marker" },
      clock: () => 1_700_000_000_000,
      fetchImpl: async () => {
        sharedFetchCalls += 1;
        sharedFetchStarted();
        await sharedFetchGate;
        return new Response(JSON.stringify({ access_token: "shared-fresh", expires_in: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const acA = new AbortController();
    const pA = sharedManager.getAccessToken(acA.signal);
    await sharedFetchStartedPromise;
    const pB = sharedManager.getAccessToken();
    acA.abort();
    await expect(pA).rejects.toMatchObject({ kind: "timeout" });
    releaseSharedFetch();
    expect(await pB).toBe("shared-fresh");
    expect(sharedFetchCalls).toBe(1);
  });

  it("cancels hanging response streams on abort/timeout, registers at most one abort listener per response, and cleans it up", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const addSpy = vi.spyOn(AbortSignal.prototype, "addEventListener");
    const removeSpy = vi.spyOn(AbortSignal.prototype, "removeEventListener");

    const countAbortListeners = (targetSignal: AbortSignal | undefined) => {
      const added = addSpy.mock.calls.filter(
        ([type], index) => type === "abort" && addSpy.mock.contexts[index] === targetSignal,
      ).length;
      const removed = removeSpy.mock.calls.filter(
        ([type], index) => type === "abort" && removeSpy.mock.contexts[index] === targetSignal,
      ).length;
      return { added, removed };
    };

    try {
      // 1. Multi-chunk response registers exactly 1 abort listener and removes it in finally
      let multiChunkSignal: AbortSignal | undefined;
      const multiClient = createHardenedFetch({
        allowedOrigins: ["https://api.example.test"],
        maxResponseBytes: 32,
        fetchImpl: async (_url, init) => {
          multiChunkSignal = init?.signal;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              for (let i = 0; i < 5; i += 1) {
                controller.enqueue(new Uint8Array([i, i + 1]));
              }
              controller.close();
            },
          });
          return new Response(stream, { status: 200 });
        },
      });
      const multiRes = await multiClient.fetchBytes("https://api.example.test/chunks");
      expect(multiRes.body).toEqual(new Uint8Array([0, 1, 1, 2, 2, 3, 3, 4, 4, 5]));
      expect(countAbortListeners(multiChunkSignal)).toEqual({ added: 1, removed: 1 });

      // 2. Hanging stream after headers aborts cleanly via caller signal and cancels body
      let hangSignal: AbortSignal | undefined;
      let hangCancelled = false;
      let hangReadStarted!: () => void;
      const hangReadStartedPromise = new Promise<void>((r) => {
        hangReadStarted = r;
      });
      const hangClient = createHardenedFetch({
        allowedOrigins: ["https://api.example.test"],
        fetchImpl: async (_url, init) => {
          hangSignal = init?.signal;
          const stream = new ReadableStream<Uint8Array>({
            pull() {
              hangReadStarted();
              return new Promise(() => {});
            },
            cancel() {
              hangCancelled = true;
              return Promise.reject(new Error("synthetic cancel failure"));
            },
          });
          return new Response(stream, { status: 200 });
        },
      });
      const ac = new AbortController();
      const hangPromise = hangClient.fetchBytes("https://api.example.test/hang", { signal: ac.signal });
      await hangReadStartedPromise;
      ac.abort();
      await expect(hangPromise).rejects.toMatchObject({
        name: "AbortError",
        kind: "timeout",
        diagnosticCode: "UPSTREAM_TIMEOUT",
      });
      expect(hangCancelled).toBe(true);
      expect(countAbortListeners(hangSignal)).toEqual({ added: 1, removed: 1 });

      // 3. Stream overflow cancels reader and cleans up the single abort listener
      let overflowSignal: AbortSignal | undefined;
      let overflowCancelled = false;
      const overflowClient = createHardenedFetch({
        allowedOrigins: ["https://api.example.test"],
        maxResponseBytes: 4,
        fetchImpl: async (_url, init) => {
          overflowSignal = init?.signal;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(3));
              controller.enqueue(new Uint8Array(3));
            },
            cancel() {
              overflowCancelled = true;
            },
          });
          return new Response(stream, { status: 200 });
        },
      });
      await expect(overflowClient.fetchBytes("https://api.example.test/overflow")).rejects.toMatchObject({
        kind: "body_too_large",
        diagnosticCode: "RESPONSE_BODY_TOO_LARGE",
      });
      expect(overflowCancelled).toBe(true);
      expect(countAbortListeners(overflowSignal)).toEqual({ added: 1, removed: 1 });

      // 4. Signal aborted after headers resolve but before body read cancels body without adding listeners
      let preAbortedSignal: AbortSignal | undefined;
      let preAbortedCancelled = false;
      const preAbortedController = new AbortController();
      const preAbortedClient = createHardenedFetch({
        allowedOrigins: ["https://api.example.test"],
        fetchImpl: async (_url, init) => {
          preAbortedSignal = init?.signal;
          preAbortedController.abort();
          const stream = new ReadableStream<Uint8Array>({
            cancel() {
              preAbortedCancelled = true;
            },
          });
          return new Response(stream, { status: 200 });
        },
      });
      await expect(
        preAbortedClient.fetchBytes("https://api.example.test/pre-aborted", {
          signal: preAbortedController.signal,
        }),
      ).rejects.toMatchObject({
        name: "AbortError",
        kind: "timeout",
        diagnosticCode: "UPSTREAM_TIMEOUT",
      });
      expect(preAbortedCancelled).toBe(true);
      expect(countAbortListeners(preAbortedSignal)).toEqual({ added: 0, removed: 0 });

      // 5. Timeout via timeoutMs aborts a hanging stream after headers
      vi.useFakeTimers();
      try {
        let timeoutCancelled = false;
        const timeoutClient = createHardenedFetch({
          allowedOrigins: ["https://api.example.test"],
          timeoutMs: 50,
          fetchImpl: async () => {
            const stream = new ReadableStream<Uint8Array>({
              pull() {
                return new Promise(() => {});
              },
              cancel() {
                timeoutCancelled = true;
              },
            });
            return new Response(stream, { status: 200 });
          },
        });
        const pendingTimeout = timeoutClient.fetchBytes("https://api.example.test/timeout-stream");
        const caughtTimeout = pendingTimeout.catch((err) => err);
        await vi.advanceTimersByTimeAsync(51);
        expect(await caughtTimeout).toMatchObject({
          name: "AbortError",
          kind: "timeout",
          diagnosticCode: "UPSTREAM_TIMEOUT",
        });
        expect(timeoutCancelled).toBe(true);
      } finally {
        vi.useRealTimers();
      }

      // 6. Late reader.read() rejection after abort causes zero unhandled rejections
      let lateRejectRead!: (err: unknown) => void;
      const lateAc = new AbortController();
      let lateReadStarted!: () => void;
      const lateReadStartedPromise = new Promise<void>((r) => {
        lateReadStarted = r;
      });
      const lateClient = createHardenedFetch({
        allowedOrigins: ["https://api.example.test"],
        fetchImpl: async () => {
          const fakeBody = {
            getReader() {
              return {
                read() {
                  lateReadStarted();
                  return new Promise<ReadableStreamReadResult<Uint8Array>>((_res, rej) => {
                    lateRejectRead = rej;
                  });
                },
                cancel() {
                  queueMicrotask(() => lateRejectRead(new Error("late stream rejection")));
                  return Promise.resolve();
                },
                releaseLock() {},
              };
            },
            cancel: vi.fn(async () => {}),
          } as unknown as ReadableStream<Uint8Array>;
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            body: fakeBody,
          } as Response;
        },
      });
      const latePromise = lateClient.fetchBytes("https://api.example.test/late-reject", {
        signal: lateAc.signal,
      });
      await lateReadStartedPromise;
      lateAc.abort();
      await expect(latePromise).rejects.toMatchObject({
        kind: "timeout",
        diagnosticCode: "UPSTREAM_TIMEOUT",
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it("blocks private/loopback origins and DNS resolution to private IPs on globalThis.fetch", async () => {
    for (const bad of [
      "https://localhost/api",
      "https://sub.localhost/api",
      "https://127.0.0.1/api",
      "https://10.0.0.1/api",
      "https://172.16.0.1/api",
      "https://192.168.1.1/api",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/api",
      "https://[::ffff:127.0.0.1]/api",
      "https://[fe80::1]/api",
    ]) {
      expect(() => createHardenedFetch({ allowedOrigins: [bad], fetchImpl: async () => new Response() })).toThrow(HardenedFetchError);
    }

    vi.resetModules();
    vi.doMock("node:dns/promises", () => ({ lookup: async () => [{ address: "169.254.169.254", family: 4 }] }));
    try {
      const { createHardenedFetch: loadFetch } = await import("../../src/adapter-kit/hardenedFetch.js");
      const client = loadFetch({ allowedOrigins: ["https://api.example.test"], fetchImpl: globalThis.fetch });
      await expect(client.fetchBytes("https://api.example.test/data")).rejects.toMatchObject({
        kind: "origin_rejected",
        diagnosticCode: "PRIVATE_IP_REJECTED",
      });
    } finally {
      vi.doUnmock("node:dns/promises");
      vi.resetModules();
    }
  });
});
