import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createQuery, searchRecords } from "../../search/src/index.ts";
import { ask, replay, writeAnswer } from "../src/index.ts";
import type { AskOptions, AskRequest } from "../src/index.ts";
import { metering, model, response, scopedWiki, syntheticSnapshot } from "./fixture.ts";

const oldDate = "The Bluewater Board adopted Rule 42 for flood reporting, effective 2027-05-01.";
const correction =
  "Bluewater Board correction to Rule 42: the adopted effective date is 2027-06-01. This supersedes the original date of 2027-05-01.";
const currentDate = "The corrected Bluewater Rule 42 effective date is 2027-06-01.";
const other = "The published harbor outlook projects 20 closures next season.";
const title = "Bluewater Board adopted flood reporting Rule 42, effective 2027-06-01";
const body =
  "Bluewater Board adopted Rule 42 for flood reporting. Bluewater flood reporting and Rule 42 reporting technical filing overview.";
const question = "When does the adopted Bluewater Rule 42 for flood reporting take effect?";
const privateReason = "Fixture explanation: the correction supersedes the primary date.";

test("completed rejection withholds the stale clause, its evidence, and its context before any repair", async (t) => {
  const { options, scope, work } = await syntheticSnapshot(t, [
    oldDate,
    { title: correction, text: "Published by the registrar." },
    other,
  ]);
  const config = (mode: "reject" | "repair" | "wrong-status" | "limited" | "outage"): AskOptions => ({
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
            rounds: [{ terms: "Bluewater", selectors: mode === "limited" ? ["sample/e8"] : [] }],
            counts: [],
          });
        const { original, verdict } = data as { original: { id: string; text: string }[]; verdict?: string };
        const claim = (text: string, from: string, quote: string, status = "confirmed") => ({
          text,
          kind: "fact",
          status,
          dimensions: [],
          citations: [{ evidence: original.find((row) => row.text === from)!.id, quote }],
        });
        if (phase === "repair") {
          assert.equal(verdict, mode === "limited" ? "limited" : "unsupported");
          assert(!JSON.stringify(data).includes(privateReason));
          return pack({
            claims:
              mode === "repair" || mode === "wrong-status"
                ? [claim(currentDate, correction, "2027-06-01", mode === "repair" ? "confirmed" : "projected")]
                : [],
          });
        }
        const claims = [claim(oldDate, oldDate, "2027-05-01")];
        if (mode === "limited") claims.push(claim(other, other, other, "projected"));
        return pack({ claims });
      },
    },
    reviewer: {
      model,
      metering,
      recording: ({ requestDigest, review }) => {
        const { assertion, evidence } = JSON.parse(review.control);
        const comparison = assertion.dimensions["review-purpose"] === "counterevidence";
        const originals = review.evidence.map(({ text }) => text);
        let verdict = "supported";
        if (assertion.text.endsWith(oldDate) && comparison) {
          assert(originals.includes(oldDate) && originals.includes(correction));
          if (mode === "outage") return;
          verdict = mode === "limited" ? "limited" : "unsupported";
        }
        if (assertion.text.endsWith(currentDate)) {
          assert(originals.includes(correction));
          if (assertion.dimensions.status !== "confirmed") verdict = "unsupported";
        }
        if (assertion.text.endsWith(other)) {
          assert(originals.includes(other));
          assert.equal(assertion.dimensions.status, "projected");
        }
        return {
          requestDigest,
          response: response({
            verdict,
            reason:
              verdict === "supported" ? "The current scope and stated status match the cited original." : privateReason,
            evidenceIds: verdict === "supported" ? evidence.map(({ id }: { id: string }) => id) : [],
          }),
        };
      },
    },
  });
  const request: AskRequest = { version: 1, turnId: "superseded", question, arm: "original-only", scope };

  const rejected = await ask(request, config("reject"));
  assert.equal(rejected.trace.stop, "unsupported");
  assert.deepEqual(
    rejected.trace.review.map(({ verdict }) => verdict),
    ["supported", "unsupported"],
  );
  assert.equal(rejected.trace.repairs, 1);
  assert.deepEqual(
    [rejected.answer.answers, rejected.answer.labels, rejected.evidence, rejected.context],
    [[], [], [], null],
  );
  assert(!JSON.stringify(rejected).includes(privateReason));
  assert.equal((await replay(request, config("reject"), rejected.digest)).digest, rejected.digest);
  const out = join(work, "superseded");
  await writeAnswer(out, rejected, config("reject"));
  assert.deepEqual(JSON.parse(await readFile(join(out, "answer.json"), "utf8")).answers, []);
  assert.deepEqual(JSON.parse(await readFile(join(out, "evidence.json"), "utf8")), []);

  const repaired = await ask(request, config("repair"));
  assert.equal(repaired.trace.stop, "complete");
  assert.deepEqual(
    repaired.trace.review.map(({ verdict }) => verdict),
    ["supported", "unsupported", "supported", "supported"],
  );
  assert.deepEqual(
    repaired.evidence.map(({ receipt, quote }) => [receipt.ref, receipt.field, quote]),
    [["e7", "title", "2027-06-01"]],
  );
  assert.equal(repaired.answer.labels[0].status, "confirmed");
  assert.deepEqual(
    repaired.context?.references.map(({ sourceId }) => sourceId),
    [repaired.evidence[0].receipt.sourceId],
  );

  const wrongStatus = await ask(request, config("wrong-status"));
  assert.equal(wrongStatus.trace.stop, "unsupported");
  assert.deepEqual(
    wrongStatus.trace.review.map(({ verdict }) => verdict),
    ["supported", "unsupported", "unsupported"],
  );
  assert.deepEqual([wrongStatus.answer.answers, wrongStatus.evidence, wrongStatus.context], [[], [], null]);

  const limited = await ask(request, config("limited"));
  assert.equal(limited.trace.stop, "unsupported");
  assert.equal(limited.answer.status, "partial");
  assert.deepEqual(
    limited.trace.review.map(({ verdict }) => verdict),
    ["supported", "limited", "supported", "supported"],
  );
  assert.deepEqual(
    limited.evidence.map(({ receipt, quote }) => [receipt.ref, quote]),
    [["e8", other]],
  );
  assert.equal(limited.answer.labels[0].status, "projected");
  assert.deepEqual(
    limited.context?.references.map(({ sourceId }) => sourceId),
    [limited.evidence[0].receipt.sourceId],
  );

  const unavailable = await ask(request, config("outage"));
  assert.equal(unavailable.trace.stop, "review_unavailable");
  assert.equal(unavailable.answer.status, "partial");
  assert.deepEqual(
    unavailable.trace.review.map(({ verdict }) => verdict),
    ["supported", "unavailable"],
  );
  assert.equal(unavailable.trace.repairs, 0);
  assert.deepEqual(
    unavailable.evidence.map(({ quote }) => quote),
    ["2027-05-01"],
  );
});

test("a ranked body cannot hide its public conflicting title when the same scoped budget can read it", async (t) => {
  const { options, scope, work, sources } = await syntheticSnapshot(t, [oldDate, { title, text: body }]);
  const terms = "Bluewater 42 technical";
  const query = createQuery({
    scope,
    trustedScope: scope,
    limits: { bytes: 1_000_000, pages: 0, hits: 7, sourceReads: 0 },
  });
  const native = await searchRecords(query, options.snapshot.originals, { text: terms, limit: 7 });
  assert.equal(native.status, "ok");
  assert.deepEqual(
    native.value.hits.map(({ ref, field }) => [ref, field]),
    [
      ["e7", "text"],
      ["e6", "text"],
    ],
  );
  const config: AskOptions = {
    ...options,
    now: () => 0,
    provider: {
      mode: "replay",
      model,
      metering,
      recording: ({ phase, requestDigest, data }) => {
        const pack = (value: unknown) => ({ requestDigest, response: response(value) });
        if (phase === "plan") return pack({ intent: "narrative", rounds: [{ terms, selectors: [] }], counts: [] });
        const { original } = data as { original: { id: string; text: string }[] };
        return pack({
          claims: [
            {
              text: oldDate,
              kind: "fact",
              status: "confirmed",
              dimensions: [],
              citations: [{ evidence: original.find(({ text }) => text === oldDate)!.id, quote: "2027-05-01" }],
            },
          ],
        });
      },
    },
    reviewer: {
      model,
      metering,
      recording: ({ requestDigest, review }) => {
        const { evidence } = JSON.parse(review.control);
        const originals = review.evidence.map(({ text }) => text);
        const conflicting = originals.includes(title);
        assert(originals.includes(oldDate));
        const proof = conflicting
          ? evidence.filter((_: unknown, i: number) => [oldDate, title].includes(originals[i]))
          : evidence;
        return {
          requestDigest,
          response: response({
            verdict: conflicting ? "conflicting" : "supported",
            reason: conflicting
              ? "The public notices assign incompatible dates to the same rule."
              : "The cited original specifies May 1.",
            evidenceIds: proof.map(({ id }: { id: string }) => id),
          }),
        };
      },
    },
  };
  const request: AskRequest = { version: 1, turnId: "body-title-conflict", question, arm: "original-only", scope };
  const answer = await ask(request, config);
  assert.equal(answer.trace.stop, "conflict");
  assert.equal(answer.trace.tools.length, 5);
  assert.deepEqual(
    answer.trace.tools.map(({ status }) => status),
    ["ok", "ok", "ok", "ok", "denied"],
  );
  assert.deepEqual(answer.answer.answers, []);
  assert.deepEqual(
    answer.evidence.map(({ receipt }) => [receipt.ref, receipt.field]),
    [
      ["e6", "text"],
      ["e7", "title"],
    ],
  );
  assert.equal((await replay(request, config, answer.digest)).digest, answer.digest);
  await writeAnswer(join(work, "body-conflict"), answer, config);

  const tight = await ask({ ...request, budget: { toolCalls: 4 } }, config);
  assert.equal(tight.trace.stop, "conflict");
  assert.equal(tight.trace.tools.length, 4);
  assert.deepEqual(
    tight.evidence.map(({ id }) => id),
    answer.evidence.map(({ id }) => id),
  );

  const wiki = await scopedWiki(join(work, "conflict-view"), scope, [
    { source: sources[6], label: terms, field: "title" },
  ]);
  const guided = await ask({ ...request, arm: "wiki-assisted" }, { ...config, snapshot: { ...config.snapshot, wiki } });
  assert.equal(guided.trace.stop, "conflict");
  assert.deepEqual(
    guided.evidence.map(({ id }) => id),
    answer.evidence.map(({ id }) => id),
  );

  const restricted = await syntheticSnapshot(t, [oldDate, { title, text: body, titleAccess: "private" }]);
  const exact = await ask(request, {
    ...config,
    ...restricted.options,
    provider: {
      ...config.provider,
      recording: (input) => {
        assert(!JSON.stringify(input.data).includes(title));
        if (input.phase !== "plan") return config.provider.recording(input);
        return {
          requestDigest: input.requestDigest,
          response: response({
            intent: "narrative",
            rounds: [{ terms, selectors: ["sample/e6"] }],
            counts: [],
          }),
        };
      },
    },
  });
  assert.equal(exact.trace.stop, "complete");
  assert.deepEqual(
    exact.trace.tools.slice(-2).map(({ status }) => status),
    ["denied", "denied"],
  );
  assert.deepEqual(
    exact.evidence.map(({ receipt, quote }) => [receipt.ref, receipt.field, quote]),
    [["e6", "text", "2027-05-01"]],
  );
  assert(!JSON.stringify(exact).includes(title));
});
