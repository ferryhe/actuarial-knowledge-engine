import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { canonical, schemaDigest, writeArtifact } from "../../../contracts/v1/src/index.ts";
import type { Answer } from "../../../contracts/v1/src/index.ts";
import { createQuery, readEvidence } from "../../search/src/index.ts";
import { diagnostic } from "../src/index.ts";
import { syntheticSnapshot } from "./fixture.ts";

test("Wiki diagnostic process cannot read originals, the independent index, or a populated cache", async (t) => {
  const { work, scope, options } = await syntheticSnapshot(t);
  const { snapshot } = options;
  const query = createQuery({
    scope,
    trustedScope: scope,
    limits: { bytes: 100_000, sourceReads: 1, hits: 1, pages: 0 },
  });
  const observed = await readEvidence(query, snapshot.originals, {
    selector: { edition: "sample", ref: "e1" },
    field: "text",
  });
  assert.equal(observed.status, "ok");
  assert.equal(query.ledger.sourceReads, 1);
  const cache = join(work, "preloaded-cache.json");
  await writeFile(cache, canonical(observed));
  const draft = await diagnostic({ wiki: snapshot.wiki!, terms: "ISSB", scope, trustedScope: scope }, work, [
    snapshot.approval.sources.path,
    snapshot.originals.index.path,
    cache,
  ]);
  assert.equal(draft.deniedProbes, 3);
  assert.equal(draft.verified, false);
  assert.equal(draft.sections[0].pageId, "consultations");
  assert.match(draft.sections[0].claimId, /^[a-f0-9]{64}$/u);
  assert.equal(await readFile(join(work, "diagnostic-draft.json"), "utf8"), canonical(draft));
  assert(!JSON.stringify(draft).includes("Send the archive"));
  await assert.rejects(
    writeArtifact(
      join(work, "fail"),
      {
        version: 1,
        schema: "ake-contracts/v1",
        stage: "answer",
        kbId: scope.kbId,
        inputRevision: scope.inputRevision,
        scope,
        profileDigest: schemaDigest,
        schemaDigest,
        implementationVersion: "1.0.0",
        parents: [],
      },
      "0".repeat(32),
      [{ schema: "Answer", path: "answers.jsonl", rows: [draft as unknown as Answer] }],
    ),
    /ROW_SCHEMA/,
  );
});
