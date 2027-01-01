import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { ask, replay, writeAnswer } from "../src/index.ts";
import type { AskOptions, AskRequest } from "../src/index.ts";
import { metering, model, response, syntheticSnapshot } from "./fixture.ts";

const lead = "气候咨询。 ";
const letter = "EFRAG's biodiversity consultation closes on 2027-01-19.";
const agenda = "EFRAG's work agenda consultation closes on 2027-02-15.";
const issb = "ISSB consultation comments are due on 2027-02-19.";
const comparison = "The EFRAG work agenda closes four days before the ISSB consultation.";
const letterComparison = "The EFRAG biodiversity consultation closes before its work agenda consultation.";
const letterStart = Buffer.byteLength(lead);
const agendaStart = Buffer.byteLength(lead + letter + " ");
const named = "When does the EFRAG work agenda consultation close?";
const pair = "When do both EFRAG consultations close?";
const direct = "When does that consultation close?";
const unnamed = "And the closing date?";
const chinese = "EFRAG 工作计划的截止日期与它相比如何？";
const english = "How does the EFRAG work agenda deadline compare to it?";
const namedComparison = "EFRAG 工作计划的截止日期与 ISSB 咨询的截止日期相比如何？";
const possessive = "EFRAG 意见函的截止日期与它的工作计划截止日期相比如何？";

async function consultations(t: TestContext, { reverse = false, wrong = false } = {}) {
  const prepared = await syntheticSnapshot(t, [lead + letter + " " + agenda]);
  const planned = new Map<string, { ref: string; start: number } | undefined>();
  const applicable = new Map<string, string | undefined>();
  const options: AskOptions = {
    ...prepared.options,
    now: () => 0,
    provider: {
      mode: "replay",
      model,
      metering,
      recording: ({ phase, requestDigest, data }) => {
        const { question, priorReference, original } = data as {
          question: string;
          priorReference?: { ref: string; start: number };
          original?: { id: string; ref: string }[];
        };
        const pack = (value: unknown) => ({ requestDigest, response: response(value) });
        const comparing = /相比|对比|compare/u.test(question);
        const namedComparand = question === namedComparison || question === possessive;
        if (phase === "plan") {
          planned.set(question, priorReference);
          if (comparing && !namedComparand && !priorReference)
            return pack({ intent: "clarify", rounds: [], counts: [] });
          const selectors =
            comparing && question !== possessive
              ? ["sample/e1", "sample/e6"]
              : question === "When does ISSB close?"
                ? ["sample/e1"]
                : ["sample/e6"];
          return pack({ intent: "narrative", rounds: [{ terms: "zygomatic", selectors }], counts: [] });
        }
        const cite = (ref: string, quote: string) => ({
          evidence: original!.find((row) => row.ref === ref)!.id,
          quote,
        });
        const claim = (text: string, citations: ReturnType<typeof cite>[]) => ({
          text,
          kind: "fact",
          status: "consultation",
          dimensions: [],
          citations,
        });
        if (question === possessive)
          return pack({ claims: [claim(letterComparison, [cite("e6", letter), cite("e6", agenda)])] });
        if (comparing) return pack({ claims: [claim(comparison, [cite("e1", issb), cite("e6", agenda)])] });
        if (question === "When does ISSB close?") return pack({ claims: [claim(issb, [cite("e1", issb)])] });
        const selected = wrong ? letter : priorReference?.start === letterStart ? letter : agenda;
        const quotes = question === pair ? (reverse ? [agenda, letter] : [letter, agenda]) : [selected];
        return pack({ claims: quotes.map((quote) => claim(quote, [cite("e6", quote)])) });
      },
    },
    reviewer: {
      model,
      metering,
      recording: ({ requestDigest, review }) => {
        const { assertion, evidence } = JSON.parse(review.control);
        const { question, "question-reference": reference } = assertion.dimensions;
        applicable.set(question, reference);
        const original = review.evidence.map(({ text }) => text);
        const approved =
          assertion.text === comparison
            ? original.some((text) => text.includes(issb)) &&
              original.some((text) => text.includes(agenda)) &&
              (question === namedComparison || reference?.startsWith("Prior subject for context sample/e1"))
            : assertion.text === letterComparison
              ? original.some((text) => text.includes(letter)) &&
                original.some((text) => text.includes(agenda)) &&
                !reference
              : original.some((text) => text.includes(assertion.text)) &&
                (!reference?.startsWith("Direct subject") ||
                  (assertion.text === agenda && reference.includes("bytes " + agendaStart + "–")));
        return {
          requestDigest,
          response: response({
            verdict: approved ? "supported" : "unsupported",
            reason: "The supplied original language establishes the date for this subject.",
            evidenceIds: approved ? evidence.map(({ id }: { id: string }) => id) : [],
          }),
        };
      },
    },
  };
  return {
    base: { version: 1, arm: "original-only", scope: prepared.scope } as const,
    options,
    planned,
    applicable,
    work: prepared.work,
  };
}

test("an ambiguous demonstrative and an unnamed fallback stop in either prior span order", async (t) => {
  for (const reverse of [false, true]) {
    const { base, options, work } = await consultations(t, { reverse });
    const prior = await ask({ ...base, turnId: "pair", question: pair }, options);
    assert.equal(prior.trace.stop, "complete");
    assert.deepEqual(
      prior.context?.references.map(({ start }) => start),
      reverse ? [agendaStart, letterStart] : [letterStart, agendaStart],
    );

    for (const [index, question] of [direct, unnamed].entries()) {
      const request: AskRequest = { ...base, turnId: "ambiguous-" + index, question, context: prior.context };
      const result = await ask(request, options);
      assert.equal(result.trace.stop, "ambiguous_reference");
      assert.deepEqual(
        [result.answer.answers, result.evidence, result.trace.tools, result.trace.providers],
        [[], [], [], []],
      );
      assert.equal((await replay(request, options, result.digest)).digest, result.digest);
      await writeAnswer(join(work, "ambiguous-" + index), result, options);
    }

    const explicit = await ask({ ...base, turnId: "new", question: named, context: prior.context }, options);
    assert.equal(explicit.trace.stop, "complete");
    assert.deepEqual(
      explicit.evidence.map(({ quote }) => quote),
      [agenda],
    );
    assert(!explicit.trace.tools.some(({ name }) => name === "recheckReference"));
  }
});

test("an ordinary demonstrative with one anchor stays exact and blocks a wrong-only original span", async (t) => {
  const { base, options, applicable } = await consultations(t);
  const first = await ask({ ...base, turnId: "agenda", question: named }, options);
  assert.deepEqual(
    first.context?.references.map(({ start }) => start),
    [agendaStart],
  );
  const request = { ...base, turnId: "one", question: direct, context: first.context };
  const result = await ask(request, options);
  assert.equal(result.trace.stop, "complete");
  assert.equal(result.trace.tools[0].name, "recheckReference");
  assert.deepEqual(
    result.evidence.map(({ quote }) => quote),
    [agenda],
  );
  assert.match(applicable.get(direct) ?? "", /^Direct subject sample\/e6 text bytes 72–/u);

  const mistaken = await consultations(t, { wrong: true });
  const unsupported = await ask(request, mistaken.options);
  assert.equal(unsupported.trace.stop, "unsupported");
  assert.deepEqual([unsupported.answer.answers, unsupported.evidence], [[], []]);
  assert.equal((await replay(request, mistaken.options, unsupported.digest)).digest, unsupported.digest);
});

test("Chinese comparisons recheck a separate pronoun operand and leave named or possessive operands independent", async (t) => {
  const { base, options, planned, applicable, work } = await consultations(t);
  const first = await ask({ ...base, turnId: "issb", question: "When does ISSB close?" }, options);
  assert.equal(first.trace.stop, "complete");
  const followUp = { ...base, context: first.context };
  for (const [index, question] of [english, chinese, "EFRAG 工作计划的截止日期跟它对比如何？"].entries()) {
    const request = { ...followUp, turnId: "compare-" + index, question };
    const result = await ask(request, options);
    assert.equal(result.trace.stop, "complete");
    assert.equal(result.trace.tools[0].name, "recheckReference");
    assert.equal(planned.get(question)?.ref, "e1");
    assert.match(applicable.get(question) ?? "", /^Prior subject for context sample\/e1 text bytes /u);
    assert.deepEqual(
      result.evidence.map(({ quote }) => quote),
      [issb, agenda],
    );
    assert.equal((await replay(request, options, result.digest)).digest, result.digest);
    await writeAnswer(join(work, "compare-" + index), result, options);
  }

  for (const [index, question] of [namedComparison, possessive].entries()) {
    const separate = await ask({ ...followUp, turnId: "named-compare-" + index, question }, options);
    assert.equal(separate.trace.stop, "complete");
    assert.deepEqual(
      separate.evidence.map(({ quote }) => quote),
      question === possessive ? [letter, agenda] : [issb, agenda],
    );
    assert(!separate.trace.tools.some(({ name }) => name === "recheckReference"));
    assert.equal(planned.get(question), undefined);
    assert.equal(applicable.get(question), undefined);
  }
});
