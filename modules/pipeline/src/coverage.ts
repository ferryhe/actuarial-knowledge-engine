import { join } from "node:path";
import { contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Scope, Source } from "../../../contracts/v1/src/index.ts";
import type { ReplayOptions } from "../../../providers/claude/src/index.ts";
import { check, digest, inventory, natural, order, readJson, rows, same } from "./run.ts";
import type { File } from "./run.ts";

type Part = { id: string; field: string; start: number; end: number; sha256: string };
type Field = { field: string; bytes: number; sha256: string; confirmedBytes: number; verified: boolean };
type SourceRead = {
  sourceId: string;
  sourceDigest: string;
  nativeKey: string;
  revision: string;
  status: string;
  fields: Field[];
  batches: string[];
};
type Read = {
  batchId: string;
  sourceId: string;
  revision: string;
  parts: Part[];
  covered: boolean;
  status: string;
  provider?: { attempts: number; receipt?: { requestDigest: string; mode: string; task: string } };
};
type ReviewRead = Omit<Read, "revision" | "provider"> & {
  sourceDigest: string;
  requestDigest: string;
  verifiedPartIds: string[];
};
export type Recordings = Record<string, ReplayOptions["replay"]>;
export type Coverage = { sources: SourceRead[]; batches: Pick<Read, "batchId" | "sourceId" | "revision" | "parts">[] };

export async function planned(path: string): Promise<Coverage> {
  const sources = await rows<SourceRead>(join(path, "coverage.jsonl"));
  const batches = (await rows<Read>(join(path, "read-receipts.jsonl"))).map(
    ({ batchId, sourceId, revision, parts }) => ({ batchId, sourceId, revision, parts }),
  );
  return { sources, batches };
}

function lastDay(date: Source["date"]) {
  if (date.status === "unknown") return "";
  if (date.precision === "day") return date.value;
  if (date.precision === "year") return date.value + "-12-31";
  const end = new Date(date.value + "-01T00:00:00Z");
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  return end.toISOString().slice(0, 10);
}

export async function checkCensus(
  plan: Coverage,
  sourceFile: string,
  scope: Scope,
  limits: {
    maxPartBytes: number;
    maxBatchBytes: number;
  },
) {
  const originals = await rows<Source>(sourceFile);
  const sources = new Map(originals.map((source) => [source.id, source]));
  const batches = new Map(plan.batches.map((batch) => [batch.batchId, batch]));
  check(
    sources.size === originals.length && plan.sources.length === sources.size && batches.size === plan.batches.length,
    "plan_coverage",
  );
  for (const { sourceId, sourceDigest, revision, nativeKey, status, fields, batches: assigned } of plan.sources) {
    const source = sources.get(sourceId);
    check(
      source && source.digest === sourceDigest && source.revision === revision && source.nativeKey === nativeKey,
      "plan_coverage",
    );
    sources.delete(sourceId);
    const day = lastDay(source.date);
    const included =
      scope.visibility.some((access) => access === source.access) &&
      day &&
      day <= scope.asOf &&
      (scope.cutoff.kind === "history" ? day <= scope.cutoff.through : source.edition === scope.cutoff.ref);
    if (!included) {
      check(status === "rejected" && !fields.length && !assigned.length, "plan_coverage");
      continue;
    }
    check(status !== "rejected", "plan_coverage");
    const fieldBytes = new Map(
      Object.entries(source.fields)
        .sort(([a], [b]) => order(a, b))
        .filter(([, { access }]) => scope.visibility.some((allowed) => allowed === access))
        .map(([name, { text }]) => [name, Buffer.from(text)]),
    );
    check(
      same(
        fields.map(({ field, bytes, sha256 }) => ({ field, bytes, sha256 })),
        [...fieldBytes].map(([field, data]) => ({ field, bytes: data.length, sha256: sha256(data) })),
      ),
      "plan_fields",
    );
    const offsets = new Map<string, number>();
    for (const id of assigned) {
      const batch = batches.get(id);
      check(
        batch?.sourceId === sourceId &&
          batch.revision === revision &&
          batch.parts.length > 0 &&
          batch.batchId === contentDigest([sourceId, revision, batch.parts.map(({ id }) => id)]),
        "plan_batch",
      );
      let total = 0;
      for (const { id, field, start, end, sha256: digest } of batch.parts) {
        const bytes = fieldBytes.get(field);
        check(
          bytes &&
            start === (offsets.get(field) ?? 0) &&
            natural(end) &&
            end > start &&
            end <= bytes.length &&
            end - start <= limits.maxPartBytes &&
            (bytes[end] & 0xc0) !== 0x80 &&
            digest === sha256(bytes.subarray(start, end)) &&
            id === contentDigest([sourceDigest, { field, start, end, sha256: digest }]),
          "plan_part",
        );
        offsets.set(field, end);
        total += end - start;
      }
      check(total <= limits.maxBatchBytes, "plan_batch");
      batches.delete(id);
    }
    check(
      [...fieldBytes].every(([field, bytes]) => (offsets.get(field) ?? 0) === bytes.length),
      "plan_fields",
    );
  }
  check(sources.size === 0 && batches.size === 0, "plan_coverage");
}

export async function manifest(path: string, name: string, approved: string) {
  const document = await readJson<{ contentDigest: string; runId?: string; status: string; files: File[] }>(
    join(path, name),
  );
  const { contentDigest: reported, runId: _run, ...body } = document;
  check(
    reported === approved && reported === contentDigest(body) && body.status === "ok" && Array.isArray(body.files),
    "stage_manifest",
  );
  const files = (await inventory(path)).filter((file) => file.path !== name);
  check(
    body.files.length === files.length &&
      files.every((actual) =>
        body.files.some(
          (expected) =>
            expected.path === actual.path && expected.sha256 === actual.sha256 && expected.bytes === actual.bytes,
        ),
      ),
    "stage_inventory",
  );
  return document;
}

export async function checkedExtract(path: string, plan: Coverage, replay: Recordings) {
  const [reads, sources] = await Promise.all([
    rows<Read>(join(path, "read-receipts.jsonl")),
    rows<SourceRead>(join(path, "coverage.jsonl")),
  ]);
  check(reads.length === plan.batches.length && sources.length === plan.sources.length, "extract_coverage");
  for (const [index, expected] of plan.batches.entries()) {
    const { batchId, sourceId, revision, parts, status, covered, provider } = reads[index];
    check(
      same({ batchId, sourceId, revision, parts }, expected) &&
        status === "complete" &&
        covered &&
        provider?.attempts === 1 &&
        provider.receipt?.mode === "replay" &&
        provider.receipt.task === "extract" &&
        digest(provider.receipt.requestDigest) &&
        provider.receipt.requestDigest === replay[batchId]?.requestDigest,
      "extract_coverage",
    );
  }
  for (const [index, source] of sources.entries()) {
    const expected = plan.sources[index];
    const { sourceId, sourceDigest, nativeKey, revision, fields, batches, status } = source;
    const identity = { sourceId, sourceDigest, nativeKey, revision, batches };
    const fieldsOf = (row: SourceRead) => row.fields.map(({ field, bytes, sha256 }) => ({ field, bytes, sha256 }));
    const expectedIdentity = {
      sourceId: expected.sourceId,
      sourceDigest: expected.sourceDigest,
      nativeKey: expected.nativeKey,
      revision: expected.revision,
      batches: expected.batches,
    };
    check(
      same(identity, expectedIdentity) &&
        same(fieldsOf(source), fieldsOf(expected)) &&
        (expected.status === "rejected" ? status === "rejected" : status === "complete" || status === "empty") &&
        fields.every(({ bytes, confirmedBytes, verified }) => verified && bytes === confirmedBytes),
      "extract_coverage",
    );
  }
}

export async function checkedReview(path: string, plan: Coverage, replay: Recordings) {
  const reads = await rows<ReviewRead>(join(path, "read-receipts.jsonl"));
  const batches = new Map(plan.batches.map((batch) => [batch.batchId, batch]));
  const sourceDigests = new Map(plan.sources.map((source) => [source.sourceId, source.sourceDigest]));
  check(reads.length === batches.size, "analyze_coverage");
  for (const row of reads) {
    const batch = batches.get(row.batchId);
    check(
      batch &&
        batch.sourceId === row.sourceId &&
        row.sourceDigest === sourceDigests.get(row.sourceId) &&
        row.status === "complete" &&
        row.covered &&
        same(row.parts, batch.parts) &&
        same(
          row.verifiedPartIds,
          batch.parts.map(({ id }) => id),
        ) &&
        digest(row.requestDigest) &&
        replay[row.requestDigest]?.requestDigest === row.requestDigest,
      "analyze_coverage",
    );
    batches.delete(row.batchId);
  }
}
