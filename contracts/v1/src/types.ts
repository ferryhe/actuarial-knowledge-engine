export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Access = "public" | "restricted" | "private";
export type Visible = Exclude<Access, "private">;
type DateRole = "source" | "observed" | "published" | "effective";
type ObservationDate =
  | { status: "unknown"; role: DateRole }
  | { status: "known"; role: DateRole; precision: "year" | "month" | "day"; value: string };

export interface Scope {
  kbId: string;
  inputRevision: string;
  inputRoot: string;
  cutoff: { kind: "edition"; ref: string } | { kind: "history"; through: string };
  asOf: string;
  visibility: Visible[];
  tools: string[];
  outbound: { provider: string; access: Visible[] }[];
}

interface Entity {
  kbId: string;
  id: string;
}

interface Observation extends Entity {
  nativeKey: string;
  revision: string;
  date: ObservationDate;
  publication: "published" | "draft" | "withdrawn" | "unknown";
  qualifiers: string[];
  access: Access;
  extensions?: { [namespace: string]: { [key: string]: Json } };
}

export interface Record extends Observation {
  sourceIds: string[];
}

export interface Source extends Observation {
  inputRevision: string;
  edition: string;
  digest: string;
  fields: { [field: string]: { text: string; access: Access } };
}

export interface EvidenceSpan extends Entity {
  scopeDigest: string;
  sourceId: string;
  sourceDigest: string;
  field: string;
  start: number;
  end: number;
}

export interface Claim extends Observation {
  text: string;
  evidenceIds: string[];
}

export interface Relation extends Observation {
  subjectId: string;
  predicate: string;
  objectId: string;
  evidenceIds: string[];
}

export interface OpenQuestion extends Observation {
  prompt: string;
  status: "open" | "resolved" | "unresolvable-in-scope";
  evidenceIds: string[];
}

export interface Finding extends Observation {
  text: string;
  kind: "fact" | "inference" | "limitation";
  evidenceIds: string[];
}

interface ScopedEntity extends Entity {
  scopeDigest: string;
}

export interface QueryReceipt extends ScopedEntity {
  rule: string;
  selectedIds: string[];
}

export type Answer = ScopedEntity & (
  | { kind: "numeric"; value: number; receiptId: string }
  | { kind: "narrative"; text: string; evidenceIds: string[] }
);

export interface RowTypes {
  Record: Record;
  Source: Source;
  EvidenceSpan: EvidenceSpan;
  Claim: Claim;
  Relation: Relation;
  OpenQuestion: OpenQuestion;
  Finding: Finding;
  QueryReceipt: QueryReceipt;
  Answer: Answer;
}

export interface ArtifactIdentity {
  version: 1;
  schema: "ake-contracts/v1";
  stage: string;
  implementationVersion: string;
  kbId: string;
  inputRevision: string;
  scope: Scope;
  profileDigest: string;
  schemaDigest: string;
  parents: { stage: string; contentDigest: string }[];
}

export interface FileEntry {
  path: string;
  schema: keyof RowTypes;
  bytes: number;
  rows: number;
  sha256: string;
}

export interface Manifest extends ArtifactIdentity {
  runId: string;
  files: FileEntry[];
  contentDigest: string;
}

export interface ValidationRequest {
  version: 1;
  schema: "ake-contracts/v1";
  artifactRoot: string;
  expectedContentDigest?: string;
  expected: ArtifactIdentity;
  trustedScope: Scope;
}

export type ArtifactFile = {
  [Kind in keyof RowTypes]: {
    path: string;
    schema: Kind;
    rows: Iterable<RowTypes[Kind]> | AsyncIterable<RowTypes[Kind]>;
  };
}[keyof RowTypes];
