import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { canonical, sha256 } from "../../../contracts/v1/src/index.ts";
import { PipelineError } from "../src/index.ts";
import type { BuildRequest } from "../src/index.ts";
import { readJson } from "../src/run.ts";

const fixture = fileURLToPath(new URL("../fixtures/build.json", import.meta.url));
export const base = dirname(fixture);
export const input = () => readJson<BuildRequest>(fixture);
export async function workspace(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "pipeline "));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

export function forbidden(code: string) {
  return (error: unknown) => error instanceof PipelineError && error.code === code;
}

export const candidate = (out: string) => join(out, "candidate", "candidate.json");
export const stage = (out: string, name: string) => join(out, "stages", name, "artifact");
export const report = (out: string) =>
  readJson<{
    status: string;
    reason?: string;
    events: { stage: string; status: string; artifact?: string }[];
    live?: {
      accountedCostNanoUsd: number;
      reservedCostNanoUsd: number;
      overage: boolean;
      reservations: { number: number; status: string; recordingDigest: string | null }[];
    };
  }>(join(out, "build-report.json"));
export const noCandidate = (out: string) => assert.rejects(readFile(candidate(out)), { code: "ENOENT" });

export async function pin(path: string) {
  return { path, sha256: sha256(await readFile(path)) };
}
export async function write(path: string, data: unknown) {
  const bytes = canonical(data);
  await writeFile(path, bytes);
  return { path, sha256: sha256(bytes) };
}
