import { gunzipSync } from "node:zlib";
import { checkSuites, compare } from "../../eval/src/index.ts";
import type { Comparison } from "../../eval/src/index.ts";
import { exact, hash, notFound, object, pinned, readPin, requireRelease, utf8 } from "./files.ts";
import type { Evaluation, Manifest, Study } from "./types.ts";

function locate(document: unknown, locator: string) {
  requireRelease(typeof locator === "string" && /^(?:\/(?:[^~/]|~[01])*)+$/u.test(locator), "anchor_locator");
  for (const part of locator.slice(1).split("/")) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    requireRelease(
      Array.isArray(document)
        ? /^(?:0|[1-9]\d*)$/u.test(key) && Number(key) < document.length
        : object(document) && Object.hasOwn(document, key),
      "anchor_not_found",
    );
    document = (document as Record<string, unknown>)[key];
  }
}

function missingFile(error: unknown): undefined {
  if (!notFound(error)) throw error;
}

export async function evaluate(manifest: Manifest, study: Study | undefined, base: string): Promise<Evaluation> {
  const { kbId, candidateDigest, mode } = manifest;
  const blocked = (reason: string): Evaluation => ({
    status: "blocked",
    reason,
    kbId,
    result: null,
    conditions: null,
    arm: null,
  });
  if (!study) return blocked("reviewed_suite_missing");

  // All pins come from the operator's configuration. The candidate never supplies them.
  const [suite, rubric] = await Promise.all([
    readPin<{ cases: { anchors: { sourceId: string; sourceDigest: string; locator: string }[] }[] }>(
      study.suite,
      base,
    ).catch(missingFile),
    readPin<unknown>(study.rubric, base).catch(missingFile),
  ]);
  if (suite === undefined) return blocked("reviewed_suite_missing");
  if (rubric === undefined) return blocked("rubric_missing");
  requireRelease(exact(rubric, "version criteria criticalDefects"), "rubric_contract");
  requireRelease(Array.isArray(suite?.cases), "suite_contract");
  const documents = new Map<string, unknown>();
  for (const item of suite.cases) {
    requireRelease(Array.isArray(item.anchors), "anchor_contract");
    for (const anchor of item.anchors) {
      requireRelease(
        typeof anchor.sourceId === "string" && Object.hasOwn(study.sources, anchor.sourceId),
        "anchor_source",
      );
      const source = study.sources[anchor.sourceId];
      requireRelease(
        anchor.sourceDigest === source.sha256 && (source.encoding === undefined || source.encoding === "gzip"),
        "anchor_digest",
      );
      if (!documents.has(anchor.sourceId)) {
        const bytes = await pinned(source, base).catch(missingFile);
        if (bytes === undefined) return blocked("anchor_source_missing");
        documents.set(anchor.sourceId, JSON.parse(utf8(source.encoding === "gzip" ? gunzipSync(bytes) : bytes)));
      }
      locate(documents.get(anchor.sourceId), anchor.locator);
    }
  }

  let audit;
  try {
    audit = await checkSuites(
      { kind: "release", suite: study.suite, rubric: study.rubric, approval: study.approval },
      base,
    );
  } catch {
    return blocked("reviewed_suite_invalid");
  }
  requireRelease(
    audit.kind === "release" &&
      audit.kbId === kbId &&
      audit.candidateDigest === candidateDigest &&
      audit.studyMode === mode,
    "study_binding",
  );
  if (!study.comparison) return blocked("human_trial_evidence_missing");
  const packet = await readPin<Omit<Comparison, "audit">>(study.comparison, base).catch(missingFile);
  if (packet === undefined) return blocked("human_trial_evidence_missing");
  requireRelease(packet.conditions?.corpusDigest === manifest.scope.inputRoot, "comparison_corpus");
  // A digest in an isolation judgment must have separate retained evidence.
  const isolation = new Set(
    await Promise.all(
      (study.isolationEvidence ?? []).map(async (pin) => {
        if (await pinned(pin, base).catch(missingFile)) return pin.sha256;
      }),
    ),
  );
  const probes = packet.isolation?.probes ?? [];
  requireRelease(
    probes.every(({ evidenceDigest }) => hash(evidenceDigest)),
    "isolation_evidence_invalid",
  );
  if (probes.some(({ evidenceDigest }) => !isolation.has(evidenceDigest))) return blocked("isolation_evidence_missing");
  let result;
  try {
    result = compare({ ...packet, audit });
  } catch {
    return blocked("comparison_invalid");
  }
  if (mode === "rehearsal") {
    const arm = result.A.rehearsal === "passed" ? "A" : result.B.rehearsal === "passed" ? "B" : null;
    return {
      status: arm ? "rehearsal" : "blocked",
      reason: arm ? null : "rehearsal_quality",
      kbId,
      result,
      conditions: packet.conditions,
      arm,
    };
  }
  const complete =
    [result.A, result.B].every(({ gate }) => gate.allTrials && gate.liveOnly && gate.humanReview) &&
    packet.isolation?.human === true &&
    packet.isolation.probes.length === audit.probes.length * 2;
  const arm = complete && (result.preferred === "A" || result.preferred === "B") ? result.preferred : null;
  return {
    status: arm ? "eligible" : "blocked",
    reason: arm ? null : "live_quality_evidence_incomplete",
    kbId,
    result,
    conditions: packet.conditions,
    arm,
  };
}
