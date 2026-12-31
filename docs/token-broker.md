# Running the token broker

The token broker gives a relay short-lived access tokens that can only send with FCM, so that no relay holds a Google key. It also decides which of several relay deployments may send. It has no say in revocations: see the [README](../README.md#token-broker). Most self-hosted relays need neither: they can use `FCM_SERVICE_ACCOUNT` instead.

It is a small HTTP server for Cloud Run, or anything else on Google Cloud with a metadata server. The contract is [`token.proto`](../proto/workfort/pushrelay/token/v1/token.proto); the relay's side is in the [README](../README.md#token-broker).

```sh
docker build -f Dockerfile.token-broker -t token-broker .
```

The image runs as user 1000, writes no files and works with `--read-only`.

## Configuration

| Name | Secret | Value |
|---|---|---|
| `TOKEN_BROKER_ENVIRONMENT` | | Part of what relays sign, such as `production`. The same as their `FCM_TOKEN_BROKER_ENVIRONMENT`. |
| `TOKEN_BROKER_CALLER_KEYS` | yes | The keys of each deployment. See below. |
| `TOKEN_BROKER_FCM_SENDER_SA` | | The email address of the service account that tokens are made for. |
| `TOKEN_BROKER_NONCE_BUCKET` | | The Cloud Storage bucket that remembers used requests. |
| `TOKEN_BROKER_STATE_BUCKET` | | The bucket with the record of the active side. |
| `TOKEN_BROKER_STATE_OBJECT` | | The name of that record. Default `active-side.json`. |
| `TOKEN_BROKER_MAX_CONCURRENT` | | How many token requests one process works on at once. Default `32`. More get a `429`. |
| `HOST`, `PORT` | | Where it listens. Default: all interfaces, `8080`. |
| `SHUTDOWN_GRACE_SECONDS` | | How long a stop waits for requests in progress. Default `15`. Cloud Run ends a container 10 seconds after `SIGTERM`, so set less there. |

A missing or malformed setting stops the start, with a message that names the setting but not its value.

### Caller keys

```json
{"worker":{"w1":"<48 random bytes, base64url without padding>"},"container":{"c1":"<another>"}}
```

Each side is one deployment of the relay, with a name of your choice other than `neither`. It has one or two keys. No key ID and no key may appear twice, also not on different sides. Key IDs and side names appear in logs.

To replace a key, add the new one next to it, deploy the broker, make the relay sign with the new one, and then remove the old one here.

## Google Cloud

The broker uses the service account that it runs as, through the metadata server. It can't be given a key file. That account needs:

- `iam.serviceAccounts.getAccessToken` on the sender's service account, such as with the role Service Account Token Creator on that account alone. The IAM Service Account Credentials API has to be enabled.
- `storage.objects.create` in the nonce bucket.
- `storage.objects.get` on the state bucket, and nothing that can write there.

The sender's service account needs only the permission to send with FCM.

Use two private buckets. In the nonce bucket, let a lifecycle rule delete objects after a day. Never delete them within the first few minutes, because a request could then be used again.

Before you go live, send the same signed request twice. The second answer has to be `409`. A `503` is just as safe, but means that the storage doesn't tell an object that exists from a missing permission. Then a second forced refresh within a minute also gets a `503` instead of a `429`.

## The active side

The record in the state bucket says who may send:

```json
{"active":"worker","turn":1,"earliest_activation_at":"2026-01-01T00:00:00Z"}
```

- `active` is a side of `TOKEN_BROKER_CALLER_KEYS`, or `neither`.
- `turn` is a whole number from 1 on. It has to go up each time `active` changes.
- `earliest_activation_at` is an RFC 3339 time. Before it nobody gets a token.

The broker only reads it, twice for each request: first, and again right before the answer. If it changed in between, the token is thrown away. A record that is missing, unreadable or has other fields gives nobody a token.

To move from one side to another, first write `neither` with a higher turn. What the old side already got stays valid for at most an hour, so activate the new side only after that and a margin for clock differences and requests in progress. Put that time into `earliest_activation_at`.

## Answers

| Status | Code | Reason |
|---|---|---|
| `200` | | An access token, its end, and the turn |
| `401` | `NOT_AUTHENTICATED` | Everything that isn't a correctly signed token request, whatever is wrong with it |
| `401` | `TOO_OLD` | Signed more than 60 seconds ago or 5 seconds ahead |
| `403` | `NOT_ACTIVE` | The caller isn't the active side, or the side has just changed |
| `409` | `ALREADY_USED` | The request was used before |
| `429` | `SLOW_DOWN` | Too many requests at once, or a second forced refresh in the same minute. With `Retry-After`. |
| `503` | `UNAVAILABLE` | Google didn't answer as expected. The broker never answers with a token that it couldn't check. |

`GET /healthz` says only that the process runs, and doesn't ask Google.

Access tokens stay in the memory of one process. Requests that arrive together share one request to Google. A token is replaced 10 minutes before its end, or as soon as a relay says that FCM refused it.

Run at most one instance if you can. Several are safe, but each has a token of its own: after FCM refused a token, another instance may answer with it again until the relay's next forced refresh, at most a minute later.

## Logs

Each line is JSON. `token_granted` and `token_refused` have the side, key ID and code of a request that was correctly signed; for `UNAVAILABLE` also what failed, such as `"dependency":"iam","problem":"status","status":403`. Tokens, signatures, nonces and bodies are never logged.
