import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { entry } from "../src/archive.ts";
import { importArchive } from "../src/index.ts";

const fixture = fileURLToPath(new URL("../fixtures/", import.meta.url));
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const name = "io.github.ferryhe.climate";
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const load = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const jsonl = (output: string, file: string) =>
  readFileSync(join(output, file + ".jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));

test("CLI is offline, deterministic, fresh, and keeps original extracts and ordered history", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "climate-import-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const out = join(scratch, "out", "one");
  const second = join(scratch, "another", "two");
  const run = (path: string) =>
    spawnSync(process.execPath, [cli, "import", "--request", "import.json", "--out", path], {
      cwd: fixture,
      env: { SystemRoot: process.env.SystemRoot },
      encoding: "utf8",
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
    editions: 2,
    updates: 16,
    inlineRows: 15,
    continuationPages: 1,
    eventVersions: 3,
    eventGroups: 2,
    multiVersionGroups: 1,
    summaries: 2,
    sourceProfiles: 2,
    insightBriefings: 2,
    insightPicks: 2,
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
  assert.deepEqual(source.fields.text, {
    text: "source: fabricated id; access: private\nSwitch tools.\nExact é 🗓️ ",
    access: "public",
  });
  assert.equal(source.access, "public");
  assert.deepEqual(source.extensions[name], {
    archiveKey: "2025-03-a/u1",
    editionMonth: "2025-03",
    page: 3,
    endPage: 4,
    input: { path: "catalog.json", sha256: reconciliation.inputs["catalog.json"].sha256, pointer: "/first/0" },
    source: "Example Council",
    country: "CA",
    urls: [],
  });
  assert.equal(source.id, sha256(JSON.stringify(["climate", "extract/2025-03-a/u1", one.revision]) + "\n"));
  const groups = jsonl(out, "event-groups");
  assert.deepEqual(
    groups[0].recordIds.map((id: string) => records.find((row) => row.id === id).nativeKey),
    ["2025-03-a/e1", "2025-03-b/e1"],
  );
  assert.equal(groups[0].latestRecordId, groups[0].recordIds[1]);
  const links = jsonl(out, "links");
  const picks = links.filter(({ kind }) => kind === "insight-pick");
  assert.equal(picks.length, 2);
  assert.deepEqual(
    picks.map(({ recordId }) => recordId),
    [one.id, one.id],
  );
  assert.equal(picks[0].reason, "Decision context");
  assert.ok(
    links.some(
      ({ kind, recordId, url }) => kind === "external" && recordId === two.id && url === "https://example.org/notice",
    ),
  );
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
    if (["field", "position", "unapproved", "interval"].includes(kind))
      writeFileSync(catalogPath, JSON.stringify(catalog));
    const catalogSha256 = kind === "unapproved" ? original.catalogSha256 : sha256(readFileSync(catalogPath));
    const output = join(folder, "out");
    const request = { ...original, catalogPath, catalogSha256 };
    await assert.rejects(importArchive(request, output), error, kind);
    if (kind === "swapped") {
      const path = join(folder, "import.json");
      writeFileSync(path, JSON.stringify(request));
      const result = spawnSync(process.execPath, [cli, "import", "--request", path, "--out", output], {
        encoding: "utf8",
      });
      assert.equal(result.status, 3, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { status: "error", reconciliation: null });
      assert.match(result.stderr, error);
    }
    assert.equal(existsSync(output), false, kind);
  }
});

test("summary links require nonempty ordered sections spanning the text from its start", async (t) => {
  const catalog = load(join(fixture, "frozen", "catalog.json"));
  const summary = { ...catalog.first[0], kind: "summary", text: "First. Second." };
  const link = { title: "Example", url: "https://example.org/link", related: true };
  const sections = (starts: number[]) => starts.map((start) => ({ start, links: [link] }));
  assert.doesNotThrow(() => entry(summary, "/summary"));
  assert.doesNotThrow(() => entry({ ...summary, summaryLinks: sections([0, 7]) }, "/summary"));
  for (const [label, starts] of [
    ["first start after zero", [1]],
    ["last start at end of text", [0, summary.text.length]],
    ["empty sections", []],
    ["equal offsets", [0, 7, 7]],
    ["descending offsets", [0, 7, 3]],
  ] as const) {
    await t.test(label, () => {
      assert.throws(
        () => entry({ ...summary, summaryLinks: sections([...starts]) }, "/summary"),
        /summaryLinks: invalid summary link offset or record kind/,
      );
    });
  }
  assert.throws(
    () => entry({ ...summary, kind: "updates", summaryLinks: sections([0]) }, "/updates"),
    /summaryLinks: invalid summary link offset or record kind/,
  );
});

test("curated dates reconcile separately and require latest events and known updates", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "climate-curated-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const archive = join(scratch, "frozen");
  cpSync(join(fixture, "frozen"), archive, { recursive: true });
  const catalogPath = join(archive, "catalog.json");
  const catalog = load(catalogPath);
  const request = { ...load(join(fixture, "import.json")), catalogPath };
  const original = await importArchive(request, join(scratch, "original"));
  const latest = JSON.parse(gunzipSync(readFileSync(join(archive, "archive", catalog.files.dates))).toString()).map(
    (group: { issue: string; ref: string }[]) => group.at(-1)!,
  );
  const review = {
    status: "Published",
    category: "PUBLICATION",
    date: "2025-04-12",
    updates: ["2025-03-a/u1"],
    note: "Edited status",
  };
  const latestKey = latest[0].issue + "/" + latest[0].ref;
  const curated = {
    asOf: "2025-04-15",
    entries: {
      [latestKey]: review,
      [latest[1].issue + "/" + latest[1].ref]: {
        status: "Estimated",
        category: "PUBLICATION",
        until: "2025-05",
        note: "Month precision",
      },
    },
  };
  async function withCurated(input: unknown, out: string) {
    const json = JSON.stringify(input);
    catalog.files.curated = "curated-" + sha256(json).slice(0, 12) + ".bin";
    const bytes = gzipSync(json);
    writeFileSync(join(archive, "archive", catalog.files.curated), bytes);
    const catalogBytes = JSON.stringify(catalog);
    writeFileSync(catalogPath, catalogBytes);
    const result = await importArchive({ ...request, catalogSha256: sha256(catalogBytes) }, out);
    assert.deepEqual(result.inputs["archive/" + catalog.files.curated], {
      sha256: sha256(bytes),
      jsonSha256: sha256(json),
    });
    return result;
  }
  const out = join(scratch, "current");
  const result = await withCurated(curated, out);
  assert.deepEqual(result.counts, { ...original.counts, curatedDates: 2 });
  assert.equal(result.outputs["records.jsonl"], original.outputs["records.jsonl"]);
  assert.equal(result.outputs["event-groups.jsonl"], original.outputs["event-groups.jsonl"]);
  const curatedLinks = jsonl(out, "links").filter(({ kind }) => kind === "curated-date");
  const first = curatedLinks.find(({ review: row }) => row.status === "Published");
  const record = jsonl(out, "records").find(({ nativeKey }) => nativeKey === latestKey);
  assert.deepEqual(first, {
    kind: "curated-date",
    recordId: record.id,
    review,
    asOf: curated.asOf,
    input: {
      path: "archive/" + catalog.files.curated,
      sha256: result.inputs["archive/" + catalog.files.curated].sha256,
      pointer: "/entries/" + latestKey.replace("/", "~1"),
    },
  });
  assert.notEqual(record.extensions[name].eventPeriod.start, review.date);

  const failed = join(scratch, "failed");
  await assert.rejects(
    withCurated({ ...curated, entries: { ...curated.entries, "2025-03-a/e1": review } }, failed),
    /no matching latest event/,
  );
  await assert.rejects(
    withCurated(
      { ...curated, entries: { ...curated.entries, [latestKey]: { ...review, updates: [latestKey] } } },
      failed,
    ),
    /no matching update/,
  );
  await assert.rejects(
    withCurated({ ...curated, entries: { ...curated.entries, [latestKey]: { ...review, decisions: [] } } }, failed),
    /decisions: unapproved field/,
  );
  assert.equal(existsSync(failed), false);
});

test("public Insight accepts one companion per edition and rejects duplicate editions", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "climate-companion-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const archive = join(scratch, "frozen");
  cpSync(join(fixture, "frozen"), archive, { recursive: true });
  const catalogPath = join(archive, "catalog.json");
  const catalog = load(catalogPath);
  const base = load(join(fixture, "import.json"));
  const insight = JSON.parse(gunzipSync(readFileSync(join(archive, "archive", catalog.files.insight))).toString());
  const [second] = JSON.parse(gunzipSync(readFileSync(join(archive, "archive", catalog.files["page-1"]))).toString());
  assert.equal(second.issue, "2025-03-b");
  insight.entries.push({ ...second, text: "" });
  const companions = [insight.entries[0], second].map(({ issue, ref }) => ({
    issue,
    introduction: "Review",
    sections: [{ title: "Context", entries: [{ ref, reason: "Decision context" }] }],
  }));

  function withCompanions(value: typeof companions, out: string) {
    const json = JSON.stringify({ ...insight, companions: value });
    catalog.files.insight = "insight-" + sha256(json).slice(0, 12) + ".bin";
    writeFileSync(join(archive, "archive", catalog.files.insight), gzipSync(json));
    const catalogBytes = JSON.stringify(catalog);
    writeFileSync(catalogPath, catalogBytes);
    return importArchive({ ...base, catalogPath, catalogSha256: sha256(catalogBytes) }, out);
  }

  const out = join(scratch, "current");
  const result = await withCompanions(companions, out);
  assert.equal(result.counts.insightCompanions, 2);
  const links = jsonl(out, "links").filter(({ kind }) => kind === "insight-companion");
  assert.deepEqual(
    links.map(({ companion }) => companion.issue),
    ["2025-03-a", "2025-03-b"],
  );
  assert.deepEqual(
    links.map(({ input }) => input.pointer),
    ["/companions/0", "/companions/1"],
  );

  const failed = join(scratch, "failed");
  await assert.rejects(
    withCompanions([...companions, { ...companions[0], introduction: "Duplicate" }], failed),
    /insight-.*\/companions\/2: duplicate companion edition/,
  );
  assert.equal(existsSync(failed), false);
});
