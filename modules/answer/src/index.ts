import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  canonical,
  contentDigest,
  parseRequest,
  schemaDigest,
  scopeDigest,
  verifyArtifact,
  writeArtifact,
} from "../../../contracts/v1/src/index.ts";
import type { ArtifactIdentity, EvidenceSpan, Scope, ValidationRequest } from "../../../contracts/v1/src/index.ts";
import { VerifyError, openAnswerTurn } from "../../verify/src/index.ts";
import type { AnswerRequest } from "../../verify/src/index.ts";
import { bindBudget, criteria, draftFrom, planFrom, scopeStillActive, Stopped, TurnBudget } from "./model.ts";
import { assertOutputOutside } from "./output.ts";
import {
  bindReader,
  bindWiki,
  entitiesIn,
  hasMultipleEntities,
  hasOriginalSelector,
  hasSeparateSubject,
  isEllipticalFollowUp,
  needsPriorReference,
  queryLedger,
  readLimits,
} from "./reader.ts";
import { checked, clauseId, prepareAssertion, prepareComparison } from "./review.ts";
import type { AskOptions, AskRequest, Context, Result, Stop, Trace } from "./types.ts";

export type * from "./types.ts";

const sealed = new WeakMap<Result, { scope: Scope; digest: string }>();
const isDay = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/u.test(value) &&
  Number.isFinite(Date.parse(value + "T00:00:00Z")) &&
  new Date(value + "T00:00:00Z").toISOString().slice(0, 10) === value;

function identity(scope: Scope): ArtifactIdentity {
  return {
    version: 1,
    schema: "ake-contracts/v1",
    stage: "answer",
    implementationVersion: "1.0.0",
    kbId: scope.kbId,
    inputRevision: scope.inputRevision,
    scope,
    profileDigest: schemaDigest,
    schemaDigest,
    parents: [],
  };
}

function wireRequest(scope: Scope, trustedScope: Scope, artifactRoot: string): ValidationRequest {
  return { version: 1, schema: "ake-contracts/v1", expected: identity(scope), trustedScope, artifactRoot };
}

async function validateResult(result: Omit<Result, "digest">, scope: Scope, trusted: Scope, folder: string) {
  const evidence: EvidenceSpan[] = result.evidence.map(
    ({ id, receipt: { sourceId, sourceDigest, field, start, end } }) => ({
      id,
      kbId: scope.kbId,
      scopeDigest: scopeDigest(scope),
      sourceId,
      sourceDigest,
      field,
      start,
      end,
    }),
  );
  const report = await writeArtifact(
    join(folder, "contract"),
    identity(scope),
    contentDigest(result.answer).slice(0, 32),
    [
      { path: "answers.jsonl", schema: "Answer", rows: result.answer.answers },
      { path: "evidence.jsonl", schema: "EvidenceSpan", rows: evidence },
      { path: "calculations.jsonl", schema: "QueryReceipt", rows: result.calculations.map(({ receipt }) => receipt) },
    ],
  );
  await verifyArtifact(
    { ...wireRequest(scope, trusted, "contract"), expectedContentDigest: report.contentDigest },
    folder,
  );
}

const limitations: Record<Exclude<Stop, "complete">, [string, string | null]> = {
  reset: ["Conversation context cleared.", null],
  ambiguous_reference: ["Which organization, document, or event do you mean?", null],
  revoked: ["Access to this snapshot was withdrawn.", null],
  denied: ["The selected snapshot or operation is outside the authorized scope.", null],
  cancelled: ["The request was cancelled.", null],
  deadline: [
    "The request reached its time limit.",
    "Further verified evidence for the unresolved part of the question.",
  ],
  tool_budget: [
    "The request reached its retrieval limit.",
    "Further verified evidence for the unresolved part of the question.",
  ],
  provider_budget: [
    "The request reached its model budget.",
    "A completed independent review for the unresolved assertions.",
  ],
  provider_unavailable: ["The model replay was unavailable.", "A valid replay recording for this turn."],
  reader_unavailable: [
    "The authorized reader did not complete. The existence of matching evidence is unknown.",
    "A successful scoped search and original read.",
  ],
  review_unavailable: [
    "Independent review did not complete.",
    "An independent assessment of the current original evidence.",
  ],
  repeated_plan: [
    "Retrieval stopped when the search plan repeated.",
    "A distinct search for supporting originals or counterevidence.",
  ],
  no_new_evidence: [
    "The additional scoped search supplied no new evidence.",
    "An authorized original that covers the unresolved fact.",
  ],
  source_not_found: [
    "The scoped search found no support for the requested fact.",
    "An authorized original that covers the requested fact.",
  ],
  search_incomplete: [
    "The scoped search left matching originals unexamined.",
    "Review the remaining matching originals.",
  ],
  unsupported: [
    "Current original evidence leaves part of the question unresolved.",
    "Original evidence that supports the unresolved assertion with its qualifiers.",
  ],
  conflict: [
    "The cited originals give conflicting accounts. Both references are available for review.",
    "A source that reconciles the competing accounts.",
  ],
};

export async function ask(input: AskRequest, options: AskOptions): Promise<Result> {
  const { version, turnId, question, arm, reset, language: rawLanguage, dateBasis: rawDate } = input;
  if (
    version !== 1 ||
    !/^[a-zA-Z0-9._-]{1,128}$/u.test(turnId) ||
    typeof question !== "string" ||
    (!question.trim() && !reset) ||
    !question.isWellFormed() ||
    question.length > 4000 ||
    !["original-only", "wiki-assisted"].includes(arm) ||
    options.provider.mode !== "replay"
  ) {
    throw new Error("invalid_request");
  }
  const scope = structuredClone(input.scope);
  const trusted = structuredClone(options.trustedScope);
  const context = structuredClone(input.context ?? null);
  const snapshot = {
    originals: structuredClone(options.snapshot.originals),
    approval: structuredClone(options.snapshot.approval),
    calendar: structuredClone(options.snapshot.calendar),
    ...(arm === "wiki-assisted"
      ? { wiki: structuredClone(options.snapshot.wiki), candidate: structuredClone(options.snapshot.candidate) }
      : {}),
  };
  const digest = scopeDigest(scope);
  const sameContext = !!context && context.scopeDigest === digest;
  const priorLanguage =
    sameContext && typeof context.language === "string" && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/iu.test(context.language)
      ? context.language
      : "en";
  const language = Intl.getCanonicalLocales(
    rawLanguage ??
      (/\p{Script=Han}/u.test(question) ? "zh" : /\p{Script=Latin}/u.test(question) ? "en" : priorLanguage),
  )[0];
  const dateBasis = rawDate ?? scope.asOf;
  if (!language || !isDay(dateBasis) || dateBasis > scope.asOf) throw new Error("invalid_date_or_language");
  let revoked = false;
  const active = () => !(revoked ||= !scopeStillActive(scope, options.currentScope, scopeDigest));
  const trace: Trace = {
    version: 1,
    turnId,
    arm,
    scopeDigest: digest,
    dateBasis,
    snapshotDigest: "",
    contextDigest: contentDigest([turnId, digest, language, dateBasis]),
    stop: "complete",
    wiki: arm === "original-only" ? "detached" : "unused",
    rounds: 0,
    repairs: 0,
    budget: bindBudget(input.budget),
    tools: [],
    providers: [],
    review: [],
    reviewDigests: [],
    reader: { limits: readLimits, bytes: 0, hits: 0, pages: 0, sourceReads: 0, reads: [] },
    reserved: { tokens: 0, costNanoUsd: 0 },
  };
  const meter = new TurnBudget(
    trace,
    active,
    options.now ?? performance.now.bind(performance),
    options.signal,
    options.progress,
  );
  const answer: Result["answer"] = {
    version: 1,
    turnId,
    scopeDigest: digest,
    status: "limited",
    answers: [],
    labels: [],
    conflicts: [],
    limitation: null,
  };
  const output: Omit<Result, "digest"> = { answer, trace, evidence: [], calculations: [], context: null };
  let reader: ReturnType<typeof bindReader> | undefined;
  let retained: string[] = [];
  let filters: Context["filters"] = null;
  const drop = () => {
    answer.answers.length = 0;
    answer.labels.length = 0;
    answer.conflicts.length = 0;
    output.evidence.length = 0;
    output.calculations.length = 0;
    output.context = null;
    trace.review.length = 0;
    trace.reviewDigests.length = 0;
  };
  try {
    meter.progress("binding");
    try {
      parseRequest(Buffer.from(canonical(wireRequest(scope, trusted, "contract"))));
      if (scope.kbId !== "climate" || scope.outbound.length || !scope.tools.includes("read-evidence"))
        throw new Error("scope");
    } catch {
      throw new Stopped("denied");
    }
    if (reset) throw new Stopped("reset");
    const needsReferent = needsPriorReference(question);
    const usesPrior =
      needsReferent ||
      (isEllipticalFollowUp(question) && entitiesIn(question).length === 0 && !hasOriginalSelector(question));
    if (
      usesPrior &&
      sameContext &&
      ((needsReferent && hasMultipleEntities(context.entities)) ||
        (Array.isArray(context.references) && context.references.length > 1))
    )
      throw new Stopped("ambiguous_reference");
    reader = bindReader(snapshot, arm, scope, trusted, meter);
    const turn = await meter.run(() =>
      openAnswerTurn({
        id: turnId,
        scope,
        trustedScope: trusted,
        currentScope: () => (active() ? scope : null),
        approval: snapshot.approval,
        calendar: snapshot.calendar,
      }),
    );
    // Carried references can guide interpretation but never enter the evidence map for this turn.
    const rechecked = sameContext && usesPrior ? await reader.recheck(context) : undefined;
    retained = rechecked?.entities ?? [];
    const priorReference = rechecked?.reference;
    if (needsReferent && !priorReference) throw new Stopped("ambiguous_reference");
    const directReference = needsReferent && !hasSeparateSubject(question) ? priorReference : undefined;
    const applicability =
      priorReference &&
      (directReference ? "Direct subject " : "Prior subject for context ") +
        priorReference.edition +
        "/" +
        priorReference.ref +
        " " +
        priorReference.field +
        " bytes " +
        priorReference.start +
        "–" +
        priorReference.end +
        " source " +
        priorReference.sourceId;
    const carried: Context["filters"] =
      sameContext && context.filters
        ? {
            ...(typeof context.filters.country === "string" && /^[A-Z]{2}$/u.test(context.filters.country)
              ? { country: context.filters.country }
              : {}),
            ...Object.fromEntries(
              (["source", "category"] as const).flatMap((key) => {
                const value = context.filters?.[key];
                return typeof value === "string" && value.length <= 80 && /^[\p{L}\p{M}\p{N} _&().-]+$/u.test(value)
                  ? [[key, value]]
                  : [];
              }),
            ),
          }
        : undefined;
    const binding = {
      question,
      language,
      dateBasis,
      entities: retained,
      allowedTools: scope.tools,
      ...(priorReference ? { priorReference } : {}),
      ...(carried && Object.keys(carried).length ? { priorFilters: carried } : {}),
    };
    const plan = planFrom(await meter.model(options.provider, scope, "plan", binding));
    if (plan.intent === "clarify" || (directReference && plan.intent !== "narrative"))
      throw new Stopped("ambiguous_reference");

    meter.progress("retrieving");
    if (plan.intent === "count") {
      const observedCounts = new Set<string>();
      if (!scope.tools.includes("query_calendar") || !snapshot.calendar || dateBasis !== scope.asOf)
        throw new Stopped("denied");
      for (const [index, selection] of plan.counts.entries()) {
        const query = criteria(selection, carried);
        const calculated = await meter.tool("query_calendar", () => turn.count(query));
        if (observedCounts.has(calculated.id)) throw new Stopped("repeated_plan");
        observedCounts.add(calculated.id);
        const count = {
          id: clauseId(turnId, "count-" + index),
          criteria: query,
          value: calculated.result.selectedCount,
          selectedIds: calculated.result.selectedRecordIds,
          receiptId: calculated.id,
        };
        meter.progress("reviewing");
        const reviewed = await meter.tool("recheckCalendar", () =>
          checked({ version: 1, mode: "answer", turnId, assertions: [], counts: [count] }, turn, options, meter),
        );
        if (!reviewed.approved.has(count.id)) throw new Stopped("review_unavailable");
        answer.answers.push({
          kbId: scope.kbId,
          scopeDigest: digest,
          id: count.id,
          kind: "numeric",
          value: count.value,
          receiptId: count.receiptId,
        });
        output.calculations.push({
          receipt: {
            kbId: scope.kbId,
            scopeDigest: digest,
            id: count.receiptId,
            selectedIds: [...count.selectedIds].sort(),
            rule: "climate/query_calendar",
          },
          calculation: calculated.result,
        });
        const { country, source, category } = calculated.result.filters;
        filters = { ...(country ? { country } : {}), ...(source ? { source } : {}), ...(category ? { category } : {}) };
      }
    } else {
      const wiki = arm === "wiki-assisted" ? await bindWiki(snapshot, scope, trusted, meter) : undefined;
      if (arm === "wiki-assisted" && !wiki) trace.wiki = "unavailable";
      const retrievalStop = await reader.gather(plan.rounds, wiki, directReference);
      if (!reader.observed.size) throw new Stopped(retrievalStop ?? "source_not_found");
      const original = [...reader.observed].map(([id, { text, receipt }]) => ({
        id,
        text,
        date: receipt.sourceDate,
        edition: receipt.edition,
        ref: receipt.ref,
        field: receipt.field,
      }));
      meter.progress("drafting");
      const draft = draftFrom(await meter.model(options.provider, scope, "draft", { ...binding, original }));
      const reviewDraft = async (value: typeof draft, prefix: string) => {
        meter.progress("reviewing");
        const failed: { index: number; verdict: string }[] = [];
        for (const [index, proposed] of value.claims.entries()) {
          meter.check();
          const id = clauseId(turnId, prefix + "-" + index);
          const primary = prepareAssertion(proposed, reader!.observed, language, turn, id);
          const { assertion, used } = primary;
          if (
            !assertion.citations.length ||
            (directReference &&
              ![...used.values()].some(({ citation }) => citation.sourceId === directReference.sourceId))
          ) {
            failed.push({ index, verdict: "unsupported" });
            continue;
          }
          assertion.dimensions = {
            ...assertion.dimensions,
            question,
            "date-basis": dateBasis,
            ...(applicability ? { "question-reference": applicability } : {}),
          };
          const request: AnswerRequest = { version: 1, mode: "answer", turnId, assertions: [assertion], counts: [] };
          const verdict = await checked(request, turn, options, meter);
          const approved = verdict.approved.has(id);
          let [decision] = verdict.verdicts;
          let conflictEvidence = used;
          let comparisonStop: Stop | undefined;
          const comparison =
            approved && proposed.kind !== "conflict"
              ? prepareComparison(proposed, reader!.observed, primary, language, turn)
              : undefined;
          if (comparison) {
            try {
              const assessment = await checked(
                { ...request, assertions: [comparison.assertion] },
                turn,
                options,
                meter,
              );
              const [counter] = assessment.verdicts;
              if (counter.verdict === "conflicting") {
                decision = counter;
                conflictEvidence = comparison.used;
              } else if (counter.verdict === "limited" || counter.verdict === "unsupported") {
                failed.push({ index, verdict: counter.verdict });
                continue;
              } else if (counter.verdict !== "supported") {
                comparisonStop = "review_unavailable";
              }
            } catch (error) {
              if (!(error instanceof Stopped) || (error.code !== "provider_budget" && error.code !== "deadline"))
                throw error;
              comparisonStop = error.code;
            }
          }
          const validConflict =
            decision.verdict === "conflicting" &&
            decision.references.length > 1 &&
            decision.references.every(({ id }) => conflictEvidence.has(id));
          if (validConflict) {
            const evidenceIds = decision.references.map(({ id }) => id);
            answer.conflicts.push({ evidenceIds });
            for (const reference of evidenceIds) {
              const { evidence } = conflictEvidence.get(reference)!;
              if (!output.evidence.some(({ id }) => id === reference)) output.evidence.push(evidence);
            }
          } else if (approved && proposed.kind !== "conflict") {
            const evidenceIds = [...used.keys()];
            answer.answers.push({
              kbId: scope.kbId,
              scopeDigest: digest,
              id,
              kind: "narrative",
              text: assertion.text,
              evidenceIds,
            });
            const {
              status,
              kind,
              question: _question,
              "date-basis": _basis,
              "question-reference": _reference,
              ...dimensions
            } = assertion.dimensions!;
            answer.labels.push({ id, language, status: proposed.status, kind: proposed.kind, dimensions });
            for (const { evidence } of used.values()) {
              if (!output.evidence.some(({ id }) => id === evidence.id)) output.evidence.push(evidence);
            }
            if (comparisonStop) throw new Stopped(comparisonStop);
          } else {
            failed.push({ index, verdict: decision.verdict });
          }
        }
        return failed;
      };
      let failed = await reviewDraft(draft, "draft");
      if (
        failed.length &&
        failed.every(({ verdict }) => verdict !== "unavailable") &&
        !retrievalStop &&
        !answer.conflicts.length
      ) {
        trace.repairs++;
        meter.progress("repairing");
        const [target, ...remaining] = failed;
        const repair = draftFrom(
          await meter.model(options.provider, scope, "repair", {
            ...binding,
            original,
            rejected: draft.claims[target.index],
            verdict: target.verdict,
          }),
        );
        if (repair.claims.length === 1) failed = [...remaining, ...(await reviewDraft(repair, "repair"))];
      }
      if (failed.some(({ verdict }) => verdict === "unavailable")) throw new Stopped("review_unavailable");
      if (answer.conflicts.length) throw new Stopped("conflict");
      if (retrievalStop) throw new Stopped(retrievalStop);
      if (failed.length || !answer.answers.length || answer.labels.some(({ kind }) => kind === "unresolved")) {
        throw new Stopped("unsupported");
      }
    }
  } catch (error) {
    if (error instanceof Stopped) trace.stop = error.code;
    else if (error instanceof VerifyError && error.code === "turn_revoked") trace.stop = "revoked";
    else if (error instanceof VerifyError && error.exitCode === 2) trace.stop = "denied";
    else trace.stop = "reader_unavailable";
  } finally {
    if (reader) trace.reader = queryLedger(reader.query);
  }

  const finish = () => {
    if (!active()) trace.stop = "revoked";
    else if (options.signal?.aborted) trace.stop = "cancelled";
    if (["revoked", "denied", "cancelled"].includes(trace.stop)) drop();
    const evidenceText = output.evidence.map(({ quote }) => quote).join("\n");
    const entities = [...new Set([...entitiesIn(question), ...retained])].filter((entity) =>
      entitiesIn(evidenceText).includes(entity),
    );
    if (answer.answers.length) {
      const anchors = new Set(answer.answers.flatMap((row) => (row.kind === "narrative" ? row.evidenceIds : [])));
      // Released evidence IDs already distinguish verified byte anchors.
      const references = output.evidence.filter(({ id }) => anchors.has(id)).slice(0, 2);
      output.context = {
        scopeDigest: digest,
        language,
        filters,
        entities,
        references: references.map(({ receipt: { sourceId, sourceDigest, field, start, end, quoteSha256 } }) => ({
          sourceId,
          sourceDigest,
          field,
          start,
          end,
          quoteSha256,
        })),
      };
    }
    answer.status =
      trace.stop === "complete" ? "verified" : answer.answers.length || answer.conflicts.length ? "partial" : "limited";
    if (trace.stop !== "complete") {
      const [message, needed] = limitations[trace.stop];
      const scoped = [
        "reader_unavailable",
        "source_not_found",
        "search_incomplete",
        "no_new_evidence",
        "repeated_plan",
        "unsupported",
        "review_unavailable",
        "conflict",
      ].includes(trace.stop);
      const interval =
        scope.cutoff.kind === "edition" ? "edition " + scope.cutoff.ref : "history through " + scope.cutoff.through;
      answer.limitation = {
        code: trace.stop,
        message: scoped
          ? message + " The authorized Climate view covers " + interval + " as of " + scope.asOf + "."
          : message,
        needed,
      };
    }
  };
  finish();
  try {
    if (answer.answers.length || answer.conflicts.length) {
      const scratch = await mkdtemp(join(tmpdir(), "ake answer contract "));
      try {
        await validateResult(output, scope, trusted, scratch);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    }
  } finally {
    if (trace.stop === "complete") {
      try {
        meter.check();
      } catch (error) {
        if (error instanceof Stopped) trace.stop = error.code;
        // Reporting a completed trace requires a successful meter check.
        // eslint-disable-next-line no-unsafe-finally
        else throw error;
      }
    }
    meter.close();
    finish();
  }
  const result = { ...output, digest: contentDigest(output) };
  sealed.set(result, { scope, digest: result.digest });
  return result;
}

export async function replay(request: AskRequest, options: AskOptions, expectedDigest?: string) {
  const result = await ask(request, options);
  if (expectedDigest !== undefined && result.digest !== expectedDigest) throw new Error("replay_mismatch");
  return result;
}

export async function writeAnswer(
  path: string,
  result: Result,
  options: Pick<AskOptions, "snapshot" | "trustedScope" | "currentScope" | "signal">,
) {
  const seal = sealed.get(result);
  const { digest, ...output } = result;
  if (!seal || seal.digest !== digest || digest !== contentDigest(output)) throw new Error("unsealed_result");
  const { scope } = seal;
  const releaseAllowed = () => {
    if (options.signal?.aborted) throw new Error("cancelled");
    if (
      !scopeStillActive(scope, options.currentScope, scopeDigest) &&
      (result.answer.answers.length || result.evidence.length)
    ) {
      throw new Error("revoked");
    }
  };
  releaseAllowed();
  const target = resolve(path);
  const { approval, calendar, originals } = options.snapshot;
  const inputs = [
    dirname(resolve(approval.sources.path)),
    dirname(resolve(approval.records.path)),
    dirname(resolve(approval.reconciliation.path)),
    dirname(resolve(originals.index.path)),
    ...(calendar ? [resolve(calendar.archiveDirectory), dirname(resolve(calendar.catalogPath))] : []),
    ...(options.snapshot.candidate ? [resolve(options.snapshot.candidate.directory)] : []),
    ...(options.snapshot.wiki ? [dirname(resolve(options.snapshot.wiki.map.path))] : []),
  ];
  await assertOutputOutside(target, inputs);
  if (existsSync(target)) throw new Error("output_exists");
  await mkdir(dirname(target), { recursive: true });
  const folder = await mkdtemp(join(dirname(target), ".answer-"));
  try {
    if (result.answer.limitation?.code !== "denied") await validateResult(result, scope, options.trustedScope, folder);
    await Promise.all(
      Object.entries({
        "answer.json": result.answer,
        "trace.json": result.trace,
        "evidence.json": result.evidence,
        "calculations.json": result.calculations,
        "context.json": result.context,
        "result-digest.json": { digest },
      }).map(([name, body]) => writeFile(join(folder, name), canonical(body), { flag: "wx" })),
    );
    if (contentDigest(output) !== digest) throw new Error("unsealed_result");
    releaseAllowed();
    if (existsSync(target)) throw new Error("output_exists");
    renameSync(folder, target);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

export { diagnostic } from "./diagnostic.ts";
