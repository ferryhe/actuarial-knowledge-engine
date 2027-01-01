import { dirname, resolve } from "node:path";
import { contentDigest, recordId, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Record as ArchiveRecord, Scope, Source } from "../../../contracts/v1/src/index.ts";
import {
  access,
  aliasesFor,
  check,
  hash,
  json,
  jsonLines,
  local,
  natural,
  normalize,
  object,
  order,
  pin,
  pinned,
  requireView,
  runQuery,
  sameRoot,
  score,
  sorted,
  utf8,
  validDate,
  visible,
  withinTime,
  word,
} from "./core.ts";
import type { Address, Pin, Query, QueryIO } from "./core.ts";

export type ArchiveInput = Pick<Scope, "kbId" | "inputRevision" | "inputRoot"> & { records: Pin; sources: Pin };
export type OriginalHandle = { view: string; index: Pin; sources: string };
export type SourceSelector = { sourceId: string } | { edition: string; ref: string };
export type ByteRange = { start: number; end: number };
export type EvidenceLocation = ByteRange & {
  sourceId: string;
  sourceDigest: string;
  edition: string;
  ref: string;
  field: string;
  quoteSha256: string;
};
export type EvidenceReceipt = EvidenceLocation & {
  view: string;
  recordId: string | null;
  revision: string;
  kbId: string;
  inputRevision: string;
  inputRoot: string;

  nativeKey: string;
  sourceDate: Source["date"];
  recordDate: ArchiveRecord["date"] | null;
  sourceLine: Address;
  urls: string[];
  archiveLocation: {
    page: number | null;
    endPage: number | null;
    input: { path: string; pointer: string; sha256: string } | null;
  };
};
export type EvidenceRequest = {
  selector: SourceSelector;
  field: string;
  range?: ByteRange | { text: string; occurrence: number };
  expected?: { sourceDigest: string; quoteSha256: string };
};
export type Terms = { text: string; offset?: number; limit?: number };
export type Results<T> = { total: number; hits: T[]; nextOffset: number | null };
export type RecordHit = {
  sourceId: string;
  recordId: string | null;
  edition: string;
  ref: string;
  field: string;
  score: number;
};
type Archived = { source: Source; address: Address; ref: string; key: string; record?: ArchiveRecord };
export type Registry = Map<string, Archived>;
type Row = Omit<RecordHit, "field" | "score"> & {
  fields: { field: string; text: string; aliases: string[] }[];
  line: Address;
  sourceDigest: string;
  recordDate: ArchiveRecord["date"] | null;
};
type Catalog = { version: 1; view: string; rows: Row[] };
const namespace = "io.github.ferryhe.climate";
const fieldName = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]*$/u.test(value);
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value);
const publications = ["published", "draft", "withdrawn", "unknown"];
const keyFor = (edition: string, ref: string) => JSON.stringify([edition, ref]);

function observe(value: ArchiveRecord | Source, scope: Scope) {
  check(
    object(value) &&
      value.kbId === scope.kbId &&
      id(value.id) &&
      word(value.nativeKey) &&
      word(value.revision) &&
      value.id === recordId(value.kbId, value.nativeKey, value.revision) &&
      access(value.access) &&
      validDate(value.date) &&
      publications.includes(value.publication) &&
      Array.isArray(value.qualifiers) &&
      value.qualifiers.every(word),
    "corrupt",
    "archive_identity",
  );
}

function checkSource(value: Source, scope: Scope) {
  observe(value, scope);
  check(
    value.inputRevision === scope.inputRevision &&
      word(value.edition) &&
      hash(value.digest) &&
      object(value.fields) &&
      Object.entries(value.fields).every(
        ([name, field]) =>
          fieldName(name) &&
          object(field) &&
          access(field.access) &&
          typeof field.text === "string" &&
          field.text.isWellFormed(),
      ),
    "corrupt",
    "source_contract",
  );
  const { digest, ...source } = value;
  check(contentDigest(source) === digest, "corrupt", "source_digest");
}

export async function loadRegistry(input: ArchiveInput, scope: Scope, base: string) {
  check(object(input) && sameRoot(scope, input), "denied", "archive_root");
  const [sourceBytes, recordBytes] = await Promise.all([pinned(input.sources, base), pinned(input.records, base)]);
  const registry: Registry = new Map();
  const keys = new Set<string>();
  for (const { value: source, address } of jsonLines<Source>(sourceBytes)) {
    checkSource(source, scope);
    const meta = source.extensions?.[namespace];
    const match = /^(extract|profile)\/([^/]+)\/([^/]+)$/u.exec(source.nativeKey);
    check(match && match[2] === source.edition, "corrupt", "source_edition_ref");
    const key = match[2] + "/" + match[3];
    check(meta?.archiveKey === undefined || meta.archiveKey === key, "corrupt", "source_archive_key");
    check(!registry.has(source.id) && !keys.has(key), "corrupt", "source_duplicate");
    keys.add(key);
    registry.set(source.id, { source, address, key, ref: match[3] });
  }

  const records = new Set<string>();
  for (const { value: record } of jsonLines<ArchiveRecord>(recordBytes)) {
    observe(record, scope);
    check(
      !records.has(record.nativeKey) &&
        Array.isArray(record.sourceIds) &&
        record.sourceIds.length > 0 &&
        sorted(record.sourceIds).length === record.sourceIds.length,
      "corrupt",
      "record_key",
    );
    records.add(record.nativeKey);
    for (const sourceId of record.sourceIds) {
      const entry = registry.get(sourceId);
      check(
        entry &&
          !entry.record &&
          entry.key === record.nativeKey &&
          entry.source.revision === record.revision &&
          entry.source.nativeKey.startsWith("extract/"),
        "corrupt",
        "record_source_key",
      );
      entry.record = record;
    }
  }
  check(
    [...registry.values()].every((entry) => entry.record || entry.source.nativeKey.startsWith("profile/")),
    "corrupt",
    "source_record_missing",
  );
  return registry;
}

export function sourceVisible({ source, record }: Archived, scope: Scope) {
  return (
    source.publication === "published" &&
    visible(source.access, scope) &&
    withinTime(source.date, scope) &&
    (scope.cutoff.kind !== "edition" || source.edition === scope.cutoff.ref) &&
    (!record ||
      (record.publication === "published" &&
        visible(record.access, scope) &&
        (record.date.status === "unknown" || record.date.role === "effective" || withinTime(record.date, scope))))
  );
}

export function originalCatalog(registry: Registry, scope: Scope, view: string): Catalog {
  const rows: Row[] = [];
  if (!scope.tools.includes("read-evidence")) return { version: 1, view, rows };
  for (const entry of registry.values()) {
    if (!sourceVisible(entry, scope)) continue;
    const { source, address, ref, record } = entry;
    const fields = Object.entries(source.fields)
      .filter(([, field]) => visible(field.access, scope))
      .map(([field, value]) => {
        const text = normalize(value.text);
        return { field, text, aliases: aliasesFor(scope.kbId, text) };
      });
    if (fields.length)
      rows.push({
        sourceId: source.id,
        recordId: record?.id ?? null,
        edition: source.edition,
        ref,
        line: address,
        sourceDigest: source.digest,
        recordDate: record?.date ?? null,
        fields,
      });
  }
  return { version: 1, view, rows };
}

function address(value: unknown): value is Address {
  return object(value) && natural(value.offset) && natural(value.bytes) && value.bytes > 0 && hash(value.sha256);
}

async function getCatalog(io: QueryIO, handle: OriginalHandle, view: string) {
  requireView(handle, view);
  pin(handle.index);
  check(local(handle.sources), "invalid", "source_path");
  const path = resolve(handle.index.path);
  return io.cache("records/" + path + "/" + handle.index.sha256, async () => {
    const data = json<Catalog>(await io.read(path, "record-index", handle.index.sha256));
    check(data.version === 1 && data.view === view && Array.isArray(data.rows), "corrupt", "record_index");
    const byId = new Map<string, Row>();
    const byRef = new Map<string, Row>();
    for (const row of data.rows) {
      check(
        object(row) &&
          id(row.sourceId) &&
          (row.recordId === null || id(row.recordId)) &&
          word(row.edition) &&
          word(row.ref) &&
          hash(row.sourceDigest) &&
          (row.recordDate === null || validDate(row.recordDate)) &&
          address(row.line) &&
          Array.isArray(row.fields) &&
          row.fields.length &&
          row.fields.every(
            (value) =>
              fieldName(value.field) &&
              typeof value.text === "string" &&
              Array.isArray(value.aliases) &&
              value.aliases.every(word),
          ) &&
          new Set(row.fields.map(({ field }) => field)).size === row.fields.length,
        "corrupt",
        "record_index_row",
      );
      const key = keyFor(row.edition, row.ref);
      check(!byId.has(row.sourceId) && !byRef.has(key), "corrupt", "record_index_duplicate");
      byId.set(row.sourceId, row);
      byRef.set(key, row);
    }
    return { rows: data.rows, byId, byRef };
  });
}

export function terms(request: Terms) {
  check(word(request?.text), "invalid", "search_term");
  const text = normalize(request.text);
  const { offset = 0, limit = 10 } = request;
  check(text && natural(offset) && natural(limit) && limit > 0, "invalid", "search_page");
  return { text, offset, limit };
}

export function results<T>(io: QueryIO, matching: T[], offset: number, limit: number): Results<T> {
  check(offset < matching.length, "end", "no_more_results");
  const hits = matching.slice(offset, offset + limit);
  io.hits(hits.length);
  const next = offset + hits.length;
  return { hits, total: matching.length, nextOffset: next < matching.length ? next : null };
}

export function searchRecords(query: Query, handle: OriginalHandle, request: Terms) {
  return runQuery(query, async ({ scope, view, io }) => {
    check(scope.tools.includes("read-evidence"), "denied", "evidence_tool");
    const { text, offset, limit } = terms(request);
    const { rows } = await getCatalog(io, handle, view);
    const matching: RecordHit[] = [];
    for (const { sourceId, recordId, edition, ref, fields } of rows) {
      const [best] = fields
        .map(({ field, text: lexical, aliases }) => ({ field, score: score(lexical, aliases, text) }))
        .sort((left, right) => right.score - left.score || order(left.field, right.field));
      if (best.score) matching.push({ sourceId, recordId, edition, ref, ...best });
    }
    matching.sort((left, right) => right.score - left.score || order(left.sourceId, right.sourceId));
    return results(io, matching, offset, limit);
  });
}

export function rangeOf(bytes: Buffer, range?: EvidenceRequest["range"]): ByteRange {
  if (range === undefined) return { start: 0, end: bytes.length };
  check(object(range), "invalid", "evidence_range");
  if ("text" in range) {
    check(word(range.text) && natural(range.occurrence) && range.occurrence > 0, "invalid", "evidence_occurrence");
    const phrase = Buffer.from(range.text);
    let start = -1;
    for (let i = 0, at = 0; i < range.occurrence; i++, at = start + phrase.length) {
      start = bytes.indexOf(phrase, at);
      check(start >= 0, "end", "evidence_occurrence_missing");
    }
    return { start, end: start + phrase.length };
  }
  const { start, end } = range;
  check(natural(start) && natural(end) && start < end, "invalid", "evidence_range");
  check(
    end <= bytes.length && (bytes[start] & 0xc0) !== 0x80 && (bytes[end] & 0xc0) !== 0x80,
    "corrupt",
    "evidence_utf8_range",
  );
  return { start, end };
}

function safeUrls(source: Source) {
  const value = source.extensions?.[namespace]?.urls;
  if (!Array.isArray(value)) return [];
  return sorted(
    value.filter((url): url is string => {
      if (typeof url !== "string" || !/^https?:\/\//iu.test(url)) return false;
      try {
        const parsed = new URL(url);
        return !!parsed.hostname && !parsed.username && !parsed.password;
      } catch {
        return false;
      }
    }),
  );
}

function archiveLocation(source: Source): EvidenceReceipt["archiveLocation"] {
  const meta = source.extensions?.[namespace];
  const input = meta?.input;
  const locator =
    object(input) && word(input.path) && word(input.pointer) && hash(input.sha256)
      ? { path: input.path, pointer: input.pointer, sha256: input.sha256 }
      : null;
  return {
    page: natural(meta?.page) ? meta.page : null,
    endPage: natural(meta?.endPage) ? meta.endPage : null,
    input: locator,
  };
}
export function readEvidence(query: Query, handle: OriginalHandle, request: EvidenceRequest) {
  return runQuery(query, async ({ scope, view, io }) => {
    check(scope.tools.includes("read-evidence"), "denied", "evidence_tool");
    check(object(request), "invalid", "evidence_request");
    const { selector, field, range, expected } = request;
    check(
      object(selector) &&
        fieldName(field) &&
        (expected === undefined || (object(expected) && hash(expected.sourceDigest) && hash(expected.quoteSha256))),
      "invalid",
      "evidence_request",
    );
    const { byId, byRef } = await getCatalog(io, handle, view);
    let row: Row | undefined;
    if ("sourceId" in selector) {
      check(id(selector.sourceId) && Object.keys(selector).length === 1, "invalid", "source_selector");
      row = byId.get(selector.sourceId);
    } else {
      check(
        word(selector.edition) && word(selector.ref) && Object.keys(selector).length === 2,
        "invalid",
        "source_selector",
      );
      check(scope.cutoff.kind !== "edition" || scope.cutoff.ref === selector.edition, "denied", "evidence_edition");
      row = byRef.get(keyFor(selector.edition, selector.ref));
    }
    check(row, "end", "source_not_in_view");
    check(
      row.fields.some((part) => part.field === field),
      "denied",
      "source_field",
    );
    check(!expected || expected.sourceDigest === row.sourceDigest, "corrupt", "source_digest");
    const path = resolve(dirname(handle.index.path), handle.sources);
    const source = json<Source>(await io.read(path, "source", row.line));
    checkSource(source, scope);
    check(
      source.id === row.sourceId &&
        source.edition === row.edition &&
        source.digest === row.sourceDigest &&
        source.nativeKey.endsWith("/" + row.edition + "/" + row.ref),
      "corrupt",
      "source_index_key",
    );
    const part = Object.hasOwn(source.fields, field) ? source.fields[field] : undefined;
    check(
      part &&
        source.publication === "published" &&
        visible(source.access, scope) &&
        withinTime(source.date, scope) &&
        (scope.cutoff.kind !== "edition" || scope.cutoff.ref === source.edition) &&
        visible(part.access, scope),
      "denied",
      "source_visibility",
    );
    const bytes = Buffer.from(part.text);
    const span = rangeOf(bytes, range);
    check(span.start < span.end, "end", "evidence_empty");
    const quote = bytes.subarray(span.start, span.end);
    const quoteSha256 = sha256(quote);
    check(!expected || expected.quoteSha256 === quoteSha256, "corrupt", "quote_digest");
    const receipt: EvidenceReceipt = {
      ...span,
      view,
      sourceId: source.id,
      sourceDigest: source.digest,
      recordId: row.recordId,
      edition: source.edition,
      ref: row.ref,
      revision: source.revision,
      kbId: source.kbId,
      inputRevision: source.inputRevision,
      inputRoot: scope.inputRoot,
      nativeKey: source.nativeKey,
      field,
      quoteSha256,
      sourceDate: source.date,
      recordDate: row.recordDate && { ...row.recordDate },
      sourceLine: { ...row.line },
      urls: safeUrls(source),
      archiveLocation: archiveLocation(source),
    };
    return { text: utf8(quote), receipt };
  });
}
