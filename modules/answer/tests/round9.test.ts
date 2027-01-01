import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createQuery, readEvidence, searchRecords } from "../../search/src/index.ts";
import { ask, replay, writeAnswer } from "../src/index.ts";
import type { AskOptions, AskRequest } from "../src/index.ts";
import { makeScopeIndex, metering, model, response, syntheticSnapshot } from "./fixture.ts";

const title = "Climate Metrics Technical Consultation";
const privateBody = "The internal memorandum contains a private date of 2027-02-23.";
const publicTitle = "Climate Scenario Calendar Consultation";
const publicBody = "The public consultation closes on 2027-03-08.";
const titleClaim = "The official title is Climate Metrics Technical Consultation.";
const dateClaim = "The consultation closes on 2027-03-08.";

test("exact selectors recover an authorized field when the body is outside the scope", async (t) => {
  const { scope, sources, options, work } = await syntheticSnapshot(t, [
    { title, text: privateBody, textAccess: "private" },
    { title: publicTitle, text: publicBody },
  ]);
  const query = createQuery({
    scope,
    trustedScope: scope,
    limits: { bytes: 1_000_000, pages: 0, hits: 6, sourceReads: 2 },
  });
  const terms = "Metrics Technical";
  const hits = await searchRecords(query, options.snapshot.originals, { text: terms, limit: 6 });
  assert.equal(hits.status, "ok");
  assert.deepEqual(
    hits.value.hits.map(({ ref, field }) => [ref, field]),
    [["e6", "title"]],
  );
  const privateRead = await readEvidence(query, options.snapshot.originals, {
    selector: { sourceId: sources[5].id },
    field: "text",
  });
  assert.equal(privateRead.status, "denied");
  assert.equal(privateRead.reason, "source_field");

  const configure = (selectors: string[], search = terms): AskOptions => ({
    ...options,
    now: () => 0,
    provider: {
      mode: "replay",
      model,
      metering,
      recording: ({ phase, requestDigest, data }) => {
        assert(!JSON.stringify(data).includes(privateBody));
        const pack = (value: unknown) => ({ requestDigest, response: response(value) });
        if (phase === "plan") return pack({ intent: "narrative", rounds: [{ terms: search, selectors }], counts: [] });
        const { question, original } = data as { question: string; original: { id: string; text: string }[] };
        const askingTitle = question.startsWith("What is");
        const expected = askingTitle ? title : publicBody;
        const row = original.find(({ text }) => text === expected);
        return pack({
          claims: row
            ? [
                {
                  text: askingTitle ? titleClaim : dateClaim,
                  kind: "fact",
                  status: "consultation",
                  dimensions: [],
                  citations: [{ evidence: row.id, quote: expected }],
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
        assert(!JSON.stringify(review).includes(privateBody));
        const comparing = assertion.dimensions["review-purpose"] === "counterevidence";
        const expected = assertion.text === titleClaim ? title : publicBody;
        assert.deepEqual(
          review.evidence.map(({ text }) => text),
          comparing ? [publicBody, publicTitle] : [expected],
        );
        assert(comparing ? assertion.text.endsWith(dateClaim) : [titleClaim, dateClaim].includes(assertion.text));
        return {
          requestDigest,
          response: response({
            verdict: "supported",
            reason: comparing
              ? "The title identifies the public consultation and gives no competing deadline."
              : "The authorized field states the answer.",
            evidenceIds: evidence.map(({ id }: { id: string }) => id),
          }),
        };
      },
    },
  });
  const request: AskRequest = {
    version: 1,
    arm: "original-only",
    scope,
    turnId: "title-exact",
    budget: { toolCalls: 3 },
    question: "What is the official title of the Climate Metrics consultation in sample/e6?",
  };
  const exactConfig = configure(["sample/e6"]);
  const exact = await ask(request, exactConfig);
  assert.equal(exact.trace.stop, "complete");
  assert.equal(exact.trace.tools.length, 3);
  assert.deepEqual(
    exact.evidence.map(({ receipt, quote }) => [receipt.ref, receipt.field, quote]),
    [["e6", "title", title]],
  );
  assert.deepEqual(
    exact.trace.review.map(({ verdict }) => verdict),
    ["supported"],
  );
  assert(!JSON.stringify(exact).includes(privateBody));
  assert.equal((await replay(request, exactConfig, exact.digest)).digest, exact.digest);
  await writeAnswer(join(work, "verified-exact"), exact, exactConfig);

  const lexical = await ask({ ...request, turnId: "title-lexical" }, configure([]));
  assert.equal(lexical.trace.stop, "complete");
  assert.deepEqual(
    lexical.evidence.map(({ quote }) => quote),
    [title],
  );

  const capped = await ask({ ...request, turnId: "title-cap", budget: { toolCalls: 2 } }, exactConfig);
  assert.equal(capped.trace.stop, "tool_budget");
  assert.equal(capped.trace.tools.length, 2);
  assert.deepEqual([capped.answer.answers, capped.evidence], [[], []]);

  const date = await ask(
    {
      ...request,
      turnId: "exact-body",
      question: "When does the public scenario calendar consultation in sample/e7 close?",
    },
    configure(["sample/e7"], "Scenario Calendar"),
  );
  assert.equal(date.trace.stop, "complete");
  assert.deepEqual(
    date.evidence.map(({ receipt, quote }) => [receipt.ref, receipt.field, quote]),
    [["e7", "text", publicBody]],
  );

  const synonym = configure(["sample/e6"], "zygomatic");
  const unmatched = await ask({ ...request, turnId: "exact-without-lexical-match" }, synonym);
  assert.equal(unmatched.trace.stop, "complete");
  assert.deepEqual(
    unmatched.trace.tools.map(({ status }) => status),
    ["end", "denied", "ok"],
  );
  assert.deepEqual(
    unmatched.evidence.map(({ quote }) => quote),
    [title],
  );

  const hidden = await ask(
    { ...request, turnId: "private-date", question: "When does the Climate Metrics consultation in sample/e6 close?" },
    synonym,
  );
  assert.equal(hidden.trace.stop, "unsupported");
  assert.deepEqual([hidden.answer.answers, hidden.evidence], [[], []]);
  assert(!JSON.stringify(hidden).includes(privateBody));

  const malformed = await ask({ ...request, turnId: "malformed" }, configure(["sample//e6"]));
  assert.equal(malformed.trace.stop, "provider_unavailable");
  assert.deepEqual([malformed.trace.tools, malformed.evidence], [[], []]);

  const editionScope = { ...scope, cutoff: { kind: "edition", ref: "sample" } } as const;
  const edition = await makeScopeIndex(editionScope, join(work, "archive"), join(work, "edition"));
  const wrongEdition = await ask(
    { ...request, scope: editionScope, turnId: "wrong-edition" },
    {
      ...configure(["other/e6"]),
      snapshot: edition,
      trustedScope: editionScope,
      currentScope: () => editionScope,
    },
  );
  assert.equal(wrongEdition.trace.stop, "denied");
  assert.deepEqual(
    wrongEdition.trace.tools.map(({ status }) => status),
    ["ok", "denied"],
  );
  assert.deepEqual(wrongEdition.evidence, []);

  const wrongGrant = await ask(
    { ...request, turnId: "wrong-grant" },
    {
      ...exactConfig,
      trustedScope: { ...scope, tools: [] },
    },
  );
  assert.equal(wrongGrant.trace.stop, "denied");
  assert.deepEqual([wrongGrant.trace.tools, wrongGrant.trace.providers, wrongGrant.evidence], [[], [], []]);
});
