import { contentDigest, scopeDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import {
  byId,
  check,
  equal,
  hash,
  idList,
  ids,
  json,
  lastDay,
  object,
  order,
  pin,
  priorDraftIds,
  word,
} from "./input.ts";
import type { Fragment, Question, RenderRequest, Reviewed } from "./input.ts";

export type References = { claimIds: string[]; citationIds: string[]; questionIds: string[]; findingIds: string[] };
export const refs = (values: Partial<References> = {}): References => ({
  claimIds: ids(values.claimIds ?? []),
  citationIds: ids(values.citationIds ?? []),
  questionIds: ids(values.questionIds ?? []),
  findingIds: ids(values.findingIds ?? []),
});
export const combined = (items: References[]): References =>
  refs({
    claimIds: items.flatMap((item) => item.claimIds),
    citationIds: items.flatMap((item) => item.citationIds),
    questionIds: items.flatMap((item) => item.questionIds),
    findingIds: items.flatMap((item) => item.findingIds),
  });
export const fact = ({ id, evidenceIds }: Fragment) => refs({ claimIds: [id], citationIds: evidenceIds });

export type Area = "entities" | "topics" | "relations" | "metrics" | "timeline" | "open-questions";
const areas = ["entities", "topics", "relations", "metrics", "timeline", "open-questions"] as const;
type EditorialPage = {
  slug: string;
  name: string;
  area: Exclude<Area, "open-questions">;
  claimIds: string[];
  identityIds?: string[];
};
type Merge = { from: string; to: string; claimIds: string[] };
type Link = { from: string; to: string; claimIds: string[] };
type Navigation = { version: 1; pages: EditorialPage[]; aliases: Merge[]; links: Link[] };
type Page = { slug: string; name: string; area: Area; refs: References; claimIds: string[] };
export type Redirect = { from: string; to: string; alias: string; refs: References };
export type Lint = {
  orphans: string[];
  ambiguousAliases: { alias: string; targets: string[] }[];
  staleRedirects: { from: string; to: string }[];
  brokenEvidence: string[];
  unresolvedLinks: { from: string; to: string }[];
  missingDocuments: { questionId: string; name: string }[];
};

export const slug = (value: unknown): value is string =>
  typeof value === "string" && /^(?!con$|prn$|aux$|nul$|com[1-9]$|lpt[1-9]$)[a-z][a-z0-9-]{0,79}$/.test(value);
const label = (value: unknown): value is string =>
  typeof value === "string" && /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ()&.,/'-]{0,99}$/u.test(value);
const reserved = new Set<string>(["escalations", "skill", ...areas]);
const fold = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const months = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

function isoDate(value: string) {
  if (/^\d{4}(?:-\d{2}){0,2}$/u.test(value)) return value;
  const local = /^(\d{4})年(?:(\d{1,2})月(?:(\d{1,2})日)?)?$/u.exec(value);
  if (local) {
    const [, year, month, day] = local;
    return [year, month?.padStart(2, "0"), day?.padStart(2, "0")].filter(Boolean).join("-");
  }
  const named = /^(?:(\d{1,2})\s+)?([a-z]+)\.?(?:\s+(\d{1,2}),?)?\s+(\d{4})$/iu.exec(value);
  if (!named) return "";
  const [, before, monthName, after, year] = named;
  const name = monthName.toLowerCase();
  const month = months.findIndex(
    (full) => name === full || name === full.slice(0, 3) || (full === "september" && name === "sept"),
  );
  if (month < 0) return "";
  return [year, String(month + 1).padStart(2, "0"), (before ?? after)?.padStart(2, "0")].filter(Boolean).join("-");
}

type DatedEdition = { day: string; edition: string };
type QuestionOriginal = DatedEdition & { sourceDate: string; successors: DatedEdition[] };
const editionWords = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}-]+/gu, " ")
    .trim();

function applicableQuestionEvidence(prompt: string, sources: QuestionOriginal[], editions: ReadonlySet<string>) {
  const inScope = ({ edition }: DatedEdition) => !editions.size || editions.has(editionWords(edition));
  if (!sources.every(inScope)) return false;
  const asksCurrent = /\b(?:now|current(?:ly)?|latest|most recent)\b|现行|当前|最新/iu.test(prompt);
  const dates = [
    ...prompt.matchAll(
      /\b(as of|as at|on|before|through)\s+(\d{4}(?:-\d{2}){0,2}|(?:[a-z]+\.?\s+(?:\d{1,2},?\s+)?|\d{1,2}\s+[a-z]+\.?\s+)\d{4})(?![\w-])|截至\s*(\d{4}(?:年(?:\d{1,2}月(?:\d{1,2}日)?)?|(?:-\d{2}){0,2}))(?![\d年月日-])/giu,
    ),
  ].map((match) => {
    const prefix = prompt.slice(0, match.index);
    const document =
      /\b(?:notice|announcement|bulletin|document|report)\b[\s,]+(?:(?:was|is)\s+)?(?:issued|published|released|dated)\s*$/iu.exec(
        prefix,
      );
    const selected =
      !!document &&
      match[1]?.toLowerCase() === "on" &&
      /\b(?:in|under|from|according to)\s+(?:[\p{L}\p{N}'’-]+\s+){0,6}$/iu.test(prefix.slice(0, document.index));
    return { match, document: !!document, selected };
  });
  const documentDate = !asksCurrent && dates.find(({ selected }) => selected)?.match;
  if (documentDate) {
    const value = isoDate(documentDate[2]);
    if (
      !lastDay(value) ||
      sources.some(({ sourceDate }) => sourceDate !== value && !sourceDate.startsWith(value + "-"))
    )
      return false;
  }
  const asksOldDocument =
    !!documentDate ||
    (!asksCurrent &&
      /\b(?:in|under|from|according to)\s+(?:the\s+)?(?:previous|earlier|prior|older|original|historical)\s+(?:[\p{L}\p{N}'’-]+\s+){0,4}(?:notice|announcement|edition|version)\b/iu.test(
        prompt,
      ));
  const replacements = sources.flatMap(({ successors }) => successors);
  const applicableReplacements = asksOldDocument ? [] : replacements.filter(inScope);
  const date = dates.find(({ document }) => !document)?.match;
  if (date) {
    const value = isoDate(date[2] ?? date[3]);
    const end = lastDay(value);
    if (!end) return false;
    if (date[1]?.toLowerCase() === "before") {
      const start = value.length === 4 ? value + "-01-01" : value.length === 7 ? value + "-01" : value;
      return sources.every(({ day }) => day < start) && applicableReplacements.every(({ day }) => start <= day);
    }
    return sources.every(({ day }) => day <= end) && applicableReplacements.every(({ day }) => end < day);
  }
  if (!replacements.length) return true;
  if (asksCurrent) return false;
  if (!applicableReplacements.length) return true;
  return /\b(?:before the (?:change|correction|replacement)|(?:what|when) was (?:the )?(?:previous|earlier|prior|older|original|historical) (?:deadline|date))\b/iu.test(
    prompt,
  );
}

export async function organize(review: Reviewed, request: RenderRequest, base: string) {
  const { fragments, questions, records, sources, accepted } = review;
  const lint: Lint = {
    orphans: [],
    ambiguousAliases: [],
    staleRedirects: [],
    brokenEvidence: [],
    unresolvedLinks: [],
    missingDocuments: [],
  };
  const fromClaims = (claimIds: string[]) =>
    combined(
      claimIds.map((id) => {
        const entry = fragments.get(id);
        check(entry, "navigation_claim");
        return fact(entry);
      }),
    );
  const navigation: Navigation = request.navigation
    ? json(await pin(base, request.navigation, "navigation_pin"), "navigation", false)
    : { version: 1, pages: [], aliases: [], links: [] };
  check(
    navigation.version === 1 &&
      Array.isArray(navigation.pages) &&
      Array.isArray(navigation.aliases) &&
      Array.isArray(navigation.links),
    "navigation",
    2,
  );
  const pages = new Map<string, Page>();
  const assigned = new Map<string, string>();
  const editorial = [...navigation.pages].sort((a, b) => order(a?.slug, b?.slug));
  for (const page of editorial) {
    check(
      object(page) &&
        slug(page.slug) &&
        !reserved.has(page.slug) &&
        !pages.has(page.slug) &&
        label(page.name) &&
        areas.includes(page.area) &&
        page.area !== ("open-questions" as Area) &&
        idList(page.claimIds, false) &&
        (page.identityIds === undefined || (page.area === "entities" && idList(page.identityIds))),
      "navigation_page",
      2,
    );
    const provenance = fromClaims(page.claimIds);
    for (const id of provenance.claimIds) {
      check(!assigned.has(id), "duplicate_claim_assignment", 2);
      assigned.set(id, page.slug);
    }
    pages.set(page.slug, {
      slug: page.slug,
      name: page.name,
      area: page.area,
      refs: provenance,
      claimIds: provenance.claimIds,
    });
  }
  for (const link of [...navigation.aliases, ...navigation.links]) {
    check(object(link) && slug(link.from) && slug(link.to) && idList(link.claimIds, false), "navigation_edge", 2);
    fromClaims(link.claimIds);
  }
  const edgeOrder = (a: Merge, b: Merge) => order(a.from, b.from) || order(a.to, b.to);
  const merges = new Map<string, Merge>();
  for (const edge of [...navigation.aliases].sort(edgeOrder)) {
    const source = pages.get(edge.from);
    const dest = pages.get(edge.to);
    if (!source || !dest || source.area !== "entities" || dest.area !== "entities" || edge.from === edge.to) {
      lint.staleRedirects.push({ from: edge.from, to: edge.to });
      continue;
    }
    const namesInProof = (page: Page) =>
      edge.claimIds.some(
        (id) =>
          page.claimIds.includes(id) &&
          fragments
            .get(id)!
            .evidenceIds.some((ref) =>
              (" " + fold(accepted.get(ref)!.quote) + " ").includes(" " + fold(page.name) + " "),
            ),
      );
    check(!merges.has(edge.from) && namesInProof(source) && namesInProof(dest), "unverified_alias", 2);
    merges.set(edge.from, edge);
  }
  const redirects: Redirect[] = [];
  for (const edge of merges.values()) {
    let dest = edge.to;
    const path = [edge];
    const seen = new Set([edge.from]);
    while (!seen.has(dest) && merges.has(dest)) {
      seen.add(dest);
      const next = merges.get(dest)!;
      path.push(next);
      dest = next.to;
    }
    if (seen.has(dest)) {
      lint.staleRedirects.push({ from: edge.from, to: edge.to });
      continue;
    }
    redirects.push({
      from: edge.from,
      to: dest,
      alias: pages.get(edge.from)!.name,
      refs: fromClaims(path.flatMap(({ claimIds }) => claimIds)),
    });
  }
  const redirected = new Map(redirects.map((entry) => [entry.from, entry]));
  for (const { from, to } of redirects) {
    const earlier = pages.get(from)!;
    const current = pages.get(to)!;
    current.claimIds = ids([...current.claimIds, ...earlier.claimIds]);
    for (const id of earlier.claimIds) assigned.set(id, to);
    pages.delete(from);
  }
  const canonicalPage = (name: string) => redirected.get(name)?.to ?? name;
  const identities = new Map<string, string>();
  for (const page of editorial) {
    for (const id of page.identityIds ?? []) {
      const existing = identities.get(id);
      const canonical = canonicalPage(page.slug);
      check(existing === undefined || canonicalPage(existing) === canonical, "duplicate_identity", 2);
      if (existing === undefined || page.slug === canonical) identities.set(id, page.slug);
    }
  }
  const names = new Map<string, Set<string>>();
  for (const [name, target] of [
    ...[...pages.values()].map((page) => [page.name, page.slug] as const),
    ...redirects.map((entry) => [entry.alias, entry.to] as const),
  ]) {
    const normalized = fold(name);
    const targets = names.get(normalized) ?? new Set<string>();
    targets.add(target);
    names.set(normalized, targets);
  }
  for (const [alias, targets] of [...names].sort(([a], [b]) => order(a, b))) {
    if (targets.size > 1) lint.ambiguousAliases.push({ alias, targets: ids(targets) });
  }
  const labels: Record<Area, string> = {
    entities: "Entities",
    topics: "Topics",
    relations: "Relations",
    metrics: "Metrics",
    timeline: "Timeline",
    "open-questions": "Open questions",
  };
  const areaOf = (row: Fragment) =>
    row.kind === "relation" || row.dimensions?.predicate
      ? "relations"
      : row.dimensions?.name && row.dimensions?.alias
        ? "entities"
        : row.dimensions?.metric || row.dimensions?.denominator
          ? "metrics"
          : row.asOf?.status === "known"
            ? "timeline"
            : "topics";

  const history = new Map<string, References>();
  const superseded = new Map<string, DatedEdition[]>();
  const replacementFacts = new Map<string, { relation: Fragment; newer: string; older: string }>();
  for (const row of byId(fragments.values())) {
    const { predicate, subjectId, objectId } = row.dimensions ?? {};
    if (row.kind !== "relation" || predicate !== "supersedes") continue;
    const newer = records.get(subjectId);
    const older = records.get(objectId);
    const origins = new Set(row.evidenceIds.map((id) => accepted.get(id)!.sourceId));
    check(
      newer &&
        older &&
        newer.id !== older.id &&
        newer.sourceIds.some((id) => origins.has(id)) &&
        older.sourceIds.some((id) => origins.has(id)),
      "broken_evidence",
      3,
      row.id,
    );
    const replacements = newer.sourceIds
      .filter((id) => origins.has(id))
      .map((id) => sources.get(id)!)
      .flatMap(({ date, edition }) => (date.status === "known" ? [{ day: lastDay(date.value), edition }] : []));
    check(replacements.length > 0 && replacements.every(({ day }) => day), "broken_evidence", 3, row.id);
    for (const id of older.sourceIds) {
      if (newer.sourceIds.includes(id)) continue;
      superseded.set(id, [...(superseded.get(id) ?? []), ...replacements]);
    }
    for (const previous of fragments.values()) {
      if (previous.kind !== "claim" || !previous.sourceId || !older.sourceIds.includes(previous.sourceId)) continue;
      history.set(previous.id, combined([history.get(previous.id) ?? refs(), fact(row)]));
    }
    replacementFacts.set(row.id, { relation: row, newer: newer.id, older: older.id });
  }
  for (const row of byId(fragments.values())) {
    if (assigned.has(row.id) || ((row.kind === "patch" || row.kind === "question-support") && row.questionId)) continue;
    const area = areaOf(row);
    const page = pages.get(area) ?? { slug: area, name: labels[area], area, refs: refs(), claimIds: [] };
    page.claimIds.push(row.id);
    assigned.set(row.id, page.slug);
    pages.set(area, page);
  }
  const editionNames = ids([...sources.values()].map(({ edition }) => editionWords(edition)).filter(Boolean))
    .sort((a, b) => b.length - a.length)
    .join("|");
  const editionId = "[\\p{L}\\p{N}][\\p{L}\\p{N}-]*";
  const requestedEditions = editionNames ? editionNames + "|" + editionId : editionId;
  const explicitEdition =
    "(?:^| )(?:in|under|from|according to) (?:the )?(?:edition|version) (" + requestedEditions + ")(?= |$)";
  const knownEdition = editionNames
    ? "|(?:^| )(?:edition|version) (" +
      editionNames +
      ")(?= |$)|(?:^| )(" +
      editionNames +
      ") (?:edition|version)(?= |$)"
    : "";
  const editionSelector = new RegExp(explicitEdition + knownEdition, "gu");
  for (const row of byId(questions.values())) {
    const supports = row.acceptedClaimIds.map((id) => fragments.get(id));
    const attached = byId(
      [...fragments.values()].filter(
        (item) => item.questionId === row.id && (item.kind === "patch" || item.kind === "question-support"),
      ),
    );
    if (row.status === "resolved") {
      check(
        !row.missingItem &&
          word(row.value) &&
          supports.length > 0 &&
          supports.every(
            (item) =>
              item?.kind === "question-support" &&
              item.questionId === row.id &&
              (!item.supportingClaimId || fragments.has(item.supportingClaimId)),
          ) &&
          equal(ids(row.acceptedEvidenceIds), ids(supports.flatMap((item) => item!.evidenceIds))) &&
          attached.every((item) =>
            item.kind === "patch"
              ? equal(ids(item.evidenceIds), ids(row.acceptedEvidenceIds))
              : row.acceptedClaimIds.includes(item.id),
          ),
        "final_resolution_without_anchor",
        3,
        row.id,
      );
      const editions = new Set(
        Array.from(
          editionWords(row.prompt).matchAll(editionSelector),
          ([, explicit, after, before]) => explicit ?? after ?? before,
        ),
      );
      check(
        supports.some((item) => {
          const originals = item!.evidenceIds.map((id) => {
            const { sourceId, edition } = accepted.get(id)!;
            const { date } = sources.get(sourceId)!;
            const sourceDate = date.status === "known" ? date.value : "";
            return { edition, day: lastDay(sourceDate), sourceDate, successors: superseded.get(sourceId) ?? [] };
          });
          return originals.every(({ day }) => day) && applicableQuestionEvidence(row.prompt, originals, editions);
        }),
        "final_resolution_without_anchor",
        3,
        row.id,
      );
    } else {
      check(
        !row.acceptedClaimIds.length && !row.acceptedEvidenceIds.length && !attached.length && row.value === undefined,
        "final_disposition",
        3,
        row.id,
      );
    }
    if (row.missingItem?.kind === "document")
      lint.missingDocuments.push({ questionId: row.id, name: row.missingItem.name });
    const pageId = "question-" + row.id;
    check(!pages.has(pageId), "navigation_page", 2);
    const facts = attached.filter(({ id }) => !assigned.has(id));
    const evidence = [...row.questionEvidenceIds, ...row.acceptedEvidenceIds];
    pages.set(pageId, {
      slug: pageId,
      name: "Question",
      area: "open-questions",
      claimIds: facts.map(({ id }) => id),
      refs: refs({ claimIds: row.acceptedClaimIds, citationIds: evidence, questionIds: [row.id] }),
    });
    for (const { id } of facts) assigned.set(id, pageId);
  }
  check(assigned.size === fragments.size, "unassigned_facts");
  const links = new Map<string, Map<string, References>>();
  function link(from: string, to: string, proof: References) {
    const a = redirected.get(from);
    const b = redirected.get(to);
    const origin = a?.to ?? from;
    const target = b?.to ?? to;
    if (!pages.has(origin) || !pages.has(target)) {
      lint.unresolvedLinks.push({ from, to });
      return;
    }
    if (origin === target) return;
    const outgoing = links.get(origin) ?? new Map<string, References>();
    outgoing.set(target, combined([outgoing.get(target) ?? refs(), proof, a?.refs ?? refs(), b?.refs ?? refs()]));
    links.set(origin, outgoing);
  }
  for (const edge of [...navigation.links].sort(edgeOrder)) link(edge.from, edge.to, fromClaims(edge.claimIds));
  function pageTargets(id: string) {
    if (assigned.has(id)) return [assigned.get(id)!];
    if (identities.has(id)) return [identities.get(id)!];
    if (redirected.has(id) || pages.has(id)) return [id];
    const origins = records.get(id)?.sourceIds ?? (sources.has(id) ? [id] : []);
    return ids(
      [...fragments.values()]
        .filter(({ sourceId }) => sourceId && origins.includes(sourceId))
        .map(({ id: claimId }) => assigned.get(claimId)!),
    );
  }
  for (const row of byId(fragments.values())) {
    const origin = assigned.get(row.id)!;
    if (row.kind === "relation") {
      for (const endpoint of [row.dimensions?.subjectId, row.dimensions?.objectId]) {
        if (!endpoint) continue;
        const targets = pageTargets(endpoint);
        if (!targets.length) lint.unresolvedLinks.push({ from: origin, to: endpoint });
        for (const target of targets) link(origin, target, fact(row));
      }
    }
    if (row.questionId) {
      const question = "question-" + row.questionId;
      check(pages.has(question), "final_disposition", 3, row.id);
      link(origin, question, fact(row));
      link(question, origin, fact(row));
      if (row.targetId) for (const target of pageTargets(row.targetId)) link(question, target, fact(row));
    }
  }
  for (const row of byId(questions.values())) {
    const origin = "question-" + row.id;
    const targets = rowsWithTargets(row.targets);
    for (const target of targets) link(origin, target, pages.get(origin)!.refs);
  }
  function rowsWithTargets(targets: { id: string; sourceId?: string }[]) {
    return ids(targets.flatMap(({ id, sourceId }) => pageTargets(sourceId ?? id)));
  }
  for (const page of pages.values()) {
    if (page.area === "open-questions") continue;
    if (!page.claimIds.length) lint.orphans.push(page.slug);
  }
  return { pages, redirects, labels, links, lint, history, replacementFacts, assigned };
}
export type Organization = Awaited<ReturnType<typeof organize>>;

type OriginalSpan = {
  sourceId: string;
  sourceDigest: string;
  edition: string;
  revision: string;
  field: string;
  start: number;
  end: number;
  quoteSha256: string;
};
const originDigest = ({ sourceId, sourceDigest, edition, revision, field, start, end, quoteSha256 }: OriginalSpan) =>
  contentDigest([sourceId, sourceDigest, edition, revision, field, start, end, quoteSha256]);

function approvedOrigins(data: Reviewed) {
  return new Map(
    [...data.citations].map(([id, citation]) => [
      id,
      originDigest({ ...citation, quoteSha256: sha256(citation.quote) }),
    ]),
  );
}

export function acceptedRows(data: Reviewed) {
  const origins = approvedOrigins(data);
  const spans = (evidenceIds: string[]) => ids(evidenceIds.map((id) => origins.get(id)!));
  const bodies = byId(data.fragments.values()).map((row) => {
    const {
      id,
      text,
      asOf,
      sourceId,
      kind,
      evidenceIds,
      dimensions,
      questionId,
      targetId,
      supportingClaimId,
      replaces,
    } = row;
    const { subjectId, objectId, ...qualifiers } = kind === "relation" ? (dimensions ?? {}) : {};
    const body = {
      text,
      kind,
      asOf: asOf ?? null,
      sourceId: sourceId ?? null,
      originals: spans(evidenceIds),
      dimensions: (kind === "relation" ? qualifiers : dimensions) ?? null,
    };
    return { row, id, body, subjectId, objectId, questionId, targetId, supportingClaimId, replaces };
  });
  const claimKeys = new Map(bodies.map(({ id, body }) => [id, contentDigest(body)]));
  const claimReference = (id: string) => claimKeys.get(id) ?? id;
  const questionKey = ({ prompt, missing, targets, questionEvidenceIds }: Question) =>
    contentDigest([
      prompt,
      missing,
      ids(targets.map(({ id, kind, sourceId }) => contentDigest([claimReference(id), kind, sourceId ?? null]))),
      spans(questionEvidenceIds),
    ]);
  return bodies.map(({ row, id, body, subjectId, objectId, questionId, targetId, supportingClaimId, replaces }) => {
    const question = questionId ? data.questions.get(questionId) : undefined;
    check(questionId === undefined || question, "final_disposition", 3, id);
    // Rejected draft IDs are scope-bound audit references. The final approved claim supplies the comparison.
    const authority = {
      ...body,
      question: question ? questionKey(question) : null,
      subject: subjectId ? claimReference(subjectId) : null,
      object: objectId ? claimReference(objectId) : null,
      target: targetId ? claimReference(targetId) : null,
      supportingClaim: supportingClaimId ? claimReference(supportingClaimId) : null,
      replaces: replaces ? (claimKeys.get(replaces) ?? "reviewed-proposal") : null,
    };
    const lineage =
      replaces &&
      data.corrections.some(
        (note) =>
          note.status === "accepted" &&
          note.acceptedId === id &&
          (note.action === "replace" || note.action === "patch") &&
          note.affectedIds.includes(replaces),
      );
    return {
      id,
      digest: contentDigest(row),
      comparisonDigest: contentDigest(authority),
      evidenceIds: ids(row.evidenceIds),
      kind: row.kind,
      ...(questionId ? { questionId } : {}),
      ...(lineage ? { replaces } : {}),
    };
  });
}

type Accepted = ReturnType<typeof acceptedRows>[number];
type Previous = {
  version: 1;
  kbId: string;
  scopeDigest?: string;
  rollover?: Reviewed["rollover"];
  accepted: (Omit<Accepted, "comparisonDigest"> & { comparisonDigest?: string })[];
  citations?: (OriginalSpan & { id: string; accepted: boolean })[];
};

export async function changes(data: Reviewed, request: RenderRequest, base: string) {
  const previous: Previous = request.previous
    ? json<Previous>(await pin(base, request.previous, "previous_pin"), "previous_manifest")
    : { version: 1, kbId: data.scope.kbId, accepted: [] };
  check(
    previous.version === 1 &&
      previous.kbId === data.scope.kbId &&
      Array.isArray(previous.accepted) &&
      new Set(previous.accepted.map(({ id }) => id)).size === previous.accepted.length &&
      previous.accepted.every(
        (row) =>
          object(row) &&
          hash(row.id) &&
          hash(row.digest) &&
          (row.replaces === undefined || hash(row.replaces)) &&
          idList(row.evidenceIds, false),
      ),
    "previous_manifest",
  );
  const current = acceptedRows(data);
  const lookup = new Map(current.map((row) => [row.id, row]));
  const unchanged = new Set(
    previous.accepted
      .filter((row) => {
        const next = lookup.get(row.id);
        return next?.digest === row.digest && equal(next.evidenceIds, ids(row.evidenceIds));
      })
      .map(({ id }) => id),
  );
  const prior = new Set(previous.accepted.map(({ id }) => id));
  const earlier = previous.rollover;
  const later = data.rollover;
  const oldCutoff = earlier?.cutoff;
  const advancesHistory =
    oldCutoff?.kind === "history" &&
    later.cutoff.kind === "history" &&
    word(oldCutoff.through) &&
    lastDay(oldCutoff.through) === oldCutoff.through &&
    oldCutoff.through < later.cutoff.through;
  const rollover =
    earlier &&
    earlier.basis === later.basis &&
    word(earlier.asOf) &&
    lastDay(earlier.asOf) === earlier.asOf &&
    earlier.asOf <= later.asOf &&
    (advancesHistory || (earlier.asOf < later.asOf && equal(oldCutoff ?? null, later.cutoff)));
  const priorScope = rollover ? scopeDigest({ ...data.scope, asOf: earlier.asOf, cutoff: earlier.cutoff }) : undefined;
  const currentOrigins = approvedOrigins(data);
  const priorOrigins = new Map<string, string>();
  if (rollover) {
    check(priorScope === previous.scopeDigest && Array.isArray(previous.citations), "previous_manifest");
    for (const citation of previous.citations) {
      if (!citation?.accepted) continue;
      check(
        hash(citation.id) &&
          !priorOrigins.has(citation.id) &&
          hash(citation.sourceId) &&
          hash(citation.sourceDigest) &&
          word(citation.edition) &&
          word(citation.revision) &&
          word(citation.field) &&
          Number.isSafeInteger(citation.start) &&
          Number.isSafeInteger(citation.end) &&
          citation.start >= 0 &&
          citation.end > citation.start &&
          hash(citation.quoteSha256),
        "previous_manifest",
      );
      priorOrigins.set(citation.id, originDigest(citation));
    }
  }
  const reboundClaims: { from: string; to: string }[] = [];
  const reboundCitations = new Map<string, string>();
  const matched = new Set(unchanged);
  const corrections = data.corrections.filter(({ status }) => status === "accepted");
  const priorCitationIds = new Map<string, string>();
  if (priorScope) {
    for (const { id, kbId, sourceId, sourceDigest, field, start, end } of data.citations.values()) {
      const previousId = contentDigest({ kbId, scopeDigest: priorScope, sourceId, sourceDigest, field, start, end });
      if (priorOrigins.get(previousId) === currentOrigins.get(id)) priorCitationIds.set(previousId, id);
    }
  }
  let draftIds: Map<string, string> | undefined;
  const finalDispositions = [];
  const changes = [];
  for (const old of byId(previous.accepted)) {
    const next = lookup.get(old.id);
    if (unchanged.has(old.id)) continue;
    if (
      rollover &&
      hash(old.comparisonDigest) &&
      previous.accepted.filter((row) => !unchanged.has(row.id) && row.comparisonDigest === old.comparisonDigest)
        .length === 1
    ) {
      const matches = current.filter((row) => !matched.has(row.id) && row.comparisonDigest === old.comparisonDigest);
      if (matches.length === 1) {
        const equivalent = matches[0];
        const anchors = new Map(equivalent.evidenceIds.map((id) => [currentOrigins.get(id), id]));
        const previousAnchors = new Set(old.evidenceIds.map((id) => priorOrigins.get(id)));
        check(
          previousAnchors.size === old.evidenceIds.length &&
            previousAnchors.size === anchors.size &&
            [...previousAnchors].every((digest) => digest && anchors.has(digest)),
          "unexplained_prior_loss",
          3,
          old.id,
        );
        for (const from of old.evidenceIds) {
          const to = anchors.get(priorOrigins.get(from))!;
          if (from !== to) reboundCitations.set(from, to);
        }
        if (old.id !== equivalent.id) reboundClaims.push({ from: old.id, to: equivalent.id });
        matched.add(equivalent.id);
        continue;
      }
    }
    if (
      priorScope &&
      !draftIds &&
      (old.questionId || corrections.some(({ action }) => action === "replace" || action === "withdraw"))
    ) {
      draftIds = await priorDraftIds(data, priorScope);
    }
    const reviewedId = draftIds?.get(old.id) ?? old.id;
    const reviewedDraft = old.replaces && (draftIds?.get(old.replaces) ?? old.replaces);
    const disposition = old.questionId && data.questions.get(draftIds?.get(old.questionId) ?? old.questionId);
    if (!next && disposition && disposition.status !== "resolved" && ["patch", "question-support"].includes(old.kind)) {
      finalDispositions.push({
        id: old.id,
        questionId: disposition.id,
        status: disposition.status,
        priorEvidenceIds: ids(old.evidenceIds),
      });
      continue;
    }
    const explicit = corrections.filter((note) => {
      const replacement = note.acceptedId ? data.fragments.get(note.acceptedId) : undefined;
      return (
        (note.action === "withdraw" &&
          (note.affectedIds.includes(reviewedId) ||
            (!next && old.evidenceIds.some((id) => note.affectedIds.includes(priorCitationIds.get(id) ?? id))))) ||
        (!!replacement &&
          (note.action === "replace" || note.action === "patch") &&
          (replacement.replaces === reviewedId ||
            note.affectedIds.includes(reviewedId) ||
            (!!reviewedDraft && replacement.replaces === reviewedDraft && note.affectedIds.includes(reviewedDraft))) &&
          (!next || next.id === replacement.id))
      );
    });
    if (explicit.length) {
      const replacementIds = ids(explicit.flatMap(({ acceptedId }) => (acceptedId ? [acceptedId] : [])));
      changes.push({
        id: old.id,
        priorEvidenceIds: ids(old.evidenceIds),
        evidenceIds: next?.evidenceIds ?? ids(replacementIds.flatMap((id) => data.fragments.get(id)!.evidenceIds)),
        correctionIds: ids(explicit.map(({ id }) => id)),
        replacementIds,
      });
    } else {
      check(false, "unexplained_prior_loss", 3, old.id);
    }
  }
  const oldCitations = ids(previous.accepted.flatMap(({ evidenceIds }) => evidenceIds));
  const unchangedCitations = new Set([...oldCitations, ...reboundCitations.values()]);
  const currentCitations = ids(data.accepted.keys());
  return {
    version: 1,
    addedClaims: current.filter(({ id }) => !prior.has(id) && !matched.has(id)).map(({ id }) => id),
    addedCitations: currentCitations.filter((id) => !unchangedCitations.has(id)),
    changedClaims: changes,
    droppedCitations: oldCitations.filter((id) => !data.accepted.has(id) && !reboundCitations.has(id)),
    reboundClaims,
    reboundCitations: [...reboundCitations].sort(([a], [b]) => order(a, b)).map(([from, to]) => ({ from, to })),
    corrections: byId(data.corrections),
    finalDispositions,
  };
}
