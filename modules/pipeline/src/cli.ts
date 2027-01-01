import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { build, PipelineError, plan, resume } from "./index.ts";
import type { BuildRequest, LiveAccess } from "./index.ts";

let output: string | undefined;
try {
  const [verb, requestFlag, requestPath, outFlag, outPath, grantFlag, grantFile, ...extra] = process.argv.slice(2);
  if (
    !(verb === "plan" || verb === "build" || verb === "resume") ||
    requestFlag !== "--request" ||
    !requestPath ||
    outFlag !== "--out" ||
    !outPath ||
    extra.length ||
    (grantFlag !== undefined && (grantFlag !== "--grant" || !grantFile || verb === "plan"))
  ) {
    throw new PipelineError("usage", 2);
  }
  output = resolve(outPath);
  let request: BuildRequest;
  try {
    request = JSON.parse(await readFile(resolve(requestPath), "utf8"));
  } catch {
    throw new PipelineError("invalid_request_file", 2);
  }
  let live: LiveAccess | undefined;
  if (request?.live && grantFile) {
    try {
      live = {
        grant: JSON.parse(await readFile(resolve(grantFile), "utf8")),
        apiKey: process.env.ANTHROPIC_API_KEY ?? "",
      };
    } catch {
      throw new PipelineError("invalid_grant", 2);
    }
  }
  const run = { build, plan, resume }[verb];
  const result = await run(request, output, dirname(resolve(requestPath)), { live });
  console.log(JSON.stringify(result));
} catch (error) {
  const known = error instanceof PipelineError ? error : new PipelineError("unexpected_error", 1);
  let report: { runId: string } | undefined;
  if (output && !["output_exists", "writer_busy"].includes(known.code)) {
    try {
      report = JSON.parse(await readFile(join(output, "build-report.json"), "utf8"));
    } catch {
      /* A failed preflight may have no run directory. */
    }
  }
  console.log(
    JSON.stringify({ status: "failed", ...(report ? { runId: report.runId, manifest: "build-report.json" } : {}) }),
  );
  console.error(known.code);
  process.exitCode = known.exitCode;
}
