import type { Scope } from "../../../contracts/v1/src/index.ts";
import type { Arm, Conditions, Pin } from "../../eval/src/index.ts";

export type Mode = "live" | "rehearsal";
export type Clearance = {
  version: 1;
  mode: Mode;
  scope: Scope;
  schema: string;
  policyDigest: string;
  expiresAt: string;
  approvedSources?: Pin;
};
export type Study = {
  suite: Pin;
  rubric: Pin;
  approval: Pin;
  sources: Record<string, Pin & { encoding?: "gzip" }>;
  comparison?: Pin;
  isolationEvidence?: Pin[];
};
export type Target = {
  clearances: Record<string, Pin>;
  policy: Pin;
  studies: Record<string, Study>;
  reviewers: Record<string, { publicKey: string; mode: Mode }>;
};
export type Host = {
  mode: Mode;
  stateRoot: string;
  mountRoot: string;
  base: string;
  targets: Record<string, Target>;
};
export type CandidateRequest = { kbId: string; directory: string; candidateDigest: string };
export type Admission = {
  version: 1;
  mode: Mode;
  kbId: string;
  candidateDigest: string;
  projectionDigest: string;
  clearanceDigest: string;
  arm: Arm;
  conditionsDigest: string;
  policyDigest: string;
  reportDigest: string;
};
export type ApprovalBody = Admission & { reviewer: string; expiresAt: string };
export type Approval = { body: ApprovalBody; signature: string };
export type ReleaseRequest = CandidateRequest & { approval: Approval };
export type PromoteRequest = ReleaseRequest & { expectedVersion: number };
export type RecoverRequest = { kbId: string; expectedVersion: number };
export type RevokeRequest = RecoverRequest & { candidateDigest: string };
export type File = { path: string; sha256: string; bytes: number };
export type Manifest = {
  version: 1;
  mode: Mode;
  kbId: string;
  scope: Scope;
  candidateDigest: string;
  compatibility: string;
  policyDigest: string;
  view: string;
  arm: Arm | null;
  files: File[];
};
export type Entry = {
  candidateDigest: string;
  releaseDigest: string;
  projectionDigest: string;
  compatibility: string;
  expiresAt: string;
  arm: Arm;
};
export type Pointer = {
  version: number;
  receiptId: string | null;
  kbId: string;
  mode: Mode;
  active: Entry | null;
  history: Entry[];
  revoked: string[];
};
export type Evaluation = {
  status: "eligible" | "rehearsal" | "blocked";
  reason: string | null;
  kbId: string;
  result: ReturnType<typeof import("../../eval/src/index.ts").compare> | null;
  conditions: Conditions | null;
  arm: Arm | null;
};
