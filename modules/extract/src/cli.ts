import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { extract, ExtractError } from "./index.ts";
import type { ExtractRequest } from "./index.ts";

try {
  const [operation, requestFlag, path, outputFlag, output, ...extras] = process.argv.slice(2);
  if (
    operation !== "extract" ||
    requestFlag !== "--request" ||
    !path ||
    outputFlag !== "--out" ||
    !output ||
    extras.length
  ) {
    throw new ExtractError("usage_extract_request_out", 2);
  }
  const requestPath = resolve(path);
  let request: ExtractRequest;
  try {
    request = JSON.parse(await readFile(requestPath, "utf8"));
  } catch {
    throw new ExtractError("invalid_request", 2);
  }
  const result = await extract(request, output, dirname(requestPath));
  console.log(JSON.stringify(result));
  if (result.status === "failed") {
    console.error("extraction_incomplete");
    process.exitCode = 3;
  }
} catch (error) {
  const code = error instanceof ExtractError ? error.code : "unexpected_error";
  console.error(code);
  console.log(JSON.stringify({ status: "error", runId: null, manifest: null, code }));
  process.exitCode = error instanceof ExtractError ? error.exitCode : 1;
}
