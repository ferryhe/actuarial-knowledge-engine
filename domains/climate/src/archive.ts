import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const namespace = "io.github.ferryhe.climate";
const outputs = ["records.jsonl", "sources.jsonl", "event-groups.jsonl", "links.jsonl"] as const;
type Output = (typeof outputs)[number];

export type ArchiveInput = {
  archiveDirectory: string;
  catalogPath: string;
  catalogSha256: string;
  reconciliationSha256: string;
  inputRevision: string;
};

type Catalog = { version: number; editions: { issue: string; month: string }[]; files: { dates: string } };
type Reconciliation = {
  version: number;
  kbId: string;
  inputRevision: string;
  contentDigest: string;
  counts: {
    editions: number;
    eventGroups: number;
    eventVersions: number;
    updates: number;
    summaries: number;
    sourceProfiles: number;
  };
  inputs: Record<string, { sha256: string }>;
  outputs: Record<Output, string>;
};
type Group = { groupIndex: number; recordIds: string[]; latestRecordId: string };
type Entry = {
  issue: string;
  ref: string;
  kind: string;
  title: string;
  text: string;
  dateLabel: string;
  date?: string;
  endDate?: string;
  category: string;
  source: string;
  country: string;
  page: number;
  endPage: number;
};
type Evidence = {
  archiveKey: string;
  source: string;
  country: string;
  page: number;
  endPage: number;
  urls: string[];
  input: { path: string; sha256: string; pointer: string };
};
type ArchiveRecord = {
  nativeKey: string;
  id: string;
  revision: string;
  kbId: string;
  sourceIds: string[];
  access: string;
  publication: string;
  extensions: Record<
    string,
    { entry: Entry; editionMonth: string; eventPeriod: { start: string | null; end: string | null } | null }
  >;
};
type ArchiveSource = {
  nativeKey: string;
  id: string;
  revision: string;
  kbId: string;
  edition: string;
  inputRevision: string;
  access: string;
  publication: string;
  extensions: Record<string, Evidence>;
};

export const digest = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const isDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function isDay(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}

export class CalendarError extends Error {
  readonly exitCode: 2 | 3;

  constructor(message: string, exitCode: 2 | 3) {
    super(message);
    this.exitCode = exitCode;
  }
}

function requireArchive(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CalendarError(message, 3);
}

async function verifiedFile(path: string, label: string, expected: string): Promise<string> {
  const bytes = await readFile(path).catch(() => {
    throw new CalendarError(label + ": unavailable", 3);
  });
  requireArchive(digest(bytes) === expected, label + ": does not match approved digest");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new CalendarError(label + ": invalid UTF-8", 3);
  }
}

function parseObject<T>(text: string, label: string): T {
  let result;
  try {
    result = JSON.parse(text);
  } catch {
    throw new CalendarError(label + ": invalid JSON", 3);
  }
  requireArchive(result && typeof result === "object" && !Array.isArray(result), label + ": expected an object");
  return result;
}

function lines<T>(text: string, label: string): T[] {
  return text === ""
    ? []
    : text
        .trimEnd()
        .split("\n")
        .map((line) => parseObject<T>(line, label));
}

export async function readArchive(request: ArchiveInput, base: string) {
  const directory = resolve(base, request.archiveDirectory);
  const [catalogText, reconciliationText] = await Promise.all([
    verifiedFile(resolve(base, request.catalogPath), "catalog.json", request.catalogSha256),
    verifiedFile(join(directory, "reconciliation.json"), "reconciliation.json", request.reconciliationSha256),
  ]);
  const catalog = parseObject<Catalog>(catalogText, "catalog.json");
  const reconciliation = parseObject<Reconciliation>(reconciliationText, "reconciliation.json");
  const { counts, inputs } = reconciliation;
  requireArchive(
    catalog?.version === 2 && Array.isArray(catalog.editions),
    "catalog.json: expected version 2 editions",
  );
  requireArchive(
    reconciliation?.version === 1 &&
      reconciliation.kbId === "climate" &&
      reconciliation.inputRevision === request.inputRevision &&
      isDigest(reconciliation.contentDigest) &&
      inputs?.["catalog.json"]?.sha256 === request.catalogSha256,
    "reconciliation.json: input identity mismatch",
  );

  const editions = new Map(
    catalog.editions.map((edition, index) => {
      const { issue, month } = edition ?? {};
      requireArchive(
        typeof issue === "string" &&
          /^[a-z0-9][a-z0-9-]*$/.test(issue) &&
          typeof month === "string" &&
          /^\d{4}-(?:0[1-9]|1[0-2])$/.test(month),
        "catalog.json: invalid edition",
      );
      return [issue, { index, month }];
    }),
  );
  requireArchive(
    editions.size === catalog.editions.length && editions.size === counts?.editions,
    "catalog.json: edition count or uniqueness mismatch",
  );
  requireArchive(/^dates-[a-f0-9]{12,64}\.bin$/.test(catalog.files?.dates), "catalog.json: invalid dates chunk");
  const datesPath = "archive/" + catalog.files.dates;
  const datesSha = inputs[datesPath]?.sha256;
  requireArchive(isDigest(datesSha), "reconciliation.json: dates input digest missing");

  const [recordsText, sourcesText, groupsText] = await Promise.all(
    outputs.map((file) => {
      const expected = reconciliation.outputs?.[file];
      requireArchive(isDigest(expected), "reconciliation.json: output digest missing for " + file);
      return verifiedFile(join(directory, file), file, expected);
    }),
  );
  const records = lines<ArchiveRecord>(recordsText, "records.jsonl");
  const sources = lines<ArchiveSource>(sourcesText, "sources.jsonl");
  const groups = lines<Group>(groupsText, "event-groups.jsonl");
  requireArchive(
    records.length === counts.updates + counts.eventVersions + counts.summaries &&
      sources.length === records.length + counts.sourceProfiles &&
      groups.length === counts.eventGroups,
    "reconciliation.json: handoff counts mismatch",
  );
  const byRecordId = new Map(records.map((record) => [record.id, record]));
  const bySourceId = new Map(sources.map((source) => [source.id, source]));
  requireArchive(
    byRecordId.size === records.length &&
      bySourceId.size === sources.length &&
      new Set(records.map((record) => record.nativeKey)).size === records.length,
    "archive: duplicate record or source",
  );
  const used = new Set<string>();
  const history = groups.map((group, groupIndex) => {
    requireArchive(
      group.groupIndex === groupIndex &&
        Array.isArray(group.recordIds) &&
        group.recordIds.length > 0 &&
        group.latestRecordId === group.recordIds.at(-1),
      "event-groups.jsonl: invalid group or latest record",
    );
    return group.recordIds.map((recordId, versionIndex) => {
      const record = byRecordId.get(recordId);
      requireArchive(
        isDigest(recordId) && record && !used.has(recordId),
        "event-groups.jsonl: missing or repeated record",
      );
      const meta = record.extensions?.[namespace];
      const entry = meta?.entry;
      const edition = entry && editions.get(entry.issue);
      requireArchive(
        entry?.kind === "events" &&
          edition &&
          meta.editionMonth === edition.month &&
          record.nativeKey === entry.issue + "/" + entry.ref &&
          record.kbId === "climate" &&
          record.access === "public" &&
          record.publication === "published" &&
          meta.eventPeriod?.start === (entry.date ?? null) &&
          meta.eventPeriod?.end === (entry.endDate ?? null) &&
          Array.isArray(record.sourceIds) &&
          record.sourceIds.length === 1 &&
          (entry.date === undefined || isDay(entry.date)) &&
          (entry.endDate === undefined || isDay(entry.endDate)) &&
          (!entry.date || !entry.endDate || entry.date <= entry.endDate) &&
          [entry.title, entry.text, entry.dateLabel, entry.category, entry.source, entry.country].every(
            (value) => typeof value === "string",
          ),
        "records.jsonl: invalid event record mapping",
      );
      const source = bySourceId.get(record.sourceIds[0]);
      const evidence = source?.extensions?.[namespace];
      requireArchive(
        source &&
          evidence &&
          source.edition === entry.issue &&
          source.revision === record.revision &&
          source.inputRevision === request.inputRevision &&
          source.nativeKey === "extract/" + record.nativeKey &&
          source.kbId === "climate" &&
          source.access === "public" &&
          source.publication === "published" &&
          evidence.archiveKey === record.nativeKey &&
          evidence.source === entry.source &&
          evidence.country === entry.country &&
          evidence.page === entry.page &&
          evidence.endPage === entry.endPage &&
          Array.isArray(evidence.urls) &&
          evidence.input?.path === datesPath &&
          evidence.input.sha256 === datesSha &&
          evidence.input.pointer === "/" + groupIndex + "/" + versionIndex,
        "sources.jsonl: invalid event source mapping",
      );
      used.add(recordId);
      return {
        entry,
        evidence,
        sourceId: source.id,
        nativeKey: record.nativeKey,
        recordId,
        editionIndex: edition.index,
      };
    });
  });
  requireArchive(
    used.size === counts.eventVersions &&
      records
        .filter((record) => record.extensions?.[namespace]?.entry?.kind === "events")
        .every((record) => used.has(record.id)),
    "event-groups.jsonl: event coverage mismatch",
  );
  return { editions, history, contentDigest: reconciliation.contentDigest, outputDigests: reconciliation.outputs };
}
