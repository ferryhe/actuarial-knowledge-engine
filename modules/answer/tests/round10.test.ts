import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createQuery, searchRecords } from "../../search/src/index.ts";
import { ask, replay, writeAnswer } from "../src/index.ts";
import type { AskRequest, AskOptions } from "../src/index.ts";
import { metering, model, response, syntheticSnapshot } from "./fixture.ts";

const primary = "The Bluewater Board adopted Rule 42 for flood reporting, effective 2027-05-01.";
const opposing = "Bluewater Board adopted Rule 42 for flood reporting: effective 2027-06-01";
const internalOpposing = "Dated notice: " + opposing;
const registrar = "Published by the Office of the Registrar.";
const unrelated = "Northwater Board's 42-day public comment period for a draft Bluewater inlet survey";
const heading = "Official notice: Bluewater Board adopted Rule 42 for flood reporting";
const terms = "Bluewater 42";
const question = "When does the Bluewater Board's Rule 42 for flood reporting take effect?";

async function rule(
  t: TestContext,
  inputs: Parameters<typeof syntheticSnapshot>[1],
  search = terms,
  citeHeading = false,
) {
  const prepared = await syntheticSnapshot(t, inputs);
  const { options, scope } = prepared;
  const reviews: string[][] = [];
  const observed: string[][] = [];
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
          return pack({ intent: "narrative", rounds: [{ terms: search, selectors: [] }], counts: [] });
        if (phase === "repair") return pack({ claims: [] });
        const { original } = data as { original: { id: string; text: string }[] };
        observed.push(original.map(({ text }) => text));
        const body = original.find(({ text }) => text === primary)!;
        const title = original.find(({ text }) => text === heading);
        const citations = [{ evidence: body.id, quote: "2027-05-01" }];
        if (citeHeading && title) citations.push({ evidence: title.id, quote: "Rule 42" });
        return pack({ claims: [{ text: primary, kind: "fact", status: "confirmed", dimensions: [], citations }] });
      },
    },
    reviewer: {
      model,
      metering,
      recording: ({ review, requestDigest }) => {
        const { assertion, evidence } = JSON.parse(review.control) as {
          assertion: { dimensions: Record<string, string> };
          evidence: { id: string; sourceId: string }[];
        };
        const originals = review.evidence.map(({ text }) => text);
        const comparison = assertion.dimensions["review-purpose"] === "counterevidence";
        reviews.push(originals);
        assert(originals.includes(primary));
        if (!comparison) assert.deepEqual(originals, citeHeading ? [primary, heading] : [primary]);
        const conflicting = originals.includes(opposing) || originals.includes(internalOpposing);
        const sides = evidence.filter((_, i) => [primary, opposing, internalOpposing].includes(originals[i]));
        const independent = new Set(sides.map(({ sourceId }) => sourceId)).size > 1;
        const verdict = conflicting ? (independent ? "conflicting" : "limited") : "supported";
        const ids = verdict === "conflicting" ? sides : verdict === "supported" ? evidence : [];
        const reason =
          verdict === "conflicting"
            ? "Independent notices assign different effective dates to the rule."
            : verdict === "limited"
              ? "Two fields of the same notice give incompatible dates without an independent resolution."
              : "The supplied date belongs to the adopted rule and no supplied field contradicts it.";
        return { requestDigest, response: response({ verdict, reason, evidenceIds: ids.map(({ id }) => id) }) };
      },
    },
  };
  return {
    ...prepared,
    config,
    reviews,
    observed,
    request: { version: 1, scope, arm: "original-only", turnId: "rule-42", question } satisfies AskRequest,
  };
}

test("one extra read never replaces the contradictory field in independent review", async (t) => {
  const { request, config, reviews, observed, scope, options, work } = await rule(t, [
    primary,
    { title: opposing, text: registrar },
  ]);
  const probe = createQuery({
    scope,
    trustedScope: scope,
    limits: { bytes: 1_000_000, pages: 0, hits: 8, sourceReads: 0 },
  });
  const native = await searchRecords(probe, options.snapshot.originals, { text: terms, limit: 8 });
  assert.equal(native.status, "ok");
  assert.deepEqual(native.value.hits.map(({ ref, field }) => [ref, field]).sort(), [
    ["e6", "text"],
    ["e7", "title"],
  ]);

  for (const toolCalls of [3, 4]) {
    const turn = { ...request, turnId: "conflict-" + toolCalls, budget: { toolCalls } };
    const result = await ask(turn, config);
    const fields = toolCalls === 4 ? [opposing, primary, registrar] : [opposing, primary];
    assert.deepEqual(observed.at(-1)?.toSorted(), fields.toSorted());
    assert.equal(result.trace.tools.length, toolCalls);
    assert.equal(result.trace.stop, "conflict");
    assert.deepEqual(reviews.at(-1), toolCalls === 4 ? [primary, opposing, registrar] : [primary, opposing]);
    assert.deepEqual(
      result.trace.review.map(({ verdict }) => verdict),
      ["supported", "conflicting"],
    );
    assert.deepEqual(
      result.evidence.map(({ receipt }) => [receipt.ref, receipt.field]),
      [
        ["e6", "text"],
        ["e7", "title"],
      ],
    );
    assert.deepEqual(
      result.answer.conflicts[0].evidenceIds,
      result.evidence.map(({ id }) => id),
    );
    assert.deepEqual(result.answer.answers, []);
    assert.equal(
      result.trace.reserved.tokens,
      result.trace.providers.reduce((sum, { chargedTokens }) => sum + chargedTokens, 0),
    );
    assert.equal((await replay(turn, config, result.digest)).digest, result.digest);
    await writeAnswer(join(work, "conflict-" + toolCalls), result, config);
  }

  const budget = { toolCalls: 4, maxTotalTokens: 9000 };
  const capped = await ask({ ...request, turnId: "review-cap", budget }, config);
  assert.equal(capped.trace.stop, "provider_budget");
  assert.equal(capped.answer.status, "partial");
  assert.deepEqual(
    capped.trace.review.map(({ verdict }) => verdict),
    ["supported"],
  );
  assert.deepEqual(
    capped.evidence.map(({ receipt }) => [receipt.ref, receipt.field]),
    [["e6", "text"]],
  );
});

test("independent review checks distinct fields of a cited source and releases only supported citations", async (t) => {
  const positive = await rule(t, [primary, { title: unrelated, text: registrar }]);
  const verified = await ask(positive.request, positive.config);
  assert.equal(verified.trace.stop, "complete");
  assert.deepEqual(positive.reviews, [[primary], [primary, unrelated, registrar]]);
  assert.deepEqual(
    verified.evidence.map(({ receipt }) => [receipt.ref, receipt.field]),
    [["e6", "text"]],
  );
  assert.deepEqual(verified.answer.conflicts, []);

  const oneSource = await rule(t, [{ title: internalOpposing, text: primary }], "Bluewater 42 dated notice");
  const uncertain = await ask(oneSource.request, oneSource.config);
  assert.deepEqual(oneSource.reviews, [[primary], [primary, internalOpposing]]);
  assert.equal(uncertain.trace.stop, "unsupported");
  assert.equal(uncertain.trace.repairs, 1);
  assert.equal(uncertain.answer.status, "limited");
  assert.deepEqual(
    [uncertain.answer.conflicts, uncertain.answer.answers, uncertain.evidence, uncertain.context],
    [[], [], [], null],
  );

  const fullyCited = await rule(t, [{ title: heading, text: primary }], "Bluewater 42 official notice", true);
  const supported = await ask(fullyCited.request, fullyCited.config);
  assert.equal(supported.trace.stop, "complete");
  assert.deepEqual(fullyCited.reviews, [[primary, heading]]);
  assert.deepEqual(
    supported.evidence.map(({ receipt }) => [receipt.ref, receipt.field]),
    [
      ["e6", "text"],
      ["e6", "title"],
    ],
  );
});
