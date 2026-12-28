# WorkFort PushRelay

Zero-knowledge, wake-only FCM and APNs push notification relay for WorkFort Cloud and self-hosted Forts.

## Overview

PushRelay forwards opaque, zero-knowledge wake notifications to mobile devices (FCM for Android, APNs for iOS) without inspecting notification content or depending on any external control plane.

- **Authentication:** RFC 9449 DPoP (`Authorization: DPoP <wake_token>` + `DPoP` proof header) bound to each Fort instance's Ed25519 sender key.
- **Portability:** TypeScript Cloudflare Worker frontend over a portable core built on standard Web Fetch/Crypto APIs and strongly consistent storage ports.
- **Self-hosted & Cloud compatible:** Open-source so self-hosted operators can audit the exact relay implementation or host their own instance.

## Status

The API is defined by [`workfort/pushrelay/v1/relay.proto`](https://github.com/Work-Fort/Proto/blob/master/proto/workfort/pushrelay/v1/relay.proto). So far `GET /healthz` works and the `/v1` endpoints answer `501`.

## Layout

| Path | Content |
|---|---|
| `src/core/` | The relay itself: domain, ports and HTTP handler (`createRelayHandler`). Only Web Fetch and Web Crypto. |
| `src/adapters/memory/` | In-memory ports for tests |
| `src/adapters/webcrypto/` | AES-GCM encryption of stored provider tokens |
| `src/adapters/cloudflare/` | Worker entrypoint, and storage in a SQLite-backed Durable Object |
| `test/support/store-contract.ts` | What every storage adapter has to do, run against both |

The core imports only its own files and an allowlist of pure packages. `scripts/check-core-boundary.mjs` enforces that, and `tsconfig.core.json` checks the core without Node or Cloudflare globals.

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
