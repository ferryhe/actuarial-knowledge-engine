import { setTimeout as delay } from "node:timers/promises";
import { canonical } from "../../../contracts/v1/src/index.ts";
import { permitted, prepare, validRequest } from "./request.ts";
import { decodeResponse, echoesRequest } from "./response.ts";
import { digest, object, text } from "./schema.ts";
import type { Failure, InvokeOptions, InvokeRequest, LiveOptions, ModelResult, Receipt, StopReason } from "./types.ts";
import { account, emptyUsage, reservation } from "./usage.ts";

export { reservation } from "./usage.ts";
export type * from "./types.ts";

const apiVersion = "2026-10-21";
const toolVersion = "none-v1";
const messagesEndpoint = "https://api.anthropic.com/v1/messages";
const maxAttempts = 3;

function retryDelay(header: string | null, attempts: number): number {
  if (header && /^\d+(\.\d+)?$/.test(header)) return Number(header) * 1000;
  if (header) {
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  return 250 * 2 ** (attempts - 1);
}

async function send(options: LiveOptions, body: string, signal: AbortSignal) {
  const transport = options.fetch ?? globalThis.fetch;
  const response = await transport(messagesEndpoint, {
    method: "POST",
    redirect: "error",
    body,
    signal,
    headers: { "content-type": "application/json", "anthropic-version": apiVersion, "x-api-key": options.apiKey },
  });
  if (!response.ok) {
    const { status, headers } = response;
    const shouldRetry = headers.get("x-should-retry");
    const retryAfter = headers.get("retry-after");
    let hint: "spend_limit" | "timeout" | undefined;
    if (status === 500 || (status === 429 && !retryAfter && shouldRetry !== "true" && shouldRetry !== "false")) {
      const envelope: unknown = await response.json().catch(() => undefined);
      if (object(envelope) && object(envelope.error)) {
        const { type, details } = envelope.error;
        if (status === 500 && type === "timeout_error") hint = "timeout";
        if (
          status === 429 &&
          object(details) &&
          (details.error_code === "enforced_spend_limit_reached" ||
            details.error_code === "contract_spend_limit_reached")
        ) {
          hint = "spend_limit";
        }
      }
    } else {
      void response.body?.cancel().catch(() => {});
    }
    return { status, retryAfter, shouldRetry, hint };
  }
  try {
    return { body: (await response.json()) as unknown };
  } catch (error) {
    if (error instanceof SyntaxError) return { body: undefined };
    throw error;
  }
}

export async function invokeClaude(request: InvokeRequest, options: InvokeOptions): Promise<ModelResult> {
  const started = performance.now();
  const usage = emptyUsage();
  let attempts = 0;
  let receipt: Receipt | null = null;
  let stopReason: StopReason | null = null;
  const fields = () => ({ version: 1 as const, receipt, attempts, usage, stopReason });
  const fail = (status: Failure): ModelResult => ({ ...fields(), status, diagnostics: [status], output: null });
  let prepared;
  let reserved;
  try {
    if (!validRequest(request)) return fail("invalid_request");
  } catch {
    return fail("invalid_request");
  }
  try {
    if (options.mode === "live") {
      if (!text(options.apiKey) || /[^!-~]/.test(options.apiKey) || options.model !== request.model) {
        return fail("invalid_config");
      }
      if (!permitted(request, options)) return fail("outbound_denied");
    } else if (options.mode !== "replay" || !digest(options.replay.requestDigest)) return fail("invalid_config");
    reserved = reservation(options.metering, request.budget.maxOutputTokens);
  } catch {
    return fail("invalid_config");
  }
  try {
    prepared = prepare(request, apiVersion, toolVersion);
  } catch {
    return fail("invalid_request");
  }

  receipt = {
    mode: options.mode,
    provider: "anthropic",
    model: request.model,
    task: request.task,
    apiVersion,
    toolVersion,
    promptVersion: request.prompt.version,
    requestDigest: prepared.requestDigest,
  };
  if (options.mode === "replay" && options.replay.requestDigest !== prepared.requestDigest)
    return fail("replay_mismatch");

  const { timeoutMs, maxCostNanoUsd, maxTotalTokens, maxOutputTokens } = request.budget;
  const deadline = started + timeoutMs;
  const expired = () => performance.now() >= deadline;
  const fits = () =>
    reserved.tokens <= maxTotalTokens - usage.budgetTokens && reserved.cost <= maxCostNanoUsd - usage.budgetCostNanoUsd;
  const cancelled = () => options.signal?.aborted === true;

  const consume = (body: unknown): ModelResult => {
    const known = account(usage, reserved, options.metering, body);
    const decoded = decodeResponse(body, request, prepared.documents);
    stopReason = decoded.stopReason;
    if (cancelled()) return fail("cancelled");
    if (expired()) return fail("timeout");
    if (
      usage.budgetTokens > maxTotalTokens ||
      usage.budgetCostNanoUsd > maxCostNanoUsd ||
      usage.outputTokens > maxOutputTokens ||
      usage.inputTokens + usage.cacheReadInputTokens + usage.cacheWriteInputTokens > options.metering.inputTokenCeiling
    ) {
      return fail("budget_exhausted");
    }
    if ("failure" in decoded) return fail(decoded.failure);
    if (!known || (options.mode === "live" && canonical(decoded.output).includes(options.apiKey))) {
      return fail("invalid_response");
    }
    if (echoesRequest(decoded.output, request, prepared.system)) return fail("invalid_output");
    return { ...fields(), status: "ok", diagnostics: [], output: decoded.output };
  };

  if (cancelled()) return fail("cancelled");
  if (expired()) return fail("timeout");
  if (!fits()) return fail("budget_exhausted");
  if (options.mode === "replay") {
    attempts = 1;
    return consume(options.replay.response);
  }

  const timeout = new AbortController();
  const signal = options.signal ? AbortSignal.any([timeout.signal, options.signal]) : timeout.signal;
  const timer = setTimeout(() => timeout.abort(), Math.max(1, Math.ceil(deadline - performance.now())));
  const aborted = Symbol("aborted");
  const abort = Promise.withResolvers<typeof aborted>();
  const onAbort = () => abort.resolve(aborted);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      attempts++;
      let failure: Failure = "transport_error";
      let retryAfter = null;
      let retry = true;
      let response: Awaited<ReturnType<typeof send>> | typeof aborted | undefined;
      try {
        response = await Promise.race([send(options, prepared.serialized, signal), abort.promise]);
      } catch {
        /* Transport failures lack reliable billing details. */
      }
      if (response && response !== aborted) {
        if ("body" in response) return consume(response.body);
        const { status, shouldRetry, hint } = response;
        retryAfter = response.retryAfter;
        retry =
          shouldRetry === "true" ||
          (shouldRetry !== "false" && hint !== "spend_limit" && [408, 429, 500, 502, 503, 504, 529].includes(status));
        if (status === 429) failure = "throttled";
        else if (status === 404) failure = "unknown_model";
        else if (status === 408 || status === 504 || hint === "timeout") failure = "timeout";
        else failure = "provider_error";
      }
      account(usage, reserved, options.metering);
      if (cancelled()) return fail("cancelled");
      if (expired() || signal.aborted) return fail("timeout");
      if (!retry || attempts >= maxAttempts) return fail(failure);
      if (!fits()) return fail("budget_exhausted");
      const wait = retryDelay(retryAfter, attempts);
      if (wait >= deadline - performance.now()) return fail("timeout");
      await delay(wait, undefined, { signal }).catch(() => {});
      if (cancelled()) return fail("cancelled");
      if (expired() || signal.aborted) return fail("timeout");
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}
