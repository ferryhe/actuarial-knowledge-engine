import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { canonical, contentDigest, scopeDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import { reviewAnswer } from "./answer.ts";
import type { AnswerRequest, AnswerTurn } from "./answer.ts";
import { reviewBuild } from "./build.ts";
import { localPath, object, requireCheck } from "./evidence.ts";
import type { BuildRequest } from "./native.ts";
import type { Reviewer } from "./reviewer.ts";

export { openAnswerTurn } from "./answer.ts";
export { VerifyError } from "./evidence.ts";
export type { AnswerRequest, AnswerTurn, TurnConfig } from "./answer.ts";
export type { Citation, Location, Pin, RegistryApproval } from "./evidence.ts";
export type { BuildRequest } from "./native.ts";
export type { Assertion, ReviewEvidence, Reviewer, ReviewMaterial, VerdictName } from "./reviewer.ts";

export type VerifyRequest = BuildRequest | AnswerRequest;
export type VerifyOptions = { reviewer?: Reviewer; turn?: AnswerTurn };

async function fresh(path: string) {
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  requireCheck(!existing, "output_not_fresh", 2);
}

export async function verify(input: VerifyRequest, output: string, base = process.cwd(), options: VerifyOptions = {}) {
  requireCheck(
    object(input) && input.version === 1 && (input.mode === "build" || input.mode === "answer"),
    "verify_request",
    2,
  );
  requireCheck(localPath(output), "invalid_output", 2);
  const request = structuredClone(input);
  const target = resolve(output);
  await fresh(target);
  const { reviewer, turn } = options;
  let checkTurn = request.mode === "answer" && turn?.id === request.turnId && turn.active();
  let review =
    request.mode === "build" ? await reviewBuild(request, reviewer, base) : await reviewAnswer(request, turn, reviewer);
  await mkdir(dirname(target), { recursive: true });
  const stage = await mkdtemp(join(dirname(target), ".verify-"));
  try {
    for (;;) {
      const files = [];
      for (const [path, rows] of Object.entries(review.rows)) {
        const text = rows.map(canonical).join("");
        await writeFile(join(stage, path), text);
        files.push({ path, rows: rows.length, bytes: Buffer.byteLength(text), sha256: sha256(text) });
      }
      const report = {
        version: 1,
        stage: "verify",
        mode: request.mode,
        status: review.status,
        coverage: review.coverage,
        files,
        ...(request.mode === "build"
          ? {
              scopeDigest: scopeDigest(request.scope),
              parents: {
                extract: request.extract.contentDigest,
                resolve: request.resolution.contentDigest,
              },
            }
          : { turnId: request.turnId }),
      };
      const resultDigest = contentDigest(report);
      const runId = resultDigest.slice(0, 32);
      const manifest = "review.json";
      await writeFile(join(stage, manifest), canonical({ ...report, runId, contentDigest: resultDigest }));
      await fresh(target);
      if (request.mode === "answer" && checkTurn && !turn?.active()) {
        checkTurn = false;
        review = await reviewAnswer(request, turn, reviewer);
        continue;
      }
      await rename(stage, target);
      return { status: review.status, runId, manifest, contentDigest: resultDigest, coverage: review.coverage };
    }
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}
