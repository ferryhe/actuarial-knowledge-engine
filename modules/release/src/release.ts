import { createPublicKey, randomUUID, verify } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { canonical, contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import { evaluate } from "./evaluation.ts";
import {
  atomicJson,
  containsPath,
  durable,
  exists,
  hash,
  kbKey,
  notFound,
  physicalPath,
  pinned,
  privateOutput,
  readJson,
  readPin,
  regular,
  requireRelease,
  same,
  utf8,
  validUntil,
} from "./files.ts";
import { locked } from "./lock.ts";
import { checkRuntime, compatibility, originalFile, projection, runtimeFile } from "./projection.ts";
import type {
  Admission,
  Approval,
  CandidateRequest,
  Clearance,
  Entry,
  Evaluation,
  Host,
  Manifest,
  Pointer,
  PromoteRequest,
  RecoverRequest,
  ReleaseRequest,
  RevokeRequest,
} from "./types.ts";

const validMode = (host: Host) => host.mode === "rehearsal" || host.mode === "live";

function target(host: Host, kbId: string) {
  requireRelease(validMode(host) && kbKey(kbId) && Object.hasOwn(host.targets, kbId), "unknown_target", 2);
  return host.targets[kbId];
}

async function evidence(host: Host, request: Pick<CandidateRequest, "kbId" | "candidateDigest">) {
  const rules = target(host, request.kbId);
  requireRelease(hash(request.candidateDigest), "candidate_request", 2);
  requireRelease(Object.hasOwn(rules.clearances, request.candidateDigest), "clearance_missing");
  const pin = rules.clearances[request.candidateDigest];
  const clearance = await readPin<Clearance>(pin, host.base);
  requireRelease(
    clearance.version === 1 &&
      clearance.mode === host.mode &&
      clearance.scope?.kbId === request.kbId &&
      clearance.policyDigest === rules.policy.sha256 &&
      hash(clearance.schema) &&
      validUntil(clearance.expiresAt),
    "clearance_invalid",
  );
  await pinned(rules.policy, host.base);
  const study = Object.hasOwn(rules.studies, request.candidateDigest)
    ? rules.studies[request.candidateDigest]
    : undefined;
  return { clearance, clearanceDigest: pin.sha256, study };
}

function admission(manifest: Manifest, decision: Evaluation, proof: Awaited<ReturnType<typeof evidence>>) {
  const projectionDigest = contentDigest(manifest);
  const binding: Admission | null =
    decision.arm && decision.conditions
      ? {
          version: 1,
          mode: manifest.mode,
          kbId: manifest.kbId,
          candidateDigest: manifest.candidateDigest,
          projectionDigest,
          clearanceDigest: proof.clearanceDigest,
          arm: decision.arm,
          conditionsDigest: contentDigest(decision.conditions),
          policyDigest: manifest.policyDigest,
          reportDigest: contentDigest({ comparison: proof.study!.comparison!.sha256, decision }),
        }
      : null;
  return { binding, decision, projectionDigest, clearance: proof.clearance };
}

async function assessment(host: Host, request: CandidateRequest) {
  requireRelease(typeof request.directory === "string", "candidate_request", 2);
  const proof = await evidence(host, request);
  const staged = await projection(request, resolve(host.base, request.directory), proof.clearance, host.base);
  const decision = await evaluate(staged.manifest, proof.study, host.base);
  staged.manifest.arm = decision.arm;
  if (decision.arm === "A") {
    staged.manifest.files = staged.manifest.files.filter(({ path }) => originalFile(path));
    for (const path of staged.bytes.keys()) if (!originalFile(path)) staged.bytes.delete(path);
  }
  return { ...staged, ...admission(staged.manifest, decision, proof) };
}

export async function inspect(host: Host, request: CandidateRequest, reviewDirectory?: string) {
  const directory =
    reviewDirectory === undefined
      ? undefined
      : await privateOutput(host.mountRoot, reviewDirectory, "private_review_overlaps_mount");
  const { binding, bytes, decision, manifest, projectionDigest } = await assessment(host, request);
  if (directory !== undefined) {
    await mkdir(directory, { mode: 0o700 });
    await writeProjection(directory, manifest, bytes);
  }
  return { decision, binding, manifest, projectionDigest };
}

function approvedEntry(
  host: Host,
  request: ReleaseRequest,
  result: ReturnType<typeof admission>,
  manifest: Manifest,
): Entry {
  requireRelease(result.binding, result.decision.reason ?? "release_evidence_missing");
  const signed = request.approval;
  requireRelease(
    signed?.body && typeof signed.signature === "string" && /^[A-Za-z0-9+/]{86}==$/u.test(signed.signature),
    "approval_signature",
  );
  const { reviewer, expiresAt, ...binding } = signed.body;
  const keys = target(host, request.kbId).reviewers;
  requireRelease(
    typeof reviewer === "string" &&
      Object.hasOwn(keys, reviewer) &&
      keys[reviewer].mode === host.mode &&
      validUntil(expiresAt) &&
      same(binding, result.binding),
    "approval_scope_or_expiry",
  );
  let verified = false;
  try {
    const key = createPublicKey(keys[reviewer].publicKey);
    verified =
      key.asymmetricKeyType === "ed25519" &&
      verify(null, Buffer.from(canonical(signed.body)), key, Buffer.from(signed.signature, "base64"));
  } catch {
    // The operator must install a usable trust root before a signature can authorize publication.
  }
  requireRelease(verified, "approval_signature");
  return {
    candidateDigest: request.candidateDigest,
    releaseDigest: contentDigest(signed),
    projectionDigest: result.projectionDigest,
    compatibility: manifest.compatibility,
    arm: result.binding.arm,
    expiresAt: new Date(Math.min(Date.parse(expiresAt), Date.parse(result.clearance.expiresAt))).toISOString(),
  };
}

async function authorized(host: Host, request: ReleaseRequest) {
  const result = await assessment(host, request);
  return { ...result, entry: approvedEntry(host, request, result, result.manifest) };
}

async function paths(host: Host, kbId: string) {
  target(host, kbId);
  const [mount, state] = await Promise.all([physicalPath(host.mountRoot), physicalPath(host.stateRoot)]);
  requireRelease(!containsPath(mount, state) && !containsPath(state, mount), "private_state_overlaps_mount", 2);
  await Promise.all([mount, state].map((root) => mkdir(root, { recursive: true, mode: 0o700 })));
  const publicKb = join(mount, kbId);
  const privateKb = join(state, kbId);
  return { publicKb, privateKb, pointer: join(publicKb, "active.json"), snapshots: join(publicKb, "snapshots") };
}

async function current(pointer: string, host: Host, { kbId, expectedVersion }: RecoverRequest) {
  requireRelease(Number.isSafeInteger(expectedVersion) && expectedVersion >= 0, "pointer_precondition", 2);
  const state = await readJson<Pointer>(pointer).catch((error: unknown): Pointer => {
    if (!notFound(error)) throw error;
    return { version: 0, receiptId: null, kbId, mode: host.mode, active: null, history: [], revoked: [] };
  });
  requireRelease(
    state.kbId === kbId && state.mode === host.mode && state.version === expectedVersion,
    "pointer_precondition",
  );
  return state;
}

type Paths = Awaited<ReturnType<typeof paths>>;
const reviewedPath = (place: Paths, digest: string) => join(place.privateKb, "approved", digest + ".json");
export async function approve(host: Host, request: ReleaseRequest) {
  const input = structuredClone(request);
  const place = await paths(host, input.kbId);
  const { entry } = await authorized(host, input);
  // The signature is generated by an independent reviewer. This stores only an already signed approval.
  await atomicJson(reviewedPath(place, entry.releaseDigest), input);
  return { status: "approved" as const, ...entry };
}

async function checkedSnapshot(directory: string, projectionDigest: string) {
  const encoded = await regular(join(directory, "manifest.json"));
  requireRelease(sha256(encoded) === projectionDigest, "snapshot_manifest");
  const manifest: Manifest = JSON.parse(utf8(encoded));
  const bytes = new Map<string, Buffer>();
  for (const file of manifest.files) {
    requireRelease(
      runtimeFile(file.path) && (manifest.arm !== "A" || originalFile(file.path)) && !bytes.has(file.path),
      "snapshot_inventory",
    );
    const raw = await regular(join(directory, file.path));
    requireRelease(raw.length === file.bytes && sha256(raw) === file.sha256, "snapshot_bytes_changed");
    bytes.set(file.path, raw);
  }
  const actual = (await readdir(directory, { recursive: true, withFileTypes: true })).map((item) => ({
    item,
    path: relative(directory, join(item.parentPath, item.name)).split(sep).join("/"),
  }));
  const allowedDirs = new Set(
    manifest.files.flatMap(({ path }) => {
      const parts = path.split("/");
      return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
    }),
  );
  requireRelease(
    actual.every(({ item, path }) =>
      item.isDirectory() ? allowedDirs.has(path) : item.isFile() && (path === "manifest.json" || bytes.has(path)),
    ),
    "snapshot_inventory",
  );
  return { manifest, bytes };
}

async function writeProjection(directory: string, manifest: Manifest, bytes: ReadonlyMap<string, Buffer>) {
  for (const [path, value] of bytes) {
    const output = join(directory, path);
    await mkdir(dirname(output), { recursive: true, mode: 0o700 });
    await durable(output, value);
  }
  await durable(join(directory, "manifest.json"), canonical(manifest));
  await checkRuntime(directory, manifest, bytes);
}

async function mountSnapshot(place: Paths, entry: Entry, manifest: Manifest, bytes: ReadonlyMap<string, Buffer>) {
  await mkdir(place.snapshots, { recursive: true, mode: 0o700 });
  const snapshot = join(place.snapshots, entry.projectionDigest);
  if (!(await exists(snapshot))) {
    const staging = await mkdtemp(join(place.privateKb, ".snapshot-"));
    try {
      await writeProjection(staging, manifest, bytes);
      for (const name of ["manifest.json", ...bytes.keys()]) await chmod(join(staging, name), 0o444);
      // OS permissions for shared deployments are set on the containing volumes by the operator.
      await rename(staging, snapshot);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  await checkedSnapshot(snapshot, entry.projectionDigest);
}

async function transition(
  place: Paths,
  previous: Pointer,
  change: Pick<Pointer, "active" | "history" | "revoked">,
  operation: string,
  details: string | null,
  beforeCommit?: () => void | Promise<void>,
) {
  const receiptId = randomUUID();
  const pointer: Pointer = { ...previous, ...change, receiptId, version: previous.version + 1 };
  requireRelease(Number.isSafeInteger(pointer.version), "pointer_version");
  const receipt = {
    kind: "commit-intent",
    operation,
    details,
    at: new Date().toISOString(),
    before: contentDigest(previous),
    after: contentDigest(pointer),
    pointer,
  };
  await atomicJson(join(place.privateKb, "receipts", receiptId + ".json"), receipt);
  await beforeCommit?.();
  await atomicJson(place.pointer, pointer, () => {
    if (pointer.active && (operation === "promote" || operation === "rollback")) {
      requireRelease(validUntil(pointer.active.expiresAt), "approval_expired_before_commit");
    }
  });
  return { status: pointer.active ? ("active" as const) : ("disabled" as const), pointer, receiptId };
}

export async function promote(
  host: Host,
  request: PromoteRequest,
  rehearsal?: { beforeCommit: () => void | Promise<void> },
) {
  const input = structuredClone(request);
  const place = await paths(host, input.kbId);
  requireRelease(!rehearsal || host.mode === "rehearsal", "test_hook");
  return locked(place.publicKb, async () => {
    const previous = await current(place.pointer, host, input);
    requireRelease(!previous.revoked.includes(input.candidateDigest), "candidate_revoked");
    const { entry, manifest, bytes } = await authorized(host, input);
    requireRelease(
      same(await readJson<ReleaseRequest>(reviewedPath(place, entry.releaseDigest)).catch(() => null), {
        kbId: input.kbId,
        directory: input.directory,
        candidateDigest: input.candidateDigest,
        approval: input.approval,
      }),
      "approval_not_recorded",
    );
    await mountSnapshot(place, entry, manifest, bytes);
    // Staging can take time. Recheck all trusted proof, including expiry, under the pointer lock.
    const live = await authorized(host, input);
    requireRelease(same(live.entry, entry), "approval_changed");
    await checkedSnapshot(join(place.snapshots, entry.projectionDigest), entry.projectionDigest);
    return transition(
      place,
      previous,
      {
        active: entry,
        history: [entry, ...previous.history.filter((item) => item.releaseDigest !== entry.releaseDigest)],
        revoked: previous.revoked,
      },
      "promote",
      entry.candidateDigest,
      rehearsal?.beforeCommit,
    );
  });
}

export async function rollback(host: Host, request: RecoverRequest) {
  const input = structuredClone(request);
  const place = await paths(host, input.kbId);
  return locked(place.publicKb, async () => {
    const previous = await current(place.pointer, host, input);
    const expectedCompatibility = (previous.active ?? previous.history[0])?.compatibility;
    let active: Entry | null = null;
    for (const entry of previous.history) {
      if (
        entry.candidateDigest === previous.active?.candidateDigest ||
        previous.revoked.includes(entry.candidateDigest) ||
        entry.compatibility !== expectedCompatibility ||
        !validUntil(entry.expiresAt)
      )
        continue;
      try {
        requireRelease(hash(entry.releaseDigest) && hash(entry.projectionDigest), "rollback_approval_changed");
        const review = await readJson<ReleaseRequest>(reviewedPath(place, entry.releaseDigest));
        requireRelease(
          review.kbId === input.kbId && review.candidateDigest === entry.candidateDigest,
          "rollback_approval_changed",
        );
        const proof = await evidence(host, review);
        const directory = join(place.snapshots, entry.projectionDigest);
        const { manifest, bytes } = await checkedSnapshot(directory, entry.projectionDigest);
        requireRelease(
          manifest.version === 1 &&
            manifest.kbId === review.kbId &&
            manifest.candidateDigest === review.candidateDigest &&
            manifest.mode === host.mode &&
            same(manifest.scope, proof.clearance.scope) &&
            manifest.policyDigest === proof.clearance.policyDigest &&
            manifest.compatibility === compatibility(proof.clearance.scope, proof.clearance.schema),
          "rollback_projection_scope",
        );
        const decision = await evaluate(manifest, proof.study, host.base);
        const binding = admission(manifest, decision, proof);
        requireRelease(
          decision.arm === manifest.arm && same(approvedEntry(host, review, binding, manifest), entry),
          "rollback_approval_changed",
        );
        await checkRuntime(directory, manifest, bytes);
      } catch {
        continue;
      }
      active = entry;
      break;
    }
    return transition(
      place,
      previous,
      { active, history: previous.history, revoked: previous.revoked },
      "rollback",
      active?.candidateDigest ?? "no_authorized_compatible_snapshot",
    );
  });
}

export async function revoke(host: Host, request: RevokeRequest) {
  const input = structuredClone(request);
  requireRelease(hash(input.candidateDigest), "candidate_request", 2);
  const place = await paths(host, input.kbId);
  return locked(place.publicKb, async () => {
    const previous = await current(place.pointer, host, input);
    const revoked = [...new Set([...previous.revoked, input.candidateDigest])].sort();
    const active = previous.active?.candidateDigest === input.candidateDigest ? null : previous.active;
    return transition(place, previous, { active, history: previous.history, revoked }, "revoke", input.candidateDigest);
  });
}

export type { Approval };
