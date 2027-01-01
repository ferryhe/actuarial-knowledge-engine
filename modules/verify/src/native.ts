import { join, resolve } from "node:path";
import { contentDigest, schemaDigest, scopeDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { ArtifactIdentity, Claim, EvidenceSpan, OpenQuestion, Scope } from "../../../contracts/v1/src/index.ts";
import type { ResolveRequest } from "../../resolve/src/index.ts";
import {
  checkedScope,
  digest,
  equal,
  evidence,
  integer,
  json,
  lines,
  localPath,
  object,
  permitted,
  pinned,
  readPin,
  registry,
  requireCheck,
  unique,
  visible,
  word,
} from "./evidence.ts";
import type { Citation, ObservedEvidence } from "./evidence.ts";

type Handoff = { directory: string; contentDigest: string };
export type BuildRequest = {
  version: 1;
  mode: "build";
  scope: Scope;
  trustedScope: Scope;
  approval: ResolveRequest["approval"];
  extract: Handoff;
  resolution: Handoff;
};
type Part = Pick<EvidenceSpan, "field" | "start" | "end"> & { id: string; sha256: string };
type Fragment = {
  batchId: string;
  source: { id: string; digest: string; edition: string; revision: string };
  parts: Part[];
  claims: Claim[];
  openQuestions: OpenQuestion[];
  evidence: EvidenceSpan[];
  status: string;
};
type Coverage = {
  sourceId: string;
  status: string;
  batches: string[];
  revision: string;
  sourceDigest: string;
  nativeKey: string;
  fields: { field: string; bytes: number; confirmedBytes: number; sha256: string; verified: boolean }[];
};
type ReadReceipt = {
  batchId: string;
  sourceId: string;
  revision: string;
  covered: boolean;
  status: string;
  parts: Part[];
  provider?: { receipt?: { requestDigest: string; task: string; mode: string }; stopReason?: string };
};
type File = { path: string; bytes: number; sha256: string };
type Manifest = ArtifactIdentity & {
  runId?: string;
  contentDigest: string;
  status: string;
  scopeDigest: string;
  files: File[];
};
type ExtractManifest = Manifest & {
  runId: string;
  trustedScopeDigest: string;
  inputs: Record<string, string>;
  selectedSourceIds: string[] | null;
  counts: Record<string, number>;
  limits: { maxPartBytes: number; maxBatchBytes: number };
};
type ResolutionManifest = Manifest & {
  approvals: Record<string, string>;
  counts: Record<string, number>;
  queue: Pick<Disposition, "id" | "status" | "priority" | "reason" | "attempted">[];
  remaining: string[];
};

export type Proof = { value: string; evidence: Citation[]; asOf: Claim["date"]; draftClaimId?: string };
export type Disposition = {
  id: string;
  kbId: string;
  prompt: string;
  missing: string;
  sourceEvidence: Citation[];
  status: "resolved" | "still_open" | "unresolvable_in_scope";
  reason: string;
  answer?: Proof;
  missingItem?: { kind: "field" | "document"; name: string };
  superseded?: Proof[];
  trace: {
    phase: string;
    sourceId: string;
    field?: string;
    status?: string;
    bytes?: number;
    sha256?: string;
    batchId?: string;
  }[];
  relatedSourceIds: string[];
  targets: { id: string; kind: string }[];
  priority: { rank: number; category: string; reason: string };
  attempted: boolean;
};
export type Patch = {
  id: string;
  questionId: string;
  target: { id: string; kind: string };
  operation: string;
  publication: string;
  field: string;
  value: string;
  asOf: Claim["date"];
  evidence: Citation[];
  supportingClaimId?: string;
};
export type Relation = {
  id: string;
  predicate: string;
  subjectId: string;
  objectId: string;
  claimId?: string;
  evidence?: Citation[];
  newer?: { evidence: Citation };
  older?: { evidence: Citation };
};
export type Conflict = {
  id: string;
  kind: string;
  questionId?: string;
  basis?: unknown;
  sides: (Proof & { claimId?: string })[];
};

const extractFiles = [
  "claims.jsonl",
  "coverage.jsonl",
  "evidence.jsonl",
  "open-questions.jsonl",
  "read-receipts.jsonl",
];
const resolutionFiles = ["resolutions.jsonl", "draft-patches.jsonl", "relations.jsonl", "conflicts.jsonl"];

async function load<T extends Manifest>(
  reference: Handoff,
  base: string,
  request: BuildRequest,
  stage: "extract" | "resolve",
  expected: string[],
) {
  requireCheck(
    object(reference) && localPath(reference.directory) && digest(reference.contentDigest),
    "handoff_input",
    2,
  );
  const directory = resolve(base, reference.directory);
  const manifest = json<T>(
    await pinned(join(directory, stage === "extract" ? "manifest.json" : "resolution-report.json")),
  );
  const { contentDigest: supplied, runId, ...body } = manifest;
  const { scope } = request;
  requireCheck(
    supplied === reference.contentDigest &&
      supplied === contentDigest(body) &&
      body.version === 1 &&
      body.schema === "ake-contracts/v1" &&
      body.stage === stage &&
      body.status === "ok" &&
      body.implementationVersion === "1.0.0" &&
      body.schemaDigest === schemaDigest &&
      body.profileDigest === request.approval.schema.sha256 &&
      body.kbId === scope.kbId &&
      body.inputRevision === scope.inputRevision &&
      equal(body.scope, scope) &&
      body.scopeDigest === scopeDigest(scope) &&
      equal(
        body.parents,
        stage === "resolve" ? [{ stage: "extract", contentDigest: request.extract.contentDigest }] : [],
      ) &&
      (stage === "extract" ? word(runId) : runId === undefined) &&
      Array.isArray(body.files),
    "handoff_identity",
  );
  const files = unique(body.files, (file) => {
    requireCheck(
      object(file) &&
        (expected.includes(file.path) || (stage === "extract" && /^draft\/[0-9a-f]{64}\.json$/.test(file.path))) &&
        digest(file.sha256) &&
        integer(file.bytes),
      "handoff_inventory",
    );
    return file.path;
  });
  requireCheck(
    expected.every((file) => files.has(file)),
    "handoff_inventory",
  );
  const raw = new Map(
    await Promise.all(
      [...files].map(
        async ([name, file]) => [name, await pinned(join(directory, name), file.sha256, file.bytes)] as const,
      ),
    ),
  );
  return { manifest, raw };
}

const indexRows = <T extends { id: string }>(raw: Map<string, string>, name: string) =>
  unique(lines<T>(raw.get(name)!), (row) => {
    requireCheck(digest(row.id), "handoff_row");
    return row.id;
  });
export const proposal = (row: Claim | OpenQuestion) => row.extensions?.["org.ake.extract"] ?? {};

export async function native(request: BuildRequest, base: string) {
  checkedScope(request.scope, request.trustedScope);
  const { approval, scope } = request;
  requireCheck(object(approval) && object(approval.schema) && digest(approval.schema.sha256), "approval", 2);
  const [archive, schema, extraction, resolution] = await Promise.all([
    registry(approval, scope, base),
    readPin(base, approval.schema),
    load<ExtractManifest>(request.extract, base, request, "extract", extractFiles),
    load<ResolutionManifest>(request.resolution, base, request, "resolve", resolutionFiles),
    readPin(base, approval.anchors),
    ...(approval.groups ? [readPin(base, approval.groups)] : []),
  ]);
  const { sources } = archive;
  const { manifest, raw } = extraction;
  requireCheck(
    manifest.trustedScopeDigest === scopeDigest(request.trustedScope) &&
      ["schema", "records", "sources", "reconciliation"].every(
        (key) => manifest.inputs?.[key] === approval[key as keyof Required<BuildRequest["approval"]>]?.sha256,
      ) &&
      digest(manifest.inputs?.replay) &&
      integer(manifest.limits?.maxPartBytes) &&
      integer(manifest.limits?.maxBatchBytes) &&
      manifest.limits.maxPartBytes >= 4 &&
      manifest.limits.maxBatchBytes >= manifest.limits.maxPartBytes &&
      (manifest.selectedSourceIds === null ||
        (Array.isArray(manifest.selectedSourceIds) &&
          new Set(manifest.selectedSourceIds).size === manifest.selectedSourceIds.length &&
          manifest.selectedSourceIds.every((id) => sources.has(id)))),
    "extract_approval_binding",
  );
  const selected = manifest.selectedSourceIds === null ? undefined : new Set(manifest.selectedSourceIds);
  const claims = indexRows<Claim>(raw, "claims.jsonl");
  const spans = indexRows<EvidenceSpan>(raw, "evidence.jsonl");
  const questions = indexRows<OpenQuestion>(raw, "open-questions.jsonl");
  const cover = unique(lines<Coverage>(raw.get("coverage.jsonl")!), (row) => row.sourceId);
  const receipts = unique(lines<ReadReceipt>(raw.get("read-receipts.jsonl")!), (row) => row.batchId);
  const batches = new Map<string, { draft: Fragment; parts: ObservedEvidence[] }>();
  const observedClaims = new Set<string>();
  const observedQuestions = new Set<string>();
  const observedSpans = new Set<string>();

  function check<T extends { id: string }>(rows: T[], index: Map<string, T>, seen: Set<string>) {
    requireCheck(Array.isArray(rows), "draft_rows");
    for (const row of rows) {
      requireCheck(!seen.has(row.id) && index.has(row.id) && equal(index.get(row.id), row), "draft_index_binding");
      seen.add(row.id);
    }
  }

  const observe = (location: Parameters<typeof evidence>[2]) =>
    evidence(scope, sources.get(location.sourceId), location);
  const nativeCitation = (citation: Citation) => {
    const result = observe(citation);
    requireCheck(equal(citation, result.citation), "resolution_citation");
    return result;
  };
  for (const [sourceId, source] of sources) {
    const row = cover.get(sourceId);
    requireCheck(
      row &&
        row.sourceDigest === source.digest &&
        row.nativeKey === source.nativeKey &&
        row.revision === source.revision &&
        Array.isArray(row.batches) &&
        Array.isArray(row.fields),
      "extract_coverage",
    );
    if (!permitted(source, scope) || (selected && !selected.has(sourceId))) {
      requireCheck(
        row.status === "rejected" && row.batches.length === 0 && row.fields.length === 0,
        "extract_coverage",
      );
      continue;
    }
    const fieldParts = new Map<string, Part[]>();
    let hasDraft = false;
    for (const batchId of row.batches) {
      const read = receipts.get(batchId);
      requireCheck(
        !batches.has(batchId) &&
          read?.sourceId === sourceId &&
          read.revision === source.revision &&
          read.covered &&
          read.status === "complete" &&
          Array.isArray(read.parts) &&
          read.parts.length &&
          read.provider?.receipt?.task === "extract" &&
          read.provider.receipt.mode === "replay" &&
          digest(read.provider.receipt.requestDigest) &&
          ["end_turn", "stop_sequence"].includes(read.provider.stopReason ?? ""),
        "extract_read_receipt",
      );
      const draftRaw = raw.get("draft/" + batchId + ".json");
      requireCheck(draftRaw, "extract_missing_draft");
      const draft = json<Fragment>(draftRaw);
      requireCheck(
        draft.status === "proposal" &&
          draft.batchId === batchId &&
          draft.source?.id === sourceId &&
          draft.source.digest === source.digest &&
          draft.source.revision === source.revision &&
          draft.source.edition === source.edition &&
          equal(draft.parts, read.parts),
        "extract_draft",
      );
      const parts = read.parts.map(({ id, ...loc }) => {
        const item = observe({ sourceId, ...loc });
        requireCheck(
          sha256(item.citation.quote) === loc.sha256 &&
            contentDigest([source.digest, loc]) === id &&
            loc.end - loc.start <= manifest.limits.maxPartBytes,
          "extract_part",
        );
        const field = fieldParts.get(loc.field) ?? [];
        field.push({ id, ...loc });
        fieldParts.set(loc.field, field);
        return item;
      });
      requireCheck(
        parts.reduce((sum, part) => sum + part.citation.end - part.citation.start, 0) <=
          manifest.limits.maxBatchBytes &&
          contentDigest([sourceId, source.revision, read.parts.map(({ id }) => id)]) === batchId,
        "extract_batch_id",
      );
      check(draft.claims, claims, observedClaims);
      check(draft.openQuestions, questions, observedQuestions);
      check(draft.evidence, spans, observedSpans);
      const local = unique(draft.evidence, (span) => {
        const { citation } = observe(span);
        const { quote: _quote, edition: _edition, revision: _revision, locator: _locator, ...origin } = citation;
        requireCheck(
          span.sourceId === sourceId &&
            equal(span, origin) &&
            read.parts.some((part) => part.field === span.field && part.start <= span.start && span.end <= part.end),
          "draft_evidence",
        );
        return span.id;
      });
      for (const item of [...draft.claims, ...draft.openQuestions]) {
        requireCheck(
          item.kbId === scope.kbId &&
            item.revision === source.revision &&
            item.publication === "draft" &&
            proposal(item).batchId === batchId &&
            proposal(item).sourceId === sourceId &&
            visible(item.access, scope) &&
            Array.isArray(item.evidenceIds) &&
            item.evidenceIds.length &&
            item.evidenceIds.every((id) => local.has(id)),
          "draft_origin",
        );
      }
      hasDraft ||= draft.claims.length > 0 || draft.openQuestions.length > 0;
      batches.set(batchId, { draft, parts });
    }
    const fields = Object.entries(source.fields)
      .filter(([, item]) => visible(item.access, scope))
      .sort(([a], [b]) => (a < b ? -1 : 1));
    const coverage = fields.map(([field, { text }]) => {
      let confirmedBytes = 0;
      for (const part of (fieldParts.get(field) ?? []).sort((a, b) => a.start - b.start)) {
        requireCheck(confirmedBytes === part.start, "extract_incomplete_coverage");
        confirmedBytes = part.end;
      }
      requireCheck(confirmedBytes === Buffer.byteLength(text), "extract_incomplete_coverage");
      return { field, bytes: confirmedBytes, confirmedBytes, sha256: sha256(text), verified: true };
    });
    requireCheck(
      equal(coverage, row.fields) && row.status === (hasDraft ? "complete" : "empty"),
      "extract_incomplete_coverage",
    );
  }
  requireCheck(
    cover.size === sources.size &&
      batches.size === receipts.size &&
      batches.size + extractFiles.length === raw.size &&
      observedClaims.size === claims.size &&
      observedQuestions.size === questions.size &&
      observedSpans.size === spans.size &&
      equal(manifest.counts, {
        sources: cover.size,
        batches: batches.size,
        claims: claims.size,
        evidence: spans.size,
        openQuestions: questions.size,
      }),
    "extract_inventory",
  );

  const approved = Object.fromEntries(Object.entries(approval).map(([key, pin]) => [key, pin.sha256]));
  requireCheck(equal(resolution.manifest.approvals, approved), "resolution_approval_binding");
  const dispositions = indexRows<Disposition>(resolution.raw, "resolutions.jsonl");
  const patches = indexRows<Patch>(resolution.raw, "draft-patches.jsonl");
  const relations = indexRows<Relation>(resolution.raw, "relations.jsonl");
  const conflicts = indexRows<Conflict>(resolution.raw, "conflicts.jsonl");
  for (const row of [...patches.values(), ...relations.values(), ...conflicts.values()]) {
    const { id, ...data } = row;
    requireCheck(id === contentDigest(data), "resolution_row_id");
  }
  const counts = { questions: questions.size, resolved: 0, still_open: 0, unresolvable_in_scope: 0 };
  const remaining: string[] = [];
  const queue = [];
  for (const row of dispositions.values()) {
    const original = questions.get(row.id);
    requireCheck(
      original &&
        row.prompt === original.prompt &&
        row.missing === proposal(original).missing &&
        row.kbId === scope.kbId &&
        ["resolved", "still_open", "unresolvable_in_scope"].includes(row.status) &&
        (row.status === "resolved") === !!row.answer &&
        (row.status === "unresolvable_in_scope"
          ? row.missingItem && ["field", "document"].includes(row.missingItem.kind) && word(row.missingItem.name)
          : row.missingItem === undefined) &&
        Array.isArray(row.sourceEvidence) &&
        Array.isArray(row.trace) &&
        Array.isArray(row.targets) &&
        Array.isArray(row.relatedSourceIds) &&
        equal(row.sourceEvidence.map(({ id }) => id).sort(), [...original.evidenceIds].sort()),
      "resolution_question",
    );
    row.sourceEvidence.forEach(nativeCitation);
    for (const proof of [...(row.answer ? [row.answer] : []), ...(row.superseded ?? [])]) {
      requireCheck(
        word(proof.value) &&
          Array.isArray(proof.evidence) &&
          proof.evidence.length &&
          (!proof.draftClaimId || claims.has(proof.draftClaimId)),
        "resolution_proof",
      );
      proof.evidence.forEach(nativeCitation);
    }
    for (const read of row.trace) {
      if (read.phase !== "original" || read.status !== "read") continue;
      const source = sources.get(read.sourceId);
      const field = source && read.field && Object.hasOwn(source.fields, read.field) && source.fields[read.field];
      requireCheck(
        source &&
          permitted(source, scope) &&
          field &&
          visible(field.access, scope) &&
          Buffer.byteLength(field.text) === read.bytes &&
          sha256(field.text) === read.sha256,
        "resolution_read",
      );
    }
    counts[row.status]++;
    if (row.status === "still_open") remaining.push(row.id);
    const { id, status, priority, reason, attempted } = row;
    queue.push({ id, status, priority, reason, attempted });
  }
  requireCheck(
    dispositions.size === questions.size &&
      equal(counts, resolution.manifest.counts) &&
      equal(remaining, resolution.manifest.remaining) &&
      equal(queue, resolution.manifest.queue),
    "resolution_inventory",
  );
  for (const patch of patches.values()) {
    const row = dispositions.get(patch.questionId);
    requireCheck(
      row?.answer &&
        patch.field === row.missing &&
        patch.value === row.answer.value &&
        patch.supportingClaimId === row.answer.draftClaimId &&
        patch.operation === "propose_field" &&
        patch.publication === "proposed" &&
        equal(patch.asOf, row.answer.asOf) &&
        equal(patch.evidence, row.answer.evidence) &&
        row.targets.some((target) => equal(patch.target, target)),
      "resolution_patch",
    );
  }
  for (const relation of relations.values()) {
    requireCheck(
      word(relation.predicate) && word(relation.subjectId) && word(relation.objectId),
      "resolution_relation",
    );
    relationEvidence(relation).forEach(nativeCitation);
  }
  for (const conflict of conflicts.values()) {
    requireCheck(
      Array.isArray(conflict.sides) && (!conflict.questionId || dispositions.has(conflict.questionId)),
      "resolution_conflict",
    );
    for (const side of conflict.sides) side.evidence.forEach(nativeCitation);
  }
  return {
    ...archive,
    schema,
    claims,
    questions,
    spans,
    batches,
    dispositions,
    patches,
    relations,
    conflicts,
    observe,
    nativeCitation,
  };
}

export function relationEvidence(row: Relation): Citation[] {
  return row.evidence ?? (row.newer && row.older ? [row.newer.evidence, row.older.evidence] : []);
}
