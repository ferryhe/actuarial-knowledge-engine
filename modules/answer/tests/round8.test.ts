import assert from "node:assert/strict";
import { join } from "node:path";
import { rename } from "node:fs/promises";
import { test } from "node:test";
import { createQuery, searchRecords } from "../../search/src/index.ts";
import { ask, replay, writeAnswer } from "../src/index.ts";
import type { AskOptions, AskRequest } from "../src/index.ts";
import { metering, model, response, syntheticSnapshot } from "./fixture.ts";

const title = "ISSB Biodiversity Disclosure Consultation";
const body = "Comments close on 2027-02-23.";
const officialTitle = "The official title is ISSB Biodiversity Disclosure Consultation.";
const deadline = "The ISSB consultation closes on 2027-02-23.";
const terms = "Biodiversity Disclosure";

test("original-only official title comes from the matched field with the Wiki physically detached", async (t) => {
  const prepared = await syntheticSnapshot(t, [{ title, text: body }]);
  const { scope, work } = prepared;
  const query = createQuery({
    scope,
    trustedScope: scope,
    limits: { bytes: 1_000_000, hits: 8, pages: 0, sourceReads: 0 },
  });
  const native = await searchRecords(query, prepared.options.snapshot.originals, { text: terms, limit: 8 });
  assert.equal(native.status, "ok");
  assert.deepEqual(
    native.value.hits.map(({ ref, field }) => [ref, field]),
    [["e6", "title"]],
  );
  await rename(join(work, "wiki"), join(work, "detached-wiki"));

  const draftedFields: string[][] = [];
  const options: AskOptions = {
    ...prepared.options,
    now: () => 0,
    provider: {
      mode: "replay",
      model,
      metering,
      recording: ({ phase, requestDigest, data }) => {
        const pack = (value: unknown) => ({ requestDigest, response: response(value) });
        if (phase === "plan") return pack({ intent: "narrative", rounds: [{ terms, selectors: [] }], counts: [] });
        const { question, original } = data as {
          question: string;
          original: { id: string; field: string; text: string }[];
        };
        if (phase === "draft") draftedFields.push(original.map(({ field }) => field));
        const titleQuestion = question.startsWith("What is");
        const row = original.find(({ text }) => text === (titleQuestion ? title : body));
        return pack({
          claims: row
            ? [
                {
                  text: titleQuestion ? officialTitle : deadline,
                  kind: "fact",
                  status: "consultation",
                  dimensions: [],
                  citations: [{ evidence: row.id, quote: row.text }],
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
        const { assertion, evidence } = JSON.parse(review.control);
        const comparing = assertion.dimensions["review-purpose"] === "counterevidence";
        const expected = assertion.text === officialTitle ? title : body;
        assert.deepEqual(
          review.evidence.map(({ text }) => text),
          comparing ? [body, title] : [expected],
        );
        assert(comparing ? assertion.text.endsWith(deadline) : [officialTitle, deadline].includes(assertion.text));
        return {
          requestDigest,
          response: response({
            verdict: "supported",
            reason: comparing
              ? "The title identifies the consultation and gives no competing deadline."
              : "The cited original field states the fact.",
            evidenceIds: evidence.map(({ id }: { id: string }) => id),
          }),
        };
      },
    },
  };
  const request: AskRequest = {
    version: 1,
    turnId: "title",
    arm: "original-only",
    scope,
    budget: { toolCalls: 2 },
    question: "What is the official title of the ISSB biodiversity disclosure consultation?",
  };
  const result = await ask(request, options);
  assert.equal(result.trace.stop, "tool_budget");
  assert.equal(result.answer.status, "partial");
  assert.equal(result.trace.wiki, "detached");
  assert.equal(result.trace.tools.length, 2);
  assert.deepEqual(draftedFields.at(-1), ["title"]);
  assert.deepEqual(
    result.evidence.map(({ receipt, quote }) => [receipt.field, quote]),
    [["title", title]],
  );
  assert.deepEqual(
    result.trace.review.map(({ verdict }) => verdict),
    ["supported"],
  );
  assert.equal((await replay(request, options, result.digest)).digest, result.digest);
  await writeAnswer(join(work, "verified-title"), result, options);

  const dateRequest: AskRequest = {
    ...request,
    turnId: "body-supplement",
    budget: { toolCalls: 3 },
    question: "When does the ISSB biodiversity disclosure consultation close?",
  };
  const dateResult = await ask(dateRequest, options);
  assert.equal(dateResult.trace.stop, "complete");
  assert.equal(dateResult.trace.tools.length, 3);
  assert.deepEqual(draftedFields.at(-1), ["title", "text"]);
  assert.deepEqual(
    dateResult.evidence.map(({ receipt, quote }) => [receipt.field, quote]),
    [["text", body]],
  );
  assert.equal((await replay(dateRequest, options, dateResult.digest)).digest, dateResult.digest);

  const clippedRequest = { ...dateRequest, budget: { toolCalls: 2 } };
  const clipped = await ask(clippedRequest, options);
  assert.equal(clipped.trace.stop, "tool_budget");
  assert.equal(clipped.trace.tools.length, 2);
  assert.deepEqual([clipped.answer.answers, clipped.evidence], [[], []]);
});

test("title body supplements leave the fourth native match in the required tool window", async (t) => {
  const lowerMatches = [
    "Biodiversity includes the field surveys described here.",
    "Disclosure is discussed in a separate note.",
    "Biodiversity matters to the local planning board.",
  ];
  const { scope, options } = await syntheticSnapshot(t, [{ title, text: body }, ...lowerMatches]);
  const query = createQuery({
    scope,
    trustedScope: scope,
    limits: { bytes: 1_000_000, hits: 8, pages: 0, sourceReads: 0 },
  });
  const native = await searchRecords(query, options.snapshot.originals, { text: terms, limit: 8 });
  assert.equal(native.status, "ok");
  const expected = native.value.hits.map(({ ref, field }) => [ref, field]);
  assert.equal(expected.length, 4);
  assert.deepEqual(expected[0], ["e6", "title"]);

  const drafts: string[][][] = [];
  const result = await ask(
    {
      version: 1,
      turnId: "four-real-matches",
      question: "Summarize the records about biodiversity disclosure.",
      scope,
      arm: "original-only",
      budget: { toolCalls: 5 },
    },
    {
      ...options,
      now: () => 0,
      provider: {
        model,
        metering,
        mode: "replay",
        recording: ({ phase, requestDigest, data }) => {
          if (phase === "plan")
            return {
              requestDigest,
              response: response({ intent: "narrative", rounds: [{ terms, selectors: [] }], counts: [] }),
            };
          const { original } = data as { original: { ref: string; field: string }[] };
          if (phase === "draft") drafts.push(original.map(({ ref, field }) => [ref, field]));
          return { requestDigest, response: response({ claims: [] }) };
        },
      },
    },
  );
  assert.equal(result.trace.tools.length, 5);
  assert.deepEqual(drafts, [expected]);
  assert.deepEqual(result.evidence, []);
});
