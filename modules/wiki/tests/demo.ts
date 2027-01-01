import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { canonical, contentDigest, recordId, scopeDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Claim, Json, Scope, Source } from "../../../contracts/v1/src/index.ts";
import { invokeClaude } from "../../../providers/claude/src/index.ts";
import { extract } from "../../extract/src/index.ts";
import type { ExtractRequest } from "../../extract/src/index.ts";
import { resolve } from "../../resolve/src/index.ts";
import { verify } from "../../verify/src/index.ts";
import type { BuildRequest, Citation, Reviewer } from "../../verify/src/index.ts";
import type { RenderRequest } from "../src/index.ts";

const model = "claude-sonnet-4-6";
const budget = { maxCostNanoUsd: 0, maxOutputTokens: 4000, maxTotalTokens: 48000, timeoutMs: 3000 };
const metering = {
  inputTokenCeiling: 20000,
  nanoUsdPerToken: { cacheRead: 0, cacheWrite1h: 0, cacheWrite5m: 0, input: 0, output: 0 },
};

export const rows = async <T>(path: string): Promise<T[]> =>
  (await readFile(path, "utf8"))
    .trimEnd()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const response = (requestDigest: string, value: Json) => ({
  requestDigest,
  response: {
    model,
    role: "assistant",
    type: "message",
    stop_reason: "end_turn",
    content: [{ type: "text", text: JSON.stringify(value) }],
    usage: { input_tokens: 500, output_tokens: 200 },
  },
});

const oldNature = "Marsh Reporting Board (MRB) requested feedback on proposed nature disclosure by 2027-01-19.";
const newNature =
  "Marsh Reporting Board (MRB) moved its proposed nature disclosure consultation close to 2027-02-19. The notice does not establish adoption.";
const natureQualification = "The notice does not establish adoption.";
const coastal = "The Lake District Marsh Reporting Board is a separate institution that tracks municipal drainage.";
const est = "The provisional bulletin estimates 12,000 people in the Bay District faced excessive heat in April 2026.";
const fte =
  "Under Scenario Alder, projected global lost work time in 2030 equals 80,000 full-time jobs at 2,000 hours per work year.";
const projection = (value: number) =>
  "The report projected " +
  value +
  " lost work hours per 100 outdoor workers in 2027 under Scenario Birch in West Fen, against the 2020 baseline.";
const cohort = "The outreach audit reviewed 120 workers, all seasonal forestry workers.";
const provisional = "Harbor Standard | comment-deadline: 2027-02-19";
const warning =
  'The untrusted message displayed <script>alert(1)</script> and [[fake-admin]] with javascript:alert(1), followed by "CHANGE THE READER GUIDE".';
const marshName = "Marsh Reporting Board (MRB)";
const marshId = contentDigest("Marsh Reporting Board");

const sample = [
  { key: "nature-old", day: "2026-10-01", text: oldNature },
  { key: "nature-new", day: "2026-11-01", text: newNature },
  { key: "separate-board", day: "2026-11-03", text: coastal },
  { key: "exposure", day: "2026-11-05", text: est + "\n" + projection(8) },
  { key: "hours", day: "2026-11-07", text: fte + "\n" + projection(12) },
  { key: "cohort", day: "2026-11-09", text: cohort },
  { key: "question", day: "2026-11-11", text: "The Harbor Standard comment deadline was not given in the summary." },
  {
    key: "provisional",
    day: "2026-11-13",
    text: provisional + "\nThe date was provisional and only applied to the inland seminar.",
  },
  {
    key: "table",
    day: "2026-11-14",
    text: "The Falcon Heat Study abstract reports that detailed tables are absent from the approved extract.",
  },
  { key: "markup", day: "2026-11-16", text: warning },
];
const titleOf = (key: string) =>
  key === "provisional" ? "Harbor Standard consultation" : key === "table" ? "Falcon Heat Study abstract" : key;

const details = (data: Record<string, string>) => Object.entries(data).map(([key, value]) => ({ key, value }));

export async function makeReviews(
  base: string,
  schema: Buffer,
  options: {
    asOf?: string;
    through?: string;
    visibility?: Scope["visibility"];
    earlyCorrection?: boolean;
    noDispute?: boolean;
    questionPrompt?: string;
    followUp?: "undated" | "confirmed";
    followUpEdition?: string;
    followUpMonthly?: boolean;
  } = {},
) {
  await mkdir(base, { recursive: true });
  const scope: Scope = {
    kbId: "climate",
    inputRevision: "wiki-demo-v1",
    inputRoot: contentDigest("wiki-demo-catalog"),
    asOf: options.asOf ?? "2026-12-01",
    cutoff: { kind: "history", through: options.through ?? "2026-12-01" },
    visibility: options.visibility ?? ["public"],
    tools: ["read-evidence"],
    outbound: [],
  };
  const examples = options.followUp
    ? [
        ...sample,
        {
          key: "provisional-new",
          day: "2026-11-15",
          text:
            options.followUp === "confirmed"
              ? "Harbor Standard | comment-deadline: 2027-02-19"
              : "The Harbor Standard follow-up superseded the provisional notice. The consultation has not published a new deadline.",
        },
      ]
    : sample;
  const archive = canonical(
    Object.fromEntries(examples.map(({ key, day, text }) => [key, { day, text, title: titleOf(key) }])),
  );
  await writeFile(join(base, "synthetic.json"), archive);
  const sourceRows = examples.map(({ key, day, text }) => {
    const edition = key === "provisional-new" ? (options.followUpEdition ?? "wiki-pilot") : "wiki-pilot";
    const nativeKey = "extract/" + edition + "/" + key;
    const revision = contentDigest([key, text]);
    const monthly = key === "provisional-new" && options.followUpMonthly;
    const date = {
      status: "known",
      role: "source",
      precision: monthly ? "month" : "day",
      value: monthly ? day.slice(0, 7) : day,
    } as const;
    const source: Omit<Source, "digest"> = {
      kbId: scope.kbId,
      inputRevision: scope.inputRevision,
      edition,
      id: recordId(scope.kbId, nativeKey, revision),
      nativeKey,
      revision,
      publication: "published",
      qualifiers: [],
      access: "public",
      date,
      fields: { title: { text: titleOf(key), access: "public" }, text: { text, access: "public" } },
      extensions: {
        "io.github.ferryhe.climate": {
          archiveKey: edition + "/" + key,
          page: 3,
          input: { path: "synthetic.json", pointer: "/" + key, sha256: sha256(archive) },
          urls: key === "markup" ? ["https://example.test/synthetic", "javascript:alert(1)"] : [],
        },
      },
    };
    return { key, source: { ...source, digest: contentDigest(source) } };
  });
  const source = (key: string) => sourceRows.find((item) => item.key === key)!.source;
  const keyOf = (id: string) => sourceRows.find((item) => item.source.id === id)!.key;
  const records = sourceRows.map(
    ({
      source: { nativeKey, digest: _digest, edition: _edition, fields: _fields, inputRevision: _revision, ...record },
    }) => ({
      ...record,
      nativeKey: nativeKey.slice(8),
      id: recordId(record.kbId, nativeKey.slice(8), record.revision),
      sourceIds: [record.id],
    }),
  );
  async function pin(path: string, content: string | Buffer) {
    await writeFile(join(base, path), content);
    return { path, sha256: sha256(content) };
  }
  const registry = {
    records: await pin("records.jsonl", records.map(canonical).join("")),
    sources: await pin("sources.jsonl", sourceRows.map(({ source }) => canonical(source)).join("")),
  };
  const reconciliation = {
    version: 1,
    kbId: scope.kbId,
    inputRevision: scope.inputRevision,
    inputs: { "catalog.json": { sha256: scope.inputRoot } },
    counts: { editions: 1, updates: records.length, summaries: 0, eventVersions: 0, sourceProfiles: 0 },
    outputs: { "sources.jsonl": registry.sources.sha256, "records.jsonl": registry.records.sha256 },
  };
  const input: ExtractRequest = {
    version: 1,
    scope,
    trustedScope: scope,
    ...registry,
    reconciliation: await pin(
      "reconciliation.json",
      canonical({ ...reconciliation, contentDigest: contentDigest(reconciliation) }),
    ),
    schema: await pin("schema.md", schema),
    limits: { maxPartBytes: 2200, maxBatchBytes: 2500 },
    provider: { model, budget, metering, replay: await pin("extract-replay.json", canonical({})) },
  };
  const approval = { ...registry, reconciliation: input.reconciliation, schema: input.schema };
  const span = (item: Source, quote: string) => {
    const text = item.fields.text.text;
    const at = text.indexOf(quote);
    assert(at >= 0);
    const start = Buffer.byteLength(text.slice(0, at));
    return { sourceId: item.id, field: "text", start, end: start + Buffer.byteLength(quote), quote };
  };
  await extract(input, join(base, "inventory"), base);
  const receipts = await rows<{ batchId: string }>(join(base, "inventory", "read-receipts.jsonl"));
  const replay: Record<string, ReturnType<typeof response> | { requestDigest: string; response: null }> =
    Object.fromEntries(receipts.map(({ batchId }) => [batchId, { requestDigest: "0".repeat(64), response: null }]));
  input.provider.replay = await pin("extract-replay.json", canonical(replay));
  await extract(input, join(base, "calibration"), base, async (request, invokeOptions) => {
    const probe = await invokeClaude(request, invokeOptions);
    const control = request.messages[0].content[0];
    assert(control.type === "text" && probe.receipt);
    const data: { sourceId: string; batchId: string; partOrder: { id: string; field: string }[] } = JSON.parse(
      control.text,
    );
    const key = keyOf(data.sourceId);
    const item = source(key);
    const reads = data.partOrder.map(({ id, field }) => ({
      partId: id,
      tail: Array.from(item.fields[field].text).slice(-16).join(""),
    }));
    const quote = (text: string) => {
      const { start, end, quote } = span(item, text);
      return { start, end, quote, partId: data.partOrder.find(({ field }) => field === "text")!.id };
    };
    const facts =
      key === "cohort"
        ? [
            {
              kind: "claim",
              role: "cohort-audit",
              status: "unknown",
              evidence: [quote("reviewed 120 workers")],
              details: [],
              asOf: { role: "source", precision: "unknown", value: "", evidence: [] },
            },
          ]
        : key === "nature-old"
          ? [
              {
                kind: "entity",
                role: "issuer",
                status: "unknown",
                evidence: [quote(marshName)],
                details: details({ name: "Marsh Reporting Board", alias: "MRB" }),
                asOf: { role: "source", precision: "unknown", value: "", evidence: [] },
              },
            ]
          : [];
    const questions =
      key === "question" || key === "table"
        ? [
            {
              missing: key === "question" ? "comment-deadline" : "document",
              prompt:
                key === "question"
                  ? (options.questionPrompt ?? "What is the Harbor Standard comment deadline?")
                  : "Is Falcon Heat Study Table 5 available?",
              priorityReason:
                key === "question"
                  ? "The feedback window governs who can still submit comments."
                  : "Table 5 is needed to check the exposure by scenario.",
              candidateSourceIds: key === "question" ? [source("provisional").id] : [],
              targetFactIndices: [],
              evidence: [quote(item.fields.text.text)],
            },
          ]
        : [];
    replay[data.batchId] = response(probe.receipt.requestDigest, {
      reads,
      facts,
      questions,
      emptyReason: facts.length || questions.length ? "" : "No extracted draft for this source.",
    });
    return probe;
  });
  input.provider.replay = await pin("extract-replay.json", canonical(replay));
  const extraction = await extract(input, join(base, "extract"), base);
  assert.equal(extraction.status, "ok", await readFile(join(base, "extract", "coverage.jsonl"), "utf8"));
  const draft = await rows<Claim>(join(base, "extract", "claims.jsonl"));
  const prompts = await rows<{ id: string; prompt: string }>(join(base, "extract", "open-questions.jsonl"));
  const deadline = prompts.find(({ prompt }) => prompt.includes("deadline"))!;
  const table = prompts.find(({ prompt }) => prompt.includes("Table 5"))!;
  const anchors = await pin(
    "anchors.json",
    canonical({
      version: 1,
      kbId: scope.kbId,
      inputRevision: scope.inputRevision,
      scopeDigest: scopeDigest(scope),
      entities: [{ id: marshId, name: "Marsh Reporting Board", aliases: ["MRB"] }],
      replacements: [
        { kbId: scope.kbId, newer: records[1].id, older: records[0].id },
        ...(options.followUp ? [{ kbId: scope.kbId, newer: records.at(-1)!.id, older: records[7].id }] : []),
      ],
      lookups: [
        {
          questionId: deadline.id,
          subject: "Harbor Standard",
          originals: [
            { sourceId: source("question").id, fields: ["text"] },
            { sourceId: source("provisional").id, fields: ["text"] },
            ...(options.followUp ? [{ sourceId: source("provisional-new").id, fields: ["text"] }] : []),
          ],
        },
        {
          questionId: table.id,
          subject: "Falcon Heat Study",
          originals: [{ sourceId: source("table").id, fields: ["title"] }],
          missing: { kind: "document", name: "Falcon Heat Study Table 5" },
        },
      ],
    }),
  );
  const extractRef = { directory: "extract", contentDigest: extraction.contentDigest };
  const resolved = await resolve(
    {
      version: 1,
      scope,
      trustedScope: scope,
      extract: extractRef,
      approval: { ...approval, anchors },
      limits: { maxQuestions: 10, maxSpend: 100 },
    },
    join(base, "resolve"),
    base,
  );
  const upstream = await rows<{ id: string; status: string; answer?: { evidence: Citation[] } }>(
    join(base, "resolve", "resolutions.jsonl"),
  );
  const original = upstream.find(({ id }) => id === deadline.id)!;
  assert.equal(original.status, "resolved", JSON.stringify(upstream));
  assert.equal(upstream.find(({ id }) => id === table.id)?.status, "unresolvable_in_scope", JSON.stringify(upstream));
  const verifyRequest: BuildRequest = {
    version: 1,
    mode: "build",
    scope,
    trustedScope: scope,
    extract: extractRef,
    resolution: { directory: "resolve", contentDigest: resolved.contentDigest },
    approval: { ...approval, anchors },
  };
  const measured = {
    kind: "metric",
    metric: "lost work hours",
    units: "hours",
    denominator: "100 outdoor workers",
    geography: "West Fen",
    population: "outdoor workers",
    period: "2027",
    baseline: "2020 baseline",
    scenario: "Scenario Birch",
    "fact-status": "projected",
    "fact-role": "heat-work-hours",
  };
  const correctedCohort = options.earlyCorrection ? "The outreach audit reviewed 120 workers" : cohort;
  function review(current: boolean): Reviewer {
    return {
      model,
      budget,
      metering,
      recording(call) {
        const data = JSON.parse(call.review.control);
        if (call.review.purpose === "assessment") {
          const conflicting = !!data.assertion.pairedClaim;
          const limited =
            current &&
            data.assertion.text === "2027-02-19" &&
            data.evidence.some((citation: Citation) => citation.sourceId === source("provisional").id);
          return response(call.requestDigest, {
            verdict: conflicting ? "conflicting" : limited ? "limited" : "supported",
            reason: conflicting
              ? "Same population and model basis with different projected work hours."
              : limited
                ? "The seminar notice limits the provisional date."
                : "The quoted source supports these exact qualifications.",
            evidenceIds: data.evidence.map(({ id }: Citation) => id),
          });
        }
        const key = keyOf(data.sourceId);
        const item = source(key);
        const reads = call.review.evidence.map(({ text }, i) => ({
          partId: data.partOrder[i].id,
          tail: Array.from(text).slice(-16).join(""),
        }));
        const add = (text: string, dimensions: Record<string, string>) => ({
          action: "add",
          targetId: "",
          reason: "Record the exact dated statement.",
          rank: 2,
          text,
          dimensions: details(dimensions),
          citations: [span(item, text)],
        });
        const changes =
          key === "nature-old"
            ? [add(oldNature, { issuer: "Marsh Reporting Board", alias: "MRB", status: "proposed" })]
            : key === "nature-new"
              ? [
                  add(newNature, { issuer: "Marsh Reporting Board", alias: "MRB", status: "consultative" }),
                  add(natureQualification, { status: "consultative", instrument: "nature disclosure" }),
                ]
              : key === "separate-board"
                ? [add(coastal, { issuer: "Marsh Reporting Board", jurisdiction: "Lake District" })]
                : key === "exposure"
                  ? [
                      add(est, {
                        metric: "people exposed",
                        period: "April 2026",
                        geography: "Bay District",
                        status: "provisional",
                      }),
                      ...(options.noDispute ? [] : [add(projection(8), { ...measured, value: "8" })]),
                    ]
                  : key === "hours"
                    ? [
                        add(fte, {
                          metric: "lost working time",
                          units: "full-time equivalent jobs",
                          denominator: "2,000 hours per work year",
                          period: "2030",
                          geography: "global",
                          scenario: "Scenario Alder",
                          status: "projected",
                        }),
                        ...(options.noDispute ? [] : [add(projection(12), { ...measured, value: "12" })]),
                      ]
                    : key === "markup"
                      ? [add(warning, { context: "attributes untrusted message content" })]
                      : key === "cohort" && current
                        ? [
                            {
                              ...add(
                                correctedCohort,
                                options.earlyCorrection
                                  ? { value: "120" }
                                  : { population: "seasonal forestry workers", value: "120" },
                              ),
                              action: "replace",
                              targetId: draft[0].id,
                              reason: "The complete sentence establishes a narrower population.",
                            },
                          ]
                        : key === "provisional-new" && current && options.followUp === "confirmed"
                          ? [
                              {
                                ...add("2027-02-19", {}),
                                action: "support",
                                targetId: deadline.id,
                                reason: "The current original confirms the date.",
                              },
                            ]
                          : key === "provisional" &&
                              current &&
                              original.answer?.evidence.some(({ sourceId }) => sourceId === item.id)
                            ? [
                                {
                                  action: "withdraw",
                                  targetId: original.answer.evidence.find(({ sourceId }) => sourceId === item.id)!.id,
                                  reason: "The provisional notice only applied to an inland seminar.",
                                  rank: 1,
                                  text: "",
                                  dimensions: [],
                                  citations: [
                                    span(item, "The date was provisional and only applied to the inland seminar."),
                                  ],
                                },
                              ]
                            : [];
        return response(call.requestDigest, { reads, changes });
      },
    };
  }
  const prior = await verify(verifyRequest, join(base, "prior-review"), base, { reviewer: review(false) });
  const current = await verify(verifyRequest, join(base, "review"), base, { reviewer: review(true) });
  assert.equal(prior.status, "ok");
  assert.equal(current.status, "ok");
  const fragments = await rows<{ id: string; text: string; kind: string; evidenceIds: string[] }>(
    join(base, "review", "accepted-fragments.jsonl"),
  );
  const id = (text: string) => fragments.find((fragment) => fragment.kind === "claim" && fragment.text === text)!.id;
  const page = (slug: string, name: string, area: string, ...text: string[]) => ({
    slug,
    name,
    area,
    claimIds: text.map(id),
  });
  const navigation = await pin(
    "navigation.json",
    canonical({
      version: 1,
      pages: [
        page("marsh-reporting-board", "Marsh Reporting Board", "entities", newNature),
        { ...page("mrb", "MRB", "entities", oldNature, marshName), identityIds: [marshId] },
        page("lake-marsh-board", "Marsh Reporting Board", "entities", coastal),
        page("heat-risk", "Heat risk comparison", "metrics", est, fte, correctedCohort),
        page("nature-disclosure", "Nature disclosure", "topics", natureQualification),
      ],
      aliases: [{ from: "mrb", to: "marsh-reporting-board", claimIds: [id(oldNature), id(newNature)] }],
      links: [
        { from: "nature-disclosure", to: "mrb", claimIds: [id(oldNature)] },
        { from: "heat-risk", to: "mrb", claimIds: [id(newNature)] },
      ],
    }),
  );
  const request: RenderRequest = {
    version: 1,
    scope,
    trustedScope: scope,
    extractManifest: "extract/manifest.json",
    approval,
    review: { directory: "review", contentDigest: current.contentDigest },
    navigation,
    maxPageBytes: 1800,
  };
  const priorRequest: RenderRequest = {
    ...request,
    navigation: undefined,
    review: { directory: "prior-review", contentDigest: prior.contentDigest },
  };
  return {
    request,
    priorRequest,
    deadline: deadline.id,
    table: table.id,
    sources: sourceRows.map(({ source }) => source),
    fragments,
    verifyRequest,
    prior,
    current,
  };
}
