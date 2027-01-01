import type { Claim, Source } from "../../../contracts/v1/src/index.ts";
import { locator, meta } from "./input.ts";
import { details, mentions, normalized } from "./links.ts";
import type { identities } from "./links.ts";

export const usable = (value: unknown): value is string =>
  typeof value === "string" &&
  !!value.trim() &&
  !/^(?:unknown|n\/a|no data|not (?:yet )?(?:available|determined|specified|known)|t\.?b\.?d\.?|(?:yet )?to be determined|undetermined|pending(?: (?:determination|confirmation))?|未明确|未知|待定)(?:\s*\([^)]*\))?[.!]?$/iu.test(
    value.trim(),
  );

export const publisher = (source: Source) => {
  const name = locator(source).publisher;
  return typeof name === "string" ? name : "";
};

export function bindSubject(index: ReturnType<typeof identities>, term: string, quotes: string[], origin: string) {
  const anchored = index.matches(term).size > 0;
  const id = index.identify(term, [...quotes, origin]);
  if (anchored && !id) return;
  const terms = id ? index.terms.filter((label) => index.matches(label).has(id)) : [term];
  const nameEvidence = (label: string, section: OriginalLine[]) => {
    const names = index.sharedNames(label);
    return section.filter(({ quote }) => names.some((name) => mentions(name, quote)));
  };
  const identifyHere = (label: string, context: string[], section: OriginalLine[]) => {
    const local = nameEvidence(label, section);
    return index.identify(label, local.length ? local.map(({ quote }) => quote) : context);
  };
  const accepts = (label: string, context: string[], section: OriginalLine[] = []) =>
    id ? identifyHere(label, context, section) === id : normalized(label) === normalized(term);
  const labels = (statement: string, context: string[], includeAmbiguous = false, section: OriginalLine[] = []) =>
    terms.filter((label) => {
      if (!mentions(label, statement)) return false;
      if (!id) return true;
      const found = identifyHere(label, [statement, ...context], section);
      return found === id || (includeAmbiguous && found === undefined);
    });
  if (!quotes.some((statement) => labels(statement, [...quotes, origin]).length)) return;
  return { id, accepts, labels, nameEvidence };
}

const titleWords = (text: string) => normalized(text.replace(/[^\p{L}\p{N}]+/gu, " "));
const matchingTitle = (title: string, expected: string) => mentions(titleWords(expected), titleWords(title));
const noticeWords = (text: string) =>
  text.replace(/\b(?:final notice of approval|notice of final approval)\b/gu, "final approval notice");
type Subject = NonNullable<ReturnType<typeof bindSubject>>;

function documentTypes(name: string, subject: Subject, context: string[] = [], includeAmbiguous = false) {
  const title = titleWords(name);
  const labels = new Set([
    ...subject.labels(name, context, includeAmbiguous),
    ...subject.labels(title, context, includeAmbiguous),
  ]);
  return [...labels].flatMap((label) => {
    const noun = titleWords(label);
    const start = (" " + title + " ").indexOf(" " + noun + " ");
    if (start < 0) return [];
    const descriptor = normalized(title.slice(0, start) + " " + title.slice(start + noun.length)).replace(
      /(?:^the\s+|\s+(?:for|of|on|under|regarding|concerning)(?: the)?$)/gu,
      "",
    );
    return descriptor ? [noticeWords(descriptor)] : [];
  });
}

export function bindDocument(name: string, missing: string, prompt: string, quotes: string[], subject: Subject) {
  const types = documentTypes(name, subject).filter(
    (descriptor) =>
      matchingTitle(noticeWords(titleWords(prompt)), descriptor) ||
      (matchingTitle(descriptor, missing) &&
        quotes.some((quote) => matchingTitle(noticeWords(titleWords(quote)), descriptor))),
  );
  if (!types.length) return;
  // A matching notice with an unresolved shared alias is insufficient to declare the document missing.
  return (title: string, context: string[]) =>
    documentTypes(title, subject, context, true).some(
      (descriptor) => matchingTitle(title, name) || types.some((kind) => matchingTitle(descriptor, kind)),
    );
}

function structuredField(line: string) {
  return /^\s*(?<subject>[^|]+?)\s*\|\s*(?<key>[a-z][a-z0-9-]*):\s*(?<answer>[^\r\n]+?)\s*$/u.exec(line)?.groups;
}

export type OriginalLine = {
  field: string;
  start: number;
  end: number;
  quote: string;
  entry?: ReturnType<typeof structuredField>;
};

export function originalSections(field: string, text: string) {
  const sections: OriginalLine[][] = [];
  let section: OriginalLine[] = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    const quote = line.trim();
    if (quote) {
      const start = offset + Buffer.byteLength(line.slice(0, line.length - line.trimStart().length));
      section.push({ field, start, end: start + Buffer.byteLength(quote), quote, entry: structuredField(quote) });
    } else if (section.length) {
      sections.push(section);
      section = [];
    }
    offset += Buffer.byteLength(line) + 1;
  }
  if (section.length) sections.push(section);
  return sections;
}

const dimensions = ["metric", "units", "period", "geography", "population", "scenario", "baseline", "horizon"];
const periodField = (key: string) => key === "period" || key === "reporting-period";

export function subjectContext(section: OriginalLine[], subject: Subject, identity: string[]) {
  const others = section.flatMap(({ entry }) =>
    entry && !subject.accepts(entry.subject, identity, section) ? [entry.subject] : [],
  );
  const bound = section.map(({ entry, quote }) =>
    entry
      ? subject.accepts(entry.subject, identity, section)
      : !others.some((name) => mentions(name, quote)) && subject.labels(quote, identity, false, section).length > 0,
  );
  // A direct continuation can qualify its adjacent statement within a single-subject section.
  return section.filter(({ entry, quote }, index) =>
    entry
      ? bound[index] && (dimensions.includes(entry.key) || periodField(entry.key) || entry.key === "exposure")
      : bound[index] || (!others.length && bound[index - 1] && /^this\b/iu.test(quote)),
  );
}

const topicTerms = [
  ["exposure", /\b(?:exposure|exposed)\b|暴露/u],
  ["hours", /\b(?:hours lost|lost work hours)\b|工时损失/u],
  ["rainfall", /\b(?:rainfall|precipitation)\b|降雨/u],
  ["claims", /\b(?:insurance claims|reported claims|claim costs?)\b|保险索赔/u],
] as const;

function topics(text: string) {
  return topicTerms.filter(([, pattern]) => pattern.test(normalized(text))).map(([term]) => term);
}

function periodYears(text: string) {
  const entry = structuredField(text);
  if (entry && periodField(entry.key)) {
    return entry.answer.match(/\b(?:19|20)\d{2}\b/gu) ?? [];
  }
  const years = new Set<string>();
  const terms =
    /\b(?:fy|in|during|for|through|program(?:me)? year|reporting year)\s*((?:19|20)\d{2})(?![-\w])|\b((?:19|20)\d{2})\s+(?:program(?:me)?|survey|cohort|period|season|campaign|reporting year)\b/giu;
  for (const match of text.matchAll(terms)) years.add(match[1] ?? match[2]);
  if (/^(?:19|20)\d{2}$/u.test(text.trim())) years.add(text.trim());
  return [...years];
}

const units = new Map([
  ["millimetres", "mm"],
  ["millimeters", "mm"],
  ["毫米", "mm"],
  ["centimetres", "cm"],
  ["centimeters", "cm"],
  ["厘米", "cm"],
  ["inch", "inches"],
  ["英寸", "inches"],
  ["percent", "%"],
  ["per cent", "%"],
]);
const unit = (value: string) => units.get(normalized(value)) ?? normalized(value);
function reportedUnits(text: string[]) {
  const reported = /\b(?:measured|reported|expressed) in ([a-z]+(?: cent)?|%)(?=\W|$)/giu;
  return text.flatMap((part) => [...part.matchAll(reported)].map((match) => unit(match[1])));
}

export function scopeConditions(targets: Claim[], targetText: string[], missing: string) {
  const required = targets.flatMap((claim) =>
    dimensions.flatMap((key) => {
      const value = details(claim)[key];
      return usable(value) && key !== missing ? [{ key, value }] : [];
    }),
  );
  const denominator = missing === "denominator";
  const expectedTopics = denominator ? topics(targetText.join("\n")) : [];
  const years = new Set(
    [...targetText, ...required.filter(({ key }) => key === "period").map(({ value }) => value)].flatMap(periodYears),
  );

  function fits(statement: string, context: string[], claim?: Claim, qualifiers: OriginalLine[] = []) {
    const supplied = claim ? details(claim) : {};
    const text = [statement, ...context];
    const explicitPeriods = qualifiers.filter(({ entry }) => entry && periodField(entry.key)).map(({ quote }) => quote);
    const periods = explicitPeriods.length ? explicitPeriods : text;
    const actualYears = new Set([...periods, ...[supplied.period].filter(usable)].flatMap(periodYears));
    if (years.size && (years.size !== actualYears.size || [...years].some((year) => !actualYears.has(year))))
      return false;
    const statedTopics = topics(statement);
    const explicitTopics = qualifiers.filter(({ entry }) => entry?.key === "metric" || entry?.key === "exposure");
    const actualTopics = explicitTopics.length
      ? topics(explicitTopics.map(({ quote }) => quote).join("\n"))
      : statedTopics.length
        ? statedTopics
        : topics(context.join("\n"));
    const topicMatches =
      expectedTopics.length > 0 &&
      expectedTopics.length === actualTopics.length &&
      expectedTopics.every((topic) => actualTopics.includes(topic));
    if (expectedTopics.length && !topicMatches) return false;
    const method = denominator && (!claim || meta(claim).kind !== "metric");
    return required.every(({ key, value }) => {
      const equivalent = (actual: string) =>
        key === "units" ? unit(actual) === unit(value) : normalized(actual) === normalized(value);
      const declared = qualifiers.flatMap(({ entry }) =>
        entry && (entry.key === key || (key === "period" && periodField(entry.key))) ? [entry.answer] : [],
      );
      if (declared.length && !declared.every(equivalent)) return false;
      const actual = supplied[key];
      if (usable(actual)) return equivalent(actual);
      if (declared.length) return true;
      if (key === "units") {
        const stated = reportedUnits(text);
        if (stated.length) return stated.every((entry) => entry === unit(value));
      }
      if (text.some((part) => mentions(value, part))) return true;
      // A sourced method for the same metric can define its basis independently of the reported unit.
      return (
        method &&
        topicMatches &&
        (key === "units" || (key === "metric" && topics(value).some((topic) => actualTopics.includes(topic))))
      );
    });
  }
  return { fits };
}
