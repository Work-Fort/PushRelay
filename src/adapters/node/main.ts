import {
  ConfigurationError,
  SnapshotError,
  type RelayDeps,
} from "../../core/index.js";
import { consoleEvents } from "../console-events.js";
import { FcmSender } from "../fcm/fcm-sender.js";
import { createServiceAccountSigner } from "../fcm/signer.js";
import { TokenBroker } from "../fcm/token-broker.js";
import { TokenCoordinator } from "../fcm/token-coordinator.js";
import { TokenGrants } from "../fcm/token-grants.js";
import {
  createPool,
  isSchemaReady,
  migrate,
  PostgresStore,
} from "../postgres/index.js";
import { systemClock } from "../system-clock.js";
import { unconfiguredFcm } from "../unconfigured.js";
import {
  readPostgresUrl,
  readServerConfig,
  type ServerConfig,
} from "./config.js";
import { startRelayServer } from "./relay-server.js";
import { exportSnapshots, importSnapshots } from "./snapshot-files.js";

const usage = `Usage:
  main.js [serve]                       run the relay
  main.js snapshot export <directory>   write all shards of POSTGRES_URL to files
  main.js snapshot import <directory>   read them into empty shards of POSTGRES_URL`;

const print = (value: object) => console.log(JSON.stringify(value));

/**
 * The only place that decides how to get access tokens for FCM. Another custody
 * of the service account's key is another FcmSigner here.
 */
function createFcm(
  fcm: ServerConfig["fcm"],
): Pick<RelayDeps, "fcm" | "permission"> {
  if (!fcm) return { fcm: unconfiguredFcm, permission: null };
  const common = {
    androidPackage: fcm.androidPackage,
    clock: systemClock,
    fetch: (request: Request) => fetch(request),
  };
  if (fcm.mode === "service_account") {
    const signer = createServiceAccountSigner(fcm.serviceAccount);
    return { fcm: new FcmSender({ signer, ...common }), permission: null };
  }
  const grants = new TokenGrants(
    fcm.projectId,
    new TokenCoordinator(
      new TokenBroker(fcm.broker, systemClock, common.fetch),
      systemClock,
      consoleEvents,
    ),
    systemClock,
  );
  return {
    fcm: new FcmSender({ accessTokens: grants, ...common }),
    permission: grants,
  };
}

async function serve(): Promise<void> {
  const config = readServerConfig(process.env);
  const server = await startRelayServer(config, {
    ...createFcm(config.fcm),
    events: consoleEvents,
  });
  const stop = (signal: string) => {
    print({ type: "stopping", signal });
    void server.stop().then(
      (drained) => {
        print({ type: "stopped", drained });
        process.exit(drained ? 0 : 1);
      },
      fail,
    );
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  print({
    type: "listening",
    port: server.port,
    fcm: config.fcm ? "configured" : "unconfigured",
    fcmMode: config.fcm?.mode ?? null,
    standby: config.standby,
  });
}

async function snapshot(action: "export" | "import", directory: string) {
  const pool = createPool({ connectionString: readPostgresUrl(process.env) });
  try {
    const store = new PostgresStore(pool);
    if (action === "export") {
      // Never changes the store that it reads.
      if (!(await isSchemaReady(pool))) {
        throw new SnapshotError("the database is a replica or needs migrations");
      }
      print({ type: "exported", ...(await exportSnapshots(store, directory)) });
      return;
    }
    await migrate(pool);
    const summary = await importSnapshots(store, directory);
    print({ type: "imported", ...summary });
    if (summary.conflicts.length > 0) {
      throw new SnapshotError("some shards already have other content");
    }
  } finally {
    await pool.end();
  }
}

/** Only messages that are known to have no secret, such as a connection URL. */
function fail(error: unknown): never {
  const safe =
    error instanceof ConfigurationError || error instanceof SnapshotError;
  const { name, code } = error as { name?: string; code?: string };
  console.error(
    `push-relay: ${safe ? error.message : [name, code].filter(Boolean).join(" ")}`,
  );
  process.exit(1);
}

const [command = "serve", action, directory, ...rest] = process.argv.slice(2);
if (command === "serve" && action === undefined) {
  await serve().catch(fail);
} else if (
  command === "snapshot" &&
  (action === "export" || action === "import") &&
  directory &&
  rest.length === 0
) {
  await snapshot(action, directory).catch(fail);
} else {
  console.error(usage);
  process.exit(2);
}
