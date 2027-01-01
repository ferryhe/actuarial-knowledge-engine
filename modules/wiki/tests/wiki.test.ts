import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, before, after } from "node:test";
import { canonical, contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Source } from "../../../contracts/v1/src/index.ts";
import { verify } from "../../verify/src/index.ts";
import { render } from "../src/index.ts";
import type { PageMap, RenderRequest } from "../src/index.ts";
import { makeReviews, rows } from "./demo.ts";

const fixtures = fileURLToPath(new URL("../fixtures/", import.meta.url));
let root: string;
let base: string;
let demo: Awaited<ReturnType<typeof makeReviews>>;
let current: string;
const json = async <T>(path: string): Promise<T> => JSON.parse(await readFile(path, "utf8"));
const source = (slug: string) => readFile(join(current, "wiki", slug + ".md"), "utf8");
const map = () => json<PageMap>(join(current, "page-map.json"));
const filePin = async (path: string) => ({ path, sha256: sha256(await readFile(path)) });
const missing = async (path: string) => assert.rejects(stat(path), { code: "ENOENT" });

before(async () => {
  root = await mkdtemp(join(tmpdir(), "wiki test "));
  base = join(root, "native");
  demo = await makeReviews(base, await readFile(join(fixtures, "snapshot", "schema.md")));
  current = join(root, "current");
  await render(demo.request, current, base);
});
after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

test("replays #9, #10 and #11 against the exact frozen schema and publishes the same snapshot as the CLI fixture", async () => {
  const expected = await json<RenderRequest>(join(fixtures, "render.json"));
  assert.equal(expected.review.contentDigest, demo.current.contentDigest);
  const bundled = join(root, "frozen");
  const output = await render(expected, bundled, fixtures);
  assert.deepEqual(await readFile(join(current, "manifest.json")), await readFile(join(bundled, "manifest.json")));
  assert.deepEqual(await readFile(join(current, "wiki", "_schema.md")), await readFile(join(base, "schema.md")));
  assert.equal((await map()).schemaSha256, "fd371e579797424f4ae4357513006a082b6c157c67975a889965656eeff64204");
  const accepted = await rows<{ id: string; evidenceIds: string[] }>(join(base, "review", "accepted-fragments.jsonl"));
  const citationRows = await rows<{ id: string; quote: string }>(join(base, "review", "accepted-citations.jsonl"));
  const pageMap = await map();
  const published = [];
  const nativeQuotes = new Map(citationRows.map(({ id, quote }) => [id, quote]));
  assert.deepEqual(pageMap.accepted.map(({ id }) => id).sort(), accepted.map(({ id }) => id).sort());
  for (const page of pageMap.pages) {
    const bytes = await readFile(join(current, page.path));
    assert.equal(sha256(bytes), page.sha256);
    assert.equal(page.bytes, bytes.length);
    if (page.slug !== "_schema") assert(page.bytes <= 1800);
    for (const span of page.spans) {
      const piece = bytes.subarray(span.offset, span.offset + span.length);
      assert.equal(sha256(piece), span.sha256);
      if (span.kind !== "fact") continue;
      const ids = [...piece.toString().matchAll(/^ {2}- Source ([0-9a-f]{64}) ·/gmu)].map((match) => match[1]);
      assert.deepEqual(ids, accepted.find(({ id }) => id === span.factId)?.evidenceIds.toSorted());
      published.push(...ids);
    }
  }
  assert.deepEqual([...new Set(published)].sort(), citationRows.map(({ id }) => id).sort());
  const originals = await rows<Source>(join(base, "sources.jsonl"));
  const archive = await readFile(join(base, "synthetic.json"));
  const originalArchive: Record<string, Record<string, string>> = JSON.parse(archive.toString("utf8"));
  for (const citation of pageMap.citations) {
    const original = originals.find(({ id }) => id === citation.sourceId)!;
    const text = Buffer.from(original.fields[citation.field].text).subarray(citation.start, citation.end);
    assert.equal(original.digest, citation.sourceDigest);
    assert.equal(original.edition, citation.edition);
    assert.equal(original.revision, citation.revision);
    assert.deepEqual(original.date, citation.sourceDate);
    assert.equal(sha256(text), citation.quoteSha256);
    const location = citation.input as { path: string; pointer: string; sha256: string };
    assert.equal(location.path, "synthetic.json");
    assert.equal(location.sha256, sha256(archive));
    assert.equal(originalArchive[location.pointer.slice(1)][citation.field], original.fields[citation.field].text);
    if (citation.accepted) assert.equal(text.toString(), nativeQuotes.get(citation.id));
    assert(citation.urls.every((url) => url.startsWith("https://")));
  }
  assert.deepEqual(output.coverage, {
    claims: accepted.length,
    citations: citationRows.length,
    pages: pageMap.pages.length,
  });
});

test("walks from the map to nature history and heat measurements and both disputed originals", async () => {
  const index = await source("_index");
  const start = index.split("## Catalog")[0];
  const open = async (from: string, to: string) => {
    assert(from.includes("[[" + to + "]]"), to);
    return source(to);
  };
  const nature = await open(start, "nature-disclosure");
  assert.match(nature, /Current picture[\s\S]*Dated replacement/u);
  assert.match(nature, /The notice does not establish adoption/u);
  const board = await open(nature, "marsh-reporting-board");
  const boardEarlier = board.includes("[[marsh-reporting-board--part-000002]]")
    ? await open(board, "marsh-reporting-board--part-000002")
    : "";
  assert.match(board, /2027-02-19/u);
  assert.match(board + boardEarlier, /Earlier versions[\s\S]*2027-01-19/u);
  const relation = await open(board, "relations");
  assert.match(relation, /predicate = identifies[\s\S]*\[\[marsh-reporting-board\]\]/u);
  const pageMap = await map();
  const historical = demo.fragments.find(({ text }) => text.includes("2027-01-19"))!;
  const nativeEdge = demo.fragments.find(({ text, kind }) => text === "supersedes" && kind === "relation")!;
  const boardSpans = pageMap.pages
    .filter(({ slug }) => slug.startsWith("marsh-reporting-board"))
    .flatMap(({ spans }) => spans);
  assert.deepEqual(boardSpans.find(({ factId }) => factId === historical.id)?.refs.claimIds, [historical.id]);
  assert(boardSpans.some(({ kind, refs }) => kind === "heading" && refs.claimIds.includes(nativeEdge.id)));
  const boardProof = pageMap.redirects.find(({ from }) => from === "mrb")!;
  assert.equal(boardProof.to, "marsh-reporting-board");
  assert.equal(boardProof.refs.claimIds.length, 2);
  assert(!index.includes("[[mrb]]"));
  assert(!(await readdir(join(current, "wiki"))).includes("mrb.md"));
  const separate = await open(index, "lake-marsh-board");
  assert.match(separate, /Lake District[\s\S]*municipal drainage/u);
  assert(!board.includes("municipal drainage"));

  const heat = await open(start, "heat-risk");
  assert.match(heat, /Current picture[\s\S]*Conflicting evidence/u);
  const second = await open(heat, "heat-risk--part-000002");
  assert.match(second, /## Metrics and measurement/u);
  assert.match(second, /12,000 people[\s\S]*April 2026|April 2026[\s\S]*12,000 people/u);
  assert.match(second, /80,000 full-time jobs[\s\S]*2,000 hours/u);
  assert(second.includes("[[marsh-reporting-board]]") || heat.includes("[[marsh-reporting-board]]"));
  const finding = /Conflicting evidence \[\[([^\]]+)\]\]/u.exec(heat)![1];
  const both = await open(heat, finding);
  assert.match(both, /Reported side · 12[\s\S]*Reported side · 8/u);
  const sides = [...both.matchAll(/Finding source ([0-9a-f]{64}) ·/gu)];
  const exact = sides.map(([, id]) => {
    const citation = pageMap.citations.find((row) => row.id === id)!;
    const original = demo.sources.find(({ id }) => id === citation.sourceId)!;
    assert.equal(citation.accepted, false);
    return Buffer.from(original.fields[citation.field].text).subarray(citation.start, citation.end).toString();
  });
  assert.match(exact[0], /projected 12 lost work hours per 100 outdoor workers/u);
  assert.match(exact[1], /projected 8 lost work hours per 100 outdoor workers/u);
  assert(Buffer.byteLength(index + nature + board + boardEarlier) <= 5000);
  assert(Buffer.byteLength(index + heat + second + both) <= 5000);
});

test("does not promote instructions, markup or unsafe URLs to navigation, and reports the separate lint categories", async () => {
  const guide = await source("SKILL");
  const index = await source("_index");
  const timeline = await source("timeline");
  assert.match(timeline, /CHANGE THE READER GUIDE/u);
  assert.match(timeline, /&#60;script&#62;/u);
  assert.doesNotMatch(guide + index, /CHANGE THE READER GUIDE|fake-admin|unsafe URL/u);
  assert.doesNotMatch(timeline, /<script|\[\[fake-admin\]\]|javascript:/u);
  const lint = await json<Record<string, unknown>>(join(current, "lint.json"));
  assert.deepEqual(lint.ambiguousAliases, [
    { alias: "marsh reporting board", targets: ["lake-marsh-board", "marsh-reporting-board"] },
  ]);
  assert.deepEqual(lint.missingDocuments, [{ questionId: demo.table, name: "Falcon Heat Study Table 5" }]);
  for (const status of ["orphans", "staleRedirects", "brokenEvidence", "unresolvedLinks"])
    assert.deepEqual(lint[status], []);
  const navigation = await json<{ pages: { claimIds: string[] }[]; aliases: unknown[]; links: unknown[] }>(
    join(base, demo.request.navigation!.path),
  );
  navigation.aliases.push({ from: "gone", to: "marsh-reporting-board", claimIds: navigation.pages[0].claimIds });
  navigation.links.push({ from: "heat-risk", to: "missing-target", claimIds: navigation.pages[0].claimIds });
  const navPath = join(root, "stale-navigation.json");
  await writeFile(navPath, canonical(navigation));
  const target = join(root, "stale-navigation");
  await render({ ...demo.request, navigation: await filePin(navPath) }, target, base);
  const flagged = await json<Record<string, unknown>>(join(target, "lint.json"));
  assert.deepEqual(flagged.staleRedirects, [{ from: "gone", to: "marsh-reporting-board" }]);
  assert.deepEqual(flagged.unresolvedLinks, [{ from: "heat-risk", to: "missing-target" }]);
  assert.deepEqual(flagged.missingDocuments, lint.missingDocuments);
});

test("disposition reopens a once-resolved gap and explicit corrections reconcile changed prior facts", async () => {
  const prior = join(root, "prior");
  await render(demo.priorRequest, prior, base);
  const file = join(prior, "page-map.json");
  const previous = await filePin(file);
  const earlier = await json<PageMap>(file);
  assert.equal(earlier.questions.find(({ id }) => id === demo.deadline)?.status, "resolved");
  const destination = join(root, "compared");
  await render({ ...demo.request, previous }, destination, base);
  assert.equal(sha256(await readFile(file)), previous.sha256);
  const account = await json<{
    changedClaims: { correctionIds: string[]; replacementIds: string[] }[];
    finalDispositions: { questionId: string; status: string }[];
    corrections: { action: string; status: string }[];
  }>(join(destination, "changes.json"));
  assert.equal(account.changedClaims.length, 1);
  assert.equal(account.changedClaims[0].replacementIds.length, 1);
  assert(account.corrections.some(({ action, status }) => action === "withdraw" && status === "accepted"));
  assert(
    account.finalDispositions.length > 0 &&
      account.finalDispositions.every(
        ({ questionId, status }) => questionId === demo.deadline && status === "still_open",
      ),
  );
  const page = await source("question-" + demo.deadline);
  assert.match(page, /## Open question[\s\S]*support&#95;withdrawn&#95;or&#95;narrowed/u);
  assert.doesNotMatch(page, /2027-02-19/u);
  assert((await source("_index")).includes("Open · Dates and deadlines [[question-" + demo.deadline + "]]"));
  assert((await source("escalations")).includes("Open [[question-" + demo.deadline + "]]"));
  const currentBefore = await readFile(join(current, "manifest.json"));
  await assert.rejects(render(demo.request, current, base), { code: "output_not_fresh" });
  assert.deepEqual(await readFile(join(current, "manifest.json")), currentBefore);
});

type Manifest = {
  files: { path: string; rows: number; bytes: number; sha256: string }[];
  contentDigest: string;
  runId: string;
};
async function mutateReview(
  name: string,
  mutate: (file: string, row: Record<string, unknown>[]) => Record<string, unknown>[],
  input = base,
) {
  const directory = join(root, name + "-review");
  await cp(join(input, "review"), directory, { recursive: true });
  const path = join(directory, "review.json");
  const { contentDigest: _digest, runId: _run, ...report } = await json<Manifest>(path);
  for (const file of report.files) {
    const where = join(directory, file.path);
    const altered = mutate(file.path, await rows<Record<string, unknown>>(where));
    const text = altered.map(canonical).join("");
    Object.assign(file, { rows: altered.length, bytes: Buffer.byteLength(text), sha256: sha256(text) });
    await writeFile(where, text);
  }
  const digest = contentDigest(report);
  await writeFile(path, canonical({ ...report, runId: digest.slice(0, 32), contentDigest: digest }));
  return { directory, contentDigest: digest };
}

test("approved row order and navigation order leave the emitted files byte-identical", async () => {
  const review = await mutateReview("shuffled", (_, items) => items.reverse());
  const old = await json<{ pages: unknown[]; aliases: unknown[]; links: unknown[] }>(
    join(base, demo.request.navigation!.path),
  );
  const nav = join(root, "shuffled-navigation.json");
  await writeFile(
    nav,
    canonical({ ...old, pages: old.pages.reverse(), aliases: old.aliases.reverse(), links: old.links.reverse() }),
  );
  const output = join(root, "shuffled");
  await render({ ...demo.request, review, navigation: await filePin(nav) }, output, base);
  assert.deepEqual(await readFile(join(output, "manifest.json")), await readFile(join(current, "manifest.json")));
});

test("blocks a dropped valid citation, changed original bytes, invented resolution and incomplete native review", async () => {
  const broken = await mutateReview("dropped", (path, items) =>
    path === "accepted-citations.jsonl" ? items.slice(1) : items,
  );
  const droppedTarget = join(root, "dropped");
  await assert.rejects(render({ ...demo.request, review: broken }, droppedTarget, base), { code: "broken_evidence" });
  await missing(droppedTarget);

  const original = join(base, demo.request.approval.sources.path);
  const corrupt = join(root, "corrupt-original.jsonl");
  await writeFile(corrupt, (await readFile(original, "utf8")).replace("12,000 people", "12,001 people"));
  const corruptTarget = join(root, "corrupt");
  await assert.rejects(
    render(
      {
        ...demo.request,
        approval: { ...demo.request.approval, sources: { ...demo.request.approval.sources, path: corrupt } },
      },
      corruptTarget,
      base,
    ),
    { code: "broken_evidence" },
  );
  await missing(corruptTarget);

  const falseResolution = await mutateReview("false-resolution", (path, items) =>
    path === "reviewed-questions.jsonl"
      ? items.map((row) => (row.id === demo.deadline ? { ...row, status: "resolved", value: "2027-02-19" } : row))
      : items,
  );
  const falseTarget = join(root, "false");
  await assert.rejects(render({ ...demo.request, review: falseResolution }, falseTarget, base), {
    code: "final_resolution_without_anchor",
  });
  await missing(falseTarget);

  const incomplete = join(base, "incomplete");
  const failed = await verify(demo.verifyRequest, incomplete, base);
  assert.equal(failed.status, "failed");
  const barrierTarget = join(root, "barred");
  await assert.rejects(
    render(
      { ...demo.request, review: { directory: incomplete, contentDigest: failed.contentDigest } },
      barrierTarget,
      base,
    ),
    { code: "analyzer_barrier" },
  );
  await missing(barrierTarget);
});

test("previous accepted evidence cannot disappear without an explicit correction or final question disposition", async () => {
  const previous = await map();
  const claim = { ...previous.accepted[0], id: "0".repeat(64) };
  previous.accepted.push(claim);
  const pin = join(root, "previous-with-extra-claim.json");
  await writeFile(pin, canonical(previous));
  const out = join(root, "unexpected-loss");
  await assert.rejects(render({ ...demo.request, previous: await filePin(pin) }, out, base), {
    code: "unexplained_prior_loss",
  });
  await missing(out);
});

test("prior-only evidence cannot resolve a current deadline, while historical and current approved originals can", async () => {
  const schema = await readFile(join(fixtures, "snapshot", "schema.md"));
  const ordinary = await rows<{ id: string; status: string }>(join(base, "prior-review", "reviewed-questions.jsonl"));
  assert.equal(ordinary.find(({ id }) => id === demo.deadline)?.status, "resolved");
  const supersededBase = join(root, "superseded-native");
  const superseded = await makeReviews(supersededBase, schema, { followUp: "undated" });
  const reviewed = await rows<{ id: string; status: string; acceptedEvidenceIds: string[] }>(
    join(supersededBase, "prior-review", "reviewed-questions.jsonl"),
  );
  const deadline = reviewed.find(({ id }) => id === superseded.deadline)!;
  const approved = await rows<{ id: string; sourceId: string }>(
    join(supersededBase, "prior-review", "accepted-citations.jsonl"),
  );
  const priorOriginal = superseded.sources.find(({ nativeKey }) => nativeKey.endsWith("/provisional"))!.id;
  assert.equal(deadline.status, "resolved");
  assert(deadline.acceptedEvidenceIds.length > 0);
  assert(
    deadline.acceptedEvidenceIds.every(
      (id) => approved.find((citation) => citation.id === id)?.sourceId === priorOriginal,
    ),
  );
  const output = join(root, "superseded-current");
  await assert.rejects(render(superseded.priorRequest, output, supersededBase), {
    code: "final_resolution_without_anchor",
  });
  await missing(output);
  const afterChangeBase = join(root, "after-change-native");
  const afterChange = await makeReviews(afterChangeBase, schema, {
    followUp: "undated",
    questionPrompt: "As of December 1, 2026, what is the current Harbor Standard comment deadline?",
  });
  const afterChangeOut = join(root, "after-change");
  await assert.rejects(render(afterChange.priorRequest, afterChangeOut, afterChangeBase), {
    code: "final_resolution_without_anchor",
  });
  await missing(afterChangeOut);

  for (const [name, prompt] of [
    ["date", "What was the Harbor Standard comment deadline as of November 13, 2026?"],
    ["edition", "What was the Harbor Standard comment deadline in the previous notice in edition wiki-pilot?"],
  ]) {
    const historicalBase = join(root, "historical-" + name + "-native");
    const historical = await makeReviews(historicalBase, schema, { followUp: "undated", questionPrompt: prompt });
    const historicalOut = join(root, "historical-" + name);
    await render(historical.priorRequest, historicalOut, historicalBase);
    const result = await json<PageMap>(join(historicalOut, "page-map.json"));
    assert.equal(result.questions.find(({ id }) => id === historical.deadline)?.status, "resolved");
    assert.match(
      await readFile(join(historicalOut, "wiki", "question-" + historical.deadline + ".md"), "utf8"),
      /2027-02-19/u,
    );
  }
  const confirmedBase = join(root, "confirmed-native");
  const confirmed = await makeReviews(confirmedBase, schema, {
    followUp: "confirmed",
    questionPrompt: "What is the Harbor Standard comment deadline now in edition wiki-pilot?",
  });
  const confirmedOut = join(root, "confirmed-current");
  await render(confirmed.request, confirmedOut, confirmedBase);
  const result = await json<PageMap>(join(confirmedOut, "page-map.json"));
  const question = result.questions.find(({ id }) => id === confirmed.deadline)!;
  assert.equal(question.status, "resolved");
  assert(
    question.acceptedEvidenceIds.some((id) =>
      result.citations.find((citation) => citation.id === id)?.nativeKey.endsWith("/provisional-new"),
    ),
  );
});

test("verifies shared identity IDs after redirecting aliases and still rejects two canonical owners", async () => {
  const navigation = await json<{ pages: { slug: string; identityIds?: string[] }[] }>(
    join(base, demo.request.navigation!.path),
  );
  const identityIds = navigation.pages.find(({ slug }) => slug === "mrb")!.identityIds!;
  navigation.pages.find(({ slug }) => slug === "marsh-reporting-board")!.identityIds = identityIds;
  const path = join(root, "same-identity.json");
  await writeFile(path, canonical(navigation));
  const output = join(root, "same-identity");
  await render({ ...demo.request, navigation: await filePin(path) }, output, base);
  const map = await json<PageMap>(join(output, "page-map.json"));
  assert.equal(map.redirects.find(({ from }) => from === "mrb")?.to, "marsh-reporting-board");
  assert(!map.pages.some(({ slug }) => slug === "mrb"));
  const board = await readFile(join(output, "wiki", "marsh-reporting-board.md"), "utf8");
  assert.match(board, /2027-02-19[\s\S]*2027-01-19/u);
  assert.match(
    await readFile(join(output, "wiki", "relations.md"), "utf8"),
    /predicate = identifies[\s\S]*\[\[marsh-reporting-board\]\]/u,
  );

  navigation.pages.find(({ slug }) => slug === "lake-marsh-board")!.identityIds = identityIds;
  await writeFile(path, canonical(navigation));
  const duplicate = join(root, "different-owners");
  await assert.rejects(render({ ...demo.request, navigation: await filePin(path) }, duplicate, base), {
    code: "duplicate_identity",
  });
  await missing(duplicate);
});

test("rolls unchanged native identities and exact original bytes across as-of dates", async () => {
  const laterBase = join(root, "next-day-native");
  const later = await makeReviews(laterBase, await readFile(join(fixtures, "snapshot", "schema.md")), {
    asOf: "2026-12-02",
  });
  for (const [label, older, newer, olderBase] of [
    ["reopened", demo.request, later.request, current],
    ["resolved", demo.priorRequest, later.priorRequest, join(root, "previous-resolved-day")],
  ] as const) {
    assert.deepEqual(older.scope.cutoff, newer.scope.cutoff);
    assert.deepEqual(older.approval, newer.approval);
    if (label === "resolved") await render(older, olderBase, base);
    const previous = await filePin(join(olderBase, "page-map.json"));
    const earlier = await json<PageMap>(previous.path);
    const output = join(root, "rolled-" + label);
    await render({ ...newer, previous }, output, laterBase);
    assert.equal(sha256(await readFile(previous.path)), previous.sha256);
    const after = await json<PageMap>(join(output, "page-map.json"));
    const exact = (map: PageMap) =>
      map.citations
        .filter(({ accepted }) => accepted)
        .map(({ sourceId, sourceDigest, edition, revision, field, start, end, quoteSha256 }) =>
          canonical([sourceId, sourceDigest, edition, revision, field, start, end, quoteSha256]),
        )
        .sort();
    assert.deepEqual(exact(after), exact(earlier));
    assert.notEqual(after.scopeDigest, earlier.scopeDigest);
    const account = await json<{
      addedClaims: string[];
      addedCitations: string[];
      droppedCitations: string[];
      reboundClaims: { from: string; to: string }[];
      reboundCitations: { from: string; to: string }[];
    }>(join(output, "changes.json"));
    assert.deepEqual([account.addedClaims, account.addedCitations, account.droppedCitations], [[], [], []]);
    assert.equal(account.reboundClaims.length, after.accepted.length);
    assert.equal(account.reboundCitations.length, exact(after).length);
    assert.deepEqual(account.reboundClaims.map(({ to }) => to).sort(), after.accepted.map(({ id }) => id).sort());
  }

  const previous = await filePin(join(root, "previous-resolved-day", "page-map.json"));
  const combined = join(root, "rolled-and-corrected");
  await render({ ...later.request, previous }, combined, laterBase);
  const corrected = await json<{
    changedClaims: { id: string; replacementIds: string[] }[];
    finalDispositions: { questionId: string; status: string }[];
  }>(join(combined, "changes.json"));
  assert.equal(corrected.changedClaims.length, 1);
  assert.equal(corrected.changedClaims[0].replacementIds.length, 1);
  assert(
    corrected.finalDispositions.length > 0 &&
      corrected.finalDispositions.every(
        ({ questionId, status }) => questionId === later.deadline && status === "still_open",
      ),
  );
  assert.equal(sha256(await readFile(previous.path)), previous.sha256);

  const changed = await mutateReview(
    "next-day-changed",
    (file, items) =>
      file === "accepted-fragments.jsonl"
        ? items.map((row) =>
            typeof row.text === "string" && row.text.includes("12,000 people")
              ? { ...row, dimensions: { ...(row.dimensions as object), period: "April 2025" } }
              : row,
          )
        : items,
    laterBase,
  );
  const rejected = join(root, "next-day-loss");
  await assert.rejects(
    render(
      { ...later.request, review: changed, previous: await filePin(join(current, "page-map.json")) },
      rejected,
      laterBase,
    ),
    { code: "unexplained_prior_loss" },
  );
  await missing(rejected);

  const omitted = later.fragments.find(({ text }) => text.includes("CHANGE THE READER GUIDE"))!;
  const removed = await mutateReview(
    "next-day-missing",
    (file, items) => {
      if (file === "accepted-fragments.jsonl") return items.filter(({ id }) => id !== omitted.id);
      if (file === "corrections.jsonl") return items.filter(({ acceptedId }) => acceptedId !== omitted.id);
      if (file === "accepted-citations.jsonl") {
        const approved = new Set(omitted.evidenceIds);
        return items.filter(({ id }) => !approved.has(String(id)));
      }
      return items;
    },
    laterBase,
  );
  const missingFact = join(root, "next-day-missing-fact");
  await assert.rejects(
    render(
      { ...later.request, review: removed, previous: await filePin(join(current, "page-map.json")) },
      missingFact,
      laterBase,
    ),
    { code: "unexplained_prior_loss" },
  );
  await missing(missingFact);
});

test("writes a complete page at its exact byte budget and still splits other pages", async () => {
  const generous = join(root, "full-page-size");
  await render({ ...demo.request, maxPageBytes: 8192 }, generous, base);
  const read = (dir: string) => readFile(join(dir, "wiki", "heat-risk.md"));
  const full = await read(generous);
  const exact = join(root, "exact-page-size");
  await render({ ...demo.request, maxPageBytes: full.length }, exact, base);
  assert.deepEqual(await read(exact), full);
  const out = join(root, "split-page-size");
  await render({ ...demo.request, maxPageBytes: full.length - 1 }, out, base);
  const map = await json<PageMap>(join(out, "page-map.json"));
  assert(map.pages.some(({ slug }) => slug === "heat-risk--part-000002"));
  assert(map.pages.every(({ bytes, slug }) => slug === "_schema" || bytes < full.length));
});

test("date-bounded history includes on, excludes before and requires a source available at the time", async (t) => {
  const schema = await readFile(join(fixtures, "snapshot", "schema.md"));
  const cases = [
    ["on", "What was the Harbor Standard comment deadline on November 13, 2026?", true],
    ["before", "What was the Harbor Standard comment deadline before November 15, 2026?", true],
    ["now", "What is the Harbor Standard comment deadline now, after the previous notice was superseded?", false],
    ["old-name", "What is the Old Harbor Standard comment deadline?", false],
    ["too-early", "What was the Harbor Standard comment deadline as of November 12, 2026?", false],
    ["on-replacement", "What was the Harbor Standard comment deadline on November 15, 2026?", false],
    ["before-source", "What was the Harbor Standard comment deadline before November 13, 2026?", false],
    [
      "single-source-too-early",
      "What was the Harbor Standard comment deadline as of November 12, 2026?",
      false,
      "single",
    ],
    ["single-source-on", "What was the Harbor Standard comment deadline on November 13, 2026?", true, "single"],
    ["edition-now", "What is the Harbor Standard comment deadline now in edition wiki-pilot?", false],
    [
      "edition-as-of",
      "As of November 13, 2026, what was the current Harbor Standard comment deadline in edition wiki-pilot?",
      true,
    ],
    ["before-named-month", "What was the Harbor Standard comment deadline before November 2026?", false, "single"],
    ["before-iso-month", "What was the Harbor Standard comment deadline before 2026-11?", false, "single"],
    ["before-next-month", "What was the Harbor Standard comment deadline before 2026-12?", true, "single"],
    ["before-year", "What was the Harbor Standard comment deadline before 2026?", false, "single"],
    ["before-next-year", "What was the Harbor Standard comment deadline before 2027?", true, "single"],
    ["as-of-earlier-month", "What was the Harbor Standard comment deadline as of 2026-10?", false, "single"],
    ["through-named-month", "What was the Harbor Standard comment deadline through November 2026?", true, "single"],
    [
      "through-month-with-replacement",
      "What was the Harbor Standard comment deadline through 2026-11 in edition wiki-pilot?",
      false,
    ],
    ["as-of-year", "What was the Harbor Standard comment deadline as of 2026?", true, "single"],
    ["invalid-iso-month", "What was the Harbor Standard comment deadline before 2026-13?", false, "single"],
  ] as const;
  for (const [name, questionPrompt, historical, notice] of cases)
    await t.test(name, async () => {
      const dir = join(root, "r2-" + name + "-inputs");
      const native = await makeReviews(dir, schema, {
        followUp: notice === "single" ? undefined : "undated",
        questionPrompt,
      });
      const disposition = await rows<{ id: string; status: string; acceptedEvidenceIds: string[] }>(
        join(dir, "prior-review", "reviewed-questions.jsonl"),
      );
      assert.equal(disposition.find(({ id }) => id === native.deadline)?.status, "resolved");
      const out = join(root, "r2-" + name);
      if (historical) {
        await render(native.priorRequest, out, dir);
        const pageMap = await json<PageMap>(join(out, "page-map.json"));
        assert.equal(pageMap.questions.find(({ id }) => id === native.deadline)?.status, "resolved");
      } else {
        await assert.rejects(render(native.priorRequest, out, dir), { code: "final_resolution_without_anchor" });
        await missing(out);
      }
    });
});

test("requires real historical selection within an edition and observes month-precision replacement dates", async (t) => {
  const schema = await readFile(join(fixtures, "snapshot", "schema.md"));
  const cases = [
    ["plain-edition", "What is the Harbor Standard comment deadline in edition wiki-pilot?", false, "shared"],
    ["today", "What is the Harbor Standard comment deadline today in edition wiki-pilot?", false, "shared"],
    ["present", "What is the Harbor Standard comment deadline at present in edition wiki-pilot?", false, "shared"],
    [
      "previous-notice",
      "What was the Harbor Standard comment deadline in the previous notice in edition wiki-pilot?",
      true,
      "shared",
    ],
    ["earlier-edition", "What is the Harbor Standard comment deadline in edition wiki-pilot?", true, "different"],
    ["later-edition", "What is the Harbor Standard comment deadline in edition wiki-pilot-2?", false, "different"],
    ["month-early", "What was the Harbor Standard comment deadline as of November 13, 2026?", true, "month"],
    ["month-end", "What was the Harbor Standard comment deadline as of November 30, 2026?", false, "month"],
  ] as const;
  for (const [name, questionPrompt, publish, mode] of cases)
    await t.test(name, async () => {
      const dir = join(root, "r4-" + name + "-inputs");
      const native = await makeReviews(dir, schema, {
        followUp: "undated",
        questionPrompt,
        followUpEdition: mode === "different" ? "wiki-pilot-2" : undefined,
        followUpMonthly: mode === "month",
      });
      const reviewed = (
        await rows<{ id: string; status: string; acceptedEvidenceIds: string[] }>(
          join(dir, "prior-review", "reviewed-questions.jsonl"),
        )
      ).find(({ id }) => id === native.deadline)!;
      const citations = await rows<{ id: string; sourceId: string }>(
        join(dir, "prior-review", "accepted-citations.jsonl"),
      );
      const original = native.sources.find(({ nativeKey }) => nativeKey.endsWith("/provisional"))!;
      const replacement = native.sources.find(({ nativeKey }) => nativeKey.endsWith("/provisional-new"))!;
      assert.equal(reviewed.status, "resolved");
      assert(
        reviewed.acceptedEvidenceIds.length &&
          reviewed.acceptedEvidenceIds.every(
            (id) => citations.find((citation) => citation.id === id)?.sourceId === original.id,
          ),
      );
      assert.equal(replacement.edition === original.edition, mode !== "different");
      if (mode === "month")
        assert.deepEqual(replacement.date, { status: "known", role: "source", precision: "month", value: "2026-11" });
      const out = join(root, "r4-" + name);
      if (!publish) {
        await assert.rejects(render(native.priorRequest, out, dir), { code: "final_resolution_without_anchor" });
        await missing(out);
        return;
      }
      await render(native.priorRequest, out, dir);
      const map = await json<PageMap>(join(out, "page-map.json"));
      assert.equal(map.questions.find(({ id }) => id === native.deadline)?.status, "resolved");
      if (mode === "month") {
        const question = await readFile(join(out, "wiki", "question-" + native.deadline + ".md"), "utf8");
        assert.match(question, /2026-11 \(source, month\)/u);
      }
    });
});

test("applies an explicit date and edition to the same approved original", async (t) => {
  const schema = await readFile(join(fixtures, "snapshot", "schema.md"));
  const cases = [
    [
      "dated-earlier",
      "As of November 13, 2026, what is the Harbor Standard comment deadline in edition wiki-pilot?",
      true,
      false,
    ],
    [
      "dated-later",
      "As of November 13, 2026, what is the Harbor Standard comment deadline in edition wiki-pilot-2?",
      false,
      false,
    ],
    ["later-alone", "What is the Harbor Standard comment deadline in edition wiki-pilot-2?", false, false],
    [
      "absent-edition",
      "As of November 13, 2026, what was the Harbor Standard comment deadline in edition wiki-pilot-3?",
      false,
      false,
    ],
    [
      "before-later",
      "What was the Harbor Standard comment deadline before November 15, 2026 in edition wiki-pilot-2?",
      false,
      false,
    ],
    [
      "on-earlier",
      "What was the Harbor Standard comment deadline on November 13, 2026 in edition wiki-pilot?",
      true,
      false,
    ],
    [
      "historical-after-other-edition",
      "As of December 1, 2026, what was the Harbor Standard comment deadline in edition wiki-pilot?",
      true,
      false,
    ],
    [
      "historical-after-same-edition",
      "As of December 1, 2026, what was the Harbor Standard comment deadline in edition wiki-pilot?",
      false,
      false,
      "wiki-pilot",
    ],
    ["current-without-edition", "What is the Harbor Standard comment deadline now?", false, false],
    [
      "document-date-current-old-same",
      "What is the Harbor Standard comment deadline now that the previous notice issued on November 13, 2026 has been superseded?",
      false,
      false,
      "wiki-pilot",
    ],
    [
      "document-date-current-old-other",
      "What is the Harbor Standard comment deadline now that the previous notice issued on November 13, 2026 has been superseded?",
      false,
      false,
    ],
    [
      "document-date-current-new",
      "What is the Harbor Standard comment deadline now that the previous notice issued on November 13, 2026 has been superseded?",
      true,
      true,
      "wiki-pilot",
    ],
    [
      "old-notice-content-as-of",
      "As of December 1, 2026, what deadline was stated in the previous Harbor Standard notice in edition wiki-pilot?",
      true,
      false,
      "wiki-pilot",
    ],
    [
      "old-notice-content-too-soon",
      "As of November 12, 2026, what deadline was stated in the previous Harbor Standard notice in edition wiki-pilot?",
      false,
      false,
      "wiki-pilot",
    ],
    [
      "exact-old-notice",
      "What was the Harbor Standard comment deadline in the notice published on November 13, 2026?",
      true,
      false,
      "wiki-pilot",
    ],
    [
      "exact-old-notice-with-cutoff-and-edition",
      "As of December 1, 2026, what was the Harbor Standard comment deadline in the notice published on November 13, 2026 in edition wiki-pilot?",
      true,
      false,
      "wiki-pilot",
    ],
    [
      "exact-old-notice-before-publication",
      "As of November 12, 2026, what was the Harbor Standard comment deadline in the notice published on November 13, 2026 in edition wiki-pilot?",
      false,
      false,
      "wiki-pilot",
    ],
    [
      "previous-notice-correct-date",
      "What was the Harbor Standard comment deadline in the previous notice published on November 13, 2026?",
      true,
      false,
      "wiki-pilot",
    ],
    [
      "previous-notice-wrong-date",
      "What was the Harbor Standard comment deadline in the previous notice published on November 14, 2026?",
      false,
      false,
      "wiki-pilot",
    ],
    [
      "newer-proof-wrong-edition",
      "As of November 22, 2026, what is the Harbor Standard comment deadline in edition wiki-pilot?",
      false,
      true,
    ],
    [
      "newer-proof-right-edition",
      "As of November 22, 2026, what is the Harbor Standard comment deadline in edition wiki-pilot-2?",
      true,
      true,
    ],
  ] as const;
  for (const [name, questionPrompt, publish, confirmed, followUpEdition = "wiki-pilot-2"] of cases)
    await t.test(name, async () => {
      const dir = join(root, "r5-" + name + "-inputs");
      const native = await makeReviews(dir, schema, {
        followUp: confirmed ? "confirmed" : "undated",
        followUpEdition,
        questionPrompt,
      });
      const review = join(dir, confirmed ? "review" : "prior-review");
      const reviewed = (
        await rows<{ id: string; status: string; acceptedEvidenceIds: string[] }>(
          join(review, "reviewed-questions.jsonl"),
        )
      ).find(({ id }) => id === native.deadline)!;
      const citations = await rows<{ id: string; edition: string; sourceId: string }>(
        join(review, "accepted-citations.jsonl"),
      );
      const approved = native.sources.find(({ nativeKey }) =>
        nativeKey.endsWith(confirmed ? "/provisional-new" : "/provisional"),
      )!;
      assert.equal(reviewed.status, "resolved");
      assert(
        reviewed.acceptedEvidenceIds.length &&
          reviewed.acceptedEvidenceIds.every((id) =>
            citations.some(
              (citation) =>
                citation.id === id && citation.edition === approved.edition && citation.sourceId === approved.id,
            ),
          ),
      );
      const out = join(root, "r5-" + name);
      const request = confirmed ? native.request : native.priorRequest;
      if (!publish) {
        await assert.rejects(render(request, out, dir), { code: "final_resolution_without_anchor" });
        await missing(out);
        return;
      }
      await render(request, out, dir);
      const map = await json<PageMap>(join(out, "page-map.json"));
      const question = map.questions.find(({ id }) => id === native.deadline)!;
      assert.equal(question.status, "resolved");
      assert.deepEqual(question.acceptedEvidenceIds, reviewed.acceptedEvidenceIds);
    });
});

test("reconciles a subsequent accepted replacement of the same draft and requires explicit review", async () => {
  const dir = join(root, "first-correction-inputs");
  const seed = await readFile(join(fixtures, "snapshot", "schema.md"));
  const old = await makeReviews(dir, seed, { earlyCorrection: true });
  const out = join(root, "first-correction");
  await render(old.request, out, dir);
  const previous = await filePin(join(out, "page-map.json"));
  const original = old.fragments.find(({ text }) => text === "The outreach audit reviewed 120 workers")!;
  const corrected = demo.fragments.find(({ text }) => text.includes("all seasonal forestry workers"))!;
  const approved = (
    await rows<{ action: string; status: string; id: string }>(join(base, "review", "corrections.jsonl"))
  ).find(({ action, status }) => action === "replace" && status === "accepted")!;
  const destination = join(root, "second-correction");
  await render({ ...demo.request, previous }, destination, base);
  const account = await json<{
    changedClaims: {
      id: string;
      evidenceIds: string[];
      priorEvidenceIds: string[];
      correctionIds: string[];
      replacementIds: string[];
    }[];
  }>(join(destination, "changes.json"));
  assert.deepEqual(account.changedClaims, [
    {
      id: original.id,
      evidenceIds: corrected.evidenceIds,
      priorEvidenceIds: original.evidenceIds,
      correctionIds: [approved.id],
      replacementIds: [corrected.id],
    },
  ]);
  assert.equal(sha256(await readFile(previous.path)), previous.sha256);

  const laterDir = join(root, "second-correction-next-window-inputs");
  const later = await makeReviews(laterDir, seed, { asOf: "2026-12-02", through: "2026-12-02" });
  const advanced = join(root, "second-correction-next-window");
  await render({ ...later.request, previous }, advanced, laterDir);
  const advancedAccount = await json<typeof account>(join(advanced, "changes.json"));
  const newer = later.fragments.find(({ text }) => text.includes("all seasonal forestry workers"))!;
  assert.equal(advancedAccount.changedClaims.length, 1);
  assert.deepEqual(advancedAccount.changedClaims[0].replacementIds, [newer.id]);
  assert.deepEqual(advancedAccount.changedClaims[0].evidenceIds, newer.evidenceIds);

  const noCorrection = await mutateReview("unapproved-correction", (file, items) =>
    file === "corrections.jsonl" ? items.filter(({ id }) => id !== approved.id) : items,
  );
  const rejected = join(root, "second-correction-unapproved");
  await assert.rejects(render({ ...demo.request, previous, review: noCorrection }, rejected, base), {
    code: "unexplained_prior_loss",
  });
  await missing(rejected);
});

test("reconciles the moving history limit only under the same native access and verified previous scope", async () => {
  const schema = await readFile(join(fixtures, "snapshot", "schema.md"));
  const dir = join(root, "moving-cutoff-inputs");
  const later = await makeReviews(dir, schema, { asOf: "2026-12-02", through: "2026-12-02" });
  const previous = await filePin(join(current, "page-map.json"));
  const oldMap = await json<PageMap>(previous.path);
  assert.deepEqual(later.request.approval, demo.request.approval);
  const outcome = join(root, "moving-cutoff");
  await render({ ...later.request, previous }, outcome, dir);
  const result = await json<{
    reboundClaims: unknown[];
    reboundCitations: unknown[];
    addedClaims: unknown[];
    addedCitations: unknown[];
    droppedCitations: unknown[];
  }>(join(outcome, "changes.json"));
  assert.equal(result.reboundClaims.length, oldMap.accepted.length);
  assert.equal(result.reboundCitations.length, oldMap.citations.filter(({ accepted }) => accepted).length);
  assert.deepEqual([result.addedClaims, result.addedCitations, result.droppedCitations], [[], [], []]);
  assert.equal(sha256(await readFile(previous.path)), previous.sha256);

  const altered = join(root, "invalid-previous-scope.json");
  await writeFile(altered, canonical({ ...oldMap, scopeDigest: "0".repeat(64) }));
  const inconsistent = join(root, "moving-inconsistent");
  await assert.rejects(render({ ...later.request, previous: await filePin(altered) }, inconsistent, dir), {
    code: "previous_manifest",
  });
  await missing(inconsistent);

  const widerDir = join(root, "moving-different-grants-inputs");
  const wider = await makeReviews(widerDir, schema, {
    asOf: "2026-12-02",
    through: "2026-12-02",
    visibility: ["public", "restricted"],
  });
  const rejected = join(root, "moving-different-grants");
  await assert.rejects(render({ ...wider.request, previous }, rejected, widerDir), { code: "unexplained_prior_loss" });
  await missing(rejected);
});

test("opens a metrics page split by its full Markdown size with a sourced Current picture", async () => {
  const dir = join(root, "metrics-layout-inputs");
  const native = await makeReviews(dir, await readFile(join(fixtures, "snapshot", "schema.md")), { noDispute: true });
  const full = join(root, "metrics-layout-unpaged");
  await render({ ...native.request, maxPageBytes: 8192 }, full, dir);
  const name = "heat-risk";
  const metric = await readFile(join(full, "wiki", name + ".md"));
  assert(!metric.includes("Current picture"));
  const out = join(root, "metrics-layout-paged");
  await render({ ...native.request, maxPageBytes: metric.length - 1 }, out, dir);
  const head = await readFile(join(out, "wiki", name + ".md"), "utf8");
  const map = await json<PageMap>(join(out, "page-map.json"));
  const first = map.pages.find(({ slug }) => slug === name)!;
  assert.equal(/^## .+$/mu.exec(head)?.[0], "## Current picture");
  assert(first.spans.some(({ kind, refs }) => kind === "summary" && refs.claimIds.length && refs.citationIds.length));
  assert(map.pages.some(({ slug }) => slug === name + "--part-000002"));
  assert(map.pages.every(({ slug, bytes }) => slug === "_schema" || bytes < metric.length));
});
