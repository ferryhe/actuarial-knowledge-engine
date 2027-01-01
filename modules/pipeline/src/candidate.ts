import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  canonical,
  contentDigest,
  recordId,
  schemaDigest,
  sha256,
  verifyArtifact,
  writeArtifact,
} from "../../../contracts/v1/src/index.ts";
import type { ArtifactIdentity, Finding, Scope, Source } from "../../../contracts/v1/src/index.ts";
import type { Address, OriginalHandle, WikiHandle } from "../../search/src/index.ts";
import { atomic, check, digest, durable, exists, inventory, order, readJson, readPin, same } from "./run.ts";
import type { File, Pin } from "./run.ts";

const wikiMap = "index/wiki/scoped-map.json";
const recordIndex = "index/originals/record-index.json";
const originalSources = "index/originals/sources.jsonl";
const integrity = "integrity";
const candidateFile = "candidate.json";
const proofFile = "runtime-files.jsonl";
const entries = /^(?:wiki\/[a-zA-Z0-9_.-]+\.md|index\/wiki\/sections\/[a-zA-Z0-9_.-]+\.md)$/u;

type Parents = ArtifactIdentity["parents"];
type CandidateBody = {
  version: 1;
  scope: Scope;
  schema: string;
  plan: string;
  parents: Parents;
  files: File[];
  integrity: string;
  wiki: WikiHandle;
  originals: OriginalHandle;
  originalMount: "candidate" | "approved-archive";
  sourceSha256: string;
};
export type Candidate = CandidateBody & { contentDigest: string };

function identity(body: Pick<CandidateBody, "scope" | "schema" | "parents">): ArtifactIdentity {
  return {
    version: 1,
    schema: "ake-contracts/v1",
    stage: "candidate",
    implementationVersion: "1.0.0",
    kbId: body.scope.kbId,
    inputRevision: body.scope.inputRevision,
    scope: body.scope,
    profileDigest: body.schema,
    schemaDigest,
    parents: body.parents,
  };
}

function proof(files: File[], scope: Scope): Finding[] {
  return files.map(({ path, sha256, bytes }) => ({
    kbId: scope.kbId,
    id: recordId(scope.kbId, path, sha256),
    nativeKey: path,
    revision: sha256,
    date: { status: "unknown", role: "source" },
    publication: "draft",
    qualifiers: [],
    access: scope.visibility.includes("public") ? "public" : "restricted",
    text: "Candidate runtime file " + path,
    kind: "fact",
    evidenceIds: [],
    extensions: { "org.ake.pipeline": { bytes, sha256 } },
  }));
}

export async function readCandidate(directory: string, expected: string, trustedScope: Scope, approvedSources?: Pin) {
  const root = resolve(directory);
  const candidate = await readJson<Candidate>(join(root, candidateFile));
  const { contentDigest: signed, ...body } = candidate;
  check(
    digest(expected) && signed === expected && contentDigest(body) === signed && candidate.version === 1,
    "candidate_digest",
  );
  const verified = await verifyArtifact(
    {
      version: 1,
      schema: "ake-contracts/v1",
      artifactRoot: integrity,
      trustedScope,
      expected: identity(body),
      expectedContentDigest: candidate.integrity,
    },
    root,
  );
  check(
    verified.manifest.files.length === 1 &&
      verified.manifest.files[0].path === proofFile &&
      canonicalRows(proof(body.files, body.scope)) === (await readFile(join(root, integrity, proofFile), "utf8")),
    "candidate_integrity",
  );
  const actual = (await inventory(root)).filter(
    ({ path }) => path !== candidateFile && !path.startsWith(integrity + "/"),
  );
  const embedded = body.originalMount === "candidate";
  check(
    same(actual, body.files) &&
      actual.every(
        ({ path }) =>
          entries.test(path) || path === wikiMap || path === recordIndex || (embedded && path === originalSources),
      ),
    "candidate_inventory",
  );
  const pins = new Map(actual.map(({ path, sha256 }) => [path, sha256]));
  check(
    body.wiki.map.path === wikiMap &&
      body.wiki.map.sha256 === pins.get(wikiMap) &&
      body.originals.index.path === recordIndex &&
      body.originals.index.sha256 === pins.get(recordIndex) &&
      body.wiki.view === body.originals.view &&
      body.originals.sources === originalSources &&
      (embedded ? body.sourceSha256 === pins.get(originalSources) : body.originalMount === "approved-archive"),
    "candidate_handles",
  );
  if (!embedded && approvedSources) {
    check(body.sourceSha256 === approvedSources.sha256, "candidate_original_mount");
    await readPin(root, approvedSources);
  }
  return {
    candidate,
    wiki: { ...body.wiki, map: { ...body.wiki.map, path: join(root, wikiMap) } },
    originals:
      embedded || approvedSources
        ? {
            ...body.originals,
            index: { ...body.originals.index, path: join(root, recordIndex) },
            sources: embedded ? join(root, originalSources) : resolve(root, approvedSources!.path),
          }
        : undefined,
  };
}

const canonicalRows = (rows: unknown[]) => rows.map(canonical).join("");

type IndexedRow = { line: Address; sourceId: string; sourceDigest: string };

async function originalProjection(path: string, sources: Buffer, scope: Scope) {
  const index = await readJson<{ view: string; rows: IndexedRow[] }>(path);
  const original: Buffer[] = [];
  let offset = 0;
  for (const entry of index.rows) {
    const { offset: start, bytes, sha256: expected } = entry.line;
    const line = sources.subarray(start, start + bytes);
    check(line.length === bytes && sha256(line) === expected, "original_line");
    const row: Source = JSON.parse(line.toString("utf8"));
    check(row.id === entry.sourceId && row.digest === entry.sourceDigest, "original_line");
    // #13 binds the entire original JSONL row. A row with a hidden field stays on the approved archive mount.
    if (!Object.values(row.fields).every(({ access }) => scope.visibility.some((allowed) => allowed === access))) {
      return { index, source: undefined };
    }
    original.push(line);
    offset += bytes;
  }
  let next = 0;
  for (const entry of index.rows) {
    entry.line.offset = next;
    next += entry.line.bytes;
  }
  return { index, source: Buffer.concat(original, offset) };
}

export async function commitCandidate(
  root: string,
  options: {
    plan: string;
    schema: string;
    scope: Scope;
    trustedScope: Scope;
    parents: Parents;
    wiki: string;
    index: string;
    sources: Pin;
    beforeCommit?: (staging: string) => Promise<void>;
  },
) {
  const target = join(root, "candidate");
  const pinPath = join(root, "candidate-pin.json");
  if (await exists(target)) {
    const { plan, digest: expected } = await readJson<{ plan: string; digest: string }>(pinPath);
    check(plan === options.plan, "candidate_plan");
    const { candidate } = await readCandidate(target, expected, options.trustedScope, options.sources);
    return candidate;
  }
  const staging = await mkdtemp(join(root, ".candidate-"));
  try {
    const put = async (path: string, bytes: string | Buffer) => {
      await mkdir(join(staging, path, ".."), { recursive: true });
      await durable(join(staging, path), bytes);
    };
    for (const base of [options.wiki, options.index]) {
      for (const file of await inventory(base)) {
        if (!entries.test(file.path) && file.path !== wikiMap) continue;
        const bytes = await readFile(join(base, file.path));
        check(file.sha256 === sha256(bytes), "candidate_source_changed");
        await put(file.path, bytes);
      }
    }
    const projected = await originalProjection(
      join(options.index, recordIndex),
      await readPin(root, options.sources),
      options.scope,
    );
    const indexText = canonical(projected.index);
    await put(recordIndex, indexText);
    if (projected.source) await put(originalSources, projected.source);
    check(sha256(await readFile(join(staging, "wiki/_schema.md"))) === options.schema, "schema_changed");
    const files = await inventory(staging);
    const map = files.find(({ path }) => path === wikiMap);
    check(map && projected.index.view, "candidate_handles");
    const { plan, schema, scope, trustedScope, parents } = options;
    const artifact = await writeArtifact(join(staging, integrity), identity(options), plan.slice(0, 32), [
      { path: proofFile, schema: "Finding", rows: proof(files, scope) },
    ]);
    const body: CandidateBody = {
      version: 1,
      scope,
      plan,
      schema,
      parents: [...parents].sort((a, b) => order(a.stage, b.stage)),
      files,
      integrity: artifact.contentDigest,
      wiki: { view: projected.index.view, map: { path: wikiMap, sha256: map.sha256 } },
      originals: {
        view: projected.index.view,
        index: { path: recordIndex, sha256: sha256(indexText) },
        sources: originalSources,
      },
      originalMount: projected.source ? "candidate" : "approved-archive",
      sourceSha256: projected.source ? sha256(projected.source) : options.sources.sha256,
    };
    const candidate = { ...body, contentDigest: contentDigest(body) };
    await durable(join(staging, candidateFile), canonical(candidate));
    await options.beforeCommit?.(staging);
    await readCandidate(staging, candidate.contentDigest, trustedScope, options.sources);
    const pin = { plan, digest: candidate.contentDigest };
    if (await exists(pinPath)) check(same(await readJson(pinPath), pin), "candidate_pin");
    else await atomic(pinPath, pin);
    check(!(await exists(target)), "candidate_exists");
    await rename(staging, target);
    return candidate;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}
