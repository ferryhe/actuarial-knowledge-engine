import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { contentDigest } from "../../../contracts/v1/src/index.ts";
import { approve, inspect, promote, rehearse, revoke, rollback } from "./index.ts";
import { atomicJson, privateOutput, readJson, ReleaseError, requireRelease } from "./files.ts";
import type { CandidateRequest, Host, PromoteRequest, RecoverRequest, ReleaseRequest, RevokeRequest } from "./index.ts";

async function main() {
  const [verb, ...args] = process.argv.slice(2);
  requireRelease(
    ["inspect", "approve", "promote", "rollback", "revoke", "rehearse"].includes(verb) &&
      args.length === (verb === "rehearse" ? 4 : 6),
    "command_usage",
    2,
  );
  const flags = new Map<string, string>();
  for (let at = 0; at < args.length; at += 2) flags.set(args[at], args[at + 1]);
  const request = flags.get("--request");
  const out = flags.get("--out");
  const config = flags.get("--host");
  requireRelease(request && out && (verb === "rehearse" ? !config : config), "command_usage", 2);
  let output = resolve(out);
  const input = await readJson(resolve(request));
  let host: Host | undefined;
  if (config) {
    const hostPath = resolve(config);
    const raw = await readJson<Host>(hostPath);
    const base = resolve(dirname(hostPath), raw.base);
    host = { ...raw, base, stateRoot: resolve(base, raw.stateRoot), mountRoot: resolve(base, raw.mountRoot) };
    output = await privateOutput(host.mountRoot, output, "private_output_overlaps_mount");
  }
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  await mkdir(output, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw new ReleaseError("output_exists", 2);
    throw error;
  });
  let result;
  if (!host) {
    result = await rehearse(input, output);
  } else {
    const action = {
      inspect: () => inspect(host, input as CandidateRequest, resolve(output, "review")),
      approve: () => approve(host, input as ReleaseRequest),
      promote: () => promote(host, input as PromoteRequest),
      rollback: () => rollback(host, input as RecoverRequest),
      revoke: () => revoke(host, input as RevokeRequest),
    }[verb];
    result = await action!();
  }
  const manifest = resolve(output, "report.json");
  await atomicJson(manifest, result);
  const status = "decision" in result ? result.decision.status : result.status;
  process.stdout.write(JSON.stringify({ status, runId: contentDigest(result).slice(0, 32), manifest }) + "\n");
  if (status === "blocked") process.exitCode = 3;
}

try {
  await main();
} catch (error) {
  const exit = error instanceof ReleaseError ? error.exit : error instanceof SyntaxError ? 2 : 1;
  const reason = error instanceof ReleaseError ? error.message : exit === 2 ? "invalid_json" : "release_failure";
  process.stdout.write(JSON.stringify({ status: "failed", runId: null, manifest: null, reason }) + "\n");
  process.exitCode = exit;
}
