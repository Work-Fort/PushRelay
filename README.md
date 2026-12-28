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
| `src/adapters/webcrypto/` | AES-GCM encryption of stored provider tokens |
| `src/adapters/fcm/` | FCM HTTP v1 sender, with its OAuth 2.0 access tokens |
| `src/adapters/cloudflare/` | Worker entrypoint, with storage and rate limits in SQLite-backed Durable Objects |
| `test/support/store-contract.ts` | What every storage adapter has to do, run against both |
| `test/support/relay-contract.ts` | What the whole relay has to do, run on Node.js and in workerd |
| `test/fixtures/proto-v0.124.0/` | Unchanged copies of `contract-tests/` of [Work-Fort/Proto](https://github.com/Work-Fort/Proto) `v0.124.0` |

The core imports only its own files and an allowlist of pure packages. `scripts/check-core-boundary.mjs` enforces that, and `tsconfig.core.json` checks the core without Node or Cloudflare globals.

## Storage

The store has 256 shards, `00` to `ff`, each a Durable Object of its own named `relay-<shard>`. A device and everything that belongs to it are in one shard, so no operation needs two. The relay's secrets name their shard, as `pr1_<shard>_<256 random bits, base64url>`; the store gets only their hashes. Provider tokens are stored encrypted.

Changing the token format, the shard count or the object names orphans everything that is stored.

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

`npm run dev` serves the Worker on `http://localhost:8787`.

## Configuration

| Name | Kind | Value |
|---|---|---|
| `RELAY_ORIGIN` | variable | The exact public origin, such as `https://relay.example.com`. API requests for another origin get a `421`. |
| `PROVIDER_TOKEN_KEY` | secret | 32 random bytes, base64url without padding. Encrypts provider tokens at rest. |
| `FCM_SERVICE_ACCOUNT` | secret | The JSON key file of a Google service account that may send with FCM. Its project is the only one used. |
| `FCM_ANDROID_PACKAGE` | variable | The only Android app that gets pushes, such as `com.example.app`. |

Without both FCM settings, Android devices can't enroll or be woken.

## FCM results

| FCM's answer | Wake |
|---|---|
| `404` with the FCM error `UNREGISTERED` | `410`, and the token's generation is dead until the device rotates its token |
| `429`, `5xx`, timeout | `503`, with `Retry-After` if known |
| Everything else, such as refused credentials or a `404` without that error | `500`; nothing is invalidated |

## License

[Apache-2.0](LICENSE)
