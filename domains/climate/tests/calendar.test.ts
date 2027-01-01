import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { query_calendar } from "../src/index.ts";
import type { QueryRequest } from "../src/index.ts";
import { dateRole } from "../src/profile.ts";

const fixtures = fileURLToPath(new URL("../fixtures/", import.meta.url));
const request: QueryRequest = JSON.parse(await readFile(join(fixtures, "query-calendar.json"), "utf8"));
const query = (overrides: Partial<QueryRequest> = {}) => query_calendar({ ...request, ...overrides }, fixtures);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

test("classifies ongoing, ending-today, future, closed and incomplete dates", async () => {
  const upcoming = await query();
  assert.deepEqual(upcoming.selectedNativeKeys, [
    "2026-11-6a/e1",
    "2026-11-6a/e7",
    "2026-11-6a/e3",
    "2026-11-6a/e4",
    "2026-11-6a/e5",
    "2026-11-6a/e6",
  ]);
  assert.deepEqual(upcoming.periodTotals, { all: 8, upcoming: 6, "strictly-future": 4, uncertain: 1, past: 1 });
  assert.equal(upcoming.categoryTotals.DEADLINE, 2);
  assert.deepEqual(
    (await query({ period: "strictly-future" })).selectedNativeKeys,
    upcoming.selectedNativeKeys.slice(2),
  );
  assert.deepEqual((await query({ period: "past" })).selectedNativeKeys, ["2026-11-6a/e2"]);
  assert.deepEqual((await query({ period: "日期不确定" })).selectedNativeKeys, ["2026-10-5/e1"]);
});

test("projects exact editions and catalogue cutoffs before filtering", async () => {
  const day = { asOf: "2026-12-05", period: "all" };
  const first = await query({ ...day, edition: { mode: "as-known-by", id: "2026-10-4a" } });
  assert.deepEqual(first.selectedNativeKeys, ["2026-10-4a/e1", "2026-10-4a/e2"]);
  assert.deepEqual((await query({ ...day, edition: { mode: "exact", id: "2026-10-5" } })).selectedNativeKeys, [
    "2026-10-5/e3",
    "2026-10-5/e1",
  ]);
  assert.deepEqual((await query({ ...day, edition: { mode: "as-known-by", id: "2026-10-5" } })).selectedNativeKeys, [
    "2026-10-5/e5",
    "2026-10-4a/e2",
    "2026-10-5/e1",
  ]);
  assert.deepEqual(
    (await query({ ...day, filters: { source: "Old Board", category: "DEADLINE", country: "GB" } })).selectedNativeKeys,
    [],
  );
  const historical = await query({ ...day, edition: { mode: "exact", id: "2026-10-4a" }, period: "upcoming" });
  assert.deepEqual(historical.selectedNativeKeys, ["2026-10-4a/e2"]);
});

test("changes the local calendar day at midnight independently of the edition", async () => {
  const timeZone = "America/New_York";
  const before = await query({ asOf: { instant: "2026-12-15T04:59:59Z", timeZone } });
  const after = await query({ asOf: { instant: "2026-12-15T05:00:00Z", timeZone } });
  assert.equal(before.localDay, "2026-12-14");
  assert.equal(after.localDay, "2026-12-15");
  assert.deepEqual(
    before.selectedNativeKeys.filter((key) => !after.selectedNativeKeys.includes(key)),
    ["2026-11-6a/e1"],
  );
  assert.ok(after.selectedNativeKeys.includes("2026-11-6a/e7"));
  await assert.rejects(query({ asOf: "2026-02-29" }), /calendar day/);
  await assert.rejects(query({ asOf: { instant: "2026-12-15T05:00:00", timeZone } }), /offset/);
});

test("preserves sourced date roles and interprets bilingual aliases and source countries", async () => {
  const upcoming = await query();
  assert.deepEqual(Object.fromEntries(upcoming.rows.map((row) => [row.nativeKey, row.dateRole])), {
    "2026-11-6a/e1": "event-start",
    "2026-11-6a/e7": "confirmed-start",
    "2026-11-6a/e3": "consultation-close",
    "2026-11-6a/e4": "proposed-effective-date",
    "2026-11-6a/e5": "registration-close",
    "2026-11-6a/e6": "confirmed-effective-date",
  });
  const filtered = await query({ filters: { source: "欧洲财务报告咨询组", category: "截止日期", country: "be" } });
  assert.deepEqual(filtered.selectedNativeKeys, ["2026-11-6a/e3"]);
  const row = filtered.rows[0];
  assert.equal(row.evidence.field, "title");
  assert.equal(row.evidence.input.pointer, "/4/0");
  assert.deepEqual(row.evidence.urls, []);
  assert.deepEqual((await query({ filters: { country: "Global / Unclassified" } })).selectedNativeKeys, [
    "2026-11-6a/e7",
  ]);
});

test("distinguishes feedback deadlines and undated watches from event starts", async () => {
  const deadline = { date: "2026-12-04", dateLabel: "4 December", text: "" };
  const watch = { title: "Example calendar retained as a watch", dateLabel: "17–18 Mar and 5–6 Apr 2027", text: "" };
  const cases = [
    [
      dateRole({ ...deadline, title: "Example public comment closes — draft disclosure" }, "DEADLINE"),
      { role: "consultation-close", field: "title" },
    ],
    [
      dateRole({ ...deadline, title: "Example matrix — stakeholder feedback closes" }, "DEADLINE"),
      { role: "consultation-close", field: "title" },
    ],
    [
      dateRole({ ...deadline, title: "Annual report due — reporting obligation, not a consultation" }, "DEADLINE"),
      { role: "deadline", field: "dateLabel" },
    ],
    [dateRole(watch, "WATCH"), { role: "watch", field: "dateLabel" }],
    [
      dateRole({ ...watch, date: "2027-03-17", text: "Organiser-confirmed. The meeting is set." }, "WATCH"),
      { role: "confirmed-start", field: "text" },
    ],
  ];
  assert.deepEqual(
    cases.map(([actual]) => actual),
    cases.map(([, expected]) => expected),
  );
  const { rows } = await query({ period: "uncertain" });
  assert.equal(rows[0].start, null);
  assert.equal(rows[0].dateRole, "watch");
});

test("sourced confirmations distinguish dates from venue and tentative schedules", () => {
  const common = { date: "2035-04-14", title: "Example public meeting", dateLabel: "14–16 April 2035" };
  const expected = { role: "confirmed-start", field: "text" };
  for (const text of [
    "Dates now organiser-confirmed. The official event schedule lists 14–16 April.",
    'Confirmed by decision 12, which states the meeting "will take place from 14 to 16 April."',
    'Decided, not merely recommended — decision 12 states the meeting "will take place from Monday, 14 April to 16 April."',
    "Dates now fixed. The official schedule gives 14–16 April. It does not name the venue.",
    "Dates and host both fixed. The decision sets 14–16 April.",
    'The secretary’s official invitation states the resumed meeting "will take place virtually from 14 to 16 April."',
    "The organizer’s roadmap fixes 14–16 April for the conference week. It does not give a separate board date.",
    'The organiser’s page states "the forum has been moved to April 14–16, 2035."',
  ])
    assert.deepEqual(dateRole({ ...common, text }, "EVENT"), expected, text);

  for (const text of [
    "Venue corrected. The announcement confirms the venue and gives only the month.",
    "Organiser-confirmed venue, with dates available only on a third-party listing.",
    "The official listing gives 14–16 April, but a second listing differs and the start remains unconfirmed.",
    "Confirmed by decision 12, which names the venue. The date has not been confirmed.",
  ])
    assert.deepEqual(dateRole({ ...common, text }, "EVENT"), { role: "event-start", field: "dateLabel" }, text);

  assert.deepEqual(dateRole({ ...common, date: undefined, text: "Dates now fixed. The month is April." }, "WATCH"), {
    role: "watch",
    field: "dateLabel",
  });
});

test("regulatory application to a cohort has a separate date role", () => {
  const common = { date: "2035-07-18", dateLabel: "18 July 2035", text: "" };
  const examples = [
    ["Example Reporting Regulation starts to apply — medium operators", "application-start", "title"],
    [
      "Example Reporting Regulation applies to small operators established before the cutoff",
      "application-start",
      "title",
    ],
    ["Example Reporting Regulation enters into force", "confirmed-effective-date", "title"],
    ["Example Reporting Regulation — proposed effective date", "proposed-effective-date", "title"],
    ["Draft Reporting Regulation applies to medium operators under the proposal", "deadline", "dateLabel"],
    ["Example grant — applications close", "deadline", "dateLabel"],
    ["Example disclosure draft — public comment closes", "consultation-close", "title"],
    ["Annual reports are due", "deadline", "dateLabel"],
  ] as const;
  for (const [title, role, field] of examples) {
    assert.deepEqual(dateRole({ ...common, title }, "DEADLINE"), { role, field }, title);
  }
  const controlRoles = [
    dateRole({ ...common, title: "Draft disclosure regulation enters into force if adopted" }, "DEADLINE"),
    dateRole({ ...common, title: "Webinar: How the new regulation applies to small companies" }, "WEBINAR"),
  ];
  assert.deepEqual(controlRoles, [
    { role: "deadline", field: "dateLabel" },
    { role: "event-start", field: "dateLabel" },
  ]);
  assert.deepEqual(
    dateRole(
      {
        ...common,
        title: "Webinar: When the disclosure regulation enters into force",
        text: "The webinar takes place on 18 July.",
      },
      "WEBINAR",
    ),
    { role: "event-start", field: "dateLabel" },
  );
  assert.deepEqual(
    dateRole(
      {
        ...common,
        title: "Example disclosure regulation",
        dateLabel: "18 July (confirmed effective date)",
      },
      "EVENT",
    ),
    { role: "confirmed-effective-date", field: "dateLabel" },
  );
  assert.deepEqual(
    dateRole({ ...common, title: "Market renewal (distinct from the Regulation effective date)" }, "EVENT"),
    { role: "event-start", field: "dateLabel" },
  );
});

test("role evidence identifies the record's date and the corrected schedule", () => {
  const entry = { date: "2036-05-08", dateLabel: "8–10 May 2036", title: "Example workshop", text: "" };
  const start = { role: "event-start", field: "dateLabel" };
  const confirmed = { role: "confirmed-start", field: "text" };
  const examples = [
    {
      patch: {
        text: "Corrected from the earlier dates of 2–4 May, verified against the official meeting page and independent coverage.",
      },
      category: "EVENT",
      want: confirmed,
    },
    {
      patch: {
        text: "Venue corrected from the earlier listing, verified against the official meeting page. The dates come from a mirror.",
      },
      category: "EVENT",
      want: start,
    },
    {
      patch: { text: "The workshop examines a decision that states another meeting will take place from 22 May." },
      category: "EVENT",
      want: start,
    },
    {
      patch: {
        text: "The workshop reviews the official invitation, which states the next meeting will take place from 22 May.",
      },
      category: "EVENT",
      want: start,
    },
    {
      patch: {
        title: "Webinar: What the regulation’s proposed effective date means",
        text: "The proposal mentions 1 April. The webinar begins on 8 May.",
      },
      category: "WEBINAR",
      want: start,
    },
    { patch: { title: "Webinar: when the consultation opens" }, category: "WEBINAR", want: start },
    { patch: { title: "Workshop: how to prepare before public comments are due" }, category: "EVENT", want: start },
    {
      patch: { title: "Seminar: what to do if registration closes before your travel date" },
      category: "EVENT",
      want: start,
    },
    {
      patch: { title: "Webinar: what the confirmed start of the next summit means" },
      category: "WEBINAR",
      want: start,
    },
    { patch: { dateLabel: "8 May (registration deadline 5 May)" }, category: "EVENT", want: start },
    { patch: { dateLabel: "8 May (proposed effective date 1 April)" }, category: "WEBINAR", want: start },
    {
      patch: { title: "Example proposed rule — proposed effective date" },
      category: "LAUNCH",
      want: { role: "proposed-effective-date", field: "title" },
    },
    {
      patch: { dateLabel: "8 May (proposed effective date)" },
      category: "EVENT",
      want: { role: "proposed-effective-date", field: "dateLabel" },
    },
    {
      patch: { title: "Public comment deadline" },
      category: "DEADLINE",
      want: { role: "consultation-close", field: "title" },
    },
    {
      patch: { title: "Consultation opens" },
      category: "DEADLINE",
      want: { role: "consultation-open", field: "title" },
    },
    {
      patch: { title: "Example panel — confirmed start" },
      category: "EVENT",
      want: { role: "confirmed-start", field: "title" },
    },
  ];
  assert.deepEqual(
    examples.map(({ patch, category }) => dateRole({ ...entry, ...patch }, category)),
    examples.map(({ want }) => want),
  );
});

test("uses a closing date only as the end of its own event", async (t) => {
  const date = { date: "2035-08-10", dateLabel: "10 August 2035", text: "" };
  const roles = [
    ["Example conference closes, South Hall", "EVENT", "event-end"],
    ["Example flood season ends", "WATCH", "event-end"],
    ["Example flood season ends", "PUBLICATION", "publication"],
    ["Example conference closes (South Hall)", "DEADLINE", "event-end"],
    ["Example forum — grant applications close", "DEADLINE", "deadline"],
    ["Example summit — call for event proposals closes", "DEADLINE", "deadline"],
    ["Call for proposals for COP31 closes", "DEADLINE", "deadline"],
    ["Registration window for the Example Conference closes", "DEADLINE", "deadline"],
    ["Example forum consultation closes", "DEADLINE", "consultation-close"],
    ["Webinar: when the flood season ends", "WEBINAR", "event-start"],
    ["Example workshop on when the flood season ends", "EVENT", "event-start"],
  ];
  assert.deepEqual(
    roles.map(([title, category]) => dateRole({ ...date, title }, category).role),
    roles.map(([, , role]) => role),
  );

  const scratch = await mkdtemp(join(tmpdir(), "climate-end-role-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await cp(join(fixtures, "example"), scratch, { recursive: true });
  const recordsPath = join(scratch, "records.jsonl");
  const records = (await readFile(recordsPath, "utf8"))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  for (const record of records) {
    const entry = record.extensions["io.github.ferryhe.climate"].entry;
    if (["2026-11-6a/e1", "2026-11-6a/e3"].includes(record.nativeKey)) {
      entry.title = "Example conference closes";
    }
    if (record.nativeKey === "2026-11-6a/e4") {
      entry.title = "Example assessment — target completion";
      entry.category = "PUBLICATION";
      entry.dateLabel = "1 February 2027";
    }
  }
  const recordsBytes = records.map((record) => JSON.stringify(record) + "\n").join("");
  await writeFile(recordsPath, recordsBytes);
  const manifestPath = join(scratch, "reconciliation.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.outputs["records.jsonl"] = sha(recordsBytes);
  const manifestBytes = JSON.stringify(manifest);
  await writeFile(manifestPath, manifestBytes);
  const overrides = { archiveDirectory: scratch, reconciliationSha256: sha(manifestBytes) };

  const regular = await query();
  const closing = await query(overrides);
  assert.deepEqual(closing.selectedNativeKeys, regular.selectedNativeKeys);
  assert.deepEqual(closing.periodTotals, {
    ...regular.periodTotals,
    "strictly-future": regular.periodTotals["strictly-future"] - 2,
  });
  const dates = (id: string) => {
    const row = closing.rows.find((candidate) => candidate.nativeKey === id)!;
    return [row.dateRole, row.start, row.end, row.evidence.field, row.category];
  };
  assert.deepEqual(dates("2026-11-6a/e1"), ["event-end", "2026-12-12", "2026-12-14", "title", "EVENT"]);
  assert.deepEqual(dates("2026-11-6a/e3"), ["event-end", null, "2027-01-19", "title", "DEADLINE"]);
  assert.deepEqual(dates("2026-11-6a/e4"), ["target-completion", null, "2027-02-01", "title", "PUBLICATION"]);
  const normalStrict = await query({ period: "strictly-future" });
  const strict = await query({ ...overrides, period: "strictly-future" });
  assert.deepEqual(
    strict.selectedNativeKeys,
    normalStrict.selectedNativeKeys.filter((key) => !["2026-11-6a/e3", "2026-11-6a/e4"].includes(key)),
  );
  assert.equal(strict.selectedCount, normalStrict.selectedCount - 2);
  assert.equal(strict.periodTotals["strictly-future"], strict.selectedNativeKeys.length);
  const beforeInterval = await query({ ...overrides, asOf: "2026-12-11", period: "strictly-future" });
  assert.ok(beforeInterval.selectedNativeKeys.includes("2026-11-6a/e1"));
  assert.ok(!beforeInterval.selectedNativeKeys.includes("2026-11-6a/e3"));
  assert.equal(beforeInterval.rows.find((row) => row.nativeKey === "2026-11-6a/e1")?.start, "2026-12-12");
});

test("preserves an explicit ending role for a partial date", () => {
  const watch = { dateLabel: "2038 (annual session)", text: "" };
  assert.deepEqual(dateRole({ ...watch, title: "Example global stocktake concludes" }, "WATCH"), {
    role: "event-end",
    field: "title",
  });
  assert.deepEqual(dateRole({ ...watch, title: "Example conference concludes" }, "WATCH"), {
    role: "event-end",
    field: "title",
  });
  assert.deepEqual(dateRole({ ...watch, title: "Example topics to watch" }, "WATCH"), {
    role: "watch",
    field: "dateLabel",
  });
});

test("honors publication records that describe other milestones", () => {
  const date = { date: "2035-06-18", dateLabel: "18 June 2035", text: "" };
  const deadline =
    "The decision requires the panel to submit its report to the secretariat no later than four weeks before the next session.";
  const cases = [
    [
      {
        ...date,
        title: "Example coalition programme at Regional Congress",
        text: "Sessions on the report released earlier.",
      },
      { role: "event-start", field: "title" },
    ],
    [
      { ...date, title: "Example coalition programme at Regional Congress published" },
      { role: "publication", field: "dateLabel" },
    ],
    [
      { ...date, title: "Example briefing published, with live webinar", text: deadline },
      { role: "publication", field: "dateLabel" },
    ],
    [
      {
        title: "Example panel final outputs",
        dateLabel: "On or before the approximate date — DERIVED DATE",
        text: deadline,
      },
      { role: "deadline", field: "text" },
    ],
    [
      { ...date, title: "Example policy assessment — target completion" },
      { role: "target-completion", field: "title" },
    ],
  ] as const;
  assert.deepEqual(
    cases.map(([entry]) => dateRole(entry, "PUBLICATION")),
    cases.map(([, want]) => want),
  );
});

test("binds an expert review opening to its own complete review window", () => {
  const title = "Example physical sciences First Order Draft Expert Review";
  const window = {
    title,
    date: "2036-05-08",
    endDate: "2036-06-13",
    dateLabel: "8 May–13 June",
    text: "Qualified experts may register.",
  };
  const examples = [
    [{}, "REVIEW", "expert-review-open", "title"],
    [{ endDate: undefined }, "REVIEW", "event-start", "dateLabel"],
    [{ endDate: "2036-05-07" }, "REVIEW", "event-start", "dateLabel"],
    [{ title: "Ordinary planning review meeting" }, "REVIEW", "event-start", "dateLabel"],
    [{ title: "Meeting about the draft expert review" }, "REVIEW", "event-start", "dateLabel"],
    [{ title: "Webinar about the draft expert review" }, "WEBINAR", "event-start", "dateLabel"],
    [{ title: title + " — registration closes" }, "DEADLINE", "registration-close", "title"],
    [{ title: title + " closes" }, "DEADLINE", "consultation-close", "title"],
  ] as const;
  assert.deepEqual(
    examples.map(([overrides, category]) => dateRole({ ...window, ...overrides }, category)),
    examples.map(([, , role, field]) => ({ role, field })),
  );
});

test("rejects missing and corrupt handoffs and checks mappings even with an approved digest", async (t) => {
  await assert.rejects(query({ archiveDirectory: "missing" }), /reconciliation.json.*unavailable/);
  const scratch = await mkdtemp(join(tmpdir(), "climate-query-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await cp(join(fixtures, "example"), scratch, { recursive: true });
  const groupsPath = join(scratch, "event-groups.jsonl");
  const originalGroups = await readFile(groupsPath, "utf8");
  await writeFile(groupsPath, originalGroups + "\n");
  await assert.rejects(query({ archiveDirectory: scratch }), /event-groups.jsonl.*digest/);

  const manifestPath = join(scratch, "reconciliation.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const groups = originalGroups
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  groups[0].recordIds[0] = groups[1].recordIds[0];
  const tamperedGroups = groups.map((group) => JSON.stringify(group) + "\n").join("");
  await writeFile(groupsPath, tamperedGroups);
  manifest.outputs["event-groups.jsonl"] = sha(tamperedGroups);
  const tamperedManifest = JSON.stringify(manifest);
  await writeFile(manifestPath, tamperedManifest);
  await assert.rejects(
    query({ archiveDirectory: scratch, reconciliationSha256: sha(tamperedManifest) }),
    /event source mapping/,
  );
});

test("writes identical receipts and cannot update the schema or evaluation corpus from source text", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "climate-query-cli-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const schema = "wiki/_schema.md";
  const cases = "eval/pilot/cases.json";
  for (const file of [schema, cases]) {
    await mkdir(dirname(join(scratch, file)), { recursive: true });
    await writeFile(join(scratch, file), "frozen sentinel\n");
  }
  for (const directory of ["first", "second"]) {
    const processResult = spawnSync(
      process.execPath,
      [cli, "query-calendar", "--request", join(fixtures, "query-calendar.json"), "--out", directory],
      { cwd: scratch, encoding: "utf8" },
    );
    assert.equal(processResult.status, 0, processResult.stderr);
    const result = JSON.parse(processResult.stdout);
    assert.equal(result.status, "ok");
    assert.equal(result.receipt, "query-receipt.json");
    assert.equal(result.sha256, sha(await readFile(join(scratch, directory, result.receipt), "utf8")));
  }
  assert.deepEqual(
    await readFile(join(scratch, "first/query-receipt.json")),
    await readFile(join(scratch, "second/query-receipt.json")),
  );
  for (const file of [schema, cases]) {
    assert.equal(await readFile(join(scratch, file), "utf8"), "frozen sentinel\n");
  }

  const missing = join(scratch, "missing.json");
  await writeFile(missing, JSON.stringify({ ...request, archiveDirectory: "unavailable" }));
  const failed = spawnSync(process.execPath, [cli, "query-calendar", "--request", missing, "--out", "failed"], {
    cwd: scratch,
    encoding: "utf8",
  });
  assert.equal(failed.status, 3);
  assert.equal(JSON.parse(failed.stdout).receipt, null);
  await assert.rejects(readFile(join(scratch, "failed/query-receipt.json")), { code: "ENOENT" });
  for (const args of [["--unknown"], ["--request", join(fixtures, "query-calendar.json"), "--out", "first"]]) {
    const invalid = spawnSync(process.execPath, [cli, "query-calendar", ...args], { cwd: scratch, encoding: "utf8" });
    assert.equal(invalid.status, 2);
    assert.equal(JSON.parse(invalid.stdout).receipt, null);
  }
});
