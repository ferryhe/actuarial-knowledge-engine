import { contentDigest } from "../../../contracts/v1/src/index.ts";
import type { Claim } from "../../../contracts/v1/src/index.ts";
import { equal, integer, lastDay, object, requireCheck, VerifyError, word } from "./evidence.ts";
import type { Citation, Location, ObservedEvidence } from "./evidence.ts";
import { native, proposal, relationEvidence } from "./native.ts";
import type { BuildRequest, Conflict, Disposition, Relation } from "./native.ts";
import { assess, batchReview } from "./reviewer.ts";
import type { Assertion, PairedAssessment, ReviewChange, Reviewer } from "./reviewer.ts";

type Fragment = Assertion & {
  id: string;
  kind: "claim" | "question-support" | "patch" | "relation";
  evidenceIds: string[];
  asOf?: Claim["date"];
  sourceId?: string;
  questionId?: string;
  replaces?: string;
  targetId?: string;
  supportingClaimId?: string;
};
type Question = {
  id: string;
  prompt: string;
  missing: string;
  targets: Disposition["targets"];
  priority: Disposition["priority"];
  status: Disposition["status"];
  reason: string;
  acceptedClaimIds: string[];
  acceptedEvidenceIds: string[];
  questionEvidenceIds: string[];
  value?: string;
  asOf?: Claim["date"];
  missingItem?: Disposition["missingItem"];
};
type ReviewNote = {
  id: string;
  action: string;
  status: string;
  rank: number;
  reason: string;
  affectedIds: string[];
  evidenceIds: string[];
  batchId?: string;
  sourceId?: string;
  acceptedId?: string;
  sides?: { value: string; claimIds: string[]; evidenceIds: string[] }[];
};
type Support = {
  fragment: Fragment;
  observations: ObservedEvidence[];
  value: string;
  native?: true;
  alternatives?: boolean;
};
type Graded = Awaited<ReturnType<typeof assess>>;
const sorted = <T extends { id: string }>(rows: Iterable<T>) =>
  [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id === b.id ? 0 : 1));
const ids = (observations: ObservedEvidence[]) => [...new Set(observations.map(({ citation }) => citation.id))].sort();
const effectiveDateField = /^(?:confirmed-)?effective-date$/;
const calendarField = /^(?:(?:confirmed-)?effective-date|(?:consultation-)?comment-(?:deadline|close))$/;
const dateUnits = /(?:month|year|day)(?:(?:,\s*(?:and\s+)?|\s+and\s+)(?:year|month|day))*/u.source;
const requestedDateUnits = new RegExp(
  "\\b(?:which|what)\\s+(?:(?:is|was)\\s+the\\s+(?:confirmed\\s+)?effective\\s+|(?:calendar\\s+)?)(" +
    dateUnits +
    ")\\b|\\(\\s*(" +
    dateUnits +
    ")\\s*\\)",
  "giu",
);
const denominatorAmount = /(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/u.source;
const leadingDenominator = new RegExp("^" + denominatorAmount + "(?=\\s|$)", "u");
const denominatorRange = new RegExp(
  "^\\s*" + denominatorAmount + "\\s*[-–—]\\s*" + denominatorAmount + "(?=\\s|$)",
  "u",
);
function comparisonValue(text: string, field?: string) {
  const value = text.normalize("NFC").trim().toLowerCase().replace(/\s+/gu, " ");
  if (field === "denominator")
    return value.replace(leadingDenominator, (amount) => {
      const [whole, digits] = amount.replaceAll(",", "").split(".");
      const fraction = digits?.replace(/0+$/u, "");
      return fraction ? whole + "." + fraction : whole;
    });
  if (field === "period") return value.replace(/^calendar year (\d{4})$/u, "$1");
  if (!field || !calendarField.test(field)) return value;
  const date = value.replace(/^(?:on or before|no later than|by|on)\s+/u, "");
  if (lastDay(date)) return date;
  const numeric = /^(\d{4})年(\d{1,2})月(?:(\d{1,2})日)?$/u.exec(date);
  if (numeric) {
    const iso = numeric
      .slice(1)
      .filter(Boolean)
      .map((part) => part.padStart(2, "0"))
      .join("-");
    return lastDay(iso) ? iso : value;
  }
  const words = /^(?:(\d{1,2})\s+)?([a-z]{3,9})\.?\s+(?:(\d{1,2}),\s+)?([1-9]\d{3})$/u.exec(date);
  if (!words || (words[1] && words[3])) return value;
  const [, leadingDay, month, trailingDay, year] = words;
  const day = Number(leadingDay ?? trailingDay ?? 1);
  const parsed = new Date(month + " " + day + ", " + year + " UTC");
  if (parsed.getUTCDate() !== day) return value;
  const knownMonth = (["long", "short"] as const).some(
    (length) => parsed.toLocaleString("en-US", { month: length, timeZone: "UTC" }).toLowerCase() === month,
  );
  return knownMonth ? parsed.toISOString().slice(0, leadingDay || trailingDay ? 10 : 7) : value;
}

function dateAlternatives(field: string, value: string) {
  if (!calendarField.test(field)) return false;
  if (value.split(/\bor\b|或/iu).filter((option) => /\d/u.test(option)).length > 1) return true;
  const dates = value.split(/\band\b/iu);
  return dates.length > 1 && dates.every((date) => !!lastDay(comparisonValue(date, field)));
}

function effectiveDatePrecision({ missing, prompt }: Disposition) {
  if (!effectiveDateField.test(missing)) return;
  const requested = Array.from(prompt.matchAll(requestedDateUnits), ([, direct, format]) => direct ?? format).join(" ");
  if (
    /\bday\b/iu.test(requested) ||
    /\b(?:which|what)\s+(?:(?:is|was)\s+the\s+)?(?:exact\s+)?(?:effective\s+)?(?:day|date)\b/iu.test(prompt) ||
    /哪(?:一)?[天日]|几月几[日号]|生效年月日/u.test(prompt)
  )
    return 10;
  if (/\bmonth\b/iu.test(requested) || /生效(?:的)?月份|哪(?:一)?个?月|何月/u.test(prompt)) return 7;
  if (/\byear\b/iu.test(requested) || /生效(?:的)?年份|哪(?:一)?年|何年/u.test(prompt)) return 4;
  return 10;
}

function dateAtPrecision(value: string, field: string, precision?: number) {
  const date = comparisonValue(value, field);
  if (date.length >= (precision ?? 0) && lastDay(date)) return date.slice(0, precision);
}

function questionValueKey(value: string, field: string, precision?: number) {
  return (precision && dateAtPrecision(value, field, precision)) || comparisonValue(value, field);
}

function incompatibleEffectiveDates<T extends { value: string }>(proofs: T[], field: string, precision?: number) {
  if (!precision) return [];
  const dates = proofs.flatMap((proof) => {
    const date = dateAtPrecision(proof.value, field);
    return date ? [{ proof, date: date.slice(0, precision) }] : [];
  });
  // After capping precision to the question, a shorter date is compatible with every date that starts with it.
  return dates
    .filter(({ date }) => dates.some(({ date: other }) => !date.startsWith(other) && !other.startsWith(date)))
    .map(({ proof }) => proof);
}

function completeAnswer(field: string, value: string, precision?: number) {
  if (calendarField.test(field)) return !!dateAtPrecision(value, field, precision);
  if (field !== "denominator") return true;
  const valueWithoutAgeRange = value.replace(/\baged\s+(?:\d+\s+to\s+\d+|between\s+\d+\s+and\s+\d+)\b/giu, "aged");
  return !denominatorRange.test(value) && !/\b(?:or|between)\b|\d.*\b(?:and|to)\b.*\d/iu.test(valueWithoutAgeRange);
}

const knownDimension = (term: unknown): term is string =>
  word(term) && !/^(?:unknown|n\/a|未明确|未知)$/iu.test(term.trim());

const projectionDimensions = [
  "metric",
  "units",
  "denominator",
  "geography",
  "population",
  "period",
  "baseline",
  "scenario",
];
const projectionValue = new RegExp("^[+-]?" + denominatorAmount + "$", "u");
function projectedMeasurement(statement: Assertion) {
  const {
    value,
    kind,
    role,
    status,
    "fact-role": factRole,
    "fact-status": factStatus,
    "recorded-as-of": _recordedAsOf,
    ...dimensions
  } = statement.dimensions ?? {};
  const measurementStatus = factStatus ?? status ?? (/\bprojected\b/iu.test(statement.text) ? "projected" : "");
  if (
    (kind && kind !== "metric") ||
    comparisonValue(measurementStatus) !== "projected" ||
    !word(value) ||
    !projectionValue.test(value) ||
    !projectionDimensions.every((key) => knownDimension(dimensions[key])) ||
    !Object.values(dimensions).every(knownDimension)
  )
    return;
  const basis = Object.fromEntries(
    Object.entries(dimensions).map(([key, term]) => [
      key,
      comparisonValue(term, key === "denominator" || key === "period" ? key : undefined),
    ]),
  );
  const magnitude = comparisonValue(value.replace(/^[+-]/u, ""), "denominator").replace(/^0+(?=\d)/u, "");
  const amount = value.startsWith("-") && magnitude !== "0" ? "-" + magnitude : magnitude;
  return {
    kind: "projection_pair" as const,
    key: contentDigest(basis),
    role: comparisonValue(factRole ?? role ?? ""),
    amount,
    value,
  };
}

function confirmedEffectiveDate(statement: Assertion) {
  const {
    kind,
    role,
    status,
    endpoint,
    "effective-date": effectiveDate,
    "confirmed-effective-date": confirmedDate,
    "fact-role": factRole,
    "fact-status": factStatus,
    "recorded-as-of": _recordedAsOf,
    ...basis
  } = statement.dimensions ?? {};
  const dateRole = comparisonValue(factRole ?? role ?? "");
  const applicability = comparisonValue(factStatus ?? status ?? "");
  if (
    (kind && kind !== "claim") ||
    !effectiveDateField.test(dateRole) ||
    !["confirmed", "adopted", "in-force"].includes(applicability) ||
    ![basis.issuer, basis.instrument, basis.jurisdiction].every(knownDimension) ||
    !Object.values(basis).every(knownDimension)
  )
    return;
  const dates = [endpoint, effectiveDate, confirmedDate].filter((date) => date !== undefined);
  const value = dates[0];
  if (!value || dates.some((date) => /^(?:on or before|no later than|by)\s/iu.test(date.trim()))) return;
  const amount = comparisonValue(value, dateRole);
  if (!amount || lastDay(amount) !== amount || dates.some((date) => comparisonValue(date, dateRole) !== amount)) return;
  const context = Object.fromEntries(Object.entries(basis).map(([key, term]) => [key, comparisonValue(term)]));
  return {
    kind: "effective_date_pair" as const,
    key: contentDigest(["effective-date", context]),
    role: "effective-date",
    amount,
    value,
  };
}

function assertion(claim: Claim): Assertion {
  const data = proposal(claim);
  const details = object(data.details) ? data.details : {};
  return {
    text: claim.text,
    dimensions: {
      ...Object.fromEntries(
        Object.entries(details).map(([key, value]) => [key, Array.isArray(value) ? value.join(" / ") : String(value)]),
      ),
      "fact-role": String(data.role),
      "fact-status": String(data.status),
      ...(claim.date.status === "known" ? { "recorded-as-of": claim.date.value } : {}),
    },
  };
}

function questionAssertion(question: Disposition, value: string, dimensions: Record<string, string> = {}): Assertion {
  return { text: value, dimensions: { ...dimensions, question: question.prompt, "requested-field": question.missing } };
}

export async function reviewBuild(request: BuildRequest, reviewer: Reviewer | undefined, base: string) {
  const data = await native(request, base);
  const { batches, claims, spans, dispositions, patches, relations, conflicts, nativeCitation } = data;
  const verdicts: ({ id: string; kind: string } & Graded)[] = [];
  const corrections: ReviewNote[] = [];
  const escalations: ReviewNote[] = [];
  const receipts = [];
  const ordered = [];
  const accepted = new Map<string, Fragment>();
  const checkedCitations = new Map<string, Citation>();
  const findingCitations = new Map<string, Citation>();
  const supports = new Map<string, Support[]>();
  const holds = new Set<string>();
  const heldRanges = new Map<string, Omit<Location, "sourceId">[]>();
  const withdrawn = new Set<string>();
  const withdrawnClaims = new Set<string>();
  const replacements = new Map<string, string>();
  const conflictingQuestions = new Set<string>();
  const rejectedProofSources = new Map<string, Set<string>>();
  let failed = false;

  const note = (rows: ReviewNote[], fields: Omit<ReviewNote, "id">) => {
    rows.push({ ...fields, id: contentDigest(fields) });
  };
  function retainFindingSources(observations: ObservedEvidence[]) {
    for (const { citation } of observations) findingCitations.set(citation.id, citation);
  }
  function rememberCitations(observations: ObservedEvidence[]) {
    for (const { citation } of observations) checkedCitations.set(citation.id, citation);
  }
  function accept(fragment: Fragment, observations: ObservedEvidence[]) {
    rememberCitations(observations);
    accepted.set(fragment.id, fragment);
  }
  async function grade(
    id: string,
    kind: string,
    statement: Assertion,
    observations: ObservedEvidence[],
    reviewedClaim?: Assertion,
    options?: { reportsConflict?: true; alternatives?: boolean; pair?: PairedAssessment; coarseDate?: true },
  ) {
    rememberCitations(observations);
    const result = await assess(
      request.scope,
      reviewer,
      statement,
      observations.map((observed) => ({ observed })),
      reviewedClaim,
      options?.alternatives,
      options?.pair,
      options?.coarseDate,
    );
    verdicts.push({ id, kind, ...result });
    if (result.verdict !== "supported" && !(options?.reportsConflict && result.verdict === "conflicting")) {
      const references = new Set(result.references.map(({ id }) => id));
      retainFindingSources(observations.filter(({ citation }) => references.has(citation.id)));
      note(escalations, {
        action: kind,
        status: result.verdict,
        rank: result.verdict === "unavailable" || result.verdict === "conflicting" ? 1 : 2,
        affectedIds: [id],
        reason: result.reason,
        evidenceIds: [...references].sort(),
      });
    }
    if (result.verdict === "unavailable") failed = true;
    return result;
  }

  async function confirmsCoarseEffectiveDate(
    question: Disposition | undefined,
    result: Graded,
    id: string,
    statement: Assertion,
    observations: ObservedEvidence[],
    reviewedClaim?: Assertion,
  ) {
    if (!question || result.verdict !== "limited") return false;
    const precision = effectiveDatePrecision(question);
    const date = precision && dateAtPrecision(statement.text, question.missing);
    if (!date || date.length >= precision) return false;
    const assessment = await grade(
      contentDigest([id, "stated_date_precision"]),
      "stated_date_precision",
      statement,
      observations,
      reviewedClaim,
      { coarseDate: true },
    );
    return assessment.verdict === "supported";
  }

  const cite = (claim: Claim) => claim.evidenceIds.map((id) => data.observe(spans.get(id)!));
  const addSupport = (support: Support) => {
    const questionId = support.fragment.questionId!;
    const pending = supports.get(questionId) ?? [];
    pending.push(support);
    supports.set(questionId, pending);
  };
  const evidenceAvailable = ({ citation }: ObservedEvidence) =>
    !withdrawn.has(citation.id) &&
    !holds.has(citation.id) &&
    !heldRanges
      .get(citation.sourceId)
      ?.some((part) => part.field === citation.field && part.start < citation.end && citation.start < part.end);
  const eligible = (observations: ObservedEvidence[]) =>
    observations.length > 0 && observations.every(evidenceAvailable);
  function holdRanges(sourceId: string, ranges: Omit<Location, "sourceId">[]) {
    const held = heldRanges.get(sourceId) ?? [];
    held.push(...ranges);
    heldRanges.set(sourceId, held);
  }
  function supportingReplacement(claimId: string, original: ObservedEvidence[]) {
    const id = replacements.get(claimId);
    const fragment = id && accepted.get(id);
    if (
      !fragment ||
      holds.has(claimId) ||
      holds.has(fragment.id) ||
      withdrawnClaims.has(claimId) ||
      original.some(({ citation }) => withdrawn.has(citation.id) || holds.has(citation.id))
    )
      return;
    const observations = fragment.evidenceIds.map((id) => nativeCitation(checkedCitations.get(id)!));
    if (!eligible(observations)) return;
    return { fragment, observations, assertion: { text: fragment.text, dimensions: fragment.dimensions } };
  }

  for (const [batchId, { draft, parts }] of batches) {
    const sourceId = draft.source.id;
    const related = [...dispositions.values()].filter(
      (row) =>
        row.relatedSourceIds.includes(sourceId) ||
        row.sourceEvidence.some((ref) => ref.sourceId === sourceId) ||
        row.answer?.evidence.some((ref) => ref.sourceId === sourceId) ||
        row.trace.some((step) => step.sourceId === sourceId),
    );
    const relatedIds = new Set(related.map((row) => row.id));
    const relatedSources = new Set(
      related.flatMap(({ relatedSourceIds, sourceEvidence, answer }) => [
        ...relatedSourceIds,
        ...sourceEvidence.map((ref) => ref.sourceId),
        ...(answer?.evidence ?? []).map((ref) => ref.sourceId),
      ]),
    );
    const relatedRelations = [...relations.values()].filter((row) =>
      relationEvidence(row).some((ref) => ref.sourceId === sourceId),
    );
    const relatedConflicts = [...conflicts.values()].filter(
      (row) =>
        relatedIds.has(row.questionId ?? "") ||
        row.sides.some((side) => side.evidence.some((ref) => ref.sourceId === sourceId)),
    );
    for (const ref of relatedRelations.flatMap(relationEvidence)) relatedSources.add(ref.sourceId);
    for (const ref of relatedConflicts.flatMap((row) => row.sides.flatMap((side) => side.evidence)))
      relatedSources.add(ref.sourceId);
    const context = {
      batchId,
      sourceId,
      sourceDigest: draft.source.digest,
      partOrder: draft.parts,
      schema: data.schema,
      draft,
      relatedDraft: [...batches.values()]
        .map(({ draft: other }) => other)
        .filter(
          (other) => other.batchId !== batchId && (other.source.id === sourceId || relatedSources.has(other.source.id)),
        ),
      resolutions: related,
      patches: [...patches.values()].filter((patch) => relatedIds.has(patch.questionId)),
      relations: relatedRelations,
      conflicts: relatedConflicts,
    };
    const result = await batchReview(request.scope, reviewer, context, parts);
    const expected = parts.map(({ citation }, index) => ({
      partId: draft.parts[index].id,
      tail: Array.from(citation.quote).slice(-16).join(""),
    }));
    const returned = result.value?.reads ?? [];
    const returnedByPart = new Map(returned.map(({ partId, tail }) => [partId, tail]));
    const verified = expected.filter(({ partId, tail }) => returnedByPart.get(partId) === tail);
    const complete =
      !!result.value &&
      returned.length === returnedByPart.size &&
      returned.length === expected.length &&
      verified.length === expected.length;
    receipts.push({
      batchId,
      sourceId,
      sourceDigest: draft.source.digest,
      requestDigest: result.requestDigest,
      parts: draft.parts,
      verifiedPartIds: verified.map(({ partId }) => partId),
      covered: complete,
      status: complete ? "complete" : "failed",
      reason: complete ? "" : result.reason || "incomplete_review_reads",
    });
    if (complete && result.value)
      ordered.push({ draft, relatedDraft: context.relatedDraft, changes: result.value.changes });
    else {
      failed = true;
      note(escalations, {
        action: "batch",
        status: "unavailable",
        rank: 1,
        affectedIds: [batchId],
        batchId,
        sourceId,
        reason: result.reason || "incomplete_review_reads",
        evidenceIds: [],
      });
    }
  }

  const questionRows: Question[] = [];
  const gradedChanges: {
    change: ReviewChange;
    correction: Omit<ReviewNote, "id" | "status">;
    observations: ObservedEvidence[];
    fragment: Fragment;
    alternatives: boolean;
  }[] = [];

  if (!failed) {
    const originalCitations = [
      ...[...dispositions.values()].flatMap((row) => row.answer?.evidence ?? []),
      ...[...conflicts.values()].flatMap((row) => row.sides.flatMap((side) => side.evidence)),
    ];
    for (const { draft, relatedDraft, changes } of ordered) {
      const localClaims = new Set(draft.claims.map(({ id }) => id));
      const relatedClaims = new Map(
        relatedDraft.flatMap(({ claims }) => claims.map((claim) => [claim.id, claim] as const)),
      );
      const localSpans = new Map(draft.evidence.map((span) => [span.id, data.observe(span)]));
      for (const reference of originalCitations) {
        if (
          reference.sourceId === draft.source.id &&
          draft.parts.some(
            (part) => part.field === reference.field && part.start < reference.end && reference.start < part.end,
          )
        ) {
          localSpans.set(reference.id, nativeCitation(reference));
        }
      }
      for (const change of changes) {
        const { action, targetId, reason, rank, text, dimensions } = change;
        const correction = {
          action,
          reason,
          rank,
          affectedIds: targetId ? [targetId] : [draft.batchId],
          batchId: draft.batchId,
          sourceId: draft.source.id,
          evidenceIds: [] as string[],
        };
        try {
          requireCheck(
            ["add", "replace", "withdraw", "flag", "support"].includes(action) &&
              word(reason) &&
              integer(rank) &&
              rank >= 1 &&
              rank <= 3 &&
              dimensions.every(({ key, value }) => word(key) && word(value)) &&
              new Set(dimensions.map(({ key }) => key)).size === dimensions.length,
            "invalid_review_change",
          );
          const observations = change.citations.map((reference) => {
            requireCheck(
              reference.sourceId === draft.source.id &&
                draft.parts.some(
                  (part) =>
                    part.field === reference.field && part.start <= reference.start && reference.end <= part.end,
                ),
              "review_change_source",
            );
            const source = data.observe(reference);
            requireCheck(reference.quote === source.citation.quote, "review_change_quote");
            return source;
          });
          rememberCitations(observations);
          correction.evidenceIds = ids(observations);
          if (action === "flag") {
            const relatedClaim = relatedClaims.get(targetId);
            if (relatedClaim && !localClaims.has(targetId)) {
              const original = cite(relatedClaim).find(
                ({ citation }) => citation.id === proposal(relatedClaim).primaryEvidenceId,
              );
              requireCheck(rank === 1 && observations.length && original, "review_flag_target");
              const proof = [original, ...observations];
              const assessment = await grade(
                contentDigest([draft.batchId, targetId, ids(proof)]),
                "flag",
                assertion(relatedClaim),
                proof,
                undefined,
                { reportsConflict: true },
              );
              if (assessment.verdict !== "conflicting") {
                note(corrections, { ...correction, status: "rejected", reason: "counterevidence_not_confirmed" });
                continue;
              }
              const checked = new Set(assessment.references.map(({ id }) => id));
              const conflicting = proof.filter(({ citation }) => checked.has(citation.id));
              holds.add(targetId);
              for (const { citation } of conflicting) holdRanges(citation.sourceId, [citation]);
              retainFindingSources(conflicting);
              note(escalations, { ...correction, status: "open", evidenceIds: ids(conflicting) });
              continue;
            }
            requireCheck(
              !targetId ||
                localClaims.has(targetId) ||
                localSpans.has(targetId) ||
                dispositions.get(targetId)?.relatedSourceIds.includes(draft.source.id) ||
                [...patches.values(), ...relations.values(), ...conflicts.values()].some(
                  (row) =>
                    row.id === targetId &&
                    ("sides" in row
                      ? row.sides.flatMap((side) => side.evidence)
                      : "field" in row
                        ? row.evidence
                        : relationEvidence(row)
                    ).some((ref) => ref.sourceId === draft.source.id),
                ),
              "review_flag_target",
            );
            retainFindingSources(observations);
            if (rank === 1) {
              if (targetId) {
                holds.add(targetId);
                const target = localSpans.get(targetId);
                const disagreement = conflicts.get(targetId);
                const held = target
                  ? [target]
                  : (disagreement?.sides.flatMap((side) => side.evidence.map(nativeCitation)) ?? []);
                for (const { citation } of held) holdRanges(citation.sourceId, [citation]);
                retainFindingSources(held);
                correction.evidenceIds = ids([...observations, ...held]);
              } else {
                for (const id of localClaims) holds.add(id);
                holdRanges(draft.source.id, draft.parts);
              }
            }
            note(escalations, { ...correction, status: "open" });
            continue;
          }
          if (action === "withdraw") {
            requireCheck(localClaims.has(targetId) || localSpans.has(targetId), "review_withdraw_target");
            retainFindingSources(observations);
            const linkedClaims = localClaims.has(targetId)
              ? [claims.get(targetId)!]
              : draft.claims.filter((claim) => claim.evidenceIds.includes(targetId));
            const withdrawnSpan = localSpans.get(targetId);
            const checks = linkedClaims.map((claim) => ({ assertion: assertion(claim), facts: cite(claim) }));
            if (!checks.length && withdrawnSpan) {
              // A question-only anchor can carry a proposed answer without any draft claim.
              for (const row of dispositions.values())
                if (row.answer?.evidence.some(({ id }) => id === targetId)) {
                  const sameOriginal = row.answer.evidence.filter(
                    (ref) => ref.sourceId === withdrawnSpan.citation.sourceId,
                  );
                  checks.push({
                    assertion: questionAssertion(row, row.answer.value),
                    facts: sameOriginal.map(nativeCitation),
                  });
                }
            }
            const verdicts = [];
            for (const check of checks) {
              const facts = new Map([...check.facts, ...observations].map((entry) => [entry.citation.id, entry]));
              verdicts.push((await grade(targetId, "withdrawal", check.assertion, [...facts.values()])).verdict);
            }
            const remove =
              verdicts.length > 0 &&
              verdicts.every(
                (verdict) => verdict === "unsupported" || verdict === "limited" || verdict === "conflicting",
              );
            if (remove) {
              if (withdrawnSpan) withdrawn.add(targetId);
              else withdrawnClaims.add(targetId);
            }
            note(corrections, { ...correction, status: remove ? "accepted" : "rejected" });
            continue;
          }
          const target = action === "support" ? dispositions.get(targetId) : undefined;
          requireCheck(
            word(text) &&
              observations.length &&
              (action === "add" ? !targetId : action === "replace" ? localClaims.has(targetId) : !!target),
            "review_change_target",
          );
          const details = Object.fromEntries(dimensions.map(({ key, value }) => [key, value]));
          const candidate = target ? questionAssertion(target, text, details) : { text, dimensions: details };
          const proof = {
            ...candidate,
            kind: target ? ("question-support" as const) : ("claim" as const),
            evidenceIds: ids(observations),
            sourceId: draft.source.id,
            asOf: data.sources.get(draft.source.id)!.date,
            ...(target ? { questionId: target.id } : {}),
            ...(action === "replace" ? { replaces: targetId } : {}),
          };
          const id = contentDigest(proof);
          const alternatives = !!target && dateAlternatives(target.missing, text);
          const outcome = await grade(id, action, candidate, observations, undefined, { alternatives });
          if (
            outcome.verdict === "supported" ||
            (alternatives && outcome.verdict === "limited") ||
            (await confirmsCoarseEffectiveDate(target, outcome, id, candidate, observations))
          ) {
            gradedChanges.push({ change, correction, observations, fragment: { ...proof, id }, alternatives });
          } else note(corrections, { ...correction, status: "rejected", reason: outcome.verdict });
        } catch (error) {
          if (!(error instanceof VerifyError)) throw error;
          note(corrections, { ...correction, status: "rejected", reason: error.code });
        }
      }
    }

    for (const { change, correction, observations, fragment, alternatives } of gradedChanges) {
      if (change.action === "replace" && holds.has(change.targetId)) {
        note(corrections, { ...correction, status: "withheld", reason: "claim_held" });
        continue;
      }
      if (!eligible(observations)) {
        note(corrections, { ...correction, status: "withheld", reason: "evidence_withheld" });
        continue;
      }
      if (
        change.action === "replace" &&
        replacements.has(change.targetId) &&
        replacements.get(change.targetId) !== fragment.id
      ) {
        holds.add(change.targetId);
        accepted.delete(replacements.get(change.targetId)!);
        note(escalations, { ...correction, status: "conflicting", rank: 1 });
        note(corrections, { ...correction, status: "withheld", reason: "conflicting_replacements" });
        continue;
      }
      if (change.action === "support") addSupport({ fragment, observations, value: change.text, alternatives });
      else accept(fragment, observations);
      if (change.action === "replace") replacements.set(change.targetId, fragment.id);
      note(corrections, { ...correction, status: "accepted", acceptedId: fragment.id });
    }

    for (const claim of claims.values()) {
      if (holds.has(claim.id) || withdrawnClaims.has(claim.id) || replacements.has(claim.id)) continue;
      const observations = cite(claim);
      if (!eligible(observations)) continue;
      const statement = assertion(claim);
      if ((await grade(claim.id, "draft_claim", statement, observations)).verdict === "supported") {
        accept(
          {
            ...statement,
            id: claim.id,
            kind: "claim",
            evidenceIds: ids(observations),
            asOf: claim.date,
            sourceId: String(proposal(claim).sourceId),
          },
          observations,
        );
      }
    }

    async function assessSides(row: Conflict, question?: Disposition) {
      if (holds.has(row.id)) return [];
      const verified = [];
      for (const [index, side] of row.sides.entries()) {
        const claimId = side.claimId ?? side.draftClaimId;
        const original = side.evidence.map(nativeCitation);
        const replacement = claimId && !accepted.has(claimId) ? supportingReplacement(claimId, original) : undefined;
        if (claimId && !accepted.has(claimId) && !replacement) continue;
        const observations = replacement?.observations ?? original;
        if (!eligible(observations)) continue;
        const statement = question
          ? questionAssertion(question, side.value)
          : {
              text: side.value,
              dimensions: object(row.basis)
                ? Object.fromEntries(Object.entries(row.basis).map(([key, value]) => [key, String(value)]))
                : {},
            };
        const alternatives = !!question && !completeAnswer(question.missing, side.value);
        const id = contentDigest([row.id, index]);
        const assessment = await grade(id, "conflict_side", statement, observations, replacement?.assertion, {
          alternatives,
        });
        if (
          assessment.verdict === "supported" ||
          (alternatives && assessment.verdict === "limited") ||
          (await confirmsCoarseEffectiveDate(question, assessment, id, statement, observations, replacement?.assertion))
        ) {
          const claimIds = [...new Set([claimId, replacement?.fragment.id].filter((id): id is string => !!id))];
          verified.push({
            statement,
            value: side.value,
            asOf: replacement?.fragment.asOf ?? side.asOf,
            observations,
            claimIds,
            supportingClaimId: replacement?.fragment.id ?? claimId,
          });
        }
      }
      return verified;
    }

    function recordDisagreement(
      row: Pick<Conflict, "id" | "kind" | "questionId">,
      verified: { value: string; claimIds: string[]; observations: ObservedEvidence[] }[],
    ) {
      const observations = verified.flatMap((side) => side.observations);
      retainFindingSources(observations);
      const sides = verified.map(({ value, claimIds, observations }) => ({
        value,
        claimIds,
        evidenceIds: ids(observations),
      }));
      const affectedIds = [
        ...new Set([row.id, ...(row.questionId ? [row.questionId] : []), ...sides.flatMap((side) => side.claimIds)]),
      ];
      note(escalations, {
        action: row.kind,
        status: "conflicting",
        rank: 1,
        affectedIds,
        reason: "independent_sources_disagree",
        evidenceIds: ids(observations),
        sides,
      });
    }

    // Reuse a supersession assessment if the comparison needed it before the final relation pass.
    const relationGrades = new Map<string, Graded>();
    async function supportedRelation(row: Relation) {
      if (
        holds.has(row.id) ||
        (row.claimId && !accepted.has(row.claimId)) ||
        (claims.has(row.subjectId) && !accepted.has(row.subjectId))
      )
        return;
      const observations = relationEvidence(row).map(nativeCitation);
      if (!eligible(observations)) return;
      const original = claims.get(row.claimId ?? row.subjectId);
      const statement = {
        text: original?.text ?? row.predicate,
        dimensions: {
          predicate: row.predicate,
          subjectId: row.subjectId,
          objectId: row.objectId,
          ...(original ? assertion(original).dimensions : {}),
        },
      };
      const result = relationGrades.get(row.id) ?? (await grade(row.id, "relation", statement, observations));
      relationGrades.set(row.id, result);
      if (result.verdict === "supported") return { statement, observations };
    }

    const disputedClaims = new Set<string>();
    const disputedObservations: ObservedEvidence[] = [];
    const recovered = new Set(
      gradedChanges.filter(({ change }) => change.action === "add").map(({ fragment }) => fragment.id),
    );
    const comparableClaims = new Map<
      string,
      {
        fragment: Fragment;
        kind: PairedAssessment["kind"];
        role: string;
        amount: string;
        value: string;
        anchors: string[];
        changed: boolean;
      }[]
    >();
    for (const id of [...claims.keys(), ...recovered]) {
      const draft = claims.get(id);
      if (draft && draft.date.status !== "known") continue;
      const draftKind = draft && proposal(draft).kind;
      const original = accepted.get(id);
      const replacement =
        draft && !original && replacements.has(id) ? supportingReplacement(id, cite(draft)) : undefined;
      const fragment = original ?? replacement?.fragment;
      if (!fragment) continue;
      const primary = draft && !replacement && proposal(draft).primaryEvidenceId;
      if (draft && !replacement && !fragment.evidenceIds.includes(String(primary))) continue;
      const comparison =
        (!draft || draftKind === "metric" ? projectedMeasurement(fragment) : undefined) ??
        (!draft || draftKind === "claim" ? confirmedEffectiveDate(fragment) : undefined);
      if (!comparison) continue;
      const { key, ...terms } = comparison;
      const group = comparableClaims.get(key) ?? [];
      group.push({
        fragment,
        ...terms,
        anchors: primary ? [String(primary)] : fragment.evidenceIds,
        changed: Boolean(replacement) || recovered.has(id),
      });
      comparableClaims.set(key, group);
    }
    for (const group of comparableClaims.values()) {
      for (const [index, left] of group.entries())
        for (const right of group.slice(index + 1)) {
          if (
            (!left.changed && !right.changed) ||
            left.fragment.sourceId === right.fragment.sourceId ||
            left.amount === right.amount ||
            (left.role && right.role && left.role !== right.role)
          )
            continue;
          if (left.kind === "effective_date_pair") {
            const sources = new Set([left.fragment.sourceId, right.fragment.sourceId]);
            const version = [...relations.values()].find(
              (row) =>
                row.predicate === "supersedes" &&
                row.newer &&
                row.older &&
                row.newer.evidence.sourceId !== row.older.evidence.sourceId &&
                sources.has(row.newer.evidence.sourceId) &&
                sources.has(row.older.evidence.sourceId),
            );
            if (version && (await supportedRelation(version))) continue;
          }
          const sides = [left, right].map(({ fragment, value, anchors }) => ({
            value,
            claimIds: [fragment.id],
            observations: anchors.map((id) => nativeCitation(checkedCitations.get(id)!)),
          }));
          const observations = sides.flatMap((side) => side.observations);
          const id = contentDigest([left.kind, left.fragment.id, right.fragment.id]);
          const { text, dimensions } = left.fragment;
          const pairedClaim = { text: right.fragment.text, dimensions: right.fragment.dimensions };
          const assessment = await grade(id, left.kind, { text, dimensions }, observations, undefined, {
            reportsConflict: true,
            pair: { claim: pairedClaim, kind: left.kind },
          });
          if (assessment.verdict !== "conflicting") continue;
          const checked = new Set(assessment.references.map(({ id }) => id));
          const confirmed = sides.map((side) => ({
            ...side,
            observations: side.observations.filter(({ citation }) => checked.has(citation.id)),
          }));
          recordDisagreement({ id, kind: "draft_disagreement" }, confirmed);
          disputedObservations.push(...confirmed.flatMap((side) => side.observations));
          disputedClaims.add(left.fragment.id);
          disputedClaims.add(right.fragment.id);
        }
    }
    for (const row of conflicts.values()) {
      if (row.questionId) continue;
      const verified = await assessSides(row);
      if (new Set(verified.map(({ value }) => comparisonValue(value))).size < 2) continue;
      recordDisagreement(row, verified);
      for (const side of verified) for (const id of side.claimIds) disputedClaims.add(id);
    }
    for (const id of disputedClaims) {
      holds.add(id);
      accepted.delete(id);
    }
    for (const { citation } of disputedObservations) holdRanges(citation.sourceId, [citation]);

    for (const row of conflicts.values()) {
      const question = row.questionId && dispositions.get(row.questionId);
      if (!question) continue;
      const verified = await assessSides(row, question);
      const precision = effectiveDatePrecision(question);
      const comparable = precision
        ? verified.filter(
            ({ value }) =>
              completeAnswer(question.missing, value, precision) || dateAlternatives(question.missing, value),
          )
        : verified;
      const disputed = new Set(incompatibleEffectiveDates(verified, question.missing, precision));
      if (new Set(comparable.map(({ value }) => questionValueKey(value, question.missing, precision))).size > 1) {
        for (const side of comparable) disputed.add(side);
      }
      if (disputed.size) {
        conflictingQuestions.add(question.id);
        recordDisagreement(row, [...disputed]);
      } else if (row.kind === "resolution_disagreement" || row.kind === "resolution_ambiguity") {
        for (const { statement, asOf, observations, value, supportingClaimId } of verified) {
          const alternatives = dateAlternatives(question.missing, value);
          if (row.kind === "resolution_ambiguity" && !alternatives) continue;
          const body = {
            ...statement,
            kind: "question-support" as const,
            questionId: question.id,
            asOf,
            sourceId: observations[0].citation.sourceId,
            evidenceIds: ids(observations),
            ...(supportingClaimId ? { supportingClaimId } : {}),
          };
          addSupport({
            fragment: { ...body, id: contentDigest(body) },
            observations,
            value,
            native: true,
            alternatives,
          });
        }
      }
    }

    for (const row of relations.values()) {
      const supported = await supportedRelation(row);
      if (!supported) continue;
      const { statement, observations } = supported;
      accept({ ...statement, id: row.id, kind: "relation", evidenceIds: ids(observations) }, observations);
    }
    for (const row of dispositions.values()) {
      if (!row.answer || holds.has(row.id) || conflictingQuestions.has(row.id)) continue;
      const { answer } = row;
      const draft = answer.draftClaimId && claims.get(answer.draftClaimId);
      const unavailableDraftSource = draft && !accepted.has(draft.id) ? String(proposal(draft).sourceId) : undefined;
      const groups = new Map<string, ObservedEvidence[]>();
      for (const observed of answer.evidence.map(nativeCitation)) {
        const sourceId = observed.citation.sourceId;
        const group = groups.get(sourceId) ?? [];
        group.push(observed);
        groups.set(sourceId, group);
      }
      const removed = new Set<string>();
      rejectedProofSources.set(row.id, removed);
      const statement = questionAssertion(row, answer.value);
      async function verifyProof(observations: ObservedEvidence[], replacement?: Fragment) {
        const sourceId = observations[0].citation.sourceId;
        const asOf =
          replacement?.asOf ??
          (sourceId === answer.evidence[0].sourceId ? answer.asOf : data.sources.get(sourceId)!.date);
        const candidate = {
          ...statement,
          kind: "question-support" as const,
          questionId: row.id,
          sourceId,
          evidenceIds: ids(observations),
          asOf,
          ...(replacement ? { supportingClaimId: replacement.id } : {}),
        };
        const id = contentDigest(candidate);
        const outcome = await grade(
          id,
          "resolution",
          statement,
          observations,
          replacement ? { text: replacement.text, dimensions: replacement.dimensions } : undefined,
        );
        if (outcome.verdict !== "supported") return false;
        addSupport({ fragment: { ...candidate, id }, value: answer.value, observations, native: true });
        return true;
      }
      const complete: ObservedEvidence[][] = [];
      for (const [sourceId, group] of groups) {
        if (sourceId === unavailableDraftSource || group.some(({ citation }) => withdrawn.has(citation.id))) {
          removed.add(sourceId);
          continue;
        }
        const remaining = group.filter(evidenceAvailable);
        if (remaining.length) complete.push(remaining);
      }
      const replacement = draft && supportingReplacement(draft.id, groups.get(String(proposal(draft).sourceId)) ?? []);
      let supported = replacement ? await verifyProof(replacement.observations, replacement.fragment) : false;
      for (const group of complete) if (await verifyProof(group)) supported = true;
      // Some original answers require two fields from different sources together.
      if (!supported && complete.length > 1) await verifyProof(complete.flat());
    }
  }

  for (const row of dispositions.values()) {
    const proposed = supports.get(row.id) ?? [];
    const rejectedOriginals = rejectedProofSources.get(row.id);
    const eligibleProofs = proposed.filter(
      ({ fragment, observations, native }) =>
        eligible(observations) &&
        !holds.has(fragment.id) &&
        (native || observations.every(({ citation }) => !rejectedOriginals?.has(citation.sourceId))),
    );
    const unsettled = eligibleProofs.filter(({ alternatives }) => alternatives);
    const precision = effectiveDatePrecision(row);
    const surviving = eligibleProofs.filter(({ fragment, observations, value }) => {
      if (completeAnswer(row.missing, value, precision)) return true;
      retainFindingSources(observations);
      note(escalations, {
        action: "question_support",
        status: "limited",
        rank: 2,
        affectedIds: [row.id, fragment.id],
        reason: "no_single_supported_answer",
        evidenceIds: ids(observations),
      });
      return false;
    });
    const nativeSurvives = surviving.some((proof) => proof.native);
    const values = new Set(surviving.map(({ value }) => questionValueKey(value, row.missing, precision)));
    const disputed = new Set(incompatibleEffectiveDates(eligibleProofs, row.missing, precision));
    if (values.size > 1 || (surviving.length > 0 && unsettled.length > 0)) {
      for (const proof of [...surviving, ...unsettled]) disputed.add(proof);
    }
    const blocked = failed || holds.has(row.id) || conflictingQuestions.has(row.id) || disputed.size > 0;
    const { id, prompt, missing, targets, priority } = row;
    const question: Question = {
      id,
      prompt,
      missing,
      targets,
      priority,
      status: "still_open",
      reason: blocked
        ? failed
          ? "independent_review_incomplete"
          : "unresolved_review_finding"
        : row.status === "resolved"
          ? "support_withdrawn_or_narrowed"
          : row.reason,
      acceptedClaimIds: [],
      acceptedEvidenceIds: [],
      questionEvidenceIds: row.sourceEvidence.map(({ id }) => id),
    };
    retainFindingSources(row.sourceEvidence.map(nativeCitation));
    if (disputed.size) {
      const observations = [...disputed].flatMap((proof) => proof.observations);
      retainFindingSources(observations);
      note(escalations, {
        action: "question",
        status: "conflicting",
        rank: 1,
        affectedIds: [id],
        reason: "independent_sources_disagree",
        evidenceIds: ids(observations),
      });
    }
    if (!blocked && surviving.length) {
      question.status = "resolved";
      question.reason = nativeSurvives ? "independently_verified" : "independently_verified_new_support";
      const value = surviving[0].value;
      if (precision && precision < 10) {
        const originalAtPrecision = surviving.find(
          (proof) => comparisonValue(proof.value, missing).length === precision,
        );
        question.value = originalAtPrecision?.value ?? questionValueKey(value, missing, precision);
      } else question.value = value;
      question.asOf = surviving[0].fragment.asOf;
      question.acceptedClaimIds = surviving.map(({ fragment }) => fragment.id).sort();
      question.acceptedClaimIds = [...new Set(question.acceptedClaimIds)];
      question.acceptedEvidenceIds = ids(surviving.flatMap(({ observations }) => observations));
      for (const { fragment, observations } of surviving) accept(fragment, observations);
      for (const patch of patches.values()) {
        if (
          patch.questionId !== id ||
          holds.has(patch.id) ||
          (patch.target.kind === "claim" && !accepted.has(patch.target.id))
        )
          continue;
        const body = {
          kind: "patch" as const,
          text: question.value,
          questionId: id,
          targetId: patch.target.id,
          asOf: question.asOf,
          dimensions: { field: patch.field },
          evidenceIds: question.acceptedEvidenceIds,
        };
        // Preserve the native identity only when the original patch value and exact citations survived.
        const unchanged =
          (!patch.supportingClaimId || accepted.has(patch.supportingClaimId)) &&
          equal(ids(patch.evidence.map(nativeCitation)), question.acceptedEvidenceIds) &&
          patch.value === question.value;
        const fragment = {
          ...body,
          id: unchanged ? patch.id : contentDigest(body),
          ...(unchanged ? {} : { replaces: patch.id }),
        };
        accept(
          fragment,
          surviving.flatMap(({ observations }) => observations),
        );
        note(corrections, {
          action: "patch",
          affectedIds: [patch.id, id, patch.target.id],
          status: "accepted",
          rank: 2,
          reason: question.reason,
          evidenceIds: fragment.evidenceIds,
          acceptedId: fragment.id,
        });
      }
    } else if (!blocked && row.status === "unresolvable_in_scope") {
      question.status = row.status;
      question.missingItem = row.missingItem;
    }
    questionRows.push(question);
  }

  if (failed) accepted.clear();
  for (const [index, { id: _id, acceptedId, ...row }] of corrections.entries()) {
    if (row.status !== "accepted" || (!failed && (!acceptedId || accepted.has(acceptedId)))) continue;
    row.status = "withheld";
    corrections[index] = { ...row, id: contentDigest(row) };
  }
  const referenced = new Set([...accepted.values()].flatMap(({ evidenceIds }) => evidenceIds));
  const auditIds = new Set([
    ...[...corrections, ...escalations].flatMap(({ evidenceIds, sides }) => [
      ...evidenceIds,
      ...(sides ?? []).flatMap((side) => side.evidenceIds),
    ]),
    ...verdicts.flatMap(({ references }) => references.map(({ id }) => id)),
  ]);
  for (const id of auditIds) {
    if (referenced.has(id) || findingCitations.has(id)) continue;
    const citation = checkedCitations.get(id);
    requireCheck(citation, "audit_citation_missing");
    findingCitations.set(id, citation);
  }
  return {
    status: failed ? ("failed" as const) : ("ok" as const),
    coverage: { sources: data.sources.size, batches: batches.size, questions: questionRows.length },
    rows: {
      "corrections.jsonl": sorted(corrections),
      "escalations.jsonl": sorted(escalations),
      "verdicts.jsonl": verdicts,
      "reviewed-questions.jsonl": questionRows,
      "read-receipts.jsonl": receipts,
      "accepted-fragments.jsonl": sorted(accepted.values()),
      "accepted-citations.jsonl": sorted([...checkedCitations.values()].filter(({ id }) => referenced.has(id))),
      "finding-citations.jsonl": sorted(findingCitations.values()),
    },
  };
}
