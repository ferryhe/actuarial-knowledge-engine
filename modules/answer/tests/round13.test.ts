import assert from "node:assert/strict";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createQuery, searchRecords } from "../../search/src/index.ts";
import { ask, replay, writeAnswer } from "../src/index.ts";
import type { AskOptions, AskRequest } from "../src/index.ts";
import { metering, model, response, syntheticSnapshot } from "./fixture.ts";

const initial = "The Board adopted flood rule 42 in Bluewater, effective 2027-05-01.";
const competing = "Bluewater flood rule 42 adopted effective 2027-06-01";
const heading = "Bluewater flood reporting Rule 42";
const summary =
  "Bluewater administrative overview for flood rule 42. The Bluewater flood technical reporting overview is available.";
const terms = "Bluewater 42 technical";

async function rule(t: TestContext, fixtures: Parameters<typeof syntheticSnapshot>[1]) {
  const prepared = await syntheticSnapshot(t, fixtures);
  const { options, scope, work } = prepared;
  await rename(join(work, "wiki"), join(work, "detached-wiki"));
  const config: AskOptions = {
    ...options,
    now: () => 0,
    provider: {
      model,
      metering,
      mode: "replay",
      recording: ({ requestDigest, phase, data }) => {
        const pack = (value: unknown) => ({ requestDigest, response: response(value) });
        if (phase === "plan") return pack({ intent: "narrative", rounds: [{ terms, selectors: [] }], counts: [] });
        const { original } = data as { original: { id: string; text: string }[] };
        return pack({
          claims: [
            {
              text: initial,
              kind: "fact",
              status: "confirmed",
              dimensions: [],
              citations: [{ evidence: original.find(({ text }) => text === initial)!.id, quote: "2027-05-01" }],
            },
          ],
        });
      },
    },
    reviewer: {
      model,
      metering,
      recording: ({ requestDigest, review }) => {
        const { evidence } = JSON.parse(review.control) as { evidence: { id: string }[] };
        const originals = review.evidence.map(({ text }) => text);
        assert(originals.includes(initial));
        const conflict = originals.includes(competing);
        const sides = conflict ? evidence.filter((_, i) => [initial, competing].includes(originals[i])) : evidence;
        return {
          requestDigest,
          response: response({
            verdict: conflict ? "conflicting" : "supported",
            reason: conflict
              ? "Both notices give incompatible effective dates."
              : "The scoped field supports the date.",
            evidenceIds: sides.map(({ id }) => id),
          }),
        };
      },
    },
  };
  const request: AskRequest = {
    version: 1,
    arm: "original-only",
    turnId: "field-cap",
    scope,
    question: "When does the adopted flood rule 42 take effect in Bluewater?",
  };
  return { ...prepared, request, config };
}

test("a pending companion field limits the answer at the cap and an affordable title reveals both conflict sides", async (t) => {
  const { request, options, config, work } = await rule(t, [initial, { title: competing, text: summary }]);
  const { scope } = request;
  const query = createQuery({
    scope,
    trustedScope: scope,
    limits: { bytes: 1_000_000, pages: 0, hits: 8, sourceReads: 0 },
  });
  const hits = await searchRecords(query, options.snapshot.originals, { text: terms, limit: 8 });
  assert.equal(hits.status, "ok");
  assert.equal(hits.value.nextOffset, null);
  assert.deepEqual(
    hits.value.hits.map(({ ref, field }) => [ref, field]),
    [
      ["e7", "text"],
      ["e6", "text"],
    ],
  );

  const capped = { ...request, budget: { toolCalls: 3 } };
  const result = await ask(capped, config);
  assert.equal(result.trace.stop, "tool_budget");
  assert.equal(result.answer.status, "partial");
  assert.equal(result.answer.limitation?.code, "tool_budget");
  assert.equal(result.trace.tools.length, 3);
  assert.deepEqual(
    result.evidence.map(({ quote }) => quote),
    ["2027-05-01"],
  );
  assert.equal((await replay(capped, config, result.digest)).digest, result.digest);
  await writeAnswer(join(work, "capped-with-sibling"), result, config);

  const affordable = { ...request, budget: { toolCalls: 4 } };
  const enough = await ask(affordable, config);
  assert.equal(enough.trace.stop, "conflict");
  assert.equal(enough.trace.tools.length, 4);
  assert.deepEqual(enough.answer.answers, []);
  assert.deepEqual(
    enough.evidence.map(({ receipt }) => [receipt.ref, receipt.field]),
    [
      ["e6", "text"],
      ["e7", "title"],
    ],
  );
  assert.equal((await replay(affordable, config, enough.digest)).digest, enough.digest);
  await writeAnswer(join(work, "conflict-with-sibling"), enough, config);
});

test("an exactly full tool allowance can still complete when the companion read finished", async (t) => {
  for (const [rows, siblingStatus] of [
    [[{ title: heading, text: initial }], "ok"],
    [[initial], "denied"],
  ] as const) {
    const { request, config } = await rule(t, [...rows]);
    const result = await ask({ ...request, budget: { toolCalls: 3 } }, config);
    assert.equal(result.trace.stop, "complete");
    assert.equal(result.answer.status, "verified");
    assert.deepEqual(
      result.trace.tools.map(({ status }) => status),
      ["ok", "ok", siblingStatus],
    );
    assert.deepEqual(
      result.evidence.map(({ quote }) => quote),
      ["2027-05-01"],
    );
  }
});

test("ordinary definite English and demonstrative Chinese subjects require a unique prior consultation", async (t) => {
  const letter = "EFRAG draft comment letter consultation responses are due on 2027-01-19.";
  const agenda = "EFRAG work agenda consultation closes on 2027-02-15.";
  const other = "The Bluewater Coastal Flood Disclosure Rule takes effect on 2027-06-01.";
  const preceding = "When do the two EFRAG consultations close?";
  const english = "And when does the consultation close?";
  const chinese = "那这项咨询什么时候截止？";
  const named = "When does the rule on Bluewater coastal flood disclosures take effect?";
  const exact = "When does the consultation in sample/e6 close?";
  const { scope, options, work } = await syntheticSnapshot(t, [agenda, other]);
  const planned: { question: string; prior?: string }[] = [];
  const config: AskOptions = {
    ...options,
    now: () => 0,
    provider: {
      model,
      metering,
      mode: "replay",
      recording: ({ phase, requestDigest, data }) => {
        const pack = (value: unknown) => ({ requestDigest, response: response(value) });
        const { question, priorReference, original } = data as {
          question: string;
          priorReference?: { ref: string };
          original?: { id: string; text: string }[];
        };
        if (phase === "plan") {
          planned.push({ question, prior: priorReference?.ref });
          const selectors =
            question === preceding
              ? ["sample/e2", "sample/e6"]
              : question === named
                ? ["sample/e7"]
                : question === exact
                  ? ["sample/e6"]
                  : [priorReference ? "sample/" + priorReference.ref : "sample/e2"];
          return pack({ intent: "narrative", rounds: [{ terms: "zygomatic", selectors }], counts: [] });
        }
        return pack({
          claims: original!.map(({ id, text }) => ({
            text,
            kind: "fact",
            status: text === other ? "confirmed" : "consultation",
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
        if (assertion.dimensions["review-purpose"] === "counterevidence") {
          assert.deepEqual(originals.toSorted(), [letter, agenda].sort());
        }
        if ([english, chinese].includes(assertion.dimensions.question) && assertion.dimensions["question-reference"]) {
          assert.match(assertion.dimensions["question-reference"], /^Direct subject sample\/e2 /u);
        }
        return {
          requestDigest,
          response: response({
            verdict: "supported",
            reason: "The original verifies this date for its subject.",
            evidenceIds: evidence.map(({ id }: { id: string }) => id),
          }),
        };
      },
    },
  };
  const base = { version: 1, arm: "original-only", scope } as const;
  const prior = await ask({ ...base, turnId: "two", question: preceding }, config);
  assert.equal(prior.context?.references.length, 2);
  for (const [i, question] of [english, chinese, "When does it close?", "截止日期呢？"].entries()) {
    const request: AskRequest = { ...base, turnId: "ambiguous-" + i, question, context: prior.context };
    const ambiguous = await ask(request, config);
    assert.equal(ambiguous.trace.stop, "ambiguous_reference");
    assert.deepEqual(
      [ambiguous.trace.tools, ambiguous.trace.providers, ambiguous.answer.answers, ambiguous.evidence],
      [[], [], [], []],
    );
    assert.equal((await replay(request, config, ambiguous.digest)).digest, ambiguous.digest);
    await writeAnswer(join(work, "ambiguous-" + i), ambiguous, config);
  }
  assert.equal(planned.length, 1);

  for (const [i, [question, expected]] of [
    [named, other],
    [exact, agenda],
  ].entries()) {
    const explicit = await ask({ ...base, turnId: "standalone-" + i, question, context: prior.context }, config);
    assert.equal(explicit.trace.stop, "complete");
    assert.deepEqual(
      explicit.evidence.map(({ quote }) => quote),
      [expected],
    );
    assert(!explicit.trace.tools.some(({ name }) => name === "recheckReference"));
    assert.equal(planned.at(-1)?.prior, undefined);
  }

  const single = await ask(
    { ...base, turnId: "one", question: "When does the EFRAG draft letter consultation close?" },
    config,
  );
  assert.equal(single.context?.references.length, 1);
  for (const [i, question] of [english, chinese].entries()) {
    const follow = await ask({ ...base, turnId: "follow-" + i, question, context: single.context }, config);
    assert.equal(follow.trace.stop, "complete");
    assert.equal(follow.trace.tools[0].name, "recheckReference");
    assert.equal(planned.at(-1)?.prior, "e2");
    assert.deepEqual(
      follow.evidence.map(({ quote }) => quote),
      [letter],
    );
  }
});
