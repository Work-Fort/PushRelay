import { describeKeyRotationContract } from "../support/key-rotation-contract.js";
import {
  describeDpopContract,
  describeLifecycleContract,
  describeRelayContract,
} from "../support/relay-contract.js";
import { describeSnapshotContract } from "../support/snapshot-contract.js";
import { describeStoreContract } from "../support/store-contract.js";
import {
  createPostgresRelay,
  describePostgres,
  setUpPostgres,
} from "./open-postgres.js";

describePostgres("PostgreSQL store", () => {
  const { openStore } = setUpPostgres();
  describeStoreContract("PostgreSQL", openStore);
});

describePostgres("PostgreSQL key rotation", () => {
  const { openStore } = setUpPostgres();
  describeKeyRotationContract("PostgreSQL", async () => {
    const store = await openStore();
    return { store, rotation: store };
  });
});

describePostgres("PostgreSQL snapshots", () => {
  const from = setUpPostgres();
  const to = setUpPostgres();
  describeSnapshotContract("PostgreSQL", async () => ({
    source: await from.openStore(),
    target: await to.openStore(),
  }));
});

describePostgres("PostgreSQL relay", () => {
  const { pool } = setUpPostgres();
  const open = async () => createPostgresRelay(pool());
  describeDpopContract("PostgreSQL", open);
  describeLifecycleContract("PostgreSQL", open);
  describeRelayContract("PostgreSQL", open);
});
