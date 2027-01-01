import { readFile } from "node:fs/promises";
import { dirname, resolve as absolute } from "node:path";
import { resolve, ResolveError } from "./index.ts";
import type { ResolveRequest } from "./index.ts";
import { localPath } from "./input.ts";

try {
  const [operation, requestFlag, path, outputFlag, output, ...extras] = process.argv.slice(2);
  if (
    operation !== "resolve" ||
    requestFlag !== "--request" ||
    !localPath(path) ||
    outputFlag !== "--out" ||
    !localPath(output) ||
    extras.length
  ) {
    throw new ResolveError("usage_resolve_request_out", 2);
  }
  const requestPath = absolute(path);
  let request: ResolveRequest;
  try {
    request = JSON.parse(await readFile(requestPath, "utf8"));
  } catch {
    throw new ResolveError("invalid_request", 2);
  }
  console.log(JSON.stringify(await resolve(request, output, dirname(requestPath))));
} catch (error) {
  const code = error instanceof ResolveError ? error.code : "unexpected_error";
  console.error(code);
  console.log(JSON.stringify({ status: "error", report: null, code }));
  process.exitCode = error instanceof ResolveError ? error.exitCode : 1;
}
