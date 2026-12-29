import { existsSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { checkServerIdentity } from "node:tls";
import { pathToFileURL } from "node:url";

const [mode, marker] = process.argv.slice(2);
if (!mode || !marker || mode !== "inside") {
  throw new Error("released schema upgrade child arguments are invalid");
}

let payload = "";
for await (const chunk of process.stdin) payload += String(chunk);
const { database, installation, runnerPath, appRoot } = JSON.parse(payload);
const { connectionString } = database ?? {};
if (typeof connectionString !== "string" || typeof runnerPath !== "string" || typeof appRoot !== "string") {
  throw new Error("released schema upgrade child inputs unavailable");
}

const { Pool } = createRequire(join(appRoot, "package.json"))("pg");
// JSON transport omits functions; restore IP-host TLS verification.
if (database.ssl && typeof database.ssl === "object") {
  database.ssl.checkServerIdentity = (_host, certificate) =>
    checkServerIdentity(new URL(connectionString).hostname, certificate);
}
const pool = new Pool(database);
const observedPool = {
  async connect() {
    const client = await pool.connect();
    return {
      async query(sql, values) {
        if (typeof sql === "string" && sql.startsWith("INSERT INTO public.platform_schema_migrations")) {
          writeFileSync(marker, "inside-forward-before-ledger");
          await new Promise(() => {});
        }
        return client.query(sql, values);
      },
      release: client.release.bind(client),
    };
  },
};

const runner = (await import(pathToFileURL(runnerPath).href))
  .createPlatformPostgresMigrationRunner({ connectionString }, { installation, poolFactory: () => observedPool });
await runner.apply();
throw new Error("released schema upgrade child unexpectedly completed");
