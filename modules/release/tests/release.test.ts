import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import test from "node:test";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import { checkSuites, sealForReview } from "../../eval/src/index.ts";
import type { Comparison, ReleaseTrial } from "../../eval/src/index.ts";
import { approve, createRuntime, inspect, promote, rehearse, revoke, rollback } from "../src/index.ts";
import { exampleHost, limits, save } from "../src/demo.ts";
import { readJson } from "../src/files.ts";
import { originalIndex, originalSources } from "../src/projection.ts";
import type { Pointer, Study } from "../src/types.ts";

const child = promisify(execFile);
const entry = new URL("../src/index.ts", import.meta.url).href;
const moduleDirectory = new URL("../", import.meta.url);
const suite = new URL("../suites/climate/suite.json", import.meta.url);
const env = { SystemRoot: process.env.SystemRoot, TMP: tmpdir(), TEMP: tmpdir() };

async function sandbox(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "ake #21 tests "));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const digest = async (path: string) => sha256(await readFile(path));

async function mounted(t: TestContext) {
  const root = await sandbox(t);
  const demo = await exampleHost(root);
  const v1 = await demo.candidate("climate", "v1");
  const v2 = await demo.candidate("climate", "v2");
  const release1 = { ...v1.request, approval: await v1.signed() };
  const release2 = { ...v2.request, approval: await v2.signed() };
  await approve(demo.host, release1);
  await approve(demo.host, release2);
  await promote(demo.host, { ...release1, expectedVersion: 0 });
  v1.grantAccess();
  const runtime = createRuntime(demo.host.mountRoot, "rehearsal", demo.authorize, limits);
  const pointer = join(demo.host.mountRoot, "climate", "active.json");
  return { root, demo, v1, v2, release1, release2, pointer, runtime };
}

test("30-case Climate fixture exercises the target suite, and absent live evidence blocks admission", async (t) => {
  const root = await sandbox(t);
  const { host, candidate } = await exampleHost(root);
  const v1 = await candidate("climate", "v1");
  const original = JSON.parse(await readFile(suite, "utf8"));
  assert.equal(original.candidateDigest, v1.request.candidateDigest);
  const inspection = await inspect(host, v1.request);
  assert.equal(inspection.decision.status, "rehearsal");
  assert.deepEqual([inspection.decision.result!.A.planned, inspection.decision.result!.B.planned], [90, 90]);
  assert.equal(inspection.decision.result!.A.eligible, false);
  const release = { ...v1.request, approval: await v1.signed() };
  const study = v1.target.studies[v1.request.candidateDigest];
  v1.target.studies[v1.request.candidateDigest] = { ...study, comparison: undefined };
  assert.deepEqual((await inspect(host, v1.request)).decision.reason, "human_trial_evidence_missing");
  await assert.rejects(promote(host, { ...release, expectedVersion: 0 }), /human_trial_evidence_missing/u);
  await assert.rejects(readFile(join(host.mountRoot, "climate", "active.json")), { code: "ENOENT" });

  const other = await candidate("fictional", "v1");
  v1.target.studies[v1.request.candidateDigest] = other.target.studies[other.request.candidateDigest];
  await assert.rejects(inspect(host, v1.request), /study_binding/u);
});

test("anchor source, bytes, locator and rubric are checked before scoring", async (t) => {
  const { host, candidate } = await exampleHost(await sandbox(t));
  const v1 = await candidate("climate", "v1");
  const study = v1.target.studies[v1.request.candidateDigest];
  async function changed(field: string, value: string, reason: RegExp) {
    const replacement = await readJson<typeof import("../suites/climate/suite.json")>(study.suite.path);
    const [anchor] = replacement.cases[0].anchors;
    Object.assign(anchor, { [field]: value });
    const pin = await save(join(v1.evidence, "modified-suite.json"), replacement);
    v1.target.studies[v1.request.candidateDigest] = { ...study, suite: pin };
    await assert.rejects(inspect(host, v1.request), reason);
  }
  await changed("sourceId", "unrelated", /anchor_source/u);
  await changed("sourceDigest", "0".repeat(64), /anchor_digest/u);
  await changed("locator", "/facts/first-watch/100", /anchor_not_found/u);
  await changed("locator", "/facts/first-watch/length", /anchor_not_found/u);
  const rubric = await save(join(v1.evidence, "rubricExtra.json"), {
    version: 1,
    criteria: ["modified"],
    criticalDefects: [],
    extra: "unreviewed",
  });
  v1.target.studies[v1.request.candidateDigest] = { ...study, rubric };
  await assert.rejects(inspect(host, v1.request), /rubric_contract/u);
  const source = study.sources["fictional-climate-evidence"];
  const compressed = gzipSync(await readFile(source.path));
  const gzip = { path: join(v1.evidence, "source.bin"), sha256: sha256(compressed), encoding: "gzip" as const };
  await writeFile(gzip.path, compressed);
  const anchored = await readJson<typeof import("../suites/climate/suite.json")>(study.suite.path);
  for (const { anchors } of anchored.cases) for (const anchor of anchors) anchor.sourceDigest = gzip.sha256;
  const compressedSuite = await save(join(v1.evidence, "gzip-suite.json"), anchored);
  const compressedApproval = await save(join(v1.evidence, "gzip-approval.json"), {
    ...(await readJson<object>(study.approval.path)),
    suiteDigest: compressedSuite.sha256,
  });
  v1.target.studies[v1.request.candidateDigest] = {
    ...study,
    suite: compressedSuite,
    approval: compressedApproval,
    comparison: undefined,
    sources: { "fictional-climate-evidence": gzip },
  };
  assert.equal((await inspect(host, v1.request)).decision.reason, "human_trial_evidence_missing");
  v1.target.studies[v1.request.candidateDigest] = study;
  await writeFile(source.path, "{}");
  await assert.rejects(inspect(host, v1.request), /pin_changed/u);
});

test("signed approval binds the complete projection, clearance, arm, conditions, policy, report and KB", async (t) => {
  const { demo, v2, release2, pointer } = await mounted(t);
  const previous = await digest(pointer);
  for (const key of [
    "kbId",
    "candidateDigest",
    "projectionDigest",
    "clearanceDigest",
    "arm",
    "conditionsDigest",
    "policyDigest",
    "reportDigest",
    "reviewer",
  ] as const) {
    const approval = structuredClone(release2.approval);
    Object.assign(approval.body, { [key]: "different" });
    await assert.rejects(
      promote(demo.host, { ...release2, approval, expectedVersion: 1 }),
      /approval_scope_or_expiry/u,
    );
    assert.equal(await digest(pointer), previous, key);
  }
  await assert.rejects(
    promote(demo.host, {
      ...release2,
      expectedVersion: 1,
      approval: { ...release2.approval, signature: Buffer.alloc(64).toString("base64") },
    }),
    /approval_signature/u,
  );
  await assert.rejects(
    promote(demo.host, { ...release2, expectedVersion: 1, approval: await v2.signed("2000-01-01T00:00:00Z") }),
    /approval_scope_or_expiry/u,
  );
  const unsigned = { ...release2, approval: undefined, expectedVersion: 1 };
  await assert.rejects(
    promote(demo.host, unsigned as unknown as typeof release2 & { expectedVersion: number }),
    /approval_signature/u,
  );
  const unrecorded = await v2.signed(new Date(Date.now() + 600_000).toISOString());
  await assert.rejects(
    promote(demo.host, { ...release2, approval: unrecorded, expectedVersion: 1 }),
    /approval_not_recorded/u,
  );
  const expired = await save(join(v2.evidence, "expired.json"), { ...v2.clearance, expiresAt: "2000-01-01T00:00:00Z" });
  v2.target.clearances[v2.request.candidateDigest] = expired;
  await assert.rejects(promote(demo.host, { ...release2, expectedVersion: 1 }), /clearance_invalid/u);
  assert.equal(await digest(pointer), previous);
});

test("mixing individually valid files or changing bytes after review leaves the pointer untouched", async (t) => {
  const { demo, v1, v2, release2, pointer } = await mounted(t);
  const previous = await digest(pointer);
  const destination = join(v2.request.directory, originalIndex);
  await writeFile(destination, await readFile(join(v1.request.directory, originalIndex)));
  await assert.rejects(promote(demo.host, { ...release2, expectedVersion: 1 }), /candidate_integrity/u);
  await writeFile(destination, "changed after inspection");
  await assert.rejects(promote(demo.host, { ...release2, expectedVersion: 1 }), /candidate_integrity/u);
  assert.equal(await digest(pointer), previous);
});

test("a valid #14 proof alone cannot release drafts, private fields or unapproved derivatives", async (t) => {
  const { demo, pointer } = await mounted(t);
  const initial = await digest(pointer);
  const cases = [
    ["draft", { source: { publication: "draft" as const } }, /unapproved_source_shape/u],
    [
      "private",
      { source: { fields: { hidden: { text: "fixture secret", access: "private" as const } } } },
      /unapproved_source_shape/u,
    ],
    [
      "index-extra",
      {
        files: (files: Map<string, Buffer>) => {
          const index = JSON.parse(files.get(originalIndex)!.toString("utf8"));
          index.rows[0].derived = "unreviewed field";
          files.set(originalIndex, Buffer.from(JSON.stringify(index)));
        },
      },
      /projection_original_index/u,
    ],
    [
      "orphan",
      {
        files: (files: Map<string, Buffer>) =>
          files.set("index/wiki/sections/orphan.md", Buffer.from("unreviewed derivative")),
      },
      /projection_extra_file/u,
    ],
  ] as const;
  for (const [name, changes, reason] of cases) {
    const variant = await demo.candidate("climate", name, changes);
    await assert.rejects(inspect(demo.host, variant.request), reason);
    assert.equal(await digest(pointer), initial);
  }
});

test("rehearsal evidence and credentials cannot activate a live target; both arms need complete live evidence", async (t) => {
  const { demo, v2, release2, pointer } = await mounted(t);
  const initial = await digest(pointer);
  const production = { ...demo.host, mode: "live" as const, mountRoot: join(demo.host.base, "unused-live-mount") };
  await assert.rejects(promote(production, { ...release2, expectedVersion: 0 }), /clearance_invalid/u);
  await assert.rejects(readFile(join(production.mountRoot, "climate", "active.json")), { code: "ENOENT" });
  v2.target.clearances[v2.request.candidateDigest] = await save(join(v2.evidence, "live-clearance-shape.json"), {
    ...v2.clearance,
    mode: "live",
  });
  await assert.rejects(inspect(production, v2.request), /study_binding/u);

  // Feed live-shaped data through the contract only. These are synthetic trials and never an activation.
  const study = v2.target.studies[v2.request.candidateDigest];
  const oldApproval = await readJson<object>(study.approval.path);
  const approval = await save(join(v2.evidence, "live-approval-shape.json"), { ...oldApproval, studyMode: "live" });
  v2.target.studies[v2.request.candidateDigest] = { ...study, approval, comparison: undefined };
  assert.equal((await inspect(production, v2.request)).decision.reason, "human_trial_evidence_missing");
  await assert.rejects(promote(production, { ...release2, expectedVersion: 0 }), /human_trial_evidence_missing/u);
  await assert.rejects(readFile(join(production.mountRoot, "climate", "active.json")), { code: "ENOENT" });
  const audit = await checkSuites(
    { kind: "release", suite: study.suite, rubric: study.rubric, approval },
    demo.host.base,
  );
  const packet = await readJson<Omit<Comparison, "audit">>(study.comparison!.path);
  const trials: ReleaseTrial[] = packet.trials
    .filter(({ arm }) => arm === "A")
    .map((trial) => ({
      ...trial,
      origin: "live",
      approvalDigest: audit.approvalDigest,
      providerAttempts: [randomUUID()],
      usage: { ...trial.usage, calls: 1, inputTokens: 10, outputTokens: 10 },
    }));
  const seal = sealForReview({ audit, conditions: packet.conditions, trials });
  const grades = packet.review!.grades.filter((grade) => seal.rows.some(({ id }) => id === grade.id));
  v2.target.studies[v2.request.candidateDigest] = {
    ...study,
    approval,
    comparison: await save(join(v2.evidence, "partial-live-shape.json"), {
      ...packet,
      trials,
      review: { ...packet.review!, blindDigest: seal.digest, grades },
      isolation: { ...packet.isolation!, approvalDigest: audit.approvalDigest },
    }),
  };
  const assessment = await inspect(production, v2.request);
  assert.equal(assessment.decision.result?.A.eligible, true);
  assert.equal(assessment.decision.status, "blocked");
  assert.equal(assessment.binding, null);
  assert.equal(await digest(pointer), initial);
});

test("two independent processes can activate at most one complete release", async (t) => {
  const { root, demo, v2, release2, pointer } = await mounted(t);
  const host = await save(join(root, "host.json"), demo.host);
  const req = await save(join(root, "activate.json"), { ...release2, expectedVersion: 1 });
  const sdk =
    'import { readFileSync } from "node:fs"; import { promote } from ' +
    JSON.stringify(entry) +
    '; const read = p => JSON.parse(readFileSync(p,"utf8")); try { ' +
    "const result = await promote(read(process.argv[1]),read(process.argv[2])," +
    "{ beforeCommit: () => new Promise(resolve => setTimeout(resolve, 500)) }); console.log(result.status);" +
    "} catch (error) { console.log(error.message); process.exitCode = 3; }";
  const args = ["--input-type=module", "--eval", sdk, host.path, req.path];
  const attempts = await Promise.allSettled([child(process.execPath, args), child(process.execPath, args)]);
  assert.equal(attempts.filter(({ status }) => status === "fulfilled").length, 1);
  const failed = attempts.find(({ status }) => status === "rejected");
  assert.ok(failed?.status === "rejected");
  assert.match(failed.reason.stdout, /release_busy|pointer_precondition/u);
  const state = await readJson<Pointer>(pointer);
  assert.equal(state.version, 2);
  assert.equal(state.active?.candidateDigest, v2.request.candidateDigest);
  const runtime = createRuntime(demo.host.mountRoot, "rehearsal", demo.authorize, limits);
  v2.grantAccess();
  const session = runtime.open("climate");
  const data = await runtime.run(session, (reader) => reader.read(originalSources));
  assert.match(data.toString("utf8"), /climate v2/u);
});

test("process exit before pointer replacement leaves an intent and permits retry", async (t) => {
  const { root, demo, release2, pointer } = await mounted(t);
  const before = await digest(pointer);
  const host = await save(join(root, "host.json"), demo.host);
  const req = await save(join(root, "activate.json"), { ...release2, expectedVersion: 1 });
  const sdk =
    'import { readFileSync } from "node:fs"; import { promote } from ' +
    JSON.stringify(entry) +
    '; const read = p => JSON.parse(readFileSync(p,"utf8"));' +
    "await promote(read(process.argv[1]),read(process.argv[2]),{ beforeCommit: () => process.exit(73) });";
  await assert.rejects(child(process.execPath, ["--input-type=module", "--eval", sdk, host.path, req.path]), {
    code: 73,
  });
  assert.equal(await digest(pointer), before);
  const receipts = join(demo.host.stateRoot, "climate", "receipts");
  const state = await readJson<Pointer>(pointer);
  const pending = (await readdir(receipts)).find((file) => file !== state.receiptId + ".json");
  assert.ok(pending);
  const receipt = await readJson<{ kind: string; before: string; after: string }>(join(receipts, pending));
  assert.deepEqual([receipt.kind, receipt.before], ["commit-intent", before]);
  assert.notEqual(receipt.after, before);
  const retry = await promote(demo.host, { ...release2, expectedVersion: 1 });
  assert.equal(retry.pointer.version, 2);
  assert.notEqual(retry.receiptId + ".json", pending);
});

test("revocation invalidates a running result and a warm reader, even with no rollback target", async (t) => {
  const { demo, v1, runtime } = await mounted(t);
  const stale = runtime.open("climate");
  let unblock!: () => void;
  let loaded!: () => void;
  const resultLoaded = new Promise<void>((resolve) => {
    loaded = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const work = runtime.run(stale, async (reader) => {
    const answer = await reader.searchRecords({ text: "published" });
    assert.equal(answer.status, "ok");
    loaded();
    await wait;
    return answer;
  });
  await resultLoaded;
  try {
    const revoked = await revoke(demo.host, { ...v1.request, expectedVersion: 1 });
    assert.equal(revoked.status, "disabled");
    const recovered = await rollback(demo.host, { kbId: "climate", expectedVersion: revoked.pointer.version });
    assert.equal(recovered.status, "disabled");
    assert.throws(() => runtime.assertCurrent(stale), /runtime_unavailable/u);
    await assert.rejects(
      runtime.emit(stale, () => {
        assert.fail("revoked result reached the writer");
      }),
      /runtime_unavailable/u,
    );
  } finally {
    unblock();
  }
  await assert.rejects(work, /runtime_unavailable/u);
  await assert.rejects(
    runtime.run(stale, (reader) => reader.searchRecords({ text: "published" })),
    /runtime_unavailable/u,
  );
});

test("runtime worker process cannot inspect private proof or write to the mount", async (t) => {
  const { root, demo, v1, runtime } = await mounted(t);
  const session = runtime.open("climate");
  await assert.rejects(
    runtime.run(session, (reader) => reader.read("../active.json")),
    /runtime_path_denied/u,
  );
  await assert.rejects(
    runtime.run(session, (reader) => reader.read("wiki/escalations.md")),
    /runtime_path_denied/u,
  );
  const inspection = await inspect(demo.host, v1.request);
  const grant = await save(join(root, "runtime-grant.json"), demo.authorize("climate"));
  const snapshotFile = join(demo.host.mountRoot, "climate", "snapshots", inspection.projectionDigest, originalSources);
  const sdk =
    'import assert from "node:assert/strict"; import { readFileSync, writeFileSync } from "node:fs"; ' +
    "import { createRuntime } from " +
    JSON.stringify(entry) +
    "; const [mount,grant,file,privateProof] = process.argv.slice(1);" +
    'const runtime = createRuntime(mount,"rehearsal",()=>JSON.parse(readFileSync(grant,"utf8")), ' +
    JSON.stringify(limits) +
    ");" +
    'const session=runtime.open("climate"); assert((await runtime.run(session, r=>r.read("index/originals/sources.jsonl"))).length);' +
    "let sent=false; await runtime.emit(session,()=>{sent=true;}); assert(sent);" +
    'assert.throws(()=>writeFileSync(file,"attempted write"),{code:"ERR_ACCESS_DENIED"});' +
    'assert.throws(()=>readFileSync(privateProof),{code:"ERR_ACCESS_DENIED"});';
  const code = fileURLToPath(new URL("../../../", import.meta.url));
  const allowCode = ["modules", "contracts", "adapters", "domains", "providers", "package.json", "tsconfig.json"].map(
    (path) => "--allow-fs-read=" + join(code, path),
  );
  const allowNet = process.allowedNodeEnvironmentFlags.has("--allow-net") ? ["--allow-net"] : [];
  await child(process.execPath, [
    "--permission",
    ...allowNet,
    ...allowCode,
    "--allow-fs-read=" + demo.host.mountRoot,
    "--allow-fs-read=" + grant.path,
    "--input-type=module",
    "--eval",
    sdk,
    demo.host.mountRoot,
    grant.path,
    snapshotFile,
    join(v1.request.directory, "integrity", "runtime-files.jsonl"),
  ]);
});

test("standalone recovery provides separate pointer hashes and unchanged neighbor evidence", async (t) => {
  const root = await sandbox(t);
  const { stdout } = await child(
    process.execPath,
    ["src/cli.ts", "rehearse", "--request", "fixtures/rehearse.json", "--out", join(root, "new parent", "out")],
    { cwd: moduleDirectory, env },
  );
  const status = JSON.parse(stdout);
  assert.equal(status.status, "rehearsed");
  const report = await readJson<Awaited<ReturnType<typeof rehearse>>>(status.manifest);
  assert.equal(report.providerCalls, 0);
  assert.equal(report.actions.length, 6);
  assert.equal(new Set(report.actions.map(({ second }) => contentDigest(second))).size, 1);
  assert.ok(report.actions.every(({ before, after }) => before !== after));
  assert.ok(report.failures.every(({ pointerUnchanged }) => pointerUnchanged));

  const out = join(root, "fail");
  await assert.rejects(
    child(process.execPath, ["src/cli.ts", "rehearse", "--request", "fixtures/failures/tampered.json", "--out", out], {
      cwd: moduleDirectory,
      env,
    }),
    { code: 3 },
  );
  assert.match(await readFile(join(out, "failed-authorizations.json"), "utf8"), /changed_candidate_byte/u);
  const alone = await rehearse({ version: 1, scenario: "alone" }, root);
  assert.ok(alone.actions.every(({ second }) => second === null));
});

test("R1-01 an A release detaches Wiki payloads and still serves approved originals", async (t) => {
  const { runtime, pointer } = await mounted(t);
  const active = (await readJson<Pointer>(pointer)).active;
  assert.equal(active?.arm, "A");
  const session = runtime.open("climate");
  assert.equal(session.arm, "A");
  await runtime.run(session, async (reader) => {
    assert.deepEqual(
      reader.inventory().files.map(({ path }) => path),
      [originalIndex, originalSources],
    );
    assert.ok((await reader.read(originalSources)).length);
    assert.equal((await reader.searchRecords({ text: "published" })).status, "ok");
    await assert.rejects(reader.read("index/wiki/scoped-map.json"), /runtime_path_denied/u);
    await assert.rejects(reader.searchWiki({ text: "published" }), /runtime_arm_denied/u);
    await assert.rejects(reader.readSection({ slug: "release-notes", claimId: "0".repeat(64) }), /runtime_arm_denied/u);
  });
});

test("R1-02 expiry immediately before pointer replacement preserves a healthy active revision", async (t) => {
  const { demo, v1, v2, runtime, pointer } = await mounted(t);
  const before = await digest(pointer);
  const now = Date.now();
  const approval = await v2.signed(new Date(now + 30_000).toISOString());
  const review = { ...v2.request, approval };
  await approve(demo.host, review);
  await assert.rejects(
    promote(
      demo.host,
      { ...review, expectedVersion: 1 },
      {
        beforeCommit: () => {
          t.mock.method(Date, "now", () => now + 31_000);
        },
      },
    ),
    /approval_expired_before_commit/u,
  );
  assert.equal(await digest(pointer), before);
  assert.equal(runtime.open("climate").candidateDigest, v1.request.candidateDigest);
});

test("R1-03 rollback recovers the reviewed immutable snapshot after removing the build directory", async (t) => {
  const { demo, v1, release2, runtime } = await mounted(t);
  await promote(demo.host, { ...release2, expectedVersion: 1 });
  await rm(v1.request.directory, { recursive: true });
  const recovered = await rollback(demo.host, { kbId: "climate", expectedVersion: 2 });
  assert.equal(recovered.status, "active");
  assert.equal(recovered.pointer.active?.candidateDigest, v1.request.candidateDigest);
  const session = runtime.open("climate");
  assert.equal((await runtime.run(session, (reader) => reader.searchRecords({ text: "published" }))).status, "ok");
});

test("R1-03 rollback rejects a revoked, expired, tampered or no-longer-authorized snapshot", async (t) => {
  for (const reason of ["expired", "tampered", "revoked", "policy", "reviewer", "quality"] as const) {
    await t.test(reason, async (sub) => {
      const { demo, v1, release2, pointer, runtime } = await mounted(sub);
      let current = await promote(demo.host, { ...release2, expectedVersion: 1 });
      const active = (await readJson<Pointer>(pointer)).history.find(
        ({ candidateDigest }) => candidateDigest === v1.request.candidateDigest,
      )!;
      await rm(v1.request.directory, { recursive: true });
      if (reason === "revoked") {
        current = await revoke(demo.host, { ...v1.request, expectedVersion: current.pointer.version });
      }
      if (reason === "tampered") {
        const file = join(demo.host.mountRoot, "climate", "snapshots", active.projectionDigest, originalSources);
        await chmod(file, 0o600);
        await writeFile(file, "tampered archived runtime file");
      }
      if (reason === "policy") await writeFile(v1.target.policy.path, "tampered policy");
      if (reason === "reviewer") v1.target.reviewers = {};
      if (reason === "quality") delete v1.target.studies[v1.request.candidateDigest];
      if (reason === "expired") sub.mock.method(Date, "now", () => Date.parse(active.expiresAt) + 1);
      assert.equal(
        (await rollback(demo.host, { kbId: "climate", expectedVersion: current.pointer.version })).status,
        "disabled",
      );
      assert.throws(() => runtime.open("climate"), /runtime_unavailable/u);
    });
  }
});

test("R1-04 each Climate recovery step proves all B neighbor payload and metadata bytes", async (t) => {
  const report = await rehearse({ version: 1, scenario: "isolation" }, await sandbox(t));
  assert.equal(report.actions.length, 6);
  const neighbors = report.actions.map(({ second }) => second);
  const baseline = neighbors[0];
  assert.ok(baseline);
  assert.equal(baseline.arm, "B");
  assert.equal(baseline.available, true);
  assert.deepEqual(
    baseline.files.map(({ path }) => path),
    [originalIndex, originalSources, "index/wiki/scoped-map.json", "index/wiki/sections/release-notes.md"],
  );
  assert.deepEqual(
    baseline.metadata.map(({ path }) => path),
    ["active.json", "manifest.json"],
  );
  for (const file of [...baseline.files, ...baseline.metadata]) {
    assert.ok(file.bytes > 0);
    assert.match(file.sha256, /^[a-f0-9]{64}$/u);
  }
  assert.equal(new Set(neighbors.map(contentDigest)).size, 1);
  assert.deepEqual(
    report.runtimeFiles.map(({ path }) => path),
    [originalIndex, originalSources],
  );
});

test("R2-01/R3-01 live evidence still syncing has a per-KB blocked report and cannot promote", async (t) => {
  const root = await sandbox(t);
  const { host, candidate } = await exampleHost(root);
  const v1 = await candidate("climate", "v1");
  const fixtureApproval = await v1.signed();
  host.mode = "live";
  v1.target.clearances[v1.request.candidateDigest] = await save(join(v1.evidence, "live-clearance.json"), {
    ...v1.clearance,
    mode: "live",
  });
  const initial = v1.target.studies[v1.request.candidateDigest];
  const approval = await save(join(v1.evidence, "live-study-approval.json"), {
    ...(await readJson<object>(initial.approval.path)),
    studyMode: "live",
  });
  const packet = await readJson<Omit<Comparison, "audit">>(initial.comparison!.path);
  const comparison = await save(join(v1.evidence, "live-empty-trials.json"), {
    conditions: packet.conditions,
    costs: packet.costs,
    trials: [],
    isolation: { ...packet.isolation, approvalDigest: approval.sha256 },
  });
  const fullStudy = { ...initial, comparison, approval };
  v1.target.studies[v1.request.candidateDigest] = fullStudy;
  assert.equal((await inspect(host, v1.request)).decision.reason, "live_quality_evidence_incomplete");
  const [receipt, ...remaining] = initial.isolationEvidence!;
  const request = await save(join(root, "candidate-request.json"), v1.request);
  const cases = [
    [
      "suite-file-not-present",
      { ...fullStudy, suite: { ...fullStudy.suite, path: join(root, "incoming", "suite.json") } },
      "reviewed_suite_missing",
    ],
    [
      "rubric-file-not-present",
      { ...fullStudy, rubric: { ...fullStudy.rubric, path: join(root, "incoming", "rubric.json") } },
      "rubric_missing",
    ],
    [
      "anchor-file-not-present",
      {
        ...fullStudy,
        sources: {
          "fictional-climate-evidence": {
            ...fullStudy.sources["fictional-climate-evidence"],
            path: join(root, "incoming", "anchor.json"),
          },
        },
      },
      "anchor_source_missing",
    ],
    [
      "study-approval-file-not-present",
      { ...fullStudy, approval: { ...fullStudy.approval, path: join(root, "incoming", "approval.json") } },
      "reviewed_suite_invalid",
    ],
    ["comparison-not-present", { ...fullStudy, comparison: undefined }, "human_trial_evidence_missing"],
    [
      "comparison-file-not-present",
      { ...fullStudy, comparison: { ...comparison, path: join(root, "incoming", "comparison.json") } },
      "human_trial_evidence_missing",
    ],
    ["receipt-pin-not-present", { ...fullStudy, isolationEvidence: remaining }, "isolation_evidence_missing"],
    [
      "receipt-file-not-present",
      { ...fullStudy, isolationEvidence: [...remaining, { ...receipt, path: join(root, "incoming", "receipt.json") }] },
      "isolation_evidence_missing",
    ],
  ] as const;
  for (const [name, study, reason] of cases) {
    await t.test(name, async () => {
      const configured: Study = { ...study, isolationEvidence: [...study.isolationEvidence!] };
      if (!configured.comparison) delete configured.comparison;
      v1.target.studies[v1.request.candidateDigest] = configured;
      const summary = ({ decision, binding }: Awaited<ReturnType<typeof inspect>>) => [
        decision.kbId,
        decision.status,
        decision.reason,
        binding,
      ];
      const sdk = await inspect(host, v1.request).then(
        summary,
        (error: NodeJS.ErrnoException) => error.code ?? error.message,
      );
      const config = await save(join(root, name + "-host.json"), host);
      const output = join(root, "operator-output", name);
      const run = await child(
        process.execPath,
        ["src/cli.ts", "inspect", "--host", config.path, "--request", request.path, "--out", output],
        { cwd: moduleDirectory, env },
      ).then(
        ({ stdout }) => ({ code: 0, stdout }),
        (error: { code: number; stdout: string }) => error,
      );
      const stdout = JSON.parse(run.stdout);
      const report = stdout.manifest
        ? summary(await readJson<Awaited<ReturnType<typeof inspect>>>(stdout.manifest))
        : null;
      const rejection = await promote(host, { ...v1.request, approval: fixtureApproval, expectedVersion: 0 }).then(
        () => "accepted",
        (error: NodeJS.ErrnoException) => error.code ?? error.message,
      );
      await assert.rejects(readFile(join(host.mountRoot, "climate", "active.json")), { code: "ENOENT" });
      const blocked = ["climate", "blocked", reason, null];
      assert.deepEqual(
        { sdk, cli: [run.code, stdout.status, report], rejection },
        { sdk: blocked, cli: [3, "blocked", blocked], rejection: reason },
      );
    });
  }
  for (const input of ["suite", "rubric", "comparison"] as const) {
    v1.target.studies[v1.request.candidateDigest] = {
      ...fullStudy,
      [input]: { ...fullStudy[input], sha256: "0".repeat(64) },
    };
    await assert.rejects(inspect(host, v1.request), /pin_changed/u);
  }
  const malformed = join(v1.evidence, "bad-comparison.json");
  await writeFile(malformed, "{malformed");
  v1.target.studies[v1.request.candidateDigest] = {
    ...fullStudy,
    comparison: { path: malformed, sha256: await digest(malformed) },
  };
  await assert.rejects(inspect(host, v1.request), SyntaxError);
  v1.target.studies[v1.request.candidateDigest] = {
    ...fullStudy,
    isolationEvidence: [...remaining, { ...receipt, sha256: "0".repeat(64) }],
  };
  await assert.rejects(inspect(host, v1.request), /pin_changed/u);
});

test("R2-02 operator and SDK outputs cannot land inside a runtime mount through an equivalent spelling", async (t) => {
  const root = await sandbox(t);
  const { host, candidate } = await exampleHost(root);
  const v1 = await candidate("climate", "v1");
  const normalMount = host.mountRoot;
  await mkdir(normalMount);
  const alias = join(root, "mount-alias");
  await symlink(normalMount, alias, process.platform === "win32" ? "junction" : "dir");
  const aliases = [
    ["ordinary", normalMount, normalMount],
    ["junction-or-symlink", normalMount, alias],
  ];
  if (process.platform === "win32") aliases.push(["windows-namespaced", toNamespacedPath(normalMount), normalMount]);
  const draft = await save(join(root, "operator-request.json"), v1.request);
  await t.test("aliased private state cannot be created under the mount", async () => {
    const approval = await v1.signed();
    await assert.rejects(
      approve({ ...host, stateRoot: join(alias, "private-state") }, { ...v1.request, approval }),
      /private_state_overlaps_mount/u,
    );
    await assert.rejects(lstat(join(normalMount, "private-state")), { code: "ENOENT" });
  });
  for (const [name, mount, destination] of aliases) {
    await t.test(name, async (sub) => {
      const settings = { ...host, mountRoot: mount };
      const config = await save(join(root, name + "-host.json"), settings);
      const outside = join(root, name + "-private", "inspection");
      await child(
        process.execPath,
        ["src/cli.ts", "inspect", "--host", config.path, "--request", draft.path, "--out", outside],
        { cwd: moduleDirectory, env },
      );
      assert.equal(
        (await readJson<Awaited<ReturnType<typeof inspect>>>(join(outside, "report.json"))).decision.kbId,
        "climate",
      );
      const review = join(destination, name + "-sdk-output");
      await sub.test("SDK inspect", async () => {
        await assert.rejects(inspect(settings, v1.request, review), /private_review_overlaps_mount/u);
        await assert.rejects(lstat(join(normalMount, name + "-sdk-output")), { code: "ENOENT" });
      });

      for (const verb of ["inspect", "approve", "promote", "rollback", "revoke"]) {
        await sub.test("CLI " + verb, async () => {
          const parent = name + "-" + verb + "-parent";
          const out = join(destination, parent, "new-output");
          const failure = await child(
            process.execPath,
            ["src/cli.ts", verb, "--host", config.path, "--request", draft.path, "--out", out],
            { cwd: moduleDirectory, env },
          ).then(
            () => assert.fail("mount output must be rejected"),
            (error: { code: number; stdout: string }) => error,
          );
          assert.equal(failure.code, 2);
          assert.equal(JSON.parse(failure.stdout).reason, "private_output_overlaps_mount");
          await assert.rejects(lstat(join(normalMount, parent)), { code: "ENOENT" });
        });
      }
    });
  }
});
