import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ArchiveError, checkRequest, invalid, parseJson, readInput } from "./archive.ts";
import { importArchive } from "./index.ts";

let validatedRequest = false;
const usage = "Usage: node src/cli.ts import --request <file> --out <fresh-directory>";
try {
  let args;
  try {
    args = parseArgs({ options: { request: { type: "string" }, out: { type: "string" } }, allowPositionals: true });
  } catch {
    invalid("arguments", usage, 2);
  }
  const { positionals, values } = args;
  if (positionals.length !== 1 || positionals[0] !== "import" || !values.request?.trim() || !values.out?.trim()) {
    invalid("arguments", usage, 2);
  }
  const path = resolve(values.request);
  const request = parseJson(await readInput(path, "request"), "request");
  checkRequest(request);
  validatedRequest = true;
  const { contentDigest, counts } = await importArchive(request, values.out, dirname(path));
  console.log(JSON.stringify({ status: "ok", reconciliation: "reconciliation.json", contentDigest, counts }));
} catch (error) {
  console.error(error instanceof ArchiveError ? error.message : "Unexpected archive I/O or execution error");
  console.log(JSON.stringify({ status: "error", reconciliation: null }));
  process.exitCode = error instanceof ArchiveError ? (validatedRequest ? error.exitCode : 2) : 1;
}
