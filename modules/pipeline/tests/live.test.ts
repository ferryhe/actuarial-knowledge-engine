import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import { build, plan, readCandidate, resume } from "../src/index.ts";
import type { LiveAccess } from "../src/index.ts";
import { readJson } from "../src/run.ts";
import type { Recordings } from "../src/coverage.ts";
import { base, forbidden, input, noCandidate, report, workspace, write } from "./fixture.ts";

async function liveFixture(scratch: string, batch = 0) {
  const request = await input();
  const bank = await readJson<Recordings>(resolve(base, request.extraction.replay.path));
  const missing = Object.keys(bank)[batch];
  const { response } = bank[missing];
  delete bank[missing];
  request.extraction.replay = await write(join(scratch, "partial.json"), bank);
  request.live = { access: ["public"], maxAttempts: 2, maxCalls: 2, maxCostNanoUsd: 17600, maxTotalTokens: 16800 };
  const out = join(scratch, "plan");
  await plan(request, out, base);
  const approved = await readJson<{
    calls: {
      batchId: string;
      outboundDigest: string;
      wireBytes: number;
      wireSha256: string;
      minInputTokens: number;
    }[];
  }>(join(out, "plan.json"));
  assert.equal(approved.calls.length, 1);
  const grant = {
    version: 1 as const,
    approvals: Object.fromEntries(approved.calls.map(({ batchId, outboundDigest }) => [batchId, outboundDigest])),
  };
  request.live.grantDigest = contentDigest(grant);
  return { request, grant, response, call: approved.calls[0] };
}

test("live preflight and exact grants block outbound calls, and the durable runtime budget stops retries", async (t) => {
  const scratch = await workspace(t);
  const { request, grant } = await liveFixture(scratch);
  const configured = request.live!;
  let calls = 0;
  const fake: typeof fetch = async () => {
    calls++;
    return new Response("{}", { status: 503, headers: { "retry-after": "0" } });
  };
  const access: LiveAccess = { grant, apiKey: "synthetic-pipeline-credential", fetch: fake };
  const run = (name: string) => join(scratch, name);
  configured.maxCostNanoUsd = 8799;
  await assert.rejects(build(request, run("over-budget"), base, { live: access }), forbidden("preflight_budget"));
  assert.equal(calls, 0);
  configured.maxCostNanoUsd = 8800;
  const denied = { ...access, grant: { ...grant, approvals: {} } };
  await assert.rejects(build(request, run("denied"), base, { live: denied }), forbidden("outbound_denied"));
  assert.equal(calls, 0);
  const noReview = {
    ...request,
    review: { ...request.review, replay: await write(join(scratch, "empty-review.json"), {}) },
  };
  await assert.rejects(
    build(noReview, run("no-review"), base, { live: access }),
    forbidden("missing_review_recordings"),
  );
  assert.equal(calls, 0);

  await assert.rejects(build(request, run("runtime-budget"), base, { live: access }), forbidden("runtime_budget"));
  assert.equal(calls, 1);
  const audit = (await report(run("runtime-budget"))).live!;
  assert.equal(audit.reservedCostNanoUsd, 8800);
  assert.equal(audit.reservations.length, 1);
  await noCandidate(run("runtime-budget"));

  configured.maxCostNanoUsd = 17600;
  await assert.rejects(
    build(request, run("retry-exhausted"), base, { live: access }),
    forbidden("live_attempts_exhausted"),
  );
  assert.equal(calls, 3);
  assert.equal((await report(run("retry-exhausted"))).live?.reservations.length, 2);
  await noCandidate(run("retry-exhausted"));
});

test("live extraction uses the provider and native replay without charging a completed batch twice", async (t) => {
  const scratch = await workspace(t);
  const { request, grant, response } = await liveFixture(scratch);
  let calls = 0;
  const transport: typeof fetch = async (_url, init) => {
    calls++;
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.model, request.extraction.model);
    assert.equal(payload.messages[0].content[1].type, "document");
    assert.match(JSON.stringify(payload), /fictional/u);
    return Response.json(response);
  };
  const live = { grant, apiKey: "synthetic-pipeline-credential", fetch: transport };
  const out = join(scratch, "paid");
  await assert.rejects(
    build(request, out, base, {
      live,
      afterStage: async (name) => {
        if (name === "extract") throw Object.assign(new Error("disk"), { code: "ENOSPC" });
      },
    }),
    forbidden("disk_full"),
  );
  assert.equal(calls, 1);
  await noCandidate(out);
  await write(join(out, "stages/record/artifact/replay.json"), {});
  const completed = await resume(request, out, base);
  assert.equal(calls, 1);
  const bill = (await report(out)).live!;
  assert.equal(bill.accountedCostNanoUsd, 8800);
  assert.equal(bill.reservations.length, 1);
  assert.equal(bill.reservations[0].status, "ok");
  assert.equal(typeof bill.reservations[0].recordingDigest, "string");
  await readCandidate(join(out, dirname(completed.candidate)), completed.contentDigest, request.trustedScope);
});

test("exact live wire size rejects an undersized input ceiling", async (t) => {
  const scratch = await workspace(t);
  const { request, grant, response } = await liveFixture(scratch);
  request.extraction.metering.inputTokenCeiling = 16;
  request.live!.maxTotalTokens = 416;
  request.live!.maxCostNanoUsd = 816;
  const out = join(scratch, "undersized");
  let sends = 0;
  await assert.rejects(
    build(request, out, base, {
      live: {
        grant,
        apiKey: "synthetic-pipeline-credential",
        fetch: async () => {
          sends++;
          return Response.json({ ...(response as object), usage: { input_tokens: 1400, output_tokens: 100 } });
        },
      },
    }),
    forbidden("preflight_input_bound"),
  );
  assert.equal(sends, 0);
  await noCandidate(out);
});

test("admission follows the measured wire for distinct source content", async (t) => {
  const fixtures = await Promise.all(
    [0, 1].map(async (i) => {
      const scratch = await workspace(t);
      return { scratch, ...(await liveFixture(scratch, i)) };
    }),
  );
  const [shorter, longer] = fixtures.sort((a, b) => a.call.wireBytes - b.call.wireBytes);
  assert(shorter.call.wireBytes < longer.call.wireBytes);
  for (const { request } of fixtures) request.extraction.metering.inputTokenCeiling = shorter.call.minInputTokens;
  let sends = 0;
  const credentials = "synthetic-pipeline-credential";
  await build(shorter.request, join(shorter.scratch, "fits"), base, {
    live: {
      grant: shorter.grant,
      apiKey: credentials,
      fetch: async (_url, init) => {
        sends++;
        const body = String(init?.body);
        assert.equal(Buffer.byteLength(body), shorter.call.wireBytes);
        assert.equal(sha256(body), shorter.call.wireSha256);
        const decoded = JSON.parse(body);
        assert(
          decoded.system &&
            decoded.output_config.format.schema &&
            decoded.messages[0].content.some(({ type }: { type: string }) => type === "document"),
        );
        return Response.json(shorter.response);
      },
    },
  });
  const rejected = join(longer.scratch, "does-not-fit");
  await assert.rejects(
    build(longer.request, rejected, base, {
      live: {
        grant: longer.grant,
        apiKey: credentials,
        fetch: async () => {
          sends++;
          return Response.json(longer.response);
        },
      },
    }),
    forbidden("preflight_input_bound"),
  );
  assert.equal(sends, 1);
  await noCandidate(rejected);
});

test("unexpected returned usage is accounted and blocks subsequent sends and resume", async (t) => {
  const scratch = await workspace(t);
  const { request, grant, response } = await liveFixture(scratch);
  const out = join(scratch, "returned-overage");
  let sends = 0;
  const live = {
    grant,
    apiKey: "synthetic-pipeline-credential",
    fetch: async () => {
      sends++;
      return Response.json({ ...(response as object), usage: { input_tokens: 18000, output_tokens: 100 } });
    },
  };
  await assert.rejects(build(request, out, base, { live }), forbidden("provider_usage_overage"));
  await assert.rejects(resume(request, out, base, { live }), forbidden("provider_usage_overage"));
  assert.equal(sends, 1);
  const audit = (await report(out)).live!;
  assert.equal(audit.accountedCostNanoUsd, 18200);
  assert.equal(audit.reservedCostNanoUsd, 8800);
  assert.equal(audit.overage, true);
  await noCandidate(out);
});
