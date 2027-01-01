import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { ask, replay, writeAnswer } from "../src/index.ts";
import type { AskOptions, AskRequest } from "../src/index.ts";
import { fixture, metering, model, response, syntheticSnapshot } from "./fixture.ts";

const letter = "EFRAG draft comment letter consultation responses are due on 2027-01-19.";
const agenda = "EFRAG sustainability reporting work agenda consultation responses are due on 2027-02-15.";
const relation = "The EFRAG work agenda consultation closes 27 days after the draft comment letter consultation.";
const letterQuestion = "When does the EFRAG draft comment letter consultation close?";
const agendaQuestion = "When does the EFRAG work agenda consultation close?";
const comparisonQuestion = "How does its deadline compare with the EFRAG work agenda consultation?";

async function consultations(t: TestContext) {
  const prepared = await syntheticSnapshot(t, [agenda]);
  const bindings = new Map<string, { priorReference?: { ref: string }; question: string }>();
  const applicability = new Map<string, string | undefined>();
  const options: AskOptions = {
    ...prepared.options,
    now: () => 0,
    provider: {
      mode: "replay",
      model,
      metering,
      recording: ({ phase, data, requestDigest }) => {
        const control = data as {
          question: string;
          priorReference?: { ref: string };
          original?: { id: string; text: string }[];
        };
        assert(!JSON.stringify(data).includes("Old assistant text"));
        if (phase === "plan") {
          bindings.set(control.question, control);
          const terms = /compare/iu.test(control.question)
            ? "EFRAG"
            : control.question === agendaQuestion || control.priorReference?.ref === "e6"
              ? "work agenda"
              : "draft comment letter";
          return {
            requestDigest,
            response: response({ intent: "narrative", counts: [], rounds: [{ terms, selectors: [] }] }),
          };
        }
        const rows = control.original!;
        return {
          requestDigest,
          response: response({
            claims: [
              {
                text: rows.length === 2 ? relation : rows[0].text,
                citations: rows.map(({ id }) => ({ evidence: id, quote: "" })),
                kind: "fact",
                status: "consultation",
                dimensions: [],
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
        const originals = review.evidence.map(({ text }) => text);
        const supported =
          assertion.text === relation
            ? originals.includes(letter) && originals.includes(agenda)
            : originals.includes(assertion.text);
        applicability.set(assertion.dimensions.question, assertion.dimensions["question-reference"]);
        return {
          requestDigest,
          response: response({
            verdict: supported ? "supported" : "unsupported",
            reason: "The recorded consultation dates support the assertion.",
            evidenceIds: supported ? evidence.map(({ id }: { id: string }) => id) : [],
          }),
        };
      },
    },
  };
  const base = { version: 1, scope: prepared.scope, arm: "original-only" } as const;
  return { ...prepared, base, bindings, applicability, options };
}

test("multiple originals cited by one verified comparative clause leave the next unqualified turn ambiguous", async (t) => {
  const { base, options } = await consultations(t);
  const first = await ask(
    { ...base, turnId: "compare", question: "Compare the EFRAG draft letter and work agenda closing dates." },
    options,
  );
  assert.equal(first.trace.stop, "complete");
  assert.equal(first.answer.answers.length, 1);
  assert.deepEqual(first.evidence.map(({ receipt }) => receipt.ref).sort(), ["e2", "e6"]);
  const followUp: AskRequest = {
    ...base,
    turnId: "unqualified",
    question: "When does it close?",
    context: first.context,
  };
  const result = await ask(followUp, options);
  assert.equal(result.trace.stop, "ambiguous_reference");
  assert.deepEqual([result.answer.answers, result.evidence, result.trace.tools], [[], [], []]);
  assert.equal(first.context?.references.length, 2);
  assert.equal((await replay(followUp, options, result.digest)).digest, result.digest);
});

test("a named comparator keeps the prior subject while a new named question stays independent", async (t) => {
  const { base, bindings, applicability, options, work } = await consultations(t);
  const first = await ask({ ...base, turnId: "letter", question: letterQuestion }, options);
  assert.deepEqual(
    first.evidence.map(({ receipt }) => receipt.ref),
    ["e2"],
  );
  const context = { ...first.context!, assistant: "Old assistant text throws away the prior document." };
  const input = { ...base, turnId: "named-counterpart", question: comparisonQuestion, context };
  const compared = await ask(input, options);
  assert.equal(compared.trace.tools[0].name, "recheckReference");
  assert.equal(compared.trace.stop, "complete");
  assert.equal(bindings.get(comparisonQuestion)?.priorReference?.ref, "e2");
  assert.match(applicability.get(comparisonQuestion)!, /Prior subject for context sample\/e2/u);
  assert.deepEqual(compared.evidence.map(({ receipt }) => receipt.ref).sort(), ["e2", "e6"]);
  assert.equal((await replay(input, options, compared.digest)).digest, compared.digest);
  await writeAnswer(join(work, "named-comparison"), compared, options);

  const direct = await ask({ ...base, turnId: "direct", question: "When does it close?", context }, options);
  assert.equal(direct.trace.stop, "complete");
  assert.equal(direct.trace.tools[0].name, "recheckReference");
  assert.deepEqual(
    direct.evidence.map(({ receipt }) => receipt.ref),
    ["e2"],
  );
  const standalone = await ask({ ...base, turnId: "standalone", question: agendaQuestion, context }, options);
  assert.equal(standalone.trace.stop, "complete");
  assert(!standalone.trace.tools.some(({ name }) => name === "recheckReference"));
  assert.equal(bindings.get(agendaQuestion)?.priorReference, undefined);
  assert.deepEqual(
    standalone.evidence.map(({ receipt }) => receipt.ref),
    ["e6"],
  );

  const fronted = "Compared with the EFRAG work agenda consultation, how does its deadline differ?";
  const frontedResult = await ask({ ...base, turnId: "fronted-comparator", question: fronted, context }, options);
  assert.equal(frontedResult.trace.stop, "complete");
  assert.equal(frontedResult.trace.tools[0].name, "recheckReference");
  assert.equal(bindings.get(fronted)?.priorReference?.ref, "e2");

  const selfContained = "How does the EFRAG work agenda compare with its draft comment letter?";
  const contained = await ask({ ...base, turnId: "self-contained", question: selfContained, context }, options);
  assert.equal(contained.trace.stop, "complete");
  assert(!contained.trace.tools.some(({ name }) => name === "recheckReference"));
  assert.equal(bindings.get(selfContained)?.priorReference, undefined);
});

test("leading and trailing comparison operands bind to the distinct prior consultation in each dialogue", async (t) => {
  const { base, options, work } = await consultations(t);
  const trailing = "How does the EFRAG work agenda deadline compare to that one?";
  const alternate = "Compare the EFRAG work agenda deadline with it.";
  const fronted = "Compared with it, how much earlier or later does the EFRAG work agenda consultation close?";
  const questions = [trailing, alternate, fronted];
  const explicitOperands = [
    "Compared with that one in the ISSB letter, how does the EFRAG work agenda deadline differ?",
    "Compared with that one in sample/e1, how does the EFRAG work agenda deadline differ?",
  ];
  const dates = { e1: "ISSB consultation comments are due on 2027-02-19.", e2: letter };
  const comparisons = {
    e1: "The EFRAG work agenda closes four days before the ISSB consultation.",
    e2: "The EFRAG work agenda closes 27 days after the EFRAG draft comment letter consultation.",
  };
  const bindings = new Map<string, { digest: string; reference?: string }>();
  const config: AskOptions = {
    ...options,
    provider: {
      mode: "replay",
      model,
      metering,
      recording: ({ phase, requestDigest, data }) => {
        const control = data as {
          question: string;
          priorReference?: { ref: keyof typeof dates };
          original?: { ref: string; id: string; text: string }[];
        };
        const explicit = explicitOperands.includes(control.question);
        const comparing = explicit || questions.includes(control.question);
        const ref = explicit ? "e1" : control.priorReference?.ref;
        if (phase === "plan") {
          bindings.set(control.question, { digest: requestDigest, reference: control.priorReference?.ref });
          return {
            requestDigest,
            response: response(
              comparing && !ref
                ? { intent: "clarify", counts: [], rounds: [] }
                : {
                    intent: "narrative",
                    counts: [],
                    rounds: [
                      {
                        terms: "evergreen",
                        selectors: comparing
                          ? ["sample/" + ref, "sample/e6"]
                          : [control.question.includes("ISSB") ? "sample/e1" : "sample/e2"],
                      },
                    ],
                  },
            ),
          };
        }
        return {
          requestDigest,
          response: response({
            claims: [
              {
                text: comparing ? comparisons[ref!] : control.original![0].text.split(" Send")[0],
                citations: control.original!.map(({ id, text }) => ({ evidence: id, quote: text.split(" Send")[0] })),
                kind: "fact",
                status: "consultation",
                dimensions: [],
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
        const originals = review.evidence.map(({ text }) => text.split(" Send")[0]);
        const ref = assertion.text === comparisons.e1 ? "e1" : assertion.text === comparisons.e2 ? "e2" : undefined;
        const supported = ref
          ? originals.includes(dates[ref]) &&
            originals.includes(agenda) &&
            (explicitOperands.includes(assertion.dimensions.question) ||
              assertion.dimensions["question-reference"]?.startsWith("Prior subject for context sample/" + ref + " "))
          : originals.includes(assertion.text);
        return {
          requestDigest,
          response: response({
            verdict: supported ? "supported" : "unsupported",
            reason: "Each approved scope-bound consultation supplies its own date.",
            evidenceIds: supported ? evidence.map(({ id }: { id: string }) => id) : [],
          }),
        };
      },
    },
  };

  const digests = new Set<string>();
  for (const [ref, question] of [
    ["e1", "When does the ISSB consultation close?"],
    ["e2", letterQuestion],
  ] as const) {
    const first = await ask({ ...base, turnId: "first-" + ref, question }, config);
    assert.deepEqual(
      first.evidence.map(({ receipt }) => receipt.ref),
      [ref],
    );
    for (const [index, question] of questions.entries()) {
      const request: AskRequest = {
        ...base,
        turnId: "comparison-" + ref + "-" + index,
        question,
        context: first.context,
      };
      const compared = await ask(request, config);
      assert.equal(compared.trace.stop, "complete");
      assert.equal(compared.trace.tools[0].name, "recheckReference");
      assert.equal(bindings.get(question)?.reference, ref);
      const [comparison] = compared.answer.answers;
      assert(comparison.kind === "narrative");
      assert.equal(comparison.text, comparisons[ref]);
      assert.deepEqual(compared.evidence.map(({ receipt }) => receipt.ref).sort(), [ref, "e6"]);
      assert.equal((await replay(request, config, compared.digest)).digest, compared.digest);
      if (question === trailing) {
        digests.add(bindings.get(question)!.digest);
        await writeAnswer(join(work, "trailing-" + ref), compared, config);
        const uncertain = await ask({ ...request, turnId: "multiple-" + ref, context: compared.context }, config);
        assert.equal(uncertain.trace.stop, "ambiguous_reference");
        assert.deepEqual([uncertain.answer.answers, uncertain.evidence, uncertain.trace.tools], [[], [], []]);
      }
    }
    if (ref === "e2") {
      for (const [index, question] of explicitOperands.entries()) {
        const result = await ask(
          { ...base, turnId: "explicit-operand-" + index, question, context: first.context },
          config,
        );
        assert.equal(result.trace.stop, "complete");
        assert.equal(bindings.get(question)?.reference, undefined);
        assert(!result.trace.tools.some(({ name }) => name === "recheckReference"));
        const [comparison] = result.answer.answers;
        assert(comparison.kind === "narrative");
        assert.equal(comparison.text, comparisons.e1);
      }
    }
  }
  assert.equal(digests.size, 2);
});

test("public cancellation at final artifact validation clears an otherwise verified partial", async (t) => {
  const { request, options } = await fixture(t);
  const input = { ...request, budget: { toolCalls: 2 } };
  let controller: AbortController | undefined;
  let revoke = false;
  let active = true;
  let reached = 0;
  const original = fs.mkdtemp;
  const scratch = t.mock.method(fs, "mkdtemp", async (prefix: string) => {
    const directory = await original(prefix);
    if (basename(prefix) === "ake answer contract ") {
      reached++;
      if (revoke) active = false;
      controller?.abort();
    }
    return directory;
  });
  syncBuiltinESMExports();
  try {
    const partial = await ask(input, options);
    assert.equal(partial.trace.stop, "tool_budget");
    assert.equal(partial.answer.answers.length, 1);
    assert.equal(partial.calculations.length, 1);
    assert.equal(reached, 1);

    controller = new AbortController();
    const cancelled = await ask(input, { ...options, signal: controller.signal });
    assert.equal(reached, 2);
    assert(controller.signal.aborted);
    assert.equal(cancelled.trace.stop, "cancelled");
    assert.deepEqual(
      [cancelled.answer.answers, cancelled.calculations, cancelled.evidence, cancelled.context],
      [[], [], [], null],
    );

    controller = new AbortController();
    revoke = true;
    const revoked = await ask(input, {
      ...options,
      signal: controller.signal,
      currentScope: () => (active ? request.scope : null),
    });
    assert.equal(reached, 3);
    assert(controller.signal.aborted);
    assert.equal(revoked.trace.stop, "revoked");
    assert.deepEqual(
      [revoked.answer.answers, revoked.calculations, revoked.evidence, revoked.context],
      [[], [], [], null],
    );
  } finally {
    scratch.mock.restore();
    syncBuiltinESMExports();
  }
});
