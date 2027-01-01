import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import archiveExample from "../suites/climate/archive.json" with { type: "json" };
import rubricExample from "../suites/climate/rubric.json" with { type: "json" };
import suiteExample from "../suites/climate/suite.json" with { type: "json" };
import {
  canonical,
  contentDigest,
  recordId,
  schemaDigest,
  scopeDigest,
  sha256,
  writeArtifact,
} from "../../../contracts/v1/src/index.ts";
import type { Finding, Scope, Source } from "../../../contracts/v1/src/index.ts";
import { checkSuites, sealForReview, trialPlan } from "../../eval/src/index.ts";
import type { Arm, Comparison, Conditions, Pin, ReleaseTrial, Review } from "../../eval/src/index.ts";
import { inspect } from "./release.ts";
import { originalIndex, originalSources, wikiMap } from "./projection.ts";
import type { Approval, Clearance, Host, Study } from "./types.ts";

type Changes = { source?: Partial<Source>; files?: (files: Map<string, Buffer>) => void; arm?: Arm };
const reviewer = "ephemeral-fixture-signer";
export const limits = { bytes: 128000, pages: 20, hits: 30, sourceReads: 30 };
export async function save(path: string, data: unknown): Promise<Pin> {
  const content = canonical(data);
  await writeFile(path, content);
  return { path, sha256: sha256(content) };
}

async function exampleCandidate(directory: string, kbId: string, revision: string, changes: Changes) {
  const scope: Scope = {
    kbId,
    inputRevision: revision,
    inputRoot: contentDigest([kbId, revision]),
    cutoff: { kind: "history", through: "2025-09-30" },
    asOf: "2025-09-30",
    visibility: ["public"],
    outbound: [],
    tools: ["read-evidence"],
  };
  const view = contentDigest([scopeDigest(scope), null]);
  const nativeKey = "profile/2025-07/notice";
  const text = kbId + " " + revision + " published example data.";
  const row = {
    kbId,
    nativeKey,
    revision,
    id: recordId(kbId, nativeKey, revision),
    inputRevision: revision,
    edition: "2025-07",
    publication: "published",
    access: "public",
    date: { status: "known", role: "source", precision: "day", value: "2025-07-12" },
    qualifiers: [],
    fields: { notice: { text, access: "public" } },
    ...changes.source,
  };
  const source = { ...row, digest: contentDigest(row) } as Source;
  const raw = canonical(source);
  const file = (content: string, offset: number) => ({
    offset,
    bytes: Buffer.byteLength(content),
    sha256: sha256(content),
  });
  const records = canonical({
    version: 1,
    view,
    rows: [
      {
        sourceId: source.id,
        recordId: null,
        sourceDigest: source.digest,
        recordDate: null,
        edition: source.edition,
        ref: "notice",
        line: file(raw, 0),
        fields: [
          {
            field: "notice",
            text: text
              .toLowerCase()
              .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
              .trim(),
            aliases: [],
          },
        ],
      },
    ],
  });
  const cite = {
    id: contentDigest([kbId, revision, "cite"]),
    sourceId: source.id,
    sourceDigest: source.digest,
    edition: source.edition,
    ref: "notice",
    field: "notice",
    start: 0,
    end: Buffer.byteLength(text),
    quoteSha256: sha256(text),
  };
  const title = "Release notes";
  const heading = "Published example";
  const header = "# " + title + "\n\n";
  const section = "## " + heading + "\n\n" + text + "\n";
  const map = canonical({
    version: 1,
    view,
    pages: [
      {
        slug: "release-notes",
        title,
        aliases: [],
        editorialAliases: [],
        links: [],
        header: file(header, 0),
        sections: [
          {
            ...file(section, Buffer.byteLength(header)),
            claimId: contentDigest([kbId, revision, "claim"]),
            heading,
            text,
            aliases: [],
            citations: [cite],
          },
        ],
      },
    ],
  });
  const schemaText = "# Standalone fixture schema\n";
  const schema = sha256(schemaText);
  const files = new Map(
    Object.entries({
      [wikiMap]: map,
      [originalIndex]: records,
      [originalSources]: raw,
      "index/wiki/sections/release-notes.md": header + section,
      "wiki/_schema.md": schemaText,
      "wiki/escalations.md": "# Private unresolved review example\n",
    }).map(([path, content]) => [path, Buffer.from(content)]),
  );
  changes.files?.(files);
  for (const [path, bytes] of files) {
    const full = join(directory, path);
    await mkdir(dirname(full), { recursive: true, mode: 0o700 });
    await writeFile(full, bytes);
  }
  const inventory = [...files.keys()]
    .sort()
    .map((path) => ({ path, ...file(files.get(path)!.toString("utf8"), 0) }))
    .map(({ offset: _, ...item }) => item);
  const plan = contentDigest([kbId, revision, "fixture plan"]);
  const parents: { stage: string; contentDigest: string }[] = [];
  const proof: Finding[] = inventory.map(({ path, sha256, bytes }) => ({
    kbId,
    id: recordId(kbId, path, sha256),
    nativeKey: path,
    revision: sha256,
    date: { status: "unknown", role: "source" },
    publication: "draft",
    qualifiers: [],
    access: "public",
    text: "Candidate runtime file " + path,
    kind: "fact",
    evidenceIds: [],
    extensions: { "org.ake.pipeline": { bytes, sha256 } },
  }));
  const manifest = await writeArtifact(
    join(directory, "integrity"),
    {
      version: 1,
      schema: "ake-contracts/v1",
      stage: "candidate",
      implementationVersion: "1.0.0",
      kbId,
      inputRevision: revision,
      scope,
      profileDigest: schema,
      schemaDigest,
      parents,
    },
    plan.slice(0, 32),
    [{ path: "runtime-files.jsonl", schema: "Finding", rows: proof }],
  );
  const indexPin = (path: string) => ({ path, sha256: sha256(files.get(path)!) });
  const candidate = {
    version: 1,
    scope,
    schema,
    plan,
    parents,
    files: inventory,
    integrity: manifest.contentDigest,
    wiki: { view, map: indexPin(wikiMap) },
    originals: { view, index: indexPin(originalIndex), sources: originalSources },
    originalMount: "candidate",
    sourceSha256: indexPin(originalSources).sha256,
  };
  const candidateDigest = contentDigest(candidate);
  await save(join(directory, "candidate.json"), { ...candidate, contentDigest: candidateDigest });
  return { candidateDigest, scope, schema };
}

async function exampleStudy(
  directory: string,
  scope: Scope,
  candidateDigest: string,
  selectedArm: Arm,
): Promise<Study> {
  const { kbId, inputRoot } = scope;
  const source = await save(join(directory, "anchor-source.json"), archiveExample);
  const suite = await save(join(directory, "suite.json"), { ...suiteExample, kbId, candidateDigest });
  const rubric = await save(join(directory, "rubric.json"), rubricExample);
  const approval = await save(join(directory, "study-approval.json"), {
    version: 1,
    approved: true,
    reviewer: "synthetic-score-fixture",
    studyMode: "rehearsal",
    kbId,
    candidateDigest,
    suiteDigest: suite.sha256,
    rubricDigest: rubric.sha256,
  });
  const audit = await checkSuites({ kind: "release", suite, rubric, approval }, directory);
  const cases = new Map(audit.cases.map((row) => [row.id, row]));
  const conditions: Conditions = {
    model: "synthetic no-provider model",
    corpusDigest: inputRoot,
    calculator: "synthetic calculator",
    reviewer: "synthetic-score-fixture",
    budgetDigest: contentDigest("zero provider spend"),
    dateBasisDigest: contentDigest(scope.cutoff),
  };
  const conditionsDigest = contentDigest(conditions);
  const trials: ReleaseTrial[] = trialPlan(audit).map(({ caseId, arm, repetition }) => ({
    id: randomUUID(),
    context: randomUUID(),
    caseId,
    arm,
    repetition,
    origin: "synthetic",
    suiteDigest: audit.suiteDigest,
    approvalDigest: audit.approvalDigest,
    conditionsDigest,
    providerAttempts: [],
    usage: {
      elapsedMs: 1,
      inputBytes: null,
      wikiBytes: null,
      inputTokens: null,
      outputTokens: null,
      calls: 0,
      spendNanoUsd: 0,
    },
    turns: cases.get(caseId)!.turns.map(() => ({ answers: ["Synthetic observation"], evidence: [], limitation: null })),
    flags: [],
  }));
  const blind = sealForReview({ audit, conditions, trials });
  // Exercise #19's completed review shape inside the rehearsal trust domain only.
  const arms = new Map(trials.map(({ id, arm }) => [id, arm]));
  const review: Review = {
    blindDigest: blind.digest,
    suiteDigest: audit.suiteDigest,
    reviewer: "synthetic-score-fixture",
    human: true,
    grades: blind.rows.map(({ id, digest, turns }) => ({
      id,
      digest,
      turns: turns.map(() => ({
        pass: arms.get(id) === selectedArm,
        flags: [],
        reason: "Synthetic fixture grade",
        criticalPassed: true,
      })),
    })),
  };
  const isolationEvidence: Pin[] = [];
  const probes = [];
  for (const id of audit.probes) {
    for (const arm of ["A", "B"] as const) {
      const evidence = await save(join(directory, "probe-" + arm + "-" + id + ".json"), {
        kbId,
        revision: scope.inputRevision,
        id,
        arm,
        result: "synthetic expected outcome",
      });
      isolationEvidence.push(evidence);
      probes.push({ id, arm, pass: true, evidenceDigest: evidence.sha256 });
    }
  }
  const isolation = {
    suiteDigest: audit.suiteDigest,
    candidateDigest,
    approvalDigest: audit.approvalDigest,
    conditionsDigest,
    reviewer: "synthetic-score-fixture",
    human: true,
    probes,
  };
  const cost = { inputBytes: null, wikiBytes: null, buildNanoUsd: null, refreshNanoUsd: null };
  const packet: Omit<Comparison, "audit"> = { conditions, trials, review, isolation, costs: { A: cost, B: cost } };
  const comparison = await save(join(directory, "comparison.json"), packet);
  return { suite, rubric, approval, sources: { "fictional-climate-evidence": source }, comparison, isolationEvidence };
}

export async function exampleHost(root: string) {
  const key = generateKeyPairSync("ed25519");
  const host: Host = {
    mode: "rehearsal",
    base: root,
    stateRoot: join(root, "private"),
    mountRoot: join(root, "mounts"),
    targets: {},
  };
  const grants = new Map<string, { scope: Scope; policyDigest: string }>();
  async function candidate(kbId: string, revision: string, changes: Changes = {}) {
    const directory = join(root, "build", kbId, revision);
    const result = await exampleCandidate(directory, kbId, revision, changes);
    const request = { kbId, directory, candidateDigest: result.candidateDigest };
    const evidence = join(root, "evidence", kbId, revision);
    await mkdir(evidence, { recursive: true, mode: 0o700 });
    host.targets[kbId] ??= {
      clearances: {},
      studies: {},
      policy: await save(join(evidence, "policy.json"), {
        version: 1,
        kbId,
        visibility: ["public"],
        release: "synthetic",
      }),
      reviewers: {
        [reviewer]: { publicKey: key.publicKey.export({ format: "pem", type: "spki" }).toString(), mode: host.mode },
      },
    };
    const target = host.targets[kbId];
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const clearance: Clearance = {
      version: 1,
      mode: "rehearsal",
      scope: result.scope,
      schema: result.schema,
      policyDigest: target.policy.sha256,
      expiresAt,
    };
    target.clearances[result.candidateDigest] = await save(join(evidence, "clearance.json"), clearance);
    target.studies[result.candidateDigest] = await exampleStudy(
      evidence,
      result.scope,
      result.candidateDigest,
      changes.arm ?? "A",
    );
    const grant = { scope: result.scope, policyDigest: target.policy.sha256 };
    function grantAccess() {
      grants.set(kbId, grant);
    }
    async function signed(cutoff = expiresAt): Promise<Approval> {
      const { binding } = await inspect(host, request);
      if (!binding) throw new Error("Fixture decision blocked.");
      const body = { ...binding, reviewer, expiresAt: cutoff };
      return { body, signature: sign(null, Buffer.from(canonical(body)), key.privateKey).toString("base64") };
    }
    return { request, result, signed, target, clearance, evidence, grantAccess };
  }
  return { host, candidate, authorize: (kbId: string) => grants.get(kbId) ?? null };
}
