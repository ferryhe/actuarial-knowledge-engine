import { mkdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { canonical, contentDigest } from "../../../contracts/v1/src/index.ts";
import { createRegistry } from "./index.ts";
import type { ApprovedDescriptors, RegistryPolicy } from "./index.ts";
import { check, RegistryError } from "./policy.ts";

async function json(path: string | URL): Promise<unknown> {
  const bytes = await readFile(path).catch(() => {
    throw new RegistryError("invalid", "request_file");
  });
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new RegistryError("invalid", "invalid_json");
  }
}

try {
  const [verb, requestFlag, input, outputFlag, output] = process.argv.slice(2);
  check(
    process.argv.length === 7 &&
      verb === "resolve" &&
      requestFlag === "--request" &&
      outputFlag === "--out" &&
      input &&
      output,
    "invalid",
    "usage",
  );
  const request = await json(input);
  const { approved, policy } = (await json(new URL("../fixtures/policy/demo.json", import.meta.url))) as {
    approved: ApprovedDescriptors;
    policy: RegistryPolicy;
  };
  const result = createRegistry(approved).resolve(() => policy, request);
  if (result.status !== "ok") throw new RegistryError(result.status, result.reason);
  const destination = resolve(output);
  await mkdir(dirname(destination), { recursive: true });
  await mkdir(destination).catch((failure: NodeJS.ErrnoException) => {
    if (failure.code === "EEXIST") throw new RegistryError("invalid", "output_exists");
    throw failure;
  });
  const manifest = "scope.json";
  const pending = join(destination, ".scope.json");
  try {
    await writeFile(pending, canonical(result.scope), { flag: "wx" });
    await rename(pending, join(destination, manifest));
  } catch (failure) {
    await unlink(pending).catch(() => {});
    await rmdir(destination).catch(() => {});
    throw failure;
  }
  const runId = contentDigest(result.scope).slice(0, 32);
  console.log(JSON.stringify({ status: result.status, runId, manifest }));
} catch (failure) {
  process.exitCode =
    failure instanceof RegistryError ? (failure.status === "denied" ? 3 : 2) : failure instanceof SyntaxError ? 2 : 1;
  console.error(
    failure instanceof RegistryError
      ? failure.message
      : failure instanceof SyntaxError
        ? "invalid_json"
        : "unexpected_error",
  );
}
