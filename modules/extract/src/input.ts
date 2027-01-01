import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  canonical,
  contentDigest,
  parseRequest,
  recordId,
  schemaDigest,
  sha256,
} from "../../../contracts/v1/src/index.ts";
import type {
  Access,
  ArtifactIdentity,
  Record as InputRecord,
  Scope,
  Source,
} from "../../../contracts/v1/src/index.ts";
import type { InvokeRequest, Metering, ReplayOptions } from "../../../providers/claude/src/index.ts";

type FilePin = { path: string; sha256: string };
export interface ExtractRequest {
  version: 1;
  schema: FilePin;
  records: FilePin;
  sources: FilePin;
  reconciliation: FilePin;
  scope: Scope;
  trustedScope: Scope;
  sourceIds?: string[];
  limits: { maxPartBytes: number; maxBatchBytes: number };
  provider: { model: string; budget: InvokeRequest["budget"]; metering: Metering; replay: FilePin };
}

export class ExtractError extends Error {
  constructor(code: string, exitCode: 2 | 3) {
    super(code);
    this.code = code;
    this.exitCode = exitCode;
  }
  readonly code: string;
  readonly exitCode: 2 | 3;
}

export const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const text = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.isWellFormed();
export const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const digest = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$(?![\s\S])/u.test(value);
const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value);
const isAccess = (value: unknown): value is Access =>
  value === "public" || value === "restricted" || value === "private";
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function lastDay(date: string): string | undefined {
  if (/^[0-9]{4}$/u.test(date)) return lastDay(date + "-12-31");
  if (/^[0-9]{4}-[0-9]{2}$/u.test(date)) {
    return ["31", "30", "29", "28"].map((day) => lastDay(date + "-" + day)).find(Boolean);
  }
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(date) || date.startsWith("0000")) return;
  const parsed = new Date(date + "T00:00:00Z");
  if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date) return date;
}

function validDate(value: unknown): value is Source["date"] {
  if (!object(value) || !["source", "observed", "published", "effective"].includes(String(value.role))) return false;
  if (value.status === "unknown") return Object.keys(value).length === 2;
  return (
    value.status === "known" &&
    typeof value.value === "string" &&
    Object.keys(value).length === 4 &&
    ({ year: 4, month: 7, day: 10 } as Record<string, number>)[String(value.precision)] === value.value.length &&
    Boolean(lastDay(value.value))
  );
}

function pin(value: unknown): value is FilePin {
  return object(value) && text(value.path) && !value.path.includes("\0") && digest(value.sha256);
}

export function checkRequest(request: unknown): asserts request is ExtractRequest {
  if (
    !object(request) ||
    request.version !== 1 ||
    ![request.schema, request.records, request.sources, request.reconciliation].every(pin) ||
    !object(request.provider) ||
    !text(request.provider.model) ||
    !object(request.provider.budget) ||
    !object(request.provider.metering) ||
    !pin(request.provider.replay) ||
    !object(request.scope) ||
    !object(request.trustedScope) ||
    !object(request.limits) ||
    !count(request.limits.maxPartBytes) ||
    !count(request.limits.maxBatchBytes) ||
    request.limits.maxPartBytes < 4 ||
    request.limits.maxBatchBytes < request.limits.maxPartBytes ||
    (request.sourceIds !== undefined &&
      (!Array.isArray(request.sourceIds) ||
        !request.sourceIds.every(identifier) ||
        new Set(request.sourceIds).size !== request.sourceIds.length))
  )
    throw new ExtractError("invalid_request", 2);
  const budget = request.provider.budget;
  const metering = request.provider.metering;
  if (
    !["timeoutMs", "maxOutputTokens", "maxTotalTokens", "maxCostNanoUsd"].every((key) => count(budget[key])) ||
    !budget.timeoutMs ||
    !budget.maxOutputTokens ||
    !count(metering.inputTokenCeiling) ||
    !metering.inputTokenCeiling ||
    !object(metering.nanoUsdPerToken) ||
    !["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h"].every((key) =>
      count((metering.nanoUsdPerToken as Record<string, unknown>)[key]),
    )
  )
    throw new ExtractError("invalid_request", 2);
}

async function checkedFile(input: FilePin, base: string, code: string): Promise<string> {
  const bytes = await readFile(resolve(base, input.path)).catch(() => {
    throw new ExtractError(code, 3);
  });
  if (sha256(bytes) !== input.sha256) throw new ExtractError(code, 3);
  try {
    return decoder.decode(bytes);
  } catch {
    throw new ExtractError(code, 3);
  }
}

function json(raw: string, code: string): unknown {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (canonical(parsed) === raw) return parsed;
  } catch {
    /* Only report the inventory or configuration name. */
  }
  throw new ExtractError(code, 3);
}

function inventory<T extends InputRecord | Source>(
  raw: string,
  code: string,
  kbId: string,
  predicate: (row: Record<string, unknown>) => boolean,
): T[] {
  if (raw && !raw.endsWith("\n")) throw new ExtractError(code, 3);
  const ids = new Set<string>();
  const keys = new Set<string>();
  return raw
    .split("\n")
    .slice(0, -1)
    .map((line) => {
      const row = json(line + "\n", code);
      if (
        !object(row) ||
        row.kbId !== kbId ||
        !identifier(row.id) ||
        !text(row.nativeKey) ||
        !text(row.revision) ||
        !validDate(row.date) ||
        !isAccess(row.access) ||
        !Array.isArray(row.qualifiers) ||
        !row.qualifiers.every(text) ||
        !["published", "draft", "withdrawn", "unknown"].includes(String(row.publication)) ||
        !predicate(row)
      ) {
        throw new ExtractError(code, 3);
      }
      const key = row.nativeKey + "\0" + row.revision;
      if (ids.has(row.id) || keys.has(key)) throw new ExtractError(code, 3);
      ids.add(row.id);
      keys.add(key);
      return row as T;
    });
}

export async function readInput(request: ExtractRequest, base: string) {
  const { scope, trustedScope } = request;
  const identity: ArtifactIdentity = {
    version: 1,
    schema: "ake-contracts/v1",
    stage: "extract",
    implementationVersion: "1.0.0",
    kbId: scope.kbId,
    inputRevision: scope.inputRevision,
    schemaDigest,
    profileDigest: request.schema.sha256,
    scope,
    parents: [],
  };
  try {
    parseRequest(
      Buffer.from(
        canonical({
          version: 1,
          schema: "ake-contracts/v1",
          artifactRoot: "extract",
          expected: identity,
          trustedScope,
        }),
      ),
    );
  } catch {
    throw new ExtractError("invalid_scope", 3);
  }
  if (scope.outbound.length || trustedScope.outbound.length || !scope.tools.includes("read-evidence")) {
    throw new ExtractError("invalid_scope", 3);
  }
  const [schema, recordsText, sourcesText, reconciledText, replayText] = await Promise.all([
    checkedFile(request.schema, base, "schema_digest"),
    checkedFile(request.records, base, "records_digest"),
    checkedFile(request.sources, base, "sources_digest"),
    checkedFile(request.reconciliation, base, "reconciliation_digest"),
    checkedFile(request.provider.replay, base, "replay_digest"),
  ]);
  if (!schema.trim() || schema.startsWith("\uFEFF")) throw new ExtractError("invalid_schema", 3);
  const reconciled = json(reconciledText, "invalid_reconciliation");
  if (!object(reconciled)) throw new ExtractError("invalid_reconciliation", 3);
  const { contentDigest: reconciledDigest, ...reconcileBody } = reconciled;
  if (
    reconciled.version !== 1 ||
    reconciled.kbId !== scope.kbId ||
    reconciled.inputRevision !== scope.inputRevision ||
    reconciledDigest !== contentDigest(reconcileBody) ||
    !object(reconciled.inputs) ||
    !object(reconciled.inputs["catalog.json"]) ||
    reconciled.inputs["catalog.json"].sha256 !== scope.inputRoot ||
    !object(reconciled.outputs) ||
    reconciled.outputs["records.jsonl"] !== request.records.sha256 ||
    reconciled.outputs["sources.jsonl"] !== request.sources.sha256
  )
    throw new ExtractError("invalid_reconciliation", 3);

  const records = inventory<InputRecord>(
    recordsText,
    "invalid_records",
    scope.kbId,
    (row) =>
      row.id === recordId(String(row.kbId), String(row.nativeKey), String(row.revision)) &&
      Array.isArray(row.sourceIds) &&
      row.sourceIds.every(identifier) &&
      new Set(row.sourceIds).size === row.sourceIds.length,
  );
  const sources = inventory<Source>(sourcesText, "invalid_sources", scope.kbId, (row) => {
    const { digest: rowDigest, ...original } = row;
    return (
      row.id === recordId(scope.kbId, String(row.nativeKey), String(row.revision)) &&
      text(row.edition) &&
      row.inputRevision === scope.inputRevision &&
      rowDigest === contentDigest(original) &&
      object(row.fields) &&
      Object.entries(row.fields).every(
        ([field, value]) =>
          /^[A-Za-z][A-Za-z0-9_]*$/u.test(field) &&
          object(value) &&
          Object.keys(value).length === 2 &&
          typeof value.text === "string" &&
          isAccess(value.access),
      )
    );
  });
  const counts = reconciled.counts;
  if (
    !object(counts) ||
    !count(counts.updates) ||
    !count(counts.eventVersions) ||
    !count(counts.summaries) ||
    !count(counts.sourceProfiles) ||
    counts.updates + counts.eventVersions + counts.summaries !== records.length ||
    records.length + counts.sourceProfiles !== sources.length
  )
    throw new ExtractError("inventory_count_mismatch", 3);
  const sourcesById = new Map(sources.map((source) => [source.id, source]));
  if (request.sourceIds?.some((id) => !sourcesById.has(id))) throw new ExtractError("unknown_source_selection", 3);
  const bySource = new Map<string, InputRecord[]>();
  for (const record of records) {
    if (record.sourceIds.length !== 1) throw new ExtractError("record_source_identity", 3);
    const id = record.sourceIds[0];
    const source = sourcesById.get(id);
    if (!source) throw new ExtractError("unknown_record_source", 3);
    if (source.nativeKey !== "extract/" + record.nativeKey || source.revision !== record.revision || bySource.has(id)) {
      throw new ExtractError("record_source_identity", 3);
    }
    bySource.set(id, [record]);
  }
  if (sources.some(({ id, nativeKey }) => !bySource.has(id) && !nativeKey.startsWith("profile/"))) {
    throw new ExtractError("record_source_identity", 3);
  }
  const replay = json(replayText, "invalid_replay");
  if (
    !object(replay) ||
    !Object.entries(replay).every(
      ([key, entry]) => digest(key) && object(entry) && digest(entry.requestDigest) && Object.hasOwn(entry, "response"),
    )
  ) {
    throw new ExtractError("invalid_replay", 3);
  }
  return { identity, schema, sources, bySource, replay: replay as Record<string, ReplayOptions["replay"]> };
}
