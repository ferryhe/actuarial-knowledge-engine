import type { Limits, ProviderCall, Usage, WorkLimits } from "./types.ts";

export class ChatError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export const natural = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
export const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
export const exact = (value: unknown, keys: string[]): value is Record<string, unknown> =>
  object(value) && Object.keys(value).every((key) => keys.includes(key));
export const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export const handle = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{48}$/u.test(value);

type Counter = { key: string; period: number; value: number };
export function budget(now: () => number) {
  // shortcut: one server process per budget, use a shared durable ledger before scaling out or requiring restart persistence.
  const rates = new Map<string, Counter>();
  const daily = new Map<string, Counter>();
  const active = new Map<string, number>();

  function counter(map: Map<string, Counter>, key: string, period: number) {
    const id = key + "\0" + period;
    let count = map.get(id);
    if (!count) {
      count = { key, period, value: 0 };
      map.set(id, count);
    }
    return count;
  }

  function sweep() {
    const time = now();
    for (const [key, count] of rates) if (count.period < Math.floor(time / 60000)) rates.delete(key);
    for (const [key, count] of daily) if (count.period < Math.floor(time / 86400000)) daily.delete(key);
  }

  function rate(key: string, limit: number) {
    const count = counter(rates, key, Math.floor(now() / 60000));
    if (count.value >= limit) throw new ChatError("rate");
    count.value++;
  }

  function reserve(keys: readonly [string, Limits][], limit: Readonly<WorkLimits>, signal: AbortSignal) {
    const day = Math.floor(now() / 86400000);
    const slots = keys.map(([key, limits]) => ({ key, limits, count: counter(daily, key, day) }));
    if (
      slots.some(
        ({ key, count, limits }) =>
          (active.get(key) ?? 0) >= limits.concurrent || limit.maxCostNanoUsd > limits.dailyNanoUsd - count.value,
      )
    )
      throw new ChatError("budget");
    for (const { key, count } of slots) {
      count.value += limit.maxCostNanoUsd;
      active.set(key, (active.get(key) ?? 0) + 1);
    }
    const usage: Usage = { tokens: 0, costNanoUsd: 0 };
    let calls = 0;
    let pending: Promise<void> | undefined;
    let finishing: Promise<void> | undefined;
    let sealed = false;
    const exceeded = () => usage.tokens > limit.maxTokens || usage.costNanoUsd > limit.maxCostNanoUsd;
    const call: ProviderCall = async (operation) => {
      signal.throwIfAborted();
      if (sealed || pending) throw new ChatError("budget");
      const remaining = Object.freeze({
        ...limit,
        maxTokens: limit.maxTokens - usage.tokens,
        maxCostNanoUsd: limit.maxCostNanoUsd - usage.costNanoUsd,
      });
      if (!remaining.maxTokens || !remaining.maxCostNanoUsd) throw new ChatError("budget");
      calls++;
      const settled = Promise.withResolvers<void>();
      pending = settled.promise;
      let metered = false;
      try {
        const { usage: measured, value } = await operation(remaining, signal);
        if (!natural(measured?.tokens) || !natural(measured?.costNanoUsd)) throw new ChatError("provider");
        usage.tokens += measured.tokens;
        usage.costNanoUsd += measured.costNanoUsd;
        metered = true;
        if (exceeded()) {
          void finish();
          throw new ChatError("provider");
        }
        return value;
      } catch (error) {
        if (!metered) {
          // A started operation without conclusive billing consumes its entire remaining reservation.
          usage.tokens = limit.maxTokens;
          usage.costNanoUsd = limit.maxCostNanoUsd;
        }
        throw error;
      } finally {
        pending = undefined;
        settled.resolve();
      }
    };
    function finish() {
      sealed = true;
      return (finishing ??= (async () => {
        if (pending) await pending;
        for (const { key, count } of slots) {
          count.value += usage.costNanoUsd - limit.maxCostNanoUsd;
          const left = active.get(key)! - 1;
          if (left) active.set(key, left);
          else active.delete(key);
        }
      })());
    }
    return {
      call,
      metrics: (): { calls: number; usage: Usage } => ({
        calls,
        usage: pending ? { tokens: limit.maxTokens, costNanoUsd: limit.maxCostNanoUsd } : { ...usage },
      }),
      finish,
      exceeded,
    };
  }

  return { rate, reserve, sweep };
}
