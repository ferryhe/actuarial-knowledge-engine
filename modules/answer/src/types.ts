import type { Answer, QueryReceipt, Scope } from "../../../contracts/v1/src/index.ts";
import type { InvokeRequest, Metering, ReplayOptions, Usage } from "../../../providers/claude/src/index.ts";
import type { EvidenceReceipt, OriginalHandle, QueryLedger, WikiHandle } from "../../search/src/index.ts";
import type {
  AnswerRequest,
  AnswerTurn,
  Pin,
  RegistryApproval,
  Reviewer,
  VerdictName,
} from "../../verify/src/index.ts";

export type Arm = "original-only" | "wiki-assisted";
export type CalendarCriteria = AnswerRequest["counts"][number]["criteria"];
export type Calculation = Awaited<ReturnType<AnswerTurn["count"]>>;
export type Context = {
  scopeDigest: string;
  language: string;
  entities: string[];
  filters: CalendarCriteria["filters"] | null;
  references: Pick<EvidenceReceipt, "sourceId" | "sourceDigest" | "field" | "start" | "end" | "quoteSha256">[];
};
export type Budget = InvokeRequest["budget"] & { toolCalls: number };
export type AskRequest = {
  version: 1;
  turnId: string;
  question: string;
  arm: Arm;
  scope: Scope;
  language?: string;
  dateBasis?: string;
  reset?: boolean;
  context?: Context | null;
  budget?: Partial<Budget>;
};
export type Snapshot = {
  approval: RegistryApproval;
  originals: OriginalHandle;
  wiki?: WikiHandle;
  candidate?: { directory: string; digest: string; approvedSources?: Pin };
  calendar?: { archiveDirectory: string; catalogPath: string };
};
export type Phase = "plan" | "draft" | "repair";
export type Progress = "binding" | "retrieving" | "drafting" | "reviewing" | "repairing";
export type Recording = ReplayOptions["replay"];
export type Provider = {
  mode: "replay";
  model: string;
  metering: Metering;
  recording(input: {
    phase: Phase;
    requestDigest: string;
    data: unknown;
    signal: AbortSignal;
  }): Recording | undefined | Promise<Recording | undefined>;
};
export type AskOptions = {
  snapshot: Snapshot;
  trustedScope: Scope;
  currentScope(): Scope | null;
  provider: Provider;
  reviewer?: Omit<Reviewer, "budget">;
  now?: () => number;
  signal?: AbortSignal;
  progress?: (progress: Progress) => void;
};

export type Stop =
  | "complete"
  | "reset"
  | "ambiguous_reference"
  | "revoked"
  | "denied"
  | "deadline"
  | "cancelled"
  | "tool_budget"
  | "provider_budget"
  | "provider_unavailable"
  | "reader_unavailable"
  | "review_unavailable"
  | "repeated_plan"
  | "no_new_evidence"
  | "source_not_found"
  | "search_incomplete"
  | "unsupported"
  | "conflict";
export type Tool =
  | "searchWiki"
  | "readSection"
  | "searchRecords"
  | "readEvidence"
  | "recheckReference"
  | "query_calendar"
  | "recheckCalendar";
export type Trace = {
  version: 1;
  turnId: string;
  arm: Arm;
  scopeDigest: string;
  contextDigest: string;
  dateBasis: string;
  snapshotDigest: string;
  stop: Stop;
  wiki: "detached" | "unused" | "hit" | "miss" | "omission_recovered" | "unavailable";
  rounds: number;
  repairs: number;
  budget: Budget;
  tools: { name: Tool; status: string }[];
  providers: {
    phase: Phase | "review";
    mode: "replay";
    model: string;
    requestDigest: string | null;
    attempts: number | null;
    status: string;
    usage: Usage | null;
    chargedTokens: number;
    chargedCostNanoUsd: number;
  }[];
  review: { id: string; verdict: VerdictName; requestDigest: string | null }[];
  reviewDigests: string[];
  reader: Omit<QueryLedger, "elapsedMs">;
  reserved: { tokens: number; costNanoUsd: number };
};
export type Status =
  "reported" | "confirmed" | "consultation" | "proposal" | "projected" | "superseded" | "unresolved" | "conditional";
export type ReleasedEvidence = { id: string; receiptId: string; quote: string; receipt: EvidenceReceipt };
export type Response = {
  version: 1;
  turnId: string;
  scopeDigest: string;
  status: "verified" | "partial" | "limited";
  answers: Answer[];
  labels: {
    id: string;
    kind: "fact" | "inference" | "unresolved";
    status: Status;
    language: string;
    dimensions: Record<string, string>;
  }[];
  conflicts: { evidenceIds: string[] }[];
  limitation: { code: Stop; message: string; needed: string | null } | null;
};
export type Result = {
  answer: Response;
  trace: Trace;
  evidence: ReleasedEvidence[];
  calculations: { receipt: QueryReceipt; calculation: Calculation["result"] }[];
  context: Context | null;
  digest: string;
};
