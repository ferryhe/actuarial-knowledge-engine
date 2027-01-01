import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createQuery, searchRecords } from "../../search/src/index.ts";
import { ask, replay, writeAnswer } from "../src/index.ts";
import type { AskOptions, AskRequest } from "../src/index.ts";
import { metering, model, response, syntheticSnapshot } from "./fixture.ts";

const primary = "The Coastal Board adopted flood rule 42 in Bluewater, effective 2027-05-01.";
const opposing = "Bluewater flood rule 42 adopted effective 2027-06-01";
const background =
  "Bluewater administrative overview for flood rule 42. The Bluewater flood technical reporting overview is available.";
const terms = "Bluewater 42 technical";

async function repeatedRule(t: TestContext, titleAccess: "public" | "private") {
  const prepared = await syntheticSnapshot(t, [primary, { title: opposing, text: background, titleAccess }]);
  const { scope, options } = prepared;
  const request: AskRequest = {
    version: 1,
    arm: "original-only",
    turnId: "duplicate-search",
    scope,
    question: "When does the adopted flood rule 42 take effect in Bluewater?",
  };
  const config: AskOptions = {
    ...options,
    now: () => 0,
    provider: {
      mode: "replay",
      model,
      metering,
      recording: ({ phase, requestDigest, data }) => {
        const pack = (value: unknown) => ({ requestDigest, response: response(value) });
        if (phase === "plan")
          return pack({
            intent: "narrative",
            counts: [],
            rounds: [
              { terms, selectors: [] },
              { terms: terms.toUpperCase(), selectors: [] },
            ],
          });
        const { original } = data as { original: { id: string; text: string }[] };
        const matched = original.find(({ text }) => text === primary);
        return pack({
          claims: matched
            ? [
                {
                  text: primary,
                  kind: "fact",
                  status: "confirmed",
                  dimensions: [],
                  citations: [{ evidence: matched.id, quote: "2027-05-01" }],
                },
              ]
            : [],
        });
      },
    },
    reviewer: {
      model,
      metering,
      recording: ({ requestDigest, review }) => {
        const { evidence } = JSON.parse(review.control) as { evidence: { id: string }[] };
        const originals = review.evidence.map(({ text }) => text);
        assert(originals.includes(primary));
        const conflict = originals.includes(opposing);
        if (titleAccess === "private") assert(!conflict);
        const sides = conflict
          ? evidence.filter((_, index) => [primary, opposing].includes(originals[index]))
          : evidence;
        return {
          requestDigest,
          response: response({
            verdict: conflict ? "conflicting" : "supported",
            reason: conflict
              ? "The two originals give competing dates for the adopted instrument."
              : "The reviewed original supports the date.",
            evidenceIds: sides.map(({ id }) => id),
          }),
        };
      },
    },
  };
  return { ...prepared, request, config };
}

test("normalized duplicate searches leave room for affordable opposing fields and keep real cap stops", async (t) => {
  const { scope, options, work, request, config } = await repeatedRule(t, "public");
  const query = createQuery({
    scope,
    trustedScope: scope,
    limits: { bytes: 1_000_000, pages: 0, hits: 8, sourceReads: 0 },
  });
  const native = await searchRecords(query, options.snapshot.originals, { text: terms, limit: 8 });
  assert.equal(native.status, "ok");
  assert.equal(native.value.nextOffset, null);
  assert.deepEqual(
    native.value.hits.map(({ ref, field }) => [ref, field]),
    [
      ["e7", "text"],
      ["e6", "text"],
    ],
  );

  const affordable = await ask(request, config);
  assert.equal(affordable.trace.stop, "conflict");
  assert.equal(affordable.trace.rounds, 1);
  assert.equal(affordable.trace.tools.filter(({ name }) => name === "searchRecords").length, 1);
  assert.deepEqual(
    affordable.trace.review.map(({ verdict }) => verdict),
    ["supported", "conflicting"],
  );
  assert.deepEqual(affordable.answer.answers, []);
  assert.deepEqual(
    affordable.evidence.map(({ receipt }) => [receipt.ref, receipt.field]),
    [
      ["e6", "text"],
      ["e7", "title"],
    ],
  );
  assert.equal((await replay(request, config, affordable.digest)).digest, affordable.digest);
  await writeAnswer(join(work, "repeated-conflict"), affordable, config);

  const tight = { ...request, budget: { toolCalls: 3 } };
  const capped = await ask(tight, config);
  assert.equal(capped.trace.stop, "tool_budget");
  assert.equal(capped.trace.rounds, 1);
  assert.deepEqual(
    capped.trace.tools.map(({ name }) => name),
    ["searchRecords", "readEvidence", "readEvidence"],
  );
  assert.equal(capped.answer.status, "partial");
  assert.deepEqual(
    capped.evidence.map(({ quote }) => quote),
    ["2027-05-01"],
  );
  assert.equal((await replay(tight, config, capped.digest)).digest, capped.digest);

  const restricted = await repeatedRule(t, "private");
  const repeated = await ask(restricted.request, restricted.config);
  assert.equal(repeated.trace.stop, "repeated_plan");
  assert.equal(repeated.trace.tools.filter(({ name }) => name === "searchRecords").length, 1);
  assert.deepEqual(
    repeated.trace.tools.slice(-2).map(({ status }) => status),
    ["denied", "denied"],
  );
  assert.deepEqual(
    repeated.evidence.map(({ quote }) => quote),
    ["2027-05-01"],
  );
});

test("bare timing demonstratives clarify or bind a unique anchor, while named documents stay independent", async (t) => {
  const letter = "EFRAG draft comment letter consultation responses are due on 2027-01-19.";
  const agenda = "EFRAG work agenda consultation closes on 2027-02-15.";
  const namedRule = "The Bluewater Coastal Flood Disclosure Rule takes effect on 2027-06-01.";
  const previous = "When do both EFRAG consultations close?";
  const named = "When does the Bluewater Coastal Flood Disclosure Rule take effect?";
  const exact = "When does the consultation in sample/e6 close?";
  const questions = ["When does that close?", "这个什么时候截止？", "When will this end?", "那这个何时截止？"];
  const { options, scope, work } = await syntheticSnapshot(t, [agenda, namedRule]);
  const plans: { question: string; prior?: string }[] = [];
  const config: AskOptions = {
    ...options,
    now: () => 0,
    provider: {
      model,
      metering,
      mode: "replay",
      recording: ({ requestDigest, phase, data }) => {
        const { question, priorReference, original } = data as {
          question: string;
          priorReference?: { ref: string };
          original?: { id: string; text: string }[];
        };
        const pack = (value: unknown) => ({ requestDigest, response: response(value) });
        if (phase === "plan") {
          plans.push({ question, prior: priorReference?.ref });
          const selectors =
            question === previous
              ? ["sample/e2", "sample/e6"]
              : question === named
                ? ["sample/e7"]
                : question === exact
                  ? ["sample/e6"]
                  : ["sample/" + (priorReference?.ref ?? "e2")];
          return pack({ intent: "narrative", rounds: [{ terms: "calcite", selectors }], counts: [] });
        }
        return pack({
          claims: original!.map(({ id, text }) => ({
            text,
            kind: "fact",
            status: text === namedRule ? "confirmed" : "consultation",
            dimensions: [],
            citations: [{ evidence: id, quote: text }],
          })),
        });
      },
    },
    reviewer: {
      model,
      metering,
      recording: ({ requestDigest, review }) => {
        const { assertion, evidence } = JSON.parse(review.control);
        const originals = review.evidence.map(({ text }) => text);
        assert(originals.some((text) => assertion.text.endsWith(text)));
        const applies =
          !questions.includes(assertion.dimensions.question) ||
          assertion.dimensions["question-reference"]?.startsWith("Direct subject sample/e2 ");
        return {
          requestDigest,
          response: response({
            verdict: applies ? "supported" : "unsupported",
            reason: applies
              ? "The original establishes the fact for the identified subject."
              : "The question's referent is unresolved.",
            evidenceIds: applies ? evidence.map(({ id }: { id: string }) => id) : [],
          }),
        };
      },
    },
  };
  const base = { version: 1, arm: "original-only", scope } as const;
  const multiple = await ask({ ...base, turnId: "both", question: previous }, config);
  assert.deepEqual(
    multiple.evidence.map(({ quote }) => quote),
    [letter, agenda],
  );
  assert.equal(multiple.context?.references.length, 2);

  for (const [index, question] of questions.entries()) {
    const request: AskRequest = { ...base, turnId: "ambiguous-" + index, question, context: multiple.context };
    const result = await ask(request, config);
    assert.equal(result.trace.stop, "ambiguous_reference");
    assert.deepEqual(
      [result.trace.tools, result.trace.providers, result.answer.answers, result.evidence],
      [[], [], [], []],
    );
    assert.equal((await replay(request, config, result.digest)).digest, result.digest);
    await writeAnswer(join(work, "bare-ambiguous-" + index), result, config);
  }
  assert.equal(plans.length, 1);

  const single = await ask(
    { ...base, turnId: "one", question: "When does the EFRAG draft comment letter close?" },
    config,
  );
  assert.equal(single.context?.references.length, 1);
  for (const [index, question] of questions.entries()) {
    const request: AskRequest = { ...base, turnId: "single-" + index, question, context: single.context };
    const result = await ask(request, config);
    assert.equal(result.trace.stop, "complete");
    assert.equal(result.trace.tools[0].name, "recheckReference");
    assert.equal(plans.at(-1)?.prior, "e2");
    assert.deepEqual(
      result.evidence.map(({ quote }) => quote),
      [letter],
    );
    assert.equal((await replay(request, config, result.digest)).digest, result.digest);
  }

  for (const [index, [question, expected]] of [
    [named, namedRule],
    [exact, agenda],
  ].entries()) {
    const result = await ask({ ...base, turnId: "named-" + index, question, context: multiple.context }, config);
    assert.equal(result.trace.stop, "complete");
    assert(!result.trace.tools.some(({ name }) => name === "recheckReference"));
    assert.equal(plans.at(-1)?.prior, undefined);
    assert.deepEqual(
      result.evidence.map(({ quote }) => quote),
      [expected],
    );
  }
});
