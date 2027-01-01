import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { ask, replay, writeAnswer } from "../src/index.ts";
import type { AskOptions, AskRequest } from "../src/index.ts";
import { metering, model, response, syntheticSnapshot } from "./fixture.ts";

const letter = "EFRAG's biodiversity draft comment letter consultation closes on 2027-01-19.";
const agenda = "EFRAG's work agenda public consultation closes on 2027-02-15.";
const comparison =
  "The work agenda consultation closes 27 days after the biodiversity draft comment letter consultation.";
const duplicate = "The biodiversity draft comment letter consultation's deadline is January 19, 2027.";
const single = "When does the EFRAG biodiversity consultation close?";
const pair = "When do EFRAG's biodiversity letter and work agenda consultations close?";
const twice = "State the EFRAG biodiversity letter deadline in two ways.";
const direct = "When does it close?";
const ordinary = "How does the EFRAG work agenda deadline compare to that one we just discussed?";

async function consultations(t: TestContext) {
  const prepared = await syntheticSnapshot(t, [letter + " " + agenda]);
  const bindings = new Map<string, string | undefined>();
  const options: AskOptions = {
    ...prepared.options,
    now: () => 0,
    provider: {
      mode: "replay",
      model,
      metering,
      recording: ({ requestDigest, phase, data }) => {
        const { question, priorReference, original } = data as {
          question: string;
          priorReference?: { ref: string };
          original?: { id: string; ref: string }[];
        };
        const comparing = question.includes("compare");
        const pack = (value: unknown) => ({ requestDigest, response: response(value) });
        if (phase === "plan") {
          bindings.set(question, priorReference?.ref);
          return pack(
            comparing && !priorReference
              ? { intent: "clarify", counts: [], rounds: [] }
              : { intent: "narrative", counts: [], rounds: [{ terms: "biodiversity", selectors: [] }] },
          );
        }
        const { id: evidence } = original!.find(({ ref }) => ref === "e6")!;
        const claims = comparing
          ? [{ text: comparison, quotes: [letter, agenda] }]
          : pair === question
            ? [
                { text: letter, quotes: [letter] },
                { text: agenda, quotes: [agenda] },
              ]
            : twice === question
              ? [
                  { text: letter, quotes: [letter] },
                  { text: duplicate, quotes: [letter] },
                ]
              : [{ text: letter, quotes: [letter] }];
        return pack({
          claims: claims.map(({ text, quotes }) => ({
            text,
            kind: "fact",
            status: "consultation",
            dimensions: [],
            citations: quotes.map((quote) => ({ evidence, quote })),
          })),
        });
      },
    },
    reviewer: {
      model,
      metering,
      recording: ({ requestDigest, review }) => {
        const { assertion, evidence } = JSON.parse(review.control);
        const source = review.evidence.map(({ text }) => text).join("\n");
        const ref = assertion.dimensions["question-reference"];
        const approved =
          assertion.text === comparison
            ? source.includes(letter) &&
              source.includes(agenda) &&
              ref?.startsWith("Prior subject for context sample/e6")
            : source.includes(assertion.text === duplicate ? letter : assertion.text) &&
              (assertion.dimensions.question !== direct || ref?.includes("bytes 0–" + Buffer.byteLength(letter)));
        return {
          requestDigest,
          response: response({
            verdict: approved ? "supported" : "unsupported",
            reason: "The exact original spans establish the applicable dates.",
            evidenceIds: approved ? evidence.map(({ id }: { id: string }) => id) : [],
          }),
        };
      },
    },
  };
  const base = { version: 1, scope: prepared.scope, arm: "original-only" } as const;
  return { ...prepared, base, options, bindings };
}

test("two approved spans of the same source remain distinct, while repeating one anchor stays unambiguous", async (t) => {
  const { base, options, work } = await consultations(t);
  const first = await ask({ ...base, turnId: "paired-source", question: pair }, options);
  assert.equal(first.trace.stop, "complete");
  assert.equal(new Set(first.evidence.map(({ receipt }) => receipt.sourceId)).size, 1);
  const offsets = [0, Buffer.byteLength(letter + " ")];
  assert.deepEqual(
    first.evidence.map(({ receipt }) => receipt.start),
    offsets,
  );
  const request: AskRequest = { ...base, turnId: "paired-followup", question: direct, context: first.context };
  const result = await ask(request, options);
  assert.equal(result.trace.stop, "ambiguous_reference");
  assert.deepEqual([result.answer.answers, result.evidence, result.trace.tools], [[], [], []]);
  assert.deepEqual(
    first.context?.references.map(({ start }) => start),
    offsets,
  );
  assert.equal((await replay(request, options, result.digest)).digest, result.digest);
  await writeAnswer(join(work, "ambiguous"), result, options);

  const repeated = await ask({ ...base, turnId: "duplicate-anchor", question: twice }, options);
  assert.equal(repeated.trace.stop, "complete");
  assert.equal(repeated.answer.answers.length, 2);
  assert.equal(repeated.context?.references.length, 1);
  const repeatRequest = { ...request, turnId: "duplicate-followup", context: repeated.context };
  const follow = await ask(repeatRequest, options);
  assert.equal(follow.trace.stop, "complete");
  assert.equal(follow.trace.tools[0].name, "recheckReference");
  assert.deepEqual(
    follow.evidence.map(({ quote }) => quote),
    [letter],
  );
  assert.equal((await replay(repeatRequest, options, follow.digest)).digest, follow.digest);
});

test("modified trailing comparisons carry the rechecked reference unless the operand names a source", async (t) => {
  const { base, options, bindings, work } = await consultations(t);
  const first = await ask({ ...base, turnId: "single", question: single }, options);
  assert.equal(first.trace.stop, "complete");
  assert.equal(first.context?.references.length, 1);
  for (const [index, question] of [
    ordinary,
    "How does the EFRAG work agenda deadline compare with that one mentioned earlier?",
  ].entries()) {
    const input: AskRequest = { ...base, turnId: "modified-" + index, question, context: first.context };
    const result = await ask(input, options);
    assert.equal(result.trace.stop, "complete");
    assert.equal(result.trace.tools[0].name, "recheckReference");
    assert.equal(bindings.get(question), "e6");
    assert.deepEqual(
      result.evidence.map(({ quote }) => quote),
      [letter, agenda],
    );
    assert.equal((await replay(input, options, result.digest)).digest, result.digest);
    await writeAnswer(join(work, "modified-" + index), result, options);
  }
  for (const [index, question] of [
    "How does the work agenda deadline compare to that one, in sample/e6?",
    "How does the EFRAG work agenda deadline compare to that one in the ISSB letter?",
  ].entries()) {
    const result = await ask({ ...base, turnId: "explicit-" + index, question, context: first.context }, options);
    assert.equal(bindings.get(question), undefined);
    assert(!result.trace.tools.some(({ name }) => name === "recheckReference"));
    assert.deepEqual(result.answer.answers, []);
  }
});
