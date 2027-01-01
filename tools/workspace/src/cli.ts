import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { inspect } from "./index.ts";
import type { InspectRequest } from "./index.ts";

function readRequest(path: string): InspectRequest {
  const request: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (
    typeof request !== "object" ||
    request === null ||
    !("workspace" in request) ||
    typeof request.workspace !== "string" ||
    request.workspace.trim() === ""
  ) {
    throw new Error("Invalid request");
  }
  return { workspace: request.workspace };
}

function main(): number {
  let request: InspectRequest;
  let output: string;
  try {
    const { values, positionals } = parseArgs({
      options: { request: { type: "string" }, out: { type: "string" } },
      allowPositionals: true,
    });
    if (positionals.length !== 1 || positionals[0] !== "inspect" || !values.request || !values.out) {
      throw new Error("Invalid arguments");
    }
    request = readRequest(values.request);
    output = values.out;
  } catch {
    console.error("Expected inspect --request <valid JSON request> --out <fresh directory>.");
    return 2;
  }

  try {
    mkdirSync(dirname(output), { recursive: true });
    mkdirSync(output);
    const report = "workspace-report.json";
    writeFileSync(join(output, report), JSON.stringify(inspect(request), null, 2) + "\n", { flag: "wx" });
    console.log(JSON.stringify({ status: "ok", report }));
    return 0;
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error.code === "EEXIST" || error.code === "ENOTDIR")
    ) {
      console.error("Expected a fresh output directory.");
      return 2;
    }
    console.error("Could not write the workspace report.");
    return 1;
  }
}

process.exitCode = main();
