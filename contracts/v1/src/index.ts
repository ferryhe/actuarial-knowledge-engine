import { verifiedRows, verifyArtifact } from "./artifact.ts";
import { checkRequest, dateInScope, sourceInScope, visible } from "./policy.ts";
import type { EvidenceSpan, RowTypes, Source, ValidationRequest } from "./types.ts";
import { canonical, checkSchema, decode, fail, scopeDigest } from "./wire.ts";

export { verifyArtifact, writeArtifact } from "./artifact.ts";
export type { VerifiedArtifact } from "./artifact.ts";
export { parseRequest } from "./policy.ts";
export { canonical, contentDigest, ContractError, recordId, schemaDigest, scopeDigest, sha256 } from "./wire.ts";
export type * from "./types.ts";

type Row = RowTypes[keyof RowTypes];

export async function* readArtifactRows(request: ValidationRequest, base: string, path: string): AsyncGenerator<Row> {
  const { manifest } = await verifyArtifact(request, base);
  for await (const row of verifiedRows(request, base, manifest, path)) {
    if ("access" in row && !visible(row.access, manifest.scope)) continue;
    if ("fields" in row) {
      if (
        !manifest.scope.tools.includes("read-evidence") ||
        !sourceInScope(row, manifest.scope) ||
        Object.values(row.fields).some((field) => !visible(field.access, manifest.scope))
      )
        continue;
    } else if ("date" in row && row.date.status === "known" && !dateInScope(row.date.value, manifest.scope)) {
      continue;
    }
    yield row;
  }
}

export async function readEvidence(request: ValidationRequest, base: string, span: EvidenceSpan): Promise<string> {
  checkRequest(request);
  checkSchema("EvidenceSpan", span, "EVIDENCE_SCHEMA");
  if (
    span.kbId !== request.expected.kbId ||
    span.scopeDigest !== scopeDigest(request.expected.scope) ||
    !request.expected.scope.tools.includes("read-evidence")
  )
    fail("EVIDENCE_POLICY", "/scopeDigest");

  const { manifest } = await verifyArtifact(request, base);
  let source: Source | undefined;
  let declared: Row | undefined;
  for (const file of manifest.files) {
    if (file.schema !== "Source" && file.schema !== "EvidenceSpan") continue;
    for await (const row of verifiedRows(request, base, manifest, file.path)) {
      if (file.schema === "EvidenceSpan" && row.id === span.id) {
        if (declared) fail("EVIDENCE_AMBIGUOUS", "/id");
        declared = row;
      }
      if (file.schema === "Source" && row.id === span.sourceId) {
        if (source) fail("SOURCE_AMBIGUOUS", "/sourceId");
        source = row as Source;
      }
    }
  }

  if (!declared || canonical(declared) !== canonical(span)) fail("EVIDENCE_MISSING", "/id");
  if (!source) fail("SOURCE_MISSING", "/sourceId");
  if (source.digest !== span.sourceDigest) fail("SOURCE_DIGEST", "/sourceDigest");
  if (!sourceInScope(source, manifest.scope) || !visible(source.access, manifest.scope))
    fail("SOURCE_ACCESS", "/sourceId");
  const field = Object.hasOwn(source.fields, span.field) ? source.fields[span.field] : undefined;
  if (!field) fail("FIELD_MISSING", "/field");
  if (!visible(field.access, manifest.scope)) fail("FIELD_ACCESS", "/field");
  const bytes = Buffer.from(field.text, "utf8");
  if (span.start >= span.end || span.end > bytes.length) fail("SPAN_BOUNDS", "/end");
  if ((bytes[span.start] & 0xc0) === 0x80) fail("SPAN_UTF8", "/start");
  if (span.end < bytes.length && (bytes[span.end] & 0xc0) === 0x80) fail("SPAN_UTF8", "/end");
  return decode(bytes.subarray(span.start, span.end));
}
