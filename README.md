# WorkFort PushRelay

Zero-knowledge, wake-only FCM and APNs push notification relay for WorkFort Cloud and self-hosted Forts.

## Overview

PushRelay forwards opaque, zero-knowledge wake notifications to mobile devices (FCM for Android, APNs for iOS) without inspecting notification content or depending on any external control plane.

- **Authentication:** RFC 9449 DPoP (`Authorization: DPoP <wake_token>` + `DPoP` proof header) bound to each Fort instance's Ed25519 sender key.
- **Portability:** TypeScript Cloudflare Worker and Node.js container over a portable core built on standard Web Fetch/Crypto APIs and strongly consistent storage ports.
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
| `src/adapters/fcm/` | FCM HTTP v1 sender. Gets its access tokens with a service account, where `FcmSigner` is where another custody of the key plugs in, or from a [token broker](#token-broker). |
| `src/adapters/cloudflare/` | Worker entrypoint, with storage, rate limits and the key rotation's cursor in SQLite-backed Durable Objects |
| `src/adapters/postgres/` | The same storage, rate limits and cursor in PostgreSQL, for Node.js. Not in the Worker. |
| `src/adapters/node/` | HTTP server and snapshot commands for Node.js, the entrypoint of the `Dockerfile` |
| `src/adapters/token-broker/` | An optional [token broker](docs/token-broker.md) for Google Cloud, a server of its own and the entrypoint of `Dockerfile.token-broker`. Not in the Worker. |
| `proto/` | The contract with a token broker, `token.proto`. `npm run generate` makes `src/gen/` from it. |
| `test/support/fake-token-broker.ts` | A strict token broker for tests, written from the contract alone |
| `test/postgres/container-rehearsal.test.ts` | A whole switchover from the Worker to the Node.js server |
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

`src/adapters/postgres/` implements the same ports with PostgreSQL, tested with versions 17 and 18. The server in `src/adapters/node/` uses it, and the `Dockerfile` packages that: see [Running PushRelay as a container](docs/container-deployment.md).

- All shards are in the same tables, with the shard first in every key. A write locks its shard until it has committed, so any number of processes may share the database.
- Connect to the primary, not to a replica: a replica lags behind, and would accept what was already revoked or used. A failover to a replica that isn't synchronous can lose the latest revocations and used proofs.
- The server deletes what has expired every hour, only for space, and calls `advanceKeyRotation` regularly, like the Worker's cron trigger does.
- Rate limits use the database's clock. Expiry uses that of the process, so keep the clocks in sync.

### Moving to another store

`exportShardSnapshot` and `importShardSnapshot` move one shard as versioned JSON (`src/core/domain/shard-snapshot.ts`), between Durable Objects and PostgreSQL in either direction. A snapshot has only hashes of credentials, wake tokens, handles and challenges, and provider tokens as encrypted by `PROVIDER_TOKEN_KEYS`, never the keyring. Still keep it private, since it says which devices and grants exist. An export fails rather than include anything that isn't hashed or encrypted.

An import takes a whole shard or nothing, and only into an empty shard, because an older snapshot would undo revocations and token rotations. Each store remembers the IDs of revoked devices and passes them on in snapshots, so no import brings such a device back.

Neither is reachable over HTTP. On Cloudflare they are RPC methods of `RelayStoreObject`, for code with a binding to it, such as a separate Worker of the operator without a public route. A call can carry at most 32 MiB, so a larger shard can't be moved this way.

[Running PushRelay as a container](docs/container-deployment.md) has the commands and runbooks:

- **Planned, with Cloudflare reachable:** pause, export, import, and point the origin at the new relay. Clients notice only the pause. Rate limits aren't moved, and begin anew.
- **Unplanned, with Cloudflare unreachable:** there is nothing to move, since the relay's secrets are stored only as hashes. Each device has to enroll again. Never import an old snapshot instead: it would bring back what was revoked after it.

## Rate limits

`defaultQuotas` in `src/core/service/limits.ts` has the limits per provider token, registration, sender key, device and address, and the total ones. High-priority wakes beyond their quota are sent with normal priority.

## Development

With [mise](https://mise.jdx.dev):

```sh
mise run ci              # everything below
mise run typecheck
mise run check-boundary
mise run check-generated # src/gen/ is what proto/ says
mise run test
mise run build           # bundle the Worker, without deploying
docker build .           # the container image; CI also starts it
docker build -f Dockerfile.token-broker . # the same for the token broker
```

The PostgreSQL tests need a real server. They use that of `POSTGRES_URL`, in schemas of their own that they delete again, for example `POSTGRES_URL=postgres://user:password@localhost:5432/postgres mise run test`. Without it they start a temporary server if `initdb` and `postgres` are in the `PATH`. Otherwise only these tests are skipped, with a message; in CI that is an error.

Some of them start the compiled server in `dist-node/`. `npm test` compiles it first; before running `vitest` directly, use `npm run build:node`.

`npm run dev` serves the Worker on `http://localhost:8787`.

## Configuration

Of the Worker. The container has [some more](docs/container-deployment.md#configuration).

| Name | Kind | Value |
|---|---|---|
| `RELAY_ORIGIN` | variable | The exact public origin, such as `https://relay.example.com`. API requests for another origin get a `421`. |
| `RELAY_STANDBY` | variable | `true` or `1` fences this deployment off: see [Standby](#standby). Unset, empty, `false` or `0`: normal operation. With anything else, every API request gets a `500`. |
| `PROVIDER_TOKEN_KEYS` | secret | The keyring that encrypts provider tokens at rest. See below. |
| `FCM_SERVICE_ACCOUNT` | secret | The JSON key file of a Google service account that may send with FCM. Its project is the only one used. |
| `FCM_ANDROID_PACKAGE` | variable | The only Android app that gets pushes, such as `com.example.app`. |

| `FCM_TOKEN_BROKER_ORIGIN` | variable | The origin of a [token broker](#token-broker), such as `https://token.example.com`. |
| `FCM_TOKEN_BROKER_ENVIRONMENT` | variable | The environment that the broker serves, such as `production`. Part of what is signed. |
| `FCM_TOKEN_BROKER_KEYS` | secret | The keys that sign requests to the broker. |
| `FCM_PROJECT_ID` | variable | The Firebase project that the broker's tokens are for. |

Set either `FCM_SERVICE_ACCOUNT` or the four settings of a token broker, and `FCM_ANDROID_PACKAGE` with both. Without them, Android devices can't enroll or be woken. With both, or with only some of the broker's, every API request gets a `500`: the relay never chooses between them or falls back.

## Standby

With `RELAY_STANDBY` set, a deployment only takes back what it once granted. Use it to fence off one deployment while another one takes over, or before it does.

- `/v1/registrations/revoke` and `/v1/device/revoke` go on as always, so nobody is kept from revoking.
- Every other API request gets a `503` (`provider_unavailable`): enrollments, token rotations, new registrations and wakes. Credentials aren't looked at, and nothing is used up or sent.

A revocation counts for the store of the deployment that got it, and for no other. So standby doesn't replace stopping all requests while a store is exported: see [Planned switchover](docs/container-deployment.md#planned-switchover).

## Token broker

Instead of holding a service account's key, the relay can ask a service of yours for access tokens. Use this if several deployments exist of which only one may send, or if no Google key may exist. Self-hosted relays usually don't need it. This repository has the contract, [`token.proto`](proto/workfort/pushrelay/token/v1/token.proto), the client, and a broker for Google Cloud: see [Running the token broker](docs/token-broker.md).

- **Requests** are signed with HMAC-SHA-384 and work once. They say nothing about devices or messages. Redirects are refused.
- **Tokens stay in memory.** On Cloudflare, one `TokenCoordinatorObject` asks for all isolates, and never uses its storage. The container does the same inside its process. Each has at most one request to the broker open. Several containers each ask for themselves.
- **Permission to wake:** each answer also says until when the relay may wake devices. It is checked before a wake's credentials are looked at, again in the store as each step is saved, and before the wake is confirmed.
- **Without a token or permission** a wake gets a `503`, with `Retry-After` if the broker gave one. Nothing is queued, no DPoP proof is used up and no device is invalidated. The wake token isn't looked at, so a relay that isn't active never calls one unknown.
- **Revocations never need the broker.** Neither do new registrations and the completion of enrollments and token rotations. They go straight to the store, also while the broker is down or another deployment is active.
- **Beginning an enrollment or a token rotation** sends a challenge, for which FCM needs an access token. Without one the answer is a `503`.
- The broker therefore doesn't keep an inactive relay from changing its own store. To fence that off as well, set [`RELAY_STANDBY`](#standby).
- A new process or an evicted object knows nothing. It asks the broker before its first wake or challenge, and answers `503` if that fails.

`FCM_TOKEN_BROKER_KEYS` has one or two keys, of which the active one signs:

```json
{"active":"c1","keys":{"c1":"<48 random bytes, base64url without padding>"}}
```

To replace `c1`, let the broker accept `c2` too, deploy the relay with `c2` active, check that a `token_broker_failed` event doesn't follow, and then remove `c1` from the broker. The relay never tries its other key by itself.

A `token_broker_failed` event in the log has only a `reason`, such as `not_active`, `not_authenticated` or `unreachable`.

## Encryption keys

`PROVIDER_TOKEN_KEYS` is JSON with one or more keys, of which the active one encrypts and all decrypt:

```json
{"active":"k1","keys":{"k1":"<32 random bytes, base64url without padding>"}}
```

A key ID has 1 to 32 characters of `A-Z a-z 0-9 _ -`. It is stored with each token and appears in logs, so don't put anything secret in it. Never use an ID again for another key.

Every 15 minutes the Worker's cron trigger, or the container by itself, encrypts a bounded number of stored tokens again with the active key, in all 256 shards, and logs a `key_rotation` event with counts and key IDs only. There is no HTTP endpoint for it. `wrangler tail` or the container's log shows the events.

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
| `401` | One new access token is tried. If FCM refuses that too, `500` |
| `429`, `5xx`, timeout | `503`, with `Retry-After` if known |
| Everything else, such as refused credentials or a `404` without that error | `500`; nothing is invalidated |

## Releases

Every push to `master` runs the [Release workflow](.github/workflows/release.yml). `scripts/release-plan.mjs` takes the version from the commits since the latest tag that change what is released, such as `src/` or a `Dockerfile`:

| Commits | Version |
|---|---|
| Any `feat:` | The next minor version. The first release is `v0.1.0`. |
| Otherwise any `fix:`, `perf:` or `revert:` | The next patch version |
| Only others | No release |
| Any breaking change, so with `!` before the colon or a `BREAKING CHANGE:` footer | The workflow fails. To release the next major version, run it by hand with `allow_major_bump` set and `dry_run` cleared. |

A release has:

- the container images `ghcr.io/work-fort/push-relay` and `ghcr.io/work-fort/push-relay-token-broker` for `linux/amd64` and `linux/arm64`, tagged with the version and `latest`. The release notes pin their digests.
- the bundled Worker, `push-relay-worker-<tag>.tar.gz`, with `SHA256SUMS`.

Run by hand, the workflow is a dry run by default: it checks and builds everything, and publishes nothing. If a run failed halfway, run it again. It continues the same release.

## License

[Apache-2.0](LICENSE)
