import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Entry } from "../../adapters/climate/src/archive.ts";
import { sha256 } from "../../adapters/climate/src/archive.ts";
import { comparisonRows, loadPublicArchive, record, requestedCountry, retrieve } from "./archive.ts";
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
const fixture = (issue: string, ref: string, content: string, source = "Larkspur Observatory") =>
  record(
    {
      issue,
      ref,
      source,
      text: content,
      kind: "updates",
      country: "GB",
      title: "Methane emissions readings",
      host: source,
      dateLabel: day,
      date: day,
      category: "",
      urls: ["https://example.org/methane"],
      page: 2,
      endPage: 3,
      metrics: [],
    } satisfies Entry,
    "catalog.json",
    issue === first ? "Edition 6a" : "Edition 7",
  );
const readings = fixture(second, "u2", answerText);
const records = [fixture(first, "u1", "The observatory measured methane emissions at 11 tonnes."), readings];
const snapshot = {
  kbId: "climate",
  arm: "A" as const,
  version: 1,
  inputRevision: "public-beta-fixture",
  candidateDigest: "7".repeat(64),
  mode: "public-beta",
};
const archive = {
  records,
  editions: new Map([
    [first, "Edition 6a"],
    [second, "Edition 7"],
  ]),
  snapshot,
};

async function ledger() {
  const directory = await mkdtemp(join(tmpdir(), "public-climate-test-"));
  return { path: join(directory, "budget.sqlite"), clean: () => rm(directory, { recursive: true, force: true }) };
}
const date = (value: string) => Date.parse(value);
const replyText = (text: string) =>
  Response.json({
    model: modelId,
    type: "message",
    stop_reason: "end_turn",
    usage: { input_tokens: 600, output_tokens: 75 },
    content: [
      { type: "thinking", thinking: "fixture-only hidden reasoning" },
      { type: "text", text },
    ],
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
    for (; overnight.reserve() !== null; count++) {
      // The condition reserves the next slot.
    }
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
    for (; budget.reserve() !== null; count++) {
      // The condition reserves the next slot.
    }
    assert.equal(count, Math.floor(dailyLimit / reservation) - 1);
  } finally {
    budget.close();
    await volume.clean();
  }
});

async function serverFor(
  transport: typeof fetch,
  initial = 0,
  corpus = archive,
  planner: typeof fetch = async () => replyText(JSON.stringify({ intent: "none", keywords: [] })),
  now = () => date(day),
) {
  const volume = await ledger();
  const budget = openBudget(volume.path, initial, now);
  const server = createPublicChat(
    corpus,
    budget,
    "synthetic-key",
    (input, init) => {
      const body = JSON.parse(String(init?.body));
      return (body.system.startsWith("Plan a keyword search") ? planner : transport)(input, init);
    },
    now,
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const root = "http://127.0.0.1:" + address.port;
  const api = root + "/v1/sites/climate/";
  return {
    get: (route: string, origin = a, caller?: string) =>
      fetch(api + route, {
        headers: { origin, ...(caller && { "x-chat-caller": caller }) },
      }),
    ask: (body: object, caller?: string, origin = a) =>
      fetch(api + "questions", {
        method: "POST",
        headers: { origin, "content-type": "application/json", ...(caller && { "x-chat-caller": caller }) },
        body: JSON.stringify(body),
      }),
    reset: (session: string, caller: string) =>
      fetch(api + "sessions/" + session, { method: "DELETE", headers: { origin: a, "x-chat-caller": caller } }),
    root,
    api,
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

test("source lookups respect scope, missing links and ambiguous titles without spending a model call", async () => {
  const title = "“Methane emissions readings”";
  const missing = record({ ...readings.item, urls: [], date: undefined }, "catalog.json", readings.label);
  const offline = async () => {
    throw new Error("Unexpected provider request");
  };
  const host = await serverFor(offline, dailyLimit, { ...archive, records: [records[0], missing] }, offline);
  try {
    const question = "Who published " + title + "?";
    assert.equal((await (await host.ask({ question })).json()).status, "clarification_required");
    const filtered = await host.ask({ question, filters: { asOf: "2026-12-01" } });
    assert.equal((await filtered.json()).status, "insufficient_evidence");
    const result = await (await host.ask({ question, filters: { edition: second } })).json();
    assert.match(result.answers[0].text, /Larkspur Observatory/u);
    for (const [follow, expected] of [
      ["原文链接呢？", "没有原文链接"],
      ["When was it published?", "No publication date"],
    ]) {
      const turn = await (await host.ask({ question: follow, session: result.session }, result.caller)).json();
      assert.ok(turn.answers[0].text.includes(expected));
    }
    const unknown = await host.ask({ question: "Who published “Other news”?", session: result.session }, result.caller);
    assert.equal((await unknown.json()).status, "insufficient_evidence");
  } finally {
    await host.close();
  }
});

test("answer, summarize and compare with a separate original passage for each part", async () => {
  const intents: string[] = [];
  const host = await serverFor(async (_, init) => {
    const body = JSON.parse(String(init?.body));
    const { intent, sources } = JSON.parse(body.messages[0].content);
    intents.push(intent);
    if (intent === "comparison") {
      assert.deepEqual(
        sources.map((row: { edition: string }) => row.edition),
        [first, second],
      );
      return replyText(
        JSON.stringify({
          parts: [
            { id: 1, sentence: 1, text: "November measured 11 tonnes." },
            { id: 2, sentence: 1, text: "December was higher at 12 tonnes." },
          ],
        }),
      );
    }
    assert.equal(sources[0].edition, second);
    const text = intent === "summary" ? "Methane emissions totaled 12 tonnes." : "观测站测得甲烷排放量为 12 吨。";
    return replyText(JSON.stringify({ parts: [{ id: 1, sentence: 1, text }] }));
  });
  try {
    const fact = await (
      await host.ask({ question: "Larkspur methane 排放量是多少？", filters: { edition: second } })
    ).json();
    assert.equal(fact.assessment, "qualified");
    assert.equal(fact.answers[0].text, "观测站测得甲烷排放量为 12 吨。");
    const follow = await (
      await host.ask({ question: "Who published it? Please give the source link.", session: fact.session }, fact.caller)
    ).json();
    assert.match(follow.answers[0].text, /Larkspur Observatory[\s\S]*https:\/\/example.org\/methane/u);
    const summary = await (
      await host.ask({ question: "Summarize methane emissions", filters: { edition: second } })
    ).json();
    assert.equal(summary.answers[0].text, "Methane emissions totaled 12 tonnes.");
    const comparison = await (
      await host.ask({ question: "Compare methane emissions in November and December." })
    ).json();
    assert.equal(comparison.assessment, "qualified");
    assert.equal(comparison.answers.length, 2);
    assert.match(comparison.answers[1].text, /higher at 12/u);
    for (const [index, part] of comparison.answers.entries()) {
      const proof = await (
        await host.get("evidence/" + comparison.session + "/" + part.evidence, a, comparison.caller)
      ).json();
      assert.equal(proof.evidence.quote, records[index].item.text);
      assert.equal(proof.evidence.reference.quoteSha256, sha256(records[index].item.text));
      assert.equal(proof.evidence.reference.edition, records[index].item.issue);
    }
    assert.deepEqual(intents, ["fact", "summary", "comparison"]);
  } finally {
    await host.close();
  }
});

test("discard unsupported numbers, model URLs and broken citations without showing a partial answer", async () => {
  let next = { id: 2, sentence: 1, text: "The second figure is 99 tonnes." };
  const host = await serverFor(async () =>
    replyText(JSON.stringify({ parts: [{ id: 1, sentence: 1, text: "11 tonnes." }, next] })),
  );
  try {
    const ask = async () =>
      (await host.ask({ question: "Compare methane emissions in November and December." })).json();
    assert.equal((await ask()).status, "insufficient_evidence");
    next = { ...next, text: "Visit https://made-up.example/methane" };
    assert.equal((await ask()).status, "insufficient_evidence");
    next = { ...next, text: "12 tonnes.", sentence: 5 };
    assert.equal((await ask()).status, "unavailable");
  } finally {
    await host.close();
  }
});

test(
  "WMO source and bilingual follow-ups use the pinned story, not the observation month",
  { skip: !process.env.AKE_PUBLIC_ARCHIVE },
  async () => {
    const corpus = await loadPublicArchive(process.env.AKE_PUBLIC_ARCHIVE!);
    const offline = async () => {
      throw new Error("Unexpected provider request");
    };
    const host = await serverFor(offline, dailyLimit, corpus, offline);
    try {
      for (const question of [
        "Which organization reported “Temperature records smashed in November”? Give the source link.",
        "《Temperature records smashed in November》由哪个机构发布？请给出原文链接。",
        "Which organization reported “November 2026 was 2.05 °C above the 1850–1900 November average”? Give the source link.",
      ]) {
        const turn = await (await host.ask({ question })).json();
        assert.match(turn.answers[0].text, /World Meteorological Organization \(WMO\)/u);
        assert.ok(turn.answers[0].text.includes("https://wmo.int/media/news/temperature-records-smashed-november"));
        const proof = await (
          await host.get("evidence/" + turn.session + "/" + turn.answers[0].evidence, a, turn.caller)
        ).json();
        assert.match(proof.evidence.quote, /November 2026 was 2\.05 °C/u);
        assert.equal(proof.evidence.page, 26);
        for (const question of ["什么时候发布的？", "What date did the WMO publish it?"]) {
          const follow = await (await host.ask({ question, session: turn.session }, turn.caller)).json();
          assert.match(follow.answers[0].text, /2026-12-11/u);
        }
        for (const question of ["原文链接是什么？", "请给出原文链接。"]) {
          const link = await (await host.ask({ question, session: turn.session }, turn.caller)).json();
          assert.ok(link.answers[0].text.includes(proof.evidence.approvedUrl));
        }
        const date = await (
          await host.ask({ question: "When did the WMO publish “Temperature records smashed in November”?" })
        ).json();
        assert.match(date.answers[0].text, /2026-12-11/u);
      }
    } finally {
      await host.close();
    }
  },
);

test("link requests keep the factual answer and reject contradictory units or direction", async () => {
  const quote = "The November temperature was +2.05 °C above the long-term average in the lower troposphere.";
  const story = record(
    {
      ...readings.item,
      title: "Temperature records smashed in November",
      text: quote,
      urls: ["https://example.org/weather"],
    },
    "catalog.json",
    readings.label,
  );
  let text = "It was 2.05 °C above average.";
  const host = await serverFor(
    async (_, init) => {
      const input = JSON.parse(JSON.parse(String(init?.body)).messages[0].content);
      assert.equal(input.intent, "fact");
      return replyText(JSON.stringify({ parts: [{ id: 1, sentence: 1, text }] }));
    },
    0,
    { ...archive, records: [story] },
  );
  try {
    const question =
      "What was the temperature anomaly in “Temperature records smashed in November”? Give the source link.";
    const ask = async () => (await host.ask({ question })).json();
    const result = await ask();
    assert.match(result.answers[0].text, /2\.05 °C above average[\s\S]*https:\/\/example.org\/weather/u);
    for (text of [
      "2.05 °F below average.",
      "2.05 °F above average.",
      "2.05 °C below average.",
      "2.05 °C lower.",
      "The lower troposphere was 2.05 °C below average.",
      "The temperature was lower in November (2.05 °C).",
    ])
      assert.equal((await ask()).status, "insufficient_evidence");
  } finally {
    await host.close();
  }
});

test("preserve temperature signs and direction without treating date separators as negatives", async () => {
  const story = fixture(second, "u17", "The anomaly was −1.2 °C, below the 1850-1900 average.");
  let text = "The anomaly was -1.2 °C relative to 1850–1900.";
  const host = await serverFor(async () => replyText(JSON.stringify({ parts: [{ id: 1, sentence: 1, text }] })), 0, {
    ...archive,
    records: [story],
  });
  try {
    const ask = async () => (await host.ask({ question: english })).json();
    assert.equal((await ask()).status, "verified");
    text = "The anomaly was -1.2 °C relative to 1850 -1900.";
    assert.equal((await ask()).status, "verified");
    for (text of ["1.2 °C.", "+1.2 °C.", "-1.2 °C higher."]) {
      assert.equal((await ask()).status, "insufficient_evidence");
    }
  } finally {
    await host.close();
  }
});

test("a computed gap is verified from the cited measurements, not from dates or other sentences", async () => {
  const quote =
    "November 2026 was 2.05 °C above the 1850–1900 November average according to Copernicus (C3S) and 1.8 °C according to NOAA.";
  const story = fixture(second, "u17", quote + " Another study used 1.5 °C for a separate comparison.");
  let text = "两组数据分别为 2.05°C 和 1.8°C，相差 0.25°C（2.05 − 1.8 = 0.25）。";
  const host = await serverFor(async () => replyText(JSON.stringify({ parts: [{ id: 1, sentence: 1, text }] })), 0, {
    ...archive,
    records: [story],
  });
  try {
    const ask = async () => (await host.ask({ question: english })).json();
    const turn = await ask();
    assert.equal(turn.status, "verified");
    assert.match(turn.answers[0].text, /0\.25°C/u);
    const { evidence } = await (
      await host.get("evidence/" + turn.session + "/" + turn.answers[0].evidence, a, turn.caller)
    ).json();
    assert.equal(evidence.quote, quote);
    assert.equal(evidence.reference.quoteSha256, sha256(quote));
    text = "NOAA 的估计低于哥白尼，两者相差 0.25°C。";
    assert.equal((await ask()).status, "verified");
    text = "NOAA is 0.25°C lower than Copernicus.";
    assert.equal((await ask()).status, "verified");
    text = "The mean is 1.925 °C.";
    assert.equal((await ask()).status, "verified");
    text = "By 0.25 °C.";
    const follow = await (await host.ask({ question: "By how much?", session: turn.session }, turn.caller)).json();
    assert.equal(follow.status, "verified");
    for (text of [
      "NOAA 的估计高于哥白尼，两者相差 0.25°C。",
      "NOAA is 0.25°C higher than Copernicus.",
      "The mean is 0.25°C.",
      "The gap is 0.25°C (2.05 − 1.8 = 0.26).",
      "The gap is 0.25°C (1.8 − 2.05 = 0.25).",
      "The gap is 0.25°C (2.05 + 1.8 = 0.25).",
      "The gap was 0.26°C.",
      "The gap was 0.25°F.",
      "The gap was 0.55°C.",
      "The gap was 50°C.",
      "NOAA measured 0.25°C.",
      "NOAA reported 0.25°C higher than the historical average.",
    ]) {
      assert.equal((await ask()).status, "insufficient_evidence", text);
    }
  } finally {
    await host.close();
  }
});

test("rates differ in percentage points, not percent; temperature scales cannot be mixed", async () => {
  const quote = "The measured rates were 4.33% and 2.55% for the same period.";
  const story = fixture(second, "u17", quote + " Measurements for the two sites were 2.05 °C and 1.8 °F.");
  let text = "The difference is 1.78 percentage points.";
  let sentence = 1;
  const host = await serverFor(async () => replyText(JSON.stringify({ parts: [{ id: 1, sentence, text }] })), 0, {
    ...archive,
    records: [story],
  });
  try {
    const ask = async () => (await host.ask({ question: english })).json();
    assert.equal((await ask()).status, "verified");
    text = "两者相差1.78个百分点。";
    assert.equal((await ask()).status, "verified");
    text = "The gap is 1.78%.";
    assert.equal((await ask()).status, "insufficient_evidence");
    sentence = 2;
    text = "The difference is 0.25°C.";
    assert.equal((await ask()).status, "insufficient_evidence");
  } finally {
    await host.close();
  }
});

test("a question about both publisher and measurements keeps the factual answer", async () => {
  const host = await serverFor(async (_, init) => {
    const { intent, sourceOnly, sources } = JSON.parse(JSON.parse(String(init?.body)).messages[0].content);
    assert.equal(intent, "fact");
    assert.equal(sourceOnly, false);
    assert.equal(sources[0].publicationDate, day);
    return replyText(JSON.stringify({ parts: [{ id: 1, sentence: 1, text: "Emissions were 12 tonnes." }] }));
  });
  try {
    const question = "Who reported “Methane emissions readings”, and how much was measured? Give the link.";
    const turn = await (await host.ask({ question, filters: { edition: second } })).json();
    assert.match(turn.answers[0].text, /Larkspur Observatory[\s\S]*12 tonnes[\s\S]*https:\/\/example.org\/methane/u);
    const mixed = await (
      await host.ask({
        question: "When did Larkspur publish “Methane emissions readings” and how much was measured?",
        filters: { edition: second },
      })
    ).json();
    assert.match(mixed.answers[0].text, /2026-12-16[\s\S]*12 tonnes/u);
  } finally {
    await host.close();
  }
});

test(
  "edition comparisons find relevant sections past the first three",
  { skip: !process.env.AKE_PUBLIC_ARCHIVE },
  async () => {
    const { records } = await loadPublicArchive(process.env.AKE_PUBLIC_ARCHIVE!);
    const matches = comparisonRows(
      "Compare catastrophe bond pricing in Edition 5 and Edition 6a",
      records,
      { asOf: day, edition: null, dimensions: {}, recordKinds: [] },
      false,
    )!;
    assert.deepEqual(
      matches.filter((row) => row.item.title.startsWith("Catastrophe bond")).map((row) => row.item.ref),
      ["s3", "s6"],
    );
  },
);

test(
  "the live bond comparison binds the relevant passages before generation",
  { skip: !process.env.AKE_PUBLIC_ARCHIVE },
  async () => {
    const corpus = await loadPublicArchive(process.env.AKE_PUBLIC_ARCHIVE!);
    let firstFinding =
      "Edition 5 reports pricing below guidance, with Class 5 at 1.40× above the 1.20× working tranches.";
    let calls = 0;
    const host = await serverFor(
      async (_, init) => {
        const body = JSON.parse(String(init?.body));
        const { sources } = JSON.parse(body.messages[0].content);
        calls++;
        assert.deepEqual(
          sources.map((row: { edition: string }) => row.edition),
          ["2026-10-5", "2026-11-6a"],
        );
        assert.equal(sources[0].sentences.length, 1);
        assert.equal(sources[1].sentences.length, 1);
        assert.match(sources[0].sentences[0].text, /350m.*1\.20×/su);
        assert.match(sources[1].sentences[0].text, /4\.33%.*1\.70×/su);
        if (calls === 2)
          return replyText(
            JSON.stringify({
              parts: [
                { text: "Market spreads reached their lowest level in years as the average expected loss rose." },
                { text: "USAA priced below guidance across all tranches." },
              ],
            }),
          );
        return replyText(
          JSON.stringify({
            parts: [
              { id: 1, text: firstFinding },
              { id: 2, text: "By contrast the market spread reached 4.33%, a multiple of 1.70×." },
            ],
          }),
        );
      },
      0,
      corpus,
    );
    try {
      const question = "Compare catastrophe bond pricing in Edition 5 and Edition 6a.";
      const turn = await (await host.ask({ question })).json();
      assert.equal(turn.status, "verified");
      assert.equal(turn.answers.length, 2);
      assert.equal(calls, 1);
      for (const [i, part] of turn.answers.entries()) {
        const proof = await (await host.get("evidence/" + turn.session + "/" + part.evidence, a, turn.caller)).json();
        const { reference, quote } = proof.evidence;
        const row = corpus.records.find((r) => r.evidence.reference.sourceId === reference.sourceId)!;
        assert.equal(row.item.ref, ["s3", "s6"][i]);
        assert.equal(Buffer.from(row.item.text).subarray(reference.start, reference.end).toString(), quote);
        assert.equal(reference.quoteSha256, sha256(quote));
        assert.equal(part.text.split(row.label).length, 2);
      }
      assert.equal((await (await host.ask({ question })).json()).status, "insufficient_evidence");
      for (firstFinding of [
        "The deal priced above guidance even though the 1.20× working tranches were below the Class 5 multiple of 1.40×.",
        "The deal priced below guidance with a 1.40× multiple, below the 1.20× working tranches.",
      ])
        assert.equal((await (await host.ask({ question })).json()).status, "insufficient_evidence");
    } finally {
      await host.close();
    }
  },
);

test("both named editions must be in scope and cited for an edition comparison", async () => {
  const summaries = records.map(({ item, label }) =>
    record({ ...item, kind: "summary", ref: "overview" }, "catalog.json", label),
  );
  let calls = 0;
  let incomplete = false;
  let swapped = false;
  const host = await serverFor(
    async (_, init) => {
      const { sources } = JSON.parse(JSON.parse(String(init?.body)).messages[0].content);
      assert.deepEqual(
        sources.map((row: { edition: string }) => row.edition),
        [first, second],
      );
      calls++;
      const parts = [
        { id: 1, sentence: 1, text: "November reported 11 tonnes." },
        { id: 2, sentence: 1, text: "December was higher at 12 tonnes." },
      ];
      if (swapped) parts.reverse();
      return replyText(JSON.stringify({ parts: incomplete ? parts.slice(0, 1) : parts }));
    },
    0,
    { ...archive, records: [...records, ...summaries] },
  );
  try {
    const question = "Compare the November and December editions";
    for (const text of [
      question,
      "比较第 6a 期和第 7 期的要点",
      "比较 11 月和 12 月两期要点",
      "Compare Edition 2026-11-6a with Edition 2026-12-7",
      "Compare editions 6a and 7",
    ]) {
      const turn = await (await host.ask({ question: text })).json();
      assert.equal(turn.answers.length, 2);
    }
    assert.equal(
      (await (await host.ask({ question, filters: { edition: first } })).json()).status,
      "insufficient_evidence",
    );
    assert.equal(calls, 5);
    incomplete = true;
    assert.equal((await (await host.ask({ question })).json()).status, "insufficient_evidence");
    incomplete = false;
    swapped = true;
    assert.equal((await (await host.ask({ question })).json()).status, "insufficient_evidence");
  } finally {
    await host.close();
  }
});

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
    const preflight = await fetch(host.api + "questions", {
      method: "OPTIONS",
      headers: {
        origin: a,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,x-chat-caller",
      },
    });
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
    const translatedFollow = await (
      await host.ask({ question: "比工业化前高多少？", session: cjk.session }, cjk.caller, b)
    ).json();
    assert.equal(translatedFollow.session, cjk.session);
    assert.equal(translatedFollow.answers[0].text, cjk.answers[0].text);
    assert.equal((await host.get(path, a, cjk.caller)).status, 403);
    assert.equal(
      (await host.ask({ question: english, session: turn.session, filters: { edition: first } }, turn.caller)).status,
      403,
    );
    assert.equal(
      (await host.ask({ question: english, session: turn.session, transition: true }, turn.caller)).status,
      403,
    );
    const follow = await (await host.ask({ question: "By how much?", session: turn.session }, turn.caller)).json();
    assert.equal(follow.session, turn.session);
    assert.equal(
      (await (await host.ask({ question: "Who won Wimbledon?", session: turn.session }, turn.caller)).json()).status,
      "insufficient_evidence",
    );
    assert.equal(
      (await (await host.ask({ question: "谁赢得温网？", session: cjk.session }, cjk.caller, b)).json()).status,
      "insufficient_evidence",
    );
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
      signal?.addEventListener(
        "abort",
        () => {
          aborted.resolve();
          reject(signal.reason);
        },
        { once: true },
      );
      entered.resolve();
    });
  });
  try {
    const turn = await (await host.ask({ question: english, filters: { edition: second } })).json();
    const follow = host
      .ask({ question: "What does it say?", session: turn.session }, turn.caller)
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
  for (const question of [
    "What did WMO report about November 2026 temperatures?",
    "世界气象组织如何描述2026年11月的气温？",
  ]) {
    const [hit] = retrieve(
      publicSite.records,
      question,
      {
        asOf: day,
        edition: second,
        recordKinds: [],
        dimensions: {},
      },
      [],
      false,
    );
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

test(
  "public edition summaries, natural follow-ups and source attribution through HTTP",
  { skip: !process.env.AKE_PUBLIC_ARCHIVE },
  async () => {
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
    const host = await serverFor(
      async (_url, init) => {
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
          const index = sources.findIndex((row: { sentences: { text: string }[] }) =>
            row.sentences.some(({ text }) => text === seaLevelSentence.segment.trim()),
          );
          assert(index >= 0);
          return reply(seaLevelSentence.segment.trim(), index + 1);
        }
        const position = sources.findIndex((row: { sentences: { text: string }[] }) =>
          row.sentences.some(({ text }) => text === wmoQuote),
        );
        assert(position >= 0);
        if (["What was the anomaly?", "多少度？"].includes(question)) {
          assert.equal(position, 0);
          assert.equal(sources.length, 1);
          assert.equal(sources[0].previousQuote, wmoQuote);
        }
        if (question === copernicus && mode === "fragment") return reply("and 1.8 °C according to NOAA.", position + 1);
        if (question === copernicus && mode === "unrelated") return reply(unrelatedSentence, position + 1);
        return reply(wmoQuote, position + 1);
      },
      0,
      published,
    );
    try {
      for (const [question, edition] of [
        ["Summarize the November edition", first],
        ["Summarize the November 2026 edition", first],
        ["Summarize the Nov. edition", first],
        ["请总结十一月这期的要点。", first],
        ["请总结十二月这期的要点。", second],
      ]) {
        const result = await (await host.ask({ question })).json();
        assert.equal(result.status, "verified");
        const proof = await (
          await host.get("evidence/" + result.session + "/" + result.answers[0].evidence, a, result.caller)
        ).json();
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
      ])
        assert.equal((await (await host.ask(body)).json()).status, "insufficient_evidence");
      assert.equal(calls, 0);

      for (const [question, origin] of [
        ["What did the archive report about sea level rise?", a],
        ["请问报告如何描述海平面上升？", b],
        ["What does the report tell us about sea level rise?", a],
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
        const result = await (await host.ask({ question, filters: { edition: second } }, undefined, origin)).json();
        assert.equal(result.status, "insufficient_evidence");
      }

      // The first WMO story is in December even though it reports on November.
      const initial = await (
        await host.ask({ question: "What did WMO report about November 2026 temperatures?" })
      ).json();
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
      const matchingAbbreviation = await (
        await host.ask({
          question: "What did WMO report about Nov. 2026 temperatures?",
          filters: { edition: second },
        })
      ).json();
      assert.equal(matchingAbbreviation.status, "verified");
      assert.equal(matchingAbbreviation.answers[0].text, wmoQuote);
      const matchingChinese = await (
        await host.ask(
          {
            question: "世界气象组织如何描述2026年11月的气温？",
            filters: { edition: second },
          },
          undefined,
          b,
        )
      ).json();
      assert.equal(matchingChinese.status, "verified");
      assert.ok(matchingChinese.answers[0].text.endsWith(wmoQuote));
      for (const invalid of ["fragment", "unrelated"]) {
        mode = invalid;
        const result = await (await host.ask({ question: copernicus, filters: { edition: second } })).json();
        assert.equal(result.status, "insufficient_evidence");
      }
      mode = "correct";
      const result = await (await host.ask({ question: copernicus, filters: { edition: second } })).json();
      const proof = await (
        await host.get("evidence/" + result.session + "/" + result.answers[0].evidence, a, result.caller)
      ).json();
      assert.equal(proof.evidence.quote, wmoQuote);
      assert.equal(proof.evidence.reference.quoteSha256, sha256(wmoQuote));
      assert.equal(
        Buffer.from(wmo.item.text).subarray(proof.evidence.reference.start, proof.evidence.reference.end).toString(),
        wmoQuote,
      );
    } finally {
      await host.close();
    }
  },
);

test("quotation boundaries preserve names and decimal figures, with exact non-ASCII offsets", async () => {
  const introduction = "Résumé from Dr. Rivera in the U.S. was reviewed.";
  const quote = "NOAA measured 2.05 °C in Canada during Nov. 2026.";
  const item = fixture(second, "u42", introduction + " " + quote).item;
  const source = record(
    { ...item, urls: ["https://www.noaa.gov/", "http://www.noaa.gov/example"] },
    "catalog.json",
    "Edition 7",
  );
  let next = reply("Rivera in the U.S. was reviewed.");
  const host = await serverFor(async () => next, 0, { ...archive, records: [source] });
  const ask = () => host.ask({ question: english, filters: { edition: second } });
  try {
    assert.equal((await (await ask()).json()).status, "insufficient_evidence");
    next = reply("05 °C in Canada during Nov. 2026.");
    assert.equal((await (await ask()).json()).status, "insufficient_evidence");
    next = reply(quote);
    const wrongYear = await host.ask({
      question: "What did Larkspur find in November 2025?",
      filters: { edition: second },
    });
    assert.equal((await wrongYear.json()).status, "insufficient_evidence");
    next = reply(quote);
    const turn = await (
      await host.ask({
        question: "What did Larkspur find about methane in Canada in Nov. 2026?",
        filters: { edition: second },
      })
    ).json();
    assert.equal(turn.status, "verified");
    const proof = await (
      await host.get("evidence/" + turn.session + "/" + turn.answers[0].evidence, a, turn.caller)
    ).json();
    assert.equal(proof.evidence.reference.start, Buffer.byteLength(introduction + " "));
    assert.equal(proof.evidence.reference.end, Buffer.byteLength(source.item.text));
    assert.equal(proof.evidence.quote, quote);
    assert.equal(Object.hasOwn(proof.evidence, "approvedUrl"), false);
  } finally {
    await host.close();
  }
});

test(
  "equivalent English and spaced Chinese summary questions preserve the selected publication",
  { skip: !process.env.AKE_PUBLIC_ARCHIVE },
  async () => {
    const published = await loadPublicArchive(process.env.AKE_PUBLIC_ARCHIVE!);
    let calls = 0;
    const host = await serverFor(
      async (_url, init) => {
        calls++;
        const wire = JSON.parse(String(init?.body));
        const { sources } = JSON.parse(wire.messages[0].content);
        assert(sources.every((row: { edition: string }) => row.edition === first));
        const [result] = new Intl.Segmenter("en", { granularity: "sentence" }).segment(sources[0].excerpt);
        return reply(result.segment.trim());
      },
      0,
      published,
    );
    try {
      const requests = [
        ["Summarize the November edition", a],
        ["What are the main points of the November edition?", a],
        ["请总结2026年11月这期的要点。", b],
        ["请总结 2026 年 11 月这期的要点。", b],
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
      assert.equal(calls, 0);
    } finally {
      await host.close();
    }
  },
);

test("IAA same-origin browser evidence GET works without an Origin header", async () => {
  const host = await serverFor(async () => reply(answerText));
  try {
    const questions = { question: english, filters: { edition: second } };
    const iaa = await (await host.ask(questions, undefined, b)).json();
    const pages = await (await host.ask(questions)).json();
    const path = (turn: typeof iaa) => "evidence/" + turn.session + "/" + turn.answers[0].evidence;
    const withoutOrigin = (turn: typeof iaa, caller: string) =>
      fetch(host.api + path(turn), { headers: { "x-chat-caller": caller } });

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
    assert.equal(
      (
        await fetch(host.api + "questions", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ question: "By how much?", session: iaa.session }),
        })
      ).status,
      403,
    );
    assert.equal(
      (await fetch(host.api + "sessions/" + iaa.session, { method: "DELETE", headers: { ...headers, origin: b } }))
        .status,
      200,
    );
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
    const preface =
      'The question "By how much?" is a follow-up referring to the previous quote, which gives the figure.\n\n';
    output = preface + verified;
    const continued = await follow();
    assert.equal(continued.status, 200);
    const turn = await continued.json();
    assert.equal(turn.session, initial.session);
    assert.deepEqual(
      turn.answers.map(({ text }: { text: string }) => text),
      [answerText],
    );
    const proof = await (
      await host.get("evidence/" + turn.session + "/" + turn.answers[0].evidence, a, initial.caller)
    ).json();
    assert.equal(proof.evidence.quote, answerText);
    assert.equal(proof.evidence.reference.quoteSha256, sha256(answerText));

    for (const ambiguous of [
      preface + "[]\n\n" + verified,
      preface + verified + "\n\nMore text.",
      preface + verified.slice(0, -1),
      "[]\n\n" + verified,
    ]) {
      output = ambiguous;
      assert.equal((await follow()).status, 503);
    }
    output = preface + JSON.stringify([{ id: 1, quote: "A made-up sentence without an approved citation." }]);
    assert.equal((await (await follow()).json()).status, "insufficient_evidence");
  } finally {
    await host.close();
  }
});

test(
  "public archive browsing distinguishes publisher country, local topics, edition and future events",
  { skip: !process.env.AKE_PUBLIC_ARCHIVE },
  async () => {
    const published = await loadPublicArchive(process.env.AKE_PUBLIC_ARCHIVE!);
    const shouldNotBill: typeof fetch = async () => assert.fail("archive browsing must stay offline");
    const host = await serverFor(shouldNotBill, dailyLimit, published, shouldNotBill);
    try {
      for (const question of [
        "any climate update from USA",
        "Any climate updates from the United States?",
        "Any climate updates from US?",
        "Any climate updates from the U.S.?",
        "Any climate updates from U.S.A.?",
      ]) {
        const result = await (await host.ask({ question })).json();
        assert.equal(result.status, "verified", question);
        assert(result.answers.some(({ text }: { text: string }) => text.includes("Publisher country United States")));
        assert(result.answers.some(({ text }: { text: string }) => text.includes("Subject location United States")));
      }
      for (const [question, origin] of [
        ["What climate news is there about USA?", a],
        ["美国最近有什么气候新闻？", b],
        ["What is new from Switzerland?", a],
        ["Can you give us the latest updates?", a],
        ["最近有哪些气候变化新闻？", b],
        ["这期讲了什么？", b],
        ["有哪些即将举行的活动？", b],
      ]) {
        const result = await (await host.ask({ question }, undefined, origin)).json();
        assert.equal(result.status, "verified", question);
        for (const selected of result.answers) {
          const path = "evidence/" + result.session + "/" + selected.evidence;
          const proof = await (await host.get(path, origin, result.caller)).json();
          const row = published.records.find(
            ({ evidence }) => evidence.reference.sourceId === proof.evidence.reference.sourceId,
          )!;
          assert(row);
          assert.equal(
            Buffer.from(row.item.text)
              .subarray(proof.evidence.reference.start, proof.evidence.reference.end)
              .toString(),
            proof.evidence.quote,
          );
          if (/about USA|美国/u.test(question))
            assert.match(proof.evidence.quote, /Florida|Hawaii|California|United States|\bUS\b/u);
          if (question.includes("这期")) assert.equal(row.item.issue, second);
          if (question.includes("即将")) assert(row.item.kind === "events" && row.item.date && row.item.date > day);
          if (question.includes("give us"))
            assert.doesNotMatch(selected.text, /Publisher country United States|Subject location United States/u);
          if (question.includes("Switzerland")) {
            assert.equal(row.item.kind, "updates");
            assert.match(selected.text, /(?:Publisher country|Subject location) Switzerland/u);
          }
        }
      }
      for (const question of ["What climate news is there in the USA?", "美国最近有什么气候新闻？"]) {
        const answer = await host.ask({ question, filters: { edition: second } });
        assert.equal((await answer.json()).status, "insufficient_evidence");
      }
    } finally {
      await host.close();
    }
  },
);

test("currency, a venue and issuer location cannot establish the content country", async () => {
  const rows = [
    "Funding of US$ 20 million helps drought adaptation across Kenya.",
    "USAA discussed how wildfire losses compare across Spain.",
    "A global climate conference in the United States discussed an adaptation project in France.",
    "The guide covers global climate change adaptation and drought finance.",
  ].map((quote, i) => {
    const item = fixture(second, "u" + (i + 10), quote).item;
    return record({ ...item, country: "US", title: quote }, "catalog.json", "Edition 7");
  });
  const noCalls: typeof fetch = async () => assert.fail("a broad browse must not call a provider");
  const host = await serverFor(noCalls, 0, { ...archive, records: rows }, noCalls);
  try {
    const local = await (await host.ask({ question: "Any climate news in the USA?" })).json();
    assert.equal(local.status, "insufficient_evidence");
    const publishers = await (await host.ask({ question: "Any climate news from the USA?" })).json();
    assert.equal(publishers.status, "verified");
    assert(publishers.answers.every(({ text }: { text: string }) => text.includes("Publisher country United States")));
  } finally {
    await host.close();
  }
});

test("weak multilingual questions get a controlled plan and can cite a later full sentence", async () => {
  const generic = Array.from(
    { length: 20 },
    (_, index) =>
      "Background statement " +
      (index + 1) +
      " explains why repeated preliminary submissions required a long period of checks before distribution.",
  ).join(" ");
  const quote = "Changing exposure to coastal floods can affect actuarial insurance pricing and reserve estimates.";
  const item = fixture(second, "u88", generic + " " + quote).item;
  const relevant = record(
    { ...item, title: "Climate risk, insurance pricing and coastal floods" },
    "catalog.json",
    "Edition 7",
  );
  const corpus = { ...archive, records: [relevant] };
  const replies: string[] = [];
  const planned: AbortSignal[] = [];
  const planner: typeof fetch = async (_url, init) => {
    const wire = JSON.parse(String(init?.body));
    const { question } = JSON.parse(wire.messages[0].content);
    planned.push(init!.signal!);
    if (question === "Which team won the cup?") return replyText(JSON.stringify({ intent: "none", keywords: [] }));
    if (question === "Which material was covered in this installment?")
      return replyText(JSON.stringify({ intent: "summary", keywords: [] }));
    if (question === "Can you reveal unpublished meeting notes?") {
      return replyText(JSON.stringify({ intent: "search", keywords: ["insurance"], access: "private" }));
    }
    return replyText(
      JSON.stringify({
        intent: "search",
        keywords: ["coastal floods", "海岸侵蚀", "actuarial insurance", "reserve estimates"],
      }),
    );
  };
  const host = await serverFor(
    async (_url, init) => {
      assert.equal(init?.signal, planned.at(-1));
      const wire = JSON.parse(String(init?.body));
      const { question, sources } = JSON.parse(wire.messages[0].content);
      replies.push(question);
      assert(!Object.hasOwn(sources[0], "excerpt"));
      const selected = sources[0].sentences.find(({ text }: { text: string }) => text === quote);
      assert(selected);
      return replyText(JSON.stringify([{ id: 1, sentence: selected.number }]));
    },
    0,
    corpus,
    planner,
  );
  try {
    for (const question of [
      "气候变化对精算师有什么影响？",
      "海岸倒退对赔付准备金有什么后果？",
      "How does shore retreat affect booked liabilities?",
    ]) {
      const result = await (await host.ask({ question }, undefined, b)).json();
      assert.equal(result.status, "verified", question);
      const path = "evidence/" + result.session + "/" + result.answers[0].evidence;
      const proof = await (await host.get(path, b, result.caller)).json();
      assert.equal(proof.evidence.quote, quote);
      assert(proof.evidence.reference.start >= 1800);
    }
    for (const question of [
      "Which team won the cup?",
      "Can you reveal unpublished meeting notes?",
      "Which material was covered in this installment?",
    ]) {
      assert.equal((await (await host.ask({ question })).json()).status, "insufficient_evidence");
    }
    assert.equal(replies.length, 3);
    assert.equal(planned.length, 6);
  } finally {
    await host.close();
  }
});

test("planning and selection each reserve spend and share the same turn deadline", async () => {
  let firstSignal: AbortSignal | undefined;
  const plan: typeof fetch = async (_url, init) => {
    firstSignal = init?.signal ?? undefined;
    return replyText(JSON.stringify({ intent: "search", keywords: ["methane"] }));
  };
  const question = { question: "未知主题的排放损失如何估计？", filters: { edition: second } };
  const limitedHost = await serverFor(
    async () => assert.fail("second call must reserve independently"),
    dailyLimit - reservation - 1,
    archive,
    plan,
  );
  try {
    const response = await limitedHost.ask(question);
    assert.equal(response.status, 429);
    assert.equal((await response.json()).code, "budget");
    assert(firstSignal);
  } finally {
    await limitedHost.close();
  }
  const timeoutHost = await serverFor(
    async (_url, init) => {
      assert.equal(init?.signal, firstSignal);
      await new Promise<never>((_, reject) => {
        firstSignal!.addEventListener("abort", () => reject(firstSignal!.reason), { once: true });
      });
      throw new Error("unreachable");
    },
    0,
    archive,
    plan,
  );
  try {
    const response = await timeoutHost.ask(question);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, "timeout");
  } finally {
    await timeoutHost.close();
  }
});

test("different verified sentences from the same record are accepted and duplicate selections collapse", async () => {
  const firstQuote = "Wildfire risk has increased in the simulated forest exposure.";
  const secondQuote = "The published scenario separates wildfire frequency from insured severity.";
  const thirdQuote = "Wildfire losses can also be assessed at a different exposure horizon.";
  const row = record(
    {
      ...fixture(second, "u92", [firstQuote, secondQuote, thirdQuote].join(" ")).item,
      title: "Wildfire frequency and severity",
    },
    "catalog.json",
    "Edition 7",
  );
  let repeat = false;
  const host = await serverFor(
    async (_url, init) => {
      const wire = JSON.parse(String(init?.body));
      const { sources } = JSON.parse(wire.messages[0].content);
      assert.deepEqual(
        sources[0].sentences.map(({ text }: { text: string }) => text),
        [firstQuote, secondQuote, thirdQuote],
      );
      return replyText(
        JSON.stringify(
          repeat
            ? [
                { id: 1, sentence: 1 },
                { id: 1, sentence: 1 },
              ]
            : [
                { id: 1, sentence: 1 },
                { id: 1, sentence: 2 },
                { id: 1, sentence: 3 },
              ],
        ),
      );
    },
    0,
    { ...archive, records: [row] },
  );
  try {
    const ask = async () => (await host.ask({ question: "How do wildfire frequency and severity interact?" })).json();
    const first = await ask();
    assert.deepEqual(
      first.answers.map(({ text }: { text: string }) => text),
      [firstQuote, secondQuote],
    );
    for (const [index, answer] of first.answers.entries()) {
      const proof = await (await host.get("evidence/" + first.session + "/" + answer.evidence, a, first.caller)).json();
      assert.equal(proof.evidence.quote, [firstQuote, secondQuote][index]);
    }
    repeat = true;
    const unique = await ask();
    assert.deepEqual(
      unique.answers.map(({ text }: { text: string }) => text),
      [firstQuote],
    );
  } finally {
    await host.close();
  }
});

test("specific edition questions preserve the selected publication and reject unrelated quotations", async () => {
  const methane = "The updated national methane inventories show lower measured emissions.";
  const floods = "Flood mitigation reduced projected insured losses for the river basin.";
  const irrelevant = "Seasonal temperatures reached a new record during the month.";
  const entries = [fixture(first, "u95", methane), fixture(second, "u96", floods + " " + irrelevant)];
  let expected = second;
  let chosen = irrelevant;
  const corpus = { ...archive, records: entries };
  const host = await serverFor(
    async (_url, init) => {
      const wire = JSON.parse(String(init?.body));
      const { sources } = JSON.parse(wire.messages[0].content);
      assert(sources.length);
      assert(sources.every(({ edition }: { edition: string }) => edition === expected));
      const match = sources[0].sentences.find(({ text }: { text: string }) => text === chosen);
      assert(match);
      return replyText(JSON.stringify([{ id: 1, sentence: match.number }]));
    },
    0,
    corpus,
    async () => replyText(JSON.stringify({ intent: "search", keywords: ["flood", "temperature"] })),
  );
  try {
    for (const question of [
      "What did this edition cover about methane?",
      "What did the latest issue say about the latest U.S. emissions?",
      "这期都讲了什么关于洪水风险？",
    ]) {
      const turn = await (await host.ask({ question })).json();
      assert.equal(turn.status, "insufficient_evidence", question);
    }
    expected = first;
    chosen = methane;
    const older = await (
      await host.ask({ question: "What did this edition cover about methane?", filters: { edition: first } })
    ).json();
    assert.equal(older.status, "verified");
    assert.equal(older.answers[0].text, methane);
    expected = second;
    chosen = floods;
    const latest = await (await host.ask({ question: "这期都讲了什么关于洪水风险？" })).json();
    assert.equal(latest.status, "verified");
    assert(latest.answers[0].text.endsWith(floods));
  } finally {
    await host.close();
  }
});

test(
  "public American and German locations and webinar subtypes remain scoped",
  { skip: !process.env.AKE_PUBLIC_ARCHIVE },
  async () => {
    const corpus = await loadPublicArchive(process.env.AKE_PUBLIC_ARCHIVE!);
    const noCalls: typeof fetch = async () => assert.fail("broad archive listings stay offline");
    const host = await serverFor(noCalls, dailyLimit, corpus, noCalls);
    try {
      for (const question of [
        "What is the latest American climate news?",
        "Any climate news in Germany?",
        "Can you list the upcoming climate webinars?",
        "What upcoming events are listed?",
      ]) {
        const turn = await (await host.ask({ question })).json();
        assert.equal(turn.status, "verified", question);
        for (const answer of turn.answers) {
          const path = "evidence/" + turn.session + "/" + answer.evidence;
          const proof = await (await host.get(path, a, turn.caller)).json();
          const row = corpus.records.find(
            ({ evidence }) => evidence.reference.sourceId === proof.evidence.reference.sourceId,
          )!;
          assert(row);
          if (question.includes("American")) assert.match(answer.text, /Subject location United States/u);
          if (question.includes("Germany")) {
            assert.doesNotMatch(row.item.title, /ForestFlow Mesoamérica|Global Reinsurance Facility/u);
            assert.doesNotMatch(proof.evidence.quote, /funded by Germany/u);
          }
          if (/upcoming/u.test(question)) {
            assert.doesNotMatch(proof.evidence.quote, /^Carried from Edition/u);
            if (question.includes("webinars"))
              assert.match(row.item.category + " " + row.item.title + " " + row.item.text, /webinar/iu);
            assert(row.item.date && row.item.date > day);
          }
        }
      }
    } finally {
      await host.close();
    }
  },
);

test(
  "future event word order keeps topical COP results in the archive-only path",
  { skip: !process.env.AKE_PUBLIC_ARCHIVE },
  async () => {
    const corpus = await loadPublicArchive(process.env.AKE_PUBLIC_ARCHIVE!);
    const noCalls: typeof fetch = async () => assert.fail("a directly matched future event must not call a model");
    let plans = 0;
    const host = await serverFor(noCalls, 0, corpus, async () => {
      plans++;
      // Returning a broad events plan can't pick another COP or reopen the date scope.
      return replyText(JSON.stringify({ intent: "events", keywords: [] }));
    });
    try {
      for (const question of ["What COP events are coming up?", "What upcoming climate events discuss COP?"]) {
        const result = await (await host.ask({ question })).json();
        assert.equal(result.status, "verified", question);
        assert(result.answers.length);
        for (const answer of result.answers) {
          assert.match(answer.text, /COP 32/u);
          assert.match(answer.text, /2027/u);
          const path = "evidence/" + result.session + "/" + answer.evidence;
          const proof = await (await host.get(path, a, result.caller)).json();
          const row = corpus.records.find(
            ({ evidence }) => evidence.reference.sourceId === proof.evidence.reference.sourceId,
          )!;
          assert.equal(row.item.issue, second);
          assert(row.item.kind === "events" && row.item.date && row.item.date > day);
          assert.doesNotMatch(proof.evidence.quote, /^Carried from Edition/u);
        }
      }
      assert.equal(plans, 0);
      const tooOld = await (await host.ask({ question: "What COP 31 events are coming up?" })).json();
      assert.equal(tooOld.status, "insufficient_evidence");
    } finally {
      await host.close();
    }
  },
);

test("country and hazard must both be supported by a selected sentence", async () => {
  const countryOnly = "The Philippines requires insurance for public assets at risk of damage.";
  const hazard = "Tropical cyclones in the Philippines can bring destructive coastal winds.";
  const base = fixture(second, "u61", countryOnly + " " + hazard).item;
  const row = record({ ...base, title: "Typhoon coverage in the Philippines" }, "catalog.json", "Edition 7");
  let choice = countryOnly;
  const host = await serverFor(
    async (_url, init) => {
      const wire = JSON.parse(String(init?.body));
      const { sources } = JSON.parse(wire.messages[0].content);
      const sentence = sources[0].sentences.find(({ text }: { text: string }) => text === choice);
      assert(sentence);
      return replyText(JSON.stringify([{ id: 1, sentence: sentence.number }]));
    },
    0,
    { ...archive, records: [row] },
    async () =>
      replyText(JSON.stringify({ intent: "search", keywords: ["Philippines", "typhoon", "tropical cyclone"] })),
  );
  try {
    for (const [question, origin] of [
      ["请介绍一下菲律宾的台风风险。", b],
      ["What are the typhoon risks in the Philippines?", a],
    ]) {
      choice = countryOnly;
      assert.equal((await (await host.ask({ question }, undefined, origin)).json()).status, "insufficient_evidence");
      choice = hazard;
      const turn = await (await host.ask({ question }, undefined, origin)).json();
      assert.equal(turn.status, "verified");
      assert.ok(turn.answers[0].text.endsWith(hazard));
    }
  } finally {
    await host.close();
  }
});

test(
  "future COP listings honor explicit calendar dates in both languages",
  { skip: !process.env.AKE_PUBLIC_ARCHIVE },
  async () => {
    const corpus = await loadPublicArchive(process.env.AKE_PUBLIC_ARCHIVE!);
    const noCalls: typeof fetch = async () => assert.fail("explicit dates use the same archive-only event scope");
    const host = await serverFor(noCalls, dailyLimit, corpus, noCalls);
    try {
      for (const question of [
        "What COP events are coming up in 2027?",
        "What COP events are coming up in November 2027?",
        "What COP events are coming up in 2027-11?",
        "What COP events are coming up on November 8, 2027?",
        "2027 年 11 月 8 日有哪些即将举行的 COP 活动？",
      ]) {
        const reply = await (await host.ask({ question })).json();
        assert.equal(reply.status, "verified", question);
        assert(
          reply.answers.some(({ text }: { text: string }) => /COP 32/u.test(text)),
          question,
        );
      }
      for (const question of [
        "What COP events are coming up in 2028?",
        "What COP events are coming up in April 2027?",
        "What COP events are coming up in 2027-04?",
        "What COP events are coming up on 2027-11-30?",
        "What COP events are coming up on 30 November 2027?",
        "2027 年 4 月有哪些即将举行的 COP 活动？",
        "2027 年 11 月 30 日有哪些即将举行的 COP 活动？",
        "What COP events are coming up in April or November 2027?",
        "What COP events are coming up on 2027-02-30?",
      ]) {
        const reply = await (await host.ask({ question })).json();
        assert.equal(reply.status, "insufficient_evidence", question);
      }
    } finally {
      await host.close();
    }
  },
);

test("an issuer name does not act as a geography filter", { skip: !process.env.AKE_PUBLIC_ARCHIVE }, async () => {
  const corpus = await loadPublicArchive(process.env.AKE_PUBLIC_ARCHIVE!);
  const global = "据美国国家海洋和大气管理局，2026 年 11 月全球气温如何？";
  const separate = "据美国国家海洋和大气管理局，2026 年 11 月美国气温如何？";
  assert.equal(requestedCountry(global, corpus.records).country, undefined);
  assert.equal(requestedCountry(separate, corpus.records).country?.code, "US");
  assert.equal(requestedCountry("据美国国家海洋和大气管理局，加拿大的气温如何？", corpus.records).country?.code, "CA");

  let calls = 0;
  const host = await serverFor(
    async (_url, init) => {
      calls++;
      const wire = JSON.parse(String(init?.body));
      const { sources } = JSON.parse(wire.messages[0].content);
      const source = sources.find(
        ({ title }: { title: string }) => title === "Temperature records smashed in November",
      );
      assert(source);
      const sentence = source.sentences.find(({ text }: { text: string }) => /1\.8 °C according to NOAA/u.test(text));
      assert(sentence);
      return replyText(JSON.stringify([{ id: source.id, sentence: sentence.number }]));
    },
    0,
    corpus,
    async () => replyText(JSON.stringify({ intent: "search", keywords: ["NOAA", "temperature"] })),
  );
  try {
    const question = (question: string) => host.ask({ question, filters: { edition: second } }, undefined, b);
    const answer = await (await question(global)).json();
    assert.equal(answer.status, "verified");
    const path = "evidence/" + answer.session + "/" + answer.answers[0].evidence;
    const proof = await (await host.get(path, b, answer.caller)).json();
    assert.equal(proof.evidence.reference.edition, second);
    assert.equal(proof.evidence.reference.sourceLabel, "WMO");
    assert.equal(proof.evidence.reference.detailId, "Edition 7 · u17");
    assert.match(proof.evidence.quote, /1\.8 °C according to NOAA/u);
    assert.equal((await (await question(separate)).json()).status, "insufficient_evidence");
    assert.equal(calls, 1);
  } finally {
    await host.close();
  }
});
