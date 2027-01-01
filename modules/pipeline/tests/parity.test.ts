import assert from "node:assert/strict";
import { cp, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Source } from "../../../contracts/v1/src/index.ts";
import { importArchive } from "../../../adapters/climate/src/index.ts";
import type { ImportRequest } from "../../../adapters/climate/src/index.ts";
import { extract } from "../../extract/src/index.ts";
import { resolve as resolveDraft } from "../../resolve/src/index.ts";
import { verify } from "../../verify/src/index.ts";
import { render } from "../../wiki/src/index.ts";
import { createQuery, index, readEvidence, readSection, searchRecords, searchWiki } from "../../search/src/index.ts";
import { build, readCandidate } from "../src/index.ts";
import { inventory, readJson, rows } from "../src/run.ts";
import type { Recordings } from "../src/coverage.ts";
import { base, input, pin, workspace } from "./fixture.ts";

test("independent stages reproduce the same content digests, coverage and readable relocated candidate", async (t) => {
  const scratch = await workspace(t);
  const request = await input();
  const { adapter, schema, anchors, scope, trustedScope, extraction, review, limits } = request;
  const scoped = { version: 1 as const, scope, trustedScope };
  const archive = join(scratch, "archive");
  await importArchive(adapter.request as ImportRequest, archive, base);
  const records = await pin(join(archive, "records.jsonl"));
  const sources = await pin(join(archive, "sources.jsonl"));
  const reconciliation = await pin(join(archive, "reconciliation.json"));
  const approval = {
    records,
    sources,
    reconciliation,
    schema,
    anchors,
    groups: await pin(join(archive, "event-groups.jsonl")),
  };
  const extractDir = join(scratch, "extract");
  const draft = await extract(
    {
      ...scoped,
      schema,
      records,
      sources,
      reconciliation,
      provider: extraction,
      limits: { maxPartBytes: limits.maxPartBytes, maxBatchBytes: limits.maxBatchBytes },
    },
    extractDir,
    base,
  );
  const draftRef = { directory: extractDir, contentDigest: draft.contentDigest };
  const resolveDir = join(scratch, "resolve");
  const dispositions = await resolveDraft(
    {
      ...scoped,
      extract: draftRef,
      approval,
      limits: { maxQuestions: limits.maxQuestions, maxSpend: limits.maxSpend },
    },
    resolveDir,
    base,
  );
  const bank = await readJson<Recordings>(resolve(base, review.replay.path));
  const analyzed = join(scratch, "analyze");
  const analysis = await verify(
    {
      ...scoped,
      mode: "build",
      approval,
      extract: draftRef,
      resolution: { directory: resolveDir, contentDigest: dispositions.contentDigest },
    },
    analyzed,
    base,
    { reviewer: { ...review, recording: ({ requestDigest }) => bank[requestDigest] } },
  );
  const wiki = join(scratch, "wiki");
  const wikiResult = await render(
    {
      ...scoped,
      approval,
      review: { directory: analyzed, contentDigest: analysis.contentDigest },
      extractManifest: join(extractDir, "manifest.json"),
    },
    wiki,
    base,
  );
  const indexed = await index(
    {
      ...scoped,
      archive: { kbId: scope.kbId, inputRevision: scope.inputRevision, inputRoot: scope.inputRoot, records, sources },
      wiki: {
        renderScope: scope,
        pageMap: await pin(join(wiki, "page-map.json")),
        fragments: await pin(join(analyzed, "accepted-fragments.jsonl")),
      },
    },
    join(scratch, "index"),
    base,
  );

  const out = join(scratch, "build");
  const result = await build(request, out, base);
  const replay = await build(request, join(scratch, "replay"), base);
  assert.equal(replay.contentDigest, result.contentDigest);
  const isolated = join(scratch, "relocated");
  await cp(join(out, "candidate"), isolated, { recursive: true });
  const handles = await readCandidate(isolated, result.contentDigest, trustedScope);
  assert.deepEqual(
    Object.fromEntries(handles.candidate.parents.map(({ stage, contentDigest }) => [stage, contentDigest])),
    {
      adapter: contentDigest(adapter.expected),
      extract: draft.contentDigest,
      resolve: dispositions.contentDigest,
      analyze: analysis.contentDigest,
      organize: wikiResult.contentDigest,
      index: indexed.contentDigest,
    },
  );
  const covered = await rows<{
    sourceId: string;
    batchId: string;
    parts: { field: string; start: number; end: number; sha256: string }[];
  }>(join(out, "stages/extract/artifact/read-receipts.jsonl"));
  const sourceRows = await rows<Source>(sources.path);
  assert.deepEqual([...new Set(covered.map(({ sourceId }) => sourceId))].sort(), sourceRows.map(({ id }) => id).sort());
  const analyzedReads = await rows<{ batchId: string; covered: boolean }>(join(analyzed, "read-receipts.jsonl"));
  assert(analyzedReads.every(({ covered }) => covered));
  assert.deepEqual(analyzedReads.map(({ batchId }) => batchId).sort(), covered.map(({ batchId }) => batchId).sort());
  for (const source of sourceRows) {
    for (const [field, { text }] of Object.entries(source.fields)) {
      const bytes = Buffer.from(text);
      let offset = 0;
      for (const part of covered
        .filter(({ sourceId }) => sourceId === source.id)
        .flatMap(({ parts }) => parts)
        .filter((part) => part.field === field)
        .sort((a, b) => a.start - b.start)) {
        assert.equal(part.start, offset);
        assert.equal(part.sha256, sha256(bytes.subarray(part.start, part.end)));
        offset = part.end;
      }
      assert.equal(offset, bytes.length);
    }
  }

  assert.equal(sha256(await readFile(join(isolated, "wiki/_schema.md"))), schema.sha256);
  assert.equal(sha256(await readFile(resolve(base, schema.path))), schema.sha256);
  assert(handles.originals);
  const query = () =>
    createQuery({ scope, trustedScope, limits: { bytes: 80000, pages: 8, hits: 20, sourceReads: 4 } });
  const wikiOnly = query();
  const found = await searchWiki(wikiOnly, handles.wiki, { text: "adaptation" });
  assert(found.status === "ok");
  const section = await readSection(wikiOnly, handles.wiki, found.value.hits[0].section);
  assert.equal(section.status, "ok");
  assert.equal(section.ledger.sourceReads, 0);
  const originalsOnly = query();
  const originals = await searchRecords(originalsOnly, handles.originals, { text: "drainage" });
  assert(originals.status === "ok");
  const original = originals.value.hits[0];
  const observed = await readEvidence(originalsOnly, handles.originals, {
    selector: { sourceId: original.sourceId },
    field: "text",
  });
  assert(observed.status === "ok");
  assert.match(observed.value.text, /coastal drainage survey for seasonal workers/u);
  const runtime = (await inventory(isolated)).map(({ path }) => path);
  assert(!runtime.some((path) => /(?:receipt|replay|changes\.json|lint\.json|^stages\/|draft|report)/u.test(path)));
});
