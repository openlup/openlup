import { describe, expect, it } from "vitest";
import { loadPg, peerMissing } from "../../src/_internal/pgLoader.js";

describe("pgLoader", () => {
  it("extracts Pool, Client, and TypeOverrides from both CJS default and ESM named shapes", async () => {
    const Pool = class {};
    const Client = class {};
    const TypeOverrides = class {};

    const fromDefault = await loadPg("test capability", async () => ({
      default: { Pool, Client, TypeOverrides },
    }) as unknown as typeof import("pg"));
    expect(fromDefault.Pool).toBe(Pool);
    expect(fromDefault.Client).toBe(Client);
    expect(fromDefault.TypeOverrides).toBe(TypeOverrides);

    const fromNamed = await loadPg("test capability", async () => ({
      Pool, Client, TypeOverrides,
    }) as unknown as typeof import("pg"));
    expect(fromNamed.Pool).toBe(Pool);
    expect(fromNamed.Client).toBe(Client);
    expect(fromNamed.TypeOverrides).toBe(TypeOverrides);
  });

  it.each(["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"])("translates direct missing pg (%s) to OPENLUP_E_PEER_MISSING preserving cause", async (code) => {
    const cause = Object.assign(
      new Error(`Cannot find ${code === "MODULE_NOT_FOUND" ? "module" : "package"} 'pg' imported from /synthetic/loader.js`),
      { code },
    );
    await expect(
      loadPg("the Postgres test adapter", async () => { throw cause; }),
    ).rejects.toMatchObject({
      message: "OPENLUP_E_PEER_MISSING: pg is required by the Postgres test adapter; install it alongside @openlup/platform",
      cause,
    });
  });

  it.each([
    { code: "ERR_MODULE_NOT_FOUND", message: "Cannot find package 'pg-protocol' imported from /node_modules/pg/index.js" },
    { code: "EACCES", message: "Cannot find module 'pg'" },
    { code: "ERR_MODULE_NOT_FOUND", message: "Cannot find module 'pg/internal.js'" },
    { code: undefined, message: "Unexpected initialization error" },
  ])("passes non-direct-missing errors through unchanged: $message ($code)", async ({ code, message }) => {
    const cause = Object.assign(new Error(message), { code });
    await expect(loadPg("the Postgres test adapter", async () => { throw cause; })).rejects.toBe(cause);
    expect(() => peerMissing("the Postgres test adapter", cause)).toThrow(cause);
  });
});
