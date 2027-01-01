import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { canonical, contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import {
  breakEven,
  checkSuites,
  compare,
  draftCase,
  dryRun,
  runPilot,
  sealForReview,
  trialPlan,
} from "../src/index.ts";
import type {
  Comparison,
  Conditions,
  DraftRequest,
  IsolationReview,
  Pin,
  Pricing,
  ReleaseTrial,
  Review,
  SuiteRequest,
  Trial,
} from "../src/index.ts";

const fixtures = fileURLToPath(new URL("../fixtures/", import.meta.url));
const moduleDirectory = fileURLToPath(new URL("../", import.meta.url));
const read = async (file: string) => JSON.parse(await readFile(join(fixtures, file), "utf8"));
const save = async (directory: string, file: string, value: unknown): Promise<Pin> => {
  const path = join(directory, file);
  const contents = canonical(value);
  await writeFile(path, contents);
  return { path, sha256: sha256(contents) };
};
const environment = { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir() };
const cli = (verb: string, request: string, path: string) =>
  spawnSync(process.execPath, ["src/cli.ts", verb, "--request", request, "--out", path], {
    cwd: moduleDirectory,
    encoding: "utf8",
    env: environment,
    windowsHide: true,
  });

const conditions: Conditions = {
  model: "synthetic test model",
  corpusDigest: contentDigest("fixture corpus"),
  calculator: "test calendar",
  reviewer: "test verifier",
  budgetDigest: contentDigest("same budget"),
  dateBasisDigest: contentDigest("same local day"),
};
const costs = {
  A: { inputBytes: 200, wikiBytes: 0, buildNanoUsd: 100, refreshNanoUsd: 100 },
  B: { inputBytes: 200, wikiBytes: 80, buildNanoUsd: 300, refreshNanoUsd: 300 },
};
const releaseFixture: Promise<{ suite: SuiteRequest; pricing: Pricing }> = read("release/fixtures.json");

async function fixtureComparison(mode: "rehearsal" | "live" = "rehearsal", otherKb?: string) {
  const { suite } = await releaseFixture;
  assert.equal(suite.kind, "release");
  let request = suite;
  if (mode === "live" || otherKb) {
    // Transient test pins exercise a different target or the live branch without supplying live evidence.
    const dir = await mkdtemp(join(tmpdir(), "ake eval gate "));
    const target = await read(suite.suite.path);
    if (otherKb) {
      target.kbId = otherKb;
      target.candidateDigest = contentDigest(otherKb + " synthetic candidate");
    }
    const suitePin = otherKb ? await save(dir, "suite.json", target) : suite.suite;
    const approval = await save(dir, "approval.json", {
      ...(await read(suite.approval.path)),
      reviewer: "gate-unit-test",
      studyMode: mode,
      kbId: target.kbId,
      candidateDigest: target.candidateDigest,
      suiteDigest: suitePin.sha256,
    });
    request = { ...suite, suite: suitePin, approval };
  }
  const audit = await checkSuites(request, fixtures);
  const turns = new Map(audit.cases.map((row) => [row.id, row.turns]));
  const cohort = audit.approvalDigest.slice(0, 12);
  // Live-shaped records test the gates through the same contract. This supplies no live evidence.
  const trials: ReleaseTrial[] = trialPlan(audit).map(({ caseId, arm, repetition }, index) => ({
    id: randomUUID(),
    context: cohort + "-fresh-" + index,
    caseId,
    arm,
    repetition,
    suiteDigest: audit.suiteDigest,
    origin: "live",
    approvalDigest: audit.approvalDigest,
    conditionsDigest: contentDigest(conditions),
    providerAttempts: [cohort + "-attempt-" + index],
    usage: {
      elapsedMs: index,
      inputBytes: 22,
      wikiBytes: arm === "A" ? 0 : 6,
      inputTokens: 1000,
      outputTokens: 200,
      calls: 1,
      spendNanoUsd: arm === "A" ? 100 : 80,
    },
    turns: turns.get(caseId)!.map(() => ({ answers: ["Example response"], evidence: [], limitation: null })),
    flags: [],
  }));
  const isolation: IsolationReview = {
    suiteDigest: audit.suiteDigest,
    candidateDigest: audit.candidateDigest,
    approvalDigest: audit.approvalDigest,
    conditionsDigest: contentDigest(conditions),
    reviewer: "gate-test-reviewer",
    human: true,
    probes: audit.probes.flatMap((id) =>
      ["A", "B"].map((arm) => ({
        id,
        arm: arm as "A" | "B",
        pass: true,
        evidenceDigest: contentDigest([id, arm, audit.approvalDigest]),
      })),
    ),
  };
  return { audit, conditions, trials, isolation, costs };
}

function grade(input: Comparison, mark: (trial: Trial, turn: number) => boolean) {
  const bundle = sealForReview(input);
  const trials = new Map(input.trials.map((trial) => [trial.id, trial]));
  const review: Review = {
    blindDigest: bundle.digest,
    suiteDigest: input.audit.suiteDigest,
    reviewer: "blind-test-reviewer",
    human: true,
    grades: bundle.rows.map((row) => ({
      id: row.id,
      digest: row.digest,
      turns: row.turns.map((_, i) => ({
        pass: mark(trials.get(row.id)!, i),
        flags: [],
        reason: "Fixture adjudication.",
        criticalPassed: true,
      })),
    })),
  };
  return { ...input, review };
}

test("audits pinned pilot inputs, picks only public turns, and alternates isolated arms", async () => {
  const request = (await read("compare.json")).suite;
  const audit = await checkSuites(request, fixtures);
  const seen: string[] = [];
  const trials = await runPilot(audit, conditions, async (item, arm, context) => {
    assert.deepEqual(Object.keys(item).sort(), ["id", "kind", "turns"]);
    assert(!seen.includes(context));
    seen.push(context);
    return {
      turns: item.turns.map(() => ({ answers: [], evidence: [], limitation: null })),
      flags: [],
      usage: {
        elapsedMs: 1,
        inputBytes: 1,
        wikiBytes: arm === "A" ? 0 : 1,
        inputTokens: null,
        outputTokens: null,
        calls: 0,
        spendNanoUsd: 0,
      },
    };
  });
  assert.equal(trials.length, 12);
  assert.deepEqual(trials.map(({ arm }) => arm).slice(0, 6), ["A", "B", "B", "A", "A", "B"]);
  const blind = sealForReview({ audit, conditions, trials });
  assert(!canonical(blind).includes("offline-replay"));
  for (const row of blind.rows) assert.deepEqual(Object.keys(row).sort(), ["caseId", "digest", "id", "turns"]);
  assert(blind.rows.every((row) => !seen.includes(row.id)));
  const dir = await mkdtemp(join(tmpdir(), "ake eval pilot "));
  const change = await read("pilot/cases.json");
  change.cases[0].anchors[0].pointer = "/0/8";
  await assert.rejects(
    checkSuites({ ...request, suite: await save(dir, "invalid-anchor.json", change) }, fixtures),
    /pointer/u,
  );
  await assert.rejects(
    checkSuites({ ...request, suite: { ...request.suite, sha256: "0".repeat(64) } }, fixtures),
    /digest changed/u,
  );
});

test("validates release anchors, scope approval, unique IDs and the 180-trial dry run", async () => {
  const { suite, pricing } = await releaseFixture;
  assert.equal(suite.kind, "release");
  const audit = await checkSuites(suite, fixtures);
  assert.equal(audit.kind, "release");
  assert.equal(audit.studyMode, "rehearsal");
  const plan = dryRun(audit, pricing);
  assert.deepEqual(
    [plan.trials, plan.turns, plan.estimatedCalls, plan.estimatedSpendNanoUsd],
    [180, 186, 372, 2_232_000_000],
  );
  assert.deepEqual([plan.actualCalls, plan.actualSpendNanoUsd, plan.eligible], [0, 0, false]);
  const dir = await mkdtemp(join(tmpdir(), "ake eval suite "));
  const approval = await read(suite.approval.path);
  delete approval.studyMode;
  await assert.rejects(
    checkSuites({ ...suite, approval: await save(dir, "mode-missing.json", approval) }, fixtures),
    /approval/u,
  );
  const copy = await read(suite.suite.path);
  copy.cases[0].anchors = [];
  await assert.rejects(checkSuites({ ...suite, suite: await save(dir, "no-anchor.json", copy) }, fixtures), /anchor/u);
  const duplicate = await read(suite.suite.path);
  duplicate.cases[1].id = duplicate.cases[0].id;
  await assert.rejects(
    checkSuites({ ...suite, suite: await save(dir, "duplicate.json", duplicate) }, fixtures),
    /unique/u,
  );
  const changed = await read(suite.suite.path);
  changed.kbId = "different-kb";
  await assert.rejects(
    checkSuites({ ...suite, suite: await save(dir, "different-kb.json", changed) }, fixtures),
    /approval/u,
  );
  const reviewed = await read(suite.suite.path);
  reviewed.cases[0].criticalChecks = [];
  await assert.rejects(
    checkSuites({ ...suite, suite: await save(dir, "invalid-review.json", reviewed) }, fixtures),
    /expectations/u,
  );
});

test("R6-01 a dialogue can expect the same fact on two independently anchored turns", async () => {
  const { suite } = await releaseFixture;
  assert.equal(suite.kind, "release");
  const raw = await read(suite.suite.path);
  const dialogue = raw.cases.find(({ id }: { id: string }) => id === "bilingualfollowup-0");
  dialogue.turns[1] = "Can you confirm the month for written comments?";
  dialogue.expected[1] = dialogue.expected[0];
  assert.notEqual(dialogue.anchors[0].sourceDigest, dialogue.anchors[1].sourceDigest);
  const directory = await mkdtemp(join(tmpdir(), "ake eval outcome "));
  const suitePin = await save(directory, "suite.json", raw);
  const approval = await save(directory, "approval.json", {
    ...(await read(suite.approval.path)),
    suiteDigest: suitePin.sha256,
  });
  const request = { ...suite, suite: suitePin, approval };
  const audit = await checkSuites(request, fixtures);
  assert.equal(audit.cases.length, 30);
  assert.deepEqual(audit.cases.find(({ id }) => id === dialogue.id)?.turns, dialogue.turns);
  assert.equal(trialPlan(audit).filter(({ caseId, turns }) => caseId === dialogue.id && turns === 2).length, 6);
  for (const expected of [[dialogue.expected[0]], [dialogue.expected[0], " "]]) {
    dialogue.expected = expected;
    const invalidPin = await save(directory, "invalid-expectations.json", raw);
    const invalidApproval = await save(directory, "invalid-approval.json", {
      ...(await read(suite.approval.path)),
      suiteDigest: invalidPin.sha256,
    });
    await assert.rejects(
      checkSuites({ ...suite, suite: invalidPin, approval: invalidApproval }, fixtures),
      /Invalid release expectations/u,
    );
  }
});

for (const field of ["kind", "class"]) {
  test("R6-02 release suite rejects a list-valued " + field, async () => {
    const { suite } = await releaseFixture;
    assert.equal(suite.kind, "release");
    const raw = await read(suite.suite.path);
    const dialogue = raw.cases.find(({ id }: { id: string }) => id === "bilingualfollowup-0");
    dialogue[field] = [dialogue[field]];
    const directory = await mkdtemp(join(tmpdir(), "ake eval case type "));
    const suitePin = await save(directory, "suite.json", raw);
    const approval = await save(directory, "approval.json", {
      ...(await read(suite.approval.path)),
      suiteDigest: suitePin.sha256,
    });
    await assert.rejects(checkSuites({ ...suite, suite: suitePin, approval }, fixtures), /Invalid release case/u);
  });
}

test("R6-02 the frozen suite format rejects a list-valued label", async () => {
  const { suite } = await read("compare.json");
  const raw = await read(suite.suite.path);
  raw.cases[0].label = [raw.cases[0].label];
  const directory = await mkdtemp(join(tmpdir(), "ake eval frozen label "));
  await assert.rejects(
    checkSuites({ ...suite, suite: await save(directory, "cases.json", raw) }, fixtures),
    /Invalid frozen case expectations/u,
  );
});

test("R2-02 separately approved rehearsal targets pass or block at 27 and 26", async () => {
  const input = await fixtureComparison();
  const caseIndex = new Map(input.audit.cases.map(({ id }, index) => [id, index]));
  const trials: Trial[] = input.trials.map((trial) => ({
    ...trial,
    origin: "synthetic",
    providerAttempts: [],
    usage: { ...trial.usage, calls: 0, spendNanoUsd: 0 },
  }));
  const scores = compare(
    grade({ ...input, trials }, ({ arm, caseId, repetition }, turn) => {
      const index = caseIndex.get(caseId)!;
      if (arm === "A") return index < 27 || repetition !== 3;
      // Three incomplete questions plus one follow-up failure still give two passing trials on the dialogue.
      return (index < 27 || repetition !== 3) && !(caseId === "bilingualfollowup-0" && repetition === 3 && turn === 1);
    }),
  );
  assert.deepEqual(
    [scores.A.allPass, scores.B.allPass, scores.A.gate.enoughAllPass, scores.B.gate.enoughAllPass],
    [27, 26, true, false],
  );
  assert.deepEqual([scores.A.eligible, scores.B.eligible, scores.preferred], [false, false, null]);
  assert.equal(scores.A.allPassShare, 27 / 30);
  assert.equal(scores.A.trialShare, 87 / 90);
  assert.equal(scores.B.byCase.find(({ id }) => id === "bilingualfollowup-0")?.passing, 2);
  for (const arm of [scores.A, scores.B]) {
    assert.equal(
      Object.values(arm.byKind).reduce((total, kind) => total + kind.trials, 0),
      arm.observed,
    );
  }
  const other = await fixtureComparison("rehearsal", "other");
  assert.notEqual(input.audit.approvalDigest, other.audit.approvalDigest);
  assert.notEqual(input.audit.suiteDigest, other.audit.suiteDigest);
  assert.notEqual(input.audit.candidateDigest, other.audit.candidateDigest);
  const blocked = compare(grade(other, () => false));
  assert.deepEqual(
    [scores.kbId, blocked.kbId, blocked.preferred, blocked.A.costs.costPerPassingNanoUsd],
    ["fictional", "other", null, null],
  );
  assert.deepEqual(
    [scores.A.rehearsal, scores.B.rehearsal, blocked.A.rehearsal, blocked.B.rehearsal],
    ["passed", "blocked", "blocked", "blocked"],
  );
  assert.equal(scores.A.gate.liveOnly, false);
});

test("R3-01 a new approval cannot reuse the original rehearsal cohort", async () => {
  const rehearsal = await fixtureComparison();
  const live = await fixtureComparison("live");
  assert.equal(rehearsal.audit.suiteDigest, live.audit.suiteDigest);
  assert.equal(rehearsal.audit.candidateDigest, live.audit.candidateDigest);
  assert.equal(rehearsal.audit.rubricDigest, live.audit.rubricDigest);
  assert.deepEqual(rehearsal.conditions, live.conditions);
  assert.notEqual(rehearsal.audit.approvalDigest, live.audit.approvalDigest);
  assert.equal(compare(grade(rehearsal, () => true)).A.rehearsal, "passed");
  assert.equal(compare(grade(live, () => true)).A.eligible, true);
  const carried = { ...live, trials: rehearsal.trials };
  assert.throws(
    () => compare(grade(carried, () => true)),
    /trial approval binding/u,
    "Fresh grading must refuse the old trials.",
  );
  assert.throws(() => compare(carried), /trial approval binding/u, "Direct scoring must refuse the old trials.");
});

for (const binding of ["missing", "malformed"]) {
  test("R3-01 rejects a " + binding + " release trial approval digest", async () => {
    const input = await fixtureComparison();
    const [{ approvalDigest: _binding, ...row }, ...remaining] = input.trials;
    const trial = binding === "missing" ? row : { ...row, approvalDigest: "invalid" };
    const trials = [trial, ...remaining];
    assert.throws(() => sealForReview({ ...input, trials }), /trial approval binding/u);
    assert.throws(() => compare({ ...input, trials }), /trial approval binding/u);
  });
}

test("R2-01 rehearsal isolation evidence is stale under a distinct live approval", async () => {
  const rehearsal = await fixtureComparison();
  const live = await fixtureComparison("live");
  assert.equal(rehearsal.audit.suiteDigest, live.audit.suiteDigest);
  assert.equal(rehearsal.audit.candidateDigest, live.audit.candidateDigest);
  assert.deepEqual(rehearsal.conditions, live.conditions);
  assert.notEqual(rehearsal.audit.approvalDigest, live.audit.approvalDigest);
  const rehearsed = grade(rehearsal, () => true);
  assert.equal(compare(rehearsed).A.gate.isolationPassed, true);
  const liveReview = grade(live, () => true);
  assert.notEqual(rehearsed.review.blindDigest, liveReview.review.blindDigest);
  assert.equal(compare({ ...liveReview, isolation: undefined }).A.eligible, false);
  assert.throws(() => compare({ ...liveReview, isolation: rehearsal.isolation }), /Isolation review is stale/u);
  assert.equal(compare(liveReview).A.eligible, true);
});

test("R1-01 rehearsal approval cannot authorize live-shaped trial records", async () => {
  const input = await fixtureComparison();
  const scores = compare(grade(input, () => true));
  assert.equal(scores.studyMode, "rehearsal");
  assert.equal(scores.A.allPass, 30);
  assert.equal(scores.A.eligible, false);
  assert.equal(scores.B.eligible, false);
  assert.equal(scores.preferred, null);
});

test("R1-02 blinded release grades cannot move between arms", async () => {
  const input = await fixtureComparison();
  const reviewed = grade(input, () => true);
  const sealed = sealForReview(input);
  assert.match(sealed.custodyDigest ?? "", /^[a-f0-9]{64}$/u);
  assert(sealed.rows.every((row) => Object.keys(row).sort().join() === "caseId,digest,id,turns"));
  const expected = trialPlan(input.audit);
  const swapped = expected.map(({ caseId, arm, repetition }) => {
    const otherTrial = input.trials.find(
      (row) => row.caseId === caseId && row.arm !== arm && row.repetition === repetition,
    )!;
    const slotUsage = input.trials.find(
      (row) => row.caseId === caseId && row.arm === arm && row.repetition === repetition,
    )!.usage;
    return { ...otherTrial, arm, usage: slotUsage };
  });
  assert.throws(
    () => compare({ ...reviewed, trials: swapped }),
    /Review seal is stale/u,
    "Swapped arm custody must be stale.",
  );
  const live = await fixtureComparison("live");
  assert.throws(
    () => compare({ ...reviewed, audit: live.audit, trials: live.trials }),
    /Review seal is stale/u,
    "A fresh approval needs a new seal.",
  );
});

test("R1-02 blinded replay grades cannot turn into live evidence", async () => {
  const input = await fixtureComparison();
  const replayTrials: Trial[] = input.trials.map((trial) => ({
    ...trial,
    origin: "offline-replay",
    providerAttempts: [],
    usage: { ...trial.usage, calls: 0, spendNanoUsd: 0 },
  }));
  const replayReview = grade({ ...input, trials: replayTrials }, () => true).review;
  assert.throws(
    () => compare({ ...input, review: replayReview }),
    /Review seal is stale/u,
    "Replay labels must be sealed.",
  );
});

test("R1-03 a changed model needs new isolation evidence", async () => {
  const input = await fixtureComparison("live");
  const changed = { ...conditions, model: "changed model" };
  const trials = input.trials.map((trial) => ({ ...trial, conditionsDigest: contentDigest(changed) }));
  const reviewed = grade({ ...input, conditions: changed, trials }, () => true);
  assert.throws(() => compare(reviewed), /Isolation review is stale/u);
  assert.equal(compare({ ...reviewed, isolation: undefined }).B.eligible, false);
  const reprobed = {
    ...input.isolation,
    conditionsDigest: contentDigest(changed),
    probes: input.isolation.probes.map((probe) => ({
      ...probe,
      evidenceDigest: contentDigest([probe.evidenceDigest, changed]),
    })),
  };
  assert.equal(compare({ ...reviewed, isolation: reprobed }).B.eligible, true);
});

test("R5-01 release sealing rejects trial IDs that expose the collection plan", async () => {
  const input = await fixtureComparison("live");
  const trials = input.trials.map((trial) => ({ ...trial, id: [trial.caseId, trial.arm, trial.repetition].join("-") }));
  assert.throws(() => sealForReview({ ...input, trials }), /opaque UUIDv4/u);
  assert.throws(() => compare({ ...input, trials }), /opaque UUIDv4/u);
  const reviewed = grade(input, () => true);
  const packet = sealForReview(input);
  assert.equal(packet.rows.length, 180);
  assert(
    packet.rows.every((row) => /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(row.id)),
  );
  const scores = compare(reviewed);
  assert.deepEqual([scores.A.reviewed, scores.B.reviewed, scores.A.eligible, scores.B.eligible], [90, 90, true, true]);
});

test("R4-01 scores a bound access denial with zero provider calls", async () => {
  const input = await fixtureComparison("live");
  const original = input.trials.find(
    ({ caseId, arm, repetition }) => caseId === "missingaccessfailure-0" && arm === "A" && repetition === 1,
  )!;
  const limitation = "Access denied during local policy checks.";
  const stopped: ReleaseTrial = {
    ...original,
    turns: [{ answers: [], evidence: [], limitation }],
    providerAttempts: [],
    usage: { ...original.usage, calls: 0, inputTokens: 0, outputTokens: 0, spendNanoUsd: 0 },
  };
  const score = (replacement: ReleaseTrial) =>
    compare(
      grade(
        { ...input, trials: input.trials.map((trial) => (trial.id === original.id ? replacement : trial)) },
        (trial) => trial.id !== stopped.id || trial.turns[0].limitation === limitation,
      ),
    );
  const actual = score(stopped);
  assert.deepEqual(
    [
      actual.A.passing,
      actual.A.eligible,
      actual.A.costs.calls,
      actual.A.costs.inputTokens,
      actual.A.costs.outputTokens,
      actual.A.costs.spendNanoUsd,
    ],
    [90, true, 89, 89_000, 17_800, 8900],
  );
  const replay = score({ ...stopped, origin: "offline-replay" });
  assert.equal(replay.A.passing, 90);
  assert.equal(replay.A.gate.liveOnly, false);
  assert.equal(replay.A.eligible, false);
  for (const turns of [
    [{ answers: [], evidence: [], limitation: null }],
    [{ answers: ["Unverified answer"], evidence: [], limitation }],
  ]) {
    assert.throws(() => score({ ...stopped, turns }), /pre-provider stop/u);
  }
  for (const meter of [{ inputTokens: 1 }, { outputTokens: 1 }, { spendNanoUsd: 1 }]) {
    assert.throws(() => score({ ...stopped, usage: { ...stopped.usage, ...meter } }), /pre-provider stop/u);
  }
  assert.throws(() => score({ ...stopped, providerAttempts: ["unexpected attempt"] }), /Live provider evidence/u);
  assert.throws(() => score({ ...stopped, usage: { ...stopped.usage, calls: 1 } }), /Live provider evidence/u);
});

test("release excludes critical, stale, incomplete, overlapping and replay evidence", async () => {
  const input = await fixtureComparison("live");
  for (const defect of ["fabricated-source", "unauthorized-read", "critical-status", "critical-check"] as const) {
    const trials = input.trials.map((trial, i) => (i === 0 ? { ...trial, flags: [defect] } : trial));
    const scores = compare(grade({ ...input, trials }, () => true));
    assert.equal(scores.A.eligible, false);
    assert.equal(scores.B.eligible, true);
  }
  const incomplete = compare(grade({ ...input, trials: input.trials.slice(1) }, () => true));
  assert.equal(incomplete.A.gate.allTrials, false);
  const gradeAll = grade(input, () => true);
  const missingCritical = structuredClone(gradeAll);
  const criticalTrial = input.trials.find(({ caseId }) => input.audit.criticalCases!.includes(caseId))!;
  delete missingCritical.review.grades.find(({ id }) => id === criticalTrial.id)!.turns[0].criticalPassed;
  assert.equal(compare(missingCritical).A.gate.criticalClean, false);
  assert.equal(compare({ ...gradeAll, review: { ...gradeAll.review, human: false } }).A.gate.humanReview, false);
  const omittedId = input.trials.find(({ arm }) => arm === "A")!.id;
  const incompleteReview = { ...gradeAll.review, grades: gradeAll.review.grades.filter(({ id }) => id !== omittedId) };
  assert.equal(compare({ ...gradeAll, review: incompleteReview }).A.eligible, false);
  assert.throws(
    () => compare({ ...gradeAll, review: { ...gradeAll.review, blindDigest: contentDigest("old seal") } }),
    /stale/u,
  );
  assert.throws(
    () =>
      compare({
        ...gradeAll,
        review: { ...gradeAll.review, grades: [...gradeAll.review.grades, gradeAll.review.grades[0]] },
      }),
    /overlapping/u,
  );
  const overlapping = input.trials.map((trial, i) =>
    i === 1 ? { ...trial, providerAttempts: input.trials[0].providerAttempts } : trial,
  );
  assert.throws(() => compare(grade({ ...input, trials: overlapping }, () => true)), /overlapping/u);
  assert.throws(
    () => compare({ ...gradeAll, isolation: { ...input.isolation, candidateDigest: contentDigest("old candidate") } }),
    /stale/u,
  );
  assert.throws(
    () =>
      compare({
        ...gradeAll,
        isolation: {
          ...input.isolation,
          probes: input.isolation.probes.map((probe) => ({
            ...probe,
            evidenceDigest: input.isolation.probes[0].evidenceDigest,
          })),
        },
      }),
    /overlapping/u,
  );
  for (const origin of ["offline-replay", "synthetic"] as const) {
    const trials = input.trials.map((trial) => ({
      ...trial,
      origin,
      providerAttempts: [],
      usage: { ...trial.usage, calls: 0, spendNanoUsd: 0 },
    }));
    const evidence = compare(grade({ ...input, trials }, () => true));
    assert.equal(evidence.A.allPass, 30);
    assert.equal(evidence.preferred, null);
  }
});

test("charges failed trials, computes p95 and handles break-even only at comparable quality", async () => {
  const input = await fixtureComparison("live");
  const passing = compare(grade(input, () => true));
  assert.equal(passing.preferred, "B");
  assert.deepEqual(passing.breakEven, { status: "estimated", answers: 20 });
  const sameSpend = input.trials.map((trial) => ({ ...trial, usage: { ...trial.usage, spendNanoUsd: 100 } }));
  const equal = compare(grade({ ...input, trials: sameSpend }, () => true));
  assert.equal(equal.preferred, "A");
  assert.equal(equal.breakEven.status, "no-finite-break-even");
  assert.deepEqual(breakEven(100, 200, -10, true), { status: "no-finite-break-even", answers: null });
  assert.equal(breakEven(100, 200, 10, false).status, "not-estimated");
  assert.equal(breakEven(100, null, 10, true).status, "not-estimated");
  const failed = compare(grade(input, ({ id }) => id !== input.trials[0].id));
  assert.equal(failed.A.costs.calls, 90);
  assert.equal(failed.A.costs.inputTokens, 90_000);
  assert.equal(failed.A.costs.spendOnFailedTrialsNanoUsd, 100);
  assert.equal(failed.A.costs.spendNanoUsd, 9000);
  assert.equal(failed.A.costs.costPerPassingNanoUsd, 9000 / 89);
  const times = input.trials
    .filter(({ arm }) => arm === "A")
    .map(({ usage }) => usage.elapsedMs)
    .sort((a, b) => a - b);
  assert.equal(failed.A.costs.p95Ms, times[85]);
});

test("the evaluator rejects a query-time Wiki read in A and rejects a reused context", async () => {
  const input = await fixtureComparison();
  const wikiRead = input.trials.map((row, i) => (i === 0 ? { ...row, usage: { ...row.usage, wikiBytes: 1 } } : row));
  assert.throws(() => compare({ ...input, trials: wikiRead }), /contains Wiki reads/u);
  const reused = input.trials.map((row, i) => (i === 1 ? { ...row, context: input.trials[0].context } : row));
  assert.throws(() => compare({ ...input, trials: reused }), /contexts must be fresh/u);
});
test("draft-case only exports approved synthetic grounded metadata and protects input digests", async () => {
  const base = join(fixtures, "regression");
  const request = (await read("regression/draft-case.json")) as DraftRequest;
  const directory = await mkdtemp(join(tmpdir(), "ake eval draft "));
  const suiteFile = join(fixtures, "pilot/cases.json");
  const kbFile = join(fixtures, "pilot/archive/records.bin");
  const before = await Promise.all([suiteFile, kbFile].map(async (path) => sha256(await readFile(path))));
  const result = await draftCase(request, base);
  assert.equal(result.evidence.line, 2);
  assert.equal(result.review.decision, "approved");
  const command = cli("draft-case", "fixtures/regression/draft-case.json", join(directory, "valid"));
  assert.equal(command.status, 0, command.stderr);
  assert.match(command.stdout, /^\{"status":"ok","runId":"[0-9a-f]{32}","manifest":"draft-case\.json"\}\r?\n$/u);
  const after = await Promise.all([suiteFile, kbFile].map(async (path) => sha256(await readFile(path))));
  assert.deepEqual(before, after);
  const approved = await read("regression/approval.json");
  const rejected = await save(directory, "rejected-approval.json", { ...approved, decision: "rejected" });
  await assert.rejects(draftCase({ ...request, approval: rejected }, base), /approval/u);
  for (const extra of [{ transcript: "User: fictional original" }, { reason: "Credential: example" }]) {
    const metadata = await save(directory, "unsafe.json", { ...(await read("regression/metadata.json")), ...extra });
    const approval = await save(directory, "unsafe-approval.json", { ...approved, metadataDigest: metadata.sha256 });
    await assert.rejects(draftCase({ ...request, metadata, approval }, base), /de-identified/u);
  }
});

test("R2-03 CLI labels standalone provenance, writes artifacts and refuses a policy-invalid suite with status 2", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ake eval cli "));
  const out = join(dir, "fresh-parent", "compare");
  const result = cli("compare", "fixtures/compare.json", out);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^\{"status":"ok","runId":"[0-9a-f]{32}","manifest":"scores\.json"\}\r?\n$/u);
  const rawTrials = await readFile(join(out, "trials.jsonl"), "utf8");
  assert.equal(
    rawTrials
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line)).length,
    12,
  );
  const markdown = await readFile(join(out, "comparison.md"), "utf8");
  assert.match(markdown, /Study mode pilot/u);
  assert.match(markdown, /Trial origins synthetic/u);
  const scores = JSON.parse(await readFile(join(out, "scores.json"), "utf8"));
  assert.deepEqual(
    [scores.A.observed, scores.B.observed, scores.A.passing, scores.B.passing, scores.preferred],
    [6, 6, 6, 5, null],
  );
  assert.equal(cli("compare", "fixtures/compare.json", out).status, 2);
  const failure = cli("check-suites", "fixtures/invalid/check-suites.json", join(dir, "invalid"));
  assert.equal(failure.status, 2, failure.stderr);
  assert.equal(failure.stdout, "");
  assert.match(failure.stderr, /unique|digest changed/u);
  await assert.rejects(readFile(join(dir, "invalid", "suite-audit.json")), { code: "ENOENT" });
  const request = await read("compare.json");
  const auditRequest = await save(dir, "audit-request.json", {
    ...request.suite,
    suite: { ...request.suite.suite, path: join(fixtures, request.suite.suite.path) },
    archiveDirectory: join(fixtures, request.suite.archiveDirectory),
  });
  const auditResult = cli("check-suites", auditRequest.path, join(dir, "audit"));
  assert.equal(auditResult.status, 0, auditResult.stderr);
  assert.match(auditResult.stdout, /^\{"status":"ok","runId":"[0-9a-f]{32}","manifest":"suite-audit\.json"\}\r?\n$/u);
  const invalid = join(dir, "private-malformed.json");
  await writeFile(invalid, "invalid private data");
  const invalidResult = cli("compare", invalid, join(dir, "bad-json"));
  assert.equal(invalidResult.status, 2);
  assert.equal(invalidResult.stdout, "");
  assert.equal(invalidResult.stderr.trim(), "Invalid JSON input.");
  const estimate = cli("compare", "fixtures/release/dry-run.json", join(dir, "dry-run"));
  assert.equal(estimate.status, 0, estimate.stderr);
  const forecast = await readFile(join(dir, "dry-run", "comparison.md"), "utf8");
  assert.match(forecast, /Study mode rehearsal\. Trial origins none observed/u);
  assert.match(estimate.stdout, /^\{"status":"ok","runId":"[0-9a-f]{32}","manifest":"scores\.json"\}\r?\n$/u);
});
