import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import { exampleHost, limits } from "./demo.ts";
import { atomicJson, ReleaseError, requireRelease } from "./files.ts";
import { approve, inspect, promote, revoke, rollback } from "./release.ts";
import { createRuntime } from "./runtime.ts";
import type { Pointer } from "./types.ts";

export type RehearsalRequest = { version: 1; scenario: "alone" | "isolation" | "tampered" };

export async function rehearse(input: unknown, output: string) {
  const request = input as RehearsalRequest;
  requireRelease(
    request?.version === 1 && ["alone", "isolation", "tampered"].includes(request.scenario),
    "rehearsal_request",
    2,
  );
  const root = await mkdtemp(join(tmpdir(), "ake release rehearsal "));
  try {
    const { candidate, host, authorize } = await exampleHost(root);
    const v1 = await candidate("climate", "v1");
    const v2 = await candidate("climate", "v2");
    const review1 = { ...v1.request, approval: await v1.signed() };
    const review2 = { ...v2.request, approval: await v2.signed() };
    const runtime = createRuntime(host.mountRoot, "rehearsal", authorize, limits);
    const actions: {
      operation: string;
      before: string | null;
      after: string | null;
      active: string | null;
      second: Awaited<ReturnType<typeof neighbor>>;
    }[] = [];
    const failures: { operation: string; reason: string; pointerUnchanged: boolean }[] = [];
    const pointerFile = (kbId: string) => join(host.mountRoot, kbId, "active.json");
    const pointerHash = (kbId: string) => readFile(pointerFile(kbId)).then(sha256, () => null);
    const second = request.scenario === "isolation" ? await candidate("fictional", "v1", { arm: "B" }) : null;
    if (second) {
      const approval = await second.signed();
      await approve(host, { ...second.request, approval });
      await promote(host, { ...second.request, approval, expectedVersion: 0 });
      second.grantAccess();
    }
    async function neighbor() {
      if (!second) return null;
      const session = runtime.open("fictional");
      return runtime.run(session, async (reader) => {
        const { metadata, files } = reader.inventory();
        requireRelease(
          session.arm === "B" && (await reader.searchWiki({ text: "published" })).status === "ok",
          "neighbor_wiki",
        );
        const measured = await Promise.all(
          files.map(async ({ path }) => {
            const bytes = await reader.read(path);
            return { path, bytes: bytes.length, sha256: sha256(bytes) };
          }),
        );
        return { available: true, arm: session.arm, metadata, files: measured };
      });
    }
    const untouched = contentDigest(await neighbor());
    async function change(operation: string, action: () => Promise<{ pointer: Pointer }>) {
      const before = await pointerHash("climate");
      const { pointer } = await action();
      const after = await pointerHash("climate");
      const neighborState = await neighbor();
      requireRelease(contentDigest(neighborState) === untouched, "neighbor_changed");
      actions.push({
        operation,
        before,
        after,
        active: pointer.active?.candidateDigest ?? null,
        second: neighborState,
      });
      return pointer;
    }
    async function reject(operation: string, action: () => Promise<unknown>) {
      const before = await pointerHash("climate");
      let reason;
      try {
        await action();
      } catch (error) {
        reason = error instanceof Error ? error.message : "rejected";
      }
      const pointerUnchanged = before === (await pointerHash("climate"));
      requireRelease(reason && pointerUnchanged, "rehearsal_expected_rejection");
      failures.push({ operation, reason, pointerUnchanged });
    }

    const study = v1.target.studies[v1.request.candidateDigest];
    v1.target.studies[v1.request.candidateDigest] = { ...study, comparison: undefined };
    const missing = await inspect(host, v1.request);
    requireRelease(missing.decision.status === "blocked", "rehearsal_missing_evidence");
    await reject("missing_human_evidence", () => promote(host, { ...review1, expectedVersion: 0 }));
    v1.target.studies[v1.request.candidateDigest] = study;
    const inspected = await inspect(host, v1.request);
    if (request.scenario === "tampered") {
      await writeFile(
        join(v1.request.directory, "index/wiki/sections/release-notes.md"),
        "altered after independent review",
      );
      await reject("changed_candidate_byte", () => approve(host, review1));
      await atomicJson(join(output, "failed-authorizations.json"), failures);
      throw new ReleaseError("candidate_integrity");
    }

    await approve(host, review1);
    await approve(host, review2);
    let pointer = await change("activate_climate_v1", () => promote(host, { ...review1, expectedVersion: 0 }));
    v1.grantAccess();
    const warm = runtime.open("climate");
    const answer = await runtime.run(warm, (reader) => reader.searchRecords({ text: "published" }));
    requireRelease(answer.status === "ok", "runtime_fixture_query");
    await reject("draft_read", () => runtime.run(warm, (reader) => reader.read("integrity/runtime-files.jsonl")));
    await reject("original_only_wiki_read", () =>
      runtime.run(warm, (reader) => reader.read("index/wiki/scoped-map.json")),
    );
    await reject("reader_write", () =>
      runtime.run(warm, (reader) => {
        requireRelease(!Object.hasOwn(reader, "write") && Object.isFrozen(reader), "runtime_write_exposed");
        return (reader as unknown as { write(): void }).write();
      }),
    );
    await reject("stale_pointer_precondition", () => promote(host, { ...review2, expectedVersion: 0 }));
    await reject("forged_signature", () =>
      promote(host, {
        ...review2,
        expectedVersion: pointer.version,
        approval: { ...review2.approval, signature: Buffer.alloc(64).toString("base64") },
      }),
    );
    await reject("interrupted_before_pointer_commit", () =>
      promote(
        host,
        { ...review2, expectedVersion: pointer.version },
        {
          beforeCommit: () => {
            throw new Error("simulated interruption");
          },
        },
      ),
    );
    pointer = await change("activate_climate_v2", () =>
      promote(host, { ...review2, expectedVersion: pointer.version }),
    );
    v2.grantAccess();
    runtime.open("climate");
    await rm(v1.request.directory, { recursive: true });
    pointer = await change("rollback_climate_to_v1", () =>
      rollback(host, { kbId: "climate", expectedVersion: pointer.version }),
    );
    v1.grantAccess();
    const rebound = runtime.open("climate");
    await reject("stale_session_after_rollback", () =>
      runtime.run(warm, (reader) => reader.searchRecords({ text: "published" })),
    );
    pointer = await change("revoke_climate_v2", () =>
      revoke(host, { ...v2.request, expectedVersion: pointer.version }),
    );
    await reject("stale_session_after_former_revocation", () =>
      runtime.run(rebound, (reader) => reader.searchRecords({ text: "published" })),
    );
    const revokedSession = runtime.open("climate");
    pointer = await change("revoke_climate_v1", () =>
      revoke(host, { ...v1.request, expectedVersion: pointer.version }),
    );
    await reject("revoked_session_with_warm_query", () =>
      runtime.run(revokedSession, (reader) => reader.searchRecords({ text: "published" })),
    );
    pointer = await change("rollback_without_authorized_snapshot", () =>
      rollback(host, { kbId: "climate", expectedVersion: pointer.version }),
    );
    requireRelease(!pointer.active, "rollback_must_disable");
    await reject("runtime_unavailable", async () => runtime.open("climate"));

    const report = {
      status: "rehearsed" as const,
      version: 1,
      scenario: request.scenario,
      mode: "rehearsal",
      kbId: "climate",
      missingEvidenceControl: missing.decision,
      providerCalls: 0,
      candidateDigest: v1.request.candidateDigest,
      runtimeFiles: inspected.manifest.files,
      actions,
      failures,
    };
    await atomicJson(join(output, "pointer-transitions.json"), actions);
    await atomicJson(join(output, "failed-authorizations.json"), failures);
    return report;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
