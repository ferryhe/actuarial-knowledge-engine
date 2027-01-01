import { contentDigest, scopeDigest } from "../../../contracts/v1/src/index.ts";
import type { Claim, EvidenceSpan, Json, OpenQuestion, Source } from "../../../contracts/v1/src/index.ts";
import type { Batch } from "./batch.ts";
import { count, lastDay, object, text } from "./input.ts";
import type { ExtractRequest } from "./input.ts";

const namespace = "org.ake.extract";
const roles = ["source", "published", "observed", "effective"] as const;
const months = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const statuses = new Set([
  "unknown",
  "projected",
  "estimated",
  "modelled",
  "measured",
  "observed",
  "provisional",
  "proposed",
  "consultative",
  "adopted",
  "in-force",
  "scheduled",
  "confirmed",
  "expired",
  "superseded",
]);
const affirmativeLegalStatus: Record<string, RegExp> = {
  adopted: /\b(?:adopted|finalized|finalised)\b|[已获獲]通[过過]/giu,
  "in-force": /\b(?:in force|in effect|entered into force)\b|[已現现]生效/giu,
};
const effectiveDateRole = /(?:^|-)(?:effective-(?:date|day|start)|entry-into-force)(?:-|$)/u;
const tentativeRole = /(?:^|-)(?:proposed|draft|tentative|conditional|possible|unconfirmed|unknown)(?:-|$)/u;
const tentativeStatus = new Set(["unknown", "proposed", "consultative", "provisional"]);
const effectiveDatePredicate =
  /\b(?:(?:will|shall)\s+)?(?:(?:takes?|took) effect|enter(?:s|ed)? into force|(?:comes?|came) into (?:force|effect)|(?:becomes?|became) effective)\b|\b(?:(?:is|was|will be|shall be)\s+(?:effective|in force|in effect)|effective date (?:is|was set for|has been set for)|effective(?=\s+(?:on|from|as of)\b))\b/giu;
const conditionalEffect = /\b(?:if|unless|subject to)\b/iu;
const tentativeInstrument =
  /\b(?:draft|proposed)\s+(?:[\p{L}-]+\s+){0,5}(?:rule|law|regulation|standard|policy|order)\s*$/iu;
const unasserted =
  /\b(?:not|never|no\s+longer|yet|proposed|pending|will|would|may|might|can|could|should|expected|anticipated)\s+(?:(?:yet|been|be|to|\p{L}+ly)\s+)*$|尚未\s*$/iu;
const measurementCue =
  /(?<observed>\b(?:measured|observed|recorded)\b|[实實][测測])|\b(?:projected|projections?|forecasts?|estimat(?:e[ds]?|ing)|modelled|modeled|proxied|work-year equivalents)\b|预估|預估/giu;
const sentenceBoundary = /[;\n。；!?]|\.(?=\s|$)|$/gu;
const dateLabels = {
  published: /\b(?:published|released|issued|publication date|release date)\b|发布(?:日期)?|發布(?:日期)?/giu,
  observed: /\b(?:observed|measured|recorded|observation date|measurement date)\b|观测(?:日期)?|觀測(?:日期)?/giu,
  effective: new RegExp(effectiveDatePredicate.source + "|\\beffective date\\b|生效日期", "giu"),
};
const dateConnector = /^\s*(?:(?:on|in|from|as of)\s+)?[:：]?\s*$/iu;
const postposedDateLabel = /^\s*[(：:]?\s*$/u;
const attachedCue = /^\s*(?:(?:is|are|was|were|as|then|now|later|\p{L}+ly)\s+)*$/iu;
const key = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$(?![\s\S])/u.test(value);
const unique = <T extends { id: string }>(rows: T[]) =>
  [...new Map(rows.map((row) => [row.id, row])).values()].sort((a, b) => (a.id < b.id ? -1 : 1));

class Rejected extends Error {
  constructor(code: string) {
    super(code);
  }
}

function stop(reason: string): never {
  throw new Rejected(reason);
}

const literal = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const numberSeparator = "[.,]";
const numberEnd = "(?!" + numberSeparator + "[0-9])";

function amountPattern(value: string): RegExp {
  return new RegExp(
    "(?<![a-zA-Z0-9_.+−-]|[0-9]" + numberSeparator + ")" + literal(value) + "(?![a-zA-Z0-9_])" + numberEnd,
    "gu",
  );
}

type DateNumber = { iso: string; plain: string };
type DateMonth = DateNumber & { name: string };
const monthSpellings = (name: string) => `(?:${name}|${name.slice(0, 3)}\\.?)`;
const anyMonth: DateMonth = {
  iso: "(?:0[1-9]|1[0-2])",
  plain: "(?:[1-9]|1[0-2])",
  name: `(?:${months.map(monthSpellings).join("|")})`,
};
const anyDay: DateNumber = { iso: "(?:0[1-9]|[12][0-9]|3[01])", plain: "(?:[1-9]|[12][0-9]|3[01])" };
const monthBeforeDot = new RegExp(`\\b(?:${months.map((month) => month.slice(0, 3)).join("|")})$`, "iu");
const dateAfterDot = new RegExp(`^\\s+(?:${anyDay.plain},\\s+)?[0-9]{4}\\b`, "u");

function datePattern(year: string, month?: DateMonth, day?: DateNumber): RegExp {
  const iso = [year, month?.iso, day?.iso].filter(Boolean).join("-");
  const expressions = [iso];
  if (month) {
    const chineseMonth = `${year}年${month.plain}月`;
    if (day) {
      expressions.push(
        `${day.plain}\\s+${month.name}\\s+${year}`,
        `${month.name}\\s+${day.plain},\\s+${year}`,
        `${chineseMonth}${day.plain}日`,
      );
    } else {
      expressions.push(`${month.name}\\s+${year}`, chineseMonth);
    }
  }
  return new RegExp("(?<![0-9])(?:" + expressions.join("|") + ")(?![0-9])", "giu");
}

function morePreciseEndpointDates(value: string): RegExp[] {
  const year = /[0-9]{4}/u.exec(value)?.[0];
  if (!year) return [];
  const month = datePattern(year, anyMonth);
  if (value === year) return [datePattern(year, anyMonth, anyDay), month];
  if (month.exec(value)?.[0] === value) return [datePattern(year, anyMonth, anyDay)];
  return [];
}

function asOf(
  value: unknown,
  quotes: (value: unknown, allowEmpty?: boolean) => Citation[],
  source: Source,
  request: ExtractRequest,
) {
  if (!object(value) || !roles.some((role) => role === value.role)) stop("invalid_as_of");
  const role = value.role as (typeof roles)[number];
  const evidence = quotes(value.evidence, true);
  if (value.precision === "unknown" && value.value === "" && evidence.length === 0) {
    return { date: { status: "unknown", role } satisfies Claim["date"], evidence };
  }
  const { precision, value: date } = value;
  if (
    !text(date) ||
    (precision !== "day" && precision !== "month" && precision !== "year") ||
    date.length !== { day: 10, month: 7, year: 4 }[precision]
  )
    stop("invalid_as_of");
  const through = lastDay(date);
  if (
    !through ||
    through > request.scope.asOf ||
    (request.scope.cutoff.kind === "history" && through > request.scope.cutoff.through) ||
    !supportsDate(date, role, jointEvidence(evidence, source), source)
  )
    stop("invalid_as_of");
  return { date: { status: "known", role, precision, value: date } satisfies Claim["date"], evidence };
}

type Location = Pick<EvidenceSpan, "field" | "start" | "end">;
type QuotedRange = { span: Location; quote: string };
type Citation = QuotedRange & { span: EvidenceSpan };

function contains(outer: Location, inner: Location): boolean {
  return outer.field === inner.field && outer.start <= inner.start && outer.end >= inner.end;
}

function overlaps(question: EvidenceSpan, metric: Location, source: Source): boolean {
  return (
    question.sourceId === source.id &&
    question.sourceDigest === source.digest &&
    question.field === metric.field &&
    question.start < metric.end &&
    metric.start < question.end
  );
}

function jointEvidence(evidence: readonly Citation[], source: Source): QuotedRange[] {
  const ordered = evidence
    .map(({ span }) => span)
    .sort((left, right) => (left.field === right.field ? left.start - right.start : left.field < right.field ? -1 : 1));
  const ranges: Location[] = [];
  for (const { field, start, end } of ordered) {
    const previous = ranges.at(-1);
    if (previous?.field === field && start <= previous.end) previous.end = Math.max(previous.end, end);
    else ranges.push({ field, start, end });
  }
  // Contiguous proof is checked together and the original span IDs stay intact.
  return ranges.map((span) => ({
    span,
    quote: Buffer.from(source.fields[span.field].text).subarray(span.start, span.end).toString("utf8"),
  }));
}

function quotedOffsets({ span, quote }: QuotedRange, original: string) {
  const start = Buffer.from(original).subarray(0, span.start).toString("utf8").length;
  return { start, end: start + quote.length };
}

function* precisionMatches(original: string, pattern: RegExp, morePrecise: readonly RegExp[]) {
  // The full date can extend outside the exact quoted range.
  const complete = morePrecise.flatMap((pattern) => Array.from(original.matchAll(pattern)));
  for (const match of original.matchAll(pattern)) {
    const end = match.index + match[0].length;
    if (!complete.some((date) => date.index <= match.index && end <= date.index + date[0].length)) yield match;
  }
}

function citedMatch(
  citation: QuotedRange,
  original: string,
  pattern: RegExp,
  morePrecise: readonly RegExp[] = [],
): boolean {
  const { start, end } = quotedOffsets(citation, original);
  for (const match of precisionMatches(original, pattern, morePrecise)) {
    if (match.index >= end) break;
    if (start <= match.index && match.index + match[0].length <= end) return true;
  }
  return false;
}

function* citedSentences(citation: QuotedRange, original: string) {
  const { start, end } = quotedOffsets(citation, original);
  let cursor = 0;
  for (const boundary of original.matchAll(sentenceBoundary)) {
    if (
      boundary[0] === "." &&
      monthBeforeDot.test(original.slice(0, boundary.index)) &&
      dateAfterDot.test(original.slice(boundary.index + 1))
    )
      continue;
    if (start < boundary.index && end > cursor) {
      yield {
        text: original.slice(cursor, boundary.index),
        offset: cursor,
        start: Math.max(0, start - cursor),
        end: Math.min(end, boundary.index) - cursor,
      };
    }
    if (boundary.index >= end) break;
    cursor = boundary.index + boundary[0].length;
  }
}

function affirmativeCue(text: string, offset: number, effect = false): boolean {
  const introduction = text.slice(0, offset);
  return (
    !unasserted.test(introduction) &&
    !(effect && (conditionalEffect.test(text) || tentativeInstrument.test(introduction)))
  );
}

function supportsDate(value: string, role: Claim["date"]["role"], evidence: QuotedRange[], source: Source): boolean {
  const [year, isoMonth, isoDay] = value.split("-");
  const month = isoMonth
    ? { iso: isoMonth, plain: String(Number(isoMonth)), name: monthSpellings(months[Number(isoMonth) - 1]) }
    : undefined;
  const day = isoDay ? { iso: isoDay, plain: String(Number(isoDay)) } : undefined;
  const pattern = datePattern(year, month, day);
  const morePrecise = day ? [] : [datePattern(year, month ?? anyMonth, anyDay)];
  if (!month) morePrecise.push(datePattern(year, anyMonth));
  let found = false;
  let labeled = false;
  for (const citation of evidence) {
    for (const { text, start, end } of citedSentences(citation, source.fields[citation.span.field].text)) {
      for (const date of precisionMatches(text, pattern, morePrecise)) {
        const past = date.index + date[0].length;
        if (date.index < start || past > end) continue;
        if (role === "source") return true;
        found = true;
        for (const [label, predicate] of Object.entries(dateLabels)) {
          for (const cue of text.matchAll(predicate)) {
            const cueEnd = cue.index + cue[0].length;
            const leadsDate = cueEnd <= date.index && dateConnector.test(text.slice(cueEnd, date.index));
            const followsDate =
              cue.index >= past &&
              postposedDateLabel.test(text.slice(past, cue.index)) &&
              /^\s*(?:\)|$)/u.test(text.slice(cueEnd));
            if (!leadsDate && !followsDate) continue;
            labeled = true;
            if (label === role && affirmativeCue(text, cue.index, label === "effective")) return true;
          }
        }
      }
    }
  }
  return found && !labeled && role !== "effective";
}

function measurementStatements(primary: QuotedRange, proof: Location, original: string): Location[] {
  return Array.from(citedSentences(primary, original), ({ text, offset }) => {
    const start = Buffer.byteLength(original.slice(0, offset));
    return {
      field: proof.field,
      start: Math.max(proof.start, start),
      end: Math.min(proof.end, start + Buffer.byteLength(text)),
    };
  });
}

function legalStatus(
  citation: QuotedRange,
  original: string,
  predicate: RegExp,
  effect?: { endpoint?: string },
): boolean {
  const endpoint = effect?.endpoint && literal(effect.endpoint);
  const after = endpoint && new RegExp("^\\s*(?:(?:on|from|as of)\\s+)?" + endpoint + "(?![\\p{L}\\p{N}])", "iu");
  const before = endpoint && new RegExp("^\\s*(?:on|from|as of)\\s+" + endpoint + "(?=[\\s,]|$)", "iu");
  let asserted = false;
  for (const { text, start, end } of citedSentences(citation, original)) {
    for (const match of text.matchAll(predicate)) {
      const past = match.index + match[0].length;
      if (match.index < start || past > end) continue;
      if (after && before && !after.test(text.slice(past, end)) && !before.test(text.slice(start, match.index)))
        continue;
      if (!affirmativeCue(text, match.index, Boolean(effect))) return false;
      asserted = true;
    }
  }
  return asserted;
}

function measured(citation: QuotedRange, original: string, value?: string): boolean {
  const amount = value && amountPattern(value);
  let compatible = true;
  for (const { text, start, end } of citedSentences(citation, original)) {
    const cues = Array.from(text.matchAll(measurementCue));
    const observed = (cue: RegExpExecArray) =>
      Boolean(cue.groups?.observed) && !unasserted.test(text.slice(0, cue.index));
    const supports = (to: number) => {
      // The status cue leading into the amount or attached directly after it qualifies that amount.
      const cue =
        cues.find(({ index }) => index >= to && attachedCue.test(text.slice(to, index))) ??
        cues.findLast(({ index }) => index < to);
      return !cue || observed(cue);
    };
    if (amount) {
      for (const match of text.matchAll(amount)) {
        const to = match.index + match[0].length;
        if (start <= match.index && to <= end && supports(to)) return true;
      }
    } else {
      if (cues.some((cue) => start <= cue.index && cue.index + cue[0].length <= end && observed(cue))) return true;
      compatible &&= supports(end);
    }
  }
  return !amount && compatible;
}

function attachedBasis(statement: string, basis: RegExpExecArray, start: number, end: number): boolean {
  const past = basis.index + basis[0].length;
  if (past <= start) return !/\b(?:and|while|whereas)\b/iu.test(statement.slice(past, start));
  const newMeasurement = /\b(?:while|whereas|observed|measured|recorded|reported|estimated|projected|forecast)\b/iu;
  return !newMeasurement.test(statement.slice(end, basis.index));
}

function denominatorSupported(
  value: string,
  primary: QuotedRange,
  evidence: QuotedRange[],
  source: Source,
  details: Record<string, Json>,
): boolean {
  const expected = literal(value).replace(/\s+/gu, "\\s+");
  const quantity = "(?:(?:the|about|approximately)\\s+)*" + expected + "(?![\\p{L}\\p{N}_])" + numberEnd;
  const explicitBasis = new RegExp(
    "(?:\\b(?:per|out of|divided by|among|(?:standard|reference) (?:work )?year of)\\s+|" +
      "\\b(?:denominator|comparison basis)\\s*(?:is\\s+|of\\s+|[:=]\\s*)|分母\\s*(?:[为為是：:]\\s*)?|每)" +
      quantity,
    "giu",
  );
  const annualOrObservationBasis = new RegExp(
    "\\b(?:using|specify|specifies)\\s+" + quantity + "\\s+per\\s+(?:work year|observation)\\b",
    "giu",
  );
  const inapplicable = /^(?:no denominator (?:applies|is needed)|not a (?:rate or )?ratio|无需分母|無需分母)$/iu;
  if (inapplicable.test(value)) return true;

  const primaryField = primary.span.field;
  const original = source.fields[primaryField].text;
  const primaryOffsets = quotedOffsets(primary, original);
  const amount = [details.value, details.amount].find((value): value is string => text(value) && value !== "unknown");
  const target = amount && amountPattern(amount.trim());
  const terms = [details.metric, details.units].filter(
    (term): term is string => text(term) && term !== "unknown" && citedMatch(primary, original, amountPattern(term)),
  );
  const named = terms.map((term) => literal(term).replace(/\s+/gu, "\\s+")).join("|");
  const methodology =
    named &&
    new RegExp(
      `(?<![\\p{L}\\p{N}_])(?:each\\s+(?:${named})\\s+is|` +
        `(?:${named})\\s+(?:methods?\\s+)?(?:uses?|specif(?:y|ies)|(?:is|are) calculated))\\b`,
      "iu",
    );
  for (const citation of evidence) {
    const field = citation.span.field;
    for (const { text, offset, start, end } of citedSentences(citation, source.fields[field].text)) {
      const bases = [...text.matchAll(explicitBasis), ...text.matchAll(annualOrObservationBasis)].filter(
        (match) => start <= match.index && match.index + match[0].length <= end,
      );
      if (!bases.length) continue;
      const primaryStart = primaryOffsets.start - offset;
      const primaryEnd = primaryOffsets.end - offset;
      const sameStatement = field === primaryField && primaryStart < text.length && primaryEnd > 0;
      if (!sameStatement) {
        if (methodology && methodology.test(text.slice(start, end))) return true;
        continue;
      }
      const anchors = target
        ? [...text.matchAll(target)].filter(
            (match) => match.index < primaryEnd && match.index + match[0].length > primaryStart,
          )
        : [];
      if (
        bases.some((basis) =>
          anchors.length
            ? anchors.some((anchor) => attachedBasis(text, basis, anchor.index, anchor.index + anchor[0].length))
            : attachedBasis(text, basis, primaryStart, primaryEnd),
        )
      )
        return true;
    }
  }
  return false;
}

export function locator(source: Source): Record<string, Json> & { urls: string[] } {
  const climate = source.extensions?.["io.github.ferryhe.climate"];
  if (!climate) return { urls: [] };
  const { archiveKey, country, source: publisher, page, endPage, input, urls } = climate;
  return {
    archiveKey: archiveKey ?? null,
    country: country ?? null,
    publisher: publisher ?? null,
    page: page ?? null,
    endPage: endPage ?? null,
    input: input ?? null,
    urls: Array.isArray(urls)
      ? urls.filter((url): url is string => typeof url === "string" && /^https?:\/\//iu.test(url))
      : [],
  };
}

function extractProposals(
  value: Record<string, unknown>,
  source: Source,
  batch: Batch,
  request: ExtractRequest,
  permitted: ReadonlyMap<string, Source>,
) {
  const parts = new Map(batch.parts.map((part) => [part.id, part]));
  const kbId = source.kbId;
  const scoped = scopeDigest(request.scope);
  const evidence: EvidenceSpan[] = [];
  const observation = {
    kbId,
    publication: "draft" as const,
    revision: source.revision,
    access:
      source.access === "restricted" || batch.parts.some(({ field }) => source.fields[field].access === "restricted")
        ? ("restricted" as const)
        : ("public" as const),
  };

  function cites(value: unknown, allowEmpty = false): Citation[] {
    if (!Array.isArray(value) || value.length > 128 || (!allowEmpty && !value.length)) stop("invalid_span");
    return value.map((entry: unknown) => {
      if (
        !object(entry) ||
        !text(entry.partId) ||
        !text(entry.quote) ||
        !count(entry.start) ||
        !count(entry.end) ||
        entry.start >= entry.end
      )
        stop("invalid_span");
      const part = parts.get(entry.partId);
      if (!part || entry.start < part.start || entry.end > part.end) stop("invalid_span");
      const bytes = Buffer.from(part.text);
      const start = entry.start - part.start;
      const end = entry.end - part.start;
      if (
        (bytes[start] & 0xc0) === 0x80 ||
        (bytes[end] & 0xc0) === 0x80 ||
        !bytes.subarray(start, end).equals(Buffer.from(entry.quote))
      )
        stop("invalid_span");
      const origin = {
        kbId,
        scopeDigest: scoped,
        sourceId: source.id,
        sourceDigest: source.digest,
        field: part.field,
        start: entry.start,
        end: entry.end,
      };
      const span = { ...origin, id: contentDigest(origin) };
      evidence.push(span);
      return { span, quote: entry.quote };
    });
  }

  if (!Array.isArray(value.facts) || !Array.isArray(value.questions) || typeof value.emptyReason !== "string") {
    stop("invalid_proposals");
  }
  const producer = {
    batchId: batch.id,
    sourceId: source.id,
    sourceDigest: source.digest,
    edition: source.edition,
  };
  const metrics = new Map<number, { id: string; primary: Location; ranges: Location[]; dates: Location[] }>();
  const claims: Claim[] = value.facts.map((fact: unknown, index) => {
    if (
      !object(fact) ||
      !text(fact.kind) ||
      !["claim", "metric", "entity", "relation"].includes(fact.kind) ||
      !key(fact.role) ||
      !text(fact.status) ||
      !statuses.has(fact.status) ||
      !Array.isArray(fact.details)
    ) {
      stop("invalid_fact");
    }
    const factEvidence = cites(fact.evidence);
    const primary = factEvidence[0];
    const proof = jointEvidence(factEvidence, source);
    const primaryProof = proof.find(({ span }) => contains(span, primary.span));
    const timing = asOf(fact.asOf, cites, source, request);
    const evidenceIds = unique([...factEvidence, ...timing.evidence].map(({ span }) => span)).map(({ id }) => id);
    if (evidenceIds.length > 128) stop("invalid_span");
    const details: Record<string, Json> = Object.create(null);
    for (const item of fact.details as unknown[]) {
      if (
        !object(item) ||
        !key(item.key) ||
        !text(item.value) ||
        (item.value !== "unknown" && !proof.some(({ quote }) => quote.includes(item.value as string)))
      ) {
        stop("unverified_qualifier");
      }
      if (item.key !== "denominator" && /[0-9]/u.test(item.value)) {
        const value = item.value.trim();
        const pattern = amountPattern(value);
        const morePrecise = item.key === "endpoint" ? morePreciseEndpointDates(value) : [];
        if (
          !proof.some((citation) => citedMatch(citation, source.fields[citation.span.field].text, pattern, morePrecise))
        ) {
          stop("unverified_qualifier");
        }
      }
      if (item.key === "alias") {
        const aliases = (details.alias as string[] | undefined) ?? [];
        details.alias = [...new Set([...aliases, item.value])].sort();
      } else {
        if (Object.hasOwn(details, item.key)) stop("invalid_fact");
        details[item.key] = item.value;
      }
    }
    const denominator = details.denominator;
    if (
      text(denominator) &&
      denominator !== "unknown" &&
      !denominatorSupported(denominator, primary, proof, source, details)
    ) {
      stop("unverified_denominator");
    }
    const legalAssertion = Object.hasOwn(affirmativeLegalStatus, fact.status) && affirmativeLegalStatus[fact.status];
    const assertsEffectDate =
      effectiveDateRole.test(fact.role) &&
      !tentativeRole.test(fact.role) &&
      (!tentativeStatus.has(fact.status) || /(?:^|-)confirmed(?:-|$)/u.test(fact.role));
    if (legalAssertion || assertsEffectDate) {
      const original = source.fields[primary.span.field].text;
      const supports = (predicate: RegExp, effect?: { endpoint?: string }) =>
        legalStatus(primary, original, predicate, effect) ||
        (primaryProof && legalStatus(primaryProof, original, predicate, effect));
      if (legalAssertion && !supports(legalAssertion)) stop("unverified_status");
      const endpoint = details.endpoint ?? details["effective-date"];
      if (
        assertsEffectDate &&
        !supports(effectiveDatePredicate, {
          endpoint: text(endpoint) && endpoint !== "unknown" ? endpoint : undefined,
        })
      )
        stop("unverified_status");
    }
    if (fact.status === "observed" || fact.status === "measured") {
      const values = [details.value, details.amount].filter(
        (value): value is string => text(value) && value !== "unknown",
      );
      const supported = values.length
        ? values.every((value) => {
            const amount = value.trim();
            const relevant = primary.quote.includes(amount) ? [primary] : proof;
            return relevant.some((citation) => measured(citation, source.fields[citation.span.field].text, amount));
          })
        : measured(primary, source.fields[primary.span.field].text);
      if (!supported) stop("unverified_status");
    }
    if (fact.kind === "entity" && (!details.name || details.name === "unknown")) stop("invalid_fact");
    if (
      fact.kind === "relation" &&
      ["subject", "predicate", "object"].some((name) => !details[name] || details[name] === "unknown")
    )
      stop("invalid_fact");
    const id = contentDigest([
      "claim",
      source.id,
      source.revision,
      fact.kind,
      fact.role,
      fact.status,
      timing.date,
      primary.span.id,
      details,
    ]);
    if (fact.kind === "metric") {
      if (!details.denominator) stop("missing_denominator_question");
      if (details.denominator === "unknown") {
        const proof = primaryProof?.span ?? primary.span;
        metrics.set(index, {
          id,
          primary: primary.span,
          ranges: measurementStatements(primary, proof, source.fields[proof.field].text),
          dates: timing.evidence.map(({ span }) => span),
        });
      }
    }
    return {
      ...observation,
      id,
      nativeKey: id,
      date: timing.date,
      text: primary.quote,
      evidenceIds,
      qualifiers: Object.entries(details)
        .filter(([name]) => name !== "alias")
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([name, value]) => name + "=" + value),
      extensions: {
        [namespace]: {
          ...producer,
          kind: fact.kind,
          role: fact.role,
          status: fact.status,
          details,
          primaryEvidenceId: primary.span.id,
          asOfEvidenceIds: unique(timing.evidence.map(({ span }) => span)).map(({ id }) => id),
        },
      },
    };
  });
  const proposedQuestions = value.questions.map((question: unknown) => {
    if (
      !object(question) ||
      !key(question.missing) ||
      !text(question.prompt) ||
      !question.prompt.trim() ||
      !text(question.priorityReason) ||
      !question.priorityReason.trim() ||
      !Array.isArray(question.candidateSourceIds) ||
      !question.candidateSourceIds.every(text) ||
      !Array.isArray(question.targetFactIndices) ||
      !question.targetFactIndices.every(count) ||
      new Set(question.targetFactIndices).size !== question.targetFactIndices.length ||
      (question.missing !== "denominator" && question.targetFactIndices.length)
    )
      stop("invalid_question");
    const questionSpans = unique(cites(question.evidence).map(({ span }) => span));
    const targetClaimIds = [
      ...new Set(
        question.targetFactIndices.map((index) => {
          const metric = metrics.get(index);
          if (!metric) stop("invalid_question");
          if (
            !questionSpans.some(
              (span) =>
                metric.ranges.some((range) => overlaps(span, range, source)) &&
                (overlaps(span, metric.primary, source) || !metric.dates.some((date) => contains(date, span))),
            )
          ) {
            stop("missing_denominator_question");
          }
          return metric.id;
        }),
      ),
    ].sort();
    const evidenceIds = questionSpans.map(({ id }) => id);
    const target = question.prompt.trim().normalize("NFC").replace(/\s+/gu, " ");
    const identity = ["question", source.id, source.revision, question.missing, target, evidenceIds];
    if (targetClaimIds.length) identity.push(targetClaimIds);
    const id = contentDigest(identity);
    const candidateSourceIds = [...new Set<string>(question.candidateSourceIds)].sort();
    const candidateLocators = candidateSourceIds.map((id) => {
      const candidate = permitted.get(id);
      if (!candidate || id === source.id) stop("invalid_question");
      return {
        sourceId: id,
        sourceDigest: candidate.digest,
        nativeKey: candidate.nativeKey,
        locator: locator(candidate),
      };
    });
    const candidateLinks = candidateLocators.flatMap(({ locator }) => locator.urls);
    return {
      ...observation,
      id,
      nativeKey: id,
      date: source.date,
      status: "open",
      qualifiers: [question.missing],
      prompt: question.prompt,
      evidenceIds,
      extensions: {
        [namespace]: {
          ...producer,
          missing: question.missing,
          priorityReason: question.priorityReason,
          ...(targetClaimIds.length ? { targetClaimIds } : {}),
          candidateSourceIds,
          candidateLocators,
          candidateLinks: [...new Set(candidateLinks)].sort(),
        },
      },
    } satisfies OpenQuestion;
  });
  const byQuestionId = new Map<string, (typeof proposedQuestions)[number]>();
  for (const question of proposedQuestions) {
    const prior = byQuestionId.get(question.id);
    if (!prior) {
      byQuestionId.set(question.id, question);
      continue;
    }
    const current = question.extensions[namespace];
    const previous = prior.extensions[namespace];
    const representative =
      question.prompt < prior.prompt ||
      (question.prompt === prior.prompt && current.priorityReason < previous.priorityReason)
        ? question
        : prior;
    const candidates = new Map(
      [...previous.candidateLocators, ...current.candidateLocators].map(
        (candidate) => [candidate.sourceId, candidate] as const,
      ),
    );
    const selected = representative.extensions[namespace];
    selected.candidateSourceIds = [...candidates.keys()].sort();
    selected.candidateLocators = selected.candidateSourceIds.map((id) => candidates.get(id)!);
    selected.candidateLinks = [...new Set(selected.candidateLocators.flatMap(({ locator }) => locator.urls))].sort();
    byQuestionId.set(question.id, representative);
  }
  const questions = [...byQuestionId.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  const linkedMetrics = new Set(questions.flatMap((question) => question.extensions[namespace].targetClaimIds ?? []));
  if ([...metrics.values()].some(({ id }) => !linkedMetrics.has(id))) stop("missing_denominator_question");
  const empty = claims.length + questions.length === 0;
  if (empty !== Boolean(value.emptyReason.trim())) stop("missing_empty_reason");
  return { claims: unique(claims), questions, evidence: unique(evidence), emptyReason: value.emptyReason };
}

export function proposals(
  value: Record<string, unknown>,
  source: Source,
  batch: Batch,
  request: ExtractRequest,
  permitted: ReadonlyMap<string, Source>,
) {
  try {
    return { ok: true as const, ...extractProposals(value, source, batch, request, permitted) };
  } catch (error) {
    if (error instanceof Rejected) return { ok: false as const, reason: error.message };
    throw error;
  }
}
