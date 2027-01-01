import { dirname, join, resolve } from "node:path";
import { contentDigest, scopeDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Access, Scope, Source } from "../../../contracts/v1/src/index.ts";
import type { PageMap, References } from "../../wiki/src/index.ts";
import {
  access,
  aliasesFor,
  check,
  equal,
  hash,
  json,
  jsonLines,
  natural,
  normalize,
  object,
  order,
  pin,
  pinned,
  requireView,
  runQuery,
  sameRoot,
  scopeGrant,
  score,
  sorted,
  utf8,
  validDate,
  visible,
  withinTime,
  word,
} from "./core.ts";
import type { Address, Pin, Query, QueryIO } from "./core.ts";
import { rangeOf, results, sourceVisible, terms } from "./originals.ts";
import type { EvidenceLocation, Registry, Results, Terms } from "./originals.ts";

export type WikiInput = { pageMap: Pin; renderScope: Scope; fragments: Pin };
export type WikiHandle = { view: string; map: Pin };
export type SectionKey = { slug: string; claimId: string };
export type Citation = EvidenceLocation & { id: string };
export type WikiPage = { slug: string; title: string; aliases: string[]; links: string[]; sections: number };
export type WikiHit = { section: SectionKey; heading: string; score: number; citations: Citation[] };
export type WikiSearch = Results<WikiHit> & { pages: WikiPage[] };
export type WikiSection = {
  section: SectionKey;
  heading: string;
  header: string;
  markdown: string;
  address: Address;
  citations: Citation[];
};
type Section = Address & { claimId: string; heading: string; text: string; aliases: string[]; citations: Citation[] };
type Page = Omit<WikiPage, "sections"> & { header: Address; editorialAliases: string[]; sections: Section[] };
type ScopedMap = { version: 1; view: string; pages: Page[] };
type Fragment = {
  id: string;
  text: string;
  asOf?: Source["date"];
  access?: Access;
  sourceId?: string;
  evidenceIds: string[];
  kind: string;
};
type Verified = { fragment: Fragment; citations: Citation[] };
type NativePage = PageMap["pages"][number];
type NativeSpan = NativePage["spans"][number];
type LogicalPage = {
  factCount: number;
  facts: Verified[];
  links: string[];
  editorial?: { title: string; refs: References };
};
type Plan = { title: string; aliases: Set<string>; links: Set<string>; facts: Verified[] };
const fixed = new Map([
  ["entities", "Entities"],
  ["metrics", "Metrics"],
  ["relations", "Relations"],
  ["timeline", "Timeline"],
  ["topics", "Topics"],
]);
const ids = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(hash) && new Set(value).size === value.length;
const named = (value: unknown): value is string =>
  typeof value === "string" && /^(?!con$|prn$|aux$|nul$|com[1-9]$|lpt[1-9]$)[a-z][a-z0-9-]{0,99}$/u.test(value);
const nativeSlug = (value: unknown): value is string =>
  value === "SKILL" ||
  value === "_schema" ||
  (typeof value === "string" && (/^_index(?:--part-[0-9]{6})?$/u.test(value) || named(value)));
const rootSlug = (slug: string) => slug.replace(/--part-[0-9]{6}$/u, "");
const scopeKinds = new Set(["claim", "relation", "patch", "question-support"]);

function md(text: string) {
  return text
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .trim()
    .replace(/\b(?:javascript|vbscript|data|file)\s*:[^\s<>]*/giu, "[unsafe URL]")
    .replace(/[&<>"'\x60[\]()*_#!|\\:=]/gu, (char) => "&#" + char.charCodeAt(0) + ";");
}

function buildScope(scope: Scope, render: Scope) {
  scopeGrant(render, render);
  check(
    sameRoot(scope, render) &&
      scope.asOf <= render.asOf &&
      scope.visibility.every((item) => render.visibility.includes(item)) &&
      (scope.cutoff.kind === "edition"
        ? render.cutoff.kind === "history" || scope.cutoff.ref === render.cutoff.ref
        : render.cutoff.kind === "history" && scope.cutoff.through <= render.cutoff.through),
    "denied",
    "wiki_render_scope",
  );
}

function refSet(value: unknown): value is References {
  return (
    object(value) && ids(value.claimIds) && ids(value.citationIds) && ids(value.findingIds) && ids(value.questionIds)
  );
}

function indexIds<T extends { id: string }>(source: T[]) {
  check(Array.isArray(source), "corrupt", "wiki_rows");
  const result = new Map<string, T>();
  for (const row of source) {
    check(object(row) && hash(row.id) && !result.has(row.id), "corrupt", "wiki_stable_id");
    result.set(row.id, row);
  }
  return result;
}

function projectClaims(map: PageMap, fragments: Fragment[], registry: Registry, scope: Scope, render: Scope) {
  const rows = indexIds(fragments);
  const accepted = indexIds(map.accepted);
  const locators = indexIds(map.citations);
  const citations = new Map<string, Citation>();
  const outside = new Set<string>();
  const fingerprint = scopeDigest(render);
  for (const located of locators.values()) {
    if (!located.accepted) continue;
    const { id, sourceId, sourceDigest, edition, field, start, end, quoteSha256 } = located;
    const original = registry.get(sourceId);
    const source = original?.source;
    const part = source && Object.hasOwn(source.fields, field) ? source.fields[field] : undefined;
    check(
      original &&
        source &&
        part &&
        source.digest === sourceDigest &&
        source.edition === edition &&
        source.nativeKey === located.nativeKey &&
        source.revision === located.revision &&
        equal(source.date, located.sourceDate) &&
        source.access === located.sourceAccess &&
        part.access === located.access &&
        hash(quoteSha256) &&
        natural(start) &&
        natural(end) &&
        start < end &&
        id ===
          contentDigest({ kbId: render.kbId, scopeDigest: fingerprint, sourceId, sourceDigest, field, start, end }),
      "corrupt",
      "wiki_citation_provenance",
    );
    if (
      !sourceVisible(original, scope) ||
      !visible(part.access, scope) ||
      (render.cutoff.kind === "history" && !withinTime(source.date, { ...scope, cutoff: render.cutoff }))
    ) {
      outside.add(id);
      continue;
    }
    const bytes = Buffer.from(part.text);
    rangeOf(bytes, { start, end });
    check(sha256(bytes.subarray(start, end)) === quoteSha256, "corrupt", "wiki_quote_digest");
    citations.set(id, { id, sourceId, sourceDigest, edition, ref: original.ref, field, start, end, quoteSha256 });
  }

  check(rows.size === accepted.size, "corrupt", "wiki_fragment_inventory");
  const claims = new Map<string, Verified>();
  for (const approved of accepted.values()) {
    const fragment = rows.get(approved.id);
    check(
      fragment &&
        hash(approved.digest) &&
        approved.digest === contentDigest(fragment) &&
        scopeKinds.has(fragment.kind) &&
        fragment.kind === approved.kind &&
        word(fragment.text) &&
        ids(fragment.evidenceIds) &&
        fragment.evidenceIds.length &&
        ids(approved.evidenceIds) &&
        equal(sorted(approved.evidenceIds), sorted(fragment.evidenceIds)) &&
        fragment.evidenceIds.every((id) => citations.has(id) || outside.has(id)) &&
        (fragment.sourceId === undefined ||
          fragment.evidenceIds.some((id) => locators.get(id)?.sourceId === fragment.sourceId)) &&
        (fragment.asOf === undefined || validDate(fragment.asOf)) &&
        (fragment.access === undefined || access(fragment.access)),
      "corrupt",
      "wiki_fragment_proof",
    );
    if (
      !fragment.asOf ||
      !withinTime(fragment.asOf, scope) ||
      (render.cutoff.kind === "history" && !withinTime(fragment.asOf, { ...scope, cutoff: render.cutoff })) ||
      (fragment.access !== undefined && !visible(fragment.access, scope)) ||
      fragment.evidenceIds.some((id) => outside.has(id))
    )
      continue;
    claims.set(fragment.id, { fragment, citations: sorted(fragment.evidenceIds).map((id) => citations.get(id)!) });
  }
  return { claims, citations };
}

function region(buffer: Buffer, span: NativeSpan, offset: number) {
  check(
    object(span) &&
      word(span.kind) &&
      natural(span.length) &&
      span.length > 0 &&
      span.offset === offset &&
      span.length <= buffer.length - offset &&
      hash(span.sha256) &&
      refSet(span.refs),
    "corrupt",
    "wiki_span",
  );
  const bytes = buffer.subarray(offset, offset + span.length);
  check(sha256(bytes) === span.sha256, "corrupt", "wiki_span_digest");
  return utf8(bytes);
}

export async function wikiCatalog(input: WikiInput, registry: Registry, scope: Scope, view: string, base: string) {
  check(object(input), "invalid", "wiki_input");
  buildScope(scope, input.renderScope);
  const [mapBytes, fragmentBytes] = await Promise.all([pinned(input.pageMap, base), pinned(input.fragments, base)]);
  const map = json<PageMap>(mapBytes);
  check(
    map.version === 1 &&
      map.kbId === input.renderScope.kbId &&
      map.scopeDigest === scopeDigest(input.renderScope) &&
      Array.isArray(map.pages) &&
      Array.isArray(map.redirects),
    "corrupt",
    "wiki_map",
  );
  const { claims, citations } = projectClaims(
    map,
    jsonLines<Fragment>(fragmentBytes).map(({ value }) => value),
    registry,
    scope,
    input.renderScope,
  );
  const provable = (refs: References) =>
    refs.claimIds.length > 0 &&
    !refs.questionIds.length &&
    !refs.findingIds.length &&
    refs.claimIds.every((id) => claims.has(id)) &&
    refs.citationIds.every((id) => citations.has(id));
  const directory = dirname(resolve(base, input.pageMap.path));
  const logicalPages = new Map<string, LogicalPage>();
  const native = new Set<string>();
  const assigned = new Set<string>();

  for (const page of map.pages) {
    check(
      object(page) &&
        nativeSlug(page.slug) &&
        page.path === "wiki/" + page.slug + ".md" &&
        hash(page.sha256) &&
        natural(page.bytes) &&
        Array.isArray(page.spans) &&
        !native.has(page.slug),
      "corrupt",
      "wiki_page_key",
    );
    native.add(page.slug);
    const material = await pinned({ path: page.path, sha256: page.sha256 }, directory);
    check(material.length === page.bytes, "corrupt", "wiki_page_bytes");
    let offset = 0;
    const slug = rootSlug(page.slug);
    const logical: LogicalPage = logicalPages.get(slug) ?? { factCount: 0, facts: [], links: [] };
    logicalPages.set(slug, logical);

    for (const [i, span] of page.spans.entries()) {
      const text = region(material, span, offset);
      offset += span.length;
      if (
        i === 0 &&
        span.kind === "page" &&
        page.slug === slug &&
        named(slug) &&
        slug !== "reviewed-facts" &&
        !fixed.has(slug) &&
        !slug.startsWith("question-") &&
        !slug.startsWith("finding-")
      ) {
        const title = text.match(/^# (.+)$/mu)?.[1];
        if (title) logical.editorial = { title, refs: span.refs };
      }
      if (span.kind === "link" && provable(span.refs)) {
        for (const match of text.matchAll(/\[\[([a-z][a-z0-9-]*)\]\]/gu)) logical.links.push(rootSlug(match[1]));
      }
      if (span.kind !== "fact") continue;
      logical.factCount++;
      const claim = span.factId && claims.get(span.factId);
      if (!claim) continue;
      check(
        !assigned.has(claim.fragment.id) &&
          equal(span.refs.claimIds, [claim.fragment.id]) &&
          equal(sorted(span.refs.citationIds), sorted(claim.fragment.evidenceIds)) &&
          !span.refs.findingIds.length &&
          !span.refs.questionIds.length &&
          text.startsWith("- Fact " + claim.fragment.id + " · " + md(claim.fragment.text) + "\n"),
        "corrupt",
        "wiki_claim_span",
      );
      assigned.add(claim.fragment.id);
      logical.facts.push(claim);
    }
    check(
      offset === material.length || (page.slug === "_schema" && !page.spans.length),
      "corrupt",
      "wiki_page_coverage",
    );
  }
  check(assigned.size === claims.size, "corrupt", "wiki_claim_coverage");

  const plans = new Map<string, Plan>();
  const links: { from: string; to: string }[] = [];
  for (const [root, { editorial, factCount, facts, links: targets }] of logicalPages) {
    if (!facts.length) continue;
    const covered =
      editorial &&
      facts.length === factCount &&
      provable(editorial.refs) &&
      editorial.refs.claimIds.every((claimId) =>
        facts.some(
          ({ fragment }) =>
            fragment.id === claimId && fragment.evidenceIds.every((id) => editorial.refs.citationIds.includes(id)),
        ),
      );
    const title = fixed.get(root) ?? (covered ? editorial.title : undefined);
    const slug = title ? root : "reviewed-facts";
    const plan = plans.get(slug) ?? {
      title: title ?? "Reviewed facts",
      aliases: new Set<string>(),
      links: new Set<string>(),
      facts: [],
    };
    plan.facts.push(...facts);
    plans.set(slug, plan);
    for (const to of targets) links.push({ from: slug, to });
  }
  for (const { from, to } of links) if (from !== to && plans.has(to)) plans.get(from)?.links.add(to);
  for (const entry of map.redirects) {
    check(
      object(entry) && named(entry.from) && named(entry.to) && word(entry.alias) && refSet(entry.refs),
      "corrupt",
      "wiki_redirect",
    );
    if (provable(entry.refs)) plans.get(entry.to)?.aliases.add(entry.alias);
  }

  const files = new Map<string, string>();
  const pages: Page[] = [];
  for (const [slug, { title, facts, links, aliases }] of [...plans].sort(([left], [right]) => order(left, right))) {
    const parts: string[] = [];
    let offset = 0;
    const append = (text: string) => {
      const bytes = Buffer.byteLength(text);
      const address = { offset, bytes, sha256: sha256(text) };
      parts.push(text);
      offset += bytes;
      return address;
    };
    const header = append("# " + title + "\n\n");
    const sections = facts
      .sort((left, right) => order(left.fragment.id, right.fragment.id))
      .map((fact) => {
        const { fragment, citations } = fact;
        const heading = fragment.kind === "relation" ? "Reviewed relation" : "Reviewed fact";
        const text =
          "## " +
          heading +
          "\n\n" +
          md(fragment.text) +
          "\n\n" +
          "As of " +
          (fragment.asOf?.status === "known" ? fragment.asOf.value : "") +
          "\n\n" +
          citations
            .map(
              (cite) =>
                "- Source " +
                cite.id +
                " · " +
                md(cite.edition) +
                "/" +
                md(cite.ref) +
                ", " +
                cite.field +
                " bytes " +
                cite.start +
                "–" +
                cite.end +
                "\n",
            )
            .join("") +
          "\n";
        const lexical = normalize(fragment.text);
        const localAliases = aliasesFor(scope.kbId, lexical);
        return { ...append(text), claimId: fragment.id, heading, text: lexical, aliases: localAliases, citations };
      });
    pages.push({
      slug,
      title,
      links: sorted(links),
      editorialAliases: sorted(aliases),
      aliases: sorted([...aliases, ...sections.flatMap((section) => section.aliases)]),
      header,
      sections,
    });
    files.set(slug, parts.join(""));
  }
  return { map: { version: 1, view, pages } satisfies ScopedMap, files };
}

function address(value: unknown): value is Address {
  return object(value) && natural(value.offset) && natural(value.bytes) && value.bytes > 0 && hash(value.sha256);
}

async function getMap(io: QueryIO, handle: WikiHandle, view: string) {
  requireView(handle, view);
  pin(handle.map);
  const path = resolve(handle.map.path);
  return io.cache("map/" + path + "/" + handle.map.sha256, async () => {
    const data = json<ScopedMap>(await io.read(path, "wiki-map", handle.map.sha256));
    check(data.version === 1 && data.view === view && Array.isArray(data.pages), "corrupt", "scoped_map");
    const keys = new Set<string>();
    for (const page of data.pages) {
      check(
        object(page) &&
          named(page.slug) &&
          !keys.has(page.slug) &&
          word(page.title) &&
          Array.isArray(page.aliases) &&
          page.aliases.every(word) &&
          Array.isArray(page.editorialAliases) &&
          page.editorialAliases.every(word) &&
          Array.isArray(page.links) &&
          page.links.every(named) &&
          address(page.header) &&
          page.header.offset === 0 &&
          Array.isArray(page.sections),
        "corrupt",
        "scoped_page",
      );
      keys.add(page.slug);
      let offset = page.header.bytes;
      for (const section of page.sections) {
        check(
          address(section) &&
            section.offset === offset &&
            hash(section.claimId) &&
            word(section.heading) &&
            typeof section.text === "string" &&
            Array.isArray(section.aliases) &&
            section.aliases.every(word) &&
            Array.isArray(section.citations) &&
            section.citations.every(
              (cite) =>
                object(cite) &&
                hash(cite.id) &&
                word(cite.sourceId) &&
                hash(cite.sourceDigest) &&
                hash(cite.quoteSha256) &&
                word(cite.edition) &&
                word(cite.ref) &&
                word(cite.field) &&
                natural(cite.start) &&
                natural(cite.end) &&
                cite.start < cite.end,
            ),
          "corrupt",
          "scoped_section",
        );
        offset += section.bytes;
      }
    }
    return data;
  });
}

export function searchWiki(query: Query, handle: WikiHandle, request: Terms) {
  return runQuery<WikiSearch>(query, async ({ view, io }) => {
    const { text, offset, limit } = terms(request);
    const map = await getMap(io, handle, view);
    const matching: WikiHit[] = [];
    const pages: WikiPage[] = [];
    for (const { slug, title, aliases, editorialAliases, sections, links } of map.pages) {
      pages.push({ slug, title, aliases: [...aliases], links: [...links], sections: sections.length });
      const pageScore = score(normalize(title + " " + slug), [], text);
      const exactAlias = editorialAliases.some((alias) => normalize(alias) === text);
      for (const item of sections) {
        const match = score(item.text, item.aliases, text) || pageScore || (exactAlias ? 1 : 0);
        if (match)
          matching.push({
            section: { slug, claimId: item.claimId },
            heading: item.heading,
            score: match,
            citations: structuredClone(item.citations),
          });
      }
    }
    matching.sort((left, right) => right.score - left.score || order(left.section.claimId, right.section.claimId));
    return { ...results(io, matching, offset, limit), pages };
  });
}

export function readSection(query: Query, handle: WikiHandle, key: SectionKey) {
  return runQuery<WikiSection>(query, async ({ view, io }) => {
    check(object(key) && named(key.slug) && hash(key.claimId), "invalid", "section_key");
    const map = await getMap(io, handle, view);
    const page = map.pages.find((page) => page.slug === key.slug);
    const section = page?.sections.find((section) => section.claimId === key.claimId);
    check(page && section, "end", "section_not_in_view");
    const path = join(dirname(resolve(handle.map.path)), "sections", page.slug + ".md");
    const { heading, citations, offset, bytes, sha256 } = section;
    const header = await io.cache("header/" + path + "/" + page.header.sha256, async () =>
      utf8(await io.read(path, "wiki-header", page.header)),
    );
    const address = { offset, bytes, sha256 };
    const markdown = utf8(await io.read(path, "wiki-section", address));
    return {
      section: { slug: key.slug, claimId: key.claimId },
      heading,
      header,
      markdown,
      address,
      citations: structuredClone(citations),
    };
  });
}
