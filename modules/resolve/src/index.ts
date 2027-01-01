import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve as absolute } from "node:path";
import { canonical, contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Claim, OpenQuestion, Source } from "../../../contracts/v1/src/index.ts";
import {
  calendarDate,
  checkResolveRequest,
  compare,
  fieldInScope,
  latestDay,
  loadInput,
  localPath,
  locator,
  meta,
  ResolveError,
  sorted,
} from "./input.ts";
import type { Inputs, ResolveRequest } from "./input.ts";
import { citation, cited, claimEvidence, details, escape, identities, linkDraft, normalized, rowId } from "./links.ts";

import {
  bindDocument,
  bindSubject,
  originalSections,
  publisher,
  scopeConditions,
  subjectContext,
  usable,
} from "./lookup.ts";
import type { OriginalLine } from "./lookup.ts";

export { ResolveError } from "./input.ts";
export type { ResolveRequest } from "./input.ts";

type ReadOriginal = (input: { sourceId: string; field: string; text: string }) => string | Promise<string>;
type Citation = ReturnType<typeof citation>;
type Proof = {
  value: string;
  asOf: Source["date"];
  evidence: Citation[];
  draftClaimId?: string;
  requiredOriginal?: true;
};
type DraftCandidate = { claim: Claim; value: string; evidence: Citation[] };
type LookupTrace =
  | { phase: "draft"; batchId: string; sourceId: string; claimIds: string[]; evidenceIds: string[] }
  | {
      phase: "original";
      sourceId: string;
      field: string;
      status: "read" | "failed" | "not_permitted" | "field_unavailable";
      bytes?: number;
      sha256?: string;
    };

function priority(question: OpenQuestion) {
  const q = meta(question);
  const field = String(q.missing);
  const prose = [question.prompt, q.priorityReason].join(" ");
  const terms = [field, prose].join(" ").toLowerCase().replace(/[-_]+/gu, " ");
  const regulatoryKey =
    /^(?:regulatory-(?:status|approval|adoption)|legal-(?:status|approval|effect)|statutory-approval|final-approval-notice|in-force)$/u;
  const legalStatus =
    /\b(?:regulatory status|legal (?:status|force|effect|approval)|in force|(?:rule|law|regulation) status|status of (?:the )?(?:rule|law|regulation))\b|监管状态|法律(?:地位|状态|效力)|法规(?:状态|效力)/u;
  const decision = /\b(?:adopt(?:ed|ion)?|approv(?:als?|e|ed|ing))\b|批准|获批|通过/u;
  const regulated =
    /\b(?:regulations?|regulatory (?:approval|adoption|decision|status)|legislation|ordinances?|statutory (?:approval|decision)|statutes?|(?:the|this|that) (?:law|rule))\b|法规|监管(?:批准|审批|决定|状态)|法案|法律|法令|规章|准则/u;
  const standard = /\bstandards?(?=\s*[,?.!;:]|\s+(?:is|was|has|will|been|received|approved|adopted)\b|\s*$)/iu;
  const standardContext = standard.test(question.prompt) || /标准(?:》|”|」|是否|获批|已批准)/u.test(prose);
  const effective =
    /\b(?:effective (?:dates?|on|from|as of|start|day)|dates? (?:of|for) (?:effect|implementation)|implementation (?:dates?|starts?|begins?)|entry into force|takes? effect|became effective|becomes? effective)\b/u;
  const deadline =
    /\b(?:deadlines?|due (?:date|by)|(?:registration|consultation|comment|submission|filing) clos(?:es?|ing)|(?:comments?|applications?|submissions?|filings?) (?:are )?due)\b/u;
  const categories = [
    [
      "regulatory_status",
      regulatoryKey.test(field) ||
        legalStatus.test(terms) ||
        (decision.test(terms) && (regulated.test(terms) || standardContext)),
    ],
    [
      "effective_date",
      effective.test(terms) || deadline.test(terms) || /生效|实施日期|施行日期|有效日期|截止|到期日/u.test(terms),
    ],
    ["exposure", /\b(?:exposure|population|exposed)\b|暴露|人群/u.test(terms)],
    [
      "numerical_interpretation",
      /\b(?:denominators?|metrics?|numerical|measure(?:ment|ments|d)?|units?|basis)\b|分母|基准|口径/u.test(terms),
    ],
  ] as const;
  const index = categories.findIndex(([, matches]) => matches);
  return index < 0 ? { rank: categories.length, category: "other" } : { rank: index, category: categories[index][0] };
}

const effectiveDate = (field: string) => field === "effective-date" || field === "confirmed-effective-date";
const commentKeys = [
  "comment-deadline",
  "comment-close",
  "consultation-comment-close",
  "consultation-comment-deadline",
];
const commentDeadline = (field: string) => commentKeys.includes(field);

function asksForHistorical(prompt: string) {
  const historical =
    /\b(?:previous|earlier|prior|older|old|original|historical|before the (?:change|correction))\b|\b(?:as of|as at|before|through)\s+(?:\d|[a-z]+\s+\d)|早期|先前|旧版|以往|历史|截至\s*\d/iu;
  return historical.test(prompt);
}

function asksForCurrentDate(prompt: string, field: string) {
  return (
    (effectiveDate(field) || commentDeadline(field)) &&
    /\b(?:current(?:ly)?|latest|most recent)\b|现行|当前|最新/iu.test(prompt) &&
    !asksForHistorical(prompt)
  );
}

function draftKeys(field: string) {
  if (effectiveDate(field)) return ["effective-date", "confirmed-effective-date", "endpoint"];
  if (commentDeadline(field)) return [...commentKeys, "endpoint"];
  return [field];
}

function draftAnswer(field: string, claim: Claim) {
  const d = details(claim);
  const keys = draftKeys(field);
  if (keys.length === 1) return d[field];
  const dates = keys.map((key) => d[key]).filter(usable);
  if (new Set(dates.map((date) => comparisonKey(field, date))).size === 1) return dates[0];
}

function hasAlternatives(field: string, value: string) {
  if (effectiveDate(field) || commentDeadline(field)) {
    return (
      value.split(/\bor\b|或/iu).filter((option) => /\d/u.test(option)).length > 1 ||
      value.split(/\band\b/iu).filter((option) => calendarDate(option.trim())).length > 1
    );
  }
  return field === "denominator" && /\b(?:or|between)\b|\d.*\b(?:and|to)\b.*\d/iu.test(value);
}

const usableAnswer = (field: string, value: unknown): value is string =>
  usable(value) && !hasAlternatives(field, value);

function literalAnswer(line: string, subject: string, field: string): string | undefined {
  const name = escape(subject.trim());
  if (field === "denominator") {
    const basis = new RegExp(
      "^(?:the )?" +
        name +
        "(?: exposure)? denominator (?:is|was) ((?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)? [\\p{L}][\\p{L} -]*)\\.?$",
      "iu",
    );
    const answer = basis.exec(line.trim())?.[1].trim();
    if (usableAnswer(field, answer)) return answer;
  }
  if (effectiveDate(field)) {
    const effective = new RegExp(
      "^(?:the )?" + name + "(?:'s)? confirmed effective date (?:is|was) (\\d{4}-\\d{2}-\\d{2})\\.?$",
      "iu",
    );
    const date = effective.exec(line.trim())?.[1];
    if (date && latestDay(date)) return date;
  }
}

const statusField = (field: string) => /approv|adopt|legal-status|regulatory-status|final-notice/iu.test(field);
const affirmativeStatus = (value: string) => value === "adopted" || value === "in-force";

function comparisonKey(field: string, value: string) {
  const date = effectiveDate(field) || commentDeadline(field) ? calendarDate(value) : undefined;
  return date ?? normalized(value);
}

function originalAnswer(missing: string, key: string, value: string) {
  if (!usableAnswer(missing, value)) return;
  if (statusField(missing)) {
    if (
      key === missing &&
      (key === "regulatory-status" || key === "legal-status") &&
      affirmativeStatus(normalized(value))
    )
      return value;
    return;
  }
  if (effectiveDate(missing))
    return key === "confirmed-effective-date" && latestDay(value) === value ? value : undefined;
  if (commentDeadline(missing) && !calendarDate(value)) return;
  return value;
}

function supportsDraftField(missing: string, role: unknown, status: unknown) {
  if (commentDeadline(missing)) {
    return commentDeadline(String(role)) && ["consultative", "confirmed", "scheduled"].includes(String(status));
  }
  if (effectiveDate(missing)) {
    const name = String(role);
    return (
      /(?:^|-)(?:effective-(?:date|day|start)|entry-into-force)(?:-|$)/u.test(name) &&
      !/(?:^|-)(?:proposed|draft|tentative|conditional|possible|unconfirmed|unknown)(?:-|$)/u.test(name) &&
      ["confirmed", "adopted", "in-force"].includes(String(status))
    );
  }
  if (statusField(missing)) {
    return affirmativeStatus(String(status));
  }
  return true;
}

function targetFor(inputs: Inputs, question: OpenQuestion) {
  const q = meta(question);
  const source = inputs.permitted.get(String(q.sourceId))!;
  const claimIds = (q.targetClaimIds as string[] | undefined) ?? [];
  if (claimIds.length) return [...claimIds].sort().map((id) => ({ kind: "claim" as const, id }));
  const page = locator(source);
  return [
    {
      kind: "page" as const,
      id: contentDigest([source.kbId, "source-page", source.nativeKey, source.edition, page.page ?? null]),
      sourceId: source.id,
      nativeKey: source.nativeKey,
      edition: source.edition,
      locator: page,
    },
  ];
}

function relatedSources(inputs: Inputs, seeds: string[], reviewed: ReadonlyMap<string, Set<string>>) {
  const related = new Set(seeds);
  for (const sourceId of related) {
    if (!inputs.permitted.has(sourceId)) continue;
    const record = inputs.bySource.get(sourceId);
    const versions = record && inputs.groupByRecord.get(record.id)?.recordIds;
    for (const id of versions ?? []) {
      const candidate = inputs.records.get(id)!.sourceIds[0];
      if (inputs.permitted.has(candidate)) related.add(candidate);
    }
    for (const revision of reviewed.get(sourceId) ?? []) related.add(revision);
  }
  return [...related].sort();
}

function distinct(field: string, proofs: Proof[]) {
  const values = new Map<string, Proof[]>();
  for (const proof of proofs) {
    const value = comparisonKey(field, proof.value);
    const group = values.get(value) ?? [];
    group.push(proof);
    values.set(value, group);
  }
  return [...values.values()].map(([first, ...rest]) => {
    if (!(effectiveDate(field) || commentDeadline(field)) || !rest.some(({ value }) => value !== first.value))
      return first;
    const evidence = [first, ...rest].flatMap((proof) => proof.evidence);
    return { ...first, evidence: [...new Map(evidence.map((span) => [span.id, span])).values()] };
  });
}

async function runQueue(request: ResolveRequest, inputs: Inputs, readOriginal: ReadOriginal) {
  const { maxQuestions, maxSpend } = request.limits;
  const { kbId } = inputs.identity;
  const queue = sorted([...inputs.questions.values()])
    .map((question) => ({ question, ...priority(question) }))
    .sort((a, b) => a.rank - b.rank || compare(a.question.id, b.question.id));
  const identityIndex = identities(inputs);
  const {
    relations,
    conflicts: disagreements,
    relatedVersions,
    supersedes,
    sourcesBySubject,
  } = linkDraft(inputs, identityIndex);
  const conflicts: ({ id: string } & object)[] = disagreements;
  const batches = [...inputs.fragments.values()].sort((a, b) => compare(a.batchId, b.batchId));
  let attempted = 0;
  let spend = 0;
  const resolutions = [];
  const patches = [];

  for (const { question, rank, category } of queue) {
    const q = meta(question);
    const missing = String(q.missing);
    const targets = targetFor(inputs, question);
    const subject = inputs.lookups.get(question.id);
    const origin = inputs.permitted.get(String(q.sourceId))!;
    const sourceEvidence = [...question.evidenceIds].sort().map((id) => cited(inputs, inputs.evidence.get(id)!));
    const quotedQuestion = [question.prompt, ...sourceEvidence.map(({ quote }) => quote)];
    const targetClaims = targets.filter((target) => target.kind === "claim").map(({ id }) => inputs.claims.get(id)!);
    const targetText = [...quotedQuestion, ...targetClaims.map(({ text }) => text)];
    const boundSubject = subject && bindSubject(identityIndex, subject.subject, targetText, publisher(origin));
    const conditions = scopeConditions(targetClaims, targetText, missing);
    const document = subject?.missing?.kind === "document" ? subject.missing : undefined;
    const boundDocument =
      boundSubject &&
      document &&
      bindDocument(document.name, missing, question.prompt, quotedQuestion.slice(1), boundSubject);
    const seeds = [
      origin.id,
      ...(q.candidateSourceIds as string[]),
      ...(subject?.originals.map(({ sourceId }) => sourceId) ?? []),
    ];
    const linkedSources = relatedSources(inputs, seeds, relatedVersions);
    let draftSources = linkedSources;
    const declared = new Map(subject?.originals.map((original) => [original.sourceId, original.fields]) ?? []);
    const trace: LookupTrace[] = [];
    const deferredDrafts = new Map<string, DraftCandidate[]>();

    function draftValue(claim: Claim) {
      const value = draftAnswer(missing, claim);
      if (
        usable(value) &&
        claim.date.status === "known" &&
        supportsDraftField(missing, meta(claim).role, meta(claim).status) &&
        !targetClaims.some((target) => target.id === claim.id) &&
        (!(effectiveDate(missing) || commentDeadline(missing)) ||
          calendarDate(value) ||
          hasAlternatives(missing, value))
      )
        return value;
    }

    function support(
      { claim, value, evidence }: DraftCandidate,
      original?: { source: Source; lines: OriginalLine[]; section: OriginalLine[]; qualifiers: OriginalLine[] },
    ): Proof | undefined {
      if (!boundSubject) return;
      const context = [...evidence, ...(original?.lines ?? [])].map(({ quote }) => quote);
      const identityContext = original ? [...context, publisher(original.source)] : context;
      const section = original?.section ?? [];
      const d = details(claim);
      const named = d.subject ?? d.instrument;
      const matchingLabels = evidence.flatMap(({ quote }) =>
        quote.includes(value) ? boundSubject.labels(quote, identityContext, false, section) : [],
      );
      if (
        (usable(named) && !boundSubject.accepts(named, identityContext, section)) ||
        !conditions.fits(claim.text, context, claim, original?.qualifiers) ||
        !matchingLabels.length
      )
        return;
      const identityLabels = usable(named) ? [...matchingLabels, named] : matchingLabels;
      const identityLines = identityLabels.flatMap((label) => boundSubject.nameEvidence(label, section));
      const originals = original
        ? [...new Set([...original.lines, ...identityLines])].map(({ field, start, end }) =>
            citation(inputs, original.source, field, start, end),
          )
        : [];
      if (original && !originals.length) return;
      return {
        value,
        asOf: claim.date,
        draftClaimId: claim.id,
        evidence: [...new Map([...evidence, ...originals].map((span) => [span.id, span])).values()],
        ...(originals.length ? { requiredOriginal: true as const } : {}),
      };
    }

    const proofs: Proof[] = [];
    const alternatives: Proof[] = [];
    const superseded: (Proof & { replacedBySourceId: string })[] = [];
    const replacements = new Map<string, string[]>();
    function retainProof(proof: Proof) {
      const newer = replacements.get(proof.evidence[0].sourceId);
      if (newer) superseded.push({ ...proof, replacedBySourceId: newer[0] });
      else if (hasAlternatives(missing, proof.value)) alternatives.push(proof);
      else proofs.push(proof);
    }

    function awaitsCorrection() {
      const supported = new Set(proofs.map((proof) => proof.evidence[0].sourceId));
      return superseded.some((proof) =>
        replacements.get(proof.evidence[0].sourceId)?.some((newer) => !supported.has(newer)),
      );
    }

    let answer: Proof | undefined;
    let status: "still_open" | "unresolvable_in_scope" | "resolved" = "still_open";
    let reason = "";
    let missingItem: { kind: "document" | "field"; name: string } | undefined;
    let started = false;
    let blocked = false;
    let documentPresent = false;
    const fieldCovered = new Set<string>();
    const completeTitles = new Set<string>();

    if (attempted >= maxQuestions) {
      reason = "question_limit";
    } else if (spend >= maxSpend) {
      reason = "spend_limit";
    } else {
      attempted++;
      started = true;
      const related = new Set(linkedSources);
      const hinted = batches.filter((batch) => related.has(batch.source.id));
      const subjectFields = boundSubject?.id ? sourcesBySubject.get(boundSubject.id) : undefined;
      const routes = subjectFields && draftKeys(missing).flatMap((key) => [...(subjectFields.get(key) ?? [])]);
      const routed = routes?.length ? new Set(relatedSources(inputs, routes, relatedVersions)) : undefined;
      const remaining = routed
        ? batches.filter((batch) => !related.has(batch.source.id) && routed.has(batch.source.id))
        : [];
      const inspected: typeof batches = [];
      for (const batch of [...hinted, ...remaining]) {
        if (spend >= maxSpend) {
          reason = "spend_limit";
          break;
        }
        spend++;
        const sourceId = batch.source.id;
        related.add(sourceId);
        trace.push({
          phase: "draft",
          batchId: batch.batchId,
          sourceId,
          claimIds: batch.claims.map(({ id }) => id).sort(),
          evidenceIds: batch.evidence.map(({ id }) => id).sort(),
        });
        inspected.push(batch);
      }
      draftSources = [...related].sort();
      if (asksForCurrentDate(question.prompt, missing)) {
        const versions = draftSources.flatMap((sourceId) => {
          const record = inputs.bySource.get(sourceId);
          return record && inputs.permitted.has(sourceId) ? [{ sourceId, id: record.id }] : [];
        });
        const current = versions.filter((older) => !versions.some((newer) => supersedes(newer.id, older.id)));
        for (const older of versions) {
          const successors = current.filter((newer) => supersedes(newer.id, older.id)).map(({ sourceId }) => sourceId);
          if (successors.length) replacements.set(older.sourceId, successors);
        }
      }
      const incompletePlan = (): boolean =>
        linkedSources.some((id) => {
          if (replacements.has(id)) return false;
          const source = inputs.permitted.get(id);
          return !source || (declared.get(id) ?? []).some((field) => !fieldInScope(source, field, request.scope));
        });

      for (const batch of inspected) {
        const sourceId = batch.source.id;
        if (!boundSubject) continue;
        for (const claim of sorted([...batch.claims])) {
          const value = draftValue(claim);
          if (!value) continue;
          const evidence = claimEvidence(inputs, claim);
          if (!evidence.some(({ quote }) => quote.includes(value))) continue;
          const candidate = { claim, value, evidence };
          const proof = support(candidate);
          if (proof) {
            retainProof(proof);
          } else {
            const deferred = deferredDrafts.get(sourceId) ?? [];
            deferred.push(candidate);
            deferredDrafts.set(sourceId, deferred);
          }
        }
      }
      // shortcut: read explicit field syntax and direct statements, extend when an approved parser covers other prose.
      if (!reason && (!proofs.length || awaitsCorrection())) {
        for (const sourceId of linkedSources) {
          if (replacements.has(sourceId)) continue;
          const source = inputs.permitted.get(sourceId);
          if (declared.size && !declared.has(sourceId)) continue;
          const fields = [...(declared.get(sourceId) ?? (source ? Object.keys(source.fields) : []))].sort();
          if (!source || !fields.length) {
            trace.push({
              phase: "original",
              sourceId,
              field: "",
              status: source ? "field_unavailable" : "not_permitted",
            });
            blocked = true;
            continue;
          }
          const readFields = new Map<string, string>();
          for (const field of fields) {
            if (!fieldInScope(source, field, request.scope)) {
              trace.push({
                phase: "original",
                sourceId,
                field,
                status: Object.hasOwn(source.fields, field) ? "not_permitted" : "field_unavailable",
              });
              blocked = true;
              continue;
            }
            if (spend >= maxSpend) {
              reason = "spend_limit";
              break;
            }
            spend++;
            let value: string;
            try {
              value = await readOriginal({ sourceId, field, text: source.fields[field].text });
              if (value !== source.fields[field].text) throw new Error("incomplete_original");
            } catch {
              trace.push({ phase: "original", sourceId, field, status: "failed" });
              blocked = true;
              continue;
            }
            trace.push({
              phase: "original",
              sourceId,
              field,
              status: "read",
              bytes: Buffer.byteLength(value),
              sha256: sha256(value),
            });
            readFields.set(field, value);
          }

          if (reason) break;
          if (!boundSubject) continue;
          const sourcePublisher = publisher(source);
          const sectionsByField = new Map(
            [...readFields].map(([field, text]) => [field, originalSections(field, text)]),
          );
          const headings = (sectionsByField.get("title") ?? []).flat();
          const identityContext = [sourcePublisher, ...headings.map(({ quote }) => quote)];
          const titleContext = subjectContext(headings, boundSubject, identityContext);
          const cite = ({ field, start, end }: OriginalLine) => citation(inputs, source, field, start, end);
          const deferred = deferredDrafts.get(sourceId);
          if (deferred?.length) {
            const sections = [...sectionsByField.values()].flat();
            for (const candidate of deferred) {
              const inside = (span: Citation, section: OriginalLine[]) =>
                span.field === section[0].field && span.start < section.at(-1)!.end && span.end > section[0].start;
              const relevant = sections.filter((section) => candidate.evidence.some((span) => inside(span, section)));
              const section = relevant
                .filter((part) =>
                  candidate.evidence.some((span) => span.quote.includes(candidate.value) && inside(span, part)),
                )
                .flat();
              const qualifiers = relevant.flatMap((part) => subjectContext(part, boundSubject, identityContext));
              const proof = support(candidate, {
                source,
                lines: [...titleContext, ...qualifiers],
                section,
                qualifiers,
              });
              if (proof) retainProof(proof);
            }
          }
          for (const [field, sections] of sectionsByField) {
            if (field === "title" && usable(readFields.get(field)) && boundDocument) {
              completeTitles.add(sourceId);
              documentPresent ||= boundDocument(readFields.get(field)!, identityContext);
            }
            let completeField = true;
            let structured = false;
            for (const section of sections) {
              const qualifiers = subjectContext(section, boundSubject, identityContext);
              const supplement = [...new Set([...titleContext, ...qualifiers])];
              const context = supplement.map(({ quote }) => quote);
              for (const line of section) {
                const { entry, quote } = line;
                const labeled = entry && boundSubject.accepts(entry.subject, identityContext, section);
                const matchingKey =
                  labeled &&
                  (entry.key === missing ||
                    (effectiveDate(missing) && entry.key === "confirmed-effective-date") ||
                    (commentDeadline(missing) && commentDeadline(entry.key)));
                const literal = entry
                  ? undefined
                  : boundSubject
                      .labels(quote, identityContext, false, section)
                      .map((label) => ({ label, value: literalAnswer(quote, label, missing) }))
                      .find(({ value }) => usable(value));
                const answer = matchingKey ? originalAnswer(missing, entry.key, entry.answer) : literal?.value;
                const ambiguous =
                  matchingKey &&
                  (!effectiveDate(missing) || entry.key === "confirmed-effective-date") &&
                  hasAlternatives(missing, entry.answer);
                const fits = (answer || ambiguous) && conditions.fits(quote, context, undefined, qualifiers);
                if (fits) {
                  const name = entry?.subject ?? literal?.label;
                  const supporting = name ? boundSubject.nameEvidence(name, section) : [];
                  if (!conditions.fits(quote, []) || !boundSubject.labels(quote, [sourcePublisher]).length) {
                    supporting.push(...supplement);
                  }
                  const evidence = [...new Set([line, ...supporting])].map(cite);
                  retainProof({ value: answer ?? entry!.answer, asOf: source.date, evidence });
                }
                if (matchingKey && (!fits || !answer)) completeField = false;
                structured ||= !!labeled;
                if (!labeled) completeField = false;
              }
            }
            if (completeField && structured) fieldCovered.add(sourceId + "/" + field);
          }
        }
      }
      const incomplete = blocked || incompletePlan();
      const values = distinct(missing, proofs);
      const activeAlternatives = alternatives.filter((proof) => {
        const old = inputs.bySource.get(proof.evidence[0].sourceId);
        if (!old || asksForHistorical(question.prompt)) return true;
        // An applicable definite answer must support the reviewed replacement.
        const correction = proofs.find(({ evidence }) => {
          const newer = inputs.bySource.get(evidence[0].sourceId);
          return newer && supersedes(newer.id, old.id);
        });
        if (!correction) return true;
        superseded.push({ ...proof, replacedBySourceId: correction.evidence[0].sourceId });
        return false;
      });
      const disputed = values.length > 1 || (values.length > 0 && activeAlternatives.length > 0);
      if (disputed || activeAlternatives.length) {
        const kind = disputed ? "resolution_disagreement" : "resolution_ambiguity";
        conflicts.push(
          rowId({
            kbId,
            kind,
            questionId: question.id,
            missing,
            targets,
            sides: [...values, ...activeAlternatives].sort((a, b) => compare(a.value, b.value)),
          }),
        );
      }
      if (!reason) {
        if (incomplete) reason = "original_incomplete";
        else if (!boundSubject) reason = "unsupported_lookup";
        else if (document && !boundDocument) reason = "document_plan_mismatch";
        else if (disputed) reason = "disputed";
        else if (awaitsCorrection()) reason = "current_revision_unconfirmed";
        else if (values.length === 1) {
          status = "resolved";
          answer = values[0];
          reason = answer.draftClaimId && !answer.requiredOriginal ? "draft_evidence" : "original_evidence";
          for (const target of targets)
            patches.push(
              rowId({
                kbId,
                questionId: question.id,
                target,
                operation: "propose_field",
                field: missing,
                value: answer.value,
                asOf: answer.asOf,
                evidence: answer.evidence,
                ...(answer.draftClaimId ? { supportingClaimId: answer.draftClaimId } : {}),
                publication: "proposed",
              }),
            );
        } else if (
          !activeAlternatives.length &&
          subject.missing &&
          linkedSources.every((id) => declared.has(id)) &&
          (subject.missing.kind === "document"
            ? boundDocument && !documentPresent && linkedSources.every((id) => completeTitles.has(id))
            : normalized(subject.missing.name) === normalized(missing) &&
              [...declared].every(([id, fields]) => fields.every((field) => fieldCovered.has(id + "/" + field))))
        ) {
          status = "unresolvable_in_scope";
          reason = "completed_scoped_check";
          missingItem = subject.missing;
        } else reason = documentPresent ? "document_present_without_answer" : "no_supported_answer";
      }
    }

    resolutions.push({
      kbId,
      id: question.id,
      prompt: question.prompt,
      missing,
      targets,
      sourceEvidence,
      asOf: question.date,
      priority: { rank, category, reason: q.priorityReason },
      status,
      reason,
      attempted: started,
      trace,
      relatedSourceIds: draftSources,
      ...(missingItem ? { missingItem } : {}),
      ...(answer ? { answer } : {}),
      ...(superseded.length ? { superseded } : {}),
    });
  }
  return { resolutions, patches: sorted(patches), relations, conflicts: sorted(conflicts), attempted, spend };
}

async function requireFresh(path: string) {
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing) throw new ResolveError("output_not_fresh", 2);
}

export async function resolve(
  input: ResolveRequest,
  output: string,
  base = process.cwd(),
  readOriginal: ReadOriginal = ({ text }) => text,
) {
  const request = structuredClone(input);
  checkResolveRequest(request);
  if (!localPath(output)) throw new ResolveError("invalid_output", 2);
  const target = absolute(output);
  await requireFresh(target);
  const inputs = await loadInput(request, base);
  const { resolutions, patches, relations, conflicts, attempted, spend } = await runQueue(
    request,
    inputs,
    readOriginal,
  );

  const payloads = new Map(
    [
      ["resolutions.jsonl", resolutions],
      ["draft-patches.jsonl", patches],
      ["relations.jsonl", relations],
      ["conflicts.jsonl", conflicts],
    ].map(([file, rows]) => [file as string, (rows as unknown[]).map(canonical).join("")]),
  );
  const counts = { questions: resolutions.length, resolved: 0, still_open: 0, unresolvable_in_scope: 0 };
  for (const { status } of resolutions) counts[status]++;
  const report = {
    ...inputs.identity,
    status: "ok",
    scopeDigest: inputs.anchors.scopeDigest,
    approvals: Object.fromEntries(Object.entries(request.approval).map(([key, file]) => [key, file.sha256])),
    limits: request.limits,
    attempted,
    spend: { unit: "lookup", actual: spend, remaining: request.limits.maxSpend - spend },
    counts,
    queue: resolutions.map(({ id, priority, status, reason, attempted }) => ({
      id,
      priority,
      status,
      reason,
      attempted,
    })),
    remaining: resolutions.filter(({ status }) => status === "still_open").map(({ id }) => id),
    files: [...payloads].map(([path, bytes]) => ({ path, bytes: Buffer.byteLength(bytes), sha256: sha256(bytes) })),
  };
  const resultDigest = contentDigest(report);
  payloads.set("resolution-report.json", canonical({ ...report, contentDigest: resultDigest }));

  await mkdir(dirname(target), { recursive: true });
  const stage = await mkdtemp(join(dirname(target), ".resolve-"));
  try {
    for (const [path, bytes] of payloads) await writeFile(join(stage, path), bytes, { flag: "wx" });
    await requireFresh(target);
    await rename(stage, target);
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
  return { status: "ok", report: "resolution-report.json", contentDigest: resultDigest, counts } as const;
}
