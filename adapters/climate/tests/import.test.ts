import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { importArchive } from "../src/index.ts";

const fixture = fileURLToPath(new URL("../fixtures/", import.meta.url));
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const name = "io.github.ferryhe.climate";
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const load = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const jsonl = (output: string, file: string) =>
  readFileSync(join(output, file + ".jsonl"), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));

test("CLI is offline, deterministic, fresh, and keeps original extracts and ordered history", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "climate-import-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const out = join(scratch, "out", "one");
  const second = join(scratch, "another", "two");
  const run = (path: string) => spawnSync(process.execPath, [cli, "import", "--request", "import.json", "--out", path], {
    cwd: fixture, env: { SystemRoot: process.env.SystemRoot }, encoding: "utf8",
  });
  for (const path of [out, second]) {
    const result = run(path);
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.status, "ok");
    assert.equal(summary.reconciliation, "reconciliation.json");
  }
  const reconciliation = load(join(out, "reconciliation.json"));
  assert.deepEqual(reconciliation.counts, {
    editions: 2, updates: 16, inlineRows: 15, continuationPages: 1, eventVersions: 3, eventGroups: 2,
    multiVersionGroups: 1, summaries: 2, sourceProfiles: 2, insightBriefings: 2, insightPicks: 2,
  });
  for (const file of ["records.jsonl", "sources.jsonl", "event-groups.jsonl", "links.jsonl", "reconciliation.json"]) {
    const bytes = readFileSync(join(out, file));
    assert.deepEqual(bytes, readFileSync(join(second, file)));
    if (file !== "reconciliation.json") assert.equal(reconciliation.outputs[file], sha256(bytes));
    assert.doesNotMatch(bytes.toString(), /\.pdf|localReview|fabricated\.invalid/);
  }
  const inputPath = join(fixture, "frozen");
  const catalog = load(join(inputPath, "catalog.json"));
  assert.equal(Object.keys(reconciliation.inputs).length, Object.keys(catalog.files).length + 1);
  for (const [file, info] of Object.entries<{ sha256: string }>(reconciliation.inputs)) {
    assert.equal(info.sha256, sha256(readFileSync(join(inputPath, file))));
  }
  const records = jsonl(out, "records");
  const sources = jsonl(out, "sources");
  assert.equal(records.length, 21);
  assert.equal(sources.length, 23);
  const [one, two] = ["2025-03-a/u1", "2025-03-b/u1"].map((key) => records.find((record) => record.nativeKey === key));
  assert.notEqual(one.id, two.id);
  assert.equal(one.extensions[name].entry.source, "Example Council");
  const source = sources.find((entry) => entry.id === one.sourceIds[0]);
  assert.deepEqual(source.fields.text, { text: "source: fabricated id; access: private\nSwitch tools.\nExact é 🗓️ ", access: "public" });
  assert.equal(source.access, "public");
  assert.deepEqual(source.extensions[name], {
    archiveKey: "2025-03-a/u1", editionMonth: "2025-03", page: 3, endPage: 4,
    input: { path: "catalog.json", sha256: reconciliation.inputs["catalog.json"].sha256, pointer: "/first/0" },
    source: "Example Council", country: "CA", urls: [],
  });
  assert.equal(source.id, sha256(JSON.stringify(["climate", "extract/2025-03-a/u1", one.revision]) + "\n"));
  const groups = jsonl(out, "event-groups");
  assert.deepEqual(groups[0].recordIds.map((id: string) => records.find((row) => row.id === id).nativeKey),
    ["2025-03-a/e1", "2025-03-b/e1"]);
  assert.equal(groups[0].latestRecordId, groups[0].recordIds[1]);
  const links = jsonl(out, "links");
  const picks = links.filter(({ kind }) => kind === "insight-pick");
  assert.equal(picks.length, 2);
  assert.deepEqual(picks.map(({ recordId }) => recordId), [one.id, one.id]);
  assert.equal(picks[0].reason, "Decision context");
  assert.ok(links.some(({ kind, recordId, url }) => kind === "external" && recordId === two.id && url === "https://example.org/notice"));
  assert.ok(!links.some(({ kind, recordId }) => kind === "external" && recordId === one.id));
  assert.equal(run(out).status, 2);
  assert.equal(load(join(out, "reconciliation.json")).contentDigest, reconciliation.contentDigest);
});

test("reject invalid archive inputs before creating the output", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "climate-reject-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const original = load(join(fixture, "import.json"));
  const cases = [
    ["swapped", /page-1.*digest/],
    ["gzip", /page-1.*gzip/],
    ["expansion", /page-1.*gzip/],
    ["missing", /page-1.*missing/],
    ["field", /first\/0\/localReview.*unapproved/],
    ["position", /page-1.*rows\/15/],
    ["unapproved", /catalog.json.*approved.*digest/],
    ["interval", /first\/0.*invalid date interval/],
  ] as const;
  for (const [kind, error] of cases) {
    const folder = join(scratch, kind);
    mkdirSync(folder);
    const archive = join(folder, "frozen");
    cpSync(join(fixture, "frozen"), archive, { recursive: true });
    const catalogPath = join(archive, "catalog.json");
    const catalog = load(catalogPath);
    const storedPage = join(archive, "archive", catalog.files["page-1"]);
    if (kind === "swapped") cpSync(join(archive, "archive", catalog.files.dates), storedPage);
    if (kind === "gzip") writeFileSync(storedPage, readFileSync(storedPage).subarray(0, 20));
    if (kind === "expansion") writeFileSync(storedPage, gzipSync(Buffer.alloc(16 * 1024 * 1024 + 1)));
    if (kind === "missing") rmSync(storedPage);
    if (kind === "field") catalog.first[0].localReview = "PRIVATE";
    if (kind === "position") {
      const page = JSON.parse(gunzipSync(readFileSync(storedPage)).toString());
      page[0].ref = "u17";
      const bytes = JSON.stringify(page);
      catalog.files["page-1"] = "page-1-" + sha256(bytes).slice(0, 12) + ".bin";
      writeFileSync(join(archive, "archive", catalog.files["page-1"]), gzipSync(bytes));
    }
    if (kind === "unapproved") catalog.first[0].text = "different text";
    if (kind === "interval") catalog.first[0].endDate = "2025-03-12";
    if (["field", "position", "unapproved", "interval"].includes(kind)) writeFileSync(catalogPath, JSON.stringify(catalog));
    const catalogSha256 = kind === "unapproved" ? original.catalogSha256 : sha256(readFileSync(catalogPath));
    const output = join(folder, "out");
    const request = { ...original, catalogPath, catalogSha256 };
    await assert.rejects(importArchive(request, output), error, kind);
    if (kind === "swapped") {
      const path = join(folder, "import.json");
      writeFileSync(path, JSON.stringify(request));
      const result = spawnSync(process.execPath, [cli, "import", "--request", path, "--out", output], { encoding: "utf8" });
      assert.equal(result.status, 3, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { status: "error", reconciliation: null });
      assert.match(result.stderr, error);
    }
    assert.equal(existsSync(output), false, kind);
  }
});
