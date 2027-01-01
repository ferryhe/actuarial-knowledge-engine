# Per-KB release and recovery

From `modules/release/`, use Node.js 24 and a fresh private output path.

```sh
node src/cli.ts rehearse --request fixtures/rehearse.json --out ./out/demo
node src/cli.ts rehearse --request fixtures/failures/tampered.json --out ./out/tampered
```

The first command creates an isolated temporary build, trust store and runtime for Climate and a fictional second mount. It records the exact visible Climate payload, pointer digests before and after each operation, and denied operations. Each transition checks the B-arm neighbor through the read-only API and records availability, the hash and size of every visible payload file, and separate `active.json` and `manifest.json` evidence. The tampered example exits 3 and retains its failed-authorization record. Set `scenario` to `alone` to run Climate without another mount. The example uses no credentials, network providers, actual human grades or production store.

From the repository root, run `npm run verify -- modules/release`.

## Operator workflow

Keep the host configuration, candidate builds, clearances, evidence packets and reports private. Operator outputs, review copies and release state must reside outside the physical runtime mount, even when a path uses a filesystem alias. The release operator supplies `--host <trusted-host.json>` to the five operator commands. The request file cannot supply that configuration. With `inspect`, the fresh output contains the exact prospective runtime projection under `review/` and the decision, manifest and signing binding in `report.json`.

| Command | Request | Result |
| --- | --- | --- |
| `inspect` | `kbId`, candidate `directory`, `candidateDigest` | Target assessment and the exact projection to review |
| `approve` | Candidate request plus detached `approval` | Records the verified signed approval in the private store |
| `promote` | Approved request plus `expectedVersion` | Revalidates proof and activates the staged immutable snapshot for that KB |
| `rollback` | `kbId`, `expectedVersion` | Restores a still-authorized compatible prior snapshot or disables the KB |
| `revoke` | `kbId`, `expectedVersion`, `candidateDigest` | Denies that revision and disables the KB when it was active |
| `rehearse` | Fixture-style `version` and `scenario` | Isolated test-only recovery report |

```sh
node src/cli.ts inspect --host /private/host.json --request /private/candidate-request.json --out ./out/inspection
```

`Host.base` is relative to the CLI host file. Candidate and evidence paths, `stateRoot` and `mountRoot` are relative to that base. Programmatic callers supply absolute roots and a trusted base. The host provides its `mode` (`live` or `rehearsal`) and `targets` keyed by KB. A target has the trusted `policy` pin, `clearances` and `studies` keyed by candidate digest, and `reviewers` keyed by reviewer ID. Each reviewer entry holds its Ed25519 public key and trust mode. Pins use `path` and lowercase SHA-256 `sha256`. The clearance pins the exact #14 `scope`, schema, `policyDigest`, mode, expiry and optional approved originals file. Live and rehearsal key rings, roots and evidence are independently provisioned.

The build identity writes candidate artifacts under a private build root. The reviewing identity reads the private candidate and exact projected bytes. It checks published facts, derived text, citations, access and accidental disclosures before signing. Its private key stays with that reviewer. The reviewer signs the canonical UTF-8 JSON bytes of `binding` plus `reviewer` and UTC `expiresAt` using Ed25519. The approval is `{ body, signature }` with a base64 signature. The binding covers the target KB and candidate, full projection, clearance, selected arm, held conditions including model and budget, policy, and scoring report. The release writer verifies the independent public key and records the approval before activation.

A persisted `active.json` starts at version 1. Supply `expectedVersion: 0` on the first update and the observed version on each subsequent one. Concurrent writes to the same KB are exclusive. On contention, reread the pointer and decide whether the original precondition still holds. The writer stages the snapshot and records a private `commit-intent` with before and after pointer digests. The transition takes effect when `active.json` is atomically replaced. Promotion and rollback recheck the replacement entry’s effective expiry after preparing the pointer and immediately before replacement. Its `receiptId` identifies the intent. A pre-replacement crash may leave an inert snapshot or intent. The current pointer and chained before/after digests establish which transitions committed.

The approved arm is recorded in the active pointer, runtime manifest and session. Arm A mounts only the original index and approved rows. Arm B adds the #13 scoped Wiki map and its exact sections. `inspect` lists the chosen arm’s exact proposed payload when the evidence qualifies, and writes those bytes to the private review directory. It excludes the native build Wiki, unprojected archive rows, #14 integrity proof, record drafts and private receipts. Archive-backed candidate rows must fit the released scope in their entirety. The writer compacts only proved exact rows and rebases their addresses. If a required row contains an inaccessible field, this release is blocked until a compatible clearance or candidate is prepared. Climate's typed adapter extensions are covered by the projection review. Additional domain-specific source extensions require an explicit publication contract. Rollback uses the retained immutable snapshot and verifies its exact inventory and bytes, the stored signature, and the current trusted clearance, policy and scoring evidence. It can recover after the original private build directory has been removed.

## Suite and live evidence

The synthetic example in `suites/climate/` carries 30 cases with the #19 mix of 8/6/6/5/5, including withheld URLs, conflicting revisions and heat exposure. It contains fabricated case facts for exercising the scoring contract. The actual Climate set and grading packets must be reviewed and stored outside Git. The Actuarial AI suite is pending.

For a reviewed suite, pin the #19 `suite.json`, `rubric.json` and its independent study approval under `Study`. Every `sources` entry uses a reviewed `sourceId` and a raw-byte SHA-256 pin. Use `encoding: "gzip"` for compressed JSON. An anchor `sourceDigest` equals that file's raw-byte pin. Its `locator` is a nonempty RFC 6901 JSON Pointer into the decoded source. For missing or withheld evidence, point at an approved source or policy field establishing the limitation. Day or publication policy, negative cases, and private trial judgments remain separate from the generated runtime files.

Pin the comparison input object from #19 without its `audit` field. Release reconstructs `audit` from the study pins, binds conditions to the approved corpus root and checks the sealed trial and review evidence via #19. `isolationEvidence` retains independent pins for the two arms' probe receipts. A live decision requires 180 fresh live trials and full human grades in both arms, complete human isolation judgments, and the selected arm's 27/30 all-three-pass threshold and all critical gates. Missing live evidence produces a per-KB `blocked` report with a reason and no signing binding. This includes an awaited pinned suite, rubric, anchor source, study approval, comparison or referenced isolation receipt. A completed synthetic rehearsal stays ineligible for live use.

## Runtime handoff for #22

Import `createRuntime` from `src/index.ts`. Provision the reader service with read-only access to the selected mount tree and code. Deny it access to the build root, private state, host signing configuration and unreviewed inputs through its OS identity or process file permission allowlist. The API exposes only read operations over the active manifest and its approved arm. For A, direct Wiki reads are denied and `searchWiki` and `readSection` are unavailable. The service should choose the verified answer path using `session.arm`. `reader.inventory()` lists the visible payload and the hashes and sizes of the two metadata files used to open it. On Windows use a separate reader account with a read ACL when sharing a deployment volume. On POSIX use an equivalent read-only mount or ACL. Keep private and runtime roots separate but on the same writable filesystem for the writer's atomic snapshot rename. Deployed directory ACLs and read-only mounts are provisioned outside this module.

On Node.js 26 with `--permission`, a reader that emits responses needs `--allow-net` for the IPC lock. Keep the existing file permission allowlist.

`createRuntime(mountRoot, mode, authorize, limits)` binds a fresh authorization function supplied by the trusted service. A #5-backed authorizer must resolve the request's site and principal on every check and supply `{ scope, policyDigest }` for that KB, or `null`. The scope must match the released view before any reads begin. Apply #5 request and dispatch limits within this view. An authorization change that needs a narrower index requires an appropriately projected view. Keep private build paths and authority interfaces out of the service's request and response types.

```ts
const session = runtime.open(kbId);
const answer = await runtime.run(session, (reader) => reader.searchRecords({ text: question }));
await runtime.emit(session, () => { response.end(JSON.stringify(answer)); });
```

`run` checks current authorization and the pointer before loading data and after the last asynchronous result. `emit` holds the same per-KB lock as pointer updates across the final check and synchronous result dispatch. Give it a synchronous callback that writes the already-computed response. Streaming or sending after the callback has returned falls outside this guarantee. Use `assertCurrent` for an extra synchronous check whenever a consumer handles a session. On revocation or a pointer change, discard old results and require a fresh session. Any #22 application cache must be read and emitted through the guarded session flow. The lock uses a Windows named pipe, Linux abstract local socket, or a loopback socket on other hosts. The service requires access to that local IPC namespace. Multi-host writers need a storage-native conditional commit before deployment.

The CLI prints one JSON result. Exit 0 means a completed operation, 2 invalid input, 3 rejected policy or evidence, and 4 transient contention. Runtime file listings, private audit and grading outputs remain operational data.
