# Site-bound chat API

Node.js 24 and 26 run this service directly from TypeScript. The [v1 API contract](openapi.v1.yaml) covers health, readiness, capabilities, questions, session-bound evidence and reset.

## Offline rehearsal

From this directory, use a fresh output path.

```sh
node src/cli.ts smoke --request fixtures/smoke.json --out ./out/demo
```

The smoke starts an ephemeral loopback server, asks both sites concurrently, expands a Climate citation, continues that conversation through the #15 replay provider and its independent fixture reviewer, and verifies that the second site keeps working after the Climate mount is revoked. It stops the server and writes a sanitized `smoke-report.json`. The checked-in mounts came from #21's synthetic rehearsal release flow. Fixture pointers renew locally in rehearsal mode. The smoke uses zero live provider calls.

Start a persistent offline instance for an API or widget preview.

```sh
node src/cli.ts serve --config fixtures/offline.ts
```

This listens on `127.0.0.1:8787` by default. Set `AKE_CHAT_PORT=0` for an ephemeral port and read the startup JSON for the address. Set `AKE_CHAT_ORIGIN` to the widget preview's exact origin, such as `http://localhost:5173`. The default allowed origin is `https://synthetic-pages.example`.

| Route | KB | Anonymous access | Fixture bearer |
| --- | --- | --- | --- |
| `climate` | `climate` | Bounded public grant | `fixture-only-climate-token` |
| `fictional` | `fictional` | Denied | `fixture-only-fictional-token` |

Ask Climate `What published example data is available?` and follow up with `What does it say?`. Ask the fictional site `published`. Both fixtures support edition `2025-07`, kind `bulletin` and region `global`. Use fixture tokens only with this rehearsal.

The first verified public question returns opaque `session` and `caller` values. Present `X-Chat-Caller: <caller>` with the session for follow-ups, evidence and reset. Keep the caller secret per conversation. Token clients present a site-scoped server grant on every call. Prefer a server-side proxy when a widget needs a private token. A shared Pages origin permits browser delivery to both sites. The selected route and its server-side grant authorize each operation.

The first question defaults to the intersection of the current registry grant and approved mount. History only searches editions listed by the selected registry revision. Each session has one effective filter scope and published version. An omitted filter set on a follow-up reuses the previous request's filters. Reset or start a new conversation to change filters. If a newer version is active, send `transition: true` with the old authorized session. The returned session starts with fresh context and new evidence handles. Evidence handles apply to the latest verified turn. An in-flight completion is discarded when the session expires, resets or loses access. Answers and evidence use JSON responses with no incremental output.

## Authorized service deployment

Supply an absolute path to a trusted configuration module with a default factory returning the typed `Deployment` from [src/index.ts](src/index.ts). The factory accepts configuration from the service operator and can return the network address and a graceful shutdown callback.

```sh
node services/chat/src/cli.ts serve --config /etc/ake/chat.ts
```

For each route, configure the allowed origins, route limits, active #21 mount grant, current #5 site policy and request principals. Give `mount()` the exact approved mount scope and policy digest. Supply `registry()` and `tokens()` from trusted server state so revocations are visible during a request. Set `mode: "live"` only for a live approved store. Keep release signing keys, private release state, review inputs and drafts outside the service. Supply a deterministic `classify(source, recordId)` for the approved revision's record kind and dimensions. For record-linked evidence in a visibility scope narrower than the approved mount, return a trusted `recordAccess` entry with the pinned `recordId`, `inputRevision`, `inputRoot` and the archive record's own `access`. Prepare this mapping outside the service from approved revision metadata. A missing or mismatched record-access entry excludes that evidence from a narrower view. For full-mount reads, an unclassified record-linked passage requires outbound permission for every visibility class permitted by the mount. Values without a trusted classification are excluded. Configure `read-evidence`, a suitable profile and read limits. The service further checks date, edition, source and field visibility. An unavailable mount affects the requested site alone. Readiness only reports whether each release mount opens. It makes no provider call.

The `QuestionHandler` receives one KB, a scoped search, reread prior references, an abort signal and the metered `call()` wrapper. Return only references observed on that turn or the supplied verified context. The gateway independently rereads those references and emits exact quotes from the originals. Use `call()` for each provider operation, pass through its signal and remaining budget, and await its result. Set `handler: claudeExtract({ model, apiKey, metering })` for the optional live extractive handler after separately authorizing outbound Anthropic access in both the registry scope and the release scope. Load the key and metering table from approved server configuration. This handler uses the existing #8 provider client, sends scoped evidence spans as checked documents, and selects original passages. Its model output cannot supply answer text. The specialized #15 adapter runs separately as a synthetic replay fixture.

The HTTP server enforces request bytes, minute rate, concurrency, turn tokens, deadline and daily spend. Route limits cover all callers to the route. Public allowance and token principal limits also apply. A turn reserves its configured maximum cost before work starts and refunds unused cost when accounting is known. Uncertain provider failures charge the unused reservation. A timed-out or disconnected client stops waiting immediately. The reservation and concurrency slot remain held until in-flight provider work settles. Process-local UTC daily counters reset on restart. Use an independently enforced durable provider quota for paid operation, and use a single service process per budget until a shared ledger is available.

The operator can manually call `exportReviewed` or `deleteReviewed` on the service returned by `createChat`. The trusted `reviewExport` hook must authorize the site, access class, selected pseudonymous request IDs and review reference. Transport errors and provider error text are excluded. Retained metadata consists of a random request ID, fixed outcome, release version, provider-call count, metering and duration. A diagnostic for an operation still in flight shows the reservation until the operation settles. Final usage updates only diagnostics still retained and within their original retention period. Records expire automatically and stay in process memory. The HTTP API exposes neither diagnostics nor an export or feedback-write route.

## Container and permissions

Use Node.js 24 with this repository mounted read-only, the approved runtime mount read-only and the trusted config mounted read-only. This service uses #21's IPC lock for final emission. The operator updating the store must use the same canonical mount path and compatible IPC namespace. The Linux abstract lock socket requires a shared network namespace with the release writer. In a Linux single-host arrangement where the writer uses the host network namespace and the same mount path, an example is:

```sh
docker run --rm --read-only --network host \
  --mount type=bind,source="$PWD",target=/app,readonly \
  --mount type=bind,source=/srv/ake/mounts,target=/srv/ake/mounts,readonly \
  --mount type=bind,source=/etc/ake,target=/etc/ake,readonly \
  -w /app node:24 node --permission \
  --allow-fs-read=/app --allow-fs-read=/srv/ake/mounts --allow-fs-read=/etc/ake \
  services/chat/src/cli.ts serve --config /etc/ake/chat.ts
```

Keep the configured listener on loopback when a reverse proxy handles public TLS. The production handler uses read-only content and in-memory sessions and diagnostics. The offline #15 replay separately needs a private writable temporary directory for its synthetic projection. To exercise a read-only Node process with prebuilt synthetic mounts, set `AKE_CHAT_MOUNT_ROOT` to that mount directory and use `fixtures/offline.ts`. This chooses the read-only synthetic handler.

To validate the same container setup on Node.js 26 before switching a deployment, use `node:26` and add `--allow-net` after `--permission`. Node.js 26 requires this flag for the HTTP listener and IPC lock. Keep the read-only mounts and file permission flags in place.

From the repository root run `npm run verify -- services/chat`. This checks types, fixture isolation, HTTP acceptance tests and the standalone smoke. The live release, paid provider and deployment configuration require their own authorization and rehearsal.
