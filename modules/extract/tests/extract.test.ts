import assert from "node:assert/strict";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { canonical, contentDigest, readEvidence, sha256, writeArtifact } from "../../../contracts/v1/src/index.ts";
import type { ArtifactIdentity, Claim, Source } from "../../../contracts/v1/src/index.ts";
import { invokeClaude } from "../../../providers/claude/src/index.ts";
import { modelRequest, plan } from "../src/batch.ts";
import { extract, ExtractError } from "../src/index.ts";
import type { ExtractRequest } from "../src/index.ts";

const fixtures = fileURLToPath(new URL("../fixtures/", import.meta.url));
const readJson = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const rows = async (path: string) =>
  (await readFile(path, "utf8"))
    .trimEnd()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "extract test "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const request: ExtractRequest = await readJson(join(fixtures, "extract.json"));
  return { root, request };
}

test("runs credential-free replay and reconstructs qualified evidence from original bytes", async (t) => {
  const { root, request } = await fixture(t);
  const out = join(root, "first");
  const result = await extract(request, out, fixtures);
  assert.equal(result.status, "ok");
  const originals = await rows(join(fixtures, "input/sources.jsonl"));
  const claims = await rows(join(out, "claims.jsonl"));
  const spans = await rows(join(out, "evidence.jsonl"));
  const exact = (id: string) => {
    const span = spans.find((item) => item.id === id);
    const source = originals.find((item) => item.id === span.sourceId);
    assert.equal(source.digest, span.sourceDigest);
    return Buffer.from(source.fields[span.field].text).subarray(span.start, span.end).toString("utf8");
  };
  const projection = claims.find((claim) => claim.text.includes("work-year"));
  const deadline = claims.find((claim) => claim.text.includes("feedback only"));
  const bilingual = claims.find((claim) => claim.text.includes("降雨"));
  const {
    version,
    schema,
    stage,
    kbId,
    scope,
    inputRevision,
    schemaDigest,
    profileDigest,
    implementationVersion,
    parents,
  } = await readJson(join(out, result.manifest));
  const expected: ArtifactIdentity = {
    version,
    schema,
    stage,
    kbId,
    scope,
    inputRevision,
    schemaDigest,
    profileDigest,
    implementationVersion,
    parents,
  };
  const contractOut = join(root, "v1");
  const manifest = await writeArtifact(contractOut, expected, result.runId, [
    { path: "sources.jsonl", schema: "Source", rows: originals },
    { path: "claims.jsonl", schema: "Claim", rows: claims },
    { path: "evidence.jsonl", schema: "EvidenceSpan", rows: spans },
    { path: "open-questions.jsonl", schema: "OpenQuestion", rows: await rows(join(out, "open-questions.jsonl")) },
  ]);
  for (const claim of [projection, deadline, bilingual]) {
    assert.ok(claim);
    assert.equal(claim.publication, "draft");
    const details = claim.extensions["org.ake.extract"];
    assert.equal(claim.text, exact(details.primaryEvidenceId));
    assert.ok(details.asOfEvidenceIds.length);
    const fragment = await readJson(join(out, "draft", details.batchId + ".json"));
    assert.equal(fragment.source.id, spans.find((item) => item.id === details.primaryEvidenceId).sourceId);
    assert.ok(fragment.claims.some(({ id }: { id: string }) => id === claim.id));
    const verifiedQuote = await readEvidence(
      {
        version: 1,
        schema: "ake-contracts/v1",
        artifactRoot: contractOut,
        expected,
        expectedContentDigest: manifest.contentDigest,
        trustedScope: request.trustedScope,
      },
      root,
      spans.find((item) => item.id === details.primaryEvidenceId),
    );
    assert.equal(verifiedQuote, claim.text);
  }
  assert.equal(projection.extensions["org.ake.extract"].details.denominator, "2,000 hours");
  assert.equal(projection.extensions["org.ake.extract"].details.horizon, "2040");
  assert.equal(projection.extensions["org.ake.extract"].status, "projected");
  assert.equal(deadline.extensions["org.ake.extract"].role, "consultation-comment-close");
  assert.equal(deadline.extensions["org.ake.extract"].status, "consultative");
  assert.equal(deadline.extensions["org.ake.extract"].details.endpoint, "2027-02-19");
  assert.deepEqual(deadline.date, { status: "known", role: "published", precision: "month", value: "2026-10" });
  assert.equal(bilingual.text, "降雨🌧为4毫米（rainfall 4 mm）");
  assert.deepEqual(bilingual.date, { status: "known", role: "observed", precision: "day", value: "2026-11-02" });

  const question = (await rows(join(out, "open-questions.jsonl"))).find(
    (row) => row.extensions["org.ake.extract"].missing === "denominator",
  );
  assert.ok(question);
  assert.ok(question.evidenceIds.length);
  assert.ok(question.extensions["org.ake.extract"].candidateSourceIds.length);
  assert.deepEqual(question.extensions["org.ake.extract"].targetClaimIds, [bilingual.id]);
  assert.equal(bilingual.extensions["org.ake.extract"].details.denominator, "unknown");
  assert.ok(claims.some((claim) => claim.text.includes("gauge-day")));
  const coverage = await rows(join(out, "coverage.jsonl"));
  assert.equal(coverage.length, originals.length);
  assert.equal(new Set(coverage.map(({ sourceId }) => sourceId)).size, originals.length);
  assert.ok(coverage.some(({ status, reason }) => status === "empty" && reason));
  assert.ok(coverage.some(({ status, reason }) => status === "rejected" && reason));
  const receipts = await rows(join(out, "read-receipts.jsonl"));
  for (const receipt of receipts) {
    assert.equal(receipt.status, "complete");
    for (const part of receipt.parts) {
      const source = originals.find((item) => item.id === receipt.sourceId);
      const bytes = Buffer.from(source.fields[part.field].text).subarray(part.start, part.end);
      assert.equal(part.sha256, sha256(bytes));
      assert.equal(Buffer.from(bytes.toString("utf8")).equals(bytes), true);
      assert.notEqual(part.field, "privateNotes");
    }
  }
  assert.ok(
    receipts.some((receipt) =>
      receipt.parts.some((part: { field: string; start: number }) => part.field === "zzPadding" && part.start > 0),
    ),
  );
  assert.ok(
    receipts.some((receipt) =>
      receipt.parts.some(
        (part: { field: string; start: number; end: number }) =>
          part.field === "zzPadding" && part.start === 0 && part.end === 210,
      ),
    ),
  );
});

test("binds original digests and scope before calling the provider", async (t) => {
  const { root, request } = await fixture(t);
  const unexpected: typeof invokeClaude = async () => {
    assert.fail("provider called before validation");
  };
  for (const field of ["schema", "records", "sources", "reconciliation"] as const) {
    const changed = { ...request, [field]: { ...request[field], sha256: "0".repeat(64) } };
    await assert.rejects(
      extract(changed, join(root, field), fixtures, unexpected),
      (error: unknown) => error instanceof ExtractError && error.exitCode === 3,
    );
  }
  const widened = { ...request, scope: { ...request.scope, visibility: ["public", "restricted"] as const } };
  await assert.rejects(
    extract(
      { ...widened, scope: { ...widened.scope, visibility: [...widened.scope.visibility] } },
      join(root, "scope"),
      fixtures,
      unexpected,
    ),
    (error: unknown) => error instanceof ExtractError && error.exitCode === 3,
  );
});

test("rejects two existing but mismatched adapter links before any provider call", async (t) => {
  const { root, request } = await fixture(t);
  const records = await rows(join(fixtures, request.records.path));
  [records[0].sourceIds, records[1].sourceIds] = [records[1].sourceIds, records[0].sourceIds];
  const recordBytes = records.map(canonical).join("");
  const recordPin = { path: join(root, "records.jsonl"), sha256: sha256(recordBytes) };
  await writeFile(recordPin.path, recordBytes);
  const { contentDigest: _, ...original } = await readJson(join(fixtures, request.reconciliation.path));
  const reconciliation = { ...original, outputs: { ...original.outputs, "records.jsonl": recordPin.sha256 } };
  const reconciliationBytes = canonical({ ...reconciliation, contentDigest: contentDigest(reconciliation) });
  const reconciliationPin = { path: join(root, "reconciliation.json"), sha256: sha256(reconciliationBytes) };
  await writeFile(reconciliationPin.path, reconciliationBytes);
  let calls = 0;
  const model: typeof invokeClaude = async (...args) => {
    calls++;
    return invokeClaude(...args);
  };
  await assert.rejects(
    extract(
      { ...request, records: recordPin, reconciliation: reconciliationPin },
      join(root, "wrong-pair"),
      fixtures,
      model,
    ),
    (error: unknown) => error instanceof ExtractError && error.code === "record_source_identity",
  );
  assert.equal(calls, 0);
});

test("bad quotes, missing coordinates, and forged labels fail closed with no source proposals", async (t) => {
  const { root } = await fixture(t);
  const request: ExtractRequest = await readJson(join(fixtures, "invalid", "extract.json"));
  const out = join(root, "bad-spans");
  const result = await extract(request, out, join(fixtures, "invalid"));
  assert.equal(result.status, "failed");
  const coverage = await rows(join(out, "coverage.jsonl"));
  assert.equal(coverage.filter(({ reason }) => reason === "invalid_span").length, 4);
  assert.equal(coverage.filter(({ reason }) => reason === "invalid_output").length, 1);
  assert.equal((await rows(join(out, "claims.jsonl"))).length, 0);
  assert.equal((await rows(join(out, "open-questions.jsonl"))).length, 0);
});

test("provider OK with shortened part coverage fails, then a clean replay is deterministic", async (t) => {
  const { root, request } = await fixture(t);
  let truncated = false;
  const model: typeof invokeClaude = async (input, options) => {
    const result = await invokeClaude(input, options);
    if (!truncated && result.status === "ok" && result.output.kind === "extract") {
      const value = result.output.value as { reads: { tail: string }[] };
      if (value.reads.some(({ tail }) => tail.includes("rainfall"))) {
        const target = value.reads.find(({ tail }) => tail.includes("rainfall"))!;
        target.tail = target.tail.slice(0, -1);
        truncated = true;
      }
    }
    return result;
  };
  const failed = await extract(request, join(root, "failed"), fixtures, model);
  assert.ok(truncated);
  assert.equal(failed.status, "failed");
  const failedSource = (await rows(join(root, "failed", "coverage.jsonl"))).find(
    ({ status, reason }) => status === "failed" && reason === "unconfirmed_parts",
  );
  assert.ok(failedSource);
  assert.ok(failedSource.fields.some(({ verified }: { verified: boolean }) => !verified));
  const badReads = (await rows(join(root, "failed", "read-receipts.jsonl"))).filter(
    ({ sourceId }) => sourceId === failedSource.sourceId,
  );
  const failedBatch = badReads.find(({ status, covered }) => status === "failed" && !covered);
  assert.ok(failedBatch);
  assert.ok(badReads.some(({ status }) => status === "complete"));
  assert.ok(
    (await rows(join(root, "failed", "claims.jsonl"))).every(
      (row) => row.extensions["org.ake.extract"].sourceId !== failedSource.sourceId,
    ),
  );

  const replayPath = join(root, "truncated-replay.json");
  const replay = await readJson(join(fixtures, request.provider.replay.path));
  replay[failedBatch.batchId].response.stop_reason = "model_context_window_exceeded";
  const envelope = canonical(replay);
  await writeFile(replayPath, envelope);
  const truncatedRequest = {
    ...request,
    provider: { ...request.provider, replay: { path: replayPath, sha256: sha256(envelope) } },
  };
  const truncatedResult = await extract(truncatedRequest, join(root, "provider-truncated"), fixtures);
  assert.equal(truncatedResult.status, "failed");
  assert.ok(
    (await rows(join(root, "provider-truncated", "read-receipts.jsonl"))).some(
      ({ batchId, reason, covered }) => batchId === failedBatch.batchId && reason === "truncated" && !covered,
    ),
  );

  const one = await extract(request, join(root, "one"), fixtures);
  const two = await extract(request, join(root, "two"), fixtures);
  assert.equal(one.status, "ok");
  assert.equal(two.contentDigest, one.contentDigest);
  assert.notEqual(two.runId, one.runId);

  const flipped = async (name: "records" | "sources") => {
    const raw = await rows(join(fixtures, request[name].path));
    const shuffled = raw.reverse().map(canonical).join("");
    await writeFile(join(root, name + ".jsonl"), shuffled);
    return { path: join(root, name + ".jsonl"), sha256: sha256(shuffled) };
  };
  const records = await flipped("records");
  const sources = await flipped("sources");
  const { contentDigest: _, ...prior } = await readJson(join(fixtures, request.reconciliation.path));
  const reconciled = {
    ...prior,
    outputs: { ...prior.outputs, "records.jsonl": records.sha256, "sources.jsonl": sources.sha256 },
  };
  const bytes = canonical({ ...reconciled, contentDigest: contentDigest(reconciled) });
  const reconciliation = { path: join(root, "reconciled.json"), sha256: sha256(bytes) };
  await writeFile(reconciliation.path, bytes);
  const shuffled = { ...request, records, sources, reconciliation };
  const changed = await extract(shuffled, join(root, "shuffled"), fixtures);
  assert.equal(changed.status, "ok");
  for (const name of ["claims", "evidence", "open-questions", "coverage", "read-receipts"]) {
    assert.deepEqual(
      await readFile(join(root, "one", name + ".jsonl")),
      await readFile(join(root, "shuffled", name + ".jsonl")),
    );
  }
});

test("an exact quote cannot be relabeled as observed job losses or legal effect", async (t) => {
  const { root, request } = await fixture(t);
  const model: typeof invokeClaude = async (input, options) => {
    const result = await invokeClaude(input, options);
    if (result.status === "ok" && result.output.kind === "extract") {
      const value = result.output.value as {
        facts: { status: string; role: string; evidence: { quote: string; start: number; end: number }[] }[];
      };
      for (const fact of value.facts) {
        if (fact.status === "projected") {
          const primary = fact.evidence[0];
          const start = primary.start + Buffer.byteLength(primary.quote.split("8 work-year equivalents")[0]);
          fact.evidence.unshift({ ...primary, start, end: start + 1, quote: "8" });
          fact.status = "observed";
          fact.role = "observed-job-loss";
        }
        if (fact.status === "consultative") fact.status = "in-force";
      }
    }
    return result;
  };
  const result = await extract(request, join(root, "bad-statuses"), fixtures, model);
  assert.equal(result.status, "failed");
  const coverage = await rows(join(root, "bad-statuses", "coverage.jsonl"));
  const rejected = coverage.filter(({ reason }) => reason === "unverified_status").map(({ nativeKey }) => nativeKey);
  assert.deepEqual(rejected, ["extract/demo-2026/a-exposure", "extract/demo-2026/b-consultation"]);
});

test("keeps an explicitly measured amount despite a separate forecast comparator", async (t) => {
  const { root, request } = await fixture(t);
  const [source] = (await rows(join(fixtures, request.sources.path))).filter(({ nativeKey }) =>
    nativeKey.endsWith("/g-measurement"),
  );
  const out = join(root, "measurement");
  const result = await extract({ ...request, sourceIds: [source.id] }, out, fixtures);
  assert.equal(result.status, "ok");
  const [claim] = await rows(join(out, "claims.jsonl"));
  assert.match(claim.text, /measured 80 mm.*forecast of 75 mm/u);
  assert.equal(claim.extensions["org.ake.extract"].status, "measured");
});

test("a feedback-only deadline cannot be relabeled as a confirmed effective date", async (t) => {
  const { root, request } = await fixture(t);
  const model: typeof invokeClaude = async (...args) => {
    const result = await invokeClaude(...args);
    if (result.status === "ok" && result.output.kind === "extract") {
      const output = result.output.value as { facts: { status: string; role: string }[] };
      const deadline = output.facts.find(({ role }) => role === "consultation-comment-close");
      if (deadline) Object.assign(deadline, { role: "confirmed-effective-date", status: "confirmed" });
    }
    return result;
  };
  const out = join(root, "unconfirmed-effect");
  const result = await extract(request, out, fixtures, model);
  assert.equal(result.status, "failed");
  const rejected = (await rows(join(out, "coverage.jsonl"))).find(({ nativeKey }) =>
    nativeKey.endsWith("/b-consultation"),
  );
  assert.equal(rejected.reason, "unverified_status");
});

for (const role of ["effective", "observed"] as const) {
  test("a cropped published date cannot be relabeled as " + role, async (t) => {
    const { root, request } = await fixture(t);
    const model: typeof invokeClaude = async (...args) => {
      const result = await invokeClaude(...args);
      if (result.status === "ok" && result.output.kind === "extract") {
        const output = result.output.value as { facts: { role: string; asOf: { role: string } }[] };
        const deadline = output.facts.find(({ role }) => role === "consultation-comment-close");
        if (deadline) deadline.asOf.role = role;
      }
      return result;
    };
    const out = join(root, "wrong-date-role");
    const result = await extract(request, out, fixtures, model);
    assert.equal(result.status, "failed");
    const rejected = (await rows(join(out, "coverage.jsonl"))).find(({ nativeKey }) =>
      nativeKey.endsWith("/b-consultation"),
    );
    assert.equal(rejected.reason, "invalid_as_of");
  });
}

const rainfall = "Gauges measured 80 mm of rainfall across the port region, compared with a forecast of 75 mm.";
const claimsComparison = "North Coast insurers observed 27 storm claims against a forecast of 34 storm claims.";
const equivalentEstimates =
  "The 2040 work-year estimates rise to 1.8 million full-time equivalents in the high scenario.";
const estimateComparison = "Port gauges measured 80 mm against an estimate of 75 mm.";
const adoptionPending = "The proposed reporting rule has not yet been adopted. Consultation remains open.";
const adoptedRule = "The board adopted the reporting rule, but the rule is not yet in force.";
const postposedForecast = "Gauges measured 80 mm, above the 75 mm previously forecast for the area.";
const datedRainfall =
  "After reviewing the regional weather report for the coast, gauges measured 80 mm of rain on 2026-11-02.";
type EvidenceFragment = { quote: string; field?: string };
type StatusControl = [
  string,
  string,
  string,
  string,
  string,
  "ok" | "failed",
  boolean,
  {
    title?: string;
    splitAt?: string;
    date?: EvidenceFragment[];
    dateValue?: string;
    qualifiers?: { key: string; value: string }[];
    supporting?: EvidenceFragment[];
    reason?: string;
    role?: string;
    denominatorQuestion?: EvidenceFragment;
    dateRole?: Claim["date"]["role"];
    datePrecision?: "day" | "month" | "year";
  }?,
];
const announcedEffect = "A signed decision states that the adopted reporting rule will take effect on 2027-02-19.";
const activeEffect = "The adopted reporting rule was effective from 2026-11-22.";
const proposedEffect = "The consultation proposes that the reporting rule would take effect on 2027-02-19 if adopted.";
const futureEndpoint = [{ key: "endpoint", value: "2027-02-19" }];
const groupedDenominator = "At Port A gauges recorded 4 flood incidents per 1,000 properties.";
const decimalDenominator = "At Port A gauges recorded 4 flood incidents per 1.25 hectares.";
const groupedProjection = "The model projected 1,000 properties exposed by 2040.";
const decimalProjection = "The model projected 1.25 hectares of exposure.";
const signedChange = "Exposure change at Port A was -5% against the 2025 baseline.";
const unicodeSignedChange = signedChange.replace("-5%", "−5%");
const leadingDecimalChange = signedChange.replace("-5%", ".5%");
const bilingualExposure = "北岸报告预计 23.7 million people exposed.";
const scenarioExposure = "The projected exposure uses scenario RCP4.5.";
const endpointControls: StatusControl[] = [
  [
    "an ISO deadline as a shorter month endpoint",
    "Comments due 2027-02-19.",
    "Comments due 2027-02-19",
    "consultative",
    "",
    "failed",
    false,
    { qualifiers: [{ key: "endpoint", value: "2027-02" }], reason: "unverified_qualifier" },
  ],
  [
    "an ISO deadline as a shorter year endpoint",
    "Comments due 2027-02-19.",
    "Comments due 2027-02-19",
    "consultative",
    "",
    "failed",
    false,
    { qualifiers: [{ key: "endpoint", value: "2027" }], reason: "unverified_qualifier" },
  ],
  [
    "a shortened spelled month endpoint",
    "Comments due 19 February 2027.",
    "February 2027",
    "consultative",
    "",
    "failed",
    false,
    { qualifiers: [{ key: "endpoint", value: "February 2027" }], reason: "unverified_qualifier" },
  ],
  [
    "a shortened Chinese month endpoint",
    "征求意见截止于2027年2月19日。",
    "2027年2月",
    "consultative",
    "",
    "failed",
    false,
    { qualifiers: [{ key: "endpoint", value: "2027年2月" }], reason: "unverified_qualifier" },
  ],
  [
    "a complete month endpoint",
    "Comments due 2027-02.",
    "2027-02",
    "consultative",
    "",
    "ok",
    false,
    { qualifiers: [{ key: "endpoint", value: "2027-02" }] },
  ],
  [
    "a complete year endpoint",
    "Comments due in 2027.",
    "2027",
    "consultative",
    "",
    "ok",
    false,
    { qualifiers: [{ key: "endpoint", value: "2027" }] },
  ],
  [
    "a complete spelled month endpoint",
    "Comments due February 2027.",
    "February 2027",
    "consultative",
    "",
    "ok",
    false,
    { qualifiers: [{ key: "endpoint", value: "February 2027" }] },
  ],
  [
    "a numeric non-date endpoint",
    "The spillway threshold is 100.5 mm.",
    "100.5 mm",
    "confirmed",
    "",
    "ok",
    false,
    { qualifiers: [{ key: "endpoint", value: "100.5 mm" }] },
  ],
  [
    "a cropped numeric non-date endpoint",
    "The spillway threshold is 100.5 mm.",
    "100",
    "confirmed",
    "",
    "failed",
    false,
    { qualifiers: [{ key: "endpoint", value: "100" }], reason: "unverified_qualifier" },
  ],
];
const statusControls: StatusControl[] = [
  ...endpointControls,
  ["measured value with a forecast comparator", rainfall, rainfall, "measured", "80 mm", "ok", false],
  ["forecast value within a comparison quote", rainfall, rainfall, "measured", "75 mm", "failed", false],
  ["forecast value after a UTF-8 part boundary", rainfall, "75 mm", "observed", "75 mm", "failed", true],
  [
    "observed claims against a forecast",
    claimsComparison,
    "observed 27 storm claims",
    "observed",
    "27 storm claims",
    "ok",
    false,
  ],
  [
    "forecast claims labeled observed",
    claimsComparison,
    "34 storm claims",
    "observed",
    "34 storm claims",
    "failed",
    false,
  ],
  [
    "forecast claims labeled projected",
    claimsComparison,
    "34 storm claims",
    "projected",
    "34 storm claims",
    "ok",
    false,
  ],
  [
    "work-year estimates labeled observed without a structured value",
    equivalentEstimates,
    equivalentEstimates,
    "observed",
    "",
    "failed",
    false,
    { role: "observed-job-loss" },
  ],
  [
    "work-year estimates labeled observed with an exact value",
    equivalentEstimates,
    equivalentEstimates,
    "observed",
    "1.8 million full-time equivalents",
    "failed",
    false,
    { role: "observed-job-loss" },
  ],
  [
    "work-year estimates labeled estimated",
    equivalentEstimates,
    equivalentEstimates,
    "estimated",
    "1.8 million full-time equivalents",
    "ok",
    false,
  ],
  [
    "an estimate comparator labeled observed",
    estimateComparison,
    estimateComparison,
    "observed",
    "75 mm",
    "failed",
    false,
  ],
  [
    "measured value with an estimate comparator",
    estimateComparison,
    estimateComparison,
    "measured",
    "80 mm",
    "ok",
    false,
  ],
  ["direct reading with a postposed forecast", postposedForecast, "80 mm", "measured", "80 mm", "ok", false],
  ["ordinary postposed forecast labeled observed", postposedForecast, "75 mm", "observed", "75 mm", "failed", false],
  ["split postposed forecast labeled observed", postposedForecast, "75 mm", "observed", "75 mm", "failed", true],
  ["split postposed forecast labeled projected", postposedForecast, "75 mm", "projected", "75 mm", "ok", true],
  [
    "postposed direct measurement",
    "Models forecast 75 mm, below the 80 mm later measured at port.",
    "80 mm",
    "measured",
    "80 mm",
    "ok",
    false,
  ],
  ["cropped negated adoption", adoptionPending, "adopted", "adopted", "", "failed", false],
  ["full negated adoption", adoptionPending, "not yet been adopted", "adopted", "", "failed", false],
  ["pending adoption", "The reporting rule has yet to be adopted.", "adopted", "adopted", "", "failed", false],
  [
    "recommended adoption",
    "The proposed reporting rule should be adopted next year.",
    "adopted",
    "adopted",
    "",
    "failed",
    false,
  ],
  ["adoption with a separate pending effective date", adoptedRule, "adopted", "adopted", "", "ok", false],
  ["adoption asserted as legal effect", adoptedRule, "adopted", "in-force", "", "failed", false],
  ["cropped negated legal effect", adoptedRule, "in force", "in-force", "", "failed", false],
  [
    "future legal effect",
    "The reporting rule will be in force next year.",
    "in force",
    "in-force",
    "",
    "failed",
    false,
  ],
  [
    "expected legal effect",
    "The reporting rule is expected to be in force next year.",
    "in force",
    "in-force",
    "",
    "failed",
    false,
  ],
  ["expired legal effect", "The reporting rule is no longer in force.", "in force", "in-force", "", "failed", false],
  ["established legal effect", "The reporting rule is now in force.", "in force", "in-force", "", "ok", false],
  [
    "announced future effectiveness",
    announcedEffect,
    announcedEffect,
    "confirmed",
    "",
    "ok",
    false,
    {
      role: "confirmed-effective-date",
      qualifiers: futureEndpoint,
    },
  ],
  [
    "announced future effectiveness as already in force",
    announcedEffect,
    announcedEffect,
    "in-force",
    "",
    "failed",
    false,
    {
      role: "confirmed-effective-date",
      qualifiers: futureEndpoint,
    },
  ],
  [
    "proposed effectiveness",
    proposedEffect,
    proposedEffect,
    "proposed",
    "",
    "ok",
    false,
    {
      role: "proposed-effective-date",
      qualifiers: futureEndpoint,
    },
  ],
  [
    "proposed effectiveness labeled confirmed",
    proposedEffect,
    proposedEffect,
    "confirmed",
    "",
    "failed",
    false,
    {
      role: "rule-effective-date",
      qualifiers: futureEndpoint,
    },
  ],
  [
    "a proposed rule with definite-sounding future effectiveness",
    "The proposed reporting rule will take effect on 2027-02-19.",
    "will take effect on 2027-02-19",
    "confirmed",
    "",
    "failed",
    false,
    {
      role: "confirmed-effective-date",
      qualifiers: futureEndpoint,
    },
  ],
  [
    "the wrong endpoint as the effective date",
    "The board met on 2026-11-22. " + announcedEffect,
    announcedEffect,
    "confirmed",
    "",
    "failed",
    false,
    {
      role: "confirmed-effective-date",
      supporting: [{ quote: "The board met on 2026-11-22. " }],
      qualifiers: [{ key: "endpoint", value: "2026-11-22" }],
    },
  ],
  [
    "a date from adjacent authorized parts",
    datedRainfall,
    "80 mm",
    "measured",
    "80 mm",
    "ok",
    false,
    {
      splitAt: "11-02",
      date: [{ quote: "11-02" }, { quote: "2026-" }],
    },
  ],
  [
    "a day with an abbreviated archive month",
    "Gauges measured 80 mm on 22 Nov 2026.",
    "80 mm",
    "measured",
    "80 mm",
    "ok",
    false,
    { date: [{ quote: "22 Nov 2026" }], dateValue: "2026-11-22" },
  ],
  [
    "a dotted publication day",
    "Published Nov. 22, 2026. Gauges measured 80 mm.",
    "80 mm",
    "measured",
    "80 mm",
    "ok",
    false,
    { date: [{ quote: "Nov. 22, 2026" }], dateValue: "2026-11-22", dateRole: "published" },
  ],
  [
    "a dotted date shortened to its year",
    "Published Nov. 22, 2025. Gauges measured 80 mm.",
    "80 mm",
    "measured",
    "80 mm",
    "failed",
    false,
    {
      date: [{ quote: "2025" }],
      dateValue: "2025",
      dateRole: "published",
      datePrecision: "year",
      reason: "invalid_as_of",
    },
  ],
  [
    "a cropped day with an observed label",
    "Observed on 2026-11-22: gauges measured 80 mm.",
    "80 mm",
    "measured",
    "80 mm",
    "ok",
    false,
    { date: [{ quote: "2026-11-22" }], dateValue: "2026-11-22", dateRole: "observed" },
  ],
  [
    "an ISO day prefix reported as a month",
    "2026-11-02. 降雨🌧为4毫米（rainfall 4 mm）",
    "rainfall 4 mm",
    "observed",
    "4 mm",
    "failed",
    false,
    {
      date: [{ quote: "2026-11" }],
      dateValue: "2026-11",
      datePrecision: "month",
      reason: "invalid_as_of",
    },
  ],
  [
    "an ISO day prefix reported as a year",
    "Published 2025-11-02. Gauges measured 80 mm.",
    "80 mm",
    "measured",
    "80 mm",
    "failed",
    false,
    {
      date: [{ quote: "2025" }],
      dateValue: "2025",
      datePrecision: "year",
      dateRole: "published",
      reason: "invalid_as_of",
    },
  ],
  [
    "an ISO month prefix reported as a year",
    "Published 2025-11. Gauges measured 80 mm.",
    "80 mm",
    "measured",
    "80 mm",
    "failed",
    false,
    {
      date: [{ quote: "2025" }],
      dateValue: "2025",
      datePrecision: "year",
      dateRole: "published",
      reason: "invalid_as_of",
    },
  ],
  [
    "a month-first English date reported as a year",
    "Published November 22, 2025. Gauges measured 80 mm.",
    "80 mm",
    "measured",
    "80 mm",
    "failed",
    false,
    {
      date: [{ quote: "2025" }],
      dateValue: "2025",
      datePrecision: "year",
      dateRole: "published",
      reason: "invalid_as_of",
    },
  ],
  [
    "a Chinese day prefix reported as a year",
    "2025年11月22日. Gauges measured 80 mm.",
    "80 mm",
    "measured",
    "80 mm",
    "failed",
    false,
    {
      date: [{ quote: "2025" }],
      dateValue: "2025",
      datePrecision: "year",
      reason: "invalid_as_of",
    },
  ],
  [
    "a complete ISO month",
    "Observed on 2026-11. Gauges measured 80 mm.",
    "80 mm",
    "measured",
    "80 mm",
    "ok",
    false,
    { date: [{ quote: "2026-11" }], dateValue: "2026-11", datePrecision: "month" },
  ],
  [
    "a complete ISO year",
    "Published 2025. Gauges measured 80 mm.",
    "80 mm",
    "measured",
    "80 mm",
    "ok",
    false,
    {
      date: [{ quote: "2025" }],
      dateValue: "2025",
      datePrecision: "year",
      dateRole: "published",
    },
  ],
  [
    "a spelled month clipped from a day",
    "Published 22 November 2026. Gauges measured 80 mm.",
    "80 mm",
    "measured",
    "80 mm",
    "failed",
    false,
    {
      date: [{ quote: "November 2026" }],
      dateValue: "2026-11",
      datePrecision: "month",
      dateRole: "published",
      reason: "invalid_as_of",
    },
  ],
  [
    "a complete spelled month",
    "Published November 2026. Gauges measured 80 mm.",
    "80 mm",
    "measured",
    "80 mm",
    "ok",
    false,
    {
      date: [{ quote: "November 2026" }],
      dateValue: "2026-11",
      datePrecision: "month",
      dateRole: "published",
    },
  ],
  [
    "a cropped observed day mislabeled published",
    "Observed on 2026-11-22: gauges measured 80 mm.",
    "80 mm",
    "measured",
    "80 mm",
    "failed",
    false,
    {
      date: [{ quote: "2026-11-22" }],
      dateValue: "2026-11-22",
      dateRole: "published",
      reason: "invalid_as_of",
    },
  ],
  [
    "a cropped effective day with affirmative wording",
    activeEffect,
    activeEffect,
    "confirmed",
    "",
    "ok",
    false,
    {
      role: "confirmed-effective-date",
      date: [{ quote: "2026-11-22" }],
      dateValue: "2026-11-22",
      dateRole: "effective",
    },
  ],
  [
    "a cropped published day followed by a pending effective date",
    "Published 2026-11-22 (effective date unknown).",
    "Published 2026-11-22",
    "unknown",
    "",
    "failed",
    false,
    {
      date: [{ quote: "2026-11-22" }],
      dateValue: "2026-11-22",
      dateRole: "effective",
      reason: "invalid_as_of",
    },
  ],
  [
    "a neutral day from the source",
    "2026-11-22. Gauges measured 80 mm.",
    "80 mm",
    "measured",
    "80 mm",
    "ok",
    false,
    {
      date: [{ quote: "2026-11-22" }],
      dateValue: "2026-11-22",
      dateRole: "source",
    },
  ],
  [
    "a date assembled across a gap",
    datedRainfall.replace("2026-11", "2026-X11"),
    "80 mm",
    "measured",
    "80 mm",
    "failed",
    false,
    { date: [{ quote: "2026-" }, { quote: "11-02" }], reason: "invalid_as_of" },
  ],
  [
    "a date assembled across fields",
    datedRainfall.replace("11-02.", ""),
    "80 mm",
    "measured",
    "80 mm",
    "failed",
    false,
    {
      title: "11-02",
      date: [{ quote: "2026-" }, { quote: "11-02", field: "title" }],
      reason: "invalid_as_of",
    },
  ],
  [
    "a qualifier from adjacent authorized parts",
    "Gauges measured 80 mm near North Coast.",
    "Gauges measured 80 mm near North",
    "measured",
    "80 mm",
    "ok",
    false,
    {
      splitAt: " Coast",
      supporting: [{ quote: " Coast" }],
      qualifiers: [{ key: "geography", value: "North Coast" }],
    },
  ],
  [
    "a qualifier assembled across a gap",
    "Gauges measured 80 mm near North far from Coast.",
    "Gauges measured 80 mm near North",
    "measured",
    "80 mm",
    "failed",
    false,
    {
      supporting: [{ quote: " Coast" }],
      qualifiers: [{ key: "geography", value: "North Coast" }],
      reason: "unverified_qualifier",
    },
  ],
  [
    "an amount from adjacent authorized parts",
    rainfall,
    "80",
    "measured",
    "80 mm",
    "ok",
    false,
    {
      splitAt: " mm",
      supporting: [{ quote: " mm" }],
    },
  ],
  [
    "the numeric boundary for a grouped denominator prefix",
    groupedDenominator,
    groupedDenominator,
    "observed",
    "4",
    "failed",
    false,
    { qualifiers: [{ key: "denominator", value: "1" }], reason: "unverified_denominator" },
  ],
  [
    "the numeric boundary for a complete grouped denominator",
    groupedDenominator,
    groupedDenominator,
    "observed",
    "4",
    "ok",
    false,
    { qualifiers: [{ key: "denominator", value: "1,000 properties" }] },
  ],
  [
    "the numeric boundary for a cropped denominator prefix",
    groupedDenominator,
    "per 1",
    "unknown",
    "",
    "failed",
    false,
    { qualifiers: [{ key: "denominator", value: "1" }], reason: "unverified_denominator" },
  ],
  [
    "the numeric boundary for a decimal denominator prefix",
    decimalDenominator,
    decimalDenominator,
    "observed",
    "4",
    "failed",
    false,
    { qualifiers: [{ key: "denominator", value: "1" }], reason: "unverified_denominator" },
  ],
  [
    "the numeric boundary for a complete decimal denominator",
    decimalDenominator,
    decimalDenominator,
    "observed",
    "4",
    "ok",
    false,
    { qualifiers: [{ key: "denominator", value: "1.25 hectares" }] },
  ],
  [
    "the numeric boundary for a denominator before a clause comma",
    "The denominator is 1, and the camera was reset.",
    "The denominator is 1,",
    "unknown",
    "",
    "ok",
    false,
    { qualifiers: [{ key: "denominator", value: "1" }] },
  ],
  [
    "a denominator from a neighboring metric statement",
    "Port A gauges observed 4 mm of rainfall. Port B recorded 7 storm claims per 100 properties.",
    "gauges observed 4 mm of rainfall",
    "observed",
    "4 mm",
    "failed",
    false,
    {
      supporting: [{ quote: "7 storm claims per 100 properties" }],
      qualifiers: [{ key: "denominator", value: "100 properties" }],
      reason: "unverified_denominator",
    },
  ],
  [
    "a denominator from a separately reported measurement in one sentence",
    "Port A gauges observed 4 mm of rainfall while Port B recorded 7 storm claims per 100 properties.",
    "gauges observed 4 mm of rainfall",
    "observed",
    "4 mm",
    "failed",
    false,
    {
      supporting: [{ quote: "7 storm claims per 100 properties" }],
      qualifiers: [{ key: "denominator", value: "100 properties" }],
      reason: "unverified_denominator",
    },
  ],
  [
    "a denominator attached to the primary measurement",
    "Port A gauges observed 4 mm of rainfall per gauge-day while Port B recorded 7 storm claims per 100 properties.",
    "gauges observed 4 mm of rainfall per gauge-day",
    "observed",
    "4 mm",
    "ok",
    false,
    {
      qualifiers: [{ key: "denominator", value: "gauge-day" }],
    },
  ],
  [
    "a denominator across adjacent authorized parts of the same measurement",
    "Port A gauges observed 4 mm of rainfall per gauge-day. Port B recorded 7 storm claims.",
    "gauges observed 4 mm of rainfall",
    "observed",
    "4 mm",
    "ok",
    false,
    {
      splitAt: " per gauge-day",
      supporting: [{ quote: " per gauge-day" }],
      qualifiers: [{ key: "denominator", value: "gauge-day" }],
    },
  ],
  [
    "a denominator in a cited method tied to the primary unit",
    "The scenario estimates 4 FTE. Each FTE is lost hours divided by a standard year of 2,000 hours.",
    "The scenario estimates 4 FTE",
    "estimated",
    "",
    "ok",
    false,
    {
      supporting: [{ quote: "Each FTE is lost hours divided by a standard year of 2,000 hours" }],
      qualifiers: [
        { key: "units", value: "FTE" },
        { key: "denominator", value: "2,000 hours" },
      ],
    },
  ],
  [
    "the numeric boundary for a grouped projected value prefix",
    groupedProjection,
    groupedProjection,
    "projected",
    "1",
    "failed",
    false,
    { reason: "unverified_qualifier" },
  ],
  [
    "the numeric boundary for a complete grouped projected value",
    groupedProjection,
    groupedProjection,
    "projected",
    "1,000 properties",
    "ok",
    false,
  ],
  [
    "the numeric boundary for a cropped projected value prefix",
    groupedProjection,
    "projected 1",
    "projected",
    "1",
    "failed",
    false,
    { reason: "unverified_qualifier" },
  ],
  [
    "the numeric boundary for a decimal projected amount prefix",
    decimalProjection,
    decimalProjection,
    "projected",
    "",
    "failed",
    false,
    { qualifiers: [{ key: "amount", value: "1" }], reason: "unverified_qualifier" },
  ],
  [
    "the numeric boundary for an amount before a sentence period",
    "The model projected 1. It promised a full report.",
    "The model projected 1.",
    "projected",
    "",
    "ok",
    false,
    { qualifiers: [{ key: "amount", value: "1" }] },
  ],
  [
    "a lost ASCII minus sign",
    signedChange,
    signedChange,
    "observed",
    "5%",
    "failed",
    false,
    { reason: "unverified_qualifier" },
  ],
  ["a complete ASCII signed value", signedChange, signedChange, "observed", "-5%", "ok", false],
  [
    "a cropped Unicode minus sign",
    unicodeSignedChange,
    "5%",
    "observed",
    "5%",
    "failed",
    false,
    {
      reason: "unverified_qualifier",
    },
  ],
  ["a complete Unicode signed value", unicodeSignedChange, unicodeSignedChange, "observed", "−5%", "ok", false],
  [
    "a lost plus sign",
    "Exposure rose by +5%.",
    "5%",
    "observed",
    "5%",
    "failed",
    false,
    { reason: "unverified_qualifier" },
  ],
  ["a complete value with a plus sign", "Exposure rose by +5%.", "+5%", "observed", "+5%", "ok", false],
  [
    "a lost leading decimal point",
    leadingDecimalChange,
    leadingDecimalChange,
    "observed",
    "5%",
    "failed",
    false,
    {
      reason: "unverified_qualifier",
    },
  ],
  [
    "a complete value with a leading decimal point",
    leadingDecimalChange,
    leadingDecimalChange,
    "observed",
    ".5%",
    "ok",
    false,
  ],
  [
    "a complete hyphenated range",
    "The model projected a change from 5-10%.",
    "5-10%",
    "projected",
    "5-10%",
    "ok",
    false,
  ],
  [
    "a numeric qualifier with a cropped metric decimal",
    bilingualExposure,
    bilingualExposure,
    "projected",
    "",
    "failed",
    false,
    {
      qualifiers: [{ key: "metric", value: "23" }],
      reason: "unverified_qualifier",
    },
  ],
  [
    "a numeric qualifier with the complete metric decimal",
    bilingualExposure,
    bilingualExposure,
    "projected",
    "",
    "ok",
    false,
    {
      qualifiers: [{ key: "metric", value: "23.7 million people" }],
    },
  ],
  [
    "a numeric qualifier with a truncated scenario code",
    scenarioExposure,
    scenarioExposure,
    "projected",
    "",
    "failed",
    false,
    {
      qualifiers: [{ key: "scenario", value: "RCP4" }],
      reason: "unverified_qualifier",
    },
  ],
  [
    "a numeric qualifier with the complete scenario code",
    scenarioExposure,
    scenarioExposure,
    "projected",
    "",
    "ok",
    false,
    {
      qualifiers: [{ key: "scenario", value: "RCP4.5" }],
    },
  ],
  [
    "a denominator question from split metric wording",
    "Gauges measured 80 mm at port.",
    "80",
    "measured",
    "80 mm",
    "ok",
    false,
    { splitAt: " mm", supporting: [{ quote: " mm at port." }], denominatorQuestion: { quote: "mm at port" } },
  ],
  [
    "a denominator question on adjacent date wording",
    "2026-11-02 Gauges measured 80 mm at port.",
    " Gauges measured 80 mm at port.",
    "measured",
    "80 mm",
    "failed",
    false,
    {
      date: [{ quote: "2026-11-02" }],
      supporting: [{ quote: "2026-11-02" }],
      denominatorQuestion: { quote: "2026-11-02" },
      reason: "missing_denominator_question",
    },
  ],
  [
    "a denominator question from the following unrelated sentence",
    "Gauges measured 80 mm at the port. The board approved a separate reporting rule.",
    "Gauges measured 80 mm at the port.",
    "measured",
    "80 mm",
    "failed",
    false,
    {
      supporting: [{ quote: " The board approved a separate reporting rule." }],
      denominatorQuestion: { quote: "The board approved a separate reporting rule." },
      reason: "missing_denominator_question",
    },
  ],
];

for (const [label, original, quote, status, amount, expected, split, options = {}] of statusControls) {
  test("binds cited status for " + label, async (t) => {
    const { root, request } = await fixture(t);
    const sources: Source[] = await rows(join(fixtures, request.sources.path));
    const source = sources.find(({ nativeKey }) => nativeKey.endsWith("/g-measurement"));
    assert.ok(source);
    const baseline = await readJson(join(fixtures, request.provider.replay.path));
    const [originalBatch] = plan(source, request).batches;
    const response = baseline[originalBatch.id].response;
    source.fields.text.text = original;
    if (options.title) source.fields.title = { text: options.title, access: "public" };
    const { digest: _, ...unsigned } = source;
    source.digest = contentDigest(unsigned);
    const pin = async (name: string, bytes: string) => {
      const path = join(root, name);
      await writeFile(path, bytes);
      return { path, sha256: sha256(bytes) };
    };
    request.sources = await pin("sources.jsonl", sources.map(canonical).join(""));
    const { contentDigest: _old, ...reconciliation } = await readJson(join(fixtures, request.reconciliation.path));
    reconciliation.outputs["sources.jsonl"] = request.sources.sha256;
    request.reconciliation = await pin(
      "reconciliation.json",
      canonical({ ...reconciliation, contentDigest: contentDigest(reconciliation) }),
    );
    const splitAt = split ? quote : options.splitAt;
    if (splitAt) request.limits.maxPartBytes = Buffer.byteLength(original.slice(0, original.indexOf(splitAt)));
    const [batch, other] = plan(source, request).batches;
    assert.equal(other, undefined);
    const cite = ({ quote, field = "text" }: EvidenceFragment) => {
      const wording = source.fields[field].text;
      const char = wording.indexOf(quote);
      assert.notEqual(char, -1);
      const start = Buffer.byteLength(wording.slice(0, char));
      const end = start + Buffer.byteLength(quote);
      const part = batch.parts.find((part) => part.field === field && part.start <= start && end <= part.end);
      assert.ok(part);
      if (split) assert.equal(part.start, start);
      return { partId: part.id, start, end, quote };
    };
    const date = options.date?.map(cite);
    const dateValue = options.dateValue ?? "2026-11-02";
    const dateRole = options.dateRole ?? "observed";
    const datePrecision = options.datePrecision ?? "day";
    const question = options.denominatorQuestion && {
      missing: "denominator",
      prompt: "What is the denominator for the cited measurement?",
      priorityReason: "The denominator is needed to compare this value.",
      candidateSourceIds: [],
      targetFactIndices: [0],
      evidence: [cite(options.denominatorQuestion)],
    };
    response.content[0].text = JSON.stringify({
      reads: batch.parts.map(({ id, text }) => ({ partId: id, tail: Array.from(text).slice(-16).join("") })),
      facts: [
        {
          kind: question || options.qualifiers?.some(({ key }) => key === "denominator") ? "metric" : "claim",
          role: options.role ?? (amount ? "reported-quantity" : "rule-status"),
          status,
          asOf: date
            ? { role: dateRole, precision: datePrecision, value: dateValue, evidence: date }
            : { role: "source", precision: "unknown", value: "", evidence: [] },
          details: [
            ...(options.qualifiers ?? []),
            ...(amount ? [{ key: "value", value: amount }] : []),
            ...(question ? [{ key: "denominator", value: "unknown" }] : []),
          ],
          evidence: [{ quote }, ...(options.supporting ?? [])].map(cite),
        },
      ],
      questions: question ? [question] : [],
      emptyReason: "",
    });
    const schema = await readFile(join(fixtures, request.schema.path), "utf8");
    const providerRequest = modelRequest(batch, source, request, schema);
    const probe = await invokeClaude(providerRequest, {
      mode: "replay",
      replay: { requestDigest: "0".repeat(64), response },
      metering: request.provider.metering,
    });
    assert.equal(probe.status, "replay_mismatch");
    assert.ok(probe.receipt);
    request.provider.replay = await pin(
      "replay.json",
      canonical({
        [batch.id]: { requestDigest: probe.receipt.requestDigest, response },
      }),
    );
    request.sourceIds = [source.id];
    const out = join(root, "result");
    const result = await extract(request, out, fixtures);
    assert.equal(result.status, expected);
    const claims = await rows(join(out, "claims.jsonl"));
    if (expected === "ok") {
      assert.equal(claims.length, 1);
      assert.equal(claims[0].text, quote);
      const ext = claims[0].extensions["org.ake.extract"];
      assert.equal(ext.status, status);
      if (options.role) assert.equal(ext.role, options.role);
      if (amount) assert.equal(ext.details.value, amount);
      for (const { key, value } of options.qualifiers ?? []) assert.equal(ext.details[key], value);
      if (question) {
        const [open] = await rows(join(out, "open-questions.jsonl"));
        assert.equal(ext.details.denominator, "unknown");
        assert.equal(open.status, "open");
        assert.ok(!claims[0].evidenceIds.includes(open.evidenceIds[0]));
      }
      if (date) {
        assert.deepEqual(claims[0].date, {
          status: "known",
          role: dateRole,
          precision: datePrecision,
          value: dateValue,
        });
        const spans = (await rows(join(out, "evidence.jsonl"))).filter(({ id }) => ext.asOfEvidenceIds.includes(id));
        assert.deepEqual(
          spans.map(({ start, end }) => [start, end]).sort(),
          date.map(({ start, end }) => [start, end]).sort(),
        );
      } else {
        assert.deepEqual(claims[0].date, { status: "unknown", role: "source" });
        assert.deepEqual(ext.asOfEvidenceIds, []);
      }
    } else {
      assert.equal(claims.length, 0);
      const [receipt] = await rows(join(out, "read-receipts.jsonl"));
      assert.equal(receipt.reason, options.reason ?? "unverified_status");
      assert.equal(receipt.covered, true);
    }
  });
}

test("keeps distinct verified milestones from the same source span", async (t) => {
  const { root, request } = await fixture(t);
  const [source] = (await rows(join(fixtures, request.sources.path))).filter(({ nativeKey }) =>
    nativeKey.endsWith("/h-milestones"),
  );
  const out = join(root, "milestones");
  const result = await extract({ ...request, sourceIds: [source.id] }, out, fixtures);
  assert.equal(result.status, "ok");
  const claims = await rows(join(out, "claims.jsonl"));
  assert.equal(new Set(claims.map(({ id }) => id)).size, 2);
  const milestones = Object.fromEntries(
    claims.map(({ date, extensions }) => [extensions["org.ake.extract"].status, date.value]),
  );
  assert.deepEqual(milestones, { confirmed: "2026-11-22", proposed: "2026-11-12" });
});

test("the bilingual measurement value cannot substitute for its missing denominator", async (t) => {
  const { root, request } = await fixture(t);
  const model: typeof invokeClaude = async (...args) => {
    const result = await invokeClaude(...args);
    if (result.status === "ok" && result.output.kind === "extract") {
      const output = result.output.value as {
        facts: { details: { key: string; value: string }[] }[];
        questions: unknown[];
      };
      const denominator = output.facts.flatMap(({ details }) => details).find(({ value }) => value === "unknown");
      if (denominator) {
        denominator.value = "4";
        output.questions = [];
      }
    }
    return result;
  };
  const out = join(root, "invalid-denominator");
  const result = await extract(request, out, fixtures, model);
  assert.equal(result.status, "failed");
  const rejected = (await rows(join(out, "coverage.jsonl"))).find(({ nativeKey }) =>
    nativeKey.endsWith("/c-bilingual"),
  );
  assert.equal(rejected.reason, "unverified_denominator");
  assert.ok(
    (await rows(join(out, "claims.jsonl"))).every(
      (row) => row.extensions["org.ake.extract"].sourceId !== rejected.sourceId,
    ),
  );
});

for (const [label, quote, field, blank, expected] of [
  ["contained citation", "rainfall 4 mm", "text", "", "complete"],
  ["partially overlapping citation", "02. 降雨", "text", "", "complete"],
  ["touching citation", "2026-11-02. ", "text", "", "missing_denominator_question"],
  ["disjoint citation", "2026-11-02", "text", "", "missing_denominator_question"],
  ["disjoint date repeated as fact support", "2026-11-02", "text", "", "missing_denominator_question"],
  ["citation from another field", "尾🌧 trace 尾🌧", "zzPadding", "", "missing_denominator_question"],
  ["blank prompt", "", "text", "prompt", "invalid_question"],
  ["blank priority reason", "", "text", "priorityReason", "invalid_question"],
] as const) {
  test("validates a required denominator question with a " + label, async (t) => {
    const { root, request } = await fixture(t);
    const sources: Source[] = await rows(join(fixtures, request.sources.path));
    const source = sources.find(({ nativeKey }) => nativeKey.endsWith("/c-bilingual"));
    assert.ok(source);
    const [batch] = plan(source, request).batches;
    const replay = await readJson(join(fixtures, request.provider.replay.path));
    const block = replay[batch.id].response.content[0];
    const proposal = JSON.parse(block.text);
    const [question] = proposal.questions;
    const [metric] = proposal.facts;
    if (label === "disjoint date repeated as fact support") metric.evidence.push(...metric.asOf.evidence);
    const prompt = "  " + question.prompt + "  ";
    const priorityReason = "  " + question.priorityReason + "  ";
    question.prompt = prompt;
    question.priorityReason = priorityReason;
    if (blank) question[blank] = " \t ";
    if (quote) {
      const part = batch.parts.find((part) => part.field === field && part.text.includes(quote));
      assert.ok(part);
      const start = part.start + Buffer.byteLength(part.text.slice(0, part.text.indexOf(quote)));
      question.evidence = [{ partId: part.id, start, end: start + Buffer.byteLength(quote), quote }];
    }
    block.text = JSON.stringify(proposal);
    const bytes = canonical(replay);
    const path = join(root, "replay.json");
    await writeFile(path, bytes);
    request.provider.replay = { path, sha256: sha256(bytes) };
    const out = join(root, "result");
    const result = await extract(request, out, fixtures);
    const [terminal] = (await rows(join(out, "coverage.jsonl"))).filter(({ sourceId }) => sourceId === source.id);
    if (expected === "complete") {
      assert.equal(result.status, "ok");
      assert.equal(terminal.status, "complete");
      const claims = await rows(join(out, "claims.jsonl"));
      const claim = claims.find(({ extensions }) => extensions["org.ake.extract"].sourceId === source.id);
      assert.equal(claim.extensions["org.ake.extract"].details.denominator, "unknown");
      const questions = await rows(join(out, "open-questions.jsonl"));
      const proposed = questions.find(({ extensions }) => extensions["org.ake.extract"].sourceId === source.id);
      assert.equal(proposed.prompt, prompt);
      assert.equal(proposed.extensions["org.ake.extract"].priorityReason, priorityReason);
      const spans = await rows(join(out, "evidence.jsonl"));
      const metricSpan = spans.find(({ id }) => id === claim.extensions["org.ake.extract"].primaryEvidenceId);
      const questionSpan = spans.find(({ id }) => id === proposed.evidenceIds[0]);
      assert.notEqual(questionSpan.id, metricSpan.id);
      assert.deepEqual([metricSpan.start, metricSpan.end], [metric.evidence[0].start, metric.evidence[0].end]);
      assert.deepEqual([questionSpan.start, questionSpan.end], [question.evidence[0].start, question.evidence[0].end]);
    } else {
      assert.equal(result.status, "failed");
      assert.equal(terminal.status, "rejected");
      assert.equal(terminal.reason, expected);
      const questions = await rows(join(out, "open-questions.jsonl"));
      assert.ok(questions.every(({ extensions }) => extensions["org.ake.extract"].sourceId !== source.id));
    }
  });
}

test("candidate links use approved candidates and retain the locator of a linkless profile", async (t) => {
  const { root, request } = await fixture(t);
  const [asking, answer, profile] = (await rows(join(fixtures, request.sources.path))).filter(({ nativeKey }) =>
    /(?:bilingual|method|empty)$/u.test(nativeKey),
  );
  const out = join(root, "candidate-links");
  await extract(request, out, fixtures);
  const question = (await rows(join(out, "open-questions.jsonl"))).find(({ prompt }) => prompt.includes("4 mm"));
  const candidate = question.extensions["org.ake.extract"];
  assert.equal(candidate.sourceId, asking.id);
  assert.equal(candidate.sourceDigest, asking.digest);
  assert.deepEqual(candidate.candidateLinks, ["https://example.test/methods"]);
  assert.deepEqual(candidate.candidateSourceIds, [answer.id, profile.id].sort());
  const linkless = candidate.candidateLocators.find(({ sourceId }: { sourceId: string }) => sourceId === profile.id);
  assert.equal(linkless.locator.input.pointer, "/0");
  const state = (await rows(join(out, "coverage.jsonl"))).find(({ sourceId }) => sourceId === profile.id);
  assert.equal(state.status, "empty");
  assert.deepEqual(state.records, []);
});

test("duplicate questions merge approved candidates independently of display text and replay order", async (t) => {
  const { root, request } = await fixture(t);
  const sources: Source[] = await rows(join(fixtures, request.sources.path));
  const source = sources.find(({ nativeKey }) => nativeKey.endsWith("/c-bilingual"));
  assert.ok(source);
  const [batch] = plan(source, request).batches;
  const replay = await readJson(join(fixtures, request.provider.replay.path));
  const block = replay[batch.id].response.content[0];
  const original = JSON.parse(block.text);
  const [question] = original.questions;
  const candidates = question.candidateSourceIds as string[];
  assert.equal(candidates.length, 2);
  const duplicates = candidates.map((candidate, index) => ({
    ...question,
    candidateSourceIds: [candidate],
    ...(index === 0 ? { prompt: " " + question.prompt, priorityReason: " Verify the comparison." } : {}),
  }));
  const out = await Promise.all(
    [original.questions, duplicates, [...duplicates].reverse()].map(async (questions, index) => {
      const envelope = structuredClone(replay);
      envelope[batch.id].response.content[0].text = JSON.stringify({ ...original, questions });
      const bytes = canonical(envelope);
      const path = join(root, "question-replay-" + index + ".json");
      await writeFile(path, bytes);
      const target = join(root, "question-result-" + index);
      const result = await extract(
        { ...request, provider: { ...request.provider, replay: { path, sha256: sha256(bytes) } } },
        target,
        fixtures,
      );
      assert.equal(result.status, "ok");
      return (await rows(join(target, "open-questions.jsonl"))).filter(
        (row) => row.extensions["org.ake.extract"].sourceId === source.id,
      );
    }),
  );
  const [[originalQuestion], merged, reverse] = out;
  assert.deepEqual(merged, reverse);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, originalQuestion.id);
  assert.deepEqual(merged[0].evidenceIds, originalQuestion.evidenceIds);
  for (const key of ["candidateSourceIds", "candidateLocators", "candidateLinks", "targetClaimIds"]) {
    assert.deepEqual(merged[0].extensions["org.ake.extract"][key], originalQuestion.extensions["org.ake.extract"][key]);
  }
});

test("keeps separate targets for two missing denominators that share one citation", async (t) => {
  const { root, request } = await fixture(t);
  const [source] = (await rows(join(fixtures, request.sources.path))).filter(({ nativeKey }) =>
    nativeKey.endsWith("/i-ports"),
  );
  const out = join(root, "ports");
  const result = await extract({ ...request, sourceIds: [source.id] }, out, fixtures);
  assert.equal(result.status, "ok");
  const questions = await rows(join(out, "open-questions.jsonl"));
  assert.equal(new Set(questions.map(({ id }) => id)).size, 2);
  assert.ok(questions.some(({ prompt }) => prompt.includes("Port A")));
  assert.ok(questions.some(({ prompt }) => prompt.includes("Port B")));
  assert.deepEqual(questions[0].evidenceIds, questions[1].evidenceIds);
});

for (const [label, targets, reason] of [
  ["Port A alone", [[0], null], "missing_denominator_question"],
  ["Port B alone", [null, [1]], "missing_denominator_question"],
  ["two distinct questions", [[0], [1]], ""],
  ["identical wording for different targets", [[0], [1]], ""],
  ["one explicit shared question", [[1, 0], null], ""],
  ["duplicate facts bound by one stable claim ID", [[3], [1]], ""],
  ["no local targets", [[], []], "missing_denominator_question"],
  ["a missing references field", [undefined, [1]], "invalid_question"],
  ["a malformed index", [["0"], [1]], "invalid_question"],
  ["an out-of-range index", [[3], [1]], "invalid_question"],
  ["a nonmetric index", [[2], [1]], "invalid_question"],
] as const) {
  test("binds each unknown metric to an explicit denominator question with " + label, async (t) => {
    const { root, request } = await fixture(t);
    const sources: Source[] = await rows(join(fixtures, request.sources.path));
    const source = sources.find(({ nativeKey }) => nativeKey.endsWith("/i-ports"));
    assert.ok(source);
    const model: typeof invokeClaude = async (...args) => {
      const result = await invokeClaude(...args);
      if (result.status !== "ok" || result.output.kind !== "extract") return result;
      const output = result.output.value as {
        facts: unknown[];
        questions: { prompt: string; evidence: unknown[]; targetFactIndices?: unknown[] }[];
      };
      const evidence = output.questions[0].evidence;
      const asOf = { role: "source", precision: "unknown", value: "", evidence: [] };
      output.facts = ["Port A", "Port B"].map((place, index) => ({
        kind: "metric",
        role: "exposure-change",
        status: "observed",
        evidence,
        asOf,
        details: [
          { key: "geography", value: place },
          { key: "value", value: index ? "8%" : "5%" },
          { key: "denominator", value: "unknown" },
        ],
      }));
      output.facts.push({ kind: "claim", role: "context", status: "unknown", evidence, asOf, details: [] });
      if (label === "duplicate facts bound by one stable claim ID") output.facts.push(output.facts[0]);
      output.questions = output.questions.flatMap((question, index) => {
        const refs = targets[index];
        if (refs === null) return [];
        if (refs === undefined) delete question.targetFactIndices;
        else question.targetFactIndices = [...refs];
        if (refs?.length === 2) question.prompt = "What common exposure denominator applies to Port A and Port B?";
        if (label === "identical wording for different targets") question.prompt = "What is the exposure denominator?";
        return [question];
      });
      return result;
    };
    const out = join(root, "ports");
    const result = await extract({ ...request, sourceIds: [source.id] }, out, fixtures, model);
    const [terminal] = await rows(join(out, "coverage.jsonl")).then((items) =>
      items.filter(({ sourceId }) => sourceId === source.id),
    );
    const claims = await rows(join(out, "claims.jsonl"));
    const questions = await rows(join(out, "open-questions.jsonl"));
    if (reason) {
      assert.equal(result.status, "failed");
      assert.equal(terminal.reason, reason);
      assert.equal(claims.length, 0);
      assert.equal(questions.length, 0);
    } else {
      assert.equal(result.status, "ok");
      assert.equal(terminal.status, "complete");
      const metric = (place: string) =>
        claims.find(({ extensions }) => extensions["org.ake.extract"].details.geography === place);
      const ids = [metric("Port A").id, metric("Port B").id];
      assert.equal(claims.length, 3);
      assert.equal(questions.length, targets.filter((item) => item !== null).length);
      assert.equal(new Set(questions.map(({ id }) => id)).size, questions.length);
      const links = questions.map(({ extensions }) => canonical(extensions["org.ake.extract"].targetClaimIds)).sort();
      const expected = targets
        .filter((refs) => refs !== null && refs !== undefined)
        .map((refs) => canonical(refs.map((index) => ids[index === 1 ? 1 : 0]).sort()))
        .sort();
      assert.deepEqual(links, expected);
    }
  });
}
