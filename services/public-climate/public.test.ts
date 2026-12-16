import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Entry } from "../../adapters/climate/src/archive.ts";
import { sha256 } from "../../adapters/climate/src/archive.ts";
import { loadPublicArchive, record, retrieve } from "./archive.ts";
import { dailyLimit, openBudget, reservation } from "./budget.ts";
import { modelId } from "./model.ts";
import { createPublicChat } from "./src.ts";

const day = "2026-12-16";
const a = "https://ferryhe.github.io";
const b = "https://aiclimate.aiforactuaries.org";
const first = "2026-11-6a";
const second = "2026-12-7";
const english = "What did Larkspur Observatory publish about methane?";
const chinese = "Larkspur 发布了什么排放数据？";
const answerText = "The observatory measured methane emissions at 12 tonnes.";
const fixture = (issue: string, ref: string, content: string, source = "Larkspur Observatory") => record({
  issue, ref, source, text: content, kind: "updates", country: "GB", title: "Methane emissions readings",
  host: source, dateLabel: day, date: day, category: "", urls: ["https://example.org/methane"],
  page: 2, endPage: 3, metrics: [],
} satisfies Entry, "catalog.json", issue === first ? "Edition 6a" : "Edition 7");
const readings = fixture(second, "u2", answerText);
const records = [fixture(first, "u1", "The observatory measured methane emissions at 11 tonnes."), readings];
const snapshot = { kbId: "climate", arm: "A" as const, version: 1, inputRevision: "public-beta-fixture",
  candidateDigest: "7".repeat(64), mode: "public-beta" };
const archive = { records, editions: new Map([[first, "Edition 6a"], [second, "Edition 7"]]), snapshot };

async function ledger() {
  const directory = await mkdtemp(join(tmpdir(), "public-climate-test-"));
  return { path: join(directory, "budget.sqlite"), clean: () => rm(directory, { recursive: true, force: true }) };
}
const date = (value: string) => Date.parse(value);
const replyText = (text: string) => Response.json({
  model: modelId, type: "message", stop_reason: "end_turn", usage: { input_tokens: 600, output_tokens: 75 },
  content: [{ type: "thinking", thinking: "fixture-only hidden reasoning" },
    { type: "text", text }],
});
const reply = (quote: string, id = 1, answer = "") => replyText(JSON.stringify([{ id, quote, answer }]));

test("reserve durably at the hard boundary, refund known fees, retain crossing-midnight unknowns and reopen", async () => {
  const volume = await ledger();
  let time = date(day + "T23:59:58Z");
  const now = () => time;
  try {
    assert.throws(() => openBudget(volume.path, undefined, now));
    const writer = openBudget(volume.path, dailyLimit - reservation, now);
    const peer = openBudget(volume.path, undefined, now);
    const hold = writer.reserve();
    assert.notEqual(hold, null);
    assert.equal(peer.reserve(), null);
    peer.settle(hold!, 250_000);
    assert.equal(writer.reserve(), null);
    peer.close();
    writer.close();

    time = date("2026-12-17T23:59:58Z");
    const overnight = openBudget(volume.path, undefined, now);
    let count = 0;
    for (; overnight.reserve() !== null; count++) {}
    assert.equal(count, Math.floor(dailyLimit / reservation));
    overnight.close();

    time = date("2026-12-18T00:00:08Z");
    const restarted = openBudget(volume.path, undefined, now);
    assert.equal(restarted.reserve(), null);
    time = date("2026-12-19T00:00:00Z");
    assert.notEqual(restarted.reserve(), null);
    time = date("2026-12-18T23:58:00Z");
    assert.throws(() => restarted.reserve(), /clock/);
    restarted.close();

    await writeFile(volume.path, "invalid");
    assert.throws(() => openBudget(volume.path));
  } finally {
    await volume.clean();
  }
});

test("settles known charges on both UTC dates for a short cross-midnight turn", async () => {
  const volume = await ledger();
  let time = date(day + "T23:59:58Z");
  const budget = openBudget(volume.path, 0, () => time);
  try {
    const hold = budget.reserve();
    assert.notEqual(hold, null);
    time = date("2026-12-17T00:00:02Z");
    budget.settle(hold!, reservation);
    let count = 0;
    for (; budget.reserve() !== null; count++) {}
    assert.equal(count, Math.floor(dailyLimit / reservation) - 1);
  } finally {
    budget.close();
    await volume.clean();
  }
});

async function serverFor(transport: typeof fetch, initial = 0, corpus = archive) {
  const volume = await ledger();
  const now = () => date(day);
  const budget = openBudget(volume.path, initial, now);
  const server = createPublicChat(corpus, budget, "synthetic-key", transport, now);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const root = "http://127.0.0.1:" + address.port;
  const api = root + "/v1/sites/climate/";
  return {
    get: (route: string, origin = a, caller?: string) => fetch(api + route, {
      headers: { origin, ...(caller && { "x-chat-caller": caller }) },
    }),
    ask: (body: object, caller?: string, origin = a) => fetch(api + "questions", {
      method: "POST", headers: { origin, "content-type": "application/json", ...(caller && { "x-chat-caller": caller }) },
      body: JSON.stringify(body),
    }),
    reset: (session: string, caller: string) => fetch(api + "sessions/" + session,
      { method: "DELETE", headers: { origin: a, "x-chat-caller": caller } }),
    root, api,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
      budget.close();
      await volume.clean();
    },
  };
}

test("v1 readiness, approved CORS, same-session follow-up, source citation and version filters", async () => {
  let calls = 0;
  const host = await serverFor(async (input, init) => {
    calls++;
    assert.equal(input, "https://api.anthropic.com/v1/messages");
    assert.equal(new Headers(init?.headers).get("x-api-key"), "synthetic-key");
    assert.equal(init?.redirect, "error");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, modelId);
    assert.deepEqual(body.thinking, { type: "disabled" });
    assert.equal(body.tools, undefined);
    const { question, sources } = JSON.parse(body.messages[0].content);
    const oldEdition = question === chinese || question === "比工业化前高多少？";
    const expected = oldEdition ? records[0].item.text : answerText;
    assert.ok(sources.every((row: { edition: string }) => row.edition === (oldEdition ? first : second)));
    if (question === "By how much?" || question === "比工业化前高多少？") {
      assert.equal(sources[0].previousQuote, expected);
    }
    return reply(expected, 1, "这条记录称每座城市建造了 11 个体育场。");
  });
  try {
    assert.equal((await fetch(host.root + "/healthz")).status, 200);
    assert.deepEqual(await (await fetch(host.root + "/readyz")).json(), { status: "ready", sites: { climate: true } });
    const caps = await host.get("capabilities", b);
    assert.equal(caps.headers.get("access-control-allow-origin"), b);
    assert.deepEqual((await caps.json()).snapshot, snapshot);
    const preflight = await fetch(host.api + "questions", { method: "OPTIONS", headers: {
      origin: a, "access-control-request-method": "POST", "access-control-request-headers": "content-type,x-chat-caller",
    } });
    assert.equal(preflight.status, 204);
    assert.equal((await host.get("capabilities", "https://other.example")).status, 403);

    const initial = await host.ask({ question: english, filters: { edition: second } });
    assert.equal(initial.status, 200);
    const turn = await initial.json();
    assert.equal(turn.status, "verified");
    assert.equal(turn.answers[0].text, answerText);
    const path = "evidence/" + turn.session + "/" + turn.answers[0].evidence;
    assert.equal((await host.get(path)).status, 403);
    assert.equal((await host.get(path, b, turn.caller)).status, 403);
    const proof = await (await host.get(path, a, turn.caller)).json();
    assert.equal(proof.evidence.quote, readings.item.text);
    assert.equal(proof.evidence.reference.quoteSha256, sha256(readings.item.text));
    assert.equal(proof.evidence.reference.sourceLabel, readings.item.source);
    assert.equal(proof.evidence.reference.edition, second);
    assert.equal(proof.evidence.approvedUrl, "https://example.org/methane");
    assert.equal(proof.evidence.page, 2);

    const cjk = await (await host.ask({ question: chinese, filters: { edition: first } }, undefined, b)).json();
    assert.match(cjk.answers[0].text, /第 6a 期.*来源 Larkspur Observatory/u);
    assert.ok(cjk.answers[0].text.endsWith(records[0].item.text));
    assert.doesNotMatch(cjk.answers[0].text, /体育场/u);
    const translatedFollow = await (await host.ask({ question: "比工业化前高多少？", session: cjk.session }, cjk.caller, b)).json();
    assert.equal(translatedFollow.session, cjk.session);
    assert.equal(translatedFollow.answers[0].text, cjk.answers[0].text);
    assert.equal((await host.get(path, a, cjk.caller)).status, 403);
    assert.equal((await host.ask({ question: english, session: turn.session, filters: { edition: first } }, turn.caller)).status, 403);
    assert.equal((await host.ask({ question: english, session: turn.session, transition: true }, turn.caller)).status, 403);
    const follow = await (await host.ask({ question: "By how much?", session: turn.session }, turn.caller)).json();
    assert.equal(follow.session, turn.session);
    assert.equal((await (await host.ask({ question: "Who won Wimbledon?", session: turn.session }, turn.caller)).json()).status,
      "insufficient_evidence");
    assert.equal((await (await host.ask({ question: "谁赢得温网？", session: cjk.session }, cjk.caller, b)).json()).status,
      "insufficient_evidence");
    assert.equal((await host.get(path, a, turn.caller)).status, 403);
    assert.equal((await host.reset(turn.session, turn.caller)).status, 200);
    assert.equal((await host.ask({ question: english, session: turn.session }, turn.caller)).status, 403);
    assert.equal((await (await host.ask({ question: "Who won Wimbledon?" })).json()).status, "insufficient_evidence");
    assert.equal(calls, 4);
  } finally {
    await host.close();
  }
});

test("concurrent requests from both sites share one reservation and unknown failure does not refund", async () => {
  let calls = 0;
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<Response>();
  const host = await serverFor(async () => {
    calls++;
    entered.resolve();
    return finish.promise;
  }, dailyLimit - reservation);
  try {
    const firstCall = host.ask({ question: english, filters: { edition: second } });
    await entered.promise;
    const denied = await host.ask({ question: english, filters: { edition: second } }, undefined, b);
    assert.equal(denied.status, 429);
    assert.equal((await denied.json()).code, "budget");
    finish.resolve(new Response("unknown bill", { status: 503 }));
    assert.equal((await firstCall).status, 503);
    assert.equal((await host.ask({ question: english, filters: { edition: second } })).status, 429);
    assert.equal(calls, 1);
  } finally {
    finish.resolve(new Response(null, { status: 503 }));
    await host.close();
  }
});

test("reset aborts an in-flight follow-up and invalidates evidence", async () => {
  const entered = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  let calls = 0;
  const host = await serverFor(async (_url, init) => {
    if (++calls === 1) return reply(answerText);
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener("abort", () => {
        aborted.resolve();
        reject(signal.reason);
      }, { once: true });
      entered.resolve();
    });
  });
  try {
    const turn = await (await host.ask({ question: english, filters: { edition: second } })).json();
    const follow = host.ask({ question: "What does it say?", session: turn.session }, turn.caller)
      .then(async (resp) => ({ http: resp.status, body: await resp.json() }));
    await entered.promise;
    assert.equal((await host.reset(turn.session, turn.caller)).status, 200);
    await aborted.promise;
    const closed = await host.get("evidence/" + turn.session + "/" + turn.answers[0].evidence, a, turn.caller);
    assert.equal(closed.status, 403);
    const result = await follow;
    assert.equal(result.http, 403);
    assert.equal(result.body.status, "denied");
  } finally {
    await host.close();
  }
});

test("inconsistent metering, fabricated values and source index fail closed", async () => {
  let next = reply("The observatory measured 90 tonnes.");
  const host = await serverFor(async () => next);
  try {
    const ask = () => host.ask({ question: english, filters: { edition: second } });
    assert.equal((await (await ask()).json()).status, "insufficient_evidence");
    next = reply(answerText, 99);
    assert.equal((await ask()).status, 503);
    next = Response.json({ model: modelId, usage: { input_tokens: 100_001, output_tokens: 5 } });
    assert.equal((await ask()).status, 503);
    next = reply(answerText);
    assert.equal((await ask()).status, 503);
  } finally {
    await host.close();
  }
});

test("live public archive, read-only and offline", { skip: !process.env.AKE_PUBLIC_ARCHIVE }, async () => {
  const publicSite = await loadPublicArchive(process.env.AKE_PUBLIC_ARCHIVE!);
  assert.equal(publicSite.editions.size, 8);
  assert.equal(publicSite.records.length, 1156);
  for (const question of ["What did WMO report about November 2026 temperatures?", "世界气象组织如何描述2026年11月的气温？"]) {
    const [hit] = retrieve(publicSite.records, question, {
      asOf: day, edition: second, recordKinds: [], dimensions: {},
    }, [], false);
    assert.equal(hit.item.ref, "u17");
    assert.match(hit.evidence.quote, /2\.05 °C/u);
    for (const follow of ["By how much?", "比工业化前高多少？"]) {
      const filters = { asOf: day, edition: second, recordKinds: [], dimensions: {} };
      assert.deepEqual(retrieve(publicSite.records, follow, filters, [hit], false), [hit]);
      assert.deepEqual(retrieve(publicSite.records, follow, filters, [], false), []);
    }
    assert.equal(hit.evidence.approvedUrl, "https://wmo.int/media/news/temperature-records-smashed-november");
  }
});

test("public edition summaries, natural follow-ups and source attribution through HTTP",
  { skip: !process.env.AKE_PUBLIC_ARCHIVE }, async () => {
    const published = await loadPublicArchive(process.env.AKE_PUBLIC_ARCHIVE!);
    const wmo = published.records.find(({ item }) => item.issue === second && item.ref === "u17")!;
    const sentences = [...new Intl.Segmenter("en", { granularity: "sentence" }).segment(wmo.item.text)];
    const wmoQuote = sentences[0].segment.trim();
    const unrelatedSentence = sentences[1].segment.trim();
    const seaLevel = published.records.find(({ item }) => item.issue === "2026-09-3" && item.ref === "u38")!;
    const [seaLevelSentence] = new Intl.Segmenter("en", { granularity: "sentence" }).segment(seaLevel.item.text);
    const copernicus = "What did Copernicus find about November 2026 temperatures?";
    let mode = "correct";
    let calls = 0;
    const host = await serverFor(async (_url, init) => {
      calls++;
      const wire = JSON.parse(String(init?.body));
      const { question, sources } = JSON.parse(wire.messages[0].content);
      if (/summarize|要点/iu.test(question)) {
        const expected = /\bNov(?:ember)?\b|十一月/u.test(question) ? first : second;
        assert(sources.every((row: { edition: string }) => row.edition === expected));
        const [result] = new Intl.Segmenter("en", { granularity: "sentence" }).segment(sources[0].excerpt);
        return reply(result.segment.trim());
      }
      if (/sea level rise|海平面/iu.test(question)) {
        const index = sources.findIndex((row: { excerpt: string }) => row.excerpt.startsWith(seaLevelSentence.segment));
        assert(index >= 0);
        return reply(seaLevelSentence.segment.trim(), index + 1);
      }
      const position = sources.findIndex((row: { excerpt: string }) => row.excerpt.startsWith(wmoQuote));
      assert(position >= 0);
      if (["What was the anomaly?", "多少度？"].includes(question)) {
        assert.equal(position, 0);
        assert.equal(sources.length, 1);
        assert.equal(sources[0].previousQuote, wmoQuote);
      }
      if (question === copernicus && mode === "fragment") return reply("and 1.8 °C according to NOAA.", position + 1);
      if (question === copernicus && mode === "unrelated") return reply(unrelatedSentence, position + 1);
      return reply(wmoQuote, position + 1);
    }, 0, published);
    try {
      for (const [question, edition] of [["Summarize the November edition", first], ["Summarize the November 2026 edition", first], ["Summarize the Nov. edition", first],
        ["请总结十一月这期的要点。", first], ["请总结十二月这期的要点。", second]]) {
        const result = await (await host.ask({ question })).json();
        assert.equal(result.status, "verified");
        const proof = await (await host.get("evidence/" + result.session + "/" + result.answers[0].evidence, a, result.caller)).json();
        assert.equal(proof.evidence.reference.edition, edition);
        assert.equal(proof.evidence.reference.sourceLabel, "Executive Summary");
        assert.equal(Object.hasOwn(proof.evidence, "approvedUrl"), false);
        assert.ok(proof.evidence.archiveUrl.includes("/archive/summary-" + edition + "-"));
        if (question.startsWith("请")) assert.match(result.answers[0].text, /来源 执行摘要/u);
      }

      for (const body of [
        { question: "Summarize the November edition", filters: { edition: second } },
        { question: "Summarize the November 2025 edition" },
        { question: "Summarize the October edition" },
        { question: "What was the anomaly?" },
      ]) assert.equal((await (await host.ask(body)).json()).status, "insufficient_evidence");
      assert.equal(calls, 5);

      for (const [question, origin] of [
        ["What did the archive report about sea level rise?", a], ["请问报告如何描述海平面上升？", b],
      ]) {
        const result = await (await host.ask({ question }, undefined, origin)).json();
        assert.equal(result.status, "verified");
        const path = "evidence/" + result.session + "/" + result.answers[0].evidence;
        const proof = await (await host.get(path, origin, result.caller)).json();
        assert.equal(proof.evidence.reference.edition, "2026-09-3");
        assert.equal(proof.evidence.reference.sourceId, seaLevel.evidence.reference.sourceId);
      }
      for (const [question, origin] of [
        ["What did WMO report about November 2026 temperatures in Canada?", a],
        ["世界气象组织如何描述加拿大2026年11月的气温？", b],
      ]) {
        const before: number = calls;
        const result = await (await host.ask({ question, filters: { edition: second } }, undefined, origin)).json();
        assert.equal(calls, before + 1);
        assert.equal(result.status, "insufficient_evidence");
      }

      // The first WMO story is in December even though it reports on November.
      const initial = await (await host.ask({ question: "What did WMO report about November 2026 temperatures?" })).json();
      assert.equal(initial.status, "verified");
      assert.equal(initial.answers[0].text, wmoQuote);
      for (const question of ["What was the anomaly?", "多少度？"]) {
        const turn = await (await host.ask({ question, session: initial.session }, initial.caller)).json();
        assert.equal(turn.status, "verified");
        assert.equal(turn.session, initial.session);
        assert.ok(turn.answers[0].text.endsWith(wmoQuote));
      }
      for (const [question, origin] of [
        ["What did WMO report about December 2025 temperatures?", a],
        ["世界气象组织如何描述2025年12月的气温？", b],
        ["What did WMO report about December 2026 temperatures?", a],
        ["What did WMO report about November 2025 temperatures?", a],
        ["What did WMO report about Nov 2025 temperatures?", a],
        ["What did WMO report about Nov. 2025 temperatures?", a],
      ]) {
        const before: number = calls;
        const result = await (await host.ask({ question, filters: { edition: second } }, undefined, origin)).json();
        assert.equal(calls, before + 1);
        assert.equal(result.status, "insufficient_evidence");
      }
      const matchingAbbreviation = await (await host.ask({
        question: "What did WMO report about Nov. 2026 temperatures?", filters: { edition: second },
      })).json();
      assert.equal(matchingAbbreviation.status, "verified");
      assert.equal(matchingAbbreviation.answers[0].text, wmoQuote);
      const matchingChinese = await (await host.ask({
        question: "世界气象组织如何描述2026年11月的气温？", filters: { edition: second },
      }, undefined, b)).json();
      assert.equal(matchingChinese.status, "verified");
      assert.ok(matchingChinese.answers[0].text.endsWith(wmoQuote));
      for (const invalid of ["fragment", "unrelated"]) {
        mode = invalid;
        const result = await (await host.ask({ question: copernicus, filters: { edition: second } })).json();
        assert.equal(result.status, "insufficient_evidence");
      }
      mode = "correct";
      const result = await (await host.ask({ question: copernicus, filters: { edition: second } })).json();
      const proof = await (await host.get("evidence/" + result.session + "/" + result.answers[0].evidence, a, result.caller)).json();
      assert.equal(proof.evidence.quote, wmoQuote);
      assert.equal(proof.evidence.reference.quoteSha256, sha256(wmoQuote));
      assert.equal(Buffer.from(wmo.item.text).subarray(proof.evidence.reference.start, proof.evidence.reference.end).toString(), wmoQuote);
    } finally {
      await host.close();
    }
  });

test("quotation boundaries preserve names and decimal figures, with exact non-ASCII offsets", async () => {
  const introduction = "Résumé from Dr. Rivera in the U.S. was reviewed.";
  const quote = "NOAA measured 2.05 °C in Canada during Nov. 2026.";
  const item = fixture(second, "u42", introduction + " " + quote).item;
  const source = record({ ...item, urls: ["https://www.noaa.gov/", "http://www.noaa.gov/example"] }, "catalog.json", "Edition 7");
  let next = reply("Rivera in the U.S. was reviewed.");
  const host = await serverFor(async () => next, 0, { ...archive, records: [source] });
  const ask = () => host.ask({ question: english, filters: { edition: second } });
  try {
    assert.equal((await (await ask()).json()).status, "insufficient_evidence");
    next = reply("05 °C in Canada during Nov. 2026.");
    assert.equal((await (await ask()).json()).status, "insufficient_evidence");
    next = reply(quote);
    const wrongYear = await host.ask({ question: "What did Larkspur find in November 2025?", filters: { edition: second } });
    assert.equal((await wrongYear.json()).status, "insufficient_evidence");
    next = reply(quote);
    const turn = await (await host.ask({ question: "What did Larkspur find in Canada in Nov. 2026?", filters: { edition: second } })).json();
    assert.equal(turn.status, "verified");
    const proof = await (await host.get("evidence/" + turn.session + "/" + turn.answers[0].evidence, a, turn.caller)).json();
    assert.equal(proof.evidence.reference.start, Buffer.byteLength(introduction + " "));
    assert.equal(proof.evidence.reference.end, Buffer.byteLength(source.item.text));
    assert.equal(proof.evidence.quote, quote);
    assert.equal(Object.hasOwn(proof.evidence, "approvedUrl"), false);
  } finally {
    await host.close();
  }
});

test("equivalent English and spaced Chinese summary questions preserve the selected publication",
  { skip: !process.env.AKE_PUBLIC_ARCHIVE }, async () => {
    const published = await loadPublicArchive(process.env.AKE_PUBLIC_ARCHIVE!);
    let calls = 0;
    const host = await serverFor(async (_url, init) => {
      calls++;
      const wire = JSON.parse(String(init?.body));
      const { sources } = JSON.parse(wire.messages[0].content);
      assert(sources.every((row: { edition: string }) => row.edition === first));
      const [result] = new Intl.Segmenter("en", { granularity: "sentence" }).segment(sources[0].excerpt);
      return reply(result.segment.trim());
    }, 0, published);
    try {
      const requests = [
        ["Summarize the November edition", a], ["What are the main points of the November edition?", a],
        ["请总结2026年11月这期的要点。", b], ["请总结 2026 年 11 月这期的要点。", b],
      ];
      for (const [question, origin] of requests) {
        const turn = await (await host.ask({ question }, undefined, origin)).json();
        assert.equal(turn.status, "verified");
        const path = "evidence/" + turn.session + "/" + turn.answers[0].evidence;
        const proof = await (await host.get(path, origin, turn.caller)).json();
        assert.equal(proof.evidence.reference.edition, first);
        assert.equal(proof.evidence.reference.sourceLabel, "Executive Summary");
      }
      const mismatched = await host.ask({ question: requests[3][0], filters: { edition: second } }, undefined, b);
      assert.equal((await mismatched.json()).status, "insufficient_evidence");
      assert.equal(calls, requests.length);
    } finally {
      await host.close();
    }
  });

test("IAA same-origin browser evidence GET works without an Origin header", async () => {
  const host = await serverFor(async () => reply(answerText));
  try {
    const questions = { question: english, filters: { edition: second } };
    const iaa = await (await host.ask(questions, undefined, b)).json();
    const pages = await (await host.ask(questions)).json();
    const path = (turn: typeof iaa) => "evidence/" + turn.session + "/" + turn.answers[0].evidence;
    const withoutOrigin = (turn: typeof iaa, caller: string) => fetch(host.api + path(turn),
      { headers: { "x-chat-caller": caller } });

    const proof = await withoutOrigin(iaa, iaa.caller);
    assert.equal(proof.status, 200);
    assert.equal(proof.headers.get("access-control-allow-origin"), null);
    assert.equal((await proof.json()).evidence.quote, answerText);
    assert.equal((await withoutOrigin(iaa, pages.caller)).status, 403);
    assert.equal((await withoutOrigin(pages, pages.caller)).status, 403);
    assert.equal((await host.get(path(iaa), a, iaa.caller)).status, 403);
    assert.equal((await host.get(path(iaa), "https://other.example", iaa.caller)).status, 403);
    assert.equal((await host.get(path(pages), a, pages.caller)).status, 200);
    assert.equal((await host.get(path(iaa), b, iaa.caller)).headers.get("access-control-allow-origin"), b);

    const headers = { "x-chat-caller": iaa.caller };
    assert.equal((await fetch(host.api + "sessions/" + iaa.session, { method: "DELETE", headers })).status, 403);
    assert.equal((await fetch(host.api + "questions", {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ question: "By how much?", session: iaa.session }),
    })).status, 403);
    assert.equal((await fetch(host.api + "sessions/" + iaa.session,
      { method: "DELETE", headers: { ...headers, origin: b } })).status, 200);
    assert.equal((await withoutOrigin(iaa, iaa.caller)).status, 403);
  } finally {
    await host.close();
  }
});

test("the Pages follow-up accepts one final JSON selection after model prose", async () => {
  const verified = JSON.stringify([{ id: 1, quote: answerText }]);
  let output = verified;
  const host = await serverFor(async () => replyText(output));
  try {
    const initial = await (await host.ask({ question: english, filters: { edition: second } })).json();
    const follow = () => host.ask({ question: "By how much?", session: initial.session }, initial.caller);
    const preface = "The question \"By how much?\" is a follow-up referring to the previous quote, which gives the figure.\n\n";
    output = preface + verified;
    const continued = await follow();
    assert.equal(continued.status, 200);
    const turn = await continued.json();
    assert.equal(turn.session, initial.session);
    assert.deepEqual(turn.answers.map(({ text }: { text: string }) => text), [answerText]);
    const proof = await (await host.get("evidence/" + turn.session + "/" + turn.answers[0].evidence, a, initial.caller)).json();
    assert.equal(proof.evidence.quote, answerText);
    assert.equal(proof.evidence.reference.quoteSha256, sha256(answerText));

    for (const ambiguous of [preface + "[]\n\n" + verified, preface + verified + "\n\nMore text.",
      preface + verified.slice(0, -1), "[]\n\n" + verified]) {
      output = ambiguous;
      assert.equal((await follow()).status, 503);
    }
    output = preface + JSON.stringify([{ id: 1, quote: "A made-up sentence without an approved citation." }]);
    assert.equal((await (await follow()).json()).status, "insufficient_evidence");
  } finally {
    await host.close();
  }
});
