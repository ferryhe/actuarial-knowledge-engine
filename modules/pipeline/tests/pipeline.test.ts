import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { canonical } from "../../../contracts/v1/src/index.ts";
import { build, readCandidate, resume } from "../src/index.ts";
import { inventory, rows } from "../src/run.ts";
import { base, forbidden, input, noCandidate, report, stage, workspace } from "./fixture.ts";

test("build reconciles the approved inventory before model work", async (t) => {
  const scratch = await workspace(t);
  const request = await input();

  const missing = structuredClone(request);
  const out = join(scratch, "bad-member");
  missing.adapter.files[0].path = "frozen/missing-frozen-member";
  await assert.rejects(build(missing, out, base), forbidden("missing_input"));
  await noCandidate(out);
  assert(!(await report(out)).events.some(({ stage }) => stage === "adapter"));

  const dropped = join(scratch, "dropped");
  request.adapter.expected["sources.jsonl"] = "0".repeat(64);
  await assert.rejects(build(request, dropped, base), forbidden("adapter_inventory"));
  assert.deepEqual(
    (await report(dropped)).events.map(({ stage }) => stage),
    ["adapter", "adapter", "build"],
  );
  await noCandidate(dropped);
});

test("frozen member names remain distinct when their approved bytes match", async (t) => {
  const scratch = await workspace(t);
  const request = await input();
  const dates = request.adapter.files.find(({ path }) => path.includes("/dates-"))!;
  const summary = request.adapter.files.find(({ path }) => path.includes("/summary-"))!;
  assert.equal(dates.sha256, summary.sha256);
  summary.path = dates.path;
  const out = join(scratch, "duplicate");
  await assert.rejects(build(request, out, base), forbidden("frozen_inventory"));
  assert(!(await report(out)).events.some(({ stage }) => stage === "census" || stage === "extract"));
  await noCandidate(out);
});

test("an apparently successful extraction cannot skip, duplicate or mismatch a required read", async (t) => {
  const scratch = await workspace(t);
  const request = await input();
  for (const fault of ["missing", "duplicate", "mismatch"] as const) {
    const out = join(scratch, fault);
    await assert.rejects(
      build(request, out, base, {
        afterStage: async (stage, artifact) => {
          if (stage !== "extract") return;
          const path = join(artifact, "read-receipts.jsonl");
          const entries = await rows<{ sourceId: string }>(path);
          if (fault === "missing") entries.shift();
          if (fault === "duplicate") entries.push(entries[0]);
          if (fault === "mismatch") entries[0].sourceId = "wrong";
          await writeFile(path, entries.map(canonical).join(""));
        },
      }),
      forbidden("extract_coverage"),
    );
    const { events } = await report(out);
    assert(events.some(({ stage, status, artifact }) => stage === "extract" && status === "failed" && !!artifact));
    assert(!events.some(({ stage }) => stage === "resolve"));
    await noCandidate(out);
  }
});

test("a missing analysis receipt blocks organization and candidate commit", async (t) => {
  const scratch = await workspace(t);
  const request = await input();
  const out = join(scratch, "analyzer");
  await assert.rejects(
    build(request, out, base, {
      afterStage: async (stage, artifact) => {
        if (stage !== "analyze") return;
        const path = join(artifact, "read-receipts.jsonl");
        await writeFile(path, (await rows(path)).slice(1).map(canonical).join(""));
      },
    }),
    forbidden("analyze_coverage"),
  );
  const { events } = await report(out);
  assert(!events.some(({ stage }) => stage === "organize"));
  await noCandidate(out);
});

test("interrupted and full staging writes never expose a candidate, and resume validates its parents", async (t) => {
  const scratch = await workspace(t);
  const request = await input();
  const active = join(scratch, "active.json");
  await writeFile(active, "independent marker\n");
  for (const simulated of ["interrupted", "ENOSPC"] as const) {
    const out = join(scratch, simulated);
    await assert.rejects(
      build(request, out, base, {
        beforeCommit: async (staging) => {
          await writeFile(join(staging, "wiki/partial.md"), "# truncated");
          await noCandidate(out);
          throw Object.assign(new Error(simulated), { code: simulated });
        },
      }),
      forbidden(simulated === "interrupted" ? "unexpected_error" : "disk_full"),
    );
    assert.equal((await report(out)).events.at(-1)?.stage, "candidate");
    assert.equal((await report(out)).events.at(-1)?.status, "failed");
    await noCandidate(out);

    if (simulated === "ENOSPC") {
      await writeFile(join(stage(out, "resolve"), "resolution-report.json"), "{\n");
      const changed = structuredClone(request);
      changed.limits.maxSpend++;
      await assert.rejects(resume(changed, out, base), forbidden("resume_identity"));
      await noCandidate(out);
      const result = await resume(request, out, base);
      const audit = await report(out);
      assert.equal(result.status, "ok");
      const damaged = audit.events.find(
        ({ stage, status, artifact }) =>
          stage === "resolve" && status === "failed" && artifact?.startsWith("failures/"),
      );
      assert(damaged?.artifact);
      assert.equal(await readFile(join(out, damaged.artifact, "resolution-report.json"), "utf8"), "{\n");
      assert(audit.events.some(({ stage, status }) => stage === "adapter" && status === "reused"));
      assert(audit.events.some(({ stage, status }) => stage === "extract" && status === "reused"));
      assert(audit.events.some(({ stage, status }) => stage === "analyze" && status === "reused"));
    } else {
      assert.equal((await resume(request, out, base)).status, "ok");
      assert((await report(out)).events.some(({ stage, status }) => stage === "index" && status === "reused"));
    }
    assert.equal(await readFile(active, "utf8"), "independent marker\n");
  }
});

test("a second writer is refused and a private report failure after rename can be recovered", async (t) => {
  const scratch = await workspace(t);
  const request = await input();
  const out = join(scratch, "race");
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = build(request, out, base, {
    beforeCommit: async () => {
      reached.resolve();
      await release.promise;
      await rm(join(out, "build-report.json"), { force: true });
      await mkdir(join(out, "build-report.json"));
    },
  });
  await Promise.race([reached.promise, first]);
  try {
    await assert.rejects(resume(request, out, base), forbidden("writer_busy"));
    await noCandidate(out);
  } finally {
    release.resolve();
  }
  const committed = await first;
  assert.equal(committed.reportPending, true);
  await readCandidate(join(out, "candidate"), committed.contentDigest, request.trustedScope);
  const before = await inventory(join(out, "candidate"));
  await rm(join(out, "build-report.json"), { recursive: true });
  const completed = await resume(request, out, base);
  assert.equal(completed.contentDigest, committed.contentDigest);
  assert.equal((await report(out)).status, "ok");
  assert.deepEqual(await inventory(join(out, "candidate")), before);
  const changed = structuredClone(request);
  changed.limits.maxSpend++;
  await assert.rejects(resume(changed, out, base), forbidden("resume_identity"));
  await writeFile(join(stage(out, "resolve"), "resolution-report.json"), "{\n");
  await assert.rejects(resume(request, out, base), forbidden("stage_integrity"));
  assert.deepEqual(await inventory(join(out, "candidate")), before);
});

test("resume rejects changed raw bytes before regenerating a damaged checkpoint", async (t) => {
  const scratch = await workspace(t);
  const request = await input();
  const copy = join(scratch, "_schema.md");
  await writeFile(copy, await readFile(resolve(base, request.schema.path)));
  request.schema.path = copy;
  const out = join(scratch, "changed-input");
  await assert.rejects(
    build(request, out, base, {
      beforeCommit: async () => {
        throw Object.assign(new Error("simulated disk exhaustion"), { code: "ENOSPC" });
      },
    }),
    forbidden("disk_full"),
  );
  const invalid = join(stage(out, "resolve"), "resolution-report.json");
  await writeFile(invalid, "{\n");
  await writeFile(copy, "changed schema bytes\n");
  await assert.rejects(resume(request, out, base), forbidden("input_digest"));
  assert.equal(await readFile(invalid, "utf8"), "{\n");
  await noCandidate(out);
});

test("a process that exits during a candidate write leaves a recoverable private workspace", async (t) => {
  const scratch = await workspace(t);
  const out = join(scratch, "process-exit");
  const script = [
    'import { writeFile } from "node:fs/promises";',
    'import { join } from "node:path";',
    "const { build } = await import(process.argv[1]);",
    "const { input, base } = await import(process.argv[2]);",
    "await build(await input(), process.argv[3], base, { beforeCommit: async (staging) => {",
    '  await writeFile(join(staging, "wiki/partial.md"), "# interrupted");',
    "  process.exit(99);",
    "} });",
  ].join("\n");
  const processResult = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      script,
      new URL("../src/index.ts", import.meta.url).href,
      new URL("./fixture.ts", import.meta.url).href,
      out,
    ],
    { encoding: "utf8" },
  );
  assert.equal(processResult.status, 99, processResult.stderr);
  await noCandidate(out);
  assert((await readdir(out)).some((path) => path.startsWith(".candidate-")));
  const result = await resume(await input(), out, base);
  assert.equal(result.status, "ok");
  assert(!(await readdir(out)).some((path) => path.startsWith(".candidate-")));
});
