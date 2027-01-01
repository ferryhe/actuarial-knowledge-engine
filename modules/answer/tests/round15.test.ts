import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { ask, replay, writeAnswer } from "../src/index.ts";
import type { AskOptions, AskRequest } from "../src/index.ts";
import { metering, model, response, syntheticSnapshot } from "./fixture.ts";

const initial = "When does the ISSB consultation close?";
const named = "When does the EFRAG draft comment letter consultation close?";
const english = "How does the EFRAG deadline compare with the one we just discussed?";
const chinese = "与上一项咨询相比，EFRAG 的咨询截止日期差了几天？";
const comparison = "EFRAG closes 31 days before the ISSB consultation.";
const standalone = "How does the EFRAG deadline compare with the one in sample/e1?";
const oneDate = "ISSB consultation comments are due on 2027-02-19.";
const letterDate = "EFRAG draft comment letter consultation responses are due on 2027-01-19.";

test("preceding-item comparison operands recheck only the unique scoped original", async (t) => {
  const { scope, work, options } = await syntheticSnapshot(t);
  const plans: { question: string; ref?: string }[] = [];
  const config: AskOptions = {
    ...options,
    now: () => 0,
    provider: {
      model,
      metering,
      mode: "replay",
      recording: ({ phase, requestDigest, data }) => {
        const { question, priorReference, original } = data as {
          question: string;
          priorReference?: { ref: string };
          original?: { id: string; ref: string }[];
        };
        const comparing = [english, chinese, standalone].includes(question);
        const pack = (value: unknown) => ({ requestDigest, response: response(value) });
        if (phase === "plan") {
          plans.push({ question, ref: priorReference?.ref });
          if (comparing && question !== standalone && !priorReference)
            return pack({ intent: "clarify", counts: [], rounds: [] });
          const selectors =
            question === initial ? ["sample/e1"] : question === named ? ["sample/e2"] : ["sample/e1", "sample/e2"];
          return pack({ intent: "narrative", rounds: [{ terms: "calcite", selectors }], counts: [] });
        }
        const ref = (key: string, quote: string) => ({ evidence: original!.find((row) => row.ref === key)!.id, quote });
        const claim = (text: string, citations: ReturnType<typeof ref>[]) => ({
          text,
          kind: "fact",
          status: "consultation",
          dimensions: [],
          citations,
        });
        if (question === initial) return pack({ claims: [claim(oneDate, [ref("e1", oneDate)])] });
        if (question === named) return pack({ claims: [claim(letterDate, [ref("e2", letterDate)])] });
        return pack({
          claims: comparing
            ? [claim(comparison, [ref("e1", "2027-02-19"), ref("e2", "2027-01-19")])]
            : [claim(oneDate, [ref("e1", oneDate)]), claim(letterDate, [ref("e2", letterDate)])],
        });
      },
    },
    reviewer: {
      model,
      metering,
      recording: ({ requestDigest, review }) => {
        const { assertion, evidence } = JSON.parse(review.control);
        const originals = review.evidence.map(({ text }) => text).join("\n");
        const contextual = [english, chinese].includes(assertion.dimensions.question);
        if (assertion.text === comparison) {
          assert(originals.includes(oneDate) && originals.includes(letterDate));
          if (contextual)
            assert.match(assertion.dimensions["question-reference"], /^Prior subject for context sample\/e1 /u);
          else assert.equal(assertion.dimensions["question-reference"], undefined);
        } else {
          assert([oneDate, letterDate].some((text) => assertion.text.endsWith(text) && originals.includes(text)));
        }
        return {
          requestDigest,
          response: response({
            verdict: "supported",
            reason: "The originals verify the relevant consultation dates.",
            evidenceIds: evidence.map(({ id }: { id: string }) => id),
          }),
        };
      },
    },
  };

  const base = { version: 1, arm: "original-only", scope } as const;
  const prior = await ask({ ...base, turnId: "single", question: initial }, config);
  assert.deepEqual(
    prior.evidence.map(({ receipt }) => receipt.ref),
    ["e1"],
  );
  for (const [index, question] of [english, chinese].entries()) {
    const request: AskRequest = { ...base, turnId: "contextual-" + index, question, context: prior.context };
    const result = await ask(request, config);
    assert.equal(result.trace.stop, "complete");
    assert.equal(result.trace.tools[0].name, "recheckReference");
    assert.equal(plans.at(-1)?.ref, "e1");
    assert.deepEqual(
      result.evidence.map(({ receipt }) => receipt.ref),
      ["e1", "e2"],
    );
    assert.deepEqual(
      result.trace.review.map(({ verdict }) => verdict),
      ["supported"],
    );
    assert.equal((await replay(request, config, result.digest)).digest, result.digest);
    await writeAnswer(join(work, "contextual-" + index), result, config);
  }

  const pair = await ask({ ...base, turnId: "pair", question: "When do both consultations close?" }, config);
  assert.equal(pair.context?.references.length, 2);
  for (const question of [english, chinese]) {
    const result = await ask({ ...base, turnId: "multiple", question, context: pair.context }, config);
    assert.equal(result.trace.stop, "ambiguous_reference");
    assert.deepEqual(
      [result.trace.tools, result.trace.providers, result.answer.answers, result.evidence],
      [[], [], [], []],
    );
  }

  const explicit = await ask({ ...base, turnId: "exact", question: standalone, context: pair.context }, config);
  assert.equal(explicit.trace.stop, "complete");
  assert(!explicit.trace.tools.some(({ name }) => name === "recheckReference"));
  assert.equal(plans.at(-1)?.ref, undefined);

  const newTopic = await ask({ ...base, turnId: "other", question: named, context: pair.context }, config);
  assert.equal(newTopic.trace.stop, "complete");
  assert(!newTopic.trace.tools.some(({ name }) => name === "recheckReference"));
  assert.deepEqual(
    newTopic.evidence.map(({ receipt }) => receipt.ref),
    ["e2"],
  );
});

test("invalid exact citations use one scoped repair and spend independent review only on fully grounded claims", async (t) => {
  const { scope, work, options } = await syntheticSnapshot(t);
  const iso = "2027-02-19";
  const localized = "February 19, 2027";
  const modes = ["repair", "partial-set", "still-invalid", "outage", "budget"] as const;
  const calls = { phase: [] as string[], reviews: 0 };
  const config = (mode: (typeof modes)[number]): AskOptions => ({
    ...options,
    now: () => 0,
    provider: {
      model,
      metering,
      mode: "replay",
      recording: ({ phase, requestDigest, data }) => {
        const pack = (value: unknown) => ({ requestDigest, response: response(value) });
        calls.phase.push(phase);
        if (phase === "plan")
          return pack({ intent: "narrative", rounds: [{ terms: "ISSB", selectors: ["sample/e1"] }], counts: [] });
        const { original, verdict } = data as { original: { id: string }[]; verdict?: string };
        const exact = mode === "outage" || (phase === "repair" && mode !== "still-invalid");
        if (phase === "repair") assert.equal(verdict, "unsupported");
        const citations = [{ evidence: original[0].id, quote: exact ? iso : localized }];
        if (mode === "partial-set" && phase === "draft") citations.push({ evidence: original[0].id, quote: iso });
        return pack({
          claims: [
            {
              text: "The ISSB consultation closes on " + localized + ".",
              kind: "fact",
              status: "consultation",
              dimensions: [],
              citations,
            },
          ],
        });
      },
    },
    reviewer: {
      model,
      metering,
      recording: ({ requestDigest, review }) => {
        calls.reviews++;
        if (mode === "outage") return;
        const { assertion, evidence } = JSON.parse(review.control) as {
          assertion: { text: string };
          evidence: { id: string; field: string; start: number; end: number }[];
        };
        assert.equal(assertion.text, "The ISSB consultation closes on " + localized + ".");
        assert.match(review.evidence[0].text, /2027-02-19/u);
        assert.equal(evidence[0].end - evidence[0].start, Buffer.byteLength(iso));
        assert.equal(evidence[0].field, "text");
        assert.equal(evidence.length, 1);
        return {
          requestDigest,
          response: response({
            verdict: "supported",
            reason: "The exact original field gives the reported date.",
            evidenceIds: evidence.map(({ id }) => id),
          }),
        };
      },
    },
  });

  for (const mode of modes) {
    const configForMode = config(mode);
    const request: AskRequest = {
      version: 1,
      turnId: mode,
      question: initial,
      arm: "original-only",
      scope,
      ...(mode === "budget" ? { budget: { maxTotalTokens: 8450 } } : {}),
    };
    calls.phase.length = 0;
    calls.reviews = 0;
    const result = await ask(request, configForMode);
    assert.deepEqual(calls.phase, mode === "outage" ? ["plan", "draft"] : ["plan", "draft", "repair"]);
    assert.equal(result.trace.repairs, mode === "outage" ? 0 : 1);
    if (mode === "repair" || mode === "partial-set") {
      assert.equal(result.trace.stop, "complete");
      assert.equal(calls.reviews, 1);
      assert.deepEqual(
        result.trace.review.map(({ verdict }) => verdict),
        ["supported"],
      );
      assert.deepEqual(
        result.evidence.map(({ quote }) => quote),
        [iso],
      );
      assert.equal((await replay(request, configForMode, result.digest)).digest, result.digest);
      await writeAnswer(join(work, mode), result, configForMode);
    } else {
      const stop = mode === "outage" ? "review_unavailable" : mode === "budget" ? "provider_budget" : "unsupported";
      assert.equal(result.trace.stop, stop);
      assert.equal(calls.reviews, mode === "outage" ? 1 : 0);
      assert.deepEqual(
        result.trace.review.map(({ verdict }) => verdict),
        mode === "outage" ? ["unavailable"] : [],
      );
      assert.deepEqual(
        [result.answer.answers, result.answer.labels, result.evidence, result.context],
        [[], [], [], null],
      );
    }
  }
});
