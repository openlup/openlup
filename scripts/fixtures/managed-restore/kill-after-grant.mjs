import { once } from "node:events";
import { main } from "../../public-ci-managed-services.mjs";
import { cloudStandIn } from "./lane.mjs";

export async function interruptedRestore({ argv, cloud, syntheticProfile }) {
  try {
    await main(argv, {
      fencedRestore: {
        ...(cloud ? { ...cloudStandIn(), profilePath: syntheticProfile } : {}),
        async checkpoint(name, { session, edge, plan }) {
          if (name !== "scratch-readback" || edge.role !== plan.writer) return;
          const backend = await session.value("SELECT pg_catalog.to_json(pg_catalog.pg_backend_pid())::text;");
          process.send({ backend, psql: session.process.pid });
          await once(process, "message");
        },
      },
    });
    process.send({ unexpectedSuccess: true });
  } catch {
    process.send({ unexpectedFailure: true });
  } finally {
    process.disconnect();
  }
}
