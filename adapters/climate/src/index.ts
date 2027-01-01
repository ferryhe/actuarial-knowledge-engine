import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Record as ContractRecord, Source } from "../../../contracts/v1/src/index.ts";
import {
  checkRequest,
  curatedDates,
  entries,
  eventGroups,
  insights,
  invalid,
  openArchive,
  profiles,
  searchRows,
  sha256,
} from "./archive.ts";
import type { Companion, DateReview, Edition, Entry, ImportRequest, InputLocator, Profile } from "./archive.ts";

export type { ImportRequest } from "./archive.ts";

const kbId = "climate";
const namespace = "io.github.ferryhe.climate";
const pageSize = 15;
const entryFields = ["title", "text", "labels", "citation"] as const;
const profileFields = ["name", "original", "text"] as const;

// These bytes use the contracts/v1 wire encoding, also inside the standalone module verifier.
function encode(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(encode).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const fields = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(fields)
        .sort()
        .map((key) => JSON.stringify(key) + ":" + encode(fields[key]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

const canonical = (value: unknown) => encode(value) + "\n";
const digest = (value: unknown) => sha256(canonical(value));
const id = (nativeKey: string, revision: string) => digest([kbId, nativeKey, revision]);
const archiveKey = (item: { issue: string; ref: string }) => item.issue + "/" + item.ref;

type EventGroup = { groupIndex: number; recordIds: string[]; latestRecordId: string };
type Link =
  | { kind: "external"; recordId: string; url: string }
  | { kind: "curated-date"; recordId: string; asOf: string; review: DateReview; input: InputLocator }
  | { kind: "insight-companion"; companion: Companion; input: InputLocator }
  | { kind: "insight-briefing"; issue: string; introduction: string; input: InputLocator }
  | {
      kind: "insight-pick";
      issue: string;
      ref: string;
      section: "dates" | "updates";
      recordId: string;
      reason: string;
      input: InputLocator;
    };

function sourceFor(
  item: Entry | Profile,
  edition: Edition,
  inputRevision: string,
  revision: string,
  input: InputLocator,
): Source {
  const nativeKey = ("kind" in item ? "extract/" : "profile/") + archiveKey(item);
  const fields: Source["fields"] = {};
  const meta = { archiveKey: archiveKey(item), editionMonth: edition.month, page: item.page, input };
  let extensions: Source["extensions"];
  if ("kind" in item) {
    for (const field of entryFields) {
      if (item[field] !== undefined) fields[field] = { text: item[field], access: "public" };
    }
    extensions = {
      [namespace]: { ...meta, endPage: item.endPage, source: item.source, country: item.country, urls: item.urls },
    };
  } else {
    for (const field of profileFields) fields[field] = { text: item[field], access: "public" };
    extensions = { [namespace]: { ...meta, endPage: item.page, source: item.name, country: item.country, urls: [] } };
  }
  const source: Omit<Source, "digest"> = {
    kbId,
    id: id(nativeKey, revision),
    nativeKey,
    revision,
    inputRevision,
    edition: edition.issue,
    date: { status: "known", role: "source", precision: "month", value: edition.month },
    publication: "published",
    access: "public",
    qualifiers: [],
    fields,
    extensions,
  };
  return { ...source, digest: digest(source) };
}

async function assertFresh(output: string): Promise<void> {
  const exists = await lstat(output).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (exists) invalid("output", "requires a fresh path", 2);
}

export async function importArchive(request: ImportRequest, output: string, base = process.cwd()) {
  checkRequest(request);
  const target = resolve(output);
  await assertFresh(target);
  const { catalog, inputs, chunk, locator } = await openArchive(
    resolve(base, request.catalogPath),
    request.catalogSha256,
  );
  const editions = new Map(catalog.editions.map((edition) => [edition.issue, edition]));
  if (editions.size !== catalog.editions.length) invalid("catalog.json/editions", "duplicate edition");
  const records: ContractRecord[] = [];
  const sources: Source[] = [];
  const groups: EventGroup[] = [];
  const links: Link[] = [];
  const byKey = new Map<string, { id: string; kind: Entry["kind"] }>();
  const profilesSeen = new Set<string>();

  function retain(item: Entry, kind: Entry["kind"], input: InputLocator): string {
    const edition = editions.get(item.issue);
    const nativeKey = archiveKey(item);
    const at = input.path + input.pointer;
    if (!edition || item.kind !== kind) invalid(at, "record has unexpected edition or kind");
    if (byKey.has(nativeKey)) invalid(at, "duplicate archive key");
    const revision = digest(item);
    const source = sourceFor(item, edition, request.inputRevision, revision, input);
    const recordId = id(nativeKey, revision);
    const role = kind === "events" ? "effective" : "published";
    records.push({
      kbId,
      id: recordId,
      nativeKey,
      revision,
      sourceIds: [source.id],
      date: item.date ? { status: "known", role, precision: "day", value: item.date } : { status: "unknown", role },
      publication: "published",
      access: "public",
      qualifiers: [],
      extensions: {
        [namespace]: {
          entry: item,
          editionMonth: edition.month,
          originalDate: kind === "events" ? null : (item.date ?? null),
          eventPeriod: kind === "events" ? { start: item.date ?? null, end: item.endDate ?? null } : null,
        },
      },
    });
    sources.push(source);
    byKey.set(nativeKey, { id: recordId, kind });
    for (const url of item.urls) links.push({ kind: "external", recordId, url });
    return recordId;
  }

  function page(data: Entry[], offset: number, path: string, pointer: string): void {
    if (data.length !== Math.min(pageSize, catalog.rows.length - offset))
      invalid(path + pointer, "incorrect page length");
    for (const [i, item] of data.entries()) {
      const [edition, ref, source, day] = catalog.rows[offset + i];
      const indexedEdition = catalog.editions[edition];
      const indexedSource = catalog.sources[source];
      if (
        item.issue !== indexedEdition?.issue ||
        item.ref !== "u" + ref ||
        item.source !== indexedSource?.[0] ||
        item.country !== indexedSource?.[1] ||
        (item.date ?? "") !== day ||
        item.kind !== "updates"
      ) {
        invalid(path + pointer + "/" + i, "does not match catalog.json/rows/" + (offset + i));
      }
      retain(item, "updates", locator(path, pointer + "/" + i));
    }
  }

  const continuationPages = Math.max(0, Math.ceil(catalog.rows.length / pageSize) - 1);
  const pageKeys = Array.from({ length: continuationPages }, (_, i) => "page-" + (i + 1));
  const searchEditions = new Map(catalog.editions.map((edition, index) => ["search-" + edition.issue, index]));
  const allowedKeys = new Set([
    ...pageKeys,
    ...searchEditions.keys(),
    ...catalog.editions.map((edition) => "summary-" + edition.issue),
    "dates",
    "sources",
    "insight",
    "curated",
  ]);
  for (const key of Object.keys(catalog.files)) {
    if (!allowedKeys.has(key)) invalid("catalog.json/files/" + key, "unapproved chunk key");
  }

  page(catalog.first, 0, "catalog.json", "/first");
  for (const [i, key] of pageKeys.entries()) {
    const { data, path } = await chunk(key, entries);
    page(data, (i + 1) * pageSize, path, "");
  }

  const dates = await chunk("dates", eventGroups);
  for (const [groupIndex, group] of dates.data.entries()) {
    if (!group.length) invalid(dates.path + "/" + groupIndex, "empty event group");
    const recordIds = group.map((item, index) =>
      retain(item, "events", locator(dates.path, "/" + groupIndex + "/" + index)),
    );
    groups.push({ groupIndex, recordIds, latestRecordId: recordIds[recordIds.length - 1] });
  }

  let curatedCount: number | undefined;
  if (Object.hasOwn(catalog.files, "curated")) {
    const { data, path } = await chunk("curated", curatedDates);
    const latest = new Set(dates.data.map((group) => archiveKey(group.at(-1)!)));
    const rows = Object.entries(data.entries);
    for (const [key, review] of rows) {
      const pointer = "/entries/" + key.replace("/", "~1");
      const record = byKey.get(key);
      if (!record || !latest.has(key)) invalid(path + pointer, "review has no matching latest event");
      for (const update of review.updates ?? []) {
        if (byKey.get(update)?.kind !== "updates")
          invalid(path + pointer + "/updates", "review has no matching update");
      }
      links.push({ kind: "curated-date", recordId: record.id, asOf: data.asOf, review, input: locator(path, pointer) });
    }
    if (rows.length !== latest.size) invalid(path + "/entries", "missing review for a latest event");
    curatedCount = rows.length;
  }

  for (const edition of catalog.editions) {
    const { data, path } = await chunk("summary-" + edition.issue, entries);
    for (const [i, item] of data.entries()) {
      if (item.issue !== edition.issue) invalid(path + "/" + i, "summary edition mismatch");
      retain(item, "summary", locator(path, "/" + i));
    }
  }

  const publisher = await chunk("sources", profiles);
  for (const [i, profile] of publisher.data.entries()) {
    const edition = editions.get(profile.issue);
    const key = archiveKey(profile);
    if (!edition || profilesSeen.has(key)) invalid(publisher.path + "/" + i, "unknown edition or duplicate profile");
    profilesSeen.add(key);
    sources.push(sourceFor(profile, edition, request.inputRevision, digest(profile), locator(publisher.path, "/" + i)));
  }

  const insight = await chunk("insight", insights);
  for (const [i, selected] of insight.data.entries.entries()) {
    const record = byKey.get(archiveKey(selected));
    if (!record || record.kind !== selected.kind || record.kind === "summary") {
      invalid(insight.path + "/entries/" + i, "selection has no matching update or event");
    }
  }
  let insightPicks = 0;
  for (const [i, briefing] of insight.data.briefings.entries()) {
    const pointer = "/briefings/" + i;
    if (!editions.has(briefing.issue)) invalid(insight.path + pointer, "unknown briefing edition");
    links.push({
      kind: "insight-briefing",
      issue: briefing.issue,
      introduction: briefing.introduction,
      input: locator(insight.path, pointer),
    });
    for (const section of ["dates", "updates"] as const) {
      for (const [j, pick] of briefing[section].entries()) {
        const location = pointer + "/" + section + "/" + j;
        const record = byKey.get(archiveKey({ issue: briefing.issue, ref: pick.ref }));
        if (!record || record.kind !== (section === "dates" ? "events" : "updates")) {
          invalid(insight.path + location, "pick has no matching record in its edition and section");
        }
        links.push({
          kind: "insight-pick",
          issue: briefing.issue,
          section,
          ref: pick.ref,
          reason: pick.reason,
          recordId: record.id,
          input: locator(insight.path, location),
        });
        insightPicks++;
      }
    }
  }

  const companionEditions = new Set<string>();
  for (const [i, companion] of (insight.data.companions ?? []).entries()) {
    const pointer = "/companions/" + i;
    if (companionEditions.has(companion.issue)) invalid(insight.path + pointer, "duplicate companion edition");
    companionEditions.add(companion.issue);
    if (!insight.data.briefings.some(({ issue }) => issue === companion.issue)) {
      invalid(insight.path + pointer, "companion has no matching briefing");
    }
    for (const { entries } of companion.sections) {
      for (const { ref } of entries) {
        if (!insight.data.entries.some((item) => item.issue === companion.issue && item.ref === ref)) {
          invalid(insight.path + pointer, "companion pick has no matching update or event");
        }
      }
    }
    links.push({ kind: "insight-companion", companion, input: locator(insight.path, pointer) });
  }

  for (const [key, edition] of searchEditions) {
    if (!Object.hasOwn(catalog.files, key)) continue;
    const { data, path } = await chunk(key, searchRows);
    const seen = new Set<number>();
    for (const [i, [position]] of data.entries()) {
      if (catalog.rows[position]?.[0] !== edition || seen.has(position)) {
        invalid(path + "/" + i, "search position does not match its edition or is repeated");
      }
      seen.add(position);
    }
  }

  const eventVersions = dates.data.reduce((total, group) => total + group.length, 0);
  const counts = {
    editions: editions.size,
    updates: catalog.rows.length,
    inlineRows: catalog.first.length,
    continuationPages,
    eventVersions,
    eventGroups: groups.length,
    multiVersionGroups: groups.filter((group) => group.recordIds.length > 1).length,
    summaries: records.length - catalog.rows.length - eventVersions,
    sourceProfiles: publisher.data.length,
    insightBriefings: insight.data.briefings.length,
    insightPicks,
    ...(curatedCount !== undefined && { curatedDates: curatedCount }),
    ...(insight.data.companions && { insightCompanions: insight.data.companions.length }),
  };
  const payloads = {
    "records.jsonl": records.map(canonical).join(""),
    "sources.jsonl": sources.map(canonical).join(""),
    "event-groups.jsonl": groups.map(canonical).join(""),
    "links.jsonl": links.map(canonical).join(""),
  };
  const outputs = Object.fromEntries(Object.entries(payloads).map(([file, bytes]) => [file, sha256(bytes)]));
  const reconciled = { version: 1, kbId, inputRevision: request.inputRevision, counts, inputs, outputs };
  const reconciliation = { ...reconciled, contentDigest: digest(reconciled) };
  await mkdir(dirname(target), { recursive: true });
  const stage = await mkdtemp(join(dirname(target), ".climate-"));
  try {
    for (const [file, bytes] of Object.entries(payloads)) await writeFile(join(stage, file), bytes);
    await writeFile(join(stage, "reconciliation.json"), canonical(reconciliation));
    await assertFresh(target);
    await rename(stage, target);
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
  return reconciliation;
}
