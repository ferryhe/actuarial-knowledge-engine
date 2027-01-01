import { CalendarError, isDay, isDigest, readArchive } from "./archive.ts";
import type { ArchiveInput } from "./archive.ts";
import { alias, climateProfile, dateRole } from "./profile.ts";
export { climateProfile } from "./profile.ts";

type Period = keyof typeof climateProfile.periods;
type Edition = { mode: "all" } | { mode: "exact" | "as-known-by"; id: string };
type AsOf = string | { instant: string; timeZone: string };
type Filters = { source?: string; country?: string; category?: string };

export type QueryRequest = ArchiveInput & {
  version: 1;
  asOf: AsOf;
  edition?: Edition;
  period?: string;
  filters?: Filters;
  page?: number;
};

function requireRequest(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CalendarError("Invalid request: " + message, 2);
}

function allowedFields(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => fields.includes(key))
  );
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function localDay(asOf: AsOf): string {
  if (isDay(asOf)) return asOf;
  requireRequest(
    allowedFields(asOf, ["instant", "timeZone"]),
    "asOf must be a calendar day or an instant with a time zone",
  );
  const { instant, timeZone } = asOf;
  requireRequest(
    typeof instant === "string" &&
      isDay(instant.slice(0, 10)) &&
      /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(instant) &&
      Number.isFinite(Date.parse(instant)),
    "asOf instant must be an ISO date-time with a UTC offset",
  );
  requireRequest(nonempty(timeZone), "asOf instant requires a time zone");
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      calendar: "iso8601",
      numberingSystem: "latn",
    }).formatToParts(new Date(instant));
  } catch {
    throw new CalendarError("Invalid request: unknown time zone", 2);
  }
  const fields = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return fields.year.padStart(4, "0") + "-" + fields.month + "-" + fields.day;
}

function classify(
  entry: { date?: string; endDate?: string; dateLabel: string },
  day: string,
): "past" | "uncertain" | "upcoming" {
  if (/\b(SUPERSEDED|EXPIRED)\b/i.test(entry.dateLabel)) return "past";
  if (!entry.date) return "uncertain";
  return (entry.endDate ?? entry.date) < day ? "past" : "upcoming";
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export async function query_calendar(request: QueryRequest, base = process.cwd()) {
  requireRequest(
    allowedFields(request, [
      "version",
      "archiveDirectory",
      "catalogPath",
      "catalogSha256",
      "reconciliationSha256",
      "inputRevision",
      "asOf",
      "edition",
      "filters",
      "period",
      "page",
    ]) &&
      request.version === 1 &&
      nonempty(request.archiveDirectory) &&
      nonempty(request.catalogPath) &&
      isDigest(request.catalogSha256) &&
      isDigest(request.reconciliationSha256) &&
      nonempty(request.inputRevision),
    "expected version 1 and approved catalogue, handoff and revision",
  );
  const day = localDay(request.asOf);
  const edition = request.edition === undefined ? ({ mode: "all" } as const) : request.edition;
  requireRequest(
    allowedFields(edition, ["mode", "id"]) &&
      ((edition.mode === "all" && !Object.hasOwn(edition, "id")) ||
        ((edition.mode === "exact" || edition.mode === "as-known-by") && nonempty(edition.id))),
    "edition requires all, exact or as-known-by, with an ID for a scoped edition",
  );
  const rawPeriod = request.period === undefined ? "upcoming" : request.period;
  requireRequest(nonempty(rawPeriod), "period must be a supported value");
  const period = alias(rawPeriod, climateProfile.periods) as Period;
  requireRequest(Object.hasOwn(climateProfile.periods, period), "unknown period");
  const page = request.page === undefined ? 1 : request.page;
  const pageSize = climateProfile.pageSize;
  requireRequest(
    Number.isSafeInteger(page) && page >= 1 && page <= Math.floor(Number.MAX_SAFE_INTEGER / pageSize),
    "page must be a positive integer",
  );
  const filter = request.filters === undefined ? {} : request.filters;
  requireRequest(
    allowedFields(filter, ["source", "country", "category"]) && Object.values(filter).every(nonempty),
    "filters support nonempty category, source and country strings",
  );
  const filters = {
    category: filter.category === undefined ? null : alias(filter.category, climateProfile.categories).toUpperCase(),
    source: filter.source === undefined ? null : alias(filter.source, climateProfile.sources),
    country:
      filter.country === undefined
        ? null
        : alias(filter.country, { ZZ: [climateProfile.sourceCountry.ZZ, "全球 / 未分类"] }).toUpperCase(),
  };
  requireRequest(
    filters.country === null || /^[A-Z]{2}$/.test(filters.country),
    "country must be a source country code",
  );

  const archive = await readArchive(request, base);
  const target = edition.mode === "all" ? undefined : archive.editions.get(edition.id);
  requireRequest(edition.mode === "all" || target !== undefined, "unknown edition");
  const population = archive.history.flatMap((group) => {
    const version =
      edition.mode === "all"
        ? group.at(-1)
        : edition.mode === "exact"
          ? group.find((row) => row.entry.issue === edition.id)
          : group.findLast((row) => row.editionIndex <= target!.index);
    if (!version) return [];
    const { entry } = version;
    const category = entry.category || climateProfile.defaultCategory;
    if (
      (filters.category !== null && category.toUpperCase() !== filters.category) ||
      (filters.source !== null &&
        alias(entry.source, climateProfile.sources).toLowerCase() !== filters.source.toLowerCase()) ||
      (filters.country !== null && entry.country !== filters.country)
    )
      return [];
    const classification = classify(entry, day);
    const { role, field } = dateRole(entry, category);
    const endOnly = (role === "event-end" || role === "target-completion") && entry.endDate === undefined;
    const start = endOnly ? null : (entry.date ?? null);
    const end = (endOnly ? entry.date : entry.endDate) ?? null;
    const strictlyFuture = classification === "upcoming" && start !== null && start > day;
    return [{ ...version, category, classification, role, field, start, end, strictlyFuture }];
  });
  const periodTotals = { all: population.length, upcoming: 0, "strictly-future": 0, uncertain: 0, past: 0 };
  for (const row of population) {
    periodTotals[row.classification]++;
    if (row.strictlyFuture) periodTotals["strictly-future"]++;
  }
  const selected = population.filter(
    (row) => period === "all" || (period === "strictly-future" ? row.strictlyFuture : row.classification === period),
  );
  selected.sort(
    (a, b) =>
      (a.entry.date ?? "z").localeCompare(b.entry.date ?? "z", "en-US") ||
      a.entry.dateLabel.localeCompare(b.entry.dateLabel, "en-US") ||
      a.entry.title.localeCompare(b.entry.title, "en-US"),
  );

  const categories = new Map<string, number>();
  for (const { category } of selected) categories.set(category, (categories.get(category) ?? 0) + 1);
  const offset = (page - 1) * pageSize;
  const rows = selected.slice(offset, offset + pageSize).map((row) => {
    const { entry, evidence, role, field, start, end } = row;
    return {
      nativeKey: row.nativeKey,
      recordId: row.recordId,
      edition: entry.issue,
      title: entry.title,
      category: row.category,
      source: entry.source,
      sourceCountry: entry.country,
      period: row.classification,
      start,
      end,
      dateLabel: entry.dateLabel,
      dateRole: role,
      evidence: {
        sourceId: row.sourceId,
        archiveKey: evidence.archiveKey,
        input: evidence.input,
        field,
        page: evidence.page,
        endPage: evidence.endPage,
        urls: evidence.urls,
      },
    };
  });
  return {
    version: 1,
    profileVersion: climateProfile.version,
    input: {
      inputRevision: request.inputRevision,
      catalogSha256: request.catalogSha256,
      reconciliationSha256: request.reconciliationSha256,
      contentDigest: archive.contentDigest,
      outputDigests: archive.outputDigests,
    },
    localDay: day,
    edition,
    period,
    filters,
    page,
    pageSize,
    periodTotals,
    categoryTotals: Object.fromEntries([...categories].sort(([a], [b]) => compare(a, b))),
    selectedCount: selected.length,
    selectedNativeKeys: selected.map((row) => row.nativeKey),
    selectedRecordIds: selected.map((row) => row.recordId),
    rows,
  };
}
