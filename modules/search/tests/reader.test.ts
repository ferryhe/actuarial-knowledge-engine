import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { canonical, contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import { createQuery, index, readEvidence, readSection, searchRecords, searchWiki } from "../src/index.ts";
import type { PageMap } from "../../wiki/src/index.ts";
import type { IndexRequest, ReadLimits, Result } from "../src/index.ts";

const fixtures = fileURLToPath(new URL("../fixtures/", import.meta.url));
const request: IndexRequest = JSON.parse(await readFile(join(fixtures, "index.json"), "utf8"));
const limits: ReadLimits = { bytes: 100_000, pages: 2, hits: 10, sourceReads: 3 };
const expectedText = "降雨🌧为4毫米";
const proof = { edition: "2026-01-a", ref: "rain" };
const oldScope = { ...request.scope, asOf: "2026-01-28", cutoff: { kind: "history" as const, through: "2026-01-28" } };
const earlyProvider = { ...oldScope, asOf: "2026-01-29" };

function success<T>(outcome: Result<T>) {
  assert.equal(outcome.status, "ok", JSON.stringify(outcome));
  return outcome.value;
}

async function tree(path: string): Promise<Record<string, string>> {
  const items = await readdir(path, { recursive: true, withFileTypes: true });
  const files = items
    .filter((item) => item.isFile())
    .map((item) => join(item.parentPath, item.name))
    .sort();
  return Object.fromEntries(await Promise.all(files.map(async (file) => [file, sha256(await readFile(file))])));
}

async function arrange(run: (base: string) => Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "search test "));
  try {
    await cp(fixtures, join(base, "input"), { recursive: true });
    await run(base);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("narrow early scopes and provider payloads project before navigation, ranking and counting", async () =>
  arrange(async (base) => {
    const input = join(base, "input");
    const before = await tree(input);
    const broad = await index(request, join(base, "broad"), input);
    const broadQuery = createQuery({ ...request, limits });
    assert.equal(success(await searchWiki(broadQuery, broad.wiki!, { text: "国际可持续准则理事会" })).total, 4);
    const earlier = await index({ ...request, scope: oldScope }, join(base, "early"), input);
    const providerOptions = { ...request, scope: earlyProvider, provider: "replay" };
    const provider = await index(providerOptions, join(base, "provider"), input);
    assert.deepEqual(await tree(input), before);

    const early = createQuery({ ...request, scope: oldScope, limits });
    const scoped = success(await searchWiki(early, earlier.wiki!, { text: "国际可持续准则理事会" }));
    assert.equal(scoped.total, 2);
    assert.deepEqual(
      scoped.hits.map((hit) => hit.score),
      [1, 1],
    );
    assert.ok(scoped.pages.some((page) => page.aliases.includes("国际可持续准则理事会")));
    const scopeDenied = await searchWiki(early, broad.wiki!, { text: "ISSB" });
    assert.equal(scopeDenied.status, "denied");
    assert.equal(scopeDenied.ledger.bytes, early.ledger.bytes);

    const outbound = createQuery({ ...providerOptions, limits });
    const projected = success(await searchWiki(outbound, provider.wiki!, { text: "ISSB" }));
    assert.equal(projected.total, 2);
    const sections = await Promise.all(projected.hits.map((hit) => readSection(outbound, provider.wiki!, hit.section)));
    const payload = JSON.stringify([projected, ...sections]);
    for (const invisible of ["Hazel correction", "Hidden denominator", "private corroboration", "later-only-label"]) {
      assert.ok(!payload.includes(invisible), invisible);
    }
    assert.equal((await searchWiki(outbound, broad.wiki!, { text: "ISSB" })).status, "denied");

    const editionScope = { ...request.scope, cutoff: { kind: "edition" as const, ref: "2026-01-a" } };
    const edition = await index(
      { ...request, scope: editionScope, trustedScope: editionScope },
      join(base, "edition"),
      input,
    );
    assert.equal(
      success(
        await searchWiki(createQuery({ scope: editionScope, trustedScope: editionScope, limits }), edition.wiki!, {
          text: "ISSB",
        }),
      ).total,
      3,
    );
  }));

test("editorial identity requires visible coverage across the logical page", async () =>
  arrange(async (base) => {
    const input = join(base, "input");
    const mapPath = join(input, request.wiki!.pageMap.path);
    const directory = dirname(mapPath);
    const original: PageMap = JSON.parse(await readFile(mapPath, "utf8"));
    const sourcePage = original.pages[0];
    const source = await readFile(join(directory, sourcePage.path));
    const nativeSlug = "hazel-correction";
    const title = "Hazel correction";
    const head = Buffer.from("# " + title + "\n\n");
    const refs = (rows: PageMap["accepted"]) => ({
      claimIds: rows.map(({ id }) => id),
      citationIds: rows.flatMap(({ evidenceIds }) => evidenceIds),
      questionIds: [],
      findingIds: [],
    });
    const hidden = new Set(original.accepted.slice(2, 4).map(({ id }) => id));
    const proof = refs(original.accepted);
    const stale = refs(original.accepted.slice(0, 1));
    const scoped = { ...request, scope: oldScope, provider: "replay" };

    async function editorial(slug: string, spans: typeof sourcePage.spans, header: typeof proof) {
      const blocks = spans.map((span) => source.subarray(span.offset, span.offset + span.length));
      const bytes = Buffer.concat([head, ...blocks]);
      const path = "wiki/" + slug + ".md";
      await writeFile(join(directory, path), bytes);
      const mapped: typeof sourcePage.spans = [
        { ...sourcePage.spans[0], offset: 0, length: head.length, sha256: sha256(head), refs: header },
      ];
      let offset = head.length;
      for (const span of spans) {
        mapped.push({ ...span, offset });
        offset += span.length;
      }
      return { slug, path, bytes: bytes.length, sha256: sha256(bytes), spans: mapped };
    }

    async function project(label: string, header: typeof proof, split: boolean, options: IndexRequest = scoped) {
      const facts = sourcePage.spans.filter((span) => span.kind === "fact");
      const primary = split ? facts.filter(({ factId }) => !hidden.has(factId!)) : facts;
      const pages = [await editorial(nativeSlug, primary, header)];
      if (split)
        pages.push(
          await editorial(
            nativeSlug + "--part-000002",
            facts.filter(({ factId }) => hidden.has(factId!)),
            header,
          ),
        );
      const alters = {
        ...original,
        pages,
        redirects: [{ from: "hazel-brief", to: nativeSlug, alias: "Hazel brief", refs: proof }],
      };
      const material = canonical(alters);
      const path = join(directory, label + ".json");
      await writeFile(path, material);
      return index(
        { ...options, wiki: { ...options.wiki!, pageMap: { path, sha256: sha256(material) } } },
        join(base, label),
        input,
      );
    }

    const broad = { ...request, provider: undefined };
    for (const [label, header] of [
      ["editorial-complete", proof],
      ["editorial-verified-merge", stale],
    ] as const) {
      const built = await project(label, header, true, broad);
      const published = success(
        await searchWiki(createQuery({ ...broad, limits }), built.wiki!, { text: "Hazel brief", limit: 1 }),
      );
      assert.ok(
        published.pages.some(
          (page) => page.slug === nativeSlug && page.title === title && page.aliases.includes("Hazel brief"),
        ),
        label,
      );
    }

    const scenarios = [
      { label: "honest-mixed", refs: proof, split: false },
      { label: "stale-missing-citations", refs: { ...stale, citationIds: [] }, split: false },
      { label: "stale-matching-pair", refs: stale, split: false },
      { label: "later-facts-in-continuation", refs: stale, split: true },
    ];
    const statuses = new Map<string, string>();
    for (const { label, refs: header, split } of scenarios) {
      const built = await project(label, header, split);
      const query = createQuery({ ...scoped, limits });
      const later = await searchWiki(query, built.wiki!, { text: title, limit: 2 });
      statuses.set(label, later.status);
      if (later.status !== "end") continue;
      const result = success(await searchWiki(query, built.wiki!, { text: "ISSB", limit: 2 }));
      assert.equal(result.total, 2, label);
      assert.deepEqual(
        result.hits.map(({ score }) => score),
        [1, 1],
        label,
      );
      assert.ok(
        result.pages.every((page) => page.slug === "reviewed-facts" && page.title === "Reviewed facts"),
        label,
      );
      const section = success(await readSection(query, built.wiki!, result.hits[0].section));
      assert.ok(!JSON.stringify({ result, section }).includes(title), label);
    }
    assert.deepEqual(statuses, new Map(scenarios.map(({ label }) => [label, "end"])));
  }));

test("Wiki-only map and two short sections account for actual reads without any originals", async () =>
  arrange(async (base) => {
    const out = join(base, "built");
    const input = join(base, "input");
    const built = await index({ ...request, scope: oldScope }, out, input);
    const root = dirname(built.wiki!.map.path);
    const entries = await readdir(root);
    assert.deepEqual(entries.sort(), ["scoped-map.json", "sections"]);
    await rename(input, join(base, "unmounted-input"));
    await rename(join(out, "index", "originals"), join(base, "unmounted-record-index"));

    const query = createQuery({ ...request, scope: oldScope, limits });
    const result = success(await searchWiki(query, built.wiki!, { text: "ISSB", limit: 2 }));
    const one = success(await readSection(query, built.wiki!, result.hits[0].section));
    const two = success(await readSection(query, built.wiki!, result.hits[1].section));
    assert.ok([one.markdown, two.markdown].some((value) => value.includes("雨")));
    assert.ok(one.markdown.length + two.markdown.length < 1000);
    assert.ok(one.citations.length && two.citations.length);
    assert.ok(Object.values(query.ledger.reads).every((read) => read.kind !== "source"));
    assert.equal(query.ledger.hits, 2);
    assert.ok(query.ledger.pages <= 2);
    assert.equal(
      query.ledger.bytes,
      query.ledger.reads.reduce((sum, read) => sum + read.bytes, 0),
    );
    assert.ok(query.ledger.elapsedMs >= 0);
    const blocked = await searchWiki(
      createQuery({ ...request, scope: oldScope, limits: { ...limits, bytes: 1 } }),
      built.wiki!,
      { text: "ISSB" },
    );
    assert.equal(blocked.status, "budget");
    assert.equal(blocked.ledger.bytes, 0);
    const noHits = createQuery({ ...request, scope: oldScope, limits: { ...limits, hits: 0 } });
    const exhaustedHits = await searchWiki(noHits, built.wiki!, { text: "ISSB" });
    assert.equal(exhaustedHits.status, "budget");
    assert.equal(noHits.ledger.hits, 0);
    assert.deepEqual(
      noHits.ledger.reads.map(({ kind }) => kind),
      ["wiki-map"],
    );

    const noPages = createQuery({ ...request, scope: oldScope, limits: { ...limits, pages: 0 } });
    const exhaustedPages = await readSection(noPages, built.wiki!, result.hits[0].section);
    assert.equal(exhaustedPages.status, "budget");
    assert.equal(noPages.ledger.pages, 0);
    assert.deepEqual(
      noPages.ledger.reads.map(({ kind }) => kind),
      ["wiki-map"],
    );

    const end = await searchWiki(query, built.wiki!, { text: "ISSB", offset: 2 });
    assert.equal(end.status, "end");
  }));

test("original-only search resolves either address and receipts reproduce repeated UTF-8 bytes", async () =>
  arrange(async (base) => {
    const input = join(base, "input");
    const docs = join(input, "example", "wiki");
    const { wiki: _, ...originalOnly } = request;
    const out = await index(originalOnly, join(base, "originals"), input);
    const { originals } = out;
    assert.equal(out.wiki, undefined);
    await rename(docs, join(base, "unmounted-wiki"));
    const before = await tree(input);
    const query = createQuery({ ...request, limits });
    const search = success(await searchRecords(query, originals, { text: expectedText }));
    assert.equal(search.total, 1);
    const { sourceId } = search.hits[0];
    const first = success(
      await readEvidence(query, originals, {
        selector: { sourceId },
        field: "text",
        range: { text: expectedText, occurrence: 1 },
      }),
    );
    const second = success(
      await readEvidence(query, originals, {
        selector: proof,
        field: "text",
        range: { text: expectedText, occurrence: 2 },
      }),
    );
    assert.equal(first.text, expectedText);
    assert.equal(second.text, expectedText);
    assert.equal(second.receipt.sourceId, sourceId);
    assert.ok(second.receipt.start > first.receipt.end);
    assert.equal(second.receipt.end - second.receipt.start, Buffer.byteLength(expectedText));
    assert.equal(second.receipt.quoteSha256, sha256(expectedText));
    assert.deepEqual(second.receipt.urls, []);
    assert.deepEqual(second.receipt.recordDate, { status: "unknown", role: "published" });
    assert.equal(second.receipt.sourceDate.status, "known");
    const raw = await readFile(resolve(input, request.archive.sources.path));
    const { offset, bytes, sha256: hash } = second.receipt.sourceLine;
    const line = raw.subarray(offset, offset + bytes);
    assert.equal(sha256(line), hash);
    assert.equal(
      Buffer.from(JSON.parse(line.toString()).fields.text.text)
        .subarray(second.receipt.start, second.receipt.end)
        .toString(),
      expectedText,
    );
    assert.equal(query.ledger.sourceReads, 2);
    assert.equal(query.ledger.pages, 0);
    assert.equal(
      query.ledger.reads.filter((read) => read.kind === "source").reduce((sum, read) => sum + read.bytes, 0),
      first.receipt.sourceLine.bytes + second.receipt.sourceLine.bytes,
    );
    assert.deepEqual(await tree(input), before);
  }));

test("read failures distinguish empty results, access, budget, corruption and unavailable inputs", async () =>
  arrange(async (base) => {
    const { wiki: _, ...raw } = request;
    const { originals } = await index(raw, join(base, "raw"), join(base, "input"));
    const fresh = () => createQuery({ ...request, limits });
    assert.equal((await searchRecords(fresh(), originals, { text: "unfindablequartzxyz" })).status, "end");
    assert.equal((await readEvidence(fresh(), originals, { selector: proof, field: "privateNotes" })).status, "denied");
    assert.equal(
      (await readEvidence(fresh(), originals, { selector: proof, field: "text", range: { start: 1, end: 2 } })).status,
      "corrupt",
    );
    assert.equal(
      (
        await readEvidence(createQuery({ ...request, limits: { ...limits, sourceReads: 0 } }), originals, {
          selector: proof,
          field: "text",
        })
      ).status,
      "budget",
    );
    assert.equal(
      (await readEvidence(fresh(), { ...originals, sources: join(base, "absent") }, { selector: proof, field: "text" }))
        .status,
      "unavailable",
    );
    const deniedQuery = createQuery({ ...request, scope: { ...request.scope, inputRevision: "another" }, limits });
    assert.equal((await searchRecords(deniedQuery, originals, { text: "rain" })).status, "denied");
    assert.equal(deniedQuery.ledger.bytes, 0);
    const wrongQuote = await readEvidence(fresh(), originals, {
      selector: proof,
      field: "text",
      expected: {
        sourceDigest: JSON.parse((await readFile(originals.sources, "utf8")).split("\n")[0]).digest,
        quoteSha256: sha256("different quote"),
      },
    });
    assert.equal(wrongQuote.status, "corrupt");
    assert.equal(wrongQuote.ledger.sourceReads, 1);
    assert.ok(wrongQuote.ledger.reads.find((read) => read.kind === "source")!.bytes > 0);
    const sourceCopy = join(base, "damaged-source.jsonl");
    const changedSource = await readFile(originals.sources);
    changedSource[0] ^= 1;
    await writeFile(sourceCopy, changedSource);
    const changed = await readEvidence(
      fresh(),
      { ...originals, sources: sourceCopy },
      { selector: proof, field: "text" },
    );
    assert.equal(changed.status, "corrupt");
    assert.equal(changed.ledger.sourceReads, 1);
    assert.ok(changed.ledger.reads.find((read) => read.kind === "source")!.bytes > 0);
    const corrupt = await readFile(originals.index.path);
    corrupt[0] ^= 1;
    await writeFile(originals.index.path, corrupt);
    assert.equal((await searchRecords(fresh(), originals, { text: "rain" })).status, "corrupt");
  }));

test("build rejects missing, duplicate and mismatched key or broken claim provenance", async () =>
  arrange(async (base) => {
    const input = join(base, "input");
    const original = await readFile(resolve(input, request.archive.sources.path), "utf8");
    const rows = original
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    const missing = structuredClone(rows);
    delete missing[0].nativeKey;
    const mismatch = structuredClone(rows);
    mismatch[0].nativeKey = "extract/2026-01-a/incorrect";
    const badRegistry = [missing, [...rows, rows[0]], mismatch, rows.slice(1)];
    for (const [i, altered] of badRegistry.entries()) {
      const text = altered.map((row) => canonical(row)).join("");
      await writeFile(join(input, "malformed.jsonl"), text);
      await assert.rejects(
        index(
          { ...request, archive: { ...request.archive, sources: { path: "malformed.jsonl", sha256: sha256(text) } } },
          join(base, "bad" + i),
          input,
        ),
        { code: "corrupt" },
      );
    }

    const originalFragments = await readFile(resolve(input, request.wiki!.fragments.path), "utf8");
    const fragments = originalFragments
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    const changed = [
      { ...fragments[0], asOf: { status: "known", role: "observed", precision: "day", value: "2020-01-01" } },
      ...fragments.slice(1),
    ];
    assert.notEqual(contentDigest(changed[0]), contentDigest(fragments[0]));
    const text = changed.map((row) => canonical(row)).join("");
    await writeFile(join(input, "stale.jsonl"), text);
    await assert.rejects(
      index(
        { ...request, wiki: { ...request.wiki!, fragments: { path: "stale.jsonl", sha256: sha256(text) } } },
        join(base, "bad-fragments"),
        input,
      ),
      { code: "corrupt" },
    );
  }));

test("published originals with unknown row dates remain readable and known later publication stays out", async () =>
  arrange(async (base) => {
    const input = join(base, "input");
    const { wiki: _, ...raw } = request;
    const rawRecords = await readFile(resolve(input, raw.archive.records.path), "utf8");
    const rows = rawRecords
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(rows[0].date.status, "unknown");
    rows[1].date = { status: "known", role: "published", precision: "day", value: "2026-02-12" };
    const records = rows.map(canonical).join("");
    await writeFile(join(input, "known-publication.jsonl"), records);
    const early = await index(
      {
        ...raw,
        scope: oldScope,
        archive: { ...raw.archive, records: { path: "known-publication.jsonl", sha256: sha256(records) } },
      },
      join(base, "later-pub"),
      input,
    );
    const query = createQuery({ ...raw, scope: oldScope, limits });
    const allowed = success(await readEvidence(query, early.originals, { selector: proof, field: "text" }));
    assert.equal(allowed.receipt.recordDate?.status, "unknown");
    const hidden = await readEvidence(query, early.originals, { selector: { ...proof, ref: "gauge" }, field: "text" });
    assert.equal(hidden.status, "end");
    assert.equal(query.ledger.sourceReads, 1);
  }));
