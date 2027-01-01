import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve as absolute } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { canonical, contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Claim, Source } from "../../../contracts/v1/src/index.ts";
import { resolve } from "../src/index.ts";
import type { ResolveRequest } from "../src/index.ts";
import { loadInput } from "../src/input.ts";
import { identities } from "../src/links.ts";
import { bindSubject, scopeConditions } from "../src/lookup.ts";

const fixture = fileURLToPath(new URL("../fixtures", import.meta.url));
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const rows = async (path: string) =>
  (await readFile(path, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const writeRows = (path: string, entries: unknown[]) => writeFile(path, entries.map(canonical).join(""));
const requestOf = async (base: string): Promise<ResolveRequest> => json(join(base, "resolve.json"));
const mutable = async (t: TestContext) => {
  const base = await mkdtemp(join(tmpdir(), "resolve fixture "));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
};

async function scenario(t: TestContext) {
  const root = await mutable(t);
  const base = join(root, "input");
  await cp(fixture, base, { recursive: true });
  return { root, base, request: await requestOf(base), out: join(root, "out") };
}

async function pinAnchors(base: string, request: ResolveRequest, anchors: unknown) {
  const body = canonical(anchors);
  await writeFile(join(base, request.approval.anchors.path), body);
  request.approval.anchors.sha256 = sha256(body);
}

async function updateHandoff(
  base: string,
  request: ResolveRequest,
  edit: (manifest: any, path: string) => Promise<void>,
) {
  const directory = join(base, request.extract.directory);
  const path = join(directory, "manifest.json");
  const { runId, contentDigest: _, ...manifest } = await json(path);
  await edit(manifest, directory);
  for (const file of manifest.files) {
    const bytes = await readFile(join(directory, file.path));
    file.bytes = bytes.length;
    file.sha256 = sha256(bytes);
  }
  request.extract.contentDigest = contentDigest(manifest);
  await writeFile(path, canonical({ ...manifest, runId, contentDigest: request.extract.contentDigest }));
}

async function revisePrompt(
  base: string,
  request: ResolveRequest,
  term: string,
  prompt: string,
  change: { missing?: string; priorityReason?: string } = {},
) {
  let previousId = "";
  let nextId = "";
  await updateHandoff(base, request, async (_, directory) => {
    const path = join(directory, "open-questions.jsonl");
    const questions = await rows(path);
    const question = questions.find((item) => item.prompt.includes(term));
    assert(question);
    const q = question.extensions["org.ake.extract"];
    previousId = question.id;
    Object.assign(q, change);
    question.qualifiers = [q.missing];
    const key = ["question", q.sourceId, question.revision, q.missing, prompt, question.evidenceIds];
    if (q.targetClaimIds?.length) key.push(q.targetClaimIds);
    nextId = contentDigest(key);
    Object.assign(question, { id: nextId, nativeKey: nextId, prompt });
    const draft = join(directory, "draft", q.batchId + ".json");
    const batch = await json(draft);
    batch.openQuestions = batch.openQuestions.map((item: any) => (item.id === previousId ? question : item));
    await writeFile(draft, canonical(batch));
    await writeRows(path, questions);
  });
  const anchors = await json(join(base, request.approval.anchors.path));
  const plan = anchors.lookups.find((entry: any) => entry.questionId === previousId);
  if (plan) {
    plan.questionId = nextId;
    await pinAnchors(base, request, anchors);
  }
  return nextId;
}

test("offline fixture keeps every question and exact evidence, adds proposals and leaves history intact", async (t) => {
  const { base, request, out } = await scenario(t);
  const pinned = await readFile(join(base, request.extract.directory, "manifest.json"));
  const result = await resolve(request, out, base);
  assert.deepEqual(result.counts, { questions: 5, resolved: 2, still_open: 2, unresolvable_in_scope: 1 });
  const original = await rows(join(base, request.extract.directory, "open-questions.jsonl"));
  const resolutions = await rows(join(out, "resolutions.jsonl"));
  assert.deepEqual(resolutions.map((r) => r.id).sort(), original.map((q) => q.id).sort());

  const [approval, effective, port, bay, agenda] = resolutions;
  assert.equal(approval.reason, "completed_scoped_check");
  assert.deepEqual(approval.missingItem, { kind: "document", name: "Coast Standard final approval notice" });
  assert.equal(approval.trace.at(-1).field, "title");
  assert.equal(approval.trace.at(-1).status, "read");
  assert.equal(effective.reason, "draft_evidence");
  assert.equal(effective.answer.value, "2027-09-30");
  assert.deepEqual(effective.answer.asOf, {
    status: "known",
    role: "published",
    precision: "day",
    value: "2026-11-10",
  });
  assert(effective.trace.every(({ phase }: { phase: string }) => phase === "draft"));
  assert(
    effective.trace.some(
      (step: any) =>
        step.sourceId !== effective.sourceEvidence[0].sourceId && step.claimIds.includes(effective.answer.draftClaimId),
    ),
  );
  assert.equal(port.reason, "original_evidence");
  assert.equal(port.answer.value, "137 surveyed staff");
  assert.equal(port.answer.evidence[0].start, Buffer.byteLength("本期记录。\n  "));
  assert.equal(port.answer.evidence[0].quote, "The Port A exposure denominator was 137 surveyed staff.");
  assert.equal(port.trace[0].phase, "draft");
  assert(
    port.trace
      .slice(port.trace.findIndex((step: any) => step.phase === "original"))
      .every((step: any) => step.phase === "original"),
  );
  const portQuestion = original.find((q) => q.id === port.id);
  assert.deepEqual(
    port.targets,
    portQuestion.extensions["org.ake.extract"].targetClaimIds.map((id: string) => ({ kind: "claim", id })),
  );
  assert.equal(effective.targets[0].kind, "page");
  assert.equal(bay.reason, "disputed");
  assert.equal(agenda.reason, "unsupported_lookup");

  const patches = await rows(join(out, "draft-patches.jsonl"));
  assert.deepEqual(
    patches.map((proposal) => proposal.target.id).sort(),
    [port.targets[0].id, effective.targets[0].id].sort(),
  );
  assert(patches.every((patch) => patch.publication === "proposed" && patch.evidence.length));
  const sources = new Map<string, Source>(
    (await rows(join(base, request.approval.sources.path))).map((row) => [row.id, row]),
  );
  function verifySpans(spans: any[]) {
    for (const span of spans) {
      const source = sources.get(span.sourceId)!;
      assert.equal(source.digest, span.sourceDigest);
      assert.equal(source.revision, span.revision);
      assert.equal(
        Buffer.from(source.fields[span.field].text).subarray(span.start, span.end).toString("utf8"),
        span.quote,
      );
      assert.equal(span.locator.input.sha256, request.scope.inputRoot);
    }
  }
  for (const resolution of resolutions) verifySpans(resolution.sourceEvidence);
  for (const patch of patches) verifySpans(patch.evidence);

  const relations = await rows(join(out, "relations.jsonl"));
  assert.deepEqual(
    relations
      .filter((row) => row.predicate === "identifies")
      .map((row) => row.objectId)
      .sort(),
    ["fiber-board", "flood-bureau"],
  );
  const replacement = relations.find((row) => row.predicate === "supersedes");
  assert.equal(replacement.newer.recordId, replacement.subjectId);
  assert.equal(replacement.older.recordId, replacement.objectId);
  assert.equal(replacement.older.date.value, "2026-12-08");
  assert.equal(replacement.newer.date.value, "2026-12-18");
  assert.equal(replacement.older.recordedAsOf.value, "2026-09");
  assert.equal(replacement.newer.recordedAsOf.value, "2026-11");
  verifySpans([replacement.older.evidence, replacement.newer.evidence]);

  const conflicts = await rows(join(out, "conflicts.jsonl"));
  assert.equal(conflicts.length, 2);
  const resolutionConflict = conflicts.find((row) => row.kind === "resolution_disagreement");
  assert.deepEqual(
    resolutionConflict.sides.map((side: any) => side.value),
    ["140 survey respondents", "170 survey respondents"],
  );
  const metricConflict = conflicts.find((row) => row.kind === "draft_disagreement");
  assert.deepEqual(metricConflict.sides.map((side: any) => side.value).sort(), ["14", "18"]);
  assert.equal(metricConflict.basis.status, "measured");
  for (const conflict of conflicts) for (const side of conflict.sides) verifySpans(side.evidence);
  assert.deepEqual(await readFile(join(base, request.extract.directory, "manifest.json")), pinned);
});

test("question and spend limits keep the remainder visible and interrupt an unfinished lookup", async (t) => {
  const { root, request, base, out } = await scenario(t);
  request.limits.maxQuestions = 2;
  await resolve(request, out, base);
  const queue = await rows(join(out, "resolutions.jsonl"));
  const report = await json(join(out, "resolution-report.json"));
  assert.deepEqual(
    queue.map((q) => q.priority.category),
    ["regulatory_status", "effective_date", "exposure", "numerical_interpretation", "other"],
  );
  assert.equal(report.attempted, 2);
  assert.deepEqual(
    report.remaining,
    queue.slice(2).map((q) => q.id),
  );
  assert(
    queue.slice(2).every((q) => q.status === "still_open" && q.reason === "question_limit" && q.trace.length === 0),
  );
  assert.equal(report.spend.actual, queue.slice(0, 2).flatMap((q) => q.trace).length);

  request.limits = { maxQuestions: 5, maxSpend: 4 };
  const dateBudget = join(root, "date-budget");
  await resolve(request, dateBudget, base);
  const [approval, effectiveDate] = await rows(join(dateBudget, "resolutions.jsonl"));
  assert.equal(approval.reason, "completed_scoped_check");
  assert.equal(effectiveDate.reason, "draft_evidence");
  assert.equal(effectiveDate.answer.value, "2027-09-30");
  assert.equal((await json(join(dateBudget, "resolution-report.json"))).spend.actual, 4);

  request.limits = { maxQuestions: 5, maxSpend: 1 };
  const limited = join(root, "limited");
  await resolve(request, limited, base);
  const [interrupted, ...rest] = await rows(join(limited, "resolutions.jsonl"));
  assert.equal(interrupted.status, "still_open");
  assert.equal(interrupted.reason, "spend_limit");
  assert.equal(interrupted.trace.length, 1);
  assert(interrupted.attempted);
  assert(rest.every((q) => q.reason === "spend_limit" && !q.attempted));
  assert.deepEqual((await json(join(limited, "resolution-report.json"))).spend, {
    actual: 1,
    remaining: 0,
    unit: "lookup",
  });
});

test("an interrupted original read and partial document coverage keep the question open", async (t) => {
  const { base, request, out, root } = await scenario(t);
  await resolve(request, out, base, ({ text, field }) => (field === "title" ? text.slice(0, -1) : text));
  const [approval] = await rows(join(out, "resolutions.jsonl"));
  assert.equal(approval.status, "still_open");
  assert.equal(approval.reason, "original_incomplete");
  assert.equal(approval.trace.at(-1).status, "failed");
  assert.equal(approval.missingItem, undefined);

  const anchors = await json(join(base, request.approval.anchors.path));
  const plan = anchors.lookups.find((entry: any) => entry.questionId === approval.id);
  const [source] = plan.originals;
  source.fields = ["text"];
  await pinAnchors(base, request, anchors);
  const uncovered = join(root, "uncovered");
  await resolve(request, uncovered, base);
  const [after] = await rows(join(uncovered, "resolutions.jsonl"));
  assert.equal(after.reason, "no_supported_answer");
  assert.equal(after.status, "still_open");
});

test("document checks keep a present title open and reject an unrelated document plan", async (t) => {
  const { root, base, request } = await scenario(t);
  const initial = await json(join(base, request.approval.anchors.path));
  const approval = initial.lookups.find((entry: any) => entry.missing?.kind === "document");
  approval.missing.name = "Fiber Board summer registration form";
  await pinAnchors(base, request, initial);
  const mismatched = join(root, "mismatched");
  await resolve(request, mismatched, base);
  const wrong = (await rows(join(mismatched, "resolutions.jsonl"))).find((row) => row.id === approval.questionId);
  assert.equal(wrong.reason, "document_plan_mismatch");
  assert.equal(wrong.status, "still_open");
  assert.equal(wrong.missingItem, undefined);

  const id = await revisePrompt(base, request, "final approval notice", "Where is the draft for the Coast Standard?");
  const anchors = await json(join(base, request.approval.anchors.path));
  const plan = anchors.lookups.find((entry: any) => entry.questionId === id);
  for (const [label, title] of [
    ["exact", "Coast Standard draft"],
    ["variant", "Coast Standard — draft"],
  ]) {
    plan.missing.name = title;
    await pinAnchors(base, request, anchors);
    const out = join(root, label);
    await resolve(request, out, base);
    const present = (await rows(join(out, "resolutions.jsonl"))).find((row) => row.id === id);
    assert.equal(present.reason, "document_present_without_answer");
    assert.equal(present.status, "still_open");
  }
});

test("the ordinary word update leaves an organizer below exposure under a three-question cap", async (t) => {
  const { base, request, out } = await scenario(t);
  const id = await revisePrompt(
    base,
    request,
    "Who organized",
    "Who organized the Harbor opening described in the latest update?",
  );
  request.limits.maxQuestions = 3;
  await resolve(request, out, base);
  const queue = await rows(join(out, "resolutions.jsonl"));
  assert.equal(queue.length, 5);
  assert.deepEqual(
    queue.slice(0, 3).map((row) => row.priority.category),
    ["regulatory_status", "effective_date", "exposure"],
  );
  assert(queue[2].attempted);
  const organizer = queue.find((row) => row.id === id);
  assert.equal(organizer.priority.category, "other");
  assert.equal(organizer.reason, "question_limit");
});

test("ordinary signup status stays open under the two-question regulatory cap", async (t) => {
  const { base, request, out } = await scenario(t);
  const ordinary = await revisePrompt(
    base,
    request,
    "Who organized",
    "What is the Harbor Opening volunteer signup status?",
    { missing: "volunteer-signup-status", priorityReason: "Useful for the opening ceremony recap." },
  );
  request.limits.maxQuestions = 2;
  await resolve(request, out, base);
  const queue = await rows(join(out, "resolutions.jsonl"));
  const questions = await rows(join(base, request.extract.directory, "open-questions.jsonl"));
  assert.deepEqual(queue.map(({ id }) => id).sort(), questions.map(({ id }) => id).sort());
  assert.deepEqual(
    queue.filter((row) => row.attempted).map((row) => row.priority.category),
    ["regulatory_status", "effective_date"],
  );
  const signup = queue.find(({ id }) => id === ordinary);
  assert.equal(signup.priority.category, "other");
  assert.equal(signup.status, "still_open");
  assert.equal(signup.reason, "question_limit");
});

test("ordinary approval stays below regulatory approval and effective dates", async (t) => {
  const { root, base, request } = await scenario(t);
  const ordinary = await revisePrompt(
    base,
    request,
    "Who organized",
    "Was the standard room booking for the regulatory workshop approved?",
    { missing: "room-booking-approval", priorityReason: "Useful for event logistics." },
  );
  request.limits.maxQuestions = 2;
  const out = join(root, "ordinary");
  await resolve(request, out, base);
  const queue = await rows(join(out, "resolutions.jsonl"));
  const questions = await rows(join(base, request.extract.directory, "open-questions.jsonl"));
  assert.deepEqual(queue.map(({ id }) => id).sort(), questions.map(({ id }) => id).sort());
  assert.deepEqual(
    queue.filter((row) => row.attempted).map((row) => row.missing),
    ["approval", "effective-date"],
  );
  const booking = queue.find(({ id }) => id === ordinary);
  assert.equal(booking.priority.category, "other");
  assert.equal(booking.reason, "question_limit");

  const standard = await revisePrompt(base, request, "room booking", "Was the climate disclosure standard approved?", {
    missing: "approval",
    priorityReason: "Caption for the published record.",
  });
  const contextOut = join(root, "standard");
  await resolve(request, contextOut, base);
  const regulatory = (await rows(join(contextOut, "resolutions.jsonl"))).find(({ id }) => id === standard);
  assert.equal(regulatory.priority.category, "regulatory_status");

  const law = await revisePrompt(base, request, "climate disclosure standard approved", "Is the rule in force?", {
    missing: "legal-status",
    priorityReason: "Record the legal effect.",
  });
  const lawOut = join(root, "legal");
  await resolve(request, lawOut, base);
  const legal = (await rows(join(lawOut, "resolutions.jsonl"))).find(({ id }) => id === law);
  assert.equal(legal.priority.category, "regulatory_status");
});

test("a recap date stays below exposure while effective dates and real deadlines retain priority", async (t) => {
  const { root, base, request } = await scenario(t);
  const recap = await revisePrompt(
    base,
    request,
    "Who organized",
    "What was the date of the Harbor opening ceremony mentioned in the newsletter?",
    { missing: "event-date", priorityReason: "This is only a detail for the event recap." },
  );
  request.limits.maxQuestions = 3;
  const out = join(root, "recap");
  await resolve(request, out, base);
  const queue = await rows(join(out, "resolutions.jsonl"));
  assert.deepEqual(
    queue.slice(0, 3).map((row) => row.priority.category),
    ["regulatory_status", "effective_date", "exposure"],
  );
  assert(queue[2].attempted);
  assert.equal(queue.find((row) => row.id === recap).priority.category, "other");
  assert.equal(queue.find((row) => row.id === recap).reason, "question_limit");

  for (const [marker, key, prompt] of [
    ["opening ceremony", "proposed-effective-date", "When would the Coast Standard take effect under the proposal?"],
    ["take effect", "implementation-date", "When will implementation begin?"],
    ["implementation", "registration-deadline", "When does registration close?"],
  ]) {
    const id = await revisePrompt(base, request, marker, prompt, { missing: key });
    const result = join(root, key);
    await resolve(request, result, base);
    const disposition = (await rows(join(result, "resolutions.jsonl"))).find((row) => row.id === id);
    assert.equal(disposition.priority.category, "effective_date");
    assert(disposition.attempted);
  }
});

test("an explicitly dated target needs period evidence through the original path", async (t) => {
  const { base, request, out } = await scenario(t);
  const id = await revisePrompt(
    base,
    request,
    "Port A",
    "What exposure denominator was used for Port A in the 2026 program?",
  );
  await resolve(request, out, base);
  const disposition = (await rows(join(out, "resolutions.jsonl"))).find((row) => row.id === id);
  assert.equal(disposition.status, "still_open");
  assert(
    disposition.trace.some((step: any) => step.phase === "original" && step.field === "text" && step.status === "read"),
  );
  assert(!(await rows(join(out, "draft-patches.jsonl"))).some((row) => row.questionId === id));
});

test("the shared scope check requires the target period and measurement basis across draft and original evidence", () => {
  const scoped = scopeConditions([], ["Port A exposure for the 2026 program"], "denominator");
  const statement = "The Port A exposure denominator was 137 surveyed staff.";
  assert.equal(scoped.fits(statement, ["Port A 2025 program"]), false);
  assert.equal(scoped.fits(statement, []), false);
  assert.equal(scoped.fits(statement, ["Port A 2026 program"]), true);
  assert.equal(scoped.fits("Port A measured 14 hours lost in the 2026 program", []), false);

  const amount = {
    extensions: {
      "org.ake.extract": { kind: "metric", details: { metric: "rainfall", units: "mm", population: "coastal gauges" } },
    },
  } as unknown as Claim;
  const basis = scopeConditions([amount], ["The rainfall at coastal gauges was 4 mm."], "denominator");
  assert.equal(
    basis.fits("The rainfall denominator for coastal gauges was 12 observation days.", [
      "Rainfall was measured in inches.",
    ]),
    false,
  );
  assert.equal(basis.fits("The rainfall denominator for inland gauges was 12 observation days.", []), false);
  assert.equal(basis.fits("The rainfall denominator for coastal gauges was 12 observation days.", []), true);
});

test("a shared acronym needs positive evidence of the same institution for either lookup path", async () => {
  const input = await loadInput(await requestOf(fixture), fixture);
  const index = identities(input);
  const answer = "The FB exposure denominator was 137 surveyed staff.";
  const bound = bindSubject(index, "FB", ["The Fiber Board (FB) exposure figure."], "");
  assert(bound);
  assert.deepEqual(bound.labels(answer, ["Flood Bureau (FB) survey methods"]), []);
  assert.deepEqual(bound.labels(answer, []), []);
  assert.deepEqual(bound.labels(answer, ["Fiber Board (FB) survey methods"]), ["fb"]);
  assert.equal(bindSubject(index, "FB", ["The FB exposure figure."], ""), undefined);
});

test("a mixture of permitted and outside-cutoff originals cannot settle a question", async (t) => {
  const { base, request, out } = await scenario(t);
  const anchors = await json(join(base, request.approval.anchors.path));
  const plan = anchors.lookups.find((entry: any) => entry.subject === "Port A");
  const sources = await rows(join(base, request.approval.sources.path));
  const future = sources.find((source) => source.nativeKey.endsWith("/future-note"));
  assert(future);
  plan.originals.push({ sourceId: future.id, fields: ["text"] });
  await pinAnchors(base, request, anchors);
  const read: string[] = [];
  await resolve(request, out, base, ({ sourceId, text }) => {
    read.push(sourceId);
    return text;
  });
  const question = (await rows(join(out, "resolutions.jsonl"))).find((result) => result.id === plan.questionId);
  assert.equal(question.status, "still_open");
  assert.equal(question.reason, "original_incomplete");
  assert(question.trace.some((step: any) => step.sourceId === future.id && step.status === "not_permitted"));
  assert(!read.includes(future.id));
  assert(!(await rows(join(out, "draft-patches.jsonl"))).some((p) => p.questionId === question.id));
});

test("exact names and known profile aliases do not collapse a shared acronym", async (t) => {
  const { base, request, out } = await scenario(t);
  const anchors = await json(join(base, request.approval.anchors.path));
  anchors.entities.push({ id: "another-fiber-board", name: "Fibre Standard Commission", aliases: ["Fiber Board"] });
  await pinAnchors(base, request, anchors);
  await resolve(request, out, base);
  const links = await rows(join(out, "relations.jsonl"));
  const entities = links.filter((row) => row.predicate === "identifies");
  assert.deepEqual(
    entities.map((row) => row.objectId),
    ["flood-bureau"],
  );
});

test("rejects reviewed cycles and cross-KB edges before output", async (t) => {
  const { root, base, request, out } = await scenario(t);
  const anchors = await json(join(base, request.approval.anchors.path));
  const [group] = await rows(join(base, request.approval.groups!.path));
  const [older, newer] = group.recordIds;
  anchors.replacements = [{ kbId: "climate", newer: older, older: newer }];
  await pinAnchors(base, request, anchors);
  await assert.rejects(resolve(request, out, base), { code: "cyclic_replacement" });
  anchors.replacements = [{ kbId: "other-kb", newer, older }];
  await pinAnchors(base, request, anchors);
  await assert.rejects(resolve(request, out, base), { code: "cross_kb_replacement" });
  await assert.rejects(readFile(join(root, "out", "resolution-report.json")), { code: "ENOENT" });
});

test("CLI rejects a bad pin, stale output, and altered committed bytes", async (t) => {
  const { base, request, out } = await scenario(t);
  const file = join(base, "resolve.json");
  const run = () =>
    spawnSync(process.execPath, [cli, "resolve", "--request", file, "--out", out], { encoding: "utf8" });
  const original = request.extract.contentDigest;
  request.extract.contentDigest = "0".repeat(64);
  await writeFile(file, canonical(request));
  const result = run();
  assert.equal(result.status, 3);
  assert.equal(JSON.parse(result.stdout).code, "extract_manifest");
  request.extract.contentDigest = original;
  await writeFile(file, canonical(request));
  const questions = join(base, request.extract.directory, "open-questions.jsonl");
  const saved = await readFile(questions);
  await writeFile(questions, Buffer.concat([saved, Buffer.from("\n")]));
  assert.equal(JSON.parse(run().stdout).code, "extract_file_digest");
  await writeFile(questions, saved);
  assert.equal(run().status, 0);
  const stale = run();
  assert.equal(stale.status, 2);
  assert.equal(JSON.parse(stale.stdout).code, "output_not_fresh");
  request.version = 2 as 1;
  await assert.rejects(resolve(request, join(dirname(out), "version"), base), { code: "invalid_request" });
});

test("rejects duplicate, dropped and rekeyed question IDs even with a recomputed file pin", async (t) => {
  for (const kind of ["duplicate", "dropped", "rekeyed"]) {
    await t.test(kind, async (t) => {
      const { base, request, out } = await scenario(t);
      await updateHandoff(base, request, async (m, directory) => {
        const path = join(directory, "open-questions.jsonl");
        const questions = await rows(path);
        const q = questions[0];
        const draft = join(directory, "draft", q.extensions["org.ake.extract"].batchId + ".json");
        if (kind === "duplicate") questions.push(q);
        else if (kind === "dropped") {
          questions.shift();
          m.counts.openQuestions--;
        } else {
          const batch = await json(draft);
          const key = "a".repeat(64);
          batch.openQuestions.find((candidate: any) => candidate.id === q.id).nativeKey = key;
          batch.openQuestions.find((candidate: any) => candidate.id === q.id).id = key;
          q.nativeKey = key;
          q.id = key;
          await writeFile(draft, canonical(batch));
        }
        await writeRows(path, questions);
      });
      const codes = { duplicate: "duplicate_extract_id", dropped: "invalid_draft_rows", rekeyed: "question_identity" };
      assert(kind in codes);
      await assert.rejects(resolve(request, out, base), { code: codes[kind as keyof typeof codes] });
    });
  }
});

test("rejects an incomplete receipt even when the manifest reports success", async (t) => {
  const { base, request, out } = await scenario(t);
  await updateHandoff(base, request, async (_, directory) => {
    const path = join(directory, "read-receipts.jsonl");
    const receipts = await rows(path);
    receipts[0].covered = false;
    receipts[0].provider.stopReason = "max_tokens";
    await writeRows(path, receipts);
  });
  await assert.rejects(resolve(request, out, base), { code: "incomplete_extract_receipt" });
});

test("shuffled question, evidence, registry and lookup row order preserves analyzer outputs", async (t) => {
  const { root, base, request, out } = await scenario(t);
  await resolve(request, out, base);
  const anchors = await json(join(base, request.approval.anchors.path));
  anchors.entities.reverse();
  anchors.lookups.reverse();
  for (const lookup of anchors.lookups) lookup.originals.reverse();
  await pinAnchors(base, request, anchors);
  for (const label of ["sources", "records"] as const) {
    const path = join(base, request.approval[label].path);
    await writeRows(path, (await rows(path)).reverse());
    request.approval[label].sha256 = sha256(await readFile(path));
  }
  const approval = join(base, request.approval.reconciliation.path);
  const { contentDigest: _, ...reconcile } = await json(approval);
  reconcile.outputs["sources.jsonl"] = request.approval.sources.sha256;
  reconcile.outputs["records.jsonl"] = request.approval.records.sha256;
  const reconciliation = canonical({ ...reconcile, contentDigest: contentDigest(reconcile) });
  await writeFile(approval, reconciliation);
  request.approval.reconciliation.sha256 = sha256(reconciliation);
  await updateHandoff(base, request, async (m, directory) => {
    m.files.reverse();
    Object.assign(
      m.inputs,
      Object.fromEntries(
        ["sources", "records", "reconciliation"].map((key) => [key, request.approval[key as "sources"].sha256]),
      ),
    );
    for (const { path } of m.files) {
      const file = absolute(directory, path);
      if (path.startsWith("draft/")) {
        const draft = await json(file);
        for (const key of ["claims", "evidence", "openQuestions"]) draft[key].reverse();
        await writeFile(file, canonical(draft));
      } else await writeRows(file, (await rows(file)).reverse());
    }
  });
  const shuffled = join(root, "shuffled");
  await resolve(request, shuffled, base);
  for (const name of ["resolutions", "draft-patches", "conflicts", "relations"]) {
    assert.deepEqual(await readFile(join(out, name + ".jsonl")), await readFile(join(shuffled, name + ".jsonl")));
  }
  assert.deepEqual(
    (await json(join(out, "resolution-report.json"))).queue,
    (await json(join(shuffled, "resolution-report.json"))).queue,
  );
});
