import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { canonical, contentDigest, recordId, scopeDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Scope, Source } from "../../../contracts/v1/src/index.ts";
import { invokeClaude } from "../../../providers/claude/src/index.ts";
import { extract } from "../../extract/src/index.ts";
import { resolve as resolveDraft } from "../../resolve/src/index.ts";
import { verify } from "../../verify/src/index.ts";
import { createQuery, readEvidence } from "../../search/src/index.ts";
import { build, readCandidate, resume } from "../src/index.ts";
import type { BuildOptions } from "../src/index.ts";
import type { Recordings } from "../src/coverage.ts";
import { inventory, rows } from "../src/run.ts";
import { base, forbidden, input, noCandidate, report, stage, workspace, write } from "./fixture.ts";

type RegisterItem = { accession: string; excerpt: string; privateExcerpt?: string };

function normalize(items: RegisterItem[], scope: Scope, archive: string) {
  const records = [];
  const sources = [];
  for (const { accession, excerpt, privateExcerpt } of items) {
    const common = {
      kbId: scope.kbId,
      revision: contentDigest([accession, excerpt, privateExcerpt ?? null]),
      date: { status: "known", role: "published", precision: "day", value: "2025-03-01" } as const,
      publication: "published" as const,
      access: "public" as const,
      qualifiers: [],
    };
    const nativeKey = "register-west/" + accession;
    const sourceKey = "extract/" + nativeKey;
    const data: Omit<Source, "digest"> = {
      ...common,
      edition: "register-west",
      inputRevision: scope.inputRevision,
      nativeKey: sourceKey,
      id: recordId(scope.kbId, sourceKey, common.revision),
      fields: {
        text: { text: excerpt, access: "public" },
        ...(privateExcerpt ? { restricted_note: { text: privateExcerpt, access: "private" as const } } : {}),
      },
    };
    const source = { ...data, digest: contentDigest(data) };
    records.push({
      ...common,
      nativeKey,
      id: recordId(scope.kbId, nativeKey, common.revision),
      sourceIds: [source.id],
    });
    sources.push(source);
  }
  const payloads = {
    "records.jsonl": records.map(canonical).join(""),
    "sources.jsonl": sources.map(canonical).join(""),
  };
  const outputs = Object.fromEntries(Object.entries(payloads).map(([name, bytes]) => [name, sha256(bytes)]));
  const inventory = {
    version: 1,
    kbId: scope.kbId,
    inputRevision: scope.inputRevision,
    inputs: { "catalog.json": { sha256: archive } },
    outputs,
    counts: { editions: 1, updates: records.length, eventVersions: 0, summaries: 0, sourceProfiles: 0 },
  };
  return { ...payloads, "reconciliation.json": canonical({ ...inventory, contentDigest: contentDigest(inventory) }) };
}

async function revision(root: string, name: string, items: RegisterItem[]) {
  const request = await input();
  const path = join(root, name);
  await mkdir(path);
  const file = await write(join(path, "local-register.json"), items);
  const scope = { ...request.scope, inputRevision: name, inputRoot: file.sha256 };
  const scoped = { version: 1 as const, scope, trustedScope: scope };
  const data = normalize(items, scope, file.sha256);
  const expected = Object.fromEntries(Object.entries(data).map(([name, bytes]) => [name, sha256(bytes)]));
  const adapter: NonNullable<BuildOptions["adapters"]> = new Map([
    [
      "local-register",
      {
        implementationDigest: sha256(normalize.toString()),
        import: async (_config: unknown, output: string) => {
          const bytes = await readFile(file.path);
          const documents: RegisterItem[] = JSON.parse(bytes.toString());
          const verified = normalize(documents, scope, sha256(bytes));
          await mkdir(output);
          await Promise.all(Object.entries(verified).map(([name, bytes]) => writeFile(join(output, name), bytes)));
        },
      },
    ],
  ]);
  const native = join(path, "native");
  await adapter.get("local-register")!.import({}, native, base);
  const normalized = (name: string) => ({ path: join(native, name), sha256: expected[name] });
  const schema = { ...request.schema, path: resolve(base, request.schema.path) };
  const anchors = await write(join(path, "anchors.json"), {
    version: 1,
    kbId: scope.kbId,
    inputRevision: scope.inputRevision,
    scopeDigest: scopeDigest(scope),
    entities: [],
    lookups: [],
    replacements: [],
  });
  const approval = {
    records: normalized("records.jsonl"),
    sources: normalized("sources.jsonl"),
    reconciliation: normalized("reconciliation.json"),
    schema,
    anchors,
  };

  const replayPath = join(path, "extraction.json");
  const model = { ...request.extraction, replay: await write(replayPath, {}) };
  const { limits } = request;
  const extraction = {
    ...scoped,
    ...approval,
    limits: { maxPartBytes: limits.maxPartBytes, maxBatchBytes: limits.maxBatchBytes },
    provider: model,
  };
  const envelope = (requestDigest: string, reads: { partId: string; tail: string }[], review = false) => ({
    requestDigest,
    response: {
      model: model.model,
      type: "message",
      role: "assistant",
      stop_reason: "end_turn",
      content: [
        {
          type: "text",
          text: JSON.stringify(
            review
              ? { reads, changes: [] }
              : { reads, facts: [], questions: [], emptyReason: "Synthetic key and coverage demonstration." },
          ),
        },
      ],
      usage: { input_tokens: 80, output_tokens: 40 },
    },
  });
  const census = join(path, "census");
  await extract(extraction, census, base);
  const expectedBatches = await rows<{ batchId: string }>(join(census, "read-receipts.jsonl"));
  const recordings: Recordings = Object.fromEntries(
    expectedBatches.map(({ batchId }) => [batchId, { requestDigest: "0".repeat(64), response: null }]),
  );
  model.replay = await write(replayPath, recordings);
  await extract(extraction, join(path, "probe"), base, async (call, options) => {
    const probe = await invokeClaude(call, options);
    const [control, evidence] = call.messages[0].content;
    assert(control.type === "text" && evidence.type === "custom" && probe.receipt);
    const { batchId, partOrder }: { batchId: string; partOrder: { id: string; field: string }[] } = JSON.parse(
      control.text,
    );
    const reads = partOrder.map(({ id, field }, n) => ({
      partId: id,
      tail: Array.from(evidence.blocks[n].source.fields[field].text).slice(-16).join(""),
    }));
    recordings[batchId] = envelope(probe.receipt.requestDigest, reads);
    return probe;
  });
  model.replay = await write(replayPath, recordings);
  const draftPath = join(path, "extract");
  const draft = await extract(extraction, draftPath, base);
  assert.equal(draft.status, "ok");
  const handoff = { directory: draftPath, contentDigest: draft.contentDigest };
  const resolvedPath = join(path, "resolve");
  const resolved = await resolveDraft(
    { ...scoped, extract: handoff, approval, limits: { maxQuestions: limits.maxQuestions, maxSpend: limits.maxSpend } },
    resolvedPath,
    base,
  );
  const reviews: Recordings = {};
  await verify(
    {
      ...scoped,
      mode: "build",
      approval,
      extract: handoff,
      resolution: { directory: resolvedPath, contentDigest: resolved.contentDigest },
    },
    join(path, "verify"),
    base,
    {
      reviewer: {
        ...request.review,
        recording: ({ requestDigest, review }) => {
          assert.equal(review.purpose, "batch");
          const { partOrder }: { partOrder: { id: string }[] } = JSON.parse(review.control);
          const reads = review.evidence.map(({ text }, i) => ({
            partId: partOrder[i].id,
            tail: Array.from(text).slice(-16).join(""),
          }));
          return (reviews[requestDigest] = envelope(requestDigest, reads, true));
        },
      },
    },
  );
  const config = {
    ...request,
    ...scoped,
    adapter: {
      name: "local-register",
      request: { path: file.path },
      expected,
      files: [{ ...file, member: "catalog.json" }],
    },
    anchors,
    schema,
    extraction: model,
    review: { ...request.review, replay: await write(join(path, "review.json"), reviews) },
  };
  return { config, adapters: adapter };
}

test("the generic adapter admits alternate keys and a new source starts an independent private-safe revision", async (t) => {
  const root = await workspace(t);
  const items = [{ accession: "cert-violet", excerpt: "A synthetic registered delivery." }];
  const separate = {
    accession: "case-orchid",
    excerpt: "A second synthetic register entry.",
    privateExcerpt: "Private fixture sentinel",
  };
  const first = await revision(root, "v1", items);
  const firstOut = join(root, "first");
  const old = await build(first.config, firstOut, base, first);
  const original = join(firstOut, "candidate");
  const initial = await inventory(original);
  const next = await revision(root, "v2", [...items, separate]);
  await assert.rejects(resume(next.config, firstOut, base, next), forbidden("resume_identity"));
  const wrongAlias = structuredClone(next.config);
  wrongAlias.adapter.files[0].member = "unexpected-catalog.json";
  const mismatched = join(root, "mismatched-alias");
  await assert.rejects(build(wrongAlias, mismatched, base, next), forbidden("frozen_inventory"));
  assert(!(await report(mismatched)).events.some(({ stage }) => stage === "census"));
  await noCandidate(mismatched);
  const dropped = new Map(next.adapters);
  const adapter = dropped.get("local-register")!;
  dropped.set("local-register", {
    ...adapter,
    import: async (request, output, base) => {
      await adapter.import(request, output, base);
      const path = join(output, "sources.jsonl");
      await writeFile(path, (await rows(path)).slice(0, 1).map(canonical).join(""));
    },
  });
  const failed = join(root, "dropped");
  await assert.rejects(build(next.config, failed, base, { adapters: dropped }), forbidden("adapter_inventory"));
  assert(!(await report(failed)).events.some(({ stage }) => stage === "extract" || stage === "census"));
  await noCandidate(failed);

  const nextOut = join(root, "next");
  const updated = await build(next.config, nextOut, base, next);
  assert.notEqual(updated.contentDigest, old.contentDigest);
  assert.deepEqual(await inventory(original), initial);
  const coverage = await rows<{ nativeKey: string; status: string }>(join(stage(nextOut, "extract"), "coverage.jsonl"));
  assert.deepEqual(
    coverage.map(({ nativeKey }) => nativeKey),
    ["extract/register-west/case-orchid", "extract/register-west/cert-violet"],
  );
  const directory = join(nextOut, "candidate");
  const read = await readCandidate(directory, updated.contentDigest, next.config.trustedScope);
  assert.equal(read.originals, undefined);
  assert.equal(read.candidate.originalMount, "approved-archive");
  for (const { path } of await inventory(directory)) {
    assert.doesNotMatch(await readFile(join(directory, path), "utf8"), /Private fixture sentinel/u);
  }
  const sourcePath = join(stage(nextOut, "adapter"), "sources.jsonl");
  const adapterSource = { path: sourcePath, sha256: next.config.adapter.expected["sources.jsonl"] };
  const handles = await readCandidate(directory, updated.contentDigest, next.config.trustedScope, adapterSource);
  assert(handles.originals);
  const query = createQuery({
    scope: next.config.scope,
    trustedScope: next.config.trustedScope,
    limits: { bytes: 20000, pages: 1, hits: 4, sourceReads: 2 },
  });
  const found = await readEvidence(query, handles.originals, {
    selector: { edition: "register-west", ref: "case-orchid" },
    field: "text",
  });
  assert(found.status === "ok");
  assert.equal(found.value.text, separate.excerpt);
  assert.equal(
    (
      await readEvidence(query, handles.originals, {
        selector: { edition: "register-west", ref: "case-orchid" },
        field: "restricted_note",
      })
    ).status,
    "denied",
  );
});
