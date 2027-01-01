import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  canonical,
  contentDigest,
  ContractError,
  parseRequest,
  readArtifactRows,
  readEvidence,
  recordId,
  scopeDigest,
  verifyArtifact,
  writeArtifact,
} from "../src/index.ts";
import type { Answer, EvidenceSpan, Manifest, QueryReceipt, Record } from "../src/index.ts";
import { exampleFiles, exampleRequest } from "./examples.ts";

const fixtures = fileURLToPath(new URL("../fixtures/", import.meta.url));
const fixture = await readFile(join(fixtures, "validate.json"));
const request = parseRequest(fixture);
const published = parseRequest(fixture);

async function scratch() {
  const root = await mkdtemp(join(await realpath(tmpdir()), "ake contract "));
  await cp(join(fixtures, "artifact"), join(root, "artifact"), { recursive: true });
  return root;
}

async function reject(operation: Promise<unknown>, code: string, path?: string, row?: number) {
  await assert.rejects(
    operation,
    (error: unknown) =>
      error instanceof ContractError &&
      error.code === code &&
      (path === undefined || path === error.pointer) &&
      (row === undefined || row === error.row),
  );
}

async function rows(path: string, root = fixtures) {
  return Array.fromAsync(readArtifactRows(request, root, path));
}

test("edition/ref, content identity and namespaced third-domain record round-trip", async (t) => {
  const root = await scratch();
  t.after(() => rm(root, { force: true, recursive: true }));
  const before = await readFile(join(root, "artifact/manifest.json"));
  const { manifest, rows: count } = await verifyArtifact(request, root);
  assert.equal(manifest.scope.cutoff.kind, "edition");
  assert.equal(manifest.scope.cutoff.kind === "edition" && manifest.scope.cutoff.ref, "seed-2025-02");
  assert.equal(count, 12);
  const [record] = (await rows("records.jsonl", root)) as Record[];
  assert.equal(record.extensions?.["com.example.marine"].metres, 9);
  await reject(
    verifyArtifact({ ...request, expectedContentDigest: "0".repeat(64) }, root),
    "EXPECTED_DIGEST",
    "/contentDigest",
  );
  assert.notEqual(recordId("other-kb", record.nativeKey, record.revision), record.id);
  assert.deepEqual(request, { ...exampleRequest, expectedContentDigest: request.expectedContentDigest });
  const files = exampleFiles;
  const { files: _files, contentDigest: digest, runId: _runId, ...identity } = manifest;
  const newRun = await writeArtifact(join(root, "rerun"), identity, "second-run", files);
  assert.equal(newRun.contentDigest, digest);
  for (const { path } of manifest.files) {
    assert.deepEqual(await readFile(join(root, "artifact", path)), await readFile(join(root, "rerun", path)));
  }
  assert.deepEqual(await rows("sources.jsonl", root), []);
  assert.equal(await readFile(join(root, "artifact/manifest.json"), "utf8"), before.toString("utf8"));
  assert.equal(
    createHash("sha256")
      .update(canonical({ ...identity, files: manifest.files }))
      .digest("hex"),
    digest,
  );
  assert.equal(contentDigest({ ...identity, files: manifest.files }), digest);

  await reject(
    verifyArtifact({ ...request, expected: { ...request.expected, parents: [] } }, root),
    "IDENTITY_MISMATCH",
    "/parents",
  );
  assert.throws(() => parseRequest(Buffer.from(JSON.stringify({ ...request, version: 2 }))), {
    code: "SCHEMA_MAJOR",
    pointer: "/version",
  });
  await reject(
    writeArtifact(join(root, "bad-date"), identity, "bad-date", [
      {
        path: "records.jsonl",
        schema: "Record",
        rows: [{ ...record, date: { status: "known", value: "2025-02", precision: "day", role: "observed" } }],
      },
    ]),
    "ROW_SCHEMA",
    "/date/value",
    1,
  );
});

test("published answers reproduce the complete count and exact UTF-8 evidence", async () => {
  const [numeric, narrative] = (await rows("answers.jsonl")) as Answer[];
  const [receipt] = (await rows("receipts.jsonl")) as QueryReceipt[];
  const records = (await rows("records.jsonl")) as Record[];
  assert.equal(numeric.kind, "numeric");
  assert.equal(narrative.kind, "narrative");
  assert.equal(numeric.receiptId, receipt.id);
  assert.deepEqual(receipt.selectedIds, records.map((record) => record.id).sort());
  assert.equal(numeric.value, receipt.selectedIds.length);
  const [span] = (await rows("evidence.jsonl")) as EvidenceSpan[];
  assert.deepEqual(narrative.evidenceIds, [span.id]);
  assert.equal(await readEvidence(request, fixtures, span), "氣候🌊");
  await reject(readEvidence(request, fixtures, { ...span, sourceDigest: "0".repeat(64) }), "EVIDENCE_MISSING");
  const narrower = {
    ...request,
    expected: { ...request.expected, scope: { ...request.expected.scope, asOf: "2025-02-27" } },
  };
  await reject(readEvidence(narrower, fixtures, span), "EVIDENCE_POLICY");
});

test("evidence resolution rejects altered byte ranges, metadata, private fields and absent sources", async (t) => {
  const root = await scratch();
  t.after(() => rm(root, { force: true, recursive: true }));
  const [example] = (await rows("evidence.jsonl", root)) as EvidenceSpan[];
  const sources = exampleFiles.find((file) => file.schema === "Source")!.rows;
  const cases: [Partial<EvidenceSpan>, string][] = [
    [{ start: example.start + 1 }, "SPAN_UTF8"],
    [{ end: 999 }, "SPAN_BOUNDS"],
    [{ sourceDigest: "0".repeat(64) }, "SOURCE_DIGEST"],
    [{ field: "internalNote" }, "FIELD_ACCESS"],
    [{ sourceId: "unknown" }, "SOURCE_MISSING"],
    [{ field: "unknown" }, "FIELD_MISSING"],
  ];
  for (const [index, [patch, code]] of cases.entries()) {
    const span = { ...example, ...patch };
    const artifactRoot = "case-" + index;
    const manifest = await writeArtifact(join(root, artifactRoot), request.expected, "mutated", [
      { path: "evidence.jsonl", schema: "EvidenceSpan", rows: [span] },
      { path: "sources.jsonl", schema: "Source", rows: sources },
    ]);
    await reject(
      readEvidence({ ...request, artifactRoot, expectedContentDigest: manifest.contentDigest }, root, span),
      code,
    );
  }
});

test("verified reader rejects corrupt files, tightened lineage and unsafe inventory", async (t) => {
  const root = await scratch();
  t.after(() => rm(root, { force: true, recursive: true }));
  const path = join(root, "artifact/records.jsonl");
  const original = await readFile(path);
  await reject(
    verifyArtifact(
      {
        ...request,
        expected: { ...request.expected, kbId: "swapped-kb" },
      },
      root,
    ),
    "IDENTITY_MISMATCH",
    "/kbId",
  );
  await truncate(path, original.length - 1);
  await reject(verifyArtifact(request, root), "ROW_TRUNCATED", "", 3);
  await writeFile(path, " ".repeat(64 * 1024 + 1) + "\n");
  await reject(verifyArtifact(request, root), "ROW_LIMIT", "", 1);
  await writeFile(path, original.toString("utf8").replace('"metres":9', '"metres":8'));
  await reject(verifyArtifact(request, root), "FILE_DIGEST");
  await writeFile(path, original.toString("utf8").replace('"access":"public"', '"access":"bogus!"'));
  await reject(verifyArtifact(request, root), "ROW_SCHEMA", "/access", 1);
  await writeFile(path, original);

  const manifestPath = join(root, "artifact/manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Manifest;
  const files = manifest.files.map((file) =>
    file.path === "records.jsonl" ? { ...file, path: "../escape.jsonl" } : file,
  );
  await writeFile(manifestPath, canonical({ ...manifest, files }));
  await reject(verifyArtifact(request, root), "PATH_UNSAFE");
  await writeFile(manifestPath, canonical(manifest));

  await writeFile(join(root, "artifact/unlisted.jsonl"), "");
  await reject(verifyArtifact(request, root), "FILE_UNLISTED");
  await rm(join(root, "artifact/unlisted.jsonl"));
  await mkdir(join(root, "outside"));
  await symlink(join(root, "outside"), join(root, "artifact/link"), "junction");
  await reject(verifyArtifact(request, root), "PATH_LINK");
});

test("scope and outbound permissions can only tighten before any artifact access", async () => {
  const { expected, trustedScope } = published;
  await reject(
    verifyArtifact(
      {
        ...published,
        artifactRoot: "nonexistent",
        trustedScope: { ...trustedScope, tools: [] },
      },
      fixtures,
    ),
    "SCOPE_EXPANSION",
    "/expected/scope/tools",
  );
  await reject(
    verifyArtifact(
      {
        ...published,
        artifactRoot: "nonexistent",
        expected: { ...expected, scope: { ...expected.scope, outbound: [{ provider: "demo", access: ["public"] }] } },
      },
      fixtures,
    ),
    "SCOPE_EXPANSION",
    "/expected/scope/outbound",
  );
  await reject(
    verifyArtifact(
      {
        ...published,
        artifactRoot: "nonexistent",
        expected: { ...expected, scope: { ...expected.scope, inputRoot: "1".repeat(64) } },
      },
      fixtures,
    ),
    "SCOPE_EXPANSION",
    "/expected/scope/inputRoot",
  );
});

test("evidence honors historical windows, dates, visibility and the tools in the effective scope", async (t) => {
  const root = await scratch();
  t.after(() => rm(root, { force: true, recursive: true }));
  const [evidence] = (await rows("evidence.jsonl", root)) as EvidenceSpan[];
  const sources = exampleFiles.find((file) => file.schema === "Source")!.rows;
  const history = { ...request.expected.scope, cutoff: { kind: "history", through: "2025-02-03" } } as const;
  const trustedScope = { ...history, cutoff: { ...history.cutoff, through: "2025-02-20" } };
  const cases = [
    { name: "history", scope: history, code: undefined },
    { name: "prior-date", scope: { ...history, asOf: "2025-02-02" }, code: "SOURCE_ACCESS" },
    {
      name: "prior-cutoff",
      scope: { ...history, cutoff: { ...history.cutoff, through: "2025-02-02" } },
      code: "SOURCE_ACCESS",
    },
    { name: "hidden", scope: { ...history, visibility: [] }, code: "SOURCE_ACCESS" },
    { name: "no-tool", scope: { ...history, tools: [] }, code: "EVIDENCE_POLICY" },
  ];
  for (const { name: artifactRoot, scope, code } of cases) {
    const span = { ...evidence, scopeDigest: scopeDigest(scope) };
    const expected = { ...request.expected, scope };
    const manifest = await writeArtifact(join(root, artifactRoot), expected, "history-test", [
      { path: "evidence.jsonl", schema: "EvidenceSpan", rows: [span] },
      { path: "sources.jsonl", schema: "Source", rows: sources },
    ]);
    const read = readEvidence(
      { ...request, artifactRoot, expected, trustedScope, expectedContentDigest: manifest.contentDigest },
      root,
      span,
    );
    if (code) await reject(read, code);
    else assert.equal(await read, "氣候🌊");
  }
  await reject(
    verifyArtifact(
      {
        ...request,
        artifactRoot: "nonexistent",
        trustedScope,
        expected: { ...request.expected, scope: { ...history, cutoff: { ...history.cutoff, through: "2025-02-21" } } },
      },
      root,
    ),
    "SCOPE_EXPANSION",
    "/expected/scope/cutoff",
  );
});

test("an evidence ID names exactly one declared byte range", async (t) => {
  const root = await scratch();
  t.after(() => rm(root, { force: true, recursive: true }));
  const [span] = (await rows("evidence.jsonl", root)) as EvidenceSpan[];
  const sources = exampleFiles.find((file) => file.schema === "Source")!.rows;
  const other = { ...span, end: span.end - 4 };
  const artifactRoot = "ambiguous";
  const manifest = await writeArtifact(join(root, artifactRoot), request.expected, "duplicate-evidence", [
    { path: "evidence.jsonl", schema: "EvidenceSpan", rows: [span] },
    { path: "other-evidence.jsonl", schema: "EvidenceSpan", rows: [other] },
    { path: "sources.jsonl", schema: "Source", rows: sources },
  ]);
  const pinned = { ...request, artifactRoot, expectedContentDigest: manifest.contentDigest };
  await reject(readEvidence(pinned, root, span), "EVIDENCE_AMBIGUOUS", "/id");
  await reject(readEvidence(pinned, root, other), "EVIDENCE_AMBIGUOUS", "/id");
});

test("row reads honor the as-of day and the historical cutoff", async (t) => {
  const root = await scratch();
  t.after(() => rm(root, { force: true, recursive: true }));
  const history = { ...request.expected.scope, cutoff: { kind: "history", through: "2025-02-03" } } as const;
  const cases = [
    { name: "allowed", scope: history, counts: [1, 3] },
    { name: "early-as-of", scope: { ...history, asOf: "2025-02-02" }, counts: [0, 0] },
    {
      name: "early-cutoff",
      scope: { ...history, cutoff: { ...history.cutoff, through: "2025-02-02" } },
      counts: [0, 0],
    },
  ];
  const files = exampleFiles.filter(({ schema }) => ["Claim", "Record", "OpenQuestion"].includes(schema));
  for (const { name: artifactRoot, scope, counts } of cases) {
    const expected = { ...request.expected, scope };
    const manifest = await writeArtifact(join(root, artifactRoot), expected, "scoped-rows", files);
    const scoped = {
      ...request,
      artifactRoot,
      expected,
      trustedScope: history,
      expectedContentDigest: manifest.contentDigest,
    };
    const read = (path: string) => Array.fromAsync(readArtifactRows(scoped, root, path));
    assert.equal((await read("claims.jsonl")).length, counts[0], artifactRoot + " claims");
    assert.equal((await read("records.jsonl")).length, counts[1], artifactRoot + " records");
    assert.equal((await read("questions.jsonl")).length, 1, artifactRoot + " unknown-date questions");
  }
});

test("the CLI refuses a request with conflicting trusted grants before opening the artifact", async (t) => {
  const root = await scratch();
  t.after(() => rm(root, { force: true, recursive: true }));
  const input = join(root, "duplicate-grant.json");
  const narrower = canonical({ ...request.trustedScope, tools: [] }).trimEnd();
  const ambiguous = fixture
    .toString("utf8")
    .replace('"trustedScope":', '"trustedScope":' + narrower + ',"trustedScope":');
  await writeFile(input, ambiguous);
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const result = spawnSync(process.execPath, [cli, "validate", "--request", input, "--out", join(root, "out")], {
    encoding: "utf8",
  });
  assert.equal(result.status, 2, result.stdout);
  assert.deepEqual(JSON.parse(result.stdout).error, { code: "REQUEST_ENCODING", pointer: "" });
  assert.throws(
    () => parseRequest(Buffer.from(ambiguous.replace('"artifactRoot":"artifact"', '"artifactRoot":"missing"'))),
    {
      code: "REQUEST_ENCODING",
      pointer: "",
    },
  );
  assert.throws(() => parseRequest(Buffer.from(fixture.toString("utf8").replace(/\n$/, "\r\n"))), {
    code: "REQUEST_ENCODING",
    pointer: "",
  });
  assert.throws(
    () => parseRequest(Buffer.from(canonical({ ...request, trustedScope: { ...request.trustedScope, tools: [] } }))),
    {
      code: "SCOPE_EXPANSION",
      pointer: "/expected/scope/tools",
    },
  );
});

test("the CLI reports unknown options and missing option values as argument errors", () => {
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const args = [cli, "validate", "--request", join(fixtures, "validate.json")];
  for (const options of [["--outt", "out"], ["--out"]]) {
    const result = spawnSync(process.execPath, [...args, ...options], { encoding: "utf8" });
    const error = { code: "ARGUMENTS", pointer: "" };
    assert.equal(result.status, 2);
    assert.deepEqual(JSON.parse(result.stdout), { status: "error", runId: null, manifest: null, report: null, error });
    assert.deepEqual(JSON.parse(result.stderr), error);
  }
});
