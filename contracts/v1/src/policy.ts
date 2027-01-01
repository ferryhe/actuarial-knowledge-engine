import type { ArtifactIdentity, RowTypes, Scope, Source, ValidationRequest } from "./types.ts";
import {
  canonical,
  checkSchema,
  compare,
  contentDigest,
  fail,
  isObject,
  latestDay,
  normalizedScope,
  maxMetadata,
  parseJson,
  recordId,
  schemaDigest,
  scopeDigest,
} from "./wire.ts";

export function checkMajor(value: unknown): void {
  if (isObject(value) && Object.hasOwn(value, "version") && value.version !== 1) fail("SCHEMA_MAJOR", "/version");
}

export function checkIdentity(identity: ArtifactIdentity): void {
  if (identity.kbId !== identity.scope.kbId) fail("IDENTITY_MISMATCH", "/kbId");
  if (identity.inputRevision !== identity.scope.inputRevision) fail("IDENTITY_MISMATCH", "/inputRevision");
  if (identity.schemaDigest !== schemaDigest) fail("SCHEMA_DIGEST", "/schemaDigest");
  if (new Set(identity.parents.map((parent) => parent.contentDigest)).size !== identity.parents.length) {
    fail("PARENT_INVALID", "/parents");
  }
}

export function normalizedIdentity(identity: ArtifactIdentity): ArtifactIdentity {
  return {
    ...identity,
    scope: normalizedScope(identity.scope),
    parents: [...identity.parents].sort(
      (left, right) => compare(left.stage, right.stage) || compare(left.contentDigest, right.contentDigest),
    ),
  };
}

export function checkScope(scope: Scope, grant: Scope): void {
  for (const field of ["kbId", "inputRevision", "inputRoot"] as const) {
    if (scope[field] !== grant[field]) fail("SCOPE_EXPANSION", "/expected/scope/" + field);
  }
  if (scope.cutoff.kind === "history" && grant.cutoff.kind === "history") {
    if (scope.cutoff.through > grant.cutoff.through) fail("SCOPE_EXPANSION", "/expected/scope/cutoff");
  } else if (canonical(scope.cutoff) !== canonical(grant.cutoff)) {
    fail("SCOPE_EXPANSION", "/expected/scope/cutoff");
  }
  if (scope.asOf > grant.asOf) fail("SCOPE_EXPANSION", "/expected/scope/asOf");
  for (const field of ["visibility", "tools"] as const) {
    const allowed: string[] = grant[field];
    if (scope[field].some((value) => !allowed.includes(value))) fail("SCOPE_EXPANSION", "/expected/scope/" + field);
  }
  for (const policy of [scope, grant]) {
    if (new Set(policy.outbound.map(({ provider }) => provider)).size !== policy.outbound.length) {
      fail("SCOPE_OUTBOUND", "/expected/scope/outbound");
    }
  }
  if (
    scope.outbound.some(({ provider, access }) => {
      const rule = grant.outbound.find((entry) => entry.provider === provider);
      return !rule || access.some((value) => !rule.access.includes(value));
    })
  )
    fail("SCOPE_EXPANSION", "/expected/scope/outbound");
}

export function checkRequest(value: unknown, bytes?: Uint8Array): asserts value is ValidationRequest {
  checkMajor(value);
  if (isObject(value)) checkMajor(value.expected);
  checkSchema("Request", value, "REQUEST_SCHEMA");
  if (bytes && Buffer.compare(bytes, Buffer.from(canonical(value))) !== 0) fail("REQUEST_ENCODING");
  const request = value as ValidationRequest;
  checkIdentity(request.expected);
  checkScope(request.expected.scope, request.trustedScope);
}

export function parseRequest(bytes: Uint8Array): ValidationRequest {
  if (bytes.byteLength > maxMetadata) fail("REQUEST_LIMIT");
  const request = parseJson(bytes, "REQUEST_JSON");
  checkRequest(request, bytes);
  return request;
}

type Row = RowTypes[keyof RowTypes];

export function checkRow(
  schema: keyof RowTypes,
  row: unknown,
  identity: ArtifactIdentity,
  file: string,
  line: number,
): asserts row is Row {
  checkSchema(schema, row, "ROW_SCHEMA", file, line);
  const value = row as Row;
  if (value.kbId !== identity.kbId) fail("ROW_KB", "/kbId", file, line);
  if ("scopeDigest" in value && value.scopeDigest !== scopeDigest(identity.scope)) {
    fail("ROW_POLICY", "/scopeDigest", file, line);
  }
  if ("date" in value && value.date.status === "known") {
    const { precision, value: date } = value.date;
    const lengths = { year: 4, month: 7, day: 10 };
    if (date.length !== lengths[precision] || latestDay(date) === undefined)
      fail("ROW_SCHEMA", "/date/value", file, line);
  }
  if (schema === "Record") {
    const record = value as RowTypes["Record"];
    if (record.id !== recordId(record.kbId, record.nativeKey, record.revision)) fail("RECORD_ID", "/id", file, line);
  }
  if (schema === "Source") {
    const { digest, ...source } = value as Source;
    if (source.inputRevision !== identity.inputRevision) fail("ROW_REVISION", "/inputRevision", file, line);
    if (digest !== contentDigest(source)) fail("SOURCE_DIGEST", "/digest", file, line);
  }
  if (schema === "QueryReceipt") {
    const { selectedIds } = value as RowTypes["QueryReceipt"];
    if (selectedIds.some((id, index) => index > 0 && id < selectedIds[index - 1])) {
      fail("SELECTION_ORDER", "/selectedIds", file, line);
    }
  }
}

export function dateInScope(value: string, scope: Scope): boolean {
  const lastDay = latestDay(value);
  return (
    lastDay !== undefined &&
    lastDay <= scope.asOf &&
    (scope.cutoff.kind !== "history" || lastDay <= scope.cutoff.through)
  );
}

export function sourceInScope(source: Source, scope: Scope): boolean {
  return (
    source.date.status === "known" &&
    dateInScope(source.date.value, scope) &&
    (scope.cutoff.kind !== "edition" || source.edition === scope.cutoff.ref)
  );
}

export function visible(access: string, scope: Scope): boolean {
  return scope.visibility.some((item) => item === access);
}
