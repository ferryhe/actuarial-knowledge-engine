import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createQuery, searchRecords } from "../../search/src/index.ts";
import { ask, replay, writeAnswer } from "../src/index.ts";
import type { AskOptions, AskRequest } from "../src/index.ts";
import { metering, model, response, syntheticSnapshot } from "./fixture.ts";

const primary = "The Board adopted flood rule 42 in Bluewater, effective 2027-05-01.";
const competing = "Bluewater flood rule 42 adopted effective 2027-06-01";
const summary =
  "Bluewater administrative overview for flood rule 42. The Bluewater flood technical reporting overview is available.";
const firstSearch = "Bluewater 42 technical";
const secondSearch = "Bluewater 42 technical overview";

async function rule(t: TestContext, titleAccess: "public" | "private") {
  const { scope, options, work } = await syntheticSnapshot(t, [
    primary,
    { title: competing, text: summary, titleAccess },
  ]);
  const request: AskRequest = {
    version: 1,
    arm: "original-only",
    scope,
    turnId: "rule",
    question: "When does the adopted flood rule 42 take effect in Bluewater?",
  };
  const config = (searches: string[]): AskOptions => ({
    ...options,
    now: () => 0,
    provider: {
      mode: "replay",
      model,
      metering,
      recording: ({ phase, requestDigest, data }) => {
        const pack = (value: unknown) => ({ requestDigest, response: response(value) });
        if (phase === "plan")
          return pack({ intent: "narrative", counts: [], rounds: searches.map((terms) => ({ terms, selectors: [] })) });
        const { original } = data as { original: { id: string; text: string }[] };
        const hit = original.find(({ text }) => text === primary);
        return pack({
          claims: hit
            ? [
                {
                  text: primary,
                  kind: "fact",
                  status: "confirmed",
                  dimensions: [],
                  citations: [{ evidence: hit.id, quote: "2027-05-01" }],
                },
              ]
            : [],
        });
      },
    },
    reviewer: {
      model,
      metering,
      recording: ({ review, requestDigest }) => {
        const { evidence } = JSON.parse(review.control);
        const originals = review.evidence.map(({ text }) => text);
        assert(originals.includes(primary));
        const conflict = originals.includes(competing);
        if (titleAccess === "private") assert(!conflict);
        const sides = conflict
          ? evidence.filter((_: unknown, i: number) => [primary, competing].includes(originals[i]))
          : evidence;
        return {
          requestDigest,
          response: response({
            verdict: conflict ? "conflicting" : "supported",
            reason: conflict
              ? "The published notices give distinct effective dates for the same adopted rule."
              : "The approved original states the effective date.",
            evidenceIds: sides.map(({ id }: { id: string }) => id),
          }),
        };
      },
    },
  });
  return { request, config, options, work };
}

test("a second matching search still checks the competing title before classifying new evidence", async (t) => {
  const { request, config, options, work } = await rule(t, "public");
  for (const text of [firstSearch, secondSearch]) {
    const { scope } = request;
    const query = createQuery({
      scope,
      trustedScope: scope,
      limits: { bytes: 1_000_000, pages: 0, hits: 8, sourceReads: 0 },
    });
    const native = await searchRecords(query, options.snapshot.originals, { text, limit: 8 });
    assert.equal(native.status, "ok");
    assert.equal(native.value.nextOffset, null);
    assert.deepEqual(
      native.value.hits.map(({ ref, field }) => [ref, field]),
      [
        ["e7", "text"],
        ["e6", "text"],
      ],
    );
  }

  const oneRound = await ask(request, config([firstSearch]));
  assert.equal(oneRound.trace.stop, "conflict");
  const twoRounds = config([firstSearch, secondSearch]);
  const result = await ask(request, twoRounds);
  assert.equal(result.trace.stop, "conflict");
  assert.equal(result.trace.rounds, 2);
  assert.equal(result.trace.tools.length, 6);
  assert.equal(result.trace.tools.filter(({ name }) => name === "searchRecords").length, 2);
  assert.deepEqual(
    result.evidence.map(({ receipt }) => [receipt.ref, receipt.field]),
    [
      ["e6", "text"],
      ["e7", "title"],
    ],
  );
  assert.deepEqual(
    result.evidence.map(({ id }) => id),
    oneRound.evidence.map(({ id }) => id),
  );
  assert.deepEqual(result.answer.answers, []);
  assert.equal((await replay(request, twoRounds, result.digest)).digest, result.digest);
  await writeAnswer(join(work, "two-round-conflict"), result, twoRounds);

  const capped = await ask({ ...request, budget: { toolCalls: 3 } }, twoRounds);
  assert.equal(capped.trace.stop, "tool_budget");
  assert.equal(capped.trace.tools.length, 3);
  assert.equal(capped.trace.rounds, 2);
  assert.deepEqual([capped.answer.answers, capped.evidence], [[], []]);

  const repeated = await ask(request, config([firstSearch, firstSearch]));
  assert.equal(repeated.trace.stop, "conflict");
  assert.equal(repeated.trace.tools.filter(({ name }) => name === "searchRecords").length, 1);
  assert.deepEqual(
    repeated.evidence.map(({ id }) => id),
    oneRound.evidence.map(({ id }) => id),
  );

  const restricted = await rule(t, "private");
  const privateConfig = restricted.config([firstSearch, secondSearch]);
  const unchanged = await ask(restricted.request, privateConfig);
  assert.equal(unchanged.trace.stop, "no_new_evidence");
  assert.deepEqual(
    unchanged.trace.tools.slice(-2).map(({ status }) => status),
    ["denied", "denied"],
  );
  assert.deepEqual(
    unchanged.evidence.map(({ quote }) => quote),
    ["2027-05-01"],
  );
  assert.equal((await replay(restricted.request, privateConfig, unchanged.digest)).digest, unchanged.digest);
});

test("an explicit document outside the known issuer list stays independent of prior anchors", async (t) => {
  const letter = "EFRAG draft comment letter consultation responses are due on 2027-01-19.";
  const agenda = "EFRAG work agenda consultation closes on 2027-02-15.";
  const newRule = "The Bluewater Coastal Flood Disclosure Rule takes effect on 2027-06-01.";
  const named = "When does the Bluewater Coastal Flood Disclosure Rule take effect?";
  const namedZh = "那 Bluewater Coastal Flood Disclosure Rule 什么时候生效呢？";
  const known = "When does the EFRAG work agenda consultation close?";
  const elliptical = "And the closing date?";
  const previous = "When do the two EFRAG consultations close?";
  const { options, scope, work } = await syntheticSnapshot(t, [agenda, newRule]);
  const planned: { question: string; ref?: string; requestDigest: string }[] = [];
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
          original?: { id: string; text: string }[];
        };
        const pack = (value: unknown) => ({ requestDigest, response: response(value) });
        const selectors =
          question === named || question === namedZh
            ? ["sample/e7"]
            : question === known
              ? ["sample/e6"]
              : question === previous
                ? ["sample/e2", "sample/e6"]
                : ["sample/e2"];
        if (phase === "plan") {
          planned.push({ question, ref: priorReference?.ref, requestDigest });
          return pack({ intent: "narrative", rounds: [{ terms: "zygomatic", selectors }], counts: [] });
        }
        return pack({
          claims: original!.map(({ id, text }) => ({
            text,
            kind: "fact",
            status: text === newRule ? "confirmed" : "consultation",
            dimensions: [],
            citations: [{ evidence: id, quote: text }],
          })),
        });
      },
    },
    reviewer: {
      model,
      metering,
      recording: ({ review, requestDigest }) => {
        const { assertion, evidence } = JSON.parse(review.control);
        const comparing = assertion.dimensions["review-purpose"] === "counterevidence";
        const originals = review.evidence.map(({ text }) => text);
        if (comparing) {
          assert.deepEqual(originals.toSorted(), [letter, agenda].sort());
          assert(originals.some((text) => assertion.text.endsWith(text)));
        } else {
          assert.deepEqual(originals, [assertion.text]);
        }
        if (assertion.text === newRule) assert.equal(assertion.dimensions["question-reference"], undefined);
        return {
          requestDigest,
          response: response({
            verdict: "supported",
            reason: comparing
              ? "The distinct dates refer to separate EFRAG consultations."
              : "The approved original states the date.",
            evidenceIds: evidence.map(({ id }: { id: string }) => id),
          }),
        };
      },
    },
  };
  const base = { version: 1, arm: "original-only", scope } as const;
  const prior = await ask({ ...base, turnId: "previous", question: previous }, config);
  assert.deepEqual(
    prior.evidence.map(({ quote }) => quote),
    [letter, agenda],
  );
  assert.equal(prior.context?.references.length, 2);
  const baseline = { ...base, turnId: "named", question: named };
  const standalone = await ask(baseline, config);
  assert.equal(standalone.trace.stop, "complete");
  const request = { ...baseline, context: prior.context };
  const result = await ask(request, config);
  assert.equal(result.trace.stop, "complete");
  assert.deepEqual(
    result.evidence.map(({ quote }) => quote),
    [newRule],
  );
  assert(!result.trace.tools.some(({ name }) => name === "recheckReference"));
  assert.equal(planned.at(-1)?.ref, undefined);
  assert.equal(planned.at(-1)?.requestDigest, planned.at(-2)?.requestDigest);
  assert.equal((await replay(request, config, result.digest)).digest, result.digest);
  await writeAnswer(join(work, "independent-document"), result, config);

  const chinese = await ask({ ...request, turnId: "named-zh", question: namedZh }, config);
  assert.equal(chinese.trace.stop, "complete");
  assert.deepEqual(
    chinese.evidence.map(({ quote }) => quote),
    [newRule],
  );
  assert.equal(planned.at(-1)?.ref, undefined);

  for (const question of [
    "When does it close?",
    "When does that consultation close?",
    elliptical,
    "The deadline?",
    "And what's the closing date?",
    "截止日期呢？",
  ]) {
    const hold = await ask({ ...base, turnId: "ambiguous", question, context: prior.context }, config);
    assert.equal(hold.trace.stop, "ambiguous_reference");
    assert.deepEqual([hold.answer.answers, hold.evidence, hold.trace.tools, hold.trace.providers], [[], [], [], []]);
  }
  const explicit = await ask({ ...base, turnId: "known", question: known, context: prior.context }, config);
  assert.equal(explicit.trace.stop, "complete");
  assert.deepEqual(
    explicit.evidence.map(({ quote }) => quote),
    [agenda],
  );
  assert(!explicit.trace.tools.some(({ name }) => name === "recheckReference"));

  const single = await ask({ ...base, turnId: "letter", question: "When does the EFRAG draft letter close?" }, config);
  assert.equal(single.context?.references.length, 1);
  const singleIndependent = await ask({ ...baseline, context: single.context }, config);
  assert.equal(singleIndependent.trace.stop, "complete");
  assert.equal(planned.at(-1)?.ref, undefined);
  assert(!singleIndependent.trace.tools.some(({ name }) => name === "recheckReference"));
  const follow = await ask(
    { ...base, turnId: "elliptical-single", question: elliptical, context: single.context },
    config,
  );
  assert.equal(follow.trace.stop, "complete");
  assert.equal(follow.trace.tools[0].name, "recheckReference");
  assert.equal(planned.at(-1)?.ref, "e2");
  assert.deepEqual(
    follow.evidence.map(({ quote }) => quote),
    [letter],
  );
});
