import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "../src/index.ts";

const moduleDir = fileURLToPath(new URL("../", import.meta.url));

test("the typed entry point is independently callable", () => {
  assert.deepEqual(inspect({ workspace: "independent" }), {
    workspace: "independent",
    status: "ready",
  });
});

test("inspect writes its report and requires a valid request and fresh output", () => {
  const scratch = mkdtempSync(join(tmpdir(), "workspace test "));
  const run = (request: string, output: string) =>
    spawnSync(process.execPath, ["src/cli.ts", "inspect", "--request", request, "--out", output], {
      cwd: moduleDir,
      encoding: "utf8",
    });

  try {
    const output = join(scratch, "valid report");
    const valid = run("fixtures/inspect.json", output);
    assert.equal(valid.status, 0, valid.stderr);
    assert.deepEqual(JSON.parse(valid.stdout), { status: "ok", report: "workspace-report.json" });
    const report = join(output, "workspace-report.json");
    const original = readFileSync(report, "utf8");
    assert.deepEqual(JSON.parse(original), { workspace: "synthetic-demo", status: "ready" });

    const used = run("fixtures/inspect.json", output);
    assert.equal(used.status, 2, used.stderr);
    assert.equal(used.stdout, "");
    assert.match(used.stderr, /fresh output/);
    assert.equal(readFileSync(report, "utf8"), original);

    const invalidOutput = join(scratch, "invalid report");
    const invalid = run("fixtures/invalid/inspect.json", invalidOutput);
    assert.equal(invalid.status, 2, invalid.stderr);
    assert.equal(invalid.stdout, "");
    assert.match(invalid.stderr, /valid JSON request/);
    assert.equal(existsSync(invalidOutput), false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
