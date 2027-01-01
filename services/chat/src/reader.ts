import { contentDigest, scopeDigest } from "../../../contracts/v1/src/index.ts";
import type { EvidenceSpan, Scope, Source } from "../../../contracts/v1/src/index.ts";
import type { createRuntime } from "../../../modules/release/src/index.ts";
import { ChatError, digest, exact, natural } from "./budget.ts";
import type { EffectiveFilters, Passage, RecordAccess, Reference, Search, Site } from "./types.ts";

type Runtime = ReturnType<typeof createRuntime>;
export type Reader = Parameters<Parameters<Runtime["run"]>[1]>[0];
const indexPath = "index/originals/record-index.json";
const sourcesPath = "index/originals/sources.jsonl";
const maxQuoteBytes = 8192;
type ScopedOriginal = { source: Source; recordVisibility: Readonly<Scope["visibility"]> };
const sourceOf = new WeakMap<Passage, ScopedOriginal>();

export function providerEvidence(passage: Passage, scope: Scope) {
  const original = sourceOf.get(passage);
  if (!original) throw new ChatError("evidence");
  const { sourceId, sourceDigest, field, start, end } = passage.reference;
  const span: EvidenceSpan = {
    kbId: scope.kbId,
    scopeDigest: scopeDigest(scope),
    id: contentDigest(passage.reference),
    sourceId,
    sourceDigest,
    field,
    start,
    end,
  };
  return { span, ...original };
}

function lastDay(date: Source["date"]) {
  if (date.status !== "known") return "";
  if (date.precision === "day") return date.value;
  if (date.precision === "year") return date.value + "-12-31";
  const [year, month] = date.value.split("-").map(Number);
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

export function isReference(value: unknown): value is Reference {
  return (
    exact(value, ["sourceId", "sourceDigest", "edition", "field", "start", "end", "quoteSha256"]) &&
    digest(value.sourceId) &&
    digest(value.sourceDigest) &&
    digest(value.quoteSha256) &&
    typeof value.edition === "string" &&
    /^[a-z0-9][a-z0-9._:-]{0,127}$/iu.test(value.edition) &&
    typeof value.field === "string" &&
    /^[a-z][a-z0-9_]{0,127}$/iu.test(value.field) &&
    natural(value.start) &&
    natural(value.end) &&
    value.end > value.start &&
    value.end - value.start <= maxQuoteBytes
  );
}

const visible = (access: Source["access"], scope: Scope): access is "public" | "restricted" =>
  scope.visibility.some((entry) => entry === access);

export function recordVisibility(
  recordId: string | null,
  classification: Readonly<RecordAccess> | undefined,
  scope: Scope,
  approved: Readonly<Scope["visibility"]>,
) {
  if (recordId === null) return [];
  if (
    classification?.recordId === recordId &&
    classification.inputRevision === scope.inputRevision &&
    classification.inputRoot === scope.inputRoot
  ) {
    const { access } = classification;
    return visible(access, scope) && approved.includes(access) ? [access] : null;
  }
  // The projection proves membership in the mount's full visibility set.
  return approved.every((access) => scope.visibility.includes(access)) ? approved : null;
}

export async function scopedReader(
  reader: Readonly<Reader>,
  scope: Scope,
  approvedVisibility: Readonly<Scope["visibility"]>,
  filters: EffectiveFilters,
  editions: ReadonlySet<string>,
  classify: Site["classify"],
  maxBytes: number,
  signal: AbortSignal,
) {
  const files = reader.inventory().files.filter(({ path }) => path === sourcesPath || path === indexPath);
  if (files.length !== 2 || files.reduce((sum, file) => sum + file.bytes, 0) > maxBytes) throw new ChatError("reader");
  const [bytes, indexBytes] = await Promise.all([reader.read(sourcesPath), reader.read(indexPath)]);
  signal.throwIfAborted();
  const sources = new Map<string, ScopedOriginal>();
  const asOf = scope.cutoff.kind === "history" && scope.cutoff.through < scope.asOf ? scope.cutoff.through : scope.asOf;
  const catalog = JSON.parse(indexBytes.toString("utf8")) as {
    rows: { sourceId: string; recordId: string | null; recordDate: Source["date"] | null }[];
  };
  const records = new Map(catalog.rows.map((entry) => [entry.sourceId, entry]));
  for (const line of bytes.toString("utf8").trimEnd().split("\n")) {
    if (!line) continue;
    const source = JSON.parse(line) as Source;
    const day = lastDay(source.date);
    if (
      source.kbId !== scope.kbId ||
      source.inputRevision !== scope.inputRevision ||
      source.publication !== "published" ||
      !visible(source.access, scope) ||
      !day ||
      day > asOf ||
      !editions.has(source.edition) ||
      (filters.edition && source.edition !== filters.edition)
    )
      continue;
    const row = records.get(source.id);
    if (!row || (row.recordId !== null && !digest(row.recordId))) continue;
    const { recordId, recordDate } = row;
    if (recordDate?.status === "known" && recordDate.role !== "effective" && lastDay(recordDate) > asOf) continue;
    const metadata = classify(structuredClone(source), recordId);
    if (
      !metadata ||
      !filters.recordKinds.includes(metadata.recordKind) ||
      !Object.entries(filters.dimensions).every(([key, allowed]) => allowed.includes(metadata.dimensions[key]))
    )
      continue;
    const access = recordVisibility(recordId, metadata.recordAccess, scope, approvedVisibility);
    if (access) sources.set(source.id, { source, recordVisibility: access });
  }

  function access(sourceId: string, field: string): Passage["access"] | undefined {
    const original = sources.get(sourceId);
    if (!original || !Object.hasOwn(original.source.fields, field)) return;
    const fieldAccess = original.source.fields[field].access;
    if (!visible(fieldAccess, scope)) return;
    return [original.source.access, fieldAccess, ...original.recordVisibility].includes("restricted")
      ? "restricted"
      : "public";
  }

  function passage(reference: Reference, quote: string, access: Passage["access"]) {
    const value = { reference, quote, access };
    sourceOf.set(value, sources.get(reference.sourceId)!);
    return value;
  }

  async function expand(reference: Reference): Promise<Passage | null> {
    signal.throwIfAborted();
    if (!isReference(reference)) return null;
    const { sourceId, sourceDigest, edition, field, start, end, quoteSha256 } = reference;
    const permitted = access(sourceId, field);
    if (!permitted || sources.get(sourceId)?.source.edition !== edition) return null;
    const result = await reader.readEvidence({
      selector: { sourceId },
      field,
      range: { start, end },
      expected: { sourceDigest, quoteSha256 },
    });
    signal.throwIfAborted();
    if (result.status !== "ok") return null;
    const { receipt, text } = result.value;
    if (
      receipt.kbId !== scope.kbId ||
      receipt.inputRevision !== scope.inputRevision ||
      receipt.inputRoot !== scope.inputRoot ||
      receipt.sourceId !== sourceId ||
      receipt.edition !== edition ||
      receipt.field !== field ||
      receipt.start !== start ||
      receipt.end !== end ||
      receipt.quoteSha256 !== quoteSha256 ||
      receipt.sourceDigest !== sourceDigest
    ) {
      return null;
    }
    const recordDay = receipt.recordDate && lastDay(receipt.recordDate);
    if (recordDay && receipt.recordDate?.role !== "effective" && recordDay > asOf) return null;
    return passage({ sourceId, sourceDigest, edition, field, start, end, quoteSha256 }, text, permitted);
  }

  const search: Search = async (text) => {
    signal.throwIfAborted();
    if (typeof text !== "string" || !text.trim() || text.length > 4000) return [];
    const terms = [
      ...new Set(
        text
          .normalize("NFKC")
          .toLowerCase()
          .match(/[\p{L}\p{M}\p{N}]+/gu) ?? [],
      ),
    ];
    const ranked = [];
    for (const [sourceId, { source }] of sources) {
      for (const [field, part] of Object.entries(source.fields)) {
        const permitted = access(sourceId, field);
        if (!permitted || Buffer.byteLength(part.text) > maxQuoteBytes || !part.text.trim()) continue;
        const lexical = part.text.normalize("NFKC").toLowerCase();
        const score = terms.filter((term) => lexical.includes(term)).length;
        if (score) ranked.push({ sourceId, field, permitted, score });
      }
    }
    ranked.sort((left, right) => right.score - left.score);
    const passages: Passage[] = [];
    for (const { sourceId, field, permitted } of ranked.slice(0, 12)) {
      const read = await reader.readEvidence({ selector: { sourceId }, field });
      signal.throwIfAborted();
      if (read.status !== "ok") throw new ChatError("reader");
      const { edition, sourceDigest, start, end, quoteSha256 } = read.value.receipt;
      const recordDay = read.value.receipt.recordDate && lastDay(read.value.receipt.recordDate);
      if (recordDay && read.value.receipt.recordDate?.role !== "effective" && recordDay > asOf) continue;
      passages.push(
        passage({ sourceId, sourceDigest, edition, field, start, end, quoteSha256 }, read.value.text, permitted),
      );
    }
    return passages;
  };
  return { expand, search };
}

export const referenceKey = (reference: Reference) => contentDigest(reference);
