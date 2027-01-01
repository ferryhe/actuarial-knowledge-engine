import { lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { scopeDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Scope } from "../../../contracts/v1/src/index.ts";
import { createQuery, readEvidence, readSection, searchRecords, searchWiki } from "../../search/src/index.ts";
import type { EvidenceRequest, ReadLimits, SectionKey, Terms } from "../../search/src/index.ts";
import { hash, kbKey, physicalPath, regular, requireRelease, validUntil } from "./files.ts";
import { handles, runtimeFile } from "./projection.ts";
import { locked } from "./lock.ts";
import type { Entry, File, Manifest, Mode, Pointer } from "./types.ts";

type Grant = { scope: Scope; policyDigest: string };
export type RuntimeSession = Readonly<{
  kbId: string;
  candidateDigest: string;
  inputRevision: string;
  version: number;
  arm: Entry["arm"];
}>;
type Mounted = { pointer: Pointer; manifest: Manifest; directory: string; metadata: File[] };
type Reader = {
  inventory: () => { files: File[]; metadata: File[] };
  read: (path: string) => Promise<Buffer>;
  searchRecords: (terms: Terms) => ReturnType<typeof searchRecords>;
  readEvidence: (request: EvidenceRequest) => ReturnType<typeof readEvidence>;
  searchWiki: (terms: Terms) => ReturnType<typeof searchWiki>;
  readSection: (section: SectionKey) => ReturnType<typeof readSection>;
};

function readLocal<T>(path: string) {
  requireRelease(lstatSync(path, { throwIfNoEntry: false })?.isFile(), "runtime_unavailable");
  const bytes = readFileSync(path);
  return {
    value: JSON.parse(bytes.toString("utf8")) as T,
    file: { path: basename(path), bytes: bytes.length, sha256: sha256(bytes) },
  };
}

// The host binds authorize to the authenticated request identity or #5 registry policy.
// A reader receives operations and results only. The host owns OS credentials and the response boundary.
export function createRuntime(
  mountRoot: string,
  mode: Mode,
  authorize: (kbId: string) => Grant | null,
  limits: ReadLimits,
) {
  const readLimits = structuredClone(limits);
  const sessions = new WeakMap<RuntimeSession, Mounted>();

  function live(kbId: string) {
    requireRelease(kbKey(kbId), "runtime_target");
    const grant = authorize(kbId);
    requireRelease(grant && grant.scope.kbId === kbId, "runtime_access");
    const root = join(mountRoot, kbId);
    const { value: pointer, file: pointerFile } = readLocal<Pointer>(join(root, "active.json"));
    const entry = pointer.active;
    requireRelease(
      pointer.kbId === kbId &&
        pointer.mode === mode &&
        entry &&
        hash(entry.projectionDigest) &&
        !pointer.revoked.includes(entry.candidateDigest) &&
        validUntil(entry.expiresAt),
      "runtime_unavailable",
    );
    const directory = join(root, "snapshots", entry.projectionDigest);
    const { value: manifest, file: manifestFile } = readLocal<Manifest>(join(directory, "manifest.json"));
    requireRelease(
      manifestFile.sha256 === entry.projectionDigest &&
        manifest.kbId === kbId &&
        manifest.candidateDigest === entry.candidateDigest &&
        manifest.mode === mode &&
        manifest.policyDigest === grant.policyDigest &&
        (entry.arm === "A" || entry.arm === "B") &&
        manifest.arm === entry.arm &&
        scopeDigest(manifest.scope) === scopeDigest(grant.scope),
      "runtime_access",
    );
    return { pointer, manifest, directory, metadata: [pointerFile, manifestFile] };
  }

  function open(kbId: string): RuntimeSession {
    const mount = live(kbId);
    const session = Object.freeze({
      kbId,
      candidateDigest: mount.manifest.candidateDigest,
      inputRevision: mount.manifest.scope.inputRevision,
      version: mount.pointer.version,
      arm: mount.pointer.active!.arm,
    });
    sessions.set(session, mount);
    return session;
  }

  function currentMount(session: RuntimeSession) {
    const known = sessions.get(session);
    requireRelease(known, "runtime_session");
    const current = live(session.kbId);
    requireRelease(
      current.pointer.version === session.version &&
        current.pointer.active?.projectionDigest === known.pointer.active?.projectionDigest &&
        current.pointer.active?.releaseDigest === known.pointer.active?.releaseDigest &&
        current.pointer.active?.arm === session.arm,
      "runtime_session_changed",
    );
    return current;
  }

  function assertCurrent(session: RuntimeSession) {
    currentMount(session);
  }

  async function run<T>(session: RuntimeSession, respond: (reader: Readonly<Reader>) => T | Promise<T>): Promise<T> {
    assertCurrent(session);
    const { manifest, directory } = sessions.get(session)!;
    const { originals, wiki } = handles(directory, manifest);
    const scope = structuredClone(manifest.scope);
    const query = createQuery({ scope, trustedScope: scope, limits: readLimits });
    async function guarded<Value>(read: () => Promise<Value>) {
      assertCurrent(session);
      const result = await read();
      assertCurrent(session);
      return result;
    }
    const reader: Reader = {
      inventory: () => {
        const current = currentMount(session);
        return structuredClone({ files: current.manifest.files, metadata: current.metadata });
      },
      read: (path) =>
        guarded(async () => {
          requireRelease(typeof path === "string" && runtimeFile(path), "runtime_path_denied");
          const file = manifest.files.find((item) => item.path === path);
          requireRelease(file, "runtime_path_denied");
          const bytes = await regular(join(directory, path));
          requireRelease(bytes.length === file.bytes && sha256(bytes) === file.sha256, "runtime_bytes_changed");
          return bytes;
        }),
      searchRecords: (terms) => guarded(() => searchRecords(query, originals, terms)),
      readEvidence: (request) => guarded(() => readEvidence(query, originals, request)),
      searchWiki: (terms) =>
        guarded(() => {
          requireRelease(wiki, "runtime_arm_denied");
          return searchWiki(query, wiki, terms);
        }),
      readSection: (section) =>
        guarded(() => {
          requireRelease(wiki, "runtime_arm_denied");
          return readSection(query, wiki, section);
        }),
    };
    const result = await respond(Object.freeze(reader));
    assertCurrent(session);
    return result;
  }
  async function emit(session: RuntimeSession, send: () => undefined) {
    assertCurrent(session);
    const root = await physicalPath(mountRoot);
    await locked(join(root, session.kbId), () => {
      assertCurrent(session);
      requireRelease(send() === undefined, "runtime_emit_requires_sync");
    });
  }
  return { open, run, assertCurrent, emit };
}
