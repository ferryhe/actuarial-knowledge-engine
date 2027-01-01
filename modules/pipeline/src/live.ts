import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { canonical, contentDigest, scopeDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Scope } from "../../../contracts/v1/src/index.ts";
import { invokeClaude } from "../../../providers/claude/src/index.ts";
import type {
  InvokeRequest,
  LiveOptions,
  Metering,
  ModelResult,
  ReplayOptions,
} from "../../../providers/claude/src/index.ts";
import { atomic, check, digest, exists, natural, object, order, readJson, same, word } from "./run.ts";

export type LiveLimits = {
  access: Scope["visibility"];
  maxAttempts: number;
  maxCalls: number;
  maxCostNanoUsd: number;
  maxTotalTokens: number;
};
export type LiveAccess = {
  grant: { version: 1; approvals: Record<string, string> };
  apiKey: string;
  fetch?: typeof fetch;
};
export type Quote = { tokens: number; costNanoUsd: number };
export type Call = {
  batchId: string;
  requestDigest: string;
  outboundDigest: string;
  wireBytes: number;
  wireSha256: string;
  minInputTokens: number;
};
type Attempt = Call & { number: number; quote: Quote };
type Outcome = {
  attempt: string;
  status: ModelResult["status"];
  usage: ModelResult["usage"];
  liveReceipt: ModelResult["receipt"];
  retry: boolean;
  overage: boolean;
  replay?: ReplayOptions["replay"];
};
export const payloadMarginTokens = 512;

export function quote(metering: Metering, budget: InvokeRequest["budget"]): Quote {
  const { inputTokenCeiling, nanoUsdPerToken: rates } = metering;
  const tokens = inputTokenCeiling + budget.maxOutputTokens;
  const costNanoUsd =
    inputTokenCeiling * Math.max(rates.input, rates.cacheRead, rates.cacheWrite5m, rates.cacheWrite1h) +
    budget.maxOutputTokens * rates.output;
  check(natural(tokens) && natural(costNanoUsd), "live_reservation", 2);
  return { tokens, costNanoUsd };
}

export function allowedRequest(request: InvokeRequest, access: Scope["visibility"]): InvokeRequest {
  const scope = { ...request.scope, outbound: [{ provider: "anthropic", access }] };
  const scoped = scopeDigest(scope);
  return {
    ...request,
    scope,
    messages: request.messages.map(({ role, content }) => ({
      role,
      content: content.map((block) =>
        block.type === "text"
          ? block
          : {
              ...block,
              blocks: block.blocks.map(({ source, span: { id: _id, ...span } }) => {
                const location = { ...span, scopeDigest: scoped };
                return { source, span: { ...location, id: contentDigest(location) } };
              }),
            },
      ),
    })),
  };
}

function providerGrant(request: InvokeRequest): LiveOptions["grant"] {
  return {
    scope: request.scope,
    prompt: request.prompt,
    schema: request.schema,
    messages: request.messages.map(({ role, content }) => ({
      role,
      text: content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
    })),
    evidence: request.messages.flatMap(({ content }) =>
      content.flatMap((block) => (block.type === "text" ? [] : block.blocks.map(({ span }) => span))),
    ),
  };
}

function wire(body: unknown) {
  check(typeof body === "string", "live_wire_shape");
  const wireBytes = Buffer.byteLength(body);
  // Count every visible wire byte as a possible token and reserve room for protocol framing.
  return { wireBytes, wireSha256: sha256(body), minInputTokens: wireBytes + payloadMarginTokens };
}

export async function calibrate(batchId: string, requestDigest: string, request: InvokeRequest): Promise<Call> {
  let measured: ReturnType<typeof wire> | undefined;
  const budget = { ...request.budget, maxTotalTokens: request.budget.maxOutputTokens + 1, maxCostNanoUsd: 0 };
  await invokeClaude(
    { ...request, budget },
    {
      mode: "live",
      model: request.model,
      apiKey: "pipeline-local-payload-measurement",
      grant: providerGrant(request),
      metering: {
        inputTokenCeiling: 1,
        nanoUsdPerToken: { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
      },
      fetch: async (_url, init) => {
        measured = wire(init?.body);
        return new Response(null, { status: 400 });
      },
    },
  );
  check(measured, "live_wire_preflight");
  return { batchId, requestDigest, outboundDigest: contentDigest(request), ...measured };
}

export function exactGrant(calls: Call[], authority: LiveAccess | undefined, approved: string) {
  check(
    authority &&
      word(authority.apiKey) &&
      object(authority.grant) &&
      authority.grant.version === 1 &&
      object(authority.grant.approvals) &&
      contentDigest(authority.grant) === approved &&
      same(
        authority.grant.approvals,
        Object.fromEntries(calls.map(({ batchId, outboundDigest }) => [batchId, outboundDigest])),
      ),
    "outbound_denied",
  );
  return authority;
}

export class Spend {
  readonly dir: string;
  readonly limits: LiveLimits;
  readonly perCall: Quote;
  readonly calls: Call[];
  constructor(dir: string, limits: LiveLimits, perCall: Quote, calls: Call[]) {
    this.dir = dir;
    this.limits = limits;
    this.perCall = perCall;
    this.calls = calls;
  }

  async ledger() {
    const used: { reservation: Attempt; outcome?: Outcome }[] = [];
    const files = (await readdir(this.dir)).filter((name) => name.endsWith(".reserve.json")).sort(order);
    for (const file of files) {
      const reservation = await readJson<Attempt>(join(this.dir, file));
      const call = this.calls.find(({ batchId }) => batchId === reservation.batchId);
      check(
        call &&
          same({ ...call, number: reservation.number, quote: this.perCall }, reservation) &&
          natural(reservation.number) &&
          reservation.number > 0 &&
          file === reservation.batchId + "." + reservation.number + ".reserve.json",
        "spend_integrity",
      );
      const resultPath = join(this.dir, file.replace(".reserve.", ".result."));
      let outcome: Outcome | undefined;
      if (await exists(resultPath)) {
        const sealed = await readJson<{ body: Outcome; digest: string }>(resultPath);
        outcome = sealed.body;
        check(
          sealed.digest === contentDigest(outcome) &&
            outcome.attempt === contentDigest(reservation) &&
            (!outcome.replay ||
              (outcome.status === "ok" &&
                outcome.replay.requestDigest === call.requestDigest &&
                outcome.liveReceipt?.mode === "live" &&
                outcome.liveReceipt.task === "extract" &&
                digest(outcome.liveReceipt.requestDigest))),
          "spend_integrity",
        );
      }
      used.push({ reservation, ...(outcome ? { outcome } : {}) });
    }
    for (const { batchId } of this.calls) {
      const attempts = used.filter(({ reservation }) => reservation.batchId === batchId);
      check(
        attempts.length <= this.limits.maxAttempts &&
          attempts.every(({ reservation }, index) => reservation.number === index + 1),
        "spend_integrity",
      );
    }
    check(
      used.length <= this.limits.maxCalls &&
        used.length * this.perCall.tokens <= this.limits.maxTotalTokens &&
        used.length * this.perCall.costNanoUsd <= this.limits.maxCostNanoUsd,
      "spend_integrity",
    );
    return used;
  }

  async recording(call: Call, request: InvokeRequest, metering: Metering, authorize: () => LiveAccess) {
    let used = await this.ledger();
    check(!used.some(({ outcome }) => outcome?.overage), "provider_usage_overage", 4);
    const previous = () => used.filter(({ reservation }) => reservation.batchId === call.batchId);
    const completed = previous().find(({ outcome }) => outcome?.replay);
    if (completed) return completed.outcome!.replay!;
    const scoped = allowedRequest(request, this.limits.access);
    const access = authorize();
    check(
      contentDigest(scoped) === call.outboundDigest && access.grant.approvals[call.batchId] === call.outboundDigest,
      "outbound_denied",
    );
    while (previous().length < this.limits.maxAttempts) {
      const last = previous().at(-1);
      if (last) {
        // A process may have died after sending the request and before recording its result.
        // Keep the reservation and require an operator to start a new approved run for unknown outcomes.
        check(last.outcome, "live_outcome_unknown", 4);
        if (!last.outcome.retry) break;
      }
      const next = used.length + 1;
      check(
        next <= this.limits.maxCalls &&
          this.perCall.tokens <= request.budget.maxTotalTokens &&
          this.perCall.costNanoUsd <= request.budget.maxCostNanoUsd &&
          next * this.perCall.tokens <= this.limits.maxTotalTokens &&
          next * this.perCall.costNanoUsd <= this.limits.maxCostNanoUsd,
        "runtime_budget",
        4,
      );
      const attempt = { ...call, number: previous().length + 1, quote: this.perCall };
      const prefix = join(this.dir, call.batchId + "." + attempt.number);
      let response: unknown;
      let blocked: unknown;
      let reservation: Promise<void> | undefined;
      let retry = false;
      let sent = false;
      const result = await invokeClaude(
        {
          ...scoped,
          budget: { ...scoped.budget, maxTotalTokens: this.perCall.tokens, maxCostNanoUsd: this.perCall.costNanoUsd },
        },
        {
          mode: "live",
          model: scoped.model,
          apiKey: access.apiKey,
          metering,
          grant: providerGrant(scoped),
          fetch: async (url, init) => {
            // Use the provider's validation and parsing with one transport call per durable reservation.
            check(!reservation && !sent, "transport_attempt");
            try {
              const actual = wire(init?.body);
              check(
                actual.wireSha256 === call.wireSha256 &&
                  actual.wireBytes === call.wireBytes &&
                  actual.minInputTokens <= metering.inputTokenCeiling,
                "live_wire_changed",
              );
              check(!init?.signal?.aborted, "live_timeout", 4);
              reservation = atomic(prefix + ".reserve.json", attempt);
              await reservation;
            } catch (error) {
              blocked = error;
              throw error;
            }
            check(!init?.signal?.aborted, "live_timeout", 4);
            sent = true;
            const transport = access.fetch ?? globalThis.fetch;
            try {
              const reply = await transport(url, init);
              if (reply.ok)
                response = await reply
                  .clone()
                  .json()
                  .catch(() => undefined);
              else {
                const hint = reply.headers.get("x-should-retry");
                retry =
                  hint === "true" || (hint !== "false" && [408, 429, 500, 502, 503, 504, 529].includes(reply.status));
                if (reply.status === 429 && retry) {
                  const body = await reply
                    .clone()
                    .json()
                    .catch(() => null);
                  if (
                    ["enforced_spend_limit_reached", "contract_spend_limit_reached"].includes(
                      body?.error?.details?.error_code,
                    )
                  ) {
                    retry = false;
                  }
                }
                const retryAfter = reply.headers.get("retry-after");
                // A deferred retry must be reauthorized in a new run. Do not ignore the provider's requested delay.
                if (retryAfter && retryAfter !== "0") retry = false;
              }
              return reply;
            } catch (error) {
              retry = true;
              throw error;
            }
          },
        },
      );
      // The provider may finish its timeout while the reservation write is still in progress.
      await reservation?.catch(() => {});
      if (blocked) throw blocked;
      check(sent, result.status === "outbound_denied" ? "outbound_denied" : "live_not_sent", 4);
      const usage = result.usage;
      const overage =
        usage.budgetTokens > this.perCall.tokens ||
        usage.budgetCostNanoUsd > this.perCall.costNanoUsd ||
        usage.inputTokens + usage.cacheWriteInputTokens + usage.cacheReadInputTokens > metering.inputTokenCeiling ||
        usage.outputTokens > request.budget.maxOutputTokens;
      const replay =
        !overage && result.status === "ok" && response && !canonical(response).includes(access.apiKey)
          ? { requestDigest: call.requestDigest, response }
          : undefined;
      const body: Outcome = {
        attempt: contentDigest(attempt),
        status: result.status,
        usage,
        overage,
        liveReceipt: result.receipt,
        retry: !overage && retry,
        ...(replay ? { replay } : {}),
      };
      await atomic(prefix + ".result.json", { body, digest: contentDigest(body) });
      check(!overage, "provider_usage_overage", 4);
      if (replay) return replay;
      used = await this.ledger();
    }
    check(false, "live_attempts_exhausted", 4);
  }

  async report() {
    const ledger = await this.ledger();
    return {
      reservations: ledger.map(({ reservation, outcome }) => ({
        ...reservation,
        status: outcome?.status ?? "unknown",
        retry: outcome?.retry ?? false,
        observed: outcome?.usage ?? null,
        liveReceipt: outcome?.liveReceipt ?? null,
        recordingDigest: outcome?.replay ? sha256(canonical(outcome.replay)) : null,
      })),
      overage: ledger.some(({ outcome }) => outcome?.overage),
      reservedCostNanoUsd: ledger.length * this.perCall.costNanoUsd,
      reservedTokens: ledger.length * this.perCall.tokens,
      accountedCostNanoUsd: ledger.reduce(
        (total, { outcome }) => total + Math.max(this.perCall.costNanoUsd, outcome?.usage.budgetCostNanoUsd ?? 0),
        0,
      ),
      accountedTokens: ledger.reduce(
        (total, { outcome }) => total + Math.max(this.perCall.tokens, outcome?.usage.budgetTokens ?? 0),
        0,
      ),
    };
  }
}
