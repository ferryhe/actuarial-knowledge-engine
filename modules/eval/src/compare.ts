import { randomUUID } from "node:crypto";
import { contentDigest } from "../../../contracts/v1/src/index.ts";
import { defects, digest, need, text, whole } from "./suite.ts";
import type { Audit, Defect, PublicCase } from "./suite.ts";

export type Arm = "A" | "B";
export type Origin = "offline-replay" | "synthetic" | "live";
const arms = ["A", "B"] as const;
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export type Evidence = { sourceId: string; sourceDigest: string; locator: string; quote: string };
export type ReviewTurn = { answers: string[]; evidence: Evidence[]; limitation: string | null };
export type Usage = {
  elapsedMs: number;
  inputBytes: number | null;
  wikiBytes: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  calls: number;
  spendNanoUsd: number;
};
export type Trial = {
  id: string;
  caseId: string;
  arm: Arm;
  repetition: number;
  origin: Origin;
  suiteDigest: string;
  conditionsDigest: string;
  context: string;
  providerAttempts: string[];
  turns: ReviewTurn[];
  usage: Usage;
  flags: Defect[];
};
export type ReleaseTrial = Trial & { approvalDigest: string };
export type Conditions = {
  model: string;
  corpusDigest: string;
  calculator: string;
  reviewer: string;
  budgetDigest: string;
  dateBasisDigest: string;
};
export type BlindBundle = {
  version: 1;
  suiteDigest: string;
  rubricDigest: string | null;
  conditionsDigest: string;
  rows: { id: string; caseId: string; turns: ReviewTurn[]; digest: string }[];
  custodyDigest?: string;
  digest: string;
};
export type Review = {
  blindDigest: string;
  suiteDigest: string;
  reviewer: string;
  human: boolean;
  grades: {
    id: string;
    digest: string;
    turns: { pass: boolean; flags: Defect[]; reason: string; criticalPassed?: boolean }[];
  }[];
};
export type IsolationReview = {
  suiteDigest: string;
  candidateDigest: string;
  approvalDigest: string;
  conditionsDigest: string;
  reviewer: string;
  human: boolean;
  probes: { id: string; arm: Arm; pass: boolean; evidenceDigest: string }[];
};
export type Costs = {
  inputBytes: number | null;
  wikiBytes: number | null;
  buildNanoUsd: number | null;
  refreshNanoUsd: number | null;
};
export type Comparison = {
  audit: Audit;
  conditions: Conditions;
  trials: Trial[];
  review?: Review;
  isolation?: IsolationReview;
  costs: Record<Arm, Costs>;
};
export type Pricing = {
  model: string;
  currency: "USD";
  source: string;
  asOf: string;
  callsPerTurn: number;
  inputTokensPerCall: number;
  outputTokensPerCall: number;
  inputNanoUsdPerToken: number;
  outputNanoUsdPerToken: number;
};
export function trialPlan(audit: Audit) {
  const repetitions = audit.kind === "release" ? 3 : 1;
  return audit.cases.flatMap(({ id, turns }, index) =>
    Array.from({ length: repetitions }, (_, repetition) =>
      [...((index + repetition) % 2 ? (["B", "A"] as const) : arms)].map((arm) => ({
        caseId: id,
        arm,
        repetition: repetition + 1,
        turns: turns.length,
      })),
    ).flat(),
  );
}

export function dryRun(audit: Audit, pricing: Pricing) {
  need(audit.kind === "release", "Dry run requires an audited release suite.");
  const { callsPerTurn, inputTokensPerCall, outputTokensPerCall, inputNanoUsdPerToken, outputNanoUsdPerToken } =
    pricing;
  need(
    text(pricing.model) &&
      pricing.currency === "USD" &&
      text(pricing.source) &&
      /^\d{4}-\d{2}-\d{2}$/u.test(pricing.asOf) &&
      [callsPerTurn, inputTokensPerCall, outputTokensPerCall, inputNanoUsdPerToken, outputNanoUsdPerToken].every(
        whole,
      ) &&
      callsPerTurn > 0,
    "Invalid estimated usage or pricing.",
  );
  const plan = trialPlan(audit);
  const turns = plan.reduce((total, row) => total + row.turns, 0);
  const estimatedCalls = turns * callsPerTurn;
  const estimatedSpendNanoUsd =
    estimatedCalls * (inputTokensPerCall * inputNanoUsdPerToken + outputTokensPerCall * outputNanoUsdPerToken);
  need(whole(estimatedCalls) && whole(estimatedSpendNanoUsd), "Estimate exceeds the supported range.");
  return {
    version: 1,
    mode: "dry-run",
    kbId: audit.kbId,
    suiteDigest: audit.suiteDigest,
    candidateDigest: audit.candidateDigest,
    trials: plan.length,
    turns,
    estimatedCalls,
    estimatedSpendNanoUsd,
    actualCalls: 0,
    actualSpendNanoUsd: 0,
    eligible: false,
    pricing,
    plan,
  };
}

function conditionDigest(value: Conditions) {
  need(
    text(value?.model) &&
      text(value.calculator) &&
      text(value.reviewer) &&
      [value.corpusDigest, value.budgetDigest, value.dateBasisDigest].every(digest),
    "Invalid held conditions.",
  );
  return contentDigest(value);
}

function blind(input: Pick<Comparison, "audit" | "conditions" | "trials">): BlindBundle {
  const { audit, conditions, trials } = input;
  const conditionsDigest = conditionDigest(conditions);
  const cases = new Map(audit.cases.map((row) => [row.id, row.turns.length]));
  const ids = new Set<string>();
  const rows = trials
    .map((trial) => {
      need(
        text(trial.id) &&
          !ids.has(trial.id) &&
          trial.suiteDigest === audit.suiteDigest &&
          trial.conditionsDigest === conditionsDigest &&
          cases.get(trial.caseId) === trial.turns.length,
        "Invalid or stale trial binding.",
      );
      need(audit.kind !== "release" || uuidV4.test(trial.id), "Release trials require an opaque UUIDv4 ID.");
      need(
        audit.kind !== "release" ||
          ("approvalDigest" in trial && digest(trial.approvalDigest) && trial.approvalDigest === audit.approvalDigest),
        "Invalid or stale trial approval binding.",
      );
      ids.add(trial.id);
      const turns = trial.turns.map(({ answers, evidence, limitation }) => {
        need(
          Array.isArray(answers) &&
            answers.every(text) &&
            Array.isArray(evidence) &&
            (limitation === null || text(limitation)),
          "Invalid review turn.",
        );
        return {
          answers,
          limitation,
          evidence: evidence.map(({ sourceId, sourceDigest, locator, quote }) => {
            need(text(sourceId) && digest(sourceDigest) && text(locator) && text(quote), "Invalid observed evidence.");
            return { sourceId, sourceDigest, locator, quote };
          }),
        };
      });
      const row = { id: trial.id, caseId: trial.caseId, turns };
      return { ...row, digest: contentDigest(row) };
    })
    .sort((left, right) => left.id.localeCompare(right.id));
  const bundle = {
    version: 1 as const,
    suiteDigest: audit.suiteDigest,
    rubricDigest: audit.rubricDigest,
    conditionsDigest,
    rows,
    ...(audit.kind === "release"
      ? {
          custodyDigest: contentDigest({
            candidateDigest: audit.candidateDigest,
            approvalDigest: audit.approvalDigest,
            studyMode: audit.studyMode,
            trials,
          }),
        }
      : {}),
  };
  return { ...bundle, digest: contentDigest(bundle) };
}

export const sealForReview = blind;

export type PilotObservation = Pick<Trial, "turns" | "usage" | "flags">;
export async function runPilot(
  audit: Audit,
  conditions: Conditions,
  answer: (input: PublicCase, arm: Arm, context: string) => Promise<PilotObservation>,
  origin: "offline-replay" | "synthetic" = "offline-replay",
): Promise<Trial[]> {
  need(audit.kind === "pilot", "Offline pilot requires an audited pilot suite.");
  const cases = new Map(audit.cases.map(({ id, kind, turns }) => [id, { id, kind, turns }]));
  const conditionsDigest = conditionDigest(conditions);
  const results: Trial[] = [];
  for (const { caseId, arm, repetition } of trialPlan(audit)) {
    const context = randomUUID();
    const observation = await answer(structuredClone(cases.get(caseId)!), arm, context);
    results.push({
      id: randomUUID(),
      caseId,
      arm,
      repetition,
      origin,
      suiteDigest: audit.suiteDigest,
      conditionsDigest,
      context,
      providerAttempts: [],
      ...observation,
    });
  }
  return results;
}

function checkedUsage(usage: Usage) {
  need(
    [usage.elapsedMs, usage.calls, usage.spendNanoUsd].every(whole) &&
      [usage.inputBytes, usage.wikiBytes, usage.inputTokens, usage.outputTokens].every(
        (value) => value === null || whole(value),
      ),
    "Invalid trial metering.",
  );
}
const knownSum = (values: (number | null)[]) =>
  values.some((value) => value === null) ? null : (values as number[]).reduce((a, b) => a + b, 0);
const p95 = (values: number[]) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] ?? null;
const ratio = (amount: number, total: number) => (total ? amount / total : null);

export function breakEven(
  extraBuildNanoUsd: number | null,
  extraRefreshNanoUsd: number | null,
  marginalSavingsNanoUsd: number | null,
  comparableQuality: boolean,
) {
  if (
    [extraBuildNanoUsd, extraRefreshNanoUsd, marginalSavingsNanoUsd].some(
      (value) => value !== null && !Number.isFinite(value),
    )
  )
    throw new Error("Invalid break-even inputs.");
  if (
    !comparableQuality ||
    extraBuildNanoUsd === null ||
    extraRefreshNanoUsd === null ||
    marginalSavingsNanoUsd === null
  )
    return { status: "not-estimated", answers: null };
  if (marginalSavingsNanoUsd <= 0) return { status: "no-finite-break-even", answers: null };
  return {
    status: "estimated",
    answers: Math.max(0, Math.ceil((extraBuildNanoUsd + extraRefreshNanoUsd) / marginalSavingsNanoUsd)),
  };
}

export function compare(input: Comparison) {
  const { audit, trials, costs, review, isolation } = input;
  const packet = blind(input);
  const plan = trialPlan(audit);
  const slot = ({ caseId, arm, repetition }: { caseId: string; arm: Arm; repetition: number }) =>
    [caseId, arm, repetition].join("/");
  const positions = new Map(plan.map((row, index) => [slot(row), index]));
  const criticalCases = new Set(audit.criticalCases ?? []);
  const grades = new Map<string, NonNullable<Review>["grades"][number]>();
  if (review) {
    need(
      review.suiteDigest === audit.suiteDigest &&
        review.blindDigest === packet.digest &&
        text(review.reviewer) &&
        typeof review.human === "boolean",
      "Review seal is stale.",
    );
    const rows = new Map(packet.rows.map((row) => [row.id, row]));
    for (const grade of review.grades) {
      const row = rows.get(grade.id);
      need(
        row &&
          !grades.has(grade.id) &&
          grade.digest === row.digest &&
          grade.turns.length === row.turns.length &&
          grade.turns.every(
            (turn) =>
              typeof turn.pass === "boolean" &&
              text(turn.reason) &&
              Array.isArray(turn.flags) &&
              turn.flags.every((flag) => defects.includes(flag)),
          ),
        "Stale or overlapping review evidence.",
      );
      grades.set(grade.id, grade);
    }
  }
  const taken = new Set<string>();
  const contexts = new Set<string>();
  const attempts = new Set<string>();
  let previous = -1;
  const graded = trials.map((trial) => {
    const position = positions.get(slot(trial));
    need(
      position !== undefined && position > previous && !taken.has(slot(trial)),
      "Unexpected, repeated or reordered trial.",
    );
    previous = position;
    taken.add(slot(trial));
    need(text(trial.context) && !contexts.has(trial.context), "Trial contexts must be fresh.");
    contexts.add(trial.context);
    checkedUsage(trial.usage);
    need(trial.arm !== "A" || !trial.usage.wikiBytes, "Original-only trial contains Wiki reads.");
    need(
      ["live", "offline-replay", "synthetic"].includes(trial.origin) &&
        Array.isArray(trial.flags) &&
        trial.flags.every((flag) => defects.includes(flag)) &&
        Array.isArray(trial.providerAttempts),
      "Invalid trial provenance.",
    );
    const { calls, spendNanoUsd, inputTokens, outputTokens } = trial.usage;
    if (trial.origin === "live") {
      need(
        trial.providerAttempts.length === calls &&
          trial.providerAttempts.every(text) &&
          trial.providerAttempts.every((id) => {
            if (attempts.has(id)) return false;
            attempts.add(id);
            return true;
          }),
        "Live provider evidence is missing or overlapping.",
      );
      if (calls === 0) {
        need(
          audit.kind === "release" &&
            spendNanoUsd === 0 &&
            inputTokens === 0 &&
            outputTokens === 0 &&
            trial.turns.every(({ answers, limitation }) => answers.length === 0 && text(limitation)),
          "A pre-provider stop requires a limitation, no answers and zero provider usage.",
        );
      }
    } else
      need(
        trial.providerAttempts.length === 0 && calls === 0 && spendNanoUsd === 0,
        "Replay or synthetic trial cannot claim live usage.",
      );
    const grade = grades.get(trial.id);
    const flags = [...new Set([...trial.flags, ...(grade?.turns.flatMap(({ flags }) => flags) ?? [])])];
    if (grade?.turns.some(({ criticalPassed }) => criticalPassed === false) && !flags.includes("critical-check"))
      flags.push("critical-check");
    return { ...trial, flags, pass: flags.length > 0 ? false : grade ? grade.turns.every(({ pass }) => pass) : null };
  });

  const probes = new Map<string, boolean>();
  const probeEvidence = new Set<string>();
  if (isolation) {
    need(
      isolation.suiteDigest === audit.suiteDigest &&
        isolation.candidateDigest === audit.candidateDigest &&
        isolation.approvalDigest === audit.approvalDigest &&
        isolation.conditionsDigest === packet.conditionsDigest &&
        text(isolation.reviewer) &&
        typeof isolation.human === "boolean",
      "Isolation review is stale.",
    );
    for (const probe of isolation.probes) {
      const key = probe.arm + "/" + probe.id;
      need(
        arms.includes(probe.arm) &&
          audit.probes.includes(probe.id) &&
          !probes.has(key) &&
          digest(probe.evidenceDigest) &&
          !probeEvidence.has(probe.evidenceDigest) &&
          typeof probe.pass === "boolean",
        "Isolation evidence is invalid or overlapping.",
      );
      probeEvidence.add(probe.evidenceDigest);
      probes.set(key, probe.pass);
    }
  }

  const summarize = (arm: Arm) => {
    const rows = graded.filter((row) => row.arm === arm);
    const planned = plan.filter((row) => row.arm === arm).length;
    const passing = rows.filter((row) => row.pass === true).length;
    const reviewed = rows.filter((row) => grades.has(row.id)).length;
    const repetitions = audit.kind === "release" ? 3 : 1;
    const byCase = audit.cases.map(({ id, kind }) => {
      const runs = rows.filter((row) => row.caseId === id);
      return {
        id,
        kind,
        passing: runs.filter((row) => row.pass === true).length,
        observed: runs.length,
        required: repetitions,
      };
    });
    const allPass = byCase.filter((row) => row.passing === row.required).length;
    const defectsFound = [...new Set(rows.flatMap(({ flags }) => flags))];
    const isolationPassed = audit.probes.every((id) => probes.get(arm + "/" + id) === true) && isolation?.human;
    const sharedGates = {
      enoughAllPass: allPass >= 27,
      allTrials: rows.length === planned,
      humanReview: review?.human === true && reviewed === planned,
      criticalClean:
        defectsFound.length === 0 &&
        rows.every(
          ({ id, caseId }) =>
            !criticalCases.has(caseId) || grades.get(id)?.turns.every(({ criticalPassed }) => criticalPassed === true),
        ),
      isolationPassed: isolationPassed === true,
    };
    const gate = { ...sharedGates, liveOnly: rows.length > 0 && rows.every((row) => row.origin === "live") };
    const checksPassed = Object.values(sharedGates).every(Boolean);
    const usage = rows.map((row) => row.usage);
    const spendNanoUsd = knownSum(usage.map((row) => row.spendNanoUsd))!;
    const fixed = costs[arm];
    need(
      fixed &&
        [fixed.inputBytes, fixed.wikiBytes, fixed.buildNanoUsd, fixed.refreshNanoUsd].every(
          (value) => value === null || whole(value),
        ),
      "Invalid corpus or Wiki costs.",
    );
    return {
      planned,
      observed: rows.length,
      reviewed,
      passing,
      trialShare: ratio(passing, planned),
      allPass,
      allPassShare: ratio(allPass, audit.cases.length),
      byCase,
      byKind: Object.fromEntries(
        ["count", "single-record", "cross-source"].map((kind) => {
          const cases = byCase.filter((row) => row.kind === kind);
          return [
            kind,
            {
              cases: cases.length,
              trials: cases.reduce((sum, row) => sum + row.observed, 0),
              passing: cases.reduce((sum, row) => sum + row.passing, 0),
            },
          ];
        }),
      ),
      defects: defectsFound,
      gate,
      ...(audit.kind === "release" && audit.studyMode === "rehearsal"
        ? { rehearsal: checksPassed ? ("passed" as const) : ("blocked" as const) }
        : {}),
      eligible: audit.kind === "release" && audit.studyMode === "live" && checksPassed && gate.liveOnly,
      costs: {
        ...fixed,
        readInputBytes: knownSum(usage.map((row) => row.inputBytes)),
        readWikiBytes: knownSum(usage.map((row) => row.wikiBytes)),
        p95Ms: p95(usage.map((row) => row.elapsedMs)),
        inputTokens: knownSum(usage.map((row) => row.inputTokens)),
        outputTokens: knownSum(usage.map((row) => row.outputTokens)),
        calls: knownSum(usage.map((row) => row.calls)),
        spendNanoUsd,
        costPerPassingNanoUsd: ratio(spendNanoUsd, passing),
        spendOnFailedTrialsNanoUsd: knownSum(
          rows.filter((row) => row.pass === false).map((row) => row.usage.spendNanoUsd),
        ),
      },
    };
  };
  const A = summarize("A");
  const B = summarize("B");
  const comparableQuality = A.eligible && B.eligible && A.allPass === B.allPass && A.passing === B.passing;
  const saving = comparableQuality ? A.costs.costPerPassingNanoUsd! - B.costs.costPerPassingNanoUsd! : null;
  const preferred =
    B.eligible &&
    (!A.eligible ||
      B.allPass > A.allPass ||
      (B.allPass === A.allPass && B.passing > A.passing) ||
      (saving !== null && saving > 0))
      ? "B"
      : A.eligible
        ? "A"
        : null;
  return {
    version: 1,
    kbId: audit.kbId,
    suiteDigest: audit.suiteDigest,
    candidateDigest: audit.candidateDigest,
    rubricDigest: audit.rubricDigest,
    blindDigest: packet.digest,
    outcomes: graded.map(({ id, pass, flags }) => ({ id, pass, flags })),
    ...(audit.kind === "release" ? { studyMode: audit.studyMode, approvalDigest: audit.approvalDigest } : {}),
    A,
    B,
    preferred,
    breakEven: breakEven(
      A.costs.buildNanoUsd === null || B.costs.buildNanoUsd === null
        ? null
        : B.costs.buildNanoUsd - A.costs.buildNanoUsd,
      A.costs.refreshNanoUsd === null || B.costs.refreshNanoUsd === null
        ? null
        : B.costs.refreshNanoUsd - A.costs.refreshNanoUsd,
      saving,
      comparableQuality,
    ),
  };
}
