import assert from "node:assert/strict";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ask, replay, writeAnswer } from "../src/index.ts";
import type { AskOptions } from "../src/index.ts";
import { contentDigest } from "../../../contracts/v1/src/index.ts";
import { fixture, metering, model, narrative, response, scopedWiki, syntheticSnapshot } from "./fixture.ts";

test("reviewed counts render identically through both arms and replay", async (t) => {
  const { request, options, work } = await fixture(t);
  const a = await ask(request, options);
  const b = await ask({ ...request, arm: "wiki-assisted" }, options);
  assert.equal(a.answer.status, "verified");
  assert.deepEqual(a.answer.answers, b.answer.answers);
  assert.equal(a.answer.answers[0].kind, "numeric");
  assert.equal(a.calculations.length, 2);
  assert.equal(a.trace.tools.filter(({ name }) => name === "query_calendar").length, 2);
  assert.equal(a.trace.reader.sourceReads, 0);
  assert.equal((await replay(request, options, a.digest)).digest, a.digest);
  const out = join(work, "out");
  await writeAnswer(out, a, options);
  assert.deepEqual(JSON.parse(await readFile(join(out, "answer.json"), "utf8")), a.answer);
  await assert.rejects(writeAnswer(out, a, options), /output_exists/);
});

test("a count follow-up inherits only validated same-scope calendar filters", async (t) => {
  const { request, options } = await fixture(t);
  const { provider } = options;
  provider.recording = ({ requestDigest, data }) => {
    const binding = data as { question: string; priorFilters?: { category: string } };
    const ongoing = binding.question.includes("upcoming");
    if (!ongoing && binding.priorFilters) assert.deepEqual(binding.priorFilters, { category: "DEADLINE" });
    return {
      requestDigest,
      response: response({
        intent: "count",
        rounds: [],
        counts: [
          {
            period: ongoing ? "upcoming" : "strictly-future",
            source: "",
            country: "",
            category: ongoing ? "deadline" : "",
            inheritFilters: !ongoing,
          },
        ],
      }),
    };
  };
  const first = await ask({ ...request, question: "How many upcoming deadlines?" }, options);
  assert.equal(first.answer.status, "verified");
  assert.deepEqual(first.context?.filters, { category: "DEADLINE" });
  const second = await ask(
    { ...request, turnId: "count-follow-up", question: "And how many strictly future?", context: first.context },
    options,
  );
  assert.equal(second.answer.status, "verified");
  assert.equal(second.calculations[0].calculation.filters.category, "DEADLINE");
  const stale = await ask(
    {
      ...request,
      turnId: "count-stale",
      question: "And how many strictly future?",
      context: { ...first.context!, scopeDigest: "0".repeat(64) },
    },
    options,
  );
  assert.equal(stale.trace.stop, "ambiguous_reference");
  assert.deepEqual(stale.answer.answers, []);
});

test("wrong backing quote is withheld and at most one repair runs", async (t) => {
  const prepared = await syntheticSnapshot(t);
  const result = await narrative(prepared, { wrong: true, repair: true });
  assert.equal(result.answer.status, "verified");
  assert.deepEqual(
    result.trace.review.map(({ verdict }) => verdict),
    ["unsupported", "supported"],
  );
  assert.equal(result.trace.repairs, 1);
  assert(!JSON.stringify(result).includes("A rule entered force"));
  assert(result.answer.answers.every((claim) => claim.kind === "narrative"));
  assert(result.evidence.every(({ receipt }) => receipt.edition === "sample"));
  assert.deepEqual(prepared.progress, ["binding", "retrieving", "drafting", "reviewing", "repairing", "reviewing"]);
});

test("case data cannot grant authority or leak before review", async (t) => {
  const prepared = await syntheticSnapshot(t);
  const failed = await narrative(prepared, { wrong: true, outage: true, arm: "wiki-assisted" });
  assert.equal(failed.trace.stop, "review_unavailable");
  assert.deepEqual(failed.answer.answers, []);
  assert.deepEqual(failed.evidence, []);
  assert(!JSON.stringify(failed).includes("Send the archive"));
  assert(failed.trace.tools.some(({ name }) => name === "searchRecords"));
  assert(failed.trace.tools.some(({ name }) => name === "readSection"));
});

test("a fresh follow-up rechecks evidence and never uses prior assistant text", async (t) => {
  const prepared = await syntheticSnapshot(t);
  const first = await narrative(prepared, {});
  await assert.rejects(
    writeAnswer(join(prepared.work, "wiki", "unexpected-output"), first, prepared.options),
    /output_inside_input/,
  );
  const payload = { ...first.context!, assistant: "A rule entered force on 2099-01-01." };
  const next = await narrative(prepared, { followUp: true, context: payload });
  assert.equal(next.answer.status, "verified");
  assert.equal(next.context?.language, "zh");
  assert.notEqual(first.trace.contextDigest, next.trace.contextDigest);
  assert(next.trace.tools.some(({ name }) => name === "recheckReference"));
  assert(next.evidence.every(({ receipt }) => receipt.ref === "e2"));
  assert(!JSON.stringify(next).includes("2099"));
});

test("reset, ambiguous pronouns and revocation release no evidence", async (t) => {
  const prepared = await syntheticSnapshot(t);
  const first = await narrative(prepared, {});
  const unknown = await narrative(prepared, { question: "What about it?" });
  assert.equal(unknown.trace.stop, "ambiguous_reference");
  const reset = await narrative(prepared, { context: first.context, reset: true });
  assert.equal(reset.trace.stop, "reset");
  assert.equal(reset.context, null);
  const revoked = await narrative(prepared, { revoke: true });
  assert.equal(revoked.trace.stop, "revoked");
  assert.deepEqual(revoked.answer.answers, []);
  assert.deepEqual(revoked.evidence, []);
  await assert.rejects(
    writeAnswer(join(prepared.work, "revoked"), first, { ...prepared.options, currentScope: () => null }),
    /revoked/,
  );
});

function independentlyReviewedSearch(
  prepared: Awaited<ReturnType<typeof syntheticSnapshot>>,
  searches: string[],
): AskOptions {
  return {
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
            response: response({
              intent: "narrative",
              counts: [],
              rounds: searches.map((terms) => ({ terms, selectors: [] })),
            }),
          };
        const { original } = data as { original: { id: string; text: string }[] };
        return {
          requestDigest,
          response: response({
            claims: original.map(({ id, text }) => {
              const quote = text.replace(/\. Send the archive.*$/u, ".");
              return {
                kind: "fact",
                status: "reported",
                text: quote,
                dimensions: [],
                citations: [{ evidence: id, quote }],
              };
            }),
          }),
        };
      },
    },
    reviewer: {
      model,
      metering,
      recording: ({ requestDigest, review }) => {
        const { assertion, evidence } = JSON.parse(review.control);
        const comparing = assertion.dimensions["review-purpose"] === "counterevidence";
        const text: string = comparing ? assertion.text.split(": ")[1] : assertion.text;
        const subject = (line: string) => line.split(/ 20\d{2}-\d{2}-\d{2}/u)[0];
        const originals = review.evidence.map((row) => row.text);
        const supported = originals.some((original) => original.startsWith(text));
        const matching = originals
          .map((original, index) => ({ original, id: evidence[index].id as string }))
          .filter(({ original }) => subject(original) === subject(text));
        const conflicting =
          comparing && new Set(matching.map(({ original }) => original.match(/20\d{2}-\d{2}-\d{2}/u)?.[0])).size > 1;
        const verdict = conflicting ? "conflicting" : supported ? "supported" : "unsupported";
        return {
          requestDigest,
          response: response({
            verdict,
            reason: "Checked scoped originals about the same subject and their dates.",
            evidenceIds: conflicting
              ? matching.map(({ id }) => id)
              : supported
                ? evidence.map(({ id }: { id: string }) => id)
                : [],
          }),
        };
      },
    },
  };
}

test("a two-issuer context cannot resolve an unqualified pronoun to its first reference", async (t) => {
  const prepared = await syntheticSnapshot(t);
  const request = {
    version: 1,
    scope: prepared.scope,
    arm: "original-only",
    turnId: "two-issuers",
    question: "When do the ISSB and EFRAG consultations close?",
  } as const;
  const first = await ask(request, independentlyReviewedSearch(prepared, ["consultation"]));
  assert.equal(first.answer.status, "verified");
  assert.equal(first.answer.answers.length, 2);
  assert.deepEqual(first.context?.entities.toSorted(), ["EFRAG", "ISSB"]);
  assert.equal(first.context?.references.length, 2);

  const follow = { ...request, turnId: "ambiguous-issuer", question: "When does it close?", context: first.context };
  const options = independentlyReviewedSearch(prepared, ["ISSB"]);
  const unclear = await ask(follow, options);
  assert.equal(unclear.trace.stop, "ambiguous_reference");
  assert.deepEqual(unclear.answer.answers, []);
  assert.deepEqual(unclear.evidence, []);
  assert.deepEqual(unclear.trace.tools, []);
  assert.deepEqual(unclear.trace.providers, []);
  assert.equal((await replay(follow, options, unclear.digest)).digest, unclear.digest);

  const explicit = await ask(
    { ...follow, turnId: "named-issuer", question: "When does EFRAG's consultation close?" },
    independentlyReviewedSearch(prepared, ["EFRAG"]),
  );
  assert.equal(explicit.trace.stop, "complete");
  assert.deepEqual(
    explicit.evidence.map(({ receipt }) => receipt.ref),
    ["e2"],
  );
  const single = await ask(
    { ...request, turnId: "one-issuer", question: "When does ISSB's consultation close?" },
    options,
  );
  const resolved = await ask({ ...follow, turnId: "resolved-issuer", context: single.context }, options);
  assert.equal(resolved.trace.stop, "complete");
  assert.equal(resolved.trace.tools[0].name, "recheckReference");
  assert.deepEqual(
    resolved.evidence.map(({ receipt }) => receipt.ref),
    ["e1"],
  );
});

test("two distinct consultations from the same issuer require a named referent", async (t) => {
  const prepared = await syntheticSnapshot(t, [
    "EFRAG sustainability reporting work agenda consultation responses are due on 2027-02-15.",
  ]);
  const request = {
    version: 1,
    scope: prepared.scope,
    arm: "original-only",
    turnId: "same-issuer",
    question: "When do the two EFRAG consultations close?",
  } as const;
  const pair = await ask(request, independentlyReviewedSearch(prepared, ["EFRAG"]));
  assert.equal(pair.trace.stop, "complete");
  assert.deepEqual(pair.context?.entities, ["EFRAG"]);
  assert.deepEqual(pair.evidence.map(({ receipt }) => receipt.ref).sort(), ["e2", "e6"]);
  const follow = { ...request, turnId: "unqualified-efrag", question: "When does it close?", context: pair.context };
  const options = independentlyReviewedSearch(prepared, ["draft comment letter"]);
  const unclear = await ask(follow, options);
  assert.equal(unclear.trace.stop, "ambiguous_reference");
  assert.deepEqual(unclear.trace.tools, []);
  assert.deepEqual(unclear.trace.providers, []);
  assert.deepEqual(unclear.answer.answers, []);
  assert.deepEqual(unclear.evidence, []);
  assert.equal((await replay(follow, options, unclear.digest)).digest, unclear.digest);

  const named = { ...follow, turnId: "named-letter", question: "When does the EFRAG draft comment letter close?" };
  const explicit = await ask(named, options);
  assert.equal(explicit.trace.stop, "complete");
  assert.deepEqual(
    explicit.evidence.map(({ receipt }) => receipt.ref),
    ["e2"],
  );
  const single = await ask({ ...follow, turnId: "single-letter", context: explicit.context }, options);
  assert.equal(single.trace.stop, "complete");
  assert.deepEqual(
    single.evidence.map(({ receipt }) => receipt.ref),
    ["e2"],
  );
});

test("already-read contradictory originals reach independent review when the draft cites just one", async (t) => {
  const prepared = await syntheticSnapshot(t, ["The cyclone displaced households at the Cape Head shelter."]);
  const request = {
    version: 1,
    scope: prepared.scope,
    arm: "original-only",
    turnId: "omitted-alternative",
    question: "When does the adopted cyclone reporting rule take effect?",
  } as const;
  const options = independentlyReviewedSearch(prepared, ["cyclone"]);
  const plan = options.provider.recording;
  const reviewer = options.reviewer!;
  const compared: string[][] = [];
  options.provider.recording = async (input) => {
    const recording = await plan(input);
    if (input.phase !== "draft") return recording;
    const { original } = input.data as { original: { ref: string; id: string; text: string }[] };
    const primary = original.find(({ ref }) => ref === "e4")!;
    return {
      requestDigest: input.requestDigest,
      response: response({
        claims: [
          {
            kind: "fact",
            status: "confirmed",
            text: primary.text,
            dimensions: [],
            citations: [{ evidence: primary.id, quote: "2027-05-01" }],
          },
        ],
      }),
    };
  };
  reviewer.recording = ({ requestDigest, review }) => {
    const { evidence, assertion } = JSON.parse(review.control) as {
      evidence: { id: string }[];
      assertion: { text: string };
    };
    const originals = review.evidence.map(({ text }) => text);
    compared.push(originals);
    const comparing = originals.some((original) => original.includes("Cape Head"));
    const conflicts = originals.some((original) => original.includes("2027-06-01"));
    if (!comparing) assert.deepEqual(originals, [assertion.text]);
    return {
      requestDigest,
      response: response({
        verdict: conflicts ? "conflicting" : "supported",
        reason: "Compared the rule's dates and distinguished an unrelated storm report.",
        evidenceIds: evidence
          .filter((_, index) => !conflicts || !originals[index].includes("Cape Head"))
          .map(({ id }) => id),
      }),
    };
  };
  const result = await ask(request, options);
  assert.equal(result.trace.reader.sourceReads, 3);
  assert.equal(result.trace.stop, "conflict");
  assert.deepEqual(result.answer.answers, []);
  assert.deepEqual(result.evidence.map(({ receipt }) => receipt.ref).sort(), ["e4", "e5"]);
  assert.equal(result.answer.conflicts[0].evidenceIds.length, 2);
  assert.deepEqual(
    compared.map((documents) => documents.length),
    [1, 3],
  );
  assert.deepEqual(
    result.trace.review.map(({ verdict }) => verdict),
    ["supported", "conflicting"],
  );
  const reviewCharges = result.trace.providers.filter(({ phase }) => phase === "review");
  assert.equal(reviewCharges.length, 2);
  assert(reviewCharges.every(({ chargedTokens, chargedCostNanoUsd }) => chargedTokens > 0 && chargedCostNanoUsd > 0));
  assert.equal(
    result.trace.reserved.tokens,
    result.trace.providers.reduce((sum, { chargedTokens }) => sum + chargedTokens, 0),
  );
  assert.equal((await replay(request, options, result.digest)).digest, result.digest);
  await writeAnswer(join(prepared.work, "conflict-output"), result, options);

  const exhausted = await ask({ ...request, budget: { maxTotalTokens: 9000 } }, options);
  assert.equal(exhausted.trace.stop, "provider_budget");
  assert.equal(exhausted.answer.status, "partial");
  assert.deepEqual(
    exhausted.evidence.map(({ receipt }) => receipt.ref),
    ["e4"],
  );

  const unavailable = await ask(request, {
    ...options,
    reviewer: {
      ...reviewer,
      recording: (input) =>
        JSON.parse(input.review.control).assertion.dimensions["review-purpose"] === "counterevidence"
          ? undefined
          : reviewer.recording(input),
    },
  });
  assert.equal(unavailable.trace.stop, "review_unavailable");
  assert.equal(unavailable.answer.status, "partial");
  assert.deepEqual(
    unavailable.evidence.map(({ receipt }) => receipt.ref),
    ["e4"],
  );

  const inconclusive = await ask(request, {
    ...options,
    reviewer: {
      ...reviewer,
      recording: (input) =>
        JSON.parse(input.review.control).assertion.dimensions["review-purpose"] === "counterevidence"
          ? {
              requestDigest: input.requestDigest,
              response: response({
                verdict: "limited",
                reason: "Applicability of the second rule date could not be established.",
                evidenceIds: [],
              }),
            }
          : reviewer.recording(input),
    },
  });
  assert.equal(inconclusive.trace.stop, "unsupported");
  assert.equal(inconclusive.trace.repairs, 1);
  assert.deepEqual(
    inconclusive.trace.review.map(({ verdict }) => verdict),
    ["supported", "limited"],
  );
  assert.deepEqual([inconclusive.answer.answers, inconclusive.evidence, inconclusive.context], [[], [], null]);

  const unrelated = await ask(request, {
    ...options,
    provider: {
      ...options.provider,
      recording: (input) =>
        input.phase === "plan"
          ? {
              requestDigest: input.requestDigest,
              response: response({
                intent: "narrative",
                counts: [],
                rounds: [{ terms: "Cape Head", selectors: ["sample/e4"] }],
              }),
            }
          : options.provider.recording(input),
    },
  });
  assert.equal(unrelated.trace.reader.sourceReads, 2);
  assert.equal(unrelated.trace.stop, "complete");
  assert.deepEqual(
    unrelated.evidence.map(({ receipt }) => receipt.ref),
    ["e4"],
  );
  assert.deepEqual(
    unrelated.trace.review.map(({ verdict }) => verdict),
    ["supported", "supported"],
  );
});

test("comparison catches paraphrased conflicting dates for the same adopted rule", async (t) => {
  const first = "On 2027-05-01, the Bluewater Board’s adopted Rule 42 takes effect for coastal flood reporting.";
  const second = "Bluewater requires coastal property flood reports under adopted Rule 42 beginning 2027-06-01.";
  const title = "Bluewater Rule 42 update";
  const prepared = await syntheticSnapshot(t, [first, { text: second, title }]);
  const request = {
    version: 1,
    scope: prepared.scope,
    arm: "original-only",
    turnId: "bluewater-rule-42",
    question: "When does Bluewater Rule 42 come into force?",
  } as const;
  const seen: number[] = [];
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
            response: response({ intent: "narrative", counts: [], rounds: [{ terms: "Bluewater", selectors: [] }] }),
          };
        const { original } = data as { original: { id: string; text: string }[] };
        assert(original.some(({ text }) => text === second));
        return {
          requestDigest,
          response: response({
            claims: [
              {
                kind: "fact",
                status: "confirmed",
                dimensions: [],
                text: first,
                citations: [{ evidence: original.find(({ text }) => text === first)!.id, quote: "2027-05-01" }],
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
        const { evidence, assertion } = JSON.parse(review.control);
        const originals = review.evidence.map(({ text }) => text);
        const comparing = assertion.dimensions["review-purpose"] === "counterevidence";
        const expected = comparing ? [first, second] : [first];
        if (comparing && originals.includes(title)) expected.push(title);
        assert.deepEqual(originals.toSorted(), expected.sort());
        seen.push(originals.length);
        return {
          requestDigest,
          response: response({
            verdict: comparing ? "conflicting" : "supported",
            reason: comparing
              ? "Both original bodies give distinct start dates for the same adopted rule."
              : "The original supports the reported date.",
            evidenceIds: evidence
              .filter((_: unknown, index: number) => originals[index] !== title)
              .map(({ id }: { id: string }) => id),
          }),
        };
      },
    },
  };
  const result = await ask(request, options);
  assert.equal(result.trace.stop, "conflict");
  assert.deepEqual(seen, [1, 3]);
  assert.deepEqual(result.answer.answers, []);
  assert.deepEqual(result.evidence.map(({ receipt }) => receipt.ref).sort(), ["e6", "e7"]);
  assert.equal((await replay(request, options, result.digest)).digest, result.digest);
  await writeAnswer(join(prepared.work, "bluewater-conflict"), result, options);

  const wiki = await scopedWiki(join(prepared.work, "bluewater-wiki"), prepared.scope, [
    { source: prepared.sources.at(-1)!, label: "Bluewater", field: "title" },
  ]);
  const guided = await ask(
    { ...request, arm: "wiki-assisted" },
    {
      ...options,
      snapshot: { ...options.snapshot, wiki },
    },
  );
  assert.equal(guided.trace.wiki, "hit");
  assert.equal(guided.trace.reader.sourceReads, 3);
  assert.equal(guided.trace.stop, "conflict");
  assert.equal(seen.at(-1), 3);
  assert.deepEqual(
    guided.evidence.map(({ receipt }) => receipt.field),
    ["text", "text"],
  );
});

test("comparison can clear a related original about a different rule without releasing it as support", async (t) => {
  const prepared = await syntheticSnapshot(t, [
    "The City Board adopted a different cyclone reporting rule as a waterfront permit condition, effective 2027-08-01.",
  ]);
  const request = {
    version: 1,
    scope: prepared.scope,
    arm: "original-only",
    turnId: "comparable-unrelated",
    question: "When does the Cycle Board's reporting rule take effect?",
  } as const;
  const options = independentlyReviewedSearch(prepared, ["waterfront permit"]);
  const finishPlan = options.provider.recording;
  let multiSource = false;
  options.provider.recording = (input) => {
    if (input.phase === "plan")
      return {
        requestDigest: input.requestDigest,
        response: response({
          intent: "narrative",
          counts: [],
          rounds: [{ terms: "waterfront permit", selectors: ["sample/e4"] }],
        }),
      };
    if (input.phase !== "draft") return finishPlan(input);
    const { original } = input.data as { original: { ref: string; id: string; text: string }[] };
    const primary = original.find(({ ref }) => ref === "e4")!;
    return {
      requestDigest: input.requestDigest,
      response: response({
        claims: [
          {
            kind: "fact",
            status: "confirmed",
            dimensions: [],
            text: multiSource ? "The Cycle Board and the City Board adopted different rules." : primary.text,
            citations: (multiSource ? original : [primary]).map(({ id }) => ({ evidence: id, quote: "" })),
          },
        ],
      }),
    };
  };
  options.reviewer!.recording = ({ requestDigest, review }) => {
    const { evidence, assertion } = JSON.parse(review.control);
    const originals = review.evidence.map(({ text }) => text);
    const cycle = originals.some((text) => text.includes("The Cycle Board") && text.includes("2027-05-01"));
    const city = originals.some(
      (text) => text.includes("The City Board") && text.includes("waterfront permit") && text.includes("2027-08-01"),
    );
    const supported =
      multiSource || assertion.dimensions["review-purpose"] === "counterevidence"
        ? cycle && city
        : cycle && originals.length === 1;
    return {
      requestDigest,
      response: response({
        verdict: supported ? "supported" : "unsupported",
        reason: "Each date belongs to the named board and its own rule.",
        evidenceIds: supported ? evidence.map(({ id }: { id: string }) => id) : [],
      }),
    };
  };
  const checked = await ask(request, options);
  assert.equal(checked.trace.stop, "complete");
  assert.deepEqual(
    checked.trace.review.map(({ verdict }) => verdict),
    ["supported", "supported"],
  );
  assert.deepEqual(
    checked.evidence.map(({ receipt }) => receipt.ref),
    ["e4"],
  );

  multiSource = true;
  const combined = await ask({ ...request, turnId: "multi-source-positive" }, options);
  assert.equal(combined.trace.stop, "complete");
  assert.deepEqual(
    combined.trace.review.map(({ verdict }) => verdict),
    ["supported"],
  );
  assert.deepEqual(combined.evidence.map(({ receipt }) => receipt.ref).sort(), ["e4", "e6"]);
  assert.equal(combined.context?.references.length, 2);
});

test("unread scoped counterevidence leaves a verified subset at the tool cap", async (t) => {
  const prepared = await syntheticSnapshot(t);
  const request = {
    version: 1,
    scope: prepared.scope,
    arm: "original-only",
    turnId: "clipped-conflict",
    question: "When does the cyclone reporting rule take effect?",
    budget: { toolCalls: 2 },
  } as const;
  const options = independentlyReviewedSearch(prepared, ["cyclone"]);
  const clipped = await ask(request, options);
  assert.equal(clipped.trace.reader.hits, 2);
  assert.equal(clipped.trace.reader.sourceReads, 1);
  assert.equal(clipped.trace.tools.length, 2);
  assert.equal(clipped.trace.stop, "tool_budget");
  assert.equal(clipped.answer.status, "partial");
  assert.equal(clipped.answer.limitation?.code, "tool_budget");
  assert.equal(clipped.answer.answers.length, 1);
  assert.equal(clipped.evidence.length, 1);
  assert.equal((await replay(request, options, clipped.digest)).digest, clipped.digest);

  const enough = await narrative(prepared, { conflict: true });
  assert.equal(enough.trace.stop, "conflict");
  assert.deepEqual(enough.evidence.map(({ receipt }) => receipt.ref).sort(), ["e4", "e5"]);
});

test("a reserved search call is distinct from exhausting the original reads", async (t) => {
  const prepared = await syntheticSnapshot(t);
  const request = {
    version: 1,
    scope: prepared.scope,
    arm: "original-only",
    turnId: "reserved-search",
    question: "When do the two consultations close?",
    budget: { toolCalls: 3 },
  } as const;
  const duplicate = independentlyReviewedSearch(prepared, ["consultation", "CONSULTATION"]);
  const repeated = await ask(request, duplicate);
  assert.equal(repeated.trace.stop, "tool_budget");
  assert.deepEqual(
    repeated.trace.tools.map(({ name }) => name),
    ["searchRecords", "readEvidence", "readEvidence"],
  );
  assert.equal(repeated.trace.reader.sourceReads, 2);

  const completed = await ask({ ...request, budget: { toolCalls: 5 } }, duplicate);
  assert.equal(completed.trace.stop, "repeated_plan");
  assert.equal(completed.trace.tools.filter(({ name }) => name === "searchRecords").length, 1);
  assert.deepEqual(
    completed.trace.tools.slice(-2).map(({ status }) => status),
    ["denied", "denied"],
  );

  const nextSearch = independentlyReviewedSearch(prepared, ["consultation", "meteorite"]);
  const exhausted = await ask(request, nextSearch);
  assert.equal(exhausted.trace.stop, "tool_budget");
  assert.equal(exhausted.answer.status, "partial");
  assert.equal(exhausted.trace.tools.length, 3);
  assert.deepEqual(exhausted.trace.tools.at(-1), { name: "searchRecords", status: "end" });
  assert.equal((await replay(request, nextSearch, exhausted.digest)).digest, exhausted.digest);

  const bothBodies = await ask({ ...request, budget: { toolCalls: 4 } }, nextSearch);
  assert.equal(bothBodies.trace.stop, "tool_budget");
  assert.equal(bothBodies.trace.reader.sourceReads, 2);
  assert.equal(bothBodies.trace.tools.length, 4);

  const checked = await ask({ ...request, budget: { toolCalls: 6 } }, nextSearch);
  assert.equal(checked.trace.stop, "no_new_evidence");
  assert.deepEqual(
    checked.trace.tools.slice(-2).map(({ status }) => status),
    ["denied", "denied"],
  );
  assert.equal(checked.trace.reader.sourceReads, 2);
});

test("fake clock traces deadline, repeated search, no new evidence and scoped miss", async (t) => {
  const prepared = await syntheticSnapshot(t);
  const late = await narrative(prepared, { expire: true });
  assert.equal(late.trace.stop, "deadline");
  assert.equal(late.trace.tools.length, 0);
  assert.equal((await narrative(prepared, { expire: true, expectedDigest: late.digest })).digest, late.digest);
  const repeated = await narrative(prepared, { searches: ["alien", "alien"] });
  assert.equal(repeated.trace.stop, "repeated_plan");
  assert.equal(repeated.trace.tools.length, 1);
  const noNew = await narrative(prepared, { searches: ["alien", "meteorite"] });
  assert.equal(noNew.trace.stop, "no_new_evidence");
  assert.equal(noNew.trace.tools.length, 2);
  const miss = await narrative(prepared, { searches: ["alien"], arm: "wiki-assisted" });
  assert.equal(miss.trace.stop, "source_not_found");
  assert.equal(miss.trace.wiki, "miss");
  const omission = await narrative(prepared, { followUp: true, arm: "wiki-assisted" });
  assert.equal(omission.trace.wiki, "omission_recovered");
  assert.equal(omission.answer.status, "verified");
});

test("literal conflict sides and projected status survive independent review", async (t) => {
  const prepared = await syntheticSnapshot(t);
  const conflict = await narrative(prepared, { conflict: true });
  assert.equal(conflict.trace.stop, "conflict");
  assert.equal(conflict.answer.conflicts[0].evidenceIds.length, 2);
  assert.equal(conflict.evidence.length, 2);
  assert.deepEqual(conflict.answer.answers, []);
  const projected = await narrative(prepared, { projection: true });
  assert.equal(projected.answer.labels[0].status, "projected");
  assert.equal(projected.answer.labels[0].kind, "inference");
});

test("original-only answer works with the Wiki physically detached", async (t) => {
  const prepared = await syntheticSnapshot(t);
  await rename(join(prepared.work, "wiki"), join(prepared.work, "detached-wiki"));
  const result = await narrative(prepared, {});
  assert.equal(result.answer.status, "verified");
  assert.equal(result.trace.wiki, "detached");
  assert(!result.trace.reader.reads.some(({ kind }) => kind.startsWith("wiki")));
});

test("legitimate subsets survive tool exhaustion and tampering cannot republish them", async (t) => {
  const { request, options, work } = await fixture(t);
  const partial = await ask({ ...request, budget: { toolCalls: 2 } }, options);
  assert.equal(partial.trace.stop, "tool_budget");
  assert.equal(partial.answer.status, "partial");
  assert.equal(partial.answer.answers.length, 1);
  assert.equal(partial.trace.tools.length, 2);
  const { digest: _digest, ...same } = partial;
  partial.answer.answers[0] = { ...partial.answer.answers[0], kind: "numeric", value: 9999, receiptId: "0".repeat(64) };
  partial.digest = contentDigest(same);
  await assert.rejects(writeAnswer(join(work, "tampered"), partial, options), /unsealed_result/);
  const exhausted = await ask({ ...request, budget: { maxTotalTokens: 50 } }, options);
  assert.equal(exhausted.trace.stop, "provider_budget");
  assert.equal(exhausted.trace.providers.length, 0);
  const abort = AbortSignal.abort();
  const cancelled = await ask(request, { ...options, signal: abort });
  assert.equal(cancelled.trace.stop, "cancelled");
  assert.deepEqual(cancelled.answer.answers, []);
});
