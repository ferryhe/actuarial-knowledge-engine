import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { canonical, contentDigest, recordId, scopeDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Json, Scope, Source } from "../../../contracts/v1/src/index.ts";
import { invokeClaude } from "../../../providers/claude/src/index.ts";
import { extract } from "../../extract/src/index.ts";
import type { ExtractRequest } from "../../extract/src/index.ts";
import { resolve } from "../src/index.ts";
import type { ResolveRequest } from "../src/index.ts";

type Example = {
  title: string;
  text: string;
  missing: string;
  prompt: string;
  subject: string;
  fact?: {
    key: string;
    value: string;
    role: string;
    status: string;
    quote?: string;
    dimensions?: Record<string, string>;
  };
  period?: boolean;
  earlier?: { text: string; value: string };
  beforeCorrection?: true;
  grouped?: true;
  olderOnly?: "candidate" | "original";
  publisher?: string;
  entities?: { id: string; name: string; aliases: string[] }[];
  originText?: string;
  targetDetails?: Record<string, string>;
  maxCandidateHints?: number;
};
const published = "Published 2026-11-10. ";
const recordedDate = "2026-11-10";
const earlierDate = "2026-10-10";
const rows = async (path: string) =>
  (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

async function approvedReplay(t: TestContext, example: Example) {
  const base = await mkdtemp(join(tmpdir(), "resolve replay "));
  t.after(() => rm(base, { recursive: true, force: true }));
  const scope: Scope = {
    kbId: "climate",
    inputRevision: "resolver-replay",
    inputRoot: contentDigest("approved resolver replay"),
    cutoff: example.beforeCorrection ? { kind: "history", through: "2026-10-31" } : { kind: "edition", ref: "demo" },
    asOf: "2026-12-31",
    visibility: ["public"],
    tools: ["read-evidence"],
    outbound: [],
  };
  const { kbId, inputRevision } = scope;
  const origin =
    example.originText ??
    example.subject +
      (example.period ? " exposure for the 2026 program is missing its denominator." : " had a pending question.");
  const examples = [
    ["question", "Pending question", origin],
    ["method", example.title, example.text],
  ];
  if (example.earlier) examples.push(["earlier", example.title + " (earlier)", example.earlier.text]);
  const sources = examples.map(([key, title, text]) => {
    const nativeKey = "extract/demo/" + key;
    const revision = contentDigest([key, title, text]);
    const source: Omit<Source, "digest"> = {
      kbId,
      inputRevision,
      edition: "demo",
      id: recordId(kbId, nativeKey, revision),
      nativeKey,
      revision,
      date: {
        status: "known",
        role: "source",
        precision: "month",
        value: key === "earlier" || (key === "question" && example.beforeCorrection) ? "2026-10" : "2026-11",
      },
      publication: "published",
      access: "public",
      qualifiers: [],
      ...(key === "method" && example.publisher
        ? { extensions: { "io.github.ferryhe.climate": { source: example.publisher } } }
        : {}),
      fields: { title: { text: title, access: "public" }, text: { text, access: "public" } },
    };
    return { ...source, digest: contentDigest(source) };
  });
  const [questionSource, , earlier] = sources;
  const candidates = example.beforeCorrection || example.olderOnly ? [earlier] : sources.slice(1);
  const candidateHints = candidates.slice(0, example.maxCandidateHints ?? candidates.length);
  const records = sources.map(({ nativeKey: sourceKey, revision, date, publication, access, id, qualifiers }) => {
    const nativeKey = sourceKey.slice("extract/".length);
    const extensions =
      example.grouped && id !== questionSource.id
        ? { "io.github.ferryhe.climate": { entry: { kind: "events" } } }
        : undefined;
    return {
      kbId,
      id: recordId(kbId, nativeKey, revision),
      nativeKey,
      revision,
      sourceIds: [id],
      date,
      publication,
      access,
      qualifiers,
      ...(extensions ? { extensions } : {}),
    };
  });
  async function pin(path: string, text: string) {
    await writeFile(join(base, path), text);
    return { path, sha256: sha256(text) };
  }
  const recordsPin = await pin("records.jsonl", records.map(canonical).join(""));
  const sourcesPin = await pin("sources.jsonl", sources.map(canonical).join(""));
  const schema = await pin("schema.md", "Climate extraction and precise evidence.\n");
  const groups = example.grouped
    ? await pin(
        "groups.jsonl",
        canonical({
          groupIndex: 0,
          recordIds: [records[2].id, records[1].id],
          latestRecordId: records[1].id,
        }),
      )
    : undefined;
  const r = {
    version: 1,
    kbId,
    inputRevision,
    inputs: { "catalog.json": { sha256: scope.inputRoot } },
    counts: {
      updates: groups ? 1 : records.length,
      summaries: 0,
      eventVersions: groups ? 2 : 0,
      sourceProfiles: 0,
      ...(groups ? { eventGroups: 1 } : {}),
    },
    outputs: {
      "records.jsonl": recordsPin.sha256,
      "sources.jsonl": sourcesPin.sha256,
      ...(groups ? { "event-groups.jsonl": groups.sha256 } : {}),
    },
  };
  const reconciliation = await pin("reconciliation.json", canonical({ ...r, contentDigest: contentDigest(r) }));
  const replayPin = (replay: unknown) => pin("replay.json", canonical(replay));
  const extraction: ExtractRequest = {
    version: 1,
    schema,
    records: recordsPin,
    sources: sourcesPin,
    reconciliation,
    scope,
    trustedScope: scope,
    limits: { maxPartBytes: 512, maxBatchBytes: 1024 },
    provider: {
      model: "claude-sonnet-4-6",
      budget: { maxTotalTokens: 2000, maxOutputTokens: 500, timeoutMs: 3000, maxCostNanoUsd: 0 },
      metering: {
        inputTokenCeiling: 1500,
        nanoUsdPerToken: { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
      },
      replay: await replayPin({}),
    },
  };

  const inventory = join(base, "inventory");
  await extract(extraction, inventory, base);
  type Recording = { requestDigest: string; response: Json };
  const replay = Object.fromEntries<Recording>(
    (await rows(join(inventory, "read-receipts.jsonl"))).map((entry) => [
      entry.batchId,
      { requestDigest: "0".repeat(64), response: null },
    ]),
  );
  extraction.provider.replay = await replayPin(replay);
  await extract(extraction, join(base, "calibration"), base, async (input, options) => {
    const result = await invokeClaude(input, options);
    const metadata = input.messages[0].content[0];
    assert(metadata.type === "text" && result.receipt);
    const { batchId, sourceId, partOrder } = JSON.parse(metadata.text);
    const source = sources.find(({ id }) => id === sourceId)!;
    const fields: Source["fields"] = source.fields;
    const textPart = partOrder.find((part: { field: string }) => part.field === "text");
    const cited = (quote: string) => {
      const text = source.fields.text.text;
      const index = text.indexOf(quote);
      assert(index >= 0);
      const start = Buffer.byteLength(text.slice(0, index));
      return { partId: textPart.id, start, end: start + Buffer.byteLength(quote), quote };
    };
    const value = source.id === earlier?.id ? example.earlier?.value : example.fact?.value;
    const fact = source.id !== questionSource.id && example.fact;
    const asOf = source.id === earlier?.id ? earlierDate : recordedDate;
    const facts =
      source.id === questionSource.id && example.targetDetails
        ? [
            {
              kind: "metric",
              role: "rainfall-metric",
              status: "unknown",
              evidence: [cited(origin)],
              asOf: { role: "source", precision: "unknown", value: "", evidence: [] },
              details: Object.entries(example.targetDetails).map(([key, value]) => ({ key, value })),
            },
          ]
        : fact && value
          ? [
              {
                kind: "claim",
                role: fact.role,
                status: fact.status,
                evidence: [cited(fact.quote ?? source.fields.text.text.slice(published.length))],
                asOf: { role: "published", precision: "day", value: asOf, evidence: [cited(asOf)] },
                details: [
                  { key: fact.key, value },
                  ...Object.entries(fact.dimensions ?? {}).map(([key, value]) => ({ key, value })),
                ],
              },
            ]
          : [];
    const questions =
      source.id === questionSource.id
        ? [
            {
              missing: example.missing,
              prompt: example.prompt,
              priorityReason: "Useful for comparison.",
              candidateSourceIds: example.olderOnly === "original" ? [] : candidateHints.map(({ id }) => id),
              targetFactIndices: example.targetDetails ? [0] : [],
              evidence: [cited(origin)],
            },
          ]
        : [];
    const output = {
      reads: partOrder.map(({ field, id }: { field: string; id: string }) => ({
        partId: id,
        tail: Array.from(fields[field].text).slice(-16).join(""),
      })),
      facts,
      questions,
      emptyReason: facts.length || questions.length ? "" : "No extracted proposals.",
    };
    replay[batchId] = {
      requestDigest: result.receipt.requestDigest,
      response: {
        content: [{ type: "text", text: JSON.stringify(output) }],
        model: input.model,
        type: "message",
        role: "assistant",
        stop_reason: "end_turn",
        usage: { input_tokens: 100, output_tokens: 100 },
      },
    };
    return result;
  });
  extraction.provider.replay = await replayPin(replay);
  const result = await extract(extraction, join(base, "extract"), base);
  assert.equal(result.status, "ok");
  const [question] = await rows(join(base, "extract/open-questions.jsonl"));
  async function request(
    fields: string[],
    maxSpend: number,
    missing?: string | { kind: "field"; name: string },
    correction = false,
  ): Promise<ResolveRequest> {
    const check = typeof missing === "string" ? { kind: "document", name: missing } : missing;
    const anchors = await pin(
      "anchors.json",
      canonical({
        version: 1,
        kbId,
        inputRevision,
        scopeDigest: scopeDigest(scope),
        entities: example.entities ?? [],
        replacements: correction ? [{ kbId, newer: records[1].id, older: records[2].id }] : [],
        lookups: [
          {
            questionId: question.id,
            subject: example.subject,
            originals: fields.length
              ? (check ? [questionSource, ...candidates] : candidates).map((source) => ({
                  sourceId: source.id,
                  fields,
                }))
              : [],
            ...(check ? { missing: check } : {}),
          },
        ],
      }),
    );
    return {
      version: 1,
      scope,
      trustedScope: scope,
      extract: { directory: "extract", contentDigest: result.contentDigest },
      approval: {
        schema,
        records: recordsPin,
        sources: sourcesPin,
        reconciliation,
        anchors,
        ...(groups ? { groups } : {}),
      },
      limits: { maxQuestions: 1, maxSpend },
    };
  }
  return { base, request, question };
}

test("a draft candidate needing a newly read title follows original approval, spend and completion", async (t) => {
  const { base, request, question } = await approvedReplay(t, {
    title: "Port A 2026 program survey methods",
    subject: "Port A",
    text: published + "The Port A exposure methods specify 137 surveyed staff per observation.",
    missing: "denominator",
    prompt: "What exposure denominator did Port A use in the 2026 program?",
    period: true,
    fact: { key: "denominator", value: "137 surveyed staff", role: "measurement-method", status: "unknown" },
  });
  const upstream = await rows(join(base, "extract/evidence.jsonl"));
  assert(upstream.every((span) => span.field !== "title"));
  for (const [name, fields, spend, expected, reads] of [
    ["uncharged", ["title"], 2, "spend_limit", []],
    ["not approved", ["text"], 3, "no_supported_answer", ["text"]],
    ["interrupted", ["title"], 3, "original_incomplete", ["title"]],
    ["complete", ["title"], 3, "original_evidence", ["title"]],
  ] as const) {
    const out = join(base, name);
    const read: string[] = [];
    await resolve(await request([...fields], spend), out, base, ({ field, text }) => {
      read.push(field);
      if (name === "interrupted") throw new Error("read interrupted");
      return text;
    });
    assert.deepEqual(read, reads);
    const [disposition] = await rows(join(out, "resolutions.jsonl"));
    assert.equal(disposition.id, question.id);
    assert.equal(disposition.reason, expected);
    assert.deepEqual(
      disposition.trace.map((step: { phase: string }) => step.phase),
      ["draft", "draft", ...reads.map(() => "original")],
    );
    const report = JSON.parse(await readFile(join(out, "resolution-report.json"), "utf8"));
    assert.equal(report.spend.actual, 2 + reads.length);
    const patches = await rows(join(out, "draft-patches.jsonl"));
    if (name === "complete") {
      assert.equal(patches[0].value, "137 surveyed staff");
      assert.equal(
        patches[0].evidence.find((span: { field: string }) => span.field === "title").quote,
        "Port A 2026 program survey methods",
      );
      assert.equal(disposition.trace.at(-1).status, "read");
    } else {
      assert.equal(disposition.status, "still_open");
      assert.equal(patches.length, 0);
      if (name === "interrupted") assert.equal(disposition.trace.at(-1).status, "failed");
    }
  }
});

test("native date details and endpoint take the same draft path under the exact budget", async (t) => {
  for (const [missing, key, value = "2027-09-30", expected = true] of [
    ["effective-date", "effective-date"],
    ["effective-date", "endpoint"],
    ["confirmed-effective-date", "endpoint"],
    ["confirmed-effective-date", "endpoint", "2027-09-30 or 2027-10-15", false],
  ] as const) {
    const { base, request } = await approvedReplay(t, {
      title: "Coast Standard",
      text: published + "The Coast Standard confirmed effective date is " + value + ".",
      missing,
      prompt: "What effective date did the Coast Standard confirm?",
      subject: "Coast Standard",
      fact: { key, value, role: "confirmed-effective-date", status: "confirmed" },
    });
    const out = join(base, "out");
    await resolve(await request(["text"], 2), out, base, () => assert.fail("original read"));
    const [answer] = await rows(join(out, "resolutions.jsonl"));
    assert.equal(answer.reason, expected ? "draft_evidence" : "spend_limit");
    assert.equal(answer.answer?.value, expected ? value : undefined);
    assert.equal(answer.answer?.asOf.value, expected ? recordedDate : undefined);
    assert(answer.trace.every((step: { phase: string }) => step.phase === "draft"));
  }
});

test("a proposed effective date or a different deadline does not become a confirmed date", async (t) => {
  for (const [role, status, statement] of [
    ["proposed-effective-date", "proposed", "The Coast Standard proposed effective date is 2027-09-30."],
    ["consultation-comment-close", "confirmed", "The Coast Standard consultation comments close on 2027-09-30."],
  ]) {
    const { base, request } = await approvedReplay(t, {
      title: "Coast Standard",
      text: published + statement,
      missing: "effective-date",
      prompt: "What effective date did the Coast Standard confirm?",
      subject: "Coast Standard",
      fact: { key: "endpoint", value: "2027-09-30", role, status },
    });
    const out = join(base, "out");
    await resolve(await request(["text"], 3), out, base);
    const [answer] = await rows(join(out, "resolutions.jsonl"));
    assert.equal(answer.status, "still_open");
    assert.deepEqual(await rows(join(out, "draft-patches.jsonl")), []);
  }
});

test("reviewed replacements settle the current date while prior scope and unrelated disagreements retain their evidence", async (t) => {
  const latest = "2027-09-30";
  const previous = "2027-08-31";
  const current = "What is the current confirmed effective date for the Coast Standard?";
  const earlier = "What was the confirmed effective date in the earlier Coast Standard notice?";
  for (const [prompt, correction, beforeCorrection, answer] of [
    [current, true, undefined, latest],
    [current, false, undefined, undefined],
    ["Before the current correction, " + earlier, true, undefined, undefined],
    [earlier, false, true, previous],
  ] as const) {
    const { base, request } = await approvedReplay(t, {
      title: "Coast Standard",
      subject: "Coast Standard",
      missing: "effective-date",
      prompt,
      beforeCorrection,
      text: published + "The Coast Standard confirmed effective date is " + latest + ".",
      fact: { key: "endpoint", value: latest, role: "confirmed-effective-date", status: "confirmed" },
      earlier: {
        text: "Published " + earlierDate + ". The Coast Standard confirmed effective date is " + previous + ".",
        value: previous,
      },
    });
    const out = join(base, "out");
    await resolve(await request(["text"], 3, undefined, correction), out, base, () => assert.fail("original read"));
    const [result] = await rows(join(out, "resolutions.jsonl"));
    const conflicts = await rows(join(out, "conflicts.jsonl"));
    const relations = await rows(join(out, "relations.jsonl"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    if (answer) {
      assert.equal(result.reason, "draft_evidence");
      assert.equal(patches[0].value, answer);
      assert.equal(conflicts.length, 0);
    } else {
      assert.equal(result.reason, "disputed");
      assert.equal(patches.length, 0);
      assert.deepEqual(
        conflicts[0].sides.map(({ value }: { value: string }) => value),
        [previous, latest],
      );
    }
    if (correction) {
      assert.equal(relations[0].predicate, "supersedes");
      assert.equal(relations[0].older.recordedAsOf.value, "2026-10");
      assert.equal(relations[0].newer.recordedAsOf.value, "2026-11");
    }
    if (answer === latest) {
      const [oldProof] = result.superseded;
      assert.equal(oldProof.value, previous);
      assert.equal(oldProof.asOf.value, earlierDate);
      assert.equal(oldProof.replacedBySourceId, relations[0].newer.sourceId);
      assert(oldProof.evidence.some(({ quote }: { quote: string }) => quote.includes(previous)));
    } else {
      assert.equal(result.superseded, undefined);
    }
  }
});

test("a superseded draft leaves a current question open until the corrected original supports it", async (t) => {
  const latest = "2027-09-30";
  const previous = "2027-08-31";
  const { base, request, question } = await approvedReplay(t, {
    title: "Coast Standard",
    subject: "Coast Standard",
    missing: "effective-date",
    prompt: "What is the current confirmed effective date for the Coast Standard?",
    text: published + "\nThe Coast Standard confirmed effective date is " + latest + ".",
    fact: { key: "endpoint", value: "", role: "confirmed-effective-date", status: "confirmed" },
    earlier: {
      text: "Published " + earlierDate + ". The Coast Standard confirmed effective date is " + previous + ".",
      value: previous,
    },
  });
  const claims = await rows(join(base, "extract/claims.jsonl"));
  assert.equal(claims.length, 1);
  const oldClaim = claims[0].extensions["org.ake.extract"];
  assert.equal(oldClaim.details.endpoint, previous);
  for (const [mode, limit, reason, originalStatus] of [
    ["complete", 4, "original_evidence", "read"],
    ["failure", 4, "original_incomplete", "failed"],
    ["budget", 3, "spend_limit", undefined],
    ["not-approved", 4, "current_revision_unconfirmed", undefined],
  ] as const) {
    const input = await request(["text"], limit, undefined, true);
    if (mode === "not-approved") {
      const pin = input.approval.anchors;
      const anchors = JSON.parse(await readFile(join(base, pin.path), "utf8"));
      anchors.lookups[0].originals = [{ sourceId: oldClaim.sourceId, fields: ["text"] }];
      const body = canonical(anchors);
      await writeFile(join(base, pin.path), body);
      pin.sha256 = sha256(body);
    }
    const reads: string[] = [];
    const out = join(base, mode);
    await resolve(input, out, base, ({ sourceId, text }) => {
      reads.push(sourceId);
      if (mode === "failure") throw new Error("interrupted correction");
      return text;
    });
    const [result] = await rows(join(out, "resolutions.jsonl"));
    const [relation] = await rows(join(out, "relations.jsonl"));
    const report = JSON.parse(await readFile(join(out, "resolution-report.json"), "utf8"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    assert.equal(result.id, question.id);
    assert.equal(result.reason, reason);
    assert.equal(relation.predicate, "supersedes");
    assert.equal(result.superseded[0].value, previous);
    assert.equal(result.superseded[0].asOf.value, earlierDate);
    assert.equal(result.superseded[0].replacedBySourceId, relation.newer.sourceId);
    assert.deepEqual(reads, originalStatus ? [relation.newer.sourceId] : []);
    assert.deepEqual(
      result.trace.map((step: { phase: string }) => step.phase),
      originalStatus ? ["draft", "draft", "draft", "original"] : ["draft", "draft", "draft"],
    );
    assert.equal(report.spend.actual, 3 + reads.length);
    if (originalStatus) assert.equal(result.trace.at(-1).status, originalStatus);
    if (mode === "complete") {
      assert.equal(result.status, "resolved");
      assert.equal(patches[0].value, latest);
      assert.equal(patches[0].evidence[0].sourceId, relation.newer.sourceId);
      assert.equal(patches[0].evidence[0].quote, "The Coast Standard confirmed effective date is 2027-09-30.");
    } else {
      assert.equal(result.status, "still_open");
      assert.equal(patches.length, 0);
    }
  }
});

test("reviewed versions of a related source enter the draft search without expanding original approval", async (t) => {
  const latest = "2027-09-30";
  const previous = "2027-08-31";
  for (const [grouped, olderOnly, beforeCorrection, newDraft, expected] of [
    [true, "candidate", undefined, true, latest],
    [undefined, "candidate", undefined, true, latest],
    [true, "original", undefined, true, latest],
    [true, "original", undefined, false, undefined],
    [true, "candidate", true, true, previous],
  ] as const) {
    const { base, request, question } = await approvedReplay(t, {
      title: "Coast Standard",
      subject: "Coast Standard",
      missing: "effective-date",
      prompt: "What is the current confirmed effective date for the Coast Standard?",
      text: published + "\nThe Coast Standard confirmed effective date is " + latest + ".",
      fact: { key: "endpoint", value: newDraft ? latest : "", role: "confirmed-effective-date", status: "confirmed" },
      earlier: {
        text: "Published " + earlierDate + ". The Coast Standard confirmed effective date is " + previous + ".",
        value: previous,
      },
      grouped,
      olderOnly,
      beforeCorrection,
    });
    const out = join(base, "out");
    const input = await request(olderOnly === "original" ? ["text"] : [], 5, undefined, !grouped);
    await resolve(input, out, base, () => assert.fail("expanded draft search does not grant original reads"));
    const [result] = await rows(join(out, "resolutions.jsonl"));
    const [relation] = await rows(join(out, "relations.jsonl"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    assert.equal(result.id, question.id);
    assert.equal(result.trace.length, beforeCorrection ? 2 : 3);
    assert(result.trace.every((step: { phase: string }) => step.phase === "draft"));
    if (beforeCorrection) {
      assert.equal(patches[0].value, previous);
      assert.equal(relation, undefined);
    } else {
      assert.equal(relation.predicate, "supersedes");
      assert(result.trace.some((step: { sourceId: string }) => step.sourceId === relation.newer.sourceId));
      assert.equal(result.superseded[0].value, previous);
      assert.equal(result.superseded[0].asOf.value, earlierDate);
      assert.equal(result.superseded[0].replacedBySourceId, relation.newer.sourceId);
      if (expected) {
        assert.equal(result.reason, "draft_evidence");
        assert.equal(patches[0].value, expected);
      } else {
        assert.equal(result.status, "still_open");
        assert.equal(result.reason, "current_revision_unconfirmed");
        assert.equal(patches.length, 0);
      }
    }
  }
});

test("a consultation endpoint answers a matching comment deadline without borrowing a different role", async (t) => {
  for (const [field, role, status, statement, expected, value = "2027-02-19"] of [
    [
      "comment-deadline",
      "consultation-comment-close",
      "consultative",
      "Comments on the Coast Standard are due 2027-02-19.",
      true,
    ],
    [
      "consultation-comment-close",
      "consultation-comment-close",
      "consultative",
      "Comments on the Coast Standard are due 2027-02-19.",
      true,
    ],
    [
      "comment-deadline",
      "confirmed-effective-date",
      "confirmed",
      "The Coast Standard confirmed effective date is 2027-02-19.",
      false,
    ],
    [
      "comment-deadline",
      "registration-close",
      "scheduled",
      "Registration for the Coast Standard closes on 2027-02-19.",
      false,
    ],
    [
      "comment-deadline",
      "consultation-comment-close",
      "consultative",
      "Comments on the Coast Standard are due February 2027.",
      true,
      "February 2027",
    ],
    [
      "comment-deadline",
      "consultation-comment-close",
      "consultative",
      "Comments on the Coast Standard are due 2027-02-19 or 2027-02-26.",
      false,
      "2027-02-19 or 2027-02-26",
    ],
  ] as const) {
    const { base, request } = await approvedReplay(t, {
      title: "Coast Standard",
      subject: "Coast Standard",
      missing: field,
      prompt: "When is the Coast Standard comment deadline?",
      text: published + statement,
      fact: { key: "endpoint", value, role, status },
    });
    const out = join(base, "out");
    await resolve(await request(["text"], 2), out, base, () => assert.fail("original read"));
    const [answer] = await rows(join(out, "resolutions.jsonl"));
    assert(answer.trace.every((step: { phase: string }) => step.phase === "draft"));
    assert.equal(answer.reason, expected ? "draft_evidence" : "spend_limit");
    assert.equal(answer.answer?.value, expected ? value : undefined);
    assert.equal(answer.answer?.asOf.value, expected ? recordedDate : undefined);
  }
});

test("approved original deadlines preserve a single date and leave explicit alternatives open", async (t) => {
  for (const [field, value, accepted] of [
    ["comment-deadline", "2027-02-19", true],
    ["comment-deadline", "on or before 19 February 2027", true],
    ["comment-deadline", "2027-02-19 or 2027-02-26", false],
    ["consultation-comment-close", "19 or 26 February 2027", false],
  ] as const) {
    const text = "Coast Standard | " + field + ": " + value;
    const { base, request, question } = await approvedReplay(t, {
      title: "Coast Standard comment notice",
      subject: "Coast Standard",
      text,
      missing: field,
      prompt: "What is the Coast Standard comment deadline?",
    });
    const out = join(base, "out");
    await resolve(await request(["text"], 3), out, base);
    const [result] = await rows(join(out, "resolutions.jsonl"));
    const report = JSON.parse(await readFile(join(out, "resolution-report.json"), "utf8"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    assert.equal(result.id, question.id);
    assert.deepEqual(
      result.trace.map((step: { phase: string }) => step.phase),
      ["draft", "draft", "original"],
    );
    assert.equal(result.trace.at(-1).status, "read");
    assert.equal(report.spend.actual, 3);
    assert.equal(result.status, accepted ? "resolved" : "still_open");
    assert.equal(result.missingItem, undefined);
    if (accepted) {
      assert.equal(result.reason, "original_evidence");
      assert.equal(patches[0].value, value);
      assert.equal(patches[0].evidence[0].quote, text);
      assert.equal(patches[0].evidence[0].end, Buffer.byteLength(text));
    } else {
      assert.equal(patches.length, 0);
    }
  }
});

test("a fixed draft for the same reviewed subject is considered without an extraction hint", async (t) => {
  const subject = "Harbor Standard";
  const value = "2027-09-30";
  const cases = [
    [subject, true, 4, "draft_evidence"],
    [subject, false, 2, "draft_evidence"],
    [subject, false, 1, "spend_limit"],
    ["Hills Standard", false, 4, "no_supported_answer"],
    ["Hills Standard, unlike the Harbor Standard,", false, 4, "no_supported_answer"],
    [subject, false, 4, "no_supported_answer"],
  ] as const;
  for (const [documentSubject, hinted, budget, reason] of cases) {
    const differentPeriod = documentSubject === subject && reason === "no_supported_answer";
    const statement =
      "The " +
      documentSubject +
      " confirmed effective date is " +
      value +
      (differentPeriod ? " for the 2025 program." : ".");
    const prompt =
      "What is the Harbor Standard confirmed effective date" + (differentPeriod ? " for the 2026 program?" : "?");
    const { base, request, question } = await approvedReplay(t, {
      title: documentSubject + " effective date",
      text: published + statement,
      subject,
      missing: "confirmed-effective-date",
      prompt,
      entities: [
        { id: "harbor-standard", name: subject, aliases: [] },
        { id: "hills-standard", name: "Hills Standard", aliases: [] },
      ],
      fact: { key: "endpoint", value, role: "confirmed-effective-date", status: "confirmed" },
      ...(hinted ? {} : { olderOnly: "original" }),
    });
    const out = join(base, "out");
    const originalReads: string[] = [];
    await resolve(await request([], budget), out, base, ({ sourceId, text }) => {
      originalReads.push(sourceId);
      return text;
    });
    const [result] = await rows(join(out, "resolutions.jsonl"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    const report = JSON.parse(await readFile(join(out, "resolution-report.json"), "utf8"));
    assert.equal(result.id, question.id);
    assert.equal(result.reason, reason);
    if (reason === "draft_evidence") {
      assert.deepEqual(
        result.trace.map(({ phase }: { phase: string }) => phase),
        ["draft", "draft"],
      );
      assert.equal(report.spend.actual, 2);
      assert.deepEqual(originalReads, []);
      assert.equal(patches[0].value, value);
      assert.equal(patches[0].asOf.value, "2026-11-10");
      assert(
        patches[0].evidence.some(
          ({ quote, start, end }: { quote: string; start: number; end: number }) =>
            quote === statement &&
            start === Buffer.byteLength(published) &&
            end === Buffer.byteLength(published + statement),
        ),
      );
    } else {
      assert.deepEqual(patches, []);
      assert(originalReads.every((id) => id === result.targets[0].sourceId));
      if (reason === "spend_limit") {
        assert.equal(report.spend.actual, 1);
        assert.deepEqual(
          result.trace.map(({ sourceId }: { sourceId: string }) => sourceId),
          [result.targets[0].sourceId],
        );
        assert.deepEqual(result.relatedSourceIds, [result.targets[0].sourceId]);
      }
      if (differentPeriod) {
        assert.deepEqual(
          result.trace.map(({ phase }: { phase: string }) => phase),
          ["draft", "draft", "original", "original"],
        );
        assert.deepEqual(originalReads, [result.targets[0].sourceId, result.targets[0].sourceId]);
      }
    }
  }
});

test("candidate hints supplement the reviewed subject search within its budget", async (t) => {
  const subject = "Harbor Standard";
  const given = "2027-09-30";
  const other = "2027-08-31";
  const statement = (value: string) => "The " + subject + " confirmed effective date is " + value + ".";
  const ids = new Set<string>();
  const cases = [
    [1, 3],
    [0, 3],
    [2, 3],
    [1, 2],
  ];
  for (const [maxCandidateHints, maxSpend] of cases) {
    const { base, request, question } = await approvedReplay(t, {
      title: subject + " confirmed effective date",
      subject,
      text: published + statement(given),
      earlier: { text: "Published " + earlierDate + ". " + statement(other), value: other },
      missing: "confirmed-effective-date",
      prompt: "What is the confirmed effective date for the Harbor Standard?",
      entities: [{ id: "harbor-standard", name: subject, aliases: [] }],
      fact: {
        key: "endpoint",
        value: given,
        role: "confirmed-effective-date",
        status: "confirmed",
        dimensions: { subject },
      },
      maxCandidateHints,
    });
    ids.add(question.id);
    const hints = question.extensions["org.ake.extract"].candidateSourceIds as string[];
    assert.equal(hints.length, maxCandidateHints);
    const out = join(base, "out");
    await resolve(await request([], maxSpend), out, base);
    const [result] = await rows(join(out, "resolutions.jsonl"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    const conflicts = await rows(join(out, "conflicts.jsonl"));
    const report = JSON.parse(await readFile(join(out, "resolution-report.json"), "utf8"));
    assert.equal(result.id, question.id);
    assert.equal(result.status, "still_open");
    assert.deepEqual(patches, []);
    assert.equal(result.missingItem, undefined);
    assert.equal(result.trace.length, maxSpend);
    assert.equal(report.spend.actual, maxSpend);
    assert(result.trace.every(({ phase }: { phase: string }) => phase === "draft"));
    if (maxSpend === 2) {
      assert.equal(result.reason, "spend_limit");
      assert.deepEqual(result.relatedSourceIds, [hints[0], result.targets[0].sourceId].sort());
      assert.deepEqual(conflicts, []);
    } else {
      assert.equal(result.reason, "disputed");
      assert.deepEqual(
        conflicts[0].sides.map(({ value }: { value: string }) => value),
        [other, given],
      );
      for (const { value, evidence } of conflicts[0].sides) {
        const quote = statement(value);
        assert(
          evidence.some(
            (span: { quote: string; start: number; end: number }) =>
              span.quote === quote &&
              span.start === Buffer.byteLength(published) &&
              span.end === Buffer.byteLength(published + quote),
          ),
        );
      }
    }
  }
  assert.equal(ids.size, 1);
});

test("a scoped original dimension takes precedence over a broader title", async (t) => {
  const subject = "Harbor Weather Board";
  const denominator = subject + " | denominator: 12 observation days";
  const cases = [
    ["population", "inland gauges", false],
    ["population", "coastal gauges", true],
    ["geography", "Inland Region", false],
    ["units", "cm", false],
    ["population", "", true],
  ] as const;
  for (const [key, value, accepted] of cases) {
    const qualifier = subject + " | " + key + ": " + value;
    const text = value ? qualifier + "\n" + denominator : denominator;
    const { base, request, question } = await approvedReplay(t, {
      title:
        subject + " rainfall methods for coastal gauges and inland gauges, Harbor Region and Inland Region, mm and cm",
      subject,
      text,
      missing: "denominator",
      prompt: "What rainfall denominator did the Harbor Weather Board use for coastal gauges?",
      originText:
        "The Harbor Weather Board rainfall for coastal gauges in Harbor Region was 14 mm. Its denominator is not stated.",
      targetDetails: {
        metric: "rainfall",
        units: "mm",
        population: "coastal gauges",
        geography: "Harbor Region",
        denominator: "unknown",
      },
    });
    const out = join(base, "out");
    await resolve(await request(["text", "title"], 4), out, base);
    const [result] = await rows(join(out, "resolutions.jsonl"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    assert.equal(result.id, question.id);
    assert.equal(result.targets[0].kind, "claim");
    assert.deepEqual(
      result.trace.slice(2).map(({ field, status }: { field: string; status: string }) => [field, status]),
      [
        ["text", "read"],
        ["title", "read"],
      ],
    );
    assert.equal(result.status, accepted ? "resolved" : "still_open");
    if (accepted) {
      assert.equal(patches[0].value, "12 observation days");
      const [span] = patches[0].evidence;
      assert.deepEqual(
        [span.start, span.end, span.quote],
        [Buffer.byteLength(text) - Buffer.byteLength(denominator), Buffer.byteLength(text), denominator],
      );
      if (value) assert(patches[0].evidence.some(({ quote }: { quote: string }) => quote === qualifier));
    } else {
      assert.deepEqual(patches, []);
    }
  }
});

test("a draft consultation endpoint requires one validated date at the stated precision", async (t) => {
  for (const [endpoint, accepted] of [
    ["2027-02-19 and 2027-02-26", false],
    ["2027-02-19", true],
    ["on or before 19 February 2027", true],
    ["February 2027", true],
    ["2027", true],
  ] as const) {
    const subject = "Harbor Standard";
    const statement = "Comments on the Harbor Standard are due " + endpoint + ".";
    const { base, request, question } = await approvedReplay(t, {
      title: subject,
      subject,
      text: published + statement,
      missing: "comment-deadline",
      prompt: "What is the Harbor Standard comment deadline?",
      fact: { key: "endpoint", value: endpoint, role: "consultation-comment-close", status: "consultative" },
    });
    const out = join(base, "out");
    await resolve(await request(["text"], 3), out, base);
    const [result] = await rows(join(out, "resolutions.jsonl"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    assert.equal(result.id, question.id);
    assert.equal(result.status, accepted ? "resolved" : "still_open");
    if (accepted) {
      assert.equal(result.reason, "draft_evidence");
      assert.equal(patches[0].value, endpoint);
    } else {
      assert.deepEqual(patches, []);
      const [conflict] = await rows(join(out, "conflicts.jsonl"));
      assert.equal(conflict.kind, "resolution_ambiguity");
      assert.equal(conflict.sides[0].value, endpoint);
      const span = conflict.sides[0].evidence.find(({ quote }: { quote: string }) => quote === statement);
      assert.deepEqual(
        [span.start, span.end],
        [Buffer.byteLength(published), Buffer.byteLength(published + statement)],
      );
    }
  }
});

test("consultation dates compare at their validated precision while keeping the exact citations", async (t) => {
  for (const [second, status] of [
    ["19 February 2027", "resolved"],
    ["20 February 2027", "still_open"],
    ["February 2027", "still_open"],
  ] as const) {
    const first = "Harbor Standard | comment-deadline: 2027-02-19";
    const other = "Harbor Standard | consultation-comment-close: " + second;
    const { base, request, question } = await approvedReplay(t, {
      title: "Harbor Standard consultation",
      subject: "Harbor Standard",
      text: first + "\n" + other,
      missing: "comment-deadline",
      prompt: "What is the Harbor Standard comment deadline?",
    });
    const out = join(base, "out");
    await resolve(await request(["text"], 3), out, base);
    const [result] = await rows(join(out, "resolutions.jsonl"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    const conflicts = await rows(join(out, "conflicts.jsonl"));
    assert.equal(result.id, question.id);
    assert.equal(result.status, status);
    if (status === "resolved") {
      assert.deepEqual(conflicts, []);
      assert.equal(patches.length, 1);
      assert.equal(patches[0].value, "2027-02-19");
      assert.equal(patches[0].asOf.value, "2026-11");
      assert.deepEqual(
        patches[0].evidence.map(({ quote }: { quote: string }) => quote),
        [first, other],
      );
    } else {
      assert.equal(result.reason, "disputed");
      assert.deepEqual(patches, []);
      assert.deepEqual(
        new Set(conflicts[0].sides.map(({ value }: { value: string }) => value)),
        new Set(["2027-02-19", second]),
      );
    }
  }
});

test("an eligible original alternative retains both spans and blocks a definite date proposal", async (t) => {
  const subject = "Harbor Standard";
  const definite = subject + " | comment-deadline: 2027-02-19";
  const alternative = subject + " | consultation-comment-close: 2027-02-19 or 2027-02-26";
  const cases = [
    [definite + "\n" + alternative, false, false, "still_open"],
    [alternative, false, false, "still_open"],
    [definite + "\n" + alternative.replace(subject, "Hills Standard"), false, false, "resolved"],
    [
      subject + " | period: 2026\n" + definite + "\n\n" + subject + " | period: 2025\n" + alternative,
      true,
      false,
      "resolved",
    ],
    [definite, false, true, "resolved"],
  ] as const;
  for (const [text, period, corrected, status] of cases) {
    const prompt =
      "What is the " +
      subject +
      (corrected ? " current" : "") +
      " comment deadline" +
      (period ? " for the 2026 program" : "") +
      "?";
    const { base, request, question } = await approvedReplay(t, {
      title: subject + " consultation",
      subject,
      text,
      missing: "comment-deadline",
      prompt,
      ...(corrected ? { earlier: { text: alternative, value: "2027-02-19" } } : {}),
    });
    const out = join(base, "out");
    await resolve(await request(["text"], corrected ? 4 : 3, undefined, corrected), out, base);
    const [result] = await rows(join(out, "resolutions.jsonl"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    const conflicts = await rows(join(out, "conflicts.jsonl"));
    assert.equal(result.id, question.id);
    assert.equal(result.status, status);
    if (status === "still_open") {
      const alone = text === alternative;
      assert.equal(result.reason, alone ? "no_supported_answer" : "disputed");
      assert.equal(result.missingItem, undefined);
      assert.deepEqual(patches, []);
      assert.equal(conflicts[0].kind, alone ? "resolution_ambiguity" : "resolution_disagreement");
      const evidence = conflicts[0].sides.flatMap(({ evidence }: { evidence: { quote: string }[] }) => evidence);
      assert.deepEqual(
        evidence.map(({ quote }: { quote: string }) => quote),
        alone ? [alternative] : [definite, alternative],
      );
      assert.deepEqual(
        evidence.map(({ start, end }: { start: number; end: number }) => [start, end]),
        alone
          ? [[0, Buffer.byteLength(text)]]
          : [
              [0, Buffer.byteLength(definite)],
              [Buffer.byteLength(definite) + 1, Buffer.byteLength(text)],
            ],
      );
    } else {
      assert.equal(patches[0].value, "2027-02-19");
      assert.deepEqual(conflicts, []);
    }
  }
});

test("eligible draft alternatives keep their citations and can be retired by a reviewed correction", async (t) => {
  const subject = "Port A";
  const definite = "170 surveyed staff";
  const alternative = "137 surveyed staff or 170 surveyed staff";
  const statement = (value: string, period?: string) =>
    "The Port A exposure methods specify " +
    value +
    " per observation" +
    (period ? " for the " + period + " program." : ".");
  const cases = [
    [alternative, definite, false, false, false, "disputed"],
    [alternative, undefined, false, false, false, "no_supported_answer"],
    [definite, alternative, true, false, false, "draft_evidence"],
    [definite, alternative, true, false, true, "disputed"],
    [definite, alternative, false, true, false, "draft_evidence"],
  ] as const;
  for (const [value, older, corrected, period, historical, reason] of cases) {
    const text = statement(value, period ? "2026" : undefined);
    const before = older ? statement(older, period ? "2025" : undefined) : undefined;
    const { base, request, question } = await approvedReplay(t, {
      title: subject + " exposure methods",
      subject,
      text: published + text,
      missing: "denominator",
      period,
      prompt:
        "What " +
        (historical ? "historical " : "") +
        "exposure denominator did Port A use" +
        (period ? " for the 2026 program?" : "?"),
      fact: { key: "denominator", value, role: "measurement-method", status: "unknown" },
      ...(older ? { earlier: { value: older, text: "Published " + earlierDate + ". " + before } } : {}),
    });
    const out = join(base, "out");
    await resolve(await request(["text"], 3, undefined, corrected), out, base);
    const [result] = await rows(join(out, "resolutions.jsonl"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    const conflicts = await rows(join(out, "conflicts.jsonl"));
    assert.equal(result.id, question.id);
    assert.deepEqual(
      result.trace.map(({ phase }: { phase: string }) => phase),
      older ? ["draft", "draft", "draft"] : ["draft", "draft", "original"],
    );
    assert.equal(result.reason, reason);
    assert.equal(result.missingItem, undefined);
    if (reason === "draft_evidence") {
      assert.equal(result.status, "resolved");
      assert.equal(patches[0].value, definite);
      assert.deepEqual(conflicts, []);
      if (corrected) {
        assert.equal(result.superseded[0].value, alternative);
        assert.equal(result.superseded[0].asOf.value, earlierDate);
        assert(result.superseded[0].evidence.some(({ quote }: { quote: string }) => quote === before));
      }
    } else {
      assert.equal(result.status, "still_open");
      assert.deepEqual(patches, []);
      assert.equal(conflicts[0].kind, older ? "resolution_disagreement" : "resolution_ambiguity");
      const sides = conflicts[0].sides;
      assert.deepEqual(
        sides.map(({ value }: { value: string }) => value),
        older ? [alternative, definite] : [alternative],
      );
      for (const side of sides) {
        const quote = side.value === value ? text : before;
        assert(quote);
        assert(
          side.evidence.some(
            (span: { quote: string; start: number; end: number }) =>
              span.quote === quote &&
              span.start === Buffer.byteLength(published) &&
              span.end === Buffer.byteLength(published + quote),
          ),
        );
      }
    }
  }
});

test("draft deadline disagreements compare calendar values and retain literal endpoints", async (t) => {
  const subject = "Coast Standard";
  const issuer = "Delta Board";
  const jurisdiction = "Harbor Region";
  for (const [older, value, disputed] of [
    ["19 February 2027", "2027-02-26", true],
    ["19 February 2027", "2027-02-19", false],
    ["February 2027", "2027-02", false],
    ["February 2027", "2027-02-19", true],
  ] as const) {
    const statement = (date: string) =>
      "The " +
      issuer +
      " confirmed the comment deadline for the " +
      subject +
      " in " +
      jurisdiction +
      " is " +
      date +
      ".";
    const { base, request } = await approvedReplay(t, {
      title: subject + " consultation",
      text: published + statement(value),
      subject,
      missing: "approval",
      prompt: "Where is the approval notice for the Coast Standard?",
      fact: {
        key: "endpoint",
        value,
        role: "comment-deadline",
        status: "consultative",
        dimensions: { issuer, instrument: subject, jurisdiction },
      },
      earlier: { value: older, text: "Published " + earlierDate + ". " + statement(older) },
      entities: [
        { id: "delta-board", name: issuer, aliases: [] },
        { id: "coast-standard", name: subject, aliases: [] },
      ],
    });
    const out = join(base, "out");
    await resolve(await request([], 0), out, base);
    const [result] = await rows(join(out, "resolutions.jsonl"));
    const conflicts = await rows(join(out, "conflicts.jsonl"));
    assert.equal(result.reason, "spend_limit");
    assert.equal(conflicts.length, disputed ? 1 : 0);
    if (disputed) {
      assert.equal(conflicts[0].kind, "draft_disagreement");
      assert.deepEqual(
        new Set(conflicts[0].sides.map(({ value }: { value: string }) => value)),
        new Set([older, value]),
      );
      for (const side of conflicts[0].sides) {
        const quote = statement(side.value);
        assert(
          side.evidence.some(
            (span: { quote: string; start: number; end: number }) =>
              span.quote === quote &&
              span.start === Buffer.byteLength(published) &&
              span.end === Buffer.byteLength(published + quote),
          ),
        );
      }
    }
  }
});

test("equivalent original consultation keys determine whether the scoped field is missing", async (t) => {
  const cases = [
    ["comment-deadline", "consultation-comment-close", "2027-02-19", "resolved"],
    ["comment-deadline", "comment-deadline", "2027-02-19", "resolved"],
    ["consultation-comment-close", "consultation-comment-deadline", "19 February 2027", "resolved"],
    ["comment-deadline", "consultation-comment-close", "2027年2月19日", "resolved"],
    ["comment-deadline", "consultation-comment-close", "2027-02-29", "still_open"],
    ["comment-deadline", "consultation-comment-close", "31 February 2027", "still_open"],
    ["comment-deadline", "consultation-comment-close", "pending confirmation", "still_open"],
    ["comment-deadline", "consultation-comment-close", "2027-02-19 or 2027-02-26", "still_open"],
    ["comment-deadline", "registration-close", "2027-02-19", "unresolvable_in_scope"],
  ] as const;
  for (const [missing, field, value, status] of cases) {
    const title = "Harbor Standard consultation";
    const text = "Harbor Standard | " + field + ": " + value;
    const { base, request, question } = await approvedReplay(t, {
      title,
      text,
      missing,
      subject: "Harbor Standard",
      prompt: "What is the Harbor Standard comment deadline?",
      originText: "Harbor Standard | consultation-status: published",
    });
    const out = join(base, "out");
    await resolve(await request(["text"], 4, { kind: "field", name: missing }), out, base);
    const [result] = await rows(join(out, "resolutions.jsonl"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    assert.equal(result.id, question.id);
    assert.deepEqual(
      result.trace.map(({ phase, status }: { phase: string; status?: string }) => [phase, status]),
      [
        ["draft", undefined],
        ["draft", undefined],
        ["original", "read"],
        ["original", "read"],
      ],
    );
    assert.equal(result.status, status, field + ": " + value);
    assert.equal(result.missingItem?.name, status === "unresolvable_in_scope" ? missing : undefined);
    assert.equal(patches.length, status === "resolved" ? 1 : 0);
    if (status === "resolved") {
      assert.equal(result.reason, "original_evidence");
      assert.equal(patches[0].field, missing);
      assert.equal(patches[0].value, value);
      assert.equal(patches[0].asOf.value, "2026-11");
      const [span] = patches[0].evidence;
      assert.deepEqual([span.start, span.end, span.quote], [0, Buffer.byteLength(text), text]);
    }
  }
});

test("an approved exact confirmation field supplies the date without a draft role", async (t) => {
  for (const [missing, key, value, expected] of [
    ["confirmed-effective-date", "confirmed-effective-date", "2027-09-30", true],
    ["effective-date", "confirmed-effective-date", "2027-09-30", true],
    ["confirmed-effective-date", "proposed-effective-date", "2027-09-30", false],
    ["confirmed-effective-date", "confirmed-effective-date", "2027-02-29", false],
    ["confirmed-effective-date", "confirmed-effective-date", "2027-09-30 or 2027-10-15", false],
  ] as const) {
    const prefix = "档案目录。\n";
    const statement = "Coast Standard | " + key + ": " + value;
    const { base, request, question } = await approvedReplay(t, {
      title: "Coast Standard date notice",
      subject: "Coast Standard",
      text: prefix + statement,
      missing,
      prompt: "What is the Coast Standard confirmed effective date?",
    });
    const out = join(base, "out");
    await resolve(await request(["text"], 3), out, base);
    const [result] = await rows(join(out, "resolutions.jsonl"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    assert.equal(result.id, question.id);
    assert.deepEqual(
      result.trace.map(({ phase }: { phase: string }) => phase),
      ["draft", "draft", "original"],
    );
    assert.equal(result.trace.at(-1).status, "read");
    assert.equal(result.status, expected ? "resolved" : "still_open");
    if (expected) {
      assert.equal(result.reason, "original_evidence");
      assert.equal(result.answer.asOf.value, "2026-11");
      assert.equal(patches[0].value, value);
      const [span] = patches[0].evidence;
      assert.equal(span.quote, statement);
      assert.equal(span.start, Buffer.byteLength(prefix));
      assert.equal(span.end, Buffer.byteLength(prefix + statement));
    } else {
      assert.equal(patches.length, 0);
    }
  }
});

test("only the candidate subject's original period and topic qualify its denominator", async (t) => {
  const denominator = "Port A | denominator: 137 surveyed staff";
  const portB = "The Port B exposure survey ran in 2026.\nPort B | denominator: 170 surveyed staff";
  for (const [section, title, fields, expected] of [
    ["Port A | reporting-period: 2025\n" + denominator + "\n\n" + portB, "Port survey methods", ["text"], false],
    ["Port A | reporting-period: 2026\n" + denominator + "\n\n" + portB, "Port survey methods", ["text"], false],
    ["Port A | reporting-period: 2026\n" + denominator + "\n" + portB, "Port survey methods", ["text"], false],
    [
      "Port A | reporting-period: 2026\nPort A | metric: exposure\n" + denominator + "\n\n" + portB,
      "Port survey methods",
      ["text"],
      true,
    ],
    [denominator + "\n\n" + portB, "The Port A exposure survey ran in 2026.", ["text", "title"], true],
    [
      "Port A | reporting-period: 2025\n" + denominator + "\n\n" + portB,
      "The Port A exposure survey ran in 2026.",
      ["text", "title"],
      false,
    ],
  ] as const) {
    const { base, request, question } = await approvedReplay(t, {
      title,
      subject: "Port A",
      text: section,
      period: true,
      missing: "denominator",
      prompt: "What exposure denominator was used by Port A for the 2026 program?",
    });
    const out = join(base, "out");
    await resolve(await request([...fields], 2 + fields.length), out, base);
    const [result] = await rows(join(out, "resolutions.jsonl"));
    const report = JSON.parse(await readFile(join(out, "resolution-report.json"), "utf8"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    assert.equal(result.id, question.id);
    assert.equal(result.status, expected ? "resolved" : "still_open");
    assert.equal(report.spend.actual, 2 + fields.length);
    if (expected) {
      assert.equal(patches[0].value, "137 surveyed staff");
      assert.equal(patches[0].evidence[0].quote, denominator);
      const supporting = patches[0].evidence
        .slice(1)
        .map(({ quote }: { quote: string }) => quote)
        .join("\n");
      assert.match(supporting, /2026/u);
      assert.doesNotMatch(supporting, /Port B/u);
    } else {
      assert.equal(patches.length, 0);
    }
  }
});

test("an original field cannot lend another subject's reporting year to a deferred draft", async (t) => {
  const statement = "The Port A exposure methods specify 137 surveyed staff per observation.";
  const { base, request } = await approvedReplay(t, {
    title: "Port survey methods",
    subject: "Port A",
    period: true,
    text: published + statement + "\nPort A | reporting-period: 2025\n\nThe Port B exposure survey ran in 2026.",
    missing: "denominator",
    prompt: "What exposure denominator was used by Port A for the 2026 program?",
    fact: {
      key: "denominator",
      value: "137 surveyed staff",
      role: "measurement-method",
      status: "unknown",
      quote: statement,
    },
  });
  const out = join(base, "out");
  await resolve(await request(["text"], 3), out, base);
  const [result] = await rows(join(out, "resolutions.jsonl"));
  assert.equal(result.status, "still_open");
  assert(result.trace.at(-1).status === "read");
  assert.deepEqual(await rows(join(out, "draft-patches.jsonl")), []);
});

test("a completed title search recognizes both orders of the same official notice", async (t) => {
  const document = "Coast Standard final approval notice";
  const titles = [
    ["Coast Standard final approval notice", true],
    ["Coast Standard — Final Approval Notice", true],
    ["Final Approval Notice for the Coast Standard", true],
    ["Final Notice of Approval for the Coast Standard", true],
    ["Notice of Final Approval for the Coast Standard", true],
    ["Final Notice of Rejection for the Coast Standard", false],
    ["Final Approval Notice of the Coast Standard", true],
    ["Final Approval Notice: Coast Standard", true],
    ["Consultation draft for the Coast Standard", false],
    ["Final Approval Notice for the Flood Bureau", false],
  ] as const;
  for (const [title, present] of titles) {
    const { base, request, question } = await approvedReplay(t, {
      title,
      subject: "Coast Standard",
      text: "This registry entry has no direct status statement.",
      missing: "approval",
      prompt: "Where is the final approval notice for the Coast Standard?",
    });
    const out = join(base, "out");
    await resolve(await request(["title"], 4, document), out, base);
    const [result] = await rows(join(out, "resolutions.jsonl"));
    assert.equal(result.id, question.id);
    assert.deepEqual(
      result.trace.slice(2).map((step: { field: string; status: string }) => [step.field, step.status]),
      [
        ["title", "read"],
        ["title", "read"],
      ],
    );
    assert.equal(result.reason, present ? "document_present_without_answer" : "completed_scoped_check");
    assert.equal(result.status, present ? "still_open" : "unresolvable_in_scope");
    assert.equal(result.missingItem?.name, present ? undefined : document);
  }
});

test("a publisher distinguishes shared aliases in a completed original title search", async (t) => {
  const subject = "Harbor Board";
  const document = subject + " final approval notice";
  const entities = [
    { id: "office-a", name: subject, aliases: ["HB"] },
    { id: "office-b", name: "Hills Bureau", aliases: ["HB"] },
  ];
  const cases = [
    ["HB final approval notice", subject, true],
    [document, subject, true],
    ["Final Notice of Approval for HB", subject, true],
    ["HB final approval notice", undefined, true],
    ["HB final approval notice", "Hills Bureau", false],
    ["HB consultation draft", subject, false],
  ] as const;
  for (const [title, publisher, present] of cases) {
    const { base, request, question } = await approvedReplay(t, {
      title,
      publisher,
      entities,
      subject,
      text: "This registry entry has no direct status statement.",
      missing: "approval",
      prompt: "Where is the final approval notice for Harbor Board?",
    });
    const out = join(base, "out");
    await resolve(await request(["title"], 4, document), out, base);
    const [result] = await rows(join(out, "resolutions.jsonl"));
    assert.equal(result.id, question.id);
    assert.deepEqual(
      result.trace.slice(2).map(({ field, status }: { field: string; status: string }) => [field, status]),
      [
        ["title", "read"],
        ["title", "read"],
      ],
    );
    assert.equal(result.reason, present ? "document_present_without_answer" : "completed_scoped_check", title);
    assert.equal(result.status, present ? "still_open" : "unresolvable_in_scope");
    assert.equal(result.missingItem?.name, present ? undefined : document);
    assert.deepEqual(await rows(join(out, "draft-patches.jsonl")), []);
  }
});

test("a shared acronym follows the approved identity evidence in its original section", async (t) => {
  const subject = "Fiber Board";
  const other = "Flood Bureau";
  const chosen = subject + " (FB) survey methods";
  const different = other + " (FB) survey methods";
  const value = "137 surveyed staff";
  const structured = "FB | denominator: " + value;
  const sentence = "FB exposure denominator is " + value + ".";
  const draftQuote = "FB survey methods specify " + value + " per observation.";
  const cases = [
    { heading: different, publisher: subject, line: structured, status: "still_open" },
    { heading: chosen, publisher: subject, line: structured, status: "resolved", identity: chosen },
    { heading: "", publisher: subject, line: structured, status: "resolved" },
    { heading: chosen, publisher: other, line: structured, status: "resolved", identity: chosen },
    { heading: chosen + "\n" + different, publisher: subject, line: structured, status: "still_open" },
    { heading: "", publisher: undefined, line: structured, status: "still_open" },
    { heading: different + "\n", publisher: subject, line: structured, status: "resolved" },
    { heading: different, publisher: subject, line: sentence, status: "still_open" },
    { heading: chosen, publisher: other, line: sentence, status: "resolved", identity: chosen },
    { heading: different, publisher: subject, line: draftQuote, status: "still_open" },
    { heading: chosen, publisher: other, line: draftQuote, status: "resolved", identity: chosen },
  ] as const;
  for (const scenario of cases) {
    const prefix = scenario.heading ? scenario.heading + "\n" : "";
    const text = prefix + scenario.line;
    const draft = scenario.line === draftQuote;
    const { base, request, question } = await approvedReplay(t, {
      title: "Joint survey methods",
      subject,
      publisher: scenario.publisher,
      entities: [
        { id: "fiber-board", name: subject, aliases: ["FB"] },
        { id: "flood-bureau", name: other, aliases: ["FB"] },
      ],
      text: draft ? published + text : text,
      missing: "denominator",
      prompt: "What is the Fiber Board survey denominator?",
      originText: "Fiber Board published a survey figure without its denominator.",
      ...(draft
        ? { fact: { key: "denominator", value, role: "measurement-method", status: "unknown", quote: draftQuote } }
        : {}),
    });
    const out = join(base, "out");
    await resolve(await request(["text"], 3), out, base);
    const [resolution] = await rows(join(out, "resolutions.jsonl"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    const report = JSON.parse(await readFile(join(out, "resolution-report.json"), "utf8"));
    assert.equal(resolution.id, question.id);
    assert.equal(report.spend.actual, 3);
    assert.deepEqual(
      resolution.trace.map(({ phase }: { phase: string }) => phase),
      ["draft", "draft", "original"],
    );
    assert.equal(resolution.trace.at(-1).status, "read");
    assert.equal(resolution.status, scenario.status, text);
    if (scenario.status === "resolved") {
      const [patch] = patches;
      assert.equal(resolution.reason, "original_evidence");
      assert.equal(patch.value, value);
      const measurement = patch.evidence.find(({ quote }: { quote: string }) => quote === scenario.line);
      const start = Buffer.byteLength((draft ? published : "") + prefix);
      assert.deepEqual([measurement.start, measurement.end], [start, start + Buffer.byteLength(scenario.line)]);
      if ("identity" in scenario) {
        const identity = patch.evidence.find(({ quote }: { quote: string }) => quote.includes(scenario.identity));
        assert(identity);
        assert.equal(identity.start, 0);
        assert.equal(identity.end, Buffer.byteLength((draft ? published : "") + scenario.identity));
      } else {
        assert.equal(patch.evidence.length, 1);
      }
    } else {
      assert.deepEqual(patches, []);
      assert.equal(resolution.missingItem, undefined);
    }
  }
});

test("an extracted denominator with two alternatives stays open", async (t) => {
  for (const value of ["137 surveyed staff and contractors", "137 surveyed staff or 170 surveyed staff"]) {
    const { base, request } = await approvedReplay(t, {
      title: "Port A survey methods",
      subject: "Port A",
      text: published + "The Port A exposure methods specify " + value + " per observation.",
      missing: "denominator",
      prompt: "What exposure denominator did Port A use?",
      fact: { key: "denominator", value, role: "measurement-method", status: "unknown" },
    });
    const [claim] = await rows(join(base, "extract/claims.jsonl"));
    assert.equal(claim.extensions["org.ake.extract"].details.denominator, value);
    const out = join(base, "out");
    await resolve(await request(["text"], 3), out, base);
    const [answer] = await rows(join(out, "resolutions.jsonl"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    if (value.includes(" or ")) {
      assert.equal(answer.status, "still_open");
      assert.equal(patches.length, 0);
    } else {
      assert.equal(answer.reason, "draft_evidence");
      assert.equal(patches[0].value, value);
    }
  }
});

test("pending, unknown or alternative structured original denominators stay open", async (t) => {
  for (const value of [
    "137 surveyed staff",
    "Pending",
    "TBD",
    "to be determined",
    "not yet determined",
    "pending confirmation.",
    "unknown",
    "137 surveyed staff or 170 surveyed staff",
  ]) {
    const { base, request } = await approvedReplay(t, {
      title: "Port A survey methods",
      subject: "Port A",
      text: "These methods cover Port A exposure.\nPort A | denominator: " + value,
      missing: "denominator",
      prompt: "What exposure denominator did Port A use?",
    });
    const out = join(base, "out");
    await resolve(await request(["text"], 3), out, base);
    const [answer] = await rows(join(out, "resolutions.jsonl"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    assert.equal(answer.trace.at(-1).status, "read");
    if (value === "137 surveyed staff") {
      assert.equal(answer.reason, "original_evidence");
      assert.equal(patches[0].value, value);
    } else {
      assert.equal(answer.status, "still_open");
      assert.equal(answer.missingItem, undefined);
      assert.equal(patches.length, 0);
    }
  }
});

test("exact original regulatory and legal status fields require an affirmative value", async (t) => {
  const subject = "Coast Standard";
  const prefix = "These records cover the Coast Standard.\n";
  const cases = [
    ["regulatory-status", "regulatory-status", "adopted", true],
    ["regulatory-status", "regulatory-status", "in-force", true],
    ["legal-status", "legal-status", "in-force", true],
    ["regulatory-status", "regulatory-status", "Pending", false],
    ["regulatory-status", "regulatory-status", "proposed", false],
    ["regulatory-status", "regulatory-status", "adopted or in-force", false],
    ["regulatory-status", "legal-status", "adopted", false],
    ["regulatory-status", "status", "adopted", false],
    ["approval", "approval", "adopted", false],
  ] as const;
  for (const [missing, key, value, supported] of cases) {
    const statement = subject + " | " + key + ": " + value;
    const { base, request, question } = await approvedReplay(t, {
      title: subject + " final approval notice",
      subject,
      missing,
      text: prefix + statement,
      prompt: "What is the " + missing.replace("-", " ") + " of the Coast Standard?",
    });
    const out = join(base, "out");
    await resolve(await request(["text"], 3), out, base);
    const [answer] = await rows(join(out, "resolutions.jsonl"));
    const patches = await rows(join(out, "draft-patches.jsonl"));
    assert.equal(answer.id, question.id);
    assert.deepEqual(
      answer.trace.map(({ phase }: { phase: string }) => phase),
      ["draft", "draft", "original"],
    );
    assert.equal(answer.trace.at(-1).status, "read");
    assert.equal(answer.missingItem, undefined);
    assert.equal(answer.status, supported ? "resolved" : "still_open");
    if (supported) {
      assert.equal(answer.reason, "original_evidence");
      assert.equal(patches.length, 1);
      const [patch] = patches;
      const [span] = patch.evidence;
      assert.equal(patch.field, missing);
      assert.equal(patch.value, value);
      assert.deepEqual(patch.asOf, { role: "source", status: "known", precision: "month", value: "2026-11" });
      assert.deepEqual(
        [span.start, span.end, span.quote],
        [Buffer.byteLength(prefix), Buffer.byteLength(prefix + statement), statement],
      );
    } else {
      assert.deepEqual(patches, []);
    }
  }
});
