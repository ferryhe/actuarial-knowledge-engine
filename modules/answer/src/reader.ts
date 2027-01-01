import { resolve } from "node:path";
import { contentDigest, scopeDigest } from "../../../contracts/v1/src/index.ts";
import type { Scope } from "../../../contracts/v1/src/index.ts";
import { climateProfile } from "../../../domains/climate/src/index.ts";
import { readCandidate } from "../../pipeline/src/index.ts";
import { createQuery, readEvidence, readSection, searchRecords, searchWiki } from "../../search/src/index.ts";
import type { EvidenceRequest, Query, Result, WikiHandle } from "../../search/src/index.ts";
import { Stopped, planKey, selector } from "./model.ts";
import type { Plan, TurnBudget } from "./model.ts";
import type { Arm, Context, Snapshot } from "./types.ts";

export const readLimits = { bytes: 24 * 1024 * 1024, pages: 2, hits: 18, sourceReads: 8 };
export type Observation = Extract<Awaited<ReturnType<typeof readEvidence>>, { status: "ok" }>["value"];
const narrowEntities = Object.entries(climateProfile.sources);
const normalize = (value: string) => value.normalize("NFKC").toLowerCase();
export const entitiesIn = (text: string) =>
  narrowEntities
    .filter(([issuer, aliases]) =>
      [issuer, ...aliases].some((name) =>
        /[\p{Script=Han}]/u.test(name)
          ? normalize(text).includes(normalize(name))
          : (" " + normalize(text).replace(/[^\p{L}\p{N}]+/gu, " ") + " ").includes(" " + normalize(name) + " "),
      ),
    )
    .map(([issuer]) => issuer);
export const hasMultipleEntities = (entities: unknown) =>
  Array.isArray(entities) && narrowEntities.filter(([issuer]) => entities.includes(issuer)).length > 1;
export const hasOriginalSelector = (text: string) =>
  (text.match(/\b[\w.-]+\/[\w.-]+\b/gu) ?? []).some((address) => selector(address));
export const needsPriorReference = (text: string) => {
  const question = normalize(text);
  const pronoun =
    /\b(?:it|they|their|its|(?:that|this) (?:one|deadline|date|consultation|document|notice|proposal|rule|event)|the (?:one|other))\b|它|那个|其截止|(?:[这那](?:一?项|次|份)|[上前]一[项次份个])(?:咨询|通知|意见函|提案|规则|会议)/u.exec(
      question,
    ) ??
    /\bthe (?:consultation|document|notice|proposal|rule|event)(?:['’]s (?:closing date|deadline))?(?=\s*(?:[?.!,;]|$)|\s+(?:closes?|opens?|starts?|ends?|begins?|expires?|takes? effect|comes? into force)\b)/u.exec(
      question,
    ) ??
    /^(?:(?:and|then)\s+)?(?:when|what (?:date|time))\s+(?:does|did|will|would|can|could|is|was)\s+(?:that|this)(?=\s+(?:close|closing|open|opening|start|starting|end|ending|begin|expire|take effect|come into force|due)\b)/u.exec(
      question,
    ) ??
    /^(?:那(?:么)?\s*)?这(?:一)?个(?=\s*(?:什么时候|何时|哪[天日]|几[日号]))/u.exec(question);
  if (!pronoun) return false;
  const before = question.slice(0, pronoun.index);
  const operand = question
    .slice(pronoun.index)
    .split(/[!?;。！？；]/u, 1)[0]
    .trim();
  const tail = operand.slice(pronoun[0].length);
  const reference = /^(?:it$|(?:that|this|the) )/u.test(pronoun[0]);
  const comparison = /\b(?:compar(?:e|ed|es|ing|ison)\b[^.!?;。！？；]*?\b(?:to|with|against)|versus)\s*$/u.exec(
    before,
  );
  if (reference && comparison) {
    const fronted = /^(?:(?:in|as)\s+)?$/u.test(before.slice(0, comparison.index));
    const modifier = fronted ? tail.split(/[,，—]/u, 1)[0] : tail;
    return entitiesIn(modifier).length === 0 && !hasOriginalSelector(modifier);
  }
  if (/[与和跟]\s*$/u.test(before) && /^[它这那上前]/u.test(pronoun[0]) && /^\s*(?:相比|比较|对比)/u.test(tail))
    return true;
  const lead = before.split(/[,，;；]/u).at(-1)!;
  if (entitiesIn(lead).length || hasOriginalSelector(lead)) return false;
  return hasSeparateSubject(question) || (entitiesIn(question).length === 0 && !hasOriginalSelector(question));
};
export function isEllipticalFollowUp(text: string) {
  const question = normalize(text)
    .trim()
    .replace(/[?.!。！？]+$/u, "");
  const fragment = question
    .replace(/^(?:and|then|also)\s+/u, "")
    .replace(/^(?:what about|how about|what is|what['’]s)\s+/u, "");
  return (
    /^(?:the\s+)?(?:(?:closing|effective|registration|submission)\s+)?(?:date|deadline|time|work (?:plan|agenda)|comment letter|when)$/u.test(
      fragment,
    ) || /^(?:那(?:么)?)?(?:日期|截止(?:日期|时间)?|工作(?:计划|议程)|意见函)呢$/u.test(question)
  );
}

export const hasSeparateSubject = (text: string) =>
  /\b(?:compar(?:e|ed|es|ing|ison)|versus|counterpart|the other)\b|\b(?:its|their)\b[^?]*\b(?:comment letter|work (?:plan|agenda))\b|比较|相比|对比|它[^？]*?(?:意见函|工作计划|工作议程)/u.test(
    normalize(text),
  );

function value<T>(result: Result<T>): T | undefined {
  if (result.status === "ok") return result.value;
  if (result.status === "end") return;
  throw new Stopped(
    result.status === "budget" ? "tool_budget" : result.status === "denied" ? "denied" : "reader_unavailable",
  );
}

export async function bindWiki(snapshot: Snapshot, scope: Scope, trustedScope: Scope, meter: TurnBudget) {
  const { candidate } = snapshot;
  if (!candidate) return snapshot.wiki;
  const sealed = await meter.run(() =>
    readCandidate(candidate.directory, candidate.digest, trustedScope, candidate.approvedSources),
  );
  if (scopeDigest(sealed.candidate.scope) !== scopeDigest(scope)) throw new Stopped("denied");
  return sealed.wiki;
}

export function bindReader(snapshot: Snapshot, arm: Arm, scope: Scope, trustedScope: Scope, meter: TurnBudget) {
  const { originals, approval } = snapshot;
  if (
    resolve(originals.sources) !== resolve(approval.sources.path) ||
    originals.view !== contentDigest([scopeDigest(scope), null])
  )
    throw new Stopped("denied");
  const query = createQuery({ scope, trustedScope, limits: readLimits });
  meter.trace.snapshotDigest = contentDigest({
    originals: originals.index.sha256,
    records: approval.records.sha256,
    sources: approval.sources.sha256,
    reconciliation: approval.reconciliation.sha256,
    ...(arm === "wiki-assisted" && snapshot.candidate
      ? { candidate: snapshot.candidate.digest }
      : arm === "wiki-assisted" && snapshot.wiki
        ? { wiki: snapshot.wiki.map.sha256 }
        : {}),
  });
  const observed = new Map<string, Observation>();
  const key = (request: EvidenceRequest) => contentDigest(request);

  function read(request: EvidenceRequest, recheck = false) {
    return meter.tool(recheck ? "recheckReference" : "readEvidence", () => readEvidence(query, originals, request));
  }

  async function recheck(context: Context | null | undefined) {
    if (
      !context ||
      context.scopeDigest !== scopeDigest(scope) ||
      !Array.isArray(context.references) ||
      context.references.length !== 1 ||
      !Array.isArray(context.entities)
    )
      return;
    const [reference] = context.references;
    if (
      !reference ||
      !/^[0-9a-f]{64}$/u.test(reference.sourceId) ||
      !/^[0-9a-f]{64}$/u.test(reference.sourceDigest) ||
      !/^[0-9a-f]{64}$/u.test(reference.quoteSha256) ||
      !/^[A-Za-z][\w]{0,39}$/u.test(reference.field) ||
      !Number.isSafeInteger(reference.start) ||
      !Number.isSafeInteger(reference.end) ||
      reference.start < 0 ||
      reference.end <= reference.start
    )
      return;
    const { sourceId, sourceDigest, field, start, end, quoteSha256 } = reference;
    const checking = value(
      await read(
        { selector: { sourceId }, field, range: { start, end }, expected: { sourceDigest, quoteSha256 } },
        true,
      ),
    );
    if (!checking) return;
    const { edition, ref } = checking.receipt;
    return {
      reference: { edition, ref, sourceId, field, start, end, quoteSha256 },
      entities: entitiesIn(checking.text).filter((entity) => context.entities.includes(entity)),
    };
  }

  async function gather(
    rounds: Plan["rounds"],
    wiki: WikiHandle | undefined,
    directSource?: { sourceId: string; field: string },
  ) {
    const repeated = rounds.length === 2 && planKey(rounds[0]) === planKey(rounds[1]);
    const searchRounds = repeated ? rounds.slice(0, 1) : rounds;
    const requests = new Set<string>();
    function alreadyRead(request: EvidenceRequest) {
      const { selector, field } = request;
      return (
        requests.has(key(request)) ||
        [...observed.values()].some(
          ({ receipt }) =>
            receipt.field === field &&
            ("sourceId" in selector
              ? receipt.sourceId === selector.sourceId
              : receipt.edition === selector.edition && receipt.ref === selector.ref),
        )
      );
    }
    async function observe(request: EvidenceRequest, optionalField = false) {
      requests.add(key(request));
      const result = await read(request);
      if (optionalField && result.status === "denied" && result.reason === "source_field") return "source_field";
      const observation = value(result);
      if (observation) observed.set(contentDigest(observation.receipt), observation);
    }
    let unread = false;
    let moreMatches = false;
    let beforeRound = observed.size;
    for (const round of searchRounds) {
      meter.trace.rounds++;
      beforeRound = observed.size;
      const exact = round.selectors.map((name): EvidenceRequest => {
        const [, edition, ref] = selector(name)!;
        return { selector: { edition, ref }, field: "text" };
      });
      const wikiRequests: EvidenceRequest[] = [];
      if (wiki && meter.trace.rounds === 1) {
        try {
          const sections = value(
            await meter.tool("searchWiki", () => searchWiki(query, wiki, { text: round.terms, limit: 2 })),
          );
          meter.trace.wiki = sections ? "hit" : "miss";
          for (const hit of sections?.hits ?? []) {
            const section = value(await meter.tool("readSection", () => readSection(query, wiki, hit.section)));
            for (const citation of section?.citations ?? []) {
              wikiRequests.push({ selector: { sourceId: citation.sourceId }, field: citation.field });
            }
          }
        } catch (error) {
          if (!(error instanceof Stopped) || error.code !== "reader_unavailable") throw error;
          meter.trace.wiki = "unavailable";
        }
      }
      // Keep a call available for an explicitly planned second record search.
      const reservedSearch = meter.trace.rounds < searchRounds.length ? 1 : 0;
      const limit = Math.max(
        1,
        Math.min(
          readLimits.hits - query.ledger.hits,
          meter.trace.budget.toolCalls - meter.trace.tools.length - reservedSearch,
        ),
      );
      const result = value(
        await meter.tool("searchRecords", () => searchRecords(query, originals, { text: round.terms, limit })),
      );
      if (result && result.nextOffset !== null) moreMatches = true;
      const raw = (result?.hits ?? []).map(({ sourceId, field }): EvidenceRequest => ({
        selector: { sourceId },
        field,
      }));
      const direct =
        meter.trace.rounds === 1 && directSource
          ? [{ selector: { sourceId: directSource.sourceId }, field: directSource.field }]
          : [];
      for (const request of [...direct, ...exact, ...wikiRequests, ...raw]) {
        if (alreadyRead(request)) continue;
        if (meter.trace.tools.length >= meter.trace.budget.toolCalls - reservedSearch) {
          unread = true;
          break;
        }
        const { selector: address } = request;
        const exactBody = "edition" in address && request.field === "text";
        if ((await observe(request, exactBody)) !== "source_field" || !exactBody) continue;
        const matched = result?.hits.find(({ edition, ref }) => edition === address.edition && ref === address.ref);
        const fallback = { selector: address, field: matched && matched.field !== "text" ? matched.field : "title" };
        if (alreadyRead(fallback)) continue;
        if (meter.trace.tools.length >= meter.trace.budget.toolCalls - reservedSearch) {
          unread = true;
          break;
        }
        await observe(fallback);
      }
      if (meter.trace.wiki === "miss" && observed.size > beforeRound) meter.trace.wiki = "omission_recovered";
      if ((unread || moreMatches) && meter.trace.tools.length >= meter.trace.budget.toolCalls)
        return "tool_budget" as const;
    }
    if (moreMatches) return "search_incomplete" as const;

    // The other field can add dates or qualifiers after required reads and planned searches.
    for (const { receipt } of [...observed.values()]) {
      if (receipt.field !== "title" && receipt.field !== "text") continue;
      const complement = {
        selector: { edition: receipt.edition, ref: receipt.ref },
        field: receipt.field === "title" ? "text" : "title",
      };
      if (alreadyRead(complement)) continue;
      if (meter.trace.tools.length >= meter.trace.budget.toolCalls) return "tool_budget" as const;
      await observe(complement, true);
    }
    if (repeated) return "repeated_plan" as const;
    if (meter.trace.rounds > 1 && observed.size === beforeRound) return "no_new_evidence" as const;
  }

  return { query, observed, recheck, gather };
}

export function queryLedger(query: Query) {
  const { elapsedMs: _elapsed, ...ledger } = query.ledger;
  return ledger;
}
