import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { canonical, contentDigest, scopeDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Claim, EvidenceSpan, OpenQuestion, Source } from "../../../contracts/v1/src/index.ts";
import { invokeClaude } from "../../../providers/claude/src/index.ts";
import type { ModelResult } from "../../../providers/claude/src/index.ts";
import { confirmed, modelRequest, partLocation, plan } from "./batch.ts";
import { checkRequest, ExtractError, lastDay, object, readInput } from "./input.ts";
import type { ExtractRequest } from "./input.ts";
import { locator, proposals } from "./proposals.ts";

export { ExtractError } from "./input.ts";
export type { ExtractRequest } from "./input.ts";

type State = "complete" | "empty" | "rejected" | "failed";
type BatchRead = {
  batchId: string;
  sourceId: string;
  revision: string;
  parts: ReturnType<typeof partLocation>[];
  covered: boolean;
  status: "complete" | "failed";
  reason: string;
  provider?: Pick<ModelResult, "receipt" | "stopReason" | "attempts" | "usage">;
};

async function fresh(path: string): Promise<void> {
  const previous = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (previous) throw new ExtractError("output_not_fresh", 2);
}

function exclusion(source: Source, request: ExtractRequest, selected: ReadonlySet<string> | undefined): string {
  const { scope } = request;
  if (selected && !selected.has(source.id)) return "source_not_selected";
  if (!scope.visibility.some((access) => access === source.access)) return "source_access";
  const date = source.date.status === "known" && lastDay(source.date.value);
  if (
    !date ||
    date > scope.asOf ||
    (scope.cutoff.kind === "history" && date > scope.cutoff.through) ||
    (scope.cutoff.kind === "edition" && source.edition !== scope.cutoff.ref)
  )
    return "source_date_or_edition";
  return "";
}

function sourceKey(source: Source): string {
  return canonical([source.nativeKey, source.revision, source.id]);
}

export async function extract(input: ExtractRequest, output: string, base = process.cwd(), invoke = invokeClaude) {
  const request = structuredClone(input);
  checkRequest(request);
  const target = resolve(output);
  await fresh(target);
  const { identity, schema, sources, bySource, replay } = await readInput(request, base);
  const selected = request.sourceIds && new Set(request.sourceIds);
  const excluded = new Map(sources.map((source) => [source.id, exclusion(source, request, selected)]));
  const permitted = new Map(sources.filter(({ id }) => !excluded.get(id)).map((source) => [source.id, source]));
  const claims: Claim[] = [];
  const evidence: EvidenceSpan[] = [];
  const questions: OpenQuestion[] = [];
  const coverage = [];
  const receipts: BatchRead[] = [];
  const files = new Map<string, string>();
  let failed = false;
  const order = (a: string, b: string) => (a < b ? -1 : a === b ? 0 : 1);

  for (const source of sources.sort((left, right) => order(sourceKey(left), sourceKey(right)))) {
    const sourceId = source.id;
    const { revision, digest: sourceDigest, nativeKey } = source;
    const records = (bySource.get(sourceId) ?? [])
      .filter((record) => request.scope.visibility.some((access) => access === record.access))
      .map(({ id, revision }) => ({ id, revision }))
      .sort((left, right) => order(left.id, right.id));
    const baseRow = { sourceId, revision, sourceDigest, nativeKey, records };
    const excludedReason = excluded.get(sourceId);
    if (excludedReason) {
      coverage.push({ ...baseRow, status: "rejected", reason: excludedReason, fields: [], batches: [] });
      continue;
    }

    const { fields, batches } = plan(source, request);
    const completed = [];
    const sourceReads: BatchRead[] = [];
    const confirmedFields = new Map<
      string,
      { bytes: number; hash: ReturnType<typeof createHash>; contiguous: boolean }
    >();
    let status: State = "empty";
    let reason = fields.length ? "no_nonempty_fields" : "no_authorized_fields";
    for (const batch of batches) {
      const report: BatchRead = {
        batchId: batch.id,
        sourceId,
        revision,
        parts: batch.parts.map(partLocation),
        covered: false,
        status: "failed",
        reason: "missing_replay",
      };
      sourceReads.push(report);
      const recording = Object.hasOwn(replay, batch.id) ? replay[batch.id] : undefined;
      if (!recording) continue;
      let result: ModelResult;
      try {
        result = await invoke(modelRequest(batch, source, request, schema), {
          mode: "replay",
          replay: recording,
          metering: request.provider.metering,
        });
      } catch {
        report.reason = "provider_exception";
        continue;
      }
      const { receipt, stopReason, attempts, usage } = result;
      report.provider = { receipt, stopReason, attempts, usage };
      if (result.status !== "ok") {
        report.reason = result.status;
        continue;
      }
      if (
        receipt?.mode !== "replay" ||
        receipt.task !== "extract" ||
        receipt.model !== request.provider.model ||
        receipt.requestDigest !== recording.requestDigest
      ) {
        report.reason = "unbound_replay";
        continue;
      }
      if (stopReason !== "end_turn" && stopReason !== "stop_sequence") {
        report.reason = "truncated";
        continue;
      }
      const value = result.output.kind === "extract" && result.output.value;
      if (!object(value) || !confirmed(batch.parts, value.reads)) {
        report.reason = "unconfirmed_parts";
        continue;
      }
      report.covered = true;
      for (const part of batch.parts) {
        const field = confirmedFields.get(part.field) ?? { bytes: 0, hash: createHash("sha256"), contiguous: true };
        field.contiguous &&= field.bytes === part.start;
        field.hash.update(part.text);
        field.bytes += part.end - part.start;
        confirmedFields.set(part.field, field);
      }
      const draft = proposals(value, source, batch, request, permitted);
      if (!draft.ok) {
        report.reason = draft.reason;
        continue;
      }
      report.status = "complete";
      report.reason = "";
      completed.push({ batch, draft });
    }

    receipts.push(...sourceReads);
    const incomplete = sourceReads.find((read) => read.status === "failed");
    const readFields = fields.map((field) => {
      const read = confirmedFields.get(field.field);
      const verified = read
        ? read.contiguous && read.bytes === field.bytes && read.hash.digest("hex") === field.sha256
        : field.bytes === 0;
      return { ...field, confirmedBytes: read?.bytes ?? 0, verified };
    });
    if (incomplete || readFields.some(({ verified }) => !verified)) {
      failed = true;
      reason = incomplete?.reason ?? "incomplete_coverage";
      status = incomplete && rejection.has(reason) ? "rejected" : "failed";
    } else if (completed.length) {
      status = completed.some(({ draft }) => draft.claims.length || draft.questions.length) ? "complete" : "empty";
      reason = status === "empty" ? completed.map(({ draft }) => draft.emptyReason).join(" / ") : "";
      for (const { batch, draft } of completed) {
        const location = {
          id: sourceId,
          nativeKey,
          revision,
          digest: sourceDigest,
          edition: source.edition,
          date: source.date,
          publication: source.publication,
          locator: locator(source),
          records,
        };
        files.set(
          "draft/" + batch.id + ".json",
          canonical({
            batchId: batch.id,
            source: location,
            parts: batch.parts.map(partLocation),
            status: "proposal",
            claims: draft.claims,
            evidence: draft.evidence,
            openQuestions: draft.questions,
            emptyReason: draft.emptyReason,
          }),
        );
        claims.push(...draft.claims);
        evidence.push(...draft.evidence);
        questions.push(...draft.questions);
      }
    }
    coverage.push({ ...baseRow, status, reason, fields: readFields, batches: batches.map(({ id }) => id) });
  }

  const lines = <T>(values: T[]) => values.map(canonical).join("");
  files.set("claims.jsonl", lines(claims));
  files.set("evidence.jsonl", lines(evidence));
  files.set("open-questions.jsonl", lines(questions));
  files.set("coverage.jsonl", lines(coverage));
  files.set("read-receipts.jsonl", lines(receipts));
  const status = failed ? "failed" : "ok";
  const manifest = {
    ...identity,
    status,
    scopeDigest: scopeDigest(request.scope),
    trustedScopeDigest: scopeDigest(request.trustedScope),
    inputs: {
      schema: request.schema.sha256,
      records: request.records.sha256,
      sources: request.sources.sha256,
      reconciliation: request.reconciliation.sha256,
      replay: request.provider.replay.sha256,
    },
    selectedSourceIds: selected ? [...selected].sort() : null,
    limits: request.limits,
    counts: {
      sources: coverage.length,
      batches: receipts.length,
      claims: claims.length,
      evidence: evidence.length,
      openQuestions: questions.length,
    },
    files: [...files]
      .sort(([left], [right]) => order(left, right))
      .map(([path, bytes]) => ({ path, bytes: Buffer.byteLength(bytes), sha256: sha256(bytes) })),
  };
  const runId = randomUUID();
  const verified = { ...manifest, runId, contentDigest: contentDigest(manifest) };
  files.set("manifest.json", canonical(verified));
  await mkdir(dirname(target), { recursive: true });
  const stage = await mkdtemp(join(dirname(target), ".extract-"));
  try {
    await mkdir(join(stage, "draft"));
    for (const [path, bytes] of files) await writeFile(join(stage, path), bytes, { flag: "wx" });
    await fresh(target);
    await rename(stage, target);
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
  return { status, runId, manifest: "manifest.json", contentDigest: verified.contentDigest } as const;
}

const rejection = new Set([
  "invalid_span",
  "invalid_fact",
  "invalid_question",
  "unverified_qualifier",
  "invalid_as_of",
  "invalid_proposals",
  "unverified_status",
  "unverified_denominator",
  "missing_denominator_question",
  "missing_empty_reason",
]);
