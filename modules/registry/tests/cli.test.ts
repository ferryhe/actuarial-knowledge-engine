import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sha256 } from "../../../contracts/v1/src/index.ts";

test("offline CLI writes one deterministic scope and leaves denied output absent", () => {
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const scratch = mkdtempSync(join(tmpdir(), "registry test "));
  const run = (request: string, out: string) =>
    spawnSync(process.execPath, ["src/cli.ts", "resolve", "--request", request, "--out", join(scratch, out)], {
      cwd,
      encoding: "utf8",
    });
  try {
    const first = run("fixtures/resolve.json", "first");
    const second = run("fixtures/resolve.json", "second");
    assert.equal(first.status, 0, first.stderr);
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(first.stdout, second.stdout);
    const bytes = readFileSync(join(scratch, "first", "scope.json"));
    assert.deepEqual(bytes, readFileSync(join(scratch, "second", "scope.json")));
    assert.deepEqual(JSON.parse(first.stdout), {
      status: "ok",
      runId: sha256(bytes).slice(0, 32),
      manifest: "scope.json",
    });
    assert.equal(JSON.parse(bytes.toString()).scope.inputRevision, "demo-v1");
    assert.equal(run("fixtures/resolve.json", "first").status, 2);
    const denied = run("fixtures/invalid/resolve.json", "denied");
    assert.equal(denied.status, 3);
    assert.equal(denied.stderr.trim(), "site_kb");
    assert.equal(existsSync(join(scratch, "denied")), false);
  } finally {
    rmSync(scratch, { recursive: true });
  }
});
