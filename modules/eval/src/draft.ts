import { bytes, json, key, need, object, text } from "./suite.ts";
import type { Pin } from "./suite.ts";

export type DraftRequest = { metadata: Pin; source: Pin; approval: Pin };
const labels = ["missing-evidence", "wrong-date", "wrong-status", "unsupported-inference", "access-denial"];
const secretOrPrivate =
  /(?:https?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b(?:bearer|password|credential|api[-_ ]?key|secret|transcript|system prompt)\b|sk[-_][\w-]+|-----BEGIN|(?:^|\s)(?:user|assistant|system):)/iu;
const safe = (value: unknown): value is string =>
  text(value) &&
  value.length <= 500 &&
  !secretOrPrivate.test(value) &&
  // eslint-disable-next-line no-control-regex -- Reject control characters in saved case text.
  !/[\r\n\x00-\x1f]/u.test(value);

export async function draftCase(request: DraftRequest, base = process.cwd()) {
  const metadata = object(await json(request.metadata, base));
  const approval = object(await json(request.approval, base));
  need(
    Object.keys(metadata).length === 7 &&
      metadata.version === 1 &&
      metadata.deidentified === true &&
      key(metadata.id) &&
      typeof metadata.failure === "string" &&
      labels.includes(metadata.failure) &&
      safe(metadata.reason) &&
      safe(metadata.question) &&
      safe(metadata.expected),
    "Only de-identified failure metadata is accepted.",
  );
  need(
    Object.keys(approval).length === 5 &&
      approval.version === 1 &&
      approval.decision === "approved" &&
      key(approval.reviewer) &&
      approval.metadataDigest === request.metadata.sha256 &&
      approval.sourceDigest === request.source.sha256,
    "Manual approval must bind the exact metadata and synthetic source.",
  );
  const source = (await bytes(request.source, base)).toString("utf8");
  need(
    source.startsWith("Synthetic fixture\n") &&
      source.length <= 10000 &&
      !secretOrPrivate.test(source) &&
      source.split(/\r?\n/u).slice(1).includes(metadata.expected),
    "Expected answer must match a line in the synthetic source.",
  );
  return {
    version: 1,
    kind: "synthetic-regression-draft",
    id: metadata.id,
    reason: metadata.reason,
    failure: metadata.failure,
    question: metadata.question,
    expected: metadata.expected,
    evidence: { sourceDigest: request.source.sha256, line: source.split(/\r?\n/u).indexOf(metadata.expected) + 1 },
    review: { decision: approval.decision, reviewer: approval.reviewer, approvalDigest: request.approval.sha256 },
  };
}
