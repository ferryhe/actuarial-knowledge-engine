import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { canonical, sha256 } from "../../../contracts/v1/src/index.ts";
import { invokeClaude } from "./index.ts";
import type { InvokeRequest, ReplayOptions } from "./index.ts";

const resultFile = "model-result.json";
const usage = "Usage: node src/cli.ts invoke --request <file> --out <fresh-directory>";

async function cli(): Promise<number> {
  const { positionals, values } = parseArgs({
    options: { request: { type: "string" }, out: { type: "string" } },
    allowPositionals: true,
  });
  if (positionals.length !== 1 || positionals[0] !== "invoke" || !values.request?.trim() || !values.out?.trim()) {
    console.error(usage);
    return 2;
  }
  const fixture = JSON.parse(readFileSync(resolve(values.request), "utf8")) as {
    request: InvokeRequest;
    options: ReplayOptions;
  };
  if (fixture.options?.mode !== "replay") {
    console.error("Replay fixture required");
    return 2;
  }
  const { replay, metering } = fixture.options;
  const result = await invokeClaude(fixture.request, { mode: "replay", replay, metering });
  const output = resolve(values.out);
  const bytes = canonical(result);
  mkdirSync(dirname(output), { recursive: true });
  mkdirSync(output);
  writeFileSync(join(output, resultFile), bytes, { flag: "wx" });
  console.log(JSON.stringify({ status: result.status, file: resultFile, sha256: sha256(bytes) }));
  return result.status === "ok" ? 0 : 3;
}

try {
  process.exitCode = await cli();
} catch {
  console.error("Claude CLI could not read the fixture or write the result");
  process.exitCode = 2;
}
