import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CalendarError, digest } from "./archive.ts";
import { query_calendar } from "./index.ts";

const filename = "query-receipt.json";
try {
  const usage = "Usage: node src/cli.ts query-calendar --request <file> --out <fresh-directory>";
  let args;
  try {
    args = parseArgs({ options: { request: { type: "string" }, out: { type: "string" } }, allowPositionals: true });
  } catch {
    throw new CalendarError(usage, 2);
  }
  const { positionals, values } = args;
  if (
    positionals.length !== 1 ||
    positionals[0] !== "query-calendar" ||
    !values.request?.trim() ||
    !values.out?.trim()
  ) {
    throw new CalendarError(usage, 2);
  }
  const requestPath = resolve(values.request);
  let request;
  try {
    request = JSON.parse(await readFile(requestPath, "utf8"));
  } catch {
    throw new CalendarError("Invalid request: cannot read JSON file", 2);
  }
  const receipt = await query_calendar(request, dirname(requestPath));
  const output = resolve(values.out);
  const json = JSON.stringify(receipt, null, 2) + "\n";
  try {
    await mkdir(dirname(output), { recursive: true });
    await mkdir(output);
  } catch (error) {
    if (
      ["EEXIST", "ENOTDIR", "EINVAL", "ENAMETOOLONG", "EACCES", "EPERM"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    ) {
      throw new CalendarError("Invalid output: requires a fresh, writable directory", 2);
    }
    throw error;
  }
  const temporary = join(output, ".query-receipt.tmp");
  try {
    await writeFile(temporary, json, { flag: "wx" });
    await rename(temporary, join(output, filename));
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  console.log(
    JSON.stringify({ status: "ok", receipt: filename, sha256: digest(json), selectedCount: receipt.selectedCount }),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : "Calendar query failed");
  console.log(JSON.stringify({ status: "error", receipt: null }));
  process.exitCode = error instanceof CalendarError ? error.exitCode : 1;
}
