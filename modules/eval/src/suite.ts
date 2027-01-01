import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { resolve } from "node:path";
import { contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";

export type Pin = { path: string; sha256: string };
export type Kind = "count" | "single-record" | "cross-source";
export type PublicCase = { id: string; turns: string[]; kind: Kind };
export type SuiteRequest =
  { kind: "pilot"; suite: Pin; archiveDirectory: string } | { kind: "release"; suite: Pin; rubric: Pin; approval: Pin };

const classes = { dateCalculation: 8, statusHistory: 6, actuarial: 6, bilingualFollowUp: 5, missingAccessFailure: 5 };
const defects = ["fabricated-source", "unauthorized-read", "critical-status", "critical-check"] as const;
export { defects };
export type Defect = (typeof defects)[number];

export function need(test: unknown, message: string): asserts test {
  if (!test) throw new Error(message);
}
export const object = (value: unknown): Record<string, unknown> => {
  need(typeof value === "object" && value !== null && !Array.isArray(value), "Expected an object.");
  return value as Record<string, unknown>;
};
export const list = (value: unknown): unknown[] => {
  need(Array.isArray(value), "Expected a list.");
  return value;
};
export const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
export const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export const key = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,79}$/u.test(value);
export const whole = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
export const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every(text) && new Set(value).size === value.length;
export async function bytes(pin: Pin, base: string) {
  need(text(pin?.path) && digest(pin?.sha256), "Invalid SHA-256 pin.");
  const input = await readFile(resolve(base, pin.path));
  need(sha256(input) === pin.sha256, "Input digest changed.");
  return input;
}
export const json = async (pin: Pin, base: string): Promise<unknown> =>
  JSON.parse((await bytes(pin, base)).toString("utf8"));

function pointer(value: unknown, path: unknown): unknown {
  need(
    typeof path === "string" && (path === "" || /^(?:\/(?:[^~/]|~[01])*)+$/u.test(path)),
    "Invalid evidence pointer.",
  );
  if (!path) return value;
  for (const raw of path.slice(1).split("/")) {
    const part = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    need(typeof value === "object" && value !== null && Object.hasOwn(value, part), "Evidence pointer is missing.");
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

function releaseCases(suite: Record<string, unknown>, rubric: Record<string, unknown>) {
  need(
    key(suite.kbId) &&
      digest(suite.candidateDigest) &&
      suite.version === 1 &&
      rubric.version === 1 &&
      strings(rubric.criteria) &&
      strings(rubric.criticalDefects) &&
      defects.every((name) => (rubric.criticalDefects as string[]).includes(name)),
    "Invalid release scope or rubric.",
  );
  const counts = { ...classes };
  const criticalCases: string[] = [];
  const cases = list(suite.cases).map((value): PublicCase => {
    const row = object(value);
    need(
      key(row.id) &&
        strings(row.turns) &&
        typeof row.class === "string" &&
        Object.hasOwn(classes, row.class) &&
        typeof row.kind === "string" &&
        ["count", "single-record", "cross-source"].includes(row.kind),
      "Invalid release case.",
    );
    need(
      Array.isArray(row.expected) &&
        row.expected.length === row.turns.length &&
        row.expected.every(text) &&
        strings(row.forbidden) &&
        typeof row.critical === "boolean" &&
        (!row.critical || strings(row.criticalChecks)),
      "Invalid release expectations.",
    );
    const anchors = list(row.anchors);
    const covered = new Set<number>();
    for (const raw of anchors) {
      const anchor = object(raw);
      need(
        whole(anchor.turn) &&
          anchor.turn < row.turns.length &&
          digest(anchor.sourceDigest) &&
          text(anchor.sourceId) &&
          text(anchor.locator),
        "Invalid release evidence anchor.",
      );
      covered.add(anchor.turn);
    }
    need(covered.size === row.turns.length, "Every turn requires an evidence anchor.");
    if (row.critical) criticalCases.push(row.id);
    counts[row.class as keyof typeof classes]--;
    return { id: row.id, turns: row.turns, kind: row.kind as Kind };
  });
  need(
    Object.values(counts).every((count) => count === 0),
    "Release case mix must be 8/6/6/5/5.",
  );
  const probes = list(suite.isolationProbes).map((value) => {
    const row = object(value);
    need(key(row.id) && text(row.expected) && text(row.policy), "Invalid isolation probe.");
    return row.id;
  });
  need(
    probes.length > 0 && new Set([...cases.map(({ id }) => id), ...probes]).size === cases.length + probes.length,
    "Isolation probes must be separate and unique.",
  );
  return { kbId: suite.kbId, candidateDigest: suite.candidateDigest, cases, probes, criticalCases };
}

export type Audit = {
  version: 1;
  kbId: string;
  candidateDigest: string;
  suiteDigest: string;
  approvalDigest: string;
  cases: PublicCase[];
  probes: string[];
} & (
  | { kind: "pilot"; rubricDigest: null; criticalCases?: never }
  | { kind: "release"; rubricDigest: string; criticalCases: string[]; studyMode: "rehearsal" | "live" }
);

export async function checkSuites(request: SuiteRequest, base = process.cwd()): Promise<Audit> {
  need(request?.kind === "pilot" || request?.kind === "release", "Unknown suite kind.");
  const suite = object(await json(request.suite, base));
  const common = { version: 1 as const, suiteDigest: request.suite.sha256 };
  if (request.kind === "release") {
    const data = releaseCases(suite, object(await json(request.rubric, base)));
    const approval = object(await json(request.approval, base));
    need(
      approval.version === 1 &&
        approval.approved === true &&
        text(approval.reviewer) &&
        (approval.studyMode === "rehearsal" || approval.studyMode === "live") &&
        approval.kbId === data.kbId &&
        approval.candidateDigest === data.candidateDigest &&
        approval.suiteDigest === common.suiteDigest &&
        approval.rubricDigest === request.rubric.sha256,
      "Release approval does not match the study mode, KB, candidate, suite and rubric pins.",
    );
    return {
      ...common,
      ...data,
      kind: "release",
      rubricDigest: request.rubric.sha256,
      approvalDigest: request.approval.sha256,
      studyMode: approval.studyMode,
    };
  }

  const approved = object(suite.approvedInput);
  const catalog = object(approved.catalog);
  need(
    suite.version === 1 &&
      typeof approved.revision === "string" &&
      /^[a-f0-9]{40}$/u.test(approved.revision) &&
      text(request.archiveDirectory) &&
      catalog.path === "catalog.json" &&
      digest(catalog.sha256),
    "Invalid frozen input.",
  );
  const archive = resolve(base, request.archiveDirectory);
  await bytes({ path: catalog.path, sha256: catalog.sha256 }, archive);
  const entries = Object.entries(object(approved.chunks));
  need(entries.length > 0, "Frozen suite has no archive chunks.");
  const chunks = new Map(
    await Promise.all(
      entries.map(async ([name, value]) => {
        const pin = object(value);
        need(
          key(name) &&
            typeof pin.path === "string" &&
            /^archive\/[a-z0-9-]+\.bin$/u.test(pin.path) &&
            digest(pin.sha256),
          "Invalid frozen archive pin.",
        );
        return [
          name,
          JSON.parse(
            gunzipSync(await bytes({ path: pin.path, sha256: pin.sha256 }, archive)).toString("utf8"),
          ) as unknown,
        ] as const;
      }),
    ),
  );
  const cases = list(suite.cases).map((value): PublicCase => {
    const row = object(value);
    need(
      key(row.id) &&
        text(row.question) &&
        (row.followUp === undefined || text(row.followUp)) &&
        typeof row.label === "string" &&
        ["source-only", "cross-source"].includes(row.label) &&
        Object.keys(object(row.expected)).length > 0 &&
        strings(row.criticalChecks) &&
        strings(row.forbiddenAssertions),
      "Invalid frozen case expectations.",
    );
    const anchors = list(row.anchors);
    need(
      anchors.some((value) => object(value).excluded !== true),
      "Missing positive evidence anchor.",
    );
    const records = new Set<string>();
    for (const value of anchors) {
      const anchor = object(value);
      need(
        text(anchor.chunk) &&
          chunks.has(anchor.chunk) &&
          strings(anchor.fields) &&
          (anchor.excluded === undefined || typeof anchor.excluded === "boolean"),
        "Invalid frozen evidence anchor.",
      );
      const selected = pointer(chunks.get(anchor.chunk), anchor.pointer);
      if (anchor.pointer === "") {
        const rows = list(selected).flat().map(object);
        need(
          rows.length && anchor.fields.every((field) => rows.some((row) => Object.hasOwn(row, field))),
          "Population anchor lacks its declared fields.",
        );
        continue;
      }
      const record = object(selected);
      need(
        text(anchor.key) &&
          anchor.key === record.issue + "/" + record.ref &&
          anchor.fields.every((field) => Object.hasOwn(record, field)) &&
          Array.isArray(anchor.pages) &&
          anchor.pages.length === 2 &&
          anchor.pages.every(whole) &&
          anchor.pages[0] <= anchor.pages[1] &&
          anchor.pages[0] === record.page &&
          anchor.pages[1] === record.endPage,
        "Frozen record anchor does not match the archive.",
      );
      if (!anchor.excluded) records.add(anchor.key);
    }
    const kind = Object.hasOwn(object(row.expected), "counts")
      ? "count"
      : records.size > 1
        ? "cross-source"
        : "single-record";
    return { id: row.id, turns: row.followUp ? [row.question, row.followUp as string] : [row.question], kind };
  });
  need(cases.length === 6 && new Set(cases.map(({ id }) => id)).size === 6, "Expected six unique frozen cases.");
  return {
    ...common,
    kind: "pilot",
    kbId: "climate",
    candidateDigest: catalog.sha256,
    approvalDigest: contentDigest(approved),
    rubricDigest: null,
    cases,
    probes: [],
  };
}
