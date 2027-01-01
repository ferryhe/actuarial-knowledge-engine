import type { EvidenceSpan, Json, Scope, Source } from "../../../contracts/v1/src/index.ts";

export type OutputSchema =
  | { type: "string" | "number" | "integer" | "boolean" | "null" }
  | { type: "array"; items: OutputSchema }
  | { type: "object"; properties: Record<string, OutputSchema>; required: string[]; additionalProperties: false };

export interface EvidenceInput {
  span: EvidenceSpan;
  source: Source;
}

type MessageBlock = { type: "text"; text: string } | { type: "plain" | "custom"; blocks: EvidenceInput[] };
type Role = "user" | "assistant";
type Prompt = { version: string; system: string };
export type StructuredTask = "extract" | "plan" | "review";

export type InvokeRequest = {
  version: 1;
  model: string;
  scope: Scope;
  prompt: Prompt;
  messages: { role: Role; content: MessageBlock[] }[];
  budget: { timeoutMs: number; maxOutputTokens: number; maxTotalTokens: number; maxCostNanoUsd: number };
} & ({ task: "answer"; schema?: never } | { task: StructuredTask; schema: OutputSchema });

export interface Metering {
  inputTokenCeiling: number;
  nanoUsdPerToken: { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number };
}

export interface ReplayOptions {
  mode: "replay";
  replay: { requestDigest: string; response: unknown };
  metering: Metering;
  signal?: AbortSignal;
}

export interface LiveOptions {
  mode: "live";
  model: string;
  apiKey: string;
  metering: Metering;
  grant: {
    scope: Scope;
    prompt: Prompt;
    messages: { role: Role; text: string[] }[];
    evidence: EvidenceSpan[];
    schema?: OutputSchema;
  };
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

export type InvokeOptions = ReplayOptions | LiveOptions;

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
  cacheWrite5mInputTokens: number;
  cacheWrite1hInputTokens: number;
  reportedTokens: number;
  reportedCostNanoUsd: number;
  usageUnknownAttempts: number;
  costUnknownAttempts: number;
  budgetTokens: number;
  budgetCostNanoUsd: number;
}

export interface Receipt {
  provider: "anthropic";
  apiVersion: string;
  toolVersion: string;
  promptVersion: string;
  model: string;
  task: InvokeRequest["task"];
  mode: InvokeOptions["mode"];
  requestDigest: string;
}

export type StopReason =
  "end_turn" | "stop_sequence" | "max_tokens" | "model_context_window_exceeded" | "refusal" | "tool_use" | "pause_turn";
export type Failure =
  | "invalid_request"
  | "outbound_denied"
  | "invalid_config"
  | "replay_mismatch"
  | "budget_exhausted"
  | "timeout"
  | "cancelled"
  | "throttled"
  | "unknown_model"
  | "transport_error"
  | "provider_error"
  | "invalid_response"
  | "truncated"
  | "refused"
  | "invalid_output"
  | "invalid_citation";
export type ModelOutput =
  | { kind: StructuredTask; value: Json }
  | { kind: "answer"; parts: { text: string; citations: { spans: EvidenceSpan[] }[] }[] };

export type ModelResult = {
  version: 1;
  attempts: number;
  receipt: Receipt | null;
  usage: Usage;
  stopReason: StopReason | null;
} & (
  { status: "ok"; diagnostics: []; output: ModelOutput } | { status: Failure; diagnostics: [Failure]; output: null }
);
