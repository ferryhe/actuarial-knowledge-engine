import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createQuery, searchRecords } from "../../search/src/index.ts";
import { ask, replay, writeAnswer } from "../src/index.ts";
import type { AskOptions, AskRequest } from "../src/index.ts";
import { metering, model, response, scopedWiki, syntheticSnapshot } from "./fixture.ts";

type Observation = { id: string; ref: string; text: string };

test("the same direct follow-up stays bound to its own freshly revalidated EFRAG consultation", async (t) => {
  const letter = "EFRAG draft comment letter consultation responses are due on 2027-01-19.";
  const agenda = "EFRAG sustainability reporting work agenda consultation responses are due on 2027-02-15.";
  const prepared = await syntheticSnapshot(t, [agenda]);
  const base = { version: 1, arm: "original-only", scope: prepared.scope } as const;
  const followUp = "When does it close?";
  const plannedReferences: string[] = [];
  const reviewReferences: string[] = [];
  let wrongDraft = false;
  const options: AskOptions = {
    ...prepared.options,
    now: () => 0,
    provider: {
      mode: "replay",
      model,
      metering,
      recording: ({ phase, data, requestDigest }) => {
        const control = data as { question: string; priorReference?: { ref: string }; original?: Observation[] };
        const continuation = !control.question.includes("EFRAG");
        const preferred = continuation
          ? (control.priorReference?.ref ?? "e2")
          : control.question.includes("agenda")
            ? "e6"
            : "e2";
        if (phase === "plan") {
          if (continuation) plannedReferences.push(preferred);
          const terms = (wrongDraft ? "e2" : preferred) === "e6" ? "work agenda" : "draft comment letter";
          return {
            requestDigest,
            response: response({ intent: "narrative", counts: [], rounds: [{ terms, selectors: [] }] }),
          };
        }
        const original = control.original?.find(({ ref }) => ref === (wrongDraft ? "e2" : preferred));
        return {
          requestDigest,
          response: response({
            claims:
              phase === "repair" || !original
                ? []
                : [
                    {
                      text: original.text,
                      kind: "fact",
                      status: "consultation",
                      dimensions: [],
                      citations: [{ evidence: original.id, quote: "" }],
                    },
                  ],
          }),
        };
      },
    },
    reviewer: {
      model,
      metering,
      recording: ({ requestDigest, review }) => {
        const { assertion, evidence } = JSON.parse(review.control);
        const texts = review.evidence.map(({ text }) => text);
        const comparing = assertion.dimensions["review-purpose"] === "counterevidence";
        const statement = comparing ? assertion.text.split(": ")[1] : assertion.text;
        const bound = assertion.dimensions["question-reference"];
        if (bound) reviewReferences.push(bound);
        const supported =
          texts.includes(statement) &&
          (texts.length === 1 || (comparing && texts.includes(letter) && texts.includes(agenda)));
        return {
          requestDigest,
          response: response({
            verdict: supported ? "supported" : "unsupported",
            reason: "The original states that date for its own consultation.",
            evidenceIds: supported ? evidence.map(({ id }: { id: string }) => id) : [],
          }),
        };
      },
    },
  };
  const first = await ask(
    { ...base, turnId: "letter", question: "When does the EFRAG draft comment letter close?" },
    options,
  );
  const second = await ask(
    { ...base, turnId: "agenda", question: "When does the EFRAG work agenda consultation close?" },
    options,
  );
  assert.deepEqual(
    first.evidence.map(({ receipt }) => receipt.ref),
    ["e2"],
  );
  assert.deepEqual(
    second.evidence.map(({ receipt }) => receipt.ref),
    ["e6"],
  );

  for (const [previous, ref, text] of [
    [first, "e2", letter],
    [second, "e6", agenda],
  ] as const) {
    const request: AskRequest = {
      ...base,
      turnId: "continuation-" + ref,
      question: followUp,
      context: previous.context,
    };
    const answer = await ask(request, options);
    assert.equal(answer.trace.stop, "complete");
    assert.deepEqual(
      answer.answer.answers.map((row) => row.kind === "narrative" && row.text),
      [text],
    );
    assert.deepEqual(
      answer.evidence.map(({ receipt }) => receipt.ref),
      [ref],
    );
    assert.equal(answer.trace.tools[0].name, "recheckReference");
    assert(answer.trace.tools.some(({ name }) => name === "readEvidence"));
    assert.equal((await replay(request, options, answer.digest)).digest, answer.digest);
  }
  assert.deepEqual(plannedReferences, ["e2", "e2", "e6", "e6"]);
  assert(reviewReferences.some((reference) => reference.includes("sample/e2")));
  assert(reviewReferences.some((reference) => reference.includes("sample/e6")));

  wrongDraft = true;
  for (const [index, question] of ["When did it finally close?", "When was it published?"].entries()) {
    const differentOriginal = await ask(
      { ...base, turnId: "switched-referent-" + index, question, context: second.context },
      options,
    );
    assert.notEqual(differentOriginal.trace.stop, "complete");
    assert.deepEqual(differentOriginal.answer.answers, []);
    assert.deepEqual(differentOriginal.evidence, []);
    assert(!JSON.stringify(differentOriginal).includes("2027-01-19"));
  }
});

test("an affordable fourth native record comes into review and incomplete hit coverage stays visible", async (t) => {
  const first = "Bluewater Board adopted Rule 42 for coastal property disclosures, effective 2027-05-01.";
  const other = "The Bluewater Board starts enforcing adopted Rule 42 for coastal flood declarations on 2027-06-01.";
  const guidance = "Bluewater Board issued nonbinding guidance on property disclosures.";
  const contact = "Bluewater Property Office revised its disclosures contacts.";
  const prepared = await syntheticSnapshot(t, [first, other, guidance, contact]);
  const { scope } = prepared;
  const terms = "Bluewater property disclosures";
  const native = await searchRecords(
    createQuery({
      scope,
      trustedScope: scope,
      limits: {
        bytes: 1024 * 1024,
        pages: 0,
        hits: 8,
        sourceReads: 0,
      },
    }),
    prepared.options.snapshot.originals,
    { text: terms, limit: 8 },
  );
  assert.equal(native.status, "ok");
  assert.deepEqual(
    native.value.hits.map(({ ref }) => ref),
    ["e8", "e9", "e6", "e7"],
  );
  const options: AskOptions = {
    ...prepared.options,
    now: () => 0,
    provider: {
      mode: "replay",
      model,
      metering,
      recording: ({ phase, data, requestDigest }) => {
        if (phase === "plan")
          return {
            requestDigest,
            response: response({ intent: "narrative", counts: [], rounds: [{ terms, selectors: ["sample/e6"] }] }),
          };
        const { original } = data as { original: Observation[] };
        return {
          requestDigest,
          response: response({
            claims: [
              {
                text: first,
                kind: "fact",
                status: "confirmed",
                dimensions: [],
                citations: [{ evidence: original.find(({ ref }) => ref === "e6")!.id, quote: "" }],
              },
            ],
          }),
        };
      },
    },
    reviewer: {
      model,
      metering,
      recording: ({ requestDigest, review }) => {
        const { evidence } = JSON.parse(review.control);
        const originals = review.evidence.map(({ text }, index) => ({ text, id: evidence[index].id as string }));
        const dates = originals.filter(({ text }) => text === first || text === other);
        const conflicting = dates.length === 2;
        assert(originals.every(({ text }) => [first, other, guidance, contact].includes(text)));
        return {
          requestDigest,
          response: response({
            verdict: conflicting ? "conflicting" : "supported",
            reason: conflicting
              ? "The two originals assign different dates to the adopted rule."
              : "The guidance and contact update give no effective date for the rule.",
            evidenceIds: (conflicting ? dates : originals).map(({ id }) => id),
          }),
        };
      },
    },
  };
  const request: AskRequest = {
    version: 1,
    scope,
    arm: "original-only",
    turnId: "four-records",
    question: "When does Bluewater Board's adopted Rule 42 for coastal property disclosures come into force?",
  };
  const complete = await ask(request, options);
  assert.equal(complete.trace.stop, "conflict");
  assert.equal(complete.trace.tools.length, 8);
  assert.deepEqual(
    complete.trace.tools.slice(0, 5).map(({ status }) => status),
    ["ok", "ok", "ok", "ok", "ok"],
  );
  assert.deepEqual(
    complete.trace.tools.slice(5).map(({ status }) => status),
    ["denied", "denied", "denied"],
  );
  assert.equal(complete.trace.reader.sourceReads, 4);
  assert.equal(complete.trace.reader.hits, 4);
  assert.deepEqual(complete.evidence.map(({ receipt }) => receipt.ref).sort(), ["e6", "e7"]);
  assert.equal((await replay(request, options, complete.digest)).digest, complete.digest);

  const wiki = await scopedWiki(join(prepared.work, "rule-wiki"), scope, [
    { source: prepared.sources[5], label: "Bluewater property disclosures" },
  ]);
  const guidedOptions = { ...options, snapshot: { ...options.snapshot, wiki } };
  const guided = { ...request, arm: "wiki-assisted", turnId: "guided-rule", budget: { toolCalls: 5 } } as const;
  const clipped = await ask(guided, guidedOptions);
  assert.equal(clipped.trace.stop, "tool_budget");
  assert.equal(clipped.trace.tools.length, 5);
  assert.equal(clipped.trace.wiki, "hit");
  assert.equal(clipped.answer.status, "partial");
  assert.deepEqual(
    clipped.evidence.map(({ receipt }) => receipt.ref),
    ["e6"],
  );
  assert.equal((await replay(guided, guidedOptions, clipped.digest)).digest, clipped.digest);
  await writeAnswer(join(prepared.work, "clipped-rule"), clipped, guidedOptions);

  const twoRounds: AskOptions = {
    ...options,
    provider: {
      ...options.provider,
      recording: (input) =>
        input.phase !== "plan"
          ? options.provider.recording(input)
          : {
              requestDigest: input.requestDigest,
              response: response({
                intent: "narrative",
                counts: [],
                rounds: [
                  { terms: "nonbinding guidance", selectors: ["sample/e9"] },
                  { terms, selectors: [] },
                ],
              }),
            },
    },
  };
  const coverage = await ask({ ...request, turnId: "unexamined-page", budget: { toolCalls: 6 } }, twoRounds);
  assert.equal(coverage.trace.stop, "search_incomplete");
  assert.equal(coverage.trace.tools.length, 5);
  assert.equal(coverage.trace.rounds, 2);
  assert.equal(coverage.answer.status, "partial");
  assert.deepEqual(
    coverage.evidence.map(({ receipt }) => receipt.ref),
    ["e6"],
  );
});
