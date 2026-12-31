# Running PushRelay as a container

The image runs the same relay as the Cloudflare Worker, on Node.js with PostgreSQL. It has two uses: hosting the relay without Cloudflare, and taking over from a Worker.

- [Build and run](#build-and-run)
- [Configuration](#configuration)
- [Behind a proxy or load balancer](#behind-a-proxy-or-load-balancer)
- [Health and shutdown](#health-and-shutdown)
- [FCM credentials](#fcm-credentials)
- [Snapshots](#snapshots)
- [Planned switchover](#planned-switchover)
- [Recovery when the old relay is unreachable](#recovery-when-the-old-relay-is-unreachable)

## Build and run

```sh
docker build -t push-relay .
docker run --read-only --stop-timeout 30 -p 127.0.0.1:8080:8080 --env-file relay.env push-relay
```

Each [release](../README.md#releases) also has the image ready to run, as `ghcr.io/work-fort/push-relay`. Use the digest in the release notes to pin it.

The image has no secret and no configuration in it. It runs as user 1000, needs no writable file system, and listens with plain HTTP on port 8080. TLS has to end at a proxy in front of it.

Each start creates or updates the tables. Several containers may share a database, also with two versions during a rolling update. The database has to be the primary: see [PostgreSQL](../README.md#postgresql).

## Configuration

Environment variables. A missing or malformed one ends the start with a message that names it and never quotes its value.

| Name | Secret | Value |
|---|---|---|
| `RELAY_ORIGIN` | | Required. The exact public origin, such as `https://relay.example.com`. |
| `RELAY_STANDBY` | | `true` or `1` fences this relay off, except for revocations: see [Standby](../README.md#standby). Default: `false`. |
| `POSTGRES_URL` | yes | Required. Over a network, use TLS with a verified certificate: `?sslmode=verify-full`. |
| `PROVIDER_TOKEN_KEYS` | yes | Required. The keyring of [Encryption keys](../README.md#encryption-keys). |
| `FCM_SERVICE_ACCOUNT` | yes | The JSON key file of a service account. See [FCM credentials](#fcm-credentials). |
| `FCM_ANDROID_PACKAGE` | | The only Android app that gets pushes. Needed with `FCM_SERVICE_ACCOUNT` or a token broker. |
| `FCM_TOKEN_BROKER_ORIGIN` | | Instead of `FCM_SERVICE_ACCOUNT`: the origin of a [token broker](../README.md#token-broker). Needs the next three. |
| `FCM_TOKEN_BROKER_ENVIRONMENT` | | The environment that the broker serves, such as `production`. |
| `FCM_TOKEN_BROKER_KEYS` | yes | The keys that sign requests to the broker. |
| `FCM_PROJECT_ID` | | The Firebase project that the broker's tokens are for. |
| `CLIENT_IP_HEADER` | | The header in which your proxy gives the client's address. |
| `CLIENT_IP_TRUSTED_HOPS` | | How many of your proxies add to that header. Default 1. |
| `HOST` | | The address to listen on. Default: all. |
| `PORT` | | Default 8080. |
| `KEY_ROTATION_INTERVAL_SECONDS` | | The pause between two runs of the key rotation. Default 900. |
| `SHUTDOWN_GRACE_SECONDS` | | How long a shutdown waits for what is in progress. Default 25. |

## Behind a proxy or load balancer

- Pass the `Host` header on unchanged. API requests for another host than that of `RELAY_ORIGIN` get a `421`.
- Set `CLIENT_IP_HEADER` if, and only if, every request comes through a proxy that sets it. Rate limits per address depend on it.
  - Without it, the address of the connection counts and every header is ignored. Behind a proxy all clients then share the quotas of one address.
  - The last entry of the header counts, because a proxy appends to what the client sent. With two proxies of yours in a row that both append, set `CLIENT_IP_TRUSTED_HOPS` to 2.
  - If the header is missing or its entry isn't an IP address, the address is unknown, and all such requests share one quota.
- Make the container's port unreachable except for the proxy. Whoever reaches it directly can choose the header.
- Keep the proxy's idle timeout below 75 seconds, after which the relay closes idle connections.

## Health and shutdown

| Path | Answer |
|---|---|
| `GET /healthz` | `200` while the process serves requests. For a liveness check. |
| `GET /readyz` | `200` if PostgreSQL answers, takes writes and has all tables, else `503`. For the load balancer. The result is up to a second old. |

After `SIGTERM` or `SIGINT` the relay takes no new connections, finishes the requests in progress and the current run of the key rotation, closes its database connections and exits with `0`. If that takes longer than `SHUTDOWN_GRACE_SECONDS`, it exits with `1`. This loses nothing: the sender of an interrupted wake repeats it. Let the container's own stop timeout be longer than the grace period; Docker's default of 10 seconds isn't.

Key rotation and the removal of expired rows run inside the process. No HTTP endpoint starts them. `key_rotation` events are on standard output and errors on standard error, as lines of JSON without any request data.

## FCM credentials

Without FCM settings the relay starts, but sends nothing: enrollments and wakes of Android devices get a `500`. The line `{"type":"listening",…}` at the start says `"fcm":"unconfigured"` then.

`FCM_SERVICE_ACCOUNT` puts the private key into the memory of the relay. To keep it elsewhere, such as in a KMS or a signing service, implement `FcmSigner` of `src/adapters/fcm/signer.ts` and use it in `createFcm` of `src/adapters/node/main.ts`. The relay hands it the claims of a token request and gets a signature, never the key. No such signer is included yet.

### With a token broker

With the four settings of a [token broker](../README.md#token-broker), the relay holds no Google key at all. The line `{"type":"listening",…}` says `"fcmMode":"token_broker"` then. A start with a service account as well is refused.

- The broker decides whether this relay may wake devices. Until it says so, wakes and new challenges get a `503`. Revocations, new registrations, and the completion of enrollments and token rotations go on without it. `GET /readyz` doesn't depend on it, so that a broker's outage doesn't take the container out of service.
- The process keeps the token and the permission in memory only, so each start asks again. They are in no snapshot either.
- Give each deployment a caller key of its own, so that the broker can tell them apart.
- Keep the clock in sync. The broker refuses requests that are more than 60 seconds old or 5 seconds in the future.

## Snapshots

The image also moves all 256 shards between PostgreSQL and a directory, with one file `<shard>.json` for each, `00.json` to `ff.json`. Only `POSTGRES_URL` is needed.

```sh
mkdir -m 700 snapshots
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/snapshots:/snapshots" -e POSTGRES_URL \
  push-relay snapshot export /snapshots
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/snapshots:/snapshots:ro" -e POSTGRES_URL \
  push-relay snapshot import /snapshots
```

- An export needs an empty directory. It isn't one moment for all shards, so stop the relay before it.
- An import checks all 256 files before it writes, imports each into an empty shard only, and reads each back to compare it. It prints a summary and exits with `0` only if every shard has the content of its file.
- After an interruption, run the import again. Shards that are done are skipped. `conflicts` names shards with other content, which are never changed.
- The files have hashes and encrypted tokens, not credentials or the keyring. Still keep them private, and delete them after the switchover.

Neither command is reachable over HTTP.

## Planned switchover

For a move from a Worker to the container while both work. Clients keep their credentials and notice only the pause. CI rehearses these steps with a real PostgreSQL, a local Worker and a fake FCM, in `test/postgres/container-rehearsal.test.ts`.

**Before:**

1. Create an empty PostgreSQL database.
2. Prepare the container with the same `RELAY_ORIGIN` and `PROVIDER_TOKEN_KEYS` as the Worker. Wake tokens and DPoP proofs are bound to the origin, and stored tokens can't be read without the keyring.
3. Have a way to call `exportShardSnapshot` of `RelayStoreObject` for each shard and save the results as `<shard>.json`: a separate Worker of yours with a binding to it and no public route. This repository doesn't include one.
4. Lower the TTL of the origin's DNS record.

**Switchover:**

1. Stop all requests to the Worker and its cron trigger, and wait a minute for wakes in progress. Whatever it still accepts after a shard's export is lost, including revocations. `RELAY_STANDBY` alone isn't enough for this step, because the Worker still accepts revocations then.
2. Export all 256 shards.
3. Run `snapshot import`. Go on only if it exits with `0`, and compare the number of `devices` with what you expect.
4. Start the container, and wait until `GET /readyz` answers `200`.
5. Check the first `key_rotation` events: `unknownKeyIds` has to be empty and `failedRows` 0. Otherwise the keyring is wrong. Stop, and correct it before clients arrive.
6. Point the origin at the container. Send a wake to a test device, and make sure that the Worker never serves again. Deploy it with `RELAY_STANDBY` set as a safeguard against a leftover route: it then sends and grants nothing. A revocation that still reached it would count only there, so remove its routes all the same.
7. Delete the snapshot files.

**Way back:** before step 6, start the Worker again and drop the new database. After it, the Worker's data is outdated and would accept what was revoked since. So go back with the same procedure in the other direction: stop the container, run `snapshot export`, and import into *empty* Durable Objects.

### With a token broker

The broker makes sure that two relays never send at once. Between switchover steps 1 and 6, let it give nothing to either side until everything that the old relay got has ended: at most an hour for the token and permission, plus a margin for requests in progress and clock differences. Only then let it activate the container. Wakes are delayed for that long.

The broker stops only wakes and challenges. The old relay still accepts registrations and completions into its own store unless `RELAY_STANDBY` is set, and revocations even then, so step 1 is needed all the same. After the end of its permission it answers wakes with `503`, also to clients whose DNS still points at it and also after a rollback of its code.

## Recovery when the old relay is unreachable

Without an export there is nothing to move. The relay stores its secrets only as hashes, so nobody can rebuild them.

1. Start the container with an empty database, the same `RELAY_ORIGIN`, and preferably a new keyring.
2. Point the origin at it, and make sure that the old relay doesn't serve again when it comes back.
   With a [token broker](../README.md#token-broker), the old relay can't wake devices without its permission. It can still change its own store, so also set `RELAY_STANDBY` on it as soon as you can reach it.
3. Old device credentials and wake tokens get a `401`. Each device has to enroll again, and register each of its Forts again. Until then, no wakes arrive.

**Don't import an old snapshot to avoid that.** Devices and registrations that were revoked after it would work again, because the new database can't know of the revocations. The import can't detect this: it only keeps out devices whose revocation is in the snapshot or in the database.

If the old relay comes back before devices have enrolled again, you can still choose the planned switchover: stop the container, and start over with its export and another empty database. Whatever was enrolled in the meantime is lost then.
