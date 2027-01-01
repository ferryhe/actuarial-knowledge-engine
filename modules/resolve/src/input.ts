import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  canonical,
  contentDigest,
  parseRequest,
  recordId,
  schemaDigest,
  scopeDigest,
  sha256,
} from "../../../contracts/v1/src/index.ts";
import type {
  ArtifactIdentity,
  Claim,
  EvidenceSpan,
  OpenQuestion,
  Record as ArchiveRecord,
  RowTypes,
  Scope,
  Source,
} from "../../../contracts/v1/src/index.ts";
import { lstatSync } from "node:fs";
import { parse, sep } from "node:path";

type Pin = { path: string; sha256: string };
export interface ResolveRequest {
  version: 1;
  scope: Scope;
  trustedScope: Scope;
  extract: { directory: string; contentDigest: string };
  approval: { schema: Pin; records: Pin; sources: Pin; reconciliation: Pin; groups?: Pin; anchors: Pin };
  limits: { maxQuestions: number; maxSpend: number };
}

export type Original = { sourceId: string; fields: string[] };
export type Lookup = {
  questionId: string;
  subject: string;
  originals: Original[];
  missing?: { kind: "document" | "field"; name: string };
};
type Anchor = { id: string; name: string; aliases: string[] };
type Replacement = { kbId: string; newer: string; older: string };
type Anchors = {
  version: 1;
  kbId: string;
  inputRevision: string;
  scopeDigest: string;
  entities: Anchor[];
  lookups: Lookup[];
  replacements: Replacement[];
};
type Group = { groupIndex: number; latestRecordId: string; recordIds: string[] };
type Part = { field: string; start: number; end: number; sha256: string; id: string };
type Fragment = {
  batchId: string;
  source: { id: string };
  parts: Part[];
  status: string;
  claims: Claim[];
  evidence: EvidenceSpan[];
  openQuestions: OpenQuestion[];
  emptyReason: string;
};
type Manifest = ArtifactIdentity & {
  runId: string;
  contentDigest: string;
  status: string;
  scopeDigest: string;
  trustedScopeDigest: string;
  inputs: Record<string, string>;
  selectedSourceIds: string[] | null;
  limits: { maxPartBytes: number; maxBatchBytes: number };
  counts: { sources: number; batches: number; claims: number; evidence: number; openQuestions: number };
  files: { path: string; bytes: number; sha256: string }[];
};

export class ResolveError extends Error {
  readonly exitCode: 2 | 3;
  readonly code: string;
  constructor(code: string, exitCode: 2 | 3 = 3) {
    super(code);
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function requireInput(condition: unknown, code: string): asserts condition {
  if (!condition) throw new ResolveError(code);
}

export const extractNamespace = "org.ake.extract";
export const climateNamespace = "io.github.ferryhe.climate";
export const meta = (row: Claim | OpenQuestion) => row.extensions?.[extractNamespace] ?? {};
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v) && v.length === 64;
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim() && v.isWellFormed();
export const localPath = (v: unknown): v is string =>
  text(v) && !v.includes("\0") && !/^(?:[a-z][a-z0-9+.-]*:(?![/\\])|[a-z]{2,}:|[/\\]{2})/iu.test(v);
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const words = (v: unknown): v is string[] => Array.isArray(v) && v.every(text) && new Set(v).size === v.length;
const pin = (v: unknown): v is Pin => isObject(v) && localPath(v.path) && digest(v.sha256);
const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b);
export const sorted = <T extends { id: string }>(rows: T[]): T[] => rows.sort((a, b) => compare(a.id, b.id));
export const fieldInScope = (source: Source, field: string, scope: Scope) =>
  Object.hasOwn(source.fields, field) && visible(source.fields[field].access, scope);

export const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
export const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const decode = (bytes: Uint8Array) => decoder.decode(bytes);
const visible = (access: string, scope: Scope) => scope.visibility.some((allowed) => allowed === access);

export function latestDay(value: string): string | undefined {
  if (/^\d{4}$/u.test(value) && value.length === 4) return latestDay(value + "-12-31");
  if (/^\d{4}-\d{2}$/u.test(value) && value.length === 7) {
    return ["31", "30", "29", "28"].map((day) => latestDay(value + "-" + day)).find(Boolean);
  }
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/u.test(value) || value.length !== 10) return;
  const date = new Date(value + "T00:00:00Z");
  if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value) return value;
}

export function calendarDate(value: string): string | undefined {
  const date = value.replace(/^(?:on or before|no later than|by|on)\s+/iu, "");
  if (latestDay(date)) return date;
  const numeric = /^(\d{4})年(\d{1,2})月(?:(\d{1,2})日)?$/u.exec(date);
  if (numeric) {
    const iso = numeric
      .slice(1)
      .filter(Boolean)
      .map((part) => part.padStart(2, "0"))
      .join("-");
    if (latestDay(iso)) return iso;
    return;
  }
  const words = /^(?:(\d{1,2})\s+)?([a-z]{3,9})\.?\s+(?:(\d{1,2}),\s+)?([1-9]\d{3})$/iu.exec(date);
  if (!words || (words[1] && words[3])) return;
  const [, leadingDay, month, trailingDay, year] = words;
  const day = Number(leadingDay ?? trailingDay ?? 1);
  const parsed = new Date(month + " " + day + ", " + year + " UTC");
  if (parsed.getUTCDate() !== day) return;
  const knownMonth = (["long", "short"] as const).some(
    (precision) =>
      parsed.toLocaleString("en-US", { month: precision, timeZone: "UTC" }).toLowerCase() === month.toLowerCase(),
  );
  if (knownMonth) return parsed.toISOString().slice(0, leadingDay || trailingDay ? 10 : 7);
}

function sourceInScope(source: Source, scope: Scope) {
  const day = source.date.status === "known" && latestDay(source.date.value);
  return (
    day &&
    day <= scope.asOf &&
    (scope.cutoff.kind === "edition" ? source.edition === scope.cutoff.ref : day <= scope.cutoff.through)
  );
}

function checkedPath(path: string, kind: "file" | "directory") {
  const { root } = parse(path);
  const parts = path.slice(root.length).split(sep).filter(Boolean);
  let candidate = root;
  for (const [i, part] of parts.entries()) {
    candidate = join(candidate, part);
    const entry = lstatSync(candidate);
    requireInput(kind === "file" && i === parts.length - 1 ? entry.isFile() : entry.isDirectory(), "input_path");
  }
  return path;
}

export function locator(source: Source) {
  const data = source.extensions?.[climateNamespace];
  if (!data) return { urls: [] };
  const { archiveKey, country, source: publisher, page, endPage, input, urls } = data;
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

const validDate = (date: unknown) =>
  isObject(date) &&
  ["source", "observed", "published", "effective"].includes(String(date.role)) &&
  (date.status === "unknown" ||
    (date.status === "known" &&
      typeof date.value === "string" &&
      ({ year: 4, month: 7, day: 10 } as Record<string, number>)[String(date.precision)] === date.value.length &&
      latestDay(date.value)));
const access = (value: unknown) => ["private", "public", "restricted"].includes(String(value));

function checkRow(
  kind: keyof RowTypes,
  row: unknown,
  identity: ArtifactIdentity,
): asserts row is RowTypes[keyof RowTypes] {
  requireInput(isObject(row) && digest(row.id) && row.kbId === identity.kbId, "invalid_row_identity");
  if (kind === "EvidenceSpan") {
    requireInput(
      row.scopeDigest === scopeDigest(identity.scope) &&
        digest(row.sourceId) &&
        digest(row.sourceDigest) &&
        text(row.field) &&
        integer(row.start) &&
        integer(row.end),
      "invalid_span",
    );
    return;
  }
  requireInput(
    text(row.nativeKey) &&
      text(row.revision) &&
      validDate(row.date) &&
      access(row.access) &&
      Array.isArray(row.qualifiers) &&
      row.qualifiers.every(text) &&
      ["published", "draft", "withdrawn", "unknown"].includes(String(row.publication)) &&
      (row.extensions === undefined || (isObject(row.extensions) && Object.values(row.extensions).every(isObject))),
    "invalid_observation",
  );
  if (kind === "Record") {
    requireInput(
      words(row.sourceIds) && row.id === recordId(identity.kbId, row.nativeKey, row.revision),
      "invalid_record",
    );
  } else if (kind === "Source") {
    const { digest: stored, ...source } = row;
    requireInput(
      row.inputRevision === identity.inputRevision &&
        text(row.edition) &&
        stored === contentDigest(source) &&
        isObject(row.fields) &&
        Object.entries(row.fields).every(
          ([key, field]) =>
            /^[a-z][a-z0-9_]*$/iu.test(key) &&
            isObject(field) &&
            typeof field.text === "string" &&
            access(field.access),
        ),
      "invalid_source",
    );
  } else {
    requireInput(
      words(row.evidenceIds) && (kind === "Claim" ? text(row.text) : text(row.prompt)),
      "invalid_draft_rows",
    );
  }
}

export function checkResolveRequest(request: unknown): asserts request is ResolveRequest {
  if (
    !isObject(request) ||
    request.version !== 1 ||
    !isObject(request.approval) ||
    !isObject(request.extract) ||
    ![
      request.approval.records,
      request.approval.sources,
      request.approval.reconciliation,
      request.approval.schema,
      request.approval.anchors,
    ].every(pin) ||
    (request.approval.groups !== undefined && !pin(request.approval.groups)) ||
    !localPath(request.extract.directory) ||
    !digest(request.extract.contentDigest) ||
    !isObject(request.limits) ||
    !integer(request.limits.maxQuestions) ||
    !integer(request.limits.maxSpend)
  )
    throw new ResolveError("invalid_request", 2);
  try {
    requireInput(isObject(request.scope), "invalid_scope");
    const { scope, trustedScope, approval } = request as unknown as ResolveRequest;
    parseRequest(
      Buffer.from(
        canonical({
          version: 1,
          schema: "ake-contracts/v1",
          artifactRoot: "resolve",
          trustedScope,
          expected: {
            version: 1,
            schema: "ake-contracts/v1",
            stage: "resolve",
            implementationVersion: "1.0.0",
            kbId: scope.kbId,
            inputRevision: scope.inputRevision,
            scope,
            profileDigest: approval.schema.sha256,
            schemaDigest,
            parents: [],
          },
        }),
      ),
    );
    requireInput(
      scope.kbId === "climate" &&
        scope.outbound.length === 0 &&
        trustedScope.outbound.length === 0 &&
        scope.tools.includes("read-evidence"),
      "invalid_scope",
    );
  } catch {
    throw new ResolveError("invalid_scope", 2);
  }
}

async function readPinned(path: string, expected: string | undefined, code: string, length?: number) {
  try {
    const bytes = await readFile(checkedPath(path, "file"));
    requireInput(
      (expected === undefined || sha256(bytes) === expected) && (length === undefined || bytes.length === length),
      code,
    );
    return decode(bytes);
  } catch {
    throw new ResolveError(code);
  }
}

function json<T>(raw: string, code: string): T {
  try {
    const result: unknown = JSON.parse(raw);
    if (isObject(result) && canonical(result) === raw) return result as T;
  } catch {
    /* Text from inputs stays local. */
  }
  throw new ResolveError(code);
}

function lines<T>(raw: string, code: string): T[] {
  if (raw === "") return [];
  requireInput(raw.endsWith("\n"), code);
  return raw
    .slice(0, -1)
    .split("\n")
    .map((line) => json<T>(line + "\n", code));
}

function index<T>(rows: T[], key: (row: T) => string, code: string) {
  const map = new Map(rows.map((row) => [key(row), row]));
  requireInput(map.size === rows.length, code);
  return map;
}

async function approved(request: ResolveRequest, base: string, identity: ArtifactIdentity) {
  const { approval: a, scope } = request;
  const get = (ref: Pin, code: string) => readPinned(resolve(base, ref.path), ref.sha256, code);
  const readRows = <K extends "Record" | "Source">(raw: string, kind: K): RowTypes[K][] =>
    lines<unknown>(raw, "invalid_registry").map((row) => {
      checkRow(kind, row, identity);
      return row as RowTypes[K];
    });
  const [schema, recordsText, sourcesText, reconcile, anchorsText] = await Promise.all([
    get(a.schema, "schema_digest"),
    get(a.records, "records_digest"),
    get(a.sources, "sources_digest"),
    get(a.reconciliation, "reconciliation_digest"),
    get(a.anchors, "anchors_digest"),
  ]);
  requireInput(text(schema), "invalid_schema");
  const { contentDigest: reconcileDigest, ...r } = json<Record<string, unknown>>(reconcile, "invalid_reconciliation");
  requireInput(
    r.version === 1 &&
      r.kbId === scope.kbId &&
      r.inputRevision === scope.inputRevision &&
      reconcileDigest === contentDigest(r) &&
      isObject(r.inputs) &&
      isObject(r.inputs["catalog.json"]) &&
      r.inputs["catalog.json"].sha256 === scope.inputRoot &&
      isObject(r.outputs) &&
      r.outputs["records.jsonl"] === a.records.sha256 &&
      r.outputs["sources.jsonl"] === a.sources.sha256 &&
      r.outputs["event-groups.jsonl"] === a.groups?.sha256 &&
      isObject(r.counts),
    "invalid_reconciliation",
  );

  const sources = index(readRows(sourcesText, "Source"), (row) => row.id, "duplicate_source");
  const records = index(readRows(recordsText, "Record"), (row) => row.id, "duplicate_record");
  const bySource = new Map<string, ArchiveRecord>();
  for (const record of records.values()) {
    const source = sources.get(record.sourceIds[0]);
    requireInput(
      record.sourceIds.length === 1 &&
        source &&
        source.nativeKey === "extract/" + record.nativeKey &&
        source.revision === record.revision &&
        !bySource.has(source.id),
      "record_source_identity",
    );
    bySource.set(source.id, record);
  }
  const counts = r.counts;
  const { eventVersions, sourceProfiles, summaries, updates } = counts;
  requireInput(
    integer(eventVersions) &&
      integer(sourceProfiles) &&
      integer(summaries) &&
      integer(updates) &&
      records.size === eventVersions + summaries + updates &&
      records.size + sourceProfiles === sources.size &&
      [...sources.values()].every(
        (source) =>
          source.id === recordId(source.kbId, source.nativeKey, source.revision) &&
          (bySource.has(source.id) || source.nativeKey.startsWith("profile/")),
      ),
    "invalid_registry",
  );

  const groups = a.groups ? lines<Group>(await get(a.groups, "groups_digest"), "invalid_groups") : [];
  const groupIds = new Set<number>();
  const groupByRecord = new Map<string, Group>();
  for (const group of groups) {
    requireInput(
      integer(group.groupIndex) &&
        !groupIds.has(group.groupIndex) &&
        words(group.recordIds) &&
        group.recordIds.length &&
        group.latestRecordId === group.recordIds.at(-1),
      "invalid_groups",
    );
    groupIds.add(group.groupIndex);
    for (const id of group.recordIds) {
      requireInput(records.has(id) && !groupByRecord.has(id), "invalid_groups");
      groupByRecord.set(id, group);
    }
  }
  requireInput(
    groupByRecord.size === eventVersions &&
      groups.length === (counts.eventGroups ?? 0) &&
      [...groupIds].every((i) => i < groups.length),
    "invalid_groups",
  );
  const declaredEvents = [...records.values()].filter((record) => {
    const entry = record.extensions?.[climateNamespace]?.entry;
    return isObject(entry) && entry.kind === "events";
  });
  requireInput(
    declaredEvents.length === eventVersions && declaredEvents.every((record) => groupByRecord.has(record.id)),
    "invalid_groups",
  );

  const anchors = json<Anchors>(anchorsText, "invalid_anchors");
  requireInput(
    anchors.version === 1 &&
      anchors.kbId === scope.kbId &&
      anchors.inputRevision === scope.inputRevision &&
      anchors.scopeDigest === scopeDigest(scope) &&
      Array.isArray(anchors.entities) &&
      Array.isArray(anchors.lookups) &&
      Array.isArray(anchors.replacements),
    "invalid_anchors",
  );
  requireInput(
    anchors.entities.every(
      (entity) => isObject(entity) && text(entity.id) && text(entity.name) && words(entity.aliases),
    ),
    "invalid_anchors",
  );
  index(anchors.entities, (entity) => entity.id, "duplicate_anchor");
  for (const check of anchors.lookups) {
    requireInput(
      isObject(check) &&
        digest(check.questionId) &&
        text(check.subject) &&
        Array.isArray(check.originals) &&
        check.originals.every(
          (original) =>
            isObject(original) && digest(original.sourceId) && words(original.fields) && original.fields.length,
        ) &&
        (check.missing === undefined ||
          (isObject(check.missing) &&
            text(check.missing.name) &&
            (check.missing.kind === "document" || check.missing.kind === "field"))),
      "invalid_lookup",
    );
    index(check.originals, (original) => original.sourceId, "duplicate_lookup_source");
  }
  const lookups = index(anchors.lookups, (check) => check.questionId, "duplicate_lookup");
  requireInput(
    anchors.replacements.every((edge) => isObject(edge) && text(edge.kbId) && digest(edge.newer) && digest(edge.older)),
    "invalid_replacement",
  );
  const permitted = new Map(
    [...sources].filter(([, source]) => {
      const record = bySource.get(source.id);
      return (
        visible(source.access, scope) && sourceInScope(source, scope) && (!record || visible(record.access, scope))
      );
    }),
  );
  return { sources, records, bySource, groups, groupByRecord, anchors, lookups, permitted };
}

export function quote(source: Source, field: string, start: number, end: number): string {
  requireInput(integer(start) && integer(end) && start < end && Object.hasOwn(source.fields, field), "invalid_span");
  const bytes = Buffer.from(source.fields[field].text);
  requireInput(end <= bytes.length && (bytes[start] & 0xc0) !== 0x80 && (bytes[end] & 0xc0) !== 0x80, "invalid_span");
  return decode(bytes.subarray(start, end));
}

function checkedRows<K extends "Claim" | "EvidenceSpan" | "OpenQuestion">(
  raw: string,
  kind: K,
  identity: ArtifactIdentity,
): Map<string, RowTypes[K]> {
  return index(
    lines<unknown>(raw, "invalid_extract_rows").map((row) => {
      checkRow(kind, row, identity);
      return row as RowTypes[K];
    }),
    (row) => row.id,
    "duplicate_extract_id",
  );
}

const files = ["claims.jsonl", "coverage.jsonl", "evidence.jsonl", "open-questions.jsonl", "read-receipts.jsonl"];
const draftPath = /^draft\/[0-9a-f]{64}\.json$/u;

async function handoff(
  request: ResolveRequest,
  base: string,
  archive: Awaited<ReturnType<typeof approved>>,
  identity: ArtifactIdentity,
) {
  const root = resolve(base, request.extract.directory);
  const {
    contentDigest: pinned,
    runId,
    ...m
  } = json<Manifest>(await readPinned(join(root, "manifest.json"), undefined, "extract_manifest"), "extract_manifest");
  const { scope, trustedScope, approval } = request;
  const { sources, permitted, bySource } = archive;
  requireInput(
    text(runId) &&
      pinned === request.extract.contentDigest &&
      pinned === contentDigest(m) &&
      m.status === "ok" &&
      m.stage === "extract" &&
      m.version === 1 &&
      m.schema === identity.schema &&
      m.implementationVersion === "1.0.0" &&
      m.inputRevision === scope.inputRevision &&
      m.kbId === scope.kbId &&
      m.schemaDigest === schemaDigest &&
      m.profileDigest === approval.schema.sha256 &&
      equal(m.parents, []) &&
      isObject(m.scope) &&
      scopeDigest(m.scope) === scopeDigest(scope) &&
      m.scopeDigest === scopeDigest(scope) &&
      m.trustedScopeDigest === scopeDigest(trustedScope) &&
      isObject(m.inputs) &&
      digest(m.inputs.replay) &&
      (["schema", "records", "sources", "reconciliation"] as const).every(
        (key) => m.inputs[key] === approval[key].sha256,
      ) &&
      isObject(m.limits) &&
      integer(m.limits.maxPartBytes) &&
      integer(m.limits.maxBatchBytes) &&
      m.limits.maxPartBytes >= 4 &&
      m.limits.maxBatchBytes >= m.limits.maxPartBytes &&
      (m.selectedSourceIds === null ||
        (words(m.selectedSourceIds) && m.selectedSourceIds.every((id) => sources.has(id)))) &&
      isObject(m.counts) &&
      Array.isArray(m.files),
    "extract_manifest",
  );

  const inventory = index(
    m.files,
    (file) => {
      requireInput(
        isObject(file) &&
          text(file.path) &&
          (files.includes(file.path) || draftPath.test(file.path)) &&
          integer(file.bytes) &&
          digest(file.sha256),
        "extract_file",
      );
      return file.path;
    },
    "duplicate_extract_file",
  );
  requireInput(
    files.every((file) => inventory.has(file)),
    "missing_extract_file",
  );
  const loaded = new Map(
    await Promise.all(
      [...inventory].map(
        async ([path, file]) =>
          [path, await readPinned(join(root, path), file.sha256, "extract_file_digest", file.bytes)] as const,
      ),
    ),
  );
  const claims = checkedRows(loaded.get("claims.jsonl")!, "Claim", identity);
  const questions = checkedRows(loaded.get("open-questions.jsonl")!, "OpenQuestion", identity);
  const evidence = checkedRows(loaded.get("evidence.jsonl")!, "EvidenceSpan", identity);
  const coverage = index(
    lines<{ sourceId: string } & Record<string, unknown>>(loaded.get("coverage.jsonl")!, "extract_coverage"),
    (row) => row.sourceId,
    "duplicate_coverage",
  );
  const receipts = index(
    lines<{ batchId: string } & Record<string, unknown>>(loaded.get("read-receipts.jsonl")!, "extract_receipt"),
    (row) => row.batchId,
    "duplicate_receipt",
  );
  const fragments = new Map<string, Fragment>();
  const consumed = { claims: new Set<string>(), questions: new Set<string>(), evidence: new Set<string>() };
  const selected = m.selectedSourceIds && new Set(m.selectedSourceIds);

  function match<T extends { id: string }>(rows: T[], global: Map<string, T>, seen: Set<string>) {
    requireInput(Array.isArray(rows), "invalid_draft_rows");
    for (const row of rows) {
      requireInput(
        isObject(row) && text(row.id) && global.has(row.id) && !seen.has(row.id) && equal(row, global.get(row.id)),
        "invalid_draft_rows",
      );
      seen.add(row.id);
    }
  }

  for (const source of sources.values()) {
    const { id, nativeKey, revision, edition, date, publication, digest: sourceDigest } = source;
    const record = bySource.get(id);
    const records = record && visible(record.access, scope) ? [{ id: record.id, revision }] : [];
    const entry = coverage.get(id);
    requireInput(
      entry &&
        entry.nativeKey === nativeKey &&
        entry.revision === revision &&
        entry.sourceDigest === sourceDigest &&
        equal(entry.records, records) &&
        words(entry.batches),
      "extract_coverage",
    );
    if (!permitted.has(id) || (selected && !selected.has(id))) {
      requireInput(
        entry.status === "rejected" && text(entry.reason) && equal(entry.fields, []) && entry.batches.length === 0,
        "extract_coverage",
      );
      continue;
    }
    const partsByField = new Map<string, Part[]>();
    let hasProposals = false;
    for (const batchId of entry.batches) {
      const read = receipts.get(batchId);
      requireInput(Array.isArray(read?.parts) && read.parts.length, "incomplete_extract_receipt");
      const parts = read.parts as Part[];
      let batchBytes = 0;
      for (const part of parts) {
        requireInput(
          isObject(part) &&
            text(part.field) &&
            fieldInScope(source, part.field, scope) &&
            integer(part.start) &&
            integer(part.end) &&
            digest(part.sha256),
          "invalid_extract_part",
        );
        const { id: partId, ...location } = part;
        const bytes = quote(source, part.field, part.start, part.end);
        requireInput(
          sha256(bytes) === part.sha256 &&
            partId === contentDigest([sourceDigest, location]) &&
            part.end - part.start <= m.limits.maxPartBytes,
          "invalid_extract_part",
        );
        batchBytes += part.end - part.start;
        const fieldParts = partsByField.get(part.field) ?? [];
        fieldParts.push(part);
        partsByField.set(part.field, fieldParts);
      }
      requireInput(
        batchBytes <= m.limits.maxBatchBytes && batchId === contentDigest([id, revision, parts.map((part) => part.id)]),
        "invalid_extract_batch",
      );
      const provider = read?.provider;
      requireInput(
        read?.sourceId === id &&
          read.revision === revision &&
          read.covered === true &&
          read.status === "complete" &&
          read.reason === "" &&
          isObject(provider) &&
          isObject(provider.receipt) &&
          provider.receipt.mode === "replay" &&
          provider.receipt.task === "extract" &&
          digest(provider.receipt.requestDigest) &&
          (provider.stopReason === "end_turn" || provider.stopReason === "stop_sequence"),
        "incomplete_extract_receipt",
      );
      const raw = loaded.get("draft/" + batchId + ".json");
      requireInput(raw, "missing_draft");
      const fragment = json<Fragment>(raw, "invalid_draft");
      requireInput(
        fragment.batchId === batchId &&
          fragment.status === "proposal" &&
          equal(fragment.parts, parts) &&
          equal(fragment.source, {
            id,
            nativeKey,
            revision,
            digest: sourceDigest,
            edition,
            date,
            publication,
            locator: locator(source),
            records,
          }) &&
          typeof fragment.emptyReason === "string",
        "invalid_draft",
      );
      match(fragment.claims, claims, consumed.claims);
      match(fragment.openQuestions, questions, consumed.questions);
      match(fragment.evidence, evidence, consumed.evidence);
      fragments.set(batchId, fragment);
      const localEvidence = index(fragment.evidence, (row) => row.id, "duplicate_extract_evidence");
      for (const span of fragment.evidence) {
        const { id: spanId, ...origin } = span;
        requireInput(
          span.sourceId === id &&
            span.sourceDigest === sourceDigest &&
            spanId === contentDigest(origin) &&
            parts.some((part) => part.field === span.field && part.start <= span.start && part.end >= span.end),
          "invalid_span",
        );
        quote(source, span.field, span.start, span.end);
      }
      const expectedAccess =
        source.access === "restricted" || parts.some((part) => source.fields[part.field].access === "restricted")
          ? "restricted"
          : "public";
      for (const row of [...fragment.claims, ...fragment.openQuestions]) {
        const producer = meta(row);
        requireInput(
          row.access === expectedAccess &&
            row.publication === "draft" &&
            row.revision === revision &&
            row.nativeKey === row.id &&
            producer.batchId === batchId &&
            producer.sourceId === id &&
            producer.sourceDigest === sourceDigest &&
            producer.edition === edition &&
            row.evidenceIds.length &&
            row.evidenceIds.every((spanId) => localEvidence.has(spanId)),
          "invalid_draft_origin",
        );
      }
      for (const claim of fragment.claims) {
        const details = meta(claim);
        const span = localEvidence.get(String(details.primaryEvidenceId));
        const date = claim.date.status === "known" ? latestDay(claim.date.value)! : "";
        requireInput(
          span &&
            claim.evidenceIds.includes(span.id) &&
            claim.id ===
              contentDigest([
                "claim",
                id,
                revision,
                details.kind,
                details.role,
                details.status,
                claim.date,
                span.id,
                details.details,
              ]) &&
            quote(source, span.field, span.start, span.end) === claim.text &&
            ["claim", "metric", "entity", "relation"].includes(String(details.kind)) &&
            text(details.role) &&
            text(details.status) &&
            isObject(details.details) &&
            Array.isArray(details.asOfEvidenceIds) &&
            (date
              ? details.asOfEvidenceIds.length > 0 &&
                date <= scope.asOf &&
                (scope.cutoff.kind !== "history" || date <= scope.cutoff.through)
              : details.asOfEvidenceIds.length === 0) &&
            details.asOfEvidenceIds.every((spanId) => typeof spanId === "string" && claim.evidenceIds.includes(spanId)),
          "invalid_claim",
        );
      }
      for (const question of fragment.openQuestions) {
        const q = meta(question);
        const targets = q.targetClaimIds ?? [];
        requireInput(
          question.status === "open" &&
            text(question.prompt) &&
            text(q.missing) &&
            text(q.priorityReason) &&
            equal(question.date, source.date) &&
            equal(question.qualifiers, [q.missing]) &&
            words(q.candidateSourceIds) &&
            words(targets) &&
            (targets.length === 0 || q.missing === "denominator") &&
            targets.every((target) =>
              fragment.claims.some(
                (claim) =>
                  claim.id === target &&
                  meta(claim).kind === "metric" &&
                  isObject(meta(claim).details) &&
                  (meta(claim).details as Record<string, unknown>).denominator === "unknown",
              ),
            ) &&
            q.candidateSourceIds.every(
              (candidate) => candidate !== id && permitted.has(candidate) && (!selected || selected.has(candidate)),
            ),
          "invalid_question",
        );
        const candidateLocators = [...q.candidateSourceIds].sort().map((candidate) => {
          const original = permitted.get(candidate)!;
          return {
            sourceId: original.id,
            sourceDigest: original.digest,
            nativeKey: original.nativeKey,
            locator: locator(original),
          };
        });
        requireInput(
          equal(q.candidateLocators, candidateLocators) &&
            equal(q.candidateLinks, [...new Set(candidateLocators.flatMap(({ locator }) => locator.urls))].sort()),
          "invalid_question_candidates",
        );
        const key = [
          "question",
          id,
          revision,
          q.missing,
          question.prompt.trim().normalize("NFC").replace(/\s+/gu, " "),
          question.evidenceIds,
        ];
        if (targets.length) key.push([...targets].sort());
        requireInput(question.id === contentDigest(key), "question_identity");
      }
      const targets = new Set(
        fragment.openQuestions.flatMap((question) => (meta(question).targetClaimIds ?? []) as string[]),
      );
      requireInput(
        fragment.claims.every((claim) => {
          const proposal = meta(claim);
          return (
            proposal.kind !== "metric" ||
            (isObject(proposal.details) &&
              text(proposal.details.denominator) &&
              (proposal.details.denominator !== "unknown" || targets.has(claim.id)))
          );
        }),
        "missing_denominator_question",
      );
      hasProposals ||= fragment.claims.length > 0 || fragment.openQuestions.length > 0;
    }
    const fieldProof = Object.keys(source.fields)
      .sort()
      .filter((field) => fieldInScope(source, field, scope))
      .map((field) => {
        const text = source.fields[field].text;
        const bytes = Buffer.byteLength(text);
        let confirmedBytes = 0;
        const spans = partsByField.get(field) ?? [];
        for (const span of spans.sort((a, b) => a.start - b.start)) {
          requireInput(span.start === confirmedBytes, "incomplete_extract_coverage");
          confirmedBytes = span.end;
        }
        requireInput(confirmedBytes === bytes, "incomplete_extract_coverage");
        return { field, bytes, confirmedBytes, sha256: sha256(text), verified: true };
      });
    requireInput(
      Array.isArray(entry.fields) &&
        equal(
          [...entry.fields].sort((a, b) => compare(String(a?.field), String(b?.field))),
          fieldProof,
        ),
      "incomplete_extract_coverage",
    );
    requireInput(
      entry.status === (hasProposals ? "complete" : "empty") && typeof entry.reason === "string",
      "extract_coverage",
    );
  }
  requireInput(
    coverage.size === sources.size &&
      fragments.size === receipts.size &&
      fragments.size + files.length === inventory.size &&
      consumed.claims.size === claims.size &&
      consumed.questions.size === questions.size &&
      consumed.evidence.size === evidence.size &&
      equal(m.counts, {
        sources: sources.size,
        batches: fragments.size,
        claims: claims.size,
        evidence: evidence.size,
        openQuestions: questions.size,
      }),
    "extract_count_mismatch",
  );
  const top = (await readdir(checkedPath(root, "directory"))).sort();
  const draftNames = (await readdir(checkedPath(join(root, "draft"), "directory"))).sort();
  requireInput(
    equal(top, [...files, "manifest.json", "draft"].sort()) &&
      equal(
        draftNames,
        [...fragments.keys()].sort().map((id) => id + ".json"),
      ),
    "extract_inventory",
  );

  return { claims, questions, evidence, fragments };
}

export async function loadInput(request: ResolveRequest, base: string) {
  const { scope, approval, extract } = request;
  const identity: ArtifactIdentity = {
    version: 1,
    schema: "ake-contracts/v1",
    stage: "resolve",
    implementationVersion: "1.0.0",
    scope,
    kbId: scope.kbId,
    inputRevision: scope.inputRevision,
    profileDigest: approval.schema.sha256,
    schemaDigest,
    parents: [{ stage: "extract", contentDigest: extract.contentDigest }],
  };
  try {
    const archive = await approved(request, base, identity);
    const data = await handoff(request, base, archive, identity);
    requireInput(
      [...archive.lookups.keys()].every((id) => data.questions.has(id)),
      "unknown_lookup_question",
    );
    return { identity, ...archive, ...data };
  } catch (error) {
    if (error instanceof ResolveError) throw error;
    throw new ResolveError("invalid_input");
  }
}

export type Inputs = Awaited<ReturnType<typeof loadInput>>;
