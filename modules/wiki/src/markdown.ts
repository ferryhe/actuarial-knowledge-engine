import { sha256 } from "../../../contracts/v1/src/index.ts";
import { byId, check, equal, ids, order } from "./input.ts";
import type { Fragment, Note, Question, Reviewed } from "./input.ts";
import { acceptedRows, combined, fact, refs } from "./organize.ts";
import type { Organization, References } from "./organize.ts";

type Block = { text: string; kind: string; refs: References; factId?: string };
type Section = { title: string; blocks: Block[]; refs?: References };
type Page = { slug: string; name: string; description: string; refs: References; sections: Section[] };
type Span = { kind: string; offset: number; length: number; sha256: string; refs: References; factId?: string };
type Leaf = { slug: string; path: string; bytes: number; sha256: string; spans: Span[] };

const md = (text: string) =>
  text
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .trim()
    .replace(/\b(?:javascript|vbscript|data|file)\s*:[^\s<>]*/giu, "[unsafe URL]")
    .replace(/[&<>"'\x60[\]()*_#!|\\:=]/gu, (char) => "&#" + char.charCodeAt(0) + ";");
const block = (kind: string, text: string, provenance = refs()): Block => ({
  kind,
  text: text + "\n\n",
  refs: provenance,
});
const wikiLink = (target: string) => "[[" + target + "]]";
const width = (parts: Block[]) => parts.reduce((sum, part) => sum + Buffer.byteLength(part.text), 0);

function header(page: Page) {
  return block(
    "page",
    "---\nname: " +
      JSON.stringify(md(page.name)) +
      "\ndescription: " +
      JSON.stringify(md(page.description)) +
      "\n---\n\n# " +
      md(page.name),
    page.refs,
  );
}

function heading(section: Section, parts: Block[]) {
  return block(
    "heading",
    "## " + section.title,
    combined([...parts.map(({ refs: proof }) => proof), section.refs ?? refs()]),
  );
}

function split(page: Page, budget: number) {
  const intro = header(page);
  const introBytes = width([intro]);
  const partName = (i: number) => (i === 0 ? page.slug : page.slug + "--part-" + String(i + 1).padStart(6, "0"));
  const continuation = (i: number) => "- Continue in " + wikiLink(partName(i + 1)) + ".";
  const sections = page.sections
    .filter((section) => section.blocks.length)
    .map((section) => {
      const title = (parts: Block[]) => heading(section, parts);
      return { blocks: section.blocks, title, titleBytes: width([title([])]), bytes: width(section.blocks) };
    });
  const chunks: Block[][] = [];
  let remaining = sections.reduce((sum, section) => sum + section.titleBytes + section.bytes, 0);
  let sectionIndex = 0;
  let part = 0;
  let sectionBytes = sections[0]?.bytes ?? 0;
  const capacity = (left: number, i: number) =>
    budget - introBytes - (introBytes + left <= budget ? 0 : width([block("link", continuation(i))]));
  do {
    const current = [intro];
    let room = capacity(remaining, chunks.length);
    while (sectionIndex < sections.length) {
      const section = sections[sectionIndex];
      const size = section.titleBytes + sectionBytes;
      if (size <= room) {
        const parts = section.blocks.slice(part);
        current.push(section.title(parts), ...parts);
        room -= size;
        remaining -= size;
        sectionBytes = sections[++sectionIndex]?.bytes ?? 0;
        part = 0;
        continue;
      }
      if (current.length > 1 && size <= capacity(remaining, chunks.length + 1)) break;
      const parts: Block[] = [];
      let available = room - section.titleBytes;
      for (const item of section.blocks.slice(part)) {
        const bytes = Buffer.byteLength(item.text);
        if (bytes > available) break;
        parts.push(item);
        available -= bytes;
        sectionBytes -= bytes;
        remaining -= bytes;
        part++;
      }
      if (parts.length) current.push(section.title(parts), ...parts);
      break;
    }
    check(!remaining || current.length > 1, "section_over_budget", 3, page.slug);
    chunks.push(current);
  } while (remaining);
  return chunks.map((parts, i) => {
    const later = chunks[i + 1];
    if (later) parts.push(block("link", continuation(i), combined(later.map(({ refs: proof }) => proof))));
    return { slug: partName(i), blocks: parts };
  });
}

const date = (value: Fragment["asOf"]) =>
  value?.status === "known"
    ? value.value + " (" + value.role + ", " + value.precision + ")"
    : value
      ? "unknown (" + value.role + ")"
      : "see original dates";
const questionLabel = (status: string) =>
  status === "resolved" ? "Resolved" : status === "unresolvable_in_scope" ? "Open within this scope" : "Open";
function questionCategory(row: Question) {
  if (row.missingItem?.kind === "document")
    return ["Document availability", "The missing document limits what can be verified."];
  switch (row.priority.category) {
    case "regulatory_status":
      return ["Regulatory status", "This determines what the instrument requires."];
    case "effective_date":
      return ["Dates and deadlines", "The date determines when the rule or opportunity applies."];
    case "exposure":
      return ["Exposure", "The gap affects which people, places or periods can be compared."];
    case "numerical_interpretation":
      return ["Measurement", "The missing basis affects how the figures can be compared."];
    default:
      return ["Evidence", "More approved evidence is needed to answer the question."];
  }
}
const evidence = (data: Reviewed, id: string, label = "Source") => {
  const citation = data.citations.get(id)!;
  const source = data.sources.get(citation.sourceId)!;
  return (
    "  - " +
    label +
    " " +
    id +
    " · " +
    md(source.nativeKey) +
    ", edition " +
    md(source.edition) +
    ", original as of " +
    date(source.date) +
    ", " +
    md(citation.field) +
    " bytes " +
    citation.start +
    "–" +
    citation.end
  );
};

function factBlock(data: Reviewed, row: Fragment) {
  const qualifiers = Object.entries(row.dimensions ?? {})
    .sort(([a], [b]) => order(a, b))
    .map(([key, value]) => md(key) + " = " + md(value))
    .join(" · ");
  const asOf = row.asOf ? "\n  - As of " + date(row.asOf) + "." : "\n  - As-of dates appear with the original sources.";
  const anchorText = ids(row.evidenceIds)
    .map((id) => evidence(data, id))
    .join("\n");
  return {
    ...block(
      "fact",
      "- Fact " +
        row.id +
        " · " +
        md(row.text) +
        asOf +
        (qualifiers ? "\n  - Qualifiers · " + qualifiers : "") +
        "\n" +
        anchorText,
      fact(row),
    ),
    factId: row.id,
  };
}

function noteRefs(data: Reviewed, note: Note) {
  return refs({
    findingIds: [note.id],
    questionIds: note.affectedIds.filter((id) => data.questions.has(id)),
    claimIds: [...note.affectedIds, ...(note.sides ?? []).flatMap((side) => side.claimIds)].filter((id) =>
      data.fragments.has(id),
    ),
    citationIds: [...note.evidenceIds, ...(note.sides ?? []).flatMap((side) => side.evidenceIds)],
  });
}

function locator(data: Reviewed, id: string) {
  const citation = data.citations.get(id)!;
  const source = data.sources.get(citation.sourceId)!;
  const meta = source.extensions?.["io.github.ferryhe.climate"];
  const urls = (Array.isArray(meta?.urls) ? meta.urls : []).filter((url): url is string => {
    if (typeof url !== "string" || !/^https?:\/\//iu.test(url)) return false;
    try {
      const parsed = new URL(url);
      return !!parsed.hostname && !parsed.username && !parsed.password;
    } catch {
      return false;
    }
  });
  return {
    id,
    accepted: data.accepted.has(id),
    sourceId: source.id,
    sourceDigest: source.digest,
    nativeKey: source.nativeKey,
    edition: source.edition,
    revision: source.revision,
    sourceDate: source.date,
    access: source.fields[citation.field].access,
    sourceAccess: source.access,
    field: citation.field,
    start: citation.start,
    end: citation.end,
    quoteSha256: sha256(citation.quote),
    archiveKey: meta?.archiveKey ?? null,
    page: meta?.page ?? null,
    endPage: meta?.endPage ?? null,
    input: meta?.input ?? null,
    urls: ids(urls),
  };
}

const guide =
  "---\nname: Read the Climate Wiki\ndescription: Find a cited fact and verify the original text.\n---\n\n" +
  "# Read the Climate Wiki\n\nStart at [[_index]]. Follow the section links and check the source and as-of labels beside each fact. " +
  "Use the original registry named in the approved input. Match the citation ID in page-map.json to its original source, " +
  "edition, field and UTF-8 byte range. Check [[escalations]] for disputed claims and missing evidence.\n";

export function renderPages(data: Reviewed, org: Organization, budget: number) {
  const { pages, redirects, labels, links, history, replacementFacts, assigned } = org;
  const byPage = [...pages.values()].sort((a, b) => order(a.slug, b.slug));
  const questionPages = new Map(byId(data.questions.values()).map((row) => ["question-" + row.id, row]));
  const proof = (name: string) => {
    const page = pages.get(name)!;
    return combined([page.refs, ...page.claimIds.map((id) => fact(data.fragments.get(id)!))]);
  };
  const conflictPages: Page[] = [];
  const digestItems: { rank: number; id: string; entry: Block }[] = [];
  for (const question of questionPages.values()) {
    if (question.status === "resolved") continue;
    const id = "question-" + question.id;
    digestItems.push({
      rank: question.priority.rank + 1,
      id: question.id,
      entry: block(
        "link",
        "- Priority " +
          (question.priority.rank + 1) +
          " · " +
          questionLabel(question.status) +
          " " +
          wikiLink(id) +
          " · " +
          questionCategory(question)[1],
        pages.get(id)!.refs,
      ),
    });
  }
  for (const note of data.escalations) {
    const name = note.sides || note.status === "conflicting" ? "Conflicting evidence" : "Review finding";
    const slug = "finding-" + note.id;
    check(!pages.has(slug), "navigation_page", 2);
    const refs = noteRefs(data, note);
    const why =
      name === "Conflicting evidence"
        ? "The originals disagree on the same question or measurement."
        : "The finding limits which assertions may be used.";
    digestItems.push({
      rank: note.rank,
      id: note.id,
      entry: block("link", "- Priority " + note.rank + " · " + name + " " + wikiLink(slug) + " · " + why, refs),
    });
    const details = [block("finding", "Finding · " + md(note.reason), refs)];
    if (note.sides) {
      const sides = [...note.sides].sort(
        (a, b) => order(a.value, b.value) || order(ids(a.evidenceIds).join(), ids(b.evidenceIds).join()),
      );
      for (const side of sides) {
        const sideProof = {
          ...refs,
          claimIds: ids(side.claimIds.filter((id) => data.fragments.has(id))),
          citationIds: ids(side.evidenceIds),
        };
        details.push(
          block(
            "finding",
            "- Reported side · " +
              md(side.value) +
              "\n" +
              ids(side.evidenceIds)
                .map((id) => evidence(data, id, "Finding source"))
                .join("\n"),
            sideProof,
          ),
        );
      }
    } else {
      for (const id of refs.citationIds)
        details.push(
          block("finding", evidence(data, id, "Finding source").trimStart(), { ...refs, citationIds: [id] }),
        );
    }
    conflictPages.push({
      slug,
      name,
      description: "Independently reviewed issue and its original evidence.",
      refs,
      sections: [{ title: name, blocks: details }],
    });
  }
  digestItems.sort((a, b) => a.rank - b.rank || order(a.id, b.id));

  const rendered: Page[] = byPage.map((page) => {
    const sections: Section[] = [];
    const row = questionPages.get(page.slug);
    if (row) {
      const gap = row.missingItem ? "\n\nMissing " + row.missingItem.kind + " · " + md(row.missingItem.name) : "";
      const questionText = questionLabel(row.status) + " · " + md(row.prompt) + gap + "\n\nReview · " + md(row.reason);
      sections.push({
        title: row.status === "resolved" ? "Resolved question" : "Open question",
        blocks: [
          block("question", questionText, page.refs),
          ...ids(row.questionEvidenceIds).map((id) =>
            block(
              "finding",
              evidence(data, id, "Question source").trimStart(),
              refs({ questionIds: [row.id], citationIds: [id] }),
            ),
          ),
        ],
      });
    }
    const current: Block[] = [];
    const prior: Block[] = [];
    const measures: Block[] = [];
    const relations: Block[] = [];
    const timeline: Block[] = [];
    const summary: Block[] = [];
    const relatedSources = new Set(
      page.claimIds.flatMap((id) => data.fragments.get(id)!.evidenceIds.map((ref) => data.accepted.get(ref)!.sourceId)),
    );
    for (const finding of conflictPages) {
      if (
        finding.name === "Conflicting evidence" &&
        (finding.refs.questionIds.some((id) => id === row?.id) ||
          finding.refs.claimIds.some((id) => assigned.get(id) === page.slug) ||
          finding.refs.citationIds.some((id) => relatedSources.has(data.citations.get(id)!.sourceId)))
      ) {
        summary.push(
          block(
            "summary",
            "- Conflicting evidence " + wikiLink(finding.slug) + " · compare both originals.",
            finding.refs,
          ),
        );
      }
    }
    for (const { relation, newer, older } of replacementFacts.values()) {
      const earlier = data.records.get(older)!;
      const later = data.records.get(newer)!;
      if (![...earlier.sourceIds, ...later.sourceIds].some((id) => relatedSources.has(id))) continue;
      const originDate = (sourceIds: string[]) =>
        date(
          data.sources.get(
            sourceIds.find((id) => relation.evidenceIds.some((ref) => data.accepted.get(ref)!.sourceId === id))!,
          )!.date,
        );
      const destination = assigned.get(relation.id)!;
      const summaryText =
        "- Dated replacement · " + originDate(earlier.sourceIds) + " → " + originDate(later.sourceIds);
      summary.push(
        block(
          "summary",
          summaryText + (destination === page.slug ? "." : " " + wikiLink(destination) + "."),
          fact(relation),
        ),
      );
    }
    const factDate = (id: string) => {
      const row = data.fragments.get(id)!;
      if (row.asOf?.status === "known") return row.asOf.value;
      const original = row.sourceId && data.sources.get(row.sourceId);
      return original && original.date.status === "known" ? original.date.value : "unknown";
    };
    for (const id of [...page.claimIds].sort((a, b) => order(factDate(a), factDate(b)) || order(a, b))) {
      const claim = data.fragments.get(id)!;
      const line = factBlock(data, claim);
      if (history.has(id)) prior.push(line);
      else if (claim.kind === "relation" || claim.dimensions?.predicate) relations.push(line);
      else if (claim.dimensions?.metric || claim.dimensions?.denominator) measures.push(line);
      else if (page.area === "timeline") timeline.push(line);
      else current.push(line);
    }
    sections.push(
      { title: page.area === "entities" ? "Entity facts" : "Reviewed facts", blocks: current },
      { title: "Metrics and measurement", blocks: measures },
      { title: "Relations", blocks: relations },
      { title: "Timeline", blocks: timeline },
      { title: "Earlier versions", blocks: prior, refs: combined(prior.map(({ factId }) => history.get(factId!)!)) },
    );
    const aliases = redirects
      .filter(({ to }) => to === page.slug)
      .map((redirect) => block("alias", "- Also known as " + md(redirect.alias), redirect.refs));
    sections.push({ title: "Verified aliases", blocks: aliases });
    const outgoing = [...(links.get(page.slug) ?? [])].sort(([a], [b]) => order(a, b));
    sections.push({
      title: "Related pages",
      blocks: outgoing.map(([to, provenance]) =>
        block("link", "- " + wikiLink(to), combined([provenance, pages.get(to)!.refs])),
      ),
    });
    const view = {
      slug: page.slug,
      name: page.name,
      description: row ? "Final reviewed disposition and evidence." : labels[page.area] + " and cited evidence.",
      refs: page.refs,
      sections,
    };
    const full =
      width([header(view)]) +
      sections
        .filter(({ blocks }) => blocks.length)
        .reduce((bytes, section) => bytes + width([heading(section, []), ...section.blocks]), 0);
    if (!summary.length && full > budget) {
      const metrics = new Map<string, References>();
      for (const line of measures) {
        const name = data.fragments.get(line.factId!)?.dimensions?.metric;
        if (name && name.length <= 80 && !metrics.has(name)) metrics.set(name, line.refs);
      }
      const subjects = [...metrics].slice(0, 2);
      summary.push(
        subjects.length
          ? block(
              "summary",
              "Reviewed measures include " + subjects.map(([name]) => md(name)).join(" and ") + ".",
              combined(subjects.map(([, proof]) => proof)),
            )
          : block(
              "summary",
              "Use the fact headings to find the current statements and their original dates.",
              proof(page.slug),
            ),
      );
    }
    if (summary.length) sections.unshift({ title: "Current picture", blocks: summary });
    return view;
  });

  const catalog = (page: (typeof byPage)[number]) => {
    const row = questionPages.get(page.slug);
    return block(
      "link",
      "- " +
        (row ? questionLabel(row.status) + " · " + questionCategory(row)[0] : md(page.name)) +
        " " +
        wikiLink(page.slug),
      row ? page.refs : proof(page.slug),
    );
  };
  const first = Object.keys(labels).flatMap((area) => byPage.filter((page) => page.area === area).slice(0, 1));
  const choices = first.map(catalog);
  const start = {
    title: "Where to start",
    blocks: [
      ...choices,
      block("link", "- Disagreements and gaps " + wikiLink("escalations")),
      block("link", "- Reader guide " + wikiLink("SKILL") + " and schema " + wikiLink("_schema")),
    ],
  };
  const catalogSections = Object.entries(labels).map(([area, name]) => ({
    title: "Catalog · " + name,
    blocks: byPage.filter((page) => page.area === area).map(catalog),
  }));
  const indexPage = {
    slug: "_index",
    name: "Climate Wiki",
    description: "Starting map and complete page catalog.",
    refs: refs(),
    sections: [
      start,
      ...catalogSections,
      {
        title: "Catalog · Review",
        blocks: [
          block("link", "- " + wikiLink("escalations")),
          block("link", "- " + wikiLink("SKILL")),
          block("link", "- " + wikiLink("_schema")),
          ...conflictPages.map((finding) =>
            block("link", "- " + finding.name + " " + wikiLink(finding.slug), finding.refs),
          ),
        ],
      },
    ],
  };
  const escalations = {
    slug: "escalations",
    name: "Escalations",
    description: "Ranked review findings and open questions.",
    refs: refs(),
    sections: [
      {
        title: "Ranked digest",
        blocks: digestItems.length
          ? digestItems.map(({ entry }) => entry)
          : [block("summary", "The final review reported no open questions or escalations.")],
      },
    ],
  };

  const files = new Map<string, Buffer>();
  const leaves: Leaf[] = [];
  function add(slug: string, blocks: Block[], opaque?: Buffer) {
    const path = "wiki/" + slug + ".md";
    check(!files.has(path), "page_collision", 3, slug);
    const bytes = opaque ?? Buffer.from(blocks.map(({ text }) => text).join(""));
    const spans: Span[] = [];
    let offset = 0;
    for (const { text, ...entry } of blocks) {
      const length = Buffer.byteLength(text);
      spans.push({ ...entry, offset, length, sha256: sha256(text) });
      offset += length;
    }
    files.set(path, bytes);
    leaves.push({ slug, path, spans, bytes: bytes.length, sha256: sha256(bytes) });
  }
  for (const page of [indexPage, escalations, ...rendered, ...conflictPages]) {
    for (const leaf of split(page, budget)) add(leaf.slug, leaf.blocks);
  }
  add("SKILL", [block("guide", guide.trimEnd())]);
  add("_schema", [], data.schema);
  const mapped = leaves.sort((a, b) => order(a.slug, b.slug));
  const map = {
    version: 1,
    kbId: data.scope.kbId,
    scopeDigest: data.scopeDigest,
    rollover: data.rollover,
    schemaSha256: sha256(data.schema),
    maxPageBytes: budget,
    pages: mapped,
    redirects,
    accepted: acceptedRows(data),
    citations: ids(data.citations.keys()).map((id) => locator(data, id)),
    questions: byId(data.questions.values()).map(({ id, status, acceptedClaimIds, acceptedEvidenceIds }) => ({
      id,
      status,
      acceptedClaimIds: ids(acceptedClaimIds),
      acceptedEvidenceIds: ids(acceptedEvidenceIds),
    })),
  };
  return { map, files };
}
export type PageMap = ReturnType<typeof renderPages>["map"];

export function reconcile(data: Reviewed, org: Organization, map: PageMap, files: Map<string, Buffer>) {
  const published = new Map<string, string[]>();
  const links = new Map<string, string[]>();
  const leaves = new Set(map.pages.map(({ slug }) => slug));
  for (const page of map.pages) {
    const bytes = files.get(page.path);
    check(bytes && bytes.length === page.bytes && sha256(bytes) === page.sha256, "readback_digest", 3, page.slug);
    if (page.slug === "_schema") {
      check(bytes.equals(data.schema), "schema_integrity");
      continue;
    }
    check(bytes.length <= map.maxPageBytes, "section_over_budget", 3, page.slug);
    const outgoing = [];
    for (const span of page.spans) {
      const part = bytes.subarray(span.offset, span.offset + span.length);
      check(part.length === span.length && sha256(part) === span.sha256, "readback_section", 3, page.slug);
      const text = part.toString("utf8");
      if (span.kind === "fact") {
        const id = /^- Fact ([0-9a-f]{64}) ·/u.exec(text)?.[1];
        check(id && id === span.factId && !published.has(id), "readback_fact", 3, id);
        published.set(
          id,
          [...text.matchAll(/^ {2}- Source ([0-9a-f]{64}) ·/gmu)].map((match) => match[1]),
        );
      }
      for (const [, target] of text.matchAll(/\[\[([a-zA-Z0-9_-]+)\]\]/gu)) {
        if (leaves.has(target)) outgoing.push(target);
        else org.lint.unresolvedLinks.push({ from: page.slug, to: target });
      }
    }
    links.set(page.slug, outgoing);
  }
  check(published.size === data.fragments.size, "readback_facts");
  for (const [id, evidenceIds] of published) {
    const row = data.fragments.get(id);
    check(row && equal(evidenceIds, ids(row.evidenceIds)), "broken_evidence", 3, id);
  }
  check(equal(ids([...published.values()].flat()), ids(data.accepted.keys())), "broken_evidence");
  const visible = new Set<string>();
  const visit = ["_index"];
  while (visit.length) {
    const name = visit.pop()!;
    if (visible.has(name)) continue;
    visible.add(name);
    visit.push(...(links.get(name) ?? []));
  }
  org.lint.orphans = ids([...org.lint.orphans, ...[...leaves].filter((slug) => !visible.has(slug))]);
  return { claims: published.size, citations: data.accepted.size, pages: files.size };
}
