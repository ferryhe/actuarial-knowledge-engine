import { lstat, open, readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  canonical,
  contentDigest,
  parseRequest,
  schemaDigest,
  scopeDigest,
  sha256,
} from "../../../contracts/v1/src/index.ts";
import type { Access, Scope, Source } from "../../../contracts/v1/src/index.ts";
import { climateProfile } from "../../../domains/climate/src/index.ts";

export type Pin = { path: string; sha256: string };
export type Address = { offset: number; bytes: number; sha256: string };
export type ViewRequest = { scope: Scope; trustedScope: Scope; provider?: string };
export type ReadLimits = { bytes: number; pages: number; hits: number; sourceReads: number };
export type Failure = "end" | "budget" | "unavailable" | "corrupt" | "denied" | "invalid";

export class ReaderError extends Error {
  readonly code: Failure;
  constructor(code: Failure, message: string) {
    super(message);
    this.code = code;
  }
}

export function check(value: unknown, code: Failure, reason: string): asserts value {
  if (!value) throw new ReaderError(code, reason);
}

export const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const word = (value: unknown): value is string =>
  typeof value === "string" && value.isWellFormed() && value.trim().length > 0;
export const hash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
export const natural = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const order = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
export const unique = <T>(values: Iterable<T>): T[] => [...new Set(values)];
export const sorted = (values: Iterable<string>) => unique(values).sort(order);
export const equal = (left: unknown, right: unknown) => canonical(left) === canonical(right);
export const visible = (access: Access, scope: Scope) => access !== "private" && scope.visibility.includes(access);
export const access = (value: unknown): value is Access =>
  value === "public" || value === "restricted" || value === "private";
export const sameRoot = (scope: Scope, other: Pick<Scope, "kbId" | "inputRevision" | "inputRoot">) =>
  scope.kbId === other.kbId && scope.inputRevision === other.inputRevision && scope.inputRoot === other.inputRoot;
const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const utf8 = (bytes: Uint8Array) => decode.decode(bytes);
export const local = (path: unknown): path is string =>
  word(path) &&
  !path.includes("\0") &&
  !/^(?:[a-z][a-z0-9+.-]*:(?![/\\])|[a-z]{2,}:|[/\\]{2})/iu.test(path) &&
  !path.replace(/^[a-z]:[/\\]/iu, "").includes(":");
export const within = (parent: string, target: string) => {
  const part = relative(parent, target);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
};

export function pin(input: unknown): asserts input is Pin {
  check(object(input) && local(input.path) && hash(input.sha256), "invalid", "pin");
}

export function scopeGrant(scope: Scope, trustedScope: Scope) {
  try {
    parseRequest(
      Buffer.from(
        canonical({
          version: 1,
          schema: "ake-contracts/v1",
          artifactRoot: ".",
          expected: {
            version: 1,
            schema: "ake-contracts/v1",
            stage: "search",
            implementationVersion: "1.0.0",
            kbId: scope.kbId,
            inputRevision: scope.inputRevision,
            scope,
            profileDigest: schemaDigest,
            schemaDigest,
            parents: [],
          },
          trustedScope,
        }),
      ),
    );
  } catch {
    throw new ReaderError("denied", "scope_grant");
  }
}

export function effectiveView(request: ViewRequest) {
  const { scope, trustedScope, provider } = request;
  scopeGrant(scope, trustedScope);
  const rule = provider === undefined ? undefined : scope.outbound.find((item) => item.provider === provider);
  check(
    provider === undefined || !!rule?.access.some((item) => scope.visibility.includes(item)),
    "denied",
    "provider_grant",
  );
  const effective = structuredClone({
    ...scope,
    visibility: rule ? scope.visibility.filter((item) => rule.access.includes(item)) : scope.visibility,
  });
  return { scope: effective, view: contentDigest([scopeDigest(effective), provider ?? null]) };
}

export function lastDay(value: string) {
  for (const day of value.length === 4
    ? [value + "-12-31"]
    : value.length === 7
      ? ["31", "30", "29", "28"].map((suffix) => value + "-" + suffix)
      : [value]) {
    if (!/^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(day)) continue;
    const parsed = new Date(day + "T00:00:00Z");
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day) return day;
  }
}

export function validDate(input: unknown): input is Source["date"] {
  if (!object(input) || !["source", "observed", "effective", "published"].includes(String(input.role))) return false;
  return (
    input.status === "unknown" ||
    (input.status === "known" &&
      typeof input.value === "string" &&
      ((input.precision === "day" && input.value.length === 10) ||
        (input.precision === "month" && input.value.length === 7) ||
        (input.precision === "year" && input.value.length === 4)) &&
      !!lastDay(input.value))
  );
}

export function withinTime(date: Source["date"], scope: Scope) {
  if (date.status !== "known") return false;
  const day = lastDay(date.value);
  return !!day && day <= scope.asOf && (scope.cutoff.kind === "edition" || day <= scope.cutoff.through);
}

export function json<T>(bytes: Uint8Array): T {
  try {
    const value: unknown = JSON.parse(utf8(bytes));
    check(object(value), "corrupt", "json_object");
    return value as T;
  } catch {
    throw new ReaderError("corrupt", "json_object");
  }
}

async function regular(path: string) {
  try {
    const info = await lstat(path);
    check(info.isFile(), "corrupt", "input_file");
    return info;
  } catch (error) {
    if (error instanceof ReaderError) throw error;
    throw new ReaderError("unavailable", "input_file");
  }
}

export async function pinned(input: Pin, base: string) {
  pin(input);
  const path = resolve(base, input.path);
  await regular(path);
  const bytes = await readFile(path).catch(() => {
    throw new ReaderError("unavailable", "input_file");
  });
  check(sha256(bytes) === input.sha256, "corrupt", "input_pin");
  return bytes;
}

export function jsonLines<T>(bytes: Buffer) {
  const rows: { value: T; address: Address }[] = [];
  for (let offset = 0; offset < bytes.length;) {
    const end = bytes.indexOf(10, offset);
    check(end >= offset && end !== offset, "corrupt", "jsonl_record");
    const line = bytes.subarray(offset, end + 1);
    const value = json<T>(line);
    check(equalBytes(line, value), "corrupt", "jsonl_encoding");
    rows.push({ value, address: { offset, bytes: line.length, sha256: sha256(line) } });
    offset = end + 1;
  }
  return rows;
}

function equalBytes(bytes: Buffer, value: unknown) {
  return bytes.equals(Buffer.from(canonical(value)));
}

export const normalize = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
const profileAliases = [climateProfile.sources, climateProfile.categories].flatMap((group) =>
  Object.entries(group).map(([key, values]) => [key, ...values]),
);
const inText = (term: string, text: string) =>
  /[\p{Script=Han}]/u.test(term) ? text.includes(term) : (" " + text + " ").includes(" " + term + " ");
export const aliasesFor = (kbId: string, text: string) =>
  kbId === "climate"
    ? sorted(profileAliases.filter((group) => group.some((alias) => inText(normalize(alias), text))).flat())
    : [];

export function score(text: string, aliases: string[], query: string) {
  const terms = new Set(query.split(" "));
  const alias = aliases.some((entry) => inText(normalize(entry), query));
  return [...terms].filter((term) => inText(term, text)).length || (alias ? 1 : 0);
}

type Read = { kind: "wiki-map" | "wiki-header" | "wiki-section" | "record-index" | "source"; bytes: number };
export type QueryLedger = ReadLimits & { limits: ReadLimits; elapsedMs: number; reads: Read[] };
type Rejected = { status: Failure; reason: string; ledger: QueryLedger };
export type Result<T> = { status: "ok"; value: T; ledger: QueryLedger } | Rejected;
export type QueryOptions = ViewRequest & { limits: ReadLimits };

class QueryState {
  readonly #scope?: Scope;
  readonly #view?: string;
  readonly #failure?: ReaderError;
  readonly #limits: ReadLimits;
  readonly #counts: ReadLimits = { bytes: 0, pages: 0, hits: 0, sourceReads: 0 };
  readonly #reads: Read[] = [];
  readonly #cache = new Map<string, unknown>();
  #elapsed = 0;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: QueryOptions) {
    const { limits } = options;
    this.#limits = { bytes: 0, pages: 0, hits: 0, sourceReads: 0 };
    try {
      for (const key of ["bytes", "pages", "hits", "sourceReads"] as const) {
        check(natural(limits?.[key]), "invalid", "read_limits");
        this.#limits[key] = limits[key];
      }
      const { scope, view } = effectiveView(options);
      this.#scope = scope;
      this.#view = view;
    } catch (error) {
      this.#failure = error instanceof ReaderError ? error : new ReaderError("invalid", "request");
    }
  }

  get ledger(): QueryLedger {
    return {
      ...this.#counts,
      limits: { ...this.#limits },
      elapsedMs: this.#elapsed,
      reads: this.#reads.map((read) => ({ ...read })),
    };
  }

  run<T>(work: (context: { scope: Scope; view: string; io: QueryIO }) => Promise<T>): Promise<Result<T>> {
    const result = this.#queue.then(async (): Promise<Result<T>> => {
      const began = performance.now();
      try {
        if (this.#failure) throw this.#failure;
        const io: QueryIO = {
          hits: (hits) => {
            check(hits <= this.#limits.hits - this.#counts.hits, "budget", "hits");
            this.#counts.hits += hits;
          },
          read: this.#read.bind(this),
          cache: async <Value>(key: string, fetch: () => Promise<Value>) => {
            if (!this.#cache.has(key)) this.#cache.set(key, await fetch());
            return this.#cache.get(key) as Value;
          },
        };
        const value = await work({ scope: this.#scope!, view: this.#view!, io });
        this.#elapsed += performance.now() - began;
        return { status: "ok", value, ledger: this.ledger };
      } catch (error) {
        this.#elapsed += performance.now() - began;
        const failure = error instanceof ReaderError ? error : new ReaderError("corrupt", "read_content");
        return { status: failure.code, reason: failure.message, ledger: this.ledger };
      }
    });
    this.#queue = result;
    return result;
  }

  async #read(path: string, kind: Read["kind"], expected: string | Address) {
    const { size } = await regular(path);
    const length = typeof expected === "string" ? size : expected.bytes;
    const offset = typeof expected === "string" ? 0 : expected.offset;
    check(natural(length) && natural(offset) && offset <= size && length <= size - offset, "corrupt", "read_address");
    const counter = kind === "source" ? "sourceReads" : kind === "wiki-header" ? "pages" : undefined;
    check(length <= this.#limits.bytes - this.#counts.bytes, "budget", "bytes");
    if (counter) check(this.#counts[counter] < this.#limits[counter], "budget", counter);
    const file = await open(path, "r").catch(() => {
      throw new ReaderError("unavailable", "input_file");
    });
    let bytes = 0;
    const result = Buffer.alloc(length);
    try {
      if (counter) this.#counts[counter]++;
      while (bytes < length) {
        const read = await file.read(result, bytes, length - bytes, offset + bytes);
        if (!read.bytesRead) break;
        bytes += read.bytesRead;
      }
      check(
        bytes === length && sha256(result) === (typeof expected === "string" ? expected : expected.sha256),
        "corrupt",
        "read_digest",
      );
      return result;
    } catch (error) {
      if (error instanceof ReaderError) throw error;
      throw new ReaderError("unavailable", "input_read");
    } finally {
      this.#counts.bytes += bytes;
      this.#reads.push({ kind, bytes });
      await file.close();
    }
  }
}

export type QueryIO = {
  hits: (hits: number) => void;
  read: (path: string, kind: Read["kind"], expected: string | Address) => Promise<Buffer>;
  cache: <T>(key: string, fetch: () => Promise<T>) => Promise<T>;
};

export type Query = { readonly ledger: QueryLedger };
const sessions = new WeakMap<Query, QueryState>();

export function createQuery(options: QueryOptions): Query {
  const state = new QueryState(options);
  const query = Object.freeze({
    get ledger() {
      return state.ledger;
    },
  });
  sessions.set(query, state);
  return query;
}

export function runQuery<T>(
  query: Query,
  work: (context: { scope: Scope; view: string; io: QueryIO }) => Promise<T>,
): Promise<Result<T>> {
  const state = sessions.get(query);
  check(state, "invalid", "query_session");
  return state.run<T>(work);
}
export function requireView(handle: { view: string }, view: string) {
  check(handle?.view === view, "denied", "index_view");
}
