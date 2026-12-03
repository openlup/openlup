/**
 * Shared lazy loader for the optional `pg` peer dependency.
 *
 * Translates only direct absence of `pg` into `OPENLUP_E_PEER_MISSING`,
 * preserving transitive missing-module errors and any other failure unchanged.
 */
export interface LoadedPg {
  Pool: typeof import("pg").Pool;
  Client: typeof import("pg").Client;
  TypeOverrides: typeof import("pg").TypeOverrides;
}

export async function loadPg(
  capability: string,
  importer: () => Promise<typeof import("pg")> = () => import("pg"),
): Promise<LoadedPg> {
  const pg = await importer().catch((cause: unknown) => peerMissing(capability, cause));
  return {
    Pool: (pg.default?.Pool ?? pg.Pool) as typeof import("pg").Pool,
    Client: (pg.default?.Client ?? pg.Client) as typeof import("pg").Client,
    TypeOverrides: (pg.default?.TypeOverrides ?? pg.TypeOverrides) as typeof import("pg").TypeOverrides,
  };
}

/** Translate only absence of the optional `pg` peer; preserve broken SDKs and other failures. */
export function peerMissing(capability: string, cause: unknown): never {
  if (
    cause instanceof Error
    && "code" in cause
    && (cause.code === "ERR_MODULE_NOT_FOUND" || cause.code === "MODULE_NOT_FOUND")
    && /^Cannot find (?:package|module) ['"]pg['"]/.test(cause.message)
  ) {
    throw new Error(
      `OPENLUP_E_PEER_MISSING: pg is required by ${capability}; install it alongside @openlup/platform`,
      { cause },
    );
  }
  throw cause;
}
