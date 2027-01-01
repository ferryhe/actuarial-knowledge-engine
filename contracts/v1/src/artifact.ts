import { createHash } from "node:crypto";
import { mkdir, open, opendir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkIdentity, checkMajor, checkRequest, checkRow, normalizedIdentity } from "./policy.ts";
import { artifactPath, checkedPath, checkRelative, freshDirectory, readBounded } from "./paths.ts";
import type { ArtifactFile, ArtifactIdentity, FileEntry, Manifest, RowTypes, ValidationRequest } from "./types.ts";
import { canonical, checkSchema, compare, contentDigest, fail, maxMetadata, parseJson } from "./wire.ts";

export const manifestName = "manifest.json";

const maxLine = 64 * 1024;
const maxFile = 64 * 1024 * 1024;
const maxTotal = 256 * 1024 * 1024;
const maxRows = 1_000_000;

type Row = RowTypes[keyof RowTypes];

function filePaths(files: readonly Pick<FileEntry, "path">[]) {
  if (files.length > 128) fail("FILE_LIMIT", "/files");
  const paths = new Set([manifestName]);
  const directories = new Set<string>();
  const folded = new Map([[manifestName, manifestName]]);
  function add(path: string): void {
    const key = path.toLowerCase();
    if (folded.has(key) && folded.get(key) !== path) fail("PATH_COLLISION", "/files");
    folded.set(key, path);
  }
  for (const [index, { path }] of files.entries()) {
    checkRelative(path, "/files/" + index + "/path");
    if (paths.has(path) || !path.endsWith(".jsonl")) fail("PATH_UNSAFE", "/files/" + index + "/path");
    add(path);
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const directory = parts.slice(0, depth).join("/");
      add(directory);
      directories.add(directory);
    }
    paths.add(path);
  }
  for (const dir of directories) if (paths.has(dir)) fail("PATH_COLLISION", "/files");
  return { paths, directories };
}

async function scanInventory(root: string, manifest: Manifest): Promise<void> {
  const { paths, directories } = filePaths(manifest.files);

  async function scan(prefix: string): Promise<void> {
    const entries = await opendir(join(root, prefix));
    for await (const entry of entries) {
      const path = prefix + entry.name;
      if (entry.isSymbolicLink()) fail("PATH_LINK", "/files");
      if (entry.isDirectory() && directories.has(path)) {
        await scan(path + "/");
      } else if (!entry.isFile() || !paths.delete(path)) {
        fail("FILE_UNLISTED", "/files");
      }
    }
  }
  await scan("");
  if (paths.size) fail("FILE_MISSING", "/files", paths.values().next().value);
}

function checkTotals(bytes: number, rows: number): void {
  if (bytes > maxTotal || rows > maxRows) fail("ARTIFACT_LIMIT", "/files");
}

async function* streamRows(root: string, file: FileEntry, manifest: Manifest): AsyncGenerator<Row> {
  const handle = await open(checkedPath(join(root, file.path), "file"), "r");
  try {
    const stat = await handle.stat();
    // The declared total bounds work even when a manifest understates file sizes.
    const limit = Math.min(maxFile, file.bytes + maxLine);
    if (!stat.isFile() || stat.size > limit) fail("FILE_LIMIT", "/bytes", file.path);
    const hash = createHash("sha256");
    let bytes = 0;
    let row = 0;
    let pending = Buffer.alloc(0);
    for await (const chunk of handle.createReadStream({ autoClose: false, highWaterMark: 32 * 1024 })) {
      bytes += chunk.length;
      if (bytes > limit) fail("FILE_LIMIT", "/bytes", file.path, row + 1);
      hash.update(chunk);
      let start = 0;
      for (let end = chunk.indexOf(10, start); end !== -1; end = chunk.indexOf(10, start)) {
        const part = chunk.subarray(start, end + 1);
        row++;
        if (row > maxRows || pending.length + part.length > maxLine) fail("ROW_LIMIT", "", file.path, row);
        const line = pending.length ? Buffer.concat([pending, part]) : part;
        pending = Buffer.alloc(0);
        start = end + 1;
        const value = parseJson(line, "ROW_JSON", file.path, row);
        checkRow(file.schema, value, manifest, file.path, row);
        if (!line.equals(Buffer.from(canonical(value)))) fail("ROW_ENCODING", "", file.path, row);
        yield value;
      }
      if (start < chunk.length) {
        const rest = chunk.subarray(start);
        if (pending.length + rest.length >= maxLine) fail("ROW_LIMIT", "", file.path, row + 1);
        pending = Buffer.concat([pending, rest]);
      }
    }
    if (pending.length) fail("ROW_TRUNCATED", "", file.path, row + 1);
    if (row !== file.rows) fail("FILE_ROWS", "/rows", file.path);
    if (bytes !== file.bytes) fail("FILE_BYTES", "/bytes", file.path);
    if (hash.digest("hex") !== file.sha256) fail("FILE_DIGEST", "/sha256", file.path);
  } finally {
    await handle.close();
  }
}

export interface VerifiedArtifact {
  manifest: Manifest;
  bytes: number;
  rows: number;
}

function readManifest(root: string, expected: ArtifactIdentity): Manifest {
  const bytes = readBounded(join(root, manifestName), maxMetadata, "MANIFEST_LIMIT");
  const value = parseJson(bytes, "MANIFEST_JSON", manifestName);
  checkMajor(value);
  checkSchema("Manifest", value, "MANIFEST_SCHEMA", manifestName);
  const manifest = value as Manifest;
  checkIdentity(manifest);
  const { runId: _runId, contentDigest: digest, files, ...identity } = manifest;
  filePaths(files);
  const normalized = normalizedIdentity(identity);
  if (
    files.some((file, index) => index > 0 && file.path <= files[index - 1].path) ||
    canonical(identity) !== canonical(normalized) ||
    !bytes.equals(Buffer.from(canonical(manifest)))
  )
    fail("MANIFEST_ENCODING");
  const wanted = normalizedIdentity(expected);
  for (const key of Object.keys(wanted) as (keyof ArtifactIdentity)[]) {
    if (canonical(identity[key]) !== canonical(wanted[key])) fail("IDENTITY_MISMATCH", "/" + key);
  }
  if (digest !== contentDigest({ ...identity, files })) fail("MANIFEST_DIGEST", "/contentDigest");
  return manifest;
}

export async function verifyArtifact(request: ValidationRequest, base: string): Promise<VerifiedArtifact> {
  checkRequest(request);
  const root = checkedPath(artifactPath(base, request.artifactRoot), "directory");
  const manifest = readManifest(root, request.expected);
  if (request.expectedContentDigest && request.expectedContentDigest !== manifest.contentDigest) {
    fail("EXPECTED_DIGEST", "/contentDigest");
  }
  const { bytes, rows } = manifest.files.reduce(
    (total, file) => {
      if (file.bytes > maxFile) fail("FILE_LIMIT", "/bytes", file.path);
      return { bytes: total.bytes + file.bytes, rows: total.rows + file.rows };
    },
    { bytes: 0, rows: 0 },
  );
  checkTotals(bytes, rows);
  await scanInventory(root, manifest);
  for (const file of manifest.files) {
    for await (const _row of streamRows(root, file, manifest)) {
      /* consume without retaining rows */
    }
  }
  return { manifest, bytes, rows };
}

export async function* verifiedRows(
  request: ValidationRequest,
  base: string,
  manifest: Manifest,
  path: string,
): AsyncGenerator<Row> {
  const file = manifest.files.find((entry) => entry.path === path);
  if (!file) fail("FILE_UNKNOWN", "/files");
  yield* streamRows(artifactPath(base, request.artifactRoot), file, manifest);
}

export async function writeArtifact(
  path: string,
  expected: ArtifactIdentity,
  runId: string,
  input: readonly ArtifactFile[],
): Promise<Manifest> {
  checkRequest({
    version: 1,
    schema: "ake-contracts/v1",
    artifactRoot: "artifact",
    expected,
    trustedScope: expected.scope,
  });
  const identity = normalizedIdentity(expected);
  const ordered = [...input].sort((left, right) => compare(left.path, right.path));
  filePaths(ordered);
  const files: FileEntry[] = [];
  const candidate = { ...identity, runId, contentDigest: "0".repeat(64) };
  checkSchema(
    "Manifest",
    {
      ...candidate,
      files: ordered.map(({ path, schema }) => ({ path, schema, bytes: 0, rows: 0, sha256: candidate.contentDigest })),
    },
    "MANIFEST_SCHEMA",
  );
  const root = freshDirectory(path);
  let totalBytes = 0;
  let totalRows = 0;
  for (const inputFile of ordered) {
    const destination = join(root, inputFile.path);
    await mkdir(dirname(destination), { recursive: true });
    const output = await open(destination, "wx");
    const hash = createHash("sha256");
    let bytes = 0;
    let rows = 0;
    try {
      for await (const row of inputFile.rows) {
        checkRow(inputFile.schema, row, identity, inputFile.path, ++rows);
        const line = Buffer.from(canonical(row));
        if (line.length > maxLine) fail("ROW_LIMIT", "", inputFile.path, rows);
        bytes += line.length;
        if (bytes > maxFile) fail("FILE_LIMIT", "", inputFile.path, rows);
        checkTotals(totalBytes + bytes, totalRows + rows);
        hash.update(line);
        await output.writeFile(line);
      }
    } finally {
      await output.close();
    }
    totalBytes += bytes;
    totalRows += rows;
    files.push({ path: inputFile.path, schema: inputFile.schema, bytes, rows, sha256: hash.digest("hex") });
  }
  const manifest = { ...identity, runId, files, contentDigest: contentDigest({ ...identity, files }) };
  const encoded = canonical(manifest);
  if (Buffer.byteLength(encoded) > maxMetadata) fail("MANIFEST_LIMIT");
  await writeFile(join(root, manifestName), encoded, { flag: "wx" });
  return manifest;
}
