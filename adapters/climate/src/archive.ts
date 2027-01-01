import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

export type ImportRequest = { version: 1; catalogPath: string; inputRevision: string; catalogSha256: string };
export type Edition = { issue: string; label: string; month: string };
type Kind = "updates" | "events" | "summary";
type SummaryLink = { title: string; url: string; related?: boolean };
type SummarySection = { start: number; links: SummaryLink[] };
type Metric = { value: string; label: string };
export type Entry = {
  issue: string;
  ref: string;
  kind: Kind;
  source: string;
  country: string;
  title: string;
  text: string;
  host: string;
  dateLabel: string;
  date?: string;
  endDate?: string;
  category: string;
  number?: number;
  urls: string[];
  metrics: Metric[];
  labels?: string;
  citation?: string;
  page: number;
  endPage: number;
  via?: string;
  summaryLinks?: SummarySection[];
};
export type Profile = {
  issue: string;
  ref: string;
  name: string;
  country: string;
  page: number;
  original: string;
  text: string;
};
type Pick = { ref: string; reason: string };
type Briefing = { issue: string; introduction: string; dates: Pick[]; updates: Pick[] };
type CompanionSection = { title: string; entries: Pick[]; note?: string };
export type Companion = { issue: string; introduction: string; sections: CompanionSection[] };
export type Insight = { briefings: Briefing[]; entries: Entry[]; companions?: Companion[] };
export type DateReview = {
  status: string;
  category: string;
  note?: string;
  until?: string;
  date?: string;
  endDate?: string;
  dateLabel?: string;
  title?: string;
  updates?: string[];
  url?: string;
};
type Curated = { asOf: string; entries: Record<string, DateReview> };
type Catalog = {
  version: number;
  editions: Edition[];
  sources: [string, string][];
  rows: [number, number, number, string][];
  first: Entry[];
  files: Record<string, string>;
};
export type InputFile = { sha256: string; jsonSha256: string };
export type InputLocator = { path: string; sha256: string; pointer: string };

type Check = (value: unknown, at: string) => void;
type Checks<T> = { [K in keyof T]-?: Check };

export class ArchiveError extends Error {
  readonly exitCode: 2 | 3;

  constructor(at: string, reason: string, exitCode: 2 | 3 = 3) {
    super(at + ": " + reason);
    this.exitCode = exitCode;
  }
}

export function invalid(at: string, reason: string, exitCode?: 2 | 3): never {
  throw new ArchiveError(at, reason, exitCode);
}

function object<T extends object>(
  value: unknown,
  at: string,
  fields: Checks<T>,
  optional: (keyof T)[] = [],
): asserts value is T {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(at, "expected an object");
  const data = value as Record<string, unknown>;
  for (const field of Object.keys(data)) {
    if (!Object.hasOwn(fields, field)) invalid(at + "/" + field, "unapproved field");
  }
  for (const [field, check] of Object.entries<Check>(fields)) {
    if (Object.hasOwn(data, field)) check(data[field], at + "/" + field);
    else if (!optional.includes(field as keyof T)) invalid(at + "/" + field, "required field missing");
  }
}

function list<T>(value: unknown, at: string, check: Check): T[] {
  if (!Array.isArray(value)) invalid(at, "expected an array");
  value.forEach((item, i) => check(item, at + "/" + i));
  return value as T[];
}

function tuple(value: unknown, at: string, ...checks: Check[]): void {
  if (!Array.isArray(value) || value.length !== checks.length) invalid(at, "invalid tuple");
  checks.forEach((check, i) => check(value[i], at + "/" + i));
}

function text(value: unknown, at: string): asserts value is string {
  if (typeof value !== "string" || !value.isWellFormed()) invalid(at, "expected a valid Unicode string");
}

function match(pattern: RegExp): Check {
  return (value, at) => {
    text(value, at);
    if (!pattern.test(value)) invalid(at, "invalid string format");
  };
}

const key = match(/^[a-z0-9][a-z0-9-]*$/);
const month = match(/^\d{4}-(0[1-9]|1[0-2])$/);
const country = match(/^[A-Z]{2}$/);

function day(value: unknown, at: string): void {
  text(value, at);
  const time = Date.parse(value);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(time) ||
    new Date(time).toISOString().slice(0, 10) !== value
  )
    invalid(at, "invalid calendar day");
}

function integer(value: unknown, at: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    invalid(at, "expected a nonnegative integer");
}

function url(value: unknown, at: string): void {
  text(value, at);
  if (!/^https?:\/\/\S+$/i.test(value) || !URL.canParse(value)) invalid(at, "expected a public HTTP or HTTPS URL");
}

function boolean(value: unknown, at: string): void {
  if (typeof value !== "boolean") invalid(at, "expected a boolean");
}

const summarySection = (value: unknown, at: string) =>
  object<SummarySection>(value, at, {
    start: integer,
    links: (v, p) =>
      list(v, p, (item, path) => object<SummaryLink>(item, path, { title: text, url, related: boolean }, ["related"])),
  });
const metric = (value: unknown, at: string) => object<Metric>(value, at, { value: text, label: text });

export function entry(value: unknown, at: string): asserts value is Entry {
  object<Entry>(
    value,
    at,
    {
      issue: key,
      ref: key,
      kind: match(/^(updates|events|summary)$/),
      source: text,
      country,
      title: text,
      text,
      host: text,
      dateLabel: text,
      date: day,
      endDate: day,
      category: text,
      number: integer,
      urls: (v, p) => list(v, p, url),
      metrics: (v, p) => list(v, p, metric),
      labels: text,
      citation: text,
      page: integer,
      endPage: integer,
      via: text,
      summaryLinks: (v, p) => list(v, p, summarySection),
    },
    ["date", "endDate", "number", "labels", "citation", "via", "summaryLinks"],
  );
  const { summaryLinks } = value;
  if (
    summaryLinks &&
    (value.kind !== "summary" ||
      summaryLinks[0]?.start !== 0 ||
      summaryLinks.some(({ start }, i) => start >= value.text.length || (i > 0 && start <= summaryLinks[i - 1].start)))
  ) {
    invalid(at + "/summaryLinks", "invalid summary link offset or record kind");
  }
  if (value.page < 1 || value.endPage < value.page) invalid(at, "invalid page interval");
  if (value.date && value.endDate && value.endDate < value.date) invalid(at, "invalid date interval");
}

function edition(value: unknown, at: string): void {
  object<Edition>(value, at, { issue: key, month, label: text });
}

export function profiles(value: unknown, at: string): Profile[] {
  return list(value, at, (item, path) => {
    object<Profile>(item, path, { issue: key, ref: key, name: text, country, page: integer, original: text, text });
    if (item.page < 1) invalid(path + "/page", "invalid page");
  });
}

const pick = (value: unknown, at: string) => object<Pick>(value, at, { ref: key, reason: text });

export function insights(value: unknown, at: string): Insight {
  object<Insight>(
    value,
    at,
    {
      briefings: (v, p) =>
        list(v, p, (item, path) =>
          object<Briefing>(item, path, {
            issue: key,
            introduction: text,
            dates: (v, p) => list(v, p, pick),
            updates: (v, p) => list(v, p, pick),
          }),
        ),
      entries: (v, p) => list(v, p, entry),
      companions: (v, p) =>
        list(v, p, (item, path) =>
          object<Companion>(item, path, {
            issue: key,
            introduction: text,
            sections: (sections, loc) =>
              list(sections, loc, (section, span) =>
                object<CompanionSection>(
                  section,
                  span,
                  { title: text, entries: (rows, place) => list(rows, place, pick), note: text },
                  ["note"],
                ),
              ),
          }),
        ),
    },
    ["companions"],
  );
  return value;
}

const archiveKey = match(/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/);
const reviewStatus = match(
  /^(Scheduled|Official forecast|Estimated|Long-term target|Unscheduled|Published|Resolved|Superseded|Expired)$/,
);

function reviewUntil(value: unknown, at: string): void {
  if (typeof value === "string" && /^20\d\d(?:-(?:0[1-9]|1[0-2]))?$/.test(value)) return;
  day(value, at);
}

export function curatedDates(value: unknown, at: string): Curated {
  object<Curated>(value, at, {
    asOf: day,
    entries: (v, p) => {
      if (!v || typeof v !== "object" || Array.isArray(v)) invalid(p, "expected an event review map");
      for (const [name, item] of Object.entries(v)) {
        const path = p + "/" + name.replace("/", "~1");
        archiveKey(name, path);
        object<DateReview>(
          item,
          path,
          {
            status: reviewStatus,
            category: text,
            title: text,
            note: text,
            dateLabel: text,
            date: day,
            endDate: day,
            until: reviewUntil,
            updates: (rows, loc) => list(rows, loc, archiveKey),
            url,
          },
          ["title", "note", "dateLabel", "date", "endDate", "until", "updates", "url"],
        );
        if (
          item.category === "WATCH" ||
          !/^[A-Z][A-Z ]+$/.test(item.category) ||
          (item.status !== "Scheduled" && !item.note?.trim())
        )
          invalid(path, "invalid review category or missing note");
        if (item.endDate && (!item.date || item.endDate < item.date)) invalid(path, "invalid date interval");
        if (
          (item.status === "Scheduled" && (!item.date || item.until !== (item.endDate ?? item.date))) ||
          (["Estimated", "Long-term target", "Official forecast"].includes(item.status) && !item.until) ||
          (item.status === "Unscheduled" && item.until)
        )
          invalid(path, "invalid review date or window");
        if (item.status === "Published" && (!item.date || (!item.url && !item.updates?.length))) {
          invalid(path, "published review requires a date and source link");
        }
      }
    },
  });
  for (const [key, row] of Object.entries(value.entries)) {
    if (row.status === "Published" && row.date! > value.asOf) {
      invalid(at + "/entries/" + key.replace("/", "~1"), "published review date follows its as-of date");
    }
  }
  return value;
}

export const entries = (value: unknown, at: string) => list<Entry>(value, at, entry);
export const eventGroups = (value: unknown, at: string) => list<Entry[]>(value, at, entries);
export const searchRows = (value: unknown, at: string) =>
  list<[number, string]>(value, at, (item, path) => tuple(item, path, integer, text));

export function checkRequest(value: unknown): asserts value is ImportRequest {
  object<ImportRequest>(value, "request", {
    version: integer,
    catalogPath: text,
    inputRevision: match(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
    catalogSha256: match(/^[a-f0-9]{64}$/),
  });
  if (value.version !== 1 || !value.catalogPath.trim())
    invalid("request", "expected version 1 and a local catalogue path");
}

function parseCatalog(value: unknown): Catalog {
  object<Catalog>(value, "catalog.json", {
    version: integer,
    editions: (v, p) => list(v, p, edition),
    sources: (v, p) => list(v, p, (item, at) => tuple(item, at, text, country)),
    rows: (v, p) =>
      list(v, p, (item, at) =>
        tuple(item, at, integer, integer, integer, (d, path) => {
          if (d !== "") day(d, path);
        }),
      ),
    first: entries,
    files: (v, p) => {
      if (!v || typeof v !== "object" || Array.isArray(v)) invalid(p, "expected a file map");
      for (const [name, file] of Object.entries(v)) {
        key(name, p + "/" + name);
        text(file, p + "/" + name);
        if (!file.startsWith(name + "-") || !/^[a-f0-9]{12,64}\.bin$/.test(file.slice(name.length + 1))) {
          invalid(p + "/" + name, "expected named archive chunk and digest prefix");
        }
      }
    },
  });
  if (value.version !== 2) invalid("catalog.json/version", "expected archive version 2");
  return value;
}

export const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// A local byte limit bounds both compressed reads and gzip expansion.
const maxBytes = 16 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

export async function readInput(path: string, at: string): Promise<Buffer> {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") invalid(at, "missing input file");
    throw error;
  });
  if (!stat.isFile() || stat.size > maxBytes) invalid(at, "expected a regular input file within 16 MiB");
  const bytes = await readFile(path);
  if (bytes.length > maxBytes) invalid(at, "input file exceeds 16 MiB");
  return bytes;
}

export function parseJson(bytes: Uint8Array, at: string): unknown {
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch {
    invalid(at, "invalid UTF-8 JSON");
  }
}

export async function openArchive(path: string, catalogSha256: string) {
  const bytes = await readInput(path, "catalog.json");
  const digest = sha256(bytes);
  if (digest !== catalogSha256) invalid("catalog.json", "does not match the approved catalogue digest");
  const catalog = parseCatalog(parseJson(bytes, "catalog.json"));
  const inputs: Record<string, InputFile> = { "catalog.json": { sha256: digest, jsonSha256: digest } };

  async function chunk<T>(key: string, parse: (value: unknown, at: string) => T) {
    if (!Object.hasOwn(catalog.files, key)) invalid("catalog.json/files/" + key, "missing chunk reference");
    const file = catalog.files[key];
    const relative = "archive/" + file;
    const packed = await readInput(join(dirname(path), relative), relative);
    let json: Buffer;
    try {
      json = gunzipSync(packed, { maxOutputLength: maxBytes });
    } catch {
      invalid(relative, "invalid gzip or expansion exceeds 16 MiB");
    }
    const jsonSha256 = sha256(json);
    if (!jsonSha256.startsWith(file.slice(key.length + 1, -4))) invalid(relative, "JSON digest mismatch");
    inputs[relative] = { sha256: sha256(packed), jsonSha256 };
    return { path: relative, data: parse(parseJson(json, relative), relative) };
  }

  const locator = (path: string, pointer: string): InputLocator => ({ path, sha256: inputs[path].sha256, pointer });
  return { catalog, inputs, chunk, locator };
}
