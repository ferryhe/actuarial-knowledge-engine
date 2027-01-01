import { count, object } from "./schema.ts";
import type { Metering, Usage } from "./types.ts";

export function emptyUsage(): Usage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    cacheWrite5mInputTokens: 0,
    cacheWrite1hInputTokens: 0,
    reportedTokens: 0,
    reportedCostNanoUsd: 0,
    usageUnknownAttempts: 0,
    costUnknownAttempts: 0,
    budgetTokens: 0,
    budgetCostNanoUsd: 0,
  };
}

export function reservation(metering: Metering, maxOutputTokens: number) {
  const { inputTokenCeiling, nanoUsdPerToken: rates } = metering;
  if (
    !count(inputTokenCeiling) ||
    inputTokenCeiling === 0 ||
    !object(rates) ||
    ![rates.input, rates.output, rates.cacheRead, rates.cacheWrite5m, rates.cacheWrite1h].every(count)
  ) {
    throw new Error("invalid metering");
  }
  const tokens = inputTokenCeiling + maxOutputTokens;
  const cost =
    inputTokenCeiling * Math.max(rates.input, rates.cacheRead, rates.cacheWrite5m, rates.cacheWrite1h) +
    maxOutputTokens * rates.output;
  if (!count(tokens) || !count(cost)) throw new Error("invalid reservation");
  return { tokens, cost };
}

function observed(body: unknown, rates: Metering["nanoUsdPerToken"]) {
  if (!object(body) || !object(body.usage)) return;
  const { input_tokens: input, output_tokens: output, cache_creation: split } = body.usage;
  const read = body.usage.cache_read_input_tokens ?? 0;
  const five = object(split) ? split.ephemeral_5m_input_tokens : 0;
  const hour = object(split) ? split.ephemeral_1h_input_tokens : 0;
  if (
    !count(input) ||
    !count(output) ||
    !count(read) ||
    !count(five) ||
    !count(hour) ||
    (split != null && !object(split))
  )
    return;
  const write = body.usage.cache_creation_input_tokens ?? five + hour;
  if (!count(write) || (object(split) && write !== five + hour)) return;
  const tokens = input + output + read + write;
  const reportedCost =
    input * rates.input +
    output * rates.output +
    read * rates.cacheRead +
    five * rates.cacheWrite5m +
    hour * rates.cacheWrite1h;
  const unsplit = write - five - hour;
  const cost = reportedCost + unsplit * Math.max(rates.cacheWrite5m, rates.cacheWrite1h);
  if (!count(tokens) || !count(cost)) return;
  return { input, output, read, write, five, hour, tokens, reportedCost, cost, unsplit };
}

export function account(usage: Usage, reserved: { tokens: number; cost: number }, metering: Metering, body?: unknown) {
  const actual = observed(body, metering.nanoUsdPerToken);
  if (!actual) {
    usage.usageUnknownAttempts++;
    usage.costUnknownAttempts++;
    usage.budgetTokens += reserved.tokens;
    usage.budgetCostNanoUsd += reserved.cost;
    return false;
  }
  usage.inputTokens += actual.input;
  usage.outputTokens += actual.output;
  usage.cacheReadInputTokens += actual.read;
  usage.cacheWriteInputTokens += actual.write;
  usage.cacheWrite5mInputTokens += actual.five;
  usage.cacheWrite1hInputTokens += actual.hour;
  usage.reportedTokens += actual.tokens;
  usage.reportedCostNanoUsd += actual.reportedCost;
  if (actual.unsplit > 0) usage.costUnknownAttempts++;
  usage.budgetTokens += actual.tokens;
  usage.budgetCostNanoUsd += actual.cost;
  return true;
}
