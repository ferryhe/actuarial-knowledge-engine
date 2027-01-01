import { lstat, readFile } from "node:fs/promises";
import { join, parse, resolve, sep } from "node:path";
import {
  canonical,
  contentDigest,
  parseRequest,
  recordId,
  schemaDigest,
  scopeDigest,
  sha256,
} from "../../../contracts/v1/src/index.ts";
import type { EvidenceSpan, Record as ArchiveRecord, Scope, Source } from "../../../contracts/v1/src/index.ts";

export class VerifyError extends Error {
  readonly code: string;
  readonly exitCode: 2 | 3;
  constructor(code: string, exitCode: 2 | 3 = 3) {
    super(code);
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function requireCheck(check: unknown, code: string, exitCode: 2 | 3 = 3): asserts check {
  if (!check) throw new VerifyError(code, exitCode);
}

export const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const word = (value: unknown): value is string =>
  typeof value === "string" && !!value.trim() && value.isWellFormed();
export const digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
export const equal = (left: unknown, right: unknown) => canonical(left) === canonical(right);
export const integer = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const localPath = (value: unknown): value is string =>
  word(value) && !value.includes("\0") && !/^(?:[a-z][a-z0-9+.-]*:(?![/\\])|[a-z]{2,}:|[/\\]{2})/iu.test(value);

export type Pin = { path: string; sha256: string };
export type RegistryApproval = { records: Pin; sources: Pin; reconciliation: Pin };
export type Location = Pick<EvidenceSpan, "sourceId" | "field" | "start" | "end">;
export type Citation = EvidenceSpan & {
  quote: string;
  edition: string;
  revision: string;
  locator: ReturnType<typeof locate>;
};

export function checkedScope(scope: Scope, trustedScope: Scope) {
  try {
    parseRequest(
      Buffer.from(
        canonical({
          version: 1,
          schema: "ake-contracts/v1",
          artifactRoot: "verify",
          trustedScope,
          expected: {
            version: 1,
            schema: "ake-contracts/v1",
            stage: "verify",
            implementationVersion: "1.0.0",
            scope,
            kbId: scope.kbId,
            inputRevision: scope.inputRevision,
            profileDigest: schemaDigest,
            schemaDigest,
            parents: [],
          },
        }),
      ),
    );
    requireCheck(
      scope.kbId === "climate" && scope.outbound.length === 0 && scope.tools.includes("read-evidence"),
      "scope",
    );
  } catch {
    throw new VerifyError("scope", 2);
  }
}

export async function pinned(path: string, expected?: string, length?: number) {
  requireCheck(localPath(path) && (expected === undefined || digest(expected)), "input_path", 2);
  try {
    const full = resolve(path);
    const { root } = parse(full);
    const parts = full.slice(root.length).split(sep).filter(Boolean);
    let candidate = root;
    for (const [i, part] of parts.entries()) {
      candidate = join(candidate, part);
      const kind = await lstat(candidate);
      requireCheck(i === parts.length - 1 ? kind.isFile() : kind.isDirectory(), "input_path");
    }
    const bytes = await readFile(full);
    requireCheck(
      (expected === undefined || expected === sha256(bytes)) && (length === undefined || length === bytes.length),
      "input_digest",
    );
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    if (error instanceof VerifyError) throw error;
    throw new VerifyError("input_unavailable");
  }
}

export async function readPin(base: string, pin: Pin) {
  requireCheck(object(pin) && localPath(pin.path) && digest(pin.sha256), "input_pin", 2);
  return pinned(resolve(base, pin.path), pin.sha256);
}

export function json<T>(raw: string): T {
  try {
    const value: unknown = JSON.parse(raw);
    requireCheck(object(value) && raw === canonical(value), "input_encoding");
    return value as T;
  } catch {
    throw new VerifyError("input_encoding");
  }
}

export function lines<T>(raw: string): T[] {
  if (!raw) return [];
  requireCheck(raw.endsWith("\n"), "input_encoding");
  return raw
    .slice(0, -1)
    .split("\n")
    .map((row) => json<T>(row + "\n"));
}

export function unique<T>(rows: T[], key: (row: T) => string) {
  const map = new Map(rows.map((row) => [key(row), row]));
  requireCheck(map.size === rows.length, "duplicate_input_id");
  return map;
}

export function lastDay(value: string): string {
  if (/^(?!0000)\d{4}$/.test(value)) return value + "-12-31";
  if (/^(?!0000)\d{4}-\d{2}$/.test(value)) {
    return ["31", "30", "29", "28"].map((day) => lastDay(value + "-" + day)).find(Boolean) ?? "";
  }
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return "";
  const time = Date.parse(value + "T00:00:00Z");
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? value : "";
}

export function visible(access: string, scope: Scope) {
  return scope.visibility.some((grant) => grant === access);
}

export function permitted(source: Source, scope: Scope) {
  const day = source.date.status === "known" && lastDay(source.date.value);
  return (
    day &&
    day <= scope.asOf &&
    (scope.cutoff.kind === "history" ? day <= scope.cutoff.through : source.edition === scope.cutoff.ref) &&
    visible(source.access, scope)
  );
}

function locate(source: Source) {
  const data = source.extensions?.["io.github.ferryhe.climate"];
  if (!data) return { urls: [] as string[] };
  const { archiveKey, country, source: publisher, page, endPage, input, urls } = data;
  return {
    archiveKey: archiveKey ?? null,
    country: country ?? null,
    publisher: publisher ?? null,
    page: page ?? null,
    endPage: endPage ?? null,
    input: input ?? null,
    urls: Array.isArray(urls)
      ? urls.filter((url): url is string => {
          if (typeof url !== "string" || !/^https?:\/\//iu.test(url)) return false;
          try {
            return new URL(url).hostname.length > 0;
          } catch {
            return false;
          }
        })
      : [],
  };
}

export async function registry(approval: RegistryApproval, scope: Scope, base: string) {
  requireCheck(object(approval), "registry_approval", 2);
  const [recordText, sourceText, recText] = await Promise.all([
    readPin(base, approval.records),
    readPin(base, approval.sources),
    readPin(base, approval.reconciliation),
  ]);
  const { contentDigest: reconciliationDigest, ...reconciliation } = json<{
    version: number;
    kbId: string;
    inputRevision: string;
    contentDigest: string;
    outputs: Record<string, string>;
    inputs: Record<string, { sha256: string }>;
  }>(recText);
  requireCheck(
    reconciliation.version === 1 &&
      reconciliation.kbId === scope.kbId &&
      reconciliation.inputRevision === scope.inputRevision &&
      reconciliationDigest === contentDigest(reconciliation) &&
      reconciliation.inputs?.["catalog.json"]?.sha256 === scope.inputRoot &&
      reconciliation.outputs?.["records.jsonl"] === approval.records.sha256 &&
      reconciliation.outputs?.["sources.jsonl"] === approval.sources.sha256,
    "registry_binding",
  );
  const sources = unique(lines<Source>(sourceText), (row) => row.id);
  const records = unique(lines<ArchiveRecord>(recordText), (row) => row.id);
  for (const source of sources.values()) {
    const { digest: supplied, ...body } = source;
    requireCheck(
      digest(source.id) &&
        source.kbId === scope.kbId &&
        source.inputRevision === scope.inputRevision &&
        word(source.nativeKey) &&
        word(source.revision) &&
        word(source.edition) &&
        object(source.date) &&
        object(source.fields) &&
        Object.values(source.fields).every(
          (field) => object(field) && typeof field.text === "string" && field.text.isWellFormed(),
        ) &&
        supplied === contentDigest(body),
      "registry_source",
    );
  }
  const bySource = new Map<string, ArchiveRecord[]>();
  for (const record of records.values()) {
    requireCheck(
      record.kbId === scope.kbId &&
        word(record.nativeKey) &&
        word(record.revision) &&
        object(record.date) &&
        record.id === recordId(record.kbId, record.nativeKey, record.revision) &&
        Array.isArray(record.sourceIds) &&
        record.sourceIds.every((id) => sources.has(id)),
      "registry_record",
    );
    for (const id of record.sourceIds) {
      const previous = bySource.get(id) ?? [];
      previous.push(record);
      bySource.set(id, previous);
    }
  }
  return { sources, records, bySource };
}

export function evidence(scope: Scope, source: Source | undefined, location: Location) {
  requireCheck(
    source &&
      source.id === location.sourceId &&
      permitted(source, scope) &&
      word(location.field) &&
      Object.hasOwn(source.fields, location.field) &&
      visible(source.fields[location.field].access, scope),
    "evidence_scope",
  );
  const { field, start, end } = location;
  const bytes = Buffer.from(source.fields[field].text);
  requireCheck(
    integer(start) &&
      integer(end) &&
      start < end &&
      end <= bytes.length &&
      (bytes[start] & 0xc0) !== 0x80 &&
      (bytes[end] & 0xc0) !== 0x80,
    "evidence_offsets",
  );
  const span = {
    kbId: scope.kbId,
    scopeDigest: scopeDigest(scope),
    sourceId: source.id,
    sourceDigest: source.digest,
    field,
    start,
    end,
  };
  const citation: Citation = {
    ...span,
    id: contentDigest(span),
    quote: bytes.subarray(start, end).toString("utf8"),
    edition: source.edition,
    revision: source.revision,
    locator: locate(source),
  };
  const { quote: _quote, edition: _edition, revision: _revision, locator: _locator, ...providerSpan } = citation;
  return { citation, block: { source, span: providerSpan } };
}
export type ObservedEvidence = ReturnType<typeof evidence>;
