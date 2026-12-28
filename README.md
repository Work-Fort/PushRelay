# WorkFort PushRelay

Zero-knowledge, wake-only FCM and APNs push notification relay for WorkFort Cloud and self-hosted Forts.

## Overview

PushRelay forwards opaque, zero-knowledge wake notifications to mobile devices (FCM for Android, APNs for iOS) without inspecting notification content or depending on any external control plane.

- **Authentication:** RFC 9449 DPoP (`Authorization: DPoP <wake_token>` + `DPoP` proof header) bound to each Fort instance's Ed25519 sender key.
- **Portability:** TypeScript Cloudflare Worker frontend over a portable core built on standard Web Fetch/Crypto APIs and strongly consistent storage ports.
- **Self-hosted & Cloud compatible:** Open-source so self-hosted operators can audit the exact relay implementation or host their own instance.

## Status

The API is defined by [`workfort/pushrelay/v1/relay.proto`](https://github.com/Work-Fort/Proto/blob/master/proto/workfort/pushrelay/v1/relay.proto). All of it is implemented for FCM. The APNs sender isn't implemented yet, so iOS devices can't enroll.

The FCM sender is tested against a fake of Google's API, not yet with a real Firebase project and phone.

## Layout

| Path | Content |
|---|---|
| `src/core/` | The relay itself: domain, ports and HTTP handler (`createRelayHandler`). Only Web Fetch and Web Crypto. |
| `src/adapters/memory/` | In-memory ports for tests |
| `src/adapters/webcrypto/` | AES-GCM encryption of stored provider tokens, with a keyring |
| `src/adapters/fcm/` | FCM HTTP v1 sender, with its OAuth 2.0 access tokens |
| `src/adapters/cloudflare/` | Worker entrypoint, with storage, rate limits and the key rotation's cursor in SQLite-backed Durable Objects |
| `src/adapters/postgres/` | The same storage, rate limits and cursor in PostgreSQL, for Node.js. Not in the Worker. |
| `test/support/store-contract.ts` | What every storage adapter has to do, run against all three |
| `test/support/key-rotation-contract.ts` | What rewrapping stored tokens has to do, run against all three |
| `test/support/snapshot-contract.ts` | What exporting and importing a shard has to do, run against Durable Objects and PostgreSQL |
| `test/support/relay-contract.ts` | What the whole relay has to do, run on Node.js, in workerd and with PostgreSQL |
| `test/fixtures/proto-v0.124.0/` | Unchanged copies of `contract-tests/` of [Work-Fort/Proto](https://github.com/Work-Fort/Proto) `v0.124.0` |

The core imports only its own files and an allowlist of pure packages. `scripts/check-core-boundary.mjs` enforces that, and `tsconfig.core.json` checks the core without Node or Cloudflare globals.

## Storage

The store has 256 shards, `00` to `ff`, each a Durable Object of its own named `relay-<shard>`. A device and everything that belongs to it are in one shard, so no operation needs two. The relay's secrets name their shard, as `pr1_<shard>_<256 random bits, base64url>`; the store gets only their hashes. Provider tokens are stored encrypted.

Changing the token format, the shard count or the object names orphans everything that is stored.

### PostgreSQL

`src/adapters/postgres/` implements the same ports with PostgreSQL, tested with versions 17 and 18. There is no server entrypoint for it yet. One that uses it does this:

```ts
const pool = createPool({ connectionString });
await migrate(pool); // at every start; applies only what is missing
const store = new PostgresStore(pool); // StorePort, KeyRotationStorePort and SnapshotPort
const rateLimiter = new PostgresRateLimiter(pool);
```

- All shards are in the same tables, with the shard first in every key. A write locks its shard until it has committed, so any number of processes may share the database.
- Connect to the primary, not to a replica: a replica lags behind, and would accept what was already revoked or used. A failover to a replica that isn't synchronous can lose the latest revocations and used proofs.
- Call `store.sweep(Date.now())` and `rateLimiter.sweep()` about every hour. They delete what has expired, only for space.
- Call `advanceKeyRotation` regularly, like the Worker's cron trigger does.
- Rate limits use the database's clock. Expiry uses that of the process, so keep the clocks in sync.

### Moving to another store

`exportShardSnapshot` and `importShardSnapshot` move one shard as versioned JSON (`src/core/domain/shard-snapshot.ts`), between Durable Objects and PostgreSQL in either direction. A snapshot has only hashes of credentials, wake tokens, handles and challenges, and provider tokens as encrypted by `PROVIDER_TOKEN_KEYS`, never the keyring. Still keep it private, since it says which devices and grants exist. An export fails rather than include anything that isn't hashed or encrypted.

An import takes a whole shard or nothing, and only into an empty shard, because an older snapshot would undo revocations and token rotations. Each store remembers the IDs of revoked devices and passes them on in snapshots, so no import brings such a device back.

Neither is reachable over HTTP. On Cloudflare they are RPC methods of `RelayStoreObject`, for code with a binding to it, such as a separate Worker of the operator without a public route. A call can carry at most 32 MiB, so a larger shard can't be moved this way.

**Planned, with Cloudflare reachable.** Clients notice only the pause:

1. Give the new relay the same `RELAY_ORIGIN` and `PROVIDER_TOKEN_KEYS`, and an empty database. Wake tokens and DPoP proofs are bound to the origin.
2. Stop all requests to the old relay and its cron trigger, and wait a minute for wakes in progress. Whatever the old relay still accepts after a shard's export is lost, including revocations.
3. Export all 256 shards, `00` to `ff`, and import each into the same shard of the new store.
4. Compare: the new store's export of each shard has to equal the snapshot.
5. Point the origin at the new relay. Don't let the old one serve again. The way back is the same procedure, into empty Durable Objects.

Rate limits aren't moved, and begin anew.

**Unplanned, with Cloudflare unreachable.** Without an export there is nothing to move, since the relay's secrets are stored only as hashes. A new relay starts empty and refuses the old credentials and wake tokens with `401`. Each device has to enroll again and register each of its Forts again, and wakes don't arrive until then. Don't import an old snapshot instead: devices and grants that were revoked after it would work again, because the new store can't know of that.

## Rate limits

`defaultQuotas` in `src/core/service/limits.ts` has the limits per provider token, registration, sender key, device and address, and the total ones. High-priority wakes beyond their quota are sent with normal priority.

## Development

With [mise](https://mise.jdx.dev):

```sh
mise run ci              # everything below
mise run typecheck
mise run check-boundary
mise run test
mise run build           # bundle the Worker, without deploying
```

The PostgreSQL tests need a real server. They use that of `POSTGRES_URL`, in schemas of their own that they delete again, for example `POSTGRES_URL=postgres://user:password@localhost:5432/postgres mise run test`. Without it they start a temporary server if `initdb` and `postgres` are in the `PATH`. Otherwise only these tests are skipped, with a message; in CI that is an error.

`npm run dev` serves the Worker on `http://localhost:8787`.

## Configuration

| Name | Kind | Value |
|---|---|---|
| `RELAY_ORIGIN` | variable | The exact public origin, such as `https://relay.example.com`. API requests for another origin get a `421`. |
| `PROVIDER_TOKEN_KEYS` | secret | The keyring that encrypts provider tokens at rest. See below. |
| `FCM_SERVICE_ACCOUNT` | secret | The JSON key file of a Google service account that may send with FCM. Its project is the only one used. |
| `FCM_ANDROID_PACKAGE` | variable | The only Android app that gets pushes, such as `com.example.app`. |

Without both FCM settings, Android devices can't enroll or be woken.

## Encryption keys

`PROVIDER_TOKEN_KEYS` is JSON with one or more keys, of which the active one encrypts and all decrypt:

```json
{"active":"k1","keys":{"k1":"<32 random bytes, base64url without padding>"}}
```

A key ID has 1 to 32 characters of `A-Z a-z 0-9 _ -`. It is stored with each token and appears in logs, so don't put anything secret in it. Never use an ID again for another key.

Every 15 minutes the Worker's cron trigger encrypts a bounded number of stored tokens again with the active key, in all 256 shards, and logs a `key_rotation` event with counts and key IDs only. There is no HTTP endpoint for it. `wrangler tail` shows the events.

To replace `k1` with `k2`:

1. Add `k2` to `keys` and leave `k1` active. Deploy that everywhere, so that every running version can decrypt with `k2`.
2. Set `active` to `k2` and keep `k1`. To go back, make `k1` active again and keep `k2`.
3. Wait until no version with `k1` active is running any more, and a later `key_rotation` event has `"targetKeyId":"k2"` and `"retirementSafe":true`. Each event counts the rows of every shard anew; with an old version still running, the next one may be `false` again.
4. Remove `k1`. Keep a copy as long as you may restore a storage snapshot from before step 3. After a restore, put `k1` back first and wait for step 3 again.

`retirementSafe` stays `false` while any shard is unfinished, unreachable or has a token that can't be decrypted. Such tokens are counted in `failedRows` and never changed or deleted. If `unknownKeyIds` names a key, put it back into `keys`.

`retirementSafe` says that nothing needs an old key. It doesn't test the tokens that already name the active key.

## FCM results

| FCM's answer | Wake |
|---|---|
| `404` with the FCM error `UNREGISTERED` | `410`, and the token's generation is dead until the device rotates its token |
| `429`, `5xx`, timeout | `503`, with `Retry-After` if known |
| Everything else, such as refused credentials or a `404` without that error | `500`; nothing is invalidated |

## License

[Apache-2.0](LICENSE)
