import { contentDigest, recordId, schemaDigest, scopeDigest } from "../src/index.ts";
import type {
  Answer,
  ArtifactFile,
  Claim,
  EvidenceSpan,
  Finding,
  OpenQuestion,
  QueryReceipt,
  Record,
  Relation,
  Scope,
  Source,
  ValidationRequest,
} from "../src/index.ts";

const kbId = "demo-marine";
const inputRevision = "marine-2025-02";
const edition = "seed-2025-02";
const observed = {
  kbId,
  revision: "1",
  date: { status: "known", role: "observed", precision: "day", value: "2025-02-03" },
  publication: "published",
  qualifiers: ["Synthetic example"],
  access: "public",
} as const;

const scope: Scope = {
  kbId,
  inputRevision,
  inputRoot: contentDigest(["synthetic", inputRevision]),
  cutoff: { kind: "edition", ref: edition },
  asOf: "2025-02-28",
  visibility: ["public"],
  tools: ["read-evidence"],
  outbound: [],
};

export const exampleRequest: ValidationRequest = {
  version: 1,
  schema: "ake-contracts/v1",
  artifactRoot: "artifact",
  trustedScope: { ...scope, visibility: ["public", "restricted"] },
  expected: {
    version: 1,
    schema: "ake-contracts/v1",
    stage: "example",
    implementationVersion: "1.0.0",
    kbId,
    inputRevision,
    scope,
    profileDigest: contentDigest({ profile: "example" }),
    schemaDigest,
    parents: [{ stage: "inventory", contentDigest: contentDigest({ stage: "inventory", inputRevision }) }],
  },
};

const original = {
  ...observed,
  qualifiers: [...observed.qualifiers],
  id: "survey-log",
  nativeKey: "survey/log",
  inputRevision,
  edition,
  fields: {
    body: { text: "Survey: 氣候🌊 buoys.", access: "public" },
    internalNote: { text: "Synthetic private field.", access: "private" },
  },
} satisfies Omit<Source, "digest">;
const source: Source = { ...original, digest: contentDigest(original) };
const evidence: EvidenceSpan = {
  kbId,
  id: "survey-heading",
  scopeDigest: scopeDigest(scope),
  sourceId: source.id,
  sourceDigest: source.digest,
  field: "body",
  start: 8,
  end: 18,
};

const records: Record[] = [9, 11, 14].map((metres, index) => {
  const nativeKey = "buoy-" + (index + 1);
  return {
    ...observed,
    qualifiers: [...observed.qualifiers],
    id: recordId(kbId, nativeKey, observed.revision),
    nativeKey,
    sourceIds: [source.id],
    extensions: { "com.example.marine": { metres } },
  };
});
const annotation = {
  ...observed,
  qualifiers: [...observed.qualifiers],
  nativeKey: source.nativeKey,
  evidenceIds: [evidence.id],
};
const claim: Claim = { ...annotation, id: "heading-claim", text: "The survey heading reads 氣候🌊." };
const relation: Relation = {
  ...annotation,
  id: "first-buoy-source",
  subjectId: records[0].id,
  predicate: "documented-by",
  objectId: source.id,
};
const question: OpenQuestion = {
  ...annotation,
  id: "survey-open",
  prompt: "When was the heading originally drafted?",
  status: "open",
  date: { status: "unknown", role: "source" },
};
const finding: Finding = { ...annotation, id: "survey-finding", kind: "fact", text: claim.text };
const receipt: QueryReceipt = {
  kbId,
  id: "survey-count",
  scopeDigest: scopeDigest(scope),
  rule: "select every published buoy in this survey",
  selectedIds: records.map((record) => record.id).sort(),
};
const answers: Answer[] = [
  { kbId, id: "how-many", scopeDigest: receipt.scopeDigest, kind: "numeric", value: 3, receiptId: receipt.id },
  {
    kbId,
    id: "what-heading",
    scopeDigest: receipt.scopeDigest,
    kind: "narrative",
    text: claim.text,
    evidenceIds: [evidence.id],
  },
];

export const exampleFiles: ArtifactFile[] = [
  { path: "answers.jsonl", schema: "Answer", rows: answers },
  { path: "claims.jsonl", schema: "Claim", rows: [claim] },
  { path: "evidence.jsonl", schema: "EvidenceSpan", rows: [evidence] },
  { path: "findings.jsonl", schema: "Finding", rows: [finding] },
  { path: "questions.jsonl", schema: "OpenQuestion", rows: [question] },
  { path: "receipts.jsonl", schema: "QueryReceipt", rows: [receipt] },
  { path: "records.jsonl", schema: "Record", rows: records },
  { path: "relations.jsonl", schema: "Relation", rows: [relation] },
  { path: "sources.jsonl", schema: "Source", rows: [source] },
];
