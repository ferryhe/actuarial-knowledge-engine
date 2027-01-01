import type { Scope, Source } from "../../../contracts/v1/src/index.ts";
import type {
  ApprovedDescriptors,
  RegistryPolicy,
  ResolveRequest,
  ResolvedScope,
} from "../../../modules/registry/src/index.ts";
import type { RuntimeSession } from "../../../modules/release/src/index.ts";
import type { ReadLimits } from "../../../modules/search/src/index.ts";

export type Filters = Omit<ResolveRequest, "version" | "kbId" | "revision" | "tools">;
export type Question = { question: string; filters?: Partial<Filters>; session?: string; transition?: boolean };
export type Version = Pick<RuntimeSession, "kbId" | "version" | "inputRevision" | "candidateDigest" | "arm">;
export type EffectiveFilters = ResolvedScope["filters"] & { asOf: string; visibility: Scope["visibility"] };
export type Reference = {
  sourceId: string;
  sourceDigest: string;
  edition: string;
  field: string;
  start: number;
  end: number;
  quoteSha256: string;
};
export type Passage = { reference: Reference; quote: string; access: "public" | "restricted" };
export type Search = (text: string) => Promise<readonly Passage[]>;
export type Limits = { requestsPerMinute: number; concurrent: number; dailyNanoUsd: number };
export type WorkLimits = { maxTokens: number; maxCostNanoUsd: number; timeoutMs: number };
export type Usage = { tokens: number; costNanoUsd: number };
export type ProviderCall = <T>(
  handle: (limits: Readonly<WorkLimits>, signal: AbortSignal) => Promise<{ value: T; usage: Usage }>,
) => Promise<T>;

export type HandlerInput = Readonly<{
  question: string;
  scope: Scope;
  version: Version;
  filters: EffectiveFilters;
  previous: readonly Passage[];
  search: Search;
  call: ProviderCall;
  signal: AbortSignal;
}>;
export type HandlerResult =
  { kind: "extracts"; references: readonly Reference[] } | { kind: "insufficient_evidence" | "unavailable" };
export type QuestionHandler = (input: HandlerInput) => HandlerResult | Promise<HandlerResult>;

export type Access = "public" | "token";
export type Entitlement = { principal: RegistryPolicy["principal"]; limits: Limits };
export type TokenEntitlement = Entitlement & { sha256: string };
export type Mount = { scope: Scope; policyDigest: string };
export type RecordAccess = { recordId: string; inputRevision: string; inputRoot: string; access: Source["access"] };
export type Site = {
  kbId: string;
  origins: readonly string[];
  limits: Limits;
  mount(): Mount | null;
  registry(): Omit<RegistryPolicy, "principal">;
  public?: Entitlement;
  tokens?: () => readonly TokenEntitlement[];
  classify(
    source: Readonly<Source>,
    recordId: string | null,
  ): { recordKind: string; dimensions: Record<string, string>; recordAccess?: Readonly<RecordAccess> } | null;
  handler: QuestionHandler;
};

export type Config = {
  mode: "live" | "rehearsal";
  mountRoot: string;
  sites: Record<string, Site>;
  descriptors: ApprovedDescriptors;
  limits: WorkLimits & { requestBytes: number; sessionMs: number; diagnosticMs: number; sessions: number };
  readLimits: ReadLimits;
  now?: () => number;
  reviewExport?: (request: Readonly<ExportRequest>) => boolean;
};

export type Failure = "invalid" | "denied" | "rate_limited" | "unavailable" | "insufficient_evidence";
export type Outcome =
  | { status: Failure; requestId: string; code: string }
  | {
      status: "verified";
      requestId: string;
      snapshot: Version;
      filters: EffectiveFilters;
      session: string;
      caller?: string;
      answers: { text: string; evidence: string }[];
    }
  | {
      status: "verified";
      requestId: string;
      snapshot: Version;
      filters: EffectiveFilters;
      evidence: { reference: Reference; quote: string };
    };
export type Diagnostic = {
  requestId: string;
  status: "verified" | Failure | "cancelled";
  durationMs: number;
  version?: number;
  calls: number;
  usage: Usage;
};
export type ExportRequest = { site: string; access: Access; requests: readonly string[]; review: string };

export type Capabilities = {
  version: 1;
  status: "ready";
  site: string;
  kbId: string;
  capabilities: ("single-kb" | "sessions" | "evidence")[];
  snapshot: Version;
};
export type Readiness = { status: "ready" | "unavailable"; sites: Record<string, boolean> };
export type Reset = { status: "reset"; requestId: string; session: string };
export type Deployment = { config: Config; host?: string; port?: number; close?: () => void | Promise<void> };
