import { once } from "node:events";
import { main } from "../../public-ci-managed-services.mjs";
import { RestoreFailure } from "../../managed-restore-pg.mjs";
import { RestoreInputError } from "../../managed-restore-input.mjs";
import { assertTemporaryCreate, cloudStandIn } from "./lane.mjs";

export async function interruptedRestore({ argv, cloud, syntheticProfile }) {
  try {
    await main(argv, {
      fencedRestore: {
        ...(cloud ? { ...cloudStandIn(), profilePath: syntheticProfile } : {}),
        async checkpoint(name, { session, activeCreates }) {
          if (name !== "schema-create-readback") return;
          await assertTemporaryCreate(session, activeCreates);
          const backend = await session.value("SELECT pg_catalog.to_json(pg_catalog.pg_backend_pid())::text;");
          process.send({ backend, psql: session.process.pid });
          await once(process, "message");
        },
      },
    });
    process.send({ unexpectedSuccess: true });
  } catch (error) {
    const failure = error instanceof RestoreFailure || error instanceof RestoreInputError ? error.message : "unexpected fixture failure";
    process.send({ failure });
  } finally {
    process.disconnect();
  }
}
