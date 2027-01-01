import { readCandidate } from "../../pipeline/src/index.ts";
import { createQuery, readEvidence, searchRecords, searchWiki } from "../../search/src/index.ts";
import type { Address, Citation, OriginalHandle, WikiHandle } from "../../search/src/index.ts";
import { canonical, contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Scope, Source } from "../../../contracts/v1/src/index.ts";
import { exact, hash, object, regular, requireRelease, same, utf8 } from "./files.ts";
import type { CandidateRequest, Clearance, File, Manifest } from "./types.ts";
import { join, resolve } from "node:path";

export const originalIndex = "index/originals/record-index.json";
export const originalSources = "index/originals/sources.jsonl";
export const wikiMap = "index/wiki/scoped-map.json";
const sectionPath = (slug: string) => "index/wiki/sections/" + slug + ".md";
const sectionFile = /^index\/wiki\/sections\/[a-z][a-z0-9-]{0,99}\.md$/u;
export const originalFile = (path: string) => path === originalIndex || path === originalSources;
export const compatibility = (scope: Scope, schema: string) =>
  contentDigest({ version: 1, kbId: scope.kbId, schema, visibility: scope.visibility });
export const runtimeFile = (path: string) => originalFile(path) || path === wikiMap || sectionFile.test(path);
const addressKeys = "offset bytes sha256";
const list = (value: unknown): value is unknown[] => Array.isArray(value);
type Row = {
  sourceId: string;
  sourceDigest: string;
  recordDate: unknown;
  line: Address;
  fields: { field: string; text: string; aliases: string[] }[];
};
type Page = { slug: string; header: Address; sections: (Address & { claimId: string; citations: Citation[] })[] };

export function handles(directory: string, manifest: Manifest) {
  const pin = (path: string) => ({
    path: join(directory, path),
    sha256: manifest.files.find((item) => item.path === path)!.sha256,
  });
  const wiki: WikiHandle | null = manifest.arm === "A" ? null : { view: manifest.view, map: pin(wikiMap) };
  const originals: OriginalHandle = {
    view: manifest.view,
    index: pin(originalIndex),
    sources: join(directory, originalSources),
  };
  return { originals, wiki };
}

function span(bytes: Buffer, address: Address) {
  const { offset, bytes: length, sha256: digest } = address;
  requireRelease(
    Number.isSafeInteger(offset) &&
      Number.isSafeInteger(length) &&
      offset >= 0 &&
      length > 0 &&
      offset <= bytes.length - length &&
      hash(digest),
    "projection_address",
  );
  const selected = bytes.subarray(offset, offset + length);
  requireRelease(sha256(selected) === digest, "projection_span");
  return selected;
}

function date(value: unknown) {
  return exact(value, object(value) && value.status === "known" ? "status role precision value" : "status role");
}

function sourceShape(source: Source, scope: Scope) {
  const ext = source?.extensions;
  requireRelease(
    exact(
      source,
      "kbId id nativeKey revision inputRevision edition date publication access qualifiers fields digest" +
        (ext === undefined ? "" : " extensions"),
    ) &&
      date(source.date) &&
      source.publication === "published" &&
      scope.visibility.includes(source.access as Scope["visibility"][number]) &&
      object(source.fields) &&
      Object.values(source.fields).every(
        (field) =>
          exact(field, "text access") &&
          scope.visibility.includes(field.access as Scope["visibility"][number]) &&
          typeof field.text === "string",
      ),
    "unapproved_source_shape",
  );
  if (ext === undefined) return;
  // Only Climate's published adapter metadata has a release contract today.
  requireRelease(scope.kbId === "climate" && exact(ext, "io.github.ferryhe.climate"), "unapproved_source_extension");
  const meta = ext["io.github.ferryhe.climate"];
  requireRelease(
    exact(meta, "archiveKey editionMonth page input endPage source country urls") &&
      exact(meta.input, "path pointer sha256") &&
      Object.values(meta.input as object).every((value) => typeof value === "string") &&
      ["archiveKey", "editionMonth", "source", "country"].every((key) => typeof meta[key] === "string") &&
      Number.isSafeInteger(meta.page) &&
      Number.isSafeInteger(meta.endPage) &&
      list(meta.urls) &&
      meta.urls.every((url) => typeof url === "string"),
    "unapproved_source_extension",
  );
}

export async function projection(request: CandidateRequest, directory: string, clearance: Clearance, base: string) {
  const archive = clearance.approvedSources && {
    ...clearance.approvedSources,
    path: resolve(base, clearance.approvedSources.path),
  };
  let candidate, originals;
  try {
    ({ candidate, originals } = await readCandidate(directory, request.candidateDigest, clearance.scope, archive));
  } catch {
    requireRelease(false, "candidate_integrity");
  }
  requireRelease(
    candidate.scope.kbId === request.kbId &&
      same(candidate.scope, clearance.scope) &&
      candidate.schema === clearance.schema &&
      originals,
    "candidate_clearance",
  );
  requireRelease(sha256(await regular(join(directory, "wiki/_schema.md"))) === clearance.schema, "candidate_schema");

  const bytes = new Map<string, Buffer>();
  for (const file of candidate.files) {
    if (!runtimeFile(file.path)) continue;
    const data = await regular(join(directory, file.path));
    requireRelease(data.length === file.bytes && sha256(data) === file.sha256, "candidate_bytes_changed");
    bytes.set(file.path, data);
  }
  requireRelease(bytes.has(wikiMap) && bytes.has(originalIndex), "projection_files");
  const index = JSON.parse(utf8(bytes.get(originalIndex)!)) as { version: number; view: string; rows: Row[] };
  const map = JSON.parse(utf8(bytes.get(wikiMap)!)) as { version: number; view: string; pages: Page[] };
  requireRelease(
    exact(index, "version view rows") &&
      index.version === 1 &&
      index.view === candidate.originals.view &&
      list(index.rows) &&
      exact(map, "version view pages") &&
      map.version === 1 &&
      map.view === candidate.wiki.view &&
      list(map.pages),
    "projection_indexes",
  );
  const raw = bytes.get(originalSources) ?? (await regular(originals.sources));
  requireRelease(sha256(raw) === candidate.sourceSha256, "original_bytes_changed");

  const bySource = new Map<string, Source>();
  const projected: Buffer[] = [];
  let offset = 0;
  for (const row of index.rows) {
    requireRelease(
      exact(row, "sourceId recordId edition ref sourceDigest recordDate line fields") &&
        exact(row.line, addressKeys) &&
        list(row.fields) &&
        row.fields.every((part) => exact(part, "field text aliases")) &&
        (row.recordDate === null || date(row.recordDate)) &&
        !bySource.has(row.sourceId),
      "projection_original_index",
    );
    const line = span(raw, row.line);
    const source = JSON.parse(utf8(line)) as Source;
    sourceShape(source, clearance.scope);
    requireRelease(
      source.id === row.sourceId &&
        source.digest === row.sourceDigest &&
        row.fields.length === Object.keys(source.fields).length &&
        row.fields.every(
          ({ field, text }) =>
            Object.hasOwn(source.fields, field) &&
            text ===
              source.fields[field].text
                .normalize("NFKC")
                .toLowerCase()
                .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
                .trim(),
        ),
      "projection_original_index",
    );
    bySource.set(source.id, source);
    projected.push(line);
    row.line.offset = offset;
    offset += line.length;
  }
  const selected = Buffer.concat(projected, offset);
  requireRelease(!bytes.has(originalSources) || selected.equals(raw), "unapproved_embedded_source");
  bytes.set(originalIndex, Buffer.from(canonical(index)));
  bytes.set(originalSources, selected);

  const paths = new Set<string>();
  for (const page of map.pages) {
    requireRelease(
      exact(page, "slug title editorialAliases links aliases header sections") &&
        exact(page.header, addressKeys) &&
        list(page.sections) &&
        page.sections.length > 0,
      "projection_page",
    );
    const path = sectionPath(page.slug);
    const data = bytes.get(path);
    requireRelease(
      sectionFile.test(path) && data && !paths.has(path) && page.header.offset === 0,
      "projection_page_file",
    );
    paths.add(path);
    utf8(span(data, page.header));
    let end = page.header.bytes;
    const claims = new Set<string>();
    for (const section of page.sections) {
      requireRelease(
        exact(section, addressKeys + " claimId heading text aliases citations") &&
          section.offset === end &&
          !claims.has(section.claimId) &&
          list(section.citations) &&
          section.citations.length > 0,
        "projection_section",
      );
      claims.add(section.claimId);
      utf8(span(data, section));
      end += section.bytes;
      for (const cite of section.citations) {
        requireRelease(
          exact(cite, "id sourceId sourceDigest edition ref field start end quoteSha256"),
          "projection_citation",
        );
        const source = bySource.get(cite.sourceId);
        const field = source && Object.hasOwn(source.fields, cite.field) && source.fields[cite.field];
        requireRelease(
          source &&
            field &&
            cite.edition === source.edition &&
            source.nativeKey.endsWith("/" + cite.edition + "/" + cite.ref) &&
            cite.sourceDigest === source.digest,
          "projection_citation",
        );
        utf8(
          span(Buffer.from(field.text), { offset: cite.start, bytes: cite.end - cite.start, sha256: cite.quoteSha256 }),
        );
      }
    }
    requireRelease(end === data.length, "projection_unbound_bytes");
  }
  requireRelease(
    [...bytes.keys()].filter((path) => sectionFile.test(path)).every((path) => paths.has(path)),
    "projection_extra_file",
  );

  const manifest: Manifest = {
    version: 1,
    mode: clearance.mode,
    kbId: request.kbId,
    candidateDigest: request.candidateDigest,
    scope: candidate.scope,
    view: candidate.wiki.view,
    arm: null,
    compatibility: compatibility(candidate.scope, candidate.schema),
    policyDigest: clearance.policyDigest,
    files: [...bytes.keys()]
      .sort()
      .map((path): File => ({ path, sha256: sha256(bytes.get(path)!), bytes: bytes.get(path)!.length })),
  };
  return { manifest, bytes };
}

// Use #13's public readers to validate their indexes and original-row contract on the exact staged bytes.
export async function checkRuntime(directory: string, manifest: Manifest, bytes: ReadonlyMap<string, Buffer>) {
  const { scope } = manifest;
  const { wiki, originals } = handles(directory, manifest);
  const sum = manifest.files.reduce((total, file) => total + file.bytes, 0);
  const result = (value: { status: string; reason?: string }) =>
    requireRelease(value.status === "ok" || value.reason === "no_more_results", "native_projection_contract");
  const query = createQuery({
    scope,
    trustedScope: scope,
    limits: { bytes: sum, pages: manifest.files.length, hits: 20, sourceReads: Number.MAX_SAFE_INTEGER },
  });
  if (wiki) result(await searchWiki(query, wiki, { text: "release validation" }));
  result(await searchRecords(query, originals, { text: "release validation" }));
  const index = JSON.parse(utf8(bytes.get(originalIndex)!)) as { rows: Row[] };
  for (const row of index.rows) {
    const original = JSON.parse(utf8(span(bytes.get(originalSources)!, row.line))) as Source;
    const field = row.fields.find(({ field }) => original.fields[field].text.length > 0);
    requireRelease(field, "empty_original_source");
    result(await readEvidence(query, originals, { selector: { sourceId: row.sourceId }, field: field.field }));
  }
}
