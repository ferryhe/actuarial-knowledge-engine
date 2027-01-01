import { dirname, resolve } from "node:path";
import { render, RenderError } from "./index.ts";
import type { RenderRequest } from "./index.ts";
import { check, localPath, readLocal } from "./input.ts";

try {
  const [verb, requestFlag, requestPath, outFlag, output] = process.argv.slice(2);
  check(
    process.argv.length === 7 &&
      verb === "render" &&
      requestFlag === "--request" &&
      outFlag === "--out" &&
      localPath(requestPath) &&
      localPath(output),
    "usage",
    2,
  );
  const input = resolve(requestPath);
  const bytes = await readLocal(input, "request_unavailable");
  const request: RenderRequest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  console.log(JSON.stringify(await render(request, output, dirname(input))));
} catch (error) {
  process.exitCode = error instanceof RenderError ? error.exitCode : error instanceof SyntaxError ? 2 : 1;
  console.error(
    error instanceof RenderError
      ? JSON.stringify({ code: error.code, ...(error.subject ? { subject: error.subject } : {}) })
      : error instanceof SyntaxError
        ? "invalid_json"
        : "unexpected_error",
  );
}
