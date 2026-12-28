# WorkFort PushRelay

Zero-knowledge, wake-only FCM and APNs push notification relay for WorkFort Cloud and self-hosted Forts.

## Overview

PushRelay forwards opaque, zero-knowledge wake notifications to mobile devices (FCM for Android, APNs for iOS) without inspecting notification content or depending on any external control plane.

- **Authentication:** RFC 9449 DPoP (`Authorization: DPoP <wake_token>` + `DPoP` proof header) bound to each Fort instance's Ed25519 sender key.
- **Portability:** TypeScript Cloudflare Worker frontend over a portable core built on standard Web Fetch/Crypto APIs and strongly consistent storage ports.
- **Self-hosted & Cloud compatible:** Open-source so self-hosted operators can audit the exact relay implementation or host their own instance.
