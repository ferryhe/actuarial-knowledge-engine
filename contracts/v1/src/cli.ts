import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { manifestName } from "./artifact.ts";
import { artifactPath, atOrBelow, checkedPath, freshDirectory, readBounded } from "./paths.ts";
import { canonical, ContractError, parseRequest, verifyArtifact } from "./index.ts";
import type { ValidationRequest } from "./index.ts";
import { fail, maxMetadata } from "./wire.ts";

async function main(): Promise<number> {
  let request: ValidationRequest | undefined;
  let manifest: string | undefined;
  let output: string | undefined;
  let phase = "input";
  try {
    let args;
    try {
      args = parseArgs({
        options: { request: { type: "string" }, out: { type: "string" } },
        allowPositionals: true,
      });
    } catch {
      fail("ARGUMENTS");
    }
    const { values, positionals } = args;
    if (positionals.length !== 1 || positionals[0] !== "validate" || !values.request || !values.out) {
      fail("ARGUMENTS");
    }
    output = resolve(values.out);
    const input = checkedPath(values.request, "file");
    const base = dirname(input);
    request = parseRequest(readBounded(input, maxMetadata, "REQUEST_LIMIT"));
    const root = artifactPath(base, request.artifactRoot);
    if (atOrBelow(root, output)) fail("OUTPUT_IN_ARTIFACT");
    checkedPath(output, "directory", true);
    phase = "validation";
    const verified = await verifyArtifact(request, base);
    phase = "output";
    manifest = join(root, manifestName);
    const report = join(freshDirectory(output), "validation.json");
    await writeFile(
      report,
      canonical({
        version: 1,
        status: "ok",
        runId: verified.manifest.runId,
        contentDigest: verified.manifest.contentDigest,
        files: verified.manifest.files.length,
        bytes: verified.bytes,
        rows: verified.rows,
      }),
      { flag: "wx" },
    );
    console.log(JSON.stringify({ status: "ok", runId: verified.manifest.runId, manifest, report }));
    return 0;
  } catch (error) {
    const contract = error instanceof ContractError;
    const diagnostic = contract
      ? { code: error.code, pointer: error.pointer, file: error.file, row: error.row }
      : { code: phase === "input" ? "REQUEST_IO" : "IO_ERROR" };
    const policy = contract && (error.code.startsWith("SCOPE_") || error.code === "SCHEMA_DIGEST");
    const status = (phase === "validation" && contract) || policy ? 3 : phase === "input" || contract ? 2 : 1;
    let report: string | undefined;
    if (phase === "validation" && output && request) {
      try {
        report = join(freshDirectory(output), "validation.json");
        await writeFile(
          report,
          canonical({ version: 1, status: "error", error: JSON.parse(JSON.stringify(diagnostic)) }),
          { flag: "wx" },
        );
      } catch {
        report = undefined;
      }
    }
    console.error(JSON.stringify(diagnostic));
    console.log(
      JSON.stringify({ status: "error", runId: null, manifest: null, report: report ?? null, error: diagnostic }),
    );
    return status;
  }
}

process.exitCode = await main();
