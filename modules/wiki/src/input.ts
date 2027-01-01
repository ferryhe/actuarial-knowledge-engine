import { lstat, readFile } from "node:fs/promises";
import { dirname, join, parse, resolve, sep } from "node:path";
import {
  canonical,
  contentDigest,
  parseRequest,
  recordId,
  schemaDigest,
  scopeDigest,
  sha256,
} from "../../../contracts/v1/src/index.ts";
import type {
  Claim,
  EvidenceSpan,
  OpenQuestion,
  Record as ArchiveRecord,
  Scope,
  Source,
} from "../../../contracts/v1/src/index.ts";
import type { Citation, Pin, RegistryApproval } from "../../verify/src/index.ts";

export type RenderRequest = {
  version: 1;
  scope: Scope;
  trustedScope: Scope;
  review: { directory: string; contentDigest: string };
  extractManifest: string;
  approval: RegistryApproval & { schema: Pin };
  navigation?: Pin;
  previous?: Pin;
  maxPageBytes?: number;
};

type Date = Claim["date"];
export type Fragment = {
  id: string;
  kind: "claim" | "question-support" | "patch" | "relation";
  text: string;
  dimensions?: Record<string, string>;
  evidenceIds: string[];
  asOf?: Date;
  sourceId?: string;
  questionId?: string;
  replaces?: string;
  targetId?: string;
  supportingClaimId?: string;
};
export type Question = {
  id: string;
  prompt: string;
  missing: string;
  targets: { id: string; kind: string; sourceId?: string }[];
  priority: { rank: number; category: string; reason: string };
  status: "resolved" | "still_open" | "unresolvable_in_scope";
  reason: string;
  acceptedClaimIds: string[];
  acceptedEvidenceIds: string[];
  questionEvidenceIds: string[];
  value?: string;
  asOf?: Date;
  missingItem?: { kind: "field" | "document"; name: string };
};
export type Note = {
  id: string;
  action: string;
  status: string;
  rank: number;
  reason: string;
  affectedIds: string[];
  evidenceIds: string[];
  acceptedId?: string;
  sides?: { value: string; claimIds: string[]; evidenceIds: string[] }[];
};
type Part = Pick<EvidenceSpan, "field" | "start" | "end"> & { id: string; sha256: string };
type Receipt = {
  batchId: string;
  sourceId: string;
  sourceDigest: string;
  requestDigest: string;
  status: string;
  covered: boolean;
  parts: Part[];
  verifiedPartIds: string[];
};
type File = { path: string; bytes: number; rows: number; sha256: string };
type Review = {
  version: number;
  stage: string;
  mode: string;
  status: string;
  scopeDigest: string;
  coverage: { sources: number; batches: number; questions: number };
  files: File[];
  contentDigest: string;
  runId: string;
  parents: { extract: string; resolve: string };
};

export class RenderError extends Error {
  readonly code: string;
  readonly exitCode: 2 | 3;
  readonly subject?: string;

  constructor(code: string, exitCode: 2 | 3 = 3, subject?: string) {
    super(code);
    this.code = code;
    this.exitCode = exitCode;
    this.subject = subject;
  }
}

export function check(ok: unknown, code: string, exitCode: 2 | 3 = 3, subject?: string): asserts ok {
  if (!ok) throw new RenderError(code, exitCode, subject);
}

export const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const word = (value: unknown): value is string =>
  typeof value === "string" && !!value.trim() && value.isWellFormed();
export const hash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const integer = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const localPath = (value: unknown): value is string =>
  word(value) && !value.includes("\0") && !/^(?:[a-z][a-z0-9+.-]*:(?![/\\])|[a-z]{2,}:|[/\\]{2})/iu.test(value);
export const order = (a: string, b: string) => (a < b ? -1 : a === b ? 0 : 1);
export const ids = (values: Iterable<string>) => [...new Set(values)].sort(order);
export const byId = <T extends { id: string }>(rows: Iterable<T>) => [...rows].sort((a, b) => order(a.id, b.id));
export const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b);
export const idList = (value: unknown, allowEmpty = true): value is string[] =>
  Array.isArray(value) && (allowEmpty || value.length > 0) && value.every(hash) && new Set(value).size === value.length;
export const index = <T extends { id: string }>(rows: T[], code: string) => {
  const result = new Map(
    rows.map((row) => {
      check(object(row) && hash(row.id), code);
      return [row.id, row] as const;
    }),
  );
  check(result.size === rows.length, code);
  return result;
};

export async function readLocal(path: string, code: string, sha?: string) {
  try {
    const full = resolve(path);
    const { root } = parse(full);
    const parts = full.slice(root.length).split(sep);
    let cursor = root;
    for (let i = 0; i < parts.length; i++) {
      cursor = join(cursor, parts[i]);
      const item = await lstat(cursor);
      check(i === parts.length - 1 ? item.isFile() : item.isDirectory(), code);
    }
    const buffer = await readFile(full);
    check(sha === undefined || sha256(buffer) === sha, code);
    return buffer;
  } catch {
    throw new RenderError(code, 3);
  }
}

export async function pin(base: string, file: Pin, code: string) {
  check(object(file) && localPath(file.path) && hash(file.sha256), "input_pin", 2);
  return readLocal(resolve(base, file.path), code, file.sha256);
}

export function json<T>(buffer: Uint8Array | string, code: string, exact = true): T {
  try {
    const text =
      typeof buffer === "string" ? buffer : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
    const value: unknown = JSON.parse(text);
    check(object(value) && (!exact || text === canonical(value)), code);
    return value as T;
  } catch {
    throw new RenderError(code);
  }
}

function lines<T>(raw: Uint8Array, code: string): T[] {
  if (!raw.length) return [];
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw new RenderError(code);
  }
  check(text.endsWith("\n"), code);
  return text
    .slice(0, -1)
    .split("\n")
    .map((line) => json<T>(line + "\n", code));
}

export function lastDay(value: string): string {
  if (/^(?!0000)\d{4}$/.test(value)) return value + "-12-31";
  if (/^(?!0000)\d{4}-\d{2}$/.test(value)) {
    return ["31", "30", "29", "28"].map((day) => lastDay(value + "-" + day)).find(Boolean) ?? "";
  }
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return "";
  const time = globalThis.Date.parse(value + "T00:00:00Z");
  return Number.isFinite(time) && new globalThis.Date(time).toISOString().slice(0, 10) === value ? value : "";
}

function date(value: Date) {
  return (
    object(value) &&
    ["source", "observed", "published", "effective"].includes(value.role) &&
    (value.status === "unknown" ||
      (value.status === "known" &&
        typeof value.value === "string" &&
        value.value.length === { year: 4, month: 7, day: 10 }[value.precision] &&
        !!lastDay(value.value)))
  );
}

function field(scope: Scope, source: Source | undefined, name: string) {
  const day = source?.date.status === "known" && lastDay(source.date.value);
  check(
    source &&
      day &&
      day <= scope.asOf &&
      (scope.cutoff.kind === "edition" ? source.edition === scope.cutoff.ref : day <= scope.cutoff.through) &&
      scope.visibility.some((grant) => grant === source.access) &&
      word(name) &&
      Object.hasOwn(source.fields, name) &&
      scope.visibility.some((grant) => grant === source.fields[name].access),
    "broken_evidence",
    3,
    source?.id,
  );
  return Buffer.from(source.fields[name].text);
}

function slice(bytes: Buffer, { start, end }: { start: number; end: number }, subject: string) {
  check(
    integer(start) &&
      integer(end) &&
      start < end &&
      end <= bytes.length &&
      (bytes[start] & 0xc0) !== 0x80 &&
      (bytes[end] & 0xc0) !== 0x80,
    "broken_evidence",
    3,
    subject,
  );
  return bytes.subarray(start, end);
}

const expectedFiles = [
  "read-receipts.jsonl",
  "verdicts.jsonl",
  "corrections.jsonl",
  "escalations.jsonl",
  "reviewed-questions.jsonl",
  "accepted-fragments.jsonl",
  "accepted-citations.jsonl",
  "finding-citations.jsonl",
];

async function loadReview(request: RenderRequest, base: string) {
  const { review, scope } = request;
  const directory = resolve(base, review.directory);
  const {
    contentDigest: supplied,
    runId,
    ...report
  } = json<Review>(await readLocal(join(directory, "review.json"), "analyzer_manifest"), "analyzer_manifest");
  check(
    supplied === review.contentDigest &&
      supplied === contentDigest(report) &&
      runId === supplied.slice(0, 32) &&
      report.version === 1 &&
      report.stage === "verify" &&
      report.mode === "build" &&
      report.status === "ok" &&
      report.scopeDigest === scopeDigest(scope) &&
      hash(report.parents?.extract) &&
      hash(report.parents?.resolve) &&
      object(report.coverage) &&
      Array.isArray(report.files),
    "analyzer_barrier",
  );
  check(
    report.files.every(
      (file) =>
        object(file) &&
        expectedFiles.includes(file.path) &&
        hash(file.sha256) &&
        integer(file.rows) &&
        integer(file.bytes),
    ) &&
      equal(ids(report.files.map(({ path }) => path)), ids(expectedFiles)) &&
      report.files.length === expectedFiles.length,
    "analyzer_inventory",
  );
  const rows = new Map(
    await Promise.all(
      report.files.map(async (file) => {
        const code = ["accepted-citations.jsonl", "finding-citations.jsonl", "accepted-fragments.jsonl"].includes(
          file.path,
        )
          ? "broken_evidence"
          : "analyzer_inventory";
        const bytes = await readLocal(join(directory, file.path), code, file.sha256);
        const loaded = lines<unknown>(bytes, code);
        check(bytes.length === file.bytes && loaded.length === file.rows, code);
        return [file.path, loaded] as const;
      }),
    ),
  );
  function get<T>(name: string) {
    return rows.get(name + ".jsonl") as T[];
  }
  return { report, get };
}

function checkedScope(scope: Scope, trustedScope: Scope) {
  try {
    parseRequest(
      Buffer.from(
        canonical({
          version: 1,
          schema: "ake-contracts/v1",
          artifactRoot: "wiki",
          trustedScope,
          expected: {
            version: 1,
            schema: "ake-contracts/v1",
            stage: "wiki",
            implementationVersion: "1.0.0",
            scope,
            kbId: scope.kbId,
            inputRevision: scope.inputRevision,
            profileDigest: schemaDigest,
            schemaDigest,
            parents: [],
          },
        }),
      ),
    );
    check(scope.tools.includes("read-evidence") && scope.outbound.length === 0, "scope", 2);
  } catch {
    throw new RenderError("scope", 2);
  }
}

export async function load(request: RenderRequest, base: string) {
  check(
    object(request) &&
      request.version === 1 &&
      object(request.review) &&
      localPath(request.review.directory) &&
      hash(request.review.contentDigest) &&
      localPath(request.extractManifest) &&
      object(request.approval),
    "render_request",
    2,
  );
  checkedScope(request.scope, request.trustedScope);
  const { scope, approval } = request;
  const extractPath = resolve(base, request.extractManifest);
  const [schema, sourceRaw, recordRaw, reconciliationRaw, extractionRaw, { report, get }] = await Promise.all([
    pin(base, approval.schema, "schema_integrity"),
    pin(base, approval.sources, "broken_evidence"),
    pin(base, approval.records, "source_registry"),
    pin(base, approval.reconciliation, "source_registry"),
    readLocal(extractPath, "extract_manifest"),
    loadReview(request, base),
  ]);
  const {
    contentDigest: extractionDigest,
    runId: _run,
    ...extraction
  } = json<{
    contentDigest: string;
    runId: string;
    version: number;
    stage: string;
    status: string;
    scopeDigest: string;
    scope: Scope;
    inputs: Record<string, string>;
    counts: Record<string, number>;
    files: { path: string; bytes: number; sha256: string }[];
  }>(extractionRaw, "extract_manifest");
  check(
    extractionDigest === report.parents.extract &&
      extractionDigest === contentDigest(extraction) &&
      extraction.version === 1 &&
      extraction.stage === "extract" &&
      extraction.status === "ok" &&
      extraction.scopeDigest === report.scopeDigest &&
      equal(extraction.scope, scope) &&
      (["schema", "records", "sources", "reconciliation"] as const).every(
        (key) => extraction.inputs?.[key] === approval[key].sha256,
      ) &&
      extraction.counts?.batches === report.coverage.batches &&
      extraction.counts?.openQuestions === report.coverage.questions &&
      extraction.counts?.sources === report.coverage.sources,
    "extract_manifest",
  );
  const { contentDigest: reconciliationDigest, ...reconciliation } = json<{
    contentDigest: string;
    version: number;
    kbId: string;
    inputRevision: string;
    inputs: Record<string, { sha256: string }>;
    outputs: Record<string, string>;
  }>(reconciliationRaw, "source_registry");
  check(
    reconciliationDigest === contentDigest(reconciliation) &&
      reconciliation.version === 1 &&
      reconciliation.kbId === scope.kbId &&
      reconciliation.inputRevision === scope.inputRevision &&
      reconciliation.inputs?.["catalog.json"]?.sha256 === scope.inputRoot &&
      reconciliation.outputs?.["records.jsonl"] === approval.records.sha256 &&
      reconciliation.outputs?.["sources.jsonl"] === approval.sources.sha256,
    "source_registry",
  );
  const sources = index(lines<Source>(sourceRaw, "broken_evidence"), "broken_evidence");
  check(sources.size === report.coverage.sources, "analyzer_coverage");
  for (const { digest, ...source } of sources.values()) {
    check(
      digest === contentDigest(source) &&
        source.kbId === scope.kbId &&
        source.inputRevision === scope.inputRevision &&
        word(source.nativeKey) &&
        word(source.revision) &&
        word(source.edition) &&
        date(source.date) &&
        object(source.fields) &&
        Object.values(source.fields).every(
          (value) => object(value) && typeof value.text === "string" && value.text.isWellFormed(),
        ),
      "broken_evidence",
      3,
      source.id,
    );
  }
  const records = index(lines<ArchiveRecord>(recordRaw, "source_registry"), "source_registry");
  for (const record of records.values()) {
    check(
      record.kbId === scope.kbId &&
        word(record.nativeKey) &&
        word(record.revision) &&
        date(record.date) &&
        record.id === recordId(record.kbId, record.nativeKey, record.revision) &&
        idList(record.sourceIds) &&
        record.sourceIds.every((id) => sources.has(id)),
      "source_registry",
    );
  }
  const batchIds = new Set<string>();
  const receipts = get<Receipt>("read-receipts");
  for (const receipt of receipts) {
    const source = sources.get(receipt.sourceId);
    check(
      source &&
        hash(receipt.batchId) &&
        !batchIds.has(receipt.batchId) &&
        receipt.sourceDigest === source.digest &&
        hash(receipt.requestDigest) &&
        receipt.covered === true &&
        receipt.status === "complete" &&
        Array.isArray(receipt.parts) &&
        receipt.parts.length > 0 &&
        idList(receipt.verifiedPartIds, false),
      "analyzer_coverage",
    );
    for (const { id, ...part } of receipt.parts) {
      const bytes = slice(field(scope, source, part.field), part, id);
      check(sha256(bytes) === part.sha256 && contentDigest([source.digest, part]) === id, "broken_evidence", 3, id);
    }
    check(
      receipt.batchId === contentDigest([source.id, source.revision, receipt.parts.map(({ id }) => id)]) &&
        equal(ids(receipt.parts.map(({ id }) => id)), ids(receipt.verifiedPartIds)),
      "analyzer_coverage",
    );
    batchIds.add(receipt.batchId);
  }
  check(batchIds.size === report.coverage.batches, "analyzer_coverage");

  const accepted = index(get<Citation>("accepted-citations"), "broken_evidence");
  const finding = index(get<Citation>("finding-citations"), "broken_evidence");
  const citations = new Map([...finding, ...accepted]);
  for (const citation of [...accepted.values(), ...finding.values()]) {
    const { id, quote, edition, revision, locator: _locator, ...span } = citation;
    const source = sources.get(span.sourceId);
    const bytes = slice(field(scope, source, span.field), span, id);
    check(
      source &&
        span.kbId === scope.kbId &&
        span.scopeDigest === report.scopeDigest &&
        span.sourceDigest === source.digest &&
        edition === source.edition &&
        revision === source.revision &&
        id === contentDigest(span) &&
        quote === bytes.toString("utf8") &&
        (!accepted.has(id) || !finding.has(id) || equal(accepted.get(id), finding.get(id))),
      "broken_evidence",
      3,
      id,
    );
  }
  const fragments = index(get<Fragment>("accepted-fragments"), "broken_evidence");
  for (const row of fragments.values()) {
    check(
      ["claim", "relation", "patch", "question-support"].includes(row.kind) &&
        word(row.text) &&
        (row.asOf === undefined || date(row.asOf)) &&
        (row.dimensions === undefined || (object(row.dimensions) && Object.values(row.dimensions).every(word))) &&
        (row.sourceId === undefined || sources.has(row.sourceId)) &&
        (row.replaces === undefined || hash(row.replaces)) &&
        idList(row.evidenceIds, false) &&
        row.evidenceIds.every((id) => accepted.has(id)) &&
        (row.sourceId === undefined || row.evidenceIds.some((id) => accepted.get(id)!.sourceId === row.sourceId)),
      "broken_evidence",
      3,
      row.id,
    );
  }
  check(
    equal(ids([...fragments.values()].flatMap(({ evidenceIds }) => evidenceIds)), ids(accepted.keys())),
    "broken_evidence",
  );
  const questions = index(get<Question>("reviewed-questions"), "final_disposition");
  check(questions.size === report.coverage.questions, "analyzer_coverage");
  for (const row of questions.values()) {
    check(
      ["resolved", "still_open", "unresolvable_in_scope"].includes(row.status) &&
        word(row.prompt) &&
        word(row.reason) &&
        word(row.missing) &&
        object(row.priority) &&
        integer(row.priority.rank) &&
        word(row.priority.category) &&
        word(row.priority.reason) &&
        Array.isArray(row.targets) &&
        row.targets.every((target) => object(target) && hash(target.id) && word(target.kind)) &&
        idList(row.questionEvidenceIds, false) &&
        row.questionEvidenceIds.every((id) => citations.has(id)) &&
        idList(row.acceptedClaimIds) &&
        idList(row.acceptedEvidenceIds) &&
        (row.status !== "unresolvable_in_scope" || row.missingItem) &&
        (!row.missingItem || (["field", "document"].includes(row.missingItem.kind) && word(row.missingItem.name))) &&
        (row.asOf === undefined || date(row.asOf)),
      "final_disposition",
      3,
      row.id,
    );
  }
  const corrections = get<Note>("corrections");
  const escalations = get<Note>("escalations");
  for (const row of [...corrections, ...escalations]) {
    const { id, ...note } = row;
    check(
      id === contentDigest(note) &&
        word(row.action) &&
        word(row.status) &&
        word(row.reason) &&
        [1, 2, 3].includes(row.rank) &&
        idList(row.evidenceIds) &&
        idList(row.affectedIds, false) &&
        row.evidenceIds.every((ref) => citations.has(ref)) &&
        (row.sides === undefined ||
          (Array.isArray(row.sides) &&
            row.sides.length >= 2 &&
            row.sides.every(
              (side) =>
                object(side) &&
                word(side.value) &&
                idList(side.claimIds) &&
                idList(side.evidenceIds, false) &&
                side.evidenceIds.every((ref) => citations.has(ref)),
            ))) &&
        (row.status !== "accepted" || row.acceptedId === undefined || fragments.has(row.acceptedId)),
      "review_note",
      3,
      id,
    );
  }
  const uniqueNotes = (notes: Note[]) => byId(new Map(notes.map((note) => [note.id, note])).values());
  const cutoffBasis =
    scope.cutoff.kind === "history" ? { kind: "history" as const, through: "0001-01-01" } : scope.cutoff;
  const rollover = {
    asOf: scope.asOf,
    cutoff: scope.cutoff,
    basis: contentDigest([
      scopeDigest({ ...scope, asOf: "0001-01-01", cutoff: cutoffBasis }),
      approval.schema.sha256,
      approval.records.sha256,
      approval.sources.sha256,
      approval.reconciliation.sha256,
    ]),
  };
  return {
    scope,
    scopeDigest: report.scopeDigest,
    rollover,
    extractPath,
    extractionFiles: extraction.files,
    schema,
    sources,
    records,
    citations,
    accepted,
    fragments,
    questions,
    corrections: uniqueNotes(corrections),
    escalations: uniqueNotes(escalations),
  };
}
export type Reviewed = Awaited<ReturnType<typeof load>>;

export async function priorDraftIds(data: Reviewed, priorScopeDigest: string) {
  async function draftRows<T extends { id: string }>(path: string) {
    const entry = data.extractionFiles?.find((file) => file.path === path);
    check(entry && hash(entry.sha256) && integer(entry.bytes), "extract_manifest");
    const bytes = await readLocal(join(dirname(data.extractPath), path), "extract_manifest", entry.sha256);
    check(bytes.length === entry.bytes, "extract_manifest");
    return index(lines<T>(bytes, "extract_manifest"), "extract_manifest");
  }
  const [spans, claims, questions] = await Promise.all([
    draftRows<EvidenceSpan>("evidence.jsonl"),
    draftRows<Claim>("claims.jsonl"),
    draftRows<OpenQuestion>("open-questions.jsonl"),
  ]);
  const spanIds = new Map<string, string>();
  for (const { id, ...span } of spans.values()) {
    check(
      span.scopeDigest === data.scopeDigest &&
        span.kbId === data.scope.kbId &&
        data.sources.get(span.sourceId)?.digest === span.sourceDigest &&
        id === contentDigest(span),
      "extract_manifest",
    );
    spanIds.set(id, contentDigest({ ...span, scopeDigest: priorScopeDigest }));
  }
  const claimIds = new Map<string, string>();
  for (const row of claims.values()) {
    const meta = row.extensions?.["org.ake.extract"];
    const source = meta && word(meta.sourceId) && data.sources.get(meta.sourceId);
    const primary = meta?.primaryEvidenceId;
    check(source && hash(primary) && spans.get(primary)?.sourceId === source.id, "extract_manifest");
    const identity = (primaryId: string) =>
      contentDigest([
        "claim",
        source.id,
        source.revision,
        meta.kind,
        meta.role,
        meta.status,
        row.date,
        primaryId,
        meta.details,
      ]);
    check(identity(primary) === row.id, "extract_manifest");
    claimIds.set(row.id, identity(spanIds.get(primary)!));
  }
  const priorIds = new Map([...spanIds, ...claimIds].map(([current, prior]) => [prior, current]));
  for (const row of questions.values()) {
    const meta = row.extensions?.["org.ake.extract"];
    const targets = meta?.targetClaimIds ?? [];
    check(
      meta &&
        word(meta.sourceId) &&
        word(meta.missing) &&
        idList(targets) &&
        idList(row.evidenceIds, false) &&
        row.evidenceIds.every((id) => spanIds.has(id)) &&
        targets.every((id) => claimIds.has(id)),
      "extract_manifest",
    );
    const identity = (evidence: string[], claims: string[]) =>
      contentDigest([
        "question",
        meta.sourceId,
        row.revision,
        meta.missing,
        row.prompt.trim().normalize("NFC").replace(/\s+/gu, " "),
        ids(evidence),
        ...(claims.length ? [ids(claims)] : []),
      ]);
    check(identity(row.evidenceIds, targets) === row.id, "extract_manifest");
    priorIds.set(
      identity(
        row.evidenceIds.map((id) => spanIds.get(id)!),
        targets.map((id) => claimIds.get(id)!),
      ),
      row.id,
    );
  }
  return priorIds;
}
